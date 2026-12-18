/** Node 26 requires the V8 JSON parser fix for CVE-2026-143945. */
export function assertSupportedNodeRuntime(version = process.versions.node) {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    const minimums = { 22: [23, 4], 24: [22, 1], 26: [15, 1] };
    if (match) {
        const major = Number(match[1]);
        const minor = Number(match[2]);
        const patch = Number(match[3]);
        const minimum = minimums[major];
        if (minimum && (minor > minimum[0] || (minor === minimum[0] && patch >= minimum[1])))
            return;
    }
    throw new UnsupportedNodeRuntimeError(`MCP HTTP requires Node.js ^22.23.4, ^24.22.1, or ^26.15.1; running ${version}. ` +
        "Upgrade the hosting Node runtime and restart it to apply the Node security fixes " +
        "(including the Node 26 JSON parser fix). Updating npm dependencies is insufficient.");
}
export class UnsupportedNodeRuntimeError extends Error {
    name = "UnsupportedNodeRuntimeError";
}
//# sourceMappingURL=node-runtime.js.map