import { WorkflowEntrypoint } from 'cloudflare:workers';
import { defineWorkflow, defineWorkflowEntrypoint } from '../../src/runtime/workflows/index.ts';
import type {
  NativeWorkflowParams,
  WorkflowBinding,
  WorkflowEvent,
} from '../../src/runtime/workflows/index.ts';
import type { StandardSchemaV1 } from '../../src/standard-schema.ts';

type Payload = { id: number };
declare const wider: Workflow<{ id: string | number }>;
declare const narrower: Workflow<Payload & { recipient: string }>;
declare const either: typeof wider | typeof narrower;
const inferred = defineWorkflow({ async run(_event: WorkflowEvent<Payload>) {} });
void inferred.create(wider, { params: { id: 1 } });
// @ts-expect-error The event annotation requires params.
void inferred.create();
// @ts-expect-error A batch entry also needs params.
void inferred.createBatch([{}]);
// @ts-expect-error The receiver could require a recipient.
void inferred.create(either, { params: { id: 1 } });

declare const schema: StandardSchemaV1<string | undefined, Payload | undefined>;
const parsed = defineWorkflow({
  params: schema,
  async run(event) {
    // @ts-expect-error Cloudflare can deliver an empty object when a schema returns undefined.
    event.payload.id.toFixed();
    event.payload.id?.toFixed();
  },
});
declare const acceptsEmpty: Workflow<{ id?: number }>;
void parsed.create(acceptsEmpty, { params: '1' });
void parsed.create();
// @ts-expect-error Payloads sent to the receiver are parsed and can be empty.
void parsed.create(wider, { params: '1' });
// @ts-expect-error createBatch takes schema inputs.
void parsed.createBatch(acceptsEmpty, [{ params: { id: 1 } }]);

const narrowHandler = async (_event: WorkflowEvent<Payload | undefined>) => {};
// @ts-expect-error The handler cannot accept the empty object Cloudflare delivers.
defineWorkflow({ run: narrowHandler });
const noPayload = defineWorkflow<void, { REGION: string }>({
  async run(event, _step, { env }) {
    env.REGION.toUpperCase();
    const empty: Record<string, undefined> = event.payload;
    return empty;
  },
});

void noPayload.create();

class OptionalNative extends WorkflowEntrypoint<unknown, Payload | undefined> {
  override async run(_event: WorkflowEvent<Payload | undefined>) {}
}
const native = defineWorkflowEntrypoint({ class: OptionalNative });
declare const binding: WorkflowBinding<NativeWorkflowParams<typeof OptionalNative>>;
void native.create(binding, { params: { id: 1 } });
void native.createBatch(binding, [{ params: { id: 1 } }]);
// @ts-expect-error This binding additionally requires a recipient.
void native.create(narrower, { params: { id: 1 } });
// @ts-expect-error Every batch entry would lack the receiver's required recipient.
void native.createBatch(narrower, [{ params: { id: 1 } }]);
// @ts-expect-error Omitting params would send an empty object.
void native.create(binding);
// @ts-expect-error The same rule applies to explicit undefined.
void native.create({ params: undefined });

class AcceptsEmpty extends WorkflowEntrypoint<unknown, { id?: number }> {
  override async run(_event: WorkflowEvent<{ id?: number }>) {}
}
void defineWorkflowEntrypoint({ class: AcceptsEmpty }).create();

class VoidNative extends WorkflowEntrypoint<unknown, void> {
  override async run(_event: WorkflowEvent<void>) {}
}
// @ts-expect-error Cloudflare delivers an object, never void.
void defineWorkflowEntrypoint({ class: VoidNative }).create();
