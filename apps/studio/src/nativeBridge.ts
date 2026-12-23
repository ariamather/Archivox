export type NativeBridge = { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> };

export function getNativeBridge(): NativeBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const host = window as Window & { __TAURI__?: { core?: NativeBridge } };
  return host.__TAURI__?.core;
}

export function toBase64(bytes: Uint8Array): string {
  const native = bytes as Uint8Array & { toBase64?(): string };
  if (native.toBase64) return native.toBase64();
  const parts: string[] = [];
  // Encoding whole triples makes each chunk independently concatenable.
  const chunk = 3 * 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + chunk))));
  }
  return parts.join("");
}

export function fromBase64(value: string): Uint8Array {
  const native = Uint8Array as typeof Uint8Array & { fromBase64?(data: string): Uint8Array };
  if (native.fromBase64) return native.fromBase64(value);
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
