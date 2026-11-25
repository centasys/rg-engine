import type { PrEvidence } from "./evidence.js";
import type { ForecastResult } from "./forecast.js";

/**
 * Human-readable dry-run summary, shown on the run page through Azure DevOps' `uploadsummary`
 * logging command. It carries PR numbers, finding codes, short commit ids and file paths only.
 * Every value is escaped: reviewer names and paths are data, not markup.
 */
export interface DryRunReport {
  evidence: PrEvidence[];
  order: string[];
  results: ForecastResult[];
  cumulative: {
    status: string;
    failedCommit?: string | null;
    failedIndex?: number | null;
    conflictedPaths?: string[];
    suggestedDeselect?: string[];
  };
  targetTip: string;
}

/** Neutralises markdown and HTML metacharacters and line breaks. */
export function md(value: unknown): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ") // eslint-disable-line no-control-regex
    .replace(/[\\`*_{}[\]()#+!|<>~&]/g, (c) => `\\${c}`)
    .slice(0, 200);
}

const short = (sha: string) => md(sha.slice(0, 8));
const paths = (p: string[]) => (p.length === 0 ? "" : p.slice(0, 5).map(md).join(", ") + (p.length > 5 ? `, and ${p.length - 5} more` : ""));

const FINDING_TEXT: Record<string, string> = {
  "no-approval": "no approving vote",
  "required-reviewer-missing": "a required reviewer has not approved",
  "policy-not-approved": "a branch policy is not satisfied",
  "no-linked-work-item": "no linked work item",
};

export function renderDryRunSummary(r: DryRunReport): string {
  const prOf = new Map(r.evidence.map((e) => [e.sourceCommit, e.pr] as const));
  const alone = new Map(r.results.map((x) => [x.commit, x] as const));
  const blocked = r.evidence.filter((e) => e.findings.length > 0);
  const lines: string[] = ["# Release Governance: dry run", "", "Nothing was changed. This is a prediction, and the real run checks everything again.", ""];

  lines.push("## Evidence", "");
  if (blocked.length === 0) lines.push(`All ${r.evidence.length} pull request(s) have approval and a linked work item.`, "");
  else lines.push(`${blocked.length} of ${r.evidence.length} pull request(s) need attention. A real run would need an accepted override for each finding.`, "");
  lines.push("| PR | Findings |", "|---|---|");
  for (const e of r.evidence) {
    const f = e.findings.length === 0 ? "none" : e.findings.map((x) => FINDING_TEXT[x.code] ?? md(x.code)).join("; ");
    lines.push(`| #${e.pr} | ${f} |`);
  }

  lines.push("", "## Merge forecast", "", `Order: ${r.order.map((c) => `#${prOf.get(c) ?? "?"}`).join(", ")}`, "");
  lines.push("| PR | Commit | Applied alone to the release branch | Conflicting files |", "|---|---|---|---|");
  for (const c of r.order) {
    const res = alone.get(c);
    lines.push(`| #${prOf.get(c) ?? "?"} | ${short(c)} | ${res ? res.status : "unknown"} | ${res ? paths(res.conflictedPaths) : ""} |`);
  }

  lines.push("", "## All selected together", "");
  if (r.cumulative.status === "clean") lines.push("The whole selection applies cleanly, in this order.");
  else {
    const at = r.cumulative.failedCommit ? ` at #${prOf.get(r.cumulative.failedCommit) ?? "?"}` : "";
    lines.push(`The selection stops with a conflict${at}${r.cumulative.conflictedPaths?.length ? ` in ${paths(r.cumulative.conflictedPaths)}` : ""}.`);
    const drop = (r.cumulative.suggestedDeselect ?? []).map((c) => `#${prOf.get(c) ?? "?"}`);
    if (drop.length > 0) lines.push("", `Deselecting ${drop.join(", ")} would avoid it.`);
  }
  lines.push("");
  return lines.join("\n");
}
