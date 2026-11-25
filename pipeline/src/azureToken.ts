import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export type TokenSource = (resource: string) => Promise<string>;

/** Only these audiences are ever requested, so a bug cannot ask for a token for another service. */
const RESOURCES = new Set(["https://vault.azure.net", "https://storage.azure.com/"]);

/**
 * Gets a short-lived Entra token from the Azure CLI session that the pipeline's Azure service
 * connection created (the AzureCLI@2 task logs in with workload identity federation: no secret).
 * Nothing is read from the environment, and the token is returned, never logged or written.
 */
export const azureCliToken: TokenSource = async (resource) => {
  if (!RESOURCES.has(resource)) throw new Error("unexpected token audience");
  const exe = process.platform === "win32" ? "az.cmd" : "az";
  try {
    const { stdout } = await run(exe, ["account", "get-access-token", "--resource", resource, "--query", "accessToken", "-o", "tsv"], {
      timeout: 30_000,
      windowsHide: true,
      shell: process.platform === "win32", // az.cmd cannot be spawned without a shell; the arguments are constants
    });
    const t = stdout.trim();
    if (!/^[A-Za-z0-9._~+/=-]{20,}$/.test(t)) throw new Error("unexpected token format");
    return t;
  } catch {
    throw new Error("cannot get an Azure token: is the pipeline signed in with an Azure service connection (AzureCLI@2)?");
  }
};
