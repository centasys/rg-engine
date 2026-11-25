import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const load = (p: string) => parse(readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));
const template = load("templates/rg-run.yml");
const example = load("azure-pipelines.example.yml");

type Step = Record<string, unknown> & { env?: Record<string, string>; inputs?: Record<string, string>; displayName?: string };

/** Expands `- ${{ if ... }}:` / `- ${{ else }}:` entries into the steps they contain (every branch). */
function flatten(list: unknown[]): Step[] {
  const out: Step[] = [];
  for (const item of list) {
    const keys = Object.keys(item as object);
    if (keys.length === 1 && keys[0]!.startsWith("${{")) out.push(...flatten((item as Record<string, unknown[]>)[keys[0]!]!));
    else out.push(item as Step);
  }
  return out;
}

const steps = flatten(template.steps);
const scriptOf = (s: Step) => (s.bash ?? s.script ?? s.pwsh ?? s.powershell ?? s.inputs?.inlineScript) as string | undefined;
const scripts = steps.filter((s) => scriptOf(s) !== undefined);
const engineSteps = scripts.filter((s) => scriptOf(s)!.includes("rg-engine run"));
const identitySteps = scripts.filter((s) => scriptOf(s)!.includes("task.setvariable"));
const paramNames = (template.parameters as Array<{ name: string }>).map((p) => p.name);

