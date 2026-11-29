import { createHash, type KeyObject } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AdoClient } from "./ado.js";
import { bundle, ConflictError, rollback, RollbackConflictError } from "./bundle.js";
import { collectPrEvidence, sodCheck, type PrEvidence } from "./evidence.js";
import { forecastAll, forecastSequence } from "./forecast.js";
import { git } from "./git.js";
import { applyOverrides } from "./overrides.js";
import type { Inputs } from "./inputs.js";
import { canonicalize, validateManifest, type Manifest } from "./manifest.js";
import type { EvidenceStore } from "./blobstore.js";
import { buildPlan } from "./plan.js";
import { renderDryRunSummary } from "./summary.js";
import { alreadyInTarget, earlierText, findEarlierReleases, type EarlierRelease } from "./earlier.js";
import { releaseDescription, type Publisher } from "./publish.js";
import { resolveReleaseCommits, ResolveError } from "./rollback.js";
import { signDetached, verifyDetached, type Signer } from "./sign.js";
import { buildReleaseNotes, createReleaseTag, TagError } from "./tag.js";

/** Replaced with the package version by `scripts/pack.mjs` (esbuild define); "0.0.0" only in a development run. */
declare const __RG_ENGINE_VERSION__: string | undefined;
export const ENGINE_VERSION: string = typeof __RG_ENGINE_VERSION__ === "string" ? __RG_ENGINE_VERSION__ : "0.0.0";

/** Fail-closed refusal. The message is safe to print (no tokens, no evidence). */
export class RunBlocked extends Error {}

export type LicenseDecision =
  | { ok: true; mode: "active" | "grace" | "trial"; subscriptionRef: string; claimJws: string }
  | { ok: false; reason: string };

/** Real implementation arrives in M3 (entitlement API + signed claim). */
export interface LicenseGate {
  check(): Promise<LicenseDecision>;
}

/** Default gate: there is no entitlement service yet, so BUNDLE must fail closed (ADR-5). */
export const failClosedGate: LicenseGate = {
  check: async () => ({ ok: false, reason: "license check unavailable (entitlement API not implemented)" }),
};

export interface Deps {
  repo: string;
  repoId: string;
  client: AdoClient;
  license: LicenseGate;
  signer?: Signer;
  /** Public half of the signing key: every fresh signature is checked against it before it is kept. */
  publicKey?: KeyObject;
  /** Immutable evidence store. When set, the signed manifest is uploaded and a receipt is written. */
  evidence?: EvidenceStore;
  /** Pushes the work branch and opens the release PR (F-3). Absent = local work branch only. */
  publisher?: Publisher;
  outDir: string;
  now: () => Date;
  run: { buildId: number; requestedById: string; requestedByDescriptor: string; agent: string };
}

function resolveRef(repo: string, branch: string): string | null {
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    const sha = git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFail: true });
    if (sha) return sha;
  }
  return null;
}

function mustResolve(repo: string, branch: string): string {
  const sha = resolveRef(repo, branch);
  if (!sha) throw new RunBlocked(`branch not found: ${branch}`);
  return sha;
}

/** Hard stop: a change the starting branch already has cannot be released again (see earlier.ts). */
function refuseIfAlreadyIn(deps: Deps, evidence: PrEvidence[], tip: string, branch: string): void {
  const dup = alreadyInTarget(deps.repo, evidence, tip);
  if (dup.length > 0) {
    throw new RunBlocked(
      `pull request(s) ${dup.map((n) => `#${n}`).join(", ")} already in ${branch}. A release can only carry changes its starting branch does not have yet: choose other pull requests, or another release or base branch.`,
    );
  }
}

/** Advisory: shows as a warning on the run (the run still succeeds) and is kept in the release PR description. */
function warnEarlier(earlier: { found: EarlierRelease[]; checked: boolean }): string[] {
  const lines = earlier.found.map(earlierText);
  if (!earlier.checked) lines.push("Could not check whether these pull requests were bundled by an earlier release.");
  for (const l of lines) console.log(`##vso[task.logissue type=warning]${l}`);
  return lines;
}

