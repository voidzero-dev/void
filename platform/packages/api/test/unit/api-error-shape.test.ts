import { glob, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseSync, Visitor } from 'vite';
import type { ESTree } from 'vite';
import { describe, expect, it } from 'vite-plus/test';
import type { ApiErrorCode } from '../../src/api-error.ts';

const source = join(import.meta.dirname, '../../src');

/** Code that is not served by the API Worker, so its responses have no API clients. */
const OUTSIDE_API = {
  'build-manager.ts': 'Durable Object internals; only the build agent reads its answers',
  'build-scheduler.ts': 'Durable Object internals',
  'cron-scheduler.ts': 'Durable Object internals',
  'error-alert-monitor.ts': 'Durable Object internals',
  'security/scheduler.ts': 'Durable Object internals',
  'usage-counter.ts': 'Durable Object internals',
  'sandbox-controller-runtime.ts': 'runs inside a Sandbox container',
  'security-scanner-controller-runtime.ts': 'runs inside a Sandbox container',
  'security/model-proxy.ts': 'runs inside a Sandbox container',
  'security/runtime-copy-sources.ts': 'runs inside a Sandbox container',
};

/** These build the shape itself, from a code typed with `ApiErrorCode`. */
const SHAPE_BUILDERS = new Set([
  'api-error.ts',
  // The webhook ingress Worker has no Hono context, so it has its own builder.
  'github-webhook-ingress.ts',
]);

const SNAKE_CASE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

type Expression = ESTree.Expression | ESTree.SpreadElement | ESTree.Argument;

function hasErrorProperty(node: Expression): boolean {
  return (
    node.type === 'ObjectExpression' &&
    node.properties.some(
      (property) =>
        property.type === 'Property' &&
        !property.computed &&
        ((property.key.type === 'Identifier' && property.key.name === 'error') ||
          (property.key.type === 'Literal' && property.key.value === 'error')),
    )
  );
}

function isMethodCall(
  node: Expression,
  method: string,
  object?: string,
): node is ESTree.CallExpression {
  return (
    node.type === 'CallExpression' &&
    node.callee.type === 'MemberExpression' &&
    !node.callee.computed &&
    node.callee.property.type === 'Identifier' &&
    node.callee.property.name === method &&
    (object === undefined ||
      (node.callee.object.type === 'Identifier' && node.callee.object.name === object))
  );
}

/**
 * The JSON body of a response sent with a status: the first argument of `context.json(…)` or
 * `Response.json(…)`, or the object in `new Response(JSON.stringify(…))`. A body sent without
 * one is a 200 success, such as an operation's state with its stored failure text.
 */
function responseBody(node: ESTree.CallExpression | ESTree.NewExpression): Expression | undefined {
  const [first, status] = node.arguments;
  if (status === undefined) {
    return undefined;
  }
  if (node.type === 'CallExpression') {
    return isMethodCall(node, 'json') ? first : undefined;
  }
  return node.callee.type === 'Identifier' &&
    node.callee.name === 'Response' &&
    isMethodCall(first, 'stringify', 'JSON')
    ? first.arguments[0]
    : undefined;
}

function stringValue(node: Expression): string | null {
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  return node.type === 'TemplateLiteral' ? '`template`' : null;
}

async function violations(file: string): Promise<Array<string>> {
  const text = await readFile(join(source, file), 'utf8');
  const { program } = parseSync(file, text, { lang: file.endsWith('x') ? 'tsx' : 'ts' });
  const found: Array<string> = [];
  const at = (node: { start: number }) => `${file}:${text.slice(0, node.start).split('\n').length}`;
  const checkResponse = (node: ESTree.CallExpression | ESTree.NewExpression) => {
    const body = responseBody(node);
    if (body && hasErrorProperty(body)) {
      found.push(`${at(body)} builds an error body by hand; use apiError()`);
    }
  };
  new Visitor({
    NewExpression: checkResponse,
    CallExpression(node) {
      checkResponse(node);
      const code = node.arguments[2];
      if (node.callee.type === 'Identifier' && node.callee.name === 'apiError' && code) {
        const value = stringValue(code);
        if (value !== null && !SNAKE_CASE.test(value)) {
          found.push(`${at(code)} error code ${JSON.stringify(value)} is not snake_case`);
        }
      }
    },
  }).visit(program);
  return found;
}

async function apiSourceFiles(): Promise<Array<string>> {
  const files: Array<string> = [];
  for await (const file of glob('**/*.{ts,tsx}', { cwd: source })) {
    const path = file.replaceAll('\\', '/');
    if (path.endsWith('.d.ts') || SHAPE_BUILDERS.has(path) || path in OUTSIDE_API) {
      continue;
    }
    files.push(path);
  }
  return files.sort();
}

describe('API error responses', () => {
  it('answer with a snake_case code and a message through apiError()', async () => {
    const found = await Promise.all((await apiSourceFiles()).map((file) => violations(file)));
    expect(found.flat()).toEqual([]);
  });

  it('type-check only snake_case codes', () => {
    const code = <const Code extends string>(value: Code & ApiErrorCode<Code>) => value;
    expect([code('project_not_found'), code('oauth2_failed')]).toHaveLength(2);
    // @ts-expect-error a doubled underscore
    code('project__not_found');
    // @ts-expect-error a leading digit
    code('2fa_required');
    // @ts-expect-error punctuation
    code('not_found!');
    // @ts-expect-error punctuation
    code('retry?');
    // @ts-expect-error a capital
    code('Project_not_found');
    // @ts-expect-error a sentence
    code('project not found');
    // @ts-expect-error a trailing underscore
    code('project_');
    // @ts-expect-error any string
    code(String(Date.now()));
  });
});
