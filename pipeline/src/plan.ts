import { git } from "./git.js";

export interface PlanItem {
  sourceCommit: string;
  /** Review C3: merge commits need `-m 1`. */
  isMerge: boolean;
}

export class PlanError extends Error {}

/**
 * Builds the cherry-pick sequence for the selected commits.
 * Review C4: order by commit topology (`rev-list --topo-order --reverse`), never by PR close time.
 * Only commits reachable from the source tip and not already in the target are eligible.
 */
export function buildPlan(
  repo: string,
  sourceTip: string,
  targetTip: string,
  selected: string[],
): PlanItem[] {
  const wanted = new Set(selected.map((s) => git(repo, ["rev-parse", "--verify", `${s}^{commit}`])));
  if (wanted.size !== selected.length) throw new PlanError("duplicate commit in selection");
  const range = git(repo, ["rev-list", "--topo-order", "--reverse", sourceTip, `^${targetTip}`])
    .split("\n")
    .filter(Boolean);
  const ordered = range.filter((c) => wanted.has(c));
  if (ordered.length !== wanted.size) {
    const missing = [...wanted].filter((c) => !ordered.includes(c));
    throw new PlanError(`commit(s) not in source..target range: ${missing.join(", ")}`);
  }
  return ordered.map((sourceCommit) => ({
    sourceCommit,
    isMerge: git(repo, ["rev-list", "--parents", "-n", "1", sourceCommit]).split(" ").length > 2,
  }));
}
