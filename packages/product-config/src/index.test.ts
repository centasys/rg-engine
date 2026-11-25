import { describe, expect, it } from "vitest";
import { PLANS } from "./index.js";

describe("plans", () => {
  it("annual price is 11 x monthly (ADR-12)", () => {
    expect(PLANS.team.annualUsd).toBe(3289);
    expect(PLANS.enterprise.annualUsd).toBe(10989);
    expect(PLANS.global.annualUsd).toBe(27489);
  });
  it("team has no dossier flag; only global has multiOrg", () => {
    expect(PLANS.team.flags).not.toContain("dossier");
    expect(PLANS.global.flags).toContain("multiOrg");
    expect(PLANS.enterprise.flags).not.toContain("multiOrg");
  });
});
