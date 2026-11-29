import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AdoClient } from "./ado.js";
import { git } from "./git.js";

/**
 * Publishes the work branch and opens the release pull request (finding F-3). What it does NOT do,
 * by decision: no force push, no auto-complete, no reviewers added, no policy bypass. A human
 * approves and completes the release PR under the branch policies.
 *
 *  - The signed manifest and signature are committed to the work branch under
 *    `release-manifests/<name>/` so the evidence travels with the code. The commits listed in the
 *    manifest are untouched (the evidence commit is added AFTER them).
 *  - The push authenticates with an `Authorization: bearer` header passed through the environment
 *    of the git process, never on the command line and never in the remote URL.
 *  - The branch is created with a plain (non-forced) push: an existing branch of the same name
 *    makes the push fail, which is the safe outcome.
 */
export interface PublishRequest {
  workBranch: string;
  targetBranch: string;
  title: string;
  description: string;
  /** Files to commit, relative to the repo root, e.g. release-manifests/build-5/manifest.json */
  files: Array<{ path: string; content: string }>;
}

export interface Publisher {
  publish(req: PublishRequest): Promise<{ prId: number }>;
}

const SAFE_BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
const SAFE_PATH = /^release-manifests\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
export const PR_DESCRIPTION_LIMIT = 4000;

export function adoPublisher(opts: { repo: string; repoId: string; client: AdoClient; token: string; remote?: string }): Publisher {
  const remote = opts.remote ?? "origin";
  return {
    async publish(req) {
      if (!SAFE_BRANCH.test(req.workBranch) || !SAFE_BRANCH.test(req.targetBranch)) throw new Error("unsafe branch name");
      for (const f of req.files) if (!SAFE_PATH.test(f.path)) throw new Error("unsafe evidence path");

      for (const f of req.files) {
        const p = join(opts.repo, f.path);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, f.content, "utf8");
      }
      git(opts.repo, ["add", "--", ...req.files.map((f) => f.path)]);
      git(opts.repo, ["commit", "-q", "-m", `chore(release): evidence manifest for ${req.workBranch}`]);

      // The header lives only in this child process's environment.
      const env = {
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraheader",
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: bearer ${opts.token}`,
      };
      // A pull request needs its target on the server. A first release branch exists only locally (created from the base,
      // with no change of its own), so publish it, unchanged, before the work branch. An existing one is never touched.
      const onServer = git(opts.repo, ["ls-remote", "--heads", remote, `refs/heads/${req.targetBranch}`], { env });
      const local = git(opts.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${req.targetBranch}`], { allowFail: true });
      if (!onServer && local) git(opts.repo, ["push", remote, `refs/heads/${req.targetBranch}:refs/heads/${req.targetBranch}`], { env });
      git(opts.repo, ["push", remote, `refs/heads/${req.workBranch}:refs/heads/${req.workBranch}`], { env });

      const pr = await opts.client.post<{ pullRequestId?: number }>(`git/repositories/${encodeURIComponent(opts.repoId)}/pullrequests`, {
        sourceRefName: `refs/heads/${req.workBranch}`,
        targetRefName: `refs/heads/${req.targetBranch}`,
        title: req.title.slice(0, 400),
        description: req.description.slice(0, PR_DESCRIPTION_LIMIT),
      });
      if (!Number.isInteger(pr.pullRequestId) || (pr.pullRequestId as number) < 1) throw new Error("Azure DevOps did not return a pull request id");
      return { prId: pr.pullRequestId as number };
    },
  };
}

/** Plain-text summary for the PR. Contains PR numbers and facts from the manifest only. */
export function releaseDescription(opts: {
  kind: "release" | "rollback";
  target: string;
  buildId: number;
  prs: number[];
  sod: string;
  licenseMode: string;
  manifestSha256: string;
  reason?: string;
  /** Advisory notes (for example a pull request an earlier release already bundled). Kept for the reviewer and the auditor. */
  warnings?: string[];
}): string {
  const lines = [
    opts.kind === "release" ? `Release bundle for \`${opts.target}\` (build ${opts.buildId}).` : `Rollback for \`${opts.target}\` (build ${opts.buildId}).`,
    "",
    `Pull requests: ${opts.prs.map((p) => `!${p}`).join(", ") || "none"}`,
    `Separation of duties: ${opts.sod}`,
    `License mode: ${opts.licenseMode}`,
    `Manifest sha256: ${opts.manifestSha256}`,
    ...(opts.reason ? ["", `Reason: ${opts.reason}`] : []),
    ...(opts.warnings?.length ? ["", "Warnings:", ...opts.warnings.map((w) => `* ${w}`)] : []),
    "",
    "The signed manifest is committed on this branch under `release-manifests/`.",
    "**Complete this PR with a merge commit or a rebase, NOT squash.** Squashing replaces the original commits, so a single change could no longer be rolled back on its own.",
    "This PR is not set to auto-complete: review it and complete it under your branch policies.",
  ];
  return lines.join("\n");
}