async function collectAll(deps: Deps, prIds: number[]): Promise<PrEvidence[]> {
  const out: PrEvidence[] = [];
  for (const id of prIds) out.push(await collectPrEvidence(deps.client, deps.repoId, id));
  return out;
}

function write(deps: Deps, name: string, content: string): string {
  mkdirSync(deps.outDir, { recursive: true });
  const p = join(deps.outDir, name);
  writeFileSync(p, content, "utf8");
  return p;
}

/**
 * Self-checks a fresh signature, then (if configured) stores manifest + signature + public key in
 * the immutable container and writes the receipt. A failed self-check or upload stops the run:
 * a manifest nobody can verify, or evidence that is not stored, must not look like success.
 */
async function finalize(deps: Deps, base: string, bytes: string, jws: string): Promise<string[]> {
  if (deps.publicKey) {
    const v = verifyDetached(bytes, jws, deps.publicKey);
    if (!v.ok) throw new RunBlocked(`fresh signature failed self-check (${v.reason}): the configured signing key and public key disagree`);
  }
  const files = [write(deps, `${base}.json`, bytes), write(deps, `${base}.jws`, jws)];
  if (deps.evidence) {
    const stamp = deps.now().toISOString().slice(0, 10);
    const prefix = `manifests/${stamp}/build-${deps.run.buildId}-${createHash("sha256").update(bytes).digest("hex").slice(0, 12)}`;
    const receipts = [
      await deps.evidence.put(`${prefix}/${base}.json`, Buffer.from(bytes, "utf8"), "application/json"),
      await deps.evidence.put(`${prefix}/${base}.jws`, Buffer.from(jws, "utf8"), "application/jose"),
    ];
    files.push(write(deps, `${base}.receipt.json`, JSON.stringify(receipts, null, 2)));
  }
  return files;
}

/** Pushes the work branch with the signed manifest and opens the (non-auto-complete) PR. */
async function publishPr(
  deps: Deps,
  a: { kind: "release" | "rollback"; branch: string; target: string; base: string; bytes: string; jws: string; prs: number[]; sod: string; licenseMode: string; reason?: string; warnings?: string[] },
): Promise<string[]> {
  if (!deps.publisher) return [];
  const dir = `release-manifests/build-${deps.run.buildId}`;
  const { prId } = await deps.publisher.publish({
    workBranch: a.branch,
    targetBranch: a.target,
    title: `${a.kind === "release" ? "Release" : "Rollback"} ${a.target}: ${a.prs.length} PR(s) (build ${deps.run.buildId})`,
    description: releaseDescription({
      kind: a.kind, target: a.target, buildId: deps.run.buildId, prs: a.prs, sod: a.sod, licenseMode: a.licenseMode,
      manifestSha256: createHash("sha256").update(a.bytes).digest("hex"), ...(a.reason ? { reason: a.reason } : {}),
      ...(a.warnings?.length ? { warnings: a.warnings } : {}),
    }),
    files: [
      { path: `${dir}/${a.base}.json`, content: a.bytes },
      { path: `${dir}/${a.base}.jws`, content: a.jws },
    ],
  });
  return [write(deps, "release-pr.json", JSON.stringify({ prId, kind: a.kind, branch: a.branch, target: a.target }))];
}

export async function runEngine(inputs: Inputs, deps: Deps): Promise<{ files: string[] }> {
  if (inputs.mode === "DRYRUN") return dryRun(inputs, deps);
  if (inputs.mode === "BUNDLE") return bundleRun(inputs, deps);
  if (inputs.mode === "TAG") return tagRun(inputs, deps);
  return rollbackRun(inputs, deps);
}

/**
 * ROLLBACK (review C2, B2): only a manifest whose SIGNATURE verifies is trusted for the
 * source->release hash map. Reverts the release-branch copies in reverse order on a separate work
 * branch, and writes a signed ROLLBACK manifest linked to the original by its sha256.
 */
