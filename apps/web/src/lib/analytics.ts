/**
 * Page-view counting with Google Analytics (GA4). The app shows the names of people who died and
 * holds family contact data (C3, C4), so this sends one thing only: a page view that names the
 * route pattern ("/people/:flowId"), never the real path, query, hash or a name. No other events,
 * no user id, no Google signals. Off unless VITE_GA_MEASUREMENT_ID is a valid "G-" id at build time.
 *
 * gtag.js also sends automatic events (session_start, first_visit, user_engagement, scroll) that
 * read the real address and referrer unless told otherwise, so safe values are `set` before
 * `config` and again on every route change.
 *
 * The GA web stream must have Enhanced measurement turned off entirely: its history-based page
 * views would send real URLs from outside this code.
 */
import { titleForPath } from '../routes/useDocumentTitle';
import { parsePath } from '../routes/paths';
import type { Route } from '../routes/paths';

export type Gtag = (...args: unknown[]) => void;

export const NOT_FOUND_PATH = '/not-found';

const MEASUREMENT_ID = /^G-[A-Z0-9]+$/;

export function isMeasurementId(value: unknown): value is string {
  return typeof value === 'string' && MEASUREMENT_ID.test(value);
}

function patternForRoute(route: Route): string {
  switch (route.name) {
    case 'landing':
      return '/';
    case 'signIn':
      return '/sign-in';
    case 'signUp':
      return '/sign-up';
    case 'people':
      return '/people';
    case 'person':
      return '/people/:flowId';
    case 'personSection':
      return `/people/:flowId/${route.section}`;
    case 'personGuide':
      return '/people/:flowId/guide/:itemId';
    case 'start':
      return '/start';
    case 'startSection':
      return `/start/${route.section}`;
    case 'startGuide':
      return '/start/guide/:itemId';
    case 'account':
      return '/account';
    case 'join':
      return '/join';
  }
}

/** The route pattern for a real pathname. Anything the app does not own is "/not-found". */
export function pagePattern(pathname: string): string {
  // Clerk's own steps live under /sign-in/ and /sign-up/ and are part of signing in or up.
  if (pathname.startsWith('/sign-in/')) {
    return '/sign-in';
  }
  if (pathname.startsWith('/sign-up/')) {
    return '/sign-up';
  }
  const route = parsePath(pathname);
  return route === null ? NOT_FOUND_PATH : patternForRoute(route);
}

export type PageView = { page_path: string; page_location: string; page_title: string };

/** What a page view carries. Built from the pathname alone: the query and hash are never read. */
export function pageViewFor(pathname: string, origin: string): PageView {
  const pattern = pagePattern(pathname);
  return {
    page_path: pattern,
    page_location: origin + pattern,
    page_title: titleForPath(pathname.startsWith('/sign-up/') ? '/sign-up' : pathname),
  };
}

/**
 * A referrer safe to send: a same-origin one is reduced to its route pattern, any other keeps only
 * its origin (no path, query or hash), and a missing or unreadable one is "".
 */
export function safeReferrer(referrer: string, origin: string): string {
  try {
    const url = new URL(referrer);
    return url.origin === origin ? origin + pagePattern(url.pathname) : url.origin;
  } catch {
    return '';
  }
}

type RouterLike = {
  state: { location: { pathname: string; key: string } };
  subscribe: (listener: (state: { location: { pathname: string; key: string } }) => void) => () => void;
};

export type AnalyticsOptions = {
  measurementId?: unknown;
  gtag?: Gtag;
  addScript?: (src: string) => void;
  origin?: string;
  referrer?: string;
};

function defaultGtag(): Gtag {
  const w = window as unknown as { dataLayer?: unknown[]; gtag?: Gtag };
  w.dataLayer = w.dataLayer ?? [];
  const layer = w.dataLayer;
  // gtag.js reads the `arguments` object, not an array.
  w.gtag = function () {
    // eslint-disable-next-line prefer-rest-params
    layer.push(arguments);
  };
  return w.gtag;
}

function defaultAddScript(src: string): void {
  const script = document.createElement('script');
  script.async = true;
  script.src = src;
  document.head.appendChild(script);
}

/**
 * Start counting page views for a router. Call it after the boot code that removes the `/join`
 * invitation token (#128). Returns a stop function. A GA failure never throws into the app.
 */
export function startAnalytics(router: RouterLike, options: AnalyticsOptions = {}): () => void {
  const id = options.measurementId ?? import.meta.env['VITE_GA_MEASUREMENT_ID'];
  if (!isMeasurementId(id)) {
    return () => undefined;
  }
  try {
    const gtag = options.gtag ?? defaultGtag();
    const origin = options.origin ?? window.location.origin;
    const addScript = options.addScript ?? defaultAddScript;

    const referrer = options.referrer ?? document.referrer;

    const safeContext = (view: PageView) => {
      return {
        page_location: view.page_location,
        page_title: view.page_title,
        page_referrer: safeReferrer(referrer, origin),
      };
    };

    gtag('js', new Date());
    const first = pageViewFor(router.state.location.pathname, origin);
    gtag('set', safeContext(first));
    gtag('config', id, {
      page_location: first.page_location,
      page_title: first.page_title,
      send_page_view: false,
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
    });
    addScript(`https://www.googletagmanager.com/gtag/js?id=${id}`);

    const send = (pathname: string) => {
      try {
        const view = pageViewFor(pathname, origin);
        gtag('set', safeContext(view));
        gtag('event', 'page_view', view);
      } catch {
        /* analytics must never break the app */
      }
    };

    let lastKey = router.state.location.key;
    send(router.state.location.pathname);
    return router.subscribe((state) => {
      if (state.location.key === lastKey) {
        return;
      }
      lastKey = state.location.key;
      send(state.location.pathname);
    });
  } catch {
    return () => undefined;
  }
}
