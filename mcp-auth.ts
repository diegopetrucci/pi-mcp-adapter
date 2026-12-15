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

import { spawnSync } from 'child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { createRequire } from 'module';
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { getAgentPath } from './agent-dir.ts';
import { runSubprocessAsync } from './async-subprocess.ts';
import { hasPendingKeyringJobs, runKeyringJob, runKeyringOperation, type KeyringLane } from './keyring-queue.ts';
import { resolveConfiguredOAuthDir } from './config.ts';

const require = createRequire(import.meta.url);
const AUTH_SECRET_SERVICE = 'pi-mcp-adapter.oauth';
const TEST_AUTH_STORE_ENV = 'PI_MCP_ADAPTER_TEST_AUTH_STORE';
/**
 * Windows Credential Manager caps one value at CRED_MAX_CREDENTIAL_BLOB_SIZE
 * (2560 bytes) and stores it as UTF-16, so the real ceiling is
 * AUTH_SECRET_VALUE_LIMIT characters. Chunks must stay below that, and so must
 * the threshold that decides whether to chunk at all, or oversized records still
 * fail to persist on Windows.
 */
const AUTH_SECRET_CHUNK_SIZE = 1000;
/** Largest single value the strictest supported credential store accepts. */
const AUTH_SECRET_VALUE_LIMIT = 1280;
const KEYRING_RECOVERY_DISABLED_ENV = 'PI_MCP_ADAPTER_DISABLE_KEYRING_RECOVERY';
const KEYRING_RECOVERY_KEYCTL_ENV = 'PI_MCP_ADAPTER_KEYRING_RECOVERY_KEYCTL';
const KEYRING_RECOVERY_NODE_ENV = 'PI_MCP_ADAPTER_KEYRING_RECOVERY_NODE';
const KEYRING_RECOVERY_HELPER_ENV = 'PI_MCP_ADAPTER_KEYRING_RECOVERY_HELPER';
const TEST_LINUX_KEYRING_RECOVERY_ENV = 'PI_MCP_ADAPTER_TEST_LINUX_KEYRING_RECOVERY';
const AUTH_CACHE_DISABLED_ENV = 'PI_MCP_ADAPTER_DISABLE_AUTH_CACHE';
const KEYRING_RECOVERY_TIMEOUT_MS = 10_000;
const AUTH_CHUNK_MANIFEST_KEY = '__piMcpAdapterOAuthChunked';
const OAUTH_FILE_KEY_ENV = 'PI_MCP_ADAPTER_OAUTH_FILE_KEY';
const ENCRYPTED_FILE_AAD_CONTEXT = 'pi-mcp-adapter.oauth.encrypted-file.v1';

export type OAuthAuthority = () => void;

type OAuthLifecycleRecord = {
  generation: object;
  revocations: number;
};

const oauthLifecycleRecords = new Map<string, OAuthLifecycleRecord>();

function getOAuthLifecycleRecord(serverName: string): OAuthLifecycleRecord {
  let record = oauthLifecycleRecords.get(serverName);
  if (!record) {
    record = { generation: {}, revocations: 0 };
    oauthLifecycleRecords.set(serverName, record);
  }
  return record;
}

/** Capture immutable process-local authority for one server's OAuth lifecycle. */
export function captureOAuthAuthority(serverName: string, assertNow = true): OAuthAuthority {
  const record = getOAuthLifecycleRecord(serverName);
  const generation = record.generation;
  const capturedDuringRevocation = record.revocations > 0;
  const assertAuthority = (): void => {
    if (capturedDuringRevocation || record.generation !== generation || record.revocations > 0) {
      throw new Error('OAuth flow is no longer active');
    }
  };
  if (assertNow) assertAuthority();
  return assertAuthority;
}

/** Begin an overlap-safe process-local logout interval. */
export function beginOAuthRevocation(serverName: string): () => void {
  const record = getOAuthLifecycleRecord(serverName);
  record.generation = {};
  record.revocations += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    record.revocations -= 1;
  };
}

/** OAuth token storage format */
export interface StoredTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number; // Unix timestamp in seconds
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
  serverUrl?: string; // Track the URL these credentials are for
}

export interface AuthStorageOptions {
  /** Legacy plaintext import directory. Persistent secrets no longer use this as their store. */
  baseDir?: string;
  credentialStore?: 'encrypted-file';
}

export class OAuthCredentialStoreError extends Error {
  readonly code = 'OAUTH_CREDENTIAL_STORE_UNAVAILABLE';

  constructor(
    message: string,
    readonly operation: 'read' | 'write' | 'remove',
    cause: unknown,
    readonly backend?: 'encrypted-file',
  ) {
    super(message, { cause });
    this.name = 'OAuthCredentialStoreError';
  }
}

export type OAuthCredentialStatus =
  | { status: 'present'; entry: AuthEntry }
  | { status: 'absent' }
  | { status: 'unavailable'; message: string };

function causeChainContains(error: unknown, pattern: RegExp): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while ((typeof current === 'object' && current !== null) || typeof current === 'function') {
    if (seen.has(current)) break;
    seen.add(current);
    const candidate = current as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };
    if ([candidate.name, candidate.message, candidate.code].some(value => typeof value === 'string' && pattern.test(value))) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

export function formatOAuthCredentialStoreUnavailable(error: OAuthCredentialStoreError): string {
  if (error.backend === 'encrypted-file') {
    if (causeChainContains(error, /PI_MCP_ADAPTER_OAUTH_FILE_KEY/)) {
      return 'Encrypted OAuth credential file store unavailable. Set PI_MCP_ADAPTER_OAUTH_FILE_KEY to canonical base64 for exactly 32 random bytes and retry.';
    }
    return 'Encrypted OAuth credential file store unavailable. Check the encrypted credential file and key, then reauthenticate.';
  }
  if (process.platform === 'linux' && causeChainContains(error, /key\s*(?:has been\s*)?revoked|keyrevoked/i)) {
    return 'OAuth credential store unavailable: the Linux session keyring may be revoked. Start Pi from a fresh login/keyring session and retry.';
  }
  if (causeChainContains(error, /ERROR_NO_SUCH_LOGON_SESSION|\b1312\b/i)) {
    return 'OAuth credential store unavailable: Windows Credential Manager is unavailable from this network logon. To opt in to encrypted file storage for OpenSSH/headless use, set settings.oauthCredentialStore to "encrypted-file" and provide PI_MCP_ADAPTER_OAUTH_FILE_KEY.';
  }
  return 'OAuth credential store unavailable. Configure or unlock the OS credential store and retry.';
}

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
type KeyringModule = { Entry: KeyringEntryConstructor; AsyncEntry: AsyncKeyringEntryConstructor };
type KeyringRequire = ((id: string) => unknown) & { resolve(id: string): string };

interface AuthSecretStore {
  readonly kind?: 'encrypted-file';
  read(account: string): string | undefined;
  write(account: string, payload: string): void;
  remove(account: string): void;
}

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

/** Unqueued async primitives; only valid inside a keyring job. */
interface RawAsyncAuthStore {
  readonly kind?: 'encrypted-file';
  read(account: string): Promise<string | undefined>;
  write(account: string, payload: string): Promise<void>;
  remove(account: string): Promise<void>;
}

function authSecretStoreLabel(store: { readonly kind?: 'encrypted-file' }): string {
  return store.kind === 'encrypted-file' ? 'encrypted OAuth credential file store' : 'OS secure credential store';
}

interface AuthEntryChunkManifest {
  [AUTH_CHUNK_MANIFEST_KEY]: 1;
  chunkCount: number;
  chunkDigest: string;
}

let KeyringEntryClass: KeyringEntryConstructor | undefined;
let AsyncKeyringEntryClass: AsyncKeyringEntryConstructor | undefined;
const keyringEntries = new Map<string, KeyringEntry>();
const memoryAuthEntries = new Map<string, string>();

let testAuthSecretStoreReadCount = 0;
const authEntryCache = new Map<string, AuthEntry | undefined>();

/**
 * Per-server generation for events that happen OUTSIDE the credential job queue
 * (sync writers, cache invalidation, test resets). An async read job that started
 * before such an event does not publish its result to the cache. Ordering among
 * queued jobs is guaranteed by the queue itself, not by this counter.
 */
const mutationGenerations = new Map<string, number>();
let globalMutationEpoch = 0;

function getMutationGeneration(serverName: string): number {
  return (mutationGenerations.get(serverName) ?? 0) + globalMutationEpoch;
}

function bumpMutationGeneration(serverName: string): number {
  mutationGenerations.set(serverName, (mutationGenerations.get(serverName) ?? 0) + 1);
  return getMutationGeneration(serverName);
}

function isAuthEntryCacheEnabled(): boolean {
  return process.env[AUTH_CACHE_DISABLED_ENV] !== '1';
}

function cloneAuthEntry(entry: AuthEntry | undefined): AuthEntry | undefined {
  return entry === undefined ? undefined : structuredClone(entry);
}

const memoryAuthSecretStore: AuthSecretStore = {
  read(account) {
    testAuthSecretStoreReadCount++;
    return memoryAuthEntries.get(account);
  },
  write(account, payload) {
    memoryAuthEntries.set(account, payload);
  },
  remove(account) {
    memoryAuthEntries.delete(account);
  },
};

const keyringAuthSecretStore: AuthSecretStore = {
  read(account) {
    const cached = keyringEntries.get(account);
    if (cached) {
      try {
        // keyring v2 throws for provider/session failures; null means the credential is absent.
        return cached.getPassword() ?? undefined;
      } catch {
        // A stale native Entry may survive a keyring daemon restart. Retry once.
      }
      keyringEntries.delete(account);
    }
    const fresh = getKeyringEntry(account);
    const value = fresh.getPassword();
    keyringEntries.set(account, fresh);
    return value ?? undefined;
  },
  write(account, payload) {
    keyringEntries.delete(account);
    const fresh = getKeyringEntry(account);
    fresh.setPassword(payload);
    keyringEntries.set(account, fresh);
  },
  remove(account) {
    keyringEntries.delete(account);
    getKeyringEntry(account).deleteCredential();
  },
};

/** Mimics the Windows Credential Manager per-value ceiling for tests. */
const sizeLimitedAuthSecretStore: AuthSecretStore = {
  read(account) {
    testAuthSecretStoreReadCount++;
    return memoryAuthEntries.get(account);
  },
  write(account, payload) {
    if (payload.length > AUTH_SECRET_VALUE_LIMIT) {
      throw new Error(`Value of 'password encoded as UTF-16' is longer than the platform limit of ${AUTH_SECRET_VALUE_LIMIT * 2} chars`);
    }
    memoryAuthEntries.set(account, payload);
  },
  remove(account) {
    memoryAuthEntries.delete(account);
  },
};

const writeFailingAuthSecretStore: AuthSecretStore = {
  ...memoryAuthSecretStore,
  write() {
    throw new Error('simulated secure credential store write failure');
  },
};

