import { readFile, readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRelay } from "../relay/server.mjs";

const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8",
  ".png": "image/png", ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".wasm": "application/wasm" };

// Only serve the production build. Projects, keys and user-chosen files stay on the client.
export async function readStudioBuild(directory) {
  const files = new Map();
  const entry = await readFile(join(directory, "index.html"), "utf8");
  if (!entry.includes("</head>")) throw new Error("The built Studio index is missing its document head.");
  const index = Buffer.from(entry.replace("</head>", '<meta name="voxel-relay" content="same-origin"></head>'));
  files.set("/", index);
  files.set("/index.html", index);
  const rootAssets = new Set(["archivox.svg", "favicon.ico", "render.html"]);
  for (const item of await readdir(directory, { withFileTypes: true })) {
    if (item.isFile() && rootAssets.has(item.name)) {
      files.set("/" + item.name, await readFile(join(directory, item.name)));
    }
  }
  for (const subdir of ["assets", "licenses"]) {
    for (const item of await readdir(join(directory, subdir), {withFileTypes:true})) {
      if (item.isFile() && Object.hasOwn(types, extname(item.name))) {
        files.set("/" + subdir + "/" + item.name, await readFile(join(directory, subdir, item.name)));
      }
    }
  }
  return (req, res, path) => {
    const bytes = files.get(path);
    if (!bytes) return false;
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" }).end();
      return true;
    }
    res.writeHead(200, { "Content-Type": types[extname(path)] ?? types[".html"],
      "Content-Length": bytes.length, "Cache-Control": path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY" });
    res.end(req.method === "HEAD" ? undefined : bytes);
    return true;
  };
}

export function webOrigin(value, port) {
  const url = new URL(value ?? `http://127.0.0.1:${port}`);
  const localHttp = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash || !(url.protocol === "https:" || localHttp)) {
    throw new Error("VOXEL_PUBLIC_ORIGIN must be a single HTTPS origin, or an HTTP loopback origin for local testing.");
  }
  return url.origin;
}

if (import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  const port = Number(process.env.VOXEL_WEB_PORT ?? 4194);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid VOXEL_WEB_PORT");
  const publicOrigin = webOrigin(process.env.VOXEL_PUBLIC_ORIGIN, port);
  const serveUi = await readStudioBuild(fileURLToPath(new URL("../studio/dist/", import.meta.url)));
  const relay = createRelay({ port, publicOrigin, serveUi });
  relay.server.on("listening", () => console.log(`Archivox at ${publicOrigin}, MCP at ${publicOrigin}/mcp (listening on 127.0.0.1:${port})`));
  relay.listen();
}
