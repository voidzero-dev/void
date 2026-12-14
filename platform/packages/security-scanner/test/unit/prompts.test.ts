import { describe, expect, test } from 'vite-plus/test';
import { huntPrompt, STANDARD_HUNT_FOCUS, systemPrompt } from '../../src/runner/prompts.ts';
import { parseTask } from '../../src/runner/task.ts';

const BASE = { version: 1, scan_id: 'ss_1', attempt: 1, engine: 'void_loop', model: 'm' };
const task = (tier: string, changed: Array<string> = [], profile?: string) =>
  parseTask({ ...BASE, tier, changed_files: changed, ...(profile ? { profile } : {}) });

const WHOLE = 'There is no earlier scanned deployment: review the whole of /scan/input.';
const LIST = 'Files to review in this scan';

describe('hunt prompt scope', () => {
  test('a batch lists its files and says the rest waits for later scans', () => {
    const batch = parseTask({
      ...BASE,
      tier: 'built_diff',
      batch: true,
      changed_files: ['src/a.ts', 'src/b.ts'],
    });
    expect(batch.batch).toBe(true);
    const prompt = huntPrompt(batch, false);
    expect(prompt).toContain('reviews the deployment in parts');
    expect(prompt).toContain('later scans review the rest');
    expect(prompt).toContain(
      `${LIST}:\n- "/scan/input/src/a.ts"\n- "/scan/input/src/b.ts"\n\nFollow data`,
    );
    expect(prompt).not.toContain('whole of /scan/input');
  });

  test('a full scan with no files keeps the whole-input text', () => {
    for (const tier of ['full', 'built_diff']) {
      const prompt = huntPrompt(task(tier), false);
      expect(prompt).toContain(WHOLE);
      expect(prompt).not.toContain(LIST);
    }
  });

  test('a diff names changed files and files left by an earlier scan; the list is cut at 400', () => {
    const prompt = huntPrompt(task('built_diff', ['src/users.ts']), false);
    expect(prompt).toContain(
      `${LIST} (changed since the last scanned deployment, or left by an earlier scan):\n- "/scan/input/src/users.ts"`,
    );
    expect(prompt).not.toContain('in parts');
    expect(prompt).toContain('outside the listed files');
    const many = Array.from({ length: 402 }, (_, index) => `src/f${index}.ts`);
    const long = huntPrompt(task('source_diff', many), false);
    expect(long).toContain(
      '- "/scan/input/src/f399.ts"\n(2 more files to review; use list_files.)',
    );
    expect(long).not.toContain('src/f400.ts');
  });

  test('a sweep session reviews its focus area over the whole input, whatever files are listed', () => {
    const sweep = task('full', ['src/a.ts'], 'standard');
    const prompt = huntPrompt(sweep, false, STANDARD_HUNT_FOCUS[0]);
    expect(prompt).toContain(
      `Scheduled full review: review the whole of /scan/input, not only recent changes. Focus on this area and leave the others to their own sessions:\n${STANDARD_HUNT_FOCUS[0]}`,
    );
    expect(prompt).not.toContain(LIST);
  });

  test('memory says its backlog is for later scans', () => {
    expect(huntPrompt(task('full', ['src/a.ts']), true)).toContain(
      'Its backlog lists files left for later scans; you do not need to review them.',
    );
    expect(huntPrompt(task('full'), false)).not.toContain('backlog');
  });
});

describe('system prompt', () => {
  test('ties run_status to the listed files, keeps the old meaning without a list, and never changes', () => {
    const text = systemPrompt();
    expect(systemPrompt()).toBe(text);
    expect(text).toContain(
      'When the hunt prompt lists files to review, set run_status to "complete" only if you reviewed each listed file',
    );
    expect(text).toContain('Reading other files to follow a trace is expected.');
    expect(text).toContain(
      'When it lists none, coverage is partial by design: set "complete" once you reviewed what you could and submitted every candidate',
    );
    expect(text).not.toContain('could not review the changed files');
  });
});
