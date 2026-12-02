import { act, renderHook } from '@testing-library/react';
import { toSyncedFields } from '@griever/shared';
import type { FlowFacts } from '@griever/shared';
import { freshDraft } from './useSendFlow.js';
import type { SendFlowStorage } from './useSendFlow.js';
import type { Session } from './useSessions.js';
import { BACKOFF_START_MS, EDIT_DEBOUNCE_MS, flowQueueKey, STUCK_AFTER_MS, useFlowSync } from './useFlowSync.js';

// A failed pull no longer blocks saves (#1098), and the hook says when saves are stuck.

const USER = 'user_me';
const FLOW = '33333333-3333-4333-8333-333333333333';

/** The edit times (#1100) are covered in useFlowSync.editTimes.spec.ts; these specs compare the fields. */
function withoutTimes(body: Record<string, unknown>): Record<string, unknown> {
  const { editedAt: _editedAt, ...rest } = body;
  return rest;
}

interface Req {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}
type Reply = { status: number; body?: unknown } | 'offline';

const facts = (over: Partial<FlowFacts> = {}): FlowFacts => ({
  personName: 'Margaret Hayes',
  dateOfPassing: null,
  serviceDate: null,
  obituaryUrl: null,
  obituaryPublisher: null,
  serviceReady: false,
  ...over,
});
const record = (over: Partial<FlowFacts> = {}) => ({
  id: FLOW,
  ownerId: USER,
  role: 'owner',
  facts: facts(over),
  updatedAt: '2026-10-01T00:00:00.000Z',
  updatedBy: null,
});

function session(over: Partial<Session> = {}): Session {
  return {
    id: 's1',
    flowId: FLOW,
    ownerId: USER,
    role: 'owner',
    personName: 'Margaret Hayes',
    dateOfPassing: '',
    serviceDate: '',
    obituaryUrl: '',
    obituaryPublisher: '',
    senderName: 'Sam',
    serviceReady: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastOpenedAt: '2026-01-01T00:00:00.000Z',
    drafts: { announcement: freshDraft({ templateCategory: 'announcement', selectedContactIds: [] }) },
    recipientsNotified: {},
    momentCompletedAt: {},
    remindersScheduled: [],
    ...over,
  } as Session;
}

