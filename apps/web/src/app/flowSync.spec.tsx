/**
 * #520: background sync wired into the real App. Runs only with the editor flag, the sync flag and
 * a signed-in user. fetch is stubbed, so no network. Flags are mocked per test.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { renderApp } from '../test/renderApp';
import userEvent from '@testing-library/user-event';
import type { ClerkLoadResult } from '../lib/authClient';
import { fakeClerk } from '../test-clerk';

const USER = 'user_test';
const OWNER_UUID = '11111111-1111-4111-8111-111111111111';
const FLOW = '22222222-2222-4222-8222-222222222222';

const mocks = vi.hoisted(() => ({
  cms: true,
  sync: true,
  auth: true,
  loadClerk: vi.fn<() => Promise<ClerkLoadResult>>(),
  getProfile: vi.fn(),
}));

vi.mock('../lib/features', () => ({
  get AUTH_ENABLED() {
    return mocks.auth;
  },
  OBITUARY_DRAFTING_ENABLED: false,
  PAYMENTS_ENABLED: false,
  SHARING_ENABLED: false,
}));
vi.mock('../lib/cmsFlag', () => ({
  get CMS_ENABLED() {
    return mocks.cms;
  },
}));
vi.mock('../lib/syncFlag', () => ({
  get SYNC_ENABLED() {
    return mocks.sync;
  },
}));
vi.mock('../lib/authClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/authClient')>();
  return { ...actual, loadClerk: mocks.loadClerk };
});
vi.mock('@griever/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@griever/api-client')>();
  return { ...actual, getProfile: mocks.getProfile };
});

import { App } from './app';

interface Call {
  method: string;
  path: string;
  body: unknown;
}
let calls: Call[] = [];
let gatewayDown = false;
let serverHasNothing = false;
let serverStatus = 200;

function stubGateway() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? 'GET';
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (gatewayDown) {
        throw new TypeError('Failed to fetch');
      }
      if (serverStatus !== 200) {
        return new Response(JSON.stringify({ error: 'x' }), { status: serverStatus, headers: { 'Content-Type': 'application/json' } });
      }
      const record = {
        id: FLOW,
        ownerId: OWNER_UUID,
        role: 'owner',
        facts: {
          personName: 'Margaret Hayes',
          dateOfPassing: null,
          serviceDate: null,
          obituaryUrl: null,
          obituaryPublisher: null,
          serviceReady: false,
        },
        updatedAt: '2026-10-01T00:00:00.000Z',
        updatedBy: null,
      };
      const body = method === 'GET' ? (serverHasNothing ? [] : [record]) : record;
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }),
  );
}

const flowCalls = () => calls.filter((c) => c.path.startsWith('/flows'));

function seed() {
  window.localStorage.setItem(
    'gg.sessions.v1',
    JSON.stringify([
      {
        id: 's1',
        flowId: FLOW,
        ownerId: null,
        role: 'owner',
        personName: 'Margaret Hayes',
        dateOfPassing: '',
        senderName: 'Anna',
        obituaryUrl: '',
        createdAt: '2026-10-10T00:00:00.000Z',
        lastOpenedAt: '2026-10-10T00:00:00.000Z',
        drafts: {},
        draftsUpdatedAt: {},
        serviceReady: false,
        recipientsNotified: {},
        momentCompletedAt: {},
        remindersScheduled: [],
      },
    ]),
  );
}

function signedIn(signed: boolean) {
  mocks.getProfile.mockResolvedValue({
    ok: true,
    profile: {
      id: USER,
      senderName: 'Anna',
      contactSource: null,
      firstName: null,
      lastName: null,
      fullName: null,
      birthDate: null,
      address: null,
      accountType: 'owner',
      createdAt: '2026-10-11T00:00:00.000Z',
      updatedAt: '2026-10-11T00:00:00.000Z',
    },
  });
  mocks.loadClerk.mockResolvedValue(fakeClerk(signed ? { userId: USER } : {}).load);
}

/**
 * The server has someone else's flow under FLOW: create gets 409 `taken`, PATCH gets 404 (#942). Any
 * other id is free. The PATCH waits for `gate` when one is given, so a test can act before the move.
 */
