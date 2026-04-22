# Skill Optimize Action — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an opt-in `--optimize` mode to the `tesslio/skill-review` GitHub Action, triggered by a PR label, that automatically improves SKILL.md files and pushes changes back to the PR branch (falling back to diff comments for fork PRs).

**Architecture:** After the existing review phase completes, check if the PR carries the `optimize-skills` label. If so, run `tessl skill review --optimize --yes --json` on each changed skill, detect modified files via `git diff`, try to commit+push, and fall back to posting diffs as PR comments when push fails (fork PRs). Three new modules handle the optimize run, git operations, and comment formatting.

**Tech Stack:** Bun, TypeScript, @actions/core, @actions/github, tessl CLI, git CLI (via `Bun.spawn`)

---

## File Map

| Action | Path | Responsibility |
|--------|------|----------------|
| Create | `src/optimize.ts` | Run `tessl skill review --optimize --yes --json`, parse after-score |
| Create | `src/optimize-push.ts` | Fork detection, git diff/add/commit/push, diff capture |
| Create | `src/optimize-comment.ts` | Format + post/update optimize summary comment |
| Create | `src/optimize.test.ts` | Tests for all three new modules |
| Modify | `src/main.ts:1-86` | Add optimize orchestration after review phase |
| Modify | `action.yml:1-31` | Add `optimize-label` input + env var |

---

### Task 1: Optimize runner (TDD)

**Files:**
- Create: `src/optimize.ts`
- Create: `src/optimize.test.ts`

- [ ] **Step 1: Write the failing tests for runOptimize**

Create `src/optimize.test.ts`:

```typescript
import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';

// ---------------------------------------------------------------------------
// Mock @actions/core
// ---------------------------------------------------------------------------

mock.module('@actions/core', () => ({
  setFailed: mock(() => {}),
  getInput: mock(() => ''),
  info: mock(() => {}),
  warning: mock(() => {}),
  error: mock(() => {}),
  ExitCode: { Success: 0, Failure: 1 },
}));

mock.module('@actions/github', () => ({
  context: {
    payload: {
      pull_request: {
        number: 42,
        labels: [{ name: 'optimize-skills' }],
        head: { repo: { full_name: 'test-owner/test-repo' } },
        base: { repo: { full_name: 'test-owner/test-repo' } },
      },
    },
    repo: { owner: 'test-owner', repo: 'test-repo' },
  },
  getOctokit: () => ({
    rest: {
      issues: {
        listComments: mock(() => Promise.resolve({ data: [] })),
        createComment: mock(() => Promise.resolve()),
        updateComment: mock(() => Promise.resolve()),
      },
    },
  }),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeMockSpawn(stdout: string, stderr: string, exitCode: number) {
  return mock((..._args: unknown[]) => ({
    stdout: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(stdout));
        controller.close();
      },
    }),
    stderr: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(stderr));
        controller.close();
      },
    }),
    exited: Promise.resolve(exitCode),
  }));
}

// ---------------------------------------------------------------------------
// 1. runOptimize
// ---------------------------------------------------------------------------

const { runOptimize } = await import('./optimize.ts');

describe('runOptimize', () => {
  let originalSpawn: typeof Bun.spawn;

  beforeEach(() => {
    originalSpawn = Bun.spawn;
  });

  afterEach(() => {
    // @ts-expect-error restoring original
    Bun.spawn = originalSpawn;
  });

  test('returns afterScore from successful optimize', async () => {
    const jsonOutput = JSON.stringify({
      contentJudge: { normalizedScore: 0.82, evaluation: 'Improved.' },
    });

    // @ts-expect-error mock assignment
    Bun.spawn = makeMockSpawn(jsonOutput, '', 0);

    const result = await runOptimize('skills/test/SKILL.md');
    expect(result.skillPath).toBe('skills/test/SKILL.md');
    expect(result.afterScore).toBe(82);
    expect(result.error).toBeUndefined();
  });

  test('returns error on CLI failure', async () => {
    // @ts-expect-error mock assignment
    Bun.spawn = makeMockSpawn('', 'tessl not found', 1);

    const result = await runOptimize('skills/test/SKILL.md');
    expect(result.afterScore).toBe(-1);
    expect(result.error).toContain('tessl not found');
  });

  test('returns error when output has no JSON', async () => {
    // @ts-expect-error mock assignment
    Bun.spawn = makeMockSpawn('plain text only', '', 0);

    const result = await runOptimize('skills/test/SKILL.md');
    expect(result.afterScore).toBe(-1);
    expect(result.error).toContain('parse');
  });

  test('passes correct flags to tessl CLI', async () => {
    const spawnMock = makeMockSpawn(
      JSON.stringify({ contentJudge: { normalizedScore: 0.7 } }),
      '',
      0,
    );
    // @ts-expect-error mock assignment
    Bun.spawn = spawnMock;

    await runOptimize('skills/foo/SKILL.md');

    const args = (spawnMock.mock.calls[0] as unknown[])[0] as string[];
    expect(args).toContain('--optimize');
    expect(args).toContain('--yes');
    expect(args).toContain('--json');
    expect(args).toContain('--max-iterations');
    expect(args).toContain('3');
    expect(args).toContain('--threshold');
    expect(args).toContain('70');
    expect(args).toContain('skills/foo');
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd /Users/Tessl-Leo/skill-optimize && bun test src/optimize.test.ts`
Expected: FAIL — cannot resolve `./optimize.ts`

