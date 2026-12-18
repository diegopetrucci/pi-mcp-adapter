/** Node 26 requires the V8 JSON parser fix for CVE-2026-143945. */
export declare function assertSupportedNodeRuntime(version?: string): void;
export declare class UnsupportedNodeRuntimeError extends Error {
    name: string;
}
