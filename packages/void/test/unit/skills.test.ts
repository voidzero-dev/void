import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { log } from '@voidzero-dev/vite-plus-prompts';
import { toSlash } from 'pathslash';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { detectAgents, getPackageDir } from '../../src/cli/agents.ts';
import { linkSkillsForSpecificAgents } from '../../src/cli/skills.ts';

vi.mock('@voidzero-dev/vite-plus-prompts', () => ({ log: { info: vi.fn(), warn: vi.fn() } }));

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'void-skills-')));
});

afterEach(() => {
  vi.mocked(log.info).mockReset();
  vi.mocked(log.warn).mockReset();
  rmSync(root, { recursive: true, force: true });
});

const linkType = process.platform === 'win32' ? 'junction' : 'dir';

function link(target: string, path: string): void {
  mkdirSync(join(root, path, '..'), { recursive: true });
  symlinkSync(join(root, target), join(root, path), linkType);
}

function linkedAgents(): Array<string> {
  return linkSkillsForSpecificAgents(root, detectAgents(root)).map((agent) => agent.displayName);
}

it('returns every agent that reads a folder that gained a link', () => {
  // Codex and Cursor both read .agents/skills.
  for (const directory of ['.claude', '.codex', '.cursor']) {
    mkdirSync(join(root, directory));
  }

  expect(linkedAgents()).toEqual(['Claude Code', 'Codex', 'Cursor']);
  expect(existsSync(join(root, '.claude/skills/void/SKILL.md'))).toBe(true);
  expect(existsSync(join(root, '.agents/skills/void/SKILL.md'))).toBe(true);

  // Nothing is left to link, and the links Void made raise no warning.
  expect(linkedAgents()).toEqual([]);
  expect(vi.mocked(log.warn)).not.toHaveBeenCalled();
});

it('warns once about a conflict in a folder that several agents read', () => {
  mkdirSync(join(root, '.codex'));
  mkdirSync(join(root, '.cursor'));
  mkdirSync(join(root, '.agents/skills/void'), { recursive: true });

  linkedAgents();

  expect(vi.mocked(log.warn).mock.calls).toEqual([
    ['.agents/skills/void exists but is not a link to the void skill, skipping'],
  ]);
  // The user's folder stays as it was.
  expect(existsSync(join(root, '.agents/skills/void/SKILL.md'))).toBe(false);
});

it('replaces a link that points nowhere', () => {
  // Deleting node_modules or switching package managers leaves the old link dangling.
  mkdirSync(join(root, '.claude'));
  link('missing/skills/void', '.claude/skills/void');

  expect(linkedAgents()).toEqual(['Claude Code']);
  expect(existsSync(join(root, '.claude/skills/void/SKILL.md'))).toBe(true);
  expect(vi.mocked(log.warn)).not.toHaveBeenCalled();
});

it('links through an agent folder that is itself a link', () => {
  mkdirSync(join(root, 'dotfiles/claude'), { recursive: true });
  link('dotfiles/claude', '.claude');

  expect(linkedAgents()).toEqual(['Claude Code']);
  expect(existsSync(join(root, '.claude/skills/void/SKILL.md'))).toBe(true);
});

it('replaces a link to the skill in another Void install', () => {
  // A package manager keeps the folder of the version Void was upgraded from.
  mkdirSync(join(root, 'old-void/skills/void'), { recursive: true });
  writeFileSync(join(root, 'old-void/package.json'), JSON.stringify({ name: 'void' }));
  mkdirSync(join(root, '.claude'));
  link('old-void/skills/void', '.claude/skills/void');

  expect(linkedAgents()).toEqual(['Claude Code']);
  expect(realpathSync(join(root, '.claude/skills/void'))).toBe(
    realpathSync(join(getPackageDir(), 'skills/void')),
  );
  expect(vi.mocked(log.warn)).not.toHaveBeenCalled();
  // A link into a checkout may have been made on purpose, so say it changed.
  expect(vi.mocked(log.info).mock.calls).toEqual([
    [
      `Relinked .claude/skills/void from ${toSlash(join(root, 'old-void/skills/void'))} to the installed void skill`,
    ],
  ]);
});

it('keeps a link to a folder outside Void', () => {
  mkdirSync(join(root, 'mine/skills/void'), { recursive: true });
  mkdirSync(join(root, '.claude'));
  link('mine/skills/void', '.claude/skills/void');

  linkedAgents();
  expect(vi.mocked(log.warn).mock.calls).toEqual([
    ['.claude/skills/void exists but is not a link to the void skill, skipping'],
  ]);
  expect(realpathSync(join(root, '.claude/skills/void'))).toBe(join(root, 'mine/skills/void'));
});

it('keeps a link to a folder with a malformed package.json', () => {
  mkdirSync(join(root, 'broken/skills/void'), { recursive: true });
  writeFileSync(join(root, 'broken/package.json'), '{');
  mkdirSync(join(root, '.claude'));
  link('broken/skills/void', '.claude/skills/void');

  linkedAgents();

  expect(vi.mocked(log.warn).mock.calls).toEqual([
    ['.claude/skills/void exists but is not a link to the void skill, skipping'],
  ]);
  expect(realpathSync(join(root, '.claude/skills/void'))).toBe(join(root, 'broken/skills/void'));
});
