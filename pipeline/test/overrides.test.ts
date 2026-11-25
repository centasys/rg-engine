import { describe, expect, it } from "vitest";
import { InputError } from "../src/errors.js";
import type { PrEvidence } from "../src/evidence.js";
import { applyOverrides, parseOverridePolicy, parseOverrides } from "../src/overrides.js";

const ev = (pr: number, codes: PrEvidence["findings"][number]["code"][]): PrEvidence => ({
  pr, sourceCommit: "a".repeat(40), createdBy: { id: "u", displayName: "U" }, title: "t",
  approvals: [], policies: [], workItems: [], builds: [],
  findings: codes.map((code) => ({ code, detail: "" })),
});
const J = "Approved by CAB ticket 1234";
const raw = (o: unknown) => JSON.stringify(o);

describe("policy", () => {
  it("defaults to deny (fail closed) and rejects unknown values", () => {
    expect(parseOverridePolicy(undefined)).toBe("deny");
    expect(parseOverridePolicy("allow")).toBe("allow");
    expect(() => parseOverridePolicy("yes")).toThrow(InputError);
  });
});

describe("parseOverrides", () => {
  it("accepts a valid override and trims the justification", () => {
    expect(parseOverrides(raw([{ pr: 1, code: "no-linked-work-item", justification: `  ${J}  ` }]), [1])).toEqual([
      { pr: 1, code: "no-linked-work-item", justification: J },
    ]);
  });
  it.each([
    ["not JSON", "{oops"],
    ["not an array", raw({ pr: 1 })],
    ["extra field (e.g. a forged `by`)", raw([{ pr: 1, code: "no-approval", justification: J, by: "boss" }])],
    ["PR not in selection", raw([{ pr: 9, code: "no-approval", justification: J }])],
    ["unknown code", raw([{ pr: 1, code: "made-up", justification: J }])],
    ["too-short justification", raw([{ pr: 1, code: "no-approval", justification: "ok" }])],
    ["whitespace-only justification", raw([{ pr: 1, code: "no-approval", justification: "          " }])],
    ["control characters", raw([{ pr: 1, code: "no-approval", justification: "line one\nline two ok" }])],
    ["pipeline macro that could pull a secret", raw([{ pr: 1, code: "no-approval", justification: "see $(System.AccessToken) ok" }])],
    ["template expression", raw([{ pr: 1, code: "no-approval", justification: "see ${{ variables.x }} ok" }])],
    ["over-long justification", raw([{ pr: 1, code: "no-approval", justification: "x".repeat(501) }])],
    ["duplicates", raw([{ pr: 1, code: "no-approval", justification: J }, { pr: 1, code: "no-approval", justification: J }])],
  ])("rejects %s", (_n, input) => {
    expect(() => parseOverrides(input, [1])).toThrow(InputError);
  });
  it("returns [] when absent", () => expect(parseOverrides(undefined, [1])).toEqual([]));
});

describe("applyOverrides", () => {
  const req = [{ pr: 1, code: "no-approval", justification: J }];
  it("policy allow: records the override attributed to the requester from the pipeline", () => {
    const out = applyOverrides([ev(1, ["no-approval"])], req, "allow", "requester-id");
    expect(out.unresolved).toEqual([]);
    expect(out.overrides).toEqual([{ finding: "pr-1:no-approval", by: "requester-id", justification: J }]);
  });
  it("policy deny and require-second-approver: nothing is accepted", () => {
    for (const p of ["deny", "require-second-approver"] as const) {
      const out = applyOverrides([ev(1, ["no-approval"])], req, p, "r");
      expect(out.unresolved).toEqual(["PR 1: no-approval"]);
      expect(out.overrides).toEqual([]);
    }
  });
  it("an override for one finding does not cover another finding on the same PR", () => {
    const out = applyOverrides([ev(1, ["no-approval", "no-linked-work-item"])], req, "allow", "r");
    expect(out.unresolved).toEqual(["PR 1: no-linked-work-item"]);
  });
  it("rejects an override that matches no finding (no pre-authorizing)", () => {
    expect(() => applyOverrides([ev(1, [])], req, "allow", "r")).toThrow(/does not match/);
  });
  it("clean PRs need nothing", () => {
    expect(applyOverrides([ev(1, [])], [], "deny", "r")).toEqual({ unresolved: [], overrides: [] });
  });
});
