import { readFileSync } from 'node:fs';
import { join } from 'pathslash';
import {
  isCallExpression,
  isIdentifier,
  isObjectExpression,
  moduleExportName,
} from '../shared/ast.ts';
import type { AstNode, AstProperty } from '../shared/ast.ts';
import { listConventionFiles } from '../shared/convention-files.ts';
import {
  readStaticExports,
  staticLiteral,
  unwrapStaticExpression,
} from '../shared/static-exports.ts';
import { formatCronSchedule } from './schedule.ts';
import type { StaticFieldValue } from './schedule.ts';

export type JobDefinition = {
  /** Relative file path from jobs/ */
  filePath: string;
  /** Deterministic job name (path without extension) */
  name: string;
  /** Cron expressions from `export const cron = "..."` or `export const cron = ["...", "..."]` */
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

function readScheduleCall(node: AstNode, filePath: string): Array<string> {
  if (!isCallExpression(node) || !isIdentifier(node.callee) || node.callee.name !== 'schedule') {
    throw new Error(
      `cron: Invalid job file '${filePath}'. Cron expression must be a nonempty string literal or schedule(...) call.`,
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
  return [formatCronSchedule(readStaticJsonValue(arg, filePath))];
}

function extractCronExpressions(source: string, filePath: string): Array<string> {
  const initializer = unwrapStaticExpression(
    readStaticExports(filePath, source, new Set(['cron'])).initializers.get('cron'),
  );
  if (!initializer) {
    throw new Error(
      `cron: Invalid job file '${filePath}'. Add \`export const cron = "<schedule>"\`.`,
    );
  }
  if (isCallExpression(initializer)) {
    return readScheduleCall(initializer, filePath);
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
      return readScheduleCall(unwrapped, filePath);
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
      return {
        filePath,
        name: extractJobName(filePath),
        crons: extractCronExpressions(source, filePath),
      };
    });
}
