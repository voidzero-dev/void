import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, join, relative, toSlash } from 'pathslash';
import { getPackageDir, isVoidPackageDir } from './agents.ts';
import type { AgentConfig } from './agents.ts';
import { log } from './output.ts';

type SkillInfo = {
  dirName: string;
  name: string;
  description: string;
};

function parseSkills(skillsDir: string): Array<SkillInfo> {
  if (!existsSync(skillsDir)) {
    return [];
  }
  const entries = readdirSync(skillsDir, { withFileTypes: true });
  const skills: Array<SkillInfo> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const skillMd = join(skillsDir, entry.name, 'SKILL.md');
    if (!existsSync(skillMd)) {
      continue;
    }
    const content = readFileSync(skillMd, 'utf8');
    const frontmatter = content.match(/^---\n([\s\S]*?)\n---/);
    if (!frontmatter) {
      continue;
    }
    const nameMatch = frontmatter[1].match(/^name:\s*(.+)$/m);
    const descMatch = frontmatter[1].match(/^description:\s*(.+)$/m);
    skills.push({
      dirName: entry.name,
      name: nameMatch ? nameMatch[1].trim() : entry.name,
      description: descMatch ? descMatch[1].trim() : '',
    });
  }
  return skills;
}

/**
 * Where the link at `linkPath` resolves: `null` when it points nowhere, and
 * `undefined` when it can't be resolved for another reason, such as a loop.
 */
function resolveLink(linkPath: string): string | null | undefined {
  try {
    return toSlash(realpathSync(linkPath));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : undefined;
  }
}

/** Whether `target` is the `dirName` skill folder inside any Void install. */
function isVoidSkillDir(target: string, dirName: string): boolean {
  return (
    basename(target) === dirName &&
    basename(dirname(target)) === 'skills' &&
    isVoidPackageDir(dirname(dirname(target)))
  );
}

function linkSkills(
  root: string,
  skillsDir: string,
  skills: Array<SkillInfo>,
  agentSkillsDir: string,
): number {
  mkdirSync(join(root, agentSkillsDir), { recursive: true });
  // The OS resolves a relative link from its real parent, which differs from
  // the written path when a folder such as .claude is itself a link.
  const targetDir = toSlash(realpathSync(join(root, agentSkillsDir)));
  const realSkillsDir = toSlash(realpathSync(skillsDir));

  let linked = 0;
  for (const skill of skills) {
    const linkPath = join(targetDir, skill.dirName);
    const sourcePath = join(realSkillsDir, skill.dirName);

    const entry = lstatSync(linkPath, { throwIfNoEntry: false });
    if (entry) {
      const target = entry.isSymbolicLink() ? resolveLink(linkPath) : undefined;
      if (target === sourcePath) {
        continue;
      }
      const displayPath = join(agentSkillsDir, skill.dirName);
      // Void owns a link that points nowhere or at this skill in any Void
      // install, such as the folder of a version it was upgraded from.
      if (target === undefined || (target !== null && !isVoidSkillDir(target, skill.dirName))) {
        log.warn(`${displayPath} exists but is not a link to the ${skill.name} skill, skipping`);
        continue;
      }
      if (target !== null) {
        // Say so, since the old link may be a checkout someone linked on purpose.
        log.info(`Relinked ${displayPath} from ${target} to the installed ${skill.name} skill`);
      }
      unlinkSync(linkPath);
    }

    symlinkSync(
      relative(targetDir, sourcePath),
      linkPath,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    linked++;
  }
  return linked;
}

/** Link the bundled skills for `agents`. Returns the agents whose skills folder gained a link. */
export function linkSkillsForSpecificAgents(
  root: string,
  agents: Array<AgentConfig>,
): Array<AgentConfig> {
  const packageDir = getPackageDir();
  const skillsDir = join(packageDir, 'skills');
  const skills = parseSkills(skillsDir);
  if (skills.length === 0) {
    return [];
  }

  // Several agents read one folder, such as .agents/skills. Link each folder
  // once: a conflict in it then warns once, and a new link counts for every
  // agent that reads it.
  const folders = [...new Set(agents.map((agent) => agent.skillsDir))];
  const linked = new Set(
    folders.filter((folder) => linkSkills(root, skillsDir, skills, folder) > 0),
  );
  return agents.filter((agent) => linked.has(agent.skillsDir));
}
