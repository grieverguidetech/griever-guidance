import { act, renderHook } from '@testing-library/react';
import { splitSyncedPatch } from '@griever/shared';
import type { FlowDetails, FlowFacts, FlowRecord, SyncedKey } from '@griever/shared';
import type { FlowEditTimes } from '@griever/api-client';
import type { FlowSyncClient } from './useFlowSync.js';
import { EDIT_DEBOUNCE_MS, flowQueueKey, useFlowSync } from './useFlowSync.js';
import type { SendFlowStorage } from './useSendFlow.js';
import { useSessions } from './useSessions.js';

const USER = 'user_me';
const START = Date.UTC(2026, 10, 30, 12, 0, 0);

type Write = { method: 'POST' | 'PATCH'; body: Record<string, unknown>; times: FlowEditTimes | undefined };

function split(input: unknown): { facts: FlowFacts; details: FlowDetails } {
  return splitSyncedPatch(input) as unknown as { facts: FlowFacts; details: FlowDetails };
}

/** A server that applies the newer-wins rule per key: a key with a later stored time is kept. */
function fakeServer() {
  const values = new Map<string, Record<string, unknown>>();
  const stamps = new Map<string, Record<string, number>>();
  const writes: Write[] = [];
  const asRecord = (id: string): FlowRecord => {
    const parts = split(values.get(id));
    return { id, ownerId: USER, role: 'owner', facts: parts.facts, details: parts.details, updatedAt: 'x', updatedBy: USER };
  };
  const apply = (id: string, fields: Record<string, unknown>, times: FlowEditTimes | undefined) => {
    const stored = values.get(id) ?? {};
    const storedTimes = stamps.get(id) ?? {};
    for (const [key, value] of Object.entries(fields)) {
      const time = times?.[key as SyncedKey] ?? Date.now();
      if ((storedTimes[key] ?? -Infinity) > time) {
        continue;
      }
      stored[key] = value;
      storedTimes[key] = time;
    }
    values.set(id, stored);
    stamps.set(id, storedTimes);
  };
  const client: FlowSyncClient = {
    listFlows: async () => ({ ok: true, flows: [...values.keys()].map(asRecord), dropped: 0, removed: [] }),
    createFlow: async (_t, id, fields, _s, times) => {
      writes.push({ method: 'POST', body: { ...fields }, times });
      apply(id, { ...fields }, times);
      return { ok: true, flow: asRecord(id) };
    },
    patchFlow: async (_t, id, partial, _s, times) => {
      writes.push({ method: 'PATCH', body: { ...partial }, times });
      apply(id, { ...partial }, times);
      return { ok: true, flow: asRecord(id) };
    },
  };
  return { client, values, writes };
}

