import {
  isUuid,
  parseFlowDetails,
  parseFlowFacts,
  parseFlowPatch,
  parseFlowRecord,
  pickFlowDetails,
  pickFlowFacts,
  splitSyncedPatch,
  type FlowDetails,
  type FlowFacts,
  type FlowRecord,
  SYNCED_KEYS,
  type SyncedFields,
  type SyncedKey,
} from '@griever/shared';
import { ApiError, apiFetch, apiFetchNoContent } from './client.js';

export { pickFlowDetails };

/**
 * Validates a partial set of synced fields (facts and details together) and returns it flat, or
 * null when any key is unknown, forbidden or out of range (C8). Used for queued edits and bodies.
 */
export function parseSyncedPatch(input: unknown): Partial<SyncedFields> | null {
  const split = splitSyncedPatch(input);
  if (!split) {
    return null;
  }
  const facts = parseFlowPatch(split.facts);
  const details = parseFlowDetails(split.details);
  return facts && details ? { ...facts, ...details } : null;
}

/**
 * Expected failures are values, never exceptions.
 * - `offline`: the request never reached a server. Sync retries later (C5).
 * - `conflict` 409: on create, the id already exists and is the caller's own, so switch to `patchFlow`.
 * - `taken` 409 with `code: 'taken'`: on create, another account holds the id (#942). Sync gives the
 *   person a new id if the PATCH that follows gets 404.
 * - `signed_out` 401, `forbidden` 403, `not_found` 404, `invalid` 400/422 (or a bad id, never sent).
 * - `rate_limited` 429: too many saves in a minute. A soft failure: the edit stays queued and sync tries again later.
 * - `unavailable`: a 5xx. `failed`: anything else, including a reply that is not a valid record.
 */
export type FlowsFailureReason =
  | 'offline'
  | 'signed_out'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'taken'
  | 'invalid'
  | 'rate_limited'
  | 'unavailable'
  | 'failed';

export type FlowsFailure = { ok: false; reason: FlowsFailureReason };
export type ListFlowsResult =
  | { ok: true; flows: FlowRecord[]; dropped: number; removed: string[] }
  | FlowsFailure;
export type WriteFlowResult = { ok: true; flow: FlowRecord } | FlowsFailure;
/** `flow: null` means there was nothing to send. */
export type PatchFlowResult =
  | { ok: true; flow: FlowRecord | null }
  | FlowsFailure;

function reasonForStatus(status: number): FlowsFailureReason {
  if (status === 401) return 'signed_out';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 400 || status === 422) return 'invalid';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  return 'failed';
}

function failure(error: unknown): FlowsFailure {
  // Only the status is kept; the message could echo request text.
  if (error instanceof ApiError) {
    if (error.status === 409 && error.code === 'taken') {
      return { ok: false, reason: 'taken' };
    }
    return { ok: false, reason: reasonForStatus(error.status) };
  }
  return {
    ok: false,
    reason: error instanceof TypeError ? 'offline' : 'failed',
  };
}