function memoryStorage(initial: Record<string, string> = {}): SendFlowStorage {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

/** A device that has synced before: the server is known to hold the person. */
const knownStorage = () =>
  memoryStorage({
    [flowQueueKey(USER)]: JSON.stringify({ queue: {}, known: [FLOW], baselines: { [FLOW]: toSyncedFields(session()) } }),
  });

function mockFetch(route: (req: Req) => Reply) {
  const requests: Req[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const req: Req = {
        method: init?.method ?? 'GET',
        path: new URL(String(input)).pathname,
        body: typeof init?.body === 'string' ? withoutTimes(JSON.parse(init.body) as Record<string, unknown>) : null,
      };
      requests.push(req);
      const reply = route(req);
      if (reply === 'offline') {
        throw new TypeError('Failed to fetch');
      }
      return new Response(JSON.stringify(reply.body ?? null), {
        status: reply.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  );
  return requests;
}
const writes = (r: Req[]) => r.filter((x) => x.method !== 'GET');
const gets = (r: Req[]) => r.filter((x) => x.method === 'GET');

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function setup(initial: Session[], storage: SendFlowStorage, getAccessToken: () => Promise<string | null> = async () => 'tok') {
  return renderHook(
    (props: { sessions: Session[]; userId?: string }) =>
      useFlowSync({
        sessions: props.sessions,
        userId: props.userId ?? USER,
        getAccessToken,
        enabled: true,
        storage,
        subscribe: () => () => undefined,
        applyRemoteFlows: vi.fn(),
        moveFlowId: vi.fn(),
      }),
    { initialProps: { sessions: initial } as { sessions: Session[]; userId?: string } },
  );
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a failed pull does not block saves (#1098)', () => {
  it.each([400, 500])('pull answers %i: the queued edit is still sent, and the cycle backs off', async (status) => {
    const requests = mockFetch((req) => (req.method === 'GET' ? { status, body: { error: 'x' } } : { status: 200, body: record() }));
    const base = session();
    const view = setup([base], knownStorage());
    await advance(10);
    view.rerender({ sessions: [{ ...base, serviceDate: 'June 3' }] });
    await advance(EDIT_DEBOUNCE_MS + 10);
    expect(writes(requests)).toEqual([{ method: 'PATCH', path: `/flows/${FLOW}`, body: { serviceDate: 'June 3' } }]);
    // The pull still counts as failed: it is asked again after the backoff.
    const pullsBefore = gets(requests).length;
    await advance(BACKOFF_START_MS * 4);
    expect(gets(requests).length).toBeGreaterThan(pullsBefore);
  });

  it('pull offline: nothing is sent and the edit stays queued', async () => {
    const requests = mockFetch((req) => (req.method === 'GET' ? 'offline' : { status: 200, body: record() }));
    const base = session();
    const view = setup([base], knownStorage());
    await advance(10);
    view.rerender({ sessions: [{ ...base, serviceDate: 'June 3' }] });
    await advance(EDIT_DEBOUNCE_MS + 10);
    expect(writes(requests)).toEqual([]);
  });

  it('signed out (no token): nothing is requested at all', async () => {
    const requests = mockFetch(() => ({ status: 200, body: [] }));
    const base = session();
    const view = setup([base], knownStorage(), async () => null);
    await advance(10);
    view.rerender({ sessions: [{ ...base, serviceDate: 'June 3' }] });
    await advance(EDIT_DEBOUNCE_MS + 10);
    expect(requests).toEqual([]);
  });

  it('pull answers 429: nothing is sent and the next try waits for the backoff', async () => {
    const requests = mockFetch((req) => (req.method === 'GET' ? { status: 429, body: { error: 'slow' } } : { status: 200, body: record() }));
    // The edit is already queued when the first pull is refused.
    const base = session({ serviceDate: 'June 3' });
    const view = setup([base], knownStorage());
    await advance(EDIT_DEBOUNCE_MS + 10);
    expect(gets(requests).length).toBe(1);
    expect(writes(requests)).toEqual([]);
    // Edits do not shorten the wait: the pull is not asked again before the backoff ends.
    const pulls = gets(requests).length;
    view.rerender({ sessions: [{ ...base, serviceDate: 'June 4' }] });
    await advance(BACKOFF_START_MS - 2000);
    expect(gets(requests).length).toBe(pulls);
  });

  it('a person the device does not know is created after a failed pull; a 409 becomes a PATCH, never a second person', async () => {
    const requests = mockFetch((req) => {
      if (req.method === 'GET') {
        return { status: 500 };
      }
      if (req.method === 'POST') {
        return { status: 409, body: { error: 'exists' } };
      }
      return { status: 200, body: record() };
    });
    // Nothing known: the queue holds an edit for an id the device cannot say the server has.
    const storage = memoryStorage({
      [flowQueueKey(USER)]: JSON.stringify({ queue: { [FLOW]: { serviceDate: 'June 3' } }, known: [], baselines: { [FLOW]: toSyncedFields(session()) } }),
    });
    setup([session({ serviceDate: 'June 3' })], storage);
    await advance(EDIT_DEBOUNCE_MS + 10);
    expect(writes(requests).map((r) => r.method)).toEqual(['POST', 'PATCH']);
    expect(writes(requests)[1].body).toEqual({ serviceDate: 'June 3' });
    // Once known, later edits go straight to PATCH: still one person.
    expect(writes(requests).filter((r) => r.method === 'POST')).toHaveLength(1);
  });

  it('without a good pull, a brand new person is not queued for creation (only a pull shows what the server has)', async () => {
    const requests = mockFetch((req) => (req.method === 'GET' ? { status: 500 } : { status: 201, body: record() }));
    setup([session()], memoryStorage());
    await advance(EDIT_DEBOUNCE_MS + 10);
    expect(writes(requests)).toEqual([]);
  });
});

describe('savesStuck (#1098)', () => {
  it('turns true after STUCK_AFTER_MS of queued edits that cannot be sent, and false after a good save', async () => {
    let up = false;
    mockFetch((req) => {
      if (!up) {
        return req.method === 'GET' ? { status: 500 } : { status: 503 };
      }
      return req.method === 'GET' ? { status: 200, body: [record()] } : { status: 200, body: record() };
    });
    const base = session();
    const view = setup([base], knownStorage());
    await advance(10);
    expect(view.result.current.savesStuck).toBe(false);
    view.rerender({ sessions: [{ ...base, serviceDate: 'June 3' }] });
    await advance(EDIT_DEBOUNCE_MS + 10);
    // Failing, but not for long enough yet.
    expect(view.result.current.savesStuck).toBe(false);
    await advance(STUCK_AFTER_MS);
    expect(view.result.current.savesStuck).toBe(true);
    up = true;
    await advance(300_000);
    expect(view.result.current.savesStuck).toBe(false);
  });

  it('stays false while the server is down but nothing is waiting to be sent', async () => {
    mockFetch(() => ({ status: 500 }));
    const view = setup([session()], knownStorage());
    await advance(STUCK_AFTER_MS * 3);
    expect(view.result.current.savesStuck).toBe(false);
  });

  it('stays false when a send fails and the next one works within the wait', async () => {
    let fails = 1;
    mockFetch((req) => {
      if (req.method === 'GET') {
        return { status: 200, body: [record()] };
      }
      if (fails-- > 0) {
        return { status: 503 };
      }
      return { status: 200, body: record() };
    });
    const base = session();
    const view = setup([base], knownStorage());
    await advance(10);
    view.rerender({ sessions: [{ ...base, serviceDate: 'June 3' }] });
    await advance(STUCK_AFTER_MS * 2);
    expect(view.result.current.savesStuck).toBe(false);
  });

  it('a pull that keeps failing does not count while sends work, even when edits keep coming for over 30 s', async () => {
    const requests = mockFetch((req) => (req.method === 'GET' ? { status: 400 } : { status: 200, body: record() }));
    const base = session();
    const view = setup([base], knownStorage());
    await advance(10);
    for (let i = 0; i < 10; i++) {
      view.rerender({ sessions: [{ ...base, serviceDate: `June ${i + 1}` }] });
      await advance(EDIT_DEBOUNCE_MS + 4000);
      expect(view.result.current.savesStuck).toBe(false);
    }
    expect(writes(requests).length).toBeGreaterThanOrEqual(10);
  });

  it('a failed pull alone never counts, even when an edit stays queued after a send that was answered (413)', async () => {
    mockFetch((req) => (req.method === 'GET' ? { status: 400 } : { status: 413, body: { error: 'big' } }));
    const base = session();
    const view = setup([base], knownStorage());
    await advance(10);
    view.rerender({ sessions: [{ ...base, serviceDate: 'June 3' }] });
    await advance(EDIT_DEBOUNCE_MS + STUCK_AFTER_MS * 2);
    // The server answered the send, so the line stays off (a per-person soft failure is accepted).
    expect(view.result.current.savesStuck).toBe(false);
  });

  it('offline (the flush is not allowed) counts: the line shows after 30 s', async () => {
    mockFetch(() => 'offline');
    const base = session();
    const view = setup([base], knownStorage());
    await advance(10);
    view.rerender({ sessions: [{ ...base, serviceDate: 'June 3' }] });
    await advance(EDIT_DEBOUNCE_MS + STUCK_AFTER_MS + 10);
    expect(view.result.current.savesStuck).toBe(true);
  });

  it('a new sign-in (userId change) never carries the line over', async () => {
    mockFetch(() => ({ status: 503 }));
    const base = session();
    const view = setup([base], knownStorage());
    await advance(10);
    view.rerender({ sessions: [{ ...base, serviceDate: 'June 3' }] });
    await advance(EDIT_DEBOUNCE_MS + STUCK_AFTER_MS + 10);
    expect(view.result.current.savesStuck).toBe(true);
    view.rerender({ sessions: [base], userId: 'user_other' });
    expect(view.result.current.savesStuck).toBe(false);
  });
});

describe('creates while the pull fails (#1098)', () => {
  it('a new person edited after a failed pull is created with a POST', async () => {
    const requests = mockFetch((req) => (req.method === 'GET' ? { status: 500 } : { status: 201, body: record() }));
    const base = session();
    const view = setup([base], memoryStorage());
    await advance(EDIT_DEBOUNCE_MS + 10);
    expect(writes(requests)).toEqual([]);
    view.rerender({ sessions: [{ ...base, serviceDate: 'June 3' }] });
    await advance(EDIT_DEBOUNCE_MS + 10);
    expect(writes(requests).map((r) => r.method)).toEqual(['POST']);
    expect(writes(requests)[0].body).toMatchObject({ id: FLOW, personName: 'Margaret Hayes', serviceDate: 'June 3' });
  });

  it('POST 409 then PATCH 404 drops the queue entry and sends no second POST', async () => {
    const requests = mockFetch((req) => {
      if (req.method === 'GET') {
        return { status: 500 };
      }
      if (req.method === 'POST') {
        return { status: 409, body: { error: 'exists' } };
      }
      return { status: 404, body: { error: 'gone' } };
    });
    const storage = memoryStorage({
      [flowQueueKey(USER)]: JSON.stringify({ queue: { [FLOW]: { serviceDate: 'June 3' } }, known: [], baselines: { [FLOW]: toSyncedFields(session()) } }),
    });
    setup([session({ serviceDate: 'June 3' })], storage);
    await advance(EDIT_DEBOUNCE_MS + 10);
    expect(writes(requests).map((r) => r.method)).toEqual(['POST', 'PATCH']);
    await advance(BACKOFF_START_MS * 8);
    expect(writes(requests).map((r) => r.method)).toEqual(['POST', 'PATCH']);
  });
});
