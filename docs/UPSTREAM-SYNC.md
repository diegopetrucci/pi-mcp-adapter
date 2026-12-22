# Upstream Sync Playbook (non-rebase, released-tag-only model)

This document is the source of truth for how this fork (`diegopetrucci/pi-mcp-adapter`) integrates changes from `nicobailon/pi-mcp-adapter` (upstream). The fork stays reviewable and close to upstream without replaying TLH changes on `upstream/main`.

## 1. Intake boundary: released upstream tags only

A normal intake is exactly one upstream **released version tag** (for example `v5.0.0`) and the commits reachable from that tag that are part of the released history. An upstream release tag is an audit anchor, not the fork's release identity.

Do not intake `upstream/main`, a moving branch, a pull request range, or a coherent feature cluster that has not been released. In particular, do not create a synthetic intake from unreleased commits merely because they look related. A later released tag can adopt those changes when the tag is reviewed as a whole. This released-tag-only boundary prevents accidental adoption of work that upstream has not shipped and keeps ledger rows reproducible.

The current v5.0.0 intake is bounded by upstream tag `v5.0.0` at commit `5783e5eacfe820829b18be5d4de91e5f46e79dbb`; commits after that tag, including `upstream/main`, are outside the intake. A later human-approved fix-only intake of released tag `v7.0.1` (commit `0beff98460567cd228ae08d99db5f169a1ad3034`, recorded 2026-12-22) adopted selected fixes only; see the fix-only squash-import subsection in section 2. The v2.36.0 boundary remains historical evidence and is documented in `docs/tlh-patch-inventory.md`.

## 2. Integration mechanism: explicit merge or squash-import PRs

Each released-tag intake is integrated through one of:

- an explicit **merge PR**, or
- a **squash-import PR** that brings in the reviewed released-tag range as one or a small number of fork commits.

The fork's history is **not** kept current by perpetual rebases onto `upstream/main`. Rebase/replay-on-top is rejected because it rewrites fork-only SHAs on every sync, weakens reviewability, and makes the patch history harder to audit.

### Human-approved fix-only squash-import intake

A human may approve an intake that adopts only upstream fixes from a released tag. The released tag is still the boundary (for example `v7.0.1`, reviewed as a whole against the previous intake), and it is integrated by a squash-import PR:

- Adopted fixes are ported or adapted by hand to the fork's structure, preserving every delta in `docs/tlh-patch-inventory.md`; upstream `dist/`, `CHANGELOG.md`, and lockfile hunks are not copied (the fork rebuilds `dist/` and regenerates its own lock).
- Every unadopted upstream commit (deferred features, fixes that depend on deferred features, surfaces the fork removed, human-skipped changes, tooling) is recorded as a `{ "ref", "reason" }` exception in the ledger row, with `status: "adopted-with-exceptions"`.
- The upstream tag is **not** merged, so it does not enter the fork DAG. The ledger row, not the DAG, is the record of what was adopted. The next released-tag intake must therefore re-review the deferred commits between the previous intake and this tag against the ledger exceptions instead of assuming they are present.
- The patch inventory gets a walk section recording the re-verification of each fork delta.

Each intake should produce:

- one fork PR that performs the merge/squash-import,
- one ledger row in `.upstream-ledger.jsonl`, and
- patch-inventory updates in `docs/tlh-patch-inventory.md` if a TLH delta was added, removed, or re-verified.

For the v2.36.0 intake, upstream merge `f0fb751243ba9c0ce363312a51b50f7ed1dd2e63` is the upstream intake merge and fork PR #15 merge `ead59f05a7f52878ee4234d5dc9568c361c7a732` is the fork integration merge. The completed annotated tag `tlh-v2.36.0` points to the fork merge, and `@diegopetrucci/pi-mcp-adapter@2.36.0` was published to npm on 2026-09-23 through the trusted GitHub Actions OIDC/provenance workflow.

For the finalized v5.0.0 intake, the released upstream tag commit is `5783e5eacfe820829b18be5d4de91e5f46e79dbb`; the observed fork WIP merge `28499318590a688a6f7ec3b56d6311b3cc770817` remains provenance evidence, not a newly created commit. Fork PR #17 integrates the intake at merge `a305e43e0abac015e6aeb988b15f1bba23f62e46`. Annotated tag `tlh-v5.0.0` object `1c3071dec6655f78d9f51110102a452047b3bf3f` targets that merge. `@diegopetrucci/pi-mcp-adapter@5.0.0` was published through trusted OIDC workflow run `37613129066`, and the [GitHub release record](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.0.0) was the latest release observed in the 2026-10-07 verification. Registry package identity/version, 226 package files, 117 `dist/` files, tarball integrity, and the registry-provided provenance payload binding the tarball to the exact tag, merge, and workflow were verified; independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed. The release explicitly selected `refs/tags/tlh-v5.0.0`; the workflow default remains `tlh-v2.36.0` and was not changed. Its adopted-with-exceptions walk is recorded in `docs/tlh-patch-inventory.md`.

