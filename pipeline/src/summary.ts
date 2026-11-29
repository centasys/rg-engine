import type { PrEvidence } from "./evidence.js";
import type { EarlierRelease } from "./earlier.js";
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
  /** PRs whose only approver is the person who started this run: a real BUNDLE refuses them and no override can change that. */
  sodFailing?: number[];
  /** Selected PRs that an earlier release PR already bundled (a warning, not a refusal). */
  earlier?: EarlierRelease[];
  /** False when the list of earlier releases could not be read, so the summary does not claim there are none. */
  earlierChecked?: boolean;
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
  if (blocked.length === 0 && (r.sodFailing ?? []).length === 0) lines.push(`All ${r.evidence.length} pull request(s) have approval and a linked work item.`, "");
  else {
    const n = new Set([...blocked.map((e) => e.pr), ...(r.sodFailing ?? [])]).size;
    lines.push(`${n} of ${r.evidence.length} pull request(s) need attention.${blocked.length > 0 ? " A real run would need an accepted override for each finding." : ""}`, "");
  }
  const sod = new Set(r.sodFailing ?? []);
  if (sod.size > 0) {
    lines.push(
      `**A real run would be refused:** ${[...sod].map((p) => `#${p}`).join(", ")} ${sod.size === 1 ? "has" : "have"} no approval from anyone except the person who started this run (separation of duties). No override can change that: another person must approve, or someone else must start the run.`,
      "",
    );
  }
  lines.push("| PR | Findings |", "|---|---|");
  for (const e of r.evidence) {
    const f = [...e.findings.map((x) => FINDING_TEXT[x.code] ?? md(x.code)), ...(sod.has(e.pr) ? ["only the requester approved (separation of duties)"] : [])];
    lines.push(`| #${e.pr} | ${f.length === 0 ? "none" : f.join("; ")} |`);
  }

  const earlier = r.earlier ?? [];
  if (earlier.length > 0 || r.earlierChecked === false) {
    lines.push("", "## Already released before?", "");
    if (r.earlierChecked === false) lines.push("Could not check whether these pull requests were bundled by an earlier release.");
    else lines.push("A warning, not a refusal. Release only if this is intended (for example a fix going to a second release line).", "");
    for (const e of earlier) lines.push(`* #${e.pr}: bundled by release pull request #${e.releasePr} into ${md(e.target)} (${e.state === "completed" ? "completed" : "still open"}).`);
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
