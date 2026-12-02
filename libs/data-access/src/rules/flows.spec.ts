import { randomUUID } from 'node:crypto';
import { FLOW_DETAIL_MAX_LENGTH, FLOW_DETAIL_TEXT_KEYS, SYNCED_KEYS } from '@griever/shared';
import { DeleteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

import { fixedClock } from '../clock.js';
import { emptyDetails, encodeFlow, type FlowItem } from '../items/flowItem.js';
import { encodeProfile, getProfile } from '../items/profileItem.js';
import { flowGuardKey, flowKey, memberOfKey, profileKey } from '../keys.js';
import { getLive } from '../read.js';
import {
  createTables,
  doc,
  dropTables,
  rawPut,
  table,
  up,
} from '../testing/localTable.js';
import { buildFlowUpdate, createFlow, listFlows, updateFlow } from './flows.js';

const clock = fixedClock('2026-10-24T00:00:00.000Z');
const OWNER = 'user_owner1';
const MEMBER = 'user_member1';
const STRANGER = 'user_stranger1';
const FLOW_ID = '22222222-2222-4222-8222-222222222222';

const caller = (userId: string) => ({
  userId,
  email: 'someone@example.test',
  emailVerified: true,
});

const flow = (ownerId: string, id: string): FlowItem => ({
  id,
  ownerId,
  facts: {
    personName: 'Grandma',
    dateOfPassing: null,
    serviceDate: null,
    obituaryUrl: null,
    obituaryPublisher: null,
    serviceReady: false,
  },
  details: emptyDetails(),
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  updatedBy: ownerId,
});

describe.runIf(up)('listFlows on DynamoDB Local', () => {
  beforeAll(async () => {
    await createTables();
    await rawPut(encodeFlow(flow(OWNER, FLOW_ID)));
    await rawPut({
      ...memberOfKey(MEMBER),
      entity: 'MEMBER_OF',
      ownerId: OWNER,
    });
  });
  afterAll(dropTables);

  it('gives the owner their own people as owner', async () => {
    const records = await listFlows(doc, table, caller(OWNER), clock);
    expect(records.map((r) => [r.id, r.role])).toEqual([[FLOW_ID, 'owner']]);
  });

  it("gives a member the owner's people as member", async () => {
    const records = await listFlows(doc, table, caller(MEMBER), clock);
    expect(records.map((r) => [r.id, r.role])).toEqual([[FLOW_ID, 'member']]);
  });

  it('gives a stranger nothing', async () => {
    expect(await listFlows(doc, table, caller(STRANGER), clock)).toEqual([]);
  });
});

const facts = flow(OWNER, FLOW_ID).facts;
const at = '2026-10-01T00:00:00.000Z';
const profile = (
  userId: string,
  accountType: 'owner' | 'member',
  version = 1,
) =>
  encodeProfile({ userId, accountType, version, createdAt: at, updatedAt: at });

async function expectNothingWritten(userId: string, id: string) {
  expect(await getLive(doc, table, flowKey(userId, id), clock)).toBeUndefined();
  expect(await getLive(doc, table, flowGuardKey(id), clock)).toBeUndefined();
}

describe.runIf(up)('createFlow on DynamoDB Local', () => {
  beforeAll(createTables);
  afterAll(dropTables);

  it('lets an owner create a person and bumps the profile version', async () => {
    await rawPut(profile('user_c_owner', 'owner', 3));
    const id = randomUUID();
    const result = await createFlow(
      doc,
      table,
      caller('user_c_owner'),
      id,
      facts,
      clock,
    );
    expect(result).toEqual({
      ok: true,
      value: expect.objectContaining({ id, role: 'owner' }),
    });
    expect((await getProfile(doc, table, 'user_c_owner', clock))?.version).toBe(
      4,
    );
  });

  it('creates the profile as owner when there is none', async () => {
    const result = await createFlow(
      doc,
      table,
      caller('user_c_new'),
      randomUUID(),
      facts,
      clock,
    );
    expect(result.ok).toBe(true);
    const created = await getProfile(doc, table, 'user_c_new', clock);
    expect(created).toMatchObject({ accountType: 'owner', version: 1 });
  });

  it('refuses a member and writes nothing (C11)', async () => {
    await rawPut(profile('user_c_member', 'member'));
    await rawPut({
      ...memberOfKey('user_c_member'),
      entity: 'MEMBER_OF',
      ownerId: OWNER,
    });
    const id = randomUUID();
    const result = await createFlow(
      doc,
      table,
      caller('user_c_member'),
      id,
      facts,
      clock,
    );
    expect(result).toEqual({ ok: false, code: 'forbidden' });
    await expectNothingWritten('user_c_member', id);
  });

  it('refuses a user with only a MEMBER_OF item (C11)', async () => {
    await rawPut({
      ...memberOfKey('user_c_memberof'),
      entity: 'MEMBER_OF',
      ownerId: OWNER,
    });
    const id = randomUUID();
    const result = await createFlow(
      doc,
      table,
      caller('user_c_memberof'),
      id,
      facts,
      clock,
    );
    expect(result).toEqual({ ok: false, code: 'forbidden' });
    await expectNothingWritten('user_c_memberof', id);
  });

  it("refuses a user with only accountType 'member' (C11)", async () => {
    await rawPut(profile('user_c_typeonly', 'member'));
    const id = randomUUID();
    const result = await createFlow(
      doc,
      table,
      caller('user_c_typeonly'),
      id,
      facts,
      clock,
    );
    expect(result).toEqual({ ok: false, code: 'forbidden' });
    await expectNothingWritten('user_c_typeonly', id);
  });

  it('gives taken when another owner already has the id (#942)', async () => {
    const id = randomUUID();
    expect(
      (await createFlow(doc, table, caller('user_c_first'), id, facts, clock))
        .ok,
    ).toBe(true);
    const result = await createFlow(
      doc,
      table,
      caller('user_c_second'),
      id,
      facts,
      clock,
    );
    expect(result).toEqual({ ok: false, code: 'taken' });
    expect(
      await getLive(doc, table, flowKey('user_c_second', id), clock),
    ).toBeUndefined();
  });

  it('gives conflict, never taken, when the caller already has the id (#942)', async () => {
    const id = randomUUID();
    expect((await createFlow(doc, table, caller('user_c_again'), id, facts, clock)).ok).toBe(true);
    expect(await createFlow(doc, table, caller('user_c_again'), id, facts, clock)).toEqual({
      ok: false,
      code: 'conflict',
    });
  });

  it('gives invalid for bad facts or a bad id', async () => {
    const tooLong = { ...facts, personName: 'x'.repeat(201) };
    expect(
      await createFlow(doc, table, caller(OWNER), randomUUID(), tooLong, clock),
    ).toEqual({ ok: false, code: 'invalid' });
    expect(
      await createFlow(doc, table, caller(OWNER), 'not-a-uuid', facts, clock),
    ).toEqual({ ok: false, code: 'invalid' });
  });

  it('reads again and succeeds when the profile version moves mid-write', async () => {
    await rawPut(profile('user_c_race', 'owner', 5));
    const attempts: number[] = [];
    const result = await createFlow(
      doc,
      table,
      caller('user_c_race'),
      randomUUID(),
      facts,
      clock,
      {
        beforeCommit: async (attempt) => {
          attempts.push(attempt);
          if (attempt === 1) {
            await doc.send(
              new UpdateCommand({
                TableName: table,
                Key: profileKey('user_c_race'),
                UpdateExpression: 'SET #version = #version + :one',
                ExpressionAttributeNames: { '#version': 'version' },
                ExpressionAttributeValues: { ':one': 1 },
              }),
            );
          }
        },
        sleep: async () => undefined,
      },
    );
    expect(result.ok).toBe(true);
    // Two attempts: the first failed on the version check. One attempt would mean the check is gone.
    expect(attempts).toEqual([1, 2]);
    expect((await getProfile(doc, table, 'user_c_race', clock))?.version).toBe(
      7,
    );
  });
});

describe.runIf(up)('updateFlow on DynamoDB Local', () => {
  const U_OWNER = 'user_u_owner';
  const U_MEMBER = 'user_u_member';
  const seed = async () => {
    const id = randomUUID();
    await rawPut(encodeFlow(flow(U_OWNER, id)));
    return id;
  };
  const stored = async (id: string) =>
    getLive(doc, table, flowKey(U_OWNER, id), clock);

  beforeAll(async () => {
    await createTables();
    await rawPut({
      ...memberOfKey(U_MEMBER),
      entity: 'MEMBER_OF',
      ownerId: U_OWNER,
    });
  });
  afterAll(dropTables);

  it('lets the owner change facts and records who did it', async () => {
    const id = await seed();
    const result = await updateFlow(
      doc,
      table,
      caller(U_OWNER),
      id,
      { serviceReady: true },
      clock,
    );
    expect(result).toEqual({
      ok: true,
      value: expect.objectContaining({ id, role: 'owner', updatedBy: U_OWNER }),
    });
    expect(await stored(id)).toMatchObject({
      serviceReady: true,
      personName: 'Grandma',
      gsi1pk: `REF#${U_OWNER}`,
    });
  });

  it("lets a member change the owner's person", async () => {
    const id = await seed();
    const result = await updateFlow(
      doc,
      table,
      caller(U_MEMBER),
      id,
      { serviceDate: '3 Nov' },
      clock,
    );
    expect(result).toEqual({
      ok: true,
      value: expect.objectContaining({ role: 'member', updatedBy: U_MEMBER }),
    });
    expect(await stored(id)).toMatchObject({
      serviceDate: '3 Nov',
      updatedBy: U_MEMBER,
      gsi1pk: `REF#${U_MEMBER}`,
    });
  });

  it('gives not_found to a stranger and to an unknown id, and changes nothing', async () => {
    const id = await seed();
    const before = await stored(id);
    expect(
      await updateFlow(
        doc,
        table,
        caller('user_u_stranger'),
        id,
        { serviceReady: true },
        clock,
      ),
    ).toEqual({ ok: false, code: 'not_found' });
    expect(
      await updateFlow(
        doc,
        table,
        caller(U_OWNER),
        randomUUID(),
        { serviceReady: true },
        clock,
      ),
    ).toEqual({ ok: false, code: 'not_found' });
    expect(await stored(id)).toEqual(before);
  });

  it('gives not_found to a soft-deleted person', async () => {
    const id = randomUUID();
    await rawPut(
      encodeFlow({
        ...flow(U_OWNER, id),
        deletedAt: '2026-10-20T00:00:00.000Z',
      }),
    );
    expect(
      await updateFlow(
        doc,
        table,
        caller(U_OWNER),
        id,
        { serviceReady: true },
        clock,
      ),
    ).toEqual({ ok: false, code: 'not_found' });
  });

  it('gives not_found when the member is removed mid-write, and changes nothing', async () => {
    const id = await seed();
    const before = await stored(id);
    const result = await updateFlow(
      doc,
      table,
      caller(U_MEMBER),
      id,
      { serviceReady: true },
      clock,
      {
        beforeCommit: async () => {
          await doc.send(
            new DeleteCommand({ TableName: table, Key: memberOfKey(U_MEMBER) }),
          );
        },
      },
    );
    expect(result).toEqual({ ok: false, code: 'not_found' });
    expect(await stored(id)).toEqual(before);
    await rawPut({
      ...memberOfKey(U_MEMBER),
      entity: 'MEMBER_OF',
      ownerId: U_OWNER,
    });
  });

  it('refuses any key that is not a fact', async () => {
    const id = await seed();
    for (const patch of [
      { ownerId: 'user_x' },
      { id: randomUUID() },
      { createdAt: 'x' },
      { updatedAt: 'x' },
      { updatedBy: 'x' },
      { deletedAt: 'x' },
    ]) {
      expect(
        await updateFlow(doc, table, caller(U_OWNER), id, patch, clock),
      ).toEqual({ ok: false, code: 'invalid' });
    }
  });
});

describe.runIf(up)('detail keys on DynamoDB Local', () => {
  const D_OWNER = 'user_d_owner';
  const D_MEMBER = 'user_d_member';
  const D_STRANGER = 'user_d_stranger';

  beforeAll(async () => {
    await createTables();
    await rawPut(profile(D_OWNER, 'owner'));
    await rawPut(profile(D_MEMBER, 'member'));
    await rawPut({
      ...memberOfKey(D_MEMBER),
      entity: 'MEMBER_OF',
      ownerId: D_OWNER,
    });
  });
  afterAll(dropTables);

  it('stores details on create, and the owner list returns them', async () => {
    const id = randomUUID();
    const result = await createFlow(
      doc,
      table,
      caller(D_OWNER),
      id,
      { ...facts, serviceTime: '2pm', burialPrivate: true, thanksMessage: '' },
      clock,
    );
    expect(result.ok).toBe(true);
    const [record] = await listFlows(doc, table, caller(D_OWNER), clock);
    expect(record?.details).toMatchObject({
      serviceTime: '2pm',
      burialPrivate: true,
      thanksMessage: '',
      servicePlace: null,
      personStatus: null,
    });
  });

  it("lets a member set serviceTime and the owner's list shows it", async () => {
    const id = randomUUID();
    await rawPut(encodeFlow(flow(D_OWNER, id)));
    const result = await updateFlow(
      doc,
      table,
      caller(D_MEMBER),
      id,
      { serviceTime: '10:30 am' },
      clock,
    );
    expect(result).toEqual({
      ok: true,
      value: expect.objectContaining({
        role: 'member',
        details: expect.objectContaining({ serviceTime: '10:30 am' }),
      }),
    });
    const listed = await listFlows(doc, table, caller(D_OWNER), clock);
    expect(listed.find((r) => r.id === id)?.details.serviceTime).toBe(
      '10:30 am',
    );
  });

  it('updates with only detail keys and leaves the facts alone', async () => {
    const id = randomUUID();
    await rawPut(encodeFlow(flow(D_OWNER, id)));
    await updateFlow(
      doc,
      table,
      caller(D_OWNER),
      id,
      { servicePlace: 'Chapel', serviceStatus: 'ready' },
      clock,
    );
    const stored = await getLive(doc, table, flowKey(D_OWNER, id), clock);
    expect(stored).toMatchObject({
      servicePlace: 'Chapel',
      serviceStatus: 'ready',
      personName: 'Grandma',
    });
  });

  it('stores check keys from a patch and returns them, null for the ones nobody wrote (#1080)', async () => {
    const id = randomUUID();
    await rawPut(encodeFlow(flow(D_OWNER, id)));
    const result = await updateFlow(
      doc,
      table,
      caller(D_MEMBER),
      id,
      { checkCustody: 'done', checkEulogy: 'not_applicable' },
      clock,
    );
    expect(result.ok).toBe(true);
    // A later patch for another item leaves the first two alone; null clears an item.
    await updateFlow(doc, table, caller(D_OWNER), id, { checkReception: 'done', checkEulogy: null }, clock);
    const listed = await listFlows(doc, table, caller(D_OWNER), clock);
    expect(listed.find((r) => r.id === id)?.details).toMatchObject({
      checkCustody: 'done',
      checkEulogy: null,
      checkReception: 'done',
      checkPronouncement: null,
    });
  });

  it('refuses a member create and writes nothing (C11)', async () => {
    const id = randomUUID();
    expect(
      await createFlow(
        doc,
        table,
        caller(D_MEMBER),
        id,
        { ...facts, serviceTime: '2pm' },
        clock,
      ),
    ).toEqual({ ok: false, code: 'forbidden' });
    await expectNothingWritten(D_OWNER, id);
    await expectNothingWritten(D_MEMBER, id);
  });

  it('gives a stranger no list and not_found on update', async () => {
    const id = randomUUID();
    await rawPut(encodeFlow(flow(D_OWNER, id)));
    expect(await listFlows(doc, table, caller(D_STRANGER), clock)).toEqual([]);
    expect(
      await updateFlow(
        doc,
        table,
        caller(D_STRANGER),
        id,
        { serviceTime: 'x' },
        clock,
      ),
    ).toEqual({ ok: false, code: 'not_found' });
    const stored = await getLive(doc, table, flowKey(D_OWNER, id), clock);
    expect(stored?.['serviceTime']).toBeNull();
  });

  it('refuses forbidden, unknown and too-long detail keys without writing', async () => {
    const id = randomUUID();
    await rawPut(encodeFlow(flow(D_OWNER, id)));
    for (const patch of [
      { messageOverride: 'x' },
      { selectedContactIds: [] },
      { notAKey: 'x' },
      { serviceTime: 'x'.repeat(101) },
      { serviceTime: 'ok', draft: 'x' },
    ]) {
      expect(
        await updateFlow(doc, table, caller(D_OWNER), id, patch, clock),
      ).toEqual({ ok: false, code: 'invalid' });
    }
    const stored = await getLive(doc, table, flowKey(D_OWNER, id), clock);
    expect(stored?.['serviceTime']).toBeNull();
    expect(
      await createFlow(
        doc,
        table,
        caller(D_OWNER),
        randomUUID(),
        { ...facts, recipientsNotified: [] },
        clock,
      ),
    ).toEqual({ ok: false, code: 'invalid' });
  });

  it('writes and reads back a max-size item', async () => {
    const id = randomUUID();
    const big: Record<string, string> = {};
    for (const key of FLOW_DETAIL_TEXT_KEYS) {
      big[key] = '一'.repeat(FLOW_DETAIL_MAX_LENGTH[key]);
    }
    // The pronoun and the two lists only accept valid values (#772).
    big['obituaryPronoun'] = 'they';
    big['obituarySurvivorList'] = JSON.stringify([{ name: '一'.repeat(20), city: '一'.repeat(10), relation: 'child' }]);
    big['obituaryPrecededList'] = JSON.stringify([{ name: '一'.repeat(20), city: '一'.repeat(10), relation: 'spouse' }]);
    expect(
      (await createFlow(doc, table, caller(D_OWNER), id, { ...facts, ...big }, clock))
        .ok,
    ).toBe(true);
    const listed = await listFlows(doc, table, caller(D_OWNER), clock);
    expect(listed.find((r) => r.id === id)?.details).toMatchObject(big);
  });

  it('leaves every other key alone when one key is patched', async () => {
    const id = randomUUID();
    await rawPut(
      encodeFlow({
        ...flow(D_OWNER, id),
        details: {
          ...emptyDetails(),
          serviceTime: '2pm',
          personStatus: 'ready',
          burialPrivate: true,
          serviceMessage: '',
        },
      }),
    );
    await updateFlow(doc, table, caller(D_MEMBER), id, { servicePlace: 'Chapel' }, clock);
    await updateFlow(doc, table, caller(D_OWNER), id, { obituaryCity: 'X' }, clock);
    const listed = await listFlows(doc, table, caller(D_OWNER), clock);
    const record = listed.find((r) => r.id === id);
    expect(record?.details).toEqual({
      ...emptyDetails(),
      serviceTime: '2pm',
      personStatus: 'ready',
      burialPrivate: true,
      serviceMessage: '',
      servicePlace: 'Chapel',
      obituaryCity: 'X',
    });
    expect(record?.facts).toEqual(facts);
  });
});

// Per-key edit times (#1096): an older edit never overwrites a newer one.
describe.runIf(up)('edit times on DynamoDB Local', () => {
  const E_OWNER = 'user_e_owner';
  const E_MEMBER = 'user_e_member';
  const T1 = '2026-10-10T10:00:00.000Z';
  const T2 = '2026-10-10T11:00:00.000Z';
  const T3 = '2026-10-10T12:00:00.000Z';
  const SEEDED_AT = '2026-10-01T00:00:00.000Z';

  const seed = async (editedAt?: FlowItem['editedAt']) => {
    const id = randomUUID();
    await rawPut(encodeFlow({ ...flow(E_OWNER, id), ...(editedAt ? { editedAt } : {}) }));
    return id;
  };
  const stored = (id: string) => getLive(doc, table, flowKey(E_OWNER, id), clock);

  beforeAll(async () => {
    await createTables();
    await rawPut({ ...memberOfKey(E_MEMBER), entity: 'MEMBER_OF', ownerId: E_OWNER });
  });
  afterAll(dropTables);

  it('skips a key whose incoming time is older, keeps the value, and answers the current record', async () => {
    const id = await seed({ personName: T2 });
    const result = await updateFlow(doc, table, caller(E_OWNER), id, { personName: 'Older' }, clock, {}, { personName: T1 });
    expect(result).toEqual({
      ok: true,
      value: expect.objectContaining({ id, facts: expect.objectContaining({ personName: 'Grandma' }) }),
    });
    expect(await stored(id)).toMatchObject({ personName: 'Grandma', updatedAt: SEEDED_AT, editedAt: { personName: T2 } });
  });

  it('answers without a write when every key is skipped: updatedAt does not move', async () => {
    const id = await seed({ personName: T2, serviceReady: T2 });
    const result = await updateFlow(
      doc, table, caller(E_OWNER), id,
      { personName: 'Older', serviceReady: true },
      clock, {}, { personName: T1, serviceReady: T1 },
    );
    expect(result).toEqual({ ok: true, value: expect.objectContaining({ updatedAt: SEEDED_AT, updatedBy: E_OWNER }) });
    expect(await stored(id)).toMatchObject({ updatedAt: SEEDED_AT, serviceReady: false });
  });

  it('writes a key whose incoming time is newer and stores the new time', async () => {
    const id = await seed({ personName: T1 });
    const result = await updateFlow(doc, table, caller(E_OWNER), id, { personName: 'Newer' }, clock, {}, { personName: T2 });
    expect(result).toEqual({ ok: true, value: expect.objectContaining({ facts: expect.objectContaining({ personName: 'Newer' }) }) });
    expect(await stored(id)).toMatchObject({ personName: 'Newer', editedAt: { personName: T2 }, updatedAt: clock.now().toISOString() });
  });

  it('writes a key whose incoming time equals the stored one', async () => {
    const id = await seed({ personName: T2 });
    await updateFlow(doc, table, caller(E_OWNER), id, { personName: 'Same time' }, clock, {}, { personName: T2 });
    expect(await stored(id)).toMatchObject({ personName: 'Same time', editedAt: { personName: T2 } });
  });

  it('writes a key with no stored time, and creates the map', async () => {
    const id = await seed();
    await updateFlow(doc, table, caller(E_OWNER), id, { personName: 'First time' }, clock, {}, { personName: T1 });
    expect(await stored(id)).toMatchObject({ personName: 'First time', editedAt: { personName: T1 } });
  });

  it('adds a time for a second key without touching the first', async () => {
    const id = await seed({ personName: T3 });
    await updateFlow(doc, table, caller(E_OWNER), id, { serviceReady: true }, clock, {}, { serviceReady: T1 });
    expect(await stored(id)).toMatchObject({ serviceReady: true, editedAt: { personName: T3, serviceReady: T1 } });
  });

  const NOW = clock.now().toISOString();
  const IN_5_MIN = '2026-10-24T00:05:00.000Z';

  it('without editedAt, always writes, and stamps the server time on each written key', async () => {
    const id = await seed({ personName: T3, serviceNotes: T3 });
    const result = await updateFlow(doc, table, caller(E_OWNER), id, { personName: 'Old client' }, clock);
    expect(result.ok).toBe(true);
    expect(await stored(id)).toMatchObject({
      personName: 'Old client',
      editedAt: { personName: NOW, serviceNotes: T3 },
      updatedAt: NOW,
      rev: 1,
    });
  });

  it('stamps the server time on a key sent without a time, next to one sent with a time', async () => {
    const id = await seed();
    await updateFlow(doc, table, caller(E_OWNER), id, { personName: 'A', serviceNotes: 'B' }, clock, {}, { personName: T1 });
    expect(await stored(id)).toMatchObject({ editedAt: { personName: T1, serviceNotes: NOW } });
  });

  it('lets a later timed edit with an older time lose to an untimed write', async () => {
    const id = await seed({ personName: T1 });
    await updateFlow(doc, table, caller(E_OWNER), id, { personName: 'Old phone' }, clock);
    const result = await updateFlow(doc, table, caller(E_OWNER), id, { personName: 'Slow web' }, clock, {}, { personName: T3 });
    expect(result).toEqual({ ok: true, value: expect.objectContaining({ facts: expect.objectContaining({ personName: 'Old phone' }) }) });
  });

  it('cuts a far-future time to now plus 5 minutes, then lets a later normal edit write', async () => {
    const id = await seed();
    await updateFlow(doc, table, caller(E_OWNER), id, { personName: 'Future' }, clock, {}, { personName: '2099-01-01T00:00:00.000Z' });
    expect(await stored(id)).toMatchObject({ personName: 'Future', editedAt: { personName: IN_5_MIN } });
    const older = await updateFlow(doc, table, caller(E_OWNER), id, { personName: 'Inside window' }, clock, {}, { personName: '2026-10-24T00:04:00.000Z' });
    expect(older.ok && older.value.facts.personName).toBe('Future');
    // Ten minutes later on the server clock, a normal edit made after the cut-off time writes.
    const later = fixedClock('2026-10-24T00:10:00.000Z');
    await updateFlow(doc, table, caller(E_OWNER), id, { personName: 'After window' }, later, {}, { personName: '2026-10-24T00:09:00.000Z' });
    expect(await stored(id)).toMatchObject({ personName: 'After window', editedAt: { personName: '2026-10-24T00:09:00.000Z' } });
  });

  it('skips serviceStatus and serviceReady together when one is older', async () => {
    const id = await seed({ serviceStatus: T2, serviceReady: T1 });
    const result = await updateFlow(
      doc, table, caller(E_OWNER), id,
      { serviceStatus: 'ready', serviceReady: true, serviceNotes: 'x' },
      clock, {}, { serviceStatus: T1, serviceReady: T3, serviceNotes: T1 },
    );
    expect(result).toEqual({ ok: true, value: expect.objectContaining({ facts: expect.objectContaining({ serviceReady: false }) }) });
    expect(await stored(id)).toMatchObject({
      serviceReady: false,
      serviceStatus: null,
      serviceNotes: 'x',
      editedAt: { serviceStatus: T2, serviceReady: T1, serviceNotes: T1 },
    });
  });

  it('skips a lone serviceReady when a newer serviceStatus is stored', async () => {
    const id = await seed({ serviceStatus: T3, serviceReady: T1 });
    const result = await updateFlow(doc, table, caller(E_OWNER), id, { serviceReady: true }, clock, {}, { serviceReady: T2 });
    expect(result).toEqual({ ok: true, value: expect.objectContaining({ facts: expect.objectContaining({ serviceReady: false }) }) });
    expect(await stored(id)).toMatchObject({ serviceReady: false, updatedAt: SEEDED_AT, editedAt: { serviceStatus: T3, serviceReady: T1 } });
  });

  it('writes a lone serviceStatus that is newer than both stored times, with its own time', async () => {
    const id = await seed({ serviceStatus: T1, serviceReady: T2 });
    await updateFlow(doc, table, caller(E_OWNER), id, { serviceStatus: 'ready' }, clock, {}, { serviceStatus: T3 });
    expect(await stored(id)).toMatchObject({ serviceStatus: 'ready', editedAt: { serviceStatus: T3, serviceReady: T2 } });
  });

  it('skips both pair keys when one is timed and older and the other has no time', async () => {
    const id = await seed({ serviceStatus: T2, serviceReady: T2 });
    const result = await updateFlow(
      doc, table, caller(E_OWNER), id,
      { serviceStatus: 'ready', serviceReady: true },
      clock, {}, { serviceStatus: T1 },
    );
    expect(result).toEqual({ ok: true, value: expect.objectContaining({ facts: expect.objectContaining({ serviceReady: false }) }) });
    expect(await stored(id)).toMatchObject({ serviceReady: false, serviceStatus: null, updatedAt: SEEDED_AT });
  });

  it('answers busy when another writer bumps rev on every attempt, and leaves the item as it was', async () => {
    const id = await seed({ personName: T1 });
    const result = await updateFlow(
      doc, table, caller(E_OWNER), id, { personName: 'Never lands' }, clock,
      {
        sleep: async () => undefined,
        beforeCommit: async () => {
          await doc.send(
            new UpdateCommand({
              TableName: table,
              Key: flowKey(E_OWNER, id),
              UpdateExpression: 'SET rev = if_not_exists(rev, :zero) + :one',
              ExpressionAttributeValues: { ':zero': 0, ':one': 1 },
            }),
          );
        },
      },
      { personName: T2 },
    );
    expect(result).toEqual({ ok: false, code: 'busy' });
    expect(await stored(id)).toMatchObject({ personName: 'Grandma', updatedAt: SEEDED_AT, editedAt: { personName: T1 }, rev: 3 });
  });

  it('writes serviceStatus and serviceReady together with the later time', async () => {
    const id = await seed({ serviceStatus: T1, serviceReady: T1 });
    await updateFlow(
      doc, table, caller(E_OWNER), id,
      { serviceStatus: 'ready', serviceReady: true },
      clock, {}, { serviceStatus: T2, serviceReady: T3 },
    );
    expect(await stored(id)).toMatchObject({ serviceReady: true, serviceStatus: 'ready', editedAt: { serviceStatus: T3, serviceReady: T3 } });
  });

  it('gives both pair keys the server time when they are written without times', async () => {
    const id = await seed();
    await updateFlow(doc, table, caller(E_OWNER), id, { serviceStatus: 'ready', serviceReady: true }, clock);
    expect(await stored(id)).toMatchObject({ editedAt: { serviceStatus: NOW, serviceReady: NOW } });
  });

  it('in one patch, skips the older key and writes the others', async () => {
    const id = await seed({ personName: T2 });
    const result = await updateFlow(
      doc, table, caller(E_OWNER), id,
      { personName: 'Older', serviceReady: true, serviceNotes: 'Bring chairs' },
      clock, {}, { personName: T1, serviceReady: T1 },
    );
    expect(result).toEqual({
      ok: true,
      value: expect.objectContaining({
        facts: expect.objectContaining({ personName: 'Grandma', serviceReady: true }),
        details: expect.objectContaining({ serviceNotes: 'Bring chairs' }),
      }),
    });
    expect(await stored(id)).toMatchObject({
      personName: 'Grandma',
      serviceReady: true,
      serviceNotes: 'Bring chairs',
      updatedAt: clock.now().toISOString(),
      editedAt: { personName: T2, serviceReady: T1 },
    });
  });

  it('applies the same rule for a member', async () => {
    const id = await seed({ personName: T2 });
    const result = await updateFlow(doc, table, caller(E_MEMBER), id, { personName: 'Older' }, clock, {}, { personName: T1 });
    expect(result).toEqual({ ok: true, value: expect.objectContaining({ role: 'member', facts: expect.objectContaining({ personName: 'Grandma' }) }) });
  });

  it('runs again when a newer edit lands between the read and the write, and then skips the key', async () => {
    const id = await seed({ personName: T1 });
    const result = await updateFlow(
      doc, table, caller(E_OWNER), id, { personName: 'Middle' }, clock,
      {
        sleep: async () => undefined,
        beforeCommit: async (attempt) => {
          if (attempt === 1) {
            await doc.send(
              new UpdateCommand({
                TableName: table,
                Key: flowKey(E_OWNER, id),
                UpdateExpression: 'SET personName = :n, editedAt.personName = :t, rev = if_not_exists(rev, :zero) + :one',
                ExpressionAttributeValues: { ':n': 'Latest', ':t': T3, ':zero': 0, ':one': 1 },
              }),
            );
          }
        },
      },
      { personName: T2 },
    );
    expect(result).toEqual({ ok: true, value: expect.objectContaining({ facts: expect.objectContaining({ personName: 'Latest' }) }) });
    expect(await stored(id)).toMatchObject({ personName: 'Latest', editedAt: { personName: T3 } });
  });

  it('keeps the times of both writers when another writer changes the map between the read and the write', async () => {
    const id = await seed({ personName: T1 });
    const result = await updateFlow(
      doc, table, caller(E_OWNER), id, { personName: 'Mine' }, clock,
      {
        sleep: async () => undefined,
        beforeCommit: async (attempt) => {
          if (attempt === 1) {
            await doc.send(
              new UpdateCommand({
                TableName: table,
                Key: flowKey(E_OWNER, id),
                UpdateExpression: 'SET serviceReady = :v, editedAt.serviceReady = :t, rev = if_not_exists(rev, :zero) + :one',
                ExpressionAttributeValues: { ':v': true, ':t': T3, ':zero': 0, ':one': 1 },
              }),
            );
          }
        },
      },
      { personName: T2 },
    );
    expect(result).toEqual({ ok: true, value: expect.objectContaining({ facts: expect.objectContaining({ personName: 'Mine', serviceReady: true }) }) });
    expect(await stored(id)).toMatchObject({ personName: 'Mine', serviceReady: true, editedAt: { personName: T2, serviceReady: T3 }, rev: 2 });
  });

  it('gives not_found when the person is soft-deleted between the read and the write, with editedAt', async () => {
    const id = await seed({ personName: T1 });
    const result = await updateFlow(
      doc, table, caller(E_OWNER), id, { personName: 'Late' }, clock,
      {
        sleep: async () => undefined,
        beforeCommit: async () => {
          await doc.send(
            new UpdateCommand({
              TableName: table,
              Key: flowKey(E_OWNER, id),
              UpdateExpression: 'SET deletedAt = :d',
              ExpressionAttributeValues: { ':d': '2026-10-20T00:00:00.000Z' },
            }),
          );
        },
      },
      { personName: T2 },
    );
    expect(result).toEqual({ ok: false, code: 'not_found' });
    expect(await stored(id)).toMatchObject({ personName: 'Grandma', editedAt: { personName: T1 } });
  });

  it('gives not_found when the member is removed between the read and the write, with editedAt', async () => {
    const id = await seed({ personName: T1 });
    const result = await updateFlow(
      doc, table, caller(E_MEMBER), id, { personName: 'Late' }, clock,
      {
        beforeCommit: async () => {
          await doc.send(new DeleteCommand({ TableName: table, Key: memberOfKey(E_MEMBER) }));
        },
      },
      { personName: T2 },
    );
    expect(result).toEqual({ ok: false, code: 'not_found' });
    expect(await stored(id)).toMatchObject({ personName: 'Grandma', editedAt: { personName: T1 } });
    await rawPut({ ...memberOfKey(E_MEMBER), entity: 'MEMBER_OF', ownerId: E_OWNER });
  });

  it('writes all synced keys with times against a seeded map, in one request', async () => {
    const everyTime = Object.fromEntries(SYNCED_KEYS.map((key) => [key, T1]));
    const id = await seed(everyTime);
    const patch = { ...flow(E_OWNER, id).facts, ...emptyDetails(), personName: 'Everything' };
    const later = Object.fromEntries(SYNCED_KEYS.map((key) => [key, T2]));
    const result = await updateFlow(doc, table, caller(E_OWNER), id, patch, clock, {}, later);
    expect(result).toEqual({ ok: true, value: expect.objectContaining({ facts: expect.objectContaining({ personName: 'Everything' }) }) });
    expect(await stored(id)).toMatchObject({ personName: 'Everything', editedAt: later, rev: 1 });
  });

  it('does not show editedAt in the record the app reads', async () => {
    const id = await seed({ personName: T2 });
    const updated = await updateFlow(doc, table, caller(E_OWNER), id, { personName: 'Newer' }, clock, {}, { personName: T3 });
    expect(updated.ok && Object.keys(updated.value)).not.toContain('editedAt');
    const listed = (await listFlows(doc, table, caller(E_OWNER), clock)).find((r) => r.id === id);
    expect(Object.keys(listed ?? {})).not.toContain('editedAt');
  });

  it('createFlow stores the times it was given, the server time for the rest, and cuts future times', async () => {
    const withTimes = randomUUID();
    const without = randomUUID();
    await createFlow(doc, table, caller('user_e_creator'), withTimes, facts, clock, {}, { personName: T2, serviceReady: '2099-01-01T00:00:00.000Z' });
    await createFlow(doc, table, caller('user_e_creator'), without, facts, clock);
    const everyKey = (time: string) => Object.fromEntries(Object.keys(facts).map((key) => [key, time]));
    expect(await getLive(doc, table, flowKey('user_e_creator', withTimes), clock)).toMatchObject({
      editedAt: { ...everyKey(NOW), personName: T2, serviceReady: IN_5_MIN },
    });
    expect(await getLive(doc, table, flowKey('user_e_creator', without), clock)).toMatchObject({ editedAt: everyKey(NOW) });
  });
});

describe('the update expressions stay inside the DynamoDB limits (#1096)', () => {
  const T = '2026-10-10T10:00:00.000Z';
  const id = '33333333-3333-4333-8333-333333333333';
  const operators = (text: string) => (text.match(/=|<|>|\bOR\b|\bAND\b|\+|attribute_\w+|if_not_exists/g) ?? []).length;

  it.each([
    ['untimed', undefined],
    ['all keys timed', Object.fromEntries(SYNCED_KEYS.map((key) => [key, T]))],
  ])('builds an Update under 4096 bytes and 300 operators for all keys, %s', (_name, editedAt) => {
    const item: FlowItem = { ...flow('user_size', id), ...(editedAt ? { editedAt, rev: 7 } : {}) };
    const changes = { ...item.facts, ...emptyDetails() };
    expect(Object.keys(changes)).toHaveLength(SYNCED_KEYS.length);
    const built = buildFlowUpdate(item, changes, editedAt, '2026-10-24T00:00:00.000Z', 'user_size');
    for (const text of [built.updateExpression, built.conditionExpression]) {
      expect(Buffer.byteLength(text)).toBeLessThan(4096);
      expect(operators(text)).toBeLessThan(300);
    }
    expect(built.written).toBe(SYNCED_KEYS.length);
  });

  it('uses one fixed condition however many keys are timed', () => {
    const one = buildFlowUpdate({ ...flow('user_size', id), rev: 1 }, { personName: 'A' }, { personName: T }, T, 'user_size');
    const all = buildFlowUpdate(
      { ...flow('user_size', id), rev: 1 },
      { ...flow('user_size', id).facts, ...emptyDetails() },
      Object.fromEntries(SYNCED_KEYS.map((key) => [key, T])),
      T,
      'user_size',
    );
    expect(all.conditionExpression).toBe(one.conditionExpression);
  });
});
