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
}

export function createHealthRouter(config: HealthRouterConfig): Hono {
  const router = new Hono();
  const ask = config.callDataVersion ?? callDataVersion;

  router.get('/health', async (c) => {
    const dataConfig = config.getDataConfig();
    let live: number | null = null;
    if (dataConfig) {
      try {
        live = await ask(dataConfig);
      } catch {
        live = null;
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
