import { readFileSync } from 'node:fs';
import { join } from 'pathslash';
import { parseSync } from 'vite';
import {
  asAstProgram,
  isCallExpression,
  isIdentifier,
  isMemberExpression,
  isObjectExpression,
  moduleExportName,
} from '../shared/ast.ts';
import type { AstCallExpression, AstNode, AstProperty } from '../shared/ast.ts';
import { listConventionFiles } from '../shared/convention-files.ts';
import { staticExports, staticLiteral, unwrapStaticExpression } from '../shared/static-exports.ts';
import { formatCronSchedule } from './schedule.ts';
import type { StaticFieldValue } from './schedule.ts';

export type JobDefinition = {
  /** Relative file path from jobs/ */
  filePath: string;
  /** Deterministic job name (path without extension) */
  name: string;
  /** Compiled cron expressions from the job's `cron` export. */
  crons: Array<string>;
};

function extractJobName(filePath: string): string {
  return filePath.replace(/\.[^.]+$/, '');
}

function readStaticJsonValue(node: AstNode | null | undefined, filePath: string): StaticFieldValue {
  const unwrapped = unwrapStaticExpression(node ?? undefined);
  if (!unwrapped) {
    throw new Error(
      `cron: Invalid job file '${filePath}'. Cron expression cannot contain empty slots.`,
    );
  }
  const literal = staticLiteral(unwrapped);
  if (literal !== undefined) {
    return literal;
  }
  if (unwrapped.type === 'UnaryExpression' && unwrapped.operator === '-') {
    const arg = staticLiteral(unwrapped.argument as AstNode | undefined);
    if (typeof arg === 'number') {
      return -arg;
    }
  }
  if (unwrapped.type === 'ArrayExpression') {
    const elements = (unwrapped.elements as Array<AstNode | null> | undefined) ?? [];
    return elements.map((element) => readStaticJsonValue(element, filePath));
  }
  if (isObjectExpression(unwrapped)) {
    const record: Record<string, StaticFieldValue> = {};
    for (const entry of unwrapped.properties ?? []) {
      if (entry.type !== 'Property') {
        throw new Error(
          `cron: Invalid job file '${filePath}'. Schedule objects cannot use spread properties.`,
        );
      }
      const prop = entry as AstProperty & { computed?: boolean; value?: AstNode };
      if (prop.computed) {
        throw new Error(
          `cron: Invalid job file '${filePath}'. Schedule objects cannot use computed keys.`,
        );
      }
      const key = moduleExportName(prop.key);
      if (!key) {
        throw new Error(
          `cron: Invalid job file '${filePath}'. Schedule object key must be static.`,
        );
      }
      record[key] = readStaticJsonValue(prop.value, filePath);
    }
    return record;
  }
  throw new Error(
    `cron: Invalid job file '${filePath}'. Schedule values must be static literals, arrays, or objects.`,
  );
}

type StaticImports = ReturnType<typeof parseSync>['module']['staticImports'];

function isVoidSchedule(callee: AstNode | undefined, imports: StaticImports): boolean {
  const namespace = isMemberExpression(callee);
  if (
    namespace &&
    (callee.computed ? staticLiteral(callee.property) : moduleExportName(callee.property)) !==
      'schedule'
  ) {
    return false;
  }
  const local = namespace ? callee.object : callee;
  return (
    isIdentifier(local) &&
    imports.some(
      ({ moduleRequest, entries }) =>
        (moduleRequest.value === 'void' || moduleRequest.value === 'void/handler') &&
        entries.some(
          ({ isType, importName, localName }) =>
            !isType &&
            localName.value === local.name &&
            (namespace ? importName.kind === 'NamespaceObject' : importName.name === 'schedule'),
        ),
    )
  );
}

function readScheduleCall(
  node: AstCallExpression,
  filePath: string,
  imports: StaticImports,
): string | Array<string> {
  if (!isVoidSchedule(node.callee, imports)) {
    throw new Error(
      `cron: Invalid job file '${filePath}'. Import schedule from 'void' or 'void/handler', or use a cron string literal.`,
    );
  }
  const args = node.arguments ?? [];
  if (args.length !== 1) {
    throw new Error(
      `cron: Invalid job file '${filePath}'. schedule() expects exactly one argument.`,
    );
  }
  const arg = unwrapStaticExpression(args[0]);
  if (!arg) {
    throw new Error(`cron: Invalid job file '${filePath}'. schedule() argument cannot be empty.`);
  }
  if (arg.type === 'ArrayExpression') {
    const elements = (arg.elements as Array<AstNode | null> | undefined) ?? [];
    if (elements.length === 0) {
      throw new Error(`cron: Invalid job file '${filePath}'. Cron array cannot be empty.`);
    }
    return elements.map((element) => formatCronSchedule(readStaticJsonValue(element, filePath)));
  }
  return formatCronSchedule(readStaticJsonValue(arg, filePath));
}

export function readCronExport(
  source: string,
  filePath: string,
  onSchedule?: (call: AstCallExpression, value: string | Array<string>) => void,
): Array<string> | undefined {
  const parsed = parseSync(filePath, source);
  const initializer = unwrapStaticExpression(
    staticExports(asAstProgram(parsed.program), new Set(['cron'])).initializers.get('cron'),
  );
  if (!initializer) {
    return;
  }
  const values =
    initializer.type === 'ArrayExpression'
      ? ((initializer.elements as Array<AstNode | null> | undefined) ?? [])
      : [initializer];
  if (values.length === 0) {
    throw new Error(`cron: Invalid job file '${filePath}'. Cron array cannot be empty.`);
  }
  return values.flatMap((value) => {
    const unwrapped = unwrapStaticExpression(value ?? undefined);
    if (!unwrapped) {
      throw new Error(
        `cron: Invalid job file '${filePath}'. Cron expression must be a nonempty string literal.`,
      );
    }
    if (isCallExpression(unwrapped)) {
      const compiled = readScheduleCall(unwrapped, filePath, parsed.module.staticImports);
      onSchedule?.(unwrapped, compiled);
      return compiled;
    }
    const cron = staticLiteral(unwrapped);
    if (typeof cron !== 'string' || !cron.trim()) {
      throw new Error(
        `cron: Invalid job file '${filePath}'. Cron expression must be a nonempty string literal.`,
      );
    }
    return [cron.trim()];
  });
}

export function scanJobsSync(cronsDir: string): Array<JobDefinition> {
  return listConventionFiles(cronsDir)
    .sort((leftFilePath, rightFilePath) => leftFilePath.localeCompare(rightFilePath))
    .map((filePath) => {
      const source = readFileSync(join(cronsDir, filePath), 'utf8');
      const crons = readCronExport(source, filePath);
      if (!crons) {
        throw new Error(
          `cron: Invalid job file '${filePath}'. Add \`export const cron = "<schedule>"\`.`,
        );
      }
      return {
        filePath,
        name: extractJobName(filePath),
        crons,
      };
    });
}
