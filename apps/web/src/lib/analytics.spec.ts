import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter } from 'react-router';
import { isContainerId, pagePattern, pageViewFor, safeReferrer, startAnalytics } from './analytics';

const ORIGIN = 'https://web.example.test';

type Entry = Record<string, unknown>;

function setup(initial: string, options: { containerId?: unknown; referrer?: string } = { containerId: 'GTM-TEST123' }) {
  // One log keeps the order of pushes and scripts.
  const log: { kind: 'push' | 'script'; value: Entry | string }[] = [];
  const router = createMemoryRouter([{ path: '*', element: null }], { initialEntries: [initial] });
  const stop = startAnalytics(router, {
    ...options,
    push: (entry) => {
      log.push({ kind: 'push', value: entry });
    },
    addScript: (src) => {
      log.push({ kind: 'script', value: src });
    },
    origin: ORIGIN,
  });
  const pushes = () => log.filter((l) => l.kind === 'push').map((l) => l.value as Entry);
  const scripts = () => log.filter((l) => l.kind === 'script').map((l) => l.value as string);
  const pageViews = () => pushes().filter((p) => p['event'] === 'gg_page_view');
  return { log, pushes, scripts, pageViews, router, stop };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete (window as unknown as { dataLayer?: unknown }).dataLayer;
});

describe('pagePattern', () => {
  it.each([
    ['/', '/'],
    ['/sign-in', '/sign-in'],
    ['/sign-in/factor-one', '/sign-in'],
    ['/sign-in?next=%2Fpeople', '/sign-in'],
    ['/sign-up', '/sign-up'],
    ['/sign-up/verify-email-address', '/sign-up'],
    ['/people', '/people'],
    ['/people/flow_abc123', '/people/:flowId'],
    ['/people/flow_abc123/obituary', '/people/:flowId/obituary'],
    ['/people/flow_abc123/guide/item-9', '/people/:flowId/guide/:itemId'],
    ['/start', '/start'],
    ['/start/service', '/start/service'],
    ['/start/guide/item-9', '/start/guide/:itemId'],
    ['/account', '/account'],
    ['/join', '/join'],
    ['/nope/flow_abc123', '/not-found'],
    ['/people/flow_abc123/unknown', '/not-found'],
  ])('%s -> %s', (path, pattern) => {
    expect(pagePattern(path)).toBe(pattern);
  });
});

describe('isContainerId', () => {
  it('accepts GTM- ids of 4 to 12 upper-case letters or digits only', () => {
    expect(isContainerId('GTM-ABCD')).toBe(true);
    expect(isContainerId('GTM-ABC123XYZ789')).toBe(true);
    for (const bad of ['', undefined, 'G-ABC123', 'gtm-abcd', 'GTM-', 'GTM-ABC', 'GTM-ABCDEFGHIJKLM', 'GTM-AB"><script>', 42]) {
      expect(isContainerId(bad)).toBe(false);
    }
  });
});

describe('pageViewFor', () => {
  it('uses the pattern, the origin and the generic title', () => {
    const view = pageViewFor('/people/flow_abc123/guide/item-9', ORIGIN);
    expect(view.page_path).toBe('/people/:flowId/guide/:itemId');
    expect(view.page_location).toBe(`${ORIGIN}/people/:flowId/guide/:itemId`);
    expect(view.page_title.length).toBeGreaterThan(0);
  });
});

describe('sign-up steps', () => {
  it('get the sign-up title, not the not-found title', () => {
    expect(pageViewFor('/sign-up/verify', ORIGIN).page_title).toBe(pageViewFor('/sign-up', ORIGIN).page_title);
  });
});

