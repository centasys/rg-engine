import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { canonicalize } from "../src/manifest.js";
import { checkReceipt, type GetFetch, type ReceiptEntry } from "../src/receipt.js";
import { localSigner, signDetached } from "../src/sign.js";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const NOW = new Date("2026-11-15T00:00:00Z");
const manifest = Buffer.from('{"a":1}');
const jws = Buffer.from("hdr..sig");
const entry = (name: string, bytes: Buffer, over: Partial<ReceiptEntry> = {}): ReceiptEntry => ({
  url: `https://stcust.blob.core.windows.net/evidence/manifests/2026-11-15/build-1/${name}`,
  name: `manifests/2026-11-15/build-1/${name}`,
  sha256: sha(bytes),
  bytes: bytes.length,
  etag: '"0x1"',
  versionId: "v1",
  immutabilityMode: "Locked",
  immutableUntil: "2033-01-01T00:00:00Z",
  ...over,
});
const good = () => [entry("manifest.json", manifest), entry("manifest.jws", jws)];
const tokens = async () => "storage-token-xxxxxxxxxxxxxxxxxxxx";

describe("receipt: offline", () => {
  it("accepts a receipt that describes exactly these files", async () => {
    expect(await checkReceipt(good(), { manifest, jws }, { now: NOW })).toEqual({ ok: true, problems: [], checked: 2 });
  });
  it("detects a manifest that is not the one that was stored", async () => {
    const r = await checkReceipt(good(), { manifest: Buffer.from('{"a":2}'), jws }, { now: NOW });
    expect(r.ok).toBe(false);
    expect(r.problems.join()).toMatch(/hash does not match/);
  });
  it("detects a different signature file", async () => {
    const r = await checkReceipt(good(), { manifest, jws: Buffer.from("other") }, { now: NOW });
    expect(r.problems.join()).toMatch(/manifest\.jws: stored hash/);
  });
  it.each([
    ["not an array", {}],
    ["too few entries", [entry("manifest.json", manifest)]],
    ["too many entries", [...good(), entry("x.json", manifest)]],
  ])("rejects a receipt that is %s", async (_n, receipt) => {
    expect((await checkReceipt(receipt, { manifest, jws }, { now: NOW })).ok).toBe(false);
  });
  it("flags a missing or ended retention period", async () => {
    const r1 = await checkReceipt([entry("manifest.json", manifest, { immutabilityMode: "" }), entry("manifest.jws", jws)], { manifest, jws }, { now: NOW });
    expect(r1.problems.join()).toMatch(/no immutability policy/);
    const r2 = await checkReceipt([entry("manifest.json", manifest, { immutableUntil: "2020-01-01T00:00:00Z" }), entry("manifest.jws", jws)], { manifest, jws }, { now: NOW });
    expect(r2.problems.join()).toMatch(/already ended/);
  });
  it.each([
    ["a foreign host", "https://evil.example.com/evidence/a.json"],
    ["a lookalike host", "https://stcust.blob.core.windows.net.evil.com/evidence/a.json"],
    ["http", "http://stcust.blob.core.windows.net/evidence/a.json"],
    ["a query string (a SAS token)", "https://stcust.blob.core.windows.net/evidence/a.json?sig=abc"],
    ["credentials in the URL", "https://u:p@stcust.blob.core.windows.net/evidence/a.json"],
    ["path traversal", "https://stcust.blob.core.windows.net/evidence/../a.json"],
  ])("rejects %s", async (_n, url) => {
    const r = await checkReceipt([entry("manifest.json", manifest, { url }), entry("manifest.jws", jws)], { manifest, jws }, { now: NOW });
    expect(r.problems.join()).toMatch(/not a plain Azure blob URL/);
  });
});

