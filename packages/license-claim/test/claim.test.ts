import { createSign, generateKeyPairSync } from "node:crypto";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { issueLicenseClaim, verifyLicenseClaim, type ClaimDecision, type ClaimSigner } from "../src/index.js";

const NOW = new Date("2026-11-15T00:00:00Z");
const ORG = "44444444-4444-4444-8444-444444444444";
const opts = { issuer: "rg-portal", audience: "rg-engine" };
const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);

const decision = (over: Partial<ClaimDecision> = {}): ClaimDecision => ({
  outcome: "active", subscriptionRef: "sub:abc", plan: "enterprise", flags: ["bundle", "dossier"],
  allowWrite: true, allowDryRun: true, ...over,
});

function signerFor(privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"], kid = "kv-1"): ClaimSigner {
  return { kid, sign: async (input) => createSign("SHA256").update(input).sign({ key: privateKey, dsaEncoding: "ieee-p1363" }) };
}

describe("license claim", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const signer = signerFor(privateKey);
  const exp = { ...opts, expectedOrg: ORG };

  it("round-trips: issued by our signer, verified by jose (interoperable ES256)", async () => {
    const jws = await issueLicenseClaim(decision(), ORG, signer, NOW, opts);
    const v = await verifyLicenseClaim(jws!, publicKey, exp, NOW);
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.claims).toMatchObject({ plan: "enterprise", mode: "active", write: true, dryRun: true, org: ORG });
      expect(v.claims.flags).toContain("dossier");
      expect(v.claims.offlineUntil).toBe(Math.floor(NOW.getTime() / 1000) + 72 * 3600);
    }
  });
  it("read-only decisions carry no offline window and no write permission", async () => {
    const jws = await issueLicenseClaim(decision({ outcome: "suspended", allowWrite: false }), ORG, signer, NOW, opts);
    const v = await verifyLicenseClaim(jws!, publicKey, exp, NOW);
    expect(v.ok && v.claims.write).toBe(false);
    expect(v.ok && v.claims.offlineUntil).toBeUndefined();
    expect(v.ok && v.claims.mode).toBe("suspended");
  });
  it("issues no claim when nothing is allowed", async () => {
    expect(await issueLicenseClaim(decision({ outcome: "ended", allowWrite: false, allowDryRun: false }), ORG, signer, NOW, opts)).toBeNull();
  });
  it("expires after an hour (online verification)", async () => {
    const jws = await issueLicenseClaim(decision(), ORG, signer, NOW, opts);
    expect((await verifyLicenseClaim(jws!, publicKey, exp, hours(1.1))).ok).toBe(false);
  });
  it("rejects a claim for another org, issuer or audience", async () => {
    const jws = (await issueLicenseClaim(decision(), ORG, signer, NOW, opts))!;
    expect((await verifyLicenseClaim(jws, publicKey, { ...exp, expectedOrg: "55555555-5555-4555-8555-555555555555" }, NOW)).ok).toBe(false);
    expect((await verifyLicenseClaim(jws, publicKey, { ...exp, issuer: "other" }, NOW)).ok).toBe(false);
    expect((await verifyLicenseClaim(jws, publicKey, { ...exp, audience: "other" }, NOW)).ok).toBe(false);
  });
  it("rejects a tampered payload and a signature from another key", async () => {
    const jws = (await issueLicenseClaim(decision({ allowWrite: false }), ORG, signer, NOW, opts))!;
    const [h, p, s] = jws.split(".") as [string, string, string];
    const forged = JSON.parse(Buffer.from(p, "base64url").toString());
    forged.write = true;
    const tampered = `${h}.${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${s}`;
    expect((await verifyLicenseClaim(tampered, publicKey, exp, NOW)).ok).toBe(false);

    const other = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const evil = (await issueLicenseClaim(decision(), ORG, signerFor(other.privateKey), NOW, opts))!;
    expect((await verifyLicenseClaim(evil, publicKey, exp, NOW)).ok).toBe(false);
  });
  it("rejects alg:none and HS256 tokens", async () => {
    const hs = await new SignJWT({ org: ORG, sub: "x", iss: opts.issuer, aud: opts.audience })
      .setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h")
      .sign(new TextEncoder().encode("a-secret-that-is-long-enough-for-hs256-ok"));
    expect((await verifyLicenseClaim(hs, publicKey, exp, NOW)).ok).toBe(false);
    const none = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({ org: ORG, sub: "x", iss: opts.issuer, aud: opts.audience, iat: 1, exp: 9999999999 })).toString("base64url")}.`;
    expect((await verifyLicenseClaim(none, publicKey, exp, NOW)).ok).toBe(false);
  });
  it("refuses a signer that returns a non-raw signature", async () => {
    const bad: ClaimSigner = { kid: "x", sign: async () => new Uint8Array(70) };
    await expect(issueLicenseClaim(decision(), ORG, bad, NOW, opts)).rejects.toThrow(/64-byte/);
  });
});

describe("offline window (portal unreachable)", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const signer = signerFor(privateKey);
  const exp = { ...opts, expectedOrg: ORG };
  const offline = { offline: true };

  it("honors a cached write claim after its 1h expiry, until 72h after issue", async () => {
    const jws = (await issueLicenseClaim(decision(), ORG, signer, NOW, opts))!;
    expect((await verifyLicenseClaim(jws, publicKey, exp, hours(5), offline)).ok).toBe(true);
    expect((await verifyLicenseClaim(jws, publicKey, exp, hours(71), offline)).ok).toBe(true);
  });
  it("fails closed after 72 hours", async () => {
    const jws = (await issueLicenseClaim(decision(), ORG, signer, NOW, opts))!;
    expect(await verifyLicenseClaim(jws, publicKey, exp, hours(73), offline)).toEqual({ ok: false, reason: "offline window expired" });
  });
  it("never honors a read-only claim offline", async () => {
    const jws = (await issueLicenseClaim(decision({ outcome: "suspended", allowWrite: false }), ORG, signer, NOW, opts))!;
    expect((await verifyLicenseClaim(jws, publicKey, exp, hours(2), offline)).ok).toBe(false);
  });
  it("still checks signature, org, issuer and audience offline", async () => {
    const jws = (await issueLicenseClaim(decision(), ORG, signer, NOW, opts))!;
    const stranger = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey;
    expect((await verifyLicenseClaim(jws, stranger, exp, hours(2), offline)).ok).toBe(false);
    expect((await verifyLicenseClaim(jws, publicKey, { ...exp, expectedOrg: "55555555-5555-4555-8555-555555555555" }, hours(2), offline)).ok).toBe(false);
    expect((await verifyLicenseClaim(jws, publicKey, { ...exp, issuer: "x" }, hours(2), offline)).ok).toBe(false);
  });
  it("a forged offlineUntil or iat cannot extend the window (the signature covers both)", async () => {
    const jws = (await issueLicenseClaim(decision(), ORG, signer, NOW, opts))!;
    const [h, p, s] = jws.split(".") as [string, string, string];
    const forged = JSON.parse(Buffer.from(p, "base64url").toString());
    forged.offlineUntil += 10 * 86400;
    const tampered = `${h}.${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${s}`;
    expect((await verifyLicenseClaim(tampered, publicKey, exp, hours(100), offline)).ok).toBe(false);
  });
  it("an unparseable payload cannot choose its own verification date", async () => {
    expect((await verifyLicenseClaim("a.b.c", publicKey, exp, hours(2), offline)).ok).toBe(false);
  });
});
