import { basename } from "node:path";
import type { McpSettings, ServerEntry } from "./types.ts";

/**
 * Whether a server definition launches Xcode's MCP bridge (`xcrun [options] mcpbridge`, or a command
 * named `mcpbridge`). Matched if `mcpbridge` appears anywhere in the args.
 */
function launchesXcodeMcpBridge(definition: Pick<ServerEntry, "command" | "args">): boolean {
  if (typeof definition.command !== "string") return false;
  const command = basename(definition.command.replace(/\\/g, "/"));
  if (command === "mcpbridge") return true;
  return command === "xcrun" && Array.isArray(definition.args) && definition.args.includes("mcpbridge");
}

/**
 * Default idle timeout (minutes) for a server definition, or undefined for no special default.
 *
 * Xcode's MCP bridge makes Xcode ask "Allow <agent> to access Xcode?" for every new
 * connection from an agent without a stable developer signature, so closing an idle bridge re-prompts on
 * the next use. Keep it connected once started. Applied at lifecycle registration only; it is never stored
 * in the definition, so config/approval/cache hashes are unchanged.
 */
export function defaultIdleTimeoutFor(definition: Pick<ServerEntry, "command" | "args">): number | undefined {
  return launchesXcodeMcpBridge(definition) ? 0 : undefined;
}

/**
 * Whether a server must not connect until its first use.
 *
 * Two reasons, both about avoiding an OS prompt in sessions that never use the server:
 * - Xcode also prompts for approval on every new bridge connection, so probing the bridge during
 *   startup (startup discovery, direct-tool cache bootstrap) prompts even when Xcode is never used.
 * - HTTP servers whose credentials live in the OS credential store (`auth: "oauth"` without `oauth: false` or
 *   `settings.oauthCredentialStore: "encrypted-file"`, or `auth: "bearer"` with `bearerTokenStore: true`
 *   and neither `bearerToken` nor `bearerTokenEnv` set) trigger a Keychain prompt when connecting.
 *   Implicit-OAuth/anonymous servers (no `auth`), provider auth and `auth: false` are not deferred.
 *
 * Such servers connect only on first use unless the user explicitly asked for a startup connection
 * with `lifecycle: "eager"` or `"keep-alive"`. `lazy-keep-alive` keeps the connect-on-first-use
 * contract and only becomes resident after that first connection.
 */
export function connectsOnFirstUseOnly(
  definition: Pick<ServerEntry, "command" | "args" | "url" | "socket" | "lifecycle" | "auth" | "oauth" | "bearerToken" | "bearerTokenEnv" | "bearerTokenStore">,
  settings?: Pick<McpSettings, "oauthCredentialStore">,
): boolean {
  const lifecycle = definition.lifecycle ?? "lazy";
  if (lifecycle === "eager" || lifecycle === "keep-alive") return false;
  if (launchesXcodeMcpBridge(definition)) return true;
  // Only HTTP url servers reach the OS store in the manager; stdio and socket transports never do.
  if (!definition.url || definition.command || definition.socket) return false;
  if (definition.auth === "oauth") return definition.oauth !== false && settings?.oauthCredentialStore !== "encrypted-file";
  if (definition.auth === "bearer") {
    // Mirrors the manager's token selection: any explicit field (even empty) bypasses the store.
    return definition.bearerTokenStore === true && definition.bearerToken === undefined && definition.bearerTokenEnv === undefined;
  }
  return false;
}
