/**
 * #448: with the editor on, the app lands on the Overview (or The person) once per load or sign-in,
 * and "Change" opens "Who you've lost" and stays there; Back from Settings or Profile returns to the Overview (#451). Real localStorage; the flag is mocked.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { renderApp } from '../test/renderApp';
import userEvent from '@testing-library/user-event';
import type { ClerkLoadResult } from '../lib/authClient';
import type { Session } from '@griever/hooks';
import { fakeClerk } from '../test-clerk';

const mocks = vi.hoisted(() => ({
  cms: true,
  auth: false,
  sharing: false,
  loadClerk: vi.fn<() => Promise<ClerkLoadResult>>(),
  getProfile: vi.fn(),
  getMembers: vi.fn(),
  sessions: null as null | { removeSession: (id: string) => boolean },
  updateProfile: vi.fn(),
  /** The account error the App saw last (#849: Back and Forward clear it). */
  accountError: null as string | null,
}));

// Passes through, and keeps the latest sessions handle so a test can remove a person.
vi.mock('@griever/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@griever/hooks')>();
  return {
    ...actual,
    useSessions: (...args: Parameters<typeof actual.useSessions>) => {
      const result = actual.useSessions(...args);
      mocks.sessions = result;
      return result;
    },
    useAccount: (...args: Parameters<typeof actual.useAccount>) => {
      const result = actual.useAccount(...args);
      mocks.accountError = result.error;
      return result;
    },
  };
});

vi.mock('../lib/features', () => ({
  get AUTH_ENABLED() {
    return mocks.auth;
  },
  OBITUARY_DRAFTING_ENABLED: false,
  PAYMENTS_ENABLED: false,
  get SHARING_ENABLED() {
    return mocks.sharing;
  },
}));
vi.mock('../lib/cmsFlag', () => ({
  get CMS_ENABLED() {
    return mocks.cms;
  },
}));
vi.mock('../lib/authClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/authClient')>();
  return { ...actual, loadClerk: mocks.loadClerk };
});
vi.mock('@griever/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@griever/api-client')>();
  return { ...actual, getProfile: mocks.getProfile, getMembers: mocks.getMembers, updateProfile: mocks.updateProfile };
});

import { App } from './app';

const PEOPLE = "Who you've lost";
const HOME = "Who you're writing about";
const CREATE = "Start with someone I've lost";
const ANOTHER = "Someone else I've lost";
const MISSING_LINE = "That page isn't here. The people you've lost are below.";

function person(id: string, name: string, openedAt: string, extra: Partial<Session> = {}) {
  return {
    id,
    personName: name,
    dateOfPassing: '',
    senderName: 'Anna',
    obituaryUrl: '',
    createdAt: openedAt,
    lastOpenedAt: openedAt,
    drafts: {},
    draftsUpdatedAt: {},
    serviceReady: false,
    recipientsNotified: {},
    momentCompletedAt: {},
    remindersScheduled: [],
    ...extra,
  };
}

function seed(...people: ReturnType<typeof person>[]) {
  window.localStorage.setItem('gg.sessions.v1', JSON.stringify(people));
}

function stored(): { id: string; lastOpenedAt: string }[] {
  return JSON.parse(window.localStorage.getItem('gg.sessions.v1') ?? '[]');
}

function h1(name: string) {
  return screen.findByRole('heading', { level: 1, name });
}

/** Flag off: lets any pending effect run, then checks Home is still showing (no bounce back). */
async function expectStaysOnHome() {
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.getByRole('heading', { level: 1, name: HOME })).toBeInTheDocument();
}

/** Lets any pending effect run, then checks "Who you've lost" is still showing (no bounce back). */
async function expectStaysOnPeople() {
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.getByRole('heading', { level: 1, name: PEOPLE })).toBeInTheDocument();
}

