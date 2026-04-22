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
    const mockSpawn = mock((...args: unknown[]) => {
      const cmd = args[0] as string[];
      spawnCalls.push(cmd);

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

  test('shows "already" when nothing improved', () => {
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
