import { describe, expect, it } from "vitest";
import { AdoClient, type FetchLike } from "../src/ado.js";
import type { PrEvidence } from "../src/evidence.js";
import { buildReleaseNotes, createReleaseTag, nextRollbackTag, TagError, type TagParams } from "../src/tag.js";

const COMMIT = "c".repeat(40);
const OTHER = "d".repeat(40);
const TAGOBJ = "e".repeat(40);

interface State {
  prStatus?: string;
  prTarget?: string;
  refs: Record<string, string>; // refs/tags/x -> object id
  annotated: Record<string, string>; // tag object id -> commit
  createsRef?: boolean; // does POST annotatedtags also create the ref?
  posts: Array<{ path: string; body: unknown }>;
}

function fakeAdo(s: State) {
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    const ok = (v: unknown) => ({ ok: true, status: 200, json: async () => v });
    const miss = { ok: false, status: 404, json: async () => ({}) };
    if (init.method === "POST") {
      const body = JSON.parse(init.body ?? "null");
      s.posts.push({ path: u.pathname, body });
      if (u.pathname.endsWith("/annotatedtags")) {
        s.annotated[TAGOBJ] = body.taggedObject.objectId;
        if (s.createsRef) s.refs[`refs/tags/${body.name}`] = TAGOBJ;
        return ok({ objectId: TAGOBJ });
      }
      if (u.pathname.endsWith("/refs")) {
        for (const r of body) s.refs[r.name] = r.newObjectId;
        return ok({ value: body.map(() => ({ success: true })) });
      }
    }
    if (/\/pullrequests\/\d+$/.test(u.pathname)) {
      return ok({
        pullRequestId: Number(u.pathname.split("/").pop()),
        status: s.prStatus ?? "completed",
        targetRefName: s.prTarget ?? "refs/heads/release/v2.4.0",
        lastMergeCommit: { commitId: COMMIT },
      });
    }
    if (u.pathname.endsWith("/refs")) {
      const f = `refs/${u.searchParams.get("filter")}`;
      return ok({ value: Object.entries(s.refs).filter(([n]) => n.startsWith(f)).map(([name, objectId]) => ({ name, objectId })) });
    }
    const m = /\/annotatedtags\/(\w+)$/.exec(u.pathname);
    if (m && s.annotated[m[1]!]) return ok({ taggedObject: { objectId: s.annotated[m[1]!] } });
    return miss;
  };
  return new AdoClient("https://dev.azure.com/org", "proj", "tok", fetchFn);
}

const params = (over: Partial<TagParams> = {}): TagParams => ({
  repoId: "repo",
  releaseBranch: "release/v2.4.0",
  releasePrId: 99,
  version: "2.4.0",
  prefix: "v",
  notes: "Release 2.4.0\n\nnotes",
  ...over,
});
const state = (over: Partial<State> = {}): State => ({ refs: {}, annotated: {}, posts: [], ...over });

describe("TAG: create", () => {
  it("creates an annotated tag on the release PR merge commit, then the ref when needed", async () => {
    const s = state();
    const r = await createReleaseTag(fakeAdo(s), params({ manifestDigest: "abc123" }));
    expect(r).toEqual({ tag: "v2.4.0", commit: COMMIT, created: true });
    const tagPost = s.posts.find((p) => p.path.endsWith("/annotatedtags"))!.body as { name: string; message: string; taggedObject: { objectId: string } };
    expect(tagPost.taggedObject.objectId).toBe(COMMIT);
    expect(tagPost.message).toContain("Manifest-Signature-Digest: sha256:abc123");
    expect(s.refs["refs/tags/v2.4.0"]).toBe(TAGOBJ);
  });
  it("does not create a duplicate ref when the API already created it", async () => {
    const s = state({ createsRef: true });
    await createReleaseTag(fakeAdo(s), params());
    expect(s.posts.filter((p) => p.path.endsWith("/refs"))).toHaveLength(0);
  });
});

