export function resourceNameWords(value: string): Array<string> {
  return value.split(/[^a-zA-Z0-9]+/).filter(Boolean);
}

/** Workflow resource names can start with a digit because the generated class adds a prefix. */
export function isWorkflowName(value: unknown): value is string {
  return typeof value === 'string' && /[a-zA-Z0-9]/.test(value);
}

export function isResourceName(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const words = resourceNameWords(value);
  return words.length > 0 && /^[a-zA-Z]/.test(words[0]);
}
