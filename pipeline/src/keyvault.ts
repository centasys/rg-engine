import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import type { TokenSource } from "./azureToken.js";
import type { Signer } from "./sign.js";

/**
 * Signs manifests with the CUSTOMER'S Key Vault key, so the customer controls the evidence and the
 * private key never enters this process (ADR-3). REST calls are written from memory of the Key
 * Vault data-plane API 7.4 ("sign", "get key"): treat the shapes as (verify) until the sandbox
 * has run them. Errors carry status and path only.
 *
 * The key URL must name an exact VERSION: a silently rotated key would otherwise change who signed
 * the evidence, and old manifests would stop verifying against the pinned public key.
 */
export type FetchFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ status: number; json(): Promise<unknown> }>;

const API = "api-version=7.4";
const HOSTS = [/\.vault\.azure\.net$/, /\.vault\.azure\.cn$/, /\.vault\.usgovcloudapi\.net$/];

export interface KeyRef {
  /** https://<vault>.vault.azure.net/keys/<name>/<version> */
  base: string;
  kid: string;
}

export function parseKeyUrl(raw: string): KeyRef {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("key URL is not a URL");
  }
  const m = /^\/keys\/([A-Za-z0-9-]{1,127})\/([0-9a-f]{32})\/?$/.exec(u.pathname);
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || u.port || !HOSTS.some((h) => h.test(u.hostname)) || !m) {
    throw new Error("key URL must be https://<vault>.vault.azure.net/keys/<name>/<32-hex version>");
  }
  return { base: `${u.origin}/keys/${m[1]}/${m[2]}`, kid: `${m[1]}/${m[2]}` };
}

const fetchDefault: FetchFn = (u, i) => fetch(u, i as RequestInit) as never;

async function call(fetchFn: FetchFn, token: string, method: string, url: string, body?: unknown) {
  const res = await fetchFn(url, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (res.status !== 200) throw new Error(`Key Vault ${method} ${new URL(url).pathname.split("/").slice(-1)[0]} -> ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

export function keyVaultSigner(keyUrl: string, tokens: TokenSource, fetchFn: FetchFn = fetchDefault): Signer {
  const ref = parseKeyUrl(keyUrl);
  return {
    kid: ref.kid,
    async sign(signingInput) {
      const digest = createHash("sha256").update(signingInput).digest();
      const r = await call(fetchFn, await tokens("https://vault.azure.net"), "POST", `${ref.base}/sign?${API}`, {
        alg: "ES256",
        value: digest.toString("base64url"),
      });
      const sig = typeof r.value === "string" ? Buffer.from(r.value, "base64url") : Buffer.alloc(0);
      if (sig.length !== 64) throw new Error("Key Vault returned an unexpected signature");
      return sig;
    },
  };
}

/** Public half of the signing key, to publish beside the manifest and to self-check each signature. */
export async function keyVaultPublicKey(keyUrl: string, tokens: TokenSource, fetchFn: FetchFn = fetchDefault): Promise<KeyObject> {
  const ref = parseKeyUrl(keyUrl);
  const r = await call(fetchFn, await tokens("https://vault.azure.net"), "GET", `${ref.base}?${API}`);
  const k = r.key as { kty?: string; crv?: string; x?: string; y?: string } | undefined;
  if (!k || k.kty !== "EC" || k.crv !== "P-256" || !k.x || !k.y) throw new Error("signing key must be an EC P-256 key");
  return createPublicKey({ key: { kty: "EC", crv: "P-256", x: k.x, y: k.y }, format: "jwk" });
}
