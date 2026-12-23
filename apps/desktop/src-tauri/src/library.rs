use base64::{engine::general_purpose::STANDARD, Engine as _};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{ipc::Request, Manager, State, Webview};

pub(crate) mod guidance;
mod project_protocol;
mod project_snapshot;
mod project_store;
// Preserve the Cargo test selector used by the frozen cross-store driver.
// Original import names used only by the frozen v6 and crash fixtures.
mod project_sqlite;
mod workflow_records;

use project_store::commit_envelope;
pub(crate) use project_store::RecordRuntime;
pub(crate) use project_store::agent::Document as AgentDocument;
pub(crate) use project_store::agent::AgentFileEffect;

pub(crate) fn begin_agent_file_effect(app: &tauri::AppHandle, window_label: &str, event: String, kind: &str, project_mode: Option<&str>)
    -> Result<AgentFileEffect, String> {
    if window_label != "main" { return Err("Native Agent document is unavailable".into()); }
    let window = app.get_webview_window("main").ok_or("Native Agent document is unavailable")?;
    project_store::check_main(window.as_ref())?;
    AgentFileEffect::begin(app.state::<RecordRuntime>().document()?, event, kind, project_mode)
}

pub(crate) fn agent_document(app: &tauri::AppHandle) -> Result<AgentDocument, String> {
    let window = app.get_webview_window("main").ok_or("Native Agent document is unavailable")?;
    project_store::check_main(window.as_ref())?;
    Ok(AgentDocument::new(app.state::<RecordRuntime>().document()?))
}

const MAX_GENERATION: u64 = 9_007_199_254_740_991;
const MAX_WORKFLOW_PNG_BYTES: usize = 3 * 1024 * 1024;
const WORKFLOW_VIEW_LIMIT: usize = 1024;
const BAD_WORKFLOW_VIEW_REFERENCES: &str = "工作流视图引用损坏或格式不受支持。";

#[derive(Clone)]
pub(crate) struct Library {
    path: PathBuf,
}

#[derive(Clone, Copy, Deserialize, Eq, Hash, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Store {
    Projects,
    Assets,
    #[serde(rename = "agentReceipts")]
    AgentReceipts,
    #[serde(rename = "workflowRuns")]
    WorkflowRuns,
    #[serde(rename = "workflowRunGuard")]
    WorkflowRunGuard,
    #[serde(rename = "workflowReceipts")]
    WorkflowReceipts,
    #[serde(rename = "workflowArchives")]
    WorkflowArchives,
    #[serde(rename = "workflowViews")]
    WorkflowViews,
    #[serde(rename = "projectCommitReceipts")]
    ProjectCommitReceipts,
    #[serde(rename = "projectPayloads")]
    ProjectPayloads,
}

impl Store {
    fn workflow_record_name(self) -> Option<&'static str> {
        match self {
            Self::WorkflowRuns => Some("workflowRuns"),
            Self::WorkflowReceipts => Some("workflowReceipts"),
            Self::WorkflowArchives => Some("workflowArchives"),
            _ => None,
        }
    }
}

#[derive(Deserialize, Eq, Hash, PartialEq)]
pub(crate) struct Key {
    store: Store,
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkflowViewSave {
    id: String,
    project_id: String,
    image: Value,
    generation: u64,
    run_version: u64,
}

impl Library {
    pub(crate) fn open_app_data(data: &Path) -> rusqlite::Result<Self> {
        Self::open(data.join("archivox-2-projects.sqlite3"))
    }

