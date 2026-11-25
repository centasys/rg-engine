import { randomUUID } from "node:crypto";
import { jwtVerify, type KeyLike } from "jose";
import { OFFLINE_GRACE_HOURS } from "@rg/product-config";

/**
 * The signed license claim the entitlement API returns and the pipeline verifies (ADR-5). Shared
 * by the portal (issues) and the engine (verifies) so both sides use ONE contract.
 *
 * ES256 JWS. Signing goes through a `ClaimSigner`, so the production signer can be a Key Vault
 * key and the private key never needs to be in the portal process. The claim carries flags for the
 * pipeline to verify: the hub UI may read the same flags for display, but never enforces from them.
 *
 *   exp          short (1 hour): the normal online lifetime
 *   offlineUntil iat + 72h, present only when writes are allowed: the pipeline may honor the last
 *                positive claim until then if the portal is unreachable, and must mark the
 *                manifest `licenseMode: grace`. After that, fail closed.
 */
export interface ClaimSigner {
  kid: string;
  /** Raw ES256 signature (64 bytes, r||s) over the JWS signing input. */
  sign(signingInput: Uint8Array): Promise<Uint8Array>;
}

/** The parts of an entitlement decision that go into the claim. */
export interface ClaimDecision {
  outcome: string;
  subscriptionRef: string;
  plan: string | null;
  flags: readonly string[];
  allowWrite: boolean;
  allowDryRun: boolean;
}

export interface ClaimOptions {
  issuer: string;
  audience: string;
  ttlSeconds?: number;
}

export type ClaimMode = "active" | "grace" | "trial" | "suspended";

export interface LicenseClaims {
  sub: string;
  org: string;
  plan: string | null;
  flags: string[];
  mode: ClaimMode;
  write: boolean;
  dryRun: boolean;
  iat: number;
  exp: number;
  offlineUntil?: number;
}

const b64u = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");

/** Returns null when the organization may do nothing at all (no claim is issued). */
export async function issueLicenseClaim(
  decision: ClaimDecision,
  adoOrgId: string,
  signer: ClaimSigner,
  now: Date,
  opts: ClaimOptions,
): Promise<string | null> {
  if (!decision.allowWrite && !decision.allowDryRun) return null;
  const mode: ClaimMode =
    decision.outcome === "grace" || decision.outcome === "trial" || decision.outcome === "suspended"
      ? decision.outcome
      : decision.outcome === "active"
        ? "active"
        : "suspended"; // trial-expired or an org over its limit: read-only
  const iat = Math.floor(now.getTime() / 1000);
  const claims: Record<string, unknown> = {
    iss: opts.issuer,
    aud: opts.audience,
    sub: decision.subscriptionRef,
    org: adoOrgId,
    plan: decision.plan,
    flags: [...decision.flags],
    mode,
    write: decision.allowWrite,
    dryRun: decision.allowDryRun,
    iat,
    nbf: iat,
    exp: iat + (opts.ttlSeconds ?? 3600),
    jti: randomUUID(),
    ...(decision.allowWrite ? { offlineUntil: iat + OFFLINE_GRACE_HOURS * 3600 } : {}),
  };
  const header = b64u(JSON.stringify({ alg: "ES256", typ: "JWT", kid: signer.kid }));
  const input = `${header}.${b64u(JSON.stringify(claims))}`;
  const signature = await signer.sign(Buffer.from(input));
  if (signature.length !== 64) throw new Error("signer must return a raw 64-byte ES256 signature");
  return `${input}.${b64u(signature)}`;
}

export interface VerifyExpectation {
  issuer: string;
  audience: string;
  /** The organization the caller is running in. A claim for another org is refused. */
  expectedOrg: string;
}

export type VerifyResult = { ok: true; claims: LicenseClaims } | { ok: false; reason: string };

/**
 * ES256 only, issuer and audience pinned, signature and organization checked.
 * `offline: true` is for the cached-claim path: the 1-hour `exp` is ignored and the claim is
 * honored only until `offlineUntil` (72h after issue) and only if it permits writes.
 */
export async function verifyLicenseClaim(
  jws: string,
  publicKey: KeyLike | Uint8Array,
  expected: VerifyExpectation,
  now: Date = new Date(),
  options: { offline?: boolean } = {},
): Promise<VerifyResult> {
  try {
    const { payload } = await jwtVerify(jws, publicKey, {
      algorithms: ["ES256"],
      issuer: expected.issuer,
      audience: expected.audience,
      // For the offline path, verify the signature as of the issue time so `exp` cannot fail it;
      // the real freshness test is `offlineUntil` below.
      currentDate: options.offline ? new Date(Number(decodeIat(jws)) * 1000) : now,
      requiredClaims: ["exp", "iat", "sub", "org"],
    });
    if (payload.org !== expected.expectedOrg) return { ok: false, reason: "claim is for a different organization" };
    const claims = payload as unknown as LicenseClaims;
    if (options.offline) {
      if (claims.write !== true) return { ok: false, reason: "cached claim does not permit writes" };
      if (typeof claims.offlineUntil !== "number" || now.getTime() / 1000 > claims.offlineUntil) {
        return { ok: false, reason: "offline window expired" };
      }
    }
    return { ok: true, claims };
  } catch (e) {
    return { ok: false, reason: (e as { code?: string }).code ?? "invalid claim" };
  }
}

/** Reads `iat` from an UNVERIFIED payload, only to choose the verification date. */
function decodeIat(jws: string): number {
  try {
    const iat = JSON.parse(Buffer.from(jws.split(".")[1] ?? "", "base64url").toString("utf8")).iat;
    return typeof iat === "number" && Number.isFinite(iat) ? iat : 0;
  } catch {
    return 0;
  }
}
