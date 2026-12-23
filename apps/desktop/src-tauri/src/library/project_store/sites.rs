//! Live Site heads point into the same immutable frame pool as v6 projects.

use std::collections::{BTreeMap, BTreeSet};
use sha2::{Digest, Sha256};

use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::frames::{self, hash_hex, Hash, RecordRef, RecordTime, Scope, Stage};
use super::Result;
use crate::library::{database_error as db, MAX_GENERATION};

pub(super) mod proposal;


const CONFLICT: &str = "SITE_REV_CONFLICT";
const INVALID: &str = "Invalid Site record request";
const PART_BYTES: i64 = 512 * 1024;

pub(super) fn install(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_site_heads (
            id TEXT PRIMARY KEY, site_rev INTEGER NOT NULL CHECK(site_rev BETWEEN 0 AND 9007199254740991),
            root BLOB NOT NULL REFERENCES project_records(hash)
         ) STRICT, WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS project_site_head_roots ON project_site_heads(root);
         CREATE TABLE IF NOT EXISTS project_site_records (
            id TEXT NOT NULL REFERENCES project_site_heads(id),
            hash BLOB NOT NULL REFERENCES project_records(hash),
            PRIMARY KEY(id, hash)
         ) STRICT, WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS project_site_records_by_hash ON project_site_records(hash);
         CREATE TRIGGER IF NOT EXISTS project_site_publish AFTER INSERT ON project_site_heads
            BEGIN UPDATE project_record_fence SET generation=generation+1 WHERE id=1; END;
         CREATE TRIGGER IF NOT EXISTS project_site_advance AFTER UPDATE ON project_site_heads
            BEGIN UPDATE project_record_fence SET generation=generation+1 WHERE id=1; END;
         CREATE TRIGGER IF NOT EXISTS project_site_retire AFTER DELETE ON project_site_heads
            BEGIN UPDATE project_record_fence SET generation=generation+1 WHERE id=1; END;",
    )?;
    let columns = tx.prepare("SELECT name FROM pragma_table_info('project_site_heads')")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (name, sql) in [
        ("name", "ALTER TABLE project_site_heads ADD COLUMN name TEXT"),
        ("unit_count", "ALTER TABLE project_site_heads ADD COLUMN unit_count INTEGER"),
        ("updated_at", "ALTER TABLE project_site_heads ADD COLUMN updated_at INTEGER"),
        ("creation_proof", "ALTER TABLE project_site_heads ADD COLUMN creation_proof TEXT"),
    ] {
        if !columns.iter().any(|column| column == name) { tx.execute_batch(sql)?; }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(super) enum Request {
    List { after: Option<String> },
    Head { id: String },
    Read { id: String, site_rev: u64, #[serde(with = "hash_hex")] hash: Hash, offset: u32 },
    Publish { update: Update },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Update {
    id: String,
    site_rev: u64,
    expected_site_rev: Option<u64>,
    #[serde(default)]
    inactive: Vec<String>,
    #[serde(with = "hash_hex")]
    root: Hash,
    pub(super) lease: Stage,
    pub(super) creation: Option<Creation>,
    pub(super) site_unit: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Creation {
    pub(super) id: String,
    pub(super) proof: String,
    pub(super) op_id: String,
    pub(super) event_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    id: String,
    site_rev: u64,
    name: Option<String>,
    unit_count: Option<i64>,
    updated_at: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Head {
    #[serde(flatten)]
    summary: Summary,
    #[serde(with = "hash_hex")]
    root: Hash,
    creation_proof: Option<String>,
}

pub(super) fn request(mut value: Value) -> Result<Request> {
    let fields = value.as_object_mut().ok_or(INVALID)?;
    fields.remove("op");
    fields.remove("version");
    serde_json::from_value(value).map_err(|_| INVALID.into())
}

fn head(conn: &Connection, id: &str) -> Result<Option<Head>> {
    conn.query_row("SELECT id, site_rev, name, unit_count, updated_at, root, creation_proof FROM project_site_heads WHERE id=?1", [id], |row| {
        Ok(Head { summary: summary(row)?, root: frames::sql_hash(row, 5)?, creation_proof: row.get(6)? })
    }).optional().map_err(db)
}

fn list(conn: &Connection, after: Option<String>) -> Result<Value> {
    let mut query = conn.prepare(
        "SELECT id, site_rev, name, unit_count, updated_at FROM project_site_heads WHERE id > ?1 ORDER BY id LIMIT 128",
    ).map_err(db)?;
    let rows = query.query_map([after.unwrap_or_default()], summary)
        .map_err(db)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db)?;
    Ok(json!(rows))
}

fn summary(row: &Row<'_>) -> rusqlite::Result<Summary> {
    Ok(Summary { id: row.get(0)?, site_rev: frames::read_counter(row, 1, 0)?, name: row.get(2)?,
        unit_count: row.get(3)?, updated_at: row.get(4)? })
}

fn read(conn: &mut Connection, id: &str, site_rev: u64, hash: &Hash, offset: u32) -> Result<Value> {
    let tx = conn.transaction().map_err(db)?;
    if head(&tx, id)?.map(|head| head.summary.site_rev) != Some(site_rev) { return Err(CONFLICT.into()); }
    if offset as usize >= frames::MAX_FRAME_BYTES { return Err(INVALID.into()); }
    let (total, bytes): (u32, Vec<u8>) = tx.query_row(
        "SELECT length(frame), substr(frame, ?3, ?4) FROM project_site_records JOIN project_records USING(hash)
         WHERE id=?1 AND hash=?2",
        params![id, hash.as_slice(), offset + 1, PART_BYTES],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional().map_err(db)?.ok_or("Missing Site record")?;
    if bytes.is_empty() { return Err(INVALID.into()); }
    Ok(json!({ "total": total, "data": STANDARD.encode(bytes) }))
}

pub(super) fn query(conn: &mut Connection, request: Request) -> Result<Value> {
    match request {
        Request::List { after } => list(conn, after),
        Request::Head { id } => Ok(json!(head(conn, &id)?)),
        Request::Read { id, site_rev, hash, offset } => read(conn, &id, site_rev, &hash, offset),
        Request::Publish { .. } => Err(INVALID.into()),
    }
}

pub(super) fn publish(tx: &Transaction<'_>, principal: &str, update: &Update, now: RecordTime,
    authorized_name: Option<&str>, retain_old_members: bool) -> Result<()> {
    let Update { id, site_rev, expected_site_rev, root, lease, inactive, creation, .. } = update;
    Scope::new(id, principal)?;
    let scope = Scope::new(&lease.project_id, principal)?;
    if *site_rev > MAX_GENERATION || expected_site_rev.is_some_and(|expected| *site_rev <= expected) {
        return Err(INVALID.into());
    }
    if head(tx, id)?.map(|head| head.summary.site_rev) != *expected_site_rev { return Err(CONFLICT.into()); }
    for project in inactive {
        Scope::new(project, principal)?;
        if super::sides::active_workflow(tx, project)?.is_some_and(|run| !run.archived) {
            return Err("单元有活动工作流，请先归档再拆合。".into());
        }
    }
    let index = staged_metadata(tx, &scope, lease, root, 64, now)?;
    let frame = staged_metadata(tx, &scope, lease, &metadata_hash(&index, "current")?, 66, now)?;
    let name = frame.get("name").map(|value| value.as_str().and_then(normalize_name).ok_or(INVALID)).transpose()?;
    let unit_count = frame["units"].as_array().ok_or("Missing Site Units")?.len();
    if let Some(creation) = creation {
        if authorized_name.is_none() || name != authorized_name || creation.id != *id || expected_site_rev.is_some() ||
            *site_rev != 0 || frame["siteRev"] != 0 || unit_count != 0 || !inactive.is_empty() {
            return Err(INVALID.into());
        }
        let plan = staged_metadata(tx, &scope, lease, &metadata_hash(&frame, "plan")?, 65, now)?;
        if plan["id"] != *id || !plan["units"].as_array().is_some_and(Vec::is_empty) { return Err(INVALID.into()); }
    }
    let proof = creation.as_ref().map(|creation| &creation.proof);
    tx.execute("INSERT INTO project_site_heads (id, site_rev, root, name, unit_count, updated_at, creation_proof)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
        ON CONFLICT(id) DO UPDATE SET site_rev=excluded.site_rev, root=excluded.root,
            name=excluded.name, unit_count=excluded.unit_count, updated_at=excluded.updated_at",
        params![id, *site_rev as i64, root.as_slice(), name, unit_count as i64, now.millis(), proof]).map_err(db)?;
    // Checkout leaves every old branch except the current Unit unchanged. Its
    // previously published membership covers dependencies below historical frames,
    // snapshots and design assets. An ordinary full save replaces this union.
    if !retain_old_members { tx.execute("DELETE FROM project_site_records WHERE id=?1", [id]).map_err(db)?; }
    tx.execute("INSERT INTO project_site_records SELECT ?1, hash FROM project_stage_records WHERE stage_id=?2
        ON CONFLICT(id, hash) DO NOTHING",
        params![id, lease.stage_id]).map_err(db)?;
    frames::finish_stage(tx, &scope, lease, now)
}

pub(super) fn normalize_name(value: &str) -> Option<&str> {
    if value.chars().any(char::is_control) { return None; }
    let name = value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    (!name.is_empty() && name.encode_utf16().count() <= 80).then_some(name)
}

fn staged_metadata(tx: &Transaction<'_>, scope: &Scope, lease: &Stage, hash: &Hash, kind: u8, now: RecordTime) -> Result<Value> {
    let reference = staged_reference(tx, lease, hash)?;
    if reference.record_type != 10 { return Err(INVALID.into()); }
    metadata(&frames::read_stage_record(tx, scope, lease, &reference, now)?, kind)
}

fn staged_reference(tx: &Transaction<'_>, lease: &Stage, hash: &Hash) -> Result<RecordRef> {
    let reference = tx.query_row(
        "SELECT record_type, raw_bytes FROM project_stage_records JOIN project_records USING(hash)
         WHERE stage_id=?1 AND hash=?2",
        params![lease.stage_id, hash.as_slice()], |row| Ok(RecordRef { record_type: row.get(0)?, hash: *hash, raw_bytes: row.get(1)? }),
    ).optional().map_err(db)?.ok_or("Missing staged Site record")?;
    Ok(reference)
}

fn metadata_hash(record: &Value, field: &str) -> Result<Hash> {
    parse_hash(record[field].as_str().ok_or(INVALID)?)
}

fn parse_hash(hash: &str) -> Result<Hash> {
    use serde::de::value::{Error, StrDeserializer};
    hash_hex::deserialize(StrDeserializer::<Error>::new(hash)).map_err(|_| INVALID.into())
}

fn metadata_payload(raw: &[u8], kind: u8) -> Result<&[u8]> {
    raw.strip_prefix(b"VOXSITE1").and_then(|bytes| bytes.strip_prefix(&[kind]))
        .ok_or_else(|| "Invalid Site metadata record family".into())
}

fn metadata(raw: &[u8], kind: u8) -> Result<Value> {
    serde_json::from_slice(metadata_payload(raw, kind)?).map_err(|_| "Invalid Site metadata JSON".into())
}

fn bound_metadata(tx: &Transaction<'_>, id: &str, hash: Hash, kind: u8) -> Result<Value> {
    let (reference, raw) = bound_record(tx, id, &hash)?;
    if reference.record_type != 10 { return Err("Invalid Site metadata address".into()); }
    metadata(&raw, kind)
}

fn bound_record(tx: &Transaction<'_>, id: &str, hash: &Hash) -> Result<(RecordRef, Vec<u8>)> {
    let frame: Vec<u8> = tx.query_row(
        "SELECT frame FROM project_site_records JOIN project_records USING(hash)
         WHERE id=?1 AND hash=?2",
        params![id, hash.as_slice()], |row| row.get(0),
    ).optional().map_err(db)?.ok_or("Missing Site metadata record")?;
    let (reference, raw) = frames::verify_frame(&frame, None)?;
    if reference.hash != *hash { return Err("Invalid Site record address".into()); }
    Ok((reference, raw))
}

/// A detached editor import can use only a Unit manifest from the current frame.
pub(super) fn has_manifest(tx: &Transaction<'_>, site_id: &str, hash: &str) -> Result<bool> {
    let Some(head) = head(tx, site_id)? else { return Ok(false); };
    let index = bound_metadata(tx, site_id, head.root, 64)?;
    let current = metadata_hash(&index, "current")?;
    let frame = bound_metadata(tx, site_id, current, 66)?;
    let units = frame["units"].as_array().ok_or("Missing Site Units")?;
    let Some(manifest) = units.iter().find_map(|unit| {
        let manifest = &unit["project"];
        (manifest["hash"] == hash && manifest["type"] == 1).then_some(manifest)
    }) else { return Ok(false); };
    let reference = RecordRef::deserialize(manifest).map_err(|_| INVALID)?;
    tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM project_site_records JOIN project_records USING(hash)
         WHERE id=?1 AND record_type=1 AND hash=?2 AND raw_bytes=?3)",
        params![site_id, reference.hash.as_slice(), reference.raw_bytes], |row| row.get(0),
    ).map_err(db)
}

fn bound_unit(tx: &Transaction<'_>, id: &str, unit: &str) -> Result<(Value, Value, Value, RecordRef)> {
    let head = head(tx, id)?.ok_or(INVALID)?;
    let index = bound_metadata(tx, id, head.root, 64)?;
    let frame = bound_metadata(tx, id, metadata_hash(&index, "current")?, 66)?;
    if frame["siteRev"] != head.summary.site_rev { return Err(INVALID.into()); }
    let plan = bound_metadata(tx, id, metadata_hash(&frame, "plan")?, 65)?;
    if plan["id"] != id || !plan["units"].as_array().is_some_and(|units| units.iter().any(|entry| entry["id"] == unit)) {
        return Err(INVALID.into());
    }
    let entry = unit_entry(&frame, unit)?.clone();
    let reference = RecordRef::deserialize(&entry["project"]).map_err(|_| INVALID)?;
    if reference.record_type != 1 { return Err(INVALID.into()); }
    Ok((index, frame, entry, reference))
}

fn unit_entry<'a>(frame: &'a Value, unit: &str) -> Result<&'a Value> {
    frame["units"].as_array().and_then(|units| units.iter().find(|entry| entry["id"] == unit)).ok_or_else(|| INVALID.into())
}

fn bound_manifest(tx: &Transaction<'_>, id: &str, reference: &RecordRef) -> Result<Value> {
    let frame: Vec<u8> = tx.query_row("SELECT frame FROM project_site_records JOIN project_records USING(hash)
        WHERE id=?1 AND hash=?2 AND record_type=1", params![id, reference.hash.as_slice()], |row| row.get(0)).map_err(db)?;
    let (_, raw) = frames::verify_frame(&frame, Some(reference))?;
    super::canonical::parse_canonical_json(&raw)
}

pub(super) fn verify_unit_source(tx: &Transaction<'_>, reservation: &Value) -> Result<()> {
    let id = reservation["siteId"].as_str().ok_or(INVALID)?;
    let unit = reservation["unitId"].as_str().ok_or(INVALID)?;
    let (_, frame, entry, reference) = bound_unit(tx, id, unit)?;
    let bound = head(tx, id)?.ok_or(INVALID)?;
    let manifest = bound_manifest(tx, id, &reference)?;
    if manifest["workflowMode"] == "strict_replication" { return Err("Import this strict replication Unit in Studio.".into()); }
    if reservation["siteRoot"] != hash_hex::encode(&bound.root) || frame["siteRev"] != reservation["siteRev"] || entry["revision"] != reservation["unitRevision"] ||
        entry["project"]["hash"] != reservation["originalManifestHash"] ||
        manifest["currentRoot"]["hash"] != reservation["originalRoot"] || manifest["mode"] != reservation["mode"] ||
        manifest["sourceProjectId"] != reservation["originProjectId"] || manifest["sourceRevision"] != reservation["originRevision"] {
        return Err(INVALID.into());
    }
    Ok(())
}

pub(super) fn verify_unit_settlement(tx: &Transaction<'_>, reservation: &Value, revision: &Value, expected_root: &Value, target: &Value) -> Result<()> {
    let id = reservation["siteId"].as_str().ok_or(INVALID)?;
    let unit = reservation["unitId"].as_str().ok_or(INVALID)?;
    if expected_root != &hash_hex::encode(&head(tx, id)?.ok_or(INVALID)?.root) { return Err(CONFLICT.into()); }
    let (_, frame, entry, reference) = bound_unit(tx, id, unit)?;
    let manifest = bound_manifest(tx, id, &reference)?;
    let bump = u64::from(reservation["importOpId"].is_string());
    if frame["siteRev"] != *revision || reservation["siteRev"].as_u64().and_then(|r| r.checked_add(bump)) != revision.as_u64() ||
        reservation["unitRevision"].as_u64().and_then(|r| r.checked_add(bump)) != entry["revision"].as_u64() ||
        manifest["sourceProjectId"] != reservation["targetId"] || manifest["sourceRevision"] != target["generation"] ||
        manifest["currentRoot"]["hash"] != reservation["originalRoot"] || target["root"] != reservation["originalRoot"] ||
        bump == 0 && entry["project"]["hash"] != reservation["originalManifestHash"] {
        return Err(INVALID.into());
    }
    Ok(())
}

fn verify_checkout_semantics(mut old_index: Value, mut old_frame: Value, mut index: Value, mut frame: Value,
    unit: &str) -> Result<()> {
    let original = unit_entry(&old_frame, unit)?;
    let staged = unit_entry(&frame, unit)?;
    exact_fields(staged, &["id", "revision", "project"], &[])?;
    if old_frame["siteRev"].as_u64().and_then(|r| r.checked_add(1)) != frame["siteRev"].as_u64() ||
        original["revision"].as_u64().and_then(|r| r.checked_add(1)) != staged["revision"].as_u64() {
        return Err(INVALID.into());
    }
    for value in [&mut old_index, &mut index] {
        value.as_object_mut().ok_or(INVALID)?.remove("current");
    }
    for value in [&mut old_frame, &mut frame] {
        value.as_object_mut().ok_or(INVALID)?.remove("siteRev");
        let units = value["units"].as_array_mut().ok_or(INVALID)?;
        let entry = units.iter_mut().find(|entry| entry["id"] == unit).ok_or(INVALID)?;
        *entry = json!({ "id": unit });
    }
    if old_index != index || old_frame != frame { return Err(INVALID.into()); }
    Ok(())
}

pub(super) fn verify_checkout(tx: &Transaction<'_>, principal: &str, update: &Update, proof: &super::agent_unit::Proof, now: RecordTime) -> Result<()> {
    proof.verify_checkout(tx, principal)?;
    let reservation = proof.reservation();
    let id = reservation["siteId"].as_str().ok_or(INVALID)?;
    let unit = reservation["unitId"].as_str().ok_or(INVALID)?;
    if update.id != id || update.expected_site_rev != reservation["siteRev"].as_u64() ||
        update.expected_site_rev.and_then(|r| r.checked_add(1)) != Some(update.site_rev) ||
        !update.inactive.is_empty() || update.creation.is_some() {
        return Err(INVALID.into());
    }
    verify_unit_source(tx, reservation)?;
    let (old_index, old_frame, _, _) = bound_unit(tx, id, unit)?;
    let scope = Scope::new(&update.lease.project_id, principal)?;
    let index = staged_metadata(tx, &scope, &update.lease, &update.root, 64, now)?;
    let frame = staged_metadata(tx, &scope, &update.lease, &metadata_hash(&index, "current")?, 66, now)?;
    let reference = RecordRef::deserialize(&unit_entry(&frame, unit)?["project"]).map_err(|_| INVALID)?;
    if reference.record_type != 1 || frame["siteRev"] != update.site_rev { return Err(INVALID.into()); }
    if proof.checkout_manifest() != &hash_hex::encode(&reference.hash) { return Err(INVALID.into()); }
    verify_checkout_stage(tx, &update.lease, proof.checkout_stage())?;
    verify_unchanged_members(tx, &scope, &update.lease, &index, &frame, now)?;
    verify_checkout_semantics(old_index, old_frame, index, frame, unit)?;
    let mut read = |value: &Value| {
        proof.check_live()?;
        let reference = RecordRef::deserialize(value).map_err(|_| INVALID)?;
        frames::read_stage_record(tx, &scope, &update.lease, &reference, now)
    };
    let raw = read(&json!(reference))?;
    let manifest = super::canonical::parse_canonical_json(&raw)?;
    let target = super::agent_unit::read_head(tx, principal, reservation["targetId"].as_str().ok_or(INVALID)?)?;
    verify_checkout_manifest(&manifest, &target, reservation, &mut read)?;
    verify_checkout_graph(tx, &manifest, &target, &mut read, |hash| staged_reference(tx, &update.lease, &hash))?;
    verify_checkout_recipe(tx, principal, &manifest, &target, now)
}

const CHECKOUT_REFS: &[(&str, u16, bool)] = &[
    ("baseRoot", 2, true), ("currentRoot", 2, true), ("segments", 9, false), ("checkpoints", 9, false),
    ("workflowRefs", 9, false), ("parts", 10, false), ("baseParts", 10, false), ("workflowIndex", 10, false),
    ("baseWorkflowIndex", 10, false), ("recipes", 10, false), ("assets", 10, false), ("originals", 9, false),
    ("attachments", 9, false), ("inspection", 10, false), ("referenceAssets", 10, false), ("workflowRun", 10, false),
    ("workflowHistory", 10, false), ("skillSnapshots", 10, false), ("evidence", 10, false), ("sideRefs", 9, false),
    ("siteLink", 10, false), ("contextBundle", 10, false),
];

fn exact_fields(object: &Value, required: &[&str], optional: &[&str]) -> Result<()> {
    let fields = object.as_object().ok_or(INVALID)?;
    if required.iter().any(|key| !fields.contains_key(*key)) ||
        fields.keys().any(|key| !required.contains(&key.as_str()) && !optional.contains(&key.as_str())) {
        return Err(INVALID.into());
    }
    Ok(())
}

fn verify_checkout_manifest(manifest: &Value, head: &Value, reservation: &Value,
    read: &mut super::codec::pages::ScopedRecordReader<'_>) -> Result<()> {
    let mut required = vec!["format", "version", "mode", "sourceProjectId", "sourceRevision", "title", "baseTitle", "size", "origin",
        "expandable", "baseId", "headEditId", "latestEditId", "cursor", "latestVersion", "redo", "revision", "blockRevision"];
    let mut optional = vec!["workflowMode", "sourceFormat", "extensions", "optionalRefs"];
    for &(key, kind, needed) in CHECKOUT_REFS {
        if needed { required.push(key); } else { optional.push(key); }
        if let Some(value) = manifest.get(key) {
            let reference = RecordRef::deserialize(value).map_err(|_| INVALID)?;
            if reference.record_type != kind || reference.raw_bytes == 0 { return Err(INVALID.into()); }
            read(value)?;
        }
    }
    exact_fields(manifest, &required, &optional)?;
    // A writable Studio export can only retain empty opaque extension data.
    if manifest.get("optionalRefs").is_some_and(|refs| refs != &json!([])) { return Err(INVALID.into()); }
    if let Some(extensions) = manifest.get("extensions") {
        exact_fields(extensions, &[], &["voxelStudio.displayTitle", "voxelStudio.titleContext", "voxelStudio.baseRecipe"])?;
    }
    let count = |key: &str| manifest[key].as_u64().filter(|value| *value <= MAX_GENERATION).ok_or(INVALID);
    let (cursor, latest, redo, revision, block) = (count("cursor")?, count("latestVersion")?, count("redo")?, count("revision")?, count("blockRevision")?);
    if latest.checked_sub(cursor) != Some(redo) || revision.checked_sub(u64::from(redo > 0)).is_none_or(|rev| rev < latest) ||
        block > revision || (latest > 0) != (manifest.get("segments").is_some()) || (latest == 0 && manifest.get("workflowRefs").is_some()) ||
        (cursor == 0 && (manifest["baseRoot"] != manifest["currentRoot"] || manifest["baseTitle"] != manifest["title"] ||
            manifest["baseParts"] != manifest["parts"] || manifest["baseWorkflowIndex"] != manifest["workflowIndex"])) {
        return Err(INVALID.into());
    }
    let summary = &head["summary"];
    if manifest["format"] != "VOXPROJ6" || manifest["version"] != 6 || manifest["mode"] != "full" ||
        manifest["sourceProjectId"] != head["id"] || manifest["sourceRevision"] != head["generation"] ||
        manifest["currentRoot"] != head["refs"]["current"] || head["root"] != reservation["originalRoot"] ||
        manifest["baseRoot"] != head["refs"]["base"] || manifest["parts"] != head["refs"]["parts"] ||
        manifest["size"] != summary["size"] || manifest["expandable"].as_bool() != Some(summary["expandable"].as_bool().unwrap_or(false)) ||
        manifest.get("workflowMode") != summary.get("workflowMode") || manifest.get("sourceFormat") != summary.get("sourceFormat") ||
        manifest.get("sourceFormat").is_some_and(|_| manifest.get("originals").is_none()) ||
        ["baseId", "headEditId", "latestEditId", "cursor", "latestVersion", "revision", "blockRevision"].iter()
            .any(|field| manifest[field] != head[field]) {
        return Err(INVALID.into());
    }
    Ok(())
}


// Check the digest of exactly the submitted stage. Old Site members are retained
// independently of the sender's capture.
fn verify_checkout_stage(tx: &Transaction<'_>, lease: &Stage, expected: &Value) -> Result<()> {
    let mut statement = tx.prepare("SELECT hash FROM project_stage_records WHERE stage_id=?1 ORDER BY hash").map_err(db)?;
    let mut rows = statement.query([&lease.stage_id]).map_err(db)?;
    let mut digest = Sha256::new();
    while let Some(row) = rows.next().map_err(db)? {
        digest.update(hash_hex::encode(&frames::sql_hash(row, 0).map_err(db)?));
    }
    if expected != &hash_hex::encode(&digest.finalize().into()) { return Err(INVALID.into()); }
    Ok(())
}

fn verify_unchanged_members(tx: &Transaction<'_>, scope: &Scope, lease: &Stage, index: &Value, current: &Value,
    now: RecordTime) -> Result<()> {
    let mut frames = vec![current.clone()];
    for snapshot in index["snapshots"].as_array().ok_or(INVALID)? {
        frames.push(staged_metadata(tx, scope, lease, &metadata_hash(snapshot, "frame")?, 66, now)?);
    }
    for frame in frames {
        staged_metadata(tx, scope, lease, &metadata_hash(&frame, "plan")?, 65, now)?;
        for unit in frame["units"].as_array().ok_or(INVALID)? {
            let reference = RecordRef::deserialize(&unit["project"]).map_err(|_| INVALID)?;
            if reference.record_type != 1 { return Err(INVALID.into()); }
            frames::read_stage_record(tx, scope, lease, &reference, now)?;
        }
    }
    Ok(())
}

fn read_confirmed_record(tx: &Transaction<'_>, value: &Value) -> Result<Vec<u8>> {
    let reference = RecordRef::deserialize(value).map_err(|_| INVALID)?;
    let frame: Vec<u8> = tx.query_row("SELECT frame FROM project_records WHERE hash=?1",
        [reference.hash.as_slice()], |row| row.get(0)).map_err(db)?;
    let (_, raw) = frames::verify_frame(&frame, Some(&reference))?;
    Ok(raw)
}

fn verify_checkout_graph(tx: &Transaction<'_>, manifest: &Value, head: &Value,
    read: &mut super::codec::pages::ScopedRecordReader<'_>, staged: impl Fn(Hash) -> Result<RecordRef>) -> Result<()> {
    use super::codec::{history, pages, path};
    use super::sides::slots::{read_side_refs, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS};

    let mut steps = Vec::new();
    let mut titles = Vec::new();
    let mut checkpoints = Vec::new();
    let mut current = head["refs"]["tip"].clone();
    let mut position = head["latestVersion"].as_u64().ok_or(INVALID)?;
    if position > MAX_SIDE_REFS as u64 { return Err(INVALID.into()); }
    while !current.is_null() {
        let node = path::decode_project_path_node(&current, &read_confirmed_record(tx, &current)?)?;
        if position == 0 || node.node().position != position || head["baseId"] != node.node().base_id {
            return Err(INVALID.into());
        }
        steps.push(node.node().step.clone());
        titles.push(node.node().title.clone());
        if let Some(checkpoint) = &node.node().checkpoint { checkpoints.push(checkpoint.clone()); }
        current = node.node().previous.clone().unwrap_or(Value::Null);
        position -= 1;
    }
    if position != 0 { return Err(INVALID.into()); }
    if checkpoints.is_empty() && !head["checkpoint"].is_null() { checkpoints.push(head["checkpoint"].clone()); }
    let base = super::canonical::parse_canonical_json(&read_confirmed_record(tx, &head["refs"]["baseMetadata"])?)?;
    let mut base_checkpoint_workflow = None;
    let mut workflows = BTreeSet::new();
    let mut title = base["title"].as_str().ok_or(INVALID)?.to_owned();
    let mut cursor_title = title.clone();
    let mut title_count = 0;
    let mut title_digest = Sha256::new().chain_update(b"VSTITLECONTEXT1\0");
    compare_checkout_list(&manifest["segments"], &mut steps, 6, read, &mut |reference, _, reader| {
        let step = history::read_retained_history_step(reference, reader)?;
        if let Some(retitle) = step.metadata().entry.as_ref().and_then(|entry| entry.title.as_ref()).filter(|change| change.before != title) {
            title_digest.update(super::canonical::canonical_json(&json!([step.version(), reference, title, retitle.before]))?);
            title_count += 1;
        }
        title = titles.pop().ok_or(INVALID)?;
        if head["cursor"] == step.version() { cursor_title.clone_from(&title); }
        if let Some(delta) = &step.metadata().workflow {
            workflows.extend([delta.before, delta.after]);
        }
        Ok(())
    })?;
    verify_checkout_title(manifest, head, &cursor_title, title_count, title_digest.finalize().into())?;
    compare_checkout_list(&manifest["checkpoints"], &mut checkpoints, 7, read, &mut |reference, _, reader| {
        let checkpoint = history::read_history_checkpoint(reference, reader)?;
        let workflow = checkpoint.metadata().workflow;
        if checkpoint.version() == 0 { base_checkpoint_workflow = Some(workflow); }
        workflows.insert(workflow);
        pages::walk_directory(checkpoint.page_directory(), reader, &mut |_, page, read| pages::read_page(page, read).map(|_| ()))?;
        Ok(())
    })?;
    if !manifest["segments"].is_null() {
        let mut actual = BTreeSet::new();
        if !manifest["workflowRefs"].is_null() {
            read_side_refs(&manifest["workflowRefs"], read, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS, Some(10),
                &mut |reference, _, _| {
                    if !actual.insert(metadata_hash(reference, "hash")?) { return Err(INVALID.into()); }
                    Ok(())
                })?;
        }
        if actual != workflows || (manifest.get("workflowRefs").is_some() && actual.is_empty()) { return Err(INVALID.into()); }
    } else if !manifest["workflowRefs"].is_null() { return Err(INVALID.into()); }
    let mut base_workflow = base["workflow"].clone();
    for address in [&base_workflow, &head["refs"]["workflow"]] {
        if !address.is_null() { workflows.insert(metadata_hash(address, "hash")?); }
    }
    for hash in workflows {
        let evidence = super::sides::workflow::read_workflow(&hash_hex::encode(&hash), &mut |key| {
            let reference = staged(parse_hash(key)?)?;
            let address = json!(reference);
            Ok((address.clone(), read(&address)?))
        })?;
        if base_workflow.is_null() && base_checkpoint_workflow == Some(hash) && evidence.ownership.is_empty() &&
            evidence.external_order.is_empty() && evidence.metadata == json!({"guides":[]}) {
            base_workflow = json!(evidence.records[0]);
        }
    }
    verify_checkout_base(manifest, head, &base, &base_workflow)?;
    let size = ["width", "height", "length"].map(|field| head["summary"]["size"][field].as_i64().unwrap_or(0));
    for field in ["baseParts", "parts"] {
        if let Some(value) = manifest.get(field) {
            let reference = RecordRef::deserialize(value).map_err(|_| INVALID)?;
            frames::parts::read_project_named_parts(&reference, size, &mut |address| read(&json!(address)))?;
        }
    }
    for field in ["baseRoot", "currentRoot"] {
        pages::walk_directory(&manifest[field], read, &mut |_, page, read| pages::read_page(page, read).map(|_| ()))?;
    }
    verify_checkout_attachments(tx, manifest, head, read)
}

fn verify_checkout_title(manifest: &Value, head: &Value, timeline: &str, count: u64, digest: Hash) -> Result<()> {
    let extensions = &manifest["extensions"];
    let display = &head["summary"]["title"];
    let binding = (display != timeline).then(|| json!({"title":display, "cursor":head["cursor"],
        "headEditId":head["headEditId"], "currentRoot":head["refs"]["current"]}));
    let context = (count > 0).then(|| json!({"count":count, "sha256":hash_hex::encode(&digest)}));
    if manifest["title"] != timeline || extensions.get("voxelStudio.displayTitle") != binding.as_ref() ||
        extensions.get("voxelStudio.titleContext") != context.as_ref() { return Err(INVALID.into()); }
    Ok(())
}

fn verify_checkout_recipe(tx: &Transaction<'_>, principal: &str, manifest: &Value, head: &Value, now: RecordTime) -> Result<()> {
    let declared = manifest["extensions"].get("voxelStudio.baseRecipe");
    if manifest.get("recipes").is_none() { return if declared.is_none() { Ok(()) } else { Err(INVALID.into()) }; }
    let scope = Scope::new(head["id"].as_str().ok_or(INVALID)?, principal)?;
    // Borrow the native catalog's confirmed-reader validation without leaving
    // a durable pin or changing the publication transaction's members.
    tx.execute_batch("SAVEPOINT checkout_recipe").map_err(db)?;
    let selected = (|| {
        let pin = frames::pin_successor(tx, &scope, head, now)?;
        frames::catalog::recipe_index::current_recipe(tx, &scope, &pin, head, 0, None, now)
    })();
    tx.execute_batch("ROLLBACK TO checkout_recipe; RELEASE checkout_recipe").map_err(db)?;
    let selected = selected?;
    let expected = (!selected.is_null()).then(|| {
        let mut binding = json!({"marker":selected["marker"], "recipe":selected["recipe"]});
        for field in ["baseId", "baseRoot", "origin", "baseTitle", "baseParts", "baseWorkflowIndex"] {
            if let Some(value) = manifest.get(field) { binding[field] = value.clone(); }
        }
        binding
    });
    if declared != expected.as_ref() { return Err(INVALID.into()); }
    Ok(())
}

fn verify_checkout_base(manifest: &Value, head: &Value, base: &Value, base_workflow: &Value) -> Result<()> {
    if manifest["origin"] != base["origin"] || manifest["baseTitle"] != base["title"] ||
        manifest["baseParts"] != base["parts"] || manifest["baseWorkflowIndex"] != *base_workflow {
        return Err(INVALID.into());
    }
    let workflow = if head["cursor"] == 0 && head["refs"]["workflow"].is_null() { base_workflow } else { &head["refs"]["workflow"] };
    if manifest["workflowIndex"] != *workflow { return Err(INVALID.into()); }
    Ok(())
}

fn compare_checkout_list(root: &Value, expected: &mut Vec<Value>, record_type: u16,
    read: &mut super::codec::pages::ScopedRecordReader<'_>, verify: &mut super::sides::slots::SideRefVisitor<'_>) -> Result<()> {
    use super::sides::slots::{read_side_refs, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS};
    if expected.is_empty() { return if root.is_null() { Ok(()) } else { Err(INVALID.into()) }; }
    read_side_refs(root, read, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS, Some(record_type), &mut |address, raw, reader| {
        if expected.pop().as_ref() != Some(address) { return Err(INVALID.into()); }
        verify(address, raw, reader)
    })?;
    if !expected.is_empty() { return Err(INVALID.into()); }
    Ok(())
}

fn verify_checkout_attachments(tx: &Transaction<'_>, manifest: &Value, head: &Value,
    read: &mut super::codec::pages::ScopedRecordReader<'_>) -> Result<()> {
    use super::sides::{attachments::{read_project_attachment_descriptor, AttachmentRole}, slots::{read_side_json, MAX_SIDE_EXPANDED_BYTES}};
    let reference = Option::<RecordRef>::deserialize(&head["refs"]["attachments"]).map_err(|_| INVALID)?;
    let descriptor = read_project_attachment_descriptor(reference, &mut |address| read_confirmed_record(tx, address))?;
    let extras = descriptor.as_ref().and_then(|row| row.role(AttachmentRole::ManifestExtras))
        .map(|ref_value| read_confirmed_record(tx, &json!(ref_value)).and_then(|raw| super::canonical::parse_canonical_json(&raw)))
        .transpose()?;
    let extensions = manifest.get("extensions");
    let old_extensions = extras.as_ref().and_then(|value| value.get("extensions"));
    if manifest.get("optionalRefs") != extras.as_ref().and_then(|value| value.get("optionalRefs")) ||
        old_extensions.is_some_and(|value| value != &json!({})) ||
        extensions.is_none_or(|value| value == &json!({})) && extensions != old_extensions { return Err(INVALID.into()); }
    let names = ["assets", "attachments", "contextBundle", "evidence", "inspection", "originals", "recipes", "referenceAssets",
        "sideRefs", "siteLink", "skillSnapshots", "workflowHistory"];
    let mut roles = serde_json::Map::new();
    for role in names {
        let expected = descriptor.as_ref().and_then(|row| row.roles().find(|(key, _)| key.name() == role)).map(|(_, address)| address);
        if manifest[role] != json!(expected) { return Err(INVALID.into()); }
        if !manifest[role].is_null() { roles.insert(role.to_string(), manifest[role].clone()); }
    }
    let project = head["id"].as_str().ok_or(INVALID)?;
    let original = descriptor.as_ref().and_then(|row| row.role(AttachmentRole::WorkflowRun));
    let portable = original.map(|address| read_side_json(&json!(address),
        &mut |ref_value| read_confirmed_record(tx, ref_value), MAX_SIDE_EXPANDED_BYTES)).transpose()?;
    let original_run = portable.as_ref().and_then(|archive| {
        matches!(archive["value"]["data"]["kind"].as_str(), Some("site.workflow@1" | "site.workflow@2"))
            .then_some(&archive["value"])
    });
    let active = super::sides::active_workflow(tx, project)?;
    if let Some(original_run) = original_run {
        if !active.as_ref().is_some_and(|run| !run.archived && original_run["id"] == run.run_id &&
            original_run["originalBinding"]["runVersion"] == run.run_version) { return Err(INVALID.into()); }
    }
    match active {
        Some(run) if !run.archived => {
            let attachment = read_side_json(&manifest["workflowRun"], read, MAX_SIDE_EXPANDED_BYTES)?;
            let value = &attachment["value"];
            exact_fields(&attachment, &["kind", "value"], &[])?;
            exact_fields(value, &["id", "originalBinding", "data"], &["blobs"])?;
            if attachment["kind"] != "project.workflowRun@1" || value["id"] != run.run_id ||
                value["originalBinding"] != json!({"projectId":project, "revision":head["generation"],
                    "root":head["root"], "runVersion":run.run_version}) {
                return Err(INVALID.into());
            }
            let side = super::sides::read_project_side(tx, project,
                &super::sides::slots::SideKey { store: super::sides::slots::SideStore::WorkflowRuns, id: project.into() })?.ok_or(INVALID)?;
            verify_checkout_workflow(value, side, read)?;
        }
        Some(_) if !manifest["workflowRun"].is_null() => return Err(INVALID.into()),
        None => {
            if manifest["workflowRun"] != json!(original) { return Err(INVALID.into()); }
        }
        _ => (),
    }
    if !manifest["workflowRun"].is_null() {
        roles.insert("workflowRun".to_string(), manifest["workflowRun"].clone());
    }
    if roles.is_empty() { return Ok(()); }
    let descriptor = super::canonical::canonical_json(&json!({"tag":"project.attachments@3","roles":roles}))?;
    let record_type = 10u16;
    let address = json!(RecordRef { record_type, raw_bytes: descriptor.len() as u32,
        hash: Sha256::new().chain_update(b"VSREC1").chain_update(record_type.to_le_bytes()).chain_update(&descriptor).finalize().into() });
    let mut projected = head.clone();
    projected["refs"]["attachments"] = address.clone();
    super::sides::attachments::walk_project_attachment_after(&projected, &mut |reference| {
        if *reference == address { Ok(descriptor.clone()) } else { read(reference) }
    }, &mut super::codec::domains::NativeAttachmentCodecs)
}

fn verify_checkout_workflow(value: &Value, side: super::sides::ProjectSide, read: &mut super::codec::pages::ScopedRecordReader<'_>) -> Result<()> {
    use super::sides::slots::{read_side_json, read_side_refs, visit_side_binary, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS};
    // The newly imported target's workflow was already normalized by resume.
    // Only the addressing of its candidate binaries changes on full export.
    let mut row = side.value;
    let mut blobs = BTreeMap::new();
    let artifacts = row["run"]["artifacts"].as_object_mut().ok_or(INVALID)?;
    for candidate in artifacts.values_mut().filter_map(|artifact| artifact.get_mut("candidate")) {
        for field in ["changes", "ownership"] {
            let Some(descriptor) = candidate.get_mut(field).filter(|value| value.is_object()) else { continue; };
            let hash = metadata_hash(&descriptor["bytes"], "hash")?;
            let bytes = &side.candidates.get(&hash).ok_or(INVALID)?.bytes;
            let id = hash_hex::encode(&Sha256::digest(bytes).into());
            descriptor["bytes"] = json!({"id":id, "length":bytes.len()});
            blobs.insert(id, bytes.len() as u64);
        }
    }
    if value["data"] != json!({"kind":"site.workflow@2", "row":row}) ||
        value.get("blobs").is_some() != !blobs.is_empty() { return Err(INVALID.into()); }
    if let Some(list) = value.get("blobs") {
        read_side_refs(list, read, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS, Some(10), &mut |reference, _, read| {
            let item = read_side_json(reference, read, MAX_SIDE_EXPANDED_BYTES)?;
            exact_fields(&item, &["kind", "value"], &[])?;
            let item_value = &item["value"];
            exact_fields(item_value, &["id", "bytes"], &[])?;
            let id = item_value["id"].as_str().ok_or(INVALID)?;
            let length = blobs.remove(id).ok_or(INVALID)?;
            let mut digest = Sha256::new();
            if item["kind"] != "project.workflowBlobs.item@1" ||
                visit_side_binary(&item_value["bytes"], read, length, |chunk| { digest.update(chunk); Ok(()) })? != length ||
                hash_hex::encode(&digest.finalize().into()) != id { return Err(INVALID.into()); }
            Ok(())
        })?;
    }
    if !blobs.is_empty() { return Err(INVALID.into()); }
    Ok(())
}
