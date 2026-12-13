import assert from "node:assert/strict";
import test from "node:test";
import { compileWorkflowGraph, isWorkflowGraphEdge, isWorkflowInstance, readWorkflowGraph, workflowEdgeKey, workflowGraphMembers,
  type WorkflowGraph, type WorkflowGraphEdge, type WorkflowPortType } from "../src/workflowGraph.ts";
import type { NodeConfigMap, NodeInstance, WorkflowTypeId } from "../src/workflowModules/types.ts";

const node = <K extends WorkflowTypeId>(id: string, typeId: K, config: NodeConfigMap[K]): NodeInstance<K> => ({ id, typeId, config });
const edge = (from: string, to: string, type: WorkflowPortType): WorkflowGraphEdge => ({ from, to, type });
const layout = node("plan.plot", "layout", { scope: "exterior", guides: "plot" });
const makeBuild = (id: string, guideSelector = ["plot"]) => node(id, "build", { phase: "whole", materials: "catalog", guideSelector });
const makeReview = (id: string, lock: "shell" | "none" = "none") => node(id, "review", { lock, shellDiff: "off", inspection: {} });
const build = makeBuild("build.whole");
const review = makeReview("review.finish");
const guides = edge(layout.id, build.id, "MACRO_GUIDES");
const candidate = edge(build.id, review.id, "CANDIDATE_SCENE");
const repair = edge(review.id, build.id, "INSPECTION_REPORT");
const whole = { instances: [review, build, layout], edges: [repair, candidate, guides] } as const satisfies WorkflowGraph;

test("compiles explicit instances from module ports and schedules only data dependencies", () => {
  const graph = readWorkflowGraph(whole);
  const compiled = compileWorkflowGraph(graph);
  assert.deepEqual(workflowGraphMembers(graph), [review.id, build.id, layout.id]);
  assert.deepEqual(compiled.order, [layout.id, build.id, review.id]);
  assert.deepEqual(compiled.inputs[build.id], { MACRO_GUIDES: layout.id });
  assert.deepEqual(compiled.inputs[review.id], { CANDIDATE_SCENE: build.id });
  assert.deepEqual(compiled.downstream[layout.id], [build.id, review.id]);
  assert.deepEqual(compiled.downstream[review.id], []);
  assert.deepEqual(compiled, compileWorkflowGraph({ ...whole, edges: [...whole.edges].reverse() }));
  assert.ok(isWorkflowGraphEdge(repair, graph));
  assert.ok(!isWorkflowGraphEdge(edge(build.id, layout.id, "MACRO_GUIDES"), graph));
  assert.ok(Object.isFrozen(graph.instances?.[1].config));
  assert.ok(Object.isFrozen((graph.instances?.[1].config as NodeConfigMap["build"]).guideSelector));
});

test("keeps semantic IDs collision-safe in indexes and edge keys", () => {
  const first = node("prototype", "brief", {});
  const second = node("constructor", "palette", {});
  const compiled = compileWorkflowGraph({ instances: [second, first], edges: [edge(first.id, second.id, "SEMANTIC_PLAN")] });
  assert.ok(isWorkflowInstance("constructor"));
  assert.ok(!isWorkflowInstance("N4"));
  assert.equal(compiled.inputs[first.id], undefined);
  assert.equal(compiled.inputs[second.id]?.SEMANTIC_PLAN, first.id);
  assert.deepEqual(compiled.downstream[first.id], [second.id]);
  assert.deepEqual(compiled.downstream[second.id], []);
  assert.equal(compileWorkflowGraph({ instances: [first], edges: [] }).inputs.constructor, undefined);
  assert.notEqual(workflowEdgeKey(edge("a-b", "c", "SHELL_LOCK")), workflowEdgeKey(edge("a", "b-c", "SHELL_LOCK")));
});

test("rejects malformed explicit membership, configs and incompatible edges", () => {
  for (const id of ["N4", "__proto__", "invalid:id", "invalid\n", "a".repeat(65)]) {
    assert.throws(() => readWorkflowGraph({ instances: [node(id, "brief", {})], edges: [] }), /instances\[0\]\.id/);
  }
  assert.throws(() => readWorkflowGraph({ instances: [layout, layout], edges: [] }), /duplicate workflow instance ID/);
  assert.throws(() => readWorkflowGraph({ instances: [{ id: "x", typeId: "constructor", config: {} }], edges: [] }), /unknown workflow module/);
  assert.throws(() => readWorkflowGraph({ ...whole, nodes: ["N4"] }), /unknown field/);
  assert.throws(() => readWorkflowGraph({ instances: [{ ...build, config: { ...build.config, typo: true } }], edges: [] }), /unknown field/);
  assert.throws(() => readWorkflowGraph({ ...whole, edges: [edge("absent", build.id, "MACRO_GUIDES")] }), /both endpoints/);
  assert.throws(() => readWorkflowGraph({ ...whole, edges: [edge(layout.id, review.id, "MACRO_GUIDES")] }), /incompatible/);
  assert.throws(() => readWorkflowGraph({ ...whole, edges: [...whole.edges, guides] }), /duplicate workflow connection/);
  assert.throws(() => readWorkflowGraph({ instances: Array.from({ length: 257 }, (_, index) => node(`brief.${index}`, "brief", {})), edges: [] }), /0–256/);
});