    fn open(path: PathBuf) -> rusqlite::Result<Self> {
        let library = Self { path };
        let mut connection = library.connection()?;
        connection.pragma_update(None, "journal_mode", "WAL")?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute_batch(
            "CREATE TABLE IF NOT EXISTS project_heads (
                id TEXT PRIMARY KEY NOT NULL,
                payload TEXT NOT NULL CHECK (json_valid(payload))
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS agent_receipts (
                project_id TEXT NOT NULL,
                window_session_id TEXT NOT NULL,
                operation_id TEXT NOT NULL,
                payload TEXT NOT NULL CHECK (json_valid(payload)),
                PRIMARY KEY (project_id, window_session_id, operation_id)
            ) WITHOUT ROWID;
            CREATE TRIGGER IF NOT EXISTS delete_project_agent_receipts
                AFTER DELETE ON project_heads
                BEGIN
                    DELETE FROM agent_receipts WHERE project_id = OLD.id;
                END;
            CREATE TABLE IF NOT EXISTS workflow_records (
                store TEXT NOT NULL CHECK (store IN ('workflowRuns', 'workflowReceipts', 'workflowArchives')),
                id TEXT NOT NULL,
                project_id TEXT NOT NULL,
                run_version INTEGER NOT NULL CHECK (run_version BETWEEN 1 AND 9007199254740991),
                payload TEXT NOT NULL CHECK (json_valid(payload)),
                PRIMARY KEY (store, id)
            ) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS workflow_records_by_project ON workflow_records(project_id);
            CREATE TRIGGER IF NOT EXISTS delete_project_workflow_records
                AFTER DELETE ON project_heads
                BEGIN
                    DELETE FROM workflow_records WHERE project_id = OLD.id;
                END;
            CREATE TABLE IF NOT EXISTS workflow_views (
                id TEXT NOT NULL PRIMARY KEY,
                project_id TEXT NOT NULL,
                png BLOB NOT NULL CHECK (length(png) BETWEEN 8 AND 3145728)
            ) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS workflow_views_by_project ON workflow_views(project_id);
            CREATE TRIGGER IF NOT EXISTS delete_project_workflow_views
                AFTER DELETE ON project_heads
                BEGIN
                    DELETE FROM workflow_views WHERE project_id = OLD.id;
                END;",
        )?;
        guidance::open_schema(&transaction)?;
        project_sqlite::open_schema(&transaction)?;
        transaction.commit()?;
        Ok(library)
    }

    fn connection(&self) -> rusqlite::Result<Connection> {
        let connection = Connection::open(&self.path)?;
        connection.busy_timeout(Duration::from_secs(5))?;
        connection.pragma_update(None, "synchronous", "FULL")?;
        Ok(connection)
    }

    fn get(&self, keys: Vec<Key>) -> Result<Vec<Option<Value>>, String> {
        let mut connection = self.connection().map_err(database_error)?;
        let transaction = connection.transaction().map_err(database_error)?;
        keys.into_iter()
            .map(|key| {
                validate_key(&key)?;
                read_value(&transaction, key.store, &key.id)
            })
            .collect()
    }

    fn list(&self, store: Store, project_id: Option<&str>) -> Result<Vec<Value>, String> {
        if store == Store::AgentReceipts {
            return Err("请按操作标识读取换材回执。".into());
        }
        if store == Store::ProjectCommitReceipts {
            return Err("请按标识读取工程提交回执。".into());
        }
        if store == Store::ProjectPayloads {
            return Err("请按标识读取工程附件。".into());
        }
        if store.workflow_record_name().is_some() || store == Store::WorkflowViews {
            return Err("请按标识读取工作流记录。".into());
        }
        if let Some(id) = project_id {
            validate_id(id)?;
            if store != Store::Assets {
                return Err("只有建筑素材支持按工程筛选。".into());
            }
        }
        let mut connection = self.connection().map_err(database_error)?;
        let transaction = connection.transaction().map_err(database_error)?;
        match (store, project_id) {
            (Store::Assets, Some(owner)) => match project_sqlite::read_head(&transaction, owner)? {
                Some(head) => project_sqlite::read_assets(&transaction, &head, owner),
                None => Ok(Vec::new()),
            },
            (Store::Assets, None) => Err("请按工程读取建筑素材。".into()),
            (Store::Projects, None) => list_projects(&transaction),
            _ => Err("不支持列出此类本机工程库记录。".into()),
        }
    }