/** Waits until the app has made no Back move for 200 ms. */
async function walkSettled(back: { mock: { calls: unknown[] } }) {
  let seen = -1;
  while (seen !== back.mock.calls.length) {
    seen = back.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function signedInAs(accountType: 'owner' | 'member') {
  mocks.auth = true;
  // The device list is already kept for this account, as it is after any earlier sign-in.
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
  const clerk = fakeClerk({ userId: 'u1' });
  mocks.loadClerk.mockResolvedValue(clerk.load);
  return clerk;
}

beforeEach(() => {
  mocks.cms = true;
  mocks.auth = false;
  mocks.sharing = false;
  mocks.loadClerk.mockReset();
  mocks.getProfile.mockReset();
  mocks.getMembers.mockReset();
  mocks.updateProfile.mockReset();
  mocks.accountError = null;
  window.localStorage.clear();
});

describe('landing with the editor on (#448)', () => {
  it('opens the most recently touched person\'s Overview, records the visit and focuses the h1', async () => {
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'), person('s2', 'Harold Price', '2026-10-12T00:00:00.000Z'));
    renderApp(<App />);
    const heading = await h1('Overview');
    await waitFor(() => expect(heading).toHaveFocus());
    // The name shows in The person card summary only: the nav has no name line (#603).
    expect(screen.getAllByText('Harold Price', { exact: true })).toHaveLength(1);
    const harold = stored().find((s) => s.id === 's2');
    expect(Date.parse(harold?.lastOpenedAt ?? '')).toBeGreaterThan(Date.parse('2026-10-12T00:00:00.000Z'));
  });

  it('reopens an unnamed person who has work, instead of making a blank one', async () => {
    seed(person('s1', '', '2026-10-10T00:00:00.000Z', { servicePlace: 'Oak Hill' }));
    renderApp(<App />);
    expect(await h1('Overview')).toBeInTheDocument();
    expect(stored()).toHaveLength(1);
    expect(stored()[0].id).toBe('s1');
  });

  it('after Change, an unnamed person with a checklist tick is listed and kept', async () => {
    const user = userEvent.setup();
    seed(person('s1', '', '2026-10-10T12:00:00.000Z', { checklist: { headstone: 'done' } }));
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: "Who you've lost" }));
    await h1(PEOPLE);
    expect(screen.getByRole('button', { name: 'Not named yet, started Oct 10' })).toBeInTheDocument();
    expect(stored()).toHaveLength(1);
  });

  it('lists a shared (member) person with no name but a service place, and lands without making a blank one', async () => {
    signedInAs('member');
    mocks.sharing = true;
    mocks.getMembers.mockResolvedValue({ ok: true, view: { role: 'member', owner: { id: 'o1', name: 'Anna' } } });
    seed(person('s1', '', '2026-10-10T12:00:00.000Z', { servicePlace: 'Oak Hill', role: 'member', ownerId: 'o1' }));
    renderApp(<App />);
    expect(await h1('Overview')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stored()).toHaveLength(1);
    expect(stored()[0].id).toBe('s1');
  });

  it('opens the Overview when nobody is saved (owner), focusing the h1, and creates no one (#603)', async () => {
    // The first-visit guide would take the focus; welcome.spec.tsx covers it.
    window.localStorage.setItem('gg.introSeen.v1', '1');
    renderApp(<App />);
    const heading = await h1('Overview');
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByRole('button', { name: CREATE })).toBeInTheDocument();
    expect(stored()).toHaveLength(0);
  });

  it('an owner with nobody saved can press "Start with someone I\'ve lost" on Who you\'ve lost (C11)', async () => {
    const user = userEvent.setup();
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: PEOPLE }));
    await h1(PEOPLE);
    await expectStaysOnPeople();
    await user.click(screen.getByRole('button', { name: CREATE }));
    expect(await h1('The person')).toBeInTheDocument();
  });

  it('lands after sign-in too, on the Overview', async () => {
    signedInAs('owner');
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    renderApp(<App />);
    const heading = await h1('Overview');
    await waitFor(() => expect(heading).toHaveFocus());
  });

  it('lands again after signing out and back in', async () => {
    signedInAs('owner');
    const user = userEvent.setup();
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: "Who you've lost" }));
    await h1(PEOPLE);
    await user.click(screen.getByRole('link', { name: 'Your account' }));
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));
    await user.click(await screen.findByRole('button', { name: 'Sign in with the test provider' }));
    expect(await h1('Overview')).toBeInTheDocument();
  });

  it('opens the Overview for a signed-in owner with nobody saved', async () => {
    signedInAs('owner');
    mocks.sharing = true;
    mocks.getMembers.mockResolvedValue({ ok: true, view: { role: 'owner', members: [], invites: [] } });
    renderApp(<App />);
    expect(await h1('Overview')).toBeInTheDocument();
    expect(stored()).toHaveLength(0);
  });

  it('lands a member with nothing shared on the Overview, and Who you\'ve lost has the empty-state copy and no create button (C11)', async () => {
    signedInAs('member');
    mocks.sharing = true;
    mocks.getMembers.mockResolvedValue({ ok: true, view: { role: 'member', owner: { id: 'o1', name: 'Anna' } } });
    const user = userEvent.setup();
    renderApp(<App />);
    expect(await h1('Overview')).toBeInTheDocument();
    await waitFor(() => expect(mocks.getProfile).toHaveBeenCalled());
    expect(screen.getByText('This page fills in when someone shares a person with you.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: CREATE })).not.toBeInTheDocument();
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: PEOPLE }));
    await h1(PEOPLE);
    await expectStaysOnPeople();
    expect(screen.queryByRole('button', { name: CREATE })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: ANOTHER })).not.toBeInTheDocument();
    expect(screen.getByText("When someone adds you to help, the people you're helping will show here.")).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: HOME })).not.toBeInTheDocument();
    expect(stored()).toHaveLength(0);
  });

  it('lands on the Overview when the profile is unavailable, and does not jump later', async () => {
    signedInAs('owner');
    mocks.sharing = true;
    mocks.getProfile.mockResolvedValue({ ok: false, reason: 'unavailable' });
    mocks.getMembers.mockResolvedValue({ ok: true, view: { role: 'owner', members: [], invites: [] } });
    renderApp(<App />);
    expect(await h1('Overview')).toBeInTheDocument();
    await waitFor(() => expect(mocks.getProfile).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument();
    expect(stored()).toHaveLength(0);
  });

  it('"Change" returns to Home and stays there, and Home can still create a person', async () => {
    const user = userEvent.setup();
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: "Who you've lost" }));
    const home = await h1(PEOPLE);
    await waitFor(() => expect(home).toHaveFocus());
    await expectStaysOnPeople();
    expect(screen.getByRole('button', { name: 'Margaret Hayes' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: ANOTHER }));
    expect(await h1('The person')).toBeInTheDocument();
  });

  it('in "Who you\'ve lost" the full nav shows for the person, under the one h1', async () => {
    const user = userEvent.setup();
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: "Who you've lost" }));
    await h1(PEOPLE);
    const nav = screen.getByRole('navigation', { name: /^Sections/ });
    // Every item is a link (each has a URL): the five pages, Who you've lost and Your account.
    expect(within(nav).getAllByRole('link')).toHaveLength(7);
    expect(Array.from(nav.querySelectorAll('a, button')).map((b) => b.textContent?.trim())).toEqual([
      'Overview',
      'Announcement',
      'Service',
      'Obituary',
      'Thank-yous',
      "Who you've lost",
      'Your account',
    ]);
    expect(within(nav).getByRole('link', { name: PEOPLE })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('button', { name: /Change/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    await user.click(within(nav).getByRole('link', { name: 'Your account' }));
    const focused1 = await h1('Account');
    await waitFor(() => expect(focused1).toHaveFocus());
  });

  it('Who you\'ve lost with 2 people shows the full nav and the most recent person\'s checklist, Who you\'ve lost current', async () => {
    const user = userEvent.setup();
    seed(
      person('s1', 'Older Person', '2026-10-01T00:00:00.000Z'),
      person('s2', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'),
    );
    window.history.replaceState(null, '', '/');
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: "Who you've lost" }));
    await h1(PEOPLE);
    const nav = screen.getByRole('navigation', { name: /^Sections/ });
    expect(nav.querySelectorAll('a, button')).toHaveLength(7);
    expect(within(nav).getByRole('link', { name: PEOPLE })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('link', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Sections for Margaret Hayes' })).toBeInTheDocument();
    const aside = screen.getByRole('complementary', { name: "What you'll need" });
    expect(aside.querySelector('[data-checklist-item]')).not.toBeNull();
  });

  it('a section chosen from Who you\'ve lost opens that person there', async () => {
    const user = userEvent.setup();
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: "Who you've lost" }));
    await h1(PEOPLE);
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: /^Service/ }));
    expect(await h1('Service')).toBeInTheDocument();
  });

  it('from Who you\'ve lost with 2 people, Service opens with focus and names the newest person; Back returns to Who you\'ve lost', async () => {
    const user = userEvent.setup();
    seed(
      person('s1', 'Older Person', '2026-10-01T00:00:00.000Z'),
      person('s2', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'),
    );
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: "Who you've lost" }));
    await h1(PEOPLE);
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: /^Service/ }));
    const service = await h1('Service');
    await waitFor(() => expect(service).toHaveFocus());
    expect(screen.getByRole('navigation', { name: 'Sections for Margaret Hayes' })).toBeInTheDocument();
    act(() => {
      window.history.back();
    });
    await h1(PEOPLE);
    expect(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: PEOPLE })).toHaveAttribute('aria-current', 'page');
  });

  it('a checklist item opened from the Who you\'ve lost panel shows the item and names the newest person', async () => {
    const user = userEvent.setup();
    seed(
      person('s1', 'Older Person', '2026-10-01T00:00:00.000Z'),
      person('s2', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'),
    );
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: "Who you've lost" }));
    await h1(PEOPLE);
    const opener = document.querySelector<HTMLElement>('aside [data-checklist-item]');
    expect(opener).not.toBeNull();
    await user.click(opener as HTMLElement);
    await waitFor(() => expect(document.querySelector('h1')?.textContent).not.toBe(PEOPLE));
    expect(screen.getByRole('navigation', { name: 'Sections for Margaret Hayes' })).toBeInTheDocument();
  });

  it('Your account opened from "Who you\'ve lost" shows the full nav for the most recent person, and Change returns to "Who you\'ve lost"', async () => {
    const user = userEvent.setup();
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: "Who you've lost" }));
    await h1(PEOPLE);
    await user.click(screen.getByRole('link', { name: 'Your account' }));
    await h1('Account');
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: /^Sections/ });
    expect(within(nav).getByRole('link', { name: 'Your account' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('link', { name: /^Overview/ })).toBeInTheDocument();
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: "Who you've lost" }));
    const people = await h1(PEOPLE);
    await waitFor(() => expect(people).toHaveFocus());
    await expectStaysOnPeople();
    expect(screen.queryByRole('heading', { level: 1, name: 'Overview' })).not.toBeInTheDocument();
  });

  it('with no person, Your account keeps the full nav, and Who you\'ve lost returns to the list and creates nothing (C11)', async () => {
    signedInAs('member');
    mocks.sharing = true;
    mocks.getMembers.mockResolvedValue({ ok: true, view: { role: 'member', owner: { id: 'o1', name: 'Anna' } } });
    const user = userEvent.setup();
    renderApp(<App />);
    await h1(PEOPLE);
    await user.click(screen.getByRole('link', { name: 'Your account' }));
    await h1('Account');
    const nav = screen.getByRole('navigation', { name: /^Sections/ });
    expect(within(nav).getByRole('button', { name: /^Overview/ })).toBeInTheDocument();
    await user.click(within(nav).getByRole('link', { name: PEOPLE }));
    expect(await h1(PEOPLE)).toBeInTheDocument();
    expect(stored()).toHaveLength(0);
  });

  it('a section chosen in Your account opens the most recent person', async () => {
    const user = userEvent.setup();
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'), person('s2', 'Robert Hayes', '2026-10-20T00:00:00.000Z'));
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: "Who you've lost" }));
    await h1(PEOPLE);
    await user.click(screen.getByRole('link', { name: 'Your account' }));
    await h1('Account');
    const nav = screen.getByRole('navigation', { name: /^Sections/ });
    expect(screen.getByRole('navigation', { name: 'Sections for Robert Hayes' })).toBeInTheDocument();
    await user.click(within(nav).getByRole('link', { name: /^Overview/ }));
    const focused2 = await h1('Overview');
    await waitFor(() => expect(focused2).toHaveFocus());
    expect(screen.getAllByText('Robert Hayes').length).toBeGreaterThan(0);
    expect(screen.queryByText('Margaret Hayes')).not.toBeInTheDocument();
  });

  it('Leaving Settings opened from an Overview returns to that Overview, through the side nav', async () => {
    const user = userEvent.setup();
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    renderApp(<App />);
    await h1('Overview');
    await user.click(screen.getByRole('link', { name: 'Your account' }));
    await h1('Account');
    const nav = screen.getByRole('navigation', { name: /^Sections/ });
    expect(within(nav).getByRole('link', { name: 'Your account' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();
    await user.click(within(nav).getByRole('link', { name: /^Overview/ }));
    expect(await h1('Overview')).toBeInTheDocument();
  });

  it('shows the Overview, never the old Home, before the profile arrives', async () => {
    signedInAs('owner');
    mocks.sharing = true;
    let resolveProfile: (value: unknown) => void = () => undefined;
    mocks.getProfile.mockReturnValue(new Promise((resolve) => { resolveProfile = resolve; }));
    mocks.getMembers.mockResolvedValue({ ok: true, view: { role: 'owner', members: [], invites: [] } });
    renderApp(<App />);
    expect(await h1('Overview')).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.queryByRole('heading', { name: HOME })).not.toBeInTheDocument();
    await act(async () => {
      resolveProfile({
        ok: true,
        profile: { id: 'u1', senderName: 'Anna', contactSource: null, firstName: null, lastName: null, fullName: null, birthDate: null, address: null, accountType: 'owner', createdAt: '2026-10-11T00:00:00.000Z', updatedAt: '2026-10-11T00:00:00.000Z' },
      });
    });
    expect(screen.getByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument();
    expect(stored()).toHaveLength(0);
  });

  it('never renders the old Home when the open person disappears', async () => {
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    renderApp(<App />);
    await h1('Overview');
    // The person is removed under the editor: the render that has no person must not be the old Home.
    act(() => {
      mocks.sessions?.removeSession('s1');
    });
    expect(screen.queryByRole('heading', { name: HOME })).not.toBeInTheDocument();
    expect(await h1(PEOPLE)).toBeInTheDocument();
  });

  it('Leaving Your account returns to the Overview of the open person, through the side nav', async () => {
    signedInAs('owner');
    const user = userEvent.setup();
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    renderApp(<App />);
    await h1('Overview');
    await user.click(screen.getByRole('link', { name: 'Your account' }));
    await h1('Account');
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: /^Overview/ }));
    expect(await h1('Overview')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: PEOPLE })).not.toBeInTheDocument();
  });

  it('with the editor off, loads on Home as before', async () => {
    mocks.cms = false;
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    renderApp(<App />);
    expect(await h1(HOME)).toBeInTheDocument();
    await expectStaysOnHome();
    expect(screen.queryByRole('heading', { level: 1, name: PEOPLE })).not.toBeInTheDocument();
  });
});