async function rollbackRun(inputs: Inputs, deps: Deps) {
  const lic = await deps.license.check();
  if (!lic.ok) throw new RunBlocked(`blocked by license check: ${lic.reason}`);
  if (!deps.signer) throw new RunBlocked("no signing key configured (Key Vault signer not implemented)");

  let manifestText: string;
  let verdict;
  try {
    manifestText = readFileSync(inputs.manifestPath!, "utf8");
    verdict = verifyDetached(
      manifestText,
      readFileSync(inputs.manifestSigPath!, "utf8").trim(),
      readFileSync(inputs.verifyKeyFile!, "utf8"),
    );
  } catch {
    throw new RunBlocked("cannot read or verify the original manifest, signature or public key");
  }
  if (!verdict.ok) throw new RunBlocked(`original manifest failed verification: ${verdict.reason}`);

  let original: Manifest;
  try {
    original = JSON.parse(manifestText) as Manifest;
  } catch {
    throw new RunBlocked("original manifest is not valid JSON");
  }
  const problems = validateManifest(original);
  if (problems.length > 0) throw new RunBlocked(`original manifest invalid: ${problems.join("; ")}`);
  if (original.mode !== "BUNDLE") throw new RunBlocked("only a BUNDLE manifest can be rolled back");
  if (original.target !== inputs.targetBranch) throw new RunBlocked("manifest target differs from RG_TARGET_BRANCH");

  const unknown = inputs.prIds.filter((id) => !original.items.some((i) => i.pr === id));
  if (unknown.length > 0) throw new RunBlocked(`PR(s) not in the manifest: ${unknown.join(", ")}`);
  const selected = inputs.prIds.length ? original.items.filter((i) => inputs.prIds.includes(i.pr)) : original.items;

  const tip = mustResolve(deps.repo, inputs.targetBranch);
  let resolved: string[];
  try {
    resolved = resolveReleaseCommits(deps.repo, tip, selected);
  } catch (e) {
    if (e instanceof ResolveError) throw new RunBlocked(e.message);
    throw e;
  }
  let result;
  try {
    result = rollback(deps.repo, {
      releaseBranch: tip,
      workBranch: `rg/rollback/${deps.run.buildId}`,
      map: selected.map((it, i) => ({ source: it.sourceCommit, release: resolved[i]! })),
    });
  } catch (e) {
    if (e instanceof RollbackConflictError) throw new RunBlocked(e.message);
    throw e;
  }
  const revertOf = new Map(result.reverts.map((r) => [r.release, r.revert]));

  const manifest: Manifest = {
    schema: "rg-manifest/1",
    mode: "ROLLBACK",
    target: inputs.targetBranch,
    run: {
      buildId: deps.run.buildId,
      requestedBy: { id: deps.run.requestedById, descriptor: deps.run.requestedByDescriptor },
      startedUtc: deps.now().toISOString(),
      agent: deps.run.agent,
      engineVersion: ENGINE_VERSION,
    },
    license: { subscriptionRef: lic.subscriptionRef, mode: lic.mode, claimJws: lic.claimJws },
    items: selected.map((it, i) => ({
      pr: it.pr,
      sourceCommit: it.sourceCommit,
      releaseCommit: resolved[i]!,
      revertCommit: revertOf.get(resolved[i]!)!,
      approvals: [],
      policies: [],
      workItems: [],
      builds: [],
      findings: [],
    })),
    controls: { iso27001_2022: ["A.8.32"], soxItgc: ["change-management"], sodCheck: "not-evaluated" },
    overrides: [],
    rollback: {
      ofManifestSha256: createHash("sha256").update(manifestText).digest("hex"),
      reason: inputs.rollbackReason!,
    },
  };
  const out = validateManifest(manifest);
  if (out.length > 0) throw new RunBlocked(`manifest invalid: ${out.join("; ")}`);
  const bytes = canonicalize(manifest);
  const jws = await signDetached(bytes, deps.signer);
  const files = await finalize(deps, "rollback-manifest", bytes, jws);
  files.push(...(await publishPr(deps, {
    kind: "rollback", branch: `rg/rollback/${deps.run.buildId}`, target: inputs.targetBranch, base: "rollback-manifest",
    bytes, jws, prs: selected.map((i) => i.pr), sod: "not-evaluated", licenseMode: lic.mode, reason: inputs.rollbackReason!,
  })));
  return { files };
}

