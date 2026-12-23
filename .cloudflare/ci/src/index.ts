import { WorkflowEntrypoint } from 'cloudflare:workers';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { runCI } from './pipeline.ts';
import type { Payload, Repository } from './pipeline.ts';

export class CI extends WorkflowEntrypoint<
  { REPO: Repository; MAIN_REPLAY_SHA?: string },
  Payload
> {
  override run(event: WorkflowEvent<Payload>, step: WorkflowStep) {
    return runCI(event, step, this.env.REPO, this.env.MAIN_REPLAY_SHA);
  }
}
