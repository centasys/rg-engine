import { describe, expect, it } from "vitest";
import { AdoClient, AdoError, type FetchLike } from "../src/ado.js";
import { collectPrEvidence, EvidenceError, sodCheck } from "../src/evidence.js";

const SHA = "a".repeat(40);
const user = (id: string, vote: number, isRequired = false) => ({ id, displayName: `U-${id}`, vote, isRequired });

function fake(routes: Record<string, unknown>, seen: string[] = []): FetchLike {
  return async (url, init) => {
    seen.push(`${url}|${init.headers.Authorization}`);
    const hit = Object.keys(routes).find((k) => url.includes(k));
    return hit
      ? { ok: true, status: 200, json: async () => routes[hit] }
      : { ok: false, status: 404, json: async () => ({ secret: "do-not-echo" }) };
  };
}

const goodRoutes = (over: Record<string, unknown> = {}) => ({
  "pullrequests/7": {
    pullRequestId: 7,
    status: "completed",
    title: '$(rm -rf /) "quoted"',
    createdBy: { id: "author", displayName: "Author" },
    lastMergeCommit: { commitId: SHA },
    repository: { project: { id: "proj-guid" } },
    reviewers: [user("rev1", 10, true), user("rev2", 0)],
  },
  "policy/evaluations": { value: [{ status: "approved", configuration: { id: 1, type: { displayName: "Minimum number of reviewers" } } }] },
  "pullRequests/7/workitems": { value: [{ id: "42" }] },
  "wit/workitems": {
    value: [
      {
        id: 42,
        fields: { "System.WorkItemType": "Bug", "System.Title": "Fix", "System.State": "Done" },
        relations: [{ rel: "System.LinkTypes.Hierarchy-Reverse", url: "https://dev.azure.com/o/_apis/wit/workItems/10" }],
      },
    ],
  },
  ...over,
});

const client = (routes: Record<string, unknown>, seen?: string[]) =>
  new AdoClient("https://dev.azure.com/org", "My Project", "tok-123", fake(routes, seen));

describe("B1: evidence is derived from the API", () => {
  it("collects approvals, policies, work items with parent, and no findings when all is well", async () => {
    const ev = await collectPrEvidence(client(goodRoutes()), "repo1", 7);
    expect(ev.sourceCommit).toBe(SHA);
    expect(ev.approvals.filter((a) => a.approved).map((a) => a.id)).toEqual(["rev1"]);
    expect(ev.workItems).toEqual([{ id: 42, type: "Bug", title: "Fix", state: "Done", parentId: 10 }]);
    expect(ev.policies[0]?.type).toBe("Minimum number of reviewers");
    expect(ev.findings).toEqual([]);
  });

  it("regression (first live sandbox run): policy evaluations use the preview api-version and configuration.id", async () => {
    const seen: string[] = [];
    const ev = await collectPrEvidence(client(goodRoutes(), seen), "repo1", 7);
    const call = seen.find((s) => s.includes("policy/evaluations"))!;
    expect(call).toContain("api-version=7.1-preview.1");
    expect(call).toContain("artifactId=vstfs%3A%2F%2F%2FCodeReview%2FCodeReviewId%2Fproj-guid%2F7");
    expect(seen.filter((s) => !s.includes("policy/evaluations")).every((s) => !s.includes("preview"))).toBe(true);
    expect(ev.policies[0]?.configurationId).toBe(1);
    // A record without configuration.id is refused rather than recorded as a bogus policy.
    const bad = goodRoutes({ "policy/evaluations": { value: [{ status: "approved" }] } });
    await expect(collectPrEvidence(client(bad), "repo1", 7)).rejects.toThrow(/no configuration id/);
  });

  it("keeps hostile PR titles as inert data", async () => {
    const ev = await collectPrEvidence(client(goodRoutes()), "repo1", 7);
    expect(ev.title).toBe('$(rm -rf /) "quoted"');
  });

  it("raises findings for missing approval, failed policy and no work item", async () => {
    const routes = goodRoutes({
      "pullrequests/7": {
        pullRequestId: 7,
        status: "completed",
        title: "t",
        createdBy: { id: "a", displayName: "A" },
        lastMergeCommit: { commitId: SHA },
        repository: { project: { id: "p" } },
        reviewers: [user("r", 0, true)],
      },
      "policy/evaluations": { value: [{ status: "rejected", configuration: { id: 2 } }] },
      "pullRequests/7/workitems": { value: [] },
    });
    const codes = (await collectPrEvidence(client(routes), "repo1", 7)).findings.map((f) => f.code).sort();
    expect(codes).toEqual(["no-approval", "no-linked-work-item", "policy-not-approved", "required-reviewer-missing"]);
  });

  it("refuses PRs that are not completed or lack a merge commit", async () => {
    const base = { pullRequestId: 7, title: "t", createdBy: { id: "a", displayName: "A" }, repository: { project: { id: "p" } } };
    await expect(collectPrEvidence(client(goodRoutes({ "pullrequests/7": { ...base, status: "active" } })), "r", 7)).rejects.toThrow(EvidenceError);
    await expect(collectPrEvidence(client(goodRoutes({ "pullrequests/7": { ...base, status: "completed" } })), "r", 7)).rejects.toThrow(/merge commit/);
  });
});

describe("client hygiene", () => {
  it("sends the token only as a Bearer header, never in the URL", async () => {
    const seen: string[] = [];
    await collectPrEvidence(client(goodRoutes(), seen), "repo1", 7);
    for (const s of seen) {
      const [url, auth] = s.split("|") as [string, string];
      expect(url).not.toContain("tok-123");
      expect(auth).toBe("Bearer tok-123");
    }
  });
  it("errors carry status and path only: no token, no response body", async () => {
    try {
      await client({}).get("git/repositories/x");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(AdoError);
      expect((e as Error).message).not.toMatch(/tok-123|do-not-echo/);
    }
  });
  it("rejects non-https collection URIs and empty tokens", () => {
    expect(() => new AdoClient("http://dev.azure.com/org", "p", "t")).toThrow();
    expect(() => new AdoClient("https://dev.azure.com/org", "p", "")).toThrow();
  });
});

describe("B3: separation of duties", () => {
  const a = (id: string, vote: number) => ({ id, displayName: id, vote, isRequired: false, approved: vote >= 5 });
  it("fails when the requester is the only approver", () => expect(sodCheck("me", [a("me", 10)])).toBe("fail"));
  it("passes when someone else approved", () => expect(sodCheck("me", [a("me", 10), a("you", 5)])).toBe("pass"));
  it("fails with no approvals, or only rejections", () => {
    expect(sodCheck("me", [])).toBe("fail");
    expect(sodCheck("me", [a("you", -10)])).toBe("fail");
  });
});