const unavailableAuthSecretStore: AuthSecretStore = {
  read() {
    testAuthSecretStoreReadCount++;
    throw new Error('simulated secure credential store unavailable');
  },
  write() {
    throw new Error('simulated secure credential store unavailable');
  },
  remove() {
    throw new Error('simulated secure credential store unavailable');
  },
};

function createKeyRevokedTestError(): Error {
  return new Error("Couldn't access platform storage: KeyRevoked", { cause: new Error('KeyRevoked') });
}

const keyRevokedAuthSecretStore: AuthSecretStore = {
  read() {
    testAuthSecretStoreReadCount++;
    throw createKeyRevokedTestError();
  },
  write() {
    throw createKeyRevokedTestError();
  },
  remove() {
    throw createKeyRevokedTestError();
  },
};

export function resetTestAuthSecretStore(): void {
  globalMutationEpoch++;
  memoryAuthEntries.clear();
  authEntryCache.clear();
  keyringEntries.clear();
  testAuthSecretStoreReadCount = 0;
}

/** Install a fake native Entry for OAuth storage tests without opening a real keyring. */
export function setTestKeyringEntryClass(entryClass: KeyringEntryConstructor | undefined): void {
  keyringEntries.clear();
  KeyringEntryClass = entryClass;
}

export function resetAuthEntryCache(): void {
  globalMutationEpoch++;
  authEntryCache.clear();
}

export function getTestAuthSecretStoreReadCount(): number {
  return testAuthSecretStoreReadCount;
}

export function getTestAuthSecretStoreEntries(): [string, string][] {
  return [...memoryAuthEntries.entries()];
}

export function removeTestAuthSecretStoreEntry(account: string): void {
  memoryAuthEntries.delete(account);
}

export function setTestAuthSecretStoreEntry(account: string, payload: string): void {
  memoryAuthEntries.set(account, payload);
}

function decodeCanonicalBase64(value: unknown, expectedBytes?: number): Buffer {
  if (typeof value !== 'string' || value.length === 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('value is not canonical base64');
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value || (expectedBytes !== undefined && decoded.length !== expectedBytes)) {
    throw new Error(expectedBytes === undefined ? 'value is not canonical base64' : `value must decode to exactly ${expectedBytes} bytes`);
  }
  return decoded;
}

function getEncryptedFileKey(): Buffer {
  const encoded = process.env[OAUTH_FILE_KEY_ENV];
  if (!encoded) throw new Error(`${OAUTH_FILE_KEY_ENV} is required for the encrypted OAuth credential file store`);
  try {
    return decodeCanonicalBase64(encoded, 32);
  } catch (error) {
    throw new Error(`${OAUTH_FILE_KEY_ENV} must be canonical base64 for exactly 32 random bytes`, { cause: error });
  }
}

function encryptedEntryPath(root: string, account: string): string {
  return join(root, account, 'credentials.json');
}

function validatePrivateRegularFile(path: string): boolean {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Refusing non-regular OAuth credential file at ${path}`);
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new Error(`OAuth credential file has group or other permissions at ${path}`);
  }
  return true;
}

function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Refusing non-directory OAuth credential path at ${path}`);
  if (process.platform !== 'win32') chmodSync(path, 0o700);
}

function createEncryptedFileAuthSecretStore(): AuthSecretStore {
  const root = getAgentPath('mcp-oauth-encrypted');
  return {
    kind: 'encrypted-file',
    read(account) {
      const key = getEncryptedFileKey();
      const path = encryptedEntryPath(root, account);
      if (!validatePrivateRegularFile(path)) return undefined;
      const envelope = parseJsonPayload(account, readFileSync(path, 'utf8'), path) as Record<string, unknown>;
      if (!envelope || envelope.version !== 1 || envelope.algorithm !== 'aes-256-gcm') {
        throw new Error(`Unsupported encrypted OAuth credential envelope at ${path}`);
      }
      const iv = decodeCanonicalBase64(envelope.iv, 12);
      const ciphertext = decodeCanonicalBase64(envelope.ciphertext);
      const tag = decodeCanonicalBase64(envelope.tag, 16);
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(Buffer.from(`${ENCRYPTED_FILE_AAD_CONTEXT}\0${account}`, 'utf8'));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    },
    write(account, payload) {
      const key = getEncryptedFileKey();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(`${ENCRYPTED_FILE_AAD_CONTEXT}\0${account}`, 'utf8'));
      const ciphertext = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
      const envelope = JSON.stringify({
        version: 1,
        algorithm: 'aes-256-gcm',
        iv: iv.toString('base64'),
        ciphertext: ciphertext.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
      });
      const dir = join(root, account);
      ensurePrivateDirectory(root);
      ensurePrivateDirectory(dir);
      const destination = encryptedEntryPath(root, account);
      validatePrivateRegularFile(destination);
      const temporary = join(dir, `.credentials-${randomBytes(12).toString('hex')}.tmp`);
      let fd: number | undefined;
      try {
        fd = openSync(temporary, 'wx', 0o600);
        writeFileSync(fd, envelope, 'utf8');
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        renameSync(temporary, destination);
      } catch (error) {
        if (fd !== undefined) {
          try { closeSync(fd); } catch {}
        }
        try { rmSync(temporary, { force: true }); } catch {}
        throw error;
      }
    },
    remove(account) {
      getEncryptedFileKey();
      const path = encryptedEntryPath(root, account);
      if (!validatePrivateRegularFile(path)) return;
      rmSync(path);
      try { rmSync(dirname(path)); } catch {}
    },
  };
}

function getAuthSecretStore(options: AuthStorageOptions = {}): AuthSecretStore {
  if (options.credentialStore === 'encrypted-file') return createEncryptedFileAuthSecretStore();
  if (process.env[TEST_AUTH_STORE_ENV] === 'memory') return memoryAuthSecretStore;
  if (process.env[TEST_AUTH_STORE_ENV] === 'sizelimited') return sizeLimitedAuthSecretStore;
  if (process.env[TEST_AUTH_STORE_ENV] === 'writefailing') return writeFailingAuthSecretStore;
  if (process.env[TEST_AUTH_STORE_ENV] === 'unavailable') return unavailableAuthSecretStore;
  if (process.env[TEST_AUTH_STORE_ENV] === 'keyrevoked') return keyRevokedAuthSecretStore;
  return keyringAuthSecretStore;
}

/** Only these PI_MCP_ADAPTER_TEST_AUTH_STORE values select a sync test store; any other value uses the native async store. */
const TEST_AUTH_STORE_MODES = new Set(['memory', 'sizelimited', 'writefailing', 'unavailable', 'keyrevoked']);

function wrapSyncAuthStoreRaw(store: AuthSecretStore): RawAsyncAuthStore {
  return {
    ...(store.kind ? { kind: store.kind } : {}),
    read: async account => store.read(account),
    write: async (account, payload) => store.write(account, payload),
    remove: async account => store.remove(account),
  };
}

function getAsyncKeyringEntry(account: string): AsyncKeyringEntry {
  try {
    AsyncKeyringEntryClass ??= loadAsyncKeyringEntryClass();
    return new AsyncKeyringEntryClass(AUTH_SECRET_SERVICE, account);
  } catch (error) {
    throw new Error('OAuth secure credential storage is unavailable. Configure the OS credential store and retry authentication.', { cause: error });
  }
}

const rawAsyncKeyringAuthStore: RawAsyncAuthStore = {
  read: async account => (await getAsyncKeyringEntry(account).getPassword()) ?? undefined,
  write: (account, payload) => getAsyncKeyringEntry(account).setPassword(payload),
  remove: async account => { await getAsyncKeyringEntry(account).deleteCredential(); },
};

function getAuthStoreLane(options?: AuthStorageOptions): KeyringLane {
  return options?.credentialStore === 'encrypted-file' ? 'encrypted-file' : 'native';
}

/** Selects the unqueued async primitives. Unknown test-store values never reach the sync Entry. */
function getRawAsyncAuthStore(options: AuthStorageOptions = {}): RawAsyncAuthStore {
  if (options.credentialStore === 'encrypted-file') return wrapSyncAuthStoreRaw(createEncryptedFileAuthSecretStore());
  const mode = process.env[TEST_AUTH_STORE_ENV];
  if (mode !== undefined && TEST_AUTH_STORE_MODES.has(mode)) return wrapSyncAuthStoreRaw(getAuthSecretStore(options));
  return rawAsyncKeyringAuthStore;
}

const getRawLinuxRecoveryAuthStore = (): RawAsyncAuthStore => ({
  read: async (account) => {
    const response = await runLinuxKeyringRecoveryOperationAsync('read', account);
    return response.ok && response.found === true ? response.value : undefined;
  },
  write: async (account, payload) => { await runLinuxKeyringRecoveryOperationAsync('write', account, payload); },
  remove: async (account) => { await runLinuxKeyringRecoveryOperationAsync('remove', account); },
});

/**
 * Per-primitive Linux KeyRevoked recovery, mirroring the sync read/write/remove
 * fallback. Runs inside a job, so the recovery helper is already serialized.
 */
function withRawRecovery(store: RawAsyncAuthStore, options?: AuthStorageOptions): RawAsyncAuthStore {
  if (options?.credentialStore === 'encrypted-file') return store;
  const recover = async <T>(run: (s: RawAsyncAuthStore) => Promise<T>): Promise<T> => {
    try {
      return await run(store);
    } catch (error) {
      if (!shouldAttemptLinuxKeyringRecovery(error)) throw error;
      return await run(getRawLinuxRecoveryAuthStore());
    }
  };
  return {
    read: account => recover(s => s.read(account)),
    write: (account, payload) => recover(s => s.write(account, payload)),
    remove: account => recover(s => s.remove(account)),
  };
}

/**
 * Standalone async store where each call is one queued job (shared native lane,
 * or the encrypted-file lane). Linux recovery is not applied here.
 */
export function getAsyncAuthSecretStore(options: AuthStorageOptions = {}): AsyncAuthSecretStore {
  const raw = getRawAsyncAuthStore(options);
  const lane = getAuthStoreLane(options);
  return {
    ...(raw.kind ? { kind: raw.kind } : {}),
    read: (account, signal) => runKeyringOperation(() => raw.read(account), signal, lane),
    write: (account, payload, signal) => runKeyringOperation(() => raw.write(account, payload), signal, lane),
    remove: (account, signal) => runKeyringOperation(() => raw.remove(account), signal, lane),
  };
}

/** Install a fake native AsyncEntry for OAuth storage tests without opening a real keyring. */
export function setTestAsyncKeyringEntryClass(entryClass: AsyncKeyringEntryConstructor | undefined): void {
  AsyncKeyringEntryClass = entryClass;
}

function loadAsyncKeyringEntryClass(keyringRequire: KeyringRequire = require, platform: NodeJS.Platform = process.platform, arch: NodeJS.Architecture = process.arch): AsyncKeyringEntryConstructor {
  try {
    return (keyringRequire('@napi-rs/keyring') as KeyringModule).AsyncEntry;
  } catch (loaderError) {
    try {
      return loadKeyringNativeBindingFallback(keyringRequire, platform, arch).AsyncEntry;
    } catch (fallbackError) {
      throw new Error(`Failed to load @napi-rs/keyring; absolute-path native binding fallback also failed: ${formatErrorMessage(fallbackError)}`, {
        cause: loaderError,
      });
    }
  }
}