/**
 * TAG: gated on the license (fail closed). Doc 04 §4 only lists BUNDLE and ROLLBACK as refused on
 * suspend, so whether TAG should stay available when suspended is an OPEN QUESTION for the owner.
 */
async function tagRun(inputs: Inputs, deps: Deps) {
  const lic = await deps.license.check();
  if (!lic.ok) throw new RunBlocked(`blocked by license check: ${lic.reason}`);
  if (!inputs.version || inputs.releasePrId === undefined) throw new RunBlocked("version and release PR required");
  const evidence = await collectAll(deps, inputs.prIds);
  try {
    const result = await createReleaseTag(deps.client, {
      repoId: deps.repoId,
      releaseBranch: inputs.targetBranch,
      releasePrId: inputs.releasePrId,
      version: inputs.version,
      prefix: inputs.tagPrefix,
      notes:
        inputs.tagKind === "rollback"
          ? buildReleaseNotes(inputs.version, evidence).replace(/^Release /, "Rollback of release ")
          : buildReleaseNotes(inputs.version, evidence),
      rollback: inputs.tagKind === "rollback",
    });
    return { files: [write(deps, "tag.json", canonicalize(result))] };
  } catch (e) {
    if (e instanceof TagError) throw new RunBlocked(e.message);
    throw e;
  }
}

/** DRYRUN: no license gate (it stays available when suspended, doc 04 §4), no git writes. */
async function dryRun(inputs: Inputs, deps: Deps) {
  const sourceTip = mustResolve(deps.repo, inputs.sourceBranch);
  const targetTip = resolveRef(deps.repo, inputs.targetBranch) ?? mustResolve(deps.repo, inputs.baseBranch);
  const evidence = await collectAll(deps, inputs.prIds);
  refuseIfAlreadyIn(deps, evidence, targetTip, resolveRef(deps.repo, inputs.targetBranch) ? inputs.targetBranch : inputs.baseBranch);
  const earlier = await findEarlierReleases(deps.client, deps.repoId, inputs.prIds);
  warnEarlier(earlier);
  const plan = buildPlan(deps.repo, sourceTip, targetTip, evidence.map((e) => e.sourceCommit));
  const forecast = forecastAll(deps.repo, targetTip, plan.map((p) => p.sourceCommit));
  const l2 = forecastSequence(deps.repo, targetTip, plan);
  // Predict the BUNDLE separation-of-duties refusal (it is never overridable), so a dry run does not look clean.
  const sodFailing = evidence.filter((e) => sodCheck(deps.run.requestedById, e.approvals) === "fail").map((e) => e.pr);
  const report = {
    schema: "rg-dryrun/1",
    sodFailing,
    targetTip: forecast.targetTip,
    order: plan.map((p) => p.sourceCommit),
    results: forecast.results,
    cumulative: l2,
    findings: evidence.map((e) => ({ pr: e.pr, findings: e.findings })),
  };
  const summary = renderDryRunSummary({ evidence, order: report.order, results: forecast.results, cumulative: l2, targetTip: forecast.targetTip, sodFailing, earlier: earlier.found, earlierChecked: earlier.checked });
  return { files: [write(deps, "dryrun.json", canonicalize(report)), write(deps, "summary.md", summary)] };
}

