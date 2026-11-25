/**
 * Minimal Azure DevOps REST client. Rules:
 * - The token comes from the pipeline (SYSTEM_ACCESSTOKEN via env), is only ever sent as a Bearer
 *   header, and never appears in errors or logs.
 * - Errors carry the status and path only, never the response body or headers.
 * - fetch is injectable so tests (and a future recorded-fixture suite) need no network.
 * Endpoint shapes are written from memory: (verify) against a live sandbox org before M1 exit.
 */
export const API_VERSION = "7.1";

export interface HttpResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}
export type FetchLike = (
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string },
) => Promise<HttpResponse>;

export class AdoError extends Error {
  constructor(
    public readonly status: number,
    public readonly path: string,
  ) {
    super(`Azure DevOps request failed: ${status} ${path}`);
  }
}

export class AdoClient {
  private readonly base: string;
  constructor(
    collectionUri: string,
    private readonly project: string,
    private readonly token: string,
    private readonly fetchFn: FetchLike = (u, i) => fetch(u, i) as Promise<HttpResponse>,
  ) {
    const u = new URL(collectionUri);
    if (u.protocol !== "https:") throw new Error("collection URI must be https");
    if (!token) throw new Error("access token required");
    this.base = u.toString().replace(/\/+$/, "");
  }

  /** `apiVersion` is only for endpoints that exist solely as a preview (for example policy/evaluations). */
  async get<T>(path: string, query: Record<string, string | number> = {}, apiVersion: string = API_VERSION): Promise<T> {
    return this.request<T>("GET", path, query, undefined, apiVersion);
  }

  /** Body is built by callers from typed objects (JSON.stringify), never by string templates. */
  async post<T>(path: string, body: unknown, query: Record<string, string | number> = {}): Promise<T> {
    return this.request<T>("POST", path, query, JSON.stringify(body));
  }

  private async request<T>(
    method: string,
    path: string,
    query: Record<string, string | number>,
    body?: string,
    apiVersion: string = API_VERSION,
  ): Promise<T> {
    const q = new URLSearchParams({
      ...Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)])),
      "api-version": apiVersion,
    });
    const url = `${this.base}/${encodeURIComponent(this.project)}/_apis/${path}?${q}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    };
    const res = await this.fetchFn(url, { method, headers, ...(body !== undefined ? { body } : {}) });
    if (!res.ok) throw new AdoError(res.status, path);
    return (await res.json()) as T;
  }
}