function stubSquattedGateway(gate?: Promise<void>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      calls.push({ method, path, body });
      const reply = (status: number, json: unknown) =>
        new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
      if (method === 'GET') {
        return reply(200, []);
      }
      if (method === 'POST' && body?.['id'] === FLOW) {
        return reply(409, { error: 'That person already exists.', code: 'taken' });
      }
      if (method === 'PATCH' && path === `/flows/${FLOW}`) {
        await gate;
        return reply(404, { error: 'That could not be found.' });
      }
      return reply(201, { id: body?.['id'], ownerId: OWNER_UUID, role: 'owner', facts: body, updatedAt: '2026-10-01T00:00:00.000Z', updatedBy: null });
    }),
  );
}

async function editName(text: string) {
  const user = userEvent.setup();
  await screen.findByRole('heading', { level: 1, name: 'Overview' });
  await user.click(within(screen.getByRole('main')).getByRole('button', { name: /^The person/ }));
  await screen.findByRole('heading', { level: 1, name: 'The person' });
  await user.type(screen.getByLabelText('Their name'), text);
}

beforeEach(() => {
  mocks.cms = true;
  mocks.sync = true;
  mocks.auth = true;
  gatewayDown = false;
  serverHasNothing = false;
  serverStatus = 200;
  calls = [];
  mocks.loadClerk.mockReset();
  mocks.getProfile.mockReset();
  window.localStorage.clear();
  seed();
  stubGateway();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a calm line when saves are stuck (#1098)', () => {
  const stuckLine = /Your latest changes are saved in this browser/;

  it('shows once edits have waited past the threshold on a failing server, in a polite live region, and clears after a good save', async () => {
    signedIn(true);
    serverStatus = 500;
    // An edit waiting in the saved queue for a person the server holds.
    window.localStorage.setItem(
      `gg.flowQueue.v1:${USER}`,
      JSON.stringify({ queue: { [FLOW]: { personName: 'Margaret Hayes' } }, known: [FLOW], baselines: {} }),
    );
    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      renderApp(<App />);
      const advance = async (ms: number) => {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      };
      await advance(5000);
      expect(screen.queryByText(stuckLine)).not.toBeInTheDocument();
      await advance(30_000);
      const line = screen.getByText(stuckLine);
      expect(line.textContent).not.toContain('!');
      const region = line.closest('[role="status"]');
      expect(region).toHaveAttribute('aria-live', 'polite');
      // The server answers again: the next try sends the edit and the line goes.
      serverStatus = 200;
      await advance(300_000);
      expect(screen.queryByText(stuckLine)).not.toBeInTheDocument();
      expect(flowCalls().some((c) => c.method === 'PATCH')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('when this browser cannot save either, only that line shows', async () => {
    signedIn(true);
    serverStatus = 500;
    window.localStorage.setItem(
      `gg.flowQueue.v1:${USER}`,
      JSON.stringify({ queue: { [FLOW]: { personName: 'Margaret Hayes' } }, known: [FLOW], baselines: {} }),
    );
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      renderApp(<App />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40_000);
      });
      expect(screen.getByText(/This browser isn't saving right now/)).toBeInTheDocument();
      expect(screen.queryByText(stuckLine)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it('does not show when saves reach the server', async () => {
    signedIn(true);
    renderApp(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Overview' });
    expect(screen.queryByText(stuckLine)).not.toBeInTheDocument();
  });
});

describe('background sync in the app (#520)', () => {
  it('signed in, editor on, sync on: an edit is sent as a PATCH after the debounce', async () => {
    signedIn(true);
    renderApp(<App />);
    await editName(' Jr');
    await waitFor(() => expect(flowCalls().some((c) => c.method === 'PATCH')).toBe(true), { timeout: 5000 });
    const patch = flowCalls().find((c) => c.method === 'PATCH');
    expect(patch?.path).toBe(`/flows/${FLOW}`);
    expect(patch?.body).toMatchObject({ personName: 'Margaret Hayes Jr' });
    expect(Object.keys(patch?.body as object)).not.toContain('drafts');
  });

  it('pulls again when the window gets focus', async () => {
    signedIn(true);
    renderApp(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Overview' });
    await waitFor(() => expect(flowCalls().filter((c) => c.method === 'GET')).toHaveLength(1));
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(flowCalls().filter((c) => c.method === 'GET').length).toBeGreaterThan(1));
  });

  it('a fresh device lands on Overview when the first sync brings people (#566)', async () => {
    window.localStorage.removeItem('gg.sessions.v1');
    signedIn(true);
    renderApp(<App />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: "Who you've lost" })).not.toBeInTheDocument();
    expect(screen.getAllByText('Margaret Hayes').length).toBeGreaterThan(0);
  });

  it('a fresh device waits at most 1.5 s for the first sync: loading at 1400 ms, the empty Overview at 1600 ms (#566, #603)', async () => {
    window.localStorage.removeItem('gg.sessions.v1');
    signedIn(true);
    // The server never answers; the landing must not wait on it past the cap.
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      renderApp(<App />);
      // Let Clerk and the profile resolve without moving the clock.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1300);
      });
      // 1400 ms in: still the quiet loading status, not an empty list.
      expect(screen.queryByRole('heading', { level: 1, name: "Who you've lost" })).not.toBeInTheDocument();
      expect(screen.getByText('Loading…')).toBeInTheDocument();
      expect(screen.getAllByRole('banner')).toHaveLength(1);
      expect(screen.getAllByRole('navigation', { name: /^Sections/ })).toHaveLength(1);
      expect(screen.getAllByRole('main')).toHaveLength(1);
      expect(screen.getAllByRole('complementary')).toHaveLength(1);
      expect(document.querySelector('[aria-current]')).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.getByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { level: 1, name: "Who you've lost" })).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('during the first-sync wait the nav is full, a section offers no Start button, and Start appears once the wait ends (#597)', async () => {
    window.localStorage.removeItem('gg.sessions.v1');
    signedIn(true);
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      renderApp(<App />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(screen.getByText('Loading…')).toBeInTheDocument();
      const nav = within(screen.getByRole('navigation', { name: /^Sections/ }));
      expect(nav.getAllByRole('button')).toHaveLength(5);
      expect(nav.getAllByRole('link')).toHaveLength(2);
      expect(screen.getByRole('complementary', { name: "What you'll need" }).querySelector('[data-checklist-item]')).not.toBeNull();
      await act(async () => {
        nav.getByRole('button', { name: /^Obituary/ }).click();
      });
      expect(screen.getByRole('heading', { level: 1, name: 'Obituary' })).toBeInTheDocument();
      expect(screen.getByText('One moment. We are checking your account for people.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: "Start with someone I've lost" })).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1600);
      });
      expect(screen.getByRole('button', { name: "Start with someone I've lost" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a deep link to a person the first pull brings opens that page once they arrive (#849)', async () => {
    window.localStorage.removeItem('gg.sessions.v1');
    signedIn(true);
    renderApp(<App />, { path: `/people/${FLOW}/service` });
    expect(await screen.findByRole('heading', { level: 1, name: 'Service' })).toBeInTheDocument();
    expect(window.location.pathname).toBe(`/people/${FLOW}/service`);
  });

  it('a deep link to a person not in this account waits the first-pull cap, then shows Who you\'ve lost with a calm line, never the id (#849)', async () => {
    const other = '33333333-3333-4333-8333-333333333333';
    signedIn(true);
    // The device list is already kept for this account, as after any earlier sign-in.
    window.localStorage.setItem('gg.sessionsAccount.v1', USER);
    // The server never answers, so only the cap ends the wait.
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      renderApp(<App />, { path: `/people/${other}` });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1300);
      });
      expect(screen.getByRole('heading', { level: 1, name: 'One moment' })).toBeInTheDocument();
      expect(window.location.pathname).toBe(`/people/${other}`);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.getByRole('heading', { level: 1, name: "Who you've lost" })).toBeInTheDocument();
      expect(screen.getByText("That page isn't here. The people you've lost are below.")).toBeInTheDocument();
      expect(window.location.pathname).toBe('/people');
      expect(document.body.textContent).not.toContain(other);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a person arriving from the first sync while a section is empty opens in the same section, with a polite note and no focus jump (#597)', async () => {
    window.localStorage.removeItem('gg.sessions.v1');
    signedIn(true);
    let answer: (response: Response) => void = () => undefined;
    const record = {
      id: FLOW,
      ownerId: OWNER_UUID,
      role: 'owner',
      facts: { personName: 'Margaret Hayes', dateOfPassing: null, serviceDate: null, obituaryUrl: null, obituaryPublisher: null, serviceReady: false },
      updatedAt: '2026-10-01T00:00:00.000Z',
      updatedBy: null,
    };
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))));
    const user = userEvent.setup();
    renderApp(<App />);
    await screen.findByText('Loading…');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('button', { name: /^Obituary/ }));
    const heading = await screen.findByRole('heading', { level: 1, name: 'Obituary' });
    const other = within(screen.getByRole('main')).getByRole('button', { name: "What you'll need" });
    other.focus();
    await act(async () => {
      answer(new Response(JSON.stringify([record]), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    });
    await waitFor(() => expect(screen.getByLabelText(/Given name/)).toHaveValue('Margaret'));
    expect(screen.getByRole('heading', { level: 1, name: 'Obituary' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: "Start with someone I've lost" })).toBeNull();
    expect(screen.getByText('A person is here now. Their page is open.')).toBeInTheDocument();
    expect(heading).not.toHaveFocus();
    expect(other).toHaveFocus();
  });

  it('Your account opens during a sync that never answers, and the landing does not pull it away (#584)', async () => {
    window.localStorage.removeItem('gg.sessions.v1');
    signedIn(true);
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      renderApp(<App />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(screen.getByText('Loading…')).toBeInTheDocument();
      const nav = within(screen.getByRole('navigation', { name: /^Sections/ }));
      await act(async () => {
        nav.getByRole('link', { name: 'Your account' }).click();
      });
      expect(screen.getByRole('heading', { level: 1, name: 'Account' })).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(screen.getByRole('heading', { level: 1, name: 'Account' })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { level: 1, name: "Who you've lost" })).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a fresh device lands on the empty Overview at once when the first sync finds nobody (#566, #603)', async () => {
    window.localStorage.removeItem('gg.sessions.v1');
    serverHasNothing = true;
    signedIn(true);
    renderApp(<App />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' }, { timeout: 1400 })).toBeInTheDocument();
  });

  it('makes no /flows calls with the editor off', async () => {
    mocks.cms = false;
    signedIn(true);
    renderApp(<App />);
    // Signed in and loaded (the profile was asked for), so only the editor gate keeps sync off.
    await waitFor(() => expect(mocks.getProfile).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 1500));
    expect(flowCalls()).toEqual([]);
  });

  it('makes no /flows calls with sync off', async () => {
    mocks.sync = false;
    signedIn(true);
    renderApp(<App />);
    await editName(' Jr');
    await new Promise((r) => setTimeout(r, 1500));
    expect(flowCalls()).toEqual([]);
  });

  it('makes no /flows calls when signed out, even with this device marked as signed in before', async () => {
    window.localStorage.setItem('gg.signedIn.v1', USER);
    signedIn(false);
    renderApp(<App />);
    await screen.findByRole('heading', { level: 1 });
    await new Promise((r) => setTimeout(r, 1500));
    expect(flowCalls()).toEqual([]);
  });

  it('makes no /flows calls with accounts off, even after an edit', async () => {
    mocks.auth = false;
    window.localStorage.setItem('gg.signedIn.v1', USER);
    signedIn(true);
    renderApp(<App />);
    await editName(' Jr');
    await new Promise((r) => setTimeout(r, 1500));
    expect(flowCalls()).toEqual([]);
  });

  it('gateway offline: no notice, and the editor still saves on the device', async () => {
    gatewayDown = true;
    signedIn(true);
    renderApp(<App />);
    await editName(' Jr');
    await waitFor(() => expect(flowCalls().length).toBeGreaterThan(0), { timeout: 5000 });
    expect(screen.queryByText("This browser isn't saving right now. Keep this tab open, or copy anything important.")).toBeNull();
    for (const note of screen.queryAllByRole('status')) {
      expect(note.textContent).not.toMatch(/sync|offline|reach|connect/i);
    }
    expect(screen.queryByText(/sync|offline|couldn't reach/i)).toBeNull();
    const saved = JSON.parse(window.localStorage.getItem('gg.sessions.v1') ?? '[]');
    expect(saved[0].personName).toBe('Margaret Hayes Jr');
  });

  it('another account\'s unsynced person is never sent, nor shown, when a different account signs in', async () => {
    serverHasNothing = true;
    window.localStorage.setItem('gg.sessionsAccount.v1', 'user_previous');
    window.localStorage.setItem(
      'gg.sessions.v1',
      JSON.stringify([{ ...JSON.parse(window.localStorage.getItem('gg.sessions.v1') ?? '[]')[0], heldFor: 'user_previous' }]),
    );
    signedIn(true);
    renderApp(<App />);
    await waitFor(() => expect(mocks.getProfile).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 1500));
    expect(flowCalls().filter((c) => c.method !== 'GET')).toEqual([]);
    expect(screen.queryByText(/Margaret Hayes/)).toBeNull();
    expect(window.localStorage.getItem('gg.sessionsStash.v1:user_previous')).toContain('Margaret Hayes');
  });

  it('with no earlier account on the device, a local person is adopted and sent', async () => {
    serverHasNothing = true;
    signedIn(true);
    renderApp(<App />);
    await waitFor(() => expect(flowCalls().some((c) => c.method === 'POST' && c.path === '/flows')).toBe(true), { timeout: 5000 });
  });

  it('a person whose id someone else took first moves to a new id, and their open page follows by replace (#942)', async () => {
    seed();
    stubSquattedGateway();
    signedIn(true);
    renderApp(<App />, { path: `/people/${FLOW}/service` });
    expect(await screen.findByRole('heading', { level: 1, name: 'Service' })).toBeInTheDocument();
    const entries = window.history.length;
    await waitFor(() => expect(window.location.pathname).not.toBe(`/people/${FLOW}/service`), { timeout: 5000 });
    const saved = JSON.parse(window.localStorage.getItem('gg.sessions.v1') ?? '[]')[0];
    expect(saved.flowId).not.toBe(FLOW);
    expect(saved.formerFlowIds).toEqual([FLOW]);
    expect(window.location.pathname).toBe(`/people/${saved.flowId}/service`);
    expect(window.history.length).toBe(entries);
    expect(screen.getByRole('heading', { level: 1, name: 'Service' })).toBeInTheDocument();
    const creates = flowCalls().filter((c) => c.method === 'POST');
    expect(creates.map((c) => (c.body as { id: string }).id)).toEqual([FLOW, saved.flowId]);
    expect(creates[1].body).toMatchObject({ personName: 'Margaret Hayes' });
  });

  it("an old link to a person's former id opens that person under their new id (#942)", async () => {
    const moved = '44444444-4444-4444-8444-444444444444';
    const [person] = JSON.parse(window.localStorage.getItem('gg.sessions.v1') ?? '[]');
    window.localStorage.setItem('gg.sessions.v1', JSON.stringify([{ ...person, flowId: moved, formerFlowIds: [FLOW] }]));
    serverHasNothing = true;
    signedIn(true);
    renderApp(<App />, { path: `/people/${FLOW}/obituary?from=link#top` });
    await waitFor(() => expect(window.location.pathname).toBe(`/people/${moved}/obituary`));
    expect(window.location.search).toBe('?from=link');
    expect(window.location.hash).toBe('#top');
    expect(await screen.findByRole('heading', { level: 1, name: 'Obituary' })).toBeInTheDocument();
    expect(screen.queryByText("That page isn't here. The people you've lost are below.")).toBeNull();
  });

  it('keeps focus in the field being typed in when the person moves to a new id (#942)', async () => {
    let release: () => void = () => undefined;
    stubSquattedGateway(new Promise<void>((resolve) => (release = resolve)));
    signedIn(true);
    renderApp(<App />, { path: `/people/${FLOW}/person` });
    expect(await screen.findByRole('heading', { level: 1, name: 'The person' })).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByLabelText('Their name'));
    expect(screen.getByLabelText('Their name')).toHaveFocus();
    release();
    await waitFor(() => expect(window.location.pathname).not.toBe(`/people/${FLOW}/person`), { timeout: 5000 });
    const saved = JSON.parse(window.localStorage.getItem('gg.sessions.v1') ?? '[]')[0];
    expect(window.location.pathname).toBe(`/people/${saved.flowId}/person`);
    // Let any focus move that the new path would cause run first.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(screen.getByLabelText('Their name')).toHaveFocus();
  });
});