- [ ] **Step 3: Implement optimize.ts**

Create `src/optimize.ts`:

```typescript
import { dirname } from 'node:path';
import { extractJson } from './skill-review.ts';

export interface OptimizeResult {
  skillPath: string;
  afterScore: number;
  error?: string;
}

export async function runOptimize(skillFilePath: string): Promise<OptimizeResult> {
  const skillDir = dirname(skillFilePath);

  const proc = Bun.spawn(
    [
      'tessl', 'skill', 'review',
      '--optimize', '--yes', '--json',
      '--max-iterations', '3',
      '--threshold', '70',
      skillDir,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  );

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    return {
      skillPath: skillFilePath,
      afterScore: -1,
      error: stderr || `Process exited with code ${exitCode}`,
    };
  }

  const jsonStr = extractJson(stdout);
  if (!jsonStr) {
    return {
      skillPath: skillFilePath,
      afterScore: -1,
      error: 'Could not parse optimize output',
    };
  }

  let parsed: { contentJudge?: { normalizedScore?: number } };
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    return {
      skillPath: skillFilePath,
      afterScore: -1,
      error: 'Invalid JSON in optimize output',
    };
  }

  const normalizedScore = parsed.contentJudge?.normalizedScore ?? 0;
  const afterScore = Math.round(normalizedScore * 100);

  return { skillPath: skillFilePath, afterScore };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd /Users/Tessl-Leo/skill-optimize && bun test src/optimize.test.ts`
Expected: All 4 tests PASS

- [ ] **Step 5: Commit**

```bash
cd /Users/Tessl-Leo/skill-optimize && git add src/optimize.ts src/optimize.test.ts
git commit -m "feat: add optimize runner with tessl skill review --optimize"
```

---

### Task 2: Git operations — fork detection, commit+push, diff capture (TDD)

**Files:**
- Create: `src/optimize-push.ts`
- Modify: `src/optimize.test.ts`

- [ ] **Step 1: Write the failing tests for optimize-push**

Append to `src/optimize.test.ts`:

