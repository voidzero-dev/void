/**
 * Combining an app's `cloudflare.assets.run_worker_first` with the rules Void infers, in a
 * form Cloudflare accepts. In these globs `*` matches any characters, including `/`.
 */

import { MAX_RUN_WORKER_FIRST_RULES } from '../asset-worker-bypass.ts';

/** `run_worker_first` as a rule list. */
function workerFirstRules(value: unknown): Array<string> {
  return value === true ? ['/**'] : Array.isArray(value) ? value.map(String) : [];
}

/** Whether the rules send any path to the Worker: `true`, or a list with an include rule. */
export function hasWorkerFirstInclude(value: unknown): boolean {
  return workerFirstRules(value).some((rule) => !rule.startsWith('!'));
}

/** Whether some path matches both `run_worker_first` globs, where `*` matches any characters. */
function workerFirstRulesOverlap(a: string, b: string): boolean {
  const seen = new Map<number, boolean>();
  const overlap = (i: number, j: number): boolean => {
    const key = i * (b.length + 1) + j;
    let result = seen.get(key);
    if (result === undefined) {
      result =
        i === a.length && j === b.length
          ? true
          : a[i] === '*'
            ? overlap(i + 1, j) || (j < b.length && overlap(i, j + 1))
            : b[j] === '*'
              ? overlap(i, j + 1) || (i < a.length && overlap(i + 1, j))
              : i < a.length && a[i] === b[j] && overlap(i + 1, j + 1);
      seen.set(key, result);
    }
    return result;
  };
  return overlap(0, 0);
}

/**
 * Whether Cloudflare counts `rule` as redundant beside `wide`: `wide` ends with `*` and
 * `rule` starts with the text before it. Every path `rule` matches, `wide` matches too.
 */
function coversWorkerFirstRule(wide: string, rule: string): boolean {
  return wide.endsWith('*') && rule.startsWith(wide.slice(0, -1));
}

/**
 * Sort key for dropping redundant rules: rules ending in `*`, shortest first. A rule can only
 * be covered by a shorter or one-longer rule ending in `*`, and a one-longer rule that covers
 * it is covered by it in turn. So checking each rule against the rules kept before it is enough.
 */
function workerFirstRuleOrder(rule: string): number {
  return rule.endsWith('*') ? rule.length : Infinity;
}

/** Drop rules another rule in the list already covers, which Cloudflare rejects. */
function withoutRedundantWorkerFirstRules(rules: Array<string>): Array<string> {
  const unique = [...new Set(rules)];
  const kept: Array<string> = [];
  for (const rule of [...unique].sort(
    (a, b) => workerFirstRuleOrder(a) - workerFirstRuleOrder(b),
  )) {
    if (!kept.some((wide) => coversWorkerFirstRule(wide, rule))) {
      kept.push(rule);
    }
  }
  return unique.filter((rule) => kept.includes(rule));
}

/** The exclusions (`!/path`) that cannot match a path the other side's rules include. */
function workerFirstExclusionsOutside(rules: Array<string>, include: Array<string>): Array<string> {
  return rules.filter(
    (rule) =>
      rule.startsWith('!') &&
      !include.some((other) => workerFirstRulesOverlap(rule.slice(1), other)),
  );
}

/**
 * Add the app's `run_worker_first` rules to Void's. A path reaches the Worker when either
 * side sends it there, so an exclusion (`!/path`) that could match a path the other side
 * sends to the Worker is dropped. Void's routes keep reaching the Worker.
 */
export function combineWorkerFirstRules(
  inferred: unknown,
  authored: unknown,
): Array<string> | false {
  const voidRules = workerFirstRules(inferred);
  const appRules = workerFirstRules(authored);
  const voidInclude = voidRules.filter((rule) => !rule.startsWith('!'));
  const appInclude = appRules.filter((rule) => !rule.startsWith('!'));
  // An app rule matching the same paths as one of Void's (`/*` and `/**`) gives way, so the
  // artifact keeps Void's `/**`, which the platform reads as "the Worker answers every path".
  const sameAsVoid = (rule: string) =>
    voidInclude.some((own) => coversWorkerFirstRule(own, rule) && coversWorkerFirstRule(rule, own));
  const include = withoutRedundantWorkerFirstRules([
    ...voidInclude,
    ...appInclude.filter((rule) => !sameAsVoid(rule)),
  ]);
  // Cloudflare rejects a list without an include rule, and nothing reaches the Worker first.
  if (include.length === 0) {
    return false;
  }
  const combined = [
    ...include,
    ...withoutRedundantWorkerFirstRules([
      ...workerFirstExclusionsOutside(voidRules, appInclude),
      ...workerFirstExclusionsOutside(appRules, voidInclude),
    ]),
  ];
  if (combined.length > MAX_RUN_WORKER_FIRST_RULES) {
    // Count rules Void also infers as Void's: removing them from the app's list changes nothing.
    const added = combined.filter((rule) => voidRules.includes(rule)).length;
    throw new Error(
      `cloudflare.assets.run_worker_first in void.config.ts lists ${combined.length - added} rules, and Void adds ${added} for its own routes, ${combined.length} in total. Cloudflare allows at most ${MAX_RUN_WORKER_FIRST_RULES}. Remove ${combined.length - MAX_RUN_WORKER_FIRST_RULES} of your rules, or cover several paths with one pattern such as \`/docs/*\`.`,
    );
  }
  return combined;
}

/**
 * The note for authored exclusions missing from the combined rules because they could match
 * a path Void sends to the Worker, or `undefined` for none. A kept exclusion ending in `*`
 * also covers the narrower ones Cloudflare calls redundant.
 */
export function workerFirstExclusionNote(authored: unknown, combined: unknown): string | undefined {
  const kept = workerFirstRules(combined);
  const dropped = workerFirstRules(authored).filter(
    (rule) =>
      rule.startsWith('!') &&
      !kept.some((other) => other === rule || coversWorkerFirstRule(other, rule)),
  );
  return dropped.length
    ? `Skipping cloudflare.assets.run_worker_first ${dropped.join(', ')}, which could match a path Void sends to the Worker. Those requests run the Worker first.`
    : undefined;
}
