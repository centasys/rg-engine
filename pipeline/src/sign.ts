import { createPublicKey, createSign, createVerify, type KeyObject } from "node:crypto";

/**
 * Detached JWS (RFC 7515 Appendix F): `<b64url header>..<b64url signature>` over the canonical
 * manifest bytes. Review B2: this is a signature, not a hash stored beside the file.
 * The production signer calls the customer's Key Vault (not implemented yet); the interface
 * keeps the private key out of this process. ES256 only.
 */
export interface Signer {
  readonly kid: string;
  /** Signs the JWS signing input and returns a 64-byte raw (r||s) ES256 signature. */
  sign(signingInput: Buffer): Promise<Buffer>;
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export async function signDetached(canonicalManifest: string, signer: Signer): Promise<string> {
  const header = b64u(JSON.stringify({ alg: "ES256", kid: signer.kid, b64: false, crit: ["b64"] }));
  const input = Buffer.concat([Buffer.from(`${header}.`), Buffer.from(canonicalManifest, "utf8")]);
  return `${header}..${b64u(await signer.sign(input))}`;
}

export type VerifyResult = { ok: true; kid: string } | { ok: false; reason: string };

/** Rejects any algorithm other than ES256 (no `none`, no HMAC confusion). */
export function verifyDetached(
  canonicalManifest: string,
  jws: string,
  publicKey: KeyObject | string,
): VerifyResult {
  const parts = jws.split(".");
  if (parts.length !== 3 || parts[1] !== "") return { ok: false, reason: "not a detached JWS" };
  const [h, , s] = parts as [string, string, string];
  let header: { alg?: string; kid?: string; b64?: boolean };
  try {
    header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "bad header" };
  }
  if (header.alg !== "ES256") return { ok: false, reason: "unsupported alg" };
  if (header.b64 !== false) return { ok: false, reason: "expected unencoded payload (b64=false)" };
  const sig = Buffer.from(s, "base64url");
  if (sig.length !== 64) return { ok: false, reason: "bad signature length" };
  const key = typeof publicKey === "string" ? createPublicKey(publicKey) : publicKey;
  const input = Buffer.concat([Buffer.from(`${h}.`), Buffer.from(canonicalManifest, "utf8")]);
  const good = createVerify("SHA256").update(input).verify({ key, dsaEncoding: "ieee-p1363" }, sig);
  return good ? { ok: true, kid: header.kid ?? "" } : { ok: false, reason: "signature mismatch" };
}

/** Test/dev signer holding a private key in memory. Never used for customer evidence. */
export function localSigner(kid: string, privateKey: KeyObject): Signer {
  return {
    kid,
    sign: async (input) =>
      createSign("SHA256").update(input).sign({ key: privateKey, dsaEncoding: "ieee-p1363" }),
  };
}
