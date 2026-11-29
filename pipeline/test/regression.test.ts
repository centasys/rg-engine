import { afterEach, describe, expect, it } from "vitest";
import { ConflictError, bundle, rollback } from "../src/bundle.js";
import { buildPlan } from "../src/plan.js";
import { createRepo, type Fixture } from "./fixture.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

/** main has a.txt,b.txt,c.txt. `dev` is the source branch holding the PRs. */
function setup() {
  fx = createRepo();
  fx.write("a.txt", "a0\n");
  fx.write("b.txt", "b0\n");
  fx.write("c.txt", "c0\n");
  fx.commit("base");
  fx.git("checkout", "-q", "-b", "dev");
  return fx;
}

describe("Azure DevOps checkout: only the current branch is local, the rest are origin/* (found in the sandbox, 2026-11-28)", () => {
  it("creates the release branch from origin/<base> and bundles, when <base> has no local branch", () => {
    setup();
    fx.write("a.txt", "a1\n");
    const c1 = fx.commit("pr1");
    const plan = buildPlan(fx.dir, "dev", "main", [c1]);
    fx.git("update-ref", "refs/remotes/origin/main", "main");
    fx.git("branch", "-D", "main"); // we are on dev: main now exists only as origin/main
    const res = bundle(fx.dir, { baseRef: "main", releaseBranch: "release/v1", workBranch: "work/1", plan });
    expect(res.map).toHaveLength(1);
    expect(fx.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("work/1");
  });
  it("starts from an existing remote-only release branch instead of recreating it from the base", () => {
    setup();
    const releaseTip = fx.git("rev-parse", "main");
    fx.write("a.txt", "a1\n");
    const c1 = fx.commit("pr1");
    const plan = buildPlan(fx.dir, "dev", "main", [c1]);
    fx.git("update-ref", "refs/remotes/origin/release/v1", releaseTip);
    fx.git("update-ref", "refs/remotes/origin/main", releaseTip);
    fx.git("branch", "-D", "main");
    bundle(fx.dir, { baseRef: "main", releaseBranch: "release/v1", workBranch: "work/1", plan });
    expect(fx.git("rev-parse", "work/1~1")).toBe(releaseTip);
  });
});

describe("C4: order by topology, not by time", () => {
  it("restores commit order even when the selection is reversed and dates are shuffled", () => {
    setup();
    fx.write("a.txt", "a1\n");
    const c1 = fx.commit("pr1", "2024-03-01T00:00:00Z"); // later date, earlier in history
    fx.write("a.txt", "a1\na2\n");
    const c2 = fx.commit("pr2", "2024-01-01T00:00:00Z"); // earlier date, later in history
    const plan = buildPlan(fx.dir, "dev", "main", [c2, c1]);
    expect(plan.map((p) => p.sourceCommit)).toEqual([c1, c2]);
  });
  it("rejects a commit that is not in the source..target range", () => {
    setup();
    const base = fx.git("rev-parse", "main");
    expect(() => buildPlan(fx.dir, "dev", "main", [base])).toThrow(/not in source/);
  });
});

describe("C3: merge-commit PRs", () => {
  it("flags merge commits and bundles them with -m 1", () => {
    setup();
    fx.git("checkout", "-q", "-b", "feature");
    fx.write("b.txt", "b1\n");
    fx.commit("feature work");
    fx.git("checkout", "-q", "dev");
    fx.write("a.txt", "a1\n");
    fx.commit("diverge dev");
    fx.git("merge", "--no-ff", "-q", "-m", "Merge PR 2", "feature");
    const merge = fx.git("rev-parse", "HEAD");

    const plan = buildPlan(fx.dir, "dev", "main", [merge]);
    expect(plan[0]?.isMerge).toBe(true);

    const res = bundle(fx.dir, { baseRef: "main", releaseBranch: "release/v1", workBranch: "work/1", plan });
    expect(res.map).toHaveLength(1);
    expect(fx.read("b.txt")).toBe("b1\n");
    expect(fx.read("a.txt")).toBe("a0\n"); // only the PR's side was taken (mainline = first parent)
  });
});

describe("C2: rollback uses the release-branch hashes", () => {
  it("reverts the cherry-picked copies, restoring the original files", () => {
    setup();
    fx.write("a.txt", "a1\n");
    const s1 = fx.commit("pr1");
    fx.write("b.txt", "b1\n");
    const s2 = fx.commit("pr2");
    const plan = buildPlan(fx.dir, "dev", "main", [s1, s2]);
    const res = bundle(fx.dir, { baseRef: "main", releaseBranch: "release/v1", workBranch: "work/1", plan });

    // release hashes differ from source hashes: reverting source hashes would be wrong
    expect(res.map.every((m) => m.source !== m.release)).toBe(true);
    // -x trailer is present
    expect(fx.git("log", "-1", "--format=%B", res.map[0]!.release)).toContain(`cherry picked from commit ${s1}`);

    fx.git("checkout", "-q", "release/v1");
    fx.git("merge", "--ff-only", "-q", "work/1"); // the release PR completes
    rollback(fx.dir, { releaseBranch: "release/v1", workBranch: "rollback/1", map: res.map });
    expect(fx.read("a.txt")).toBe("a0\n");
    expect(fx.read("b.txt")).toBe("b0\n");
  });
});

describe("C9: release branch is created from base and left untouched", () => {
  it("creates the release branch at the base and commits only on the work branch", () => {
    setup();
    fx.write("a.txt", "a1\n");
    const s1 = fx.commit("pr1");
    const base = fx.git("rev-parse", "main");
    const plan = buildPlan(fx.dir, "dev", "main", [s1]);
    bundle(fx.dir, { baseRef: "main", releaseBranch: "release/v1", workBranch: "work/1", plan });
    expect(fx.git("rev-parse", "release/v1")).toBe(base);
    expect(fx.git("rev-parse", "work/1")).not.toBe(base);
  });
});

describe("conflicts abort cleanly", () => {
  it("reports the commit and conflicted paths and leaves no cherry-pick in progress", () => {
    setup();
    fx.git("checkout", "-q", "main");
    fx.write("a.txt", "main change\n");
    fx.commit("main moves");
    fx.git("checkout", "-q", "dev");
    fx.write("a.txt", "dev change\n");
    const s1 = fx.commit("pr1");
    const plan = buildPlan(fx.dir, "dev", "main", [s1]);
    try {
      bundle(fx.dir, { baseRef: "main", releaseBranch: "release/v1", workBranch: "work/1", plan });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConflictError);
      expect((e as ConflictError).paths).toEqual(["a.txt"]);
      expect((e as ConflictError).sourceCommit).toBe(s1);
    }
    expect(fx.git("status", "--porcelain")).toBe("");
  });
});
