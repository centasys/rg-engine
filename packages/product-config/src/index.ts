/**
 * Single source for names, IDs, plans and entitlement flags.
 * Product name is PROVISIONAL (decision D-2, trademark check pending): change it here only.
 */
export const PUBLISHER = { id: "centasys", name: "Centasys" } as const;

export const PRODUCT = {
  /** Provisional working name (D-2). */
  displayName: "Release Governance",
  extensionId: "release-governance",
  region: "uksouth",
  /** Wording policy: never claim "SOX compliant" (D-10 legal review pending). */
  tagline: "Evidence automation for change-management controls on Azure DevOps",
} as const;

export const PLAN_IDS = ["team", "enterprise", "global"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export const FLAGS = [
  "bundle",
  "branchConfig",
  "forecaster",
  "releasePr",
  "tagging",
  "dossier",
  "dependencyGuardrails",
  "rollback",
  "sitUatTrigger",
  "provisionPipelines",
  "multiOrg",
  "customTemplates",
  "samlEntraBinding",
] as const;
export type Flag = (typeof FLAGS)[number];

const TEAM: Flag[] = ["bundle", "branchConfig", "forecaster", "releasePr", "tagging"];
const ENTERPRISE: Flag[] = [
  ...TEAM,
  "dossier",
  "dependencyGuardrails",
  "rollback",
  "sitUatTrigger",
  "provisionPipelines",
];
const GLOBAL: Flag[] = [...ENTERPRISE, "multiOrg", "customTemplates", "samlEntraBinding"];

export interface Plan {
  id: PlanId;
  /** Placeholder USD prices, ex-VAT. Finance owns the final numbers (doc 06). */
  monthlyUsd: number;
  annualUsd: number;
  devLimit: number | null;
  orgLimit: number | null;
  flags: readonly Flag[];
}

export const PLANS: Record<PlanId, Plan> = {
  team: { id: "team", monthlyUsd: 299, annualUsd: 299 * 11, devLimit: 25, orgLimit: 1, flags: TEAM },
  enterprise: {
    id: "enterprise",
    monthlyUsd: 999,
    annualUsd: 999 * 11,
    devLimit: 250,
    orgLimit: 1,
    flags: ENTERPRISE,
  },
  global: {
    id: "global",
    monthlyUsd: 2499,
    annualUsd: 2499 * 11,
    devLimit: null,
    orgLimit: null,
    flags: GLOBAL,
  },
};

/** Dev limit is soft: 100% notice, up to 110% for 30 days grace (ADR-8, to be confirmed in D-3). */
export const DEV_GRACE = { overagePct: 10, days: 30 } as const;
export const OFFLINE_GRACE_HOURS = 72;
export const TRIAL_DAYS = 14;

