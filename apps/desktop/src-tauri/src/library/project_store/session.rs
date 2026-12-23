//! Local single-user write session for the v3 record store.
//!
//! The renderer is our own `main` document, so safety comes from the SQLite
//! transaction, the expected-head CAS, structural validation and an idempotent
//! `opId` receipt table. This module owns the window check, one write lock per
//! project, the document generation and the receipt table.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::{json, Value};

use crate::library::database_error as db;
use crate::library::project_store::canonical::{
    canonical_json, decode_commit, decode_receipt, encode_commit, encode_receipt, head_token, matches_receipt, Commit,
};
use crate::library::project_store::frames::{hash_hex, RecordRef};
use crate::library::project_store::sides as side_store;
use crate::library::project_store::frames::{self as records, Scope};

type Result<T> = std::result::Result<T, String>;

const UNAVAILABLE: &str = "Native project route is unavailable";
const INVALID: &str = "Invalid project record receipt";
const MAX_BYTES: usize = 64 * 1024;
pub(in crate::library) const RESULT_SCOPE: &str = "receipt-result";

/// Only the trusted `main` webview on the bundled (or dev) origin may reach
/// the record store. Everything after this check is local application code.
pub(in crate::library) fn check_main(webview: &tauri::Webview) -> Result<()> {
    use tauri::Manager;
    check_labels(webview.label(), webview.window().label())?;
    let url = webview.url().map_err(|_| UNAVAILABLE)?;
    if trusted_document(&url, webview.app_handle().config().build.dev_url.as_ref()) { Ok(()) } else { Err(UNAVAILABLE.into()) }
}

pub(in crate::library) fn check_labels(webview: &str, window: &str) -> Result<()> {
    if webview == "main" && window == "main" { Ok(()) } else { Err(UNAVAILABLE.into()) }
}

pub(in crate::library) fn trusted_document(url: &url::Url, dev: Option<&url::Url>) -> bool {
    if !url.username().is_empty() || url.password().is_some() { return false; }
    if tauri::is_dev() && dev.is_some_and(|dev| dev.origin() == url.origin()) { return true; }
    if cfg!(windows) {
        url.scheme() == "https" && url.host_str() == Some("tauri.localhost") && url.port().is_none()
    } else {
        url.scheme() == "tauri" && url.host_str() == Some("localhost") && url.port().is_none()
    }
}

/// One write lock per project. Commits for different projects never wait on
/// each other's planning; the SQLite IMMEDIATE transaction orders publication.
#[derive(Default)]
pub(in crate::library) struct ProjectLocks(Mutex<HashMap<String, Arc<Mutex<()>>>>);

impl ProjectLocks {
    pub(in crate::library) fn get(&self, project: &str) -> Result<Arc<Mutex<()>>> {
        let mut locks = self.0.lock().map_err(|_| UNAVAILABLE)?;
        locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        Ok(Arc::clone(locks.entry(project.to_owned()).or_default()))
    }

    pub(in crate::library) fn hold(lock: &Mutex<()>) -> Result<MutexGuard<'_, ()>> {
        lock.lock().map_err(|_| UNAVAILABLE.into())
    }
}

/// Advanced on every main document reset. Work started for an older document
/// cannot attach its result to a newer one.
#[derive(Default)]
pub(in crate::library) struct DocumentGeneration(AtomicU64);

impl DocumentGeneration {
    pub(in crate::library) fn current(&self) -> u64 { self.0.load(Ordering::Acquire) }

    /// Returns None once the counter is exhausted, which permanently closes the route.
    pub(in crate::library) fn advance(&self) -> Option<u64> {
        let next = self.current().checked_add(1)?;
        self.0.store(next, Ordering::Release);
        Some(next)
    }
}

#[derive(Debug, PartialEq)]
pub(in crate::library) enum Decision {
    Ready,
    Replayed { receipt: Value },
    Conflict { current: Value },
    OpIdReused,
}

