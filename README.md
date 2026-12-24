<p>
  <img src="banner.png" alt="pi-mcp-adapter" width="1100">
</p>

# Pi MCP Adapter

> TLH fork note: this fork is maintained for **The Last Harness (tlh)**, where tlh automation bundles and pins it for compatibility. It is not intended as a general standalone distribution target outside that TLH use.

Requires Node.js **22.23.4+ (22.x), 24.22.1+ (24.x), or 26.15.1+ (26.x)**. Other release lines and prereleases are unsupported. In this source tree, HTTP transports, endpoint probes, OAuth, and provider requests fail closed on older runtimes, even if npm ignores `engines`. See [runtime security and custom trust](docs/servers.md#runtime-security-and-custom-trust).

Use MCP servers with [Pi](https://github.com/badlogic/pi-mono/) without burning your context window.

https://github.com/user-attachments/assets/4b7c66ff-e27e-4639-b195-22c3db406a5a

## Why This Exists

Mario wrote about [why you might not need MCP](https://mariozechner.at/posts/2025-11-02-what-if-you-dont-need-mcp/). The problem: tool definitions are verbose. A single MCP server can burn 10k+ tokens, and you're paying that cost whether you use those tools or not. Connect a few servers and you've burned half your context window before the conversation starts.

His take: skip MCP entirely, write simple CLI tools instead.

But the MCP ecosystem has useful stuff - databases, browsers, APIs. This adapter gives you access without the bloat. One proxy tool (~200 tokens) instead of hundreds. The agent discovers what it needs on-demand. Servers only start when you actually use them.

## pi-mcp-adapter vs Pi's built-in MCP

Since then, Pi 0.99 added MCP support of its own, which also keeps tool definitions out of context. Installing the adapter replaces it in Pi sessions. What you get by switching:

- **Install many servers without paying for idle ones.** The built-in starts every enabled server in every Pi session and keeps it running until the session ends. By default, the adapter starts a server when the model first calls it and stops it after 10 idle minutes.
- **Fewer tokens on everyday calls.** By default, the built-in runs every MCP call as a `codemode` script, even a single lookup. The adapter's scripts are off by default, so a lookup is one small JSON call to the `mcp` tool, which cost 10–33% less in our tests. For bulk work across many records, turn scripts on with `settings.scriptMode`; then it costs about the same as `codemode`.
- **More servers work fully.** Servers can ask you questions through forms, show interactive UIs, and offer prompt templates as slash commands. The built-in doesn't handle these.
- **Predictable tool search.** The adapter searches tool names and descriptions by words and supports explicit regular-expression searches.
- **Sign-in tokens go in your OS keychain** by default (an encrypted file is opt-in), not in a plain JSON file under `~/.pi/agent`.
- **Adding servers is easier.** Add definitions to a config file or use `/mcp-adapter setup`, which previews writes before changing files. Servers already configured in Cursor, Claude Code, Codex, or VS Code can be imported with setup, which also adds presets such as Figma and GitHub.

The built-in has two things the adapter doesn't: Pi's permission extensions see each MCP call as its own tool call without changes, and it sends roots (the session directory) to servers. Pi's `codemode` works with both.

| | Pi's built-in MCP | pi-mcp-adapter |
|---|---|---|
| Servers running | Every enabled server, for the whole session | Only servers in use; each stops after 10 idle minutes |
| Server memory (100 installed, 3 in use) | 7.0 GB at start, 5.9 GB after 15 minutes | Only the 3 in use, then none once they're idle |
| How the model reaches tools | Default: `codemode` scripts. Per server: direct, or loaded by `tool_search` | Default: one `mcp` proxy tool. Per server: direct, or loaded by `tool_search`. Scripts: Pi's `codemode` (add `"+codemode"` to `defaultTools`) or the adapter's `mcpScript`, both opt-in |
| Token cost | By default, every call is a `codemode` script | Compared with the built-in's default, single lookups cost 10–33% less. For bulk work, turn on `scriptMode`; without it, bulk tasks cost up to 7× more ([measured](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/pi-builtin-comparison.md#measured-token-cost)) |
| Tool search | `tool_search`, ranked by words | `mcp({ search })` ranked by words or regex. |
| OAuth tokens | JSON file in `~/.pi/agent` | OS keychain |
| MCP prompts, elicitation, sampling, Tasks | No | Yes; Tasks need `"protocolVersion": "auto"` |
| MCP UI apps | Left out | Off by default like Claude Code and Codex CLI; opt in with `MCP_UI_VIEWER` for a native window or browser |
| Add a server | `pi mcp add` in a shell, then `/reload` | Add to a config file, or use `/mcp-adapter setup` |
| Configs from Cursor, Claude Code, Codex, VS Code | Convert by hand | Imported |
| Guided setup in a session | No; `/mcp` manages servers that are already configured | `/mcp-adapter setup` overlay: imports configs found on your machine, adds presets (Figma desktop and RepoPrompt when installed, GitHub, Notion, Context7, DeepWiki, Parallel Search, Chrome DevTools), and previews each file change before writing |
| Ask before risky tools | Through a permission extension, which sees every MCP call | Built in (`approveTools`); permission extensions see proxy calls as the proxy tool |
| Roots (session directory sent to servers) | Yes | No |
| Shell commands | `pi mcp add`, `remove`, `list` | `pi-mcp-adapter init`, `doctor` |
| Transports | stdio, streamable HTTP | stdio, streamable HTTP, legacy SSE, `rmcp-mux` socket |

Over a session, measured with 100 small local servers:

| 100 servers installed, 3 used | Pi's built-in MCP | pi-mcp-adapter |
|---|---|---|
| Servers running at session start | 100 | 0 |
| While you use 3 | 100 | 3 |
| After the idle timeout (10 min) | 100 | 0 |

Stopping a server doesn't take its tools away: the model can still search them, and a stopped server starts again on its next call (0.1–0.3 s for a small local server). For a server that must keep state between calls, set `"lifecycle": "lazy-keep-alive"`. The first session briefly starts new servers, 10 at a time, to read their tool lists. [Measurements and details](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/pi-builtin-comparison.md#measured-with-100-servers).

The [full comparison](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/pi-builtin-comparison.md) has every row with sources, as of Pi 0.99.2.

While the built-in is turned on, Pi may warn at startup and `/reload` that it was not loaded. The adapter does not modify Pi's user or project settings; disable the built-in explicitly in `pi config` when both extensions are installed. If you remove the adapter, turn the built-in back on there ([details](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/configuration.md#pis-built-in-mcp)).

## Install

If you use Node 26, upgrade the host to 26.15.1 or later in the 26.x line and restart Pi before using the adapter. Versions 5.6.0 and later refuse MCP HTTP access on Node 26 releases before 26.15.1 (stdio servers still run); keep the host patched independently.

```bash
pi install npm:@diegopetrucci/pi-mcp-adapter@5.6.2
```

TLH automation should use this exact pinned install target. Upstream tags are intake anchors only (`v5.0.0` full intake, `v7.0.1` fix-only intake); the fork-owned package identity and version are `@diegopetrucci/pi-mcp-adapter@5.6.2` for bundled tlh integration. Version 5.6.2 is a fork-only patch release (no upstream intake) shipping the config path identity memoization startup fix; its release evidence: [PR #47](https://github.com/diegopetrucci/pi-mcp-adapter/pull/47), which carried both the fix and the release prep, was squash-merged as [`706a72680d1f048c3b363afd723a22215ad3463d`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/706a72680d1f048c3b363afd723a22215ad3463d). Annotated SSH-signed tag `tlh-v5.6.2` object `247a674d1924c0194227a70e75a72139f4afc529` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.6.2) is latest. `@diegopetrucci/pi-mcp-adapter@5.6.2` was published through trusted OIDC [workflow run 51543186520](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/51543186520) dispatched from `main` with input `ref=tlh-v5.6.2`; the Sigstore transparency log index is `4575461743`. npm dist-tag `latest` is `5.6.2`; the package has 243 files, integrity `sha512-3GlWdNGyPCA7syi0athyNAFfrAcvsfgv1g9K7bjNDwfYq8OiKcoBfxPLHek/wCpsN+bEW9MXD+JRADyQKmZf0Q==`, and engines `^22.23.4 || ^24.22.1 || ^26.15.1`; gitHead is `706a726`. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed. Version 5.6.1 was the fork patch release shipping the #966 Windows URL-opening hotfix ([#44](https://github.com/diegopetrucci/pi-mcp-adapter/pull/44)); its release evidence: Release-prep [PR #45](https://github.com/diegopetrucci/pi-mcp-adapter/pull/45) was squash-merged as [`3554cbc3c8ede672ba4a205fc2ca2ca977211f22`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/3554cbc3c8ede672ba4a205fc2ca2ca977211f22) and ships #44. Annotated SSH-signed tag `tlh-v5.6.1` object `d878d9f2ce03d91ef97730b8e3cc56bcaac1d245` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.6.1) was latest at 5.6.1 publication. `@diegopetrucci/pi-mcp-adapter@5.6.1` was published through trusted OIDC [workflow run 51190886395](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/51190886395) dispatched from `main` with input `ref=tlh-v5.6.1`, so registry SLSA provenance records workflow `.github/workflows/release.yml` at `refs/heads/main` and commit `3554cbc` (the tag target) rather than the tag ref; the Sigstore transparency log index is `4552726784`. npm dist-tag `latest` was `5.6.1` at publication; the package has 243 files, integrity `sha512-xABELJBrj+BVxaq74b1Wol7gCYsZR/65/E1I3P0boYudhUIR1Xcla9kmjyUF5h1vL+QfI00OWgE+ytLNxNLoLg==`, and engines `^22.23.4 || ^24.22.1 || ^26.15.1`; gitHead is `3554cbc`; there is no `open` dependency. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed. Version 5.6.0 was the fork release shipping the fix-only intake of released upstream v7.0.1 ([#41](https://github.com/diegopetrucci/pi-mcp-adapter/pull/41)) and the Node 26 runtime check ([#39](https://github.com/diegopetrucci/pi-mcp-adapter/pull/39)); its release evidence: Release-prep [PR #42](https://github.com/diegopetrucci/pi-mcp-adapter/pull/42) was squash-merged as [`16e37676569aa1bbf03c954203040b3625ca3386`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/16e37676569aa1bbf03c954203040b3625ca3386) and ships #39 and #41. Annotated SSH-signed tag `tlh-v5.6.0` object `a43d454d78a7d0a18fda650609eb2196577920bf` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.6.0) was latest at 5.6.0 publication. `@diegopetrucci/pi-mcp-adapter@5.6.0` was published through trusted OIDC [workflow run 51171836009](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/51171836009) dispatched from `main` with input `ref=tlh-v5.6.0`, so registry SLSA provenance records workflow `.github/workflows/release.yml` at `refs/heads/main` and commit `16e3767` (the tag target) rather than the tag ref; the Sigstore transparency log index is `4551247183`. npm dist-tag `latest` was `5.6.0` at publication; the package has 243 files, integrity `sha512-ebZ8jqV8VET8X7J1wVIN8MknVTpBq2XOoHiScvgts5pbKkDXe5WAVBG96X2rsTjgp1o+6Y5PWtblYwa9QZ+IQw==`, and engines `^22.23.4 || ^24.22.1 || ^26.15.1`; gitHead is `16e3767`. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed. Version 5.5.0 is a fork-only minor release (5.4.0 plus [#37](https://github.com/diegopetrucci/pi-mcp-adapter/pull/37), project MCP server approval removed; Pi/TLH project trust is the only gate); its release evidence: Release-prep [PR #38](https://github.com/diegopetrucci/pi-mcp-adapter/pull/38) was squash-merged as [`437ea4c136133ac4e23aec977d21ab19feafeb59`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/437ea4c136133ac4e23aec977d21ab19feafeb59) and ships #37. Annotated tag `tlh-v5.5.0` object `3ea52221d8e663e4e81d46dde45d5e11172e104b` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.5.0) was latest at 5.5.0 publication. `@diegopetrucci/pi-mcp-adapter@5.5.0` was published through trusted OIDC [workflow run 50339896929](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/50339896929) dispatched from `main` with input `ref=tlh-v5.5.0`, so registry provenance records workflow ref `refs/heads/main` and commit `437ea4c` (the tag target) rather than the tag ref; the Sigstore transparency log index is `4468326617`. npm dist-tag `latest` was `5.5.0` at publication; the package has 243 files, integrity `sha512-Ffapey59jHQ+duYZRf5TJwT4KSsjKD6nkmkXiFfpUTiD6+BbIKtAYn2KCy2Bz8kje27Ysa0fPO37lYzEAsRIng==`, and engines `^22.23.4 || ^24.22.1 || ^26.12.1`; gitHead is `437ea4c`. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed. Version 5.4.0 was a fork-only minor release (5.3.0 plus [#34](https://github.com/diegopetrucci/pi-mcp-adapter/pull/34)); its release evidence: Release-prep [PR #35](https://github.com/diegopetrucci/pi-mcp-adapter/pull/35) was squash-merged as [`7c18572cff5fff19e7504cdf5a3ede86ae13b000`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/7c18572cff5fff19e7504cdf5a3ede86ae13b000) and ships #34. Annotated tag `tlh-v5.4.0` object `4afc36497fe6a74b6589f8b889fa59237ac8a255` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.4.0) was latest at 5.4.0 publication. `@diegopetrucci/pi-mcp-adapter@5.4.0` was published through trusted OIDC [workflow run 49536136741](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/49536136741) dispatched from `main` with input `ref=tlh-v5.4.0`, so registry provenance records workflow ref `refs/heads/main` and commit `7c18572` (the tag target) rather than the tag ref; the Sigstore transparency log index is `4417311095`. npm dist-tag `latest` was `5.4.0` at publication; the package has 243 files, integrity `sha512-A9mLEGoNx74EaE2bomdIwJYVfN/P+Io7A6ICzaKY9iiVbFItdO1SaHHigb9q+IRwgmMMfY/j+TUsYiRsMOQlHg==`, and engines `^22.23.4 || ^24.22.1 || ^26.12.1`; gitHead is `7c18572`. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed. Version 5.3.0 was a fork-only minor release (5.2.0 plus [#31](https://github.com/diegopetrucci/pi-mcp-adapter/pull/31)); its release evidence: Release-prep [PR #32](https://github.com/diegopetrucci/pi-mcp-adapter/pull/32) was squash-merged as [`6fc0606b7bf35bb62b042381032db774d6630a8f`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/6fc0606b7bf35bb62b042381032db774d6630a8f) and ships #31. Annotated tag `tlh-v5.3.0` object `505c240c0f20fce1343d9c79ee871b4d487bc4d7` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.3.0) was latest at 5.3.0 publication. `@diegopetrucci/pi-mcp-adapter@5.3.0` was published through trusted OIDC [workflow run 46740380832](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/46740380832) dispatched from `main` with input `ref=tlh-v5.3.0`, so registry provenance records workflow ref `refs/heads/main` and commit `6fc0606` (the tag target) rather than the tag ref; the Sigstore transparency log index is `4204086315`. npm dist-tag `latest` was `5.3.0` at publication; the package has 243 files, integrity `sha512-5Dfu3xSWKNHswtY8SlatnF1XnwOrWUEnsAt3CN/hbvrhAwX3w6aMIyRZhxxLb5KTth1+OVQleWKRC6wFwLqPSA==`, and engines `^22.23.4 || ^24.22.1 || ^26.12.1`; gitHead is `6fc0606`, and the registry provenance payload subject digest matches the integrity. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed. Version 5.2.0 was a fork-only minor release (5.1.0 plus [#28](https://github.com/diegopetrucci/pi-mcp-adapter/pull/28)); its release evidence: Release-prep [PR #29](https://github.com/diegopetrucci/pi-mcp-adapter/pull/29) was squash-merged as [`e7a86cdcb33896f906969c4ec2b117427efbec17`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/e7a86cdcb33896f906969c4ec2b117427efbec17) and ships #28. Annotated tag `tlh-v5.2.0` object `d019854b4deb60f7402064fc9c670030847f5ca2` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.2.0) was latest at 5.2.0 publication. `@diegopetrucci/pi-mcp-adapter@5.2.0` was published through trusted OIDC [workflow run 42857163058](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/42857163058) dispatched from `main` with input `ref=tlh-v5.2.0`, so registry provenance records workflow ref `refs/heads/main` and commit `e7a86cd` (the tag target) rather than the tag ref; the Sigstore transparency log index is `3789665958`. npm dist-tag `latest` was `5.2.0` at publication; the package has 235 files, integrity `sha512-0iLuoseQQj8kyhH5VNlmcbnjPFojuWdaxvVt05Ois6i5FkTAK7parERHvcUSdLfQMHIedEtB8c+SZnUvb8A0JQ==`, and engines `^22.23.4 || ^24.22.1 || ^26.12.1`; gitHead is `e7a86cd`, and the registry provenance payload subject digest matches the integrity. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed. Version 5.1.0 was a fork-only minor release (5.0.2 plus [#25](https://github.com/diegopetrucci/pi-mcp-adapter/pull/25)); its release evidence: Release-prep [PR #26](https://github.com/diegopetrucci/pi-mcp-adapter/pull/26) was squash-merged as [`10c0d731ff60e39b50b07c6bf2b322dfe0013a05`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/10c0d731ff60e39b50b07c6bf2b322dfe0013a05) and ships #25. Annotated tag `tlh-v5.1.0` object `8304d47e405627bac23570096eaa492c7a90881e` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.1.0) was latest at 5.1.0 publication. `@diegopetrucci/pi-mcp-adapter@5.1.0` was published through trusted OIDC [workflow run 42839376068](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/42839376068) dispatched from `main` with input `ref=tlh-v5.1.0`, so registry provenance records workflow ref `refs/heads/main` and commit `10c0d73` (the tag target) rather than the tag ref; the Sigstore transparency log index is `3788141669`. npm dist-tag `latest` was `5.1.0` at publication; the package has 235 files, integrity `sha512-VDjhbUaQTLRtTgNtQOQ8VKj2GnP5nyA4OMTi8nQH25Fm0eODu+p73paHxFFdPPbKINj4V3XqQIOyGOiGpB/LJQ==`, and engines `^22.23.4 || ^24.22.1 || ^26.12.1`; gitHead is `10c0d73`, and the registry provenance payload subject digest matches the integrity. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed. Version 5.0.2 was a fork-only patch (5.0.1 plus [#22](https://github.com/diegopetrucci/pi-mcp-adapter/pull/22)); its release evidence: Release-prep [PR #23](https://github.com/diegopetrucci/pi-mcp-adapter/pull/23) was squash-merged as [`069f061a3623dd9699e5a7dc8f0169360ecc495f`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/069f061a3623dd9699e5a7dc8f0169360ecc495f) and ships #22. Annotated tag `tlh-v5.0.2` object `1e96356e9915fdb24ee2fe3f906959ca48116d80` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.0.2) was latest at 5.0.2 publication. `@diegopetrucci/pi-mcp-adapter@5.0.2` was published through trusted OIDC [workflow run 39818321525](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/39818321525) dispatched from `main` with input `ref=tlh-v5.0.2`, so registry provenance records workflow ref `refs/heads/main` and commit `069f061` (the tag target) rather than the tag ref; the Sigstore transparency log index is `3394249318`. npm dist-tag `latest` was `5.0.2` at publication; the package has 231 files, integrity `sha512-Z+S4grugsBND4g216tOMvpAcOBp0fpD8mt40pvWvM5DUqiFMoUFWtJWoFvzKCfQL7UueF+eCuLWnwsD6ahBUuA==`, and engines `^22.23.4 || ^24.22.1 || ^26.12.1`; gitHead is `069f061`, and the registry provenance payload subject digest matches the integrity. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed. Version 5.0.1 was a fork-only patch on top of the upstream v5.0.0 intake; Release-prep [PR #20](https://github.com/diegopetrucci/pi-mcp-adapter/pull/20) was squash-merged as [`f0d5d4efa884d1c6c84b301f8925beee94a54330`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/f0d5d4efa884d1c6c84b301f8925beee94a54330) and ships #19. Annotated tag `tlh-v5.0.1` object `9ec4f3c928fc7b898de762e4b0942a997b90b5d7` targets that commit, and the [GitHub release](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.0.1) was latest at 5.0.1 publication. `@diegopetrucci/pi-mcp-adapter@5.0.1` was published through trusted OIDC [workflow run 39778515390](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/39778515390) dispatched from `main` with input `ref=tlh-v5.0.1`, so registry provenance records workflow ref `refs/heads/main` and commit `f0d5d4e` (the tag target) rather than the tag ref. npm dist-tag `latest` was `5.0.1` at publication; the package has 230 files, integrity `sha512-yN1cFPst5nbgm88WxZ+s8AlKcEwJvoC9RshK/6tgQxBjdckTSglS/DASa3k3xLMyB/W8qUG1Fkz0LNGFnC2rbw==`, and engines `^22.23.4 || ^24.22.1 || ^26.12.1`; the registry provenance payload subject digest matches the integrity. Independent cryptographic signature verification, live-provider E2E, and fresh audits are not claimed. The v5.0.0 intake release was integrated through [PR #17](https://github.com/diegopetrucci/pi-mcp-adapter/pull/17) at merge [`a305e43e0abac015e6aeb988b15f1bba23f62e46`](https://github.com/diegopetrucci/pi-mcp-adapter/commit/a305e43e0abac015e6aeb988b15f1bba23f62e46), published through [OIDC workflow run 37613129066](https://github.com/diegopetrucci/pi-mcp-adapter/actions/runs/37613129066), and released as [`tlh-v5.0.0`](https://github.com/diegopetrucci/pi-mcp-adapter/releases/tag/tlh-v5.0.0).

Maintainer note: upstream intake policy for this fork lives in `docs/UPSTREAM-SYNC.md`, with fork-only delta tracking in `docs/tlh-patch-inventory.md`.

Restart Pi after installation.

> **DeepSeek Harness (third-party bridge):** Run the unmodified adapter in DSH via [pi2dsh](https://github.com/weijiafu14/pi2dsh); see the [verified dsh-TUI and Web MCP guide](https://github.com/weijiafu14/pi2dsh/tree/main/examples/tui-mcp).

## What happens on first run

The adapter reads standard MCP files automatically. No extra setup needed if you already have them.

| You already have... | What happens |
|---------------------|--------------|
| `.mcp.json` or `~/.config/mcp/mcp.json` | Pi uses it immediately. Use `.mcp.json` for project/team sharing and `~/.config/mcp/mcp.json` for all projects. |
| Servers added with `pi mcp add` (`~/.pi/agent/mcp.json`, `.pi/mcp.json`) | On Pi 0.99 and later, the adapter uses them and replaces Pi's built-in MCP extension, which Pi reports at startup; see [Pi's built-in MCP](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/configuration.md#pis-built-in-mcp). |
| Host-specific configs (Cursor, Claude Code, Codex, etc.) but no standard MCP files | Run `/mcp-adapter setup` to adopt those host configs into Pi. The setup flow shows exactly what it found, lets you pick which ones to import, and previews the exact file changes before writing. |
| Nothing configured yet | Run `/mcp-adapter setup`, choose project `.mcp.json` or global `~/.config/mcp/mcp.json`, then scaffold a minimal config, add a curated known server, quick-add RepoPrompt, or inspect what the adapter discovered on your machine. |

If you prefer the terminal, you can also run `pi-mcp-adapter init` after install to scan for host-specific configs and add missing compatibility imports to the adapter config (`~/.pi/agent/mcp-adapter.json` by default, or `$PI_CODING_AGENT_DIR/mcp-adapter.json` when set).

## Quick Start

Add a server to `.mcp.json` in your project:

```json
{
  "mcpServers": {
    "chrome-devtools": {
      "command": "npx",
      "args": ["-y", "chrome-devtools-mcp@1.6.0"]
    }
  }
}
```

Servers are **lazy by default** — they won't connect until you actually call one of their tools. The adapter caches tool metadata so search and describe work without live connections.

```
mcp({ search: "screenshot" })
```
```
chrome_devtools_take_screenshot
  Take a screenshot of the page or element.

  Parameters:
    format (enum: "png", "jpeg", "webp") [default: "png"]
    fullPage (boolean) - Full page instead of viewport
```
```
mcp({ tool: "chrome_devtools_take_screenshot", args: { format: "png" } })
```

Two calls instead of 26 tools cluttering the context.

## Common tasks

| Want | Do | Details |
|------|----|---------|
| Add a server without editing JSON | `/mcp-adapter setup` | [Configuration](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/configuration.md#setup-panel) |
| Use servers from Cursor, Claude Code, or Codex | `/mcp-adapter setup` or `pi-mcp-adapter init` | [Import existing configs](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/configuration.md#import-existing-configs) |
| Sign in to an OAuth server | `/mcp-auth <server>` | [Authentication](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/auth.md) |
| Put a few tools directly in the model's tool list | `"directTools": ["tool_a"]` on the server | [Direct tools](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/tools.md#direct-tools) |
| Ask before a risky tool runs | `"approveTools": "destructive"` | [Tool approval](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/tools.md#tool-approval) |
| Keep a server running | `"lifecycle": "keep-alive"` | [Lifecycle modes](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/configuration.md#lifecycle-modes) |
| Hide noisy tools | `includeTools` / `excludeTools` on the server | [Search-activated direct tools](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/tools.md#search-activated-direct-tools) |
| Chain many MCP calls in one step | `settings.scriptMode: true`, then `mcpScript` | [MCP scripting](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/scripting.md) |
| Use Figma | `/mcp-adapter setup`, add Figma (desktop) | [Setup panel](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/configuration.md#setup-panel) |

## Commands

| Command | What it does |
|---------|--------------|
| `/mcp-adapter` | Interactive panel and first-run onboarding surface |
| `/mcp` | Same as `/mcp-adapter` |
| `/mcp-adapter setup` | Guided setup for imports, a minimal `.mcp.json`, curated known servers, RepoPrompt quick-add, and config-path inspection |
| `/mcp-adapter edit [project\|global]` | Open `.mcp.json` (default) or `~/.config/mcp/mcp.json` in an editor; Ctrl+G opens `$EDITOR`; saves a valid JSONC object and reloads |
| `/mcp-adapter tools` | List all tools |
| `/mcp-adapter prompts` | List all MCP prompts registered as slash commands |
| `/mcp-adapter reconnect` | Reconnect all servers |
| `/mcp-adapter reconnect <server>` | Connect or reconnect a single server |
| `/mcp-adapter disable <server>` | Disable a server in the project-local `.pi/mcp-adapter.json` (requires `/reload` to apply) |
| `/mcp-adapter enable <server>` | Enable through the project-local override layer (requires `/reload` to apply) |
| `/mcp-adapter logout <server>` | Clear stored OAuth credentials for a server and disconnect it |
| `/mcp-auth` | Open an OAuth server picker in interactive UI sessions |
| `/mcp-auth <server>` | OAuth setup for a specific server |

If `settings.autoAuth` is `true`, `mcp({ connect: ... })`, `mcp({ tool: ... })`, and direct tool calls automatically run OAuth when needed and retry once.

In interactive sessions, you can also authenticate from `/mcp-adapter` with `ctrl+a` or Enter on a server that needs auth. `/mcp-auth` without a server only opens a picker in the interactive UI. For gateway authorization and manual callback completion, see [Remote/headless authentication](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/auth.md#remoteheadless-authentication).

On Pi 0.99 and later, servers you already signed in to with Pi's built-in MCP can reuse that sign-in: the adapter asks once per server, and `/mcp-adapter` offers `ctrl+p` to import them. See [Import a sign-in from Pi's built-in MCP](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/auth.md#import-a-sign-in-from-pis-built-in-mcp).

## How It Works

- One `mcp` tool in context (~200 tokens) instead of hundreds
- Servers are lazy by default — they connect on first tool call, not at startup
- Tool metadata is cached to disk so search/list/describe work without live connections
- Idle servers disconnect after 10 minutes (configurable), reconnect automatically on next use
- npx-based servers resolve to direct binary paths, skipping the ~143 MB npm parent process
- MCP server validates arguments, not the adapter
- Remote keep-alive servers force-refresh their tool catalog during health checks, before user input, and before adapter-triggered turns, with bounded reconnect backoff
- Specific tools can be promoted from the proxy to first-class Pi tools via `directTools` config, so the LLM sees them directly instead of having to search

## Limitations

- Each Pi session runs its own server processes; [rmcp-mux](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/servers.md#shared-mcp-processes-with-rmcp-mux) can share one across sessions
- Compact MCP result rendering summarizes text, but inline images are still controlled by Pi's image display settings and may render below the compact text summary.
- Pi still owns one separator row before self-rendered tool output, so compact mode reduces adapter rendering height but cannot promise true zero-gap rows.
- MCP sampling support is text-only; context inclusion, tools, stop sequences, audio, and image content are rejected with explicit errors.
- MCP UI apps are off by default: the adapter does not advertise the `io.modelcontextprotocol/ui` capability and `ui://` tools return ordinary inline results. Set `MCP_UI_VIEWER` to `auto` (previously the default), `browser`, `glimpse`, or `orca` to open tool UIs; `none`, `off`, `disabled`, and unknown values keep UI off ([MCP UI integration](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/prompts-and-ui.md#mcp-ui-integration)).

## Documentation

The full reference lives in `docs/`:

| Doc | What's in it |
|-----|--------------|
| [Configuration](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/configuration.md) | The setup panel, config files and precedence, imports from other hosts, project server trust, lifecycle modes, and every `settings` key. |
| [Server options](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/servers.md) | Every server field, custom HTTPS trust, macOS local-network access, protocol negotiation, MCP Tasks, stdio environment, and rmcp-mux. |
| [Authentication](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/auth.md) | OAuth setup, remote and headless sign-in, token storage, headers, bearer tokens, and secret commands. |
| [pi-mcp-adapter vs Pi's built-in MCP](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/pi-builtin-comparison.md) | Every difference, with sources, as of Pi 0.99.2. |
| [Using MCP tools](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/tools.md) | The `mcp` tool, search and search keywords, direct tools, tool approval, and the output guard. |
| [MCP scripting](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/scripting.md) | The `mcpScript` tool and composable tool search. |
| [Prompts, elicitation, and MCP UI](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/prompts-and-ui.md) | MCP prompts as slash commands, servers asking for input, and interactive MCP UI windows. |
| [Extension API, plugins, and SDK](https://github.com/nicobailon/pi-mcp-adapter/blob/main/docs/extension-api.md) | Agent Plugins, Claude plugin bundles, Pi package manifests, runtime registration and tool calls, `createMcpAdapter`, host-managed embedding, and status events. |
