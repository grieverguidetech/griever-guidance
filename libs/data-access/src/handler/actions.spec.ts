import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DATA_ACTIONS } from '@griever/shared';
import { fixedClock } from '../clock.js';
import { HANDLED_ACTIONS, prepareAction, type ActionContext, type DataRules } from './actions.js';

const ID = '11111111-1111-4111-8111-111111111111';
const HASH = 'a'.repeat(64);
const FACTS = {
  personName: 'Grandma',
  dateOfPassing: null,
  serviceDate: null,
  obituaryUrl: null,
  obituaryPublisher: null,
  serviceReady: false,
};
const caller = { userId: 'user_a', email: 'a@example.test', emailVerified: true };

function stubRules() {
  const ok = { ok: true, value: 'v' };
  return {
    getProfile: vi.fn(async () => null),
    putProfile: vi.fn(async () => ok),
    listFlows: vi.fn(async () => []),
    createFlow: vi.fn(async () => ok),
    updateFlow: vi.fn(async () => ok),
    deleteFlow: vi.fn(async () => ok),
    createInvite: vi.fn(async () => ok),
    revokeInvite: vi.fn(async () => ok),
    listMembers: vi.fn(async () => ({ role: 'owner' })),
    removeMember: vi.fn(async () => ok),
    leaveFamily: vi.fn(async () => ok),
    acceptInvite: vi.fn(async () => ok),
  };
}

const context = (rules: ReturnType<typeof stubRules>): ActionContext => ({
  rules: rules as unknown as DataRules,
  doc: {} as DynamoDBDocumentClient,
  table: 'gg-test',
  clock: fixedClock('2026-10-24T12:00:00.000Z'),
  caller,
});

/** One good args object per action. */
const GOOD: Record<(typeof DATA_ACTIONS)[number], Record<string, unknown>> = {
  getProfile: {},
  putProfile: { fields: { senderName: 'Pat' } },
  listFlows: {},
  createFlow: { id: ID, facts: FACTS },
  updateFlow: { id: ID, patch: { personName: 'Nana' } },
  deleteFlow: { id: ID },
  createInvite: { email: 'Helper@Example.test', tokenHash: HASH },
  revokeInvite: { id: ID },
  listMembers: {},
  removeMember: { memberId: 'user_b' },
  leaveFamily: {},
  acceptInvite: { tokenHash: HASH },
};

describe('action table', () => {
  it('covers exactly DATA_ACTIONS: adding or removing one means changing both', () => {
    expect([...HANDLED_ACTIONS].sort()).toEqual([...DATA_ACTIONS].sort());
  });

  it.each(['deleteUserData', 'constructor', '__proto__', 'toString', '', 'GETPROFILE'])(
    'does not serve the action "%s"',
    (name) => {
      expect(prepareAction(name, {})).toBeNull();
    },
  );

  it.each(DATA_ACTIONS)('%s: accepts good args, and refuses an extra key', (action) => {
    expect(prepareAction(action, GOOD[action]!)).not.toBeNull();
    expect(prepareAction(action, { ...GOOD[action], extra: 1 })).toBeNull();
  });

  it.each(DATA_ACTIONS.filter((action) => Object.keys(GOOD[action]!).length > 0))(
    '%s: refuses empty args',
    (action) => {
      expect(prepareAction(action, {})).toBeNull();
    },
  );
});

