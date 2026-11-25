import { InputError } from "./errors.js";
import { FINDING_CODES, type PrEvidence } from "./evidence.js";
import type { Manifest } from "./manifest.js";

/**
 * Guardrail overrides (architecture doc §3).
 * - The justification is the ONLY user-typed content; it is validated, never executed.
 * - `by` is the requester identity from the pipeline, never taken from input.
 * - An override must match an actual re-derived finding: no pre-authorizing, no strays.
 * - Separation-of-duties failures are NOT overridable by the requester (review B3).
 * - The policy comes from admin-controlled pipeline configuration, not from the hub or queue time.
 */
export type OverridePolicy = "allow" | "require-second-approver" | "deny";
export interface OverrideRequest {
  pr: number;
  code: string;
  justification: string;
}

const MAX_OVERRIDES = 100;
const MAX_RAW = 60_000;
const MIN_JUSTIFICATION = 10;
const MAX_JUSTIFICATION = 500;

export function parseOverridePolicy(v: string | undefined): OverridePolicy {
  if (v === undefined || v === "") return "deny"; // fail closed
  if (v === "allow" || v === "require-second-approver" || v === "deny") return v;
  throw new InputError("RG_OVERRIDE_POLICY must be allow, require-second-approver or deny");
}

/**
 * Shared by override justifications and rollback reasons: the only free text a user can type.
 * Plain text only; never echoed in errors.
 */
export function validateJustification(value: unknown): string {
  if (typeof value !== "string") throw new InputError("justification must be text");
  const text = value.trim();
  // eslint-disable-next-line no-control-regex
  if (text.length < MIN_JUSTIFICATION || text.length > MAX_JUSTIFICATION || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new InputError(`justification must be ${MIN_JUSTIFICATION}-${MAX_JUSTIFICATION} characters of plain text`);
  }
  // Azure DevOps expands $(var) macros in env values at runtime, so a justification such as
  // "$(System.AccessToken)" could pull a secret into the signed manifest. Reject macro and
  // template syntax outright.
  if (/\$\(|\$\{\{|\$\{/.test(text)) throw new InputError("justification must not contain $( or ${");
  return text;
}

export function parseOverrides(raw: string | undefined, prIds: number[]): OverrideRequest[] {
  if (!raw) return [];
  if (raw.length > MAX_RAW) throw new InputError("RG_OVERRIDES too large");
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new InputError("RG_OVERRIDES must be valid JSON");
  }
  if (!Array.isArray(data) || data.length > MAX_OVERRIDES) throw new InputError("RG_OVERRIDES must be a short array");
  const seen = new Set<string>();
  return data.map((o: unknown) => {
    const r = o as Record<string, unknown> | null;
    if (!r || typeof r !== "object" || Object.keys(r).sort().join() !== "code,justification,pr") {
      throw new InputError("each override needs exactly pr, code and justification");
    }
    const { pr, code, justification } = r as { pr: unknown; code: unknown; justification: unknown };
    if (typeof pr !== "number" || !prIds.includes(pr)) throw new InputError("override references a PR not in the selection");
    if (typeof code !== "string" || !(FINDING_CODES as readonly string[]).includes(code)) {
      throw new InputError("override references an unknown finding code");
    }
    const text = validateJustification(justification);
    const key = `${pr}:${code}`;
    if (seen.has(key)) throw new InputError("duplicate override");
    seen.add(key);
    return { pr, code, justification: text };
  });
}

export interface OverrideOutcome {
  /** Findings with no accepted override. Non-empty means the run must be blocked. */
  unresolved: string[];
  overrides: Manifest["overrides"];
}

export function applyOverrides(
  evidence: PrEvidence[],
  requests: OverrideRequest[],
  policy: OverridePolicy,
  requesterId: string,
): OverrideOutcome {
  // Sorted so the manifest does not depend on the order the PRs were selected in.
  const findings = evidence
    .flatMap((e) => e.findings.map((f) => ({ pr: e.pr, code: f.code })))
    .sort((a, b) => a.pr - b.pr || a.code.localeCompare(b.code));
  const stray = requests.filter((r) => !findings.some((f) => f.pr === r.pr && f.code === r.code));
  if (stray.length > 0) {
    throw new InputError("override does not match any finding: " + stray.map((s) => `PR ${s.pr} ${s.code}`).join(", "));
  }
  const overrides: Manifest["overrides"] = [];
  const unresolved: string[] = [];
  for (const f of findings) {
    const req = requests.find((r) => r.pr === f.pr && r.code === f.code);
    // `require-second-approver` is not implemented yet, so it behaves like `deny` (fail closed).
    if (req && policy === "allow") {
      overrides.push({ finding: `pr-${f.pr}:${f.code}`, by: requesterId, justification: req.justification });
    } else {
      unresolved.push(`PR ${f.pr}: ${f.code}`);
    }
  }
  return { unresolved, overrides };
}
