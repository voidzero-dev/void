import type { ParsedBuildOutputWorkerConfig } from '@cloudflare/config';
import type {
  CloudflareUnsafeWorkerBinding,
  CloudflareWorkerBinding,
} from '@void/deploy-cloudflare/api';
import { PLATFORM_PIPELINE_STREAM } from './cf-config-migrate.ts';

/** A binding in cf's Build Output, already validated by `@cloudflare/config`. */
type BuildOutputBinding = NonNullable<ParsedBuildOutputWorkerConfig['env']>[string];
type UnsafeBuildOutputBinding = Extract<BuildOutputBinding, { type: `unsafe:${string}` }>;
type KnownBuildOutputBinding = Exclude<BuildOutputBinding, UnsafeBuildOutputBinding>;

/** Whether a Build Output binding is cf's `unsafe:` escape hatch, sent as written. */
export function isUnsafeBuildOutputBinding(
  binding: BuildOutputBinding,
): binding is UnsafeBuildOutputBinding {
  return binding.type.startsWith('unsafe:');
}

/** An identifier the Build Output may omit so that cf can provision it, which Void never allows. */
function provisioned(value: string | undefined, name: string): string {
  if (!value) {
    throw new Error(`Cloudflare binding ${name} has no resource identifier.`);
  }
  return value;
}

