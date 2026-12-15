import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const fullCatalog = /\/apps\/relay\/(?:generated\/(?!workflow-(?:host|limits)\.json(?:$|\?)).+|catalog\/.*|catalog\.(?:json|mjs)|(?:tools|schema|image-result)\.mjs)(?:$|\?)/;
const agentHost = /\/apps\/studio\/src\/(?:agent\/router\/.*|agent\/(?:AgentConnections|LocalMcpPanel|WebOAuthPanel)\.tsx|agent\/useRelayConnection\.ts|agent(?:Relay(?:Calls|Delivery)?|(?:Workflow)?Provider|EditCandidates|Operations|ProjectOperations|Programs(?:Storage|Upload)?)\.ts)(?:$|\?)/;
const threeSource = /(?:^|\/node_modules\/)three(?:\/|$)/;
const reactSource = /\/node_modules\/(react|react-dom)\//;
const viewportOnly = /\/(?:WorkflowReplicationViewport\.tsx|WorkflowShellSection\.tsx|workflowReplicationCameraFit\.ts|workflowGuideOverlay\.ts)(?:$|\?)/;

function lazyModule(dependency: string) {
  return fullCatalog.test(dependency) || agentHost.test(dependency) || viewportOnly.test(dependency);
}

export function checkStudioStaticImports(): Plugin {
  return {
    name: "check-studio-static-imports",
    apply: "build",
    generateBundle(_options, bundle) {
      // Follow Rollup's resolved runtime imports, including re-exports, but skip lazy imports.
      const studioRoots = ["/apps/studio/src/main.tsx", "/packages/workflow-kernel/src/workflowGeometry.ts",
        "/apps/studio/src/workflowRunState.ts", "/apps/studio/src/workflowStorage.ts"];
      const modules = [...this.getModuleIds()];
      const studioOnly = (id: string) => threeSource.test(id) || id.endsWith("/headlessRender.ts");
      const closures = [
        { roots: studioRoots, forbidden: studioOnly },
        { roots: ["/apps/studio/src/headlessRender.ts"], forbidden: (id: string) => reactSource.test(id) },
      ];
      for (const { roots, forbidden } of closures) {
        const reachable = new Set(roots.map(root =>
          modules.find(id => id.endsWith(root)) ?? this.error(`Missing Studio static import root ${root}`)));
        for (const id of reachable) {
          for (const dependency of this.getModuleInfo(id)?.importedIds ?? []) {
            if (forbidden(dependency) || lazyModule(dependency)) this.error(`Unexpected Studio static import from ${id} to ${dependency}`);
            reachable.add(dependency);
          }
        }
      }
      // A shared output chunk can bring modules into an HTML entry even without a source import.
      for (const entry of Object.values(bundle)) {
        if (entry.type !== "chunk" || !entry.isEntry || !entry.facadeModuleId?.endsWith(".html")) continue;
        const forbidden = entry.name === "render" ? (id: string) => reactSource.test(id) : studioOnly;
        const chunks = new Set([entry.fileName]);
        for (const name of chunks) {
          const chunk = bundle[name];
          if (chunk?.type !== "chunk") continue;
          const unexpected = chunk.moduleIds.find(id => forbidden(id) || lazyModule(id));
          if (unexpected) this.error(`${entry.name}.html statically loads ${unexpected} in ${name}`);
          for (const dependency of chunk.imports) chunks.add(dependency);
        }
      }
    },
  };
}

export default defineConfig({
  worker: { format: "es" },
  build: {
    rollupOptions: {
      input: Object.fromEntries(["index", "render"].map(name => [name, fileURLToPath(new URL(`./${name}.html`, import.meta.url))])),
      output: {
        manualChunks(id) {
          if (/\/(agentMaterialsCatalog|genmc-java|java-1\.20\.1)\.json$/.test(id)) return "material-catalog";
        },
      },
    },
  },
  plugins: [checkStudioStaticImports()],
});
