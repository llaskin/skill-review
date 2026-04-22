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
