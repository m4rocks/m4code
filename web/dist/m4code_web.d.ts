/* tslint:disable */
/* eslint-disable */
/**
 * The `ReadableStreamType` enum.
 *
 * *This API requires the following crate features to be activated: `ReadableStreamType`*
 */

export type ReadableStreamType = "bytes";

export class IntoUnderlyingByteSource {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    cancel(): void;
    pull(controller: ReadableByteStreamController): Promise<any>;
    start(controller: ReadableByteStreamController): void;
    readonly autoAllocateChunkSize: number;
    readonly type: ReadableStreamType;
}

export class IntoUnderlyingSink {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    abort(reason: any): Promise<any>;
    close(): Promise<any>;
    write(chunk: any): Promise<any>;
}

export class IntoUnderlyingSource {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    cancel(): void;
    pull(controller: ReadableStreamDefaultController): Promise<any>;
}

export function start(): void;

/**
 * Entry point for web workers
 */
export function wasm_thread_entry_point(ptr: number): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly __wbg_intounderlyingbytesource_free: (a: number, b: number) => void;
    readonly __wbg_intounderlyingsink_free: (a: number, b: number) => void;
    readonly __wbg_intounderlyingsource_free: (a: number, b: number) => void;
    readonly intounderlyingbytesource_autoAllocateChunkSize: (a: number) => number;
    readonly intounderlyingbytesource_cancel: (a: number) => void;
    readonly intounderlyingbytesource_pull: (a: number, b: any) => any;
    readonly intounderlyingbytesource_start: (a: number, b: any) => void;
    readonly intounderlyingbytesource_type: (a: number) => number;
    readonly intounderlyingsink_abort: (a: number, b: any) => any;
    readonly intounderlyingsink_close: (a: number) => any;
    readonly intounderlyingsink_write: (a: number, b: any) => any;
    readonly intounderlyingsource_cancel: (a: number) => void;
    readonly intounderlyingsource_pull: (a: number, b: any) => any;
    readonly start: () => void;
    readonly wasm_thread_entry_point: (a: number) => void;
    readonly wasm_bindgen_5b1eb5dc6238af03___convert__closures_____invoke___js_sys_c8a6f690a67e9ed___Function_fn_wasm_bindgen_5b1eb5dc6238af03___JsValue_____wasm_bindgen_5b1eb5dc6238af03___sys__Undefined___js_sys_c8a6f690a67e9ed___Function_fn_wasm_bindgen_5b1eb5dc6238af03___JsValue_____wasm_bindgen_5b1eb5dc6238af03___sys__Undefined_______true_: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_5b1eb5dc6238af03___convert__closures_____invoke___wasm_bindgen_5b1eb5dc6238af03___JsValue__core_f9ab4042e5a9be0a___result__Result_____wasm_bindgen_5b1eb5dc6238af03___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_5b1eb5dc6238af03___convert__closures________invoke___web_sys_9637890bc49a5323___features__gen_MessageEvent__MessageEvent______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_5b1eb5dc6238af03___convert__closures_____invoke___js_sys_c8a6f690a67e9ed___Array______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_5b1eb5dc6238af03___convert__closures_____invoke___js_sys_c8a6f690a67e9ed___Array______true__21: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_5b1eb5dc6238af03___convert__closures_____invoke___js_sys_c8a6f690a67e9ed___futures__task__wait_async_polyfill__MessageEvent______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_5b1eb5dc6238af03___convert__closures_____invoke___wasm_bindgen_5b1eb5dc6238af03___JsValue______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_5b1eb5dc6238af03___convert__closures_____invoke___wasm_bindgen_5b1eb5dc6238af03___JsValue______true__1_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_5b1eb5dc6238af03___convert__closures_____invoke___wasm_bindgen_5b1eb5dc6238af03___JsValue______true__1__20: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_5b1eb5dc6238af03___convert__closures_____invoke___web_sys_9637890bc49a5323___features__gen_CloseEvent__CloseEvent______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_5b1eb5dc6238af03___convert__closures_____invoke___web_sys_9637890bc49a5323___features__gen_CloseEvent__CloseEvent______true__19: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_5b1eb5dc6238af03___convert__closures_____invoke___web_sys_9637890bc49a5323___features__gen_CloseEvent__CloseEvent______true__22: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_5b1eb5dc6238af03___convert__closures_____invoke_______true_: (a: number, b: number) => void;
    readonly wasm_bindgen_5b1eb5dc6238af03___convert__closures_____invoke_______true__1_: (a: number, b: number) => void;
    readonly memory: WebAssembly.Memory;
    readonly __wbindgen_malloc_command_export: (a: number, b: number) => number;
    readonly __wbindgen_realloc_command_export: (a: number, b: number, c: number, d: number) => number;
    readonly __externref_table_alloc_command_export: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_exn_store_command_export: (a: number) => void;
    readonly __wbindgen_free_command_export: (a: number, b: number, c: number) => void;
    readonly __wbindgen_destroy_closure_command_export: (a: number, b: number) => void;
    readonly __externref_table_dealloc_command_export: (a: number) => void;
    readonly __wbindgen_thread_destroy: (a?: number, b?: number, c?: number) => void;
    readonly __wbindgen_start: (a: number) => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput, memory?: WebAssembly.Memory, thread_stack_size?: number }} module - Passing `SyncInitInput` directly is deprecated.
 * @param {WebAssembly.Memory} memory - Deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput, memory?: WebAssembly.Memory, thread_stack_size?: number } | SyncInitInput, memory?: WebAssembly.Memory): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput>, memory?: WebAssembly.Memory, thread_stack_size?: number }} module_or_path - Passing `InitInput` directly is deprecated.
 * @param {WebAssembly.Memory} memory - Deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput>, memory?: WebAssembly.Memory, thread_stack_size?: number } | InitInput | Promise<InitInput>, memory?: WebAssembly.Memory): Promise<InitOutput>;
