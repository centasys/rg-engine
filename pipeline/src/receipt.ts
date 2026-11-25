import { createHash } from "node:crypto";
import type { TokenSource } from "./azureToken.js";

/**
 * Checks a `manifest.receipt.json` (written by the engine after storing evidence) against the
 * local manifest and signature, and optionally against the live immutable blobs. Intended for an
 * auditor: a manifest whose signature verifies AND whose stored copy is identical and still
 * protected is the evidence chain end to end.
 *
 * Offline: the receipt must describe exactly these two files (sha256 and size), with a retention
 * date. Online (`--online`, needs a Reader role on the container and an `az login` session): the
 * blobs are read back; their content hash must match, they must be the recorded version, and they
 * must still carry an immutability policy that has not expired.
 *
 * SSRF / token safety: the auditor's storage token is only ever sent to a URL that passes the same
 * host check the engine uses when it uploads, so a doctored receipt cannot make `verify` send the
 * token to another host.
 */
export interface ReceiptEntry {
  url: string;
  name: string;
  sha256: string;
  bytes: number;
  etag: string | null;
  versionId: string | null;
  immutabilityMode: string;
  immutableUntil: string;
}

export interface ReceiptResult {
  ok: boolean;
  problems: string[];
  checked: number;
}

export type GetFetch = (
  url: string,
  init: { method: "GET"; headers: Record<string, string> },
) => Promise<{ status: number; headers: { get(name: string): string | null }; arrayBuffer(): Promise<ArrayBuffer> }>;

const HOST = /^[a-z0-9]{3,24}\.blob\.core\.(windows\.net|chinacloudapi\.cn|usgovcloudapi\.net)$/;
const HEX64 = /^[0-9a-f]{64}$/;

function blobUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.username || u.password || u.port || u.search || u.hash || !HOST.test(u.hostname)) return null;
    if (!/^\/[a-z0-9-]{3,63}\/[A-Za-z0-9._\-/%]+$/.test(u.pathname) || u.pathname.includes("..")) return null;
    return u;
  } catch {
    return null;
  }
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export async function checkReceipt(
  receipt: unknown,
  local: { manifest: Buffer; jws: Buffer },
  opts: { now?: Date; online?: { tokens: TokenSource; fetchFn?: GetFetch } } = {},
): Promise<ReceiptResult> {
  const problems: string[] = [];
  const now = opts.now ?? new Date();
  if (!Array.isArray(receipt) || receipt.length !== 2) return { ok: false, problems: ["receipt must list exactly the manifest and its signature"], checked: 0 };

  const wanted: Array<{ suffix: string; bytes: Buffer }> = [
    { suffix: ".json", bytes: local.manifest },
    { suffix: ".jws", bytes: local.jws },
  ];
  let checked = 0;
  for (const w of wanted) {
    const e = (receipt as ReceiptEntry[]).find((r) => typeof r?.name === "string" && r.name.endsWith(w.suffix));
    if (!e) {
      problems.push(`receipt has no entry for the ${w.suffix} file`);
      continue;
    }
    checked++;
    if (!HEX64.test(e.sha256) || e.sha256 !== sha(w.bytes)) problems.push(`${e.name}: stored hash does not match the local file`);
    if (e.bytes !== w.bytes.length) problems.push(`${e.name}: stored size does not match the local file`);
    if (!e.immutabilityMode || !Number.isFinite(Date.parse(e.immutableUntil))) problems.push(`${e.name}: receipt records no immutability policy`);
    else if (Date.parse(e.immutableUntil) <= now.getTime()) problems.push(`${e.name}: the recorded retention period has already ended`);
    const u = blobUrl(e.url);
    if (!u) {
      problems.push(`${e.name}: receipt URL is not a plain Azure blob URL`);
      continue;
    }

    if (opts.online) {
      const fetchFn = opts.online.fetchFn ?? ((url, init) => fetch(url, init) as never);
      const url = e.versionId ? `${u.origin}${u.pathname}?versionid=${encodeURIComponent(e.versionId)}` : u.toString();
      try {
        const res = await fetchFn(url, {
          method: "GET",
          headers: { authorization: `Bearer ${await opts.online.tokens("https://storage.azure.com/")}`, "x-ms-version": "2022-11-02" },
        });
        if (res.status !== 200) {
          problems.push(`${e.name}: reading the stored blob returned ${res.status}`);
          continue;
        }
        if (sha(Buffer.from(await res.arrayBuffer())) !== e.sha256) problems.push(`${e.name}: the STORED blob differs from the receipt`);
        const until = res.headers.get("x-ms-immutability-policy-until-date");
        if (!res.headers.get("x-ms-immutability-policy-mode") || !until) problems.push(`${e.name}: the stored blob has no immutability policy`);
        else if (Date.parse(until) <= now.getTime()) problems.push(`${e.name}: the stored blob's retention period has ended`);
        if (e.versionId && res.headers.get("x-ms-version-id") !== e.versionId) problems.push(`${e.name}: the stored blob is not the recorded version`);
      } catch (err) {
        problems.push(`${e.name}: cannot read the stored blob (${(err as Error).message.slice(0, 120)})`);
      }
    }
  }
  return { ok: problems.length === 0, problems, checked };
}
