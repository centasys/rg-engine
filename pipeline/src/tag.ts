import { AdoError, type AdoClient } from "./ado.js";
import type { PrEvidence } from "./evidence.js";

/**
 * TAG mode (doc 06 §2, ADR-9). Rules:
 * - Tag the FINAL commit on the release branch: the merge commit of the completed release PR.
 * - Annotated tags only, created through the Git REST API (no push).
 * - Never move or overwrite a tag. Exists on the same commit -> idempotent success.
 *   Exists elsewhere, or the version exists in any other form -> fail loudly.
 * Endpoint shapes are from memory: (verify) against a live sandbox org.
 */
export class TagError extends Error {}

const NULL_OID = "0".repeat(40);
const SHA = /^[0-9a-f]{40}$/;

export function tagNameFor(prefix: string, version: string): string {
  return `${prefix}${version}`;
}

/** Rollback runs get their own tag so the history stays truthful: v1.2.3-rollback.<n>. */
export function nextRollbackTag(existingTagNames: string[], tagName: string): string {
  const re = new RegExp(`^${tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-rollback\\.(\\d+)$`);
  const used = existingTagNames.map((t) => re.exec(t)?.[1]).filter((n): n is string => !!n).map(Number);
  return `${tagName}-rollback.${used.length ? Math.max(...used) + 1 : 1}`;
}

const oneLine = (s: string, max = 200) => s.replace(/\s+/g, " ").trim().slice(0, max);

/** Notes come from re-derived evidence only (never browser input). Titles are treated as inert text. */
export function buildReleaseNotes(version: string, evidence: PrEvidence[]): string {
  const groups = new Map<string, string[]>();
  for (const e of [...evidence].sort((a, b) => a.pr - b.pr)) {
    const types = [...new Set(e.workItems.map((w) => w.type || "Other"))];
    const line = `- #${e.pr} ${oneLine(e.title)} (${oneLine(e.createdBy.displayName, 80)})${
      e.workItems.length ? ` [${e.workItems.map((w) => `WI ${w.id}`).join(", ")}]` : ""
    }`;
    for (const t of types.length ? types : ["Other"]) groups.set(t, [...(groups.get(t) ?? []), line]);
  }
  const body = [...groups.keys()]
    .sort()
    .map((t) => `${t}\n${groups.get(t)!.join("\n")}`)
    .join("\n\n");
  return `Release ${version}\n\n${body || "No bundled pull requests recorded."}`;
}

interface Ref {
  name: string;
  objectId: string;
}

async function findTagRef(client: AdoClient, repo: string, name: string): Promise<Ref | null> {
  const res = await client.get<{ value?: Ref[] }>(`git/repositories/${repo}/refs`, { filter: `tags/${name}` });
  return (res.value ?? []).find((r) => r.name === `refs/tags/${name}`) ?? null;
}

/** Peels an annotated tag to its commit; a lightweight tag's object id already is the commit. */
async function peel(client: AdoClient, repo: string, objectId: string): Promise<string> {
  try {
    const t = await client.get<{ taggedObject?: { objectId: string } }>(
      `git/repositories/${repo}/annotatedtags/${objectId}`,
    );
    return t.taggedObject?.objectId ?? objectId;
  } catch (e) {
    if (e instanceof AdoError) return objectId;
    throw e;
  }
}

export interface TagParams {
  repoId: string;
  releaseBranch: string;
  releasePrId: number;
  version: string;
  prefix: string;
  notes: string;
  /** With the `dossier` flag: sha256 of the detached signature, recorded in the tag message. */
  manifestDigest?: string;
  /** Tag a rollback: the name becomes <tag>-rollback.<n>, and an existing one on this commit is reused. */
  rollback?: boolean;
}
export interface TagResult {
  tag: string;
  commit: string;
  created: boolean;
}

export async function createReleaseTag(client: AdoClient, p: TagParams): Promise<TagResult> {
  const repo = encodeURIComponent(p.repoId);
  let tag = tagNameFor(p.prefix, p.version);

  // 1. The release PR must be completed, target the release branch, and have a merge commit.
  const pr = await client.get<{
    pullRequestId: number;
    status: string;
    targetRefName: string;
    lastMergeCommit?: { commitId: string };
  }>(`git/repositories/${repo}/pullrequests/${p.releasePrId}`);
  if (pr.pullRequestId !== p.releasePrId) throw new TagError("release PR id mismatch in API response");
  if (pr.status !== "completed") throw new TagError(`release PR ${p.releasePrId} is not completed`);
  if (pr.targetRefName !== `refs/heads/${p.releaseBranch}`) {
    throw new TagError(`release PR ${p.releasePrId} does not target ${p.releaseBranch}`);
  }
  const commit = pr.lastMergeCommit?.commitId ?? "";
  if (!SHA.test(commit)) throw new TagError("release PR has no merge commit");

  if (p.rollback) {
    // Rollback tags are numbered. Re-running for the same commit reuses its tag (idempotent).
    const list = await client.get<{ value?: Ref[] }>(`git/repositories/${repo}/refs`, {
      filter: `tags/${tag}-rollback.`,
    });
    const refs = list.value ?? [];
    for (const r of refs) {
      if ((await peel(client, repo, r.objectId)) === commit) {
        return { tag: r.name.replace(/^refs\/tags\//, ""), commit, created: false };
      }
    }
    tag = nextRollbackTag(refs.map((r) => r.name.replace(/^refs\/tags\//, "")), tag);
  } else {
    // 2. Never move a tag; refuse if the version already exists in any form.
    const existing = await findTagRef(client, repo, tag);
    if (existing) {
      const target = await peel(client, repo, existing.objectId);
      if (target === commit) return { tag, commit, created: false };
      throw new TagError(`tag ${tag} already exists on a different commit; refusing to move it`);
    }
    for (const alt of new Set([p.version, `v${p.version}`])) {
      if (alt !== tag && (await findTagRef(client, repo, alt))) {
        throw new TagError(`version already tagged as ${alt}; refusing to create ${tag}`);
      }
    }
  }

  // 3. Create the annotated tag object, then make sure the ref exists.
  const message = `${p.notes}${p.manifestDigest ? `\n\nManifest-Signature-Digest: sha256:${p.manifestDigest}` : ""}\n`;
  const created = await client.post<{ objectId: string }>(`git/repositories/${repo}/annotatedtags`, {
    name: tag,
    message,
    taggedObject: { objectId: commit },
  });
  if (!SHA.test(created.objectId ?? "")) throw new TagError("tag creation returned no object id");

  if (!(await findTagRef(client, repo, tag))) {
    const r = await client.post<{ value?: Array<{ success: boolean }> }>(`git/repositories/${repo}/refs`, [
      { name: `refs/tags/${tag}`, oldObjectId: NULL_OID, newObjectId: created.objectId },
    ]);
    if (!r.value?.every((v) => v.success)) throw new TagError(`could not create ref for ${tag}`);
  }
  return { tag, commit, created: true };
}