describe('startAnalytics', () => {
  it('loads nothing and pushes nothing without a valid id', () => {
    vi.stubEnv('VITE_GTM_CONTAINER_ID', '');
    for (const containerId of [undefined, '', 'not-an-id', 'G-ABC123', 'GTM-abc']) {
      const { log } = setup('/people', { containerId });
      expect(log).toEqual([]);
    }
  });

  it('reads the container id from the build env', () => {
    vi.stubEnv('VITE_GTM_CONTAINER_ID', 'GTM-ENV1234');
    const { scripts } = setup('/people', {});
    expect(scripts()).toEqual(['https://www.googletagmanager.com/gtm.js?id=GTM-ENV1234']);
  });

  it('pushes the context, then gtm.js, then adds the script, then the first page view', () => {
    const { log } = setup('/people');
    expect(log.map((l) => l.kind)).toEqual(['push', 'push', 'script', 'push']);
    expect(log[0]?.value).toEqual({
      page_path: '/people',
      page_location: `${ORIGIN}/people`,
      page_title: expect.any(String),
      page_referrer: '',
    });
    expect(log[0]?.value).not.toHaveProperty('event');
    expect(log[1]?.value).toEqual({ 'gtm.start': expect.any(Number), event: 'gtm.js' });
    expect(log[2]?.value).toBe('https://www.googletagmanager.com/gtm.js?id=GTM-TEST123');
    expect(log[3]?.value).toEqual({
      event: 'gg_page_view',
      page_path: '/people',
      page_location: `${ORIGIN}/people`,
      page_title: expect.any(String),
      page_referrer: '',
    });
  });

  it('pushes a page view at start and on each new location key, and nothing else', async () => {
    const { pushes, pageViews, router } = setup('/people');
    await router.navigate('/people/flow_abc123');
    await router.navigate('/people/flow_abc123/guide/item-9');
    expect(pageViews().map((p) => p['page_path'])).toEqual(['/people', '/people/:flowId', '/people/:flowId/guide/:itemId']);
    expect(pushes()).toHaveLength(5);
  });

  it('pushes nothing for the same location key, and one for a new key', () => {
    const location = { pathname: '/people', key: 'a' };
    let listener: (state: { location: { pathname: string; key: string } }) => void = () => undefined;
    const router = {
      state: { location },
      subscribe: (fn: typeof listener) => {
        listener = fn;
        return () => undefined;
      },
    };
    const pushed: Entry[] = [];
    startAnalytics(router, { containerId: 'GTM-TEST123', push: (e) => void pushed.push(e), addScript: vi.fn(), origin: ORIGIN });
    const before = pushed.length;
    listener({ location: { pathname: '/people', key: 'a' } });
    expect(pushed).toHaveLength(before);
    listener({ location: { pathname: '/account', key: 'b' } });
    expect(pushed).toHaveLength(before + 1);
    expect(pushed.at(-1)).toMatchObject({ event: 'gg_page_view', page_path: '/account' });
  });

  it('never pushes a real id, query or hash', async () => {
    const { pushes, router } = setup('/people/flow_secret99?x=y#frag');
    await router.navigate('/people/flow_secret99/guide/item_secret88?name=Jane#t=abc');
    const text = JSON.stringify(pushes());
    for (const leak of ['flow_secret99', 'item_secret88', 'x=y', 'frag', 'name=Jane', 't=abc']) {
      expect(text).not.toContain(leak);
    }
  });

  it('reduces a same-origin referrer to a pattern', () => {
    const { pushes } = setup('/people', { containerId: 'GTM-TEST123', referrer: `${ORIGIN}/people/flow_secret99/obituary?x=1#y` });
    expect(pushes()[0]?.['page_referrer']).toBe(`${ORIGIN}/people/:flowId/obituary`);
    expect(JSON.stringify(pushes())).not.toContain('flow_secret99');
  });

  it('keeps only the origin of a cross-origin referrer', () => {
    const { pushes } = setup('/people', { containerId: 'GTM-TEST123', referrer: 'https://search.example/path/with?q=jane#h' });
    expect(pushes()[0]?.['page_referrer']).toBe('https://search.example');
    expect(JSON.stringify(pushes())).not.toContain('jane');
  });

  it('safeReferrer gives an empty string for nothing or garbage', () => {
    expect(safeReferrer('', ORIGIN)).toBe('');
    expect(safeReferrer('not a url', ORIGIN)).toBe('');
  });

  it('pushes no invite token from /join', () => {
    const { pushes, pageViews } = setup('/join?t=queryToken#t=secret');
    const text = JSON.stringify(pushes());
    expect(text).not.toContain('secret');
    expect(text).not.toContain('queryToken');
    expect(pageViews()[0]?.['page_location']).toBe(`${ORIGIN}/join`);
  });

  it('pushes no person name that is on screen', async () => {
    document.body.innerHTML = '<h1>Margaret Ellis</h1>';
    document.title = 'Margaret Ellis';
    const { pushes, router } = setup('/people/flow_abc123/obituary');
    await router.navigate('/people/flow_abc123/service');
    expect(JSON.stringify(pushes())).not.toMatch(/Margaret|Ellis/);
    document.body.innerHTML = '';
  });

  it('stops pushing after the stop function runs', async () => {
    const { pageViews, router, stop } = setup('/people');
    stop();
    await router.navigate('/account');
    expect(pageViews()).toHaveLength(1);
  });

  it('never throws when the push fails', async () => {
    const router = createMemoryRouter([{ path: '*', element: null }], { initialEntries: ['/people'] });
    const push = vi.fn(() => {
      throw new Error('blocked');
    });
    expect(() => startAnalytics(router, { containerId: 'GTM-TEST123', push, addScript: vi.fn() })).not.toThrow();

    const failing = createMemoryRouter([{ path: '*', element: null }], { initialEntries: ['/people'] });
    let count = 0;
    startAnalytics(failing, {
      containerId: 'GTM-TEST123',
      push: (entry) => {
        if (entry['event'] === 'gg_page_view') {
          count += 1;
          throw new Error('blocked');
        }
      },
      addScript: vi.fn(),
    });
    await expect(failing.navigate('/account')).resolves.toBeUndefined();
    expect(count).toBe(2);
  });

  it('pushes to window.dataLayer and adds an async script by default', () => {
    const router = createMemoryRouter([{ path: '*', element: null }], { initialEntries: ['/people'] });
    startAnalytics(router, { containerId: 'GTM-TEST123' });
    const script = document.head.querySelector('script[src*="googletagmanager.com/gtm.js"]') as HTMLScriptElement | null;
    expect(script?.async).toBe(true);
    expect(script?.src).toContain('id=GTM-TEST123');
    script?.remove();
    const layer = (window as unknown as { dataLayer: Entry[] }).dataLayer;
    expect(layer.map((e) => e['event'])).toEqual([undefined, 'gtm.js', 'gg_page_view']);
  });
});