    fn save_workflow_view(&self, request: WorkflowViewSave) -> Result<bool, String> {
        let WorkflowViewSave { id, project_id, image, generation, run_version } = request;
        let [owner, ..] = workflow_view_key(&id)?;
        if owner != project_id || !(1..=MAX_GENERATION).contains(&generation)
            || !(1..=MAX_GENERATION).contains(&run_version)
        {
            return Err("工作流视图必须与对应的工程和运行版本一同写入。".into());
        }

        let mut connection = self.connection().map_err(database_error)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate).map_err(database_error)?;
        let active: Option<String> = transaction.query_row(
            "SELECT runs.payload FROM workflow_records AS runs
             WHERE runs.store = 'workflowRuns' AND runs.id = ?1 AND runs.run_version = ?2
                 AND EXISTS (SELECT 1 FROM project_heads
                     WHERE id = ?1 AND json_extract(payload, '$.generation') = ?3)
                 AND NOT EXISTS (SELECT 1 FROM workflow_views WHERE id = ?4)",
            params![project_id, run_version as i64, generation as i64, id], |row| row.get(0),
        ).optional().map_err(database_error)?;
        let Some(active) = active else { return Ok(false) };
        let row = decode_value(&active)?;
        if row["run"]["schemaVersion"].as_f64() != Some(2.0) {
            return Err(BAD_WORKFLOW_VIEW_REFERENCES.into());
        }
        if !workflow_view_keys(&row)?.contains(&id) {
            return Err("工作流视图不属于当前候选。".into());
        }
        // The web cache uses this encoded PNG header and requires canonical base64.
        if !image["data"].as_str().is_some_and(|data| data.starts_with("iVBORw0KGgo")) {
            return Err("工作流视图必须为有效的 PNG。".into());
        }
        let png = workflow_png(&image)?;
        transaction.execute(
            "INSERT INTO workflow_views (id, project_id, png) VALUES (?1, ?2, ?3)",
            params![id, project_id, png],
        ).map_err(database_error)?;
        transaction.commit().map_err(database_error)?;
        Ok(true)
    }

}

fn write_domain_row(connection: &Connection, key: &Key, value: &Value) -> Result<(), String> {
    if key.store == Store::AgentReceipts {
        let [project, session, operation] = receipt_key(&key.id)?;
        connection.execute(
            "INSERT INTO agent_receipts (project_id, window_session_id, operation_id, payload)
             VALUES (?1, ?2, ?3, ?4)",
            params![project, session, operation, value.to_string()],
        ).map_err(database_error)?;
        return Ok(());
    }
    let query = if key.store == Store::WorkflowRuns {
        let keys = workflow_view_keys(value)?;
        let retained = serde_json::to_string(&keys).map_err(|error| error.to_string())?;
        connection.execute(
            "DELETE FROM workflow_views WHERE project_id = ?1 AND id NOT IN (SELECT value FROM json_each(?2))",
            params![key.id, retained],
        ).map_err(database_error)?;
        "INSERT INTO workflow_records (store, id, project_id, run_version, payload) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (store, id) DO UPDATE SET run_version = excluded.run_version, payload = excluded.payload"
    } else {
        "INSERT INTO workflow_records (store, id, project_id, run_version, payload) VALUES (?1, ?2, ?3, ?4, ?5)"
    };
    let store = key.store.workflow_record_name().ok_or(workflow_records::INVALID_STORE)?;
    connection.execute(query, params![
        store, key.id, value["run"]["projectId"].as_str(),
        value["run"]["runVersion"].as_i64(), value.to_string(),
    ]).map_err(database_error)?;
    Ok(())
}

fn validate_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 512 {
        return Err("本机工程库记录的标识无效。".into());
    }
    Ok(())
}

fn receipt_key(id: &str) -> Result<[String; 3], String> {
    let invalid = || "换材回执标识无效。".to_string();
    if id.len() > 8192 {
        return Err(invalid());
    }
    let parts: [String; 3] = serde_json::from_str(id).map_err(|_| invalid())?;
    if parts.iter().any(|part| part.is_empty() || part.len() > 768) {
        return Err(invalid());
    }
    Ok(parts)
}

fn workflow_receipt_key(id: &str) -> Result<[String; 2], String> {
    let invalid = || "工作流回执标识无效。".to_string();
    if id.len() > 6200 {
        return Err(invalid());
    }
    let parts: [String; 2] = serde_json::from_str(id).map_err(|_| invalid())?;
    for part in &parts {
        validate_id(part)?;
    }
    Ok(parts)
}

