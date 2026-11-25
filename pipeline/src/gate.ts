import { createHash, createPublicKey } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { verifyLicenseClaim } from "@rg/license-claim";
import { git } from "./git.js";
import type { LicenseDecision, LicenseGate } from "./run.js";
import { failClosedGate } from "./run.js";

/**
 * Engine-side license gate (ADR-5, doc 04 §6). Calls the portal's entitlement API and verifies
 * the SIGNED claim it returns: nothing the portal says outside that claim is trusted for a
 * decision. Fail closed throughout.
 *
 *  - Authentication failure (401/403) or any other client error: BLOCK. The 72-hour cache is for
 *    an unreachable portal only; it must never soften a "no".
 *  - Portal unreachable (network error, timeout, 5xx, 429): use the last positive claim cached on
 *    this agent, if it permits writes and is within its signed `offlineUntil` window. The run is
 *    marked `grace` in the manifest. Otherwise BLOCK.
 *  - The request carries NO organization ID, repository, branch or PR data: the portal derives the
 *    org from the verified identity (open question Q-2) and receives only pseudonymous developer
 *    hashes for the soft developer limit.
 *
 * Hosted agents are ephemeral, so the offline cache only helps if the pipeline restores
 * `RG_LICENSE_CACHE_FILE` between runs (for example with a cache task keyed per organization), or
 * the agent is self-hosted. Without that, an unreachable portal means a blocked run.
 */
export interface GateConfig {
  /** https base URL of the portal, e.g. https://portal.example.com */
  portalUrl: string;
  /** PEM public key that verifies the portal's claim signatures (pinned at onboarding). */
  publicKeyPem: string;
  issuer: string;
  audience: string;
  /** The organization this pipeline runs in (System.CollectionId). A claim for another org is refused. */
  expectedOrg: string;
  /** Credential proving the org to the portal. How to obtain it is open question Q-2. */
  identityToken: () => Promise<string>;
  devHashes: () => Promise<string[]> | string[];
  cacheFile?: string;
  timeoutMs?: number;
  fetchFn?: (
    url: string,
    init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
  ) => Promise<{ status: number; json(): Promise<unknown> }>;
  now?: () => Date;
}

/** Azure Functions serves every route under the default `/api` prefix (host.json sets no routePrefix). */
export const ENTITLEMENT_PATH = "/api/v1/entitlement";
const UNAVAILABLE = new Set([408, 425, 429]);
const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Text from the portal is shown to a human only. Strip control characters, cap the length. */
// eslint-disable-next-line no-control-regex
const clean = (s: unknown) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);

