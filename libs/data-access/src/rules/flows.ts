import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  isUuid,
  type FlowEditedAt,
  parseFlowFacts,
  type FlowDetails,
  type FlowRecord,
  type FlowRole,
} from '@griever/shared';
import {
  FLOW_PREFIX,
  flowGuardKey,
  flowKey,
  memberOfKey,
  profileKey,
  refGsi,
} from '../keys.js';
import type { Caller } from '../caller.js';
import type { Clock } from '../clock.js';
import type { DataErrorCode } from '../errors.js';
import {
  decodeFlow,
  emptyDetails,
  encodeFlow,
  parseFlowInput,
  type FlowItem,
} from '../items/flowItem.js';
import {
  encodeProfile,
  getProfile,
  type Profile,
} from '../items/profileItem.js';
import { getLive, queryLive } from '../read.js';
import { runAction, type RunOptions, type TransactItem } from '../transact.js';

/** What the app reads: the record plus every detail key. */
export type FlowRecordWithDetails = FlowRecord & { details: FlowDetails };

/** The shape the app reads. The role says how the caller is linked to this person. */
function toRecord(flow: FlowItem, role: FlowRole): FlowRecordWithDetails {
  return {
    id: flow.id,
    ownerId: flow.ownerId,
    role,
    facts: flow.facts,
    details: flow.details,
    updatedAt: flow.updatedAt,
    updatedBy: flow.updatedBy,
  };
}

/** The owner this user is a member of, or undefined when they are not a member. */
async function memberOwnerId(
  doc: DynamoDBDocumentClient,
  table: string,
  userId: string,
  clock: Clock,
): Promise<string | undefined> {
  const item = await getLive(doc, table, memberOfKey(userId), clock);
  if (!item) {
    return undefined;
  }
  const ownerId = item['ownerId'];
  if (typeof ownerId !== 'string') {
    throw new Error('Membership item is broken.');
  }
  return ownerId;
}

/**
 * The caller's own people, plus the owner's people when the caller is a member.
 * A stranger gets []. A soft-deleted person (deletedAt set) is never returned.
 */
export function listFlows(
  doc: DynamoDBDocumentClient,
  table: string,
  caller: Caller,
  clock: Clock,
): Promise<FlowRecordWithDetails[]>;
/** With `includeRemoved`, the answer is `{ flows, removed }` (#1088). */
export function listFlows(
  doc: DynamoDBDocumentClient,
  table: string,
  caller: Caller,
  clock: Clock,
  options: { includeRemoved: true },
): Promise<ListWithRemoved>;
export async function listFlows(
  doc: DynamoDBDocumentClient,
  table: string,
  caller: Caller,
  clock: Clock,
  options?: { includeRemoved: true },
): Promise<FlowRecordWithDetails[] | ListWithRemoved> {
  const listed = await listFlowsWithRemoved(doc, table, caller, clock);
  return options?.includeRemoved ? listed : listed.flows;
}

export interface ListWithRemoved {
  flows: FlowRecordWithDetails[];
  removed: string[];
}

/**
 * The same list, plus `removed`: the ids of the caller's OWN people that are soft-deleted and not yet
 * expired (#1088). It comes from the same owner query, so it costs no extra read. Only the caller's own
 * partition is read for it: a member or a stranger gets `removed: []`, never another account's ids.
 */
export async function listFlowsWithRemoved(
  doc: DynamoDBDocumentClient,
  table: string,
  caller: Caller,
  clock: Clock,
): Promise<ListWithRemoved> {
  const own = (await queryLive(doc, table, caller.userId, clock, FLOW_PREFIX)).map(decodeFlow);
  const removed = own.filter((flow) => flow.deletedAt).map((flow) => flow.id);
  const records = own.filter((flow) => !flow.deletedAt).map((flow) => toRecord(flow, 'owner'));
  const ownerId = await memberOwnerId(doc, table, caller.userId, clock);
  if (ownerId) {
    const shared = await queryLive(doc, table, ownerId, clock, FLOW_PREFIX);
    for (const item of shared) {
      const flow = decodeFlow(item);
      if (!flow.deletedAt) {
        records.push(toRecord(flow, 'member'));
      }
    }
  }
  return { flows: records, removed };
}

export type FlowResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: DataErrorCode | 'invalid' };

/** Thrown inside an action when its reads already say no, so nothing is written. */
export class Refusal extends Error {
  readonly code: DataErrorCode | 'invalid';
  constructor(code: DataErrorCode | 'invalid') {
    super(code);
    this.code = code;
  }
}

// Positions in the createFlow transaction. A failed condition reports its position.
const CREATE_GUARD = 0;
const CREATE_MEMBERSHIP = 2;
const CREATE_PROFILE = 3;

