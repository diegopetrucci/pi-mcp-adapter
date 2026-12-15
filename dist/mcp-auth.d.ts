/**
 * MCP Auth Storage Module
 *
 * Handles secure storage of OAuth credentials, tokens, client information,
 * and legacy PKCE state for MCP servers.
 *
 * Persistent OAuth entries are stored in the operating system credential store
 * unless the externally keyed encrypted-file backend is explicitly selected.
 * Entries are keyed by server name AND exact server URL (account
 * `v2-sha256-<sha256(JSON([name, url]))>`); the legacy name-only account is never
 * touched. The default backend imports and removes legacy plaintext entries from
 * $MCP_OAUTH_DIR or <Pi agent dir>/mcp-oauth only when they record the same URL.
 */
export type OAuthAuthority = () => void;
/** Capture immutable process-local authority for one server's OAuth lifecycle. */
export declare function captureOAuthAuthority(serverName: string, assertNow?: boolean): OAuthAuthority;
/** Begin an overlap-safe process-local logout interval. */
export declare function beginOAuthRevocation(serverName: string): () => void;
/** OAuth token storage format */
export interface StoredTokens {
    accessToken: string;
    refreshToken?: string;
    expiresAt?: number;
    scope?: string;
    /** SEP-2352 authorization-server issuer binding */
    issuer?: string;
}
/** OAuth client information from dynamic or static registration */
export interface StoredClientInfo {
    clientId: string;
    clientSecret?: string;
    clientIdIssuedAt?: number;
    clientSecretExpiresAt?: number;
    redirectUris?: string[];
    /** SEP-2352 authorization-server issuer binding */
    issuer?: string;
    /**
     * True when this entry is a secretless SEP-2352 issuer stub persisted for a
     * config-pre-registered client (written by the config-clientId path of
     * saveClientInformation). Such a stub is only usable when paired with the
     * config that supplies the client secret; it must never be served as
     * standalone client information.
     */
    configPreRegistered?: boolean;
}
/** Complete auth entry for a server */
export interface AuthEntry {
    tokens?: StoredTokens;
    clientInfo?: StoredClientInfo;
    codeVerifier?: string;
    oauthState?: string;
    serverUrl?: string;
}
export interface AuthStorageOptions {
    /** Legacy plaintext import directory. Persistent secrets no longer use this as their store. */
    baseDir?: string;
    credentialStore?: 'encrypted-file';
}
export declare class OAuthCredentialStoreError extends Error {
    readonly operation: 'read' | 'write' | 'remove';
    readonly backend?: "encrypted-file" | undefined;
    readonly code = "OAUTH_CREDENTIAL_STORE_UNAVAILABLE";
    constructor(message: string, operation: 'read' | 'write' | 'remove', cause: unknown, backend?: "encrypted-file" | undefined);
}
export type OAuthCredentialStatus = {
    status: 'present';
    entry: AuthEntry;
} | {
    status: 'absent';
} | {
    status: 'unavailable';
    message: string;
};
export declare function formatOAuthCredentialStoreUnavailable(error: OAuthCredentialStoreError): string;
interface KeyringEntry {
    getPassword(): string | null;
    setPassword(password: string): void;
    deleteCredential(): boolean;
}
type KeyringEntryConstructor = new (service: string, account: string) => KeyringEntry;
interface AsyncKeyringEntry {
    getPassword(signal?: AbortSignal | null): Promise<string | null>;
    setPassword(password: string, signal?: AbortSignal | null): Promise<void>;
    deleteCredential(signal?: AbortSignal | null): Promise<boolean>;
}
type AsyncKeyringEntryConstructor = new (service: string, account: string) => AsyncKeyringEntry;
type KeyringRequire = ((id: string) => unknown) & {
    resolve(id: string): string;
};
/**
 * Async twin of AuthSecretStore as exposed to other callers: every call is its own
 * queued job (see keyring-queue.ts). Credential operations inside mcp-auth.ts use
 * the unqueued RawAsyncAuthStore from within one whole-operation job instead.
 */
export interface AsyncAuthSecretStore {
    readonly kind?: 'encrypted-file';
    read(account: string, signal?: AbortSignal): Promise<string | undefined>;
    write(account: string, payload: string, signal?: AbortSignal): Promise<void>;
    remove(account: string, signal?: AbortSignal): Promise<void>;
}
export declare function resetTestAuthSecretStore(): void;
/** Install a fake native Entry for OAuth storage tests without opening a real keyring. */
export declare function setTestKeyringEntryClass(entryClass: KeyringEntryConstructor | undefined): void;
export declare function resetAuthEntryCache(): void;
export declare function getTestAuthSecretStoreReadCount(): number;
export declare function getTestAuthSecretStoreEntries(): [string, string][];
export declare function removeTestAuthSecretStoreEntry(account: string): void;
export declare function setTestAuthSecretStoreEntry(account: string, payload: string): void;
/**
 * Standalone async store where each call is one queued job (shared native lane,
 * or the encrypted-file lane). Linux recovery is not applied here.
 */
