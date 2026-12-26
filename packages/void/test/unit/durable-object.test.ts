import { DurableObject } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vite-plus/test';
import { defineDurableObject } from '../../src/runtime/durable/index.ts';
import { withRuntimeEnv } from '../../src/runtime/env/runtime.ts';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const state = { waitUntil() {} } as unknown as DurableObjectState;

describe('defineDurableObject', () => {
  it('resolves a named namespace', () => {
    class Native extends DurableObject {
      async ask() {
        return 'answer';
      }
      async alarm() {
        return;
      }
    }
    const Agent = defineDurableObject({ name: 'workspace', class: Native });
    const id = {} as DurableObjectId;
    const stub = { ask: vi.fn(async () => 'answer') };
    const namespace = {
      idFromName: vi.fn(() => id),
      get: vi.fn(() => stub),
    } as unknown as DurableObjectNamespace<Native>;
    expect(() => Agent.get('room')).toThrow('not bound');
    Agent.__bind('WORKSPACE', 'workspace');
    expect(withRuntimeEnv({ WORKSPACE: namespace }, () => Agent.get('room'))).toBe(stub);
    expect(namespace.idFromName).toHaveBeenCalledWith('room');
    expect(Agent.getById(namespace, id)).toBe(stub);
    expect(() => Agent.__bind('OTHER', 'workspace')).toThrow('already bound');
  });

  it('rejects a runtime resource identity that differs from static analysis', () => {
    class Native extends DurableObject {}
    const Agent = defineDurableObject({ name: 'workspace', class: Native });
    expect(() => Agent.__bind('WORKSPACE', 'other')).toThrow('statically discoverable');
    expect(() => defineDurableObject({ name: '123', class: Native })).toThrow('name must contain');
  });

  it("exports a class that stands in for the app's own", () => {
    class Shelf extends DurableObject {
      static section = 'fiction';
      #books = ['Emma'];
      count() {
        return this.#books.length;
      }
    }
    const { class: OwnClass, __entrypoint: Exported } = defineDurableObject({ class: Shelf });
    expect(OwnClass).toBe(Shelf);
    expect(Exported.name).toBe('Shelf');
    expect(Exported.section).toBe('fiction');
    const shelf = new Exported(state, {} as never);
    expect(shelf).toBeInstanceOf(Shelf);
    expect(shelf).toBeInstanceOf(Exported);
    expect(shelf.count()).toBe(1);
  });
});