describe('navigation (#566)', () => {
  it('shows the logo header, and the people screen has the side nav with Who you\'ve lost current', async () => {
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    const user = userEvent.setup();
    renderApp(<App />);
    await h1('Overview');
    expect(within(screen.getByRole('banner')).getByText('Grievers Guidance')).toBeInTheDocument();
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: PEOPLE }));
    await h1(PEOPLE);
    const nav = screen.getByRole('navigation', { name: /^Sections/ });
    expect(within(nav).getByRole('link', { name: PEOPLE })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('banner')).toBeInTheDocument();
  });

  it('keeps the side nav on Your account after going to another screen and back', async () => {
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    const user = userEvent.setup();
    renderApp(<App />);
    await h1('Overview');
    const sections = () => screen.getByRole('navigation', { name: /^Sections/ });
    await user.click(within(sections()).getByRole('link', { name: 'Your account' }));
    await h1('Account');
    expect(within(sections()).getByRole('link', { name: /^Overview/ })).toBeInTheDocument();
    await user.click(within(sections()).getByRole('link', { name: /^Service/ }));
    await h1('Service');
    await user.click(within(sections()).getByRole('link', { name: 'Your account' }));
    await h1('Account');
    expect(within(sections()).getByRole('link', { name: PEOPLE })).toBeInTheDocument();
    expect(within(sections()).getByRole('link', { name: /^Overview/ })).toBeInTheDocument();
    expect(within(sections()).queryByRole('button', { name: /^The person/ })).toBeNull();
  });

  it('shows no status words in the side nav, only icons with names', async () => {
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z', { sectionStatus: { service: 'ready' } }));
    renderApp(<App />);
    await h1('Overview');
    const nav = screen.getByRole('navigation', { name: /^Sections/ });
    expect(within(nav).queryByText('Not started')).toBeNull();
    expect(within(nav).queryByText('Ready')).toBeNull();
    expect(within(nav).getByRole('img', { name: 'Ready' })).toBeInTheDocument();
    expect(within(nav).getAllByRole('img', { name: 'Not started' }).length).toBeGreaterThan(0);
  });

  it('Back from the first editor screen goes past the sign-in entries and never pushes or shows the sign-in', async () => {
    // Entries before ours stand for Clerk's hash steps: no state of ours.
    window.history.replaceState(null, '');
    window.history.pushState(null, '');
    window.history.pushState(null, '');
    signedInAs('owner');
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    const user = userEvent.setup();
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: /^Service/ }));
    await h1('Service');
    const back = vi.spyOn(window.history, 'back');
    const push = vi.spyOn(window.history, 'pushState');
    act(() => {
      window.history.back();
    });
    const overview = await h1('Overview');
    await waitFor(() => expect(overview).toHaveFocus());
    back.mockClear();
    // Back again lands on the first sign-in step: the app walks on by itself, to the next one and past it.
    act(() => {
      window.history.back();
    });
    await waitFor(() => expect(back.mock.calls.length).toBeGreaterThanOrEqual(2));
    // Let the walk finish (it may go on through older entries of this jsdom tab), so no traversal leaks into the next test.
    await walkSettled(back);
    expect(push).not.toHaveBeenCalled();
    expect(screen.queryByText('Sign in with the test provider')).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument();
    back.mockRestore();
    push.mockRestore();
  });

  describe.each([
    ['Your account', async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: 'Your account' }));
    }, 'Account'],
    ["Who you've lost", async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: PEOPLE }));
    }, PEOPLE],
    ['a section', async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: /^Service/ }));
    }, 'Service'],
  ])('Back then Forward on %s', (_label, go, heading) => {
    it('returns to Overview, then comes back to the screen, with focus on the h1', async () => {
      seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
      const user = userEvent.setup();
      renderApp(<App />);
      await h1('Overview');
      await go(user);
      await h1(heading);
      act(() => {
        window.history.back();
      });
      const overview = await h1('Overview');
      await waitFor(() => expect(overview).toHaveFocus());
      act(() => {
        window.history.forward();
      });
      const again = await h1(heading);
      await waitFor(() => expect(again).toHaveFocus());
      expect(screen.getByRole('navigation', { name: /^Sections/ })).toBeInTheDocument();
    });
  });

  it('Back to a screen whose person was deleted lands on Who you\'ve lost, with no new entry and Forward kept', async () => {
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    const user = userEvent.setup();
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: /^Service/ }));
    await h1('Service');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: PEOPLE }));
    await h1(PEOPLE);
    act(() => {
      mocks.sessions?.removeSession('s1');
    });
    const push = vi.spyOn(window.history, 'pushState');
    act(() => {
      window.history.back();
    });
    await waitFor(() => expect(screen.getByRole('button', { name: CREATE })).toBeInTheDocument());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.getByRole('heading', { level: 1, name: PEOPLE })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: 'Service' })).not.toBeInTheDocument();
    // Removed on this device: no "That page isn't here" line (#849 S3).
    expect(screen.queryByText(MISSING_LINE)).toBeNull();
    expect(push).not.toHaveBeenCalled();
    act(() => {
      window.history.forward();
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.getByRole('heading', { level: 1, name: PEOPLE })).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
    push.mockRestore();
  });

  it('Back to Your account after the person was deleted restores Your account, not Who you\'ve lost', async () => {
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    const user = userEvent.setup();
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: 'Your account' }));
    await h1('Account');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: PEOPLE }));
    await h1(PEOPLE);
    act(() => {
      mocks.sessions?.removeSession('s1');
    });
    act(() => {
      window.history.back();
    });
    expect(await h1('Account')).toBeInTheDocument();
  });

  it('Back then Forward on Settings (signed out, flag on) returns to it', async () => {
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    const user = userEvent.setup();
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: 'Your account' }));
    await h1('Account');
    expect(screen.getByRole('heading', { name: 'Help and support' })).toBeInTheDocument();
    act(() => {
      window.history.back();
    });
    await h1('Overview');
    act(() => {
      window.history.forward();
    });
    expect(await h1('Account')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Help and support' })).toBeInTheDocument();
  });

  it('Back then Forward on the Profile (signed in) returns to it, never to the name prompt', async () => {
    signedInAs('owner');
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    const user = userEvent.setup();
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: 'Your account' }));
    await h1('Account');
    act(() => {
      window.history.back();
    });
    await h1('Overview');
    act(() => {
      window.history.forward();
    });
    expect(await h1('Account')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: /name/i })).toBeNull();
  });

  it('Back then Forward on a checklist item returns to it, and Back lands focus on what opened it', async () => {
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    const user = userEvent.setup();
    renderApp(<App />);
    await h1('Overview');
    const opener = document.querySelector<HTMLElement>('main [data-checklist-item]');
    expect(opener).not.toBeNull();
    const itemId = opener?.getAttribute('data-checklist-item') ?? '';
    await user.click(opener as HTMLElement);
    await waitFor(() => expect(document.querySelector('h1')?.textContent).not.toBe('Overview'));
    const itemTitle = document.querySelector('h1')?.textContent ?? '';
    act(() => {
      window.history.back();
    });
    await h1('Overview');
    await waitFor(() => expect(document.querySelector(`[data-checklist-item="${itemId}"]`)).toHaveFocus());
    act(() => {
      window.history.forward();
    });
    expect(await h1(itemTitle)).toBeInTheDocument();
  });
  it('an item opened from the panel on Your account does not make a later item return there (#584)', async () => {
    signedInAs('owner');
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    const user = userEvent.setup();
    renderApp(<App />);
    await h1('Overview');
    const opener = document.querySelector<HTMLElement>('main [data-checklist-item]');
    const itemX = opener?.getAttribute('data-checklist-item') ?? '';
    await user.click(opener as HTMLElement);
    await waitFor(() => expect(document.querySelector('h1')?.textContent).not.toBe('Overview'));
    const titleX = document.querySelector('h1')?.textContent ?? '';
    await user.click(screen.getByRole('link', { name: 'Your account' }));
    await h1('Account');
    const panelItems = Array.from(document.querySelectorAll<HTMLElement>('aside [data-checklist-item]'));
    const itemY = panelItems.find((node) => node.getAttribute('data-checklist-item') !== itemX);
    expect(itemY).toBeDefined();
    await user.click(itemY as HTMLElement);
    await waitFor(() => expect(document.querySelector('h1')?.textContent).not.toBe('Account'));
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: /^Overview/ }));
    await h1('Overview');
    // Browser Back: Overview, the panel item Y, Your account, then item X.
    for (const expected of [() => document.querySelector('h1')?.textContent !== 'Overview', () => document.querySelector('h1')?.textContent === 'Account', () => document.querySelector('h1')?.textContent === titleX]) {
      act(() => {
        window.history.back();
      });
      await waitFor(() => expect(expected()).toBe(true));
    }
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await h1('Overview');
    expect(screen.queryByRole('heading', { level: 1, name: 'Account' })).toBeNull();
  });

  it('the Back walk past sign-in entries stops at 50 moves, and the last screen stays (#849 S1)', async () => {
    // 120 entries with no state of ours: more than the cap, so an uncapped walk would go on past 50.
    window.history.replaceState(null, '');
    for (let i = 0; i < 119; i += 1) {
      window.history.pushState(null, '');
    }
    signedInAs('owner');
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    renderApp(<App />);
    await h1('Overview');
    const back = vi.spyOn(window.history, 'back');
    try {
      // First press: wait until the app has made all its 50 moves (the test's own press is call 1). The
      // walk starts from a popstate and a React effect, so how long it takes depends on machine load;
      // a fixed quiet window could end before the first move and read 0.
      act(() => {
        window.history.back();
      });
      await waitFor(() => expect(back.mock.calls.length).toBeGreaterThanOrEqual(51), { timeout: 15000 });
      await walkSettled(back);
      // Second press: the cap must hold, so the app makes no more moves.
      act(() => {
        window.history.back();
      });
      await walkSettled(back);
      const byApp = back.mock.calls.length - 2;
      expect(byApp).toBe(50);
      expect(screen.getByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument();
      expect(screen.queryByText('Sign in with the test provider')).toBeNull();
    } finally {
      back.mockRestore();
    }
  });

  it('Back clears an account error, so it is not carried to another screen (#849 S2)', async () => {
    signedInAs('owner');
    mocks.updateProfile.mockResolvedValue({ ok: false, reason: 'unavailable' });
    seed(person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z'));
    const user = userEvent.setup();
    renderApp(<App />);
    await h1('Overview');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: 'Your account' }));
    await h1('Account');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(mocks.accountError).not.toBeNull());
    act(() => {
      window.history.back();
    });
    await h1('Overview');
    await waitFor(() => expect(mocks.accountError).toBeNull());
  });
});

