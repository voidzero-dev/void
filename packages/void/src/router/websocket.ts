import { join } from 'pathslash';
import { readProjectPaths } from '../project-paths.ts';
import type { ProjectPaths } from '../project-paths.ts';
import { isIdentifier, isLiteral, isObjectExpression } from '../shared/ast.ts';
import type { AstNode, AstProperty } from '../shared/ast.ts';
import { listRouteFiles } from '../shared/convention-files.ts';
import { ROUTE_EXTENSIONS } from '../shared/file-extensions.ts';
import { readResourceDefinition } from '../shared/resource-definition.ts';
import { resourceNameWords } from '../shared/resource-name.ts';
import { readAllowApps } from './app-callers.ts';
import { isRouteEnabledForEnvironment, parseWebSocketFilename } from './parse-filename.ts';
import type { RouteDefinition, RouteEnvironment } from './parse-filename.ts';
import { compareRouteSpecificity } from './route-order.ts';

const WEBSOCKET_ROUTE_RE = new RegExp(
  `(?:\\.(?:dev|prod))?\\.ws\\.(?:${ROUTE_EXTENSIONS.join('|')})$`,
);

export type WebSocketRouteDefinition = RouteDefinition & {
  className: string;
  bindingName: string;
  mode: 'room' | 'socket';
  hasAuthGate: boolean;
  name?: string;
};

type WebSocketSourceInfo = {
  mode: 'room' | 'socket';
  hasAuthGate: boolean;
  hasOnRequest?: boolean;
  name?: string;
};

function isWebSocketRouteFile(filePath: string): boolean {
  return WEBSOCKET_ROUTE_RE.test(filePath.replaceAll('\\', '/'));
}

function identifierWords(segment: string): Array<string> {
  const normalized = segment
    .replaceAll(/^\(\s*|\s*\)$/g, '')
    .replace(/^\[\.\.\.(.+)\]$/, '$1')
    .replace(/^\[(.+)\]$/, '$1')
    .replace(/\.ws$/, '')
    .replace(/\.(dev|prod)$/, '')
    .replaceAll(/[^a-zA-Z0-9]+/g, ' ');

  return normalized.split(' ').filter(Boolean);
}

export function deriveWebSocketClassNameFromName(name: string): string {
  return (
    resourceNameWords(name)
      .map((part) => part[0].toUpperCase() + part.slice(1))
      .join('') + 'Ws'
  );
}

export function inferWebSocketResourceName(filePath: string): string {
  let normalized = filePath.replaceAll('\\', '/');
  const extension = ROUTE_EXTENSIONS.find((ext) => normalized.endsWith(`.${ext}`));
  if (extension) {
    normalized = normalized.slice(0, -(extension.length + 1));
  }
  const parts = normalized
    .split('/')
    .filter((segment) => segment.length > 0 && !(segment.startsWith('(') && segment.endsWith(')')))
    .flatMap(identifierWords);

  return parts.length > 0 ? parts.join('-') : 'WebSocket';
}

export function deriveWebSocketClassName(filePath: string): string {
  return deriveWebSocketClassNameFromName(inferWebSocketResourceName(filePath));
}

function getPropertyName(node: AstNode | undefined): string | null {
  if (!node) {
    return null;
  }
  if (isIdentifier(node)) {
    return node.name;
  }
  if (isLiteral(node) && typeof node.value === 'string') {
    return node.value;
  }
  return null;
}

const WEBSOCKET_HELPERS = ['defineRoom', 'defineWebSocket'] as const;

export function detectWebSocketDefinition(absPath: string): WebSocketSourceInfo | null {
  const definition = readResourceDefinition(absPath, 'void/ws', WEBSOCKET_HELPERS);
  if (!definition) {
    return null;
  }
  const hasHook = (name: string) =>
    isObjectExpression(definition.options) &&
    (definition.options.properties ?? []).some(
      (property) =>
        property.type === 'Property' && getPropertyName((property as AstProperty).key) === name,
    );
  return {
    mode: definition.helper === 'defineRoom' ? 'room' : 'socket',
    hasAuthGate: hasHook('onBeforeConnect'),
    ...(hasHook('onRequest') && { hasOnRequest: true }),
    ...(definition.name === undefined ? {} : { name: definition.name }),
  };
}

function buildWebSocketRoute(
  root: string,
  filePath: string,
  paths = readProjectPaths(root),
): WebSocketRouteDefinition {
  const parsed = parseWebSocketFilename(filePath);
  const info = detectWebSocketDefinition(join(paths.routesDir, filePath));
  const allowApps = readAllowApps(join(paths.routesDir, filePath), filePath);
  if (allowApps && info?.hasOnRequest) {
    throw new Error(
      `websocket: '${filePath}' has allowApps and onRequest. With allowApps, only the listed apps can use the file, and only to open a WebSocket, so onRequest never runs. Move it to an HTTP route.`,
    );
  }
  const className =
    info?.name === undefined
      ? deriveWebSocketClassName(filePath)
      : deriveWebSocketClassNameFromName(info.name);

  return {
    ...parsed,
    className,
    bindingName: className,
    mode: info?.mode ?? 'socket',
    hasAuthGate: info?.hasAuthGate ?? false,
    ...(allowApps && { allowApps }),
    ...(info?.name === undefined ? {} : { name: info.name }),
  };
}

function parseWebSocketFiles(
  root: string,
  files: Array<string>,
  paths = readProjectPaths(root),
  environment?: RouteEnvironment,
): Array<WebSocketRouteDefinition> {
  const routes = files
    .filter((f) => isWebSocketRouteFile(f))
    .flatMap((filePath) =>
      isRouteEnabledForEnvironment(parseWebSocketFilename(filePath), environment)
        ? [buildWebSocketRoute(root, filePath, paths)]
        : [],
    )
    .sort(compareRouteSpecificity);
  const byClass = new Map<string, Array<WebSocketRouteDefinition>>();
  for (const route of routes) {
    const previous = byClass.get(route.className) ?? [];
    if (
      previous.some((other) => other.env === null || route.env === null || other.env === route.env)
    ) {
      throw new Error(
        `websocket: duplicate generated name '${route.className}' for '${route.filePath}'. Choose a different resource name or rename one of the WebSocket route files.`,
      );
    }
    previous.push(route);
    byClass.set(route.className, previous);
  }
  return routes;
}

export function scanWebSocketRoutesSync(
  root: string,
  paths: ProjectPaths = readProjectPaths(root),
  environment?: RouteEnvironment,
): Array<WebSocketRouteDefinition> {
  return parseWebSocketFiles(root, listRouteFiles(paths.routesDir), paths, environment);
}

export function isWebSocketPatternFile(filePath: string): boolean {
  return isWebSocketRouteFile(filePath);
}
