import { useLayoutEffect, useEffect, useState } from "react";
import { WorkflowBoardPanel } from "./workflow/WorkflowBoardPanel.tsx";
import { useWorkflowHost } from "./workflow/useWorkflowHost.ts";
import type { ProjectSceneProjection } from "./projectSceneProjection.ts";
import { useProjectSession, type OpenProject } from "./project/useProjectSession.ts";
import { measureProjectCommit, type OpenMeasurement } from "./project/sessionPerformance.ts";
import { Icon } from "./StudioIcon";
import { WorkbenchFrame, WorkbenchHeader, ProjectToolbar, WorkbenchFooter, WorkbenchLoading, ProjectSessionToast } from "./WorkbenchFrame";
import { ProjectDialogs, ProjectFileInput, useProjectDialogState } from "./project/ProjectDialogs";
import { useProjectLibrary, useProjectLibraryState } from "./project/useProjectLibrary.ts";
import { useProjectFiles } from "./project/useProjectFiles.ts";
import { BuildStage } from "./editor/BuildStage.tsx";
import { useEditorState } from "./editor/useEditorState.ts";
import { preloadViewport, useViewportScene } from "./editor/viewportModel.ts";
import { AgentDrawer } from "./agent/AgentDrawer";
import { useAgentHost } from "./agent/useAgentHost";
import { useAgentMaterials } from "./agent/useAgentMaterials";

const compactLayout = "(max-width: 830px)";

