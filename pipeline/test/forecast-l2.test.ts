import { afterEach, describe, expect, it } from "vitest";
import { ConflictError, bundle } from "../src/bundle.js";
import { forecastAll, forecastSequence } from "../src/forecast.js";
import { buildPlan } from "../src/plan.js";
import { createRepo, type Fixture } from "./fixture.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

/**
 * p1 and p2 both edit line 2 of a.txt starting from main: each applies cleanly ALONE (L1 clean)
 * but they conflict TOGETHER (L2). p3 is independent. dev contains all three: p1 by fast-forward,
 * p2 by an `ours` merge (so its commit is reachable without its change), p3 by a merge.
 */
function setup() {
  fx = createRepo();
  fx.write("a.txt", "l1\nl2\nl3\n");
  fx.write("c.txt", "c0\n");
  fx.commit("base");
  const pick = (branch: string, file: string, content: string) => {
    fx.git("checkout", "-q", "-b", branch, "main");
    fx.write(file, content);
    return fx.commit(branch);
  };
  const p1 = pick("p1", "a.txt", "l1\np1\nl3\n");
  const p2 = pick("p2", "a.txt", "l1\np2\nl3\n");
  const p3 = pick("p3", "c.txt", "c1\n");
  fx.git("checkout", "-q", "-b", "dev", "main");
  fx.git("merge", "-q", "p1");
  fx.git("merge", "-q", "-s", "ours", "-m", "take p2 history only", "p2");
  fx.git("merge", "-q", "--no-edit", "-m", "merge p3", "p3");
  return { p1, p2, p3 };
}

describe("L2 cumulative forecast", () => {
  it("catches a conflict that L1 cannot see", () => {
    const { p1, p2, p3 } = setup();
    const l1 = forecastAll(fx.dir, "main", [p1, p2, p3]);
    expect(l1.results.map((r) => r.status)).toEqual(["clean", "clean", "clean"]); // each alone is fine

    const plan = buildPlan(fx.dir, "dev", "main", [p1, p2, p3]);
    const l2 = forecastSequence(fx.dir, "main", plan);
    expect(l2.status).toBe("conflict");
    expect([p1, p2]).toContain(l2.failedCommit); // whichever of the two lands second
    expect(l2.conflictedPaths).toEqual(["a.txt"]);
  });

  it("agrees with a real BUNDLE on which commit fails", () => {
    const { p1, p2, p3 } = setup();
    const plan = buildPlan(fx.dir, "dev", "main", [p1, p2, p3]);
    const l2 = forecastSequence(fx.dir, "main", plan);
    try {
      bundle(fx.dir, { baseRef: "main", releaseBranch: "release/v1", workBranch: "w1", plan });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConflictError);
      expect((e as ConflictError).sourceCommit).toBe(l2.failedCommit);
      expect((e as ConflictError).paths).toEqual(l2.conflictedPaths);
    }
  });

  it("suggests the smallest greedy deselection, and the rest then applies cleanly", () => {
    const { p1, p2, p3 } = setup();
    const plan = buildPlan(fx.dir, "dev", "main", [p1, p2, p3]);
    const l2 = forecastSequence(fx.dir, "main", plan);
    expect(l2.suggestedDeselect).toEqual([l2.failedCommit]); // exactly one, the independent p3 is kept
    expect(l2.suggestedDeselect).not.toContain(p3);
    const rest = plan.filter((p) => !l2.suggestedDeselect.includes(p.sourceCommit));
    expect(forecastSequence(fx.dir, "main", rest).status).toBe("clean");
  });

  it("reports clean for a sequence without conflicts", () => {
    const { p3 } = setup();
    const plan = buildPlan(fx.dir, "dev", "main", [p3]);
    expect(forecastSequence(fx.dir, "main", plan)).toEqual({ status: "clean", conflictedPaths: [], suggestedDeselect: [] });
  });

  it("leaves the repository untouched: no branches, no worktrees, clean tree, HEAD unmoved", () => {
    const { p1, p2 } = setup();
    const branches = fx.git("branch", "--format=%(refname)");
    const head = fx.git("rev-parse", "HEAD");
    forecastSequence(fx.dir, "main", buildPlan(fx.dir, "dev", "main", [p1, p2]));
    expect(fx.git("branch", "--format=%(refname)")).toBe(branches);
    expect(fx.git("rev-parse", "HEAD")).toBe(head);
    expect(fx.git("status", "--porcelain")).toBe("");
    expect(fx.git("worktree", "list").split("\n")).toHaveLength(1);
  });
});
