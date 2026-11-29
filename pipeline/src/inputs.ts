import { execFileSync } from "node:child_process";
import { InputError } from "./errors.js";
import {
  parseOverridePolicy,
  parseOverrides,
  validateJustification,
  type OverridePolicy,
  type OverrideRequest,
} from "./overrides.js";

export const MODES = ["DRYRUN", "BUNDLE", "ROLLBACK", "TAG"] as const;
export type Mode = (typeof MODES)[number];

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const MAX_PRS = 500;

/**
 * Review C6: git's own ref rules PLUS a conservative allowlist (defense in depth: git itself
 * accepts `$`, `(`, `;` and similar). Option-like names are refused.
 */
export function assertValidBranchName(name: string): string {
  if (name.length === 0 || name.length > 200 || name.startsWith("-") || !/^[A-Za-z0-9._/-]+$/.test(name)) {
    throw new InputError(`invalid branch name`);
  }
  try {
    execFileSync("git", ["check-ref-format", "--branch", name], { stdio: "ignore" });
  } catch {
    throw new InputError(`invalid branch name`);
  }
  return name;
}

export function assertSemver(v: string): string {
  if (!SEMVER.test(v)) throw new InputError("release version must be SemVer");
  return v;
}

export { InputError };

export interface Inputs {
  mode: Mode;
  sourceBranch: string;
  targetBranch: string;
  /** Branch the release branch is created from when it does not exist yet. Defaults to target. */
  baseBranch: string;
  prIds: number[];
  version?: string;
  /** TAG mode: tag prefix (default "v") and the completed release PR whose merge commit is tagged. */
  tagPrefix: string;
  releasePrId?: number;
  overridePolicy: OverridePolicy;
  overrides: OverrideRequest[];
  /** TAG: tag a release or a rollback (<tag>-rollback.<n>). */
  tagKind: "release" | "rollback";
  /** ROLLBACK: the manifest being rolled back, its detached signature, and the public key to verify it. */
  manifestPath?: string;
  manifestSigPath?: string;
  verifyKeyFile?: string;
  rollbackReason?: string;
}

function assertPath(v: string | undefined, name: string): string {
  if (!v || v.length > 1024 || v.includes("\0")) throw new InputError(`${name} is required (path)`);
  return v;
}

/**
 * Azure DevOps requires a value for every runtime parameter, and an empty string does not count. The pipeline templates
 * therefore default the optional ones to "-", which is not a valid branch, PR list, version, PR number or JSON document,
 * so it can never be mistaken for real input. It is read here as "not set".
 */
export const NOT_SET = "-";
const OPTIONAL = ["RG_BASE_BRANCH", "RG_PR_IDS", "RG_VERSION", "RG_RELEASE_PR_ID", "RG_OVERRIDES"] as const;
function withoutNotSet(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = { ...env };
  for (const k of OPTIONAL) if (out[k]?.trim() === NOT_SET) out[k] = "";
  return out;
}

/**
 * Review C1/C8: every pipeline parameter arrives through environment variables and is parsed here.
 * The hub sends IDs only (B1): there is no field for approvers, titles or work items.
 * Error messages never echo the offending value.
 */
export function parseInputs(rawEnv: Record<string, string | undefined>): Inputs {
  const env = withoutNotSet(rawEnv);
  const mode = env.RG_MODE as Mode;
  if (!MODES.includes(mode)) throw new InputError("RG_MODE must be one of " + MODES.join(", "));
  const sourceBranch = assertValidBranchName(env.RG_SOURCE_BRANCH ?? "");
  const targetBranch = assertValidBranchName(env.RG_TARGET_BRANCH ?? "");
  const raw = (env.RG_PR_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (raw.length > MAX_PRS) throw new InputError(`at most ${MAX_PRS} PRs per run`);
  const prIds = raw.map((s) => {
    if (!/^[1-9]\d{0,9}$/.test(s)) throw new InputError("RG_PR_IDS must be positive integers");
    return Number(s);
  });
  if (new Set(prIds).size !== prIds.length) throw new InputError("duplicate PR id");
  if ((mode === "BUNDLE" || mode === "DRYRUN") && prIds.length === 0) {
    throw new InputError("no PRs selected");
  }
  const version = env.RG_VERSION ? assertSemver(env.RG_VERSION) : undefined;
  if (mode === "TAG" && !version) throw new InputError("RG_VERSION is required for TAG");
  const baseBranch = env.RG_BASE_BRANCH ? assertValidBranchName(env.RG_BASE_BRANCH) : targetBranch;
  const tagPrefix = env.RG_TAG_PREFIX ?? "v";
  if (!/^[A-Za-z0-9._-]{0,20}$/.test(tagPrefix)) throw new InputError("invalid RG_TAG_PREFIX");
  let releasePrId: number | undefined;
  if (env.RG_RELEASE_PR_ID) {
    if (!/^[1-9]\d{0,9}$/.test(env.RG_RELEASE_PR_ID)) throw new InputError("RG_RELEASE_PR_ID must be a positive integer");
    releasePrId = Number(env.RG_RELEASE_PR_ID);
  }
  if (mode === "TAG" && releasePrId === undefined) throw new InputError("RG_RELEASE_PR_ID is required for TAG");
  const tagKind = env.RG_TAG_KIND ?? "release";
  if (tagKind !== "release" && tagKind !== "rollback") throw new InputError("RG_TAG_KIND must be release or rollback");
  const rb =
    mode === "ROLLBACK"
      ? {
          manifestPath: assertPath(env.RG_MANIFEST_PATH, "RG_MANIFEST_PATH"),
          manifestSigPath: assertPath(env.RG_MANIFEST_SIG_PATH, "RG_MANIFEST_SIG_PATH"),
          verifyKeyFile: assertPath(env.RG_VERIFY_KEY_FILE, "RG_VERIFY_KEY_FILE"),
          rollbackReason: validateJustification(env.RG_ROLLBACK_REASON ?? ""),
        }
      : {};
  return {
    mode,
    sourceBranch,
    targetBranch,
    baseBranch,
    prIds,
    tagPrefix,
    overridePolicy: parseOverridePolicy(env.RG_OVERRIDE_POLICY),
    overrides: parseOverrides(env.RG_OVERRIDES, prIds),
    tagKind,
    ...rb,
    ...(version ? { version } : {}),
    ...(releasePrId !== undefined ? { releasePrId } : {}),
  };
}
