import { assertRecord, requiredString } from './validate.ts';

export type ProjectBindingResource = Readonly<
  { name: string; id: string } & ({ service: string } | { storeId: string; secretName: string })
>;

// Only the installer supplies targets. A replacement must never inherit the old target's grants.
// Without a previous list we are validating a stored installation, including its generated IDs.
export function projectBindingCatalog(
  input: unknown,
  previous?: ReadonlyArray<ProjectBindingResource>,
): Array<ProjectBindingResource> {
  if (!Array.isArray(input) || input.length > 64) {
    throw new Error('Expected an array of up to 64 project binding resources.');
  }
  const names = new Set<string>();
  const ids = new Set<string>();
  return input.map((entry: unknown) => {
    assertRecord(entry, 'binding');
    const name = requiredString(entry.name, 'binding name');
    if (!/^[a-z][a-z0-9-]{0,62}$/.test(name) || names.has(name)) {
      throw new Error('Choose unique lowercase binding names using letters, digits and hyphens.');
    }
    names.add(name);
    const fields = 'service' in entry ? ['service'] : ['storeId', 'secretName'];
    if (
      Object.keys(entry).some(
        (key) =>
          key !== 'name' && !fields.includes(key) && !(previous === undefined && key === 'id'),
      )
    ) {
      throw new Error(
        'Only service or storeId and secretName are accepted for a binding. Never supply secret values.',
      );
    }
    const old = previous?.find((resource) => resource.name === name);
    const id =
      previous === undefined
        ? requiredString(entry.id, 'binding ID')
        : old &&
            ('service' in old
              ? old.service === entry.service
              : old.storeId === entry.storeId && old.secretName === entry.secretName)
          ? old.id
          : crypto.randomUUID();
    if (!/^[a-f0-9-]{36}$/.test(id) || ids.has(id)) {
      throw new Error('Invalid or duplicate project binding ID.');
    }
    ids.add(id);
    if ('service' in entry) {
      const service = requiredString(entry.service, 'service');
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(service)) {
        throw new Error('Expected a Worker service name.');
      }
      return { name, id, service };
    }
    const storeId = requiredString(entry.storeId, 'storeId');
    const secretName = requiredString(entry.secretName, 'secretName');
    if (!/^[a-f0-9]{32}$/.test(storeId) || !/^[\w.-]{1,128}$/.test(secretName)) {
      throw new Error('Invalid Secrets Store ID or secret name.');
    }
    return { name, id, storeId, secretName };
  });
}
export function projectResourceBinding(id: string): `VOID_RESOURCE_${string}` {
  return `VOID_RESOURCE_${id.replaceAll('-', '_')}`;
}