export declare function getAsyncAuthSecretStore(options?: AuthStorageOptions): AsyncAuthSecretStore;
/** Install a fake native AsyncEntry for OAuth storage tests without opening a real keyring. */
export declare function setTestAsyncKeyringEntryClass(entryClass: AsyncKeyringEntryConstructor | undefined): void;
export declare function loadTestAsyncKeyringEntryClass(keyringRequire: KeyringRequire, platform: NodeJS.Platform, arch: NodeJS.Architecture): AsyncKeyringEntryConstructor;
export declare function loadTestKeyringEntryClass(keyringRequire: KeyringRequire, platform: NodeJS.Platform, arch: NodeJS.Architecture): KeyringEntryConstructor;
export declare function getAuthStorageOptions(oauthDir: unknown, cwd?: string, oauthCredentialStore?: unknown): AuthStorageOptions;
export declare function getAuthBaseDir(options?: AuthStorageOptions): string;
/**
 * Get the legacy plaintext tokens file path for a server.
 */
export declare function getAuthEntryFilePath(serverName: string, options?: AuthStorageOptions): string;
/**
 * Get the auth entry stored for this (server name, exact server URL) pair.
 */
export declare function getAuthEntry(serverName: string, serverUrl: string, options?: AuthStorageOptions): AuthEntry | undefined;
/**
 * Get auth entry and validate it's for the correct URL.
 * Returns undefined if URL has changed (credentials are invalid).
 */
export declare function getAuthForUrl(serverName: string, serverUrl: string, options?: AuthStorageOptions): AuthEntry | undefined;
/**
 * Inspect credentials for status-only UI paths without treating an unavailable
 * secure store as missing credentials. Authentication operations continue to
 * use getAuthForUrl() directly and therefore remain fail-closed.
 */
export declare function inspectAuthForUrl(serverName: string, serverUrl: string, options?: AuthStorageOptions): OAuthCredentialStatus;
/**
 * Save auth entry for a server.
 */
export declare function saveAuthEntry(serverName: string, entry: AuthEntry, serverUrl: string, options?: AuthStorageOptions): void;
export declare function removeAuthEntry(serverName: string, serverUrl: string, options?: AuthStorageOptions): void;
/**
 * Forget a cached entry so the next ordinary read reloads secure storage.
 */
export declare function invalidateAuthEntryCache(serverName: string): void;
/**
 * Update tokens for a server.
 */
export declare function updateTokens(serverName: string, tokens: StoredTokens, serverUrl: string, options?: AuthStorageOptions): void;
/**
 * Update client info for a server.
 */
export declare function updateClientInfo(serverName: string, clientInfo: StoredClientInfo, serverUrl: string, options?: AuthStorageOptions): void;
/**
 * Update code verifier for a server.
 */
export declare function updateCodeVerifier(serverName: string, codeVerifier: string, serverUrl: string, options?: AuthStorageOptions): void;
/**
 * Clear code verifier for a server.
 */
export declare function clearCodeVerifier(serverName: string, serverUrl: string, options?: AuthStorageOptions): void;
/**
 * Update OAuth state for a server.
 */
export declare function updateOAuthState(serverName: string, state: string, serverUrl: string, options?: AuthStorageOptions): void;
/**
 * Get OAuth state for a server.
 */
export declare function getOAuthState(serverName: string, serverUrl: string, options?: AuthStorageOptions): string | undefined;
/**
 * Clear OAuth state for a server.
 */
export declare function clearOAuthState(serverName: string, serverUrl: string, options?: AuthStorageOptions): void;
/**
 * Check if stored tokens are expired.
 * Returns null if no tokens exist, false if no expiry or not expired, true if expired.
 */
export declare function isTokenExpired(serverName: string, serverUrl: string, options?: AuthStorageOptions): boolean | null;
/**
 * Check if a server has stored tokens.
 */
export declare function hasStoredTokens(serverName: string, serverUrl: string, options?: AuthStorageOptions): boolean;
/**
 * Clear all credentials for a server.
 */
export declare function clearAllCredentials(serverName: string, serverUrl: string, options?: AuthStorageOptions): void;
/**
 * Clear only client info for a server.
 */
export declare function clearClientInfo(serverName: string, serverUrl: string, options?: AuthStorageOptions): void;
/**
 * Clear only tokens for a server.
 */