function memoryStorage(initial: Record<string, string> = {}): SendFlowStorage {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

function device(server: ReturnType<typeof fakeServer>, storage: SendFlowStorage = memoryStorage()) {
  const wakes = new Set<() => void>();
  const control = { offline: false };
  const client: FlowSyncClient = {
    listFlows: server.client.listFlows,
    createFlow: (...a) => (control.offline ? Promise.resolve({ ok: false, reason: 'offline' }) : server.client.createFlow(...a)),
    patchFlow: (...a) => (control.offline ? Promise.resolve({ ok: false, reason: 'offline' }) : server.client.patchFlow(...a)),
  };
  const view = renderHook(() => {
    const sessions = useSessions(storage);
    useFlowSync({
      sessions: sessions.sessions,
      userId: USER,
      getAccessToken: async () => 'tok',
      enabled: true,
      storage,
      subscribe: (fn) => {
        wakes.add(fn);
        return () => void wakes.delete(fn);
      },
      applyRemoteFlows: sessions.applyRemoteFlows,
      moveFlowId: sessions.moveFlowId,
      client,
    });
    return sessions;
  });
  return {
    control,
    storage,
    get sessions() {
      return view.result.current.sessions;
    },
    api: () => view.result.current,
    wake: () => act(() => wakes.forEach((fn) => fn())),
    unmount: view.unmount,
  };
}

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

async function sync(...devices: Array<ReturnType<typeof device>>) {
  await advance(EDIT_DEBOUNCE_MS + 10);
  for (const d of devices) {
    await d.wake();
    await advance(10);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});
afterEach(() => {
  vi.useRealTimers();
});

async function twoDevices() {
  const server = fakeServer();
  const phone = device(server);
  await advance(10);
  act(() => {
    phone.api().createSession({ personName: 'Margaret Hayes' });
  });
  await sync(phone);
  const web = device(server);
  await advance(10);
  expect(web.sessions).toHaveLength(1);
  server.writes.length = 0;
  return { server, phone, web };
}

const edit = (d: ReturnType<typeof device>, announcementMessage: string) =>
  act(() => d.api().updateSession(d.sessions[0].id, { announcementMessage }));

describe('a newer edit wins (#1100)', () => {
  it.each([
    ['the phone recovers first', true],
    ['the web recovers first', false],
  ])('both edit announcementMessage offline, the web edit is later: %s', async (_name, phoneFirst) => {
    const { server, phone, web } = await twoDevices();
    phone.control.offline = true;
    web.control.offline = true;
    edit(phone, 'phone words');
    await advance(EDIT_DEBOUNCE_MS + 10);
    vi.setSystemTime(START + 60_000);
    edit(web, 'web words');
    await advance(EDIT_DEBOUNCE_MS + 10);
    const [first, second] = phoneFirst ? [phone, web] : [web, phone];
    first.control.offline = false;
    await sync(first);
    second.control.offline = false;
    await sync(second);
    await sync(phone, web);
    expect([...server.values.values()][0].announcementMessage).toBe('web words');
    expect(phone.sessions[0].announcementMessage).toBe('web words');
    expect(web.sessions[0].announcementMessage).toBe('web words');
  });

  it('a queued key nobody else changed is still written', async () => {
    const { server, phone, web } = await twoDevices();
    phone.control.offline = true;
    edit(phone, 'phone words');
    await advance(EDIT_DEBOUNCE_MS + 10);
    act(() => web.api().updateSession(web.sessions[0].id, { serviceAddress: 'Elm Street' }));
    await sync(web);
    phone.control.offline = false;
    await sync(phone, web);
    const stored = [...server.values.values()][0];
    expect(stored.announcementMessage).toBe('phone words');
    expect(stored.serviceAddress).toBe('Elm Street');
  });

  it('keys are judged one by one: the older key loses and the newer-here key wins in one patch', async () => {
    const { server, phone, web } = await twoDevices();
    phone.control.offline = true;
    act(() => phone.api().updateSession(phone.sessions[0].id, { announcementMessage: 'phone old', serviceAddress: 'Phone Rd' }));
    await advance(EDIT_DEBOUNCE_MS + 10);
    vi.setSystemTime(START + 60_000);
    edit(web, 'web newer');
    await sync(web);
    phone.control.offline = false;
    await sync(phone, web);
    const stored = [...server.values.values()][0];
    expect(stored.announcementMessage).toBe('web newer');
    expect(stored.serviceAddress).toBe('Phone Rd');
    expect(phone.sessions[0].announcementMessage).toBe('web newer');
    expect(phone.sessions[0].serviceAddress).toBe('Phone Rd');
  });

  it('sends a time only for keys in the same patch, and none for keys already sent', async () => {
    const { server, phone } = await twoDevices();
    edit(phone, 'one');
    await sync(phone);
    vi.setSystemTime(START + 5_000);
    act(() => phone.api().updateSession(phone.sessions[0].id, { serviceAddress: 'Elm Street' }));
    await sync(phone);
    const patches = server.writes.filter((w) => w.method === 'PATCH');
    expect(patches.map((w) => Object.keys(w.times ?? {}))).toEqual([['announcementMessage'], ['serviceAddress']]);
    expect(patches[1].times?.serviceAddress).toBe(START + 5_000);
  });

  it('a re-edit of a queued key takes the new time', async () => {
    const { server, phone } = await twoDevices();
    phone.control.offline = true;
    edit(phone, 'first');
    await advance(EDIT_DEBOUNCE_MS + 10);
    vi.setSystemTime(START + 30_000);
    edit(phone, 'second');
    await advance(EDIT_DEBOUNCE_MS + 10);
    phone.control.offline = false;
    await sync(phone);
    const last = server.writes[server.writes.length - 1];
    expect(last.body).toEqual({ announcementMessage: 'second' });
    expect(last.times).toEqual({ announcementMessage: START + 30_000 });
  });

  it('times are saved with the queue and a restart still sends them', async () => {
    const { server, phone } = await twoDevices();
    phone.control.offline = true;
    const editedAt = Date.now();
    edit(phone, 'kept');
    await advance(EDIT_DEBOUNCE_MS + 10);
    const saved = JSON.parse(phone.storage.getItem(flowQueueKey(USER)) as string);
    expect(Object.values(saved.editTimes)).toEqual([{ announcementMessage: editedAt }]);
    phone.unmount();
    const restarted = device(server, phone.storage);
    await advance(EDIT_DEBOUNCE_MS + 100);
    const last = server.writes[server.writes.length - 1];
    expect(last.body).toEqual({ announcementMessage: 'kept' });
    expect(last.times).toEqual({ announcementMessage: editedAt });
    // Sent: the time leaves storage with the key.
    const after = JSON.parse(restarted.storage.getItem(flowQueueKey(USER)) as string);
    expect(after.editTimes).toEqual({});
    expect(after.queue).toEqual({});
  });

  it('a stored queue from an older build, with no times, flushes with no editedAt', async () => {
    const { server, phone } = await twoDevices();
    phone.control.offline = true;
    edit(phone, 'old build edit');
    await advance(EDIT_DEBOUNCE_MS + 10);
    const saved = JSON.parse(phone.storage.getItem(flowQueueKey(USER)) as string);
    delete saved.editTimes;
    phone.storage.setItem(flowQueueKey(USER), JSON.stringify(saved));
    device(server, phone.storage);
    await advance(EDIT_DEBOUNCE_MS + 100);
    const last = server.writes[server.writes.length - 1];
    expect(last.body).toEqual({ announcementMessage: 'old build edit' });
    expect(last.times).toEqual({});
    expect([...server.values.values()][0].announcementMessage).toBe('old build edit');
  });

  it('a 400 on a timed write is retried once without times and the edit reaches the server', async () => {
    const { server, phone } = await twoDevices();
    const real = server.client.patchFlow;
    server.client.patchFlow = async (token, id, partial, signal, times) => {
      if (times && Object.keys(times).length > 0) {
        server.writes.push({ method: 'PATCH', body: { ...partial }, times });
        return { ok: false, reason: 'invalid' };
      }
      return real(token, id, partial, signal, times);
    };
    edit(phone, 'kept anyway');
    await sync(phone);
    const patches = server.writes.filter((w) => w.method === 'PATCH');
    expect(patches).toHaveLength(2);
    expect(Object.keys(patches[1].times ?? {})).toEqual([]);
    expect([...server.values.values()][0].announcementMessage).toBe('kept anyway');
    const saved = JSON.parse(phone.storage.getItem(flowQueueKey(USER)) as string);
    expect(saved.queue).toEqual({});
  });

  it('a 400 on the untimed retry drops the edit', async () => {
    const { server, phone } = await twoDevices();
    server.client.patchFlow = async () => ({ ok: false, reason: 'invalid' });
    edit(phone, 'refused');
    await sync(phone);
    const saved = JSON.parse(phone.storage.getItem(flowQueueKey(USER)) as string);
    expect(saved.queue).toEqual({});
    expect(saved.editTimes).toEqual({});
  });

  it('an edit made while its request is in flight is sent next with its own time and value', async () => {
    const { server, phone } = await twoDevices();
    const real = server.client.patchFlow;
    let release: () => void = () => undefined;
    let first = true;
    server.client.patchFlow = (token, id, partial, signal, times) => {
      if (first) {
        first = false;
        server.writes.push({ method: 'PATCH', body: { ...partial }, times });
        return new Promise((resolve) => {
          release = () => resolve({ ok: true, flow: null });
        });
      }
      return real(token, id, partial, signal, times);
    };
    edit(phone, 'T1 value');
    await advance(EDIT_DEBOUNCE_MS + 10);
    const t2 = Date.now() + 5_000;
    vi.setSystemTime(t2);
    edit(phone, 'T2 value');
    await advance(10);
    release();
    await advance(EDIT_DEBOUNCE_MS + 10);
    const patches = server.writes.filter((w) => w.method === 'PATCH');
    expect(patches).toHaveLength(2);
    expect(patches[1].body).toEqual({ announcementMessage: 'T2 value' });
    expect(patches[1].times).toEqual({ announcementMessage: t2 });
  });
});
