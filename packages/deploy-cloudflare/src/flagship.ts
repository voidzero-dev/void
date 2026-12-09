import { canonicalJson, isFlagshipFlagKey, isFlagshipValue, isRecord } from '@void/deploy-core';
import type { FlagshipValue } from '@void/deploy-core';

type FlagDefinition = Readonly<{
  key: string;
  type: string;
  default_variation: string;
  variations: Readonly<Record<string, unknown>>;
  enabled?: boolean;
  rules?: Array<unknown>;
  metadata?: unknown;
  description?: string | null;
}>;

type FlagRequest = (path: string, init?: RequestInit) => Promise<FlagDefinition>;

export class FlagshipVariationRequiredError extends Error {
  constructor(key: string) {
    super(
      `Flag "${key}" has no variation with this value. Add it in Flagship or pass --replace-definition to update the full flag. A replacement can overwrite concurrent edits.`,
    );
  }
}

function currentDefault(flag: FlagDefinition, key: string, type: string): FlagshipValue {
  if (
    flag?.key === key &&
    flag.type === type &&
    isRecord(flag.variations) &&
    Object.hasOwn(flag.variations, flag.default_variation)
  ) {
    const value = flag.variations[flag.default_variation];
    if (isFlagshipValue(value) && (typeof value === 'object' ? 'json' : typeof value) === type) {
      return value;
    }
  }
  throw new Error(`Flag "${key}" must have a ${type} default variation.`);
}

export async function setFlagshipValue(
  request: FlagRequest,
  key: string,
  value: FlagshipValue,
  options: { replaceDefinition?: boolean } = {},
): Promise<void> {
  if (!isFlagshipFlagKey(key) || !isFlagshipValue(value)) {
    throw new Error('Invalid flag key or value.');
  }
  const type = typeof value === 'object' ? 'json' : typeof value;
  const expected = canonicalJson(value);
  const path = `/flags/${key}`;
  const flag = await request(path).catch(async (error: unknown) => {
    if (!isRecord(error) || error.status !== 404) {
      throw error;
    }
    const boolean = typeof value === 'boolean';
    try {
      const created = await request('/flags', {
        method: 'POST',
        body: JSON.stringify({
          key,
          enabled: true,
          rules: [],
          variations: boolean ? { on: true, off: false } : { v1: value },
          default_variation: boolean ? (value ? 'on' : 'off') : 'v1',
        }),
      });
      if (canonicalJson(currentDefault(created, key, type)) !== expected) {
        throw new Error(`Cloudflare returned a different default for flag "${key}".`);
      }
      return created;
    } catch (createError) {
      if (!isRecord(createError) || createError.status !== 409) {
        throw createError;
      }
      return request(path);
    }
  });

  if (canonicalJson(currentDefault(flag, key, type)) === expected) {
    return;
  }
  let name = Object.keys(flag.variations).find(
    (variant) => canonicalJson(flag.variations[variant]) === expected,
  );
  let update: RequestInit;
  if (name !== undefined) {
    update = { method: 'PATCH', body: JSON.stringify({ default_variation: name }) };
  } else {
    if (options.replaceDefinition !== true) {
      throw new FlagshipVariationRequiredError(key);
    }
    if (typeof flag.enabled !== 'boolean' || !Array.isArray(flag.rules)) {
      throw new Error(`Cannot add a variation without the full definition of flag "${key}".`);
    }
    let index = 1;
    while (Object.hasOwn(flag.variations, 'v' + index)) {
      index++;
    }
    name = 'v' + index;
    update = {
      method: 'PUT',
      body: JSON.stringify({
        key,
        enabled: flag.enabled,
        rules: flag.rules,
        description: flag.description,
        metadata: flag.metadata,
        variations: { ...flag.variations, [name]: value },
        default_variation: name,
      }),
    };
  }
  const updated = await request(path, update);
  if (canonicalJson(currentDefault(updated, key, type)) !== expected) {
    throw new Error(`Cloudflare returned a different default for flag "${key}".`);
  }
}

export const setFlagshipBoolean: (
  request: FlagRequest,
  key: string,
  value: boolean,
) => Promise<void> = setFlagshipValue;