```typescript
// ---------------------------------------------------------------------------
// 2. optimize-push: isForkPR, getModifiedSkillFiles, commitAndPush, captureDiffs
// ---------------------------------------------------------------------------

const { isForkPR, getModifiedSkillFiles, commitAndPush, captureDiffs } = await import(
  './optimize-push.ts'
);

describe('isForkPR', () => {
  test('returns false when head and base repo match', () => {
    // Mock context has matching repos (set up at top of file)
    expect(isForkPR()).toBe(false);
  });
});

describe('getModifiedSkillFiles', () => {
  let originalSpawn: typeof Bun.spawn;

  beforeEach(() => {
    originalSpawn = Bun.spawn;
  });

  afterEach(() => {
    // @ts-expect-error restoring original
    Bun.spawn = originalSpawn;
  });

  test('returns only files that appear in git diff output', async () => {
    // @ts-expect-error mock assignment
    Bun.spawn = makeMockSpawn('skills/changed/SKILL.md\n', '', 0);

    const result = await getModifiedSkillFiles([
      'skills/changed/SKILL.md',
      'skills/unchanged/SKILL.md',
    ]);
    expect(result).toEqual(['skills/changed/SKILL.md']);
  });

  test('returns empty array when no files modified', async () => {
    // @ts-expect-error mock assignment
    Bun.spawn = makeMockSpawn('', '', 0);

    const result = await getModifiedSkillFiles(['skills/a/SKILL.md']);
    expect(result).toEqual([]);
  });
});

describe('commitAndPush', () => {
  let originalSpawn: typeof Bun.spawn;
  let spawnCalls: string[][];

  beforeEach(() => {
    originalSpawn = Bun.spawn;
    spawnCalls = [];
  });

  afterEach(() => {
    // @ts-expect-error restoring original
    Bun.spawn = originalSpawn;
  });

  test('returns commitHash on success', async () => {
    // Mock spawn to succeed for all git commands and return a hash for rev-parse
    const mockSpawn = mock((...args: unknown[]) => {
      const cmd = args[0] as string[];
      spawnCalls.push(cmd);

      // git rev-parse HEAD returns the commit hash
      const isRevParse = cmd.includes('rev-parse');
      const stdout = isRevParse ? 'abc1234\n' : '';

      return {
        stdout: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(stdout));
            controller.close();
          },
        }),
        stderr: new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
        exited: Promise.resolve(0),
      };
    });

    // @ts-expect-error mock assignment
    Bun.spawn = mockSpawn;

    const result = await commitAndPush(['skills/a/SKILL.md']);
    expect(result.success).toBe(true);
    expect(result.commitHash).toBe('abc1234');

    // Verify git config, add, commit, push were called
    const cmdStrings = spawnCalls.map((c) => c.join(' '));
    expect(cmdStrings.some((c) => c.includes('config user.name'))).toBe(true);
    expect(cmdStrings.some((c) => c.includes('git add'))).toBe(true);
    expect(cmdStrings.some((c) => c.includes('git commit'))).toBe(true);
    expect(cmdStrings.some((c) => c.includes('git push'))).toBe(true);
  });

  test('returns success false when push fails', async () => {
    const mockSpawn = mock((...args: unknown[]) => {
      const cmd = args[0] as string[];
      const isPush = cmd.includes('push');

      return {
        stdout: new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
        stderr: new ReadableStream({
          start(controller) {
            if (isPush) {
              controller.enqueue(new TextEncoder().encode('permission denied'));
            }
            controller.close();
          },
        }),
        exited: Promise.resolve(isPush ? 1 : 0),
      };
    });

    // @ts-expect-error mock assignment
    Bun.spawn = mockSpawn;

    const result = await commitAndPush(['skills/a/SKILL.md']);
    expect(result.success).toBe(false);
  });
});

describe('captureDiffs', () => {
  let originalSpawn: typeof Bun.spawn;

  beforeEach(() => {
    originalSpawn = Bun.spawn;
  });

  afterEach(() => {
    // @ts-expect-error restoring original
    Bun.spawn = originalSpawn;
  });

  test('returns diffs for each file', async () => {
    const diffOutput = '--- a/skills/a/SKILL.md\n+++ b/skills/a/SKILL.md\n@@ -1 +1 @@\n-old\n+new\n';

    // @ts-expect-error mock assignment
    Bun.spawn = makeMockSpawn(diffOutput, '', 0);

    const result = await captureDiffs(['skills/a/SKILL.md']);
    expect(result).toHaveLength(1);
    expect(result[0].path).toBe('skills/a/SKILL.md');
    expect(result[0].diff).toContain('-old');
    expect(result[0].diff).toContain('+new');
  });

  test('returns empty array for empty input', async () => {
    const result = await captureDiffs([]);
    expect(result).toEqual([]);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd /Users/Tessl-Leo/skill-optimize && bun test src/optimize.test.ts`
