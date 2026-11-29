import { describe, expect, it } from "vitest";
import type { PrEvidence } from "../src/evidence.js";
import { md, renderDryRunSummary } from "../src/summary.js";

const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40);
const ev = (pr: number, sourceCommit: string, findings: PrEvidence["findings"] = []): PrEvidence => ({
  pr, sourceCommit, createdBy: { id: "x", displayName: "X" }, title: "TITLE-SHOULD-NOT-APPEAR", approvals: [], policies: [], workItems: [], builds: [], findings,
});

describe("dry-run summary", () => {
  const report = {
    evidence: [ev(1, A), ev(2, B), ev(5, C, [{ code: "no-approval", detail: "" }, { code: "no-linked-work-item", detail: "" }])],
    order: [A, B, C],
    results: [
      { commit: A, status: "conflict" as const, conflictedPaths: ["a.txt"] },
      { commit: B, status: "clean" as const, conflictedPaths: [] },
      { commit: C, status: "clean" as const, conflictedPaths: [] },
    ],
    cumulative: { status: "conflict", failedCommit: A, failedIndex: 0, conflictedPaths: ["a.txt"], suggestedDeselect: [A] },
    targetTip: "d".repeat(40),
  };
  const text = renderDryRunSummary(report);

  it("names the PRs needing attention and what is wrong, in plain words", () => {
    expect(text).toContain("1 of 3 pull request(s) need attention");
    expect(text).toContain("| #5 | no approving vote; no linked work item |");
    expect(text).toContain("| #1 | none |");
  });
  it("shows each commit's forecast and the cumulative result with the PR to deselect", () => {
    expect(text).toContain("| #1 | aaaaaaaa | conflict | a.txt |");
    expect(text).toContain("| #2 | bbbbbbbb | clean |  |");
    expect(text).toContain("stops with a conflict at #1 in a.txt");
    expect(text).toContain("Deselecting #1 would avoid it.");
  });
  it("says so when everything is fine", () => {
    const ok = renderDryRunSummary({ ...report, evidence: [ev(1, A)], order: [A], results: [{ commit: A, status: "clean", conflictedPaths: [] }], cumulative: { status: "clean" } });
    expect(ok).toContain("All 1 pull request(s) have approval");
    expect(ok).toContain("applies cleanly");
  });
  it("does not look clean when a real run would be refused for separation of duties", () => {
    const s = renderDryRunSummary({ ...report, evidence: [ev(1, A), ev(2, B)], order: [A, B], results: [], cumulative: { status: "clean" }, sodFailing: [2] });
    expect(s).toContain("A real run would be refused");
    expect(s).toContain("#2 has no approval from anyone except the person who started this run");
    expect(s).toContain("| #2 | only the requester approved (separation of duties) |");
    expect(s).toContain("| #1 | none |");
    expect(s).toContain("1 of 2 pull request(s) need attention.");
    expect(s).not.toContain("have approval and a linked work item");
  });
  it("never includes PR titles", () => expect(text).not.toContain("TITLE-SHOULD-NOT-APPEAR"));
  it("escapes markup, pipes and line breaks in values it does include", () => {
    expect(md("a|b\n[x](y)<img src=x>`z`")).toBe("a\\|b \\[x\\]\\(y\\)\\<img src=x\\>\\`z\\`");
    const hostile = renderDryRunSummary({ ...report, results: [{ commit: A, status: "conflict", conflictedPaths: ["x|<script>alert(1)</script>\nfoo"] }, ...report.results.slice(1)] });
    expect(hostile).not.toContain("<script>");
    expect(hostile.split("\n").filter((l) => l.startsWith("| #1 | aaaaaaaa"))).toHaveLength(1);
  });
});