export function loadTestAsyncKeyringEntryClass(keyringRequire: KeyringRequire, platform: NodeJS.Platform, arch: NodeJS.Architecture): AsyncKeyringEntryConstructor {
  return loadAsyncKeyringEntryClass(keyringRequire, platform, arch);
}

function getKeyringEntry(account: string): KeyringEntry {
  try {
    KeyringEntryClass ??= loadKeyringEntryClass();
    return new KeyringEntryClass(AUTH_SECRET_SERVICE, account);
  } catch (error) {
    throw new Error('OAuth secure credential storage is unavailable. Configure the OS credential store and retry authentication.', { cause: error });
  }
}

function loadKeyringEntryClass(keyringRequire: KeyringRequire = require, platform: NodeJS.Platform = process.platform, arch: NodeJS.Architecture = process.arch): KeyringEntryConstructor {
  try {
    return (keyringRequire('@napi-rs/keyring') as KeyringModule).Entry;
  } catch (loaderError) {
    try {
      return loadKeyringNativeBindingFallback(keyringRequire, platform, arch).Entry;
    } catch (fallbackError) {
      throw new Error(`Failed to load @napi-rs/keyring; absolute-path native binding fallback also failed: ${formatErrorMessage(fallbackError)}`, {
        cause: loaderError,
      });
    }
  }
}