export declare function clearTokens(serverName: string, serverUrl: string, options?: AuthStorageOptions): void;
/** Cancellation/authority context for one credential operation. */
export interface AsyncAuthGuard {
    signal?: AbortSignal | undefined;
    authority?: OAuthAuthority | undefined;
}
/** The root credential was removed but stale chunk entries could not be (orphans only; no live manifest references them). */
export declare class OAuthCredentialCleanupError extends OAuthCredentialStoreError {
    constructor(message: string, cause: unknown, backend?: 'encrypted-file');
}
/** True while credential jobs for the server are queued or in flight (panel busy guard). */
export declare function hasPendingOAuthCredentialJobs(serverName: string): boolean;
/**
 * Async twin of getAuthEntry. A cache hit is served without queueing only while
 * no mutation for the server is queued or running; otherwise the read is ordered
 * behind it. `migrateLegacy: false` is a fresh, status-only read: it bypasses and
 * never publishes to the cache and never migrates or deletes legacy entries.
 */
export declare function getAuthEntryAsync(serverName: string, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard, behavior?: {
    migrateLegacy?: boolean;
}): Promise<AuthEntry | undefined>;
/** Async twin of getAuthForUrl (URL-checked read). */
export declare function getAuthForUrlAsync(serverName: string, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<AuthEntry | undefined>;
/** Async twin of inspectAuthForUrl: fresh, status-only, never migrates, deletes legacy files or publishes to the cache. */
export declare function inspectAuthForUrlAsync(serverName: string, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<OAuthCredentialStatus>;
/** Async getOAuthState. */
export declare function getOAuthStateAsync(serverName: string, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard, behavior?: {
    migrateLegacy?: boolean;
}): Promise<string | undefined>;
/** Async twin of saveAuthEntry: replaces the whole entry as one job (no read). */
export declare function saveAuthEntryAsync(serverName: string, entry: AuthEntry, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<void>;
/**
 * Check-and-save as ONE job: saves `entry` only if no credentials for `serverUrl`
 * exist when the job runs. Returns false (nothing written) when they do.
 * Store failures reject with OAuthCredentialStoreError.
 */
export declare function saveAuthEntryIfAbsentAsync(serverName: string, entry: AuthEntry, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<boolean>;
/** Async twin of updateTokens (read-modify-write inside one job). */
export declare function updateTokensAsync(serverName: string, tokens: StoredTokens, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<void>;
/** Async twin of updateClientInfo (read-modify-write inside one job). */
export declare function updateClientInfoAsync(serverName: string, clientInfo: StoredClientInfo, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<void>;
/** Conditional clear of the persisted OAuth state: only when it still equals `expected`, decided inside the job. */
export declare function clearOAuthStateIfAsync(serverName: string, serverUrl: string, expected: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<void>;
/** Async twin of clearCodeVerifier. */
export declare function clearCodeVerifierAsync(serverName: string, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<void>;
/**
 * Conditional issuer backfill for tokens. Inside the job: re-validate the URL,
 * the observed access-token identity and (via `canBind`) the issuer bindings;
 * patch only the missing issuer, otherwise skip. Returns the validated stored
 * entry (undefined if absent / URL changed), never the caller's earlier snapshot.
 */
export declare function backfillTokenIssuerAsync(serverName: string, serverUrl: string, observedAccessToken: string, issuer: string, canBind: (entry: AuthEntry) => boolean, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<AuthEntry | undefined>;
/** Conditional issuer backfill for a dynamic client registration; same contract as backfillTokenIssuerAsync. */
export declare function backfillClientIssuerAsync(serverName: string, serverUrl: string, observedClientId: string, issuer: string, canBind: (entry: AuthEntry) => boolean, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<AuthEntry | undefined>;
/**
 * Persist the issuer-bound stub of a config-pre-registered client (the secret
 * never enters the store). The write is conditional on the state the caller's
 * read observed (`observed`: the full entry): if a queued write
 * changed any of it meanwhile, nothing is written and `undefined` is returned so
 * the caller discards its stale result. Also skipped when the stored stub already
 * matches or an existing issuer binding conflicts. Returns the validated stored entry.
 */
export declare function ensureConfiguredClientAsync(serverName: string, serverUrl: string, stub: StoredClientInfo, observed: AuthEntry | undefined, canBind: (entry: AuthEntry) => boolean, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<AuthEntry | undefined>;
/**
 * Async twin of removeAuthEntry / clearAllCredentials, run as one job ordered
 * behind in-flight jobs. A logout passes no guard (the revoker's authority is
 * implicit); a provider passes its own so a revoked flow cannot clear.
 * The legacy plaintext file is removed first so a partial failure can never
 * resurrect removed credentials through legacy migration.
 */
export declare function removeAuthEntryAsync(serverName: string, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<void>;
export declare function clearAllCredentialsAsync(serverName: string, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<void>;
export {};
