// GET /health: the gateway is up (`ok: true`) and shows whether the hand-deployed data function
// is as new as main (#1097). The check is short and never fails the route.
import { Hono } from 'hono';
import { callDataVersion, type DataFunctionConfig } from '@griever/gateway-auth';
import { DATA_CONTRACT_VERSION } from '@griever/shared';

export interface HealthRouterConfig {
  /** Read per request; null when the data function URL is unset. */
  getDataConfig: () => DataFunctionConfig | null;
  /** Overridable in tests. */
  callDataVersion?: (config: DataFunctionConfig) => Promise<number | null>;
  /** Overridable in tests. */
  now?: () => number;
}

/** A live number is kept this long per isolate, so /health does not call the data function every time. */
const LIVE_CACHE_MS = 60_000;

export function createHealthRouter(config: HealthRouterConfig): Hono {
  const router = new Hono();
  const ask = config.callDataVersion ?? callDataVersion;
  const now = config.now ?? Date.now;
  // Only a number is cached. Null never is, so a cold start or an outage is seen again at once.
  let cached: { value: number; at: number } | null = null;

  router.get('/health', async (c) => {
    const dataConfig = config.getDataConfig();
    let live: number | null = null;
    if (dataConfig) {
      if (cached && now() - cached.at < LIVE_CACHE_MS) {
        live = cached.value;
      } else {
        try {
          live = await ask(dataConfig);
        } catch {
          live = null;
        }
        cached = live === null ? null : { value: live, at: now() };
      }
    }
    return c.json({ ok: true, data: { live, expected: DATA_CONTRACT_VERSION } });
  });

  return router;
}

/** Env is read per request. */
export const healthRouter = createHealthRouter({
  getDataConfig: () => {
    const url = process.env['DATA_FUNCTION_URL']?.trim();
    if (!url) {
      return null;
    }
    return {
      url,
      region: process.env['DATA_FUNCTION_REGION']?.trim(),
      accessKeyId: process.env['DATA_FUNCTION_ACCESS_KEY_ID'],
      secretAccessKey: process.env['DATA_FUNCTION_SECRET_ACCESS_KEY'],
    };
  },
});
