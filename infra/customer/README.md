# Customer evidence infrastructure

Creates, in the **customer's** subscription: a Key Vault with one EC P-256 signing key, and a storage account whose `evidence` container is immutable. The pipeline's Azure service connection identity gets only *sign on that key* and *write to that container*.

> **Status: written, not validated.** The Bicep compiler has not been run on this file. Compile and `what-if` before deploying. Items marked (verify) in `main.bicep` come from memory of the ARM schemas.

## Deploy (sandbox)

```
az group create -n rg-evidence-sbx -l uksouth
az bicep build -f main.bicep
az deployment group what-if -g rg-evidence-sbx -f main.bicep -p pipelineIdentityPrincipalId=<object id>
az deployment group create  -g rg-evidence-sbx -f main.bicep -p pipelineIdentityPrincipalId=<object id>
```

`<object id>` is the **object (principal) ID** of the app registration or managed identity used by the Azure service connection (Entra → Enterprise applications, or the managed identity's Overview). It is not the application (client) ID.

The deployment outputs `signingKeyUrl` and `evidenceContainerUrl`: put them in the pipeline as `RG_SIGNING_KEY_URL` and `RG_EVIDENCE_CONTAINER_URL`. Neither is secret.

## Decisions to make before production

* **`retentionState`.** `Unlocked` (default) lets an administrator shorten or remove the policy. `Locked` cannot be undone: the period can only be extended. Use `Unlocked` in the sandbox and decide on `Locked` with the customer's compliance owner.
* **`retentionDays`.** Default 2555 (about 7 years). It must match the customer's own retention rules.
* **Network access.** The vault and the storage account accept public network traffic (Entra-authenticated). Restrict with a private endpoint or firewall rules if policy requires; hosted agents then cannot reach them.
* **Key rotation.** A new key version changes `signingKeyUrl`. Old manifests keep verifying against the public key of the version that signed them, so keep old versions enabled.

## Check after deploying

1. The key exists, is EC P-256, and the vault shows soft delete and purge protection on.
2. The container shows *version-level immutability* and a default policy with your period.
3. Run a BUNDLE: the output holds `manifest.receipt.json`; each entry shows an immutability mode and a future date.
4. Try to delete a stored blob: it must be refused.