describe('Who you\'ve lost and Your account paths: review fixes (#850)', () => {
  const OLDER = '3f2b8c1e-9d4a-4c7e-b1f0-2a6d5e8c9b10';
  const NEWER = 'b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e';
  const ENDED = "You've been signed out. Your work on this device is safe. Sign in again when you're ready.";

  function seedTwo() {
    seed(
      person('s1', 'Margaret Hayes', '2026-10-10T00:00:00.000Z', { flowId: OLDER }),
      person('s2', 'Harold Price', '2026-10-12T00:00:00.000Z', { flowId: NEWER }),
    );
  }

  it('a deep link to the older person, then Your account: the nav and its links name that person, not the newest', async () => {
    seedTwo();
    const user = userEvent.setup();
    renderApp(<App />, { path: `/people/${OLDER}/service` });
    await h1('Service');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: 'Your account' }));
    await h1('Account');
    const nav = screen.getByRole('navigation', { name: 'Sections for Margaret Hayes' });
    expect(within(nav).getByRole('link', { name: /^Service/ })).toHaveAttribute('href', `/people/${OLDER}/service`);
    await user.click(within(nav).getByRole('link', { name: /^Service/ }));
    await h1('Service');
    expect(window.location.pathname).toBe(`/people/${OLDER}/service`);
  });

  it('a session that ends while on /account keeps the path and the focus, and says so', async () => {
    const clerk = signedInAs('owner');
    seedTwo();
    renderApp(<App />, { path: '/account' });
    // An interaction first: the heading hook only moves focus for someone who has used the page.
    await userEvent.setup().click(await h1('Account'));
    const link = within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: "Who you've lost" });
    link.focus();
    act(() => clerk.endElsewhere());
    expect(await screen.findByText(ENDED)).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(window.location.pathname).toBe('/account');
    expect(link).toHaveFocus();
  });

  it('the remove-member confirm step has no URL and adds no history entry (C9)', async () => {
    mocks.sharing = true;
    signedInAs('owner');
    mocks.getMembers.mockResolvedValue({ ok: true, view: { role: 'owner', members: [{ id: 'm1', name: 'Ben', email: 'ben@example.com' }], invites: [] } });
    seedTwo();
    const user = userEvent.setup();
    renderApp(<App />, { path: '/account' });
    await h1('Account');
    const entries = window.history.length;
    await user.click(await screen.findByRole('button', { name: 'Remove Ben' }));
    expect(await screen.findByRole('button', { name: 'Keep' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/account');
    expect(window.location.search + window.location.hash).toBe('');
    expect(window.history.length).toBe(entries);
  });

  it('Back from a /account deep link, after sign-in, walks past the sign-in entries and keeps the screen', async () => {
    window.history.replaceState(null, '', '/sign-in');
    window.history.pushState(null, '', '/sign-in');
    signedInAs('owner');
    seedTwo();
    const user = userEvent.setup();
    renderApp(<App />, { path: '/account' });
    await h1('Account');
    await user.click(within(screen.getByRole('navigation', { name: /^Sections/ })).getByRole('link', { name: "Who you've lost" }));
    await h1("Who you've lost");
    const back = vi.spyOn(window.history, 'back');
    const push = vi.spyOn(window.history, 'pushState');
    act(() => {
      window.history.back();
    });
    await h1('Account');
    back.mockClear();
    act(() => {
      window.history.back();
    });
    await waitFor(() => expect(back.mock.calls.length).toBeGreaterThanOrEqual(1));
    await walkSettled(back);
    expect(push).not.toHaveBeenCalled();
    expect(screen.queryByText('Sign in with the test provider')).toBeNull();
    // The walk left the sign-in entry. Older entries of this jsdom tab (from earlier tests) may be what it
    // stops on, so the check is that it is an editor screen, never the sign-in path.
    expect(window.location.pathname).not.toMatch(/^\/sign-(in|up)$/);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    back.mockRestore();
    push.mockRestore();
  });

  it('an item opened from Who you\'ve lost, then a reload: closing it still goes Back to Who you\'ve lost', async () => {
    seedTwo();
    const user = userEvent.setup();
    const first = renderApp(<App />, { path: '/people' });
    await h1("Who you've lost");
    await user.click(within(screen.getByRole('complementary', { name: "What you'll need" })).getByRole('button', { name: 'Get a legal pronouncement of death' }));
    await h1('Get a legal pronouncement of death');
    first.unmount();
    renderApp(<App />, { path: window.location.pathname });
    await user.click(await screen.findByRole('button', { name: 'Back' }));
    await h1("Who you've lost");
    expect(window.location.pathname).toBe('/people');
  });
});
