import { createSign, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueLicenseClaim, type ClaimDecision } from "@rg/license-claim";
import { afterEach, describe, expect, it } from "vitest";
import { collectDevHashes, gateFromEnv, portalLicenseGate, type GateConfig } from "../src/gate.js";
import { failClosedGate } from "../src/run.js";
import { createRepo, type Fixture } from "./fixture.js";

const ORG = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-11-15T00:00:00Z");
const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);
const opts = { issuer: "rg-portal", audience: "rg-engine" };

const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
const signer = (key = privateKey) => ({
  kid: "kv-1",
  sign: async (input: Uint8Array) => createSign("SHA256").update(input).sign({ key, dsaEncoding: "ieee-p1363" }),
});
const decision = (over: Partial<ClaimDecision> = {}): ClaimDecision => ({
  outcome: "active", subscriptionRef: "sub:abc", plan: "enterprise", flags: ["bundle"], allowWrite: true, allowDryRun: true, ...over,
});
const claimFor = (d: Partial<ClaimDecision> = {}, org = ORG, key = privateKey, at = NOW) =>
  issueLicenseClaim(decision(d), org, signer(key), at, opts) as Promise<string>;

const dirs: string[] = [];
let fx: Fixture | undefined;
afterEach(() => {
  fx?.cleanup(); fx = undefined;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmpCache = () => {
  const d = mkdtempSync(join(tmpdir(), "rg-lic-"));
  dirs.push(d);
  return join(d, "nested", "license.json");
};

/** Writes arbitrary cache content into a fresh directory and returns the file path. */
const seedCache = (content: string) => {
  const d = mkdtempSync(join(tmpdir(), "rg-seed-"));
  dirs.push(d);
  const f = join(d, "license.json");
  writeFileSync(f, content);
  return f;
};

type Reply ={ status: number; body?: unknown } | Error | "hang";
function gate(reply: () => Reply | Promise<Reply>, over: Partial<GateConfig> = {}) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const cfg: GateConfig = {
    portalUrl: "https://portal.example.com", publicKeyPem: pem, ...opts, expectedOrg: ORG,
    identityToken: async () => "id-token-SECRET", devHashes: () => ["h1", "h2"], now: () => NOW,
    fetchFn: async (url, init) => {
      calls.push({ url, headers: init.headers, body: init.body });
      const r = await reply();
      if (r === "hang") return new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
      if (r instanceof Error) throw r;
      return { status: r.status, json: async () => r.body };
    },
    ...over,
  };
  return { gate: portalLicenseGate(cfg), calls };
}

describe("online decisions", () => {
  it("accepts a valid write claim and reports the mode and claim for the manifest", async () => {
    const claim = await claimFor();
    const { gate: g } = gate(() => ({ status: 200, body: { claim } }));
    expect(await g.check()).toEqual({ ok: true, mode: "active", subscriptionRef: "sub:abc", claimJws: claim });
  });
  it("maps grace and trial through to the manifest", async () => {
    for (const outcome of ["grace", "trial"] as const) {
      const claim = await claimFor({ outcome });
      expect(await gate(() => ({ status: 200, body: { claim } })).gate.check()).toMatchObject({ ok: true, mode: outcome });
    }
  });
  it("sends only the developer hashes: no org, repo or PR data, and the token only as a Bearer header", async () => {
    const { gate: g, calls } = gate(async () => ({ status: 200, body: { claim: await claimFor() } }));
    await g.check();
    expect(calls[0]!.url).toBe("https://portal.example.com/api/v1/entitlement"); // Functions prefixes routes with /api
    expect(JSON.parse(calls[0]!.body)).toEqual({ devHashes: ["h1", "h2"] });
    expect(calls[0]!.body).not.toContain(ORG);
    expect(calls[0]!.headers.authorization).toBe("Bearer id-token-SECRET");
    expect(calls[0]!.url + calls[0]!.body).not.toContain("SECRET");
  });
  it("blocks a read-only (suspended or limit-exceeded) claim for write operations", async () => {
    const claim = await claimFor({ outcome: "suspended", allowWrite: false });
    const r = await gate(() => ({ status: 200, body: { claim } })).gate.check();
    expect(r).toMatchObject({ ok: false });
    expect(r.ok === false && r.reason).toContain("does not permit");
  });
  it("blocks when the portal answers without a claim, showing only a cleaned reason", async () => {
    const r = await gate(() => ({ status: 200, body: { reason: "trial expired\n\u0007\u001b[31mred" } })).gate.check();
    expect(r).toEqual({ ok: false, reason: "not entitled: trial expired   [31mred" });
  });
  it("rejects a claim for a different organization, a forged signature, wrong issuer and audience", async () => {
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const cases = [
      await claimFor({}, "55555555-5555-4555-8555-555555555555"),
      await claimFor({}, ORG, other.privateKey),
      (await issueLicenseClaim(decision(), ORG, signer(), NOW, { issuer: "evil", audience: "rg-engine" }))!,
      (await issueLicenseClaim(decision(), ORG, signer(), NOW, { issuer: "rg-portal", audience: "other" }))!,
    ];
    for (const claim of cases) {
      expect(await gate(() => ({ status: 200, body: { claim } })).gate.check()).toMatchObject({ ok: false });
    }
  });
  it("rejects an expired online claim (a replayed old response)", async () => {
    const stale = await claimFor({}, ORG, privateKey, hours(-3));
    expect(await gate(() => ({ status: 200, body: { claim: stale } })).gate.check()).toMatchObject({ ok: false });
  });
  it("blocks on an unreadable or non-string claim", async () => {
    expect(await gate(() => ({ status: 200, body: { claim: 123 } })).gate.check()).toMatchObject({ ok: false });
    expect(await gate(() => ({ status: 200, body: { claim: "garbage" } })).gate.check()).toMatchObject({ ok: false });
  });
});

describe("authentication failures never fall back to the cache", () => {
  for (const status of [400, 401, 403, 404]) {
    it(`HTTP ${status} blocks even with a valid cached claim`, async () => {
      const cacheFile = tmpCache();
      const good = gate(async () => ({ status: 200, body: { claim: await claimFor() } }), { cacheFile });
      expect((await good.gate.check()).ok).toBe(true); // primes the cache
      const bad = gate(() => ({ status }), { cacheFile });
      expect(await bad.gate.check()).toMatchObject({ ok: false });
    });
  }
  it("blocks when the pipeline identity cannot be obtained", async () => {
    const r = await gate(() => ({ status: 200 }), { identityToken: async () => { throw new Error("no oidc"); } }).gate.check();
    expect(r).toMatchObject({ ok: false });
  });
});

describe("portal unreachable: the 72-hour signed cache", () => {
  async function primed(at = NOW) {
    const cacheFile = tmpCache();
    const claim = await claimFor({}, ORG, privateKey, at);
    await gate(() => ({ status: 200, body: { claim } }), { cacheFile, now: () => at }).gate.check();
    return cacheFile;
  }
  const down: Record<string, Reply> = {
    "network error": new Error("ECONNREFUSED"),
    "HTTP 500": { status: 500 },
    "HTTP 503": { status: 503 },
    "HTTP 429": { status: 429 },
  };

  for (const [name, reply] of Object.entries(down)) {
    it(`${name}: honors the cached claim as grace`, async () => {
      const cacheFile = await primed();
      const r = await gate(() => reply, { cacheFile, now: () => hours(5) }).gate.check();
      expect(r).toMatchObject({ ok: true, mode: "grace", subscriptionRef: "sub:abc" });
    });
  }
  it("writes the cache with owner-only permissions", async () => {
    const cacheFile = await primed();
    expect(existsSync(cacheFile)).toBe(true);
    if (process.platform !== "win32") expect(statSync(cacheFile).mode & 0o077).toBe(0);
  });
  it("fails closed once the 72 hours have passed", async () => {
    const cacheFile = await primed();
    expect(await gate(() => new Error("down"), { cacheFile, now: () => hours(73) }).gate.check()).toMatchObject({ ok: false });
  });
  it("fails closed with no cache configured, a missing one, or a corrupt one", async () => {
    expect(await gate(() => new Error("down")).gate.check()).toMatchObject({ ok: false });
    expect(await gate(() => new Error("down"), { cacheFile: tmpCache() }).gate.check()).toMatchObject({ ok: false });
    for (const content of ["{not json", "{}", JSON.stringify({ claim: 42 }), JSON.stringify({ claim: "a.b.c" })]) {
      const cacheFile = seedCache(content);
      expect(await gate(() => new Error("down"), { cacheFile }).gate.check(), content).toMatchObject({ ok: false });
    }
  });
  it("a tampered cache cannot extend the window or change the org", async () => {
    const cacheFile = await primed();
    const claim = JSON.parse(readFileSync(cacheFile, "utf8")).claim as string;
    const [h, p, s] = claim.split(".") as [string, string, string];
    const forged = JSON.parse(Buffer.from(p, "base64url").toString());
    forged.offlineUntil += 30 * 86400;
    writeFileSync(cacheFile, JSON.stringify({ claim: `${h}.${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${s}` }));
    expect(await gate(() => new Error("down"), { cacheFile, now: () => hours(100) }).gate.check()).toMatchObject({ ok: false });
  });
  it("a cache from another organization is useless", async () => {
    const otherOrg = await claimFor({}, "55555555-5555-4555-8555-555555555555");
    const cacheFile = seedCache(JSON.stringify({ claim: otherOrg }));
    expect(await gate(() => new Error("down"), { cacheFile, now: () => hours(2) }).gate.check()).toMatchObject({ ok: false });
  });
  it("never caches a denial or a read-only claim, so it cannot be honored later", async () => {
    const cacheFile = tmpCache();
    const ro = await claimFor({ outcome: "suspended", allowWrite: false });
    await gate(() => ({ status: 200, body: { claim: ro } }), { cacheFile }).gate.check();
    expect(existsSync(cacheFile)).toBe(false);
  });
  it("times out a hanging portal and then uses the cache", async () => {
    const cacheFile = await primed();
    const r = await gate(() => "hang", { cacheFile, now: () => hours(2), timeoutMs: 30 }).gate.check();
    expect(r).toMatchObject({ ok: true, mode: "grace" });
  });
  it("a cache write failure never fails a licensed run", async () => {
    const claim = await claimFor();
    const r = await gate(() => ({ status: 200, body: { claim } }), { cacheFile: join(tmpdir(), "x\0bad", "c.json") }).gate.check();
    expect(r.ok).toBe(true);
  });
});

describe("configuration", () => {
  it("accepts only a plain https portal URL", () => {
    for (const bad of ["http://portal.example.com", "https://u:p@portal.example.com", "https://portal.example.com/?x=1", "ftp://x", "nope"]) {
      expect(() => gate(() => ({ status: 200 }), { portalUrl: bad })).toThrow();
    }
  });
});

describe("collectDevHashes", () => {
  it("hashes distinct commit authors with the org id: no emails leave the agent", () => {
    fx = createRepo();
    fx.write("a.txt", "1");
    fx.commit("one", new Date().toISOString()); // the fixture default (2024) is outside the 30-day window
    fx.write("a.txt", "2");
    fx.git("-c", "user.email=Second@Example.com", "-c", "user.name=B", "commit", "-q", "-am", "two");
    fx.write("a.txt", "3");
    fx.git("-c", "user.email=second@example.com", "-c", "user.name=B2", "commit", "-q", "-am", "three"); // same person, different case
    const hashes = collectDevHashes(fx.dir, ORG);
    expect(hashes).toHaveLength(2);
    expect(hashes.every((h) => /^[0-9a-f]{32}$/.test(h))).toBe(true);
    expect(JSON.stringify(hashes)).not.toContain("example.com");
    expect(collectDevHashes(fx.dir, "another-org")).not.toEqual(hashes); // salted by org
  });
  it("ignores commits older than the window", () => {
    fx = createRepo();
    fx.write("a.txt", "1");
    fx.commit("ancient", "2020-01-01T00:00:00Z");
    expect(collectDevHashes(fx.dir, ORG)).toEqual([]);
  });
});

describe("gateFromEnv", () => {
  const keyFile = () => {
    const d = mkdtempSync(join(tmpdir(), "rg-key-"));
    dirs.push(d);
    const f = join(d, "portal.pem");
    writeFileSync(f, pem);
    return f;
  };
  const full = () => ({
    RG_PORTAL_URL: "https://portal.example.com", RG_PORTAL_PUBLIC_KEY_FILE: keyFile(),
    RG_IDENTITY_TOKEN: "tok", SYSTEM_COLLECTIONID: ORG,
  });
  it("fails closed unless every piece is configured", () => {
    expect(gateFromEnv({}, ".")).toBe(failClosedGate);
    for (const missing of ["RG_PORTAL_URL", "RG_PORTAL_PUBLIC_KEY_FILE", "RG_IDENTITY_TOKEN", "SYSTEM_COLLECTIONID"]) {
      const env: Record<string, string | undefined> = full();
      delete env[missing];
      expect(gateFromEnv(env, "."), missing).toBe(failClosedGate);
    }
  });
  it("fails closed for a malformed org id, an unreadable key or a non-https URL", () => {
    expect(gateFromEnv({ ...full(), SYSTEM_COLLECTIONID: "my-org" }, ".")).toBe(failClosedGate);
    expect(gateFromEnv({ ...full(), RG_PORTAL_PUBLIC_KEY_FILE: "/no/such/file.pem" }, ".")).toBe(failClosedGate);
    expect(gateFromEnv({ ...full(), RG_PORTAL_URL: "http://portal.example.com" }, ".")).toBe(failClosedGate);
  });
  it("builds a real gate when complete", () => {
    expect(gateFromEnv(full(), ".")).not.toBe(failClosedGate);
  });
  it("refuses an identity token that is still an unresolved pipeline macro (the identity step did not run)", () => {
    expect(gateFromEnv({ ...full(), RG_IDENTITY_TOKEN: "$(RG_IDENTITY_TOKEN)" }, ".")).toBe(failClosedGate);
  });
});
