# Release Governance Engine: Source-Available License

Copyright (c) 2026 Centasys Ltd. All rights reserved.

This is **not** an open-source license. The source code of the Release Governance engine (the "Engine") is published so that you, your security team and your auditors can read it and check what it does. Using it requires a Release Governance subscription or trial.

By installing, running, copying or reading the Engine you accept this license. If you do not accept it, do not use the Engine.

## 1. Definitions

- **"Engine"** means the `@centasys/rg-engine` package, its source code, its build and test scripts, and the pipeline templates distributed with it, in every version.
- **"Licensor"** means Centasys Ltd ("we", "us").
- **"You"** means the organization that holds the Subscription, and any person acting for it.
- **"Subscription"** means a subscription to Release Governance bought through Azure Marketplace, or a free trial offered by us.
- **"EULA"** means the Release Governance End User License Agreement, published at the address on the Terms page of the Release Governance website.
- **"Service"** has the meaning in the EULA.

## 2. What you may do

Subject to this license, while your Subscription is active you may:

1. **Use** the Engine in the Azure DevOps organizations and Azure subscriptions that your Subscription allows, for your own internal business purposes, within the limits of your plan.
2. **Install and mirror** the unmodified, published package in your own package feeds, artifact stores and build agents, for use under paragraph 1.
3. **Read, inspect and audit** the source code at any time, whether or not you have a Subscription, and let your employees, auditors, assessors and security advisers do the same, for the purposes of evaluating the security of the Engine, evaluating a purchase, and assessing your own controls.
4. **Build the Engine from source** for the sole purpose of checking that the published package matches the source, and **run its tests** for the same purpose.
5. **Make private changes for testing** that you do not use to run a release, do not share, and delete when the test ends.
6. **Report problems** to us.

You may keep reading and verifying the source after your Subscription ends. You may not use the Engine to run a release after it ends.

## 3. What you may not do

You may not, and may not let anyone else:

1. use the Engine to run a release, bundle pull requests or write evidence without a Subscription;
2. **change the Engine, or run a changed or rebuilt copy, so as to** remove, bypass, weaken or disable a license check, an entitlement, an organization limit, a developer limit, the signed license statement, a separation-of-duties check, or the evidence the Engine collects and signs;
3. publish, sell, rent, lease, sublicense or offer the Engine, a changed copy of it, or a service built mainly on it, to anyone outside your organization;
4. use the Engine to build a product or service that competes with Release Governance;
5. copy any of the Engine's code into another project, except small excerpts that the law allows you to quote;
6. remove or change a copyright, license or attribution notice;
7. publish another package under the name `@centasys/rg-engine` or a name that could be mistaken for it, or use our names or logos in a way that suggests we endorse you;
8. use the Engine to harm others, to break the law, or to attack or overload the licensing service.

Where the law gives you a right that this license cannot take away (for example, to make a back-up copy, to study how a program works, or to decompile it to the extent needed for interoperability), this license does not limit it.

## 4. Ownership

We and our licensors own the Engine and everything in it. This license gives you a right to use it. It does not transfer ownership, and we keep every right not granted here, including the right to license the Engine to others on other terms.

You own your own data, source code, pull requests, work items and the evidence records that the Engine creates in your storage. The Engine does not send your source code or pull request content to us (see the Privacy Notice).

## 5. Contributions and feedback

We do not accept code contributions to the public repository unless we have agreed it with you in writing beforehand. If you send us a suggestion, comment or other feedback, you give us a free, permanent, worldwide license to use it without restriction and without owing you anything. Please report security problems as the repository's security policy says, and not in a public issue.

## 6. Third-party software

The Engine package includes the following third-party software, under its own license, shown at the end of this file. Those terms apply to that software, not to the rest of the Engine.

- **jose**, copyright (c) 2018 Filip Skokan, MIT License.

## 7. Warranty and liability

The warranty, the limits of liability and the indemnities in the EULA apply to the Engine, as part of the Service, to the same extent as they apply to the rest of the Service. If you have no Subscription and only read or test the Engine, then, to the fullest extent the law allows, the Engine is provided "as is" without any warranty or condition, and we are not liable for any loss arising from it, except for liability that the law does not allow us to limit or exclude (including death or personal injury caused by negligence, and fraud).

## 8. Ending this license

This license ends automatically if you breach section 3. It also ends for use that needs a Subscription when your Subscription ends. When it ends, you must stop running the Engine for releases and delete any changed copies. Sections 3, 4, 5, 7, 8, 9 and 10 survive it, as do your reading and verification rights in paragraphs 2.3 and 2.4.

## 9. Relationship with the EULA

This license and the EULA are read together. If they conflict about your use of the Engine under a Subscription, the EULA prevails. If you have no Subscription, this license is the whole agreement between us about the Engine.

## 10. General

1. **Governing law.** This license, and any dispute or claim (including a non-contractual dispute or claim) arising out of or in connection with it, is governed by the law of England and Wales. The courts of England and Wales have exclusive jurisdiction, except that either of us may ask any competent court for an urgent injunction to protect intellectual property or the security of the Service.
2. **Third parties.** Only you and we may enforce this license. No other person has any right under the Contracts (Rights of Third Parties) Act 1999 to enforce it.
3. **If part of it fails.** If a court finds part of this license unenforceable, the rest continues, and the unenforceable part is replaced by the closest enforceable term.
4. **No waiver.** If we do not enforce a right straight away, we have not given it up.
5. **Changes.** We may publish a new version of this license with a new version of the Engine. A version you have already received keeps the license it came with, unless you choose to use a newer one.
6. **Contact.** Questions about this license: see the contact details on the Support page of the Release Governance website.

---

## Third-party license notices

### jose

The MIT License (MIT)

Copyright (c) 2018 Filip Skokan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
