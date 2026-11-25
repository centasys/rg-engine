import type { KeyObject } from "node:crypto";
import { azureCliToken, type TokenSource } from "./azureToken.js";
import { immutableBlobStore, type BlobFetch, type EvidenceStore } from "./blobstore.js";
import { InputError, type Inputs } from "./inputs.js";
import { keyVaultPublicKey, keyVaultSigner, type FetchFn } from "./keyvault.js";
import type { Signer } from "./sign.js";

export interface AzureWiring {
  signer?: Signer;
  publicKey?: KeyObject;
  evidence?: EvidenceStore;
}

/**
 * Builds the signer and evidence store from the pipeline environment.
 *   RG_SIGNING_KEY_URL         https://<vault>.vault.azure.net/keys/<name>/<version>   (customer Key Vault)
 *   RG_EVIDENCE_CONTAINER_URL  https://<account>.blob.core.windows.net/<container>     (immutable)
 * BUNDLE and ROLLBACK need both. DRYRUN and TAG write no manifest, so they need neither. A missing
 * setting is an input error, never a silent downgrade to unsigned or unstored evidence.
 */
export async function azureWiringFromEnv(
  inputs: Pick<Inputs, "mode">,
  env: Record<string, string | undefined>,
  tokens: TokenSource = azureCliToken,
  fetches: { kv?: FetchFn; blob?: BlobFetch } = {},
): Promise<AzureWiring> {
  if (inputs.mode !== "BUNDLE" && inputs.mode !== "ROLLBACK") return {};
  const keyUrl = env.RG_SIGNING_KEY_URL;
  const container = env.RG_EVIDENCE_CONTAINER_URL;
  if (!keyUrl) throw new InputError("RG_SIGNING_KEY_URL is required for BUNDLE and ROLLBACK");
  if (!container) throw new InputError("RG_EVIDENCE_CONTAINER_URL is required for BUNDLE and ROLLBACK");
  try {
    return {
      signer: keyVaultSigner(keyUrl, tokens, fetches.kv),
      publicKey: await keyVaultPublicKey(keyUrl, tokens, fetches.kv),
      evidence: immutableBlobStore(container, tokens, fetches.blob),
    };
  } catch (e) {
    throw new InputError(`cannot set up signing or evidence storage: ${(e as Error).message}`);
  }
}