function snakeCase(key: string): string {
  return key.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

/** A cf `unsafe:` binding, passed through as written. `dev` configures only local development. */
export function unsafeUploadBinding(
  name: string,
  binding: UnsafeBuildOutputBinding,
): CloudflareUnsafeWorkerBinding {
  const { type, dev: _dev, ...fields } = binding;
  return { ...fields, name, type: type.slice('unsafe:'.length) };
}

/**
 * The upload binding cf sends for a Build Output binding. cf does not export this conversion,
 * so this mirrors its `createWorkerUploadForm` after `@cloudflare/config`'s
 * `convertToWranglerConfig`. The switch is exhaustive over `@cloudflare/config`'s binding union,
 * so a new binding type fails type checking when the pinned dependency is updated instead of
 * failing a deploy.
 */
export function knownUploadBinding(
  name: string,
  binding: KnownBuildOutputBinding,
  workerName: string,
): CloudflareWorkerBinding {
  switch (binding.type) {
    case 'agent-memory':
      return { name, type: 'agent_memory', namespace: binding.namespace };
    case 'ai':
    case 'assets':
    case 'browser':
    case 'images':
    case 'media':
    case 'otlp':
    case 'stream':
      return { name, type: binding.type };
    case 'ai-search':
      return { name, type: 'ai_search', instance_name: binding.name };
    case 'ai-search-namespace':
      return { name, type: 'ai_search_namespace', namespace: binding.namespace };
    case 'analytics-engine-dataset':
      return {
        name,
        type: 'analytics_engine',
        ...(binding.name === undefined ? {} : { dataset: binding.name }),
      };
    case 'analytics-sql':
      return { name, type: 'analytics' };
    case 'artifacts':
      return { name, type: 'artifacts', namespace: binding.namespace };
    case 'd1':
      return { name, type: 'd1', database_id: provisioned(binding.id, name) };
    case 'dispatch-namespace':
      return {
        name,
        type: 'dispatch_namespace',
        namespace: provisioned(binding.namespace, name),
        ...(binding.outbound
          ? {
              outbound: {
                worker: { service: binding.outbound.worker },
                ...(binding.outbound.parameters
                  ? {
                      params: binding.outbound.parameters.map((parameter) => ({ name: parameter })),
                    }
                  : {}),
              },
            }
          : {}),
      };
    case 'durable-object':
      return {
        name,
        type: 'durable_object_namespace',
        class_name: binding.exportName,
        ...(binding.worker === workerName ? {} : { script_name: binding.worker }),
      };
    case 'federated-credential': {
      // Every provider field is a camelCase rename of the snake_case metadata field.
      const { type: _type, provider, ...fields } = binding;
      return {
        name,
        type: 'federated_credential',
        provider,
        ...Object.fromEntries(
          Object.entries(fields).map(([key, value]) => [snakeCase(key), value]),
        ),
      };
    }
    case 'flagship':
      return { name, type: 'flagship', app_id: provisioned(binding.id, name) };
    case 'hyperdrive':
      return { name, type: 'hyperdrive', id: binding.id };
    case 'json':
      return { name, type: 'json', json: binding.value };
    case 'k2':
      return { name, type: 'k2', stream: binding.id };
    case 'kv':
      return { name, type: 'kv_namespace', namespace_id: provisioned(binding.id, name) };
    case 'logfwdr':
      return { name, type: 'logfwdr', destination: binding.destination };
    case 'mtls-certificate':
      return { name, type: 'mtls_certificate', certificate_id: binding.id };
    case 'oidc-token':
      return {
        name,
        type: 'oidc_token',
        audience: binding.audience,
        ...(binding.alg === undefined ? {} : { alg: binding.alg }),
      };
    case 'pipeline':
      if (binding.streamId === PLATFORM_PIPELINE_STREAM) {
        throw new Error(
          `deploy: The ${name} entry of cloudflare.pipelines in void.config.ts has no \`stream\`. Create a stream in your Cloudflare account and set its ID. Only a Void platform creates one for you.`,
        );
      }
      return { name, type: 'pipelines', stream: binding.streamId };
    case 'queue':
      return {
        name,
        type: 'queue',
        queue_name: provisioned(binding.name, name),
        ...(binding.deliveryDelay === undefined ? {} : { delivery_delay: binding.deliveryDelay }),
      };
    case 'r2':
      return {
        name,
        type: 'r2_bucket',
        bucket_name: provisioned(binding.name, name),
        ...(binding.jurisdiction ? { jurisdiction: binding.jurisdiction } : {}),
      };
    case 'rate-limit':
      return {
        name,
        type: 'ratelimit',
        namespace_id: binding.namespace,
        simple: binding.simple,
        ...(binding.scope ? { scope: binding.scope } : {}),
      };
    case 'realtime-kit':
      return { name, type: 'realtimekit', app_id: binding.id };
    case 'secret':
      // Secrets are inherited from the pinned version or given explicitly, never read here.
      throw new Error(`Cloudflare secret ${name} has no value to upload.`);
    case 'secrets-store-secret':
      return {
        name,
        type: 'secrets_store_secret',
        store_id: binding.storeId,
        secret_name: binding.secretName,
      };
    case 'send-email':
      return {
        name,
        type: 'send_email',
        ...(binding.destinationAddress === undefined
          ? {}
          : { destination_address: binding.destinationAddress }),
        ...(binding.allowedDestinationAddresses === undefined
          ? {}
          : { allowed_destination_addresses: binding.allowedDestinationAddresses }),
        ...(binding.allowedSenderAddresses === undefined
          ? {}
          : { allowed_sender_addresses: binding.allowedSenderAddresses }),
      };
    case 'text':
      return { name, type: 'plain_text', text: binding.value };
    case 'vectorize':
      return { name, type: 'vectorize', index_name: binding.name };
    case 'version-metadata':
      return { name, type: 'version_metadata' };
    case 'vpc-network':
      return {
        name,
        type: 'vpc_network',
        ...(binding.tunnelId === undefined
          ? { network_id: binding.networkId }
          : { tunnel_id: binding.tunnelId }),
      };
    case 'vpc-service':
      return { name, type: 'vpc_service', service_id: binding.id };
    case 'worker':
      return {
        name,
        type: 'service',
        service: binding.worker,
        ...(binding.exportName === undefined ? {} : { entrypoint: binding.exportName }),
        ...(binding.props === undefined ? {} : { props: binding.props }),
      };
    case 'worker-loader':
      return { name, type: 'worker_loader' };
    case 'workflow':
      return {
        name,
        type: 'workflow',
        workflow_name: binding.name,
        ...(binding.worker === workerName
          ? { class_name: binding.exportName }
          : { script_name: binding.worker }),
      };
    default:
      return binding satisfies never;
  }
}