describe('args validation (C8)', () => {
  it.each([
    ['putProfile fields is a string', 'putProfile', { fields: 'x' }],
    ['putProfile fields is an array', 'putProfile', { fields: [] }],
    ['putProfile fields is null', 'putProfile', { fields: null }],
    ['putProfile fields has a version', 'putProfile', { fields: { version: 9 } }],
    ['putProfile fields has an unknown key', 'putProfile', { fields: { senderName: 'Pat', accountType: 'owner' } }],
    ['putProfile senderName is too long', 'putProfile', { fields: { senderName: 'x'.repeat(101) } }],
    ['putProfile contactSource is unknown', 'putProfile', { fields: { contactSource: 'scraped' } }],
    ['createFlow id is not a uuid', 'createFlow', { id: 'nope', facts: FACTS }],
    ['createFlow id is a number', 'createFlow', { id: 1, facts: FACTS }],
    ['createFlow facts has an unknown key', 'createFlow', { id: ID, facts: { ...FACTS, draft: 'x' } }],
    ['createFlow facts lacks a key', 'createFlow', { id: ID, facts: { personName: 'Grandma' } }],
    ['createFlow facts is a string', 'createFlow', { id: ID, facts: 'x' }],
    ['createFlow has a forbidden key', 'createFlow', { id: ID, facts: { ...FACTS, messageOverride: 'x' } }],
    ['createFlow detail is too long', 'createFlow', { id: ID, facts: { ...FACTS, serviceTime: 'x'.repeat(101) } }],
    ['updateFlow patch has a contact key', 'updateFlow', { id: ID, patch: { serviceTime: '2pm', selectedContactIds: [] } }],
    ['updateFlow detail is too long', 'updateFlow', { id: ID, patch: { obituaryText: 'x'.repeat(10001) } }],
    ['updateFlow bad status', 'updateFlow', { id: ID, patch: { serviceStatus: 'done' } }],
    ['updateFlow id is not a uuid', 'updateFlow', { id: 'nope', patch: {} }],
    ['updateFlow patch has an unknown key', 'updateFlow', { id: ID, patch: { ownerId: 'x' } }],
    ['updateFlow patch value is the wrong type', 'updateFlow', { id: ID, patch: { serviceReady: 'yes' } }],
    ['deleteFlow id is not a uuid', 'deleteFlow', { id: 'nope' }],
    ['deleteFlow id is a number', 'deleteFlow', { id: 1 }],
    ['deleteFlow has a deletedAt key', 'deleteFlow', { id: ID, deletedAt: '2026-01-01' }],
    ['createInvite email is not an address', 'createInvite', { email: 'nope', tokenHash: HASH }],
    ['createInvite email is a number', 'createInvite', { email: 5, tokenHash: HASH }],
    ['createInvite hash is too short', 'createInvite', { email: 'a@example.test', tokenHash: 'a'.repeat(63) }],
    ['createInvite hash is upper case', 'createInvite', { email: 'a@example.test', tokenHash: 'A'.repeat(64) }],
    ['revokeInvite id is not a uuid', 'revokeInvite', { id: 'nope' }],
    ['removeMember id has a #', 'removeMember', { memberId: 'user#b' }],
    ['removeMember id is empty', 'removeMember', { memberId: '' }],
    ['removeMember id is too long', 'removeMember', { memberId: 'u'.repeat(65) }],
    ['leaveFamily has a memberId key', 'leaveFamily', { memberId: 'user_b' }],
    ['listFlows includeRemoved is false', 'listFlows', { includeRemoved: false }],
    ['listFlows includeRemoved is a string', 'listFlows', { includeRemoved: 'true' }],
    ['listFlows includeRemoved with another key', 'listFlows', { includeRemoved: true, ownerId: 'user_x' }],
    ['acceptInvite hash is not hex', 'acceptInvite', { tokenHash: 'z'.repeat(64) }],
    ['acceptInvite hash is a number', 'acceptInvite', { tokenHash: 1 }],
  ] as const)('refuses: %s', (_name, action, args) => {
    expect(prepareAction(action, args)).toBeNull();
  });
});

describe('listFlows (#1088)', () => {
  it('with no args calls listFlows and answers a bare array', async () => {
    const rules = stubRules();
    const c = context(rules);
    const result = await prepareAction('listFlows', {})!(c);
    expect(rules.listFlows).toHaveBeenCalledWith(c.doc, 'gg-test', caller, c.clock);
    expect(result).toEqual({ ok: true, data: [] });
  });

  it('with includeRemoved: true asks the rule for the removed ids too', async () => {
    const rules = stubRules();
    const c = context(rules);
    await prepareAction('listFlows', { includeRemoved: true })!(c);
    expect(rules.listFlows).toHaveBeenCalledWith(c.doc, 'gg-test', caller, c.clock, { includeRemoved: true });
  });
});

