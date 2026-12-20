import { isRecord } from '@void/deploy-core';

export type PreviousDeployManifest = {
  queues?: Array<{ name: string }>;
};

function isQueue(value: unknown): value is { name: string } {
  return isRecord(value) && typeof value.name === 'string';
}

/** Read only the history needed by a redeploy, including rows written by older clients. */
export function readPreviousDeployManifest(
  raw: string | null | undefined,
): PreviousDeployManifest | null {
  if (!raw) {
    return null;
  }
  const value: unknown = JSON.parse(raw);
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    throw new Error('Invalid persisted deployment manifest');
  }
  const { queues } = value;
  if (queues !== undefined && (!Array.isArray(queues) || !queues.every(isQueue))) {
    throw new Error('Invalid persisted deployment history');
  }
  return { queues };
}
