import { walk } from 'estree-walker';
import { parseSync } from 'vite';
import { bindingResolver } from '../shared/ast-bindings.ts';
import { asAstProgram, isCallExpression, isIdentifier, isMemberExpression } from '../shared/ast.ts';
import type { AstNode } from '../shared/ast.ts';
import { staticModuleReferences } from '../shared/module-references.ts';
import { staticLiteral, unwrapStaticExpression } from '../shared/static-exports.ts';
import { CLIENT_MODULES, inferClientAuth } from './client-auth.ts';

export type InferredBindings = {
  needsD1: boolean;
  needsKV: boolean;
  needsR2: boolean;
  needsAuth: boolean;
  needsQueues: boolean;
  needsAI: boolean;
  needsSandbox: boolean;
  needsLive?: boolean;
  needsEmail?: boolean;
  needsBrowser?: boolean;
  needsFlags?: boolean;
  /**
   * The Cloudflare Images binding is required. Source inference sets it for an
   * `env.IMAGES` read; project inference also sets it for `usesImageOptimizer`
   * while the default `/_void/image` optimizer is configured.
   */
  needsImages?: boolean;
  /**
   * `Image` or `getImageProps` from a Void adapter, an image subpath, or
   * `next/image`, or `getImageUrl` from `void/image`. Only Void apps act on
   * it (`isImageOptimizerEnabled`), so framework apps such as vinext, which
   * own `next/image`, are unaffected.
   */
  usesImageOptimizer?: boolean;
};

// SEND_EMAIL is intentionally absent from inferred bindings: Void owns that binding
// (managed sends go through __VOID_PROXY/email/send; native Cloudflare deploys
// add SEND_EMAIL themselves), so the `void/email` import (below) is the
// sole driver of `needsEmail`.
// Comments, bracket access and destructuring can separate env from a binding name.
// Unicode/hex/octal escapes and string line continuations can also spell these names.
// Resource keys additionally allow identity escapes such as "D\\B". Ordinary
// regex escapes like \\s should not force otherwise unrelated files through the AST.
const ENV_BINDING_RE = /\benv\b|\\(?:u|x|[0-7\r\n\u2028\u2029])/;
const RESOURCE_BINDING_RE =
  /\b(?:DB\b|KV\b|STORAGE\b|AI\b|SANDBOX\b|IMAGES\b|QUEUE_)|\\(?:u|x|[0-7A-Z_\r\n\u2028\u2029])/;

/** Adapter entries whose `Image` and `getImageProps` exports render through the optimizer. */
const IMAGE_ADAPTER_SOURCES = new Set(['@void/react', '@void/vue', '@void/svelte', '@void/solid']);
const IMAGE_EXPORT_NAMES = new Set(['Image', 'getImageProps']);
const REACT_IMAGE_EXPORTS: ReadonlySet<string> = new Set(['default', 'Image', 'getImageProps']);
/** Exports that render through the optimizer, per image subpath. */
const IMAGE_SUBPATH_EXPORTS = new Map([
  ['@void/react/image', REACT_IMAGE_EXPORTS],
  // Void apps migrating from Next.js alias it to `@void/react/image`.
  ['next/image', REACT_IMAGE_EXPORTS],
  ['void/image', new Set(['getImageProps', 'getImageUrl'])],
]);
const IMAGE_GENERATION_EXPORTS = new Set([
  'ImageResponse',
  'OgImageResponse',
  'renderImage',
  'renderOgImage',
]);

function imageExportNames(source: string): ReadonlySet<string> | undefined {
  return IMAGE_ADAPTER_SOURCES.has(source) ? IMAGE_EXPORT_NAMES : IMAGE_SUBPATH_EXPORTS.get(source);
}

/**
 * Whether the module imports or re-exports an image export by name, or reads
 * one from a namespace import. Type-only specifiers never count, and neither
 * does a bare side-effect import or a star re-export of a whole adapter.
 */
