import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  isUuid,
  type FlowEditedAt,
  type SyncedKey,
  withServicePair,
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
          editedAt: storedTimes(Object.keys({ ...input.facts, ...input.details }), clampEditedAt(editedAt, now), now),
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

/** A device clock may run this far ahead of the server's before its edit time is cut back (#1096). */
export const EDIT_TIME_SKEW_MS = 5 * 60 * 1000;

const SERVICE_PAIR = withServicePair(['serviceStatus']);

/** Cuts each incoming time to `now + 5 minutes`, so a device with a future clock cannot lock a field. */
export function clampEditedAt(editedAt: FlowEditedAt | undefined, now: string): FlowEditedAt {
  const cap = new Date(new Date(now).getTime() + EDIT_TIME_SKEW_MS).toISOString();
  const out: Record<string, string> = {};
  for (const [key, time] of Object.entries(editedAt ?? {})) {
    out[key] = time < cap ? time : cap;
  }
  return out as FlowEditedAt;
}

/**
 * The time to store for each written key: the clamped incoming time, or the server's `now` for a key
 * sent without one (an old build, #1096). When both keys of the service pair are written they share
 * one time, the later of the two.
 */
export function storedTimes(keys: string[], clamped: FlowEditedAt, now: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    out[key] = clamped[key as keyof FlowEditedAt] ?? now;
  }
  const pair = keys.filter((key) => SERVICE_PAIR.has(key as SyncedKey));
  if (pair.length === 2) {
    const later = pair.map((key) => out[key] as string).reduce((a, b) => (a > b ? a : b));
    for (const key of pair) {
      out[key] = later;
    }
  }
  return out;
}

export interface FlowUpdate {
  updateExpression: string;
  conditionExpression: string;
  names: Record<string, string>;
  values: Record<string, unknown>;
  /** How many of the changes will be written. 0 means every key was older than its stored time. */
  written: number;
}

/**
 * Builds the Update for updateFlow (#1096). A key is skipped when the request has a time for it, a
 * time is stored, and the incoming one is older. When any written key carries a time, the whole
 * merged `editedAt` map is written and a numeric `rev` is the lock: the write needs `rev` to be what
 * we read (or still absent). That is one fixed-size condition however many keys there are, because
 * DynamoDB caps an expression at 4 KB.
 */
export function buildFlowUpdate(
  flow: FlowItem,
  changes: Record<string, unknown>,
  editedAt: FlowEditedAt | undefined,
  now: string,
  userId: string,
): FlowUpdate {
  const ref = refGsi(userId, 'FLOW', flow.id);
  const names: Record<string, string> = {
    '#updatedAt': 'updatedAt',
    '#updatedBy': 'updatedBy',
    '#gsi1pk': 'gsi1pk',
    '#gsi1sk': 'gsi1sk',
  };
  const values: Record<string, unknown> = {
    ':now': now,
    ':by': userId,
    ':gsi1pk': ref.gsi1pk,
    ':gsi1sk': ref.gsi1sk,
  };
  const sets = ['#updatedAt = :now', '#updatedBy = :by', '#gsi1pk = :gsi1pk', '#gsi1sk = :gsi1sk'];
  const clamped = clampEditedAt(editedAt, now);
  const keys = Object.keys(changes);
  // An incoming time older than the stored one skips the key. A key sent without a time is not
  // skipped, except under the pair rule. If one key of the service pair is skipped, both are. A pair
  // key sent alone is compared with the later of the pair's two stored times, since they move together.
  // Stored times are always toISOString() text (this code writes them), so comparing strings is valid.
  const pairKeysInPatch = keys.filter((key) => SERVICE_PAIR.has(key as SyncedKey));
  const pairStored = [...SERVICE_PAIR]
    .map((key) => flow.editedAt?.[key])
    .filter((time): time is string => time !== undefined)
    .reduce<string | undefined>((a, b) => (a === undefined || b > a ? b : a), undefined);
  const skipped = new Set(
    keys.filter((key) => {
      if (pairKeysInPatch.length === 1 && pairKeysInPatch[0] === key) {
        const time = clamped[key as keyof FlowEditedAt] ?? now;
        return pairStored !== undefined && time < pairStored;
      }
      const incoming = clamped[key as keyof FlowEditedAt];
      const seen = flow.editedAt?.[key as keyof FlowEditedAt];
      return incoming !== undefined && seen !== undefined && incoming < seen;
    }),
  );
  if (keys.some((key) => skipped.has(key) && SERVICE_PAIR.has(key as SyncedKey))) {
    for (const key of keys) {
      if (SERVICE_PAIR.has(key as SyncedKey)) {
        skipped.add(key);
      }
    }
  }
  const writing = keys.filter((key) => !skipped.has(key));
  const times = storedTimes(writing, clamped, now);
  const merged: Record<string, string> = { ...flow.editedAt, ...times };
  for (const key of writing) {
    names[`#${key}`] = key;
    values[`:${key}`] = changes[key];
    sets.push(`#${key} = :${key}`);
  }
  const written = writing.length;
  const conditions = ['attribute_exists(pk)', 'attribute_not_exists(deletedAt)'];
  if (written > 0) {
    // Every write carries times, so every write takes the rev lock.
    names['#editedAt'] = 'editedAt';
    names['#rev'] = 'rev';
    values[':editedAt'] = merged;
    values[':zero'] = 0;
    values[':one'] = 1;
    sets.push('#editedAt = :editedAt', '#rev = if_not_exists(#rev, :zero) + :one');
    if (flow.rev === undefined) {
      conditions.push('attribute_not_exists(#rev)');
    } else {
      values[':readRev'] = flow.rev;
      conditions.push('#rev = :readRev');
    }
  }
  return {
    updateExpression: `SET ${sets.join(', ')}`,
    conditionExpression: conditions.join(' AND '),
    names,
    values,
    written,
  };
}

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
        const built = buildFlowUpdate(
          flow,
          { ...input.facts, ...input.details },
          editedAt,
          clock.now().toISOString(),
          caller.userId,
        );
        if (built.written === 0) {
          throw new Unchanged(found);
        }
        const items: TransactItem[] = [
          {
            Update: {
              TableName: table,
              Key: flowKey(flow.ownerId, id),
              UpdateExpression: built.updateExpression,
              ConditionExpression: built.conditionExpression,
              ExpressionAttributeNames: built.names,
              ExpressionAttributeValues: built.values,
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
        // Every write holds the rev lock, so a failed flow condition means "read again". If the person
        // is deleted on the 3rd attempt the answer is busy (503), and the client's next PATCH gets 404.
        return { items, value: role, retryOn: [UPDATE_FLOW] };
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
