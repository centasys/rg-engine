# rg-engine

The pipeline engine of **Release Governance**, published as the npm package [`@centasys/rg-engine`](https://www.npmjs.com/package/@centasys/rg-engine).

It runs inside **your own Azure DevOps pipeline**. It re-collects approval, branch-policy and work-item evidence from Azure DevOps itself, plans and builds a release branch from the pull requests you chose, and (on plans that include signed evidence) signs a manifest with a key in **your** Azure Key Vault and stores it in write-once Blob storage in **your** subscription.

This repository exists so you and your auditors can read exactly what runs in your pipeline. Every release of the package is built from a tag here, by GitHub Actions, and published with npm provenance, so the package on npm can be traced back to the commit it was built from.

> Release Governance is evidence automation for change-management controls. It does not make an organization compliant with any standard.

## How it is used
You do not run it by hand. The pipeline template in [`pipeline/templates/rg-run.yml`](pipeline/templates/rg-run.yml) runs it at an **exact version you pin** in your own, protected pipeline file:

```
npx --yes --package "@centasys/rg-engine@<x.y.z>" rg-engine run
```

* The engine receives pull request **numbers and branch names** only. It never trusts anything a browser sent.
* It never sends source code or pull request content to the licensing service. The licensing call carries license information only.
* Parameters reach it through environment variables, never through shell text.

Other commands:

```
rg-engine bind                              one-time: connect an organization to a subscription
rg-engine verify <manifest.json> <manifest.jws> <public-key.pem> [--receipt <receipt.json> [--online]]
```

`verify` checks a signed manifest offline, and with `--receipt` checks it against the copy in your immutable storage.

## Build and test
Needs Node 20 or newer, pnpm, and git 2.38 or newer.

```
pnpm install
pnpm build
pnpm test
```

## Releases
A release is made by pushing a tag such as `v0.1.0`. The `publish` workflow builds, tests, packages (`pipeline/scripts/pack.mjs`) and publishes to npm using npm trusted publishing (no stored token) with provenance.

## Reporting a security problem
Please use GitHub's **Report a vulnerability** (the Security tab of this repository) rather than a public issue. See [SECURITY.md](SECURITY.md).

## Licence
This is source-available software, not open source. You may read, audit and build it to check what it does. Using it to run releases requires a Release Governance subscription. See [pipeline/LICENSE.md](pipeline/LICENSE.md).
