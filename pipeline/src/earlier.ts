import type { AdoClient } from "./ado.js";
import type { PrEvidence } from "./evidence.js";
import { git } from "./git.js";

/**
 * Pull requests that have already been through a release.
 *
 * Two different questions, answered two different ways:
 *  1. Is the change ALREADY IN the branch this release starts from? That is a hard stop (`alreadyInTarget`): applying it
 *     again would produce an empty or conflicting cherry-pick. A release branch holds cherry-picked COPIES of the
 *     source commits, so "is an ancestor" is not enough; the `-x` trailer names the original (the same lookup rollback uses).
 *  2. Was the PR bundled by an EARLIER release PR somewhere else? That is only a warning (`findEarlierReleases`): it can be
 *     deliberate (a hotfix going to two supported release lines), but an auditor should see it.
 */

const SAFE_BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
const PICKED = /\(cherry picked from commit ([0-9a-f]{40})\)/g;

/** The PRs whose source commit is already in `tip`, either as itself or as a cherry-picked copy. */
export function alreadyInTarget(repo: string, evidence: Array<Pick<PrEvidence, "pr" | "sourceCommit">>, tip: string): number[] {
  const picked = new Set<string>();
  const log = git(repo, ["log", tip, "--grep=cherry picked from commit", "--format=%B"], { allowFail: true });
  for (const m of log.matchAll(PICKED)) picked.add(m[1]!);
  return evidence
    .filter((e) => picked.has(e.sourceCommit) || git(repo, ["rev-list", "-n", "1", e.sourceCommit, `^${tip}`]) === "")
    .map((e) => e.pr);
}

/** Reads the PR numbers out of the line the engine writes into every release PR description (`Pull requests: !1, !2`). */
export function parseBundledPrs(description: string): number[] {
  const line = description.split("\n").find((l) => l.startsWith("Pull requests: "));
  if (!line) return [];
  return [...line.matchAll(/!([1-9]\d{0,9})\b/g)].map((m) => Number(m[1]));
}

export interface EarlierRelease {
  pr: number;
  releasePr: number;
  target: string;
  state: "open" | "completed";
}

interface RawPr {
  pullRequestId?: number;
  status?: string;
  sourceRefName?: string;
  targetRefName?: string;
  description?: string;
}

const PAGE = 200;
const MAX_PAGES = 5;

/**
 * Release PRs created by this engine (`rg/work/<build>` source branch, not abandoned, not a rollback) that listed any of
 * `prIds`. Advisory: if the list cannot be read, `checked` is false and nothing is claimed either way.
 */
export async function findEarlierReleases(client: AdoClient, repoId: string, prIds: number[]): Promise<{ found: EarlierRelease[]; checked: boolean }> {
  const wanted = new Set(prIds);
  const found: EarlierRelease[] = [];
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await client.get<{ value?: RawPr[] }>(`git/repositories/${repoId}/pullrequests`, {
        "searchCriteria.status": "all",
        $top: PAGE,
        $skip: page * PAGE,
      });
      const rows = res.value ?? [];
      for (const r of rows) {
        if (!r.sourceRefName?.startsWith("refs/heads/rg/work/") || r.status === "abandoned" || !Number.isInteger(r.pullRequestId)) continue;
        const desc = r.description ?? "";
        if (desc.startsWith("Rollback")) continue;
        const target = (r.targetRefName ?? "").replace(/^refs\/heads\//, "");
        if (!SAFE_BRANCH.test(target)) continue;
        for (const pr of parseBundledPrs(desc)) {
          if (wanted.has(pr)) found.push({ pr, releasePr: r.pullRequestId as number, target, state: r.status === "completed" ? "completed" : "open" });
        }
      }
      if (rows.length < PAGE) break;
    }
  } catch {
    return { found: [], checked: false };
  }
  return { found, checked: true };
}

export const earlierText = (e: EarlierRelease) =>
  `!${e.pr} was already bundled by release pull request !${e.releasePr} into ${e.target} (${e.state === "completed" ? "completed" : "still open"}).`;
