import { createHash } from "node:crypto";
import type { TokenSource } from "./azureToken.js";

/**
 * Stores evidence in the customer's immutable Blob container (ADR-3). The container must have a
 * time-based retention policy with version-level immutability (see infra); the engine can only
 * CHECK it, because setting it needs management-plane rights the pipeline should not have.
 *
 *  - Put Blob with `If-None-Match: *`: an existing blob is never overwritten (409/412 = refused).
 *  - After the upload the blob's properties are read back. If Azure does not report an
 *    immutability policy the engine fails: evidence that is not protected is not evidence.
 *  - REST shapes and header names are from memory of Blob service version 2022-11-02: (verify).
 */
export type BlobFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: Buffer },
) => Promise<{ status: number; headers: { get(name: string): string | null } }>;

export interface BlobReceipt {
  url: string;
  name: string;
  sha256: string;
  bytes: number;
  etag: string | null;
  versionId: string | null;
  immutabilityMode: string;
  immutableUntil: string;
}

export class NotImmutableError extends Error {}

const VERSION = "2022-11-02";
const HOST = /^[a-z0-9]{3,24}\.blob\.core\.(windows\.net|chinacloudapi\.cn|usgovcloudapi\.net)$/;
const NAME = /^[A-Za-z0-9._\-/]{1,300}$/;

export function parseContainerUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("container URL is not a URL");
  }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || u.port || !HOST.test(u.hostname) || !/^\/[a-z0-9-]{3,63}\/?$/.test(u.pathname)) {
    throw new Error("container URL must be https://<account>.blob.core.windows.net/<container>");
  }
  return `${u.origin}${u.pathname.replace(/\/$/, "")}`;
}

const fetchDefault: BlobFetch = (u, i) =>
  fetch(u, { method: i.method, headers: i.headers, ...(i.body ? { body: new Uint8Array(i.body) } : {}) }) as never;

export interface EvidenceStore {
  put(name: string, content: Buffer, contentType: string): Promise<BlobReceipt>;
}

export function immutableBlobStore(containerUrl: string, tokens: TokenSource, fetchFn: BlobFetch = fetchDefault): EvidenceStore {
  const container = parseContainerUrl(containerUrl);
  return {
    async put(name, content, contentType) {
      if (!NAME.test(name) || name.includes("..") || name.startsWith("/")) throw new Error("invalid blob name");
      const url = `${container}/${name.split("/").map(encodeURIComponent).join("/")}`;
      const auth = { authorization: `Bearer ${await tokens("https://storage.azure.com/")}`, "x-ms-version": VERSION };

      const put = await fetchFn(url, {
        method: "PUT",
        headers: { ...auth, "x-ms-blob-type": "BlockBlob", "content-type": contentType, "if-none-match": "*", "content-length": String(content.length) },
        body: content,
      });
      if (put.status === 409 || put.status === 412) throw new Error(`evidence blob already exists: ${name}`);
      if (put.status !== 201) throw new Error(`Blob PUT -> ${put.status}`);

      const head = await fetchFn(url, { method: "HEAD", headers: auth });
      if (head.status !== 200) throw new Error(`Blob HEAD -> ${head.status}`);
      const mode = head.headers.get("x-ms-immutability-policy-mode");
      const until = head.headers.get("x-ms-immutability-policy-until-date");
      if (!mode || !until || Date.parse(until) <= Date.now()) {
        throw new NotImmutableError(`the evidence blob ${name} was stored but is NOT protected by an immutability policy: fix the container policy`);
      }
      return {
        url,
        name,
        sha256: createHash("sha256").update(content).digest("hex"),
        bytes: content.length,
        etag: head.headers.get("etag"),
        versionId: head.headers.get("x-ms-version-id"),
        immutabilityMode: mode,
        immutableUntil: until,
      };
    },
  };
}
