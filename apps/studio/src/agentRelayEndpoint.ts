import { getNativeBridge } from "./nativeBridge.ts";

export type RelayMode = "local" | "oauth";
export type RelayEndpoint = {
  base: string;
  surface: "standalone" | "web";
  expectedMode?: RelayMode;
  native?: NonNullable<ReturnType<typeof getNativeBridge>>;
};

const loopback = new Set(["127.0.0.1", "localhost"]);
const browserPorts = new Set(["4175", "5173"]);

function resolveWebEndpoint(meta: NodeListOf<Element>, nativeOrigin: boolean, localHttp: boolean): RelayEndpoint | undefined {
  if (meta.length !== 1 || meta[0].getAttribute("content") !== "same-origin" || nativeOrigin) return;
  const https = location.protocol === "https:";
  if (https || localHttp) return { base: location.origin, surface: "web", expectedMode: https ? "oauth" : undefined };
}

function isNativeLocation({ origin, protocol, hostname, port }: Location) {
  return origin === "tauri://localhost" || origin === "https://tauri.localhost" ||
    protocol === "tauri:" && hostname === "localhost" && !port;
}

export function resolveAgentRelayEndpoint(): RelayEndpoint | undefined {
  if (typeof location === "undefined") return;
  const { protocol, hostname, port } = location;
  const localHttp = protocol === "http:" && loopback.has(hostname);
  const nativeOrigin = isNativeLocation(location);
  const meta = typeof document === "undefined" ? undefined : document.querySelectorAll('meta[name="voxel-relay"]');
  if (meta?.length) return resolveWebEndpoint(meta, nativeOrigin, localHttp);
  const browserOrigin = localHttp && browserPorts.has(port);
  const bridge = typeof window !== "undefined" && (nativeOrigin || localHttp && port === "5173")
    ? getNativeBridge() : undefined;
  const native = typeof bridge?.invoke === "function" ? bridge : undefined;
  if (browserOrigin || native) return { base: "http://127.0.0.1:4189", surface: "standalone", expectedMode: "local", native };
}

export const relayMcpUrl = (endpoint: RelayEndpoint) => `${endpoint.base}/mcp`;

export class RelayProtocolError extends Error {}

export function readRelayStartFailure(value: unknown) {
  if (typeof value !== "object" || value === null || !("code" in value) || !("message" in value)) return;
  const { code, message } = value;
  if (typeof message === "string" && (code === "incompatible" || code === "missing_component" || code === "unavailable")) {
    return { code, message };
  }
}

type RelayHealth = { mode: RelayMode; accepting: boolean };

function parseHealth(data: unknown, endpoint: RelayEndpoint, expected: RelayMode | undefined): RelayHealth {
  const health = data as { ok?: unknown; service?: unknown; protocol?: unknown; mode?: unknown; surface?: unknown; accepting?: unknown } | null;
  if (!health || Object.keys(health).length !== 6 || health.ok !== true || health.service !== "voxel-studio-relay" ||
      health.protocol !== 2 || health.surface !== endpoint.surface || typeof health.accepting !== "boolean") {
    throw new RelayProtocolError("中继版本或部署入口不匹配，请检查配置。");
  }
  const { mode, accepting } = health;
  const requiredMode = endpoint.surface === "standalone" ? "local" : endpoint.expectedMode ?? expected;
  if ((mode !== "local" && mode !== "oauth") || (requiredMode && requiredMode !== mode)) {
    throw new RelayProtocolError("中继连接模式不匹配，请检查配置。");
  }
  return { mode, accepting };
}

export async function discoverRelay(endpoint: RelayEndpoint, signal: AbortSignal, expected?: RelayMode) {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
  const response = await fetch(`${endpoint.base}/health`, { signal: requestSignal, cache: "no-store", redirect: "error" });
  if (response.status >= 500 || response.status === 429) return undefined;
  if (response.status !== 200) throw new RelayProtocolError(`中继健康检查失败（${response.status}）。`);
  const data: unknown = await response.json().catch(() => null);
  requestSignal.throwIfAborted();
  return parseHealth(data, endpoint, expected);
}
