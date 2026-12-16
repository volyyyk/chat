/* tslint:disable */
/* eslint-disable */

export class WasmOlmAccount {
    free(): void;
    [Symbol.dispose](): void;
    acceptInbound(their_identity: Uint8Array | number[], message_type: number, bytes: Uint8Array | number[]): WasmOlmInbound;
    static fromPickle(pickle: string, key: Uint8Array | number[]): WasmOlmAccount;
    identityKey(): Uint8Array;
    constructor();
    openOutbound(their_identity: Uint8Array | number[], their_otk: Uint8Array | number[]): WasmOlmSession;
    pickle(key: Uint8Array | number[]): string;
    /**
     * Генерирует n one-time ключей, возвращает их подряд (n * 32 байт).
     */
    publishOneTimeKeys(n: number): Uint8Array;
}

/**
 * Результат приёма первого сообщения: сессия и открытый текст.
 */
export class WasmOlmInbound {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Забирает сессию (можно вызвать один раз).
     */
    takeSession(): WasmOlmSession;
    readonly plaintext: Uint8Array;
}

/**
 * Сообщение Olm: тип (0 = pre-key, 1 = обычное) и байты.
 */
export class WasmOlmMessage {
    free(): void;
    [Symbol.dispose](): void;
    constructor(message_type: number, bytes: Uint8Array | number[]);
    readonly bytes: Uint8Array;
    readonly messageType: number;
}

export class WasmOlmSession {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    decrypt(message_type: number, bytes: Uint8Array | number[]): Uint8Array;
    encrypt(plaintext: Uint8Array | number[]): WasmOlmMessage;
    static fromPickle(pickle: string, key: Uint8Array | number[]): WasmOlmSession;
    pickle(key: Uint8Array | number[]): string;
}

/**
 * MLS-движок (RFC 9420, OpenMLS 0.9.2): JSON-запрос → JSON-ответ, состояние
 * устройства — непрозрачный base64 в поле `state`. См. src/mls_engine.rs.
 */
export function mlsInvoke(request_json: string): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_wasmolmaccount_free: (a: number, b: number) => void;
    readonly __wbg_wasmolminbound_free: (a: number, b: number) => void;
    readonly __wbg_wasmolmmessage_free: (a: number, b: number) => void;
    readonly __wbg_wasmolmsession_free: (a: number, b: number) => void;
    readonly mlsInvoke: (a: number, b: number) => [number, number, number, number];
    readonly wasmolmaccount_acceptInbound: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly wasmolmaccount_fromPickle: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly wasmolmaccount_identityKey: (a: number) => [number, number];
    readonly wasmolmaccount_new: () => number;
    readonly wasmolmaccount_openOutbound: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly wasmolmaccount_pickle: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmolmaccount_publishOneTimeKeys: (a: number, b: number) => [number, number];
    readonly wasmolminbound_plaintext: (a: number) => [number, number];
    readonly wasmolminbound_takeSession: (a: number) => [number, number, number];
    readonly wasmolmmessage_bytes: (a: number) => [number, number];
    readonly wasmolmmessage_messageType: (a: number) => number;
    readonly wasmolmmessage_new: (a: number, b: number, c: number) => number;
    readonly wasmolmsession_decrypt: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly wasmolmsession_encrypt: (a: number, b: number, c: number) => [number, number, number];
    readonly wasmolmsession_fromPickle: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly wasmolmsession_pickle: (a: number, b: number, c: number) => [number, number, number, number];
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