describe("receipt: online", () => {
  const future = "Sat, 01 Jan 2033 00:00:00 GMT";
  const hdr = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });
  const ok = (bytes: Buffer, h: Record<string, string> = {}): ReturnType<GetFetch> =>
    Promise.resolve({
      status: 200,
      headers: hdr({ "x-ms-immutability-policy-mode": "Locked", "x-ms-immutability-policy-until-date": future, "x-ms-version-id": "v1", ...h }),
      arrayBuffer: async () => new Uint8Array(bytes).buffer as ArrayBuffer,
    });
  const serve = (m: Buffer, j: Buffer, h: Record<string, string> = {}): GetFetch => (url) => ok(url.includes("manifest.jws") ? j : m, h);

  it("reads the stored blobs back and accepts identical, protected, correct-version content", async () => {
    const r = await checkReceipt(good(), { manifest, jws }, { now: NOW, online: { tokens, fetchFn: serve(manifest, jws) } });
    expect(r.ok).toBe(true);
  });
  it("asks for the recorded version and sends a storage-audience bearer token", async () => {
    const seen: Array<{ url: string; auth: string }> = [];
    await checkReceipt(good(), { manifest, jws }, { now: NOW, online: { tokens, fetchFn: (url, init) => { seen.push({ url, auth: init.headers.authorization! }); return serve(manifest, jws)(url, init); } } });
    expect(seen[0]!.url).toContain("?versionid=v1");
    expect(seen[0]!.auth).toBe("Bearer storage-token-xxxxxxxxxxxxxxxxxxxx");
  });
  it("detects stored content that differs from the receipt", async () => {
    const r = await checkReceipt(good(), { manifest, jws }, { now: NOW, online: { tokens, fetchFn: serve(Buffer.from("tampered"), jws) } });
    expect(r.problems.join()).toMatch(/STORED blob differs/);
  });
  it("detects a blob that lost its immutability policy, or is a different version", async () => {
    const lost = await checkReceipt(good(), { manifest, jws }, { now: NOW, online: { tokens, fetchFn: (u) => ok(u.includes("jws") ? jws : manifest, { "x-ms-immutability-policy-mode": "", "x-ms-immutability-policy-until-date": "" }) } });
    expect(lost.problems.join()).toMatch(/no immutability policy/);
    const other = await checkReceipt(good(), { manifest, jws }, { now: NOW, online: { tokens, fetchFn: serve(manifest, jws, { "x-ms-version-id": "v2" }) } });
    expect(other.problems.join()).toMatch(/not the recorded version/);
  });
  it("reports an unreadable blob without leaking the response", async () => {
    const r = await checkReceipt(good(), { manifest, jws }, { now: NOW, online: { tokens, fetchFn: async () => ({ status: 403, headers: hdr({}), arrayBuffer: async () => new ArrayBuffer(0) }) } });
    expect(r.problems.join()).toMatch(/returned 403/);
  });
  it("never sends the token to a doctored URL", async () => {
    let called = false;
    const bad = [entry("manifest.json", manifest, { url: "https://evil.example.com/x/manifest.json" }), entry("manifest.jws", jws, { url: "https://evil.example.com/x/manifest.jws" })];
    await checkReceipt(bad, { manifest, jws }, { now: NOW, online: { tokens, fetchFn: () => { called = true; return ok(manifest); } } });
    expect(called).toBe(false);
  });
});

describe("rg-engine verify --receipt (CLI)", () => {
  const dir = mkdtempSync(join(tmpdir(), "rg-receipt-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const cli = (...a: string[]) => spawnSync("node", [join(__dirname, "../dist/cli.js"), "verify", ...a], { encoding: "utf8" });

  it("checks the signature and then the receipt, and fails on either", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const bytes = canonicalize({ schema: "x", n: 1 });
    const sig = await signDetached(bytes, localSigner("k", privateKey));
    const mp = join(dir, "manifest.json");
    const sp = join(dir, "manifest.jws");
    const kp = join(dir, "pub.pem");
    const rp = join(dir, "manifest.receipt.json");
    writeFileSync(mp, bytes);
    writeFileSync(sp, sig);
    writeFileSync(kp, publicKey.export({ type: "spki", format: "pem" }).toString());
    writeFileSync(rp, JSON.stringify([entry("manifest.json", Buffer.from(bytes)), entry("manifest.jws", Buffer.from(sig))]));

    const okRun = cli(mp, sp, kp, "--receipt", rp);
    expect(okRun.status, okRun.stderr).toBe(0);
    expect(okRun.stdout).toContain("offline check");

    writeFileSync(rp, JSON.stringify([entry("manifest.json", Buffer.from("other")), entry("manifest.jws", Buffer.from(sig))]));
    const bad = cli(mp, sp, kp, "--receipt", rp);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("hash does not match");

    writeFileSync(rp, "not json");
    expect(cli(mp, sp, kp, "--receipt", rp).status).toBe(1);
    expect(cli(mp, sp, kp, "--online").status).toBe(2); // --online needs a receipt
    // regression: plain verify (no flags) must still treat the first argument as the manifest
    expect(cli(mp, sp, kp).status).toBe(0);
    expect(cli(mp, sp).status).toBe(2);
  });
});
