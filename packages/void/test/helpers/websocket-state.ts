/**
 * A Durable Object state with what Void's WebSocket objects call, for unit tests outside workerd.
 * It also installs `WebSocketRequestResponsePair`, a workerd global Node doesn't have.
 */
export function fakeWebSocketState(fields: Partial<DurableObjectState> = {}): DurableObjectState {
  const runtime = globalThis as { WebSocketRequestResponsePair?: unknown };
  runtime.WebSocketRequestResponsePair ??= class {
    constructor(
      readonly request: string,
      readonly response: string,
    ) {}
  };
  return {
    storage: { transaction: async () => {} },
    getWebSockets: () => [],
    setWebSocketAutoResponse: () => {},
    ...fields,
  } as unknown as DurableObjectState;
}
