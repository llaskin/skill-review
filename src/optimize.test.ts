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
