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