async function call(
  accessToken: string,
  path: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<{ ok: true; body: unknown } | FlowsFailure> {
  try {
    const body = await apiFetch<unknown>(
      path,
      { ...init, headers: { Authorization: `Bearer ${accessToken}` } },
      signal,
    );
    return { ok: true, body };
  } catch (error) {
    return failure(error);
  }
}

/**
 * The people on the wire: `{ flows, removed }` from a server that knows `include=removed`, or a bare array
 * from an older one (no removed ids). A `removed` that is not a list of ids refuses the whole answer. One bad
 * id does the same, on purpose: a garbled answer is not trusted, and sync removes nobody from it.
 */
function readListBody(body: unknown): { list: unknown[]; removed: string[] } | null {
  if (Array.isArray(body)) {
    return { list: body, removed: [] };
  }
  if (typeof body !== 'object' || body === null) {
    return null;
  }
  const { flows, removed } = body as { flows?: unknown; removed?: unknown };
  if (!Array.isArray(flows) || !Array.isArray(removed)) {
    return null;
  }
  if (!removed.every((id): id is string => typeof id === 'string' && isUuid(id))) {
    return null;
  }
  return { list: flows, removed };
}

/**
 * Every person the signed-in user owns or helps with. Records that fail validation are dropped.
 * `removed` is the ids of the user's own people deleted elsewhere (#1084).
 */
export async function listFlows(
  accessToken: string,
  signal?: AbortSignal,
): Promise<ListFlowsResult> {
  const result = await call(accessToken, '/flows?include=removed', { method: 'GET' }, signal);
  if (!result.ok) return result;
  const read = readListBody(result.body);
  if (!read) return { ok: false, reason: 'failed' };
  const flows = read.list
    .map(parseFlowRecord)
    .filter((flow): flow is FlowRecord => flow !== null);
  // `dropped` lets sync tell "the server stopped listing it" from "we couldn't read it".
  return { ok: true, flows, dropped: read.list.length - flows.length, removed: read.removed };
}

/** 9999-12-31T23:59:59.999Z: the last time a 4-digit year holds. */
const MAX_EDIT_TIME_MS = 253402300799999;

/** When each key was last edited on this device, in ms since the epoch. */
export type FlowEditTimes = Partial<Record<SyncedKey, number>>;

/**
 * The `editedAt` for a body: ISO times for the keys the body really holds, or undefined when there are none.
 * The server refuses (400) a time for a key that is not in the same request, so this reads the final body (#1100).
 */
function editedAtFor(body: object, times: FlowEditTimes | undefined): Record<string, string> | undefined {
  if (!times) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const key of SYNCED_KEYS) {
    const ms = times[key];
    if (key in body && typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && ms <= MAX_EDIT_TIME_MS) {
      const date = new Date(ms);
      if (!Number.isNaN(date.getTime())) {
        out[key] = date.toISOString();
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function withEditedAt<T extends object>(body: T, times: FlowEditTimes | undefined): T | (T & { editedAt: Record<string, string> }) {
  const editedAt = editedAtFor(body, times);
  return editedAt ? { ...body, editedAt } : body;
}

async function send(
  accessToken: string,
  path: string,
  method: 'POST' | 'PATCH',
  body: unknown,
  signal?: AbortSignal,
): Promise<WriteFlowResult> {
  const result = await call(
    accessToken,
    path,
    { method, body: JSON.stringify(body) },
    signal,
  );
  if (!result.ok) return result;
  const flow = parseFlowRecord(result.body);
  return flow ? { ok: true, flow } : { ok: false, reason: 'failed' };
}

/**
 * Creates a person (owners only; a member gets `forbidden`). The id is made on the device. This is
 * a plain POST, never an upsert: a repeat for an existing id is a `conflict`. The body is rebuilt
 * from the whitelist (facts, then any detail keys) and validated before sending (C2/C3, C8).
 */
export function createFlow(
  accessToken: string,
  id: string,
  fields: FlowFacts & Partial<FlowDetails>,
  signal?: AbortSignal,
  times?: FlowEditTimes,
): Promise<WriteFlowResult> {
  const facts = parseFlowFacts(pickFlowFacts(fields));
  const details = parseFlowDetails(pickFlowDetails(fields));
  if (!isUuid(id) || !facts || !details) {
    return Promise.resolve({ ok: false, reason: 'invalid' });
  }
  const body = { id, ...facts, ...details };
  return send(accessToken, '/flows', 'POST', withEditedAt(body, times), signal);
}

/** Edits a person. Sends only the changed whitelisted fields; an empty patch sends nothing. */
export function patchFlow(
  accessToken: string,
  id: string,
  partial: Partial<SyncedFields>,
  signal?: AbortSignal,
  times?: FlowEditTimes,
): Promise<PatchFlowResult> {
  const body = parseSyncedPatch({ ...pickFlowFacts(partial), ...pickFlowDetails(partial) });
  if (!isUuid(id) || !body) {
    return Promise.resolve({ ok: false, reason: 'invalid' });
  }
  if (Object.keys(body).length === 0) {
    return Promise.resolve({ ok: true, flow: null });
  }
  return send(accessToken, `/flows/${encodeURIComponent(id)}`, 'PATCH', withEditedAt(body, times), signal);
}

/**
 * Removes one of the caller's own people. A person you only help with answers `not_found`, the
 * same as an unknown id. A bad id is `invalid` and nothing is sent.
 */
export async function deleteFlow(
  accessToken: string,
  id: string,
  signal?: AbortSignal,
): Promise<{ ok: true } | FlowsFailure> {
  if (!isUuid(id)) {
    return { ok: false, reason: 'invalid' };
  }
  try {
    await apiFetchNoContent(
      `/flows/${encodeURIComponent(id)}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${accessToken}` } },
      signal,
    );
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}
