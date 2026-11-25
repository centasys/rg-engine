/**
 * Canonical JSON in the spirit of RFC 8785 (JCS): UTF-8, no insignificant whitespace, object keys
 * sorted by UTF-16 code unit. Numbers must be finite safe integers (the manifest has no floats),
 * which keeps serialization identical across implementations.
 */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error("canonical JSON: only safe integers allowed");
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (typeof value === "object") {
    const o = value as Record<string, unknown>;
    const keys = Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(o[k])}`).join(",")}}`;
  }
  throw new Error(`canonical JSON: unsupported type ${typeof value}`);
}

export interface Manifest {
  schema: "rg-manifest/1";
  mode: "BUNDLE" | "ROLLBACK" | "TAG";
  target: string;
  run: { buildId: number; requestedBy: { id: string; descriptor: string }; startedUtc: string; agent: string; engineVersion: string };
  license: { subscriptionRef: string; mode: "active" | "grace" | "trial"; claimJws: string };
  items: Array<{
    pr: number;
    sourceCommit: string;
    releaseCommit: string;
    /** ROLLBACK only: the commit that reverted `releaseCommit`. */
    revertCommit?: string;
    approvals: unknown[];
    policies: unknown[];
    workItems: unknown[];
    builds: unknown[];
    findings: unknown[];
  }>;
  /**
   * `not-evaluated` is used by ROLLBACK: a rollback re-derives no approvals, so the separation of
   * duties of the rollback PR itself is enforced by branch policy when that PR is approved.
   */
  controls: {
    iso27001_2022: string[];
    soxItgc: string[];
    sodCheck: "pass" | "fail" | "override" | "not-evaluated";
  };
  /** ROLLBACK only: links to the manifest being rolled back and records why. */
  rollback?: { ofManifestSha256: string; reason: string };
  overrides: Array<{ finding: string; by: string; justification: string }>;
}

const SHA = /^[0-9a-f]{40}$/;

/** Hand-written validation (no dependency). Returns a list of problems; empty means valid. */
export function validateManifest(m: unknown): string[] {
  const errs: string[] = [];
  const o = m as Partial<Manifest> | null;
  if (!o || typeof o !== "object") return ["manifest must be an object"];
  if (o.schema !== "rg-manifest/1") errs.push("schema must be rg-manifest/1");
  if (!["BUNDLE", "ROLLBACK", "TAG"].includes(o.mode as string)) errs.push("invalid mode");
  if (typeof o.target !== "string" || !o.target) errs.push("target required");
  if (!o.run || !Number.isSafeInteger(o.run.buildId)) errs.push("run.buildId must be an integer");
  if (!o.license || !["active", "grace", "trial"].includes(o.license.mode)) errs.push("invalid license.mode");
  if (!Array.isArray(o.items)) errs.push("items must be an array");
  else
    o.items.forEach((it, i) => {
      if (!Number.isSafeInteger(it.pr)) errs.push(`items[${i}].pr must be an integer`);
      if (!SHA.test(it.sourceCommit ?? "")) errs.push(`items[${i}].sourceCommit must be a 40-hex SHA`);
      if (!SHA.test(it.releaseCommit ?? "")) errs.push(`items[${i}].releaseCommit must be a 40-hex SHA`);
    });
  if (!o.controls || !["pass", "fail", "override", "not-evaluated"].includes(o.controls.sodCheck)) {
    errs.push("invalid controls.sodCheck");
  }
  if (o.mode === "ROLLBACK") {
    if (!/^[0-9a-f]{64}$/.test(o.rollback?.ofManifestSha256 ?? "")) errs.push("rollback.ofManifestSha256 must be a sha256 hex");
    if (!o.rollback?.reason?.trim()) errs.push("rollback.reason required");
    o.items?.forEach((it, i) => {
      if (!SHA.test(it.revertCommit ?? "")) errs.push(`items[${i}].revertCommit must be a 40-hex SHA`);
    });
  } else if (o.rollback) errs.push("rollback section only allowed in ROLLBACK manifests");
  if (!Array.isArray(o.overrides)) errs.push("overrides must be an array");
  else
    o.overrides.forEach((x, i) => {
      if (!x.justification?.trim()) errs.push(`overrides[${i}] requires a justification`);
    });
  return errs;
}
