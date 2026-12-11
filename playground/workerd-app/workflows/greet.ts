import { number, object, string } from 'valibot';
import { defineWorkflow } from 'void/workflows';

export default defineWorkflow({
  params: object({ name: string(), seconds: number() }),
  async run({ payload }, step) {
    const greeting = await step.do('greet', async () => `Hello, ${payload.name}!`);
    // The instance waits here, also while workerd is stopped.
    await step.sleep('pause', payload.seconds * 1000);
    const finishedAt = await step.do('finish', async () => Date.now());
    return { greeting, finishedAt };
  },
});
