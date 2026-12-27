import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SANDBOX_INSTANCE_TYPE,
  formatSandboxInstanceType,
  isSandboxRegistryImage,
  SANDBOX_NODE_IMAGE,
  sandboxSize,
} from '@void/deploy-core';
import type { DurableObjectMigrationStep, SandboxInstanceType } from '@void/deploy-core';
import { isAbsolute, join } from 'pathslash';
import type { VoidConfig } from '../config.ts';

const DEFAULT_SANDBOX_BINDING = 'SANDBOX';
export const DEFAULT_SANDBOX_CLASS_NAME = 'SandboxV1';
const DEFAULT_SANDBOX_CONTAINER_NAME = 'void-sandbox-v1';
export const SANDBOX_MIGRATION_TAG = 'void-sandbox-v2';

/** Where one Sandbox image comes from, per target. */
type SandboxImageConfig = {
  /** A Dockerfile, or a digest-pinned Cloudflare registry image. */
  image: string;
  imageBuildContext?: string | undefined;
  /** What a Void platform runs: the image, pushed to its registry and pinned by digest. */
  platformImage?: string | undefined;
};

export type SandboxConfig = Omit<SandboxImageConfig, 'image'> & {
  image?: string | undefined;
  binding?: string | undefined;
  className?: string | undefined;
  containerName?: string | undefined;
  /** Images besides the default, by the name that `getSandbox()` picks them with. */
  images?: Record<string, SandboxImageConfig> | undefined;
  instanceType?: SandboxInstanceType | undefined;
};

type ResolvedSandboxImage = {
  image: string;
  imageBuildContext?: string;
  platformImage: string;
};

export type ResolvedSandboxConfig = ResolvedSandboxImage & {
  binding: string;
  className: string;
  containerName: string;
  /** The images besides the default, by name. */
  images: Record<string, ResolvedSandboxImage>;
  instanceType?: SandboxInstanceType;
};

export function isSandboxEnabled(config: VoidConfig): boolean {
  return config.sandbox !== undefined && config.sandbox !== false;
}

/** The size of a Sandbox whose code doesn't pick one. */
export function sandboxDefaultInstanceType(config: VoidConfig): SandboxInstanceType {
  const sandbox = typeof config.sandbox === 'object' ? config.sandbox : undefined;
  return sandbox?.instanceType ?? DEFAULT_SANDBOX_INSTANCE_TYPE;
}

/**
 * A deploy warning for a size over Cloudflare's usual maximum. Cloudflare raises it for an account
 * on request, so Void can't tell whether the size will start.
 */
export function largeSandboxWarning(config: VoidConfig): string | undefined {
  const instanceType = sandboxDefaultInstanceType(config);
  const { vcpu, memoryMib, diskMb } = sandboxSize(instanceType);
  return vcpu > 8 || memoryMib > 24_576 || diskMb > 40_000
    ? `sandbox.instanceType in void.config.ts is ${formatSandboxInstanceType(instanceType)}. Cloudflare allows up to 8 vCPU, 24 GiB, 40 GB unless it raised the limit for your account.`
    : undefined;
}

function getDefaultSandboxImage(): string {
  // Docker reads this file from the installed package. The private import names it in
  // package.json, so the path does not depend on where a built module sits in dist.
  return fileURLToPath(import.meta.resolve('#self/sandbox.Dockerfile'));
}

function isLocalSandboxImage(image: string): boolean {
  return (
    isAbsolute(image) ||
    image.startsWith('./') ||
    image.startsWith('../') ||
    image.toLowerCase().includes('dockerfile')
  );
}

/** The names in `sandbox.images`, in the order the config lists them. */
export function sandboxImageNames(config: VoidConfig): Array<string> {
  return typeof config.sandbox === 'object' ? Object.keys(config.sandbox.images ?? {}) : [];
}

/** The options that name a local Dockerfile with no `platformImage` next to it. */
export function sandboxImagesWithoutPlatformImage(config: VoidConfig): Array<string> {
  const sandbox = typeof config.sandbox === 'object' ? config.sandbox : {};
  return [
    ['sandbox', sandbox] as const,
    ...Object.entries(sandbox.images ?? {}).map(
      ([name, image]) => [`sandbox.images.${name}`, image] as const,
    ),
  ].flatMap(([option, { image, platformImage }]) =>
    image !== undefined && isLocalSandboxImage(image) && platformImage === undefined
      ? [`${option}.image`]
      : [],
  );
}

function resolveSandboxImage(
  option: string,
  raw: SandboxConfig,
  root: string,
): ResolvedSandboxImage {
  const image = raw.image ?? getDefaultSandboxImage();
  const { imageBuildContext } = raw;
  const platformImage =
    raw.platformImage ??
    (raw.image && !isLocalSandboxImage(raw.image) ? raw.image : SANDBOX_NODE_IMAGE);

  if (!isLocalSandboxImage(image) && !isSandboxRegistryImage(image)) {
    throw new Error(
      `${option}.image must be a Dockerfile or a digest-pinned Cloudflare registry image (registry.cloudflare.com/<account>/<image>@sha256:<digest>).`,
    );
  }
  if (platformImage !== SANDBOX_NODE_IMAGE && !isSandboxRegistryImage(platformImage)) {
    throw new Error(
      `${option}.platformImage must be a digest-pinned Cloudflare registry image (registry.cloudflare.com/<account>/<image>@sha256:<digest>).`,
    );
  }
  return {
    image: !isLocalSandboxImage(image) || isAbsolute(image) ? image : join(root, image),
    platformImage,
    ...(imageBuildContext && {
      imageBuildContext: isAbsolute(imageBuildContext)
        ? imageBuildContext
        : join(root, imageBuildContext),
    }),
  };
}

