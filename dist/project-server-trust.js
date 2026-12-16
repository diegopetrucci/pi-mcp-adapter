import { isServerDisabled } from "./types.js";
// Same registry key as config.ts; Symbol.for avoids a runtime import of config.ts.
const MCP_CONFIG_SOURCE_METADATA = Symbol.for("pi-mcp-adapter/config-source-metadata");
export function describeProjectServerBlock(reason) {
    // "untrusted" is the only reason; project trust is the sole gate for project servers.
    void reason;
    return "blocked by project trust — trust the project to enable this server";
}
export function disabledServerReason(blocked, name) {
    const block = blocked?.get(name);
    return block ? describeProjectServerBlock(block.reason) : `disabled. Run /mcp-adapter enable ${name} and /reload to enable it.`;
}
function asLoadedConfig(config) {
    const metadata = config[MCP_CONFIG_SOURCE_METADATA];
    return {
        config,
        projectServers: metadata?.projectServers ?? new Map(),
    };
}
export function hasProjectServerDefinitions(config) {
    return asLoadedConfig(config).projectServers.size > 0;
}
export async function applyProjectServerTrust(loaded, ctx) {
    const config = { ...loaded.config, mcpServers: { ...loaded.config.mcpServers } };
    const blockedServers = new Map();
    if (loaded.projectServers.size === 0)
        return { config, blockedServers };
    let projectTrusted = false;
    try {
        projectTrusted = ctx.isProjectTrusted() === true;
    }
    catch {
        projectTrusted = false;
    }
    if (!projectTrusted) {
        for (const [name, source] of loaded.projectServers) {
            const definition = config.mcpServers[name];
            if (!definition || isServerDisabled(definition))
                continue;
            config.mcpServers[name] = { ...definition, disabled: true };
            blockedServers.set(name, { reason: "untrusted", source });
        }
    }
    return { config, blockedServers };
}
export function applyProjectServerTrustToConfig(config, ctx) {
    return applyProjectServerTrust(asLoadedConfig(config), ctx);
}
/** Remove project-derived servers before an ExtensionContext exists. */
export function excludeProjectServersAtLoadTime(loadedOrConfig) {
    const loaded = "config" in loadedOrConfig && "projectServers" in loadedOrConfig
        ? loadedOrConfig
        : asLoadedConfig(loadedOrConfig);
    if (loaded.projectServers.size === 0)
        return loaded.config;
    const config = { ...loaded.config, mcpServers: { ...loaded.config.mcpServers } };
    for (const name of loaded.projectServers.keys())
        delete config.mcpServers[name];
    return config;
}
//# sourceMappingURL=project-server-trust.js.map