export function portalLicenseGate(cfg: GateConfig): LicenseGate {
  const base = new URL(cfg.portalUrl);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new Error("portal URL must be a plain https URL");
  }
  const key = createPublicKey(cfg.publicKeyPem);
  const now = cfg.now ?? (() => new Date());
  const fetchFn = cfg.fetchFn ?? ((u, i) => fetch(u, i) as never);
  const expected = { issuer: cfg.issuer, audience: cfg.audience, expectedOrg: cfg.expectedOrg };
  const block = (reason: string): LicenseDecision => ({ ok: false, reason });

  async function offline(why: string): Promise<LicenseDecision> {
    if (!cfg.cacheFile) return block(`${why}; no license cache configured`);
    let claim: string;
    try {
      claim = String((JSON.parse(readFileSync(cfg.cacheFile, "utf8")) as { claim?: unknown }).claim ?? "");
    } catch {
      return block(`${why}; no cached license`);
    }
    const v = await verifyLicenseClaim(claim, key, expected, now(), { offline: true });
    if (!v.ok) return block(`${why}; cached license not usable (${v.reason})`);
    return { ok: true, mode: "grace", subscriptionRef: v.claims.sub, claimJws: claim };
  }

  return {
    async check(): Promise<LicenseDecision> {
      let token: string;
      try {
        token = await cfg.identityToken();
      } catch {
        return block("cannot obtain the pipeline identity to prove the organization");
      }

      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), cfg.timeoutMs ?? 10_000);
      let res: { status: number; json(): Promise<unknown> };
      try {
        res = await fetchFn(new URL(ENTITLEMENT_PATH, base).toString(), {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ devHashes: await cfg.devHashes() }),
          signal: ctl.signal,
        });
      } catch {
        return offline("portal unreachable");
      } finally {
        clearTimeout(timer);
      }

      if (res.status >= 500 || UNAVAILABLE.has(res.status)) return offline(`portal unavailable (${res.status})`);
      if (res.status !== 200) return block(`portal refused the request (${res.status})`); // 401/403/400: never use the cache

      let body: { claim?: unknown; reason?: unknown };
      try {
        body = (await res.json()) as typeof body;
      } catch {
        return block("portal returned an unreadable response");
      }
      if (typeof body.claim !== "string") return block(`not entitled: ${clean(body.reason) || "no reason given"}`);

      const v = await verifyLicenseClaim(body.claim, key, expected, now());
      if (!v.ok) return block(`license claim rejected (${v.reason})`);
      if (!v.claims.write || v.claims.mode === "suspended") {
        return block(`your subscription does not permit this operation right now (${v.claims.mode})`);
      }
      remember(body.claim);
      return {
        ok: true,
        mode: v.claims.mode === "grace" || v.claims.mode === "trial" ? v.claims.mode : "active",
        subscriptionRef: v.claims.sub,
        claimJws: body.claim,
      };
    },
  };

  /** Best effort: a cache that cannot be written must never fail a licensed run. */
  function remember(claim: string) {
    if (!cfg.cacheFile) return;
    try {
      mkdirSync(dirname(cfg.cacheFile), { recursive: true });
      writeFileSync(cfg.cacheFile, JSON.stringify({ claim, savedAt: now().toISOString() }), { mode: 0o600 });
      chmodSync(cfg.cacheFile, 0o600);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Pseudonymous developer identifiers for the soft limit (ADR-8): commit authors over 30 days,
 * hashed together with the org ID, so the portal never sees an email address. Definition D-3 also
 * includes PR creators; those are not added here yet, so this UNDER-counts until they are.
 * (A hash of a guessable email is pseudonymous, not anonymous: confirm in the privacy review.)
 */
export function collectDevHashes(repo: string, orgId: string, sinceDays = 30, max = 5000): string[] {
  const out = git(repo, ["log", "--all", `--since=${Math.trunc(sinceDays)}.days.ago`, "--format=%aE"], { allowFail: true });
  const emails = new Set(out.split("\n").map((e) => e.trim().toLowerCase()).filter(Boolean));
  return [...emails]
    .map((e) => createHash("sha256").update(`${orgId}:${e}`).digest("hex").slice(0, 32))
    .sort()
    .slice(0, max);
}

/**
 * Builds the gate from the pipeline environment. Anything missing or malformed returns the
 * fail-closed gate, so BUNDLE/ROLLBACK/TAG are refused until the whole chain is configured.
 * RG_IDENTITY_TOKEN is a stand-in for the org identity (Q-2): nothing in this repo mints it yet.
 */
export function gateFromEnv(env: Record<string, string | undefined>, repo: string): LicenseGate {
  const org = env.SYSTEM_COLLECTIONID ?? "";
  const { RG_PORTAL_URL: url, RG_PORTAL_PUBLIC_KEY_FILE: keyFile, RG_IDENTITY_TOKEN: identity } = env;
  // An unresolved pipeline macro (the identity step did not run) arrives as the literal text "$(NAME)".
  if (!url || !keyFile || !identity || identity.startsWith("$(") || !GUID.test(org)) return failClosedGate;
  try {
    return portalLicenseGate({
      portalUrl: url,
      publicKeyPem: readFileSync(keyFile, "utf8"),
      issuer: env.RG_PORTAL_ISSUER ?? "rg-portal",
      audience: env.RG_PORTAL_AUDIENCE ?? "rg-engine",
      expectedOrg: org.toLowerCase(),
      identityToken: async () => identity,
      devHashes: () => collectDevHashes(repo, org.toLowerCase()),
      ...(env.RG_LICENSE_CACHE_FILE ? { cacheFile: env.RG_LICENSE_CACHE_FILE } : {}),
    });
  } catch {
    return failClosedGate;
  }
}
