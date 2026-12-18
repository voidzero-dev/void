import { glob, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseSync } from 'vite';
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

type AstNode = { type: string; start: number; end: number; [key: string]: unknown };

function isNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && typeof (value as AstNode).type === 'string';
}

function errorProperty(node: AstNode): AstNode | undefined {
  if (node.type !== 'ObjectExpression') {
    return undefined;
  }
  for (const property of node.properties as Array<AstNode>) {
    const key = property.key as AstNode | undefined;
    if (
      property.type === 'Property' &&
      !property.computed &&
      key &&
      (key.name === 'error' || key.value === 'error')
    ) {
      return property;
    }
  }
  return undefined;
}

function isMethodCall(node: AstNode | undefined, method: string, object?: string): boolean {
  if (node?.type !== 'CallExpression') {
    return false;
  }
  const callee = node.callee as AstNode;
  return (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    (callee.property as AstNode).name === method &&
    (object === undefined || (callee.object as AstNode).name === object)
  );
}

/**
 * The JSON body of a response sent with a status: the first argument of `context.json(…)` or
 * `Response.json(…)`, or the object in `new Response(JSON.stringify(…))`. A body sent without
 * one is a 200 success, such as an operation's state with its stored failure text.
 */
function responseBody(node: AstNode): AstNode | undefined {
  const args = node.arguments as Array<AstNode> | undefined;
  if (!args || args.length < 2) {
    return undefined;
  }
  if (isMethodCall(node, 'json')) {
    return args[0];
  }
  if (node.type === 'NewExpression' && (node.callee as AstNode).name === 'Response') {
    const body = args[0];
    return isMethodCall(body, 'stringify', 'JSON')
      ? (body.arguments as Array<AstNode>)[0]
      : undefined;
  }
  return undefined;
}

function stringValue(node: AstNode): string | null {
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  if (node.type === 'TemplateLiteral') {
    return '`template`';
  }
  return null;
}

async function violations(file: string): Promise<Array<string>> {
  const text = await readFile(join(source, file), 'utf8');
  const { program } = parseSync(file, text, { lang: file.endsWith('x') ? 'tsx' : 'ts' });
  const found: Array<string> = [];
  const at = (node: AstNode) => `${file}:${text.slice(0, node.start).split('\n').length}`;
  const visit = (node: AstNode) => {
    const body = responseBody(node);
    if (body && errorProperty(body)) {
      found.push(`${at(body)} builds an error body by hand; use apiError()`);
    }
    if (
      node.type === 'CallExpression' &&
      (node.callee as AstNode).type === 'Identifier' &&
      (node.callee as AstNode).name === 'apiError'
    ) {
      const code = (node.arguments as Array<AstNode>)[2];
      const value = code ? stringValue(code) : null;
      if (value !== null && !SNAKE_CASE.test(value)) {
        found.push(`${at(code)} error code ${JSON.stringify(value)} is not snake_case`);
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === 'type') {
        continue;
      }
      for (const item of Array.isArray(child) ? child : [child]) {
        if (isNode(item)) {
          visit(item);
        }
      }
    }
  };
  visit(program as unknown as AstNode);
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
