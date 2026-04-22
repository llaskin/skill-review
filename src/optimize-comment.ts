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