function usesImageExports(
  parsed: ReturnType<typeof parseSync>,
  code: string,
  exportsForSource: (source: string) => ReadonlySet<string> | undefined,
  conservativeNamespace = false,
): boolean {
  for (const item of parsed.module.staticImports) {
    const names = exportsForSource(item.moduleRequest.value);
    if (!names) {
      continue;
    }
    for (const entry of item.entries) {
      if (entry.isType) {
        continue;
      }
      const { kind, name } = entry.importName;
      if (kind === 'Name' && name !== null && names.has(name)) {
        return true;
      }
      if (kind === 'Default' && names.has('default')) {
        return true;
      }
      if (kind === 'NamespaceObject') {
        if (conservativeNamespace) {
          return true;
        }
        // `ns.Image`, `<ns.Image />`, `ns.getImageProps(...)`, `{...ns.getImageProps(...)}`,
        // but not `other.ns.Image`. Identifiers need only `$` escaped.
        const members = [...names].join('|');
        const local = entry.localName.value.replaceAll('$', String.raw`\$`);
        const use = new RegExp(
          String.raw`(?<![\w$]|(?<!\.\.)\.)${local}\s*\.\s*(?:${members})(?![\w$])`,
        );
        if (use.test(code)) {
          return true;
        }
      }
    }
  }
  for (const item of parsed.module.staticExports) {
    for (const entry of item.entries) {
      if (!entry.moduleRequest || entry.isType) {
        continue;
      }
      const source = entry.moduleRequest.value;
      const names = exportsForSource(source);
      if (!names) {
        continue;
      }
      const { kind, name } = entry.importName;
      if (kind === 'Name' && name !== null && names.has(name)) {
        return true;
      }
      // Subpath star exports expose the image APIs, unlike stars from an adapter.
      if ((kind === 'All' || kind === 'AllButDefault') && !IMAGE_ADAPTER_SOURCES.has(source)) {
        return true;
      }
    }
  }
  return false;
}

function propertyName(node: AstNode): string | undefined {
  const key = (node.property ?? node.key) as AstNode | undefined;
  const name = !node.computed && isIdentifier(key) ? key.name : staticLiteral(key);
  return typeof name === 'string' ? name : undefined;
}

function isEnv(node: AstNode | undefined): boolean {
  node = unwrapStaticExpression(node);
  return (
    (isIdentifier(node) && node.name === 'env') ||
    (isMemberExpression(node) && propertyName(node) === 'env')
  );
}

/**
 * Infer which Cloudflare bindings a source file uses.
 *
 * Read Vite's module metadata, then walk the AST for CommonJS imports or env bindings.
 *
 * `namespaceScope` is the text in which a namespace import of an image
 * module can be used: the whole file for a Vue or Svelte script block, whose
 * imports the template and the other script block also see.
 */
