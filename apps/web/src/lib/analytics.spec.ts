import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter } from 'react-router';
import { isMeasurementId, pagePattern, pageViewFor, safeReferrer, startAnalytics } from './analytics';

const ORIGIN = 'https://web.example.test';

function setup(initial: string, options: { measurementId?: unknown; referrer?: string } = { measurementId: 'G-TEST123' }) {
  const calls: unknown[][] = [];
  const scripts: string[] = [];
  const router = createMemoryRouter([{ path: '*', element: null }], { initialEntries: [initial] });
  const stop = startAnalytics(router, {
    ...options,
    gtag: (...args) => {
      calls.push(args);
    },
    addScript: (src) => {
      scripts.push(src);
    },
    origin: ORIGIN,
  });
  return { calls, scripts, router, stop };
}

const pageViews = (calls: unknown[][]) => calls.filter((c) => c[0] === 'event');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete (window as unknown as { gtag?: unknown }).gtag;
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

describe('isMeasurementId', () => {
  it('accepts G- ids only', () => {
    expect(isMeasurementId('G-ABC123XYZ')).toBe(true);
    for (const bad of ['', undefined, 'UA-123', 'g-abc', 'G-', 'G-abc', 'G-ABC"><script>', 42]) {
      expect(isMeasurementId(bad)).toBe(false);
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
  it('loads nothing and sends nothing without a valid id', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', '');
    for (const measurementId of [undefined, '', 'not-an-id', 'UA-1']) {
      const { calls, scripts } = setup('/people', { measurementId });
      expect(scripts).toEqual([]);
      expect(calls).toEqual([]);
    }
  });

  it('adds one script and configures privacy-safe settings', () => {
    const { calls, scripts } = setup('/people');
    expect(scripts).toEqual(['https://www.googletagmanager.com/gtag/js?id=G-TEST123']);
    const config = calls.find((c) => c[0] === 'config');
    expect(config).toEqual([
      'config',
      'G-TEST123',
      {
        page_location: `${ORIGIN}/people`,
        page_title: expect.any(String),
        send_page_view: false,
        allow_google_signals: false,
        allow_ad_personalization_signals: false,
      },
    ]);
    expect(JSON.stringify(calls)).not.toContain('user_id');
  });

  it('sends a page view at start and on each route change, and nothing else', async () => {
    const { calls, router } = setup('/people');
    await router.navigate('/people/flow_abc123');
    await router.navigate('/people/flow_abc123/guide/item-9');
    const paths = pageViews(calls).map((c) => (c[2] as { page_path: string }).page_path);
    expect(paths).toEqual(['/people', '/people/:flowId', '/people/:flowId/guide/:itemId']);
    expect(new Set(calls.map((c) => c[0]))).toEqual(new Set(['js', 'set', 'config', 'event']));
    expect(pageViews(calls).every((c) => c[1] === 'page_view')).toBe(true);
  });

  it('never sends a real id, query or hash', async () => {
    const { calls, router } = setup('/people/flow_secret99?x=y#frag');
    await router.navigate('/people/flow_secret99/guide/item_secret88?name=Jane#t=abc');
    const text = JSON.stringify(calls);
    for (const leak of ['flow_secret99', 'item_secret88', 'x=y', 'frag', 'name=Jane', 't=abc']) {
      expect(text).not.toContain(leak);
    }
  });

  it('sets a safe page_location before config, then sends the page view', () => {
    const { calls } = setup('/people/flow_secret99/guide/item_secret88?q=1#h');
    expect(calls.map((c) => c[0]).slice(0, 3)).toEqual(['js', 'set', 'config']);
    const safe = {
      page_location: `${ORIGIN}/people/:flowId/guide/:itemId`,
      page_title: expect.any(String),
      page_referrer: '',
    };
    expect(calls[1]).toEqual(['set', safe]);
    expect(calls[2]?.[2]).toMatchObject({ page_location: safe.page_location, page_title: safe.page_title });
  });

  it('reduces a same-origin referrer to a pattern', () => {
    const { calls } = setup('/people', { measurementId: 'G-TEST123', referrer: `${ORIGIN}/people/flow_secret99/obituary?x=1#y` });
    expect((calls[1]?.[1] as { page_referrer: string }).page_referrer).toBe(`${ORIGIN}/people/:flowId/obituary`);
    expect(JSON.stringify(calls)).not.toContain('flow_secret99');
  });

  it('keeps only the origin of a cross-origin referrer', () => {
    const { calls } = setup('/people', { measurementId: 'G-TEST123', referrer: 'https://search.example/path/with?q=jane#h' });
    expect((calls[1]?.[1] as { page_referrer: string }).page_referrer).toBe('https://search.example');
    expect(JSON.stringify(calls)).not.toContain('jane');
  });

  it('sets safe values again on each route change, before the page view', async () => {
    const { calls, router } = setup('/people');
    await router.navigate('/people/flow_secret99');
    const tail = calls.slice(-2);
    expect(tail.map((c) => c[0])).toEqual(['set', 'event']);
    expect((tail[0]?.[1] as { page_location: string }).page_location).toBe(`${ORIGIN}/people/:flowId`);
    expect(JSON.stringify(calls)).not.toContain('flow_secret99');
  });

  it('safeReferrer gives an empty string for nothing or garbage', () => {
    expect(safeReferrer('', ORIGIN)).toBe('');
    expect(safeReferrer('not a url', ORIGIN)).toBe('');
  });

  it('sends no invite token from /join', () => {
    const { calls } = setup('/join?t=queryToken#t=secret');
    const text = JSON.stringify(calls);
    expect(text).not.toContain('secret');
    expect(text).not.toContain('queryToken');
    expect((pageViews(calls)[0]?.[2] as { page_location: string }).page_location).toBe(`${ORIGIN}/join`);
  });

  it('sends no person name that is on screen', async () => {
    document.body.innerHTML = '<h1>Margaret Ellis</h1>';
    document.title = 'Margaret Ellis';
    const { calls, router } = setup('/people/flow_abc123/obituary');
    await router.navigate('/people/flow_abc123/service');
    expect(JSON.stringify(calls)).not.toMatch(/Margaret|Ellis/);
    document.body.innerHTML = '';
  });

  it('stops sending after the stop function runs', async () => {
    const { calls, router, stop } = setup('/people');
    stop();
    await router.navigate('/account');
    expect(pageViews(calls)).toHaveLength(1);
  });

  it('never throws when gtag fails', async () => {
    const router = createMemoryRouter([{ path: '*', element: null }], { initialEntries: ['/people'] });
    const gtag = vi.fn(() => {
      throw new Error('blocked');
    });
    expect(() => startAnalytics(router, { measurementId: 'G-TEST123', gtag, addScript: vi.fn() })).not.toThrow();
    const failing = createMemoryRouter([{ path: '*', element: null }], { initialEntries: ['/people'] });
    let count = 0;
    startAnalytics(failing, {
      measurementId: 'G-TEST123',
      gtag: (...args) => {
        if (args[0] === 'event') {
          count += 1;
          throw new Error('blocked');
        }
      },
      addScript: vi.fn(),
    });
    await expect(failing.navigate('/account')).resolves.toBeUndefined();
    expect(count).toBe(2);
  });

  it('adds an async script to the page by default', () => {
    const router = createMemoryRouter([{ path: '*', element: null }], { initialEntries: ['/people'] });
    startAnalytics(router, { measurementId: 'G-TEST123' });
    const script = document.head.querySelector('script[src*="googletagmanager.com/gtag/js"]') as HTMLScriptElement | null;
    expect(script?.async).toBe(true);
    expect(script?.src).toContain('id=G-TEST123');
    script?.remove();
  });
});
