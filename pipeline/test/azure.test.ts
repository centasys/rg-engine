import { createHash, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { azureWiringFromEnv } from "../src/azureWiring.js";
import { immutableBlobStore, NotImmutableError, parseContainerUrl, type BlobFetch } from "../src/blobstore.js";
import { InputError } from "../src/errors.js";
import { keyVaultPublicKey, keyVaultSigner, parseKeyUrl, type FetchFn } from "../src/keyvault.js";

const VER = "0123456789abcdef0123456789abcdef";
const KEY = `https://kv-cust.vault.azure.net/keys/rg-signing/${VER}`;
const tokens = async (resource: string) => `token-for-${resource}-xxxxxxxxxxxx`;

describe("Key Vault key URL", () => {
  it("accepts a versioned vault key URL", () => {
    expect(parseKeyUrl(KEY)).toEqual({ base: KEY, kid: `rg-signing/${VER}` });
  });
  it.each([
    ["no version (a rotated key would change the signer silently)", "https://kv.vault.azure.net/keys/rg-signing"],
    ["http", `http://kv.vault.azure.net/keys/rg-signing/${VER}`],
    ["a foreign host", `https://evil.example.com/keys/rg-signing/${VER}`],
    ["a lookalike host", `https://kv.vault.azure.net.evil.com/keys/rg-signing/${VER}`],
    ["a query string", `${KEY}?x=1`],
    ["credentials in the URL", `https://u:p@kv.vault.azure.net/keys/rg-signing/${VER}`],
    ["a secrets path", `https://kv.vault.azure.net/secrets/x/${VER}`],
    ["not a URL", "nope"],
  ])("rejects %s", (_n, url) => {
    expect(() => parseKeyUrl(url)).toThrow();
  });
});

describe("Key Vault signer", () => {
  it("sends the SHA-256 digest to sign with a vault-audience token and returns the raw signature", async () => {
    const calls: Array<{ url: string; auth: string; body: { alg: string; value: string } }> = [];
    const raw = Buffer.alloc(64, 5);
    const fetchFn: FetchFn = async (url, init) => {
      calls.push({ url, auth: init.headers.authorization!, body: JSON.parse(init.body!) });
      return { status: 200, json: async () => ({ value: raw.toString("base64url") }) };
    };
    const s = keyVaultSigner(KEY, tokens, fetchFn);
    const input = Buffer.from("header.payload");
    expect(await s.sign(input)).toEqual(raw);
    expect(s.kid).toBe(`rg-signing/${VER}`);
    expect(calls[0]!.url).toBe(`${KEY}/sign?api-version=7.4`);
    expect(calls[0]!.auth).toBe("Bearer token-for-https://vault.azure.net-xxxxxxxxxxxx");
    expect(calls[0]!.body).toEqual({ alg: "ES256", value: createHash("sha256").update(input).digest().toString("base64url") });
  });
  it("rejects a signature of the wrong size", async () => {
    const s = keyVaultSigner(KEY, tokens, async () => ({ status: 200, json: async () => ({ value: Buffer.alloc(70).toString("base64url") }) }));
    await expect(s.sign(Buffer.from("x"))).rejects.toThrow(/unexpected signature/);
  });
  it("reports the status only: the response body (which could echo a token) is never in the error", async () => {
    const s = keyVaultSigner(KEY, tokens, async () => ({ status: 403, json: async () => ({ error: { message: "SECRET-IN-BODY" } }) }));
    const e = await s.sign(Buffer.from("x")).catch((x: Error) => x);
    expect((e as Error).message).toContain("403");
    expect((e as Error).message).not.toContain("SECRET");
  });
  it("turns the vault's JWK into a P-256 public key, and refuses other key types", async () => {
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    const ok = await keyVaultPublicKey(KEY, tokens, async () => ({ status: 200, json: async () => ({ key: jwk }) }));
    expect(ok.export({ format: "jwk" })).toMatchObject({ x: jwk.x, y: jwk.y });
    await expect(keyVaultPublicKey(KEY, tokens, async () => ({ status: 200, json: async () => ({ key: { kty: "RSA" } }) }))).rejects.toThrow(/P-256/);
  });
});

describe("immutable blob store", () => {
  const CONTAINER = "https://stcust.blob.core.windows.net/evidence";
  const hdr = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });
  const future = new Date(Date.now() + 86_400_000 * 365).toUTCString();

  it("rejects container URLs that are not a plain Azure blob container", () => {
    for (const bad of [
      "http://stcust.blob.core.windows.net/evidence",
      "https://evil.com/evidence",
      "https://stcust.blob.core.windows.net/evidence?sas=1",
      "https://stcust.blob.core.windows.net/",
      "https://stcust.blob.core.windows.net.evil.com/evidence",
    ]) {
      expect(() => parseContainerUrl(bad), bad).toThrow();
    }
    expect(parseContainerUrl(`${CONTAINER}/`)).toBe(CONTAINER);
  });

  it("uploads without overwrite, reads the policy back and returns a receipt", async () => {
    const seen: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
    const fetchFn: BlobFetch = async (url, init) => {
      seen.push({ method: init.method, url, headers: init.headers });
      return init.method === "PUT"
        ? { status: 201, headers: hdr({}) }
        : { status: 200, headers: hdr({ etag: '"0x1"', "x-ms-version-id": "v1", "x-ms-immutability-policy-mode": "Locked", "x-ms-immutability-policy-until-date": future }) };
    };
    const body = Buffer.from("{}");
    const r = await immutableBlobStore(CONTAINER, tokens, fetchFn).put("manifests/2026-11-15/build-1/manifest.json", body, "application/json");
    expect(seen[0]!.method).toBe("PUT");
    expect(seen[0]!.url).toBe(`${CONTAINER}/manifests/2026-11-15/build-1/manifest.json`);
    expect(seen[0]!.headers["if-none-match"]).toBe("*");
    expect(seen[0]!.headers["x-ms-blob-type"]).toBe("BlockBlob");
    expect(seen[0]!.headers.authorization).toContain("https://storage.azure.com/");
    expect(r).toMatchObject({ sha256: createHash("sha256").update(body).digest("hex"), versionId: "v1", immutabilityMode: "Locked", bytes: 2 });
  });
  it("refuses to overwrite an existing blob", async () => {
    for (const status of [409, 412]) {
      const s = immutableBlobStore(CONTAINER, tokens, async () => ({ status, headers: hdr({}) }));
      await expect(s.put("a/b.json", Buffer.from("x"), "application/json")).rejects.toThrow(/already exists/);
    }
  });
  it("fails when the blob is not protected by an immutability policy", async () => {
    const mk = (h: Record<string, string>) =>
      immutableBlobStore(CONTAINER, tokens, async (_u, i) => ({ status: i.method === "PUT" ? 201 : 200, headers: hdr(h) }));
    await expect(mk({}).put("a/b.json", Buffer.from("x"), "t")).rejects.toBeInstanceOf(NotImmutableError);
    await expect(
      mk({ "x-ms-immutability-policy-mode": "Unlocked", "x-ms-immutability-policy-until-date": "2001-01-01T00:00:00Z" }).put("a/b.json", Buffer.from("x"), "t"),
    ).rejects.toBeInstanceOf(NotImmutableError);
  });
  it.each([["../x"], ["/abs"], ["a/../b"], ["has space"], [""]])("refuses the blob name %j", async (name) => {
    const s = immutableBlobStore(CONTAINER, tokens, async () => ({ status: 201, headers: hdr({}) }));
    await expect(s.put(name, Buffer.from("x"), "t")).rejects.toThrow(/invalid blob name/);
  });
});