#[derive(Debug, PartialEq)]
pub(in crate::library) enum RecoveryDecision {
    Confirmed { receipt: Value },
    Superseded,
    Uncommitted,
    OpIdReused,
}

#[derive(Debug, PartialEq)]
pub(in crate::library) enum CreationDecision {
    Replayed { row: Value },
    Missing,
    OpIdReused,
}

#[derive(Clone, Copy)]
pub(in crate::library) struct CreationKey<'a> {
    pub(in crate::library) op_id: &'a str,
    pub(in crate::library) request_digest: &'a str,
}

/// Post-write facts from the planner: the written heads, the post-write
/// workflow slot when the commit wrote it, and an optional retained result.
pub(in crate::library) struct Applied<'a> {
    pub(in crate::library) primary: &'a Value,
    pub(in crate::library) secondary: Option<&'a Value>,
    pub(in crate::library) workflow: Option<Value>,
    pub(in crate::library) result: Option<RecordRef>,
}

pub(in crate::library) enum Published {
    Terminal(Decision),
    Written { receipt: Value },
}



/// Run `write` in a savepoint so a failed publication leaves the caller's
/// transaction exactly as it was.
pub(in crate::library) fn atomic<T>(tx: &Transaction<'_>, write: impl FnOnce() -> Result<T>) -> Result<T> {
    tx.execute_batch("SAVEPOINT record_session_write").map_err(db)?;
    match write() {
        Ok(result) => {
            tx.execute_batch("RELEASE record_session_write").map_err(db)?;
            Ok(result)
        }
        Err(error) => {
            // SQLITE_FULL can roll back the whole transaction itself.
            if !tx.is_autocommit() {
                tx.execute_batch("ROLLBACK TO record_session_write; RELEASE record_session_write").map_err(db)?;
            }
            Err(error)
        }
    }
}

fn field<'a>(value: &'a Value, name: &str) -> &'a str {
    value[name].as_str().expect("decoded control field")
}

fn ids(input: &Commit) -> (&str, &str) {
    let control = input.as_value();
    (field(control, "projectId"), field(control, "opId"))
}

fn kind(control: &Value) -> &str {
    control["mutation"]["kind"].as_str().expect("decoded mutation")
}

fn exact(left: &Value, right: &Value) -> Result<bool> {
    Ok(canonical_json(left)? == canonical_json(right)?)
}

fn head(tx: &Transaction<'_>, principal: &str, project: &str) -> Result<Option<Value>> {
    let scope = Scope::new(project, principal)?;
    records::read_head(tx, &scope)?.map(|text| serde_json::from_str(&text).map_err(|_| INVALID.into())).transpose()
}

fn live(row: Option<&Value>) -> Option<&Value> { row.filter(|row| row.get("kind").is_none()) }

fn token(row: Option<&Value>) -> Result<Value> {
    Ok(live(row).map(head_token).transpose()?.unwrap_or(Value::Null))
}

fn archived(row: &Value) -> bool { row["summary"]["archived"].as_bool() == Some(true) }

fn secondary_id(control: &Value) -> Option<&str> {
    let mutation = &control["mutation"];
    match kind(control) {
        "copy" => mutation["id"].as_str(),
        "append" | "replace" => mutation["branchId"].as_str(),
        _ => None,
    }
}

fn creation_key(control: &Value) -> Option<CreationKey<'_>> {
    control.get("creation").map(|key| CreationKey { op_id: field(key, "opId"), request_digest: field(key, "requestDigest") })
}

fn run_write(control: &Value) -> Option<&Value> {
    control["sideChecks"].as_array()?.iter().find(|slot| slot["store"] == "workflowRuns")
}

fn guard_matches(requested: &Value, active: Option<&side_store::ActiveWorkflow>) -> bool {
    match (requested.is_null(), active) {
        (true, active) => active.is_none_or(|run| run.archived),
        (false, Some(run)) => requested["runId"].as_str() == Some(run.run_id.as_str())
            && requested["runVersion"].as_u64() == Some(run.run_version)
            && requested["archived"].as_bool().unwrap_or(false) == run.archived,
        (false, None) => false,
    }
}

