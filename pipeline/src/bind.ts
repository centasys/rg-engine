/**
 * One-time "connect this organization" call, run from a pipeline (decision 2026-11-24: binding goes
 * through the pipeline because the identity-proof connection is already verified (Q-2), while the
 * extension's own token has an undocumented claim set and needs a live sandbox capture (Q-3/Q-4)).
 *
 * POST <portal>/api/v1/activations/bind with `Authorization: Bearer <identity token>` and `{ "key": ... }`.
 * The portal takes the organization from the VERIFIED token, never from this request. Neither the
 * activation key nor the token is ever printed or put in an error.
 */
export type BindResult =
  | { ok: true; alreadyBound: boolean }
  | { ok: false; reason: "identity-refused" | "invalid-key" | "rate-limited" | "limit-reached" | "subscription-inactive" | "org-in-use" | "unavailable" | "rejected" };

export interface BindConfig {
  portalUrl: string;
  identityToken: string;
  activationKey: string;
  timeoutMs?: number;
  fetchFn?: (
    url: string,
    init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
  ) => Promise<{ status: number; json(): Promise<unknown> }>;
}

export const BIND_PATH = "/api/v1/activations/bind";

export async function bindOrganization(cfg: BindConfig): Promise<BindResult> {
  const base = new URL(cfg.portalUrl);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new Error("portal URL must be a plain https URL");
  }
  if (!cfg.identityToken || cfg.identityToken.startsWith("$(")) throw new Error("no identity token: the identity step did not run");
  if (!/^[\x21-\x7e]{8,100}$/.test(cfg.activationKey)) throw new Error("the activation key is missing or malformed");

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), cfg.timeoutMs ?? 15_000);
  const fetchFn = cfg.fetchFn ?? ((u, i) => fetch(u, i) as never);
  try {
    const res = await fetchFn(new URL(BIND_PATH, base).toString(), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.identityToken}` },
      body: JSON.stringify({ key: cfg.activationKey }),
      signal: ctl.signal,
    });
    if (res.status === 200) {
      const body = (await res.json().catch(() => ({}))) as { bound?: unknown; alreadyBound?: unknown };
      return body.bound === true ? { ok: true, alreadyBound: body.alreadyBound === true } : { ok: false, reason: "rejected" };
    }
    if (res.status === 401) return { ok: false, reason: "identity-refused" };
    if (res.status === 403) return { ok: false, reason: "invalid-key" };
    if (res.status === 429) return { ok: false, reason: "rate-limited" };
    if (res.status === 409) {
      const body = (await res.json().catch(() => ({}))) as { reason?: unknown };
      const known: Record<string, "limit-reached" | "subscription-inactive" | "org-in-use"> = {
        "org-limit-reached": "limit-reached",
        "subscription-not-active": "subscription-inactive",
        "org-bound-to-another-subscription": "org-in-use",
      };
      return { ok: false, reason: (typeof body.reason === "string" && known[body.reason]) || "rejected" };
    }
    return { ok: false, reason: res.status >= 500 ? "unavailable" : "rejected" };
  } catch {
    return { ok: false, reason: "unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

export const BIND_MESSAGES: Record<Exclude<BindResult, { ok: true }>["reason"], string> = {
  "identity-refused": "The licensing service did not accept this pipeline's identity. Check the identity service connection (it must be a workload identity federation connection) and the engine's portal URL.",
  "invalid-key": "The activation key was not accepted. It may be mistyped, rotated or revoked. Create a new one on the subscription page.",
  "rate-limited": "Too many attempts. Wait a few minutes and run it again.",
  "limit-reached": "This subscription already covers the maximum number of organizations. Disconnect one on the subscription page first.",
  "subscription-inactive": "This subscription is not active. Check its status on the subscription page.",
  "org-in-use": "This Azure DevOps organization is already connected to a different subscription. Disconnect it there first.",
  unavailable: "The licensing service could not be reached. Try again shortly.",
  rejected: "The licensing service declined the request.",
};