export function App() {
  const libraryState = useProjectLibraryState();
  const session = useProjectSession(libraryState.updateProjectList);
  const { actions: projectActions, project, handle: sessionHandle, queueState, busy, saving, dirty, error, problem, setError, notice, setNotice } = session;
  const dialogState = useProjectDialogState(session);
  const { dialog, title, presentDialog } = dialogState;
  function dismissDialog() {
    dialogState.dismissDialog();
    files.cancelImportPreview();
  }
  const files = useProjectFiles({ session, exportOptionsOpen: dialog === "export", activate,
    presentImport: trigger => presentDialog("import", "", trigger), dismissDialog });
  const { saveExport, cancelPendingProjectExport } = files;
  const library = useProjectLibrary({ session, state: libraryState, activate, dismissDialog, clearDeletedProject: files.clearDeletedProject });
  const { switchAfterRemoval, projectActionsLocked } = library;
  const hasProject = Boolean(project);
  const [showDetails, setShowDetails] = useState(() => !matchMedia(compactLayout).matches);
  const [showAgent, setShowAgent] = useState(true);
  const [graphDetails, setGraphDetails] = useState(false);
  const [graphAgent, setGraphAgent] = useState(false);
  function requestProjects() {
    if (!project && projectActions.readBlocked().busy) return;
    dialogState.setShowArchived(false);
    presentDialog("projects");
  }

  function requestAssets() {
    if (!project) return;
    presentDialog("assets");
  }

  const materials = useAgentMaterials();
  const editor = useEditorState({ session, title, dismissDialog, saveExport,
    isKeyboardBlocked: () => Boolean(dialog || files.historyExport || workflow.workspace.coversCanvas) });
  const { query, circuit, perfToken, projectSession, toolsDisabled, editingDisabled } = editor;
  const { selected, asset: selection } = editor.selection;
  const { mode: view, layer, freeView, clip } = editor.view;
  const { placeAsset, restoreVersion, namePart } = editor.actions;
  const agent = useAgentHost({ project, handle: sessionHandle, editor, materials, projectActionsLocked,
    panels: { dialog, showDetails, setShowDetails, presentDialog, dismissDialog },
    projectEffects: { activate, saveExport, clearDeletedProject: files.clearDeletedProject,
      announceDeletion: projectActions.announceDeletion, refreshLibrary: libraryState.refreshLibrary },
  });
  const workflow = useWorkflowHost({ project, handle: sessionHandle, blocked: toolsDisabled, catalog: materials.blockCatalog,
    blockPreviews: materials.previews, acquireRead: agent.acquireConfirmedRead, readBoundBuild: agent.readBuild, setError, stage: agent.workflowStage });
  const { open: workflowOpen, split: workflowSplit, coversCanvas: workflowCoversCanvas, launcher: workflowLauncher } = workflow.workspace;
  const detailsVisible = workflowOpen ? graphDetails : showDetails;
  const agentVisible = workflowOpen ? graphAgent : showAgent;
  const candidateChanges = workflow.stage.candidateChanges;
  const viewportScene = useViewportScene(projectSession, project?.history, candidateChanges ?? circuit.preview, perfToken);

  function activate(opened: OpenProject, initial = 0, opening?: OpenMeasurement, recovered?: ProjectSceneProjection) {
    cancelPendingProjectExport();
    const handle = projectActions.activate(opened, opening, recovered);
    workflow.reset();
    setGraphDetails(false);
    setGraphAgent(false);
    agent.reset();
    editor.actions.reset(initial);
    return handle;
  }

  useEffect(() => {
    // Fetch the split module while the library and preferred project are opening.
    preloadViewport();
    void projectActions.initialize(activate);
  }, []);

  useEffect(() => {
    const layout = matchMedia(compactLayout);
    const resetPanels = () => {
      setShowDetails(!layout.matches);
      if (layout.matches) setGraphDetails(false);
    };
    layout.addEventListener("change", resetPanels);
    return () => layout.removeEventListener("change", resetPanels);
  }, []);

  function openWorkflow() {
    workflow.workspace.openBoard();
  }

  const metadata = project ? `${project.size.width} × ${project.size.height} × ${project.size.length}` : "";

  const coordinate = editor.selection.hover ?? selected;
  const layout = ["workspace", detailsVisible && "with-details", agentVisible && "with-agent",
    workflowOpen && "workflow-workspace", workflowOpen && workflowSplit && "workflow-split"].filter(Boolean).join(" ");
  const atLibrary = dialog === "projects";
  const projectActionsDisabled = toolsDisabled || !project;
  const toast = project && !dialog && <ProjectSessionToast queue={queueState} problem={problem} notice={notice} busy={Boolean(busy)}
    overWorkflow={workflowCoversCanvas} retry={() => void projectActions.retrySave(sessionHandle)} copy={() => library.saveCopy(layer)}
    discard={() => void projectActions.discardDrafts(sessionHandle,
      (opened, opening, recovered) => activate(opened, layer, opening, recovered), switchAfterRemoval)}
    dismiss={() => { setError(""); setNotice(""); }} />;

  useLayoutEffect(() => {
    if (!project || !sessionHandle?.isCurrent()) return;
    measureProjectCommit(project, queueState?.pending ?? 0, !busy && !dirty);
    agent.publishCommitted(project, sessionHandle, () =>
      projectActions.publishReadable(sessionHandle, project, workflow.board?.snapshot.read));
    workflow.publishCommitted();
  });

  const header = <WorkbenchHeader workflowLauncher={workflowLauncher} workflowOpen={workflowOpen}
    libraryActive={atLibrary} hasProject={hasProject} busy={Boolean(busy)}
    projectActionsDisabled={projectActionsDisabled} exportBusy={Boolean(files.exportJob)}
    openBuilding={workflow.workspace.openBuilding}
    openWorkflow={openWorkflow} requestProjects={requestProjects} requestAssets={requestAssets}
    quickExport={() => files.exportFile()} exportOptions={() => presentDialog("export")} />;

  return <WorkbenchFrame header={header} dialogs={<ProjectDialogs state={dialogState} library={library} libraryState={libraryState} dismissDialog={dismissDialog}
    files={files} session={session} readResizeScope={agent.readBuild} editor={{ layer, editingDisabled, selection, canPlace: Boolean(selected), placeAsset, restoreVersion, namePart, freeView }} />}>
    <ProjectFileInput input={files.input} onChange={files.readInput} />
    {!project ? <WorkbenchLoading busy={busy} error={error} hasProjects={libraryState.projects.length > 0}
      retry={() => void projectActions.initialize(activate)} requestProjects={requestProjects} /> : <>
      <div className="workspace-toolbar">
        <button type="button" className="panel-toggle" aria-controls="build-details" aria-pressed={detailsVisible}
          aria-label="详情" title={detailsVisible ? "收起详情" : "展开详情"} onClick={() => (workflowOpen ? setGraphDetails : setShowDetails)(!detailsVisible)}><Icon name="panel-left" /><span>详情</span></button>
        <ProjectToolbar title={project.title} queue={queueState} busy={busy} dirty={dirty}
          editingDisabled={editingDisabled} toolsDisabled={toolsDisabled}
          rename={() => presentDialog("rename", project.title)} requestProjects={requestProjects}
          create={() => presentDialog("new")} chooseImport={files.chooseImport}
          cancelImport={files.importJob && (() => files.importJob?.abort())}
          cancelExport={files.exportJob && (() => files.exportJob?.abort())} />
      </div>

      <BuildStage project={project} editor={editor} scene={viewportScene} layout={layout} detailsVisible={detailsVisible}
        suspended={workflowCoversCanvas} readOnlyPreview={Boolean(candidateChanges)} toast={toast}
        materials={{ catalog: materials.catalog, libraryActions: materials.libraryActions, baseReady: materials.baseReady,
          baseLoading: materials.baseLoading, viewport: { previews: materials.previews, templateDataVersion: project.document?.dataVersion,
            ready: !materials.baseLoading, settle: materials.settle } }}
        overlays={workflow.stage.overlays}
        controls={{ presentDialog, showDetails: () => setShowDetails(true) }}>
          <WorkflowBoardPanel key={projectSession} board={workflow.board} />
          <div className="agent-toggle-row">
            <button type="button" className="panel-toggle agent-toggle" aria-controls="build-agent" aria-pressed={agentVisible}
              aria-label="Agent" title={agentVisible ? "收起 Agent" : "展开 Agent"} onClick={() => (workflowOpen ? setGraphAgent : setShowAgent)(!agentVisible)}><Icon name="panel-right" /><span>Agent</span></button>
          </div>
          <AgentDrawer agent={agent} workflow={workflow.agent} visible={agentVisible} openWorkflow={openWorkflow}
            save={{ pending: queueState?.unconfirmed, failed: Boolean(queueState?.problem), saving, busy }} />
      </BuildStage>

      <WorkbenchFooter metadata={metadata} blockCount={query.blockCount} workflowCoversCanvas={workflowCoversCanvas}
        coordinate={coordinate} layer={layer} showLayer={view === "plan" || clip} />
    </>}

  </WorkbenchFrame>;
}
