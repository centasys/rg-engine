#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { azureCliToken } from "./azureToken.js";
import { checkReceipt } from "./receipt.js";
import { AdoClient } from "./ado.js";
import { azureWiringFromEnv } from "./azureWiring.js";
import { BIND_MESSAGES, bindOrganization } from "./bind.js";
import { adoPublisher } from "./publish.js";
import { InputError, parseInputs } from "./inputs.js";
import { gateFromEnv } from "./gate.js";
import { RunBlocked, runEngine } from "./run.js";
import { verifyDetached } from "./sign.js";

/**
 * rg-engine run                                  (parameters via RG_* env vars only)
 * rg-engine bind                                 (one-time: RG_PORTAL_URL, RG_IDENTITY_TOKEN, RG_ACTIVATION_KEY)
 * rg-engine verify <manifest.json> <manifest.jws> <public-key.pem> [--receipt <manifest.receipt.json> [--online]]
 * Exit codes: 0 ok, 1 verification failed or run blocked, 2 usage/input error.
 */
async function main(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  if (cmd === "verify") {
    const rIdx = args.indexOf("--receipt");
    const receiptFile = rIdx >= 0 ? args[rIdx + 1] : undefined;
    if (rIdx >= 0 && !receiptFile) return usage();
    const online = args.includes("--online");
    if (online && !receiptFile) return usage();
    const [m, s, k] = args.filter((a, i) => !a.startsWith("--") && (rIdx < 0 || i !== rIdx + 1));
    if (!m || !s || !k) return usage();
    const result = verifyDetached(readFileSync(m, "utf8"), readFileSync(s, "utf8").trim(), readFileSync(k, "utf8"));
    if (!result.ok) {
      console.error(`FAILED: ${result.reason}`);
      return 1;
    }
    console.log(`OK: signature valid (kid ${result.kid})`);
    if (receiptFile) {
      let receipt: unknown;
      try {
        receipt = JSON.parse(readFileSync(receiptFile, "utf8"));
      } catch {
        console.error("FAILED: the receipt is not readable JSON");
        return 1;
      }
      const r = await checkReceipt(receipt, { manifest: readFileSync(m), jws: Buffer.from(readFileSync(s, "utf8").trim()) }, online ? { online: { tokens: azureCliToken } } : {});
      if (!r.ok) {
        for (const p of r.problems) console.error(`FAILED: ${p}`);
        return 1;
      }
      console.log(`OK: receipt matches the local files${online ? " and the stored immutable blobs" : " (offline check: stored blobs not contacted)"}`);
    }
    return 0;
  }
  if (cmd === "bind") {
    // One-time: connect this Azure DevOps organization to a subscription (the pipeline's verified
    // identity names the organization). Never prints the key or the token.
    const { RG_PORTAL_URL: portalUrl, RG_IDENTITY_TOKEN: identityToken, RG_ACTIVATION_KEY: activationKey } = process.env;
    if (!portalUrl || !identityToken || !activationKey) {
      console.error("INPUT ERROR: RG_PORTAL_URL, RG_IDENTITY_TOKEN and RG_ACTIVATION_KEY are required");
      return 2;
    }
    const r = await bindOrganization({ portalUrl, identityToken, activationKey });
    if (!r.ok) {
      console.error(`FAILED: ${BIND_MESSAGES[r.reason]}`);
      return 1;
    }
    console.log(r.alreadyBound ? "OK: this organization was already connected to this subscription." : "OK: this organization is now connected. You can delete the activation key variable from this pipeline.");
    return 0;
  }
  if (cmd === "run") {
    const inputs = parseInputs(process.env);
    const env = process.env;
    const client = new AdoClient(env.SYSTEM_COLLECTIONURI ?? "", env.SYSTEM_TEAMPROJECT ?? "", env.SYSTEM_ACCESSTOKEN ?? "");
    const azure = await azureWiringFromEnv(inputs, env);
    const { files } = await runEngine(inputs, {
      ...azure,
      // BUNDLE and ROLLBACK push their work branch and open the PR unless RG_PUBLISH=false.
      ...(inputs.mode !== "DRYRUN" && inputs.mode !== "TAG" && env.RG_PUBLISH !== "false"
        ? { publisher: adoPublisher({ repo: env.RG_REPO_DIR ?? process.cwd(), repoId: env.BUILD_REPOSITORY_ID ?? "", client, token: env.SYSTEM_ACCESSTOKEN ?? "" }) }
        : {}),
      repo: env.RG_REPO_DIR ?? process.cwd(),
      repoId: env.BUILD_REPOSITORY_ID ?? "",
      client,
      // Fails closed unless the portal URL, pinned public key, org identity and System.CollectionId
      // are all configured. BUNDLE and ROLLBACK also need RG_SIGNING_KEY_URL and RG_EVIDENCE_CONTAINER_URL.
      license: gateFromEnv(env, env.RG_REPO_DIR ?? process.cwd()),
      outDir: env.RG_OUTPUT_DIR ?? "rg-output",
      now: () => new Date(),
      run: {
        buildId: Number(env.BUILD_BUILDID ?? 0),
        requestedById: env.BUILD_REQUESTEDFORID ?? "",
        requestedByDescriptor: env.BUILD_REQUESTEDFOR ?? "",
        agent: env.AGENT_NAME ?? "",
      },
    });
    for (const f of files) console.log(`wrote ${f}`);
    // Azure DevOps shows this file on the run page (Extensions tab). Only when running in a pipeline.
    const summary = files.find((f) => f.endsWith("summary.md"));
    if (summary && env.TF_BUILD && !/[\r\n]/.test(summary)) console.log(`##vso[task.uploadsummary]${resolve(summary)}`);
    return 0;
  }
  return usage();
}

function usage(): number {
  console.error("usage: rg-engine run | rg-engine bind | rg-engine verify <manifest.json> <manifest.jws> <public-key.pem> [--receipt <receipt.json> [--online]]");
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    if (e instanceof RunBlocked) console.error(`BLOCKED: ${e.message}`);
    else if (e instanceof InputError) console.error(`INPUT ERROR: ${e.message}`);
    else console.error(`ERROR: ${(e as Error).message}`);
    process.exit(e instanceof InputError ? 2 : 1);
  },
);
