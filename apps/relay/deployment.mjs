export const host = "127.0.0.1";
export const defaultPort = 4189;
export const mcpPath = "/mcp";

const standaloneOrigins = Object.freeze([4175, 5173].flatMap(port =>
  [host, "localhost"].map(name => "http://" + name + ":" + port)).concat("https://tauri.localhost", "tauri://localhost"));
const loopback = [host, "localhost"];

export function webOrigin(value, port) {
  if (value === undefined) return;
  const origin = typeof value === "string" && URL.parse(value);
  const source = origin && /^(https?):\/\/([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?\/?$/i.exec(value);
  if (!source || source[2].toLowerCase() !== origin.hostname || origin.hostname.length > 253 ||
      origin.hostname.endsWith(".") || origin.hostname.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error("VOXEL_PUBLIC_ORIGIN must be a single HTTPS origin, or an HTTP loopback origin for local testing.");
  }
  if (origin.protocol === "http:" && (!loopback.includes(origin.hostname) || Number(origin.port || 80) !== port)) {
    throw new Error("An HTTP VOXEL_PUBLIC_ORIGIN must match the IPv4 loopback listening port.");
  }
  return origin.origin;
}

export function deployment({ surface, port, publicOrigin }) {
  if (surface !== "standalone" && surface !== "web") throw new Error("Invalid Relay surface");
  if (surface === "standalone" && publicOrigin !== undefined) throw new Error("Public origin requires the Web Relay");
  const configured = webOrigin(publicOrigin, port);
  const base = configured ?? new URL("http://" + host + ":" + port).origin;
  const allowedHosts = configured ? [new URL(base).host] : loopback.flatMap(name =>
    port === 80 ? [name, name + ":80"] : [name + ":" + port]);
  const studioOrigins = surface === "standalone" ? standaloneOrigins :
    configured ? [configured] : loopback.map(name => new URL("http://" + name + ":" + port).origin);
  return Object.freeze({ mode: configured ? "oauth" : "local", surface, base,
    allowedHosts: Object.freeze(allowedHosts), studioOrigins: Object.freeze(studioOrigins) });
}

export function requestAuthority(req, config) {
  const headers = req.headersDistinct.host;
  if (headers?.length !== 1 || !/^[\x21-\x7e]+$/.test(headers[0])) return;
  const authority = headers[0].toLowerCase();
  if (!config.allowedHosts.includes(authority)) return;
  return config.mode === "oauth" ? config.base : new URL("http://" + authority).origin;
}

export function requestTarget(target, origin) {
  if (!target?.startsWith("/") || target.startsWith("//") || /[\\#\x00-\x20\x7f]/.test(target)) return;
  const url = URL.parse(target, origin);
  if (url?.origin === origin) return url;
}

export function allowedOrigin(req, config, authority) {
  const headers = req.headersDistinct.origin;
  if (headers?.length !== 1) return;
  const [origin] = headers;
  if (config.surface === "standalone" ? config.studioOrigins.includes(origin) : origin === authority) return origin;
}
