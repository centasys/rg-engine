import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { BIND_MESSAGES, BIND_PATH, bindOrganization, type BindConfig } from "../src/bind.js";

const KEY = "RG1-ABCD-EFGH-IJKL-MNOP";
const TOKEN = "eyJ.header-and-payload.SIGNATURE-SECRET";

function cfg(reply: { status?: number; body?: unknown } | "throw", seen: Array<{ url: string; init: Parameters<NonNullable<BindConfig["fetchFn"]>>[1] }> = []): BindConfig {
  return {
    portalUrl: "https://portal.example.com",
    identityToken: TOKEN,
    activationKey: KEY,
    fetchFn: async (url, init) => {
      seen.push({ url, init });
      if (reply === "throw") throw new Error(`network down ${KEY} ${TOKEN}`);
      return { status: reply.status ?? 200, json: async () => reply.body ?? {} };
    },
  };
}

describe("rg-engine bind", () => {
  it("calls the real Functions route, with the token as a Bearer header and only the key in the body", async () => {
    const seen: Array<{ url: string; init: Parameters<NonNullable<BindConfig["fetchFn"]>>[1] }> = [];
    expect(await bindOrganization(cfg({ body: { bound: true, alreadyBound: false } }, seen))).toEqual({ ok: true, alreadyBound: false });
    expect(BIND_PATH).toBe("/api/v1/activations/bind"); // Functions prefixes routes with /api
    expect(seen[0]!.url).toBe("https://portal.example.com/api/v1/activations/bind");
    expect(seen[0]!.init.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(seen[0]!.init.body)).toEqual({ key: KEY }); // no organization id: the portal derives it
    expect(seen[0]!.url).not.toContain(KEY);
  });

  it("reports an already-connected organization", async () => {
    expect(await bindOrganization(cfg({ body: { bound: true, alreadyBound: true } }))).toEqual({ ok: true, alreadyBound: true });
  });

  it.each([
    [401, undefined, "identity-refused"],
    [403, { reason: "invalid-key" }, "invalid-key"],
    [429, undefined, "rate-limited"],
    [409, { reason: "org-limit-reached" }, "limit-reached"],
    [409, { reason: "subscription-not-active" }, "subscription-inactive"],
    [409, { reason: "org-bound-to-another-subscription" }, "org-in-use"],
    [409, { reason: "something-new" }, "rejected"],
    [503, undefined, "unavailable"],
    [418, undefined, "rejected"],
  ])("maps %i %j to %s", async (status, body, reason) => {
    expect(await bindOrganization(cfg({ status, body }))).toEqual({ ok: false, reason });
  });

  it("treats a 200 without bound:true as a refusal, never as success", async () => {
    expect(await bindOrganization(cfg({ body: { alreadyBound: true } }))).toEqual({ ok: false, reason: "rejected" });
  });

  it("reports a network failure as unavailable, and nothing it returns can contain the key or the token", async () => {
    const r = await bindOrganization(cfg("throw"));
    expect(r).toEqual({ ok: false, reason: "unavailable" });
    const everything = JSON.stringify([r, BIND_MESSAGES]);
    expect(everything).not.toContain(KEY);
    expect(everything).not.toContain("SIGNATURE-SECRET");
  });

  it("refuses to run without a real identity token, a well-formed key or a plain https portal", async () => {
    await expect(bindOrganization({ ...cfg({}), identityToken: "$(RG_IDENTITY_TOKEN)" })).rejects.toThrow(/identity/);
    await expect(bindOrganization({ ...cfg({}), identityToken: "" })).rejects.toThrow(/identity/);
    await expect(bindOrganization({ ...cfg({}), activationKey: "x" })).rejects.toThrow(/activation key/);
    await expect(bindOrganization({ ...cfg({}), activationKey: "has space inside key" })).rejects.toThrow(/activation key/);
    for (const portalUrl of ["http://portal.example.com", "https://u:p@portal.example.com", "https://portal.example.com/?x=1"]) {
      await expect(bindOrganization({ ...cfg({}), portalUrl })).rejects.toThrow(/https/);
    }
  });
});

describe("the one-time connect pipeline", () => {
  const raw = readFileSync(new URL("../azure-pipelines.connect.yml", import.meta.url), "utf8");
  const yml = parse(raw) as { steps: Array<Record<string, unknown> & { inputs?: Record<string, unknown>; env?: Record<string, string> }>; parameters?: unknown };
  const scripts = yml.steps.map((s) => (s.bash ?? s.inputs?.inlineScript) as string | undefined).filter((x): x is string => typeof x === "string");

  it("has no runtime parameters and no template expressions or macros in script text", () => {
    expect(yml.parameters).toBeUndefined();
    for (const s of scripts) {
      expect(s).not.toContain("${{");
      expect(s).not.toContain("$(");
    }
  });
  it("pins the scoped engine to an exact version", () => {
    expect(scripts.join("\n")).toMatch(/--package "@centasys\/rg-engine@\d+\.\d+\.\d+" rg-engine bind/);
  });
  it("only the bind step receives the key, and the token is stored as a secret variable", () => {
    const holders = yml.steps.filter((s) => JSON.stringify(s.env ?? {}).includes("RG_ACTIVATION_KEY"));
    expect(holders).toHaveLength(1);
    expect(raw).toContain("##vso[task.setvariable variable=RG_IDENTITY_TOKEN;issecret=true]");
    expect(raw).not.toMatch(/echo[^\n]*RG_ACTIVATION_KEY/);
  });
});
