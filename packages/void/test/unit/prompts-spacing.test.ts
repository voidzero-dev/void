import { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import {
  log,
  S_BAR,
  S_INFO,
  S_STEP_SUBMIT,
  S_SUCCESS,
  settings,
  spinner,
  stream,
  taskLog,
  updateSettings,
} from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';

const originalSettings = { withGuide: settings.withGuide, accessible: settings.accessible };

function capture(isTTY = false) {
  let text = '';
  const output = Object.assign(
    new Writable({
      write(chunk, _encoding, done) {
        text += (chunk as string | Uint8Array).toString();
        done();
      },
    }),
    { columns: 52, isTTY },
  );
  return { output, text: () => stripVTControlCharacters(text) };
}

beforeEach(() => updateSettings({ withGuide: false, accessible: false }));
afterEach(() => {
  updateSettings(originalSettings);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('uses one space after log symbols and aligns continuation lines', () => {
  const c = capture();
  log.step('Building', { output: c.output });
  log.info('First line\nSecond line', { output: c.output });
  log.info('Guided\nContinued', { output: c.output, withGuide: true });
  expect(c.text()).toBe(
    `${S_STEP_SUBMIT} Building\n${S_INFO} First line\n  Second line\n${S_INFO} Guided\n${S_BAR} Continued\n`,
  );
});

it('uses one space in streamed messages', async () => {
  const c = capture();
  const columns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 52 });
  try {
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => c.output.write(chunk));
    await stream.info(['First line\nSecond line']);
    expect(c.text()).toBe(`${S_INFO} First line\n  Second line\n`);
  } finally {
    if (columns) {
      Object.defineProperty(process.stdout, 'columns', columns);
    } else {
      Reflect.deleteProperty(process.stdout, 'columns');
    }
  }
});

it('uses one space after the spinner and leaves unchanged text in place', () => {
  vi.stubEnv('CI', '');
  vi.stubEnv('TERM', 'xterm-256color');
  vi.useFakeTimers();
  const c = capture(true);
  const progress = spinner({ output: c.output, frames: ['◒', '◐'], delay: 80 });
  const write = vi.spyOn(c.output, 'write');
  const nextFrame = () => {
    write.mockClear();
    vi.advanceTimersByTime(80);
    expect(write).toHaveBeenCalledTimes(1);
    return String(write.mock.calls[0]?.[0]);
  };
  try {
    progress.start('Building');
    expect(c.text()).toContain('◒ Building');
    expect(stripVTControlCharacters(nextFrame())).toBe('◐');

    progress.message('Preparing the platform database');
    expect(stripVTControlCharacters(nextFrame())).toBe('◒ Preparing the platform database');

    progress.message('Verifying current Access policies and protected origins');
    expect(nextFrame()).toContain('\n');
    progress.message('Finalizing platform changes');
    const final = nextFrame();
    expect(final).toContain('\u001b[1A'); // Back up one row before replacing both lines.
    expect(stripVTControlCharacters(final)).toBe('◒ Finalizing platform changes');
    expect(c.text()).not.toMatch(/[◒◐] {2}/);
  } finally {
    progress.stop('Built');
  }
});

it('uses one space in task headings and completion messages', () => {
  const c = capture();
  const task = taskLog({ title: 'Build', output: c.output });
  task.message('Building modules');
  task.success('Built');
  expect(c.text()).toContain(`${S_STEP_SUBMIT} Build\n`);
  expect(c.text()).toContain(`${S_SUCCESS} Built\n`);
  expect(c.text()).not.toContain(`${S_STEP_SUBMIT}  `);
  expect(c.text()).not.toContain(`${S_SUCCESS}  `);
});