/**
 * Bumps the profile version only if nobody changed it since we read it and it is still an owner.
 * With no profile yet, it creates one as owner.
 */
export function profileWrite(
  table: string,
  userId: string,
  profile: Profile | undefined,
  now: string,
): TransactItem {
  if (!profile) {
    return {
      Put: {
        TableName: table,
        Item: encodeProfile({
          userId,
          accountType: 'owner',
          version: 1,
          createdAt: now,
          updatedAt: now,
        }),
        ConditionExpression: 'attribute_not_exists(pk)',
      },
    };
  }
  return {
    Update: {
      TableName: table,
      Key: profileKey(userId),
      UpdateExpression: 'SET #version = #version + :one, updatedAt = :now',
      ConditionExpression: '#version = :seen AND accountType = :owner',
      ExpressionAttributeNames: { '#version': 'version' },
      ExpressionAttributeValues: {
        ':one': 1,
        ':now': now,
        ':seen': profile.version,
        ':owner': 'owner',
      },
    },
  };
}

/**
 * Why a create's id guard already exists (#942). `taken` when another account holds it: the client
 * then gives its person a new id. `conflict` when the caller holds it (their own person, live or
 * soft-deleted, since the guard outlives a delete) or the guard is gone by now: the client edits
 * instead and never makes a new id. The guard is read whatever its ttl, because DynamoDB purges late
 * and an expired guard still blocks the create. Nothing about the other account is returned.
 */
async function guardHolder(
  doc: DynamoDBDocumentClient,
  table: string,
  id: string,
  callerId: string,
): Promise<'taken' | 'conflict'> {
  const { Item } = await doc.send(new GetCommand({ TableName: table, Key: flowGuardKey(id), ConsistentRead: true }));
  const ownerId = Item?.['ownerId'];
  if (typeof ownerId === 'string' && ownerId !== callerId) {
    return 'taken';
  }
  return 'conflict';
}

/**
 * Creates a person for the caller, as owner. A member can never create one (C11).
 * One transaction writes the id guard and the flow, checks there is no MEMBER_OF item,
 * and bumps the profile version.
 */