fn workflow_view_key(id: &str) -> Result<[String; 4], String> {
    let invalid = || "工作流视图标识无效。".to_string();
    if id.len() > 8192 {
        return Err(invalid());
    }
    let parts: [String; 4] = serde_json::from_str(id).map_err(|_| invalid())?;
    for part in &parts {
        validate_id(part)?;
    }
    if serde_json::to_string(&parts).ok().as_deref() != Some(id) {
        return Err(invalid());
    }
    Ok(parts)
}

fn workflow_view_id(value: &Value) -> Result<&str, &'static str> {
    value.as_str().filter(|id| validate_id(id).is_ok()).ok_or(BAD_WORKFLOW_VIEW_REFERENCES)
}

pub(crate) fn is_workflow_instance(id: &str) -> bool {
    match id.as_bytes() {
        [b'a'..=b'z', suffix @ ..] if suffix.len() < 64 => {
            suffix.iter().all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-'))
        }
        _ => false,
    }
}

fn workflow_view_status<'a>(nodes: &'a serde_json::Map<String, Value>, instance: &str) -> Result<&'a str, &'static str> {
    match nodes.get(instance).and_then(|node| node["status"].as_str()) {
        Some(status @ ("ready" | "running" | "awaiting_review" | "succeeded" | "stale" | "failed" | "disabled")) => Ok(status),
        _ => Err(BAD_WORKFLOW_VIEW_REFERENCES),
    }
}

fn workflow_view_generation(value: &Value) -> Option<u64> {
    value.as_f64().filter(|generation| generation.fract() == 0.0 && (0.0..=MAX_GENERATION as f64).contains(generation))
        .map(|generation| generation as u64)
}

fn explicit_view_members<'a>(run: &'a Value, nodes: &serde_json::Map<String, Value>) -> Result<HashSet<&'a str>, &'static str> {
    let invalid = BAD_WORKFLOW_VIEW_REFERENCES;
    let instances = run["graph"]["instances"].as_array().ok_or(invalid)?;
    let mut members = HashSet::new();
    for instance in instances {
        let id = instance["id"].as_str().filter(|id| is_workflow_instance(id)).ok_or(invalid)?;
        if !members.insert(id) {
            return Err(invalid);
        }
        workflow_view_status(nodes, id)?;
    }
    if members.len() != nodes.len() {
        return Err(invalid);
    }
    Ok(members)
}

fn workflow_view_keys(row: &Value) -> Result<HashSet<String>, &'static str> {
    let invalid = BAD_WORKFLOW_VIEW_REFERENCES;
    let run = &row["run"];
    let project = workflow_view_id(&run["projectId"])?;
    let run_id = workflow_view_id(&run["runId"])?;
    if row["id"] != project || run["schemaVersion"].as_f64() != Some(2.0)
        || row.get("archived").is_some_and(|value| !value.is_boolean())
    {
        return Err(invalid);
    }
    let execution = row.get("execution");
    if execution.is_some_and(|value| !value.is_object()) {
        return Err(invalid);
    }
    let accepted = execution.and_then(|value| value.get("accepted"))
        .map(|value| value.as_object().ok_or(invalid)).transpose()?;
    let mut keys = HashSet::new();
    let artifacts = run["artifacts"].as_object().ok_or(invalid)?;
    let nodes = run["nodes"].as_object().ok_or(invalid)?;
    let members = explicit_view_members(run, nodes)?;
    let mut candidates = HashMap::new();
    for (producer, artifact) in artifacts {
        // A damaged envelope cannot authorize collection of this project's stored views.
        let mut payloads = ["candidate", "report", "plan", "palette", "macro", "interior", "base", "reference"]
            .into_iter().filter_map(|key| artifact.get(key));
        let belongs = members.contains(producer.as_str());
        if !payloads.next().is_some_and(Value::is_object) || payloads.next().is_some()
            || !belongs || artifact.get("nodeId").is_some_and(|id| id != producer.as_str())
        {
            return Err(invalid);
        }
        if let Some(candidate) = artifact.get("candidate") {
            let id = workflow_view_id(&candidate["candidateId"])?;
            let generation = workflow_view_generation(&candidate["baseGeneration"]).ok_or(invalid)?;
            let status = workflow_view_status(nodes, producer)?;
            if candidate.get("projectId").is_some_and(|id| id != project)
                || candidate.get("nodeId").is_some_and(|id| id != producer.as_str())
                || candidates.insert(id, (producer, generation, status)).is_some()
            {
                return Err(invalid);
            }
        }
    }
    if let Some(accepted) = accepted {
        for (gate, approval) in accepted {
            if !approval.is_object() || !artifacts.get(gate).is_some_and(|artifact| artifact["report"].is_object()) {
                return Err(invalid);
            }
        }
    }
    for (gate, artifact) in artifacts {
        let Some(report) = artifact.get("report") else { continue };
        let candidate_id = workflow_view_id(&report["candidateId"])?;
        if report.get("nodeId").is_some_and(|id| id != gate.as_str()) {
            return Err(invalid);
        }
        let status = workflow_view_status(nodes, gate)?;
        // A stale report can outlive its candidate during a rebuild or rollback.
        if !matches!(status, "awaiting_review" | "succeeded") {
            continue;
        }
        let (producer, base_generation, producer_status) = candidates.get(candidate_id).ok_or(invalid)?;
        if producer == &gate {
            return Err(invalid);
        }
        if *producer_status != "succeeded" {
            continue;
        }
        if status == "succeeded" {
            let approval = accepted.and_then(|accepted| accepted.get(gate)).ok_or(invalid)?;
            if approval["verdict"] != "pass" || approval["candidateId"] != candidate_id
                || workflow_view_generation(&approval["generation"]) != Some(base_generation + 1)
            {
                return Err(invalid);
            }
        }
        for view in report["views"].as_array().ok_or(invalid)?.iter().take(WORKFLOW_VIEW_LIMIT) {
            let view_id = workflow_view_id(&view["viewId"])?;
            if row["archived"] != true {
                keys.insert(serde_json::json!([project, run_id, candidate_id, view_id]).to_string());
            }
        }
    }
    Ok(keys)
}

