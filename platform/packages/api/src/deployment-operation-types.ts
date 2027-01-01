import type { DeployEvent } from './types.ts';

export type DeploymentInput = {
  body: Record<string, unknown>;
  /** `size` is absent on inputs staged before it was recorded. */
  modules: Array<{ name: string; key: string; digest: string; type: string; size?: number }>;
  /** The deployment's original sources, in the module store; never sent to Cloudflare. */
  originalSources?: { key: string; digest: string; size: number };
  credentialId?: string;
  oauthApproval?: string;
  certificateWarning?: string;
  /** The project ID each slug in `apps` and `callers` had when the deploy was accepted. */
  appCallProjects?: Record<string, string>;
};
export type DeploymentProgress = { seq: number; event: DeployEvent };
export type DeploymentOperation = {
  id: string;
  project_id: string;
  actor_id: string;
  build_id: string | null;
  original_active_id: string | null;
  cli_version: string | null;
  idempotency_key: string;
  input_digest: string;
  input_prefix: string;
  payload: DeploymentInput;
  /** A restored cutover only has candidate-specific cleanup left. Its lease still fences recovery. */
  status: 'queued' | 'running' | 'recovering' | 'cleaning' | 'terminal';
  owner_id: string | null;
  lease_expires_at: string | null;
  next_dispatch_at: string;
  events: Array<DeploymentProgress>;
  last_seq: number;
  /** The step the executor last reported. */
  progress_step: string | null;
  progress_at: string | null;
  /** How long ago the executor last reported, by the database clock. */
  progress_quiet_ms?: number | null;
  inputs_deleted: boolean;
  created_at: string;
};