export async function createFlow(
  doc: DynamoDBDocumentClient,
  table: string,
  caller: Caller,
  id: string,
  facts: unknown,
  clock: Clock,
  options: RunOptions = {},
  editedAt?: FlowEditedAt,
): Promise<FlowResult<FlowRecordWithDetails>> {
  const input = parseFlowInput(facts);
  const parsed = input ? parseFlowFacts(input.facts) : null;
  if (!input || !parsed || !isUuid(id)) {
    return { ok: false, code: 'invalid' };
  }
  try {
    const result = await runAction(
      doc,
      async () => {
        const now = clock.now().toISOString();
        const profile = await getProfile(doc, table, caller.userId, clock);
        if (profile?.accountType === 'member') {
          throw new Refusal('forbidden');
        }
        const flow: FlowItem = {
          id,
          ownerId: caller.userId,
          facts: parsed,
          details: { ...emptyDetails(), ...input.details },
          createdAt: now,
          updatedAt: now,
          updatedBy: caller.userId,
          ...(editedAt ? { editedAt } : {}),
        };
        const items: TransactItem[] = [
          {
            Put: {
              TableName: table,
              Item: {
                ...flowGuardKey(id),
                entity: 'FLOW_GUARD',
                ownerId: caller.userId,
              },
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          },
          { Put: { TableName: table, Item: encodeFlow(flow) } },
          {
            ConditionCheck: {
              TableName: table,
              Key: memberOfKey(caller.userId),
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          },
          profileWrite(table, caller.userId, profile, now),
        ];
        return {
          items,
          value: toRecord(flow, 'owner'),
          retryOn: [CREATE_PROFILE],
        };
      },
      options,
    );
    if (result.status === 'ok') {
      return { ok: true, value: result.value };
    }
    if (result.status === 'busy') {
      return { ok: false, code: 'busy' };
    }
    if (result.failedIndex === CREATE_GUARD) {
      return { ok: false, code: await guardHolder(doc, table, id, caller.userId) };
    }
    if (result.failedIndex === CREATE_MEMBERSHIP) {
      return { ok: false, code: 'forbidden' };
    }
    throw new Error(
      `createFlow: unexpected failed condition at ${result.failedIndex}.`,
    );
  } catch (error) {
    if (error instanceof Refusal) {
      return { ok: false, code: error.code };
    }
    throw error;
  }
}

/** Thrown inside updateFlow when every key in the patch is older than its stored edit time: nothing is written. */
class Unchanged extends Error {
  readonly found: { flow: FlowItem; role: FlowRole };
  constructor(found: { flow: FlowItem; role: FlowRole }) {
    super('unchanged');
    this.found = found;
  }
}

// The four SET parts every update carries (updatedAt, updatedBy, gsi1pk, gsi1sk).
const BASE_SETS = 4;

// Positions in the updateFlow transaction.
const UPDATE_FLOW = 0;
const UPDATE_MEMBERSHIP = 1;

/** Finds the flow the caller may change: their own, or their owner's when they are a member. */
async function findEditable(
  doc: DynamoDBDocumentClient,
  table: string,
  caller: Caller,
  id: string,
  clock: Clock,
): Promise<{ flow: FlowItem; role: FlowRole } | undefined> {
  const own = await getLive(doc, table, flowKey(caller.userId, id), clock);
  if (own) {
    return { flow: decodeFlow(own), role: 'owner' };
  }
  const ownerId = await memberOwnerId(doc, table, caller.userId, clock);
  if (!ownerId) {
    return undefined;
  }
  const shared = await getLive(doc, table, flowKey(ownerId, id), clock);
  if (!shared) {
    return undefined;
  }
  return { flow: decodeFlow(shared), role: 'member' };
}

/**
 * Changes facts and detail keys on a person. The owner and the owner's members may do it. Only
 * those keys can change: any other key, such as ownerId or updatedAt, is invalid. A stranger, an unknown id, a removed
 * member and a soft-deleted person all get not_found, and nothing changes.
 */
export async function updateFlow(
  doc: DynamoDBDocumentClient,
  table: string,
  caller: Caller,
  id: string,
  patch: unknown,
  clock: Clock,
  options: RunOptions = {},
  editedAt?: FlowEditedAt,
): Promise<FlowResult<FlowRecordWithDetails>> {
  const input = parseFlowInput(patch);
  if (!input || !isUuid(id)) {
    return { ok: false, code: 'invalid' };
  }
  try {
    const result = await runAction(
      doc,
      async () => {
        const found = await findEditable(doc, table, caller, id, clock);
        if (!found || found.flow.deletedAt) {
          throw new Refusal('not_found');
        }
        const { flow, role } = found;
        const ref = refGsi(caller.userId, 'FLOW', id);
        const names: Record<string, string> = {
          '#updatedAt': 'updatedAt',
          '#updatedBy': 'updatedBy',
          '#gsi1pk': 'gsi1pk',
          '#gsi1sk': 'gsi1sk',
        };
        const values: Record<string, unknown> = {
          ':now': clock.now().toISOString(),
          ':by': caller.userId,
          ':gsi1pk': ref.gsi1pk,
          ':gsi1sk': ref.gsi1sk,
        };
        const sets = [
          '#updatedAt = :now',
          '#updatedBy = :by',
          '#gsi1pk = :gsi1pk',
          '#gsi1sk = :gsi1sk',
        ];
        // A key is skipped when this edit is older than the time already stored for it (#1096).
        // No incoming time, or no stored time, writes as before.
        const stored = flow.editedAt ?? {};
        const guarded: string[] = [];
        for (const [key, value] of Object.entries({ ...input.facts, ...input.details })) {
          const incoming = editedAt?.[key as keyof FlowEditedAt];
          const seen = stored[key as keyof FlowEditedAt];
          if (incoming !== undefined && seen !== undefined && incoming < seen) {
            continue;
          }
          names[`#${key}`] = key;
          values[`:${key}`] = value;
          sets.push(`#${key} = :${key}`);
          if (incoming !== undefined) {
            guarded.push(key);
          }
        }
        if (sets.length === BASE_SETS) {
          throw new Unchanged(found);
        }
        // The time is written with the value. The write also needs the stored time to still be no
        // newer than ours, so a writer that got in after our read makes this fail and run again.
        const conditions = ['attribute_exists(pk)', 'attribute_not_exists(deletedAt)'];
        if (guarded.length > 0) {
          names['#editedAt'] = 'editedAt';
          if (flow.editedAt) {
            for (const key of guarded) {
              names[`#e_${key}`] = key;
              values[`:e_${key}`] = editedAt?.[key as keyof FlowEditedAt];
              sets.push(`#editedAt.#e_${key} = :e_${key}`);
              conditions.push(`(attribute_not_exists(#editedAt.#e_${key}) OR #editedAt.#e_${key} <= :e_${key})`);
            }
          } else {
            const map: Record<string, string | undefined> = {};
            for (const key of guarded) {
              map[key] = editedAt?.[key as keyof FlowEditedAt];
            }
            values[':editedAt'] = map;
            sets.push('#editedAt = :editedAt');
            conditions.push('attribute_not_exists(#editedAt)');
          }
        }
        const items: TransactItem[] = [
          {
            Update: {
              TableName: table,
              Key: flowKey(flow.ownerId, id),
              UpdateExpression: `SET ${sets.join(', ')}`,
              ConditionExpression: conditions.join(' AND '),
              ExpressionAttributeNames: names,
              ExpressionAttributeValues: values,
            },
          },
        ];
        if (role === 'member') {
          items.push({
            ConditionCheck: {
              TableName: table,
              Key: memberOfKey(caller.userId),
              ConditionExpression: 'ownerId = :owner',
              ExpressionAttributeValues: { ':owner': flow.ownerId },
            },
          });
        }
        return { items, value: role, ...(guarded.length > 0 ? { retryOn: [UPDATE_FLOW] } : {}) };
      },
      options,
    );
    if (result.status === 'busy') {
      return { ok: false, code: 'busy' };
    }
    if (result.status === 'failed') {
      if (
        result.failedIndex === UPDATE_FLOW ||
        result.failedIndex === UPDATE_MEMBERSHIP
      ) {
        return { ok: false, code: 'not_found' };
      }
      throw new Error(
        `updateFlow: unexpected failed condition at ${result.failedIndex}.`,
      );
    }
    // Read the item back, so the answer also shows changes other people made at the same time.
    const saved = await findEditable(doc, table, caller, id, clock);
    if (!saved) {
      return { ok: false, code: 'not_found' };
    }
    return { ok: true, value: toRecord(saved.flow, result.value) };
  } catch (error) {
    if (error instanceof Refusal) {
      return { ok: false, code: error.code };
    }
    if (error instanceof Unchanged) {
      // Every key was older than what is stored: answer the current record and write nothing.
      return { ok: true, value: toRecord(error.found.flow, error.found.role) };
    }
    throw error;
  }
}

// Positions in the deleteFlow transaction.
const DELETE_FLOW = 0;
const DELETE_GUARD = 1;

const PURGE_DAYS = 90;
const SECONDS_PER_DAY = 24 * 60 * 60;

/**
 * Soft-deletes one of the caller's own people (DATA.md section 7). Only the owner can: the key is built
 * from the caller, so a member, a stranger, an unknown id, a deleted person and an expired person
 * all fail the same condition and get not_found, with nothing changed. The flow and its id guard get the
 * same ttl (now + 90 days, epoch seconds), so DynamoDB purges both and the id stays taken until then.
 */
export async function deleteFlow(
  doc: DynamoDBDocumentClient,
  table: string,
  caller: Caller,
  id: string,
  clock: Clock,
  options: RunOptions = {},
): Promise<FlowResult<null>> {
  if (!isUuid(id)) {
    return { ok: false, code: 'invalid' };
  }
  const result = await runAction(
    doc,
    async () => {
      const now = clock.now();
      const nowSeconds = Math.floor(now.getTime() / 1000);
      const purgeAt = nowSeconds + PURGE_DAYS * SECONDS_PER_DAY;
      const items: TransactItem[] = [
        {
          Update: {
            TableName: table,
            Key: flowKey(caller.userId, id),
            UpdateExpression: 'SET #deletedAt = :deletedAt, #ttl = :ttl',
            ConditionExpression:
              'attribute_exists(pk) AND attribute_not_exists(#deletedAt) AND (attribute_not_exists(#ttl) OR #ttl > :now)',
            ExpressionAttributeNames: { '#deletedAt': 'deletedAt', '#ttl': 'ttl' },
            ExpressionAttributeValues: {
              ':deletedAt': now.toISOString(),
              ':ttl': purgeAt,
              ':now': nowSeconds,
            },
          },
        },
        {
          Update: {
            TableName: table,
            Key: flowGuardKey(id),
            UpdateExpression: 'SET #ttl = :ttl',
            ConditionExpression: 'ownerId = :owner',
            ExpressionAttributeNames: { '#ttl': 'ttl' },
            ExpressionAttributeValues: {
              ':ttl': purgeAt,
              ':owner': caller.userId,
            },
          },
        },
      ];
      return { items, value: null };
    },
    options,
  );
  if (result.status === 'ok') {
    return { ok: true, value: null };
  }
  if (result.status === 'busy') {
    return { ok: false, code: 'busy' };
  }
  if (result.failedIndex === DELETE_FLOW || result.failedIndex === DELETE_GUARD) {
    return { ok: false, code: 'not_found' };
  }
  throw new Error(`deleteFlow: unexpected failed condition at ${result.failedIndex}.`);
}
