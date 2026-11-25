# Security policy

## Reporting a vulnerability
Please report suspected vulnerabilities privately through this repository's **Security** tab, **Report a vulnerability**. Please do not open a public issue or pull request for a security problem.

Include what you found, how to reproduce it, and which version of `@centasys/rg-engine` you tested.

## What we look at most closely
* Anything that could make the engine trust data that came from a browser or from a pull request author.
* Anything that could expose a token, a key, source code or pull request content.
* Anything that could let a release proceed without the approvals, policy results and work-item evidence that the engine re-derives.
* Anything that weakens the signature, the stored manifest or the `verify` command.

## Supported versions
Only the latest published version receives fixes. Pipelines pin an exact version, so upgrading is a deliberate change in your own pipeline file.