async function bundleRun(inputs: Inputs, deps: Deps) {
  // 1. Preflight: entitlement before any git or signing operation (fail closed).
  const lic = await deps.license.check();
  if (!lic.ok) throw new RunBlocked(`blocked by license check: ${lic.reason}`);
  if (!deps.signer) throw new RunBlocked("no signing key configured (Key Vault signer not implemented)");

  // 2. Evidence, re-derived from the API.
  const evidence = await collectAll(deps, inputs.prIds);

  // 3. Policy gate. Every finding needs an accepted override (policy `allow` + typed justification).
  const outcome = applyOverrides(evidence, inputs.overrides, inputs.overridePolicy, deps.run.requestedById);
  if (outcome.unresolved.length > 0) {
    throw new RunBlocked(
      `findings need an override (policy: ${inputs.overridePolicy}): ${outcome.unresolved.join("; ")}`,
    );
  }
  // SoD is never overridable by the requester (review B3).
  const sod = evidence.every((e) => sodCheck(deps.run.requestedById, e.approvals) === "pass") ? "pass" : "fail";
  if (sod === "fail") throw new RunBlocked("separation of duties failed: requester is the only approver");

  // 4. Plan and bundle on a separate work branch.
  const sourceTip = mustResolve(deps.repo, inputs.sourceBranch);
  const baseTip = mustResolve(deps.repo, inputs.baseBranch);
  const targetTip = resolveRef(deps.repo, inputs.targetBranch) ?? baseTip;
  refuseIfAlreadyIn(deps, evidence, targetTip, resolveRef(deps.repo, inputs.targetBranch) ? inputs.targetBranch : inputs.baseBranch);
  const warnings = warnEarlier(await findEarlierReleases(deps.client, deps.repoId, inputs.prIds));
  const plan = buildPlan(deps.repo, sourceTip, targetTip, evidence.map((e) => e.sourceCommit));
  const started = deps.now().toISOString();
  let result;
  try {
    result = bundle(deps.repo, {
      baseRef: inputs.baseBranch,
      releaseBranch: inputs.targetBranch,
      workBranch: `rg/work/${deps.run.buildId}`,
      plan,
    });
  } catch (e) {
    if (e instanceof ConflictError) {
      throw new RunBlocked(`conflict applying ${e.sourceCommit}: ${e.paths.join(", ")}`);
    }
    throw e;
  }
  const releaseOf = new Map(result.map.map((m) => [m.source, m.release]));

  // 5. Manifest: canonical, validated, signed.
  const manifest: Manifest = {
    schema: "rg-manifest/1",
    mode: "BUNDLE",
    target: inputs.targetBranch,
    run: {
      buildId: deps.run.buildId,
      requestedBy: { id: deps.run.requestedById, descriptor: deps.run.requestedByDescriptor },
      startedUtc: started,
      agent: deps.run.agent,
      engineVersion: ENGINE_VERSION,
    },
    license: { subscriptionRef: lic.subscriptionRef, mode: lic.mode, claimJws: lic.claimJws },
    items: plan.map((p) => {
      const e = evidence.find((x) => x.sourceCommit === p.sourceCommit)!;
      return {
        pr: e.pr,
        sourceCommit: p.sourceCommit,
        releaseCommit: releaseOf.get(p.sourceCommit)!,
        approvals: e.approvals,
        policies: e.policies,
        workItems: e.workItems,
        builds: e.builds,
        findings: e.findings,
      };
    }),
    controls: { iso27001_2022: ["A.8.32"], soxItgc: ["change-management"], sodCheck: sod },
    overrides: outcome.overrides,
  };
  const problems = validateManifest(manifest);
  if (problems.length > 0) throw new RunBlocked(`manifest invalid: ${problems.join("; ")}`);
  const bytes = canonicalize(manifest);
  const jws = await signDetached(bytes, deps.signer);
  const files = await finalize(deps, "manifest", bytes, jws);
  files.push(...(await publishPr(deps, {
    kind: "release", branch: `rg/work/${deps.run.buildId}`, target: inputs.targetBranch, base: "manifest",
    bytes, jws, prs: plan.map((p) => evidence.find((x) => x.sourceCommit === p.sourceCommit)!.pr), sod, licenseMode: lic.mode, warnings,
  })));
  return { files };
}