fn workflow_png(image: &Value) -> Result<Vec<u8>, String> {
    let invalid = || "工作流视图必须为有效的 PNG。".to_string();
    let data = image["data"].as_str().ok_or_else(invalid)?;
    if image["mimeType"] != "image/png" || data.len() > MAX_WORKFLOW_PNG_BYTES / 3 * 4 {
        return Err(invalid());
    }
    let png = STANDARD.decode(data).map_err(|_| invalid())?;
    if !png.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(invalid());
    }
    Ok(png)
}

fn validate_key(key: &Key) -> Result<(), String> {
    match key.store {
        Store::AgentReceipts => receipt_key(&key.id).map(|_| ()),
        Store::WorkflowReceipts => workflow_receipt_key(&key.id).map(|_| ()),
        Store::WorkflowViews => workflow_view_key(&key.id).map(|_| ()),
        Store::ProjectCommitReceipts => project_sqlite::validate_receipt_key(&key.id),
        _ => validate_id(&key.id),
    }
}

fn read_value(connection: &Connection, store: Store, id: &str) -> Result<Option<Value>, String> {
    if store == Store::Projects {
        return project_sqlite::read_head(connection, id);
    }
    if store == Store::ProjectCommitReceipts {
        return project_sqlite::read_receipt(connection, id);
    }
    if store == Store::ProjectPayloads {
        return project_sqlite::read_payload_row(connection, id);
    }
    if store == Store::WorkflowViews {
        let stored: Option<(String, Vec<u8>)> = connection.query_row(
            "SELECT project_id, png FROM workflow_views WHERE id = ?1", [id], |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional().map_err(database_error)?;
        return Ok(stored.map(|(project, png)| serde_json::json!({
            "id": id, "projectId": project, "image": { "mimeType": "image/png", "data": STANDARD.encode(png) },
        })));
    }
    if store == Store::AgentReceipts {
        let [project, session, operation] = receipt_key(id)?;
        let stored: Option<String> = connection
            .query_row(
                "SELECT payload FROM agent_receipts
                    WHERE project_id = ?1 AND window_session_id = ?2 AND operation_id = ?3",
                params![project, session, operation],
                |row| row.get(0),
            )
            .optional()
            .map_err(database_error)?;
        return stored.as_deref().map(decode_value).transpose();
    }
    if store == Store::Assets {
        return Err("请按工程读取建筑素材。".into());
    }
    workflow_records::read(connection, store, id)
}

fn list_projects(connection: &Connection) -> Result<Vec<Value>, String> {
    let mut statement = connection.prepare("SELECT payload FROM project_heads ORDER BY id").map_err(database_error)?;
    let rows = statement.query_map([], |row| row.get::<_, String>(0)).map_err(database_error)?;
    rows.map(|row| {
        let value = decode_value(&row.map_err(database_error)?)?;
        let mut summary = value["summary"].as_object().cloned().ok_or("本机工程库记录格式损坏。")?;
        summary.insert("id".into(), value["id"].clone());
        summary.insert("generation".into(), value["generation"].clone());
        Ok(Value::Object(summary))
    }).collect()
}

fn decode_value(json: &str) -> Result<Value, String> {
    project_protocol::parse_json(json).ok_or_else(|| "本机工程库记录格式损坏。".into())
}

fn database_error(error: rusqlite::Error) -> String {
    format!("无法访问本机工程库。{error}")
}

fn read_nonnegative_integer(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<u64> {
    let value: i64 = row.get(index)?;
    u64::try_from(value).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(index, value))
}

#[tauri::command]
pub(crate) async fn library_get(
    webview: Webview,
) -> Result<Value, String> {
    project_store::check_main(&webview)?;
    Err("Project reads require the v3 record route".into())
}

#[tauri::command]
pub(crate) async fn library_list(
    webview: Webview,
) -> Result<Vec<Value>, String> {
    project_store::check_main(&webview)?;
    Err("Project lists require the v3 record route".into())
}

#[tauri::command]
pub(crate) async fn library_save_workflow_view(
    webview: Webview,
) -> Result<bool, String> {
    project_store::check_main(&webview)?;
    Err("Workflow view writes require the v3 record route".into())
}

#[tauri::command(rename = "library_guidance")]
pub(crate) async fn deny_legacy_guidance(webview: Webview) -> Result<Value, String> {
    project_store::check_main(&webview)?;
    Err("Workflow guidance requires the v3 record route".into())
}

#[tauri::command]
pub(crate) async fn library_commit(
    records: State<'_, RecordRuntime>,
    webview: Webview,
    request: Request<'_>,
) -> Result<Value, String> {
    project_store::check_main(&webview)?;
    let body = commit_envelope(request.body())?;
    let document = records.document()?;
    super::blocking(move || document.commit(body)).await
}

#[tauri::command]
pub(crate) async fn library_records(
    records: State<'_, RecordRuntime>,
    streams: State<'_, super::project_stream::ProjectStreams>,
    startup: State<'_, super::files::StartupResources>,
    webview: Webview,
    request: Request<'_>,
) -> Result<Value, String> {
    project_store::check_main(&webview)?;
    let request = project_store::records_envelope(request.body())?;
    let document = records.document()?;
    if request["op"].as_str() == Some("desktopAgentRelay") {
        let url = webview.url().map_err(|_| "Native Agent document is unavailable")?;
        let origin = if url.scheme() == "tauri" { "tauri://localhost".to_owned() } else { url.origin().ascii_serialization() };
        return super::relay::studio_agent(AgentDocument::new(document), &origin, request).await;
    }
    if request["op"] == "desktopResources" && matches!(request["resources"]["action"].as_str(), Some("pick" | "startup")) {
        let action = request["resources"]["action"].as_str().ok_or("Invalid resource action")?;
        if request != serde_json::json!({"version":3,"op":"desktopResources","resources":{"action":action}}) {
            return Err("Invalid resource selection request".into());
        }
        let startup_files = if action == "startup" {
            let mut paths = Vec::new();
            while let Some(path) = startup.take()? { paths.push(path); }
            Some(paths)
        } else { None };
        return super::blocking(move || {
            let paths = match startup_files {
                Some(paths) => paths,
                None => super::files::pick_resource_archives(&webview.window())?,
            };
            project_store::check_main(&webview)?;
            let files = paths.iter().map(|path| super::files::read_resource_archive(path)).collect::<Result<Vec<_>, _>>()?;
            document.with_records(|route| project_store::resources::import_selected(route, files))
        }).await;
    }
    if request["op"] == "captureImport" {
        let streams = streams.inner().clone();
        return super::blocking(move || document.capture_import(&streams, request)).await;
    }
    super::blocking(move || document.records(request)).await
}