describe("C1: no template-expanded shell", () => {
  it("has script steps to check: the engine with and without Azure sign-in, and the identity step", () => {
    expect(engineSteps).toHaveLength(2);
    expect(identitySteps).toHaveLength(1);
  });

  it("script bodies contain no template expressions and no macros or command substitution", () => {
    for (const s of scripts) {
      const body = scriptOf(s)!;
      expect(body).not.toContain("${{");
      expect(body).not.toContain("$(");
      expect(body).not.toMatch(/`/);
    }
  });

  it("parameters appear only in env, inputs or displayName, never in other step keys", () => {
    for (const s of steps) {
      for (const [k, v] of Object.entries(s)) {
        if (["env", "inputs", "displayName"].includes(k)) continue;
        expect(JSON.stringify(v), `step key ${k}`).not.toContain("parameters.");
      }
    }
  });

  it("every engine parameter is delivered to the engine through env, in both variants", () => {
    for (const run of engineSteps) {
      const envText = JSON.stringify(run.env);
      for (const name of paramNames.filter((n) => !n.endsWith("ServiceConnection"))) {
        expect(envText, `parameter ${name}`).toContain(`parameters.${name}`);
      }
    }
  });

  it("scripts only read inputs as quoted shell variables, and only our scoped npm package may run", () => {
    for (const run of engineSteps) {
      const body = scriptOf(run)!;
      expect(body).toContain('"$RG_OUTPUT_DIR"');
      // The unscoped name `rg-engine` belongs to someone else on npm.
      expect(body).toContain('"@centasys/rg-engine@${RG_ENGINE_VERSION}"');
      expect(body).not.toMatch(/--package "rg-engine@/);
    }
  });

  it("both engine variants run exactly the same script", () => {
    expect(new Set(engineSteps.map((s) => scriptOf(s)))).toHaveProperty("size", 1);
  });
});

describe("pinned engine and token hygiene", () => {
  it("validates an exact x.y.z engine version before running npx", () => {
    for (const run of engineSteps) {
      const body = scriptOf(run)!;
      expect(body).toMatch(/\^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$/);
      expect(body.indexOf("=~")).toBeLessThan(body.indexOf("npx"));
      expect(body).toContain("set -euo pipefail");
    }
  });
  it("maps System.AccessToken only on the engine steps", () => {
    const withToken = steps.filter((s) => JSON.stringify(s).includes("System.AccessToken"));
    expect(withToken).toEqual(engineSteps);
  });
  it("does not persist git credentials on checkout", () => {
    const co = steps.find((s) => "checkout" in s)!;
    expect(co.persistCredentials).toBe(false);
    expect(co.fetchDepth).toBe(0);
  });
  it("uses the supported Node task (NodeTool@0 is deprecated)", () => {
    const node = steps.find((s) => s.task === "UseNode@1")!;
    expect(node.inputs?.version).toBe("20.x");
    expect(steps.some((s) => s.task === "NodeTool@0")).toBe(false);
  });
});

describe("two service connections: the portal only ever sees the permissionless identity", () => {
  const identity = identitySteps[0]!;
  const withSigning = engineSteps.find((s) => s.task === "AzureCLI@2")!;
  const without = engineSteps.find((s) => s.bash !== undefined)!;

  it("the proof token is produced by the identity connection and stored as a SECRET variable", () => {
    expect(identity.task).toBe("AzureCLI@2");
    expect(identity.inputs?.azureSubscription).toContain("parameters.identityServiceConnection");
    expect(identity.inputs?.addSpnToEnvironment).toBe(true);
    const body = scriptOf(identity)!;
    expect(body).toContain("##vso[task.setvariable variable=RG_IDENTITY_TOKEN;issecret=true]");
    // The only place the token's value is written anywhere, and only into that secret-variable command.
    const echoes = body.split("\n").filter((l) => /idToken/.test(l) && /\becho\b|printf/.test(l));
    expect(echoes.every((l) => l.includes("issecret=true") || l.includes('"The identity connection'))).toBe(true);
  });

  it("the signing connection's identity is bound to the engine step and is never the identity step's", () => {
    expect(withSigning.inputs?.azureSubscription).toContain("parameters.signingServiceConnection");
    expect(JSON.stringify(identity)).not.toContain("signingServiceConnection");
    expect(JSON.stringify(withSigning)).not.toContain("identityServiceConnection");
    expect(withSigning.inputs?.addSpnToEnvironment).not.toBe(true); // the signing token is not even exposed to the script
  });

  it("the engine steps are the only ones that receive the proof token, from a secret variable", () => {
    const holders = steps.filter((s) => JSON.stringify(s.env ?? {}).includes("RG_IDENTITY_TOKEN"));
    expect(holders).toEqual(engineSteps);
    for (const s of engineSteps) expect(s.env?.RG_IDENTITY_TOKEN).toBe("$(RG_IDENTITY_TOKEN)");
  });

  it("the non-Azure variant exists so DRYRUN needs no connection at all", () => {
    expect(without.bash).toBeDefined();
    expect(JSON.stringify(template.steps)).toContain("else");
  });

  it("both connection names default to empty (nothing is assumed)", () => {
    for (const n of ["identityServiceConnection", "signingServiceConnection"]) {
      const p = (template.parameters as Array<{ name: string; default?: string }>).find((x) => x.name === n);
      expect(p?.default).toBe("");
    }
  });
});

describe("override policy is admin-controlled", () => {
  it("template defaults to deny", () => {
    const p = (template.parameters as Array<{ name: string; default?: string }>).find((x) => x.name === "overridePolicy");
    expect(p?.default).toBe("deny");
  });
  it("example pipeline does NOT expose admin-controlled settings as runtime parameters", () => {
    const names = (example.parameters as Array<{ name: string }>).map((p) => p.name);
    for (const n of ["overridePolicy", "engineVersion", "identityServiceConnection", "signingServiceConnection"]) expect(names).not.toContain(n);
  });
  it("example passes them as literals, never from parameters", () => {
    const params = example.steps[0].parameters as Record<string, string>;
    expect(params.overridePolicy).toBe("deny");
    expect(params.engineVersion).toMatch(/^\d+\.\d+\.\d+$/);
    for (const n of ["overridePolicy", "engineVersion", "identityServiceConnection", "signingServiceConnection"]) {
      expect(String(params[n] ?? ""), n).not.toContain("${{");
    }
    expect(Object.keys(params)).toEqual(expect.arrayContaining(["identityServiceConnection", "signingServiceConnection"]));
  });
  it("example runtime parameters are all accepted by the template", () => {
    const callParams = Object.keys(example.steps[0].parameters);
    for (const n of callParams) expect(paramNames).toContain(n);
    expect(example.trigger).toBe("none");
    expect(example.pr).toBe("none");
  });
  it("example sets the customer-specific engine settings as pipeline variables, not runtime parameters", () => {
    const vars = Object.keys(example.variables ?? {});
    for (const n of ["RG_PORTAL_URL", "RG_SIGNING_KEY_URL", "RG_EVIDENCE_CONTAINER_URL", "RG_PORTAL_PUBLIC_KEY_FILE"]) expect(vars).toContain(n);
  });
});
