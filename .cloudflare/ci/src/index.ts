import { WorkflowEntrypoint } from 'cloudflare:workers';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { runCI } from './pipeline.ts';
import type { Payload, Repository } from './pipeline.ts';

export class CI extends WorkflowEntrypoint<{ REPO: Repository }, Payload> {
  override run(event: WorkflowEvent<Payload>, step: WorkflowStep) {
    return runCI(event, step, this.env.REPO);
  }
}
