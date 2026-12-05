import { isFlagshipFlagKey, isRecord } from '@void/deploy-core';

type FlagDefinition = Readonly<{
  key: string;
  type: string;
  default_variation: string;
  variations: Readonly<Record<string, unknown>>;
  enabled: boolean;
  rules: ReadonlyArray<unknown>;
  description?: string;
  metadata?: Readonly<Record<string, boolean | string | number>>;
}>;

type FlagRequest = (path: string, init?: RequestInit) => Promise<FlagDefinition>;

function booleanDefault(flag: FlagDefinition, key: string): boolean {
  if (flag?.key === key && flag.type === 'boolean' && isRecord(flag.variations)) {
    const value = flag.variations[flag.default_variation];
    if (typeof value === 'boolean') {
      return value;
    }
  }
  throw new Error(`Flagship flag "${key}" must have a Boolean default variation.`);
}

function verifyDefault(flag: FlagDefinition, key: string, value: boolean): void {
  if (booleanDefault(flag, key) !== value) {
    throw new Error(`Cloudflare returned a different default for Flagship flag "${key}".`);
  }
}

export async function setFlagshipBoolean(
  request: FlagRequest,
  key: string,
  value: boolean,
): Promise<void> {
  if (!isFlagshipFlagKey(key)) {
    throw new Error('Invalid Flagship flag key.');
  }
  const path = `/flags/${key}`;
  const flag = await request(path).catch(async (error: unknown) => {
    if (!isRecord(error) || error.status !== 404) {
      throw error;
    }
    try {
      const created = await request('/flags', {
        method: 'POST',
        body: JSON.stringify({
          key,
          enabled: true,
          rules: [],
          variations: { on: true, off: false },
          default_variation: value ? 'on' : 'off',
        }),
      });
      verifyDefault(created, key, value);
      return created;
    } catch (createError) {
      if (!isRecord(createError) || createError.status !== 409) {
        throw createError;
      }
      return request(path);
    }
  });

  if (booleanDefault(flag, key) === value) {
    return;
  }
  const variation = Object.keys(flag.variations).find((name) => flag.variations[name] === value);
  if (variation === undefined) {
    throw new Error(`Flagship flag "${key}" has no variation for ${value}.`);
  }
  const updated = await request(path, {
    method: 'PUT',
    body: JSON.stringify({
      key: flag.key,
      enabled: flag.enabled,
      rules: flag.rules,
      variations: flag.variations,
      default_variation: variation,
      description: flag.description,
      metadata: flag.metadata,
    }),
  });
  verifyDefault(updated, key, value);
}
