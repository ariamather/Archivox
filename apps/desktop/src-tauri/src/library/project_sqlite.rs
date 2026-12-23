use super::{project_store::maintenance::gc, workflow_records};
use super::project_protocol::{self as protocol, REFS};
use super::{
    database_error, decode_value, receipt_key, validate_id, write_domain_row, Key, Library, Store,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

pub(super) fn open_schema(connection: &Connection) -> rusqlite::Result<()> {
    connection.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_payloads (
            id TEXT PRIMARY KEY NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('source', 'assets', 'asset', 'programState', 'inspection', 'referenceAssets')),
            payload TEXT NOT NULL CHECK (json_valid(payload))
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS project_bases (
            id TEXT PRIMARY KEY NOT NULL,
            payload TEXT NOT NULL CHECK (json_valid(payload))
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS project_edits (
            id TEXT PRIMARY KEY NOT NULL,
            base_id TEXT NOT NULL,
            payload TEXT NOT NULL CHECK (json_valid(payload))
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS project_edits_by_base ON project_edits(base_id);
        CREATE TABLE IF NOT EXISTS project_commit_receipts (
            id TEXT PRIMARY KEY NOT NULL,
            project_id TEXT NOT NULL,
            op_id TEXT NOT NULL,
            payload TEXT NOT NULL CHECK (json_valid(payload)),
            UNIQUE (project_id, op_id)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS project_creation_receipts (
            op_id TEXT PRIMARY KEY NOT NULL,
            payload TEXT NOT NULL CHECK (json_valid(payload))
        ) WITHOUT ROWID;",
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProjectCreationKey {
    op_id: String,
    request_digest: String,
}

fn valid_creation_op_id(op_id: &str) -> bool {
    (1..=128).contains(&op_id.len())
        && op_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
}

fn read_creation(connection: &Connection, op_id: &str) -> Result<Option<Value>, String> {
    row(
        connection,
        "SELECT payload FROM project_creation_receipts WHERE op_id = ?1",
        op_id,
    )
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AttachmentRef {
    SourceId,
    AssetsId,
    ProgramStateId,
    InspectionId,
    ReferenceAssetsId,
}

impl AttachmentRef {
    fn fields(self) -> (&'static str, &'static str) {
        match self {
            Self::SourceId => REFS[0],
            Self::AssetsId => REFS[1],
            Self::ProgramStateId => REFS[2],
            Self::InspectionId => REFS[3],
            Self::ReferenceAssetsId => REFS[4],
        }
    }
}

pub(super) fn validate_receipt_key(id: &str) -> Result<(), String> {
    let error = || "工程提交回执标识无效。".to_owned();
    if id.len() > 6151 {
        return Err(error());
    }
    let parts: [String; 2] = serde_json::from_str(id).map_err(|_| error())?;
    if parts.iter().any(|part| validate_id(part).is_err()) || json!(parts).to_string() != id {
        return Err(error());
    }
    Ok(())
}

fn row(connection: &Connection, query: &str, id: &str) -> Result<Option<Value>, String> {
    let payload: Option<String> = connection
        .query_row(query, [id], |row| row.get(0))
        .optional()
        .map_err(database_error)?;
    payload.as_deref().map(decode_value).transpose()
}

pub(super) fn read_receipt(connection: &Connection, id: &str) -> Result<Option<Value>, String> {
    row(
        connection,
        "SELECT payload FROM project_commit_receipts WHERE id = ?1",
        id,
    )
}

pub(super) fn read_base(connection: &Connection, id: &str) -> Result<Option<Value>, String> {
    row(
        connection,
        "SELECT payload FROM project_bases WHERE id = ?1",
        id,
    )
}

pub(super) fn read_payload_row(connection: &Connection, id: &str) -> Result<Option<Value>, String> {
    row(connection, "SELECT payload FROM project_payloads WHERE id = ?1", id)
}

pub(super) fn read_edits(connection: &Connection, base: &str) -> Result<Vec<Value>, String> {
    let mut statement = connection
        .prepare("SELECT payload FROM project_edits WHERE base_id = ?1 ORDER BY id")
        .map_err(database_error)?;
    let rows = statement
        .query_map([base], |row| row.get::<_, String>(0))
        .map_err(database_error)?;
    rows.map(|row| decode_value(&row.map_err(database_error)?))
        .collect()
}

fn corrupt() -> String {
    "本机工程库中的工程历史或附件引用损坏。".into()
}

pub(super) fn read_payload(connection: &Connection, id: &str, kind: &str) -> Result<Value, String> {
    let payload: String = connection
        .query_row(
            "SELECT payload FROM project_payloads WHERE id = ?1 AND kind = ?2",
            params![id, kind],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?
        .ok_or_else(corrupt)?;
    let payload = decode_value(&payload)?;
    if payload["id"] != id || payload["kind"] != kind {
        return Err(corrupt());
    }
    Ok(payload)
}

fn manifest_ids(manifest: &Value) -> Result<impl Iterator<Item = &str>, String> {
    let ids = manifest["value"].as_array().ok_or_else(corrupt)?;
    if ids.iter().any(|id| !id.is_string()) {
        return Err(corrupt());
    }
    Ok(ids.iter().map(|id| id.as_str().unwrap()))
}

pub(super) fn read_assets(
    connection: &Connection,
    head: &Value,
    owner: &str,
) -> Result<Vec<Value>, String> {
    let Some(id) = head["assetsId"].as_str() else {
        return Ok(Vec::new());
    };
    let manifest = read_payload(connection, id, "assets")?;
    let ids = manifest_ids(&manifest)?;
    ids.map(|id| {
        let mut payload = read_payload(connection, id, "asset")?;
        let Some(Value::Object(mut asset)) =
            payload.as_object_mut().and_then(|row| row.remove("value"))
        else {
            return Err(corrupt());
        };
        asset.insert("projectId".into(), json!(owner));
        Ok(Value::Object(asset))
    })
    .collect()
}

pub(super) fn read_head(connection: &Connection, id: &str) -> Result<Option<Value>, String> {
    let value = row(connection, "SELECT payload FROM project_heads WHERE id = ?1", id)?;
    if let Some(head) = &value {
        protocol::validate_head(head).map_err(|_| corrupt())?;
        if head["id"] != id {
            return Err(corrupt());
        }
    }
    Ok(value)
}

fn read_attachments(
    connection: &Connection,
    head: &Value,
    refs: &[AttachmentRef],
) -> Result<Vec<Value>, String> {
    let mut payloads = Vec::new();
    let mut seen = HashSet::new();
    for attachment in refs {
        let (field, kind) = attachment.fields();
        let Some(id) = head[field]
            .as_str()
            .filter(|id| seen.insert((*id).to_owned()))
        else {
            continue;
        };
        let payload = read_payload(connection, id, kind)?;
        if kind == "assets" {
            let assets = manifest_ids(&payload)?
                .filter(|id| seen.insert((*id).to_owned()))
                .map(|id| read_payload(connection, id, "asset"))
                .collect::<Result<Vec<_>, _>>()?;
            payloads.push(payload);
            payloads.extend(assets);
        } else {
            payloads.push(payload);
        }
    }
    Ok(payloads)
}

fn exists(connection: &Connection, query: &str, id: &str) -> Result<bool, String> {
    connection
        .query_row(query, [id], |row| row.get(0))
        .map_err(database_error)
}

fn side_matches(connection: &Connection, check: &Value) -> Result<bool, String> {
    let store = protocol::domain_store(check).unwrap();
    let id = check["id"].as_str().unwrap();
    if store == Store::AgentReceipts {
        // An ill-shaped legacy key cannot name an existing Agent row. Its write
        // is validated with the project and receipt identities after side CAS.
        let Ok([project, session, operation]) = receipt_key(id) else {
            return Ok(true);
        };
        let saved: bool = connection
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM agent_receipts
             WHERE project_id = ?1 AND window_session_id = ?2 AND operation_id = ?3
             AND json_extract(payload, '$.id') = ?4)",
                params![project, session, operation, id],
                |row| row.get(0),
            )
            .map_err(database_error)?;
        return Ok(!saved);
    }
    let found = workflow_records::version(connection, store, id)?;
    Ok(found.is_none() && check["runVersion"].is_null()
        || store == Store::WorkflowRuns
            && protocol::domain_version(check).is_some_and(|version| found == Some(version)))
}

fn immutable_conflict(connection: &Connection, mutation: &Value) -> Result<bool, String> {
    let kind = mutation["kind"].as_str().unwrap();
    let project = if kind == "copy" {
        &mutation["id"]
    } else {
        &mutation["branchId"]
    };
    if let Some(id) = project.as_str() {
        if exists(
            connection,
            "SELECT EXISTS (SELECT 1 FROM project_heads WHERE id = ?1)",
            id,
        )? {
            return Ok(true);
        }
    }
    let edits = if matches!(kind, "create" | "replace") {
        if exists(
            connection,
            "SELECT EXISTS (SELECT 1 FROM project_bases WHERE id = ?1)",
            mutation["base"]["baseId"].as_str().unwrap(),
        )? {
            return Ok(true);
        }
        protocol::rows(mutation, "edits")
    } else if kind == "append" {
        std::slice::from_ref(&mutation["edit"])
    } else {
        return Ok(false);
    };
    let mut statement = connection
        .prepare_cached("SELECT EXISTS (SELECT 1 FROM project_edits WHERE id = ?1)")
        .map_err(database_error)?;
    for edit in edits {
        if statement
            .query_row([edit["nodeId"].as_str().unwrap()], |row| row.get(0))
            .map_err(database_error)?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn payload_kinds(
    connection: &Connection,
    input: &Value,
    current: Option<&Value>,
) -> Result<HashMap<String, String>, String> {
    let mutation = &input["mutation"];
    let patch = if matches!(mutation["kind"].as_str(), Some("create" | "replace")) {
        &mutation["head"]
    } else {
        &mutation["refs"]
    };
    let mut ids = HashSet::new();
    for payload in protocol::rows(input, "payloads") {
        ids.insert(payload["id"].as_str().unwrap());
        if payload["kind"] == "assets" {
            ids.extend(
                protocol::rows(payload, "value")
                    .iter()
                    .map(|id| id.as_str().unwrap()),
            );
        }
    }
    for (field, _) in REFS {
        if let Some(id) = patch[field]
            .as_str()
            .filter(|id| current.and_then(|head| head[field].as_str()) != Some(*id))
        {
            ids.insert(id);
        }
    }
    let mut kinds = HashMap::new();
    if !ids.is_empty() {
        let mut statement = connection
            .prepare_cached("SELECT kind FROM project_payloads WHERE id = ?1")
            .map_err(database_error)?;
        for id in ids {
            if let Some(kind) = statement
                .query_row([id], |row| row.get(0))
                .optional()
                .map_err(database_error)?
            {
                kinds.insert(id.to_owned(), kind);
            }
        }
    }
    Ok(kinds)
}

pub(super) fn insert_base(connection: &Connection, base: &Value) -> Result<(), String> {
    connection
        .execute(
            "INSERT INTO project_bases (id, payload) VALUES (?1, ?2)",
            params![base["baseId"].as_str(), base.to_string()],
        )
        .map_err(database_error)?;
    Ok(())
}

pub(super) fn insert_edits(connection: &Connection, edits: &[Value]) -> Result<(), String> {
    let mut statement = connection
        .prepare_cached("INSERT INTO project_edits (id, base_id, payload) VALUES (?1, ?2, ?3)")
        .map_err(database_error)?;
    for edit in edits {
        statement
            .execute(params![
                edit["nodeId"].as_str(),
                edit["baseId"].as_str(),
                edit.to_string()
            ])
            .map_err(database_error)?;
    }
    Ok(())
}

pub(super) fn insert_payloads(connection: &Connection, payloads: &[Value]) -> Result<(), String> {
    if payloads.is_empty() {
        return Ok(());
    }
    let mut statement = connection
        .prepare_cached("INSERT INTO project_payloads (id, kind, payload) VALUES (?1, ?2, ?3)")
        .map_err(database_error)?;
    for payload in payloads {
        statement
            .execute(params![
                payload["id"].as_str(),
                payload["kind"].as_str(),
                payload.to_string()
            ])
            .map_err(database_error)?;
    }
    Ok(())
}

pub(super) fn write_head(connection: &Connection, id: &str, head: &Value) -> Result<(), String> {
    connection
        .execute(
            "INSERT INTO project_heads(id, payload) VALUES (?1, ?2)
         ON CONFLICT(id) DO UPDATE SET payload = excluded.payload",
            params![id, head.to_string()],
        )
        .map_err(database_error)?;
    Ok(())
}

fn delete_project(connection: &Connection, id: &str) -> Result<(), String> {
    connection
        .execute(
            "DELETE FROM project_heads WHERE id = ?1",
            [id],
        )
        .map_err(database_error)?;
    Ok(())
}

fn invalid(message: String) -> Value {
    json!({"status": "invalid", "message": message})
}

impl Library {
    pub(super) fn project_creation_receipt(&self, op_id: &str) -> Result<Value, String> {
        if !valid_creation_op_id(op_id) {
            return Err("Invalid project creation key.".into());
        }
        let connection = self.connection().map_err(database_error)?;
        Ok(read_creation(&connection, op_id)?.unwrap_or(Value::Null))
    }

    pub(super) fn project_history(
        &self,
        id: &str,
        refs: &[AttachmentRef],
    ) -> Result<Value, String> {
        self.with_project_head(id, |transaction, head| {
            let base_id = head["baseId"].as_str().unwrap();
            let base = read_base(transaction, base_id)?.ok_or_else(corrupt)?;
            if base["baseId"] != base_id {
                return Err(corrupt());
            }
            let edits = read_edits(transaction, base_id)?;
            protocol::path(&head, &edits).map_err(|_| corrupt())?;
            let mut result = Map::from_iter([
                ("head".into(), head),
                ("base".into(), base),
                ("edits".into(), Value::Array(edits)),
            ]);
            if !refs.is_empty() {
                let payloads = read_attachments(transaction, &result["head"], refs)?;
                result.insert("payloads".into(), Value::Array(payloads));
            }
            Ok(Value::Object(result))
        })
    }

    pub(super) fn project_commit(&self, encoded: &str) -> Result<Value, String> {
        self.project_commit_with_creation(encoded, None)
    }

    pub(super) fn project_commit_with_creation(
        &self,
        encoded: &str,
        creation: Option<&ProjectCreationKey>,
    ) -> Result<Value, String> {
        let input = match protocol::decode(encoded) {
            Ok(input) => input,
            Err(message) => return Ok(invalid(message)),
        };
        if creation.is_some_and(|key| {
            input["mutation"]["kind"] != "create"
                || !valid_creation_op_id(&key.op_id)
                || key.request_digest.len() != 64
                || !key
                    .request_digest
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        }) {
            return Ok(invalid("Invalid project creation key.".into()));
        }
        let digest = format!("{:x}", Sha256::digest(encoded.as_bytes()));
        let mut connection = self.connection().map_err(database_error)?;
        self.project_transaction(&mut connection, &input, &digest, creation)
    }

    // Also used by the microbenchmark to time BEGIN IMMEDIATE through COMMIT.
    pub(super) fn project_transaction(
        &self,
        connection: &mut Connection,
        input: &Value,
        digest: &str,
        creation: Option<&ProjectCreationKey>,
    ) -> Result<Value, String> {
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(database_error)?;
        if let Some(key) = creation {
            if let Some(saved) = read_creation(&transaction, &key.op_id)? {
                return Ok(if saved["requestDigest"] == key.request_digest {
                    json!({"status": "replayed", "receipt": saved["receipt"]})
                } else {
                    json!({"status": "opIdReused"})
                });
            }
        }
        let project_id = input["projectId"].as_str().unwrap();
        let op_id = input["opId"].as_str().unwrap();
        let receipt_id = json!([project_id, op_id]).to_string();
        let receipt = read_receipt(&transaction, &receipt_id)?;
        let current = read_head(&transaction, project_id)?;
        let active = if input.get("expectedWorkflow").is_some() {
            super::read_value(&transaction, Store::WorkflowRuns, project_id)?
        } else {
            None
        };
        if let Some(result) = protocol::early(input, digest, current.as_ref(), receipt, active.as_ref()) {
            return Ok(result);
        }
        let mutation = &input["mutation"];
        if immutable_conflict(&transaction, mutation)? {
            return Ok(protocol::conflict(current.as_ref()));
        }
        let kinds = payload_kinds(&transaction, input, current.as_ref())?;
        let payloads = protocol::rows(input, "payloads");
        if payloads
            .iter()
            .any(|payload| kinds.contains_key(payload["id"].as_str().unwrap()))
        {
            return Ok(protocol::conflict(current.as_ref()));
        }
        for check in protocol::rows(input, "checks") {
            if !side_matches(&transaction, check)? {
                return Ok(protocol::conflict(current.as_ref()));
            }
        }
        let mut history = Vec::new();
        if let Some(head) = &current {
            let kind = &mutation["kind"];
            let needs_history = kind == "move" && mutation["cursor"] != head["cursor"]
                || head["headEditId"] != head["latestEditId"]
                    && (kind == "append" && mutation.get("branchId").is_some()
                        || kind == "copy" && mutation["at"] == "latest");
            if needs_history {
                history = read_edits(&transaction, head["baseId"].as_str().unwrap())?;
            }
        }
        let previous_references = if mutation["kind"] == "update" && mutation["refs"].get("referenceAssetsId").is_some() {
            current.as_ref().and_then(|head| head["referenceAssetsId"].as_str())
                .map(|id| read_payload(&transaction, id, "referenceAssets")).transpose()?
        } else {
            None
        };
        let plan = match protocol::plan(
            input,
            digest,
            &receipt_id,
            current.as_ref(),
            &history,
            &kinds,
            previous_references.as_ref(),
        ) {
            Ok(plan) => plan,
            Err(message) => return Ok(invalid(message)),
        };
        if matches!(mutation["kind"].as_str(), Some("create" | "replace")) {
            insert_base(&transaction, &mutation["base"])?;
            insert_edits(&transaction, protocol::rows(mutation, "edits"))?;
        } else if mutation["kind"] == "append" {
            insert_edits(&transaction, std::slice::from_ref(&mutation["edit"]))?;
        }
        insert_payloads(&transaction, payloads)?;
        for (id, head) in &plan.projects {
            if let Some(head) = head {
                write_head(&transaction, id, head)?;
            } else {
                delete_project(&transaction, id)?;
            }
        }
        for write in protocol::rows(input, "writes") {
            let key = Key {
                store: protocol::domain_store(write).unwrap(),
                id: write["id"].as_str().unwrap().into(),
            };
            write_domain_row(&transaction, &key, &write["value"])?;
        }
        transaction.execute(
            "INSERT INTO project_commit_receipts (id, project_id, op_id, payload) VALUES (?1, ?2, ?3, ?4)",
            params![receipt_id, project_id, op_id, plan.receipt.to_string()],
        ).map_err(database_error)?;
        if let Some(key) = creation {
            let payload = json!({"opId": key.op_id, "requestDigest": key.request_digest, "receipt": plan.receipt});
            transaction.execute(
                "INSERT INTO project_creation_receipts (op_id, payload) VALUES (?1, ?2)",
                params![key.op_id, payload.to_string()],
            ).map_err(database_error)?;
        }
        let releases_references = plan.projects.iter().any(|(id, head)| {
            head.is_none() || (id == project_id && mutation.get("refs").is_some() && current.as_ref().is_some_and(|before| {
                REFS.iter().any(|(field, _)| !before[*field].is_null() && before[*field] != head.as_ref().unwrap()[*field])
            }))
        });
        if releases_references {
            gc::collect(&transaction)?;
        }
        transaction.commit().map_err(database_error)?;
        Ok(json!({"status": "committed", "receipt": plan.receipt}))
    }
}