struct Saved {
    digest: String,
    original: Commit,
    receipt: Value,
    secondary: Option<Value>,
}

fn saved(tx: &Transaction<'_>, project: &str, op: &str) -> Result<Option<Saved>> {
    let row = tx.query_row(
        "SELECT digest, control, receipt, secondary FROM project_record_operations_v3 WHERE project_id = ?1 AND op_id = ?2",
        params![project, op], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?, row.get::<_, Vec<u8>>(2)?,
            row.get::<_, Option<Vec<u8>>>(3)?)),
    ).optional().map_err(db)?;
    let Some((digest, control, receipt, secondary)) = row else { return Ok(None) };
    let original = decode_commit(&control)?;
    let receipt = decode_receipt(&receipt)?;
    if original.as_value()["digest"] != digest.as_str() || receipt["projectId"] != project || receipt["opId"] != op {
        return Err(INVALID.into());
    }
    let secondary = secondary.as_deref().map(serde_json::from_slice).transpose().map_err(|_| INVALID)?;
    Ok(Some(Saved { digest, original, receipt, secondary }))
}

struct CreationLink {
    project_id: String,
    op_id: String,
    request_digest: Option<String>,
}

fn creation_link(tx: &Transaction<'_>, creation_id: &str) -> Result<Option<CreationLink>> {
    tx.query_row(
        "SELECT project_id, op_id, request_digest FROM project_record_creation_keys_v3 WHERE creation_id = ?1
         UNION ALL SELECT k.project_id,k.op_id,NULL FROM project_migration_creation_keys_v3 k
           JOIN project_migration_ledger_v3 m USING(stage_id) WHERE k.creation_id=?1 AND m.state=1",
        [creation_id],
        |row| Ok(CreationLink { project_id: row.get(0)?, op_id: row.get(1)?, request_digest: row.get(2)? }),
    ).optional().map_err(db)
}

pub(in crate::library) fn legacy_occupied(tx: &Transaction<'_>, project: &str, op: &str) -> Result<bool> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM project_record_legacy_operations_v3 WHERE project_id = ?1 AND op_id = ?2)
             OR EXISTS(SELECT 1 FROM project_migration_operation_keys_v3 k JOIN project_migration_ledger_v3 m USING(stage_id)
                       WHERE k.project_id=?1 AND k.op_id=?2 AND m.state=1)",
        params![project, op], |row| row.get(0),
    ).map_err(db)
}

/// A side-only workflow update or an edit to a copy can supersede the
/// saved result without moving the primary head.
fn still_current(tx: &Transaction<'_>, principal: &str, primary: Option<&Value>, saved: &Saved) -> Result<bool> {
    let Some(primary) = primary else { return Ok(false) };
    let control = saved.original.as_value();
    if !exact(primary, &control["next"])? { return Ok(false); }
    if let Some(other) = secondary_id(control) {
        let Some(current) = head(tx, principal, other)? else { return Ok(false) };
        if !exact(&current, saved.secondary.as_ref().ok_or(INVALID)?)? { return Ok(false); }
    }
    let active = side_store::active_workflow(tx, field(control, "projectId"))?;
    Ok(guard_matches(&saved.receipt["replayGuard"], active.as_ref()))
}

