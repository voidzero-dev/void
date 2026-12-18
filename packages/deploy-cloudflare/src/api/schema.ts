import type { operations } from './__generated__/cloudflare-openapi.ts';

type CloudflareSuccessBody<Operation> = Operation extends {
  responses: { 200: { content: { 'application/json': infer Body } } };
}
  ? Body
  : never;

/**
 * The `result` Cloudflare documents for a successful call, by OpenAPI operation ID, such as
 * `CloudflareApiResult<'d1-create-database'>`. Pass it to `request<T>` to read a response.
 */
export type CloudflareApiResult<OperationId extends keyof operations> =
  CloudflareSuccessBody<operations[OperationId]> extends { result?: infer Result }
    ? NonNullable<Result>
    : never;
