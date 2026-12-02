import { createFlow, deleteFlow, listFlows, patchFlow, pickFlowDetails } from './flows.js';
import { configureApiClient } from './client.js';
import { pickFlowDetails as sharedPickFlowDetails, type FlowFacts } from '@griever/shared';

const fetchMock = vi.fn();
const ACCESS = 'access-token-abc';
const ID = '123e4567-e89b-12d3-a456-426614174000';
const OTHER_ID = '223e4567-e89b-12d3-a456-426614174000';
const OWNER = 'user_2abcDEF123';

const facts: FlowFacts = {
  personName: 'Margaret Hale',
  dateOfPassing: null,
  serviceDate: 'June 3',
  obituaryUrl: null,
  obituaryPublisher: null,
  serviceReady: true,
};
const record = {
  id: ID,
  ownerId: OWNER,
  role: 'owner',
  facts,
  updatedAt: '2026-10-12T10:00:00Z',
  updatedBy: OWNER,
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  configureApiClient({ baseUrl: 'http://gw' });
});
afterEach(() => {
  vi.unstubAllGlobals();
  configureApiClient({ baseUrl: undefined });
});

const firstCall = () => {
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url, init, headers: init.headers as Record<string, string> };
};

const calls: Array<
  [string, (signal?: AbortSignal) => Promise<unknown>, string, string, unknown]
> =
  [
    ['listFlows', (signal) => listFlows(ACCESS, signal), 'GET', '/flows?include=removed', { flows: [record], removed: [] }],
    [
      'createFlow',
      (signal) => createFlow(ACCESS, ID, facts, signal),
      'POST',
      '/flows',
      record,
    ],
    [
      'patchFlow',
      (signal) => patchFlow(ACCESS, ID, { serviceReady: true }, signal),
      'PATCH',
      `/flows/${ID}`,
      record,
    ],
  ];

describe.each(calls)('%s', (_name, run, method, path, okBody) => {
  it('sends the method, path and bearer header, with no token in the URL', async () => {
    fetchMock.mockResolvedValue(json(200, okBody));
    await run();
    const { url, init, headers } = firstCall();
    expect(init.method).toBe(method);
    expect(url).toBe(`http://gw${path}`);
    expect(headers['Authorization']).toBe(`Bearer ${ACCESS}`);
    expect(url).not.toContain(ACCESS);
  });

  it.each([
    [401, 'signed_out'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [409, 'conflict'],
    [400, 'invalid'],
    [422, 'invalid'],
    [429, 'rate_limited'],
    [500, 'unavailable'],
    [503, 'unavailable'],
    [418, 'failed'],
  ])('maps status %i to %s', async (status, reason) => {
    fetchMock.mockResolvedValue(json(status, { error: 'x' }));
    expect(await run()).toEqual({ ok: false, reason });
  });

  it('maps a network failure to offline', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await run()).toEqual({ ok: false, reason: 'offline' });
  });

  it('passes the signal to fetch (#164)', async () => {
    fetchMock.mockResolvedValue(json(200, okBody));
    const controller = new AbortController();
    await run(controller.signal);
    expect(firstCall().init.signal).toBe(controller.signal);
  });

  it('maps an unreadable reply to failed', async () => {
    fetchMock.mockResolvedValue(new Response('not json', { status: 200 }));
    expect(await run()).toEqual({ ok: false, reason: 'failed' });
  });

  it('does not leak the token in a failure', async () => {
    fetchMock.mockResolvedValue(json(500, { error: `boom ${ACCESS}` }));
    expect(JSON.stringify(await run())).not.toContain(ACCESS);
  });
});

describe('listFlows', () => {
  it('returns validated records and drops invalid ones', async () => {
    fetchMock.mockResolvedValue(json(200, [record, { ...record, id: 'bad' }]));
    expect(await listFlows(ACCESS)).toEqual({
      ok: true,
      flows: [record],
      dropped: 1,
      removed: [],
    });
  });
  it('reads { flows, removed } and keeps the removed ids (#1084)', async () => {
    fetchMock.mockResolvedValue(json(200, { flows: [record], removed: [OTHER_ID] }));
    expect(await listFlows(ACCESS)).toEqual({ ok: true, flows: [record], dropped: 0, removed: [OTHER_ID] });
  });
  it('treats a bare array from an older server as no removed ids', async () => {
    fetchMock.mockResolvedValue(json(200, [record]));
    expect(await listFlows(ACCESS)).toEqual({ ok: true, flows: [record], dropped: 0, removed: [] });
  });
  it.each([
    ['no removed list', { flows: [] }],
    ['removed is not a list', { flows: [], removed: 'x' }],
    ['a removed id that is not a uuid', { flows: [], removed: ['nope'] }],
    ['a removed id that is a number', { flows: [], removed: [5] }],
    ['flows is not a list', { flows: 'x', removed: [] }],
    ['null', null],
  ])('fails when the reply has %s', async (_name, body) => {
    fetchMock.mockResolvedValue(json(200, body));
    expect(await listFlows(ACCESS)).toEqual({ ok: false, reason: 'failed' });
  });
});

