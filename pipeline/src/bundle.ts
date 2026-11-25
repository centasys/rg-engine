import { git, GitError } from "./git.js";
import type { PlanItem } from "./plan.js";

export class ConflictError extends Error {
  constructor(
    public readonly sourceCommit: string,
    public readonly paths: string[],
  ) {
    super(`cherry-pick of ${sourceCommit} conflicts`);
  }
}

export interface BundleResult {
  /** source commit -> release commit, in application order (review C2). */
  map: Array<{ source: string; release: string }>;
  headCommit: string;
}

/**
 * Review C9: the release branch is created from the base and is NOT pushed to or modified here.
 * All work happens on a separate work branch that the release PR is opened from.
 * `branchExists` determines whether the release branch is created from `baseRef`.
 */
export function bundle(
  repo: string,
  opts: { baseRef: string; releaseBranch: string; workBranch: string; plan: PlanItem[] },
): BundleResult {
  const exists = git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${opts.releaseBranch}`], {
    allowFail: true,
  });
  if (!exists) git(repo, ["branch", opts.releaseBranch, opts.baseRef]);
  git(repo, ["checkout", "-q", "-b", opts.workBranch, opts.releaseBranch]);

  const map: BundleResult["map"] = [];
  for (const item of opts.plan) {
    const args = ["cherry-pick", "-x", ...(item.isMerge ? ["-m", "1"] : []), item.sourceCommit];
    try {
      git(repo, args);
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      const paths = git(repo, ["diff", "--name-only", "--diff-filter=U"], { allowFail: true })
        .split("\n")
        .filter(Boolean);
      git(repo, ["cherry-pick", "--abort"], { allowFail: true });
      throw new ConflictError(item.sourceCommit, paths);
    }
    map.push({ source: item.sourceCommit, release: git(repo, ["rev-parse", "HEAD"]) });
  }
  return { map, headCommit: git(repo, ["rev-parse", "HEAD"]) };
}

/**
 * Review C2: rollback reverts the RELEASE-branch copies (looked up in the recorded map),
 * in reverse order. Reverting the source hashes would hit the wrong commits.
 */
export function rollback(
  repo: string,
  /** `releaseBranch` may be a branch name or a commit SHA to start from. */
  opts: { releaseBranch: string; workBranch: string; map: BundleResult["map"] },
): { headCommit: string; reverts: Array<{ release: string; revert: string }> } {
  git(repo, ["checkout", "-q", "-b", opts.workBranch, opts.releaseBranch]);
  const reverts: Array<{ release: string; revert: string }> = [];
  for (const { release } of [...opts.map].reverse()) {
    try {
      git(repo, ["revert", "--no-edit", release]);
    } catch {
      git(repo, ["revert", "--abort"], { allowFail: true });
      throw new RollbackConflictError(release);
    }
    reverts.push({ release, revert: git(repo, ["rev-parse", "HEAD"]) });
  }
  return { headCommit: git(repo, ["rev-parse", "HEAD"]), reverts };
}

export class RollbackConflictError extends Error {
  constructor(public readonly releaseCommit: string) {
    super(`revert of ${releaseCommit} conflicts (later changes touch the same lines)`);
  }
}
