import { afterEach, describe, expect, it, vi } from 'vitest';
import { callDataVersion } from './dataFunction.js';

afterEach(() => vi.unstubAllGlobals());

const local = { url: 'http://127.0.0.1:3002' };

describe('callDataVersion', () => {
  it('sends a GET to /version with no body and no user token, and returns the number', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"contract":3}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await callDataVersion(local)).toBe(3);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:3002/version');
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect((init.headers as Record<string, string>)['x-gg-user-token']).toBeUndefined();
  });

  it('signs the call for a non-loopback url', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"contract":1}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await callDataVersion({
      url: 'https://fn.lambda-url.us-east-2.on.aws',
      region: 'us-east-2',
      accessKeyId: 'AKIA',
      secretAccessKey: 's',
    });
    const request = fetchMock.mock.calls[0]?.[0] as Request;
    expect(request.method).toBe('GET');
    expect(request.headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256/);
  });

  it.each([
    ['a 403', new Response('{}', { status: 403 })],
    ['a 404 from an old function', new Response('{"error":"not_found"}', { status: 404 })],
    ['a non-JSON body', new Response('<html>', { status: 200 })],
    ['a body with no number', new Response('{"contract":"1"}', { status: 200 })],
    ['a body with a fraction', new Response('{"contract":1.5}', { status: 200 })],
  ])('returns null for %s', async (_name, response) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    expect(await callDataVersion(local)).toBeNull();
  });

  it('returns null when the call is too slow', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'TimeoutError')));
        }),
      ),
    );
    expect(await callDataVersion(local, 10)).toBeNull();
  });

  it('returns null when the network fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('down')));
    expect(await callDataVersion(local)).toBeNull();
  });

  it('returns null for a bad config instead of throwing', async () => {
    expect(await callDataVersion({ url: 'not a url' })).toBeNull();
  });
});