describe('editedAt on createFlow and patchFlow (#1100)', () => {
  const T1 = Date.UTC(2026, 10, 30, 12, 0, 0);
  const T2 = Date.UTC(2026, 10, 30, 12, 5, 0, 123);
  const body = () => JSON.parse(firstCall().init.body as string) as Record<string, unknown>;

  it('patch sends an ISO time for each key it sends', async () => {
    fetchMock.mockResolvedValue(json(200, record));
    await patchFlow(ACCESS, ID, { serviceDate: 'June 4', serviceReady: false }, undefined, {
      serviceDate: T1,
      serviceReady: T2,
    });
    expect(body()).toEqual({
      serviceDate: 'June 4',
      serviceReady: false,
      editedAt: { serviceDate: '2026-11-30T12:00:00.000Z', serviceReady: '2026-11-30T12:05:00.123Z' },
    });
  });

  it('patch leaves out a time for a key that is not in the body', async () => {
    fetchMock.mockResolvedValue(json(200, record));
    await patchFlow(ACCESS, ID, { serviceDate: 'June 4' }, undefined, { serviceDate: T1, obituaryUrl: T2 });
    expect(body().editedAt).toEqual({ serviceDate: '2026-11-30T12:00:00.000Z' });
  });

  it('patch omits editedAt when there are no times or none match', async () => {
    fetchMock.mockResolvedValue(json(200, record));
    await patchFlow(ACCESS, ID, { serviceDate: 'June 4' });
    expect(body()).toEqual({ serviceDate: 'June 4' });
    fetchMock.mockClear();
    await patchFlow(ACCESS, ID, { serviceDate: 'June 4' }, undefined, {});
    expect(body()).toEqual({ serviceDate: 'June 4' });
    fetchMock.mockClear();
    await patchFlow(ACCESS, ID, { serviceDate: 'June 4' }, undefined, { obituaryUrl: T1 });
    expect(body()).toEqual({ serviceDate: 'June 4' });
  });

  it('patch drops a time outside year 0 to 9999', async () => {
    fetchMock.mockResolvedValue(json(200, record));
    await patchFlow(ACCESS, ID, { serviceDate: 'June 4', serviceReady: true }, undefined, {
      serviceDate: -1,
      serviceReady: 253402300799999 + 1,
    });
    expect(body()).toEqual({ serviceDate: 'June 4', serviceReady: true });
    fetchMock.mockClear();
    await patchFlow(ACCESS, ID, { serviceDate: 'June 4' }, undefined, { serviceDate: 253402300799999 });
    expect(body().editedAt).toEqual({ serviceDate: '9999-12-31T23:59:59.999Z' });
  });

  it('patch skips a time that is not a real number', async () => {
    fetchMock.mockResolvedValue(json(200, record));
    await patchFlow(ACCESS, ID, { serviceDate: 'June 4' }, undefined, { serviceDate: Number.NaN });
    expect(body()).toEqual({ serviceDate: 'June 4' });
  });

  it('create sends times only for keys in its body, and omits editedAt without times', async () => {
    fetchMock.mockResolvedValue(json(200, record));
    await createFlow(ACCESS, ID, facts, undefined, { personName: T1, noteForSelf: T2 } as never);
    expect(body().editedAt).toEqual({ personName: '2026-11-30T12:00:00.000Z' });
    fetchMock.mockClear();
    await createFlow(ACCESS, ID, facts);
    expect(body()).not.toHaveProperty('editedAt');
  });
});