function loadKeyringNativeBindingFallback(keyringRequire: KeyringRequire, platform: NodeJS.Platform, arch: NodeJS.Architecture): KeyringModule {
  const targets = getKeyringNativeBindingTargets(platform, arch);
  if (targets.length === 0) {
    throw new Error(`Unsupported @napi-rs/keyring native binding target: ${platform}-${arch}`);
  }

  let lastError: unknown;
  for (const target of targets) {
    try {
      const packageJsonPath = keyringRequire.resolve(`${target.packageName}/package.json`);
      return keyringRequire(join(dirname(packageJsonPath), target.bindingFile)) as KeyringModule;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function getKeyringNativeBindingTargets(platform: NodeJS.Platform, arch: NodeJS.Architecture): { packageName: string; bindingFile: string }[] {
  return getKeyringNativeBindingSuffixes(platform, arch).map(suffix => ({
    packageName: `@napi-rs/keyring-${suffix}`,
    bindingFile: `keyring.${suffix}.node`,
  }));
}

function getKeyringNativeBindingSuffixes(platform: NodeJS.Platform, arch: NodeJS.Architecture): string[] {
  if (platform === 'darwin') {
    if (arch === 'arm64') return ['darwin-arm64'];
    if (arch === 'x64') return ['darwin-x64'];
  }
  if (platform === 'win32') {
    if (arch === 'arm64') return ['win32-arm64-msvc'];
    if (arch === 'x64') return ['win32-x64-msvc'];
    if (arch === 'ia32') return ['win32-ia32-msvc'];
  }
  if (platform === 'linux') {
    if (arch === 'arm64') return ['linux-arm64-gnu', 'linux-arm64-musl'];
    if (arch === 'arm') return ['linux-arm-gnueabihf'];
    if (arch === 'riscv64') return ['linux-riscv64-gnu'];
    if (arch === 'x64') return ['linux-x64-gnu', 'linux-x64-musl'];
  }
  if (platform === 'freebsd' && arch === 'x64') return ['freebsd-x64'];
  return [];
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type KeyringRecoveryOperation = 'read' | 'write' | 'remove';

type KeyringRecoveryResponse =
  | { ok: true; found?: boolean; value?: string }
  | { ok: false; error?: string };

function isLinuxKeyringRecoveryEnabled(): boolean {
  if (process.env[KEYRING_RECOVERY_DISABLED_ENV] === '1') return false;
  return process.platform === 'linux' || process.env[TEST_LINUX_KEYRING_RECOVERY_ENV] === '1';
}

function shouldAttemptLinuxKeyringRecovery(error: unknown): boolean {
  return isLinuxKeyringRecoveryEnabled()
    && causeChainContains(error, /key\s*(?:has been\s*)?revoked|keyrevoked/i);
}

function buildLinuxKeyringRecoveryCommand(operation: KeyringRecoveryOperation, account: string, payload?: string): { keyctl: string; args: string[]; input: string } {
  const keyctl = process.env[KEYRING_RECOVERY_KEYCTL_ENV]?.trim() || 'keyctl';
  const node = process.env[KEYRING_RECOVERY_NODE_ENV]?.trim() || 'node';
  // Compiled into dist/ for the CLI, where the helper sits one level up.
  const adjacentHelper = new URL('./mcp-keyring-helper.cjs', import.meta.url);
  const helper = process.env[KEYRING_RECOVERY_HELPER_ENV]?.trim()
    || fileURLToPath(existsSync(adjacentHelper) ? adjacentHelper : new URL('../mcp-keyring-helper.cjs', import.meta.url));
  const request = JSON.stringify({ operation, service: AUTH_SECRET_SERVICE, account, payload });
  return { keyctl, args: ['session', '-', node, helper], input: `${request}\n` };
}

function parseLinuxKeyringRecoveryResult(operation: KeyringRecoveryOperation, result: { error?: Error | undefined; status: number | null; stdout: string }): KeyringRecoveryResponse {
  if (result.error) {
    throw new Error(`Linux keyring recovery helper could not start: ${result.error.message}`, { cause: result.error });
  }
  if (result.status !== 0) {
    throw new Error(`Linux keyring recovery helper failed with exit code ${result.status ?? 'unknown'}`);
  }

  let response: unknown;
  try {
    response = JSON.parse(result.stdout.trim()) as unknown;
  } catch (error) {
    throw new Error('Linux keyring recovery helper returned invalid JSON', { cause: error });
  }
  if (typeof response !== 'object' || response === null || typeof (response as { ok?: unknown }).ok !== 'boolean') {
    throw new Error('Linux keyring recovery helper returned an invalid response');
  }
  const typedResponse = response as KeyringRecoveryResponse;
  if (typedResponse.ok === false) {
    throw new Error(typedResponse.error || 'Linux keyring recovery helper failed');
  }
  if (operation === 'read' && typedResponse.found === true && typeof typedResponse.value !== 'string') {
    throw new Error('Linux keyring recovery helper returned an invalid read response');
  }
  return typedResponse;
}

function runLinuxKeyringRecoveryOperation(operation: KeyringRecoveryOperation, account: string, payload?: string): KeyringRecoveryResponse {
  const { keyctl, args, input } = buildLinuxKeyringRecoveryCommand(operation, account, payload);
  const result = spawnSync(keyctl, args, {
    input,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
    timeout: KEYRING_RECOVERY_TIMEOUT_MS,
    windowsHide: true,
  });
  return parseLinuxKeyringRecoveryResult(operation, result);
}

/** Async twin used inside keyring jobs: the event loop stays free while the helper runs. */
async function runLinuxKeyringRecoveryOperationAsync(operation: KeyringRecoveryOperation, account: string, payload?: string): Promise<KeyringRecoveryResponse> {
  const { keyctl, args, input } = buildLinuxKeyringRecoveryCommand(operation, account, payload);
  const result = await runSubprocessAsync(keyctl, args, { input, timeout: KEYRING_RECOVERY_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  return parseLinuxKeyringRecoveryResult(operation, result);
}

const linuxKeyringRecoveryAuthSecretStore: AuthSecretStore = {
  read(account) {
    const response = runLinuxKeyringRecoveryOperation('read', account);
    return response.ok && response.found === true ? response.value : undefined;
  },
  write(account, payload) {
    runLinuxKeyringRecoveryOperation('write', account, payload);
  },
  remove(account) {
    runLinuxKeyringRecoveryOperation('remove', account);
  },
};

export function loadTestKeyringEntryClass(keyringRequire: KeyringRequire, platform: NodeJS.Platform, arch: NodeJS.Architecture): KeyringEntryConstructor {
  return loadKeyringEntryClass(keyringRequire, platform, arch);
}

export function getAuthStorageOptions(oauthDir: unknown, cwd = process.cwd(), oauthCredentialStore?: unknown): AuthStorageOptions {
  if (oauthCredentialStore !== undefined && oauthCredentialStore !== 'encrypted-file') {
    throw new Error('settings.oauthCredentialStore must be "encrypted-file" when set');
  }
  if (oauthCredentialStore === 'encrypted-file') return { credentialStore: 'encrypted-file' };
  const baseDir = resolveConfiguredOAuthDir(oauthDir, cwd);
  return baseDir ? { baseDir } : {};
}

export function getAuthBaseDir(options: AuthStorageOptions = {}): string {
  const override = process.env.MCP_OAUTH_DIR?.trim();
  if (override) return override;
  return options.baseDir ?? getAgentPath('mcp-oauth');
}

/**
 * Get the legacy server-specific directory path.
 */
function getServerDir(serverName: string, options?: AuthStorageOptions): string {
  if (typeof serverName !== 'string') {
    throw new Error(`Invalid MCP server name: ${JSON.stringify(serverName)}`);
  }
  // Legacy plaintext storage stays keyed by server name only (v1 shape).
  const storageKey = `sha256-${createHash('sha256').update(serverName, 'utf8').digest('hex')}`;
  return join(getAuthBaseDir(options), storageKey);
}

/**
 * Secure-store account for one (server name, exact server URL) pair. The URL is
 * used verbatim (no canonicalization). The v1 name-only account
 * (`sha256-<sha256(name)>`) is deliberately never derived, read, written or
 * deleted by this module: old adapter versions keep using it independently.
 */
function getAuthEntryAccount(serverName: string, serverUrl: string): string {
  if (typeof serverName !== 'string') {
    throw new Error(`Invalid MCP server name: ${JSON.stringify(serverName)}`);
  }
  if (typeof serverUrl !== 'string') {
    throw new Error(`Invalid MCP server URL for ${serverName}`);
  }
  return `v2-sha256-${createHash('sha256').update(JSON.stringify([serverName, serverUrl]), 'utf8').digest('hex')}`;
}

/**
 * Get the legacy plaintext tokens file path for a server.
 */
export function getAuthEntryFilePath(serverName: string, options?: AuthStorageOptions): string {
  return join(getServerDir(serverName, options), 'tokens.json');
}

function parseJsonPayload(serverName: string, payload: string, source: string): unknown {
  try {
    return JSON.parse(payload) as unknown;
  } catch (error) {
    throw new Error(`Failed to parse OAuth credentials for ${serverName} from ${source}`, { cause: error });
  }
}

function parseAuthEntryPayload(serverName: string, payload: string, source: string): AuthEntry {
  const parsed = parseJsonPayload(serverName, payload, source);
  const entry = toAuthEntry(parsed);
  if (!entry) {
    throw new Error(`Failed to parse OAuth credentials for ${serverName} from ${source}: invalid credential shape`);
  }
  return entry;
}

function toAuthEntry(value: unknown): AuthEntry | undefined {
  const entry = toRecord(value);
  if (!entry) return undefined;

  const codeVerifier = optionalString(entry.codeVerifier);
  const oauthState = optionalString(entry.oauthState);
  const serverUrl = optionalString(entry.serverUrl);
  if (codeVerifier === null || oauthState === null || serverUrl === null) return undefined;

  const tokens = entry.tokens === undefined ? undefined : toStoredTokens(entry.tokens);
  const clientInfo = entry.clientInfo === undefined ? undefined : toStoredClientInfo(entry.clientInfo);
  if ((entry.tokens !== undefined && !tokens) || (entry.clientInfo !== undefined && !clientInfo)) return undefined;

  const authEntry: AuthEntry = {};
  if (tokens) authEntry.tokens = tokens;
  if (clientInfo) authEntry.clientInfo = clientInfo;
  if (codeVerifier !== undefined) authEntry.codeVerifier = codeVerifier;
  if (oauthState !== undefined) authEntry.oauthState = oauthState;
  if (serverUrl !== undefined) authEntry.serverUrl = serverUrl;
  return authEntry;
}

function toStoredTokens(value: unknown): StoredTokens | undefined {
  const tokens = toRecord(value);
  if (!tokens || typeof tokens.accessToken !== 'string') return undefined;

  const refreshToken = optionalString(tokens.refreshToken);
  const scope = optionalString(tokens.scope);
  const issuer = optionalString(tokens.issuer);
  const expiresAt = optionalNumber(tokens.expiresAt);
  if (refreshToken === null || scope === null || issuer === null || expiresAt === null) return undefined;

  const storedTokens: StoredTokens = { accessToken: tokens.accessToken };
  if (refreshToken !== undefined) storedTokens.refreshToken = refreshToken;
  if (expiresAt !== undefined) storedTokens.expiresAt = expiresAt;
  if (scope !== undefined) storedTokens.scope = scope;
  if (issuer !== undefined) storedTokens.issuer = issuer;
  return storedTokens;
}

function toStoredClientInfo(value: unknown): StoredClientInfo | undefined {
  const clientInfo = toRecord(value);
  if (!clientInfo || typeof clientInfo.clientId !== 'string') return undefined;

  const clientSecret = optionalString(clientInfo.clientSecret);
  const issuer = optionalString(clientInfo.issuer);
  const clientIdIssuedAt = optionalNumber(clientInfo.clientIdIssuedAt);
  const clientSecretExpiresAt = optionalNumber(clientInfo.clientSecretExpiresAt);
  const configPreRegistered = optionalBoolean(clientInfo.configPreRegistered);
  if (clientSecret === null || issuer === null || clientIdIssuedAt === null || clientSecretExpiresAt === null || configPreRegistered === null) return undefined;

  const storedClient: StoredClientInfo = { clientId: clientInfo.clientId };
  const redirectUris = stringArray(clientInfo.redirectUris);
  if (clientSecret !== undefined) storedClient.clientSecret = clientSecret;
  if (clientIdIssuedAt !== undefined) storedClient.clientIdIssuedAt = clientIdIssuedAt;
  if (clientSecretExpiresAt !== undefined) storedClient.clientSecretExpiresAt = clientSecretExpiresAt;
  if (redirectUris !== undefined) storedClient.redirectUris = redirectUris;
  if (issuer !== undefined) storedClient.issuer = issuer;
  if (configPreRegistered !== undefined) storedClient.configPreRegistered = configPreRegistered;
  return storedClient;
}

function toRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function optionalString(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : null;
}

function optionalNumber(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'number' ? value : null;
}

function optionalBoolean(value: unknown): boolean | null | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'boolean' ? value : null;
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(uri => typeof uri === 'string') ? value : undefined;
}

function isAuthEntryChunkManifest(value: unknown): value is AuthEntryChunkManifest {
  if (typeof value !== 'object' || value === null) return false;
  const manifest = value as Partial<AuthEntryChunkManifest>;
  return manifest[AUTH_CHUNK_MANIFEST_KEY] === 1
    && typeof manifest.chunkCount === 'number'
    && Number.isInteger(manifest.chunkCount)
    && manifest.chunkCount > 0
    && typeof manifest.chunkDigest === 'string'
    && /^[a-f0-9]{16}$/.test(manifest.chunkDigest);
}

function getAuthEntryChunkAccount(account: string, manifest: AuthEntryChunkManifest, index: number): string {
  return `${account}.chunk.${manifest.chunkDigest}.${index}`;
}

function getAuthEntryChunkAccounts(account: string, manifest: AuthEntryChunkManifest): string[] {
  return Array.from({ length: manifest.chunkCount }, (_, index) => getAuthEntryChunkAccount(account, manifest, index));
}

function readChunkManifestFromPayload(serverName: string, payload: string, source: string): AuthEntryChunkManifest | undefined {
  const parsed = parseJsonPayload(serverName, payload, source);
  return isAuthEntryChunkManifest(parsed) ? parsed : undefined;
}

/** The previous root's chunk manifest: absent (known), or 'unknown' when the root could not be read/parsed. */
type PreviousChunkManifest = AuthEntryChunkManifest | undefined | 'unknown';

function readExistingChunkManifest(store: AuthSecretStore, serverName: string, account: string): PreviousChunkManifest {
  try {
    const payload = store.read(account);
    return payload === undefined ? undefined : readChunkManifestFromPayload(serverName, payload, authSecretStoreLabel(store));
  } catch {
    return 'unknown'; // a failed read is not proof the old root is absent
  }
}

function removeChunkPayloads(store: AuthSecretStore, account: string, manifest: AuthEntryChunkManifest): void {
  for (const chunkAccount of getAuthEntryChunkAccounts(account, manifest)) {
    store.remove(chunkAccount);
  }
}

function tryRemoveChunkPayloads(store: AuthSecretStore, account: string, manifest: AuthEntryChunkManifest | undefined): void {
  if (!manifest) return;
  try {
    removeChunkPayloads(store, account, manifest);
  } catch {
    // Stale chunk cleanup must not hide a successful credential write.
  }
}

function shouldChunkAuthPayload(store: { readonly kind?: 'encrypted-file' }, payload: string): boolean {
  return store.kind !== 'encrypted-file' && payload.length > AUTH_SECRET_CHUNK_SIZE
    && (process.platform === 'win32' || process.env[TEST_AUTH_STORE_ENV] === 'sizelimited');
}

function getAuthEntryChunkDigest(payload: string): string {
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);
}

function splitAuthPayload(payload: string): string[] {
  const chunks: string[] = [];
  for (let start = 0; start < payload.length;) {
    let end = Math.min(start + AUTH_SECRET_CHUNK_SIZE, payload.length);
    const lastCodeUnit = payload.charCodeAt(end - 1);
    if (end < payload.length && lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) end--;
    chunks.push(payload.slice(start, end));
    start = end;
  }
  return chunks;
}

function createChunkManifest(payload: string, chunkCount: number): AuthEntryChunkManifest {
  return {
    [AUTH_CHUNK_MANIFEST_KEY]: 1,
    chunkCount,
    chunkDigest: getAuthEntryChunkDigest(payload),
  };
}

/** Chunk plan shared by the sync and async writers: chunks + manifest only when this store needs them. */
function planAuthPayloadWrite(store: { readonly kind?: 'encrypted-file' }, payload: string): { chunks?: string[]; manifest?: AuthEntryChunkManifest } {
  if (!shouldChunkAuthPayload(store, payload)) return {};
  const chunks = splitAuthPayload(payload);
  return { chunks, manifest: createChunkManifest(payload, chunks.length) };
}

/** Old chunks that become unreferenced once the root points at `next`. Never the same digest. */
function staleChunkManifest(previous: PreviousChunkManifest, next: AuthEntryChunkManifest | undefined): AuthEntryChunkManifest | undefined {
  return previous && previous !== 'unknown' && previous.chunkDigest !== next?.chunkDigest ? previous : undefined;
}

/** New chunks that are safe to delete when the root was never switched to them. Never the previous root's digest. */
function abandonedChunkManifest(previous: PreviousChunkManifest, next: AuthEntryChunkManifest | undefined): AuthEntryChunkManifest | undefined {
  // Unknown previous root: its chunks may share the candidate digest, so never delete.
  if (previous === 'unknown') return undefined;
  return next && next.chunkDigest !== previous?.chunkDigest ? next : undefined;
}

/** Join chunk payloads and verify them against the manifest digest. */
function joinVerifiedChunks(parts: string[], manifest: AuthEntryChunkManifest): string {
  const payload = parts.join('');
  if (getAuthEntryChunkDigest(payload) !== manifest.chunkDigest) {
    throw new Error('OAuth credential chunk integrity check failed');
  }
  return payload;
}

/** Pure patches shared by sync updaters and async job updaters. A URL change drops every other credential. */
function applyTokensUpdate(entry: AuthEntry, tokens: StoredTokens, serverUrl?: string): AuthEntry {
  if (serverUrl && entry.serverUrl !== serverUrl) {
    delete entry.clientInfo;
    delete entry.codeVerifier;
    delete entry.oauthState;
  }
  entry.tokens = tokens;
  if (serverUrl) entry.serverUrl = serverUrl;
  return entry;
}

function applyClientInfoUpdate(entry: AuthEntry, clientInfo: StoredClientInfo, serverUrl?: string): AuthEntry {
  if (serverUrl && entry.serverUrl !== serverUrl) {
    delete entry.tokens;
    delete entry.codeVerifier;
    delete entry.oauthState;
  }
  entry.clientInfo = clientInfo;
  if (serverUrl) entry.serverUrl = serverUrl;
  return entry;
}

function readChunkedAuthEntry(store: AuthSecretStore, serverName: string, account: string, manifest: AuthEntryChunkManifest): AuthEntry {
  let payload: string;
  try {
    payload = joinVerifiedChunks(getAuthEntryChunkAccounts(account, manifest).map((chunkAccount) => {
      const chunk = store.read(chunkAccount);
      if (chunk === undefined) {
        throw new Error(`Missing OAuth credential chunk ${chunkAccount} for ${serverName}`);
      }
      return chunk;
    }), manifest);
  } catch (error) {
    throw new OAuthCredentialStoreError(
      `Failed to read OAuth credentials for ${serverName} from the ${authSecretStoreLabel(store)}`,
      'read',
      error,
    );
  }
  return parseAuthEntryPayload(serverName, payload, `${authSecretStoreLabel(store)} chunks`);
}

/**
 * The parsed JSON of the name-keyed plaintext file (whatever URL it records), or
 * undefined when absent. Throws on an unreadable or wholly unparseable file. The
 * credential shape is NOT validated here: attribution (serverUrl) comes first.
 */
function readLegacyPlaintextJson(serverName: string, options?: AuthStorageOptions): { filePath: string; parsed: unknown } | undefined {
  const filePath = getAuthEntryFilePath(serverName, options);
  if (!existsSync(filePath)) return undefined;
  const data = readFileSync(filePath, 'utf-8');
  return { filePath, parsed: parseJsonPayload(serverName, data, filePath) };
}

function legacyRecordedUrl(parsed: unknown): string | undefined {
  const url = toRecord(parsed)?.serverUrl;
  return typeof url === 'string' ? url : undefined;
}

/**
 * The plaintext entry, only when it records exactly `serverUrl`. A missing or
 * different URL means the file belongs to another server (or is unattributable):
 * it is never imported and its token fields are not even validated. Only a
 * matching file must have a valid credential shape (fail closed otherwise).
 */
function readLegacyAuthEntry(serverName: string, serverUrl: string, options?: AuthStorageOptions): AuthEntry | undefined {
  const legacy = readLegacyPlaintextJson(serverName, options);
  if (!legacy || legacyRecordedUrl(legacy.parsed) !== serverUrl) return undefined;
  const entry = toAuthEntry(legacy.parsed);
  if (!entry) {
    throw new Error(`Failed to parse OAuth credentials for ${serverName} from ${legacy.filePath}: invalid credential shape`);
  }
  return entry;
}

/**
 * Delete the name-keyed plaintext file only when it is parseable JSON recording
 * exactly `serverUrl` (a valid token shape is not required to clean it up);
 * anything else is left untouched. The URL check and the unlink are separate
 * filesystem operations, so this is not atomic across processes.
 */
function removeLegacyAuthEntry(serverName: string, serverUrl: string, options?: AuthStorageOptions): void {
  const filePath = getAuthEntryFilePath(serverName, options);
  if (!existsSync(filePath)) return;
  let recordedUrl: string | undefined;
  try {
    recordedUrl = legacyRecordedUrl(readLegacyPlaintextJson(serverName, options)?.parsed);
  } catch {
    return; // unattributable file: cannot prove it belongs to this URL
  }
  if (recordedUrl !== serverUrl) return;
  try {
    rmSync(filePath, { force: true });
  } catch (error) {
    throw new Error(`Failed to remove legacy plaintext OAuth credentials for ${serverName} at ${filePath}`, { cause: error });
  }

  const dir = getServerDir(serverName, options);
  try {
    rmdirSync(dir); // non-recursive: only succeeds when empty, so sibling files survive
  } catch {
    // Directory may contain other files (or be gone); the plaintext file was already removed.
  }
}

function writeSecureAuthEntryToStore(store: AuthSecretStore, serverName: string, serverUrl: string, entry: AuthEntry): void {
  const account = getAuthEntryAccount(serverName, serverUrl);
  const payload = JSON.stringify(entry);
  const previousManifest = readExistingChunkManifest(store, serverName, account);
  const { chunks, manifest } = planAuthPayloadWrite(store, payload);

  let rootAttempted = false;
  try {
    if (manifest && chunks) {
      for (const [index, chunk] of chunks.entries()) {
        store.write(getAuthEntryChunkAccount(account, manifest, index), chunk);
      }
      rootAttempted = true;
      store.write(account, JSON.stringify(manifest));
    } else {
      // Compact: multiline secrets corrupt gnome-keyring plaintext (GKeyFile) collections.
      rootAttempted = true;
      store.write(account, payload);
    }
    tryRemoveChunkPayloads(store, account, staleChunkManifest(previousManifest, manifest));
  } catch (error) {
    if (!rootAttempted) tryRemoveChunkPayloads(store, account, abandonedChunkManifest(previousManifest, manifest));
    throw new OAuthCredentialStoreError(
      `Failed to write OAuth credentials for ${serverName} to the ${authSecretStoreLabel(store)}`,
      'write',
      error,
      store.kind,
    );
  }
}

/**
 * Cache key = backend (+ key generation) \0 JSON([name, url]). The JSON tail
 * keeps (name, url) pairs unambiguous and lets name-wide eviction find every URL.
 */
function authEntryCacheKey(
  serverName: string,
  serverUrl: string,
  options: AuthStorageOptions = {},
  operation: 'read' | 'write' | 'remove' = 'read',
): string {
  const identity = JSON.stringify([serverName, serverUrl]);
  if (options.credentialStore !== 'encrypted-file') return `os\0${identity}`;
  try {
    const generation = createHash('sha256').update(getEncryptedFileKey()).digest('hex');
    return `encrypted-file:${generation}\0${identity}`;
  } catch (error) {
    throw new OAuthCredentialStoreError(
      `Failed to ${operation} OAuth credentials for ${serverName} with the encrypted OAuth credential file store`,
      operation,
      error,
      'encrypted-file',
    );
  }
}

function publishAuthEntryToCache(serverName: string, serverUrl: string, payload: string, options?: AuthStorageOptions): void {
  if (!isAuthEntryCacheEnabled()) return;
  const cacheKey = authEntryCacheKey(serverName, serverUrl, options, 'write');
  // Cache the same normalized shape a fresh persistent-store read returns.
  const normalized = toAuthEntry(JSON.parse(payload) as unknown);
  if (!normalized) {
    authEntryCache.delete(cacheKey);
    return;
  }
  authEntryCache.set(cacheKey, cloneAuthEntry(normalized));
}

function writeSecureAuthEntry(serverName: string, serverUrl: string, entry: AuthEntry, options?: AuthStorageOptions): void {
  try {
    writeSecureAuthEntryToStore(getAuthSecretStore(options), serverName, serverUrl, entry);
  } catch (error) {
    if (options?.credentialStore === 'encrypted-file' || !shouldAttemptLinuxKeyringRecovery(error)) throw error;
    writeSecureAuthEntryToStore(linuxKeyringRecoveryAuthSecretStore, serverName, serverUrl, entry);
  }
  bumpMutationGeneration(serverName);
  publishAuthEntryToCache(serverName, serverUrl, JSON.stringify(entry), options);
}

/**
 * Read from the selected store. The OS backend imports a legacy plaintext entry
 * (only one recording exactly `serverUrl`) and deletes it after the import.
 * migrateLegacy:false is status-only: it never writes or deletes anything.
 */
function readAuthEntryFromStore(
  store: AuthSecretStore,
  serverName: string,
  serverUrl: string,
  options?: AuthStorageOptions,
  behavior: { migrateLegacy?: boolean } = {},
): AuthEntry | undefined {
  const account = getAuthEntryAccount(serverName, serverUrl);
  let payload: string | undefined;
  try {
    payload = store.read(account);
  } catch (error) {
    throw new OAuthCredentialStoreError(
      `Failed to read OAuth credentials for ${serverName} from the ${authSecretStoreLabel(store)}`,
      'read',
      error,
      store.kind,
    );
  }

  if (payload !== undefined) {
    const manifest = store.kind === 'encrypted-file'
      ? undefined
      : readChunkManifestFromPayload(serverName, payload, authSecretStoreLabel(store));
    const entry = manifest
      ? readChunkedAuthEntry(store, serverName, account, manifest)
      : parseAuthEntryPayload(serverName, payload, authSecretStoreLabel(store));
    if (behavior.migrateLegacy !== false) {
      if (store.kind !== 'encrypted-file') removeLegacyAuthEntry(serverName, serverUrl, options);
      if (manifest && !shouldChunkAuthPayload(store, JSON.stringify(entry))) {
        writeSecureAuthEntryToStore(store, serverName, serverUrl, entry);
      }
    }
    return entry;
  }

  if (store.kind === 'encrypted-file') return undefined;
  const legacyEntry = readLegacyAuthEntry(serverName, serverUrl, options);
  if (!legacyEntry) return undefined;
  if (behavior.migrateLegacy === false) return legacyEntry;
  writeSecureAuthEntryToStore(store, serverName, serverUrl, legacyEntry);
  removeLegacyAuthEntry(serverName, serverUrl, options);
  return legacyEntry;
}

function readAuthEntry(
  serverName: string,
  serverUrl: string,
  options?: AuthStorageOptions,
  behavior: { migrateLegacy?: boolean } = {},
): AuthEntry | undefined {
  // Status-only reads deliberately bypass the cache because they do not
  // migrate legacy entries.
  const cacheable = behavior.migrateLegacy !== false && isAuthEntryCacheEnabled();
  const cacheKey = authEntryCacheKey(serverName, serverUrl, options);
  if (cacheable && authEntryCache.has(cacheKey)) {
    return cloneAuthEntry(authEntryCache.get(cacheKey));
  }

  let entry: AuthEntry | undefined;
  try {
    entry = readAuthEntryFromStore(getAuthSecretStore(options), serverName, serverUrl, options, behavior);
  } catch (error) {
    if (options?.credentialStore === 'encrypted-file' || !shouldAttemptLinuxKeyringRecovery(error)) throw error;
    entry = readAuthEntryFromStore(linuxKeyringRecoveryAuthSecretStore, serverName, serverUrl, options, behavior);
  }

  if (cacheable) authEntryCache.set(cacheKey, cloneAuthEntry(entry));
  return entry;
}

/**
 * Get the auth entry stored for this (server name, exact server URL) pair.
 */
export function getAuthEntry(serverName: string, serverUrl: string, options?: AuthStorageOptions): AuthEntry | undefined {
  return readAuthEntry(serverName, serverUrl, options);
}

/**
 * Get auth entry and validate it's for the correct URL.
 * Returns undefined if URL has changed (credentials are invalid).
 */
export function getAuthForUrl(serverName: string, serverUrl: string, options?: AuthStorageOptions): AuthEntry | undefined {
  const entry = getAuthEntry(serverName, serverUrl, options);
  if (!entry) return undefined;

  // If no serverUrl is stored, this is from an old version - consider it invalid
  if (!entry.serverUrl) return undefined;

  // If URL has changed, credentials are invalid
  if (entry.serverUrl !== serverUrl) return undefined;

  return entry;
}

/**
 * Inspect credentials for status-only UI paths without treating an unavailable
 * secure store as missing credentials. Authentication operations continue to
 * use getAuthForUrl() directly and therefore remain fail-closed.
 */
export function inspectAuthForUrl(
  serverName: string,
  serverUrl: string,
  options?: AuthStorageOptions,
): OAuthCredentialStatus {
  try {
    const entry = readAuthEntry(serverName, serverUrl, options, { migrateLegacy: false });
    if (!entry?.serverUrl || entry.serverUrl !== serverUrl) return { status: 'absent' };
    return { status: 'present', entry };
  } catch (error) {
    if (!(error instanceof OAuthCredentialStoreError)) throw error;
    return { status: 'unavailable', message: formatOAuthCredentialStoreUnavailable(error) };
  }
}

/**
 * Save auth entry for a server.
 */
export function saveAuthEntry(serverName: string, entry: AuthEntry, serverUrl: string, options?: AuthStorageOptions): void {
  // Always update serverUrl if provided
  if (serverUrl) {
    entry.serverUrl = serverUrl;
  }
  persistAuthEntry(serverName, serverUrl, entry, options);
}

/** (name, url)-keyed write that leaves entry.serverUrl untouched (used by field-clearing helpers). */
function persistAuthEntry(serverName: string, serverUrl: string, entry: AuthEntry, options?: AuthStorageOptions): void {
  writeSecureAuthEntry(serverName, serverUrl, entry, options);
  if (options?.credentialStore !== 'encrypted-file') removeLegacyAuthEntry(serverName, serverUrl, options);
}

/**
 * Remove auth entry for a server.
 */
function removeAuthEntryFromStore(store: AuthSecretStore, serverName: string, serverUrl: string): void {
  const account = getAuthEntryAccount(serverName, serverUrl);
  try {
    if (store.kind === 'encrypted-file') {
      store.remove(account);
      return;
    }
    const payload = store.read(account);
    const manifest = payload === undefined ? undefined : readChunkManifestFromPayload(serverName, payload, authSecretStoreLabel(store));
    if (manifest) removeChunkPayloads(store, account, manifest);
    store.remove(account);
  } catch (error) {
    throw new OAuthCredentialStoreError(
      `Failed to remove OAuth credentials for ${serverName} from the ${authSecretStoreLabel(store)}`,
      'remove',
      error,
      store.kind,
    );
  }
}

export function removeAuthEntry(serverName: string, serverUrl: string, options?: AuthStorageOptions): void {
  try {
    removeAuthEntryFromStore(getAuthSecretStore(options), serverName, serverUrl);
  } catch (error) {
    if (options?.credentialStore === 'encrypted-file' || !shouldAttemptLinuxKeyringRecovery(error)) throw error;
    removeAuthEntryFromStore(linuxKeyringRecoveryAuthSecretStore, serverName, serverUrl);
  }
  bumpMutationGeneration(serverName);
  evictAuthEntryCache(serverName, options);
  if (options?.credentialStore !== 'encrypted-file') removeLegacyAuthEntry(serverName, serverUrl, options);
}

/**
 * Name-wide eviction: drops every URL cached for the server (including cached
 * absence) in the selected backend; the encrypted-file backend covers every key
 * generation. Deliberately broader than the one (name, url) a caller touched, so
 * ambiguous settlements can never leave a stale sibling URL behind.
 */
function evictAuthEntryCache(serverName: string, options: AuthStorageOptions = {}): void {
  const encrypted = options.credentialStore === 'encrypted-file';
  for (const key of [...authEntryCache.keys()]) {
    const separator = key.indexOf('\0');
    if (separator === -1) continue;
    const backend = key.slice(0, separator);
    if (encrypted ? !backend.startsWith('encrypted-file:') : backend !== 'os') continue;
    try {
      const identity = JSON.parse(key.slice(separator + 1)) as unknown;
      if (Array.isArray(identity) && identity[0] === serverName) authEntryCache.delete(key);
    } catch {
      // Not a key this module wrote.
    }
  }
}

/**
 * Forget a cached entry so the next ordinary read reloads secure storage.
 */
export function invalidateAuthEntryCache(serverName: string): void {
  bumpMutationGeneration(serverName);
  evictAuthEntryCache(serverName);
  evictAuthEntryCache(serverName, { credentialStore: 'encrypted-file' });
}

/**
 * Update tokens for a server.
 */
export function updateTokens(
  serverName: string,
  tokens: StoredTokens,
  serverUrl: string,
  options?: AuthStorageOptions
): void {
  const entry = applyTokensUpdate(getAuthEntry(serverName, serverUrl, options) ?? {}, tokens, serverUrl);
  saveAuthEntry(serverName, entry, serverUrl, options);
}

/**
 * Update client info for a server.
 */
export function updateClientInfo(
  serverName: string,
  clientInfo: StoredClientInfo,
  serverUrl: string,
  options?: AuthStorageOptions
): void {
  const entry = applyClientInfoUpdate(getAuthEntry(serverName, serverUrl, options) ?? {}, clientInfo, serverUrl);
  saveAuthEntry(serverName, entry, serverUrl, options);
}

/**
 * Update code verifier for a server.
 */
export function updateCodeVerifier(serverName: string, codeVerifier: string, serverUrl: string, options?: AuthStorageOptions): void {
  const entry = getAuthEntry(serverName, serverUrl, options) ?? {};
  if (serverUrl && entry.serverUrl !== serverUrl) {
    delete entry.tokens;
    delete entry.clientInfo;
    delete entry.oauthState;
  }
  entry.codeVerifier = codeVerifier;
  saveAuthEntry(serverName, entry, serverUrl, options);
}

/**
 * Clear code verifier for a server.
 */
export function clearCodeVerifier(serverName: string, serverUrl: string, options?: AuthStorageOptions): void {
  const entry = getAuthEntry(serverName, serverUrl, options);
  if (entry) {
    delete entry.codeVerifier;
    persistAuthEntry(serverName, serverUrl, entry, options);
  }
}

/**
 * Update OAuth state for a server.
 */
export function updateOAuthState(serverName: string, state: string, serverUrl: string, options?: AuthStorageOptions): void {
  const entry = getAuthEntry(serverName, serverUrl, options) ?? {};
  if (serverUrl && entry.serverUrl !== serverUrl) {
    delete entry.tokens;
    delete entry.clientInfo;
    delete entry.codeVerifier;
  }
  entry.oauthState = state;
  saveAuthEntry(serverName, entry, serverUrl, options);
}

/**
 * Get OAuth state for a server.
 */
export function getOAuthState(serverName: string, serverUrl: string, options?: AuthStorageOptions): string | undefined {
  const entry = getAuthEntry(serverName, serverUrl, options);
  return entry?.oauthState;
}

/**
 * Clear OAuth state for a server.
 */
export function clearOAuthState(serverName: string, serverUrl: string, options?: AuthStorageOptions): void {
  const entry = getAuthEntry(serverName, serverUrl, options);
  if (entry) {
    delete entry.oauthState;
    persistAuthEntry(serverName, serverUrl, entry, options);
  }
}

/**
 * Check if stored tokens are expired.
 * Returns null if no tokens exist, false if no expiry or not expired, true if expired.
 */
export function isTokenExpired(serverName: string, serverUrl: string, options?: AuthStorageOptions): boolean | null {
  const entry = getAuthEntry(serverName, serverUrl, options);
  if (!entry?.tokens) return null;
  if (!entry.tokens.expiresAt) return false;
  return entry.tokens.expiresAt < Date.now() / 1000;
}

/**
 * Check if a server has stored tokens.
 */
export function hasStoredTokens(serverName: string, serverUrl: string, options?: AuthStorageOptions): boolean {
  const entry = getAuthEntry(serverName, serverUrl, options);
  return !!entry?.tokens;
}

/**
 * Clear all credentials for a server.
 */
export function clearAllCredentials(serverName: string, serverUrl: string, options?: AuthStorageOptions): void {
  removeAuthEntry(serverName, serverUrl, options);
}

/**
 * Clear only client info for a server.
 */
export function clearClientInfo(serverName: string, serverUrl: string, options?: AuthStorageOptions): void {
  const entry = getAuthEntry(serverName, serverUrl, options);
  if (entry) {
    delete entry.clientInfo;
    persistAuthEntry(serverName, serverUrl, entry, options);
  }
}

/**
 * Clear only tokens for a server.
 */
export function clearTokens(serverName: string, serverUrl: string, options?: AuthStorageOptions): void {
  const entry = getAuthEntry(serverName, serverUrl, options);
  if (entry) {
    delete entry.tokens;
    persistAuthEntry(serverName, serverUrl, entry, options);
  }
}


// ---------------------------------------------------------------------------
// Async credential operations (used by McpOAuthProvider and later writers).
//
// One credential operation = one keyring job (keyring-queue.ts): read ->
// validate -> optional patch -> write/remove -> cache publication, all through
// UNQUEUED async primitives inside the job. No sync native call is reachable here.
//
// Ordering contract (instead of retries):
//  - jobs for the same store lane run strictly in admission order;
//  - a read admitted after a mutation observes it (a cache hit is only served
//    without queueing while no mutation for that server is queued or running);
//  - a read ordered before a concurrent save may return the earlier value but
//    never publishes it after the save (cache publication happens in-job, and is
//    skipped when an out-of-queue event bumped the server generation);
//  - abort/authority loss prevents a job from STARTING (and rejects a waiting
//    reader early). Once a mutation has started it runs to completion; its
//    real settlement releases the lane, publishes/evicts the cache and cleans up.
//    Authority is checked before any side effect and again before the caller
//    may use the result.
// ---------------------------------------------------------------------------

/** Cancellation/authority context for one credential operation. */
export interface AsyncAuthGuard {
  signal?: AbortSignal | undefined;
  authority?: OAuthAuthority | undefined;
}

/** The root credential was removed but stale chunk entries could not be (orphans only; no live manifest references them). */
export class OAuthCredentialCleanupError extends OAuthCredentialStoreError {
  constructor(message: string, cause: unknown, backend?: 'encrypted-file') {
    super(message, 'remove', cause, backend);
    this.name = 'OAuthCredentialCleanupError';
  }
}

interface CredentialJobContext {
  store: RawAsyncAuthStore;
  /** External-event generation at job start; see getMutationGeneration. */
  generation: number;
  /** Throws if the job's signal aborted or its OAuth authority was revoked. */
  check(): void;
  /** check() plus: throws StaleGenerationError if an out-of-queue event bumped the generation since the job (attempt) started. */
  assertFresh(): void;
}

/** An out-of-queue event invalidated the state a job read; the job re-reads and re-applies (bounded). */
class StaleGenerationError extends Error {
  constructor() {
    super('OAuth credential state changed during the operation');
    this.name = 'StaleGenerationError';
  }
}

const MAX_STALE_GENERATION_ATTEMPTS = 3;

function runCredentialJob<T>(
  serverName: string,
  options: AuthStorageOptions | undefined,
  guard: AsyncAuthGuard,
  kind: 'read' | 'mutate',
  body: (ctx: CredentialJobContext) => Promise<T>,
): Promise<T> {
  const check = (): void => {
    guard.signal?.throwIfAborted();
    guard.authority?.();
  };
  return runKeyringJob(
    { lane: getAuthStoreLane(options), key: serverName, mutates: kind === 'mutate', signal: guard.signal, preflight: check, earlyReject: kind === 'read' },
    async () => {
      const ctx: CredentialJobContext = {
        store: withRawRecovery(getRawAsyncAuthStore(options), options),
        generation: getMutationGeneration(serverName),
        check,
        assertFresh: () => {
          check();
          if (getMutationGeneration(serverName) !== ctx.generation) throw new StaleGenerationError();
        },
      };
      // StaleGenerationError is only thrown before a job's first write, so a retry
      // re-reads and re-applies the updater against the newer state. Bounded.
      for (let attempt = 1; ; attempt++) {
        ctx.generation = getMutationGeneration(serverName);
        try {
          return await body(ctx);
        } catch (error) {
          if (!(error instanceof StaleGenerationError)) throw error;
          if (attempt >= MAX_STALE_GENERATION_ATTEMPTS) throw error;
        }
      }
    },
  );
}

/** True while credential jobs for the server are queued or in flight (panel busy guard). */
export function hasPendingOAuthCredentialJobs(serverName: string): boolean {
  return hasPendingKeyringJobs(serverName);
}

function safeEvictAuthEntryCache(serverName: string, options?: AuthStorageOptions): void {
  try { evictAuthEntryCache(serverName, options); } catch { /* key problems already surface from the store operation */ }
}

async function readExistingChunkManifestAsync(store: RawAsyncAuthStore, serverName: string, account: string): Promise<PreviousChunkManifest> {
  try {
    const payload = await store.read(account);
    return payload === undefined ? undefined : readChunkManifestFromPayload(serverName, payload, authSecretStoreLabel(store));
  } catch {
    return 'unknown'; // a failed read is not proof the old root is absent
  }
}

/** Best-effort chunk removal; returns the first failure instead of throwing. */
async function removeChunkPayloadsAsync(store: RawAsyncAuthStore, account: string, manifest: AuthEntryChunkManifest | undefined): Promise<unknown> {
  if (!manifest) return undefined;
  let failure: unknown;
  for (const chunkAccount of getAuthEntryChunkAccounts(account, manifest)) {
    try {
      await store.remove(chunkAccount);
    } catch (error) {
      failure ??= error;
    }
  }
  return failure;
}

async function readChunkedAuthEntryAsync(store: RawAsyncAuthStore, serverName: string, account: string, manifest: AuthEntryChunkManifest): Promise<AuthEntry> {
  let payload: string;
  try {
    const parts: string[] = [];
    for (const chunkAccount of getAuthEntryChunkAccounts(account, manifest)) {
      const chunk = await store.read(chunkAccount);
      if (chunk === undefined) throw new Error(`Missing OAuth credential chunk ${chunkAccount} for ${serverName}`);
      parts.push(chunk);
    }
    payload = joinVerifiedChunks(parts, manifest);
  } catch (error) {
    throw new OAuthCredentialStoreError(
      `Failed to read OAuth credentials for ${serverName} from the ${authSecretStoreLabel(store)}`,
      'read',
      error,
    );
  }
  return parseAuthEntryPayload(serverName, payload, `${authSecretStoreLabel(store)} chunks`);
}

/**
 * Chunk-safe write: new chunks first, then the root; chunks referenced by the
 * previous root are only removed after the new root is live and never when the
 * digest is unchanged. If the root write itself fails (outcome unknown) the new
 * chunks are left as orphans rather than risking a live manifest with missing chunks.
 */
async function writeSecureAuthEntryToStoreAsync(store: RawAsyncAuthStore, serverName: string, serverUrl: string, payload: string, beforeFirstWrite?: () => void): Promise<void> {
  const account = getAuthEntryAccount(serverName, serverUrl);
  const previousManifest = await readExistingChunkManifestAsync(store, serverName, account);
  const { chunks, manifest } = planAuthPayloadWrite(store, payload);
  // After the last preparatory await: generation/authority may have changed meanwhile.
  beforeFirstWrite?.();

  let rootAttempted = false;
  try {
    if (manifest && chunks) {
      for (const [index, chunk] of chunks.entries()) {
        await store.write(getAuthEntryChunkAccount(account, manifest, index), chunk);
      }
      rootAttempted = true;
      await store.write(account, JSON.stringify(manifest));
    } else {
      rootAttempted = true;
      await store.write(account, payload);
    }
  } catch (error) {
    if (!rootAttempted) await removeChunkPayloadsAsync(store, account, abandonedChunkManifest(previousManifest, manifest));
    throw new OAuthCredentialStoreError(
      `Failed to write OAuth credentials for ${serverName} to the ${authSecretStoreLabel(store)}`,
      'write',
      error,
      store.kind,
    );
  }
  // The new root is live; stale chunk cleanup failures only leave orphans.
  await removeChunkPayloadsAsync(store, account, staleChunkManifest(previousManifest, manifest));
}

/** Async port of readAuthEntryFromStore. statusOnly: no legacy deletion, no migration. */
async function loadAuthEntryAsync(ctx: CredentialJobContext, serverName: string, serverUrl: string, options: AuthStorageOptions | undefined, statusOnly: boolean, v2Only = false): Promise<AuthEntry | undefined> {
  const { store } = ctx;
  const account = getAuthEntryAccount(serverName, serverUrl);
  let payload: string | undefined;
  try {
    payload = await store.read(account);
  } catch (error) {
    throw new OAuthCredentialStoreError(
      `Failed to read OAuth credentials for ${serverName} from the ${authSecretStoreLabel(store)}`,
      'read',
      error,
      store.kind,
    );
  }

  if (payload !== undefined) {
    const manifest = store.kind === 'encrypted-file'
      ? undefined
      : readChunkManifestFromPayload(serverName, payload, authSecretStoreLabel(store));
    const entry = manifest
      ? await readChunkedAuthEntryAsync(store, serverName, account, manifest)
      : parseAuthEntryPayload(serverName, payload, authSecretStoreLabel(store));
    if (statusOnly) return entry;
    ctx.assertFresh();
    if (store.kind !== 'encrypted-file') removeLegacyAuthEntry(serverName, serverUrl, options);
    if (manifest && !shouldChunkAuthPayload(store, JSON.stringify(entry))) {
      await guardedStoreWriteAsync(ctx, serverName, serverUrl, JSON.stringify(entry), options);
    }
    return entry;
  }

  if (store.kind === 'encrypted-file' || v2Only) return undefined;
  const legacyEntry = readLegacyAuthEntry(serverName, serverUrl, options);
  if (!legacyEntry) return undefined;
  if (statusOnly) return legacyEntry;
  ctx.assertFresh();
  await guardedStoreWriteAsync(ctx, serverName, serverUrl, JSON.stringify(legacyEntry), options);
  removeLegacyAuthEntry(serverName, serverUrl, options);
  return legacyEntry;
}

async function readAuthEntryInJob(ctx: CredentialJobContext, serverName: string, serverUrl: string, options: AuthStorageOptions | undefined, statusOnly: boolean, v2Only = false): Promise<AuthEntry | undefined> {
  const cacheable = !statusOnly && isAuthEntryCacheEnabled();
  const cacheKey = authEntryCacheKey(serverName, serverUrl, options);
  // Inside the lane the cache already reflects every mutation ordered before us.
  if (cacheable && authEntryCache.has(cacheKey)) return cloneAuthEntry(authEntryCache.get(cacheKey));
  const entry = await loadAuthEntryAsync(ctx, serverName, serverUrl, options, statusOnly, v2Only);
  // Revoked/aborted: publish neither stale presence nor stale absence.
  ctx.check();
  if (cacheable && getMutationGeneration(serverName) === ctx.generation) authEntryCache.set(cacheKey, cloneAuthEntry(entry));
  return entry;
}

/**
 * Store write shared by saves and read-triggered migrations. Vetoed before it
 * starts: cache untouched. Failed after starting, or settled across a generation
 * change: the cache is evicted (outcome unknown / stale).
 */
async function guardedStoreWriteAsync(ctx: CredentialJobContext, serverName: string, serverUrl: string, payload: string, options: AuthStorageOptions | undefined): Promise<void> {
  ctx.assertFresh(); // authority/generation before the first side effect
  let started = false;
  try {
    await writeSecureAuthEntryToStoreAsync(ctx.store, serverName, serverUrl, payload, () => { ctx.assertFresh(); started = true; });
  } catch (error) {
    if (!started) throw error; // stale/revoked before any write: nothing changed, keep the cache
    safeEvictAuthEntryCache(serverName, options); // outcome unknown: never keep a stale cache
    throw error;
  }
  if (getMutationGeneration(serverName) !== ctx.generation) safeEvictAuthEntryCache(serverName, options);
}

async function commitAuthEntryInJob(ctx: CredentialJobContext, serverName: string, serverUrl: string, entry: AuthEntry, options: AuthStorageOptions | undefined): Promise<void> {
  // Serialize once: the cache is published with exactly the payload written to storage.
  const payload = JSON.stringify(entry);
  await guardedStoreWriteAsync(ctx, serverName, serverUrl, payload, options);
  if (getMutationGeneration(serverName) === ctx.generation) publishAuthEntryToCache(serverName, serverUrl, payload, options);
  else safeEvictAuthEntryCache(serverName, options);
  if (options?.credentialStore !== 'encrypted-file') removeLegacyAuthEntry(serverName, serverUrl, options);
}

/**
 * Conditional read-modify-write. `updater` runs inside the job on the freshest
 * entry (cache-aware, may migrate legacy) and returns the entry to persist
 * (omit `next` to skip the write) plus the value handed back to the caller.
 * freshRead: true = fresh status-only read (never migrates, may see a matching
 * plaintext entry); 'v2-only' = fresh read of the v2 record only.
 */
function updateAuthEntryAsync<T>(
  serverName: string,
  serverUrl: string,
  options: AuthStorageOptions | undefined,
  guard: AsyncAuthGuard | undefined,
  updater: (current: AuthEntry | undefined) => { next?: AuthEntry; result: T },
  needsCurrent = true,
  freshRead: boolean | 'v2-only' = false,
): Promise<T> {
  return runCredentialJob(serverName, options, guard ?? {}, 'mutate', async (ctx) => {
    const current = needsCurrent ? await readAuthEntryInJob(ctx, serverName, serverUrl, options, freshRead !== false, freshRead === 'v2-only') : undefined;
    if (needsCurrent) ctx.assertFresh(); // the read must still be current before it feeds a mutation
    const { next, result } = updater(current);
    if (next) await commitAuthEntryInJob(ctx, serverName, serverUrl, next, options);
    ctx.check(); // a revoked/aborted caller must not use the result
    return result;
  });
}

/**
 * Async twin of getAuthEntry. A cache hit is served without queueing only while
 * no mutation for the server is queued or running; otherwise the read is ordered
 * behind it. `migrateLegacy: false` is a fresh, status-only read: it bypasses and
 * never publishes to the cache and never migrates or deletes legacy entries.
 */
export async function getAuthEntryAsync(
  serverName: string,
  serverUrl: string,
  options?: AuthStorageOptions,
  guard: AsyncAuthGuard = {},
  behavior: { migrateLegacy?: boolean } = {},
): Promise<AuthEntry | undefined> {
  guard.signal?.throwIfAborted();
  guard.authority?.();
  const statusOnly = behavior.migrateLegacy === false;
  if (!statusOnly && isAuthEntryCacheEnabled() && !hasPendingKeyringJobs(serverName, { mutationsOnly: true })) {
    const cacheKey = authEntryCacheKey(serverName, serverUrl, options);
    if (authEntryCache.has(cacheKey)) return cloneAuthEntry(authEntryCache.get(cacheKey));
  }
  return runCredentialJob(serverName, options, guard, 'read', ctx => readAuthEntryInJob(ctx, serverName, serverUrl, options, statusOnly));
}

/** Async twin of getAuthForUrl (URL-checked read). */
export async function getAuthForUrlAsync(
  serverName: string,
  serverUrl: string,
  options?: AuthStorageOptions,
  guard?: AsyncAuthGuard,
): Promise<AuthEntry | undefined> {
  const entry = await getAuthEntryAsync(serverName, serverUrl, options, guard);
  if (!entry?.serverUrl || entry.serverUrl !== serverUrl) return undefined;
  return entry;
}

/** Async twin of inspectAuthForUrl: fresh, status-only, never migrates, deletes legacy files or publishes to the cache. */
export async function inspectAuthForUrlAsync(
  serverName: string,
  serverUrl: string,
  options?: AuthStorageOptions,
  guard?: AsyncAuthGuard,
): Promise<OAuthCredentialStatus> {
  try {
    const entry = await getAuthEntryAsync(serverName, serverUrl, options, guard, { migrateLegacy: false });
    if (!entry?.serverUrl || entry.serverUrl !== serverUrl) return { status: 'absent' };
    return { status: 'present', entry };
  } catch (error) {
    if (!(error instanceof OAuthCredentialStoreError)) throw error;
    return { status: 'unavailable', message: formatOAuthCredentialStoreUnavailable(error) };
  }
}

/** Async getOAuthState. */
export async function getOAuthStateAsync(serverName: string, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard, behavior: { migrateLegacy?: boolean } = {}): Promise<string | undefined> {
  return (await getAuthEntryAsync(serverName, serverUrl, options, guard, behavior))?.oauthState;
}

/** Async twin of saveAuthEntry: replaces the whole entry as one job (no read). */
export function saveAuthEntryAsync(
  serverName: string,
  entry: AuthEntry,
  serverUrl: string,
  options?: AuthStorageOptions,
  guard?: AsyncAuthGuard,
): Promise<void> {
  // Snapshot at enqueue: a caller reusing one object across saves must not alter what a queued job writes.
  const snapshot = structuredClone(entry);
  if (serverUrl) snapshot.serverUrl = serverUrl;
  return updateAuthEntryAsync<void>(serverName, serverUrl, options, guard, () => ({ next: snapshot, result: undefined }), false);
}

/**
 * Check-and-save as ONE job: saves `entry` only if no credentials for `serverUrl`
 * exist when the job runs. Returns false (nothing written) when they do.
 * Store failures reject with OAuthCredentialStoreError.
 */
export function saveAuthEntryIfAbsentAsync(
  serverName: string,
  entry: AuthEntry,
  serverUrl: string,
  options?: AuthStorageOptions,
  guard?: AsyncAuthGuard,
): Promise<boolean> {
  const snapshot = structuredClone(entry); // snapshot at enqueue, see saveAuthEntryAsync
  return updateAuthEntryAsync<boolean>(serverName, serverUrl, options, guard, (current) => {
    if (current?.serverUrl === serverUrl) return { result: false };
    return { next: { ...snapshot, serverUrl }, result: true };
  }, true, true); // fresh, non-migrating, non-publishing read: another process may have signed in since any cached absence
}

/** Async twin of updateTokens (read-modify-write inside one job). */
export function updateTokensAsync(serverName: string, tokens: StoredTokens, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<void> {
  return updateAuthEntryAsync<void>(serverName, serverUrl, options, guard, current => ({ next: applyTokensUpdate(current ?? {}, tokens, serverUrl), result: undefined }));
}

/** Async twin of updateClientInfo (read-modify-write inside one job). */
export function updateClientInfoAsync(serverName: string, clientInfo: StoredClientInfo, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<void> {
  return updateAuthEntryAsync<void>(serverName, serverUrl, options, guard, current => ({ next: applyClientInfoUpdate(current ?? {}, clientInfo, serverUrl), result: undefined }));
}

/** Conditional clear of the persisted OAuth state: only when it still equals `expected`, decided inside the job. */
export function clearOAuthStateIfAsync(serverName: string, serverUrl: string, expected: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<void> {
  return updateAuthEntryAsync<void>(serverName, serverUrl, options, guard, (current) => {
    if (current?.oauthState !== expected) return { result: undefined };
    const next = { ...current };
    delete next.oauthState;
    return { next, result: undefined };
  }, true, 'v2-only'); // fresh, non-migrating, non-publishing read of the v2 record only: never promotes a plaintext-only entry
}

/** Async twin of clearCodeVerifier. */
export function clearCodeVerifierAsync(serverName: string, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<void> {
  return updateAuthEntryAsync<void>(serverName, serverUrl, options, guard, (current) => {
    if (current?.codeVerifier === undefined) return { result: undefined };
    delete current.codeVerifier;
    return { next: current, result: undefined };
  });
}

/**
 * Conditional issuer backfill for tokens. Inside the job: re-validate the URL,
 * the observed access-token identity and (via `canBind`) the issuer bindings;
 * patch only the missing issuer, otherwise skip. Returns the validated stored
 * entry (undefined if absent / URL changed), never the caller's earlier snapshot.
 */
export function backfillTokenIssuerAsync(
  serverName: string,
  serverUrl: string,
  observedAccessToken: string,
  issuer: string,
  canBind: (entry: AuthEntry) => boolean,
  options?: AuthStorageOptions,
  guard?: AsyncAuthGuard,
): Promise<AuthEntry | undefined> {
  return updateAuthEntryAsync<AuthEntry | undefined>(serverName, serverUrl, options, guard, (current) => {
    if (!current?.serverUrl || current.serverUrl !== serverUrl) return { result: undefined };
    const tokens = current.tokens;
    if (tokens && tokens.accessToken === observedAccessToken && tokens.issuer === undefined && canBind(current)) {
      tokens.issuer = issuer;
      return { next: current, result: current };
    }
    return { result: current };
  });
}

/** Conditional issuer backfill for a dynamic client registration; same contract as backfillTokenIssuerAsync. */
export function backfillClientIssuerAsync(
  serverName: string,
  serverUrl: string,
  observedClientId: string,
  issuer: string,
  canBind: (entry: AuthEntry) => boolean,
  options?: AuthStorageOptions,
  guard?: AsyncAuthGuard,
): Promise<AuthEntry | undefined> {
  return updateAuthEntryAsync<AuthEntry | undefined>(serverName, serverUrl, options, guard, (current) => {
    if (!current?.serverUrl || current.serverUrl !== serverUrl) return { result: undefined };
    const clientInfo = current.clientInfo;
    if (clientInfo && clientInfo.clientId === observedClientId && clientInfo.issuer === undefined && canBind(current)) {
      clientInfo.issuer = issuer;
      return { next: current, result: current };
    }
    return { result: current };
  });
}

/**
 * Persist the issuer-bound stub of a config-pre-registered client (the secret
 * never enters the store). The write is conditional on the state the caller's
 * read observed (`observed`: the full entry): if a queued write
 * changed any of it meanwhile, nothing is written and `undefined` is returned so
 * the caller discards its stale result. Also skipped when the stored stub already
 * matches or an existing issuer binding conflicts. Returns the validated stored entry.
 */
export function ensureConfiguredClientAsync(
  serverName: string,
  serverUrl: string,
  stub: StoredClientInfo,
  observed: AuthEntry | undefined,
  canBind: (entry: AuthEntry) => boolean,
  options?: AuthStorageOptions,
  guard?: AsyncAuthGuard,
): Promise<AuthEntry | undefined> {
  return updateAuthEntryAsync<AuthEntry | undefined>(serverName, serverUrl, options, guard, (current) => {
    // Any change to the observed entry (tokens included) skips the URL-resetting stub write.
    // A same-URL current entry is still returned so the caller validates issuer bindings.
    if (JSON.stringify(current) !== JSON.stringify(observed)) {
      return { result: current?.serverUrl === serverUrl ? current : undefined };
    }
    const sameUrl = current?.serverUrl === serverUrl;
    const stored = sameUrl ? current?.clientInfo : undefined;
    if (stored?.clientId === stub.clientId && stored.issuer === stub.issuer && stored.configPreRegistered === true) {
      return { result: current };
    }
    if (sameUrl && current && !canBind(current)) return { result: current };
    const next = applyClientInfoUpdate(current ?? {}, stub, serverUrl);
    return { next, result: next };
  });
}

async function removeAuthEntryFromStoreAsync(store: RawAsyncAuthStore, serverName: string, serverUrl: string, beforeDelete: () => void): Promise<void> {
  const account = getAuthEntryAccount(serverName, serverUrl);
  let manifest: AuthEntryChunkManifest | undefined;
  try {
    if (store.kind !== 'encrypted-file') {
      const payload = await store.read(account);
      manifest = payload === undefined ? undefined : readChunkManifestFromPayload(serverName, payload, authSecretStoreLabel(store));
    }
  } catch (error) {
    throw new OAuthCredentialStoreError(
      `Failed to remove OAuth credentials for ${serverName} from the ${authSecretStoreLabel(store)}`,
      'remove',
      error,
      store.kind,
    );
  }
  beforeDelete(); // freshness veto after the last preparatory await, before anything is deleted
  try {
    await store.remove(account); // root first: never leave a live manifest with missing chunks
  } catch (error) {
    throw new OAuthCredentialStoreError(
      `Failed to remove OAuth credentials for ${serverName} from the ${authSecretStoreLabel(store)}`,
      'remove',
      error,
      store.kind,
    );
  }
  const failure = await removeChunkPayloadsAsync(store, account, manifest);
  if (failure !== undefined) {
    throw new OAuthCredentialCleanupError(
      `OAuth credentials for ${serverName} were removed from the ${authSecretStoreLabel(store)}, but stale credential chunks could not be cleaned up`,
      failure,
      store.kind,
    );
  }
}

/**
 * Async twin of removeAuthEntry / clearAllCredentials, run as one job ordered
 * behind in-flight jobs. A logout passes no guard (the revoker's authority is
 * implicit); a provider passes its own so a revoked flow cannot clear.
 * The legacy plaintext file is removed first so a partial failure can never
 * resurrect removed credentials through legacy migration.
 */
export function removeAuthEntryAsync(serverName: string, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<void> {
  return runCredentialJob(serverName, options, guard ?? {}, 'mutate', async (ctx) => {
    ctx.check();
    let started = false;
    try {
      await removeAuthEntryFromStoreAsync(ctx.store, serverName, serverUrl, () => {
        ctx.assertFresh();
        started = true;
        if (options?.credentialStore !== 'encrypted-file') removeLegacyAuthEntry(serverName, serverUrl, options);
      });
    } finally {
      if (started) safeEvictAuthEntryCache(serverName, options); // vetoed before deleting: cache preserved
    }
    ctx.check();
  });
}

export function clearAllCredentialsAsync(serverName: string, serverUrl: string, options?: AuthStorageOptions, guard?: AsyncAuthGuard): Promise<void> {
  return removeAuthEntryAsync(serverName, serverUrl, options, guard);
}
