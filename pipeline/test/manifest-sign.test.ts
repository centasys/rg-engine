import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalize, validateManifest, type Manifest } from "../src/manifest.js";
import { localSigner, signDetached, verifyDetached } from "../src/sign.js";

const sha = (c: string) => c.repeat(40);
const manifest = (): Manifest => ({
  schema: "rg-manifest/1",
  mode: "BUNDLE",
  target: "release/v2.4.0",
  run: { buildId: 1, requestedBy: { id: "u1", descriptor: "aad.x" }, startedUtc: "2024-01-01T00:00:00Z", agent: "a", engineVersion: "0.0.0" },
  license: { subscriptionRef: "s", mode: "active", claimJws: "x.y.z" },
  items: [{ pr: 7, sourceCommit: sha("a"), releaseCommit: sha("b"), approvals: [], policies: [], workItems: [], builds: [], findings: [] }],
  controls: { iso27001_2022: ["A.8.32"], soxItgc: ["change-management"], sodCheck: "pass" },
  overrides: [],
});

describe("canonical JSON", () => {
  it("sorts keys, drops whitespace and undefined, is order-independent", () => {
    expect(canonicalize({ b: 1, a: [true, null, "x"], c: undefined })).toBe('{"a":[true,null,"x"],"b":1}');
    expect(canonicalize({ x: 1, y: 2 })).toBe(canonicalize({ y: 2, x: 1 }));
  });
  it("refuses floats", () => {
    expect(() => canonicalize({ n: 1.5 })).toThrow();
  });
});

describe("manifest validation", () => {
  it("accepts a valid manifest", () => expect(validateManifest(manifest())).toEqual([]));
  it("rejects bad SHAs, wrong schema and an override without justification", () => {
    const m = manifest();
    m.items[0]!.releaseCommit = "nothex";
    m.overrides.push({ finding: "f", by: "u", justification: "  " });
    (m as { schema: string }).schema = "v0";
    const errs = validateManifest(m);
    expect(errs.length).toBeGreaterThanOrEqual(3);
  });
});

describe("B2: signing and verification", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const signer = localSigner("kv-key-1", privateKey);

  it("verifies an untouched manifest", async () => {
    const bytes = canonicalize(manifest());
    const jws = await signDetached(bytes, signer);
    expect(verifyDetached(bytes, jws, publicKey)).toEqual({ ok: true, kid: "kv-key-1" });
  });
  it("rejects a tampered manifest", async () => {
    const m = manifest();
    const jws = await signDetached(canonicalize(m), signer);
    m.items[0]!.approvals.push({ approver: "forged" });
    expect(verifyDetached(canonicalize(m), jws, publicKey).ok).toBe(false);
  });
  it("rejects a signature from a different key", async () => {
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const bytes = canonicalize(manifest());
    const jws = await signDetached(bytes, localSigner("evil", other.privateKey));
    expect(verifyDetached(bytes, jws, publicKey).ok).toBe(false);
  });
  it("rejects alg:none and other malformed JWS", async () => {
    const bytes = canonicalize(manifest());
    const none = `${Buffer.from(JSON.stringify({ alg: "none", b64: false, crit: ["b64"] })).toString("base64url")}..`;
    expect(verifyDetached(bytes, none, publicKey).ok).toBe(false);
    expect(verifyDetached(bytes, "a.b.c", publicKey).ok).toBe(false);
    expect(verifyDetached(bytes, "garbage", publicKey).ok).toBe(false);
  });
});
