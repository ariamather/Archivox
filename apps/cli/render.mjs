import { existsSync } from "node:fs";
import { access } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packRenderScene } from "@voxel/workflow-kernel/headlessScene";
import { resourceFiles } from "./resources.mjs";

const defaultDist = fileURLToPath(new URL("../studio/dist/", import.meta.url));
const origin = "https://voxel-render.invalid";

function findChromium(playwrightPath) {
  const require = createRequire(import.meta.url);
  const fromCwd = createRequire(join(process.cwd(), "package.json"));
  const candidates = playwrightPath ? [playwrightPath.startsWith(".") ? resolve(playwrightPath) : playwrightPath] : ["playwright-core", "playwright"];
  for (const candidate of candidates) {
    for (const loader of [require, fromCwd]) {
      let location;
      try { location = loader.resolve(candidate); } catch { continue; }
      return loader(location).chromium;
    }
  }
  throw new Error("Install playwright-core or playwright, or set PLAYWRIGHT_PATH to its package directory.");
}

async function launchBrowser(options) {
  const chromium = findChromium(options.playwrightPath ?? process.env.PLAYWRIGHT_PATH);
  const executablePath = options.executablePath ?? process.env.CHROME_PATH;
  const launch = { headless: true, args: ["--enable-unsafe-swiftshader"] };
  if (executablePath) return chromium.launch({ ...launch, executablePath });
  try { return await chromium.launch(launch); } catch (bundledError) {
    // Playwright locates the native Chrome channel across Windows, macOS and Linux.
    try { return await chromium.launch({ ...launch, channel: "chrome" }); } catch (chromeError) {
      const systemChromium = ["/usr/bin/chromium", "/usr/bin/chromium-browser"].find(path => existsSync(path));
      if (systemChromium) return chromium.launch({ ...launch, executablePath: systemChromium });
      throw new Error("Could not launch Chromium. Install a Playwright browser or set CHROME_PATH.", {
        cause: new AggregateError([bundledError, chromeError]),
      });
    }
  }
}

/**
 * Open the built render.html once, with optional clientJar (vanilla JAR) and mods
 * (JARs or directories of JARs, later files override earlier ones). Missing assets
 * use Studio's procedural preview. distDir defaults
 * to apps/studio/dist. playwrightPath and executablePath override PLAYWRIGHT_PATH
 * and CHROME_PATH. With neither browser path set, try bundled Chromium, then system Chrome.
 *
 * session.render({blocks: Iterable<SceneBlock>, size: {width,height,length}, dataVersion?},
 *   {views?, clipY?, width?, height?, onImage?}) returns [{name, png: Buffer}].
 * Names include .png. Views default to iso-ne, iso-se, iso-sw, iso-nw, clip_y and underside.
 * North is -Z. clipY accepts one inclusive Y ceiling or an array (default: occupied layers).
 * Images default to 768×768. With onImage({name,png}), images are delivered one by one and
 * the returned array is empty. Always await session.close() in a finally block.
 */
export async function createRenderSession(options = {}) {
  const dist = resolve(options.distDir ?? defaultDist);
  try { await access(join(dist, "render.html")); } catch (cause) {
    throw new Error(`Missing ${join(dist, "render.html")}. Run pnpm build or set distDir.`, { cause });
  }
  const archives = await resourceFiles(options.clientJar, options.mods);
  const browser = await launchBrowser(options);
  try {
    const page = await browser.newPage();
    let active;
    // Intercept this private origin inside this page. No listening port, file URLs or dev server.
    await page.route("**/*", async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      const path = url.pathname;
      try {
        if (request.method() === "POST" && active && /^\/capture\/[\w-]+\.png$/.test(path)) {
          const image = { name: basename(path), png: request.postDataBuffer() };
          if (active.onImage) await active.onImage(image);
          else active.images.push(image);
          return await route.fulfill({ status: 204 });
        }
        if (request.method() !== "GET") return await route.fulfill({ status: 405 });
        if (path === "/render.html" || /^\/assets\/[\w.-]+\.(js|wasm|css)$/.test(path)) {
          return await route.fulfill({ path: join(dist, path.slice(1)), contentType: {
            ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm",
          }[extname(path)] });
        }
        const archive = /^\/archive\/(\d+)$/.exec(path);
        if (archive && archives[archive[1]]) return await route.fulfill({ path: archives[archive[1]], contentType: "application/octet-stream" });
        if (active && path === "/scene.json") return await route.fulfill({ json: active.header });
        if (active && path === "/scene.bin") return await route.fulfill({ body: active.body, contentType: "application/octet-stream" });
        return await route.fulfill({ status: 404 });
      } catch (error) {
        if (active) active.error = error;
        await route.abort().catch(() => {});
      }
    });
    await page.goto(origin + "/render.html");
    await page.evaluate(files => window.__voxelLoadResources(files), archives.map((path, i) => ({
      url: `/archive/${i}`, name: basename(path), allowEmpty: i !== 0 || !options.clientJar,
    })));
    let queue = Promise.resolve();
    let closed = false;
    return {
      render(scene, { views, clipY, width, height, onImage } = {}) {
        if (closed) return Promise.reject(new Error("The render session is closed."));
        const job = queue.then(async () => {
          const { header, chunks } = packRenderScene(scene);
          active = { header, body: Buffer.concat(chunks), onImage, images: [] };
          try {
            await page.evaluate(opts => window.__voxelRender(opts), { views, clipY, width, height });
            return active.images;
          } catch (error) {
            throw active.error ?? error;
          } finally { active = undefined; }
        });
        queue = job.catch(() => {});
        return job;
      },
      async close() {
        closed = true;
        await queue;
        await browser.close();
      },
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

/** One scene, one browser lifetime. Accepts the session and render options documented above. */
export async function renderScene(scene, options = {}) {
  const session = await createRenderSession(options);
  try { return await session.render(scene, options); } finally { await session.close(); }
}
