import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AdoClient, type FetchLike } from "../src/ado.js";
import { InputError } from "../src/errors.js";
import { parseInputs } from "../src/inputs.js";
import { adoPublisher } from "../src/publish.js";
import { validateManifest } from "../src/manifest.js";
import { RunBlocked, failClosedGate, runEngine, type Deps, type LicenseGate } from "../src/run.js";
import { localSigner } from "../src/sign.js";
import { createRepo, type Fixture } from "./fixture.js";

let fx: Fixture;
const tmp: string[] = [];
afterEach(() => {
  fx?.cleanup();
  while (tmp.length) rmSync(tmp.pop()!, { recursive: true, force: true });
});

const activeGate: LicenseGate = {
  check: async () => ({ ok: true, mode: "active", subscriptionRef: "sub-1", claimJws: "a.b.c" }),
};
const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = publicKey.export({ type: "spki", format: "pem" }).toString();

/** Two PRs on `dev`, each approved by someone other than the requester. */
function scenario(opts: { approver?: string; workItems?: boolean; env?: Record<string, string> } = {}) {
  fx = createRepo();
  fx.write("a.txt", "a0\n");
  fx.write("b.txt", "b0\n");
  fx.commit("base");
  fx.git("checkout", "-q", "-b", "dev");
  fx.write("a.txt", "a1\n");
  const c1 = fx.commit("pr1");
  fx.write("b.txt", "b1\n");
  const c2 = fx.commit("pr2");
  const commits: Record<number, string> = { 1: c1, 2: c2 };
  const approver = opts.approver ?? "approver";

  const fetchFn: FetchLike = async (url) => {
    const json = (v: unknown) => ({ ok: true, status: 200, json: async () => v });
    const pr = /pullrequests\/(\d)(?:\?|$)/.exec(url);
    if (pr) {
      const id = Number(pr[1]);
      return json({
        pullRequestId: id,
        status: "completed",
        title: `PR ${id}`,
        createdBy: { id: "author", displayName: "Author" },
        lastMergeCommit: { commitId: commits[id] },
        repository: { project: { id: "proj" } },
        reviewers: [{ id: approver, displayName: "Approver", vote: 10, isRequired: false }],
      });
    }
    if (url.includes("policy/evaluations")) return json({ value: [] });
    if (/pullRequests\/\d\/workitems/.test(url)) return json({ value: opts.workItems === false ? [] : [{ id: "9" }] });
    if (url.includes("wit/workitems")) {
      return json({ value: [{ id: 9, fields: { "System.WorkItemType": "Bug", "System.Title": "t", "System.State": "Done" } }] });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const outDir = mkdtempSync(join(tmpdir(), "rg-out-"));
  tmp.push(outDir);
  const deps: Deps = {
    repo: fx.dir,
    repoId: "repo",
    client: new AdoClient("https://dev.azure.com/org", "proj", "tok", fetchFn),
    license: activeGate,
    signer: localSigner("kv-test", privateKey),
    outDir,
    now: () => new Date("2024-06-01T00:00:00Z"),
    run: { buildId: 55, requestedById: "requester", requestedByDescriptor: "aad.req", agent: "agent-1" },
  };
  const inputs = parseInputs({
    RG_MODE: "BUNDLE",
    RG_SOURCE_BRANCH: "dev",
    RG_TARGET_BRANCH: "release/v1",
    RG_BASE_BRANCH: "main",
    RG_PR_IDS: "2,1", // deliberately out of order
    ...opts.env,
  });
  return { deps, inputs, outDir, commits };
}

function verifyViaCli(manifest: string, jws: string) {
  const keyFile = join(mkdtempSync(join(tmpdir(), "rg-key-")), "pub.pem");
  tmp.push(join(keyFile, ".."));
  writeFileSync(keyFile, pem);
  return spawnSync("node", [join(__dirname, "../dist/cli.js"), "verify", manifest, jws, keyFile], { encoding: "utf8" });
}

describe("M1 exit: end-to-end BUNDLE then verify", () => {
  it("produces a signed manifest that verify accepts, and rejects a tampered one", async () => {
    const { deps, inputs, outDir, commits } = scenario();
    const { files } = await runEngine(inputs, deps);
    const [manifestPath, jwsPath] = files as [string, string];

    const m = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(m.items.map((i: { pr: number }) => i.pr)).toEqual([1, 2]); // topological, not request order
    expect(m.items[0].sourceCommit).toBe(commits[1]);
    expect(m.items[0].releaseCommit).not.toBe(commits[1]);
    expect(m.controls.sodCheck).toBe("pass");
    expect(m.run.buildId).toBe(55);
    // release branch untouched, work branch has the commits (C9)
    expect(fx.git("rev-parse", "release/v1")).toBe(fx.git("rev-parse", "main"));
    expect(fx.git("rev-list", "--count", "main..rg/work/55")).toBe("2");

    expect(verifyViaCli(manifestPath, jwsPath).status).toBe(0);

    m.items[0].approvals = [{ id: "forged", approved: true }];
    const tampered = join(outDir, "tampered.json");
    writeFileSync(tampered, JSON.stringify(m));
    const bad = verifyViaCli(tampered, jwsPath);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("FAILED");
  });
});

describe("fail closed", () => {
  it("blocks BUNDLE when the license check fails, before touching git", async () => {
    const { deps, inputs } = scenario();
    await expect(runEngine(inputs, { ...deps, license: failClosedGate })).rejects.toThrow(/license/);
    expect(fx.git("branch", "--list", "rg/work/*")).toBe("");
  });
  it("blocks when no signer is configured", async () => {
    const { deps, inputs } = scenario();
    const { signer: _omit, ...noSigner } = deps;
    void _omit;
    await expect(runEngine(inputs, noSigner)).rejects.toThrow(/signing key/);
  });
  it("blocks when the requester is the only approver (B3)", async () => {
    const { deps, inputs } = scenario({ approver: "requester" });
    await expect(runEngine(inputs, deps)).rejects.toThrow(RunBlocked);
    expect(fx.git("branch", "--list", "rg/work/*")).toBe("");
  });
  it("blocks on findings (no linked work item) until overrides exist", async () => {
    const { deps, inputs } = scenario({ workItems: false });
    await expect(runEngine(inputs, deps)).rejects.toThrow(/override/);
  });
});

describe("overrides end to end", () => {
  const overrides = JSON.stringify([{ pr: 1, code: "no-linked-work-item", justification: "Hotfix approved by CAB-1234" }]);
  const policy = { RG_OVERRIDE_POLICY: "allow", RG_OVERRIDES: overrides };

  it("policy allow: proceeds, records the override in the SIGNED manifest, attributed to the pipeline requester", async () => {
    const { deps, inputs } = scenario({ workItems: false, env: { ...policy, RG_OVERRIDES: JSON.stringify([
      { pr: 1, code: "no-linked-work-item", justification: "Hotfix approved by CAB-1234" },
      { pr: 2, code: "no-linked-work-item", justification: "Hotfix approved by CAB-1234" },
    ]) } });
    const { files } = await runEngine(inputs, deps);
    const m = JSON.parse(readFileSync(files[0]!, "utf8"));
    expect(m.overrides).toHaveLength(2);
    expect(m.overrides[0]).toEqual({ finding: "pr-1:no-linked-work-item", by: "requester", justification: "Hotfix approved by CAB-1234" });
    expect(verifyViaCli(files[0]!, files[1]!).status).toBe(0);
  });
  it("policy deny (the default): a typed override is not enough", async () => {
    const { deps, inputs } = scenario({ workItems: false, env: { RG_OVERRIDES: overrides } });
    await expect(runEngine(inputs, deps)).rejects.toThrow(/policy: deny/);
  });
  it("policy require-second-approver is not implemented and fails closed", async () => {
    const { deps, inputs } = scenario({ workItems: false, env: { ...policy, RG_OVERRIDE_POLICY: "require-second-approver" } });
    await expect(runEngine(inputs, deps)).rejects.toThrow(RunBlocked);
  });
  it("a partial override still blocks (PR 2 has an uncovered finding)", async () => {
    const { deps, inputs } = scenario({ workItems: false, env: policy });
    await expect(runEngine(inputs, deps)).rejects.toThrow(/PR 2: no-linked-work-item/);
    expect(fx.git("branch", "--list", "rg/work/*")).toBe("");
  });
  it("separation of duties cannot be overridden even with policy allow", async () => {
    const { deps, inputs } = scenario({ approver: "requester", env: { RG_OVERRIDE_POLICY: "allow" } });
    await expect(runEngine(inputs, deps)).rejects.toThrow(/separation of duties/);
  });
});

describe("ROLLBACK", () => {
  const tmpFile = (name: string, content: string) => {
    const d = mkdtempSync(join(tmpdir(), "rg-rb-"));
    tmp.push(d);
    const f = join(d, name);
    writeFileSync(f, content);
    return f;
  };

  /** BUNDLE, then the release PR "completes" in the chosen way, then return ROLLBACK helpers. */
  async function released(how: "ff" | "rebase" | "squash" = "ff", scen: Parameters<typeof scenario>[0] = {}) {
    const s = scenario(scen);
    const { files } = await runEngine(s.inputs, s.deps);
    fx.git("checkout", "-q", "release/v1");
    if (how === "ff") fx.git("merge", "--ff-only", "-q", "rg/work/55");
    if (how === "rebase") {
      fx.git("cherry-pick", ...fx.git("rev-list", "--reverse", "release/v1..rg/work/55").split("\n"));
    }
    if (how === "squash") {
      fx.git("merge", "--squash", "-q", "rg/work/55");
      fx.git("commit", "-q", "--no-edit");
    }
    const keyFile = tmpFile("pub.pem", pem);
    const outDir = mkdtempSync(join(tmpdir(), "rg-out2-"));
    tmp.push(outDir);
    const env = (extra: Record<string, string> = {}) => ({
      RG_MODE: "ROLLBACK",
      RG_SOURCE_BRANCH: "dev",
      RG_TARGET_BRANCH: "release/v1",
      RG_MANIFEST_PATH: files[0]!,
      RG_MANIFEST_SIG_PATH: files[1]!,
      RG_VERIFY_KEY_FILE: keyFile,
      RG_ROLLBACK_REASON: "Regression found in production",
      ...extra,
    });
    const deps: Deps = { ...s.deps, outDir, run: { ...s.deps.run, buildId: 56 } };
    return { files, env, deps, outDir, keyFile };
  }

  it("fast-forward completion: reverts the release copies, writes a signed manifest linked to the original", async () => {
    const r = await released("ff");
    const releaseBefore = fx.git("rev-parse", "release/v1");
    const { files } = await runEngine(parseInputs(r.env()), r.deps);
    expect(fx.read("a.txt")).toBe("a0\n");
    expect(fx.read("b.txt")).toBe("b0\n");
    expect(fx.git("rev-parse", "release/v1")).toBe(releaseBefore); // release branch itself untouched (C9)

    const m = JSON.parse(readFileSync(files[0]!, "utf8"));
    expect(m.mode).toBe("ROLLBACK");
    expect(m.items.map((i: { pr: number }) => i.pr)).toEqual([1, 2]);
    expect(m.items.every((i: { revertCommit: string }) => /^[0-9a-f]{40}$/.test(i.revertCommit))).toBe(true);
    expect(m.rollback.reason).toBe("Regression found in production");
    expect(m.rollback.ofManifestSha256).toBe(createHash("sha256").update(readFileSync(r.files[0]!, "utf8")).digest("hex"));
    expect(m.controls.sodCheck).toBe("not-evaluated");
    expect(verifyViaCli(files[0]!, files[1]!).status).toBe(0);
  });

  it("rebase completion: finds the rewritten commits by their cherry-pick trailer (C2)", async () => {
    const r = await released("rebase");
    await runEngine(parseInputs(r.env()), r.deps);
    expect(fx.read("a.txt")).toBe("a0\n");
    expect(fx.read("b.txt")).toBe("b0\n");
  });

  it("squash completion: refuses, because a partial rollback is impossible", async () => {
    const r = await released("squash");
    await expect(runEngine(parseInputs(r.env()), r.deps)).rejects.toThrow(/squashed into one commit/);
  });

  it("can roll back a subset of PRs", async () => {
    const r = await released("ff");
    const { files } = await runEngine(parseInputs(r.env({ RG_PR_IDS: "2" })), r.deps);
    expect(fx.read("b.txt")).toBe("b0\n"); // PR 2 reverted
    expect(fx.read("a.txt")).toBe("a1\n"); // PR 1 kept
    expect(JSON.parse(readFileSync(files[0]!, "utf8")).items).toHaveLength(1);
  });

  it("refuses a PR that is not in the manifest", async () => {
    const r = await released("ff");
    await expect(runEngine(parseInputs(r.env({ RG_PR_IDS: "9" })), r.deps)).rejects.toThrow(/not in the manifest/);
  });

  it("refuses a tampered original manifest (B2): the signature is checked before anything is trusted", async () => {
    const r = await released("ff");
    const m = JSON.parse(readFileSync(r.files[0]!, "utf8"));
    m.items[0].releaseCommit = "f".repeat(40);
    const forged = tmpFile("forged.json", JSON.stringify(m));
    await expect(runEngine(parseInputs(r.env({ RG_MANIFEST_PATH: forged })), r.deps)).rejects.toThrow(/failed verification/);
    expect(fx.git("branch", "--list", "rg/rollback/*")).toBe("");
  });

  it("refuses when the public key is not the signer's", async () => {
    const r = await released("ff");
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString();
    await expect(runEngine(parseInputs(r.env({ RG_VERIFY_KEY_FILE: tmpFile("o.pem", other) })), r.deps)).rejects.toThrow(RunBlocked);
  });

  it("refuses a manifest for a different target branch", async () => {
    const r = await released("ff");
    fx.git("branch", "release/v2", "release/v1");
    await expect(runEngine(parseInputs(r.env({ RG_TARGET_BRANCH: "release/v2" })), r.deps)).rejects.toThrow(/target differs/);
  });

  it("blocks cleanly when a later change makes the revert conflict", async () => {
    const r = await released("ff");
    fx.write("a.txt", "a2 changed later\n");
    fx.commit("later change on the release branch");
    await expect(runEngine(parseInputs(r.env()), r.deps)).rejects.toThrow(/conflicts/);
    expect(fx.git("status", "--porcelain")).toBe("");
  });

  it("requires a typed reason, and fails closed on license and signer", async () => {
    const r = await released("ff");
    expect(() => parseInputs(r.env({ RG_ROLLBACK_REASON: "" }))).toThrow(InputError);
    expect(() => parseInputs(r.env({ RG_ROLLBACK_REASON: "see $(System.AccessToken) ok" }))).toThrow(InputError);
    await expect(runEngine(parseInputs(r.env()), { ...r.deps, license: failClosedGate })).rejects.toThrow(/license/);
    const { signer: _s, ...noSigner } = r.deps;
    void _s;
    await expect(runEngine(parseInputs(r.env()), noSigner)).rejects.toThrow(/signing key/);
    expect(fx.git("branch", "--list", "rg/rollback/*")).toBe("");
  });

  it("a rollback manifest without its link to the original is invalid", () => {
    const m = {
      schema: "rg-manifest/1", mode: "ROLLBACK", target: "t",
      run: { buildId: 1 }, license: { mode: "active" }, items: [{ pr: 1, sourceCommit: "a".repeat(40), releaseCommit: "b".repeat(40) }],
      controls: { sodCheck: "not-evaluated" }, overrides: [],
    };
    const errs = validateManifest(m);
    expect(errs.join()).toMatch(/ofManifestSha256/);
    expect(errs.join()).toMatch(/reason/);
    expect(errs.join()).toMatch(/revertCommit/);
  });
});

describe("DRYRUN", () => {
  it("writes a forecast report without a license gate and without touching branches", async () => {
    const { deps, outDir } = scenario();
    const inputs = parseInputs({
      RG_MODE: "DRYRUN",
      RG_SOURCE_BRANCH: "dev",
      RG_TARGET_BRANCH: "main",
      RG_PR_IDS: "1,2",
    });
    const { files } = await runEngine(inputs, { ...deps, license: failClosedGate });
    const report = JSON.parse(readFileSync(files[0]!, "utf8"));
    expect(report.results.map((r: { status: string }) => r.status)).toEqual(["clean", "clean"]);
    expect(files[0]).toContain(outDir);
    expect(execFileSync("git", ["branch", "--list", "rg/*"], { cwd: fx.dir, encoding: "utf8" })).toBe("");
  });
});

describe("a PR that was already released", () => {
  /** The engine never touches the release branch: the cherry-picked copies arrive when the release PR is completed (merge commit). */
  const completeReleasePr = () => {
    fx.git("checkout", "-q", "release/v1");
    fx.git("merge", "--no-ff", "-q", "-m", "complete release PR", "rg/work/55");
  };
  it("a second BUNDLE into the same release branch is refused in terms of PR numbers, before anything is changed", async () => {
    const { deps, inputs } = scenario();
    await runEngine(inputs, deps);
    completeReleasePr();
    const second = { ...inputs, prIds: [1] };
    const err = await runEngine(second, { ...deps, run: { ...deps.run, buildId: 56 } }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(RunBlocked);
    expect((err as Error).message).toContain("pull request(s) #1 already in release/v1");
    expect(execFileSync("git", ["branch", "--list", "rg/work/56"], { cwd: fx.dir, encoding: "utf8" })).toBe("");
  });
  it("a DRYRUN of PRs the release branch already has is refused the same way", async () => {
    const { deps, inputs } = scenario();
    await runEngine(inputs, deps);
    completeReleasePr();
    const dry = parseInputs({ RG_MODE: "DRYRUN", RG_SOURCE_BRANCH: "dev", RG_TARGET_BRANCH: "release/v1", RG_PR_IDS: "1,2" });
    await expect(runEngine(dry, deps)).rejects.toThrow("#1, #2 already in release/v1");
  });
  it("a PR an earlier release PR bundled elsewhere is only a warning: the run still succeeds and the summary says so", async () => {
    const { deps } = scenario();
    const earlierPr = { pullRequestId: 30, status: "completed", sourceRefName: "refs/heads/rg/work/9", targetRefName: "refs/heads/release/old",
      description: "Release bundle for x.\n\nPull requests: !1" };
    const base = deps.client as unknown as { get: AdoClient["get"] };
    const patched = Object.assign(Object.create(deps.client), {
      get: (path: string, q?: Record<string, string | number>, v?: string) =>
        path.endsWith("/pullrequests") ? Promise.resolve({ value: [earlierPr] }) : base.get.call(deps.client, path, q, v),
    });
    const dry = parseInputs({ RG_MODE: "DRYRUN", RG_SOURCE_BRANCH: "dev", RG_TARGET_BRANCH: "release/new", RG_BASE_BRANCH: "main", RG_PR_IDS: "1,2" });
    const { files } = await runEngine(dry, { ...deps, client: patched });
    expect(readFileSync(files[1]!, "utf8")).toContain("* #1: bundled by release pull request #30 into release/old (completed).");
  });
});

describe("signature self-check and immutable evidence storage", () => {
  const memStore = () => {
    const puts: Array<{ name: string; content: string; type: string }> = [];
    return {
      puts,
      store: {
        put: async (name: string, content: Buffer, type: string) => {
          puts.push({ name, content: content.toString("utf8"), type });
          return {
            url: `https://a.blob.core.windows.net/c/${name}`, name, sha256: createHash("sha256").update(content).digest("hex"),
            bytes: content.length, etag: "e", versionId: "v", immutabilityMode: "Locked", immutableUntil: "2033-01-01T00:00:00Z",
          };
        },
      },
    };
  };
  it("uploads manifest and signature, and writes a receipt", async () => {
    const { deps, inputs, outDir } = scenario();
    const m = memStore();
    const { files } = await runEngine(inputs, { ...deps, publicKey, evidence: m.store });
    expect(files.map((f) => basename(f))).toEqual(["manifest.json", "manifest.jws", "manifest.receipt.json"]);
    expect(m.puts.map((p) => p.name)).toEqual([
      expect.stringMatching(/^manifests\/2024-06-01\/build-55-[0-9a-f]{12}\/manifest\.json$/),
      expect.stringMatching(/^manifests\/2024-06-01\/build-55-[0-9a-f]{12}\/manifest\.jws$/),
    ]);
    expect(m.puts[0]!.content).toBe(readFileSync(join(outDir, "manifest.json"), "utf8"));
    expect(JSON.parse(readFileSync(join(outDir, "manifest.receipt.json"), "utf8"))).toHaveLength(2);
  });
  it("a signing key that does not match the public key stops the run before anything is stored", async () => {
    const { deps, inputs } = scenario();
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey;
    const m = memStore();
    await expect(runEngine(inputs, { ...deps, publicKey: other, evidence: m.store })).rejects.toThrow(/self-check/);
    expect(m.puts).toHaveLength(0);
  });
  it("a storage failure fails the run instead of returning success", async () => {
    const { deps, inputs } = scenario();
    const evidence = { put: async () => { throw new Error("not protected"); } };
    await expect(runEngine(inputs, { ...deps, evidence })).rejects.toThrow(/not protected/);
  });
  it("without a store configured nothing is uploaded and the two files are returned as before", async () => {
    const { deps, inputs } = scenario();
    expect((await runEngine(inputs, deps)).files).toHaveLength(2);
  });
});

describe("F-3: push the work branch and open the release PR", () => {
  function withRemote() {
    const s = scenario();
    const bare = mkdtempSync(join(tmpdir(), "rg-bare-"));
    tmp.push(bare);
    execFileSync("git", ["init", "-q", "--bare", bare]);
    fx.git("remote", "add", "origin", bare);
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    const client = new AdoClient("https://dev.azure.com/org", "proj", "secret-token", async (url, init) => {
      posts.push({ url, body: JSON.parse(init.body ?? "{}") });
      return { ok: true, status: 201, json: async () => ({ pullRequestId: 77 }) };
    });
    const publisher = adoPublisher({ repo: fx.dir, repoId: "repo-id", client, token: "secret-token" });
    return { ...s, bare, posts, publisher };
  }
  const bareGit = (bare: string, ...a: string[]) => execFileSync("git", ["--git-dir", bare, ...a], { encoding: "utf8" }).trimEnd();

  it("pushes the branch with the manifest committed AFTER the release commits, and opens the PR", async () => {
    const { deps, inputs, outDir, bare, posts, publisher } = withRemote();
    const { files } = await runEngine(inputs, { ...deps, publisher });

    const m = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8"));
    const tip = bareGit(bare, "rev-parse", "rg/work/55");
    // the pushed manifest is byte-identical to the local one
    expect(bareGit(bare, "show", `${tip}:release-manifests/build-55/manifest.json`)).toBe(readFileSync(join(outDir, "manifest.json"), "utf8"));
    expect(bareGit(bare, "show", `${tip}:release-manifests/build-55/manifest.jws`)).toBe(readFileSync(join(outDir, "manifest.jws"), "utf8"));
    // every release commit in the manifest is still in the pushed history, untouched
    for (const it of m.items) expect(() => bareGit(bare, "merge-base", "--is-ancestor", it.releaseCommit, tip)).not.toThrow();
    expect(bareGit(bare, "rev-parse", `${tip}~1`)).toBe(m.items[1].releaseCommit);

    // the first release branch is published unchanged (it is the PR's target), at the base commit
    expect(bareGit(bare, "rev-parse", "release/v1")).toBe(fx.git("rev-parse", "main"));
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toContain("/git/repositories/repo-id/pullrequests");
    const body = posts[0]!.body;
    expect(body.sourceRefName).toBe("refs/heads/rg/work/55");
    expect(body.targetRefName).toBe("refs/heads/release/v1");
    expect(String(body.description)).toContain("!1, !2");
    expect(String(body.description)).toContain("NOT squash");
    expect(String(body.description)).toContain("Manifest sha256:");
    expect(JSON.stringify(body)).not.toContain("secret-token");
    // never auto-complete, never add reviewers, never bypass policy
    for (const k of ["autoCompleteSetBy", "completionOptions", "reviewers", "isDraft"]) expect(body).not.toHaveProperty(k);

    expect(JSON.parse(readFileSync(files.find((f) => basename(f) === "release-pr.json")!, "utf8"))).toMatchObject({ prId: 77, kind: "release" });
  });

  it("is not published unless a publisher is configured", async () => {
    const { deps, inputs, bare } = withRemote();
    await runEngine(inputs, deps);
    expect(bareGit(bare, "branch", "--list")).toBe("");
  });

  it("a failed push fails the run, with no token in the message, and opens no PR", async () => {
    const { deps, inputs, posts } = withRemote();
    fx.git("remote", "set-url", "origin", join(tmpdir(), "does-not-exist-" + Date.now()));
    const client = new AdoClient("https://dev.azure.com/org", "proj", "secret-token", async (url, init) => {
      posts.push({ url, body: JSON.parse(init.body ?? "{}") });
      return { ok: true, status: 201, json: async () => ({ pullRequestId: 1 }) };
    });
    const publisher = adoPublisher({ repo: fx.dir, repoId: "r", client, token: "secret-token" });
    const err = await runEngine(inputs, { ...deps, publisher }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("secret-token");
    expect(posts).toHaveLength(0);
  });

  it("refuses unsafe branch names and evidence paths", async () => {
    const { publisher } = withRemote();
    const base = { targetBranch: "release/v1", title: "t", description: "d" };
    await expect(publisher.publish({ ...base, workBranch: "x; rm -rf /", files: [] })).rejects.toThrow(/unsafe branch/);
    await expect(publisher.publish({ ...base, workBranch: "rg/work/1", files: [{ path: "../evil.txt", content: "x" }] })).rejects.toThrow(/unsafe evidence path/);
    await expect(publisher.publish({ ...base, workBranch: "rg/work/1", files: [{ path: "src/app.ts", content: "x" }] })).rejects.toThrow(/unsafe evidence path/);
  });

  it("truncates an oversize description to the Azure DevOps limit", async () => {
    const { publisher, posts } = withRemote();
    fx.git("checkout", "-q", "-b", "rg/work/9");
    await publisher.publish({ workBranch: "rg/work/9", targetBranch: "release/v1", title: "t", description: "x".repeat(9000), files: [{ path: "release-manifests/build-9/manifest.json", content: "{}" }] });
    expect(String(posts[0]!.body.description).length).toBe(4000);
  });
});