describe('running an action', () => {
  it('passes the caller, table and clock, and the validated args, to the rule', async () => {
    const rules = stubRules();
    const c = context(rules);
    await prepareAction('createFlow', GOOD['createFlow']!)!(c);
    expect(rules.createFlow).toHaveBeenCalledWith(c.doc, 'gg-test', caller, ID, FACTS, c.clock, {}, undefined);
    await prepareAction('createInvite', GOOD['createInvite']!)!(c);
    // The rule normalises the address itself, so the handler passes it on as sent.
    expect(rules.createInvite).toHaveBeenCalledWith(c.doc, 'gg-test', caller, 'Helper@Example.test', HASH, c.clock);
    await prepareAction('acceptInvite', GOOD['acceptInvite']!)!(c);
    expect(rules.acceptInvite).toHaveBeenCalledWith(c.doc, 'gg-test', caller, HASH, c.clock);
  });

  it('deleteFlow passes the caller and the id to the rule, and refuses bad args without calling it', async () => {
    const rules = stubRules();
    const c = context(rules);
    await prepareAction('deleteFlow', { id: ID })!(c);
    expect(rules.deleteFlow).toHaveBeenCalledWith(c.doc, 'gg-test', caller, ID, c.clock);
    for (const args of [{}, { id: 'nope' }, { id: ID, extra: 1 }]) {
      expect(prepareAction('deleteFlow', args)).toBeNull();
    }
    expect(rules.deleteFlow).toHaveBeenCalledTimes(1);
  });

  it('accepts details on create and on update, and passes them through whole', async () => {
    const rules = stubRules();
    const c = context(rules);
    const facts = { ...FACTS, serviceTime: '2pm', serviceMessage: '', burialPrivate: true };
    await prepareAction('createFlow', { id: ID, facts })!(c);
    expect(rules.createFlow).toHaveBeenCalledWith(c.doc, 'gg-test', caller, ID, facts, c.clock, {}, undefined);
    const patch = { serviceTime: '3pm', personStatus: null };
    await prepareAction('updateFlow', { id: ID, patch })!(c);
    expect(rules.updateFlow).toHaveBeenCalledWith(c.doc, 'gg-test', caller, ID, patch, c.clock, {}, undefined);
  });

  it('accepts the new obituary keys and refuses a bad pronoun or list', async () => {
    const rules = stubRules();
    const c = context(rules);
    const patch = { obituaryGivenName: 'Margaret', obituaryPronoun: 'they', obituarySurvivorList: '' };
    await prepareAction('updateFlow', { id: ID, patch })!(c);
    expect(rules.updateFlow).toHaveBeenCalledWith(c.doc, 'gg-test', caller, ID, patch, c.clock, {}, undefined);
    expect(prepareAction('updateFlow', { id: ID, patch: { obituaryPronoun: 'it' } })).toBeNull();
    expect(prepareAction('updateFlow', { id: ID, patch: { obituaryPrecededList: 'junk' } })).toBeNull();
  });

  it('passes a checked editedAt to the rule, and refuses a bad one (#1096)', async () => {
    const rules = stubRules();
    const c = context(rules);
    const T = '2026-10-10T10:00:00.000Z';
    await prepareAction('updateFlow', { id: ID, patch: { personName: 'Nana', serviceReady: true }, editedAt: { personName: T } })!(c);
    expect(rules.updateFlow).toHaveBeenCalledWith(c.doc, 'gg-test', caller, ID, { personName: 'Nana', serviceReady: true }, c.clock, {}, { personName: T });
    await prepareAction('createFlow', { id: ID, facts: FACTS, editedAt: { personName: T, serviceReady: T } })!(c);
    expect(rules.createFlow).toHaveBeenCalledWith(c.doc, 'gg-test', caller, ID, FACTS, c.clock, {}, { personName: T, serviceReady: T });
    const patch = { personName: 'Nana' };
    for (const editedAt of [
      { serviceReady: T },
      { ownerId: T },
      { personName: 'yesterday' },
      { personName: '2026-10-10' },
      { personName: 5 },
      { personName: '2026-13-40T10:00:00.000Z' },
      {},
      [],
      null,
      'x',
    ]) {
      expect(prepareAction('updateFlow', { id: ID, patch, editedAt })).toBeNull();
    }
    expect(prepareAction('createFlow', { id: ID, facts: FACTS, editedAt: { serviceMessage: T } })).toBeNull();
    expect(prepareAction('updateFlow', { id: ID, patch, editedAt: { personName: T }, extra: 1 })).toBeNull();
    expect(rules.updateFlow).toHaveBeenCalledTimes(1);
  });

  it('wraps a success as { ok, data }, and a read with no rows as null data', async () => {
    const rules = stubRules();
    expect(await prepareAction('updateFlow', GOOD['updateFlow']!)!(context(rules))).toEqual({ ok: true, data: 'v' });
    expect(await prepareAction('getProfile', {})!(context(rules))).toEqual({ ok: true, data: null });
  });

  it('keeps only the code on a refusal', async () => {
    const rules = stubRules();
    rules.removeMember.mockResolvedValueOnce({ ok: false, code: 'forbidden', secret: 'x' } as never);
    expect(await prepareAction('removeMember', GOOD['removeMember']!)!(context(rules))).toEqual({
      ok: false,
      code: 'forbidden',
    });
  });

  it('throws, rather than passing on, a code it does not know', async () => {
    const rules = stubRules();
    rules.revokeInvite.mockResolvedValueOnce({ ok: false, code: 'made_up' } as never);
    await expect(prepareAction('revokeInvite', GOOD['revokeInvite']!)!(context(rules))).rejects.toThrow('unknown error code');
  });

  it('passes the parsed profile fields to the rule', async () => {
    const rules = stubRules();
    const c = context(rules);
    await prepareAction('putProfile', { fields: { senderName: null } })!(c);
    expect(rules.putProfile).toHaveBeenCalledWith(c.doc, 'gg-test', caller, { senderName: null }, c.clock);
  });

  it('gives busy a calm message', async () => {
    const rules = stubRules();
    rules.revokeInvite.mockResolvedValueOnce({ ok: false, code: 'busy' } as never);
    const result = await prepareAction('revokeInvite', GOOD['revokeInvite']!)!(context(rules));
    expect(result).toMatchObject({ ok: false, code: 'busy' });
    expect(result).toHaveProperty('message', expect.stringContaining('try again'));
  });
});
