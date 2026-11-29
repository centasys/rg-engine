import { afterEach, describe, expect, it } from "vitest";
import { AdoClient, type FetchLike } from "../src/ado.js";
import { bundle } from "../src/bundle.js";
import { alreadyInTarget, earlierText, findEarlierReleases, parseBundledPrs } from "../src/earlier.js";
import { buildPlan } from "../src/plan.js";
import { releaseDescription } from "../src/publish.js";
import { renderDryRunSummary } from "../src/summary.js";
import { createRepo, type Fixture } from "./fixture.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

/** main -> dev with two PR commits (as squash commits on dev). */
function twoPrs() {
  fx = createRepo();
  fx.write("a.txt", "a0\n");
  fx.commit("base");
  fx.git("checkout", "-q", "-b", "dev");
  fx.write("b.txt", "b1\n");
  const c1 = fx.commit("pr 13");
  fx.write("c.txt", "c1\n");
  const c2 = fx.commit("pr 14");
  return { c1, c2, ev: [{ pr: 13, sourceCommit: c1 }, { pr: 14, sourceCommit: c2 }] };
}

describe("a change the starting branch already has is refused, in terms of PR numbers", () => {
  it("finds nothing when the starting branch has none of them", () => {
    const { ev } = twoPrs();
    expect(alreadyInTarget(fx.dir, ev, fx.git("rev-parse", "main"))).toEqual([]);
  });
  it("finds a PR whose commit is itself in the branch", () => {
    const { ev } = twoPrs();
    expect(alreadyInTarget(fx.dir, ev, fx.git("rev-parse", "dev"))).toEqual([13, 14]);
  });
  it("finds a PR that was cherry-picked into the branch, where the commit id is different (the real case after a release)", () => {
    const { c1, ev } = twoPrs();
    const plan = buildPlan(fx.dir, "dev", "main", [c1]);
    bundle(fx.dir, { baseRef: "main", releaseBranch: "release/v1", workBranch: "w1", plan });
    const release = fx.git("rev-parse", "release/v1");
    expect(release).not.toBe(c1);
    // a merge of release/v1 into main brings only the copy, never the original, so ancestry alone would say "not in"
    fx.git("checkout", "-q", "main");
    fx.git("merge", "--no-ff", "-q", "-m", "release", "w1");
    expect(alreadyInTarget(fx.dir, ev, fx.git("rev-parse", "main"))).toEqual([13]);
  });
});

describe("the PR numbers an earlier release PR recorded", () => {
  it("reads them from the description line the engine writes, and from nothing else", () => {
    const d = releaseDescription({ kind: "release", target: "release/v1", buildId: 3, prs: [13, 14], sod: "pass", licenseMode: "active", manifestSha256: "x" });
    expect(parseBundledPrs(d)).toEqual([13, 14]);
    expect(parseBundledPrs("Fixes !99\nPull requests were !5")).toEqual([]);
    expect(parseBundledPrs(releaseDescription({ kind: "release", target: "r", buildId: 1, prs: [], sod: "pass", licenseMode: "active", manifestSha256: "x" }))).toEqual([]);
  });
  it("keeps the warnings in the release PR description", () => {
    const d = releaseDescription({ kind: "release", target: "r", buildId: 1, prs: [1], sod: "pass", licenseMode: "active", manifestSha256: "x", warnings: ["!1 was already bundled."] });
    expect(d).toContain("Warnings:\n* !1 was already bundled.");
    expect(parseBundledPrs(d)).toEqual([1]);
  });
});

function client(pages: unknown[][] | "fail") {
  const seen: string[] = [];
  const fetchFn: FetchLike = async (url) => {
    seen.push(url);
    if (pages === "fail") return { ok: false, status: 500, json: async () => ({}) };
    const skip = Number(new URL(url).searchParams.get("$skip") ?? 0);
    return { ok: true, status: 200, json: async () => ({ value: pages[skip / 200] ?? [] }) };
  };
  return { c: new AdoClient("https://dev.azure.com/org", "proj", "tok", fetchFn), seen };
}
const rel = (id: number, prs: number[], over: Record<string, unknown> = {}) => ({
  pullRequestId: id, status: "completed", sourceRefName: "refs/heads/rg/work/9", targetRefName: "refs/heads/release/test-1",
  description: releaseDescription({ kind: "release", target: "release/test-1", buildId: 9, prs, sod: "pass", licenseMode: "active", manifestSha256: "x" }), ...over,
});

describe("earlier releases of the selected PRs (a warning)", () => {
  it("finds the selected PRs in completed and open release PRs, with where they went", async () => {
    const { c } = client([[rel(20, [10, 13, 14]), rel(21, [13], { status: "active", targetRefName: "refs/heads/release/test-2" }), rel(22, [99])]]);
    const r = await findEarlierReleases(c, "repo", [13, 14]);
    expect(r.checked).toBe(true);
    expect(r.found).toEqual([
      { pr: 13, releasePr: 20, target: "release/test-1", state: "completed" },
      { pr: 14, releasePr: 20, target: "release/test-1", state: "completed" },
      { pr: 13, releasePr: 21, target: "release/test-2", state: "open" },
    ]);
    expect(earlierText(r.found[0]!)).toBe("!13 was already bundled by release pull request !20 into release/test-1 (completed).");
  });
  it("ignores abandoned releases, rollbacks, and pull requests that are not the engine's", async () => {
    const { c } = client([[
      rel(20, [13], { status: "abandoned" }),
      rel(21, [13], { description: "Rollback for `r` (build 4).\n\nPull requests: !13" }),
      rel(22, [13], { sourceRefName: "refs/heads/feature/x" }),
    ]]);
    expect((await findEarlierReleases(c, "repo", [13])).found).toEqual([]);
  });
  it("reads further pages", async () => {
    const filler = Array.from({ length: 200 }, (_, i) => rel(1000 + i, [500]));
    const { c, seen } = client([filler, [rel(20, [13])]]);
    expect((await findEarlierReleases(c, "repo", [13])).found).toHaveLength(1);
    expect(seen).toHaveLength(2);
  });
  it("says it could not check, instead of claiming there is nothing, when the list cannot be read", async () => {
    const { c } = client("fail");
    expect(await findEarlierReleases(c, "repo", [13])).toEqual({ found: [], checked: false });
  });
});

describe("the dry-run summary", () => {
  const base = { evidence: [], order: [], results: [], cumulative: { status: "clean" }, targetTip: "d".repeat(40) };
  it("lists earlier releases as a warning, not a refusal", () => {
    const s = renderDryRunSummary({ ...base, earlier: [{ pr: 13, releasePr: 20, target: "release/test-1", state: "completed" }], earlierChecked: true });
    expect(s).toContain("## Already released before?");
    expect(s).toContain("A warning, not a refusal.");
    expect(s).toContain("* #13: bundled by release pull request #20 into release/test-1 (completed).");
  });
  it("is silent when there are none, and honest when it could not look", () => {
    expect(renderDryRunSummary({ ...base, earlier: [], earlierChecked: true })).not.toContain("Already released");
    expect(renderDryRunSummary({ ...base, earlier: [], earlierChecked: false })).toContain("Could not check");
  });
});