/// The whole replay/CAS rule for one control, read in the caller's transaction.
pub(in crate::library) fn decide(tx: &Transaction<'_>, principal: &str, input: &Commit) -> Result<Decision> {
    let control = input.as_value();
    let (project, op) = ids(input);
    if legacy_occupied(tx, project, op)? { return Ok(Decision::OpIdReused); }
    let primary = head(tx, principal, project)?;
    let current = token(primary.as_ref())?;
    let previous = saved(tx, project, op)?;
    if let Some(key) = creation_key(control) {
        if let Some(link) = creation_link(tx, key.op_id)? {
            if link.request_digest.as_deref() != Some(key.request_digest) { return Ok(Decision::OpIdReused); }
            if link.project_id != project || link.op_id != op { return Ok(Decision::Conflict { current }); }
        }
    }
    if let Some(previous) = previous {
        if previous.digest != field(control, "digest") { return Ok(Decision::OpIdReused); }
        return Ok(if still_current(tx, principal, primary.as_ref(), &previous)? { Decision::Replayed { receipt: previous.receipt } }
            else { Decision::Conflict { current } });
    }
    let conflict = Decision::Conflict { current: current.clone() };
    let head = live(primary.as_ref());
    if !exact(&current, &control["expected"])? || primary.is_some() && head.is_none() { return Ok(conflict); }
    if head.is_some_and(|head| archived(head) && archived(&control["next"]) && !matches!(kind(control), "delete" | "none")) { return Ok(conflict); }
    let active = side_store::active_workflow(tx, project)?;
    if !guard_matches(&control["guard"], active.as_ref()) { return Ok(conflict); }
    if run_write(control).is_some_and(|run| run["runVersion"].as_u64() != active.as_ref().map(|run| run.run_version)) {
        return Ok(conflict);
    }
    if let Some(id) = secondary_id(control) {
        if head_exists(tx, principal, id)? { return Ok(conflict); }
    }
    Ok(Decision::Ready)
}

fn head_exists(tx: &Transaction<'_>, principal: &str, project: &str) -> Result<bool> {
    Ok(head(tx, principal, project)?.is_some())
}

pub(in crate::library) fn receipt(tx: &Transaction<'_>, principal: &str, project: &str, op: &str) -> Result<Option<Value>> {
    let Some(previous) = saved(tx, project, op)? else { return Ok(None) };
    let primary = head(tx, principal, project)?;
    Ok(still_current(tx, principal, primary.as_ref(), &previous)?.then_some(previous.receipt))
}

pub(in crate::library) fn creation_receipt(tx: &Transaction<'_>, key: CreationKey<'_>) -> Result<CreationDecision> {
    let Some(link) = creation_link(tx, key.op_id)? else { return Ok(CreationDecision::Missing) };
    if link.request_digest.as_deref() != Some(key.request_digest) { return Ok(CreationDecision::OpIdReused); }
    let previous = saved(tx, &link.project_id, &link.op_id)?.ok_or(INVALID)?;
    Ok(CreationDecision::Replayed { row: json!({"opId": key.op_id, "requestDigest": key.request_digest, "receipt": previous.receipt}) })
}

/// Receipts are written atomically with the head, so a missing receipt means
/// the attempt never committed and a fresh retry is safe.
pub(in crate::library) fn recover(tx: &Transaction<'_>, principal: &str, input: &Commit) -> Result<RecoveryDecision> {
    let control = input.as_value();
    let (project, op) = ids(input);
    if legacy_occupied(tx, project, op)? { return Ok(RecoveryDecision::OpIdReused); }
    if let Some(key) = creation_key(control) {
        if let Some(link) = creation_link(tx, key.op_id)? {
            if link.request_digest.as_deref() != Some(key.request_digest) { return Ok(RecoveryDecision::OpIdReused); }
            if link.project_id != project || link.op_id != op { return Ok(RecoveryDecision::Superseded); }
        }
    }
    let Some(previous) = saved(tx, project, op)? else { return Ok(RecoveryDecision::Uncommitted) };
    if previous.digest != field(control, "digest") { return Ok(RecoveryDecision::OpIdReused); }
    let primary = head(tx, principal, project)?;
    Ok(if still_current(tx, principal, primary.as_ref(), &previous)? { RecoveryDecision::Confirmed { receipt: previous.receipt } }
        else { RecoveryDecision::Superseded })
}

fn canonical_blob(value: Option<&Value>) -> Result<Option<Vec<u8>>> {
    value.map(|value| {
        let bytes = canonical_json(value)?;
        if bytes.len() > MAX_BYTES { return Err(INVALID.into()); }
        Ok(bytes)
    }).transpose()
}