test("requires module-declared inputs and exactly one candidate review per build", () => {
  assert.deepEqual(compileWorkflowGraph({ instances: [build, review], edges: [candidate] }).order, [build.id, review.id]);
  const paletteBuild = node(build.id, "build", { phase: "whole", materials: "roles" });
  assert.throws(() => readWorkflowGraph({ ...whole, instances: [layout, paletteBuild, review] }), /build\.whole\.ROLE_PALETTE.*required/);
  assert.throws(() => readWorkflowGraph({ ...whole, edges: [guides] }), /review\.finish\.CANDIDATE_SCENE.*required/);
  assert.throws(() => readWorkflowGraph({ instances: [layout, build], edges: [guides] }), /build\.whole.*requires a review/);
  const anotherReview = makeReview("review.more");
  assert.throws(() => readWorkflowGraph({ instances: [...whole.instances, anotherReview],
    edges: [...whole.edges, edge(build.id, anotherReview.id, "CANDIDATE_SCENE")] }), /unique review/);
  const anotherBuild = makeBuild("build.more");
  assert.throws(() => readWorkflowGraph({ instances: [...whole.instances, anotherBuild],
    edges: [...whole.edges, edge(anotherBuild.id, review.id, "CANDIDATE_SCENE")] }), /requires a unique producer/);
});

test("all six phase and material combinations compile without guides and require only their wired inputs", () => {
  const imported = node("baseline", "base", { source: "imported_shell" });
  const palette = node("materials", "palette", {});
  const finish = makeReview("verify");
  for (const phase of ["whole", "exterior", "interior"] as const) {
    for (const materials of ["catalog", "roles"] as const) {
      const construction = node(`make.${phase}.${materials}`, "build", { phase, materials });
      const instances: NodeInstance[] = [construction, finish];
      const edges = [edge(construction.id, finish.id, "CANDIDATE_SCENE"), edge(finish.id, construction.id, "INSPECTION_REPORT")];
      const expectedInputs: Partial<Record<WorkflowPortType, string>> = {};
      if (phase === "interior") {
        instances.unshift(imported);
        edges.push(edge(imported.id, construction.id, "SHELL_LOCK"));
        expectedInputs.SHELL_LOCK = imported.id;
      }
      if (materials === "roles") {
        instances.unshift(palette);
        edges.push(edge(palette.id, construction.id, "ROLE_PALETTE"));
        expectedInputs.ROLE_PALETTE = palette.id;
      }
      const graph = { instances, edges };
      const compiled = compileWorkflowGraph(graph);
      assert.deepEqual(compiled.order, instances.map(({ id }) => id));
      assert.deepEqual(compiled.inputs[construction.id] ?? {}, expectedInputs);
      assert.deepEqual(compiled.reviewFeedback[finish.id], { build: construction.id });
      for (const required of Object.keys(expectedInputs)) {
        const disconnected = edges.filter(edge => edge.type !== required);
        assert.throws(() => readWorkflowGraph({ instances, edges: disconnected }), new RegExp(`${required}.*required input`));
      }
      if (materials === "catalog") {
        assert.throws(() => readWorkflowGraph({ instances: [palette, ...instances], edges: [...edges, edge(palette.id, construction.id, "ROLE_PALETTE")] }), /incompatible/);
      }
    }
  }
});

test("optional inputs still enforce compatible ports and a unique producer", () => {
  const imported = node("base.first", "base", { source: "imported_shell" });
  const anotherBase = node("base.second", "base", imported.config);
  const interior = node("make.inside", "build", { phase: "interior", materials: "catalog" });
  const root = [edge(interior.id, review.id, "CANDIDATE_SCENE"), edge(imported.id, interior.id, "SHELL_LOCK")];
  assert.throws(() => compileWorkflowGraph({ instances: [imported, anotherBase, interior, review],
    edges: [...root, edge(anotherBase.id, interior.id, "SHELL_LOCK")] }), /SHELL_LOCK requires a unique producer/);
  assert.throws(() => compileWorkflowGraph({ instances: [imported, interior, review],
    edges: [root[0], edge(review.id, interior.id, "SHELL_LOCK")] }), /incompatible output and input ports/);
  const anotherLayout = node("plan.other", "layout", layout.config);
  assert.throws(() => readWorkflowGraph({ instances: [...whole.instances, anotherLayout],
    edges: [...whole.edges, edge(anotherLayout.id, build.id, "MACRO_GUIDES")] }), /MACRO_GUIDES requires a unique producer/);
  const palettes = [node("palette.one", "palette", {}), node("palette.two", "palette", {})];
  const roleBuild = node(build.id, "build", { phase: "whole", materials: "roles" });
  assert.throws(() => compileWorkflowGraph({ instances: [roleBuild, review, ...palettes],
    edges: [candidate, ...palettes.map(palette => edge(palette.id, roleBuild.id, "ROLE_PALETTE"))] }), /ROLE_PALETTE requires a unique producer/);
  const style = node("photo.style", "reference", { mode: "style" });
  const otherStyle = node("photo.other", "reference", { mode: "style" });
  const strict = node("photo.strict", "reference", { mode: "strict" });
  assert.throws(() => compileWorkflowGraph({ instances: [build, review, strict],
    edges: [candidate, edge(strict.id, build.id, "STYLE_REFERENCE")] }), /incompatible/);
  assert.throws(() => compileWorkflowGraph({ instances: [build, review, style, otherStyle],
    edges: [candidate, edge(style.id, build.id, "STYLE_REFERENCE"), edge(otherStyle.id, build.id, "STYLE_REFERENCE")] }), /STYLE_REFERENCE requires a unique producer/);
});