export function resolveSandboxConfig(
  config: VoidConfig,
  root: string = process.cwd(),
): ResolvedSandboxConfig {
  const raw = typeof config.sandbox === 'object' ? config.sandbox : {};
  return {
    ...resolveSandboxImage('sandbox', raw, root),
    binding: raw.binding ?? DEFAULT_SANDBOX_BINDING,
    className: raw.className ?? DEFAULT_SANDBOX_CLASS_NAME,
    containerName: raw.containerName ?? DEFAULT_SANDBOX_CONTAINER_NAME,
    images: Object.fromEntries(
      Object.entries(raw.images ?? {}).map(([name, image]) => [
        name,
        resolveSandboxImage(`sandbox.images.${name}`, image, root),
      ]),
    ),
    ...(raw.instanceType && { instanceType: raw.instanceType }),
  };
}

type SandboxContainerImage = { dockerfile: string; build_context?: string } | { image: string };

function sandboxContainerImage({
  image,
  imageBuildContext,
}: ResolvedSandboxImage): SandboxContainerImage {
  return isLocalSandboxImage(image)
    ? { dockerfile: image, ...(imageBuildContext && { build_context: imageBuildContext }) }
    : { image };
}

type SandboxContainerConfig = {
  name: string;
  class_name: string;
  scheduling_policy: 'durable_object';
  images: Record<string, SandboxContainerImage>;
};

export function sandboxContainerConfig(sandbox: ResolvedSandboxConfig): SandboxContainerConfig {
  return {
    name: sandbox.containerName,
    class_name: sandbox.className,
    scheduling_policy: 'durable_object',
    images: {
      default: sandboxContainerImage(sandbox),
      ...Object.fromEntries(
        Object.entries(sandbox.images).map(([name, image]) => [name, sandboxContainerImage(image)]),
      ),
    },
  };
}

/** Resolve the final local storage kind without recreating a renamed or deleted class. */
function resolveSandboxMigrationStorage(
  migrations: ReadonlyArray<DurableObjectMigrationStep>,
  className: string,
): 'sqlite' | 'legacy-kv' | 'unknown' | undefined {
  const storage = new Map<string, 'sqlite' | 'legacy-kv' | 'unknown'>();
  for (const migration of migrations) {
    for (const name of migration.new_classes ?? []) {
      storage.set(name, 'legacy-kv');
    }
    for (const name of migration.new_sqlite_classes ?? []) {
      storage.set(name, 'sqlite');
    }
    for (const rename of migration.renamed_classes ?? []) {
      const sqlite = storage.get(rename.from);
      storage.delete(rename.from);
      storage.set(rename.to, sqlite ?? 'unknown');
    }
    // A transferred class's source storage is not established by this local history.
    for (const transfer of migration.transferred_classes ?? []) {
      storage.set(transfer.to, 'unknown');
    }
    for (const name of migration.deleted_classes ?? []) {
      storage.delete(name);
    }
  }
  return storage.get(className);
}

export function hasSandboxSqliteMigration(
  migrations: ReadonlyArray<DurableObjectMigrationStep>,
  className: string,
): boolean {
  return resolveSandboxMigrationStorage(migrations, className) === 'sqlite';
}

/** Refuse namespace reuse before either uploader can change a live Worker. */
export function assertSandboxNamespaceConfig(
  config: Record<string, unknown>,
  sandbox: ResolvedSandboxConfig,
): void {
  const containers = Array.isArray(config.containers)
    ? (config.containers as Array<{ class_name?: unknown; scheduling_policy?: unknown }>)
    : [];
  const durable = config.durable_objects as
    | {
        bindings?: Array<{
          name: string;
          class_name: string;
          script_name?: string;
          environment?: string;
        }>;
      }
    | undefined;
  const binding = durable?.bindings?.find((entry) => entry.name === sandbox.binding);
  if (binding && (binding.script_name !== undefined || binding.environment !== undefined)) {
    throw new Error(
      `sandbox: binding '${sandbox.binding}' must reference the local '${sandbox.className}' class. Choose another sandbox.binding name to preserve the existing external Durable Object.`,
    );
  }
  const migrations = Array.isArray(config.migrations)
    ? (config.migrations as Array<DurableObjectMigrationStep>)
    : [];
  const storage = resolveSandboxMigrationStorage(migrations, sandbox.className);
  if (storage === 'legacy-kv' || storage === 'unknown') {
    throw new Error(
      `sandbox: class '${sandbox.className}' needs SQLite storage, but its existing namespace has ${storage} storage. Preserve the existing migration history and choose a fresh Worker name or a new sandbox.className and sandbox.binding.`,
    );
  }
  if (
    storage !== 'sqlite' &&
    migrations.some((migration) => migration.tag === SANDBOX_MIGRATION_TAG)
  ) {
    throw new Error(
      `sandbox: migration tag '${SANDBOX_MIGRATION_TAG}' is already configured for another class. Keep the existing history and choose a fresh Worker for Sandbox.`,
    );
  }
  if (
    containers.some(
      (container) =>
        container.class_name === sandbox.className &&
        container.scheduling_policy !== 'durable_object',
    ) ||
    durable?.bindings?.some(
      (binding) => binding.name === sandbox.binding && binding.class_name !== sandbox.className,
    )
  ) {
    throw new Error(
      'Sandbox SDK 1.0 needs a new Durable Object namespace. Back up existing Sandbox data and deploy to a fresh Worker name with the new Sandbox configuration; remove legacy Sandbox bindings, containers, and migrations from that new Worker configuration. See https://developers.cloudflare.com/containers/guides/migrate-to-durable-object-scheduling-policy/.',
    );
  }
}
