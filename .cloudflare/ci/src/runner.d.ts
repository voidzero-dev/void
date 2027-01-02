import type { WorkflowStepConfig } from 'cloudflare:workers';

// The managed runner is not in workers-types yet. Only model the options we use.
export interface Snapshot {
  file(path: string): Promise<Snapshot>;
  text(): Promise<string>;
}

export interface Options {
  command: string;
  env?: Record<string, string>;
  inputs?: Array<Snapshot>;
  outputs?: Record<string, string>;
  cache?: 'auto' | boolean;
  allowFailure?: boolean;
}

declare module 'cloudflare:workers' {
  interface WorkflowStep {
    runner(
      name: string,
      config: WorkflowStepConfig,
      options: Options & { image: 'workflows/node'; instanceSize: 'standard-4' },
    ): Promise<{
      exitCode: number;
      cached?: true;
      logs: { data: string; truncated: boolean };
      outputs: Record<string, Snapshot> & { built?: Snapshot | null };
    }>;
  }
}
