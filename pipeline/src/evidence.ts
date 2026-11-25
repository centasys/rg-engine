import type { AdoClient } from "./ado.js";

/** Review B1: all evidence is derived HERE from the Azure DevOps API, never from hub input. */
export class EvidenceError extends Error {}

export interface Approval {
  id: string;
  displayName: string;
  vote: number;
  isRequired: boolean;
  approved: boolean;
}
export interface PolicyResult {
  configurationId: number;
  type: string;
  status: string;
}
export interface WorkItemEvidence {
  id: number;
  type: string;
  title: string;
  state: string;
  parentId: number | null;
}
export const FINDING_CODES = [
  "no-approval",
  "policy-not-approved",
  "no-linked-work-item",
  "required-reviewer-missing",
] as const;
export interface Finding {
  code: (typeof FINDING_CODES)[number];
  detail: string;
}
export interface PrEvidence {
  pr: number;
  sourceCommit: string;
  createdBy: { id: string; displayName: string };
  title: string;
  approvals: Approval[];
  policies: PolicyResult[];
  workItems: WorkItemEvidence[];
  builds: unknown[];
  findings: Finding[];
}

interface RawPr {
  pullRequestId: number;
  status: string;
  title: string;
  createdBy: { id: string; displayName: string };
  lastMergeCommit?: { commitId: string };
  repository: { project: { id: string } };
  reviewers?: Array<{ id: string; displayName: string; vote: number; isRequired?: boolean }>;
}

export const POLICY_EVALUATIONS_API_VERSION = "7.1-preview.1";
const SHA = /^[0-9a-f]{40}$/;
// ADO vote values: 10 approved, 5 approved with suggestions, 0 none, -5 waiting, -10 rejected.
const APPROVE_MIN = 5;

export async function collectPrEvidence(client: AdoClient, repoId: string, prId: number): Promise<PrEvidence> {
  const repo = encodeURIComponent(repoId);
  const pr = await client.get<RawPr>(`git/repositories/${repo}/pullrequests/${prId}`);
  if (pr.pullRequestId !== prId) throw new EvidenceError("PR id mismatch in API response");
  if (pr.status !== "completed") throw new EvidenceError(`PR ${prId} is not completed`);
  const sourceCommit = pr.lastMergeCommit?.commitId ?? "";
  if (!SHA.test(sourceCommit)) throw new EvidenceError(`PR ${prId} has no merge commit`);

  const approvals: Approval[] = (pr.reviewers ?? []).map((r) => ({
    id: r.id,
    displayName: r.displayName,
    vote: r.vote,
    isRequired: r.isRequired === true,
    approved: r.vote >= APPROVE_MIN,
  }));

  // Verified against Microsoft Learn (7.1): this endpoint exists only as `7.1-preview.1`, the artifactId
  // is vstfs:///CodeReview/CodeReviewId/{projectId}/{pullRequestId}, and a record carries the policy's
  // id as `configuration.id` (there is no top-level configurationId).
  const evals = await client.get<{ value?: Array<{ status: string; configuration?: { id?: number; type?: { displayName?: string } } }> }>(
    "policy/evaluations",
    { artifactId: `vstfs:///CodeReview/CodeReviewId/${pr.repository.project.id}/${prId}` },
    POLICY_EVALUATIONS_API_VERSION,
  );
  const policies: PolicyResult[] = (evals.value ?? []).map((e) => {
    const id = e.configuration?.id;
    if (typeof id !== "number") throw new EvidenceError(`PR ${prId}: a policy evaluation has no configuration id`);
    return { configurationId: id, type: e.configuration?.type?.displayName ?? "unknown", status: e.status };
  });

  const workItems = await collectWorkItems(client, repo, prId);

  const findings: Finding[] = [];
  if (!approvals.some((a) => a.approved)) findings.push({ code: "no-approval", detail: "no approving vote" });
  for (const a of approvals) {
    if (a.isRequired && !a.approved) findings.push({ code: "required-reviewer-missing", detail: a.displayName });
  }
  for (const p of policies) {
    if (p.status !== "approved" && p.status !== "notApplicable") {
      findings.push({ code: "policy-not-approved", detail: `${p.type}: ${p.status}` });
    }
  }
  if (workItems.length === 0) findings.push({ code: "no-linked-work-item", detail: "no work item linked to the pull request" });

  return {
    pr: prId,
    sourceCommit,
    createdBy: { id: pr.createdBy.id, displayName: pr.createdBy.displayName },
    title: pr.title,
    approvals,
    policies,
    workItems,
    builds: [],
    findings,
  };
}

async function collectWorkItems(client: AdoClient, repo: string, prId: number): Promise<WorkItemEvidence[]> {
  const linked = await client.get<{ value?: Array<{ id: string | number }> }>(
    `git/repositories/${repo}/pullRequests/${prId}/workitems`,
  );
  const ids = (linked.value ?? []).map((w) => Number(w.id)).filter(Number.isSafeInteger);
  if (ids.length === 0) return [];
  const res = await client.get<{
    value?: Array<{
      id: number;
      fields: Record<string, string>;
      relations?: Array<{ rel: string; url: string }>;
    }>;
  }>("wit/workitems", { ids: ids.join(","), $expand: "relations" });
  return (res.value ?? []).map((w) => {
    const parent = (w.relations ?? []).find((r) => r.rel === "System.LinkTypes.Hierarchy-Reverse");
    const m = parent ? /\/workItems\/(\d+)$/i.exec(parent.url) : null;
    return {
      id: w.id,
      type: w.fields["System.WorkItemType"] ?? "",
      title: w.fields["System.Title"] ?? "",
      state: w.fields["System.State"] ?? "",
      parentId: m ? Number(m[1]) : null,
    };
  });
}

/**
 * Separation of duties (ADR-6, review B3): the requester must not be the only approver.
 * `approverIds` are approvers of the release PR (or of a bundled PR); the requester's own vote
 * never counts. Returns "pass" only if at least one different person approved.
 */
export function sodCheck(requesterId: string, approvals: Approval[]): "pass" | "fail" {
  return approvals.some((a) => a.approved && a.id !== requesterId) ? "pass" : "fail";
}
