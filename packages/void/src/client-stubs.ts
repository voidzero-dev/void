/**
 * What the client build loads for a server-only entry. `void/no-server-import-in-page` warns about the
 * same entries.
 */
export const CLIENT_STUBS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    'void/db': 'export const db = {}; export const createDb = () => ({});',
    'void/kv': 'export const kv = {}; export const createKV = () => ({});',
    'void/ai': 'export const ai = {};',
    'void/queues': 'export const queues = {};',
    'void/storage': 'export const storage = {}; export const createStorage = () => ({});',
    'void/isr': 'export const revalidate = async () => {};',
    // Client stub must mirror the real runtime/sandbox/index.ts surface so any
    // client-side `instanceof` check for either runtime error doesn't crash with a
    // TypeError, and async `await getSandbox(...)` callers don't silently
    // mis-handle a sync return. Throwing here makes accidental client imports
    // fail loudly rather than returning a misleading bare `{}`.
    'void/sandbox': `
    export class SandboxLimitError extends Error {
      constructor(reason = 'concurrency', message) {
        super(message ?? 'Sandbox limit reached: ' + reason);
        this.name = 'SandboxLimitError';
        this.reason = reason;
      }
    }
    export class SandboxUnavailableError extends Error {
      constructor(message = 'Managed Sandbox is unavailable on this Void platform.') {
        super(message);
        this.name = 'SandboxUnavailableError';
      }
    }
    export async function getSandbox() {
      throw new Error('void/sandbox is server-only and cannot be imported by browser code.');
    }
    export const sandbox = { get: getSandbox };
  `,
    // `void/email` reaches `runtime/env/raw.ts` (`node:async_hooks`), so an
    // unstubbed client import builds with only a warning and white-screens on
    // load. `void/email/testing` needs its own entry (the filter is anchored)
    // because it pulls build-time router code and Node built-ins. Both throw,
    // like `void/sandbox`, so an accidental client send fails legibly instead
    // of silently no-oping.
    'void/email': `
    const serverOnly = (name) => () => {
      throw new Error(name + ' is server-only and cannot be imported by browser code.');
    };
    export const sendEmail = serverOnly('sendEmail');
    export const createEmail = serverOnly('createEmail');
    export const defineEmail = serverOnly('defineEmail');
    export const parseEmail = serverOnly('parseEmail');
    export const replyEmail = serverOnly('replyEmail');
    export const createMessageProxy = serverOnly('createMessageProxy');
  `,
    'void/email/testing': `
    const serverOnly = (name) => () => {
      throw new Error(name + ' is server-only and cannot be imported by browser code.');
    };
    export const createEmailTestHarness = serverOnly('createEmailTestHarness');
    export const createInboundTestHarness = serverOnly('createInboundTestHarness');
  `,
  }),
);