describe('createFlow and patchFlow', () => {
  it('create sends the id and facts as the body and returns the record', async () => {
    fetchMock.mockResolvedValue(json(200, record));
    expect(await createFlow(ACCESS, ID, facts)).toEqual({
      ok: true,
      flow: record,
    });
    expect(JSON.parse(firstCall().init.body as string)).toEqual({
      id: ID,
      ...facts,
    });
    expect(firstCall().headers['Prefer']).toBeUndefined();
  });

  it('patch sends only the given fields', async () => {
    fetchMock.mockResolvedValue(json(200, record));
    await patchFlow(ACCESS, ID, { serviceDate: 'June 4' });
    expect(JSON.parse(firstCall().init.body as string)).toEqual({
      serviceDate: 'June 4',
    });
  });

  it('never sends a non-fact key even if the caller passes a whole session (C2/C3)', async () => {
    fetchMock.mockResolvedValue(json(200, record));
    const session = {
      ...facts,
      senderName: 'Anna',
      drafts: { announce: {} },
      selectedContactIds: ['c1'],
      messageOverride: 'my words',
      recipientsNotified: { announce: ['c1'] },
    };
    await createFlow(ACCESS, ID, session);
    const body = firstCall().init.body as string;
    expect(Object.keys(JSON.parse(body)).sort()).toEqual(
      ['id', ...Object.keys(facts)].sort(),
    );
    for (const s of ['Anna', 'c1', 'my words']) expect(body).not.toContain(s);
  });

  it('rejects a non-uuid id without making a request', async () => {
    expect(await createFlow(ACCESS, '../members', facts)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(await patchFlow(ACCESS, 'x', {})).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('round 2 behaviour', () => {
  it('create reports a 409 with code taken as taken, and any other 409 as conflict (#942)', async () => {
    fetchMock.mockResolvedValueOnce(json(409, { error: 'That person already exists.', code: 'taken' }));
    expect(await createFlow(ACCESS, ID, facts)).toEqual({ ok: false, reason: 'taken' });
    fetchMock.mockResolvedValueOnce(json(409, { error: 'That person already exists.', code: 'other' }));
    expect(await createFlow(ACCESS, ID, facts)).toEqual({ ok: false, reason: 'conflict' });
    // The code means nothing on another status.
    fetchMock.mockResolvedValueOnce(json(404, { error: 'That could not be found.', code: 'taken' }));
    expect(await createFlow(ACCESS, ID, facts)).toEqual({ ok: false, reason: 'not_found' });
  });

  it('create reports a 409 as conflict', async () => {
    fetchMock.mockResolvedValue(json(409, { error: 'exists' }));
    expect(await createFlow(ACCESS, ID, facts)).toEqual({
      ok: false,
      reason: 'conflict',
    });
  });

  it('listFlows counts dropped records so sync never treats them as removed', async () => {
    fetchMock.mockResolvedValue(
      json(200, [record, { ...record, id: 'bad' }, 5]),
    );
    expect(await listFlows(ACCESS)).toEqual({
      ok: true,
      flows: [record],
      dropped: 2,
      removed: [],
    });
    fetchMock.mockResolvedValue(json(200, [record]));
    expect(await listFlows(ACCESS)).toMatchObject({ dropped: 0 });
  });

  it('listFlows ignores unknown fact keys in a record (forward compatibility)', async () => {
    const newer = { ...record, facts: { ...facts, futureKey: '10am' } };
    fetchMock.mockResolvedValue(json(200, [newer]));
    expect(await listFlows(ACCESS)).toEqual({
      ok: true,
      flows: [record],
      dropped: 0,
      removed: [],
    });
  });

  it('listFlows returns the details object a record carries, and ignores unknown detail keys', async () => {
    const withDetails = { ...record, details: { serviceTime: '10am', serviceStatus: 'ready', futureKey: 'x' } };
    fetchMock.mockResolvedValue(json(200, [withDetails]));
    expect(await listFlows(ACCESS)).toEqual({
      ok: true,
      flows: [{ ...record, details: { serviceTime: '10am', serviceStatus: 'ready' } }],
      dropped: 0,
      removed: [],
    });
  });

  it('listFlows keeps the facts of a record whose details are invalid, and drops only the details', async () => {
    fetchMock.mockResolvedValue(json(200, [{ ...record, details: { serviceStatus: 'done' } }]));
    expect(await listFlows(ACCESS)).toEqual({ ok: true, flows: [record], dropped: 0, removed: [] });
  });

  it('a write reply with invalid details is a success without details, not a failure', async () => {
    const bad = { ...record, details: { serviceStatus: 'done' } };
    fetchMock.mockResolvedValue(json(200, bad));
    expect(await createFlow(ACCESS, ID, facts)).toEqual({ ok: true, flow: record });
    fetchMock.mockResolvedValue(json(200, bad));
    expect(await patchFlow(ACCESS, ID, { serviceDate: 'June 4' })).toEqual({ ok: true, flow: record });
  });

  it('pickFlowDetails is the shared helper', () => {
    expect(pickFlowDetails).toBe(sharedPickFlowDetails);
  });

  it('create sends facts and detail keys flat, null messages included', async () => {
    fetchMock.mockResolvedValue(json(200, record));
    await createFlow(ACCESS, ID, { ...facts, serviceMessage: null, serviceTime: '10am', burialPrivate: false });
    expect(JSON.parse(firstCall().init.body as string)).toEqual({
      id: ID,
      ...facts,
      serviceMessage: null,
      serviceTime: '10am',
      burialPrivate: false,
    });
  });

  it('patch sends a detail key alone, and a reset message as null', async () => {
    fetchMock.mockResolvedValue(json(200, record));
    await patchFlow(ACCESS, ID, { serviceMessage: null });
    expect(JSON.parse(firstCall().init.body as string)).toEqual({ serviceMessage: null });
  });

  it('refuses a detail over its cap or a non-detail key without a request', async () => {
    const tooLong = { serviceTime: 'x'.repeat(101) };
    expect(await patchFlow(ACCESS, ID, tooLong)).toEqual({ ok: false, reason: 'invalid' });
    expect(await createFlow(ACCESS, ID, { ...facts, ...tooLong })).toEqual({ ok: false, reason: 'invalid' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never sends drafts or contact data in a patch, even from a whole session', async () => {
    fetchMock.mockResolvedValue(json(200, record));
    await patchFlow(ACCESS, ID, {
      serviceNotes: 'Bring chairs',
      drafts: {},
      selectedContactIds: ['c1'],
      senderName: 'Anna',
    } as never);
    expect(JSON.parse(firstCall().init.body as string)).toEqual({ serviceNotes: 'Bring chairs' });
  });

  it('create refuses invalid facts without a request', async () => {
    const bad = { ...facts, obituaryUrl: 'javascript:alert(1)' };
    expect(await createFlow(ACCESS, ID, bad)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(
      await createFlow(ACCESS, ID, { ...facts, personName: 'a'.repeat(201) }),
    ).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('patch refuses an invalid patch without a request', async () => {
    expect(
      await patchFlow(ACCESS, ID, { serviceDate: 'a'.repeat(101) }),
    ).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an empty patch is ok and sends nothing', async () => {
    expect(await patchFlow(ACCESS, ID, {})).toEqual({ ok: true, flow: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps Content-Type alongside Authorization', async () => {
    fetchMock.mockResolvedValue(json(200, record));
    await patchFlow(ACCESS, ID, { serviceReady: false });
    expect(firstCall().headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ACCESS}`,
    });
  });

  it('maps an AbortError to failed, not offline', async () => {
    fetchMock.mockRejectedValue(new DOMException('aborted', 'AbortError'));
    expect(await listFlows(ACCESS)).toEqual({ ok: false, reason: 'failed' });
  });
});

describe('deleteFlow', () => {
  const noContent = () => new Response(null, { status: 204 });

  it('sends DELETE /flows/<id> with the bearer header and maps 204 to ok', async () => {
    fetchMock.mockResolvedValue(noContent());
    expect(await deleteFlow(ACCESS, ID)).toEqual({ ok: true });
    const { url, init, headers } = firstCall();
    expect(init.method).toBe('DELETE');
    expect(url).toBe(`http://gw/flows/${ID}`);
    expect(headers['Authorization']).toBe(`Bearer ${ACCESS}`);
    expect(url).not.toContain(ACCESS);
  });

  it.each([
    [401, 'signed_out'],
    [404, 'not_found'],
    [429, 'rate_limited'],
    [503, 'unavailable'],
  ])('maps status %i to %s', async (status, reason) => {
    fetchMock.mockResolvedValue(json(status, { error: 'x' }));
    expect(await deleteFlow(ACCESS, ID)).toEqual({ ok: false, reason });
  });

  it('maps a network failure to offline', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await deleteFlow(ACCESS, ID)).toEqual({ ok: false, reason: 'offline' });
  });

  it('rejects a non-uuid id without making a request', async () => {
    expect(await deleteFlow(ACCESS, '../members')).toEqual({ ok: false, reason: 'invalid' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes the signal to fetch', async () => {
    fetchMock.mockResolvedValue(noContent());
    const controller = new AbortController();
    await deleteFlow(ACCESS, ID, controller.signal);
    expect(firstCall().init.signal).toBe(controller.signal);
  });
});