fn replay_guard(control: &Value, workflow: Option<&Value>) -> Value {
    match (run_write(control), workflow) {
        (Some(_), Some(after)) => after.clone(),
        _ if kind(control) == "delete" => Value::Null,
        _ => control["guard"].clone(),
    }
}

fn make_receipt(input: &Commit, before: &Value, applied: &Applied<'_>) -> Result<(Value, Value)> {
    let control = input.as_value();
    let (project, op) = ids(input);
    let id = String::from_utf8(canonical_json(&json!([project, op]))?).map_err(|_| INVALID)?;
    let guard = replay_guard(control, applied.workflow.as_ref());
    let mut receipt = json!({
        "id": id, "projectId": project, "opId": op, "digest": control["digest"],
        "before": before, "after": token(Some(applied.primary))?, "replayGuard": guard,
    });
    if let Some(secondary) = applied.secondary {
        receipt["createdProjectId"] = secondary["id"].clone();
    }
    if let Some(result) = applied.result {
        receipt["result"] = json!({"type": result.record_type, "hash": hash_hex::encode(&result.hash), "rawBytes": result.raw_bytes});
    }
    encode_receipt(&receipt)?;
    if !matches_receipt(&receipt, input, &guard)? { return Err(INVALID.into()); }
    Ok((receipt, guard))
}

/// Decide, apply the prepared write set and insert the receipt in one
/// savepoint of the caller's IMMEDIATE transaction.
pub(in crate::library) fn publish(tx: &Transaction<'_>, principal: &str, input: &Commit, applied: &Applied<'_>,
    apply: impl FnOnce(&Transaction<'_>) -> Result<()>) -> Result<Published>
{
    let decision = decide(tx, principal, input)?;
    if decision != Decision::Ready { return Ok(Published::Terminal(decision)); }
    let (project, op) = ids(input);
    let before = token(head(tx, principal, project)?.as_ref())?;
    atomic(tx, || {
        apply(tx)?;
        let written = head(tx, principal, project)?.ok_or(INVALID)?;
        if !exact(&written, applied.primary)? { return Err(INVALID.into()); }
        let (receipt, _) = make_receipt(input, &before, applied)?;
        let result_id = applied.result.map(|_| op);
        tx.execute(
            "INSERT INTO project_record_operations_v3
             (project_id, op_id, digest, control, receipt, secondary, result_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![project, op, field(input.as_value(), "digest"), encode_commit(input)?, encode_receipt(&receipt)?,
                canonical_blob(applied.secondary)?, result_id],
        ).map_err(db)?;
        if let Some(key) = creation_key(input.as_value()) {
            tx.execute(
                "INSERT INTO project_record_creation_keys_v3 (creation_id, project_id, op_id, request_digest) VALUES (?1, ?2, ?3, ?4)",
                params![key.op_id, project, op, key.request_digest],
            ).map_err(db)?;
        }
        Ok(Published::Written { receipt })
    })
}

/// Reserve a verified v2 identity for a migrated project so it can never be
/// reused as a v3 operation.
pub(in crate::library) fn quarantine_legacy(tx: &Transaction<'_>, project: &str, op: &str, creation_id: Option<&str>) -> Result<()> {
    atomic(tx, || {
        let occupied: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM project_record_operations_v3 WHERE project_id = ?1 AND op_id = ?2)",
            params![project, op], |row| row.get(0),
        ).map_err(db)?;
        if occupied { return Err(INVALID.into()); }
        tx.execute("INSERT INTO project_record_legacy_operations_v3 VALUES (?1, ?2) ON CONFLICT DO NOTHING", params![project, op])
            .map_err(db)?;
        if let Some(creation_id) = creation_id {
            if let Some(link) = creation_link(tx, creation_id)? {
                if link.project_id == project && link.op_id == op && link.request_digest.is_none() { return Ok(()); }
                return Err(INVALID.into());
            }
            tx.execute("INSERT INTO project_record_creation_keys_v3 (creation_id, project_id, op_id) VALUES (?1, ?2, ?3)",
                params![creation_id, project, op]).map_err(db)?;
        }
        Ok(())
    })
}