describe("environment wiring", () => {
  it("DRYRUN and TAG need no signer or store", async () => {
    expect(await azureWiringFromEnv({ mode: "DRYRUN" }, {})).toEqual({});
    expect(await azureWiringFromEnv({ mode: "TAG" }, {})).toEqual({});
  });
  it.each([["BUNDLE"], ["ROLLBACK"]] as const)("%s without settings is an input error, never unsigned or unstored", async (mode) => {
    await expect(azureWiringFromEnv({ mode }, {})).rejects.toBeInstanceOf(InputError);
    await expect(azureWiringFromEnv({ mode }, { RG_SIGNING_KEY_URL: KEY })).rejects.toThrow(/RG_EVIDENCE_CONTAINER_URL/);
  });
  it("a bad URL is an input error", async () => {
    await expect(
      azureWiringFromEnv({ mode: "BUNDLE" }, { RG_SIGNING_KEY_URL: `https://evil.example/keys/k/${VER}`, RG_EVIDENCE_CONTAINER_URL: "https://stcust.blob.core.windows.net/evidence" }),
    ).rejects.toBeInstanceOf(InputError);
  });
  it("builds signer, public key and store from valid settings", async () => {
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const w = await azureWiringFromEnv(
      { mode: "BUNDLE" },
      { RG_SIGNING_KEY_URL: KEY, RG_EVIDENCE_CONTAINER_URL: "https://stcust.blob.core.windows.net/evidence" },
      tokens,
      { kv: async () => ({ status: 200, json: async () => ({ key: publicKey.export({ format: "jwk" }) }) }) },
    );
    expect(w.signer?.kid).toBe(`rg-signing/${VER}`);
    expect(w.publicKey).toBeDefined();
    expect(w.evidence).toBeDefined();
  });
});