describe("TAG: tags are never moved", () => {
  it("is idempotent when the tag already points at the right commit", async () => {
    const s = state({ refs: { "refs/tags/v2.4.0": TAGOBJ }, annotated: { [TAGOBJ]: COMMIT } });
    expect(await createReleaseTag(fakeAdo(s), params())).toMatchObject({ created: false });
    expect(s.posts).toHaveLength(0);
  });
  it("fails loudly when the tag exists on a different commit", async () => {
    const s = state({ refs: { "refs/tags/v2.4.0": TAGOBJ }, annotated: { [TAGOBJ]: OTHER } });
    await expect(createReleaseTag(fakeAdo(s), params())).rejects.toThrow(/different commit/);
    expect(s.posts).toHaveLength(0);
  });
  it("treats a lightweight tag on a different commit the same way", async () => {
    const s = state({ refs: { "refs/tags/v2.4.0": OTHER } });
    await expect(createReleaseTag(fakeAdo(s), params())).rejects.toThrow(TagError);
  });
  it("refuses when the version exists in another form (bare or v-prefixed)", async () => {
    const s = state({ refs: { "refs/tags/2.4.0": OTHER } });
    await expect(createReleaseTag(fakeAdo(s), params())).rejects.toThrow(/already tagged as 2\.4\.0/);
  });
  it("does not confuse v2.4.0 with v2.4.01 (exact ref match)", async () => {
    const s = state({ refs: { "refs/tags/v2.4.01": OTHER } });
    expect((await createReleaseTag(fakeAdo(s), params())).created).toBe(true);
  });
});

describe("TAG: preconditions", () => {
  it("requires a completed release PR that targets the release branch", async () => {
    await expect(createReleaseTag(fakeAdo(state({ prStatus: "active" })), params())).rejects.toThrow(/not completed/);
    await expect(createReleaseTag(fakeAdo(state({ prTarget: "refs/heads/main" })), params())).rejects.toThrow(/does not target/);
  });
});

describe("TAG: rollback kind", () => {
  it("creates the next numbered rollback tag and does not refuse because the release tag exists", async () => {
    const s = state({
      refs: { "refs/tags/v2.4.0": TAGOBJ, "refs/tags/v2.4.0-rollback.1": "9".repeat(40) },
      annotated: { [TAGOBJ]: OTHER, ["9".repeat(40)]: OTHER },
    });
    const r = await createReleaseTag(fakeAdo(s), params({ rollback: true }));
    expect(r).toEqual({ tag: "v2.4.0-rollback.2", commit: COMMIT, created: true });
    expect((s.posts.find((p) => p.path.endsWith("/annotatedtags"))!.body as { name: string }).name).toBe("v2.4.0-rollback.2");
  });
  it("is idempotent: a rollback tag already on this commit is reused", async () => {
    const s = state({ refs: { "refs/tags/v2.4.0-rollback.1": TAGOBJ }, annotated: { [TAGOBJ]: COMMIT } });
    expect(await createReleaseTag(fakeAdo(s), params({ rollback: true }))).toEqual({
      tag: "v2.4.0-rollback.1",
      commit: COMMIT,
      created: false,
    });
    expect(s.posts).toHaveLength(0);
  });
  it("starts at rollback.1", async () => {
    expect((await createReleaseTag(fakeAdo(state()), params({ rollback: true }))).tag).toBe("v2.4.0-rollback.1");
  });
});

describe("rollback tags and notes", () => {
  it("numbers rollback tags sequentially and ignores look-alikes", () => {
    expect(nextRollbackTag(["v1.0.0"], "v1.0.0")).toBe("v1.0.0-rollback.1");
    expect(nextRollbackTag(["v1.0.0-rollback.1", "v1.0.0-rollback.3", "v1.0.01-rollback.9"], "v1.0.0")).toBe("v1.0.0-rollback.4");
  });
  const ev = (pr: number, title: string, type?: string): PrEvidence => ({
    pr, sourceCommit: COMMIT, createdBy: { id: "u", displayName: "Dev" }, title,
    approvals: [], policies: [], builds: [], findings: [],
    workItems: type ? [{ id: pr * 10, type, title: "t", state: "Done", parentId: null }] : [],
  });
  it("groups by work item type, sorts by PR, and flattens hostile titles to one line", () => {
    const notes = buildReleaseNotes("2.4.0", [ev(2, "Add thing", "Feature"), ev(1, "Fix\n$(rm -rf /)\n# heading", "Bug"), ev(3, "Chore")]);
    expect(notes.startsWith("Release 2.4.0")).toBe(true);
    expect(notes).toContain("Bug\n- #1 Fix $(rm -rf /) # heading (Dev) [WI 10]");
    expect(notes.indexOf("Bug")).toBeLessThan(notes.indexOf("Feature"));
    expect(notes).toContain("Other\n- #3 Chore (Dev)");
    expect(notes.split("\n").filter((l) => l.startsWith("# "))).toEqual([]);
  });
});
