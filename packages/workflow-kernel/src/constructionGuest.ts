import syncVariant from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSHandle } from "quickjs-emscripten-core";

export async function createConstructionGuest(wasmLocation: string | undefined, getDeadline: () => number, importError: string,
  wasmBinary?: ArrayBuffer) {
  if (wasmLocation && wasmBinary) throw new Error("Conflicting construction WASM sources.");
  const variant = wasmBinary ? newVariant(syncVariant, { wasmBinary }) :
    wasmLocation ? newVariant(syncVariant, { wasmLocation }) : syncVariant;
  const wasm = await newQuickJSWASMModuleFromVariant(variant);
  const deadline = getDeadline();
  const runtime = wasm.newRuntime();
  let failure: Error | undefined;
  const vm = createContext();

  function createContext() {
    try {
      runtime.setMemoryLimit(48 * 1024 * 1024);
      runtime.setMaxStackSize(512 * 1024);
      runtime.setInterruptHandler(() => Date.now() >= deadline);
      runtime.setModuleLoader(() => {
        const error = new Error(importError);
        failure ??= error;
        return { error };
      });
      return runtime.newContext();
    } catch (error) {
      runtime.dispose();
      throw error;
    }
  }
  function expose(target: QuickJSHandle, name: string, run: (...args: QuickJSHandle[]) => QuickJSHandle) {
    const fn = vm.newFunction(name, (...args) => {
      try { return run(...args); }
      catch (error) {
        failure ??= error instanceof Error ? error : new Error(String(error));
        return { error: vm.newError(failure.message) };
      }
    });
    try { vm.setProp(target, name, fn); }
    finally { fn.dispose(); }
  }

  function consumeSync(result: QuickJSHandle, message: string) {
    try {
      const state = vm.getPromiseState(result);
      if (state.type === "fulfilled" && state.notAPromise) return;
      if (state.type === "fulfilled") state.value.dispose();
      if (state.type === "rejected") state.error.dispose();
      throw new Error(message);
    } finally { result.dispose(); }
  }

  function synchronousCallback(callback: QuickJSHandle | undefined, invalid: string, asynchronous: string) {
    if (!callback || vm.typeof(callback) !== "function") throw new TypeError(invalid);
    return () => consumeSync(vm.unwrapResult(vm.callFunction(callback, vm.undefined)), asynchronous);
  }

  function runChecked<T>(work: () => T, timeout: string): T {
    try { return work(); }
    catch (error) {
      if (Date.now() >= deadline) throw new Error(timeout);
      throw failure ?? error;
    }
  }

  function evaluate(code: string, filename: string, asynchronous: string) {
    consumeSync(vm.unwrapResult(vm.evalCode(code, filename, { type: "global", strict: true })), asynchronous);
  }

  function assertComplete(pending: string, timeout?: string) {
    if (failure) throw failure;
    if (timeout && Date.now() >= deadline) throw new Error(timeout);
    if (runtime.hasPendingJob()) throw new Error(pending);
  }

  return { vm, deadline, expose, synchronousCallback, runChecked, evaluate, assertComplete,
    dispose() { try { vm.dispose(); } finally { runtime.dispose(); } } };
}