Expected: FAIL — cannot resolve `./optimize-push.ts`

- [ ] **Step 3: Implement optimize-push.ts**

Create `src/optimize-push.ts`:

```typescript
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
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd /Users/Tessl-Leo/skill-optimize && bun test src/optimize.test.ts`
Expected: All optimize-push tests PASS

- [ ] **Step 5: Commit**

```bash
cd /Users/Tessl-Leo/skill-optimize && git add src/optimize-push.ts src/optimize.test.ts
git commit -m "feat: add git operations for optimize push and fork fallback"
```

---

### Task 3: Optimize comment formatting (TDD)

**Files:**
- Create: `src/optimize-comment.ts`
- Modify: `src/optimize.test.ts`

- [ ] **Step 1: Write the failing tests for optimize-comment**

Append to `src/optimize.test.ts`:

```typescript
// ---------------------------------------------------------------------------
// 3. optimize-comment: formatOptimizeComment
// ---------------------------------------------------------------------------

const { formatOptimizeComment } = await import('./optimize-comment.ts');

import type { OptimizeSummary } from './optimize-comment.ts';

describe('formatOptimizeComment', () => {
  test('includes optimize marker', () => {
    const summaries: OptimizeSummary[] = [
      {
        skillPath: 'skills/a/SKILL.md',
        beforeScore: 55,
        afterScore: 78,
        delta: 23,
        improved: true,
      },
    ];
    const body = formatOptimizeComment(summaries, { commitHash: 'abc1234' });
    expect(body).toContain('<!-- tessl-skill-optimize -->');
  });

  test('shows before/after/delta table for committed changes', () => {
    const summaries: OptimizeSummary[] = [
      {
        skillPath: 'skills/a/SKILL.md',
        beforeScore: 55,
        afterScore: 78,
        delta: 23,
        improved: true,
      },
    ];
    const body = formatOptimizeComment(summaries, { commitHash: 'abc1234' });
    expect(body).toContain('55%');
    expect(body).toContain('78%');
    expect(body).toContain('+23%');
    expect(body).toContain('abc1234');
    expect(body).toContain('pushed');
  });

  test('shows diff blocks for fork PR fallback', () => {
    const summaries: OptimizeSummary[] = [
      {
        skillPath: 'skills/a/SKILL.md',
        beforeScore: 40,
        afterScore: 65,
        delta: 25,
        improved: true,
      },
    ];
    const diffs = [
      { path: 'skills/a/SKILL.md', diff: '--- a/SKILL.md\n+++ b/SKILL.md\n-old\n+new' },
    ];
    const body = formatOptimizeComment(summaries, { diffs });
    expect(body).toContain('Could not push');
    expect(body).toContain('-old');
    expect(body).toContain('+new');
    expect(body).toContain('```diff');
  });

  test('shows "already optimal" when nothing improved', () => {
    const summaries: OptimizeSummary[] = [
      {
        skillPath: 'skills/a/SKILL.md',
        beforeScore: 80,
        afterScore: 80,
        delta: 0,
        improved: false,
      },
    ];
    const body = formatOptimizeComment(summaries, {});
    expect(body).toContain('already');
  });

  test('shows error for failed optimization', () => {
    const summaries: OptimizeSummary[] = [
      {
        skillPath: 'skills/a/SKILL.md',
        beforeScore: 50,
        afterScore: -1,
        delta: 0,
        improved: false,
        error: 'CLI crashed',
      },
    ];
    const body = formatOptimizeComment(summaries, {});
    expect(body).toContain('CLI crashed');
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd /Users/Tessl-Leo/skill-optimize && bun test src/optimize.test.ts`
Expected: FAIL — cannot resolve `./optimize-comment.ts`

- [ ] **Step 3: Implement optimize-comment.ts**

Create `src/optimize-comment.ts`:

```typescript
import * as github from '@actions/github';
import type { FileDiff } from './optimize-push.ts';

const OPTIMIZE_COMMENT_MARKER = '<!-- tessl-skill-optimize -->';

export interface OptimizeSummary {
  skillPath: string;
  beforeScore: number;
  afterScore: number;
  delta: number;
  improved: boolean;
  error?: string;
}

interface CommentOptions {
  commitHash?: string;
  diffs?: FileDiff[];
}

function escapeForCodeFence(text: string): string {
  return text.replace(/```/g, '` ` `');
}

export function formatOptimizeComment(
  summaries: OptimizeSummary[],
  options: CommentOptions,
): string {
  const parts: string[] = [OPTIMIZE_COMMENT_MARKER, '## Tessl Skill Optimize\n'];

  const improved = summaries.filter((s) => s.improved);
  const unchanged = summaries.filter((s) => !s.improved && !s.error);
  const errored = summaries.filter((s) => s.error);

  if (improved.length > 0) {
    if (options.commitHash) {
      parts.push(`Optimized ${improved.length} skill(s) and pushed changes to this branch.\n`);
    } else if (options.diffs && options.diffs.length > 0) {
      parts.push(
        'Could not push to this branch (fork PR or insufficient permissions). Suggested changes below.\n',
      );
    }

    parts.push('| Skill | Before | After | Delta |');
    parts.push('|-------|--------|-------|-------|');
    for (const s of improved) {
      parts.push(
        `| \`${s.skillPath}\` | ${s.beforeScore}% | ${s.afterScore}% | +${s.delta}% |`,
      );
    }
    parts.push('');

    if (options.commitHash) {
      parts.push(`Commit: \`${options.commitHash}\``);
    }

    if (options.diffs && options.diffs.length > 0) {
      for (const d of options.diffs) {
        parts.push(`\n### \`${d.path}\`\n`);
        parts.push(`<details>\n<summary>Suggested changes</summary>\n`);
        parts.push(`\n\`\`\`diff\n${escapeForCodeFence(d.diff)}\n\`\`\`\n`);
        parts.push('</details>');
      }
    }
  }

  if (unchanged.length > 0) {
    parts.push(
      `\n${unchanged.length} skill(s) already meet the quality bar — no changes needed.`,
    );
  }

  if (errored.length > 0) {
    parts.push('');
    for (const s of errored) {
      parts.push(`> **${s.skillPath}** — optimization failed: ${s.error}`);
    }
  }

  return parts.join('\n');
}

export async function postOrUpdateOptimizeComment(
  summaries: OptimizeSummary[],
  options: CommentOptions,
): Promise<void> {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error('GITHUB_TOKEN is required to post optimize comments');
  }

  const context = github.context;
  if (!context.payload.pull_request) {
    throw new Error('No pull request context found');
  }

  const octokit = github.getOctokit(token);
  const prNumber = context.payload.pull_request.number;
  const body = formatOptimizeComment(summaries, options);

  let existing: { id: number; body?: string | null } | undefined;
  let commentPage = 1;

  while (!existing) {
    const { data: comments } = await octokit.rest.issues.listComments({
      owner: context.repo.owner,
      repo: context.repo.repo,
      issue_number: prNumber,
      per_page: 100,
      page: commentPage,
    });

    existing = comments.find((c) => c.body?.includes(OPTIMIZE_COMMENT_MARKER));
    if (comments.length < 100) break;
    commentPage++;
  }

  if (existing) {
    await octokit.rest.issues.updateComment({
      owner: context.repo.owner,
      repo: context.repo.repo,
      comment_id: existing.id,
      body,
    });
    console.log(`Updated existing optimize comment (id: ${existing.id})`);
  } else {
    await octokit.rest.issues.createComment({
      owner: context.repo.owner,
      repo: context.repo.repo,
      issue_number: prNumber,
      body,
    });
    console.log('Posted new optimize comment');
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd /Users/Tessl-Leo/skill-optimize && bun test src/optimize.test.ts`
Expected: All optimize-comment tests PASS

- [ ] **Step 5: Commit**

```bash
cd /Users/Tessl-Leo/skill-optimize && git add src/optimize-comment.ts src/optimize.test.ts
git commit -m "feat: add optimize comment formatting with fork fallback"
```

---

### Task 4: Wire optimize into main.ts

**Files:**
- Modify: `src/main.ts:1-86`

- [ ] **Step 1: Replace src/main.ts with optimize orchestration**

```typescript
import * as core from '@actions/core';
import * as github from '@actions/github';
import { getChangedSkillFiles } from './changed-files.ts';
import { postOrUpdateComment } from './comment.ts';
import { runOptimize } from './optimize.ts';
import type { OptimizeSummary } from './optimize-comment.ts';
import { postOrUpdateOptimizeComment } from './optimize-comment.ts';
import {
  captureDiffs,
  commitAndPush,
  getModifiedSkillFiles,
  isForkPR,
} from './optimize-push.ts';
import type { SkillReviewResult } from './skill-review.ts';
import { runSkillReview } from './skill-review.ts';

const CONCURRENCY_LIMIT = 5;

async function main(): Promise<void> {
  const rootPath = process.env.INPUT_PATH || '.';
  const shouldComment = process.env.INPUT_COMMENT !== 'false';
  const threshold = parseThreshold(process.env.INPUT_FAIL_THRESHOLD);
  const optimizeLabel = process.env.INPUT_OPTIMIZE_LABEL || 'optimize-skills';

  // 1. Detect changed SKILL.md files
  const changedFiles = await getChangedSkillFiles(rootPath);

  if (changedFiles.length === 0) {
    console.log('No SKILL.md files changed in this PR. Nothing to review.');
    return;
  }

  console.log(
    `Found ${changedFiles.length} changed SKILL.md file(s): ${changedFiles.join(', ')}`,
  );

  // 2. Run reviews with concurrency limit
  const results: SkillReviewResult[] = [];
  for (let i = 0; i < changedFiles.length; i += CONCURRENCY_LIMIT) {
    const batch = changedFiles.slice(i, i + CONCURRENCY_LIMIT);
    const batchResults = await Promise.all(
      batch.map(async (filePath) => {
        console.log(`Reviewing ${filePath}...`);
        const result = await runSkillReview(filePath, threshold);
        const status = result.error
          ? 'ERROR'
          : result.passed
            ? 'PASSED'
            : 'FAILED';
        console.log(`  ${filePath}: ${status} (score: ${result.score})`);
        return result;
      }),
    );
    results.push(...batchResults);
  }

  // 3. Post review PR comment
  if (shouldComment) {
    try {
      await postOrUpdateComment(results, threshold);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      core.warning(`Could not post PR comment (expected for fork PRs): ${msg}`);
    }
  }

  // 4. Check review threshold
  if (threshold > 0) {
    const failed = results.filter((r) => !r.passed);
    if (failed.length > 0) {
      const summary = failed
        .map((r) => `  ${r.skillPath}: ${r.score >= 0 ? `${r.score}%` : 'error'}`)
        .join('\n');
      core.setFailed(
        `${failed.length} skill(s) below threshold of ${threshold}%:\n${summary}`,
      );
    }
  }

  console.log('Skill review completed successfully.');

  // 5. Check for optimize label
  const labels: Array<{ name: string }> =
    github.context.payload.pull_request?.labels ?? [];
  const shouldOptimize =
    optimizeLabel !== '' && labels.some((l) => l.name === optimizeLabel);

  if (!shouldOptimize) return;

  console.log(`Label "${optimizeLabel}" detected — running optimization...`);

  // 6. Run optimize on each changed skill
  const summaries: OptimizeSummary[] = [];
  for (const filePath of changedFiles) {
    const reviewResult = results.find((r) => r.skillPath === filePath);
    const beforeScore = reviewResult?.score ?? -1;

    console.log(`Optimizing ${filePath}...`);
    const optimizeResult = await runOptimize(filePath);
    const afterScore = optimizeResult.afterScore;
    const delta = afterScore >= 0 && beforeScore >= 0 ? afterScore - beforeScore : 0;

    summaries.push({
      skillPath: filePath,
      beforeScore,
      afterScore,
      delta,
      improved: delta > 0,
      error: optimizeResult.error,
    });

    const status = optimizeResult.error
      ? `ERROR: ${optimizeResult.error}`
      : `${beforeScore}% -> ${afterScore}%`;
    console.log(`  ${filePath}: ${status}`);
  }

  // 7. Detect which files were actually modified
  const modifiedFiles = await getModifiedSkillFiles(changedFiles);

  if (modifiedFiles.length === 0) {
    console.log('No files changed after optimization — skills already meet quality bar.');
    if (shouldComment) {
      try {
        await postOrUpdateOptimizeComment(summaries, {});
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        core.warning(`Could not post optimize comment: ${msg}`);
      }
    }
    return;
  }

  console.log(`${modifiedFiles.length} file(s) modified: ${modifiedFiles.join(', ')}`);

  // 8. Capture diffs before any commit (needed for fork fallback)
  const diffs = await captureDiffs(modifiedFiles);

  // 9. Try commit+push (skip for fork PRs)
  let commitHash: string | undefined;

  if (!isForkPR()) {
    console.log('Attempting to commit and push optimized files...');
    const pushResult = await commitAndPush(modifiedFiles);
    if (pushResult.success) {
      commitHash = pushResult.commitHash;
      console.log(`Pushed commit ${commitHash}`);
    } else {
      console.log('Push failed — falling back to diff comment.');
    }
  } else {
    console.log('Fork PR detected — posting diff suggestions instead of pushing.');
  }

  // 10. Post optimize comment
  if (shouldComment) {
    try {
      if (commitHash) {
        await postOrUpdateOptimizeComment(summaries, { commitHash });
      } else {
        await postOrUpdateOptimizeComment(summaries, { diffs });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      core.warning(`Could not post optimize comment: ${msg}`);
    }
  }

  console.log('Optimization phase completed.');
}

export function parseThreshold(value: string | undefined): number {
  const num = Number(value ?? '0');
  if (Number.isNaN(num) || num < 0 || num > 100) {
    throw new Error(
      `Invalid fail-threshold: ${value}. Must be a number between 0 and 100.`,
    );
  }
  return num;
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    core.setFailed(error instanceof Error ? error.message : String(error));
  });
}
```

- [ ] **Step 2: Verify types compile**

Run: `cd /Users/Tessl-Leo/skill-optimize && bun run lint`
Expected: No type errors

- [ ] **Step 3: Run all tests to check for regressions**

Run: `cd /Users/Tessl-Leo/skill-optimize && bun test`
Expected: All tests pass in both `main.test.ts` and `optimize.test.ts`

- [ ] **Step 4: Commit**

```bash
cd /Users/Tessl-Leo/skill-optimize && git add src/main.ts
git commit -m "feat: wire optimize phase into main orchestration"
```

---

### Task 5: Update action.yml

**Files:**
- Modify: `action.yml:1-31`

- [ ] **Step 1: Replace action.yml**

```yaml
name: 'Tessl Skill Review'
description: 'Review SKILL.md files in a PR and optionally optimize them when a label is present'
branding:
  icon: check-circle
  color: purple
inputs:
  path:
    description: 'Root path to search for SKILL.md files'
    default: '.'
  comment:
    description: 'Whether to post results as a PR comment'
    default: 'true'
  fail-threshold:
    description: 'Minimum average score (0-100) to pass the check. Set to 0 to never fail.'
    default: '0'
  optimize-label:
    description: 'PR label that triggers optimization. Set empty to disable.'
    default: 'optimize-skills'
runs:
  using: 'composite'
  steps:
    - uses: tesslio/setup-tessl@v1
    - uses: oven-sh/setup-bun@v2
    - run: bun install --production --frozen-lockfile
      shell: bash
      working-directory: ${{ github.action_path }}
    - run: bun ${{ github.action_path }}/src/main.ts
      shell: bash
      env:
        INPUT_PATH: ${{ inputs.path }}
        INPUT_COMMENT: ${{ inputs.comment }}
        INPUT_FAIL_THRESHOLD: ${{ inputs.fail-threshold }}
        INPUT_OPTIMIZE_LABEL: ${{ inputs.optimize-label }}
        GITHUB_TOKEN: ${{ github.token }}
```

- [ ] **Step 2: Commit**

```bash
cd /Users/Tessl-Leo/skill-optimize && git add action.yml
git commit -m "feat: add optimize-label input to action.yml"
```

---

### Task 6: Update README

**Files:**
- Modify: `README.md`

- [ ] **Step 1: Read the current README**

Run: `cd /Users/Tessl-Leo/skill-optimize && cat README.md`

- [ ] **Step 2: Add optimize documentation**

After the existing usage section, add a new section:

```markdown
## Optimization

When a PR has the `optimize-skills` label, the action will:

1. Run `tessl skill review --optimize --yes --json --max-iterations 3 --threshold 70` on each changed SKILL.md
2. Commit and push the improved files back to the PR branch
3. Post a summary comment with before/after scores

For fork PRs (where push is not possible), the action posts the suggested diffs as a PR comment instead.

### Setup for optimization

Your workflow needs `contents: write` permission and must check out the PR head ref:

```yaml
name: Tessl Skill Review
on:
  pull_request:
    paths: ['**/SKILL.md']

jobs:
  review:
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
      contents: write
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.head_ref }}
      - uses: tesslio/skill-review@main
```

### Inputs

| Input | Description | Default |
|-------|-------------|---------|
| `optimize-label` | PR label that triggers optimization. Set empty to disable. | `optimize-skills` |

### Disabling optimization

To disable the optimize feature entirely, set the label to empty:

```yaml
- uses: tesslio/skill-review@main
  with:
    optimize-label: ''
```
```

- [ ] **Step 3: Commit**

```bash
cd /Users/Tessl-Leo/skill-optimize && git add README.md
git commit -m "docs: add optimize feature documentation to README"
```

---

### Task 7: Final verification

- [ ] **Step 1: Run full type check**

Run: `cd /Users/Tessl-Leo/skill-optimize && bun run lint`
Expected: No errors

- [ ] **Step 2: Run full test suite**

Run: `cd /Users/Tessl-Leo/skill-optimize && bun test`
Expected: All tests pass

- [ ] **Step 3: Verify git log**

Run: `cd /Users/Tessl-Leo/skill-optimize && git log --oneline feat/skill-optimize`
Expected:
```
xxxxxxx docs: add optimize feature documentation to README
xxxxxxx feat: add optimize-label input to action.yml
xxxxxxx feat: wire optimize phase into main orchestration
xxxxxxx feat: add optimize comment formatting with fork fallback
xxxxxxx feat: add git operations for optimize push and fork fallback
xxxxxxx feat: add optimize runner with tessl skill review --optimize
xxxxxxx docs: add skill-optimize action design spec
```

- [ ] **Step 4: Push branch**

Run: `cd /Users/Tessl-Leo/skill-optimize && git push -u origin feat/skill-optimize`
