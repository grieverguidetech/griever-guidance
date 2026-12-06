/**
 * WEB-17 (#1120): the welcome guide opens by itself once, on the empty Overview, and again from Your
 * account. The real App over real localStorage, with a fake Clerk; the flags and the network are mocked.
 */
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderApp } from '../test/renderApp';
import type { ClerkLoadResult } from '../lib/authClient';
import type { Session } from '@griever/hooks';
import { fakeClerk } from '../test-clerk';

const mocks = vi.hoisted(() => ({
  sync: false,
  loadClerk: vi.fn<() => Promise<ClerkLoadResult>>(),
  getProfile: vi.fn(),
  getMembers: vi.fn(),
}));

vi.mock('../lib/features', () => ({
  AUTH_ENABLED: true,
  OBITUARY_DRAFTING_ENABLED: false,
  PAYMENTS_ENABLED: false,
  SHARING_ENABLED: true,
}));
vi.mock('../lib/syncFlag', () => ({
  get SYNC_ENABLED() {
    return mocks.sync;
  },
}));
vi.mock('../lib/cmsFlag', () => ({ CMS_ENABLED: true }));
vi.mock('../lib/authClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/authClient')>();
  return { ...actual, loadClerk: mocks.loadClerk };
});
vi.mock('@griever/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@griever/api-client')>();
  return { ...actual, getProfile: mocks.getProfile, getMembers: mocks.getMembers };
});

import { App } from './app';

const OWNER_UUID = '11111111-1111-4111-8111-111111111111';
const FLOW = '22222222-2222-4222-8222-222222222222';
const TITLE = 'How this site works';
const FLAG = 'gg.introSeen.v1';

function person(): Session {
  return {
    id: 's1',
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
  } as unknown as Session;
}

function signedInAs(accountType: 'owner' | 'member') {
  localStorage.setItem('gg.sessionsAccount.v1', 'u1');
  mocks.getProfile.mockResolvedValue({
    ok: true,
    profile: {
      id: 'u1',
      senderName: 'Anna',
      contactSource: null,
      firstName: null,
      lastName: null,
      fullName: null,
      birthDate: null,
      address: null,
      accountType,
      createdAt: '2026-10-11T00:00:00.000Z',
      updatedAt: '2026-10-11T00:00:00.000Z',
    },
  });
  mocks.getMembers.mockResolvedValue(
    accountType === 'owner'
      ? { ok: true, view: { role: 'owner', members: [], invites: [] } }
      : { ok: true, view: { role: 'member', owner: { id: 'o1', name: 'Anna' } } },
  );
  mocks.loadClerk.mockResolvedValue(fakeClerk({ userId: 'u1' }).load);
}

