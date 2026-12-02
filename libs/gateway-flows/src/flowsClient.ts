// Calls the data function for people (flows) as the signed-in caller. The router checks input
// first; this file only shapes the data function's args and turns a transport failure into null.
import { callData, type DataFunctionConfig } from '@griever/gateway-auth';
import type { DataResult, FlowEditedAt, FlowRecord } from '@griever/shared';

type CallData = typeof callData;

export interface FlowsClientConfig {
  /** Read per request; null when the data function URL is unset. */
  getDataConfig: () => DataFunctionConfig | null;
  /** Overridable in tests. */
  callData?: CallData;
}

export interface ListWithRemoved {
  flows: FlowRecord[];
  removed: string[];
}

/** Each call resolves to the data function's answer, or null when it could not be reached. */
export interface FlowsClient {
  /**
   * Without `includeRemoved` the answer is the bare array. With it, the answer is `{ flows, removed }`:
   * `removed` holds the ids of the caller's own deleted people (#1088).
   */
  list(userToken: string, includeRemoved?: boolean): Promise<DataResult<FlowRecord[] | ListWithRemoved> | null>;
  /** `fields` is the six facts plus any detail keys, already validated. `editedAt` is the optional per-key edit times (#1096). */
  create(
    userToken: string,
    id: string,
    fields: Record<string, unknown>,
    editedAt?: FlowEditedAt,
  ): Promise<DataResult<FlowRecord> | null>;
  /** `patch` is the changed facts and detail keys, already validated. `editedAt` is the optional per-key edit times (#1096). */
  update(
    userToken: string,
    id: string,
    patch: Record<string, unknown>,
    editedAt?: FlowEditedAt,
  ): Promise<DataResult<FlowRecord> | null>;
  /** Soft-deletes one of the caller's own people. `id` is already checked as a uuid. */
  remove(userToken: string, id: string): Promise<DataResult<null> | null>;
}

export function createFlowsClient(config: FlowsClientConfig): FlowsClient {
  const call = config.callData ?? callData;

  async function run<T>(
    userToken: string,
    action: 'listFlows' | 'createFlow' | 'updateFlow' | 'deleteFlow',
    args: Record<string, unknown>,
  ): Promise<DataResult<T> | null> {
    const data = config.getDataConfig();
    if (!data) {
      return null;
    }
    try {
      return await call<T>(data, userToken, action, args);
    } catch {
      return null;
    }
  }

  return {
    list: (userToken, includeRemoved = false) =>
      run<FlowRecord[] | ListWithRemoved>(userToken, 'listFlows', includeRemoved ? { includeRemoved: true } : {}),
    create: (userToken, id, fields, editedAt) =>
      run<FlowRecord>(userToken, 'createFlow', { id, facts: fields, ...(editedAt ? { editedAt } : {}) }),
    update: (userToken, id, patch, editedAt) =>
      run<FlowRecord>(userToken, 'updateFlow', { id, patch, ...(editedAt ? { editedAt } : {}) }),
    remove: (userToken, id) => run<null>(userToken, 'deleteFlow', { id }),
  };
}
