import * as github from '@actions/github';

export interface FileDiff {
  path: string;
  diff: string;
}

export interface PushResult {
  success: boolean;
  commitHash?: string;
}

/**
 * Check if the current PR is from a fork by comparing head/base repo names.
 */
export function isForkPR(): boolean {
  const pr = github.context.payload.pull_request;
  if (!pr) return false;
  const headRepo = pr.head?.repo?.full_name;
  const baseRepo = pr.base?.repo?.full_name;
  if (!headRepo || !baseRepo) return false;
  return headRepo !== baseRepo;
}

/** Run a git command and return stdout. Throws on non-zero exit. */
async function git(...args: string[]): Promise<string> {
  const proc = Bun.spawn(['git', ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`git ${args[0]} failed (exit ${exitCode}): ${stderr}`);
  }

  return stdout.trim();
}

/**
 * Given a list of skill file paths, return only those with unstaged changes.
 */
export async function getModifiedSkillFiles(skillPaths: string[]): Promise<string[]> {
  if (skillPaths.length === 0) return [];

  const output = await git('diff', '--name-only', '--', ...skillPaths);
  if (!output) return [];

  const modified = new Set(output.split('\n').filter(Boolean));
  return skillPaths.filter((p) => modified.has(p));
}

/**
 * Configure git, stage files, commit, and push.
 * Returns { success: true, commitHash } on success, { success: false } on failure.
 */
export async function commitAndPush(files: string[]): Promise<PushResult> {
  try {
    await git('config', 'user.name', 'github-actions[bot]');
    await git(
      'config',
      'user.email',
      '41898282+github-actions[bot]@users.noreply.github.com',
    );
    await git('add', ...files);
    await git('commit', '-m', 'chore: optimize SKILL.md files via tessl review');
    await git('push');
    const commitHash = await git('rev-parse', 'HEAD');
    return { success: true, commitHash: commitHash.slice(0, 7) };
  } catch {
    return { success: false };
  }
}

/**
 * Capture unified diffs for the given files (before they are committed).
 */
export async function captureDiffs(files: string[]): Promise<FileDiff[]> {
  const diffs: FileDiff[] = [];

  for (const file of files) {
    try {
      const diff = await git('diff', '--', file);
      if (diff) {
        diffs.push({ path: file, diff });
      }
    } catch {
      // Skip files that fail to diff
    }
  }

  return diffs;
}
