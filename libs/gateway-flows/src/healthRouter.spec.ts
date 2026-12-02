import { describe, expect, it, vi } from 'vitest';
import { DATA_CONTRACT_VERSION } from '@griever/shared';
import { createHealthRouter } from './healthRouter.js';

const config = { url: 'http://127.0.0.1:3002' };

async function health(router: ReturnType<typeof createHealthRouter>) {
  const res = await router.request('/health');
  return { status: res.status, body: await res.json() };
}

describe('health router', () => {
  it('reports live equal to expected on a match', async () => {
    const router = createHealthRouter({
      getDataConfig: () => config,
      callDataVersion: async () => DATA_CONTRACT_VERSION,
    });
    expect(await health(router)).toEqual({
      status: 200,
      body: { ok: true, data: { live: DATA_CONTRACT_VERSION, expected: DATA_CONTRACT_VERSION } },
    });
  });

  it('reports a different live number on a mismatch', async () => {
    const router = createHealthRouter({ getDataConfig: () => config, callDataVersion: async () => 0 });
    expect((await health(router)).body).toEqual({
      ok: true,
      data: { live: 0, expected: DATA_CONTRACT_VERSION },
    });
  });

  it('reports live null when the call fails or throws', async () => {
    const down = createHealthRouter({ getDataConfig: () => config, callDataVersion: async () => null });
    const boom = createHealthRouter({
      getDataConfig: () => config,
      callDataVersion: async () => {
        throw new Error('x');
      },
    });
    for (const router of [down, boom]) {
      expect(await health(router)).toEqual({
        status: 200,
        body: { ok: true, data: { live: null, expected: DATA_CONTRACT_VERSION } },
      });
    }
  });

  it('does not call the data function when it is not configured', async () => {
    const ask = vi.fn();
    const router = createHealthRouter({ getDataConfig: () => null, callDataVersion: ask });
    expect((await health(router)).body).toEqual({ ok: true, data: { live: null, expected: DATA_CONTRACT_VERSION } });
    expect(ask).not.toHaveBeenCalled();
  });

  it('asks once for two requests in a row when the answer is a number', async () => {
    const ask = vi.fn().mockResolvedValue(DATA_CONTRACT_VERSION);
    const router = createHealthRouter({ getDataConfig: () => config, callDataVersion: ask });
    await health(router);
    await health(router);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('asks again after 60 seconds', async () => {
    const ask = vi.fn().mockResolvedValue(DATA_CONTRACT_VERSION);
    let time = 1_000;
    const router = createHealthRouter({ getDataConfig: () => config, callDataVersion: ask, now: () => time });
    await health(router);
    time += 59_000;
    await health(router);
    expect(ask).toHaveBeenCalledTimes(1);
    time += 2_000;
    await health(router);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('never caches null', async () => {
    const ask = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(DATA_CONTRACT_VERSION);
    const router = createHealthRouter({ getDataConfig: () => config, callDataVersion: ask });
    expect((await health(router)).body).toEqual({ ok: true, data: { live: null, expected: DATA_CONTRACT_VERSION } });
    expect((await health(router)).body).toEqual({
      ok: true,
      data: { live: DATA_CONTRACT_VERSION, expected: DATA_CONTRACT_VERSION },
    });
    expect(ask).toHaveBeenCalledTimes(2);
  });
});