test("requires paired reviews before subsequent builds and orders guide writers through data edges", () => {
  const shell = makeReview(review.id, "shell");
  const next = makeBuild("build.next");
  const done = makeReview("review.done");
  const instances = [layout, build, shell, next, done];
  const edges = [...whole.edges, edge(layout.id, next.id, "MACRO_GUIDES"), edge(next.id, done.id, "CANDIDATE_SCENE")];
  assert.throws(() => readWorkflowGraph({ instances, edges }), /shared guides in sequence through review/);
  const disjoint = makeBuild(next.id, ["roof"]);
  assert.throws(() => readWorkflowGraph({ instances: [layout, build, shell, disjoint, done], edges }), /shared scene in sequence/);
  const locked = edge(shell.id, next.id, "SHELL_LOCK");
  assert.deepEqual(compileWorkflowGraph({ instances, edges: [...edges, locked] }).order, instances.map(instance => instance.id));
  assert.throws(() => readWorkflowGraph({ ...whole, instances: [layout, build, shell],
    edges: [...whole.edges, edge(shell.id, build.id, "SHELL_LOCK")] }), /acyclic/);
  const parallelLayout = node("plan.parallel", "layout", layout.config);
  assert.throws(() => readWorkflowGraph({ instances: [layout, parallelLayout], edges: [] }), /shared scene domain \(guides\) in sequence/);
  assert.throws(() => readWorkflowGraph({ instances, edges: [...edges.filter(item => item !== repair), locked,
    edge(shell.id, next.id, "INSPECTION_REPORT")] }), /feedback must target the paired build/);
});

test("allows layout repair along the paired build's upstream path", () => {
  const authored = node(layout.id, "layout", { scope: "exterior", guides: "authored" });
  const instances = [authored, build, review];
  const layoutRepair = edge(review.id, authored.id, "INSPECTION_REPORT");
  assert.deepEqual(compileWorkflowGraph({ instances, edges: [layoutRepair, ...whole.edges] }).order, instances.map(instance => instance.id));
  const other = node("plan.other", "layout", authored.config);
  assert.throws(() => readWorkflowGraph({ instances: [...instances, other],
    edges: [...whole.edges, edge(review.id, other.id, "INSPECTION_REPORT")] }), /layout upstream/);
});

test("supports imported and accepted shells as explicit inputs to an interior phase", () => {
  const base = node("base.shell", "base", { source: "imported_shell" });
  const accepted = makeReview("review.shell", "shell");
  const interior = node("build.interior", "build", { phase: "interior", materials: "catalog" });
  const finish = makeReview("review.interior");
  for (const [source, basis] of [[base, "imported"], [accepted, "shell"]] as const) {
    const rooms = node("plan.rooms", "layout", { scope: "interior", guides: "authored", basis });
    const startsWithShellBuild = basis === "shell";
    const instances = [...(startsWithShellBuild ? [layout, build] : []), source, rooms, interior, finish];
    const shellToBuild = edge(source.id, interior.id, "SHELL_LOCK");
    const edges = [...(startsWithShellBuild ? [guides, edge(build.id, accepted.id, "CANDIDATE_SCENE")] : []),
      edge(source.id, rooms.id, "SHELL_LOCK"), shellToBuild,
      edge(rooms.id, interior.id, "INTERIOR_GUIDES"), edge(interior.id, finish.id, "CANDIDATE_SCENE")];
    const compiled = compileWorkflowGraph({ instances, edges });
    assert.deepEqual(compiled.order, instances.map(instance => instance.id));
    assert.deepEqual(compiled.inputs[interior.id], { INTERIOR_GUIDES: rooms.id, SHELL_LOCK: source.id });
    assert.throws(() => compileWorkflowGraph({ instances, edges: edges.filter(item => item !== shellToBuild) }), /build\.interior\.SHELL_LOCK.*required/);
  }
});