export function inferBindingsFromSource(
  code: string,
  filename: string,
  namespaceScope: string = code,
): InferredBindings {
  const result: InferredBindings = {
    needsD1: false,
    needsKV: false,
    needsR2: false,
    needsAuth: false,
    needsQueues: false,
    needsAI: false,
    needsSandbox: false,
    needsLive: false,
    needsEmail: false,
    needsBrowser: false,
    needsImages: false,
    usesImageOptimizer: false,
  };

  let parsed: ReturnType<typeof parseSync>;
  try {
    parsed = parseSync(filename, code);
    if (parsed.errors.length > 0) {
      return result;
    }
  } catch {
    return result;
  }

  let hasClientModule = false;
  const requiredClientNamespaces = new Set<AstNode>();
  function recordModuleReference(source: string, dynamicOrRequire?: true | AstNode): void {
    if (CLIENT_MODULES.has(source)) {
      hasClientModule = true;
      if (dynamicOrRequire && dynamicOrRequire !== true) {
        requiredClientNamespaces.add(dynamicOrRequire);
      }
    }
    switch (source) {
      case 'void/db':
        result.needsD1 = true;
        break;
      case 'void/kv':
        result.needsKV = true;
        break;
      case 'void/storage':
        result.needsR2 = true;
        break;
      case 'void/auth':
        result.needsAuth = true;
        break;
      case 'void/queues':
        result.needsQueues = true;
        break;
      case 'void/ai':
        result.needsAI = true;
        break;
      case 'void/sandbox':
        result.needsSandbox = true;
        break;
      case 'void/email':
        result.needsEmail = true;
        break;
      case 'void/live':
        result.needsLive = true;
        break;
      case 'void/image':
        result.needsBrowser ||= Boolean(dynamicOrRequire);
        result.usesImageOptimizer ||= Boolean(dynamicOrRequire);
        break;
      case '@void/react/image':
      case 'next/image':
        // Static references are checked per specifier in `usesImageExports`;
        // a literal dynamic import may read any export.
        if (dynamicOrRequire) {
          result.usesImageOptimizer = true;
        }
        break;
      case 'void/flags':
        result.needsFlags = true;
        break;
    }
  }

  for (const reference of staticModuleReferences(parsed, code)) {
    recordModuleReference(reference.source);
  }

  for (const reference of parsed.module.dynamicImports) {
    // Parse just the argument so literal decoding does not materialize the whole file's AST.
    const argument = code.slice(reference.moduleRequest.start, reference.moduleRequest.end);
    const expression = parseSync(filename, `(${argument})`).program.body[0];
    const source =
      expression?.type === 'ExpressionStatement'
        ? staticLiteral(expression.expression as AstNode)
        : undefined;
    if (typeof source === 'string') {
      recordModuleReference(source, true);
    }
  }

  if (usesImageExports(parsed, namespaceScope, imageExportNames)) {
    result.usesImageOptimizer = true;
  }
  // Keep Browser Run inference for generation callers that alias or destructure the namespace.
  result.needsBrowser ||= usesImageExports(
    parsed,
    code,
    (source) => (source === 'void/image' ? IMAGE_GENERATION_EXPORTS : undefined),
    true,
  );
  function recordBinding(name: string | undefined): void {
    switch (name) {
      case 'DB':
        result.needsD1 = true;
        break;
      case 'KV':
        result.needsKV = true;
        break;
      case 'STORAGE':
        result.needsR2 = true;
        break;
      case 'AI':
        result.needsAI = true;
        break;
      case 'SANDBOX':
        result.needsSandbox = true;
        break;
      case 'IMAGES':
        result.needsImages = true;
        break;
      default:
        if (name?.startsWith('QUEUE_')) {
          result.needsQueues = true;
        }
    }
  }

  function inspectPattern(pattern: AstNode | undefined, fromEnv = false): void {
    if (pattern?.type === 'AssignmentPattern') {
      inspectPattern(pattern.left as AstNode, fromEnv || isEnv(pattern.right as AstNode));
    } else if (pattern?.type === 'ObjectPattern') {
      for (const property of (pattern.properties as Array<AstNode> | undefined) ?? []) {
        if (property.type !== 'Property') {
          continue;
        }
        const name = propertyName(property);
        if (fromEnv) {
          recordBinding(name);
        }
        inspectPattern(property.value as AstNode, name === 'env');
      }
    } else if (pattern?.type === 'ArrayPattern') {
      for (const element of (pattern.elements as Array<AstNode | undefined> | undefined) ?? []) {
        inspectPattern(element);
      }
    }
  }

  let resolve: ReturnType<typeof bindingResolver> | undefined;
  if (
    (ENV_BINDING_RE.test(code) && RESOURCE_BINDING_RE.test(code)) ||
    /\brequire\b|\\u/.test(code)
  ) {
    walk(parsed.program as Parameters<typeof walk>[0], {
      enter(node) {
        const current = node as AstNode;
        if (
          isCallExpression(current) &&
          isIdentifier(current.callee) &&
          current.callee.name === 'require'
        ) {
          const source = staticLiteral(current.arguments?.[0]);
          if (typeof source === 'string' && source.startsWith('void/')) {
            // A local require function is not a CommonJS import.
            resolve ??= bindingResolver(asAstProgram(parsed.program), {
              names: new Set(['require']),
              visit: isCallExpression,
            });
            if (!resolve(current, 'require')) {
              recordModuleReference(source, current);
            }
          }
        } else if (isMemberExpression(current) && isEnv(current.object)) {
          recordBinding(propertyName(current));
        } else if (
          current.type === 'VariableDeclarator' ||
          current.type === 'AssignmentExpression'
        ) {
          inspectPattern(
            (current.id ?? current.left) as AstNode,
            isEnv((current.init ?? current.right) as AstNode),
          );
        } else if (
          ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(
            current.type,
          )
        ) {
          for (const parameter of (current.params as Array<AstNode> | undefined) ?? []) {
            inspectPattern(parameter);
          }
        }
      },
    });
  }
  if (hasClientModule) {
    result.needsAuth ||= inferClientAuth(parsed, code, requiredClientNamespaces);
  }
  return result;
}

/**
 * Merge multiple InferredBindings into a single result (union).
 */
export function mergeBindings(bindings: Array<InferredBindings>): InferredBindings {
  return {
    needsD1: bindings.some((b) => b.needsD1),
    needsKV: bindings.some((b) => b.needsKV),
    needsR2: bindings.some((b) => b.needsR2),
    needsAuth: bindings.some((b) => b.needsAuth),
    needsQueues: bindings.some((b) => b.needsQueues),
    needsAI: bindings.some((b) => b.needsAI),
    needsSandbox: bindings.some((b) => b.needsSandbox),
    needsLive: bindings.some((b) => b.needsLive),
    needsEmail: bindings.some((b) => b.needsEmail),
    needsBrowser: bindings.some((b) => b.needsBrowser),
    ...(bindings.some((b) => b.needsFlags) && { needsFlags: true }),
    needsImages: bindings.some((b) => b.needsImages),
    usesImageOptimizer: bindings.some((b) => b.usesImageOptimizer),
  };
}
