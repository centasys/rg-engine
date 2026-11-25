import { afterEach, describe, expect, it } from "vitest";
import { ConflictError, bundle } from "../src/bundle.js";
import { forecastAll, forecastCommit } from "../src/forecast.js";
import { buildPlan } from "../src/plan.js";
import { createRepo, type Fixture } from "./fixture.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

function setup() {
  fx = createRepo();
  fx.write("a.txt", "a0\n");
  fx.write("b.txt", "b0\n");
  fx.commit("base");
  fx.git("checkout", "-q", "-b", "dev");
}

describe("L1 forecast", () => {
  it("reports clean for an independent change and does not touch the working tree", () => {
    setup();
    fx.write("b.txt", "b1\n");
    const c = fx.commit("pr1");
    const before = fx.git("rev-parse", "HEAD");
    expect(forecastCommit(fx.dir, "main", c)).toEqual({ commit: c, status: "clean", conflictedPaths: [] });
    expect(fx.git("rev-parse", "HEAD")).toBe(before);
    expect(fx.git("status", "--porcelain")).toBe("");
  });

  it("reports the conflicted paths, and agrees with a real BUNDLE on the same fixture", () => {
    setup();
    fx.git("checkout", "-q", "main");
    fx.write("a.txt", "main change\n");
    fx.commit("main moves");
    fx.git("checkout", "-q", "dev");
    fx.write("a.txt", "dev change\n");
    const clash = fx.commit("pr-clash");
    fx.write("b.txt", "b1\n");
    const fine = fx.commit("pr-fine");

    const out = forecastAll(fx.dir, "main", [clash, fine]);
    expect(out.results.map((r) => [r.status, r.conflictedPaths])).toEqual([
      ["conflict", ["a.txt"]],
      ["clean", []],
    ]);

    // Agreement with BUNDLE: the forecast-conflicting commit really conflicts, the clean one applies.
    const planClash = buildPlan(fx.dir, "dev", "main", [clash]);
    expect(() =>
      bundle(fx.dir, { baseRef: "main", releaseBranch: "release/v1", workBranch: "w1", plan: planClash }),
    ).toThrow(ConflictError);
    fx.git("checkout", "-q", "dev");
    const planFine = buildPlan(fx.dir, "dev", "main", [fine]);
    expect(() =>
      bundle(fx.dir, { baseRef: "main", releaseBranch: "release/v2", workBranch: "w2", plan: planFine }),
    ).not.toThrow();
  });

  it("simulates merge commits against their first parent", () => {
    setup();
    fx.git("checkout", "-q", "-b", "feature");
    fx.write("b.txt", "b1\n");
    fx.commit("feature");
    fx.git("checkout", "-q", "dev");
    fx.write("a.txt", "a1\n");
    fx.commit("dev moves");
    fx.git("merge", "--no-ff", "-q", "-m", "Merge PR", "feature");
    const merge = fx.git("rev-parse", "HEAD");
    expect(forecastCommit(fx.dir, "main", merge).status).toBe("clean");
  });
});
