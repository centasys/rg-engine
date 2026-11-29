import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const run = (...args: string[]) => spawnSync(process.execPath, ["scripts/pack.mjs", ...args], { cwd: new URL("..", import.meta.url), encoding: "utf8" });

describe("engine package", () => {
  it("refuses a version that is not exact SemVer", () => {
    expect(run("--version", "latest").status).toBe(2);
    expect(run().status).toBe(2);
  });
  it("refuses to package without licence text unless explicitly asked (D-10: no publishing before legal review)", () => {
    const r = run("--version", "0.1.0", "--license", "no-such-licence.md");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/legal review/);
  });
  it("packages with the real licence text, which has no counsel placeholder left", () => {
    const text = readFileSync(new URL("../LICENSE.md", import.meta.url), "utf8");
    expect(text).not.toMatch(/\[[A-Z][A-Z0-9 ,.:;'&/()-]{3,}\]/);
    const r = run("--version", "0.1.0");
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(readFileSync(new URL("../pack/package.json", import.meta.url), "utf8")).license).toBe("SEE LICENSE IN LICENSE.md");
  });
  it("refuses a repository URL that is not a plain GitHub repository", () => {
    expect(run("--version", "0.1.0", "--repository", "https://evil.example.com/x/y", "--allow-missing-license").status).toBe(2);
  });
  it("builds a self-contained, scoped package with no dependencies", () => {
    const r = run("--version", "0.1.0", "--allow-missing-license");
    expect(r.status, r.stderr).toBe(0);
    const pkg = JSON.parse(readFileSync(new URL("../pack/package.json", import.meta.url), "utf8"));
    expect(pkg.name).toBe("@centasys/rg-engine"); // the unscoped `rg-engine` belongs to someone else on npm
    expect(pkg.bin).toEqual({ "rg-engine": "cli.js" });
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.publishConfig).toEqual({ access: "public" });
    const code = readFileSync(new URL("../pack/cli.js", import.meta.url), "utf8");
    expect(code.startsWith("#!/usr/bin/env node")).toBe(true);
    expect(code).not.toMatch(/from ["'](?:@rg\/|jose["'])/); // workspace packages and jose are bundled in
  });
});
