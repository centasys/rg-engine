// Builds the publishable engine package into pipeline/pack/: ONE bundled file plus a generated
// package.json. The workspace packages (@rg/license-claim, @rg/product-config) and `jose` are bundled
// in, so a customer's `npx` needs nothing else and no private package.
//
//   node scripts/pack.mjs --version 0.1.0 [--repository https://github.com/<owner>/<repo>] [--allow-missing-license]
//   cd pack && npm pack            (creates centasys-rg-engine-0.1.0.tgz)
//
// Publishing is normally done by the CI workflow (npm provenance, doc 12). The very first version may be published
// from a laptop, because npm trusted publishing can be configured only on a package that already exists.
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
// Every path below is relative to the pipeline folder, so the packer works from any folder. A --license path
// given by the caller is resolved against where the caller is, before the move.
const licenseArgIndex = argv.indexOf("--license");
const licenseArg = licenseArgIndex >= 0 && argv[licenseArgIndex + 1] ? resolve(argv[licenseArgIndex + 1]) : undefined;
process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const version = opt("version");
if (!version || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error("--version <x.y.z> is required (exact SemVer)");
  process.exit(2);
}
const repository = opt("repository");
if (repository && !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
  console.error("--repository must look like https://github.com/<owner>/<repo>");
  process.exit(2);
}
const out = "pack";
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const result = await build({
  absWorkingDir: process.cwd(), // esbuild notes the folder when it loads, which is before the move above
  entryPoints: ["src/cli.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile: join(out, "cli.js"),
  // The manifest records which engine produced it, so the package version is baked in at build time.
  define: { __RG_ENGINE_VERSION__: JSON.stringify(version) },
  metafile: true,
  logLevel: "warning",
  // Some bundled CommonJS code asks for require(); give the ESM output one.
  banner: { js: "import { createRequire as __rgCreateRequire } from 'node:module'; const require = __rgCreateRequire(import.meta.url);" },
});
// Nothing may remain to resolve at install time except Node's own modules.
const bad = Object.values(result.metafile.outputs)
  .flatMap((o) => o.imports ?? [])
  .filter((i) => !i.path.startsWith("node:") && !builtinModules.includes(i.path));
if (bad.length > 0) {
  console.error("The bundle still imports: " + bad.map((i) => i.path).join(", "));
  process.exit(1);
}

let license = "UNLICENSED";
const licenseFile = licenseArg ?? "LICENSE.md";
if (existsSync(licenseFile)) {
  cpSync(licenseFile, join(out, "LICENSE.md"));
  license = "SEE LICENSE IN LICENSE.md";
} else if (!argv.includes("--allow-missing-license")) {
  console.error("pipeline/LICENSE.md is missing: the terms need legal review first (decision D-10). For a sandbox-only tarball pass --allow-missing-license.");
  process.exit(1);
}

writeFileSync(join(out, "package.json"), JSON.stringify({
  name: "@centasys/rg-engine",
  version,
  description: "Release Governance engine: re-derives approval and work-item evidence, plans the release branch and signs a manifest.",
  type: "module",
  bin: { "rg-engine": "cli.js" },
  files: ["cli.js", "LICENSE.md", "README.md"],
  engines: { node: ">=20" },
  license,
  ...(repository ? { repository: { type: "git", url: `git+${repository}.git` } } : {}),
  publishConfig: { access: "public" },
}, null, 2) + "\n");
writeFileSync(join(out, "README.md"), "# @centasys/rg-engine\n\nThe Release Governance pipeline engine. It is run by the Release Governance pipeline template at an exact pinned version; it is not meant to be run by hand.\n\nUsing it requires a Release Governance subscription.\n");
console.log(`engine ${version} packaged in pipeline/${out}/ (${(readFileSync(join(out, "cli.js")).length / 1024).toFixed(0)} KiB)`);
