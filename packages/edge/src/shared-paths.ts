import { parseSegments } from './pattern.ts';

/** One character of a pattern, or a run of them that may be empty. */
type PatternStep = Readonly<{ text?: string; staysInSegment?: boolean; repeats?: boolean }>;

/** What a wildcard stands for in a shared path. No pattern is likely to spell it out. */
const ANY_CHARACTER = '~';

function patternSteps(pattern: string): Array<PatternStep> {
  return parseSegments(pattern).flatMap((token): Array<PatternStep> => {
    if (token.kind === 'text') {
      return Array.from(token.text, (text) => ({ text }));
    }
    const one = { staysInSegment: token.kind === 'seg' };
    const run = { ...one, repeats: true };
    return token.kind === 'any' ? [run] : [one, run];
  });
}

const accepts = ({ staysInSegment, text }: PatternStep, character: string): boolean =>
  text === undefined ? !(staysInSegment && character === '/') : text === character;

/** The shortest path without an empty segment that all of the patterns match. */
function findShortestPath(patterns: ReadonlyArray<ReadonlyArray<PatternStep>>): string | undefined {
  /** Where a pattern can continue: at a step, or after one that may be empty. */
  const continuations = (steps: ReadonlyArray<PatternStep>, from: number): Array<number> =>
    steps[from]?.repeats ? [from, ...continuations(steps, from + 1)] : [from];
  const queue = [{ path: '', positions: patterns.map(() => 0) }];
  const seen = new Set<string>();
  for (const { path, positions } of queue) {
    const combined = positions
      .map((position, index) => continuations(patterns[index], position))
      .reduce<Array<Array<number>>>(
        (all, options) => all.flatMap((before) => options.map((option) => [...before, option])),
        [[]],
      );
    if (combined.some((at) => at.every((position, index) => position === patterns[index].length))) {
      return path;
    }
    for (const at of combined) {
      const steps = at.map((position, index) => patterns[index].at(position));
      const isOver = at.some((position, index) => position === patterns[index].length);
      const text = steps.find((step) => step?.text !== undefined)?.text;
      for (const character of isOver ? [] : text === undefined ? [ANY_CHARACTER, '/'] : [text]) {
        if (
          (character === '/' && path.endsWith('/')) ||
          !steps.every((step) => step !== undefined && accepts(step, character))
        ) {
          continue;
        }
        const next = at.map((position, index) => (steps[index]?.repeats ? position : position + 1));
        const key = `${next.join()} ${character === '/'}`;
        if (!seen.has(key)) {
          seen.add(key);
          queue.push({ path: path + character, positions: next });
        }
      }
    }
  }
  return undefined;
}

/**
 * Paths that all of these patterns match, as `matchSegmentPattern()` reads them, or none when no path
 * does. They are the shortest one and one with another segment, so a pattern that matches both most
 * likely matches everything that these share.
 */
export function findSharedPaths(patterns: ReadonlyArray<string>): Array<string> {
  const steps = patterns.map(patternSteps);
  const shortest = findShortestPath(steps);
  if (shortest === undefined) {
    return [];
  }
  const segments = '/:segment'.repeat(shortest.split('/').length);
  const longer = findShortestPath([...steps, patternSteps(segments)]);
  return longer === undefined ? [shortest] : [shortest, longer];
}