## 3. Exception-only ledger plus git DAG are authoritative

**Path:** `.upstream-ledger.jsonl`

The ledger is JSONL, one JSON object per line, with one record per intake. New intake records append at the bottom; factual corrections amend the existing intake record in place and must not append duplicate rows.

Field schema:

| Field | Meaning |
| --- | --- |
| `date` | Intake integration date (`YYYY-MM-DD`). |
| `upstream_ref` | Released upstream tag covered by the intake; an isolated urgent hotfix may name its exact commit. |
| `intake_type` | `release` for a released tag, or exceptional `hotfix` for an isolated urgent fix between release intakes. No `cluster` rows are permitted. |
| `integration_pr` | Fork PR number/link, or an explicit merge/import reference. |
| `status` | `adopted`, `adopted-with-exceptions`, `rejected`, or `baseline`. |
| `exceptions` | Array of `{ "ref": "...", "reason": "..." }` objects; empty array when nothing was excluded. |
| `notes` | Free-text context for maintainers, including the exact merge and upstream tag commits when useful. |

The ledger records only:

- one-time baseline context,
- one row per real released-tag intake,
- explicit exceptions or rejections,
- high-value notes needed by future maintainers.

The **git DAG plus `.upstream-ledger.jsonl` are authoritative**. Heuristics such as `git cherry`, `git patch-id`, or future reports may be useful hints, but they never override the DAG/ledger record.

A `baseline` row is informational only. It marks the historical fork base and current review starting point; it does **not** assert that every upstream change after that base has been adopted.

## 4. TLH patch inventory must survive every intake

**Path:** `docs/tlh-patch-inventory.md`

This file lists the deliberate fork-only deltas and safeguards that must be re-checked whenever a released upstream tag is imported. At minimum, walk the dim connected-server footer, the lazy startup facade versus heavy runtime boundary, scoped package/trusted publishing identity, config ownership/write boundaries, context-bounded model-facing surfaces, and any security regression tests retained from an older backport.

## 5. Exceptional hotfixes between released-tag intakes

A single upstream commit may be recorded as `intake_type: "hotfix"` only when it is urgent, isolated, and cannot wait for the next released tag. It must receive its own ledger row explaining the urgency and stating that the next full released-tag intake must reconcile or supersede it; a hotfix must not broaden the released-tag boundary.

## 6. Fork release identity stays fork-owned

Upstream sync work must preserve the fork's release identity unless a separately approved ticket changes it:

