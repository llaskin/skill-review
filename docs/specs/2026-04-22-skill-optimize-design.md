# Skill Optimize Action — Design Spec

## Goal

Modify the `tesslio/skill-review` GitHub Action to optionally run `tessl skill review --optimize` on changed SKILL.md files when a PR carries a specific label, then commit the improved files back to the PR branch (or post diffs as suggestions for fork PRs).

## Behavior

### Always (every PR with changed SKILL.md files)

1. Detect changed SKILL.md files via GitHub API (existing logic)
2. Run `tessl skill review --json <dir>` on each (existing logic)
3. Post review scores as a PR comment (existing logic)
4. Check review threshold, fail if below (existing logic)

### When `optimize-skills` label is present

5. For each changed SKILL.md, run:
   ```
   tessl skill review --optimize --yes --json --max-iterations 3 --threshold 70 <dir>
   ```
6. Capture before-score (from step 2) and after-score (from optimize output)
7. Detect which files were actually modified: `git diff --name-only`
8. If files changed:
   - **Try auto-commit and push:**
     - Configure git: `github-actions[bot]` as author
     - `git add` only the modified SKILL.md files
     - Commit with message: `chore: optimize SKILL.md files via tessl review`
     - Push to the PR's head branch
   - **If push fails (fork PR), fall back:**
     - Capture the full diff for each modified file
     - Post a PR comment with the diffs formatted as GitHub code suggestion blocks
9. Post an optimization summary comment with before/after scores

### Label detection

- Read labels from `github.context.payload.pull_request.labels`
- Compare against the configurable label name (default: `optimize-skills`)
- Label name is configurable via the `optimize-label` action input

### Fork PR detection

- Compare `pull_request.head.repo.full_name` with `pull_request.base.repo.full_name`
- If they differ, it's a fork PR — skip auto-commit, go straight to suggestion mode
- Also catch push failures as a safety net (in case detection misses edge cases)

## Architecture

### File Map

| Action | Path | Responsibility |
|--------|------|----------------|
| Create | `src/optimize.ts` | Run `tessl skill review --optimize --yes --json`, parse before/after scores |
| Create | `src/optimize-push.ts` | Git config, add, commit, push; fork detection; diff capture |
| Create | `src/optimize-comment.ts` | Format optimization summary + fallback diff suggestions |
| Create | `src/optimize.test.ts` | Tests for all optimize modules |
| Modify | `src/main.ts` | Add optimize phase after review, gated on label |
| Modify | `action.yml` | Add `optimize-label` input |

### src/optimize.ts

Exports `runOptimize(skillFilePath: string): Promise<OptimizeResult>`

- Runs `tessl skill review --optimize --yes --json --max-iterations 3 --threshold 70 <dir>`
- Parses JSON output to extract the final score
- Returns `{ skillPath, afterScore, improved: boolean, error? }`
- `beforeScore` comes from the review phase results — the caller pairs them

```typescript
interface OptimizeResult {
  skillPath: string;
  afterScore: number;
  improved: boolean;
  error?: string;
}

// In main.ts, the caller pairs review + optimize results:
interface OptimizeSummary {
  skillPath: string;
  beforeScore: number;  // from review phase
  afterScore: number;   // from optimize phase
  delta: number;
  improved: boolean;
  error?: string;
}
```

### src/optimize-push.ts

Exports:
- `isForkPR(): boolean` — checks payload for fork
- `commitAndPush(files: string[]): Promise<boolean>` — returns true if push succeeded
- `captureDiffs(files: string[]): Promise<FileDiff[]>` — returns per-file diffs for fallback

Git operations:
```bash
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git add <specific SKILL.md files>
git commit -m "chore: optimize SKILL.md files via tessl review"
git push
```

The push targets the PR's head ref. `actions/checkout@v4` must be configured with `ref: ${{ github.head_ref }}` by the consumer workflow for this to work. This will be documented in the README.

```typescript
interface FileDiff {
  path: string;
  diff: string;
}
```

### src/optimize-comment.ts

Exports:
- `formatOptimizeComment(results, diffs?): string` — builds the comment body
- `postOrUpdateOptimizeComment(results, diffs?): Promise<void>` — idempotent post

Uses marker `<!-- tessl-skill-optimize -->` (separate from review comment).

Comment format when auto-committed:
```
## Tessl Skill Optimize

Optimized N skill(s) and pushed changes to this branch.

| Skill | Before | After | Delta |
|-------|--------|-------|-------|
| path/SKILL.md | 55% | 78% | +23% |

Commit: abc1234
```

Comment format when falling back to suggestions (fork PR):
```
## Tessl Skill Optimize

Could not push to this branch (fork PR). Suggested changes below.

### path/SKILL.md (55% -> 78%)

<suggestion>
...diff content...
</suggestion>
```

### src/main.ts changes

After the review phase (step 4 in existing code), add:

```typescript
// Check for optimize label
const optimizeLabel = process.env.INPUT_OPTIMIZE_LABEL || 'optimize-skills';
const labels: Array<{ name: string }> = context.payload.pull_request?.labels ?? [];
const shouldOptimize = labels.some((l) => l.name === optimizeLabel);

if (shouldOptimize) {
  // Run optimize on each changed skill
  // Try commit+push, fall back to suggestion comment
}
```

### action.yml changes

Add one new input:

```yaml
optimize-label:
  description: 'PR label that triggers optimization (set empty to disable)'
  default: 'optimize-skills'
```

No new env vars needed — the optimize runs `tessl skill review` which requires no auth beyond what's already available.

## Consumer Workflow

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
      contents: write          # needed for optimize push
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.head_ref }}  # needed for optimize push
      - uses: tesslio/skill-review@main
```

The `ref: ${{ github.head_ref }}` is critical — without it, `actions/checkout` checks out the merge commit (detached HEAD), and `git push` won't know where to push.

## Hardcoded Values

| Setting | Value | Rationale |
|---------|-------|-----------|
| `--max-iterations` | 3 | Good balance of quality vs CI time |
| `--threshold` | 70 | Reasonable quality bar |
| Commit author | `github-actions[bot]` | Standard GitHub Actions bot identity |
| Commit message | `chore: optimize SKILL.md files via tessl review` | Clear, conventional |

## Edge Cases

- **No files changed after optimize:** Skip commit, post comment noting "already optimal"
- **Partial optimization:** Some skills improve, some don't — only commit the changed ones
- **Optimize CLI fails:** Log warning, include error in comment, don't fail the action (review still passed)
- **Push fails on non-fork PR:** Treat same as fork — fall back to suggestion comment, log warning
- **Label removed mid-run:** Doesn't matter — label was checked at start
- **Multiple runs:** Comment is idempotent (marker-based update), commits stack normally
