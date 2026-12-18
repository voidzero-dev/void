import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { log } from '@voidzero-dev/vite-plus-prompts';
import { toSlash } from 'pathslash';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { detectAgents, getPackageDir } from '../../src/cli/agents.ts';
import { linkSkillsForSpecificAgents } from '../../src/cli/skills.ts';

vi.mock('@voidzero-dev/vite-plus-prompts', () => ({ log: { info: vi.fn(), warn: vi.fn() } }));

let root: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'void-skills-')));
});

afterEach(async () => {
  vi.mocked(log.info).mockReset();
  vi.mocked(log.warn).mockReset();
  await rm(root, { recursive: true, force: true });
});

const linkType = process.platform === 'win32' ? 'junction' : 'dir';

async function link(target: string, path: string): Promise<void> {
  await mkdir(join(root, path, '..'), { recursive: true });
  await symlink(join(root, target), join(root, path), linkType);
}

function linkedAgents(): Array<string> {
  return linkSkillsForSpecificAgents(root, detectAgents(root)).map((agent) => agent.displayName);
}

it('returns every agent that reads a folder that gained a link', async () => {
  // Codex and Cursor both read .agents/skills.
  await Promise.all(
    ['.claude', '.codex', '.cursor'].map((directory) => mkdir(join(root, directory))),
  );

  expect(linkedAgents()).toEqual(['Claude Code', 'Codex', 'Cursor']);
  expect(await pathExists(join(root, '.claude/skills/void/SKILL.md'))).toBe(true);
  expect(await pathExists(join(root, '.agents/skills/void/SKILL.md'))).toBe(true);

  // Nothing is left to link, and the links Void made raise no warning.
  expect(linkedAgents()).toEqual([]);
  expect(vi.mocked(log.warn)).not.toHaveBeenCalled();
});

it('warns once about a conflict in a folder that several agents read', async () => {
  await mkdir(join(root, '.codex'));
  await mkdir(join(root, '.cursor'));
  await mkdir(join(root, '.agents/skills/void'), { recursive: true });

  linkedAgents();

  expect(vi.mocked(log.warn).mock.calls).toEqual([
    ['.agents/skills/void exists but is not a link to the void skill, skipping'],
  ]);
  // The user's folder stays as it was.
  expect(await pathExists(join(root, '.agents/skills/void/SKILL.md'))).toBe(false);
});

it('replaces a link that points nowhere', async () => {
  // Deleting node_modules or switching package managers leaves the old link dangling.
  await mkdir(join(root, '.claude'));
  await link('missing/skills/void', '.claude/skills/void');

  expect(linkedAgents()).toEqual(['Claude Code']);
  expect(await pathExists(join(root, '.claude/skills/void/SKILL.md'))).toBe(true);
  expect(vi.mocked(log.warn)).not.toHaveBeenCalled();
});

it('links through an agent folder that is itself a link', async () => {
  await mkdir(join(root, 'dotfiles/claude'), { recursive: true });
  await link('dotfiles/claude', '.claude');

  expect(linkedAgents()).toEqual(['Claude Code']);
  expect(await pathExists(join(root, '.claude/skills/void/SKILL.md'))).toBe(true);
});

it('replaces a link to the skill in another Void install', async () => {
  // A package manager keeps the folder of the version Void was upgraded from.
  await mkdir(join(root, 'old-void/skills/void'), { recursive: true });
  await writeFile(join(root, 'old-void/package.json'), JSON.stringify({ name: 'void' }));
  await mkdir(join(root, '.claude'));
  await link('old-void/skills/void', '.claude/skills/void');

  expect(linkedAgents()).toEqual(['Claude Code']);
  expect(await realpath(join(root, '.claude/skills/void'))).toBe(
    await realpath(join(getPackageDir(), 'skills/void')),
  );
  expect(vi.mocked(log.warn)).not.toHaveBeenCalled();
  // A link into a checkout may have been made on purpose, so say it changed.
  expect(vi.mocked(log.info).mock.calls).toEqual([
    [
      `Relinked .claude/skills/void from ${toSlash(join(root, 'old-void/skills/void'))} to the installed void skill`,
    ],
  ]);
});

it('keeps a link to a folder outside Void', async () => {
  await mkdir(join(root, 'mine/skills/void'), { recursive: true });
  await mkdir(join(root, '.claude'));
  await link('mine/skills/void', '.claude/skills/void');

  linkedAgents();
  expect(vi.mocked(log.warn).mock.calls).toEqual([
    ['.claude/skills/void exists but is not a link to the void skill, skipping'],
  ]);
  expect(await realpath(join(root, '.claude/skills/void'))).toBe(join(root, 'mine/skills/void'));
});

it('keeps a link to a folder with a malformed package.json', async () => {
  await mkdir(join(root, 'broken/skills/void'), { recursive: true });
  await writeFile(join(root, 'broken/package.json'), '{');
  await mkdir(join(root, '.claude'));
  await link('broken/skills/void', '.claude/skills/void');

  linkedAgents();

  expect(vi.mocked(log.warn).mock.calls).toEqual([
    ['.claude/skills/void exists but is not a link to the void skill, skipping'],
  ]);
  expect(await realpath(join(root, '.claude/skills/void'))).toBe(join(root, 'broken/skills/void'));
});
