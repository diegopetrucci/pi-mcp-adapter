export interface SecureKeyringStore {
    read(account: string): string | undefined;
    write(account: string, payload: string): void;
    remove(account: string): void;
}
type AsyncKeyringEntry = {
    getPassword(signal?: AbortSignal | null): Promise<string | null>;
    setPassword(password: string, signal?: AbortSignal | null): Promise<void>;
    deleteCredential(signal?: AbortSignal | null): Promise<boolean>;
};
type AsyncKeyringEntryConstructor = new (service: string, account: string) => AsyncKeyringEntry;
type KeyringRequire = ((id: string) => unknown) & {
    resolve(id: string): string;
};
/** Async twin of SecureKeyringStore; native calls run off the main thread through the shared keyring queue. */
export interface AsyncSecureKeyringStore {
    read(account: string, signal?: AbortSignal): Promise<string | undefined>;
    write(account: string, payload: string, signal?: AbortSignal): Promise<void>;
    remove(account: string, signal?: AbortSignal): Promise<void>;
}
export declare function createSecureKeyringStore(service: string): SecureKeyringStore;
export declare function createAsyncSecureKeyringStore(service: string): AsyncSecureKeyringStore;
/** Install a fake AsyncEntry for tests without opening a real keyring. */
export declare function setTestAsyncSecureKeyringEntryClass(entryClass: AsyncKeyringEntryConstructor | undefined): void;
export declare function loadTestAsyncSecureKeyringEntryClass(keyringRequire: KeyringRequire, platform: NodeJS.Platform, arch: NodeJS.Architecture): AsyncKeyringEntryConstructor;
export declare function resetTestSecureKeyring(): void;
export declare function getTestSecureKeyringReadCount(): number;
export declare function getTestSecureKeyringEntries(): [string, string][];
export declare function setTestSecureKeyringEntry(service: string, account: string, payload: string): void;
export declare function removeTestSecureKeyringEntry(service: string, account: string): void;
export {};
