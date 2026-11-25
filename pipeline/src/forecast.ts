import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "./git.js";
import type { PlanItem } from "./plan.js";

export interface ForecastResult {
  commit: string;
  status: "clean" | "conflict";
  conflictedPaths: string[];
}

/**
 * L1 forecast (doc 06 §4): would this commit cherry-pick cleanly onto `targetTip` ALONE?
 * Uses `git merge-tree --write-tree --merge-base=<first parent> <targetTip> <commit>`, which needs
 * no working tree (needs git >= 2.38). Merge commits use their first parent as base, which is the
 * same diff `cherry-pick -m 1` applies. It is a PREDICTION of textual conflicts only: BUNDLE
 * repeats the check against the then-current tip.
 */
export function forecastCommit(repo: string, targetTip: string, commit: string): ForecastResult {
  const sha = git(repo, ["rev-parse", "--verify", `${commit}^{commit}`]);
  const parent = git(repo, ["rev-parse", "--verify", `${sha}^1`]);
  const r = spawnSync(
    "git",
    ["merge-tree", "--write-tree", "--name-only", `--merge-base=${parent}`, targetTip, sha],
    { cwd: repo, encoding: "utf8" },
  );
  if (r.status === 0) return { commit: sha, status: "clean", conflictedPaths: [] };
  if (r.status !== 1) throw new Error(`git merge-tree failed: ${(r.stderr || "").trim()}`);
  // stdout: <tree oid>\n<conflicted file names...>\n\n<informational messages>
  const [, ...rest] = r.stdout.split("\n");
  const paths: string[] = [];
  for (const line of rest) {
    if (line === "") break;
    paths.push(line);
  }
  return { commit: sha, status: "conflict", conflictedPaths: [...new Set(paths)].sort() };
}

export interface SequenceResult {
  status: "clean" | "conflict";
  /** First commit in the sequence that fails to apply (what BUNDLE would hit). */
  failedCommit?: string;
  failedIndex?: number;
  conflictedPaths: string[];
  /** Greedy suggestion: commits to deselect so the rest applies cleanly, in order. */
  suggestedDeselect: string[];
}

function withWorktree<T>(repo: string, tip: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "rg-l2-"));
  git(repo, ["worktree", "add", "--detach", "-q", dir, tip]);
  try {
    return fn(dir);
  } finally {
    git(repo, ["worktree", "remove", "--force", dir], { allowFail: true });
    rmSync(dir, { recursive: true, force: true });
    git(repo, ["worktree", "prune"], { allowFail: true });
  }
}

/** Applies one commit exactly as BUNDLE would; on failure aborts and returns the conflicted paths. */
function tryApply(dir: string, item: PlanItem): { ok: true } | { ok: false; paths: string[] } {
  try {
    git(dir, ["cherry-pick", ...(item.isMerge ? ["-m", "1"] : []), item.sourceCommit]);
    return { ok: true };
  } catch {
    const paths = git(dir, ["diff", "--name-only", "--diff-filter=U"], { allowFail: true })
      .split("\n")
      .filter(Boolean)
      .sort();
    git(dir, ["cherry-pick", "--abort"], { allowFail: true });
    return { ok: false, paths };
  }
}

/**
 * L2 forecast (doc 06 §4): does the SELECTED SEQUENCE apply cleanly, in order? Two commits can each
 * apply alone (L1 clean) and still conflict together. Runs in a throwaway worktree on a detached
 * HEAD: the repo's branches and working tree are untouched, and nothing is pushed. A prediction of
 * TEXTUAL conflicts only; BUNDLE repeats the check against the then-current tip.
 */
export function forecastSequence(repo: string, targetTip: string, plan: PlanItem[]): SequenceResult {
  const first = withWorktree(repo, targetTip, (dir) => {
    for (const [i, item] of plan.entries()) {
      const r = tryApply(dir, item);
      if (!r.ok) return { failedCommit: item.sourceCommit, failedIndex: i, paths: r.paths };
    }
    return null;
  });
  if (!first) return { status: "clean", conflictedPaths: [], suggestedDeselect: [] };

  const suggestedDeselect = withWorktree(repo, targetTip, (dir) =>
    plan.filter((item) => !tryApply(dir, item).ok).map((i) => i.sourceCommit),
  );
  return {
    status: "conflict",
    failedCommit: first.failedCommit,
    failedIndex: first.failedIndex,
    conflictedPaths: first.paths,
    suggestedDeselect,
  };
}

/** Result artifact shape, cached by (targetTip, commit) in the hub (doc 06 §4). */
export function forecastAll(repo: string, targetTip: string, commits: string[]) {
  const tip = git(repo, ["rev-parse", "--verify", `${targetTip}^{commit}`]);
  return { targetTip: tip, results: commits.map((c) => forecastCommit(repo, tip, c)) };
}
