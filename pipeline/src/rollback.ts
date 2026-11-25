import { git } from "./git.js";

export class ResolveError extends Error {}

export interface RecordedItem {
  sourceCommit: string;
  releaseCommit: string;
}

/**
 * Finds the commits currently on the release branch that correspond to the manifest items
 * (review C2). A manifest records the commit the engine pushed, but the completed release PR may
 * have rewritten it:
 *  - merge commit / fast-forward: the recorded hash is an ancestor of the tip. Use it.
 *  - rebase: new hashes, but `cherry-pick -x` left "(cherry picked from commit <source>)" in the
 *    message. Find it by that trailer. Exactly one match required.
 *  - squash: several items land in ONE commit. A partial rollback is impossible, so fail.
 * Never guesses: anything ambiguous or missing is an error.
 */
export function resolveReleaseCommits(repo: string, tip: string, items: RecordedItem[]): string[] {
  const resolved = items.map((it) => {
    if (isAncestor(repo, it.releaseCommit, tip)) return it.releaseCommit;
    const found = git(repo, [
      "log",
      "--format=%H",
      "--no-merges",
      "--fixed-strings",
      `--grep=(cherry picked from commit ${it.sourceCommit})`,
      tip,
    ])
      .split("\n")
      .filter(Boolean);
    if (found.length === 1) return found[0]!;
    throw new ResolveError(
      found.length === 0
        ? `cannot find release commit for ${it.sourceCommit} on the branch (squash-merged, or not merged yet)`
        : `ambiguous: ${found.length} commits match ${it.sourceCommit}`,
    );
  });
  if (new Set(resolved).size !== resolved.length) {
    throw new ResolveError("several PRs were squashed into one commit; a partial rollback is not possible");
  }
  return resolved;
}

function isAncestor(repo: string, commit: string, tip: string): boolean {
  try {
    git(repo, ["merge-base", "--is-ancestor", commit, tip]);
    return true;
  } catch {
    return false;
  }
}