const overview = () => screen.findByRole('heading', { level: 1, name: 'Overview' });
const dialogTitle = () => screen.findByRole('heading', { level: 2, name: TITLE });
const noDialog = () => expect(screen.queryByRole('heading', { level: 2, name: TITLE })).not.toBeInTheDocument();
/** Lets any pending effect run before checking that nothing opened. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  mocks.sync = false;
  mocks.loadClerk.mockReset();
  mocks.getProfile.mockReset();
  mocks.getMembers.mockReset();
  window.localStorage.clear();
});

describe('the welcome guide on first landing (WEB-17)', () => {
  it('opens once for a new owner on the empty Overview: focus h1, then the dialog, then back to the h1 on Close', async () => {
    signedInAs('owner');
    const user = userEvent.setup();
    // Every focus move, in order: the Overview h1 first, the dialog title in a later move.
    const focused: string[] = [];
    const record = (e: FocusEvent) => {
      const el = e.target as HTMLElement;
      focused.push(`${el.tagName.toLowerCase()}:${el.textContent}`);
    };
    document.addEventListener('focusin', record);
    // The test page has no #root; give the render container that id before the dialog looks for it.
    const view = renderApp(<App />);
    view.container.id = 'root';
    const h1 = await overview();
    const title = await dialogTitle();
    document.removeEventListener('focusin', record);
    expect(title).toHaveFocus();
    expect(focused).toEqual(['h1:Overview', `h2:${TITLE}`]);
    // The page behind is out of reach while it is open.
    expect(view.container).toHaveAttribute('aria-hidden', 'true');
    expect(view.container).toHaveProperty('inert', true);
    expect(localStorage.getItem(FLAG)).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    noDialog();
    expect(h1).toHaveFocus();
  });

  it('Escape closes it and focus returns to the Overview h1', async () => {
    signedInAs('owner');
    const user = userEvent.setup();
    renderApp(<App />);
    const h1 = await overview();
    await dialogTitle();
    await user.keyboard('{Escape}');
    noDialog();
    expect(h1).toHaveFocus();
  });

  it('does not open for an existing owner whose first pull is slow (over 1.5 s), and writes the flag', async () => {
    signedInAs('owner');
    mocks.sync = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1800));
        const record = {
          id: FLOW,
          ownerId: OWNER_UUID,
          role: 'owner',
          facts: { personName: 'Margaret Hayes', dateOfPassing: null, serviceDate: null, obituaryUrl: null, obituaryPublisher: null, serviceReady: false },
          updatedAt: '2026-10-01T00:00:00.000Z',
          updatedBy: null,
        };
        return new Response(JSON.stringify([record]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }),
    );
    renderApp(<App />);
    await overview();
    await waitFor(() => expect(localStorage.getItem(FLAG)).not.toBeNull(), { timeout: 6000 });
    await settle();
    noDialog();
  }, 15000);

  it('does not open, and does not write the flag, when a member\'s profile failed to load', async () => {
    signedInAs('member');
    mocks.getProfile.mockResolvedValue({ ok: false, reason: 'unavailable' });
    renderApp(<App />);
    await overview();
    await waitFor(() => expect(mocks.getProfile).toHaveBeenCalled());
    await settle();
    noDialog();
    expect(localStorage.getItem(FLAG)).toBeNull();
  });

  it('does not take focus from something the person already moved to, and writes the flag', async () => {
    signedInAs('owner');
    const profile = await mocks.getProfile();
    let answer: () => void = () => undefined;
    mocks.getProfile.mockImplementation(() => new Promise((resolve) => { answer = () => resolve(profile); }));
    renderApp(<App />);
    const h1 = await overview();
    await waitFor(() => expect(h1).toHaveFocus());
    const link = within(screen.getByRole('navigation', { name: /^Sections/ })).getAllByRole('link')[0];
    link.focus();
    answer();
    await waitFor(() => expect(localStorage.getItem(FLAG)).not.toBeNull());
    await settle();
    noDialog();
    expect(link).toHaveFocus();
  });

  it('does not open again after a reload once it was closed', async () => {
    signedInAs('owner');
    const user = userEvent.setup();
    const first = renderApp(<App />);
    await dialogTitle();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    first.unmount();
    renderApp(<App />);
    await overview();
    await settle();
    noDialog();
  });

  it('does not open for a member (C11), and still writes the flag', async () => {
    signedInAs('member');
    renderApp(<App />);
    await overview();
    await waitFor(() => expect(localStorage.getItem(FLAG)).not.toBeNull());
    await settle();
    noDialog();
  });

  it('does not open for someone with a person saved, and writes the flag', async () => {
    signedInAs('owner');
    localStorage.setItem('gg.sessions.v1', JSON.stringify([person()]));
    renderApp(<App />);
    await overview();
    await waitFor(() => expect(localStorage.getItem(FLAG)).not.toBeNull());
    await settle();
    noDialog();
  });

  it('does not open on a deep link, and writes the flag', async () => {
    signedInAs('owner');
    renderApp(<App />, { path: '/account' });
    await screen.findByRole('heading', { level: 1, name: 'Account' });
    await waitFor(() => expect(localStorage.getItem(FLAG)).not.toBeNull());
    await settle();
    noDialog();
  });

  it('does not open when this browser has already decided', async () => {
    signedInAs('owner');
    localStorage.setItem(FLAG, '1');
    renderApp(<App />);
    await overview();
    await settle();
    noDialog();
  });
});

describe('the welcome guide from Your account', () => {
  it('opens for a member too, and Close returns focus to the button', async () => {
    signedInAs('member');
    localStorage.setItem(FLAG, '1');
    const user = userEvent.setup();
    renderApp(<App />, { path: '/account' });
    await screen.findByRole('heading', { level: 1, name: 'Account' });
    const support = (await screen.findByRole('heading', { level: 2, name: 'Help and support' })).closest('section') as HTMLElement;
    const button = within(support).getByRole('button', { name: TITLE });
    expect(button).toHaveClass('gg-btn-secondary');
    await user.click(button);
    expect(await dialogTitle()).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    noDialog();
    expect(button).toHaveFocus();
  });
});