- `package.json` `name` stays `@diegopetrucci/pi-mcp-adapter`;
- TLH decides the fork `version`; do not blindly adopt upstream version bumps during intake work;
- upstream `v*` tags are intake anchors, not fork release tags, and are never published as the fork's identity;
- the finalized v5.0.0 intake uses fork version `5.0.0`; the upstream tag remains an intake anchor, while the fork release uses annotated tag `tlh-v5.0.0`, PR #17 merge `a305e43e0abac015e6aeb988b15f1bba23f62e46`, and the published scoped package;
- fork release 5.0.1 is a fork-only patch with no intake or ledger row; its release evidence: Release-prep [PR #20](https://github.com/diegopetrucci/pi-mcp-adapter/pull/20) was squash-merged as [`f0d5d4efa884d1c6c84b301f8925beee94a54330`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/f0d5d4efa884d1c6c84b301f8925beee94a54330) and ships #19. Annotated tag `tlh-v5.0.1` object `9ec4f3c928fc7b898de762e4b0942a997b90b5d7` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.0.1) was latest at 5.0.1 publication. `@diegopetrucci/pi-mcp-adapter@5.0.1` was published through trusted OIDC [workflow run 39778515390](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/39778515390) dispatched from `main` with input `ref=tlh-v5.0.1`, so registry provenance records workflow ref `refs/heads/main` and commit `f0d5d4e` (the tag target) rather than the tag ref. npm dist-tag `latest` was `5.0.1` at publication; the package has 230 files, integrity `sha512-yN1cFPst5nbgm88WxZ+s8AlKcEwJvoC9RshK/6tgQxBjdckTSglS/DASa3k3xLMyB/W8qUG1Fkz0LNGFnC2rbw==`, and engines `^22.23.4 || ^24.22.1 || ^26.12.1`; the registry provenance payload subject digest matches the integrity. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed.
- fork release 5.0.2 is a fork-only patch with no intake or ledger row; its release evidence: Release-prep [PR #23](https://github.com/diegopetrucci/pi-mcp-adapter/pull/23) was squash-merged as [`069f061a3623dd9699e5a7dc8f0169360ecc495f`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/069f061a3623dd9699e5a7dc8f0169360ecc495f) and ships #22. Annotated tag `tlh-v5.0.2` object `1e96356e9915fdb24ee2fe3f906959ca48116d80` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.0.2) was latest at 5.0.2 publication. `@diegopetrucci/pi-mcp-adapter@5.0.2` was published through trusted OIDC [workflow run 39818321525](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/39818321525) dispatched from `main` with input `ref=tlh-v5.0.2`, so registry provenance records workflow ref `refs/heads/main` and commit `069f061` (the tag target) rather than the tag ref; the Sigstore transparency log index is `3394249318`. npm dist-tag `latest` was `5.0.2` at publication; the package has 231 files, integrity `sha512-Z+S4grugsBND4g216tOMvpAcOBp0fpD8mt40pvWvM5DUqiFMoUFWtJWoFvzKCfQL7UueF+eCuLWnwsD6ahBUuA==`, and engines `^22.23.4 || ^24.22.1 || ^26.12.1`; gitHead is `069f061`, and the registry provenance payload subject digest matches the integrity. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed.
- fork release 5.1.0 is a fork-only minor release with no intake or ledger row; its release evidence: Release-prep [PR #26](https://github.com/diegopetrucci/pi-mcp-adapter/pull/26) was squash-merged as [`10c0d731ff60e39b50b07c6bf2b322dfe0013a05`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/10c0d731ff60e39b50b07c6bf2b322dfe0013a05) and ships #25. Annotated tag `tlh-v5.1.0` object `8304d47e405627bac23570096eaa492c7a90881e` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.1.0) was latest at 5.1.0 publication. `@diegopetrucci/pi-mcp-adapter@5.1.0` was published through trusted OIDC [workflow run 42839376068](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/42839376068) dispatched from `main` with input `ref=tlh-v5.1.0`, so registry provenance records workflow ref `refs/heads/main` and commit `10c0d73` (the tag target) rather than the tag ref; the Sigstore transparency log index is `3788141669`. npm dist-tag `latest` was `5.1.0` at publication; the package has 235 files, integrity `sha512-VDjhbUaQTLRtTgNtQOQ8VKj2GnP5nyA4OMTi8nQH25Fm0eODu+p73paHxFFdPPbKINj4V3XqQIOyGOiGpB/LJQ==`, and engines `^22.23.4 || ^24.22.1 || ^26.12.1`; gitHead is `10c0d73`, and the registry provenance payload subject digest matches the integrity. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed.
- fork release 5.2.0 is a fork-only minor release with no intake or ledger row; its release evidence: Release-prep [PR #29](https://github.com/diegopetrucci/pi-mcp-adapter/pull/29) was squash-merged as [`e7a86cdcb33896f906969c4ec2b117427efbec17`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/e7a86cdcb33896f906969c4ec2b117427efbec17) and ships #28. Annotated tag `tlh-v5.2.0` object `d019854b4deb60f7402064fc9c670030847f5ca2` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.2.0) was latest at 5.2.0 publication. `@diegopetrucci/pi-mcp-adapter@5.2.0` was published through trusted OIDC [workflow run 42857163058](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/42857163058) dispatched from `main` with input `ref=tlh-v5.2.0`, so registry provenance records workflow ref `refs/heads/main` and commit `e7a86cd` (the tag target) rather than the tag ref; the Sigstore transparency log index is `3789665958`. npm dist-tag `latest` was `5.2.0` at publication; the package has 235 files, integrity `sha512-0iLuoseQQj8kyhH5VNlmcbnjPFojuWdaxvVt05Ois6i5FkTAK7parERHvcUSdLfQMHIedEtB8c+SZnUvb8A0JQ==`, and engines `^22.23.4 || ^24.22.1 || ^26.12.1`; gitHead is `e7a86cd`, and the registry provenance payload subject digest matches the integrity. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed.
- fork release 5.3.0 is a fork-only minor release with no intake or ledger row; its release evidence: Release-prep [PR #32](https://github.com/diegopetrucci/pi-mcp-adapter/pull/32) was squash-merged as [`6fc0606b7bf35bb62b042381032db774d6630a8f`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/6fc0606b7bf35bb62b042381032db774d6630a8f) and ships #31. Annotated tag `tlh-v5.3.0` object `505c240c0f20fce1343d9c79ee871b4d487bc4d7` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.3.0) was latest at 5.3.0 publication. `@diegopetrucci/pi-mcp-adapter@5.3.0` was published through trusted OIDC [workflow run 46740380832](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/46740380832) dispatched from `main` with input `ref=tlh-v5.3.0`, so registry provenance records workflow ref `refs/heads/main` and commit `6fc0606` (the tag target) rather than the tag ref; the Sigstore transparency log index is `4204086315`. npm dist-tag `latest` was `5.3.0` at publication; the package has 243 files, integrity `sha512-5Dfu3xSWKNHswtY8SlatnF1XnwOrWUEnsAt3CN/hbvrhAwX3w6aMIyRZhxxLb5KTth1+OVQleWKRC6wFwLqPSA==`, and engines `^22.23.4 || ^24.22.1 || ^26.12.1`; gitHead is `6fc0606`, and the registry provenance payload subject digest matches the integrity. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed.
- fork release 5.4.0 is a fork-only minor release with no intake or ledger row; its release evidence: Release-prep [PR #35](https://github.com/diegopetrucci/pi-mcp-adapter/pull/35) was squash-merged as [`7c18572cff5fff19e7504cdf5a3ede86ae13b000`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/7c18572cff5fff19e7504cdf5a3ede86ae13b000) and ships #34. Annotated tag `tlh-v5.4.0` object `4afc36497fe6a74b6589f8b889fa59237ac8a255` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.4.0) was latest at 5.4.0 publication. `@diegopetrucci/pi-mcp-adapter@5.4.0` was published through trusted OIDC [workflow run 49536136741](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/49536136741) dispatched from `main` with input `ref=tlh-v5.4.0`, so registry provenance records workflow ref `refs/heads/main` and commit `7c18572` (the tag target) rather than the tag ref; the Sigstore transparency log index is `4417311095`. npm dist-tag `latest` was `5.4.0` at publication; the package has 243 files, integrity `sha512-A9mLEGoNx74EaE2bomdIwJYVfN/P+Io7A6ICzaKY9iiVbFItdO1SaHHigb9q+IRwgmMMfY/j+TUsYiRsMOQlHg==`, and engines `^22.23.4 || ^24.22.1 || ^26.12.1`; gitHead is `7c18572`. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed.
- fork release 5.5.0 is a fork-only minor release with no intake or ledger row; its release evidence: Release-prep [PR #38](https://github.com/diegopetrucci/pi-mcp-adapter/pull/38) was squash-merged as [`437ea4c136133ac4e23aec977d21ab19feafeb59`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/437ea4c136133ac4e23aec977d21ab19feafeb59) and ships #37. Annotated tag `tlh-v5.5.0` object `3ea52221d8e663e4e81d46dde45d5e11172e104b` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.5.0) is latest. `@diegopetrucci/pi-mcp-adapter@5.5.0` was published through trusted OIDC [workflow run 50339896929](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/50339896929) dispatched from `main` with input `ref=tlh-v5.5.0`, so registry provenance records workflow ref `refs/heads/main` and commit `437ea4c` (the tag target) rather than the tag ref; the Sigstore transparency log index is `4468326617`. npm dist-tag `latest` is `5.5.0`; the package has 243 files, integrity `sha512-Ffapey59jHQ+duYZRf5TJwT4KSsjKD6nkmkXiFfpUTiD6+BbIKtAYn2KCy2Bz8kje27Ysa0fPO37lYzEAsRIng==`, and engines `^22.23.4 || ^24.22.1 || ^26.12.1`; gitHead is `437ea4c`. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed.
- fork releases use `tlh-v*` tags;
- if an upstream intake adopts a `package-lock.json`, regenerate it from the resolved, scoped fork `package.json` rather than hand-merging the upstream lockfile;
- fork release/publish workflow remains the trusted-publishing path in `.github/workflows/release.yml`, with dependency installation and public-artifact build before `npm publish --provenance`;
- changelog/docs should preserve both upstream-adopted context and TLH fork release notes when they coexist; inherited upstream exclusion claims must be labeled as historical context when a later fork intake restores a surface.

## 7. Reporting helpers are non-authoritative

Any future upstream report at `scripts/upstream-report.*` is read-only operator aid only. It may summarize ahead/behind counts or likely already-applied commits, but it must never be treated as proof of adoption or as a substitute for ledger bookkeeping.
