/**
 * Page-view counting with Google Analytics (GA4), loaded through Google Tag Manager (GTM). The app
 * shows the names of people who died and holds family contact data (C3, C4), so the only things
 * that ever reach the dataLayer are route patterns ("/people/:flowId"), never the real path, query,
 * hash, id or a name. No user id. Off unless VITE_GTM_CONTAINER_ID is a valid "GTM-" id at build time.
 *
 * Order: push a safe context (no event), push gtm.js, add the async GTM script, then push one
 * `gg_page_view` event for the first route and for each route change (new location key).
 *
 * HUMAN TODO, the GTM container and GA property must be set up exactly like this (anything else
 * can leak real URLs, names or contacts):
 *  1. Data Layer Variables (version 2): page_path, page_location, page_title, page_referrer.
 *  2. One Google tag, ID G-7ZPWPX1FHH, trigger Initialization - All Pages. Configuration settings:
 *     send_page_view=false, allow_google_signals=false, allow_ad_personalization_signals=false.
 *     Shared event settings: page_location, page_title and page_referrer from the variables, so
 *     automatic events (session_start, first_visit, user_engagement) carry patterns too. These are
 *     fixed at Initialization, so user_engagement reports the first route pattern (safe).
 *  3. One GA4 Event tag, event name page_view, trigger Custom Event "gg_page_view", with the 4
 *     parameters from the variables. page_path shows in reports only as a custom dimension.
 *  4. No other tags. No History Change, Click or Form triggers. No built-in Page URL, Page Path,
 *     Page Hostname or Referrer variables. No server container and no cross-domain linker.
 *     Only the owner can publish the container: anyone who can publish can bypass this code.
 *  5. GA web stream: Enhanced measurement off entirely. GA Admin > Data collection: Google signals
 *     off, User-provided data collection off, Automatically detect user-provided data off.
 *  6. Before relying on it: in Tag Assistant open a deep link like /people/<id>?x=1, change route,
 *     and check every /g/collect hit has dl = pattern, dr = pattern or origin, dt = generic title.
 *
 * The gtm.js request itself sends no path only because public/_headers sets
 * Referrer-Policy: strict-origin-when-cross-origin.
 */
import { titleForPath } from '../routes/useDocumentTitle';
import { parsePath } from '../routes/paths';
import type { Route } from '../routes/paths';

export const NOT_FOUND_PATH = '/not-found';

const CONTAINER_ID = /^GTM-[A-Z0-9]{4,12}$/;

export function isContainerId(value: unknown): value is string {
  return typeof value === 'string' && CONTAINER_ID.test(value);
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
  containerId?: unknown;
  push?: (entry: Record<string, unknown>) => void;
  addScript?: (src: string) => void;
  origin?: string;
  referrer?: string;
};

function defaultPush(entry: Record<string, unknown>): void {
  const w = window as unknown as { dataLayer?: unknown[] };
  w.dataLayer = w.dataLayer ?? [];
  w.dataLayer.push(entry);
}

function defaultAddScript(src: string): void {
  const script = document.createElement('script');
  script.async = true;
  script.src = src;
  document.head.appendChild(script);
}

/**
 * Start counting page views for a router. Call it after the boot code that removes the `/join`
 * invitation token (#128). Returns a stop function. A GTM failure never throws into the app.
 */
export function startAnalytics(router: RouterLike, options: AnalyticsOptions = {}): () => void {
  const id = options.containerId ?? import.meta.env['VITE_GTM_CONTAINER_ID'];
  if (!isContainerId(id)) {
    return () => undefined;
  }
  try {
    const push = options.push ?? defaultPush;
    const origin = options.origin ?? window.location.origin;
    const addScript = options.addScript ?? defaultAddScript;
    const referrer = safeReferrer(options.referrer ?? document.referrer, origin);

    const fields = (pathname: string) => {
      return { ...pageViewFor(pathname, origin), page_referrer: referrer };
    };

    push(fields(router.state.location.pathname));
    push({ 'gtm.start': Date.now(), event: 'gtm.js' });
    addScript(`https://www.googletagmanager.com/gtm.js?id=${id}`);

    const send = (pathname: string) => {
      try {
        push({ event: 'gg_page_view', ...fields(pathname) });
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
