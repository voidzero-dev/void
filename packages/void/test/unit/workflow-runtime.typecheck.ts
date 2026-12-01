import { defineWorkflow } from '../../src/runtime/workflows/index.ts';

declare const binding: Workflow;

const required = defineWorkflow<{ userId: string }>({ async run() {} });
void required.create({ params: { userId: 'user' } });
void required.create(binding, { params: { userId: 'user' } });
void required.createBatch([{ params: { userId: 'user' } }]);
void required.createBatch(binding, [{ params: { userId: 'user' } }]);

// @ts-expect-error The handler expects a userId.
void required.create();
// @ts-expect-error Options without params are incomplete.
void required.create({ id: 'instance' });
// @ts-expect-error An explicit binding does not make params optional.
void required.create(binding);
// @ts-expect-error Each batch entry needs a payload.
void required.createBatch([{}]);
// @ts-expect-error Each explicit-binding batch entry needs a payload.
void required.createBatch(binding, [{ id: 'instance' }]);

const optional = defineWorkflow<{ userId: string } | undefined>({ async run() {} });
void optional.create();
void optional.create(binding);
void optional.createBatch([{}]);

const noParams = defineWorkflow({ async run() {} });
void noParams.create();
void noParams.createBatch(binding, [{ id: 'instance' }]);
