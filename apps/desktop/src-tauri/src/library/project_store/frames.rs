//! Isolated v3 storage. Native callers must establish project access before using a scope.
//! Semantic commit, replay, migration authority, and command registration live above this layer.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::library::{database_error as db, MAX_GENERATION};

pub(in crate::library) use scoped::{add_prefix, begin_prefix_build, begin_detached_prefix_build, pinned_prefix, pinned_prefix_at, prepare_layout,
    EffectiveScope, LayoutProof, PrefixPoint};
use scoped::{layout_root, Layout, Owner as LayoutOwner};

const NO_STAGE: &str = "Project stage is missing, expired, or outside the scope";
const NO_PIN: &str = "Project pin is missing, expired, or outside the scope";
const NO_RECORD: &str = "Project record is missing or outside the scope";
const BAD_HEAD: &str = "Invalid stored v3 project head";
const STALE_MIGRATION: &str = "Project migration checkpoint changed";

#[derive(Clone, Eq, PartialEq)]
pub(in crate::library) struct Scope {
    project_id: String,
    principal: String,
}

impl Scope {
    /// Construct from native authorization state. This type has no wire deserializer.
    pub(in crate::library) fn new(project_id: &str, principal: &str) -> Result<Self, String> {
        validate_id(project_id)?;
        validate_id(principal)?;
        Ok(Self { project_id: project_id.into(), principal: principal.into() })
    }
}

#[derive(Clone, Copy)]
pub(in crate::library) struct RecordTime {
    millis: i64,
}

impl RecordTime {
    pub(in crate::library) fn from_millis(millis: i64) -> Result<Self, String> {
        if !u64::try_from(millis).is_ok_and(|time| time <= MAX_GENERATION) {
            return Err("Invalid project record clock".into());
        }
        Ok(Self { millis })
    }

    pub(in crate::library) fn now() -> Result<Self, String> {
        let millis = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|err| err.to_string())?.as_millis();
        if millis > u128::from(MAX_GENERATION) {
            return Err("Invalid project record clock".into());
        }
        let millis = i64::try_from(millis).map_err(|_| "Invalid project record clock")?;
        Ok(Self { millis })
    }

    pub(in crate::library) fn refresh(self) -> Result<Self, String> {
        Self::now()
    }

    pub(in crate::library) fn millis(self) -> i64 { self.millis }

}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::library) struct Stage {
    pub stage_id: String,
    pub project_id: String,
    pub op_id: String,
    pub expires_at: i64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::library) struct Seal {
    pub stage_id: String,
    #[serde(with = "hash_hex")]
    pub root: Hash,
    #[serde(with = "hash_hex")]
    pub delta: Hash,
    pub count: u64,
    pub bytes: u64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::library) struct Expected {
    pub generation: u64,
    pub base_id: String,
    pub head_edit_id: Option<String>,
    pub revision: u64,
    pub cursor: u64,
    pub latest_edit_id: Option<String>,
    pub block_revision: u64,
    #[serde(with = "hash_hex")]
    pub root: Hash,
}

/// The fixed filename lives in a native-selected isolated app-data directory.
pub(in crate::library) fn open_isolated(data: &Path) -> Result<Connection, String> {
    let mut conn = Connection::open(data.join("archivox-2-projects-v3-isolated.sqlite3")).map_err(db)?;
    conn.busy_timeout(Duration::from_secs(5)).map_err(db)?;
    conn.pragma_update(None, "journal_mode", "WAL").map_err(db)?;
    conn.pragma_update(None, "synchronous", "FULL").map_err(db)?;
    conn.pragma_update(None, "foreign_keys", "ON").map_err(db)?;
    conn.pragma_update(None, "temp_store", "FILE").map_err(db)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db)?;
    super::schema::install_isolated(&tx)?;
    tx.commit().map_err(db)?;
    Ok(conn)
}

fn validate_id(value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 512 || value.chars().any(char::is_control) {
        return Err("Invalid project record identity".into());
    }
    Ok(())
}

fn validate_expiry(now: RecordTime, expires_at: i64) -> Result<(), String> {
    if expires_at <= now.millis || !u64::try_from(expires_at).is_ok_and(|value| (1..=MAX_GENERATION).contains(&value)) {
        return Err("Invalid project record lease expiry".into());
    }
    Ok(())
}

fn fresh_id(tx: &Transaction<'_>) -> Result<String, String> {
    tx.query_row("SELECT lower(hex(randomblob(32)))", [], |row| row.get(0)).map_err(db)
}

fn immediate(conn: &mut Connection) -> Result<Transaction<'_>, String> {
    conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db)
}

pub(in crate::library) fn begin_stage(conn: &mut Connection, scope: &Scope, op_id: &str, expires_at: i64,
    now: RecordTime) -> Result<Stage, String> {
    validate_id(op_id)?;
    validate_expiry(now, expires_at)?;
    let tx = immediate(conn)?;
    validate_expiry(now.refresh()?, expires_at)?;
    let lease = Stage {
        stage_id: fresh_id(&tx)?, project_id: scope.project_id.clone(), op_id: op_id.into(), expires_at,
    };
    insert_stage(&tx, scope, &lease)?;
    tx.commit().map_err(db)?;
    Ok(lease)
}

pub(in crate::library) fn recover_stage(conn: &mut Connection, scope: &Scope, stage_id: &str, op_id: &str,
    now: RecordTime) -> Result<(Stage, Option<Seal>), String> {
    let tx = conn.transaction().map_err(db)?;
    let now = now.refresh()?;
    let expires_at = tx.query_row(
        "SELECT expires_at, revision FROM project_stages WHERE stage_id = ?1 AND project_id = ?2 AND op_id = ?3
            AND principal = ?4 AND expires_at > ?5
            AND NOT EXISTS (SELECT 1 FROM project_closed_stages WHERE stage_id = ?1)",
        params![stage_id, scope.project_id, op_id, scope.principal, now.millis], |row| {
            read_counter(row, 1, 0)?;
            row.get(0)
        },
    ).optional().map_err(db)?.ok_or(NO_STAGE)?;
    validate_expiry(now, expires_at)?;
    let lease = Stage { stage_id: stage_id.into(), project_id: scope.project_id.clone(), op_id: op_id.into(), expires_at };
    let seal = stored_seal(&tx, stage_id)?;
    Ok((lease, seal))
}

fn insert_stage(tx: &Transaction<'_>, scope: &Scope, lease: &Stage) -> Result<(), String> {
    tx.execute(
        "INSERT INTO project_stages(stage_id, project_id, op_id, principal, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![lease.stage_id, scope.project_id, lease.op_id, scope.principal, lease.expires_at],
    ).map_err(db)?;
    Ok(())
}


fn check_stage(tx: &Transaction<'_>, scope: &Scope, lease: &Stage, now: RecordTime) -> Result<u64, String> {
    if lease.project_id != scope.project_id || validate_expiry(now, lease.expires_at).is_err() { return Err(NO_STAGE.into()); }
    tx.query_row(
        "SELECT revision FROM project_stages WHERE stage_id = ?1 AND project_id = ?2 AND op_id = ?3
            AND principal = ?4 AND expires_at = ?5
            AND NOT EXISTS (SELECT 1 FROM project_closed_stages WHERE stage_id = ?1)",
        params![lease.stage_id, scope.project_id, lease.op_id, scope.principal, lease.expires_at], |row| read_counter(row, 0, 0),
    ).optional().map_err(db)?.ok_or_else(|| NO_STAGE.into())
}

pub(in crate::library) fn renew_stage(conn: &mut Connection, scope: &Scope, lease: &Stage, expires_at: i64,
    now: RecordTime) -> Result<Stage, String> {
    validate_expiry(now, expires_at)?;
    if expires_at <= lease.expires_at { return Err("Project stage renewal must extend expiry".into()); }
    let tx = immediate(conn)?;
    check_stage(&tx, scope, lease, now.refresh()?)?;
    tx.execute("UPDATE project_stages SET expires_at = ?2 WHERE stage_id = ?1", params![lease.stage_id, expires_at]).map_err(db)?;
    tx.commit().map_err(db)?;
    Ok(Stage { expires_at, ..lease.clone() })
}

pub(in crate::library) fn cancel_stage(conn: &mut Connection, scope: &Scope, lease: &Stage, now: RecordTime) -> Result<(), String> {
    let tx = immediate(conn)?;
    finish_stage(&tx, scope, lease, now.refresh()?)?;
    tx.commit().map_err(db)
}

/// The verified semantic publisher retires the stage in its own atomic publish transaction.
pub(in crate::library) fn finish_stage(tx: &Transaction<'_>, scope: &Scope, lease: &Stage, now: RecordTime) -> Result<(), String> {
    check_stage(tx, scope, lease, now)?;
    tx.execute("DELETE FROM project_stages WHERE stage_id = ?1", [&lease.stage_id]).map_err(db)?;
    Ok(())
}

/// Invalidate all access in the publication transaction. Retire the inventory
/// later so a large staged snapshot does not cascade deletes during head CAS.
pub(in crate::library) fn defer_stage_retirement(tx: &Transaction<'_>, scope: &Scope, lease: &Stage, seal: &Seal,
    now: RecordTime) -> Result<(), String> {
    check_seal(tx, scope, lease, seal, now)?;
    tx.execute("INSERT INTO project_closed_stages VALUES (?1)", [&lease.stage_id]).map_err(db)?;
    Ok(())
}

pub(super) fn sql_hash(row: &Row<'_>, index: usize) -> rusqlite::Result<Hash> {
    let value = row.get_ref(index)?;
    let rusqlite::types::ValueRef::Blob(blob) = value else {
        return Err(rusqlite::Error::InvalidColumnType(index, "hash".into(), value.data_type()));
    };
    blob.try_into().map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Blob, Box::new(error))
    })
}

// SQLite INTEGER is signed. Counters also have the narrower v3 safe-integer range.
pub(super) fn read_counter(row: &Row<'_>, index: usize, min: u64) -> rusqlite::Result<u64> {
    let value: i64 = row.get(index)?;
    u64::try_from(value).ok().filter(|value| (min..=MAX_GENERATION).contains(value))
        .ok_or(rusqlite::Error::IntegralValueOutOfRange(index, value))
}

fn bind_counter(value: u64, min: u64) -> Result<i64, String> {
    if !(min..=MAX_GENERATION).contains(&value) {
        return Err("Project record counter is outside the supported range".into());
    }
    i64::try_from(value).map_err(|error| error.to_string())
}

fn ref_row(row: &Row<'_>) -> rusqlite::Result<RecordRef> {
    Ok(RecordRef { hash: sql_hash(row, 0)?, record_type: row.get(1)?, raw_bytes: row.get(2)? })
}

fn stored_seal(tx: &Transaction<'_>, stage_id: &str) -> Result<Option<Seal>, String> {
    tx.query_row("SELECT root, delta, count, bytes FROM project_seals WHERE stage_id = ?1", [stage_id], |row| {
        Ok(Seal { stage_id: stage_id.into(), root: sql_hash(row, 0)?, delta: sql_hash(row, 1)?,
            count: read_counter(row, 2, 1)?, bytes: read_counter(row, 3, 0)? })
    }).optional().map_err(db)
}

/// Scoped read of the immutable frame metadata, including for a hash-only stage lookup.
fn staged_member(tx: &Transaction<'_>, stage_id: &str, hash: &Hash) -> Result<Option<RecordRef>, String> {
    tx.query_row(
        "SELECT r.hash, r.record_type, r.raw_bytes FROM project_stage_records AS m
         LEFT JOIN project_records AS r USING(hash) WHERE m.stage_id = ?1 AND m.hash = ?2",
        params![stage_id, hash.as_slice()], ref_row,
    ).optional().map_err(db)
}

fn stage_ref(tx: &Transaction<'_>, stage_id: &str, hash: &Hash) -> Result<RecordRef, String> {
    staged_member(tx, stage_id, hash)?.ok_or_else(|| NO_RECORD.into())
}

fn fetch_frame(tx: &Transaction<'_>, reference: &RecordRef) -> Result<(Vec<u8>, Vec<u8>), String> {
    // Reader entry points check scoped membership before fetching a shared frame.
    let frame: Vec<u8> = tx.query_row(
        "SELECT frame FROM project_records WHERE hash = ?1 AND record_type = ?2 AND raw_bytes = ?3",
        params![reference.hash.as_slice(), reference.record_type, reference.raw_bytes], |row| row.get(0),
    ).optional().map_err(db)?.ok_or(NO_RECORD)?;
    let (_, raw) = verify_frame(&frame, Some(reference))?;
    Ok((frame, raw))
}

/// Apply an entire batch of complete u32LE-prefixed frames, or apply none of it.
pub(in crate::library) fn stage_records(conn: &mut Connection, scope: &Scope, lease: &Stage, mut frames: &[u8],
    now: RecordTime) -> Result<(), String> {
    let tx = immediate(conn)?;
    let now = now.refresh()?;
    check_stage(&tx, scope, lease, now)?;
    if stored_seal(&tx, &lease.stage_id)?.is_some() { return Err("Project stage is sealed".into()); }
    let mut changed = false;
    let batch = Txn { tx: &tx, scope, lease, seal: None, source: None, now };
    while !frames.is_empty() {
        changed |= batch.put(take_frame(&mut frames)?)?;
    }
    if changed {
        tx.execute("UPDATE project_stages SET revision = revision + 1 WHERE stage_id = ?1", [&lease.stage_id]).map_err(db)?;
    }
    check_stage(&tx, scope, lease, now.refresh()?)?;
    tx.commit().map_err(db)
}

fn stage_metadata(tx: &Transaction<'_>, stage_id: &str, mut visit: impl FnMut(RecordRef) -> Result<(), String>) -> Result<(), String> {
    let mut statement = tx.prepare(
        "SELECT m.hash, r.record_type, r.raw_bytes FROM project_stage_records AS m
         LEFT JOIN project_records AS r USING(hash) WHERE m.stage_id = ?1 ORDER BY m.hash",
    ).map_err(db)?;
    let mut rows = statement.query([stage_id]).map_err(db)?;
    while let Some(row) = rows.next().map_err(db)? {
        let reference = ref_row(row).map_err(db)?;
        reference.validate()?;
        visit(reference)?;
    }
    Ok(())
}

pub(in crate::library) fn visit_stage_metadata(tx: &Transaction<'_>, scope: &Scope, lease: &Stage, now: RecordTime,
    visit: impl FnMut(RecordRef) -> Result<(), String>) -> Result<(), String> {
    check_stage(tx, scope, lease, now)?;
    stage_metadata(tx, &lease.stage_id, visit)
}

fn matching_delta(seal: Seal, delta: &Hash) -> Result<Seal, String> {
    if seal.delta != *delta { return Err("Project stage already sealed with a different delta".into()); }
    Ok(seal)
}

pub(in crate::library) fn seal_stage(conn: &mut Connection, scope: &Scope, lease: &Stage, delta: &Hash,
    clock: impl Fn() -> Result<RecordTime, String>) -> Result<Seal, String> {
    // Scan only the stage index in a read snapshot, outside the publishing write lock.
    let (revision, seal) = {
        let tx = conn.transaction().map_err(db)?;
        let now = clock()?;
        let revision = check_stage(&tx, scope, lease, now)?;
        if let Some(seal) = stored_seal(&tx, &lease.stage_id)? { return matching_delta(seal, delta); }
        let mut accumulator = SealRows::new(*delta);
        stage_metadata(&tx, &lease.stage_id, |reference| {
            fetch_frame(&tx, &reference)?;
            accumulator.add(reference)
        })?;
        let (root, count, bytes) = accumulator.finish()?;
        (revision, Seal { stage_id: lease.stage_id.clone(), root, delta: *delta, count, bytes })
    };
    let tx = immediate(conn)?;
    if check_stage(&tx, scope, lease, clock()?)? != revision { return Err("Project stage changed while sealing".into()); }
    if let Some(seal) = stored_seal(&tx, &lease.stage_id)? { return matching_delta(seal, delta); }
    let count = bind_counter(seal.count, 1)?;
    let bytes = bind_counter(seal.bytes, 0)?;
    tx.execute("INSERT INTO project_seals VALUES (?1, ?2, ?3, ?4, ?5)",
        params![seal.stage_id, seal.root.as_slice(), seal.delta.as_slice(), count, bytes],
    ).map_err(db)?;
    tx.commit().map_err(db)?;
    Ok(seal)
}

pub(in crate::library) fn check_seal(tx: &Transaction<'_>, scope: &Scope, lease: &Stage, seal: &Seal, now: RecordTime) -> Result<(), String> {
    check_stage(tx, scope, lease, now)?;
    if stored_seal(tx, &lease.stage_id)?.as_ref() != Some(seal) { return Err("Project stage seal mismatch".into()); }
    Ok(())
}

pub(in crate::library) fn read_stage_record(tx: &Transaction<'_>, scope: &Scope, lease: &Stage, reference: &RecordRef,
    now: RecordTime) -> Result<Vec<u8>, String> {
    check_stage(tx, scope, lease, now)?;
    if stage_ref(tx, &lease.stage_id, &reference.hash)? != *reference { return Err(NO_RECORD.into()); }
    fetch_frame(tx, reference).map(|(_, raw)| raw)
}

pub(in crate::library) fn lookup_stage_workflow(tx: &Transaction<'_>, scope: &Scope, lease: &Stage, hash: &Hash,
    now: RecordTime) -> Result<(RecordRef, Vec<u8>), String> {
    check_stage(tx, scope, lease, now)?;
    workflow_record(tx, stage_ref(tx, &lease.stage_id, hash)?)
}

fn workflow_record(tx: &Transaction<'_>, reference: RecordRef) -> Result<(RecordRef, Vec<u8>), String> {
    if reference.record_type != 10 { return Err("Project workflow lookup requires a type-10 record".into()); }
    let (_, raw) = fetch_frame(tx, &reference)?;
    Ok((reference, raw))
}

// Persistent binary radix tree. Each branch stores the first differing hash bit.
// A membership edit copies at most one search path. A pin or fork retains one root.
enum Node {
    Leaf(RecordRef),
    Branch { bit: u8, left: i64, right: i64 },
}

fn node(tx: &Transaction<'_>, id: i64) -> Result<Node, String> {
    tx.query_row(
        "SELECT hash, record_type, raw_bytes, bit, left_id, right_id FROM project_scope_nodes WHERE id = ?1",
        [id], |row| match row.get::<_, Option<u8>>(3)? {
            Some(bit) => Ok(Node::Branch { bit, left: row.get(4)?, right: row.get(5)? }),
            None => ref_row(row).map(Node::Leaf),
        },
    ).map_err(db)
}

fn goes_right(hash: &Hash, bit: u8) -> bool {
    let bit = usize::from(bit);
    hash[bit / 8] & (0x80 >> (bit % 8)) != 0
}

struct BranchStep {
    bit: u8,
    right: bool,
    sibling: i64,
}

struct Search {
    leaf: RecordRef,
    path: Vec<BranchStep>,
}

fn search(tx: &Transaction<'_>, root: i64, hash: &Hash) -> Result<Search, String> {
    let mut id = root;
    let mut path: Vec<BranchStep> = Vec::new();
    loop {
        match node(tx, id)? {
            Node::Leaf(leaf) => return Ok(Search { leaf, path }),
            Node::Branch { bit, left, right } => {
                if path.last().is_some_and(|step| step.bit >= bit) { return Err("Invalid project scope branch".into()); }
                let choose_right = goes_right(hash, bit);
                let (child, sibling) = if choose_right { (right, left) } else { (left, right) };
                path.push(BranchStep { bit, right: choose_right, sibling });
                id = child;
            }
        }
    }
}

fn find_member(tx: &Transaction<'_>, root: i64, hash: &Hash) -> Result<Option<RecordRef>, String> {
    // Reads follow the same key path without materializing any sibling paths.
    let mut parent_bit = None;
    let mut id = root;
    loop {
        match node(tx, id)? {
            Node::Leaf(reference) if reference.hash == *hash => {
                reference.validate()?;
                return Ok(Some(reference));
            }
            Node::Leaf(_) => return Ok(None),
            Node::Branch { bit, left, right } => {
                if parent_bit.is_some_and(|prior| prior >= bit) { return Err("Invalid project scope branch".into()); }
                parent_bit = Some(bit);
                id = if goes_right(hash, bit) { right } else { left };
            }
        }
    }
}

fn member(tx: &Transaction<'_>, root: i64, hash: &Hash) -> Result<RecordRef, String> {
    find_member(tx, root, hash)?.ok_or_else(|| NO_RECORD.into())
}

fn layout_member(tx: &Transaction<'_>, root: i64, layout: Option<Layout>, hash: &Hash) -> Result<RecordRef, String> {
    for root in std::iter::once(root).chain(layout.into_iter().flat_map(Layout::roots)) {
        if let Some(reference) = find_member(tx, root, hash)? { return Ok(reference); }
    }
    Err(NO_RECORD.into())
}

fn insert_node(tx: &Transaction<'_>, node: Node) -> Result<i64, String> {
    match node {
        Node::Leaf(reference) => tx.execute(
            "INSERT INTO project_scope_nodes(hash, record_type, raw_bytes) VALUES (?1, ?2, ?3)",
            params![reference.hash.as_slice(), reference.record_type, reference.raw_bytes],
        ),
        Node::Branch { bit, left, right } => tx.execute(
            "INSERT INTO project_scope_nodes(bit, left_id, right_id) VALUES (?1, ?2, ?3)", params![bit, left, right],
        ),
    }.map_err(db)?;
    Ok(tx.last_insert_rowid())
}

fn with_child(tx: &Transaction<'_>, step: BranchStep, child: i64) -> Result<i64, String> {
    let (left, right) = if step.right { (step.sibling, child) } else { (child, step.sibling) };
    insert_node(tx, Node::Branch { bit: step.bit, left, right })
}

fn differing_bit(first: &Hash, second: &Hash) -> Option<u8> {
    first.iter().zip(second).enumerate().find_map(|(index, (&a, &b))| {
        let difference = a ^ b;
        (difference != 0).then(|| (index * 8 + difference.leading_zeros() as usize) as u8)
    })
}

fn add_member(tx: &Transaction<'_>, root: Option<i64>, reference: RecordRef) -> Result<i64, String> {
    let Some(root) = root else { return insert_node(tx, Node::Leaf(reference)); };
    let prior = search(tx, root, &reference.hash)?;
    let Some(bit) = differing_bit(&prior.leaf.hash, &reference.hash) else {
        return if prior.leaf == reference { Ok(root) } else { Err("Project scope reference mismatch".into()) };
    };
    let mut id = root;
    let mut above = Vec::new();
    for step in prior.path {
        if step.bit >= bit { break; }
        let Node::Branch { left, right, .. } = node(tx, id)? else { return Err("Invalid project scope path".into()); };
        id = if step.right { right } else { left };
        above.push(step);
    }
    let leaf = insert_node(tx, Node::Leaf(reference))?;
    id = with_child(tx, BranchStep { bit, right: goes_right(&reference.hash, bit), sibling: id }, leaf)?;
    for step in above.into_iter().rev() { id = with_child(tx, step, id)?; }
    Ok(id)
}

fn remove_member(tx: &Transaction<'_>, root: Option<i64>, reference: RecordRef) -> Result<Option<i64>, String> {
    let mut prior = search(tx, root.ok_or(NO_RECORD)?, &reference.hash)?;
    if prior.leaf != reference { return Err(NO_RECORD.into()); }
    let Some(last) = prior.path.pop() else { return Ok(None); };
    let mut id = last.sibling;
    for step in prior.path.into_iter().rev() { id = with_child(tx, step, id)?; }
    Ok(Some(id))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HeadRefs {
    current: RecordRef,
    base: RecordRef,
    tip: Option<RecordRef>,
    cursor_node: Option<RecordRef>,
    parts: Option<RecordRef>,
    workflow: Option<RecordRef>,
    base_metadata: RecordRef,
    attachments: Option<RecordRef>,
}

impl HeadRefs {
    fn slots(&self) -> [(&'static str, Option<RecordRef>, u16); 8] {
        [
            ("attachments", self.attachments, 10), ("base", Some(self.base), 2),
            ("baseMetadata", Some(self.base_metadata), 10), ("current", Some(self.current), 2),
            ("cursorNode", self.cursor_node, 10), ("parts", self.parts, 10),
            ("tip", self.tip, 10), ("workflow", self.workflow, 10),
        ]
    }
}

const EXPECTED_KEYS: [&str; 8] = ["generation", "baseId", "headEditId", "revision", "cursor", "latestEditId", "blockRevision", "root"];

fn expected_token(head: &Value) -> Result<Expected, String> {
    let mut fields = serde_json::Map::new();
    for key in EXPECTED_KEYS { fields.insert(key.into(), head.get(key).ok_or(BAD_HEAD)?.clone()); }
    let token: Expected = serde_json::from_value(Value::Object(fields)).map_err(|_| BAD_HEAD)?;
    if token.generation == 0 || token.generation > MAX_GENERATION || token.revision > MAX_GENERATION ||
        token.cursor > token.revision || token.block_revision > token.revision ||
        (token.cursor == 0) != token.head_edit_id.is_none() || (token.cursor != 0 && token.latest_edit_id.is_none()) ||
        (token.head_edit_id != token.latest_edit_id && token.revision - token.cursor < 2)
    { return Err(BAD_HEAD.into()); }
    if !history_id(&token.base_id) || [&token.head_edit_id, &token.latest_edit_id].into_iter().flatten().any(|id| !history_id(id)) {
        return Err(BAD_HEAD.into());
    }
    Ok(token)
}

fn manifest_text(value: &str) -> bool {
    // ECMAScript trim's whitespace set also includes BOM and excludes NEL (U+0085).
    !value.contains('\0') && !value.trim_matches(|ch: char| (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}').is_empty()
}

fn history_id(value: &str) -> bool {
    if !manifest_text(value) { return false; }
    match value.encode_utf16().count() {
        1..=512 => true,
        513..=529 => value.rsplit_once(':').is_some_and(|(prefix, suffix)| {
            prefix.encode_utf16().count() <= 512 && manifest_text(prefix) &&
                suffix.parse::<u64>().is_ok_and(|counter| counter <= MAX_GENERATION && counter.to_string() == suffix)
        }),
        _ => false,
    }
}

fn decode_hash(value: &Value) -> Result<Hash, String> {
    #[derive(Deserialize)]
    struct Hex(#[serde(with = "hash_hex")] Hash);
    serde_json::from_value::<Hex>(value.clone()).map(|hex| hex.0).map_err(|_| BAD_HEAD.into())
}

fn safe_count(value: &Value, min: u64) -> bool {
    value.as_u64().is_some_and(|count| (min..=MAX_GENERATION).contains(&count))
}

fn validate_summary(summary: &Value) -> Result<(), String> {
    let fields = summary.as_object().ok_or(BAD_HEAD)?;
    let size = summary["size"].as_object().ok_or(BAD_HEAD)?;
    if !summary["title"].as_str().is_some_and(|title| !title.is_empty() && title.encode_utf16().count() <= 1024) ||
        !safe_count(&summary["updated"], 0) || size.len() != 3 ||
        !["width", "height", "length"].iter().all(|axis| size.get(*axis).is_some_and(|value| safe_count(value, 1)))
    { return Err(BAD_HEAD.into()); }
    for (key, value) in fields {
        let valid = match key.as_str() {
            "title" | "size" | "updated" => true,
            "expandable" | "archived" => value.is_boolean(),
            "workflowMode" => matches!(value.as_str(), Some("free" | "strict_replication")),
            "sourceFormat" => matches!(value.as_str(), Some("schem" | "litematic" | "nbt" | "schematic")),
            "origin" => value.as_object().is_some_and(|fields| fields.len() == 2) &&
                value["projectId"].as_str().is_some_and(|id| validate_id(id).is_ok()) && safe_count(&value["revision"], 0),
            _ => false,
        };
        if !valid { return Err(BAD_HEAD.into()); }
    }
    Ok(())
}

fn canonical_ref(reference: Option<RecordRef>) -> String {
    match reference {
        None => "null".into(),
        Some(reference) => format!(r#"{{"hash":"{}","rawBytes":{},"type":{}}}"#,
            hash_hex::encode(&reference.hash), reference.raw_bytes, reference.record_type),
    }
}

struct HeadIndex {
    token: Option<Expected>,
    generation: u64,
    anchors: Vec<RecordRef>,
}

fn parse_head(project_id: &str, payload: &str) -> Result<HeadIndex, String> {
    let head: Value = serde_json::from_str(payload).map_err(|_| BAD_HEAD)?;
    if head["formatVersion"].as_u64() != Some(3) || head["id"].as_str() != Some(project_id) {
        return Err(BAD_HEAD.into());
    }
    if head["kind"].as_str() == Some("tombstone") {
        let generation = head["generation"].as_u64().filter(|value| (1..=MAX_GENERATION).contains(value)).ok_or(BAD_HEAD)?;
        let reference: RecordRef = serde_json::from_value(head["tombstone"].clone()).map_err(|_| BAD_HEAD)?;
        check_anchor(reference, 10)?;
        if head.as_object().is_none_or(|fields| fields.len() != 5) { return Err(BAD_HEAD.into()); }
        return Ok(HeadIndex { token: None, generation, anchors: vec![reference] });
    }
    let token = expected_token(&head)?;
    let latest = head["latestVersion"].as_u64().ok_or(BAD_HEAD)?;
    let at_tip = token.cursor == latest;
    let base_root = decode_hash(&head["baseRoot"])?;
    let refs: HeadRefs = serde_json::from_value(head["refs"].clone()).map_err(|_| BAD_HEAD)?;
    let checkpoint: Option<RecordRef> = serde_json::from_value(head.get("checkpoint").ok_or(BAD_HEAD)?.clone()).map_err(|_| BAD_HEAD)?;
    if head.as_object().is_none_or(|fields| fields.len() != 17) ||
        head["refs"].as_object().is_none_or(|fields| fields.len() != 8) ||
        token.root != refs.current.hash || base_root != refs.base.hash ||
        (token.root == base_root && refs.current != refs.base) || (token.cursor == 0 && token.root != base_root) ||
        latest < token.cursor || latest > token.revision.saturating_sub(u64::from(!at_tip)) ||
        (latest == 0) != token.latest_edit_id.is_none() || (latest == 0) != refs.tip.is_none() ||
        (token.cursor == 0) != refs.cursor_node.is_none() || at_tip != (token.latest_edit_id == token.head_edit_id) ||
        at_tip != (refs.tip.map(|r| r.hash) == refs.cursor_node.map(|r| r.hash)) || (at_tip && refs.tip != refs.cursor_node)
    { return Err(BAD_HEAD.into()); }
    validate_summary(&head["summary"])?;
    validate_id(head["lineage"].as_str().ok_or(BAD_HEAD)?)?;
    let mut anchors = Vec::new();
    if let Some(reference) = checkpoint { check_anchor(reference, 7)?; anchors.push(reference); }
    let mut digest = Sha256::new();
    digest.update(b"VSHEADREF3");
    digest.update(b"{\"checkpoint\":");
    digest.update(canonical_ref(checkpoint).as_bytes());
    digest.update(b",\"refs\":{");
    for (index, (key, reference, record_type)) in refs.slots().into_iter().enumerate() {
        if let Some(reference) = reference { check_anchor(reference, record_type)?; anchors.push(reference); }
        if index != 0 { digest.update(b","); }
        let value = canonical_ref(reference);
        digest.update(format!("\"{key}\":{value}").as_bytes());
    }
    digest.update(b"}}");
    let actual: Hash = digest.finalize().into();
    if actual != decode_hash(&head["refsDigest"])? { return Err(BAD_HEAD.into()); }
    Ok(HeadIndex { generation: token.generation, token: Some(token), anchors })
}

fn check_anchor(reference: RecordRef, record_type: u16) -> Result<(), String> {
    reference.validate()?;
    if reference.record_type != record_type || reference.raw_bytes == 0 { return Err(BAD_HEAD.into()); }
    Ok(())
}

fn check_anchors(tx: &Transaction<'_>, root: i64, layout: Option<Layout>, index: &HeadIndex, verify_bytes: bool) -> Result<(), String> {
    let mut checked = BTreeMap::new();
    for reference in &index.anchors {
        if let Some(prior) = checked.insert(reference.hash, *reference) {
            if prior != *reference { return Err(BAD_HEAD.into()); }
            continue;
        }
        if layout_member(tx, root, layout, &reference.hash)? != *reference { return Err(NO_RECORD.into()); }
        if verify_bytes { fetch_frame(tx, reference)?; }
    }
    Ok(())
}

#[derive(Debug, Eq, PartialEq)]
struct HeadRow {
    payload: String,
    root: i64,
    generation: u64,
    tombstone: bool,
    layout: Option<Layout>,
}

fn head_row(tx: &Transaction<'_>, project_id: &str) -> Result<Option<HeadRow>, String> {
    let layout = scoped::load(tx, LayoutOwner::Head(project_id))?;
    tx.query_row("SELECT head, scope_root, generation, tombstone FROM project_heads_v3 WHERE project_id = ?1",
        [project_id], |row| Ok(HeadRow {
            payload: row.get(0)?, root: row.get(1)?, generation: read_counter(row, 2, 1)?, tombstone: row.get(3)?, layout,
        }),
    ).optional().map_err(db)
}

fn verify_head(tx: &Transaction<'_>, project_id: &str, head: &HeadRow) -> Result<HeadIndex, String> {
    let index = parse_head(project_id, &head.payload)?;
    if index.generation != head.generation || index.token.is_none() != head.tombstone { return Err(BAD_HEAD.into()); }
    if let Some(layout) = head.layout {
        if head.tombstone || layout_root(tx, layout)? != head.root { return Err(BAD_HEAD.into()); }
        scoped::check_layout_head(tx, layout, &head.payload)?;
    }
    check_anchors(tx, head.root, head.layout, &index, true)?;
    Ok(index)
}

/// Includes a physical tombstone for vacancy/CAS. Callers apply live visibility rules separately.
pub(in crate::library) fn read_head(tx: &Transaction<'_>, scope: &Scope) -> Result<Option<String>, String> {
    let Some(head) = head_row(tx, &scope.project_id)? else { return Ok(None); };
    verify_head(tx, &scope.project_id, &head)?;
    Ok(Some(head.payload))
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(in crate::library) struct PinSnapshot {
    pub pin_id: String,
    pub head: String,
    pub expected: Expected,
    pub expires_at: i64,
    root: i64,
    layout: Option<Layout>,
}

pub(in crate::library) fn pin_head(conn: &mut Connection, scope: &Scope, expected: &Expected, expires_at: i64,
    clock: impl Fn() -> Result<RecordTime, String>) -> Result<PinSnapshot, String> {
    let head = {
        let tx = conn.transaction().map_err(db)?;
        let head = head_row(&tx, &scope.project_id)?.ok_or(NO_PIN)?;
        let index = verify_head(&tx, &scope.project_id, &head)?;
        if index.token.as_ref() != Some(expected) { return Err("Project head changed before pin".into()); }
        head
    };
    let tx = immediate(conn)?;
    validate_expiry(clock()?, expires_at)?;
    if head_row(&tx, &scope.project_id)?.as_ref() != Some(&head) { return Err("Project head changed before pin".into()); }
    let pin = insert_pin(&tx, scope, head, expected.clone(), expires_at)?;
    tx.commit().map_err(db)?;
    Ok(pin)
}

fn insert_pin(tx: &Transaction<'_>, scope: &Scope, head: HeadRow, expected: Expected, expires_at: i64) -> Result<PinSnapshot, String> {
    let pin_id = fresh_id(tx)?;
    tx.execute("INSERT INTO project_pins VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![pin_id, scope.project_id, scope.principal, expires_at, head.payload, head.root],
    ).map_err(db)?;
    scoped::store(tx, LayoutOwner::Pin(&pin_id), head.layout)?;
    Ok(PinSnapshot { pin_id, head: head.payload, expected, expires_at, root: head.root, layout: head.layout })
}

/// Retain a verified after-head in the caller's publication or recovery transaction.
pub(in crate::library) fn pin_successor(tx: &Transaction<'_>, scope: &Scope, next: &Value, now: RecordTime) -> Result<PinSnapshot, String> {
    let head = head_row(tx, &scope.project_id)?.ok_or(NO_PIN)?;
    if serde_json::from_str::<Value>(&head.payload).map_err(|_| NO_PIN)? != *next { return Err(NO_PIN.into()); }
    let index = verify_head(tx, &scope.project_id, &head)?;
    let expires_at = now.millis().checked_add(crate::library::project_store::bridge::PIN_MS).ok_or(NO_PIN)?;
    validate_expiry(now, expires_at)?;
    insert_pin(tx, scope, head, index.token.ok_or(NO_PIN)?, expires_at)
}

fn pin_root(tx: &Transaction<'_>, scope: &Scope, pin_id: &str, now: RecordTime) -> Result<i64, String> {
    let (root, expires_at) = tx.query_row(
        "SELECT scope_root, expires_at FROM project_pins WHERE pin_id = ?1 AND project_id = ?2 AND principal = ?3 AND expires_at > ?4",
        params![pin_id, scope.project_id, scope.principal, now.millis], |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional().map_err(db)?.ok_or(NO_PIN)?;
    validate_expiry(now, expires_at)?;
    Ok(root)
}

pub(in crate::library) fn pin_snapshot(tx: &Transaction<'_>, scope: &Scope, pin_id: &str, now: RecordTime) -> Result<PinSnapshot, String> {
    let (head, root, expires_at): (String, i64, i64) = tx.query_row(
        "SELECT head, scope_root, expires_at FROM project_pins WHERE pin_id = ?1 AND project_id = ?2 AND principal = ?3 AND expires_at > ?4",
        params![pin_id, scope.project_id, scope.principal, now.millis], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).optional().map_err(db)?.ok_or(NO_PIN)?;
    validate_expiry(now, expires_at)?;
    let expected = parse_head(&scope.project_id, &head)?.token.ok_or(NO_PIN)?;
    let layout = scoped::load(tx, LayoutOwner::Pin(pin_id))?;
    Ok(PinSnapshot { pin_id: pin_id.into(), head, expected, expires_at, root, layout })
}

pub(in crate::library) fn renew_pin(conn: &mut Connection, scope: &Scope, pin_id: &str, expires_at: i64,
    now: RecordTime) -> Result<(), String> {
    validate_expiry(now, expires_at)?;
    let tx = immediate(conn)?;
    let now = now.refresh()?;
    validate_expiry(now, expires_at)?;
    let updated = tx.execute("UPDATE project_pins SET expires_at = ?1
        WHERE pin_id = ?2 AND project_id = ?3 AND principal = ?4 AND expires_at > ?5 AND expires_at < ?1",
        params![expires_at, pin_id, scope.project_id, scope.principal, now.millis],
    ).map_err(db)?;
    if updated == 0 { return Err(NO_PIN.into()); }
    tx.commit().map_err(db)
}

pub(in crate::library) fn release_pin(conn: &mut Connection, scope: &Scope, pin_id: &str) -> Result<bool, String> {
    let tx = immediate(conn)?;
    let removed = tx.execute("DELETE FROM project_pins WHERE pin_id = ?1 AND project_id = ?2 AND principal = ?3",
        params![pin_id, scope.project_id, scope.principal],
    ).map_err(db)?;
    tx.commit().map_err(db)?;
    Ok(removed != 0)
}

fn read_layout_member(tx: &Transaction<'_>, root: i64, layout: Option<Layout>, reference: &RecordRef) -> Result<Vec<u8>, String> {
    if layout_member(tx, root, layout, &reference.hash)? != *reference { return Err(NO_RECORD.into()); }
    fetch_frame(tx, reference).map(|(_, raw)| raw)
}

pub(in crate::library) fn read_pin_record(tx: &Transaction<'_>, scope: &Scope, pin_id: &str, reference: &RecordRef,
    now: RecordTime) -> Result<Vec<u8>, String> {
    let root = pin_root(tx, scope, pin_id, now)?;
    read_layout_member(tx, root, scoped::load(tx, LayoutOwner::Pin(pin_id))?, reference)
}

pub(in crate::library) fn lookup_pin_workflow(tx: &Transaction<'_>, scope: &Scope, pin_id: &str, hash: &Hash,
    now: RecordTime) -> Result<(RecordRef, Vec<u8>), String> {
    let root = pin_root(tx, scope, pin_id, now)?;
    workflow_record(tx, layout_member(tx, root, scoped::load(tx, LayoutOwner::Pin(pin_id))?, hash)?)
}

/// Returns each verified raw payload preceded by its u32LE raw length, in request order.
pub(in crate::library) fn read_records(conn: &Connection, scope: &Scope, pin_id: &str, refs: &[RecordRef], now: RecordTime)
    -> Result<Vec<u8>, String> {
    let tx = conn.unchecked_transaction().map_err(db)?;
    let mut bytes = Vec::new();
    visit_pin_records(&tx, scope, pin_id, refs, now.refresh()?, |reference, raw| {
        bytes.extend_from_slice(&reference.raw_bytes.to_le_bytes());
        bytes.extend_from_slice(&raw);
        Ok(())
    })?;
    Ok(bytes)
}

pub(in crate::library) fn visit_pin_records(tx: &Transaction<'_>, scope: &Scope, pin_id: &str, refs: &[RecordRef],
    now: RecordTime, mut visit: impl FnMut(RecordRef, Vec<u8>) -> Result<(), String>) -> Result<(), String> {
    let root = pin_root(tx, scope, pin_id, now)?;
    let layout = scoped::load(tx, LayoutOwner::Pin(pin_id))?;
    for reference in refs { visit(*reference, read_layout_member(tx, root, layout, reference)?)?; }
    Ok(())
}

fn next_member(tx: &Transaction<'_>, stack: &mut Vec<(i64, Option<u8>)>) -> Result<Option<RecordRef>, String> {
    while let Some((id, parent_bit)) = stack.pop() {
        match node(tx, id)? {
            Node::Leaf(reference) => {
                reference.validate()?;
                return Ok(Some(reference));
            }
            Node::Branch { bit, left, right } => {
                if parent_bit.is_some_and(|parent| parent >= bit) { return Err("Invalid project scope branch".into()); }
                stack.push((right, Some(bit)));
                stack.push((left, Some(bit)));
            }
        }
    }
    Ok(None)
}

pub(in crate::library) fn visit_pin_metadata(tx: &Transaction<'_>, scope: &Scope, pin_id: &str, now: RecordTime,
    mut visit: impl FnMut(RecordRef) -> Result<(), String>) -> Result<(), String> {
    let root = pin_root(tx, scope, pin_id, now)?;
    let layout = scoped::load(tx, LayoutOwner::Pin(pin_id))?;
    let mut cursors = std::iter::once(root).chain(layout.into_iter().flat_map(Layout::roots))
        .map(|root| {
            let mut stack = vec![(root, None)];
            Ok((next_member(tx, &mut stack)?, stack))
        }).collect::<Result<Vec<_>, String>>()?;
    while let Some(reference) = cursors.iter().filter_map(|(next, _)| *next).min_by_key(|next| next.hash) {
        for (next, stack) in &mut cursors {
            if next.is_some_and(|value| value.hash == reference.hash) {
                if *next != Some(reference) { return Err("Conflicting scoped reference".into()); }
                *next = next_member(tx, stack)?;
                if next.is_some_and(|value| value.hash <= reference.hash) { return Err("Invalid project scope leaf order".into()); }
            }
        }
        visit(reference)?;
    }
    Ok(())
}

#[derive(Debug, Eq, PartialEq)]
pub(in crate::library) struct ScopeBuild {
    stage_id: String,
    id: String,
    prior_pin: Option<String>,
    root: Option<i64>,
    revision: u64,
}

pub(in crate::library) enum ScopeSeed<'a> {
    Empty,
    Inherit(&'a PinSnapshot),
    SelectFrom(&'a PinSnapshot),
    Migration(&'a MigrationCheckpoint),
}

pub(in crate::library) fn begin_scope_build(conn: &mut Connection, scope: &Scope, lease: &Stage, seal: &Seal,
    seed: ScopeSeed<'_>, now: RecordTime) -> Result<ScopeBuild, String> {
    let tx = immediate(conn)?;
    let now = now.refresh()?;
    check_seal(&tx, scope, lease, seal, now)?;
    let (prior, root) = match seed {
        ScopeSeed::Empty => (None, None),
        ScopeSeed::Inherit(pin) if pin.layout.is_none() => (Some(pin), Some(pin.root)),
        ScopeSeed::Inherit(_) => return Err("Indexed project membership requires a selected prefix".into()),
        ScopeSeed::SelectFrom(pin) => (Some(pin), None),
        ScopeSeed::Migration(checkpoint) => {
            check_migration_checkpoint(&tx, scope, Some(checkpoint))?;
            (None, checkpoint.root)
        }
    };
    let build = start_build(&tx, scope, lease, seal, prior, root, now)?;
    tx.commit().map_err(db)?;
    Ok(build)
}

fn start_build(tx: &Transaction<'_>, scope: &Scope, lease: &Stage, seal: &Seal, prior: Option<&PinSnapshot>,
    root: Option<i64>, now: RecordTime) -> Result<ScopeBuild, String> {
    check_seal(tx, scope, lease, seal, now)?;
    if let Some(pin) = prior {
        if pin_snapshot(tx, scope, &pin.pin_id, now)? != *pin { return Err(NO_PIN.into()); }
    }
    let build = ScopeBuild { stage_id: lease.stage_id.clone(), id: fresh_id(tx)?,
        prior_pin: prior.map(|pin| pin.pin_id.clone()), root, revision: 0 };
    let revision = bind_counter(build.revision, 0)?;
    tx.execute("INSERT INTO project_scope_builds VALUES (?1, ?2, ?3, ?4, ?5)",
        params![build.stage_id, build.id, build.prior_pin, build.root, revision],
    ).map_err(db)?;
    Ok(build)
}

/// Refresh a private membership work-in-progress after restart or a lost acknowledgment.
pub(in crate::library) fn recover_scope_build(tx: &Transaction<'_>, scope: &Scope, lease: &Stage, seal: &Seal,
    build_id: &str, now: RecordTime) -> Result<ScopeBuild, String> {
    check_seal(tx, scope, lease, seal, now)?;
    load_build(tx, scope, &lease.stage_id, build_id, now)
}

impl ScopeBuild {
    pub(in crate::library) fn id(&self) -> &str { &self.id }

    pub(in crate::library) fn contains(&self, tx: &Transaction<'_>, reference: RecordRef) -> Result<bool, String> {
        match self.find(tx, &reference.hash)? {
            Some(found) if found != reference => Err(NO_RECORD.into()),
            found => Ok(found.is_some()),
        }
    }

    pub(in crate::library) fn find(&self, tx: &Transaction<'_>, hash: &Hash) -> Result<Option<RecordRef>, String> {
        self.root.map(|root| find_member(tx, root, hash)).transpose().map(Option::flatten)
    }
}

fn load_build(tx: &Transaction<'_>, scope: &Scope, stage_id: &str, build_id: &str, now: RecordTime)
    -> Result<ScopeBuild, String> {
    let build = tx.query_row("SELECT prior_pin, scope_root, revision FROM project_scope_builds WHERE stage_id = ?1 AND build_id = ?2",
        params![stage_id, build_id], |row| Ok(ScopeBuild {
            stage_id: stage_id.into(), id: build_id.into(), prior_pin: row.get(0)?, root: row.get(1)?,
            revision: read_counter(row, 2, 0)?,
        }),
    ).optional().map_err(db)?.ok_or("Missing project scope build")?;
    if let Some(pin) = &build.prior_pin { pin_root(tx, scope, pin, now)?; }
    Ok(build)
}

fn check_build(tx: &Transaction<'_>, scope: &Scope, lease: &Stage, seal: &Seal, build: &ScopeBuild,
    now: RecordTime) -> Result<(), String> {
    let current = recover_scope_build(tx, scope, lease, seal, &build.id, now)?;
    if current != *build { return Err("Project scope build changed".into()); }
    Ok(())
}

#[derive(Clone, Copy)]
pub(in crate::library) enum MembershipChange {
    AddStaged(RecordRef),
    AddPrior(RecordRef),
    Remove(RecordRef),
}

/// A scoped SQLite transaction. A staged hit must match the full address.
/// Only missing hashes can fall through to the prior (or detached) pin.
pub(in crate::library) struct Txn<'a> {
    tx: &'a Transaction<'a>,
    scope: &'a Scope,
    lease: &'a Stage,
    seal: Option<&'a Seal>,
    source: Option<(&'a Scope, &'a PinSnapshot)>,
    now: RecordTime,
}

impl<'a> Txn<'a> {
    pub(in crate::library) fn sealed(tx: &'a Transaction<'a>, scope: &'a Scope, lease: &'a Stage, seal: &'a Seal,
        source: Option<(&'a Scope, &'a PinSnapshot)>, now: RecordTime) -> Result<Self, String> {
        check_seal(tx, scope, lease, seal, now)?;
        Ok(Self { tx, scope, lease, seal: Some(seal), source, now })
    }

    pub(in crate::library) fn get(&self, reference: RecordRef) -> Result<Vec<u8>, String> {
        self.resolve(&reference.hash, Some(reference)).map(|(_, raw, _)| raw)
    }

    pub(in crate::library) fn resolve(&self, hash: &Hash, expected: Option<RecordRef>)
        -> Result<(RecordRef, Vec<u8>, MembershipChange), String> {
        let Self { tx, scope, lease, source, now, .. } = *self;
        let staged = staged_member(tx, &lease.stage_id, hash)?;
        let (reference, change) = if let Some(reference) = staged {
            (reference, MembershipChange::AddStaged(reference))
        } else {
            let (source, pin) = source.ok_or(NO_RECORD)?;
            if source.principal != scope.principal || pin_snapshot(tx, source, &pin.pin_id, now)? != *pin { return Err(NO_PIN.into()); }
            let reference = layout_member(tx, pin.root, pin.layout, hash)?;
            (reference, MembershipChange::AddPrior(reference))
        };
        if expected.map_or(reference.record_type != 10 || reference.raw_bytes == 0, |expected| expected != reference) {
            return Err(NO_RECORD.into());
        }
        let (_, raw) = fetch_frame(tx, &reference)?;
        Ok((reference, raw, change))
    }

    fn put(&self, frame: &[u8]) -> Result<bool, String> {
        let (reference, raw) = verify_frame(frame, None)?;
        if self.tx.execute(
            "INSERT INTO project_records VALUES (?1, ?2, ?3, ?4) ON CONFLICT(hash) DO NOTHING",
            params![reference.hash.as_slice(), reference.record_type, reference.raw_bytes, frame],
        ).map_err(db)? == 0 && fetch_frame(self.tx, &reference)?.1 != raw {
            return Err("Project record content mismatch".into());
        }
        self.tx.execute(
            "INSERT INTO project_stage_records VALUES (?1, ?2) ON CONFLICT(stage_id, hash) DO NOTHING",
            params![self.lease.stage_id, reference.hash.as_slice()],
        ).map(|n| n != 0).map_err(db)
    }
}

/// The semantic owner supplies exact reachability changes. Each addition still needs
/// a typed source in this seal or its prior pin, even when the bytes already exist globally.
pub(in crate::library) fn edit_scope(conn: &mut Connection, scope: &Scope, lease: &Stage, seal: &Seal, build: &mut ScopeBuild,
    changes: &[MembershipChange], now: RecordTime) -> Result<(), String> {
    edit_scope_from(conn, scope, lease, seal, build, None, changes, now)
}

pub(in crate::library) fn edit_scope_from(conn: &mut Connection, scope: &Scope, lease: &Stage, seal: &Seal, build: &mut ScopeBuild,
    detached: Option<(&Scope, &PinSnapshot)>, changes: &[MembershipChange], now: RecordTime) -> Result<(), String> {
    let tx = immediate(conn)?;
    let now = now.refresh()?;
    check_build(&tx, scope, lease, seal, build, now)?;
    let mut root = build.root;
    let prior = if let Some((source, pin)) = detached {
        if build.prior_pin.is_some() || source.principal != scope.principal || source.project_id == scope.project_id
            || pin_snapshot(&tx, source, &pin.pin_id, now)? != *pin { return Err(NO_PIN.into()); }
        Some(pin.clone())
    } else {
        build.prior_pin.as_deref().map(|id| pin_snapshot(&tx, scope, id, now)).transpose()?
    };
    for change in changes {
        let reference = match *change {
            MembershipChange::AddStaged(reference) => {
                if stage_ref(&tx, &lease.stage_id, &reference.hash)? != reference { return Err(NO_RECORD.into()); }
                reference
            }
            MembershipChange::AddPrior(reference) => {
                let prior = prior.as_ref().ok_or(NO_PIN)?;
                if layout_member(&tx, prior.root, prior.layout, &reference.hash)? != reference { return Err(NO_RECORD.into()); }
                reference
            }
            MembershipChange::Remove(reference) => {
                root = remove_member(&tx, root, reference)?;
                continue;
            }
        };
        fetch_frame(&tx, &reference)?;
        root = Some(add_member(&tx, root, reference)?);
    }
    let mut revision = build.revision;
    if root != build.root {
        revision += 1;
        let stored_revision = bind_counter(revision, 0)?;
        tx.execute("UPDATE project_scope_builds SET scope_root = ?3, revision = ?4 WHERE stage_id = ?1 AND build_id = ?2",
            params![build.stage_id, build.id, root, stored_revision],
        ).map_err(db)?;
    }
    let before_commit = now.refresh()?;
    check_seal(&tx, scope, lease, seal, before_commit)?;
    if let Some(id) = &build.prior_pin { pin_root(&tx, scope, id, before_commit)?; }
    if let Some((source, pin)) = detached { pin_root(&tx, source, &pin.pin_id, before_commit)?; }
    tx.commit().map_err(db)?;
    build.root = root;
    build.revision = revision;
    Ok(())
}

// Frozen storage and crash fixtures call the physical head primitive directly.

pub(in crate::library) fn check_current_pin(tx: &Transaction<'_>, scope: &Scope, pin: &PinSnapshot, now: RecordTime) -> Result<(), String> {
    let observed = pin_snapshot(tx, scope, &pin.pin_id, now)?;
    let head = head_row(tx, &scope.project_id)?.ok_or(NO_PIN)?;
    if observed != *pin || head.tombstone || head.generation != pin.expected.generation ||
        head.payload != pin.head || head.root != pin.root || head.layout != pin.layout {
        return Err(NO_PIN.into());
    }
    Ok(())
}

impl Txn<'_> {
    pub(in crate::library) fn publish_head(&self, build: &ScopeBuild, target: &Scope,
        before: Option<&PinSnapshot>, payload: &str) -> Result<(), String> {
        if self.seal.is_none() || load_build(self.tx, self.scope, &self.lease.stage_id, &build.id, self.now)? != *build {
            return Err("Project scope build changed".into());
        }
        self.publish(target, before, build.prior_pin.as_deref(), build.root.ok_or("Empty project head membership")?, None, payload)
    }

    pub(in crate::library) fn publish_indexed_head(&self, target: &Scope, before: Option<&PinSnapshot>,
        proof: &LayoutProof, payload: &str) -> Result<(), String> {
        let prior = self.source.filter(|(scope, _)| *scope == self.scope).map(|(_, pin)| pin);
        let layout = proof.authenticate(self, prior)?;
        if let Some(pin) = prior { check_current_pin(self.tx, self.scope, pin, self.now)?; }
        scoped::check_layout_head(self.tx, layout, payload)?;
        self.publish(target, before, prior.map(|pin| pin.pin_id.as_str()), layout_root(self.tx, layout)?, Some(layout), payload)
    }

    /// Physical CAS inside the same IMMEDIATE transaction as the side rows and receipt.
    fn publish(&self, target: &Scope, before: Option<&PinSnapshot>, prior_pin: Option<&str>,
        root: i64, layout: Option<Layout>, payload: &str) -> Result<(), String> {
        let Self { tx, scope: stage_scope, now, .. } = *self;
        if stage_scope.principal != target.principal { return Err("Project target is outside the authorized principal".into()); }
        let index = parse_head(&target.project_id, payload)?;
        check_anchors(tx, root, layout, &index, false)?;
        let current = head_row(tx, &target.project_id)?;
        match (before, current) {
            (None, None) if index.token.is_some() => (),
            (Some(pin), Some(current)) if !current.tombstone && current.payload == pin.head && current.root == pin.root &&
                current.layout == pin.layout && current.generation == pin.expected.generation && index.generation == current.generation + 1 => {
                if current.layout.is_some() && layout.is_none() && index.token.is_some() { return Err(BAD_HEAD.into()); }
                if prior_pin != Some(pin.pin_id.as_str()) || pin_snapshot(tx, target, &pin.pin_id, now)? != *pin {
                    return Err(NO_PIN.into());
                }
            }
            _ => return Err("Project v3 head compare-and-swap failed".into()),
        }
        let generation = bind_counter(index.generation, 1)?;
        tx.execute("INSERT INTO project_heads_v3 VALUES (?1, ?2, ?3, ?4, ?5)
            ON CONFLICT(project_id) DO UPDATE SET generation = excluded.generation, tombstone = excluded.tombstone,
                head = excluded.head, scope_root = excluded.scope_root",
            params![target.project_id, generation, index.token.is_none(), payload, root],
        ).map_err(db)?;
        scoped::store(tx, LayoutOwner::Head(&target.project_id), layout)?;
        Ok(())
    }
}

/// Retain the exact immutable membership for a native-owned fork, side/receipt, draft,
/// recovery job, or future root class. The trusted owner defines when this key may be removed.
pub(in crate::library) fn retain_scope(tx: &Transaction<'_>, scope: &Scope, lease: &Stage, seal: &Seal, build: &ScopeBuild,
    kind: &str, root_id: &str, now: RecordTime) -> Result<(), String> {
    validate_id(kind)?;
    validate_id(root_id)?;
    check_build(tx, scope, lease, seal, build, now)?;
    let root = build.root.ok_or("Empty retained project membership")?;
    tx.execute("INSERT INTO project_retained_scopes VALUES (?1, ?2, ?3, ?4)", params![kind, scope.project_id, root_id, root]).map_err(db)?;
    Ok(())
}

pub(in crate::library) fn release_retained_scope(tx: &Transaction<'_>, scope: &Scope, kind: &str, root_id: &str) -> Result<bool, String> {
    tx.execute("DELETE FROM project_retained_scopes WHERE kind = ?1 AND owner_id = ?2 AND root_id = ?3",
        params![kind, scope.project_id, root_id],
    ).map(|count| count != 0).map_err(db)
}

pub(in crate::library) fn read_retained_record(tx: &Transaction<'_>, scope: &Scope, kind: &str, root_id: &str,
    reference: &RecordRef) -> Result<Vec<u8>, String> {
    let root: i64 = tx.query_row(
        "SELECT scope_root FROM project_retained_scopes WHERE kind = ?1 AND owner_id = ?2 AND root_id = ?3",
        params![kind, scope.project_id, root_id], |row| row.get(0),
    ).optional().map_err(db)?.ok_or(NO_RECORD)?;
    read_layout_member(tx, root, scoped::retained_layout(tx, scope, kind, root_id)?, reference)
}

/// Preserve the exact view of a native-authorized pin as a durable draft,
/// recovery, export or future owner. The owner retires the root explicitly.
pub(in crate::library) fn retain_indexed_pin(tx: &Transaction<'_>, scope: &Scope, pin: &PinSnapshot,
    kind: &str, root_id: &str, now: RecordTime) -> Result<(), String> {
    validate_id(kind)?;
    validate_id(root_id)?;
    let layout = scoped::pin_layout(tx, scope, pin, now)?;
    tx.execute("INSERT INTO project_retained_scopes VALUES (?1, ?2, ?3, ?4)",
        params![kind, scope.project_id, root_id, pin.root]).map_err(db)?;
    scoped::store_retained(tx, scope, kind, root_id, layout)
}

#[derive(Debug, Eq, PartialEq)]
pub(in crate::library) struct MigrationCheckpoint {
    pub source: String,
    pub progress: String,
    root: Option<i64>,
    database_id: Hash,
    project_id: String,
    principal: String,
    layout: Option<Layout>,
}

pub(in crate::library) fn migration_checkpoint(tx: &Transaction<'_>, scope: &Scope) -> Result<Option<MigrationCheckpoint>, String> {
    let layout = scoped::load(tx, LayoutOwner::Migration(&scope.project_id))?;
    tx.query_row(
        "SELECT m.source, m.progress, m.scope_root, f.database_id
         FROM project_migrations AS m CROSS JOIN project_record_fence AS f
         WHERE m.project_id = ?1 AND f.id = 1",
        [&scope.project_id], |row| Ok(MigrationCheckpoint {
            source: row.get(0)?,
            progress: row.get(1)?,
            root: row.get(2)?,
            database_id: sql_hash(row, 3)?,
            project_id: scope.project_id.clone(),
            principal: scope.principal.clone(),
            layout,
        }),
    ).optional().map_err(db)
}

fn check_migration_checkpoint(tx: &Transaction<'_>, scope: &Scope, expected: Option<&MigrationCheckpoint>) -> Result<(), String> {
    if migration_checkpoint(tx, scope)?.as_ref() != expected {
        return Err(STALE_MIGRATION.into());
    }
    Ok(())
}

/// Return the verified, complete v6 storage frame for an acknowledged shadow member.
pub(in crate::library) fn read_migration_record(tx: &Transaction<'_>, scope: &Scope, checkpoint: &MigrationCheckpoint,
    reference: &RecordRef) -> Result<Vec<u8>, String> {
    check_migration_checkpoint(tx, scope, Some(checkpoint))?;
    let root = checkpoint.root.ok_or(NO_RECORD)?;
    if layout_member(tx, root, checkpoint.layout, &reference.hash)? != *reference { return Err(NO_RECORD.into()); }
    fetch_frame(tx, reference).map(|(frame, _)| frame)
}

/// Resolve a type-10 address from acknowledged membership and verify its stored bytes.
pub(in crate::library) fn lookup_migration_workflow(tx: &Transaction<'_>, scope: &Scope, checkpoint: &MigrationCheckpoint,
    hash: &Hash) -> Result<RecordRef, String> {
    check_migration_checkpoint(tx, scope, Some(checkpoint))?;
    let root = checkpoint.root.ok_or(NO_RECORD)?;
    workflow_record(tx, layout_member(tx, root, checkpoint.layout, hash)?).map(|(reference, _)| reference)
}

/// Save a shadow membership checkpoint under the migration owner's externally verified source identity.
pub(in crate::library) fn checkpoint_migration(tx: &Transaction<'_>, scope: &Scope, lease: &Stage, seal: &Seal,
    build: &ScopeBuild, before: Option<&MigrationCheckpoint>, source: &str, progress: &str, now: RecordTime)
    -> Result<(), String> {
    check_build(tx, scope, lease, seal, build, now)?;
    check_migration_checkpoint(tx, scope, before)?;
    if before.is_some_and(|row| row.source != source) {
        return Err(STALE_MIGRATION.into());
    }
    tx.execute("INSERT INTO project_migrations VALUES (?1, ?2, ?3, ?4)
        ON CONFLICT(project_id) DO UPDATE SET progress = excluded.progress, scope_root = excluded.scope_root",
        params![scope.project_id, source, progress, build.root],
    ).map_err(db)?;
    scoped::store(tx, LayoutOwner::Migration(&scope.project_id), None)?;
    Ok(())
}

pub(in crate::library) fn clear_migration_checkpoint(tx: &Transaction<'_>, scope: &Scope, before: &MigrationCheckpoint) -> Result<(), String> {
    check_migration_checkpoint(tx, scope, Some(before))?;
    tx.execute("DELETE FROM project_migrations WHERE project_id = ?1", [&scope.project_id]).map_err(db)?;
    Ok(())
}

/// Retire closed or expired leases off the publication path. Inventories and
/// private builds remain GC roots until physically retired.
pub(in crate::library) fn retire_expired(conn: &mut Connection, max_leases: u32, now: RecordTime) -> Result<usize, String> {
    let tx = immediate(conn)?;
    let now = now.refresh()?;
    let closed = tx.execute("DELETE FROM project_stages WHERE stage_id IN (
        SELECT stage_id FROM project_closed_stages ORDER BY stage_id LIMIT ?1)", [i64::from(max_leases)]).map_err(db)?;
    let remaining = u32::try_from(closed).ok().and_then(|closed| max_leases.checked_sub(closed))
        .ok_or("Project lease retirement exceeded its limit")?;
    let stages = tx.execute("DELETE FROM project_stages WHERE stage_id IN (
        SELECT stage_id FROM project_stages WHERE expires_at <= ?1 ORDER BY expires_at, stage_id LIMIT ?2)",
        params![now.millis, i64::from(remaining)],
    ).map_err(db)?;
    let remaining = u32::try_from(stages).ok().and_then(|stages| remaining.checked_sub(stages))
        .ok_or("Project lease retirement exceeded its limit")?;
    let pins = tx.execute("DELETE FROM project_pins WHERE pin_id IN (
        SELECT pin_id FROM project_pins WHERE expires_at <= ?1 ORDER BY expires_at, pin_id LIMIT ?2)",
        params![now.millis, i64::from(remaining)],
    ).map_err(db)?;
    tx.commit().map_err(db)?;
    Ok(closed + stages + pins)
}

#[derive(Eq, PartialEq)]
struct Fence {
    database_id: Hash,
    generation: u64,
    lease_generation: u64,
}

fn fence(tx: &Transaction<'_>) -> Result<Fence, String> {
    tx.query_row("SELECT database_id, generation, lease_generation FROM project_record_fence WHERE id = 1", [], |row| {
        Ok(Fence { database_id: sql_hash(row, 0)?, generation: read_counter(row, 1, 0)?, lease_generation: read_counter(row, 2, 0)? })
    }).map_err(db)
}

pub(in crate::library) fn project_database_id(tx: &Transaction<'_>) -> Result<Hash, String> {
    fence(tx).map(|fence| fence.database_id)
}

pub(in crate::library) struct Collection {
    fence: Fence,
    then: RecordTime,
    records: Vec<Hash>,
    nodes: Vec<i64>,
    prefixes: Vec<i64>,
}

/// Mark the global root graph in one WAL read snapshot, on a dedicated collector connection.
/// Disk-backed TEMP tables keep live membership out of application memory. Only bounded
/// candidates leave the snapshot. Use between edits, independently of any project scope.
pub(in crate::library) fn prepare_collection(conn: &mut Connection, max_records: u32, now: RecordTime) -> Result<Collection, String> {
    prepare_collection_with(conn, max_records, now, |_| Ok(())).map(|(physical, ())| physical)
}

/// The native metadata collector can use the same global, disk-backed mark.
/// The callback reads this snapshot, including `v3_live_records`, before rollback.
pub(in crate::library) fn prepare_collection_with<T>(conn: &mut Connection, max_records: u32, now: RecordTime,
    prepare: impl FnOnce(&Transaction<'_>) -> Result<T, String>) -> Result<(Collection, T), String> {
    let tx = conn.transaction().map_err(db)?;
    let now = now.refresh()?;
    let fence = fence(&tx)?;
    tx.execute_batch(
        "CREATE TEMP TABLE v3_live_nodes (id INTEGER PRIMARY KEY);
         CREATE TEMP TABLE v3_live_records (hash BLOB PRIMARY KEY) WITHOUT ROWID;
         CREATE TEMP TABLE v3_live_prefixes (id INTEGER PRIMARY KEY);
         INSERT INTO v3_live_prefixes
         WITH RECURSIVE live(id) AS (
             SELECT prefix_id FROM project_scope_layouts
             UNION SELECT p.parent_id FROM live JOIN project_scope_prefixes AS p ON p.id = live.id WHERE p.parent_id IS NOT NULL
             UNION SELECT p.skip_id FROM live JOIN project_scope_prefixes AS p ON p.id = live.id WHERE p.skip_id IS NOT NULL
         ) SELECT id FROM live;
         INSERT INTO v3_live_nodes
         WITH RECURSIVE live(id) AS (
             SELECT scope_root FROM project_heads_v3
             UNION SELECT scope_root FROM project_pins
             UNION SELECT scope_root FROM project_scope_builds WHERE scope_root IS NOT NULL
             UNION SELECT scope_root FROM project_retained_scopes
             UNION SELECT scope_root FROM project_migrations WHERE scope_root IS NOT NULL
             UNION SELECT scope_root FROM project_scope_prefixes
             UNION SELECT parts_root FROM project_scope_layouts WHERE parts_root IS NOT NULL
             UNION SELECT workflow_root FROM project_scope_layouts WHERE workflow_root IS NOT NULL
             UNION SELECT attachments_root FROM project_scope_layouts WHERE attachments_root IS NOT NULL
             UNION SELECT n.left_id FROM live JOIN project_scope_nodes AS n ON n.id = live.id WHERE n.bit IS NOT NULL
             UNION SELECT n.right_id FROM live JOIN project_scope_nodes AS n ON n.id = live.id WHERE n.bit IS NOT NULL
         ) SELECT id FROM live;
         INSERT INTO v3_live_records
         SELECT n.hash FROM v3_live_nodes AS l JOIN project_scope_nodes AS n USING(id) WHERE n.hash IS NOT NULL
         UNION SELECT hash FROM project_stage_records
         UNION SELECT hash FROM project_site_records
         UNION SELECT root FROM project_site_heads;",
    ).map_err(db)?;
    let incomplete: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM v3_live_prefixes AS l LEFT JOIN project_scope_prefixes AS p USING(id) WHERE p.id IS NULL)
             OR EXISTS (SELECT 1 FROM v3_live_nodes AS l LEFT JOIN project_scope_nodes AS n USING(id) WHERE n.id IS NULL)
             OR EXISTS (SELECT 1 FROM v3_live_records AS l LEFT JOIN project_records AS r USING(hash) WHERE r.hash IS NULL)
             OR EXISTS (SELECT 1 FROM v3_live_nodes AS l JOIN project_scope_nodes AS n USING(id)
                 JOIN project_records AS r USING(hash) WHERE n.record_type <> r.record_type OR n.raw_bytes <> r.raw_bytes)",
        [], |row| row.get(0),
    ).map_err(db)?;
    if incomplete { return Err("Incomplete project record retention graph".into()); }
    let records = {
        let mut statement = tx.prepare("SELECT hash FROM project_records AS r WHERE NOT EXISTS
            (SELECT 1 FROM v3_live_records AS l WHERE l.hash = r.hash) ORDER BY hash LIMIT ?1").map_err(db)?;
        let rows = statement.query_map([i64::from(max_records)], |row| sql_hash(row, 0)).map_err(db)?;
        rows.collect::<rusqlite::Result<_>>().map_err(db)?
    };
    // Prefixes still present in this snapshot retain their tries. Reclaim the
    // corresponding trie nodes and records on a later pass, after unlinking.
    let prefixes: Vec<i64> = {
        let mut statement = tx.prepare("SELECT id FROM project_scope_prefixes AS p WHERE NOT EXISTS
            (SELECT 1 FROM v3_live_prefixes AS l WHERE l.id = p.id) ORDER BY id DESC LIMIT ?1").map_err(db)?;
        let rows = statement.query_map([i64::from(max_records)], |row| row.get(0)).map_err(db)?;
        rows.collect::<rusqlite::Result<_>>().map_err(db)?
    };
    let remaining = i64::from(max_records) - i64::try_from(prefixes.len()).map_err(|error| error.to_string())?;
    let nodes = {
        let mut statement = tx.prepare("SELECT id FROM project_scope_nodes AS n WHERE NOT EXISTS
            (SELECT 1 FROM v3_live_nodes AS l WHERE l.id = n.id) ORDER BY id DESC LIMIT ?1").map_err(db)?;
        let rows = statement.query_map([remaining], |row| row.get(0)).map_err(db)?;
        rows.collect::<rusqlite::Result<_>>().map_err(db)?
    };
    let metadata = prepare(&tx)?;
    // No persistent database mutation or reusable marks survive this snapshot.
    tx.rollback().map_err(db)?;
    Ok((Collection { fence, then: now, records, nodes, prefixes }, metadata))
}

#[derive(Debug, Default, Eq, PartialEq)]
pub(in crate::library) struct Collected {
    pub records: usize,
    pub scope_nodes: usize,
}

pub(in crate::library) fn sweep_if_current(conn: &mut Connection, collection: Collection,
    clock: impl Fn() -> Result<RecordTime, String>) -> Result<Collected, String> {
    sweep_if_current_with(conn, collection, clock, |_, _| Ok(())).map(|swept| {
        swept.map(|(physical, ())| physical).unwrap_or_default()
    })
}

/// Run a bounded metadata sweep in the same IMMEDIATE transaction and fence as
/// the physical deletes. `None` means the entire prepared batch was stale.
pub(in crate::library) fn sweep_if_current_with<T>(conn: &mut Connection, collection: Collection,
    clock: impl Fn() -> Result<RecordTime, String>, sweep: impl FnOnce(&Transaction<'_>, RecordTime) -> Result<T, String>,
) -> Result<Option<(Collected, T)>, String> {
    let tx = immediate(conn)?;
    if fence(&tx)? != collection.fence { return Ok(None); }
    let now = clock()?;
    if now.millis < collection.then.millis { return Ok(None); }
    let metadata = sweep(&tx, now)?;
    let mut removed = Collected::default();
    for id in collection.prefixes {
        removed.scope_nodes += tx.execute("DELETE FROM project_scope_prefixes WHERE id = ?1", [id]).map_err(db)?;
    }
    for id in collection.nodes {
        removed.scope_nodes += tx.execute("DELETE FROM project_scope_nodes WHERE id = ?1", [id]).map_err(db)?;
    }
    for hash in collection.records {
        removed.records += tx.execute("DELETE FROM project_records WHERE hash = ?1", [hash.as_slice()]).map_err(db)?;
    }
    if removed != Collected::default() {
        tx.execute("UPDATE project_record_fence SET generation = generation + 1 WHERE id = 1", []).map_err(db)?;
    }
    tx.commit().map_err(db)?;
    Ok(Some((removed, metadata)))
}

mod scoped {
    use super::*;

    pub(super) fn store_retained(tx: &Transaction<'_>, scope: &Scope, kind: &str, id: &str, layout: Layout) -> Result<(), String> {
        tx.execute("INSERT INTO project_scope_layouts
            (retained_kind, retained_owner, retained_id, prefix_id, parts_root, workflow_root, attachments_root)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![kind, scope.project_id, id, layout.prefix, layout.extras[0], layout.extras[1], layout.extras[2]],
        ).map_err(db)?;
        Ok(())
    }

    pub(super) fn retained_layout(tx: &Transaction<'_>, scope: &Scope, kind: &str, id: &str) -> Result<Option<Layout>, String> {
        tx.query_row("SELECT prefix_id, parts_root, workflow_root, attachments_root FROM project_scope_layouts
            WHERE retained_kind = ?1 AND retained_owner = ?2 AND retained_id = ?3",
            params![kind, scope.project_id, id], |row| {
                Ok(Layout { prefix: row.get(0)?, extras: [row.get(1)?, row.get(2)?, row.get(3)?] })
            },
        ).optional().map_err(db)
    }

    #[derive(Clone, Copy, Debug, Eq, PartialEq)]
    pub(in crate::library) struct Layout {
        prefix: i64,
        extras: [Option<i64>; 3],
    }

    impl Layout {
        pub(super) fn roots(self) -> impl Iterator<Item = i64> {
            self.extras.into_iter().flatten()
        }
    }

    #[derive(Clone, Copy)]
    pub(super) enum Owner<'a> {
        Head(&'a str),
        Pin(&'a str),
        Stage(&'a ScopeBuild),
        Migration(&'a str),
    }

    impl Owner<'_> {
        fn column(self) -> &'static str {
            match self {
                Self::Head(_) => "head_owner",
                Self::Pin(_) => "pin_owner",
                Self::Stage(_) => "stage_owner",
                Self::Migration(_) => "migration_owner",
            }
        }

        fn key(&self) -> &str {
            match self {
                Self::Head(key) | Self::Pin(key) | Self::Migration(key) => key,
                Self::Stage(build) => &build.stage_id,
            }
        }

        fn build(&self) -> Option<&str> {
            match self {
                Self::Stage(build) => Some(&build.id),
                _ => None,
            }
        }
    }

    pub(super) fn load(tx: &Transaction<'_>, owner: Owner<'_>) -> Result<Option<Layout>, String> {
        tx.query_row(&format!("SELECT prefix_id, parts_root, workflow_root, attachments_root
            FROM project_scope_layouts WHERE {} = ?1 AND stage_build IS ?2", owner.column()),
            params![owner.key(), owner.build()], |row| {
            Ok(Layout { prefix: row.get(0)?, extras: [row.get(1)?, row.get(2)?, row.get(3)?] })
        }).optional().map_err(db)
    }

    pub(super) fn store(tx: &Transaction<'_>, owner: Owner<'_>, layout: Option<Layout>) -> Result<(), String> {
        let column = owner.column();
        if let Some(layout) = layout {
            let sql = if owner.build().is_some() {
                "INSERT INTO project_scope_layouts (stage_owner, prefix_id, parts_root, workflow_root, attachments_root, stage_build)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(stage_owner) DO UPDATE SET prefix_id = excluded.prefix_id
                 WHERE stage_build = excluded.stage_build".to_owned()
            } else {
                format!("INSERT INTO project_scope_layouts
                  ({column}, prefix_id, parts_root, workflow_root, attachments_root) VALUES (?1, ?2, ?3, ?4, ?5)
                  ON CONFLICT({column}) DO UPDATE SET prefix_id = excluded.prefix_id, parts_root = excluded.parts_root,
                    workflow_root = excluded.workflow_root, attachments_root = excluded.attachments_root")
            };
            let mut statement = tx.prepare_cached(&sql).map_err(db)?;
            statement.raw_bind_parameter(1, owner.key()).map_err(db)?;
            statement.raw_bind_parameter(2, layout.prefix).map_err(db)?;
            for (index, root) in layout.extras.into_iter().enumerate() {
                statement.raw_bind_parameter(index + 3, root).map_err(db)?;
            }
            if let Some(build) = owner.build() { statement.raw_bind_parameter(6, build).map_err(db)?; }
            if statement.raw_execute().map_err(db)? != 1 { return Err("Project scope frontier belongs to another build".into()); }
        } else {
            tx.execute(&format!("DELETE FROM project_scope_layouts WHERE {column} = ?1 AND stage_build IS ?2"),
                params![owner.key(), owner.build()]).map_err(db)?;
        }
        Ok(())
    }

    #[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
    pub(in crate::library) struct PrefixPoint {
        pub(in crate::library) base_id: String,
        pub(in crate::library) base: RecordRef,
        pub(in crate::library) base_metadata: RecordRef,
        pub(in crate::library) directory: RecordRef,
        pub(in crate::library) path: Option<RecordRef>,
        pub(in crate::library) step: Option<RecordRef>,
        pub(in crate::library) edit_id: Option<String>,
        pub(in crate::library) checkpoint: Option<RecordRef>,
        pub(in crate::library) history_bytes: u64,
    }

    #[derive(Debug)]
    pub(in crate::library) struct Prefix {
        id: i64,
        parent: Option<i64>,
        skip: Option<i64>,
        pub(in crate::library) position: u64,
        pub(in crate::library) point: PrefixPoint,
        root: i64,
    }

    fn load_prefix(tx: &Transaction<'_>, id: i64) -> Result<Prefix, String> {
        let (parent, skip, position, point, root): (_, _, _, String, _) = tx.query_row(
            "SELECT parent_id, skip_id, position, point, scope_root FROM project_scope_prefixes WHERE id = ?1",
            [id], |row| Ok((row.get(0)?, row.get(1)?, read_counter(row, 2, 0)?, row.get(3)?, row.get(4)?)),
        ).map_err(db)?;
        let point = serde_json::from_str(&point).map_err(|_| BAD_HEAD)?;
        Ok(Prefix { id, parent, skip, position, point, root })
    }

    fn skip_position(position: u64) -> u64 {
        position & position.saturating_sub(1)
    }

    fn ancestor(tx: &Transaction<'_>, mut prefix: Prefix, position: u64) -> Result<Prefix, String> {
        if position > prefix.position { return Err(NO_RECORD.into()); }
        while position < prefix.position {
            let jump = skip_position(prefix.position);
            let (id, expected) = if jump >= position {
                (prefix.skip, jump)
            } else {
                (prefix.parent, prefix.position - 1)
            };
            let next = load_prefix(tx, id.filter(|id| *id < prefix.id).ok_or(BAD_HEAD)?)?;
            if next.position != expected { return Err(BAD_HEAD.into()); }
            prefix = next;
        }
        Ok(prefix)
    }

    pub(in crate::library) fn pin_layout(tx: &Transaction<'_>, scope: &Scope, pin: &PinSnapshot,
        now: RecordTime) -> Result<Layout, String> {
        if pin_snapshot(tx, scope, &pin.pin_id, now)? != *pin { return Err(NO_PIN.into()); }
        pin.layout.ok_or("Missing indexed project pin".into())
    }

    pub(in crate::library) fn pinned_prefix(tx: &Transaction<'_>, scope: &Scope, pin: &PinSnapshot,
        position: u64, path: Option<RecordRef>, now: RecordTime) -> Result<Prefix, String> {
        selected_prefix(tx, pin_layout(tx, scope, pin, now)?, position, path)
    }

    pub(in crate::library) fn pinned_prefix_at(tx: &Transaction<'_>, scope: &Scope, pin: &PinSnapshot,
        position: u64, now: RecordTime) -> Result<Prefix, String> {
        let layout = pin_layout(tx, scope, pin, now)?;
        let prefix = ancestor(tx, load_prefix(tx, layout.prefix)?, position)?;
        selected_prefix(tx, layout, position, prefix.point.path)
    }

    fn selected_prefix(tx: &Transaction<'_>, layout: Layout, position: u64, path: Option<RecordRef>) -> Result<Prefix, String> {
        let prefix = ancestor(tx, load_prefix(tx, layout.prefix)?, position)?;
        if prefix.point.path != path { return Err(NO_RECORD.into()); }
        let address = path.unwrap_or(prefix.point.base);
        if member(tx, prefix.root, &address.hash)? != address || member(tx, layout_root(tx, layout)?, &address.hash)? != address {
            return Err(NO_RECORD.into());
        }
        fetch_frame(tx, &address)?;
        Ok(prefix)
    }

    pub(in crate::library) fn begin_prefix_build(conn: &mut Connection, scope: &Scope, lease: &Stage, seal: &Seal,
        pin: &PinSnapshot, path: Option<RecordRef>, now: RecordTime) -> Result<ScopeBuild, String> {
        let tx = immediate(conn)?;
        let now = now.refresh()?;
        let prefix = pinned_prefix(&tx, scope, pin, pin.expected.cursor, path, now)?;
        let build = start_build(&tx, scope, lease, seal, Some(pin), Some(prefix.root), now)?;
        store(&tx, Owner::Stage(&build), Some(Layout { prefix: prefix.id, extras: [None; 3] }))?;
        tx.commit().map_err(db)?;
        Ok(build)
    }

    /// A fresh copy shares the authenticated original prefix as its own build
    /// frontier. The source pin is deliberately not the target build's CAS pin.
    pub(in crate::library) fn begin_detached_prefix_build(conn: &mut Connection, target: &Scope, lease: &Stage, seal: &Seal,
        source: (&Scope, &PinSnapshot), retained: (u64, Option<RecordRef>), now: RecordTime) -> Result<ScopeBuild, String> {
        let (scope, pin) = source;
        if target.principal != scope.principal || target.project_id == scope.project_id { return Err(NO_PIN.into()); }
        let tx = immediate(conn)?;
        let now = now.refresh()?;
        let prefix = pinned_prefix(&tx, scope, pin, retained.0, retained.1, now)?;
        let build = start_build(&tx, target, lease, seal, None, Some(prefix.root), now)?;
        store(&tx, Owner::Stage(&build), Some(Layout { prefix: prefix.id, extras: [None; 3] }))?;
        tx.commit().map_err(db)?;
        Ok(build)
    }

    pub(in crate::library) fn add_prefix(conn: &mut Connection, scope: &Scope, lease: &Stage, seal: &Seal,
        build: &ScopeBuild, position: u64, point: &PrefixPoint, now: RecordTime) -> Result<(), String> {
        let tx = immediate(conn)?;
        let now = now.refresh()?;
        check_build(&tx, scope, lease, seal, build, now)?;
        let root = build.root.ok_or(NO_RECORD)?;
        let old = load(&tx, Owner::Stage(build))?;
        let parent = old.map(|layout| load_prefix(&tx, layout.prefix)).transpose()?;
        if position != parent.as_ref().map_or(0, |row| row.position + 1) ||
            [point.path.is_none(), point.step.is_none(), point.edit_id.is_none()].into_iter().any(|absent| absent != (position == 0)) ||
            (position == 0 && (point.base != point.directory || point.history_bytes != 0)) ||
            parent.as_ref().is_some_and(|row| row.point.base != point.base || row.point.base_id != point.base_id ||
                row.point.base_metadata != point.base_metadata || row.point.history_bytes > point.history_bytes)
        {
            return Err(BAD_HEAD.into());
        }
        bind_counter(point.history_bytes, 0)?;
        for reference in [Some(point.directory), Some(point.base_metadata), point.path, point.step, point.checkpoint].into_iter().flatten() {
            if member(&tx, root, &reference.hash)? != reference { return Err(NO_RECORD.into()); }
        }
        let parent_id = parent.as_ref().map(|row| row.id);
        let skip_id = parent.map(|row| ancestor(&tx, row, skip_position(position)).map(|row| row.id)).transpose()?;
        let point = serde_json::to_string(point).map_err(|err| err.to_string())?;
        tx.execute("INSERT INTO project_scope_prefixes(parent_id, skip_id, position, point, scope_root) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![parent_id, skip_id, bind_counter(position, 0)?, point, root]).map_err(db)?;
        let prefix = tx.last_insert_rowid();
        store(&tx, Owner::Stage(build), Some(Layout { prefix, extras: [None; 3] }))?;
        check_build(&tx, scope, lease, seal, build, now.refresh()?)?;
        tx.commit().map_err(db)
    }

    #[derive(Clone, Copy)]
    pub(in crate::library) enum EffectiveScope<'a> {
        Empty,
        Reuse,
        Build(&'a ScopeBuild),
    }

    #[derive(Debug, Eq, PartialEq)]
    pub(in crate::library) struct LayoutProof {
        database: Hash,
        project_id: String,
        principal: String,
        lease: Stage,
        seal: Seal,
        prior: Option<PinSnapshot>,
        layout: Layout,
    }

    impl LayoutProof {
        pub(super) fn authenticate(&self, txn: &Txn<'_>, prior: Option<&PinSnapshot>) -> Result<Layout, String> {
            if self.database != project_database_id(txn.tx)? || self.project_id != txn.scope.project_id
                || self.principal != txn.scope.principal || self.lease != *txn.lease
                || Some(&self.seal) != txn.seal || self.prior.as_ref() != prior {
                return Err("Project scope layout belongs to another operation".into());
            }
            Ok(self.layout)
        }
    }

    pub(in crate::library) fn prepare_layout(tx: &Transaction<'_>, scope: &Scope, lease: &Stage, seal: &Seal,
        pin: Option<&PinSnapshot>, history: Option<&ScopeBuild>, effective: [EffectiveScope<'_>; 3], now: RecordTime) -> Result<LayoutProof, String> {
        check_seal(tx, scope, lease, seal, now)?;
        let prior = pin.map(|pin| {
            if pin_snapshot(tx, scope, &pin.pin_id, now)? != *pin { return Err(NO_PIN.into()); }
            Ok::<_, String>(pin.layout)
        }).transpose()?.flatten();
        let prefix = if let Some(build) = history {
            check_build(tx, scope, lease, seal, build, now)?;
            let frontier = load(tx, Owner::Stage(build))?.ok_or("Missing project scope frontier")?;
            if Some(layout_root(tx, frontier)?) != build.root { return Err("Unrecorded project scope prefix changes".into()); }
            Some(frontier)
        } else { prior }
            .ok_or("Missing prepared history prefix")?.prefix;
        let mut extras = [None; 3];
        for (index, part) in effective.into_iter().enumerate() {
            extras[index] = match part {
                EffectiveScope::Empty => None,
                EffectiveScope::Reuse => prior.ok_or(NO_PIN)?.extras[index],
                EffectiveScope::Build(build) => {
                    check_build(tx, scope, lease, seal, build, now)?;
                    Some(build.root.ok_or(NO_RECORD)?)
                }
            };
        }
        Ok(LayoutProof { database: project_database_id(tx)?, project_id: scope.project_id.clone(), principal: scope.principal.clone(),
            lease: lease.clone(), seal: seal.clone(), prior: pin.cloned(), layout: Layout { prefix, extras } })
    }

    pub(super) fn layout_root(tx: &Transaction<'_>, layout: Layout) -> Result<i64, String> {
        tx.query_row("SELECT scope_root FROM project_scope_prefixes WHERE id = ?1", [layout.prefix], |row| row.get(0)).map_err(db)
    }

    pub(super) fn check_layout_head(tx: &Transaction<'_>, layout: Layout, payload: &str) -> Result<(), String> {
        let head: Value = serde_json::from_str(payload).map_err(|_| BAD_HEAD)?;
        let refs = &head["refs"];
        let tip = load_prefix(tx, layout.prefix)?;
        if head["latestVersion"].as_u64() != Some(tip.position) ||
            head["baseId"].as_str() != Some(tip.point.base_id.as_str()) ||
            refs["base"] != serde_json::to_value(tip.point.base).map_err(|_| BAD_HEAD)? ||
            refs["baseMetadata"] != serde_json::to_value(tip.point.base_metadata).map_err(|_| BAD_HEAD)? ||
            tip.point.path != serde_json::from_value::<Option<RecordRef>>(refs["tip"].clone()).map_err(|_| BAD_HEAD)? ||
            tip.point.checkpoint != serde_json::from_value::<Option<RecordRef>>(head["checkpoint"].clone()).map_err(|_| BAD_HEAD)? ||
            tip.point.edit_id.as_deref() != head["latestEditId"].as_str() {
            return Err(BAD_HEAD.into());
        }
        let cursor = ancestor(tx, tip, head["cursor"].as_u64().ok_or(BAD_HEAD)?)?;
        if cursor.point.path != serde_json::from_value::<Option<RecordRef>>(refs["cursorNode"].clone()).map_err(|_| BAD_HEAD)? ||
            cursor.point.directory != serde_json::from_value::<RecordRef>(refs["current"].clone()).map_err(|_| BAD_HEAD)? ||
            cursor.point.edit_id.as_deref() != head["headEditId"].as_str() {
            return Err(BAD_HEAD.into());
        }
        for (root, role) in layout.extras.into_iter().zip(["parts", "workflow", "attachments"]) {
            let reference = serde_json::from_value::<Option<RecordRef>>(refs[role].clone()).map_err(|_| BAD_HEAD)?;
            match (root, reference) {
                (None, None) => (),
                (Some(root), Some(reference)) if member(tx, root, &reference.hash)? == reference => (),
                _ => return Err(BAD_HEAD.into()),
            }
        }
        Ok(())
    }
}

// Portable v6 frame encoding and canonical payload checks.
pub(in crate::library) type Hash = [u8; 32];
pub(in crate::library) const HEADER_BYTES: usize = 56;
const MAX_RAW: u32 = 4 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::library) struct RecordRef {
    #[serde(rename = "type")]
    pub record_type: u16,
    #[serde(with = "hash_hex")]
    pub hash: Hash,
    pub raw_bytes: u32,
}

pub(in crate::library) mod hash_hex {
    use super::Hash;
    use serde::{Deserialize, Deserializer, Serializer};
    use std::fmt::Write;

    pub(in crate::library) fn encode(hash: &Hash) -> String {
        let mut hex = String::with_capacity(64);
        for byte in hash {
            write!(hex, "{byte:02x}").expect("writing hex to String");
        }
        hex
    }

    pub(in crate::library) fn serialize<S: Serializer>(hash: &Hash, out: S) -> Result<S::Ok, S::Error> {
        out.serialize_str(&encode(hash))
    }

    pub(in crate::library) fn deserialize<'de, D: Deserializer<'de>>(input: D) -> Result<Hash, D::Error> {
        let text = String::deserialize(input)?;
        if text.len() != 64 || !text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return Err(serde::de::Error::custom("invalid lowercase v3 hash"));
        }
        let mut hash = [0; 32];
        for (index, byte) in hash.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&text[index * 2..][..2], 16).map_err(serde::de::Error::custom)?;
        }
        Ok(hash)
    }
}

fn raw_limit(record_type: u16) -> Result<u32, String> {
    match record_type {
        1 | 5 => Ok(1024 * 1024),
        2..=4 | 6..=10 => Ok(MAX_RAW),
        _ => Err("Unsupported project record type".into()),
    }
}

impl RecordRef {
    pub(in crate::library) fn validate(&self) -> Result<(), String> {
        if self.raw_bytes > raw_limit(self.record_type)? {
            return Err("Invalid v6 raw record length".into());
        }
        Ok(())
    }
}

// Same per-frame encoder bound as projectRecordFrames.ts, using the type's raw limit.
const fn stored_limit(raw: u32) -> u32 {
    raw + 5 * (1 + raw.div_ceil(7000)) + 6
}

pub(in crate::library) const MAX_FRAME_BYTES: usize = HEADER_BYTES + stored_limit(MAX_RAW) as usize;

fn verify_length(frame: &[u8]) -> Result<(RecordRef, u8), String> {
    if !(HEADER_BYTES..=MAX_FRAME_BYTES).contains(&frame.len()) {
        return Err("Invalid project record frame span".into());
    }
    let record_type = u16::from_le_bytes(frame[..2].try_into().unwrap());
    let codec = frame[2];
    if frame[3..8] != [0; 5] {
        return Err("Unsupported v6 record flags or reserved fields".into());
    }
    let raw = u64::from_le_bytes(frame[8..16].try_into().unwrap());
    let stored = u64::from_le_bytes(frame[16..24].try_into().unwrap());
    let limit = raw_limit(record_type)?;
    if raw > u64::from(limit) {
        return Err("Invalid v6 raw record length".into());
    }
    if stored != (frame.len() - HEADER_BYTES) as u64 || stored > u64::from(stored_limit(limit)) {
        return Err("Invalid project record stored length".into());
    }
    match codec {
        0 if stored == raw => (),
        1 if stored >= 8 => (),
        0 | 1 => return Err("Invalid v6 stored record length".into()),
        _ => return Err("Unsupported v6 record codec".into()),
    }
    Ok((RecordRef { record_type, hash: frame[24..56].try_into().unwrap(), raw_bytes: raw as u32 }, codec))
}

const DEFLATE: &str = "Invalid v6 zlib DEFLATE stream";

struct Bits<'a> {
    data: &'a [u8],
    position: usize,
}

impl<'a> Bits<'a> {
    fn read(&mut self, width: usize) -> Result<usize, &'static str> {
        let end = self.position + width;
        if end > self.data.len() * 8 { return Err(DEFLATE); }
        if width == 0 { return Ok(0); }
        let first = self.position / 8;
        let mut value = usize::from(self.data[first]);
        for byte in first + 1..end.div_ceil(8) { value |= usize::from(self.data[byte]) << ((byte - first) * 8); }
        value = (value >> (self.position % 8)) & ((1 << width) - 1);
        self.position = end;
        Ok(value)
    }

    fn align(&mut self) { self.position = self.position.div_ceil(8) * 8; }

    fn bytes(&mut self, length: usize) -> Result<&'a [u8], &'static str> {
        self.align();
        let start = self.position / 8;
        let bytes = self.data.get(start..start + length).ok_or(DEFLATE)?;
        self.position += length * 8;
        Ok(bytes)
    }
}

#[derive(Clone, Copy)]
enum Alphabet { CodeLengths, Literals, Distances }

// A canonical tree stores the first code and first symbol index for each width.
// This bounds table setup even when every small block supplies a new tree.
struct Huffman {
    width: usize,
    counts: [usize; 16],
    first: [usize; 16],
    offset: [usize; 16],
    symbols: Vec<usize>,
}

impl Huffman {
    fn new(lengths: &[usize], alphabet: Alphabet) -> Result<Self, &'static str> {
        let width = lengths.iter().copied().max().unwrap_or(0);
        let mut counts = [0; 16];
        for &length in lengths.iter().filter(|length| **length != 0) { counts[length] += 1; }
        let mut first = [0; 16];
        let mut offset = [0; 16];
        let mut total = 0;
        for bits in 1..=width {
            first[bits] = (first[bits - 1] + counts[bits - 1]) * 2;
            offset[bits] = total;
            total += counts[bits];
            if first[bits] + counts[bits] > 1 << bits { return Err(DEFLATE); }
        }
        let complete = first[width] + counts[width] == 1 << width;
        let single = width == 1 && !matches!(alphabet, Alphabet::CodeLengths);
        let absent = width == 0 && matches!(alphabet, Alphabet::Distances);
        if !complete && !single && !absent { return Err(DEFLATE); }

        let mut symbols = vec![0; total];
        let mut cursor = offset;
        for (symbol, &length) in lengths.iter().enumerate() {
            if length != 0 {
                symbols[cursor[length]] = symbol;
                cursor[length] += 1;
            }
        }
        Ok(Self { width, counts, first, offset, symbols })
    }

    fn decode(&self, bits: &mut Bits<'_>) -> Result<usize, &'static str> {
        let mut code = 0usize;
        for width in 1..=self.width {
            code = code * 2 + bits.read(1)?;
            if let Some(index) = code.checked_sub(self.first[width]) {
                if index < self.counts[width] { return Ok(self.symbols[self.offset[width] + index]); }
            }
        }
        Err(DEFLATE)
    }
}

struct Codes { literals: Huffman, distances: Huffman }

fn fixed_codes() -> &'static Codes {
    static FIXED: std::sync::OnceLock<Codes> = std::sync::OnceLock::new();
    FIXED.get_or_init(|| {
        let mut widths = [8; 288];
        widths[144..256].fill(9);
        widths[256..280].fill(7);
        Codes { literals: Huffman::new(&widths, Alphabet::Literals).unwrap(),
            distances: Huffman::new(&[5; 32], Alphabet::Distances).unwrap() }
    })
}

fn dynamic_codes(bits: &mut Bits<'_>) -> Result<Codes, &'static str> {
    const ORDER: [usize; 19] = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    let literals = bits.read(5)? + 257;
    let distances = bits.read(5)? + 1;
    let count = bits.read(4)? + 4;
    if literals > 286 { return Err(DEFLATE); }
    let mut alphabet = [0; 19];
    for &index in &ORDER[..count] { alphabet[index] = bits.read(3)?; }
    let code_lengths = Huffman::new(&alphabet, Alphabet::CodeLengths)?;
    let end = literals + distances;
    let mut widths = Vec::with_capacity(end);
    while widths.len() < end {
        let (width, count) = match code_lengths.decode(bits)? {
            16 => (*widths.last().ok_or(DEFLATE)?, bits.read(2)? + 3),
            17 => (0, bits.read(3)? + 3),
            18 => (0, bits.read(7)? + 11),
            width => (width, 1),
        };
        if widths.len() + count > end { return Err(DEFLATE); }
        widths.resize(widths.len() + count, width);
    }
    if widths[256] == 0 { return Err(DEFLATE); }
    Ok(Codes { literals: Huffman::new(&widths[..literals], Alphabet::Literals)?,
        distances: Huffman::new(&widths[literals..], Alphabet::Distances)? })
}

fn match_length(bits: &mut Bits<'_>, symbol: usize) -> Result<usize, &'static str> {
    const BASE: [usize; 29] = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
        35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
    let index = symbol - 257;
    let length = BASE.get(index).ok_or(DEFLATE)?;
    let extra = if (8..28).contains(&index) { index / 4 - 1 } else { 0 };
    Ok(*length + bits.read(extra)?)
}

fn match_distance(bits: &mut Bits<'_>, symbol: usize) -> Result<usize, &'static str> {
    match symbol {
        0..=3 => Ok(symbol + 1),
        4..=29 => {
            let extra = symbol / 2 - 1;
            Ok(((2 + symbol % 2) << extra) + 1 + bits.read(extra)?)
        }
        _ => Err(DEFLATE),
    }
}

fn compressed_block(bits: &mut Bits<'_>, codes: &Codes, raw: &mut Vec<u8>, limit: usize, window: usize)
    -> Result<(), &'static str> {
    loop {
        let symbol = codes.literals.decode(bits)?;
        match symbol {
            0..=255 if raw.len() < limit => raw.push(symbol as u8),
            0..=255 => return Err(DEFLATE),
            256 => return Ok(()),
            _ => {
                let count = match_length(bits, symbol)?;
                let code = codes.distances.decode(bits)?;
                let distance = match_distance(bits, code)?;
                if distance > window.min(raw.len()) || count > limit - raw.len() { return Err(DEFLATE); }
                for _ in 0..count { raw.push(raw[raw.len() - distance]); }
            }
        }
    }
}

fn adler(raw: &[u8]) -> u32 {
    let (mut low, mut high) = (1u32, 0u32);
    for chunk in raw.chunks(4096) {
        for &byte in chunk { low += u32::from(byte); high += low; }
        low %= 65521;
        high %= 65521;
    }
    high << 16 | low
}

fn inflate_exact(stored: &[u8], length: usize) -> Result<Vec<u8>, &'static str> {
    let cmf = stored[0];
    let flags = stored[1];
    if cmf & 15 != 8 || cmf >> 4 > 7 || u16::from_be_bytes([cmf, flags]) % 31 != 0 || flags & 32 != 0 {
        return Err(DEFLATE);
    }
    let window = 1 << ((cmf >> 4) + 8);
    let trailer = stored.len() - 4;
    let mut bits = Bits { data: &stored[2..trailer], position: 0 };
    let mut raw = Vec::with_capacity(length);
    loop {
        let final_block = bits.read(1)? != 0;
        match bits.read(2)? {
            0 => {
                let header = bits.bytes(4)?;
                let count = u16::from_le_bytes([header[0], header[1]]);
                let complement = u16::from_le_bytes([header[2], header[3]]);
                if count != !complement || usize::from(count) > length - raw.len() { return Err(DEFLATE); }
                raw.extend_from_slice(bits.bytes(usize::from(count))?);
            }
            1 => compressed_block(&mut bits, fixed_codes(), &mut raw, length, window)?,
            2 => {
                let codes = dynamic_codes(&mut bits)?;
                compressed_block(&mut bits, &codes, &mut raw, length, window)?;
            }
            _ => return Err(DEFLATE),
        }
        if final_block { break; }
    }
    bits.align();
    if bits.position / 8 != bits.data.len() || raw.len() != length { return Err(DEFLATE); }
    if adler(&raw) != u32::from_be_bytes(stored[trailer..].try_into().unwrap()) { return Err("Invalid v6 zlib checksum"); }
    Ok(raw)
}

pub(in crate::library) fn verify_frame(frame: &[u8], expected: Option<&RecordRef>) -> Result<(RecordRef, Vec<u8>), String> {
    let (reference, codec) = verify_length(frame)?;
    if expected.is_some_and(|item| *item != reference) {
        return Err("Project record reference mismatch".into());
    }
    let stored = &frame[HEADER_BYTES..];
    let raw = if codec == 0 { stored.to_vec() } else { inflate_exact(stored, reference.raw_bytes as usize)? };
    let mut digest = Sha256::new();
    digest.update(b"VSREC1");
    digest.update(reference.record_type.to_le_bytes());
    digest.update(&raw);
    let hash: Hash = digest.finalize().into();
    if hash != reference.hash {
        return Err("Invalid v6 record SHA-256".into());
    }
    Ok((reference, raw))
}

pub(in crate::library) fn take_frame<'a>(input: &mut &'a [u8]) -> Result<&'a [u8], String> {
    let prefix = input.get(..4).ok_or("Truncated project record span")?;
    let span = u32::from_le_bytes(prefix.try_into().unwrap()) as usize;
    if !(HEADER_BYTES..=MAX_FRAME_BYTES).contains(&span) {
        return Err("Invalid project record frame span".into());
    }
    let frame = input.get(4..4 + span).ok_or("Truncated project record frame")?;
    *input = &input[4 + span..];
    Ok(frame)
}

pub(in crate::library) struct SealRows {
    digest: Sha256,
    delta: Hash,
    previous: Option<Hash>,
    found_delta: bool,
    count: u64,
    bytes: u64,
}

impl SealRows {
    pub(in crate::library) fn new(delta: Hash) -> Self {
        let mut digest = Sha256::new();
        digest.update(b"VSSTAGE3");
        Self { digest, delta, previous: None, found_delta: false, count: 0, bytes: 0 }
    }

    pub(in crate::library) fn add(&mut self, reference: RecordRef) -> Result<(), String> {
        reference.validate()?;
        if self.previous.is_some_and(|hash| hash >= reference.hash) {
            return Err("Project stage hashes must be unique and strictly ascending".into());
        }
        if reference.hash == self.delta {
            if reference.record_type != 10 {
                return Err("Project stage delta must be type 10".into());
            }
            self.found_delta = true;
        }
        self.count += 1;
        self.bytes += u64::from(reference.raw_bytes);
        if self.count > MAX_GENERATION || self.bytes > MAX_GENERATION {
            return Err("Project stage size overflow".into());
        }
        self.digest.update(reference.hash);
        self.digest.update(reference.record_type.to_le_bytes());
        self.digest.update(reference.raw_bytes.to_le_bytes());
        self.previous = Some(reference.hash);
        Ok(())
    }

    pub(in crate::library) fn finish(self) -> Result<(Hash, u64, u64), String> {
        if !self.found_delta {
            return Err("Project stage delta is missing".into());
        }
        Ok((self.digest.finalize().into(), self.count, self.bytes))
    }
}

pub(in crate::library) mod parts {
    //! Ordered local named parts. Every dependency is read by full typed address
    //! through the caller's authenticated scope.

    use std::collections::HashSet;

    use serde::Deserialize;
    use serde_json::{json, Value};

    use crate::library::project_store::frames::RecordRef;
    use crate::library::project_store::codec::history::HistoryPart;
    use crate::library::project_store::codec::metadata::MetadataRecordRead;
    use crate::library::project_store::codec::pages::ScopedRecordReader;
    use crate::library::project_store::sides::slots::{read_side_json, read_side_refs, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS};

    pub(in crate::library) use encode::{verify_project_named_parts, write_project_named_parts};

    type Result<T> = std::result::Result<T, String>;

    const KIND: &str = "project-named-parts-v1";
    const JSON: u16 = 10;
    const LIST: u16 = 9;
    const PART_ROWS: usize = 64;
    const INLINE_CELLS: usize = 256;
    const CELL_ROWS: usize = 4096;
    const MAX_CELLS: usize = 200_000;
    const MAX_SAFE: i64 = (1 << 53) - 1;
    const STATE_BYTES: u64 = 512 * 1024 * 1024;

    fn invalid(field: &str) -> String {
        format!("Invalid project record named parts {field}")
    }

    fn require(condition: bool, field: &str) -> Result<()> {
        condition.then_some(()).ok_or_else(|| invalid(field))
    }

    fn fields(value: &Value, keys: &[&str]) -> bool {
        value.as_object().is_some_and(|map| map.len() == keys.len() && keys.iter().all(|key| map.contains_key(*key)))
    }

    fn check_size(size: [i64; 3]) -> Result<()> {
        require(size.into_iter().all(|dimension| (1..=MAX_SAFE).contains(&dimension)), "project size")
    }

    fn count(value: &Value, range: std::ops::RangeInclusive<usize>, field: &str) -> Result<usize> {
        value.as_u64().and_then(|n| usize::try_from(n).ok()).filter(|n| range.contains(n)).ok_or_else(|| invalid(field))
    }

    fn address(value: &Value) -> Result<RecordRef> {
        let reference = RecordRef::deserialize(value).map_err(|_| invalid("record address"))?;
        reference.validate()?;
        require(reference.raw_bytes > 0, "empty record")?;
        Ok(reference)
    }

    fn rows<'a>(value: &'a Value, length: usize, field: &str) -> Result<&'a [Value]> {
        value.as_array().filter(|rows| rows.len() == length).map(Vec::as_slice).ok_or_else(|| invalid(field))
    }

    struct StateBudget {
        remaining: u64,
    }

    impl StateBudget {
        fn reserve(&mut self, part: &HistoryPart, external_cells: usize) -> Result<()> {
            self.remaining = self.remaining.checked_sub(part::state_cost(part, external_cells))
                .ok_or_else(|| invalid("working state byte budget"))?;
            Ok(())
        }
    }

    // The side-list visitor has already resolved and checked the target JSON root.
    // Feed those same bytes back to the JSON codec without a second backend read.
    fn visit_json_rows(
        table: &Value,
        number_of_shards: usize,
        read: &mut ScopedRecordReader<'_>,
        mut visit: impl FnMut(Value, &mut ScopedRecordReader<'_>) -> Result<()>,
    ) -> Result<()> {
        let visited = read_side_refs(table, read, MAX_SIDE_EXPANDED_BYTES, number_of_shards, Some(JSON),
            &mut |root, raw, read| {
                let value = read_side_json(root, &mut |reference| {
                    if reference == root { Ok(raw.to_vec()) } else { read(reference) }
                }, MAX_SIDE_EXPANDED_BYTES)?;
                visit(value, read)
            })?;
        require(visited == number_of_shards, "shard count")
    }

    fn read_part_row(
        row: &Value,
        size: [i64; 3],
        known: &mut HashSet<String>,
        budget: &mut StateBudget,
        read: &mut ScopedRecordReader<'_>,
    ) -> Result<HistoryPart> {
        let row = rows(row, 2, "part row arity")?;
        let mut part = part::read(&row[0], size)?;
        require(known.insert(part.id.clone()), "duplicate part ID")?;
        let inline = part.cells.as_ref().map_or(0, Vec::len);
        let shards = &row[1];
        if shards.is_null() {
            budget.reserve(&part, 0)?;
            return Ok(part);
        }

        require(inline == INLINE_CELLS && fields(shards, &["count", "refs"]), "cell shard descriptor")?;
        let total = count(&shards["count"], INLINE_CELLS + 1..=MAX_CELLS, "cell count")?;
        budget.reserve(&part, total - inline)?;
        let cells = part.cells.as_mut().expect("checked inline cells");
        cells.reserve_exact(total - inline);
        visit_json_rows(&shards["refs"], (total - inline).div_ceil(CELL_ROWS), read, |value, _| {
            let remaining = total - cells.len();
            for position in rows(&value, remaining.min(CELL_ROWS), "cell shard row count")? {
                cells.push(part::cell(position, &part.bounds)?);
            }
            Ok(())
        })?;
        require(cells.len() == total, "incomplete cells")?;
        Ok(part)
    }

    fn read_named_parts(
        root: &RecordRef, size: [i64; 3], read: &mut ScopedRecordReader<'_>, state_bytes: u64,
    ) -> Result<Vec<HistoryPart>> {
        check_size(size)?;
        let descriptor = read_side_json(&json!(root), read, MAX_SIDE_EXPANDED_BYTES)?;
        require(fields(&descriptor, &["kind", "count", "refs"]) && descriptor["kind"] == KIND, "root descriptor")?;
        let total = count(&descriptor["count"], 0..=MAX_SIDE_REFS, "part count")?;
        let mut budget = StateBudget { remaining: state_bytes };
        let mut parts = Vec::new();
        let mut known = HashSet::new();
        visit_json_rows(&descriptor["refs"], total.div_ceil(PART_ROWS), read, |value, read| {
            for row in rows(&value, (total - parts.len()).min(PART_ROWS), "part shard row count")? {
                parts.push(read_part_row(row, size, &mut known, &mut budget, read)?);
            }
            Ok(())
        })?;
        require(parts.len() == total, "incomplete parts")?;
        Ok(parts)
    }

    /// Callback for `ProjectRecordMetadataReader::new`. The local empty effective
    /// address is null. This decoder also accepts the v6 zero-row table encoding.
    pub(in crate::library) fn read_project_named_parts(
        root: &RecordRef, size: [i64; 3], read: &mut MetadataRecordRead<'_>,
    ) -> Result<Vec<HistoryPart>> {
        read_named_parts(root, size, &mut |value| read(&address(value)?), STATE_BYTES)
    }

    mod encode {
        use std::collections::{HashMap, HashSet};

        use serde_json::{json, Value};
        use sha2::{Digest, Sha256};

        use crate::library::project_store::canonical::canonical_json;
        use crate::library::project_store::frames::Hash;
        use crate::library::project_store::codec::metadata::MetadataClosure;

        use super::{
            check_size, invalid, part, require, HistoryPart, MetadataRecordRead, RecordRef, Result, StateBudget,
            CELL_ROWS, INLINE_CELLS, JSON, KIND, LIST, MAX_SIDE_REFS, PART_ROWS, STATE_BYTES,
        };

        const CHUNK: u16 = 8;
        const CHUNK_BYTES: usize = 64 * 1024;
        const MAX_JSON_BYTES: usize = 32 * 1024 * 1024;
        const REF_BYTES: usize = 38;
        const REF_ROWS: usize = 1024;

        type Intern<'a> = dyn FnMut(&RecordRef, &[u8]) -> Result<()> + 'a;

        struct Encoder<'a, 'sink> {
            intern: &'a mut Intern<'sink>,
            seen: HashMap<Hash, RecordRef>,
            records: Vec<RecordRef>,
        }

        fn record_ref(record_type: u16, raw: &[u8]) -> Result<RecordRef> {
            let mut digest = Sha256::new();
            digest.update(b"VSREC1");
            digest.update(record_type.to_le_bytes());
            digest.update(raw);
            let raw_bytes = u32::try_from(raw.len()).map_err(|_| invalid("encoded record length"))?;
            let reference = RecordRef { record_type, raw_bytes, hash: digest.finalize().into() };
            reference.validate()?;
            Ok(reference)
        }

        fn table(tag: &[u8; 8], length: usize, digest: Hash, shards: &[RecordRef]) -> Vec<u8> {
            let mut raw = Vec::with_capacity(48 + 32 * shards.len());
            raw.extend_from_slice(tag);
            raw.extend_from_slice(&(length as u64).to_le_bytes());
            raw.extend_from_slice(&digest);
            for shard in shards {
                raw.extend_from_slice(&shard.hash);
            }
            raw
        }

        impl Encoder<'_, '_> {
            fn put(&mut self, kind: u16, raw: &[u8]) -> Result<RecordRef> {
                let address = record_ref(kind, raw)?;
                if let Some(known) = self.seen.get(&address.hash) {
                    require(*known == address, "conflicting typed address")?;
                } else {
                    (self.intern)(&address, raw)?;
                    self.seen.insert(address.hash, address);
                    self.records.push(address);
                }
                Ok(address)
            }

            fn json(&mut self, value: &Value) -> Result<RecordRef> {
                // Each caller builds a fixed-depth schema with at most 64 bounded part
                // rows or 4,096 positions, also below the side JSON value-count cap.
                let payload = canonical_json(value)?;
                require(payload.len() <= MAX_JSON_BYTES, "JSON byte budget")?;
                let shards = payload.chunks(CHUNK_BYTES).map(|raw| self.put(CHUNK, raw)).collect::<Result<Vec<_>>>()?;
                self.put(JSON, &table(b"VSSJSN01", payload.len(), Sha256::digest(&payload).into(), &shards))
            }

            fn refs(&mut self, targets: &[RecordRef]) -> Result<RecordRef> {
                let mut digest = Sha256::new();
                let mut shards = Vec::with_capacity(targets.len().div_ceil(REF_ROWS));
                for group in targets.chunks(REF_ROWS) {
                    let mut raw = Vec::with_capacity(8 + group.len() * REF_BYTES);
                    raw.extend_from_slice(b"VSSROW01");
                    for address in group {
                        raw.extend_from_slice(&address.record_type.to_le_bytes());
                        raw.extend_from_slice(&address.raw_bytes.to_le_bytes());
                        raw.extend_from_slice(&address.hash);
                    }
                    digest.update(&raw[8..]);
                    shards.push(self.put(LIST, &raw)?);
                }
                self.put(LIST, &table(b"VSSREF01", targets.len() * REF_BYTES, digest.finalize().into(), &shards))
            }

            fn part_row(&mut self, part: &HistoryPart) -> Result<Value> {
                let header = part::header_json(part);
                let tail = match part.cells.as_deref() {
                    Some(cells) if cells.len() > INLINE_CELLS => {
                        let shards = cells[INLINE_CELLS..].chunks(CELL_ROWS)
                            .map(|cells| self.json(&part::cells_json(cells))).collect::<Result<Vec<_>>>()?;
                        json!({"count": cells.len(), "refs": self.refs(&shards)?})
                    }
                    _ => Value::Null,
                };
                Ok(json!([header, tail]))
            }
        }

        /// Emit deterministic effective references from independently decoded/replayed
        /// S1 rows, in insertion order. The sink receives each distinct exact address
        /// with its canonical raw bytes. Writes stay provisional until the caller seals
        /// a lease. The returned closure is root first, then in first emission order.
        pub(in crate::library) fn write_project_named_parts<'a>(
            parts: impl IntoIterator<Item = &'a HistoryPart>, size: [i64; 3],
            intern: &mut dyn FnMut(&RecordRef, &[u8]) -> Result<()>,
        ) -> Result<Option<MetadataClosure>> {
            check_size(size)?;
            let mut encoder = Encoder { intern, seen: HashMap::new(), records: Vec::new() };
            let mut budget = StateBudget { remaining: STATE_BYTES };
            let mut ids = HashSet::new();
            let mut shards = Vec::new();
            let mut rows = Vec::with_capacity(PART_ROWS);
            for part in parts {
                require(ids.len() < MAX_SIDE_REFS && ids.insert(part.id.as_str()), "duplicate part ID or part count")?;
                part::validate(part, size)?;
                budget.reserve(part, 0)?;
                rows.push(encoder.part_row(part)?);
                if rows.len() == PART_ROWS {
                    let full = std::mem::replace(&mut rows, Vec::with_capacity(PART_ROWS));
                    shards.push(encoder.json(&Value::Array(full))?);
                }
            }
            if ids.is_empty() {
                return Ok(None);
            }
            if !rows.is_empty() {
                shards.push(encoder.json(&Value::Array(rows))?);
            }
            let list = encoder.refs(&shards)?;
            let root = encoder.json(&json!({"kind": KIND, "count": ids.len(), "refs": list}))?;
            let mut records = encoder.records;
            debug_assert_eq!(records.last(), Some(&root));
            records.rotate_right(1);
            Ok(Some(MetadataClosure { root, records }))
        }

        /// For a replay destination, check every regenerated member against the prior
        /// pin or sealed inventory, including members collected outside the prior pin.
        /// The caller compares the derived root to the signed head and rejects unused
        /// staged members before publishing. Replay itself stays on the prior pin.
        pub(in crate::library) fn verify_project_named_parts<'a>(
            parts: impl IntoIterator<Item = &'a HistoryPart>, size: [i64; 3], read_reachable: &mut MetadataRecordRead<'_>,
        ) -> Result<Option<MetadataClosure>> {
            write_project_named_parts(parts, size, &mut |address, expected| {
                let actual = read_reachable(address)?;
                require(actual.as_slice() == expected, "regenerated record bytes")
            })
        }

    }

    mod part {
        use std::collections::HashSet;

        use serde_json::{json, Value};

        use crate::library::project_store::codec::history::{HistoryBox, HistoryPart};

        use super::{fields, invalid, require, Result, INLINE_CELLS, MAX_CELLS};

        fn position(value: &Value) -> Result<[i64; 3]> {
            let keys = ["x", "y", "z"];
            require(fields(value, &keys), "position fields")?;
            let axis = |key| value[key].as_i64().ok_or_else(|| invalid("position integer"));
            Ok([axis("x")?, axis("y")?, axis("z")?])
        }

        fn bounds(value: &Value) -> Result<HistoryBox> {
            Ok(HistoryBox { min: position(&value["min"])?, max: position(&value["max"])? })
        }

        fn box_row(value: &Value) -> Result<HistoryBox> {
            require(fields(value, &["min", "max"]), "box fields")?;
            bounds(value)
        }

        fn contains(bounds: &HistoryBox, position: [i64; 3]) -> bool {
            (0..3).all(|axis| (bounds.min[axis]..=bounds.max[axis]).contains(&position[axis]))
        }

        pub(super) fn cell(value: &Value, bounds: &HistoryBox) -> Result<[i64; 3]> {
            let position = position(value)?;
            require(contains(bounds, position), "cell outside part bounds")?;
            Ok(position)
        }

        fn string(value: &Value) -> Result<String> {
            value.as_str().map(str::to_owned).ok_or_else(|| invalid("text field"))
        }

        fn array<T>(value: Option<&Value>, limit: usize, decode: impl FnMut(&Value) -> Result<T>) -> Result<Option<Vec<T>>> {
            value.map(|value| {
                let rows = value.as_array().filter(|rows| rows.len() <= limit).ok_or_else(|| invalid("part array length"))?;
                rows.iter().map(decode).collect()
            }).transpose()
        }

        fn js_space(ch: char) -> bool {
            matches!(ch, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
                | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
        }

        fn text_ok(text: &str, max_units: usize, allow_blank: bool) -> bool {
            text.encode_utf16().take(max_units + 1).count() <= max_units && (allow_blank || !text.trim_matches(js_space).is_empty())
        }

        fn block_ok(state: &str) -> bool {
            let name = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_.-".contains(&byte);
            state.len() <= 512 && state.split_once(':').is_some_and(|(namespace, path)| {
                !namespace.is_empty() && !path.is_empty() && namespace.bytes().all(name)
                    && path.bytes().all(|byte| name(byte) || byte == b'/')
            })
        }

        pub(super) fn validate(part: &HistoryPart, size: [i64; 3]) -> Result<()> {
            require(text_ok(&part.id, 256, false) && text_ok(&part.name, 256, false), "part ID or name")?;
            require(part.parent.as_ref().is_none_or(|id| id != &part.id && text_ok(id, 256, false))
                && part.group.as_ref().is_none_or(|group| text_ok(group, 48, false))
                && part.note.as_ref().is_none_or(|note| text_ok(note, 300, true)), "part text metadata")?;
            let b = &part.bounds;
            require((0..3).all(|axis| 0 <= b.min[axis] && b.min[axis] <= b.max[axis] && b.max[axis] < size[axis]),
                "part outside project bounds")?;
            require(part.boxes.as_ref().is_none_or(|boxes| boxes.len() <= 64 && boxes.iter().all(|row| {
                contains(row, row.min) && contains(b, row.min) && contains(b, row.max)
            })), "part boxes")?;
            require(part.cells.as_ref().is_none_or(|cells| cells.len() <= MAX_CELLS && cells.iter().all(|cell| contains(b, *cell))),
                "part cells")?;
            require(!part.manual || part.boxes.as_ref().is_some_and(|boxes| !boxes.is_empty())
                || part.cells.as_ref().is_some_and(|cells| !cells.is_empty()), "manual part geometry")?;
            if let Some(blocks) = &part.blocks {
                let mut seen = HashSet::new();
                require((1..=64).contains(&blocks.len()) && blocks.iter().all(|block| block_ok(block) && seen.insert(block)),
                    "part block filter")?;
            }
            Ok(())
        }

        // The type-6/7 decoder owns its binary tuples. These side JSON objects carry
        // the same S1 fields and normalize into the very same HistoryPart type.
        pub(super) fn read(value: &Value, size: [i64; 3]) -> Result<HistoryPart> {
            let required = ["id", "name", "min", "max"];
            let optional = ["manual", "parent", "group", "note", "boxes", "cells", "blocks"];
            require(value.as_object().is_some_and(|map| required.iter().all(|key| map.contains_key(*key))
                && map.keys().all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))), "part fields")?;
            let manual = match value.get("manual") {
                None => false,
                Some(Value::Bool(true)) => true,
                _ => return Err(invalid("part source")),
            };
            let part = HistoryPart {
                id: string(&value["id"])?,
                name: string(&value["name"])?,
                bounds: bounds(value)?,
                manual,
                parent: value.get("parent").map(string).transpose()?,
                group: value.get("group").map(string).transpose()?,
                note: value.get("note").map(string).transpose()?,
                boxes: array(value.get("boxes"), 64, box_row)?,
                cells: array(value.get("cells"), INLINE_CELLS, position)?,
                blocks: array(value.get("blocks"), 64, string)?,
            };
            validate(&part, size)?;
            Ok(part)
        }

        pub(super) fn state_cost(part: &HistoryPart, external_cells: usize) -> u64 {
            let text = [Some(&part.id), Some(&part.name), part.parent.as_ref(), part.group.as_ref(), part.note.as_ref()];
            let units: usize = text.into_iter().flatten().chain(part.blocks.iter().flatten()).map(|s| s.encode_utf16().count()).sum();
            let cells = part.cells.as_ref().map_or(0, Vec::len) + external_cells;
            let boxes = part.boxes.as_ref().map_or(0, Vec::len);
            256 + (2 * units + 64 * cells + 160 * boxes) as u64
        }

        fn position_json(&[x, y, z]: &[i64; 3]) -> Value {
            json!({"x": x, "y": y, "z": z})
        }

        pub(super) fn cells_json(cells: &[[i64; 3]]) -> Value {
            Value::Array(cells.iter().map(position_json).collect())
        }

        pub(super) fn header_json(part: &HistoryPart) -> Value {
            let mut value = json!({"id": part.id, "name": part.name,
                "min": position_json(&part.bounds.min), "max": position_json(&part.bounds.max)});
            if part.manual { value["manual"] = json!(true); }
            for (key, text) in [("parent", &part.parent), ("group", &part.group), ("note", &part.note)] {
                if let Some(text) = text { value[key] = json!(text); }
            }
            if let Some(boxes) = &part.boxes {
                value["boxes"] = Value::Array(boxes.iter().map(|row| json!({"min": position_json(&row.min), "max": position_json(&row.max)})).collect());
            }
            if let Some(cells) = &part.cells { value["cells"] = cells_json(&cells[..cells.len().min(INLINE_CELLS)]); }
            if let Some(blocks) = &part.blocks { value["blocks"] = json!(blocks); }
            value
        }
    }
}

pub(in crate::library) mod catalog {
    //! Isolated native identity and recipe catalog. The planner owns authorization,
    //! the physical membership roots, and the IMMEDIATE publication transaction.

    use rusqlite::{params, OptionalExtension, Transaction};
    use serde::{de::DeserializeOwned, Deserialize, Serialize};
    use serde_json::Value;
    use sha2::{Digest, Sha256};

    use crate::library::project_store::canonical::{parse_canonical_json, validate_head};
    use crate::library::project_store::sides::attachments::{BaseRecipeKey, RecipeBackend, RecipeScope};
    use crate::library::project_store::frames::{Hash, RecordRef};
    use crate::library::project_store::codec::path::decode_project_path_node;
    use crate::library::project_store::frames::{pin_snapshot, read_pin_record, PinSnapshot, RecordTime, Scope};
    use crate::library::MAX_GENERATION;

    pub(in crate::library) use ingest::{
        abort_catalog_ingest, append_catalog_batch, begin_catalog_ingest, finish_catalog_ingest,
        ingest_flattened_recipes, retire_catalog_scratch,
        CatalogIngest, CatalogSource, CatalogSourceIdentity, CatalogSourceKind,
        retire_migration_catalog, FrozenOwners, MigrationCatalog,
    };
    pub(in crate::library) use publication::{
        prepare_catalog_publication, publish_catalog, CatalogWrite,
    };
    pub(in crate::library) use schema::{has_node_id, secondary_available};

    type Result<T> = std::result::Result<T, String>;

    fn invalid(field: &str) -> String { format!("Invalid project record catalog {field}") }
    fn db(error: rusqlite::Error) -> String { error.to_string() }

    fn require(condition: bool, field: &str) -> Result<()> {
        condition.then_some(()).ok_or_else(|| invalid(field))
    }

    fn count(value: &Value) -> Result<u64> {
        value.as_u64().filter(|&n| n <= MAX_GENERATION).ok_or_else(|| invalid("counter"))
    }

    fn sql_count(value: u64) -> Result<i64> {
        require(value <= MAX_GENERATION, "counter")?;
        i64::try_from(value).map_err(|_| invalid("SQLite counter"))
    }

    fn project_id(id: &str) -> Result<()> {
        require(!id.is_empty() && id.len() <= 512 && !id.chars().any(char::is_control), "project or operation ID")
    }

    fn history_id(id: &str) -> Result<()> {
        let nonblank = |s: &str| !s.trim_matches(|c: char| c != '\u{0085}' && (c.is_whitespace() || c == '\u{feff}')).is_empty();
        let within = |s: &str| s.encode_utf16().take(513).count() <= 512;
        require(nonblank(id) && !id.contains('\0') && (within(id) || id.rsplit_once(':').is_some_and(|(prefix, suffix)| {
            nonblank(prefix) && within(prefix) && suffix.len() <= 16 && suffix.parse::<u64>().is_ok_and(|n| {
                n <= MAX_GENERATION && n.to_string() == suffix
            })
        })), "history ID")
    }

    fn marker_id(marker: &str) -> Result<()> {
        require(!marker.is_empty() && marker.encode_utf16().take(257).count() <= 256, "marker")
    }

    fn check_ref(reference: RecordRef, kind: u16) -> Result<RecordRef> {
        reference.validate()?;
        require(reference.record_type == kind && reference.raw_bytes > 0, "typed reference")?;
        Ok(reference)
    }

    fn address(value: &Value, kind: u16) -> Result<RecordRef> {
        check_ref(RecordRef::deserialize(value).map_err(|_| invalid("address"))?, kind)
    }

    fn optional_address(value: &Value, kind: u16) -> Result<Option<RecordRef>> {
        if value.is_null() { Ok(None) } else { address(value, kind).map(Some) }
    }

    fn wire(reference: RecordRef) -> Result<Value> {
        serde_json::to_value(reference).map_err(|_| invalid("wire reference"))
    }

    fn digest(domain: &[u8], parts: &[&[u8]]) -> Hash {
        let mut sha = Sha256::new();
        sha.update(domain);
        for part in parts { sha.update(part); }
        sha.finalize().into()
    }

    fn encode(value: &impl Serialize) -> Result<Vec<u8>> {
        serde_json::to_vec(value).map_err(|_| invalid("encoding"))
    }

    fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Result<T> {
        serde_json::from_slice(bytes).map_err(|_| invalid("stored payload"))
    }

    fn stored_hash(bytes: Vec<u8>) -> Result<Hash> {
        bytes.try_into().map_err(|_| invalid("stored hash length"))
    }

    fn atomic<T>(tx: &Transaction<'_>, work: impl FnOnce() -> Result<T>) -> Result<T> {
        tx.execute_batch("SAVEPOINT project_catalog_write").map_err(db)?;
        let result = work();
        if result.is_err() { tx.execute_batch("ROLLBACK TO project_catalog_write").map_err(db)?; }
        tx.execute_batch("RELEASE project_catalog_write").map_err(db)?;
        result
    }

    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    #[serde(deny_unknown_fields)]
    struct Base {
        id: String,
        root: RecordRef,
        metadata: RecordRef,
    }

    impl Base {
        fn read(id: &Value, root: &Value, metadata: &Value) -> Result<Self> {
            let id = id.as_str().ok_or_else(|| invalid("base ID"))?;
            history_id(id)?;
            Ok(Self { id: id.into(), root: address(root, 2)?, metadata: address(metadata, 10)? })
        }

        fn matches(&self, key: &BaseRecipeKey) -> bool {
            self.id == key.base_id && self.root == key.base && self.metadata == key.base_metadata
        }
    }

    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    #[serde(deny_unknown_fields)]
    struct Point {
        reference: RecordRef,
        position: u64,
        node_id: String,
        root: RecordRef,
        markers: Option<Hash>,
    }

    fn prefix_checksum(catalog: i64, path: Hash, bytes: &[u8]) -> Hash {
        digest(b"VSCATPREFIX1", &[&catalog.to_le_bytes(), &path, bytes])
    }

    fn read_prefix(tx: &Transaction<'_>, catalog: i64, reference: RecordRef) -> Result<Point> {
        let (bytes, checksum): (Vec<u8>, Vec<u8>) = tx.query_row(
            "SELECT CASE WHEN length(payload) BETWEEN 1 AND 8192 THEN payload END, checksum
             FROM project_catalog_prefixes WHERE catalog = ?1 AND path = ?2",
            params![catalog, &reference.hash[..]], |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional().map_err(db)?.ok_or_else(|| invalid("missing prefix"))?;
        require(stored_hash(checksum)? == prefix_checksum(catalog, reference.hash, &bytes), "prefix checksum")?;
        let point: Point = decode(&bytes)?;
        require(point.reference == reference && sql_count(point.position)? > 0, "prefix identity")?;
        history_id(&point.node_id)?;
        check_ref(point.root, 2)?;
        Ok(point)
    }

    fn save_prefix(tx: &Transaction<'_>, catalog: i64, point: &Point) -> Result<()> {
        let path = point.reference.hash;
        let bytes = encode(point)?;
        let checksum = prefix_checksum(catalog, path, &bytes);
        tx.execute("INSERT INTO project_catalog_prefixes VALUES (?1, ?2, ?3, ?4)",
            params![catalog, &path[..], bytes, &checksum[..]]).map_err(db)?;
        Ok(())
    }

    #[derive(Debug, Eq, PartialEq)]
    pub(in crate::library) struct CatalogBranch {
        catalog: i64,
        base: Base,
        cursor: Option<Point>,
        tip: Option<Point>,
    }

    impl CatalogBranch {
        pub(in crate::library) fn base_id(&self) -> &str { &self.base.id }
        pub(in crate::library) fn base_refs(&self) -> (RecordRef, RecordRef) { (self.base.root, self.base.metadata) }
        pub(in crate::library) fn tip(&self) -> Option<RecordRef> { self.tip.as_ref().map(|point| point.reference) }
        pub(in crate::library) fn cursor(&self) -> Option<RecordRef> { self.cursor.as_ref().map(|point| point.reference) }

        fn read(tx: &Transaction<'_>, active: &ingest::Build, head: &Value) -> Result<Self> {
            validate_head(head)?;
            let refs = &head["refs"];
            let base = Base::read(&head["baseId"], &refs["base"], &refs["baseMetadata"])?;
            require(base == active.progress.source.base, "branch base binding")?;
            let point = |key: &str, id: &str, position: &str| -> Result<Option<Point>> {
                let position = count(&head[position])?;
                let result = optional_address(&refs[key], 10)?.map(|r| read_prefix(tx, active.id, r)).transpose()?;
                require(result.as_ref().map_or(0, |p| p.position) == position
                    && result.as_ref().map(|p| p.node_id.as_str()) == head[id].as_str(), "branch point binding")?;
                if let Some(point) = &result {
                    ingest::check_node_reservation(tx, active, point)?;
                }
                Ok(result)
            };
            let tip = point("tip", "latestEditId", "latestVersion")?;
            let cursor = if refs["cursorNode"] == refs["tip"] { tip.clone() } else { point("cursorNode", "headEditId", "cursor")? };
            require(cursor.as_ref().map_or(base.root, |point| point.root) == address(&refs["current"], 2)?, "branch cursor root")?;
            Ok(Self { catalog: active.id, base, cursor, tip })
        }
    }

    /// Read authorization from the physical store in the same transaction as the
    /// catalog point reads. Keep the complete selected `PinSnapshot` from native code.
    pub(in crate::library) struct CatalogPin {
        head: Value,
        branch: CatalogBranch,
        flattened: Option<Hash>,
    }

    impl CatalogPin {
        pub(in crate::library) fn open(tx: &Transaction<'_>, scope: &Scope, selected: &PinSnapshot, now: RecordTime) -> Result<Self> {
            let pin = pin_snapshot(tx, scope, &selected.pin_id, now)?;
            require(&pin == selected, "pin grant changed")?;
            let head = serde_json::from_str::<Value>(&pin.head).map_err(|_| invalid("pinned head bytes"))?;
            schema::check_project(tx, head["id"].as_str().ok_or_else(|| invalid("pinned project"))?)?;
            let active = ingest::active_branch(tx, &head)?;
            let branch = CatalogBranch::read(tx, &active, &head)?;
            for point in branch.tip.iter().chain(branch.cursor.iter().filter(|p| Some(*p) != branch.tip.as_ref())) {
                let raw = read_pin_record(tx, scope, &pin.pin_id, &point.reference, now)?;
                let path = decode_project_path_node(&wire(point.reference)?, &raw)?;
                let node = path.node();
                require(node.base_id == branch.base.id && node.node_id == point.node_id && node.position == point.position
                    && address(&node.root, 2)? == point.root, "scoped pin path")?;
            }
            Ok(Self { head, branch, flattened: active.progress.flattened })
        }

        pub(in crate::library) fn branch(&self) -> &CatalogBranch { &self.branch }
    }

    /// A RecipeBackend is bound to one SQL snapshot and one native grant.
    pub(in crate::library) struct CatalogRecipes<'a, 'conn> {
        tx: &'a Transaction<'conn>,
        grant: RecipeGrant<'a>,
        catalog: i64,
        base: Base,
        latest: u64,
        markers: Option<Hash>,
        flattened: Option<Hash>,
    }

    enum RecipeGrant<'a> { Pin(Value), Snapshot(&'a CatalogSource) }

    impl<'a, 'conn> CatalogRecipes<'a, 'conn> {
        pub(in crate::library) fn pinned(tx: &'a Transaction<'conn>, scope: &Scope, selected: &PinSnapshot, now: RecordTime)
            -> Result<Self> {
            let pin = CatalogPin::open(tx, scope, selected, now)?;
            let (latest, markers) = pin.branch.tip.as_ref().map_or((0, None), |tip| (tip.position, tip.markers));
            Ok(Self { tx, grant: RecipeGrant::Pin(pin.head), catalog: pin.branch.catalog,
                base: pin.branch.base, latest, markers, flattened: pin.flattened })
        }

        pub(in crate::library) fn snapshot(tx: &'a Transaction<'conn>, ingest: &CatalogIngest, source: &'a CatalogSource, now: i64)
            -> Result<Self> {
            let build = ingest::read_ready(tx, ingest, source, now)?;
            let markers = build.progress.last.as_ref().and_then(|tip| tip.markers);
            Ok(Self { tx, grant: RecipeGrant::Snapshot(source), catalog: build.id,
                base: source.data.base.clone(), latest: source.data.latest, markers, flattened: build.progress.flattened })
        }

        fn check_scope(&self, scope: RecipeScope<'_>) -> Result<()> {
            require(match (&self.grant, scope) {
                (RecipeGrant::Pin(observed), RecipeScope::Pinned { head }) => observed == head,
                (RecipeGrant::Snapshot(source), RecipeScope::Snapshot { project_id, op_id, snapshot }) => {
                    source.data.project_id == project_id && source.data.op_id == op_id && source.data.snapshot == snapshot
                }
                _ => false,
            }, "recipe scope")
        }
    }

    impl RecipeBackend for CatalogRecipes<'_, '_> {
        fn first_marker(&mut self, scope: RecipeScope<'_>, marker: &str, through: u64) -> Result<Option<u64>> {
            self.check_scope(scope)?;
            marker_id(marker)?;
            require(through <= self.latest, "marker query range")?;
            let Some(bytes) = trie::lookup(self.tx, self.catalog, self.markers, marker)? else { return Ok(None); };
            let position = u64::from_le_bytes(bytes.try_into().map_err(|_| invalid("marker position size"))?);
            require((1..=self.latest).contains(&position), "marker position")?;
            Ok((position <= through).then_some(position))
        }

        fn flattened_recipe(&mut self, scope: RecipeScope<'_>, key: &BaseRecipeKey) -> Result<Option<BaseRecipeKey>> {
            self.check_scope(scope)?;
            require(self.base.matches(key), "flattened base binding")?;
            marker_id(&key.marker)?;
            check_ref(key.recipe, 10)?;
            let Some(bytes) = trie::lookup(self.tx, self.catalog, self.flattened, &key.marker)? else { return Ok(None); };
            let observed: RecordRef = decode(&bytes)?;
            check_ref(observed, 10)?;
            Ok((observed == key.recipe).then(|| key.clone()))
        }
    }

    mod ingest {
        use super::*;

        mod frozen_identity {
            include!("frozen_identity.rs");
        }
        pub(in crate::library) use frozen_identity::FrozenOwners;
        use crate::library::{
            project_store::migration::Activation,
            project_store::codec::history::{read_retained_history_step, HistoryStep},
            project_store::codec::pages::ScopedRecordReader,
            project_store::codec::path::{decode_project_path_node, ProjectPathRecord},
            project_store::sides::slots::{read_side_json, MAX_SIDE_EXPANDED_BYTES},
            project_store::codec::snapshot::SnapshotBinding,
            project_store::frames::Expected,
        };

        use schema::{identity, reserve, Identity};

        const BATCH: usize = 64;
        const RETIRE_BATCH: u32 = 1024;

        #[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
        pub(in crate::library) enum CatalogSourceKind { Snapshot, CurrentOnlyImport, Migration, PromotedFullImport }

        impl CatalogSourceKind {
            pub(in crate::library) fn is_recipe_import(self) -> bool {
                matches!(self, Self::CurrentOnlyImport | Self::PromotedFullImport)
            }
        }

        /// Native observation of the source lease/capture and revision. The backend
        /// derives `capture` from its validated source, grant, and stage or migration
        /// authority. Observe it again in each transaction that uses the source.
        #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
        #[serde(deny_unknown_fields)]
        pub(in crate::library) struct CatalogSourceIdentity {
            pub(in crate::library) kind: CatalogSourceKind,
            pub(in crate::library) capture: Hash,
            pub(in crate::library) revision: u64,
        }

        #[derive(Clone, Debug, Eq, PartialEq)]
        pub(in crate::library) struct CatalogSource { pub(super) data: Source }

        #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
        #[serde(deny_unknown_fields)]
        pub(super) struct Source {
            pub(super) project_id: String,
            pub(super) op_id: String,
            pub(super) snapshot: RecordRef,
            pub(super) expected: Option<Expected>,
            pub(super) base: Base,
            pub(super) latest: u64,
            pub(super) tip: Option<RecordRef>,
            pub(super) cursor: u64,
            pub(super) cursor_node: Option<RecordRef>,
            origin: CatalogSourceIdentity,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            pub(super) legacy_binding: Option<Hash>,
        }

        impl CatalogSource {
            /// `binding` and the scoped reader come from the validated snapshot or
            /// migration source. The exact canonical intent is authenticated here.
            pub(in crate::library) fn read(binding: &SnapshotBinding<'_>, origin: CatalogSourceIdentity,
                reader: &mut ScopedRecordReader<'_>) -> Result<Self> {
                project_id(binding.project_id)?;
                project_id(binding.op_id)?;
                sql_count(origin.revision)?;
                let raw = read_source_intent(binding.snapshot, reader)?;
                let intent = parse_canonical_json(&raw)?;
                let fields = ["formatVersion", "kind", "baseId", "lineage", "summary", "cursor", "latestVersion",
                    "revision", "blockRevision", "base", "tip", "cursorNode", "checkpoint", "baseMetadata", "attachments"];
                require(intent.as_object().is_some_and(|o| o.len() == fields.len() && fields.iter().all(|key| o.contains_key(*key)))
                    && intent["formatVersion"] == 3 && intent["kind"] == "snapshot", "snapshot source role")?;
                let base = Base::read(&intent["baseId"], &intent["base"], &intent["baseMetadata"])?;
                let (latest, cursor) = (count(&intent["latestVersion"])?, count(&intent["cursor"])?);
                let revision = count(&intent["revision"])?;
                let (tip, cursor_node) = (optional_address(&intent["tip"], 10)?, optional_address(&intent["cursorNode"], 10)?);
                require(cursor <= latest && latest + u64::from(cursor < latest) <= revision
                    && count(&intent["blockRevision"])? <= revision && (latest == 0) == tip.is_none()
                    && (cursor == 0) == cursor_node.is_none() && (cursor == latest) == (cursor_node == tip)
                    && (origin.kind != CatalogSourceKind::CurrentOnlyImport || latest == 0), "source path binding")?;
                Ok(Self { data: Source { project_id: binding.project_id.into(), op_id: binding.op_id.into(), snapshot: binding.snapshot,
                    expected: binding.expected.clone(), base, latest, tip, cursor, cursor_node, origin, legacy_binding: None } })
            }

            pub(in crate::library) fn identity(&self) -> &CatalogSourceIdentity { &self.data.origin }

            pub(in crate::library) fn allows_flattened_recipes(&self) -> bool {
                let kind = self.identity().kind;
                kind.is_recipe_import() && (kind != CatalogSourceKind::CurrentOnlyImport || self.data.latest == 0)
            }
        }

        /// Catalog ingestion for the verified v2 route. The anchor is the admission
        /// stage's own control record. No snapshot descriptor or Commit is involved.
        pub(in crate::library) struct MigrationCatalog {
            source: CatalogSource,
            ingest: CatalogIngest,
        }

        impl MigrationCatalog {
            pub(in crate::library) fn begin(tx: &Transaction<'_>, migration: &Activation, scope: &Scope,
                frozen: &FrozenOwners, now: RecordTime) -> Result<Self> {
                migration.check(tx, scope, now)?;
                let head = migration.head();
                let refs = &head["refs"];
                let base = Base::read(&head["baseId"], &refs["base"], &refs["baseMetadata"])?;
                for reference in [base.root, base.metadata] {
                    migration.read(tx, scope, &reference, now)?;
                }
                let source = CatalogSource { data: Source {
                    project_id: migration.project_id().into(), op_id: migration.stage().stage_id.clone(),
                    snapshot: migration.anchor(), expected: None, base,
                    latest: count(&head["latestVersion"])?, tip: optional_address(&refs["tip"], 10)?,
                    cursor: count(&head["cursor"])?, cursor_node: optional_address(&refs["cursorNode"], 10)?,
                    origin: CatalogSourceIdentity { kind: CatalogSourceKind::Migration, capture: migration.capture(),
                        revision: count(&head["generation"])? },
                    legacy_binding: Some(migration.capture()),
                }};
                let stamp = now.millis();
                let ingest = resume_catalog_ingest(tx, &source, stamp)?
                    .map_or_else(|| begin_ingest(tx, &source, migration.stage().expires_at, stamp, Some(frozen)), Ok)?;
                Ok(Self { source, ingest })
            }

            fn check(&self, tx: &Transaction<'_>, migration: &Activation, scope: &Scope, now: RecordTime) -> Result<()> {
                migration.check(tx, scope, now)?;
                require(self.source.data.origin.capture == migration.capture()
                    && self.source.data.op_id == migration.stage().stage_id, "migration owner")
            }

            pub(in crate::library) fn position(&self) -> u64 { self.ingest.position() }

            pub(in crate::library) fn append(&mut self, tx: &Transaction<'_>, migration: &Activation, scope: &Scope,
                paths: &[RecordRef], frozen: &FrozenOwners, now: RecordTime) -> Result<()> {
                self.check(tx, migration, scope, now)?;
                let read = &mut |wire: &Value| {
                    let reference = RecordRef::deserialize(wire).map_err(|_| invalid("migration address"))?;
                    migration.read(tx, scope, &reference, now)
                };
                self.ingest = append_batch(tx, &self.ingest, &self.source, paths, read, now.millis(), Some(frozen))?;
                Ok(())
            }

            pub(in crate::library) fn finish(&mut self, tx: &Transaction<'_>, migration: &Activation, scope: &Scope,
                now: RecordTime) -> Result<()> {
                self.check(tx, migration, scope, now)?;
                self.ingest = finish_catalog_ingest(tx, &self.ingest, &self.source, now.millis())?;
                Ok(())
            }

            pub(in crate::library) fn publish(&self, tx: &Transaction<'_>, migration: &Activation, scope: &Scope,
                now: RecordTime) -> Result<()> {
                self.check(tx, migration, scope, now)?;
                atomic(tx, || {
                    let build = read_ready(tx, &self.ingest, &self.source, now.millis())?;
                    let head = migration.head();
                    let branch = CatalogBranch::read(tx, &build, head)?;
                    require(branch.tip() == self.source.data.tip && branch.cursor() == self.source.data.cursor_node,
                        "migration branch")?;
                    let project = migration.project_id();
                    require(schema::secondary_available(tx, project)?, "migration project identity already reserved")?;
                    reserve(tx, Identity::Project, project, None)?;
                    activate(tx, build)?;
                    Ok(())
                })
            }
        }

        fn read_source_intent(reference: RecordRef, reader: &mut ScopedRecordReader<'_>) -> Result<Vec<u8>> {
            check_ref(reference, 10)?;
            let raw = reader(&wire(reference)?)?;
            require(raw.len() == reference.raw_bytes as usize && reference.hash ==
                digest(b"VSREC1", &[&10u16.to_le_bytes(), &raw]), "snapshot source bytes")?;
            Ok(raw)
        }

        /// Independently read the exact marker-item pair from the validated current-only
        /// import manifest and normalized recipe collection. An editable attachment table
        /// or a caller's asserted current-only flag cannot provide this observation.
        pub(in crate::library) type FlattenedRecipeObservation<'a> =
            dyn FnMut(&CatalogSource, &BaseRecipeKey) -> Result<Option<BaseRecipeKey>> + 'a;

        #[derive(Clone, Copy, Debug, Eq, PartialEq)]
        pub(super) enum State { Ingest = 0, Ready = 1, Active = 2, Retired = 3 }

        impl State {
            fn decode(value: i64) -> Result<Self> {
                match value {
                    0 => Ok(Self::Ingest), 1 => Ok(Self::Ready), 2 => Ok(Self::Active), 3 => Ok(Self::Retired),
                    _ => Err(invalid("build state")),
                }
            }
        }

        #[derive(Clone, Debug, Deserialize, Serialize)]
        #[serde(deny_unknown_fields)]
        pub(super) struct Progress {
            pub(super) source: Source,
            pub(super) last: Option<Point>,
            pub(super) identity_chain: Hash,
            pub(super) flattened: Option<Hash>,
            #[serde(default)]
            pub(super) base_recipe: recipe_index::BaseRecipeSelection,
            cursor_seen: bool,
            serial: u64,
        }

        pub(super) struct Build {
            pub(super) id: i64,
            pub(super) state: State,
            database: Hash,
            expires: i64,
            pub(super) progress: Progress,
        }

        /// A resume/CAS handle, available only to native callers. Refresh via the
        /// independently observed source after rollback, restart or lease renewal.
        #[derive(Clone, Debug, Eq, PartialEq)]
        pub(in crate::library) struct CatalogIngest {
            id: i64,
            database: Hash,
            serial: u64,
            position: u64,
        }

        impl CatalogIngest {
            pub(in crate::library) fn position(&self) -> u64 { self.position }
        }

        fn check_now(now: i64) -> Result<()> {
            require(u64::try_from(now).is_ok_and(|n| n <= MAX_GENERATION), "native clock")
        }

        fn check_expiry(expires: i64, now: i64) -> Result<()> {
            check_now(now)?;
            check_now(expires)?;
            require(expires > now, "source lease expired")
        }

        fn database(tx: &Transaction<'_>) -> Result<Hash> {
            let nonce = tx.query_row("SELECT database_id FROM project_record_fence WHERE id = 1", [], |r| r.get(0)).map_err(db)?;
            stored_hash(nonce)
        }

        fn checksum(database: &Hash, id: i64, state: State, expires: i64, payload: &[u8]) -> Hash {
            digest(b"VSCATBUILD1", &[database, &id.to_le_bytes(), &(state as i64).to_le_bytes(), &expires.to_le_bytes(), payload])
        }

        pub(super) fn read_build(tx: &Transaction<'_>, id: i64) -> Result<Build> {
            require(id > 0, "catalog ID")?;
            let (project_id, op_id, state, expires, bytes, hash): (String, String, i64, i64, Vec<u8>, Vec<u8>) =
                tx.query_row("SELECT project_id, op_id, state, expires,
                    CASE WHEN length(payload) BETWEEN 1 AND 32768 THEN payload END, checksum FROM project_catalog_builds WHERE id = ?1",
                    [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))
                .optional().map_err(db)?.ok_or_else(|| invalid("missing catalog grant"))?;
            let state = State::decode(state)?;
            check_expiry(expires, 0)?;
            let database = database(tx)?;
            require(bytes.len() <= 32768 && checksum(&database, id, state, expires, &bytes) == stored_hash(hash)?, "catalog grant checksum")?;
            let progress: Progress = decode(&bytes)?;
            require(progress.source.project_id == project_id && progress.source.op_id == op_id, "catalog grant identity")?;
            sql_count(progress.serial)?;
            Ok(Build { id, state, database, expires, progress })
        }

        impl Build {
            fn handle(&self) -> CatalogIngest {
                CatalogIngest { id: self.id, database: self.database, serial: self.progress.serial,
                    position: self.progress.last.as_ref().map_or(0, |p| p.position) }
            }

            fn save(&self, tx: &Transaction<'_>) -> Result<()> {
                let bytes = encode(&self.progress)?;
                let hash = checksum(&self.database, self.id, self.state, self.expires, &bytes);
                let updated = tx.execute("UPDATE project_catalog_builds SET state = ?2, expires = ?3, payload = ?4, checksum = ?5 WHERE id = ?1",
                    params![self.id, self.state as i64, self.expires, bytes, &hash[..]]).map_err(db)?;
                require(updated == 1, "catalog grant update")
            }

            fn advance(&mut self, tx: &Transaction<'_>) -> Result<CatalogIngest> {
                self.progress.serial += 1;
                sql_count(self.progress.serial)?;
                self.save(tx)?;
                Ok(self.handle())
            }

            fn check_source(&self, source: &CatalogSource, now: i64) -> Result<()> {
                check_expiry(self.expires, now)?;
                require(self.progress.source == source.data && matches!(self.state, State::Ingest | State::Ready), "source grant changed")
            }
        }

        fn checked_build(tx: &Transaction<'_>, ingest: &CatalogIngest, source: &CatalogSource, now: i64) -> Result<Build> {
            let build = read_build(tx, ingest.id)?;
            build.check_source(source, now)?;
            require(build.handle() == *ingest, "stale ingest handle")?;
            Ok(build)
        }

        pub(super) fn read_ready(tx: &Transaction<'_>, ingest: &CatalogIngest, source: &CatalogSource, now: i64) -> Result<Build> {
            let build = checked_build(tx, ingest, source, now)?;
            require(build.state == State::Ready, "unfinished ingest")?;
            check_complete(tx, &build)?;
            Ok(build)
        }

        pub(super) fn active_base(tx: &Transaction<'_>, base: &str) -> Result<Build> {
            let Some((Identity::Base, Some(id))) = identity(tx, Identity::Base, base)? else { return Err(invalid("missing base reservation")); };
            let build = read_build(tx, id)?;
            require(build.state == State::Active && build.progress.source.base.id == base, "active base grant")?;
            Ok(build)
        }

        pub(super) fn active_branch(tx: &Transaction<'_>, head: &Value) -> Result<Build> {
            let refs = &head["refs"];
            let base = Base::read(&head["baseId"], &refs["base"], &refs["baseMetadata"])?;
            let original = active_base(tx, &base.id)?;
            let branch = if let Some(tip) = head["latestEditId"].as_str() {
                let Some((Identity::Node, Some(owner))) = identity(tx, Identity::Node, tip)? else {
                    return Err(invalid("branch tip identity"));
                };
                if owner == original.id && original.progress.source.base == base { return Ok(original); }
                let owner = read_build(tx, owner)?;
                require(owner.state == State::Active, "active tip owner")?;
                if owner.progress.source.base == base { owner } else {
                    frozen_identity::active_variant(tx, Identity::Node, tip, &base, address(&refs["tip"], 10)?)?
                }
            } else {
                if original.progress.source.base == base { return Ok(original); }
                frozen_identity::active_variant(tx, Identity::Base, &base.id, &base, base.metadata)?
            };
            if branch.id != original.id { frozen_identity::check_base(tx, &branch, &original)?; }
            Ok(branch)
        }

        fn same_frozen_base(build: &Build, original: &Build) -> Result<()> {
            require(build.progress.source.legacy_binding.is_some(), "base identity already reserved")?;
            require(original.state == State::Active && original.progress.source.legacy_binding.is_some()
                && original.progress.source.base == build.progress.source.base, "shared frozen base identity")
        }

        pub(super) fn activate(tx: &Transaction<'_>, mut build: Build) -> Result<Build> {
            require(build.state == State::Ready, "activation state")?;
            build.state = State::Active;
            build.advance(tx)?;
            Ok(build)
        }

        pub(in crate::library) fn begin_catalog_ingest(tx: &Transaction<'_>, source: &CatalogSource, expires: i64,
            now: i64) -> Result<CatalogIngest> {
            begin_ingest(tx, source, expires, now, None)
        }

        fn begin_ingest(tx: &Transaction<'_>, source: &CatalogSource, expires: i64, now: i64,
            frozen: Option<&FrozenOwners>) -> Result<CatalogIngest> {
            check_expiry(expires, now)?;
            let source = &source.data;
            atomic(tx, || {
                let progress = Progress { source: source.clone(), last: None, identity_chain: [0; 32], flattened: None,
                    base_recipe: recipe_index::BaseRecipeSelection::None,
                    cursor_seen: source.cursor == 0, serial: 0 };
                tx.execute("INSERT INTO project_catalog_builds(project_id,op_id,state,expires,payload,checksum)
                    VALUES (?1,?2,0,?3,?4,zeroblob(32))", params![source.project_id, source.op_id, expires, encode(&progress)?]).map_err(db)?;
                let build = Build { id: tx.last_insert_rowid(), state: State::Ingest, database: database(tx)?, expires, progress };
                require(build.id > 0, "catalog allocation")?;
                match identity(tx, Identity::Base, &source.base.id)? {
                    None => reserve(tx, Identity::Base, &source.base.id, Some(build.id))?,
                    Some((Identity::Base, Some(owner))) => {
                        if let Some(frozen) = frozen { frozen.check_observed_owner(owner)?; }
                        let original = read_build(tx, owner)?;
                        if original.progress.source.base == source.base {
                            same_frozen_base(&build, &original)?;
                        } else {
                            frozen.ok_or_else(|| invalid("base identity already reserved"))?
                                .save_base(tx, &build, &original)?;
                        }
                    }
                    _ => return Err(invalid("base identity already reserved")),
                }
                build.save(tx)?;
                Ok(build.handle())
            })
        }

        pub(in crate::library) fn resume_catalog_ingest(tx: &Transaction<'_>, source: &CatalogSource, now: i64)
            -> Result<Option<CatalogIngest>> {
            let id: Option<i64> = tx.query_row("SELECT id FROM project_catalog_builds WHERE project_id = ?1 AND op_id = ?2",
                params![source.data.project_id, source.data.op_id], |row| row.get(0)).optional().map_err(db)?;
            id.map(|id| {
                let build = read_build(tx, id)?;
                build.check_source(source, now)?;
                Ok(build.handle())
            }).transpose()
        }

        pub(super) fn identity_edge(prior: Hash, id: &str) -> Hash {
            digest(b"VSCATORDEREDID1", &[&prior, id.as_bytes()])
        }

        pub(super) fn append_point(tx: &Transaction<'_>, catalog: i64, base: &Base, prior: Option<&Point>,
            record: &ProjectPathRecord, step: &HistoryStep) -> Result<Point> {
            append_source_point(tx,catalog,base,prior,record,step,None)
        }

        fn append_source_point(tx: &Transaction<'_>, catalog: i64, base: &Base, prior: Option<&Point>,
            record: &ProjectPathRecord, step: &HistoryStep, frozen: Option<(&Build, &FrozenOwners)>) -> Result<Point> {
            let reference = address(record.reference(), 10)?;
            let node = record.node();
            let position = prior.map_or(1, |p| p.position + 1);
            let previous = node.previous.as_ref().map(|value| address(value, 10)).transpose()?;
            let parent = prior.map_or(base.id.as_str(), |p| p.node_id.as_str());
            require(node.base_id == base.id && node.position == position && node.parent_id == parent
                && previous == prior.map(|p| p.reference) && step.reference() == &node.step && step.version() == position
                && step.metadata().id == node.node_id && step.metadata().parent_id == parent, "path edge binding")?;
            sql_count(position)?;
            let mut markers = prior.and_then(|p| p.markers);
            let marker = step.metadata().entry.as_ref().and_then(|entry| entry.marker.as_deref());
            if let Some(marker) = marker {
                markers = Some(trie::insert(tx, catalog, markers, marker, &position.to_le_bytes(), |value| {
                    let first = u64::from_le_bytes(value.try_into().map_err(|_| invalid("marker value"))?);
                    require((1..position).contains(&first), "first marker order")
                })?);
            }
            let point = Point { reference, position, node_id: node.node_id.clone(), root: address(&node.root, 2)?, markers };
            match identity(tx,Identity::Node,&point.node_id)? {
                Some((Identity::Node,Some(owner))) => {
                    let (local, evidence) = frozen.ok_or_else(|| invalid("node identity already reserved"))?;
                    evidence.check_observed_owner(owner)?;
                    let original = read_build(tx, owner)?;
                    if &original.progress.source.base == base {
                        shared_frozen_point(tx, &original, base, &point)?;
                    } else {
                        evidence.save_node(tx, local, &original, &point, record, step)?;
                    }
                }
                None => reserve(tx,Identity::Node,&point.node_id,Some(catalog))?,
                _ => return Err(invalid("node identity already reserved")),
            }
            save_prefix(tx, catalog, &point)?;
            recipe_index::append_program_prefix(tx, catalog, &point, prior, marker)?;
            if frozen.is_some() {
                tx.execute("INSERT INTO project_catalog_frozen_prefixes VALUES(?1,?2)",
                    params![catalog,point.reference.hash.as_slice()]).map_err(db)?;
            }
            Ok(point)
        }

        fn frozen_prefix(tx: &Transaction<'_>, catalog: i64, reference: RecordRef) -> Result<Point> {
            let frozen: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM project_catalog_frozen_prefixes WHERE catalog=?1 AND path=?2)",
                params![catalog,reference.hash.as_slice()], |r| r.get(0)).map_err(db)?;
            require(frozen, "shared frozen node membership")?;
            read_prefix(tx, catalog, reference)
        }

        fn shared_frozen_point(tx: &Transaction<'_>, original: &Build, base: &Base, point: &Point) -> Result<()> {
            require(original.state == State::Active && original.progress.source.legacy_binding.is_some()
                && &original.progress.source.base == base, "shared frozen node owner")?;
            let old = frozen_prefix(tx, original.id, point.reference)?;
            require(old.position == point.position && old.node_id == point.node_id && old.root == point.root, "shared frozen node identity")
        }

        pub(super) fn check_node_reservation(tx: &Transaction<'_>, build: &Build, point: &Point) -> Result<()> {
            match identity(tx, Identity::Node, &point.node_id)? {
                Some((Identity::Node, Some(owner))) if owner == build.id => Ok(()),
                Some((Identity::Node, Some(owner))) if build.progress.source.legacy_binding.is_some() =>
                    frozen_identity::check_point(tx, build, owner, point),
                _ => Err(invalid("branch node reservation")),
            }
        }

        /// Consume ascending path addresses from scoped bytes, including redo. A
        /// verified snapshot/migration replay also checks geometry, jumps and charges.
        pub(in crate::library) fn append_catalog_batch(tx: &Transaction<'_>, ingest: &CatalogIngest, source: &CatalogSource,
            paths: &[RecordRef], read: &mut ScopedRecordReader<'_>, now: i64) -> Result<CatalogIngest> {
            append_batch(tx, ingest, source, paths, read, now, None)
        }

        fn append_batch(tx: &Transaction<'_>, ingest: &CatalogIngest, source: &CatalogSource,
            paths: &[RecordRef], read: &mut ScopedRecordReader<'_>, now: i64, frozen: Option<&FrozenOwners>) -> Result<CatalogIngest> {
            require((1..=BATCH).contains(&paths.len()), "path batch length")?;
            atomic(tx, || {
                let mut build = checked_build(tx, ingest, source, now)?;
                require(build.state == State::Ingest, "path ingest is sealed")?;
                read_source_intent(source.data.snapshot, read)?;
                for path in paths {
                    check_ref(*path, 10)?;
                    let path = wire(*path)?;
                    let record = decode_project_path_node(&path, &read(&path)?)?;
                    let position = record.node().position;
                    require(position <= source.data.latest, "path past inspected tip")?;
                    let step = read_retained_history_step(&record.node().step, read)?;
                    let point = append_source_point(tx,build.id,&source.data.base,build.progress.last.as_ref(),&record,&step,
                        frozen.map(|evidence| (&build, evidence)))?;
                    if position == source.data.cursor {
                        require(Some(point.reference) == source.data.cursor_node, "source cursor path")?;
                        build.progress.cursor_seen = true;
                    }
                    build.progress.identity_chain = identity_edge(build.progress.identity_chain, &point.node_id);
                    build.progress.last = Some(point);
                }
                build.advance(tx)
            })
        }

        pub(in crate::library) fn ingest_flattened_recipes(tx: &Transaction<'_>, ingest: &CatalogIngest, source: &CatalogSource,
            keys: &[BaseRecipeKey], observe: &mut FlattenedRecipeObservation<'_>, read: &mut ScopedRecordReader<'_>, now: i64)
            -> Result<CatalogIngest> {
            require((1..=BATCH).contains(&keys.len()), "flattened batch length")?;
            atomic(tx, || {
                let mut build = checked_build(tx, ingest, source, now)?;
                require(build.state == State::Ingest && source.allows_flattened_recipes(), "flattened provenance origin")?;
                let promoted = source.identity().kind == CatalogSourceKind::PromotedFullImport;
                require(!promoted || keys.len() == 1, "promoted full base recipe count")?;
                read_source_intent(source.data.snapshot, read)?;
                for key in keys {
                    require(source.data.base.matches(key), "flattened base binding")?;
                    marker_id(&key.marker)?;
                    check_ref(key.recipe, 10)?;
                    require(observe(source, key)?.as_ref() == Some(key), "independent flattened import evidence")?;
                    if promoted && build.progress.flattened.is_some() {
                        require(trie::lookup(tx, build.id, build.progress.flattened, &key.marker)?.is_some(),
                            "promoted full base recipe count")?;
                    }
                    let item = read_side_json(&wire(key.recipe)?, read, MAX_SIDE_EXPANDED_BYTES)?;
                    require(item["kind"] == "project.recipes.item@1" && item["value"]["marker"].as_str() == Some(key.marker.as_str()),
                        "flattened recipe bytes")?;
                    let bytes = encode(&key.recipe)?;
                    let root = trie::insert(tx, build.id, build.progress.flattened, &key.marker, &bytes, |old| {
                        require(old == bytes.as_slice(), "conflicting flattened grant")
                    })?;
                    build.progress.flattened = Some(root);
                    build.progress.base_recipe.observe(key);
                }
                build.advance(tx)
            })
        }

        fn check_complete(tx: &Transaction<'_>, build: &Build) -> Result<()> {
            let progress = &build.progress;
            let (tip, latest) = progress.last.as_ref().map_or((None, 0), |point| (Some(point.reference), point.position));
            require(tip == progress.source.tip && latest == progress.source.latest && progress.cursor_seen, "incomplete source path")?;
            require(progress.source.origin.kind != CatalogSourceKind::PromotedFullImport || progress.flattened.is_some(),
                "missing promoted full base recipe")?;
            match identity(tx, Identity::Base, &progress.source.base.id)? {
                Some((Identity::Base, Some(owner))) if owner == build.id => (),
                Some((Identity::Base, Some(owner))) => frozen_identity::check_base(tx, build, &read_build(tx, owner)?)?,
                _ => return Err(invalid("source base reservation")),
            }
            if let Some(tip) = &progress.last {
                require(&read_prefix(tx, build.id, tip.reference)? == tip, "source tip prefix")?;
                check_node_reservation(tx, build, tip)?;
            }
            if let Some(cursor) = progress.source.cursor_node.filter(|reference| Some(*reference) != tip) {
                let point = read_prefix(tx, build.id, cursor)?;
                check_node_reservation(tx, build, &point)?;
            }
            Ok(())
        }

        pub(in crate::library) fn finish_catalog_ingest(tx: &Transaction<'_>, ingest: &CatalogIngest, source: &CatalogSource,
            now: i64) -> Result<CatalogIngest> {
            let mut build = checked_build(tx, ingest, source, now)?;
            check_complete(tx, &build)?;
            if build.state == State::Ready { return Ok(build.handle()); }
            build.state = State::Ready;
            build.advance(tx)
        }

        pub(in crate::library) fn abort_catalog_ingest(tx: &Transaction<'_>, ingest: &CatalogIngest, source: &CatalogSource,
            now: i64) -> Result<()> {
            let mut build = checked_build(tx, ingest, source, now)?;
            build.state = State::Retired;
            build.advance(tx)?;
            Ok(())
        }

        /// Retire one abandoned build, removing at most `max_rows` child rows per call.
        /// Returns true when there was work. Active identities and prefixes are durable.
        pub(in crate::library) fn retire_catalog_scratch(tx: &Transaction<'_>, now: i64, max_rows: u32) -> Result<bool> {
            check_now(now)?;
            require((1..=RETIRE_BATCH).contains(&max_rows), "retirement batch length")?;
            atomic(tx, || {
                let id: Option<i64> = tx.query_row("SELECT id FROM project_catalog_builds WHERE state = 3 ORDER BY expires, id LIMIT 1",
                    [], |r| r.get(0)).optional().map_err(db)?;
                let id = match id {
                    Some(id) => Some(id),
                    None => tx.query_row("SELECT id FROM project_catalog_builds WHERE state IN (0,1) AND expires <= ?1
                        ORDER BY state, expires, id LIMIT 1", [now], |r| r.get(0)).optional().map_err(db)?,
                };
                let Some(id) = id else { return Ok(false); };
                let mut build = read_build(tx, id)?;
                if build.state != State::Retired {
                    require(matches!(build.state, State::Ingest | State::Ready) && build.expires <= now, "scratch fence")?;
                    build.state = State::Retired;
                    build.advance(tx)?;
                }
                retire_children(tx,id,max_rows)?;
                Ok(true)
            })
        }

        /// The migration driver has durably fenced abandonment of this exact stage.
        pub(in crate::library) fn retire_migration_catalog(tx: &Transaction<'_>, project: &str, stage_id: &str,
            max_rows: u32) -> Result<bool> {
            require((1..=RETIRE_BATCH).contains(&max_rows), "retirement batch length")?;
            atomic(tx, || {
                let id: Option<i64> = tx.query_row("SELECT id FROM project_catalog_builds WHERE project_id=?1 AND op_id=?2",
                    params![project,stage_id], |r| r.get(0)).optional().map_err(db)?;
                let Some(id) = id else { return Ok(false) };
                let mut build = read_build(tx,id)?;
                require(build.progress.source.origin.kind == CatalogSourceKind::Migration && build.state != State::Active,
                    "abandoned migration catalog")?;
                if build.state != State::Retired {
                    build.state = State::Retired;
                    build.advance(tx)?;
                }
                retire_children(tx,id,max_rows)
            })
        }

        fn retire_children(tx: &Transaction<'_>, id: i64, max_rows: u32) -> Result<bool> {
                let mut remaining = usize::try_from(max_rows).map_err(|_| invalid("retirement limit"))?;
                for sql in [
                    "DELETE FROM project_catalog_frozen_variants WHERE (catalog,kind,identity) IN
                         (SELECT catalog,kind,identity FROM project_catalog_frozen_variants WHERE catalog = ?1
                          ORDER BY kind,identity LIMIT ?2)",
                    "DELETE FROM project_catalog_frozen_prefixes WHERE catalog = ?1 AND path IN
                         (SELECT path FROM project_catalog_frozen_prefixes WHERE catalog = ?1 ORDER BY path LIMIT ?2)",
                    "DELETE FROM project_catalog_trie WHERE catalog = ?1 AND hash IN
                         (SELECT hash FROM project_catalog_trie WHERE catalog = ?1 ORDER BY hash LIMIT ?2)",
                    "DELETE FROM project_catalog_program_prefixes WHERE catalog = ?1 AND path IN
                         (SELECT path FROM project_catalog_program_prefixes WHERE catalog = ?1 ORDER BY path LIMIT ?2)",
                    "DELETE FROM project_catalog_prefixes WHERE catalog = ?1 AND path IN
                         (SELECT path FROM project_catalog_prefixes WHERE catalog = ?1 ORDER BY path LIMIT ?2)",
                    "DELETE FROM project_catalog_ids WHERE (namespace, identity) IN
                         (SELECT namespace, identity FROM project_catalog_ids WHERE catalog = ?1 ORDER BY namespace, identity LIMIT ?2)",
                ] {
                    let limit = i64::try_from(remaining).map_err(|_| invalid("retirement limit"))?;
                    let removed = tx.execute(sql, params![id, limit]).map_err(db)?;
                    remaining = remaining.checked_sub(removed).ok_or_else(|| invalid("retirement row count"))?;
                    if remaining == 0 { return Ok(true); }
                }
                tx.execute("DELETE FROM project_catalog_builds WHERE id = ?1 AND state = 3", [id]).map_err(db)?;
                Ok(false)
        }
    }

    mod publication {
        use super::*;
        use crate::library::{
            project_store::canonical::{head_token, Commit},
            project_store::codec::heads::{matches_derived_project_record_head, DerivedProjectRecordHeads},
            project_store::codec::history::HistoryStep,
            project_store::codec::path::ProjectPathRecord,
            project_store::import::DraftCopy,
            project_store::frames::{pinned_prefix, Txn, Expected, Seal, Stage},
        };

        use schema::{reserve, Identity};

        #[derive(Clone, Copy)]
        enum Mutation { Create, Replace, Append, Move, Update, Copy, Delete, None }

        impl Mutation {
            fn read(commit: &Commit) -> Result<Self> {
                match commit.as_value()["mutation"]["kind"].as_str() {
                    Some("create") => Ok(Self::Create), Some("replace") => Ok(Self::Replace), Some("append") => Ok(Self::Append),
                    Some("move") => Ok(Self::Move), Some("update") => Ok(Self::Update), Some("copy") => Ok(Self::Copy),
                    Some("delete") => Ok(Self::Delete), Some("none") => Ok(Self::None), _ => Err(invalid("mutation kind")),
                }
            }

            fn snapshot(self) -> bool { matches!(self, Self::Create | Self::Replace) }
        }

        /// Prepared outside the short publishing transaction. Borrowing the signed
        /// control and the derived heads binds the ordered identity commitment to both.
        pub(in crate::library) struct CatalogPublication<'a> {
            commit: &'a Commit,
            heads: &'a DerivedProjectRecordHeads,
            mutation: Mutation,
            identity_chain: Hash,
        }

        pub(in crate::library) enum CatalogWrite<'a> {
            Snapshot { ingest: &'a CatalogIngest, source: &'a CatalogSource, now: i64 },
            Append { path: &'a ProjectPathRecord, step: &'a HistoryStep },
            DraftCopy { target: (&'a Scope, &'a Stage, &'a Seal), source: (&'a Scope, &'a PinSnapshot), grant: &'a DraftCopy, now: RecordTime },
            Inherit,
        }

        fn draft_copy(tx: &Transaction<'_>, plan: &CatalogPublication<'_>, target: (&Scope, &Stage, &Seal),
            source: (&Scope, &PinSnapshot), grant: &DraftCopy, now: RecordTime) -> Result<CatalogBranch> {
            let (scope, selected) = source;
            let original = CatalogPin::open(tx, scope, selected, now)?;
            let before = &original.head;
            let next = &plan.heads.primary;
            require(next["id"] != before["id"] && next["baseId"] == before["baseId"] && next["lineage"] == before["lineage"]
                && next["refs"]["base"] == before["refs"]["base"] && next["refs"]["baseMetadata"] == before["refs"]["baseMetadata"],
                "draft copy exact shared base")?;
            let (position, reference) = grant.retained_prefix;
            let retained = pinned_prefix(tx, scope, selected, position, reference, now)?;
            let catalog = original.branch.catalog;
            let mut point = reference.map(|reference| read_prefix(tx, catalog, reference)).transpose()?;
            require(point.as_ref().is_none_or(|point| point.position == position && retained.point.edit_id.as_ref() == Some(&point.node_id)
                && retained.point.directory == point.root), "draft copy exact retained prefix")?;
            let novel_start = usize::try_from(position).map_err(|_| invalid("draft copy ordinal"))?;
            require(plan.heads.node_ids.get(novel_start..).is_some_and(|ids| ids.len() == grant.novel.len()), "draft copy suffix length")?;
            let (stage_scope, lease, seal) = target;
            let mut read = |value: &Value| {
                let reference = RecordRef::deserialize(value).map_err(|_| invalid("draft copy record"))?;
                Txn::sealed(tx, stage_scope, lease, seal, Some(source), now.refresh()?)?.get(reference)
            };
            for (entry, id) in grant.novel.iter().zip(&plan.heads.node_ids[novel_start..]) {
                let path = wire(entry.path)?;
                let path = crate::library::project_store::codec::path::decode_project_path_node(&path, &read(&path)?)?;
                require(id == &path.node().node_id && address(&path.node().step, 6)? == entry.step, "draft copy novel identity")?;
                let step = crate::library::project_store::codec::history::read_retained_history_step(&path.node().step, &mut read)?;
                point = Some(ingest::append_point(tx, catalog, &original.branch.base, point.as_ref(), &path, &step)?);
            }
            let build = ingest::active_branch(tx, next)?;
            let branch = CatalogBranch::read(tx, &build, next)?;
            require(branch.tip() == point.as_ref().map(|at| at.reference) && (grant.novel.is_empty() || branch.catalog == catalog),
                "draft copy resulting branch")?;
            Ok(branch)
        }

        /// These immutable branch facts describe the catalog changes staged in the
        /// caller's transaction. The prior branch can fence deletion/recovery roots.
        #[derive(Debug)]
        pub(in crate::library) struct CatalogPublished {
            pub(in crate::library) prior: Option<CatalogBranch>,
            pub(in crate::library) primary: Option<CatalogBranch>,
            pub(in crate::library) secondary: Option<CatalogBranch>,
        }

        fn check_reservations(commit: &Commit, heads: &DerivedProjectRecordHeads, mutation: Mutation) -> Result<()> {
            let control = commit.as_value();
            let secondary = match mutation {
                Mutation::Replace | Mutation::Append => control["mutation"].get("branchId"),
                Mutation::Copy => control["mutation"].get("id"),
                _ => None,
            };
            require(secondary == heads.secondary.as_ref().map(|head| &head["id"]), "secondary identity")?;
            let fresh = if matches!(mutation, Mutation::Create) { Some(&heads.primary["id"]) } else { secondary };
            let project_count = if fresh.is_some() { 1 } else { 0 };
            require(heads.project_ids.len() == project_count
                && heads.project_ids.first().map(String::as_str) == fresh.and_then(Value::as_str), "project reservations")?;
            let deleting = matches!(mutation, Mutation::Delete);
            require(deleting == (heads.primary["kind"] == "tombstone") && heads.tombstone_id.as_deref() ==
                deleting.then(|| heads.primary["id"].as_str()).flatten(), "tombstone reservation")?;
            if mutation.snapshot() {
                require(heads.base_ids.len() == 1 && heads.base_ids.first().map(String::as_str) == heads.primary["baseId"].as_str()
                    && u64::try_from(heads.node_ids.len()).ok() == Some(count(&heads.primary["latestVersion"])?), "snapshot reservations")?;
            } else {
                require(heads.base_ids.is_empty(), "unexpected base reservations")?;
                if matches!(mutation, Mutation::Append) {
                    require(heads.node_ids.len() == 1 && heads.node_ids.first().map(String::as_str) == heads.primary["headEditId"].as_str(),
                        "append reservation")?;
                } else { require(heads.node_ids.is_empty(), "unexpected node reservations")?; }
            }
            Ok(())
        }

        pub(in crate::library) fn prepare_catalog_publication<'a>(commit: &'a Commit, heads: &'a DerivedProjectRecordHeads)
            -> Result<CatalogPublication<'a>> {
            require(matches_derived_project_record_head(heads, commit)?, "signed next differs from derived head")?;
            let mutation = Mutation::read(commit)?;
            check_reservations(commit, heads, mutation)?;
            let mut identity_chain = [0; 32];
            if mutation.snapshot() {
                for id in &heads.node_ids {
                    history_id(id)?;
                    identity_chain = ingest::identity_edge(identity_chain, id);
                }
            }
            Ok(CatalogPublication { commit, heads, mutation, identity_chain })
        }

        fn snapshot(tx: &Transaction<'_>, plan: &CatalogPublication<'_>, ingest: &CatalogIngest, source: &CatalogSource,
            now: i64) -> Result<CatalogBranch> {
            let control = plan.commit.as_value();
            let expected = Option::<Expected>::deserialize(&control["expected"]).map_err(|_| invalid("expected head"))?;
            require(control["projectId"].as_str() == Some(source.data.project_id.as_str())
                && control["opId"].as_str() == Some(source.data.op_id.as_str()) && source.data.expected == expected
                && source.data.snapshot == address(&control["mutation"]["snapshot"], 10)?, "publication source scope")?;
            let build = ingest::read_ready(tx, ingest, source, now)?;
            require(build.progress.identity_chain == plan.identity_chain, "ordered snapshot reservations")?;
            let branch = CatalogBranch::read(tx, &build, &plan.heads.primary)?;
            require(branch.tip() == source.data.tip && branch.cursor() == source.data.cursor_node
                && count(&plan.heads.primary["cursor"])? == source.data.cursor, "publication source branch")?;
            ingest::activate(tx, build)?;
            Ok(branch)
        }

        fn append(tx: &Transaction<'_>, plan: &CatalogPublication<'_>, prior: &CatalogPin, path: &ProjectPathRecord,
            step: &HistoryStep) -> Result<CatalogBranch> {
            let mutation = &plan.commit.as_value()["mutation"];
            require(&mutation["path"] == path.reference() && &mutation["step"] == step.reference(), "publication successor evidence")?;
            let branch = &prior.branch;
            require((branch.cursor != branch.tip) == plan.heads.secondary.is_some(), "fork evidence")?;
            let point = ingest::append_point(tx, branch.catalog, &branch.base, branch.cursor.as_ref(), path, step)?;
            let build = ingest::active_branch(tx, &prior.head)?;
            let result = CatalogBranch::read(tx, &build, &plan.heads.primary)?;
            require(result.tip.as_ref() == Some(&point) && result.cursor == result.tip, "publication successor branch")?;
            Ok(result)
        }

        fn inherited(tx: &Transaction<'_>, plan: &CatalogPublication<'_>, prior: &CatalogPin) -> Result<Option<CatalogBranch>> {
            let primary = &plan.heads.primary;
            require(plan.heads.primary_changed == (primary != &prior.head), "primary change evidence")?;
            if matches!(plan.mutation, Mutation::Delete) { return Ok(None); }
            let build = ingest::active_branch(tx, &prior.head)?;
            let branch = CatalogBranch::read(tx, &build, primary)?;
            require(branch.tip == prior.branch.tip && (matches!(plan.mutation, Mutation::Move) || branch.cursor == prior.branch.cursor),
                "inherited branch evidence")?;
            if matches!(plan.mutation, Mutation::Copy | Mutation::None) { require(primary == &prior.head, "unchanged primary")?; }
            Ok(Some(branch))
        }

        fn secondary(tx: &Transaction<'_>, plan: &CatalogPublication<'_>, prior: Option<&CatalogPin>) -> Result<Option<CatalogBranch>> {
            let Some(head) = &plan.heads.secondary else { return Ok(None); };
            let prior = prior.ok_or_else(|| invalid("secondary missing prior"))?;
            let build = ingest::active_branch(tx, &prior.head)?;
            let branch = CatalogBranch::read(tx, &build, head)?;
            let at_tip = matches!(plan.mutation, Mutation::Append) || (matches!(plan.mutation, Mutation::Copy)
                && plan.commit.as_value()["mutation"]["at"] == "latest");
            let cursor = if at_tip { &prior.branch.tip } else { &prior.branch.cursor };
            require(branch.tip == prior.branch.tip && &branch.cursor == cursor, "secondary branch evidence")?;
            Ok(Some(branch))
        }

        /// Run before physical head writes, after the planner's final CAS, lease,
        /// source, membership, permission and side rechecks. The caller commits these
        /// changes with the physical heads, scope roots and receipt, or rolls back all.
        pub(in crate::library) fn publish_catalog(tx: &Transaction<'_>, plan: &CatalogPublication<'_>,
            prior: Option<(&Scope, &PinSnapshot, RecordTime)>, evidence: CatalogWrite<'_>) -> Result<CatalogPublished> {
            atomic(tx, || {
                let control = plan.commit.as_value();
                let prior = prior.map(|(scope, pin, now)| CatalogPin::open(tx, scope, pin, now)).transpose()?;
                match &prior {
                    Some(pin) => require(!matches!(plan.mutation, Mutation::Create) && pin.head["id"] == control["projectId"]
                        && head_token(&pin.head)? == control["expected"], "publication prior pin")?,
                    None => require(matches!(plan.mutation, Mutation::Create) && control["expected"].is_null(), "publication missing prior")?,
                }
                let secondary = secondary(tx, plan, prior.as_ref())?;
                for id in &plan.heads.project_ids {
                    require(secondary_available(tx, id)?, "project identity already reserved")?;
                    reserve(tx, Identity::Project, id, None)?;
                }
                let primary = match (plan.mutation, evidence, prior.as_ref()) {
                    (Mutation::Create | Mutation::Replace, CatalogWrite::Snapshot { ingest, source, now }, _) => {
                        Some(snapshot(tx, plan, ingest, source, now)?)
                    }
                    (Mutation::Append, CatalogWrite::Append { path, step }, Some(prior)) => Some(append(tx, plan, prior, path, step)?),
                    (Mutation::Create, CatalogWrite::DraftCopy { target, source, grant, now }, None) => {
                        Some(draft_copy(tx, plan, target, source, grant, now)?)
                    }
                    (Mutation::Move | Mutation::Update | Mutation::Copy | Mutation::Delete | Mutation::None, CatalogWrite::Inherit, Some(prior)) => {
                        inherited(tx, plan, prior)?
                    }
                    _ => return Err(invalid("publication evidence kind")),
                };
                if let Some(id) = &plan.heads.tombstone_id { schema::tombstone(tx, id)?; }
                Ok(CatalogPublished { prior: prior.map(|pin| pin.branch), primary, secondary })
            })
        }
    }

    pub(in crate::library) mod recipe_index {
        //! Verified projections for selected program markers and immutable recipe roles.

        use super::*;
        use crate::library::{
            project_store::sides::attachments::{read_project_attachment_descriptor, AttachmentRole},
            project_store::codec::pages::ScopedRecordReader,
            project_store::sides::slots::{read_side_json, read_side_refs, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS},
            project_store::frames::pinned_prefix,
        };
        use rusqlite::Connection;

        #[derive(Clone, Deserialize, Serialize)]
        #[serde(deny_unknown_fields)]
        struct ProgramPoint { marker: String, position: u64, path: RecordRef }

        pub(in crate::library) fn is_program_marker(marker: &str) -> bool {
            marker.strip_prefix("program-").is_some_and(|suffix| {
                suffix.len() == 64 && suffix.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            })
        }

        #[derive(Deserialize, Serialize)]
        #[serde(deny_unknown_fields)]
        struct ProgramPrefix { position: u64, latest: Option<ProgramPoint> }

        fn prefix_hash(catalog: i64, path: &Hash, bytes: &[u8]) -> Hash {
            digest(b"VSCATPROGRAMPOINT1", &[&catalog.to_le_bytes(), path, bytes])
        }

        fn program_prefix(tx: &Transaction<'_>, catalog: i64, point: &Point) -> Result<ProgramPrefix> {
            let (bytes, checksum): (Vec<u8>, Vec<u8>) = tx.query_row(
                "SELECT CASE WHEN length(data) BETWEEN 1 AND 8192 THEN data END, checksum
                 FROM project_catalog_program_prefixes WHERE catalog=?1 AND path=?2",
                params![catalog, &point.reference.hash[..]], |r| Ok((r.get(0)?, r.get(1)?)),
            ).map_err(db)?;
            require(stored_hash(checksum)? == prefix_hash(catalog, &point.reference.hash, &bytes), "program prefix checksum")?;
            let row: ProgramPrefix = decode(&bytes)?;
            require(row.position == point.position, "program prefix position")?;
            if let Some(latest) = &row.latest {
                require(latest.marker.starts_with("program-") && (1..=point.position).contains(&latest.position), "program marker position")?;
                check_ref(latest.path, 10)?;
            }
            Ok(row)
        }

        pub(super) fn append_program_prefix(tx: &Transaction<'_>, catalog: i64, point: &Point, prior: Option<&Point>,
            marker: Option<&str>) -> Result<()> {
            let latest = match marker.filter(|marker| marker.starts_with("program-")) {
                Some(marker) => Some(ProgramPoint { marker: marker.into(), position: point.position, path: point.reference }),
                None => prior.map(|prior| program_prefix(tx, catalog, prior)).transpose()?.and_then(|row| row.latest),
            };
            let bytes = encode(&ProgramPrefix { position: point.position, latest })?;
            let checksum = prefix_hash(catalog, &point.reference.hash, &bytes);
            tx.execute("INSERT INTO project_catalog_program_prefixes VALUES (?1,?2,?3,?4)",
                params![catalog, &point.reference.hash[..], bytes, &checksum[..]]).map_err(db)?;
            Ok(())
        }

        #[derive(Clone, Debug, Default, Deserialize, Serialize)]
        pub(super) enum BaseRecipeSelection {
            #[default]
            None,
            One(String, RecordRef),
            Multiple,
        }

        impl BaseRecipeSelection {
            pub(super) fn observe(&mut self, key: &BaseRecipeKey) {
                match self {
                    Self::None => *self = Self::One(key.marker.clone(), key.recipe),
                    Self::One(marker, item) if *marker != key.marker || *item != key.recipe => *self = Self::Multiple,
                    _ => (),
                }
            }
        }

        pub(in crate::library) fn recipe_role(reference: RecordRef, read: &mut ScopedRecordReader<'_>) -> Result<Option<RecordRef>> {
            Ok(read_project_attachment_descriptor(Some(reference), read)?.and_then(|descriptor| descriptor.role(AttachmentRole::Recipes)))
        }

        /// Consume a previously verified role using the existing side record limits and framing.
        pub(in crate::library) fn read_role_items(role: RecordRef, read: &mut ScopedRecordReader<'_>) -> Result<Vec<(String, RecordRef)>> {
            let root = read_side_json(&wire(role)?, read, MAX_SIDE_EXPANDED_BYTES)?;
            require(root["kind"] == "project.recipes@1", "recipe index collection kind")?;
            let mut items = Vec::new();
            read_side_refs(&root["value"]["items"], read, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS, Some(10),
                &mut |value, _, read| {
                    let reference = address(value, 10)?;
                    let item = read_side_json(value, read, MAX_SIDE_EXPANDED_BYTES)?;
                    let marker = item["value"]["marker"].as_str().filter(|marker| is_program_marker(marker))
                        .ok_or_else(|| invalid("recipe index item marker"))?;
                    require(item["kind"] == "project.recipes.item@1", "recipe index item kind")?;
                    items.push((marker.into(), reference));
                    Ok(())
                })?;
            Ok(items)
        }

        #[derive(Deserialize, Serialize)]
        #[serde(deny_unknown_fields)]
        struct Role { reference: RecordRef, tail: Option<String> }

        #[derive(Deserialize, Serialize)]
        #[serde(deny_unknown_fields)]
        struct Link { previous: Option<String>, item: RecordRef }

        fn role_hash(role: RecordRef, bytes: &[u8]) -> Hash {
            digest(b"VSCATRECIPEROLE1", &[&role.hash, &role.raw_bytes.to_le_bytes(), bytes])
        }

        fn link_hash(role: RecordRef, marker: &str, bytes: &[u8]) -> Hash {
            digest(b"VSCATRECIPEITEM1", &[&role.hash, &role.raw_bytes.to_le_bytes(), marker.as_bytes(), bytes])
        }

        fn read_role(conn: &Connection, reference: RecordRef) -> Result<Option<Role>> {
            let found: Option<(Vec<u8>, Vec<u8>)> = conn.query_row(
                "SELECT CASE WHEN length(data) BETWEEN 1 AND 8192 THEN data END, checksum FROM project_catalog_recipe_roles WHERE role=?1",
                [&reference.hash[..]], |r| Ok((r.get(0)?, r.get(1)?)),
            ).optional().map_err(db)?;
            found.map(|(bytes, checksum)| {
                require(stored_hash(checksum)? == role_hash(reference, &bytes), "recipe role checksum")?;
                let row: Role = decode(&bytes)?;
                require(row.reference == reference && row.tail.as_deref().is_none_or(is_program_marker), "recipe role identity")?;
                Ok(row)
            }).transpose()
        }

        pub(in crate::library) fn role_index_exists(conn: &Connection, reference: RecordRef) -> Result<bool> {
            Ok(read_role(conn, reference)?.is_some())
        }

        pub(in crate::library) fn install_role_index(conn: &mut Connection, reference: RecordRef,
            mut items: Vec<(String, RecordRef)>) -> Result<()> {
            let tx = conn.transaction().map_err(db)?;
            if role_index_exists(&tx, reference)? { return Ok(()); }
            items.sort_unstable_by(|left, right| left.0.cmp(&right.0));
            let tail = items.last().map(|(marker, _)| marker.clone());
            let bytes = encode(&Role { reference, tail })?;
            let checksum = role_hash(reference, &bytes);
            tx.execute("INSERT INTO project_catalog_recipe_roles VALUES (?1,?2,?3)",
                params![&reference.hash[..], bytes, &checksum[..]]).map_err(db)?;
            let mut previous = None;
            for (marker, item) in items {
                require(is_program_marker(&marker) && previous.as_ref().is_none_or(|prior| prior < &marker), "recipe index order")?;
                check_ref(item, 10)?;
                let bytes = encode(&Link { previous, item })?;
                let checksum = link_hash(reference, &marker, &bytes);
                tx.execute("INSERT INTO project_catalog_recipe_items VALUES (?1,?2,?3,?4)",
                    params![&reference.hash[..], &marker, bytes, &checksum[..]]).map_err(db)?;
                previous = Some(marker);
            }
            tx.commit().map_err(db)
        }

        fn checked_link(role: RecordRef, marker: &str, bytes: Vec<u8>, checksum: Vec<u8>) -> Result<Link> {
            require(stored_hash(checksum)? == link_hash(role, marker, &bytes), "recipe item checksum")?;
            let link: Link = decode(&bytes)?;
            require(is_program_marker(marker) && link.previous.as_deref().is_none_or(|prior| is_program_marker(prior) && prior < marker),
                "recipe item binding")?;
            check_ref(link.item, 10)?;
            Ok(link)
        }

        fn read_role_item(tx: &Transaction<'_>, role: RecordRef, wanted: &str) -> Result<Option<RecordRef>> {
            let grant = read_role(tx, role)?.ok_or_else(|| invalid("missing recipe role index"))?;
            let next: Option<(String, Vec<u8>, Vec<u8>)> = tx.query_row(
                "SELECT marker, CASE WHEN length(data) BETWEEN 1 AND 8192 THEN data END, checksum
                 FROM project_catalog_recipe_items WHERE role=?1 AND marker>=?2 ORDER BY marker LIMIT 1",
                params![&role.hash[..], wanted], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            ).optional().map_err(db)?;
            if let Some((marker, bytes, checksum)) = next {
                require(grant.tail.as_deref().is_some_and(|tail| marker.as_str() <= tail), "recipe item beyond role")?;
                let link = checked_link(role, &marker, bytes, checksum)?;
                if marker == wanted { return Ok(Some(link.item)); }
                require(link.previous.as_deref().is_none_or(|previous| previous < wanted), "missing recipe item in indexed gap")?;
            } else {
                require(grant.tail.as_deref().is_none_or(|tail| tail < wanted), "missing recipe item at indexed tail")?;
            }
            Ok(None)
        }

        fn verify_point(tx: &Transaction<'_>, scope: &Scope, pin: &PinSnapshot, branch: &CatalogBranch,
            position: u64, path: RecordRef, now: RecordTime) -> Result<Point> {
            let point = read_prefix(tx, branch.catalog, path)?;
            require(point.position == position, "selected recipe path position")?;
            if branch.cursor.as_ref() != Some(&point) && branch.tip.as_ref() != Some(&point) {
                pinned_prefix(tx, scope, pin, position, Some(path), now)?;
            }
            Ok(point)
        }

        pub(in crate::library) fn current_recipe(tx: &Transaction<'_>, scope: &Scope, pin: &PinSnapshot, head: &Value,
            position: u64, path: Option<RecordRef>, now: RecordTime) -> Result<Value> {
            let catalog = CatalogPin::open(tx, scope, pin, now)?;
            require(catalog.head == *head && position <= count(&head["latestVersion"])?, "selected recipe scope")?;
            let Some(descriptor) = optional_address(&head["refs"]["attachments"], 10)? else {
                require(path.is_none(), "unexpected recipe path without attachments")?;
                return Ok(Value::Null);
            };
            require((position == 0) == path.is_none(), "recipe path position")?;
            let branch = &catalog.branch;
            let point = path.map(|path| verify_point(tx, scope, pin, branch, position, path, now)).transpose()?;
            let read = &mut |value: &Value| read_pin_record(tx, scope, &pin.pin_id, &address(value, 10)?, now);
            let Some(role) = recipe_role(descriptor, read)? else { return Ok(Value::Null); };
            read_pin_record(tx, scope, &pin.pin_id, &role, now)?;
            require(role_index_exists(tx, role)?, "missing recipe role index")?;
            let latest = point.as_ref().map(|point| program_prefix(tx, branch.catalog, point)).transpose()?.and_then(|row| row.latest);
            let (marker, position, item) = if let Some(latest) = latest {
                verify_point(tx, scope, pin, branch, latest.position, latest.path, now)?;
                if !is_program_marker(&latest.marker) { return Ok(Value::Null); }
                let item = read_role_item(tx, role, &latest.marker)?;
                (latest.marker, latest.position, item)
            } else {
                let build = ingest::active_branch(tx, head)?;
                let base = build.progress.base_recipe;
                let has_base_recipe = !matches!(base, BaseRecipeSelection::None);
                require(build.progress.flattened.is_some() == has_base_recipe, "base recipe index selection")?;
                let BaseRecipeSelection::One(marker, recipe) = base else { return Ok(Value::Null); };
                let key = BaseRecipeKey { base_id: branch.base.id.clone(), base: branch.base.root, base_metadata: branch.base.metadata,
                    marker: marker.clone(), recipe };
                let mut recipes = CatalogRecipes::pinned(tx, scope, pin, now)?;
                require(recipes.flattened_recipe(RecipeScope::Pinned { head }, &key)?.is_some(), "base recipe index provenance")?;
                let item = read_role_item(tx, role, &marker)?.filter(|item| *item == recipe);
                (marker, 0, item)
            };
            let Some(recipe) = item else { return Ok(Value::Null); };
            read_pin_record(tx, scope, &pin.pin_id, &recipe, now)?;
            Ok(serde_json::json!({"marker":marker,"position":position,"recipe":recipe}))
        }
    }

    mod schema {
        use super::*;

        #[derive(Clone, Copy, Eq, PartialEq)]
        pub(super) enum Identity { Project = 0, Tombstone = 1, Base = 2, Node = 3 }

        impl Identity {
            fn namespace(self) -> i64 {
                match self { Self::Project => 0, Self::Base | Self::Node => 1, Self::Tombstone => 2 }
            }

            fn decode(kind: i64) -> Result<Self> {
                match kind {
                    0 => Ok(Self::Project), 1 => Ok(Self::Tombstone), 2 => Ok(Self::Base), 3 => Ok(Self::Node),
                    _ => Err(invalid("identity kind")),
                }
            }

            fn validate(self, id: &str) -> Result<()> {
                match self { Self::Project | Self::Tombstone => project_id(id), _ => history_id(id) }
            }

            fn checksum(self, id: &str, catalog: Option<i64>) -> Hash {
                digest(b"VSCATIDENTITY1", &[&(self as i64).to_le_bytes(), &catalog.unwrap_or(0).to_le_bytes(), id.as_bytes()])
            }
        }

        pub(super) fn identity(tx: &Transaction<'_>, namespace: Identity, id: &str) -> Result<Option<(Identity, Option<i64>)>> {
            namespace.validate(id)?;
            let row: Option<(i64, Option<i64>, Vec<u8>)> = tx.query_row(
                "SELECT kind, catalog, checksum FROM project_catalog_ids WHERE namespace = ?1 AND identity = ?2",
                params![namespace.namespace(), id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            ).optional().map_err(db)?;
            row.map(|(kind, owner, checksum)| {
                let kind = Identity::decode(kind)?;
                let historical = kind.namespace() == 1;
                require(kind.namespace() == namespace.namespace() && owner.is_some() == historical
                    && owner.is_none_or(|owner| owner > 0) && stored_hash(checksum)? == kind.checksum(id, owner), "identity row")?;
                Ok((kind, owner))
            }).transpose()
        }

        pub(super) fn reserve(tx: &Transaction<'_>, kind: Identity, id: &str, catalog: Option<i64>) -> Result<()> {
            require(identity(tx, kind, id)?.is_none(), "identity already reserved")?;
            let checksum = kind.checksum(id, catalog);
            tx.execute("INSERT INTO project_catalog_ids VALUES (?1, ?2, ?3, ?4, ?5)",
                params![kind.namespace(), id, kind as i64, catalog, &checksum[..]]).map_err(db)?;
            Ok(())
        }

        pub(super) fn check_project(tx: &Transaction<'_>, id: &str) -> Result<()> {
            require(identity(tx, Identity::Project, id)? == Some((Identity::Project, None)), "live project reservation")
        }

        /// Base and node IDs share the global history namespace. Pending or retiring
        /// ingest owns an exclusive reservation and produces a conflict, never vacancy.
        pub(in crate::library) fn has_node_id(tx: &Transaction<'_>, id: &str) -> Result<bool> {
            let Some((_, Some(catalog))) = identity(tx, Identity::Node, id)? else { return Ok(false); };
            require(ingest::read_build(tx, catalog)?.state == ingest::State::Active, "history identity ingest conflict")?;
            Ok(true)
        }

        pub(in crate::library) fn secondary_available(tx: &Transaction<'_>, id: &str) -> Result<bool> {
            if identity(tx, Identity::Project, id)?.is_some() || identity(tx, Identity::Tombstone, id)?.is_some() { return Ok(false); }
            let exists: i64 = tx.query_row("SELECT EXISTS (SELECT 1 FROM project_heads_v3 WHERE project_id = ?1)",
                [id], |row| row.get(0)).map_err(db)?;
            Ok(exists == 0)
        }

        pub(super) fn tombstone(tx: &Transaction<'_>, id: &str) -> Result<()> {
            check_project(tx, id)?;
            reserve(tx, Identity::Tombstone, id, None)
        }
    }

    mod trie {
        //! Immutable, path-copied Patricia tree, keyed by SHA-256 of the marker.
        //! Each branch splits at one increasing bit of the key. A lookup authenticates
        //! one path, including for a missing key, through at most 256 branches.

        use super::*;

        #[derive(Clone, Copy)]
        struct Branch {
            bit: u8,
            children: [Hash; 2],
        }

        enum Node { Branch(Branch), Leaf(String, Vec<u8>) }

        fn key(marker: &str) -> Hash { digest(b"VSCATMARKERKEY1", &[marker.as_bytes()]) }

        fn direction(key: &Hash, bit: u8) -> usize {
            usize::from((key[usize::from(bit) / 8] >> (7 - (bit % 8))) & 1)
        }

        fn node_hash(catalog: i64, bytes: &[u8]) -> Hash {
            digest(b"VSCATMARKERLINK1", &[&catalog.to_le_bytes(), bytes])
        }

        fn read_bytes(tx: &Transaction<'_>, catalog: i64, hash: &Hash) -> Result<Vec<u8>> {
            let bytes: Vec<u8> = tx.query_row("SELECT CASE WHEN length(data) BETWEEN 4 AND 1279 THEN data END
                FROM project_catalog_trie WHERE catalog = ?1 AND hash = ?2",
                params![catalog, &hash[..]], |row| row.get(0)).optional().map_err(db)?
                .ok_or_else(|| invalid("missing marker link"))?;
            require(bytes.len() <= 1279 && node_hash(catalog, &bytes) == *hash, "marker link checksum")?;
            Ok(bytes)
        }

        fn read_node(tx: &Transaction<'_>, catalog: i64, hash: &Hash) -> Result<Node> {
            let bytes = read_bytes(tx, catalog, hash)?;
            match bytes.as_slice() {
                [0, lo, hi, body @ ..] => {
                    let len = usize::from(u16::from_le_bytes([*lo, *hi]));
                    let (marker, value) = body.split_at_checked(len).ok_or_else(|| invalid("marker leaf length"))?;
                    let marker = std::str::from_utf8(marker).map_err(|_| invalid("marker UTF-8"))?;
                    marker_id(marker)?;
                    require((1..=256).contains(&value.len()), "marker value length")?;
                    Ok(Node::Leaf(marker.into(), value.into()))
                }
                [1, bit, children @ ..] if children.len() == 64 => {
                    let left = children[..32].try_into().map_err(|_| invalid("left marker child"))?;
                    let right = children[32..].try_into().map_err(|_| invalid("right marker child"))?;
                    require(left != right, "duplicate marker child")?;
                    Ok(Node::Branch(Branch { bit: *bit, children: [left, right] }))
                }
                _ => Err(invalid("marker link layout")),
            }
        }

        struct Search {
            path: Vec<(Hash, Branch)>,
            hash: Hash,
            marker: String,
            value: Vec<u8>,
        }

        fn search(tx: &Transaction<'_>, catalog: i64, mut hash: Hash, wanted: &Hash) -> Result<Search> {
            let mut path: Vec<(_, Branch)> = Vec::new();
            loop {
                match read_node(tx, catalog, &hash)? {
                    Node::Branch(branch) => {
                        require(path.last().is_none_or(|(_, prior)| prior.bit < branch.bit), "marker bit order")?;
                        path.push((hash, branch));
                        hash = branch.children[direction(wanted, branch.bit)];
                    }
                    Node::Leaf(marker, value) => {
                        let found = key(&marker);
                        require(path.iter().all(|(_, branch)| direction(&found, branch.bit) == direction(wanted, branch.bit)),
                            "marker leaf routing")?;
                        return Ok(Search { path, hash, marker, value });
                    }
                }
            }
        }

        pub(super) fn lookup(tx: &Transaction<'_>, catalog: i64, root: Option<Hash>, marker: &str) -> Result<Option<Vec<u8>>> {
            let Some(root) = root else { return Ok(None); };
            let wanted = key(marker);
            let found = search(tx, catalog, root, &wanted)?;
            if found.marker == marker { return Ok(Some(found.value)); }
            require(key(&found.marker) != wanted, "marker hash collision")?;
            Ok(None)
        }

        fn intern(tx: &Transaction<'_>, catalog: i64, bytes: &[u8]) -> Result<Hash> {
            let hash = node_hash(catalog, bytes);
            let changes = tx.execute("INSERT INTO project_catalog_trie VALUES (?1, ?2, ?3) ON CONFLICT(catalog, hash) DO NOTHING",
                params![catalog, &hash[..], bytes]).map_err(db)?;
            if changes == 0 { require(read_bytes(tx, catalog, &hash)? == bytes, "marker link collision")?; }
            Ok(hash)
        }

        fn leaf(tx: &Transaction<'_>, catalog: i64, marker: &str, value: &[u8]) -> Result<Hash> {
            marker_id(marker)?;
            require((1..=256).contains(&value.len()), "marker value length")?;
            let mut bytes = vec![0];
            let len = u16::try_from(marker.len()).map_err(|_| invalid("marker byte length"))?;
            bytes.extend_from_slice(&len.to_le_bytes());
            bytes.extend_from_slice(marker.as_bytes());
            bytes.extend_from_slice(value);
            intern(tx, catalog, &bytes)
        }

        fn save_branch(tx: &Transaction<'_>, catalog: i64, branch: Branch) -> Result<Hash> {
            let mut bytes = [0; 66];
            bytes[0] = 1;
            bytes[1] = branch.bit;
            bytes[2..34].copy_from_slice(&branch.children[0]);
            bytes[34..].copy_from_slice(&branch.children[1]);
            intern(tx, catalog, &bytes)
        }

        fn split_bit(wanted: &Hash, found: &Hash) -> Result<u8> {
            let (index, difference) = wanted.iter().zip(found).map(|(a, b)| *a ^ *b).enumerate()
                .find(|&(_, difference)| difference != 0).ok_or_else(|| invalid("marker hash collision"))?;
            let bit = u32::try_from(index).map_err(|_| invalid("marker split byte"))? * 8 + difference.leading_zeros();
            u8::try_from(bit).map_err(|_| invalid("marker split bit"))
        }

        pub(super) fn insert(tx: &Transaction<'_>, catalog: i64, root: Option<Hash>, marker: &str, value: &[u8],
            agree: impl FnOnce(&[u8]) -> Result<()>) -> Result<Hash> {
            let Some(root) = root else { return leaf(tx, catalog, marker, value); };
            let wanted = key(marker);
            let found = search(tx, catalog, root, &wanted)?;
            if found.marker == marker {
                agree(&found.value)?;
                return Ok(root);
            }
            let bit = split_bit(&wanted, &key(&found.marker))?;
            let split = found.path.partition_point(|(_, branch)| branch.bit < bit);
            let subtree = found.path.get(split).map_or(found.hash, |(hash, _)| *hash);
            let mut children = [subtree; 2];
            children[direction(&wanted, bit)] = leaf(tx, catalog, marker, value)?;
            let mut replacement = save_branch(tx, catalog, Branch { bit, children })?;
            for &(_, mut branch) in found.path[..split].iter().rev() {
                branch.children[direction(&wanted, branch.bit)] = replacement;
                replacement = save_branch(tx, catalog, branch)?;
            }
            Ok(replacement)
        }
    }
}

pub(in crate::library) mod paths {
    use std::fs::{File, Metadata};
    use std::path::{Path, PathBuf};

    type Result<T> = std::result::Result<T, String>;
    const PATH_CHANGED: &str = "Native project library file identity changed";

    pub(in crate::library) fn app_root(path: &Path) -> Result<PathBuf> {
        if !path.is_absolute() || !path.symlink_metadata().is_ok_and(|info| info.is_dir()) {
            return Err(PATH_CHANGED.into());
        }
        path.canonicalize().map_err(io)
    }

    pub(in crate::library) fn check_regular(path: &Path) -> Result<()> {
        let info = path.symlink_metadata().map_err(io)?;
        if !info.is_file() || !single_link(&info) { return Err(PATH_CHANGED.into()); }
        Ok(())
    }

    pub(in crate::library) fn check_optional(path: &Path) -> Result<()> {
        match path.symlink_metadata() {
            Ok(info) if info.is_file() && single_link(&info) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            _ => Err(PATH_CHANGED.into()),
        }
    }

    #[cfg(unix)]
    fn single_link(info: &Metadata) -> bool {
        use std::os::unix::fs::MetadataExt;
        info.nlink() == 1
    }

    #[cfg(not(unix))]
    fn single_link(_: &Metadata) -> bool { true }

    pub(in crate::library) struct BoundFile {
        path: PathBuf,
        file: File,
        identity: (u64, u64),
    }

    impl BoundFile {
        pub(in crate::library) fn open(path: &Path) -> Result<Self> {
            check_regular(path)?;
            let file = File::open(path).map_err(io)?;
            let identity = identity(&file)?;
            let bound = Self { path: path.to_owned(), file, identity };
            bound.check()?;
            Ok(bound)
        }

        pub(in crate::library) fn check(&self) -> Result<()> {
            check_regular(&self.path)?;
            let named = File::open(&self.path).map_err(io)?;
            if identity(&named)? != self.identity || identity(&self.file)? != self.identity {
                return Err(PATH_CHANGED.into());
            }
            Ok(())
        }

        pub(in crate::library) fn stamp(&self) -> Result<(u64, std::time::SystemTime)> {
            let data = self.file.metadata().map_err(io)?;
            Ok((data.len(), data.modified().map_err(io)?))
        }
    }

    pub(in crate::library) fn same_file(path: &Path, handle: &File) -> Result<()> {
        check_regular(path)?;
        if identity(&File::open(path).map_err(io)?)? != identity(handle)? { return Err(PATH_CHANGED.into()); }
        Ok(())
    }

    #[cfg(unix)]
    fn identity(file: &File) -> Result<(u64, u64)> {
        use std::os::unix::fs::MetadataExt;
        let info = file.metadata().map_err(io)?;
        if info.nlink() != 1 { return Err(PATH_CHANGED.into()); }
        Ok((info.dev(), info.ino()))
    }

    #[cfg(windows)]
    fn identity(file: &File) -> Result<(u64, u64)> {
        use std::ffi::c_void;
        use std::os::windows::io::AsRawHandle;

        // BY_HANDLE_FILE_INFORMATION uses thirteen DWORDs, including the three FILETIMEs.
        #[link(name = "kernel32")]
        extern "system" {
            fn GetFileInformationByHandle(file: *mut c_void, info: *mut [u32; 13]) -> i32;
        }
        let mut info = [0; 13];
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(io(std::io::Error::last_os_error()));
        }
        if info[10] != 1 { return Err(PATH_CHANGED.into()); }
        Ok((u64::from(info[7]), (u64::from(info[11]) << 32) | u64::from(info[12])))
    }

    pub(in crate::library) fn io(error: impl std::fmt::Display) -> String { error.to_string() }
}

pub(in crate::library) mod live {
    use rusqlite::{Connection, OptionalExtension};
    use serde_json::{json, Value};

    use crate::library::database_error as db;
    use crate::library::project_store::bridge::MAX_MESSAGE_BYTES;

    type Result<T> = std::result::Result<T, String>;
    const CORRUPT: &str = "Inconsistent native project library route";
    const PAGE_ROWS: usize = 128;

    #[derive(Clone, Copy, Debug, Eq, PartialEq)]
    pub(in crate::library) enum ProjectRoute { Vacant, Legacy, Live { migrated: bool }, Tombstone { migrated: bool } }

    pub(in crate::library) fn project_id(value: &Value) -> Result<&str> {
        value.as_str().filter(|id| !id.is_empty() && id.len() <= 512 && !id.chars().any(char::is_control))
            .ok_or_else(|| "Invalid native project identity".into())
    }

    fn classify(legacy: bool, switched: bool, tombstone: Option<bool>) -> Result<ProjectRoute> {
        match (legacy, switched, tombstone) {
            (false, false, None) => Ok(ProjectRoute::Vacant),
            (true, false, None) => Ok(ProjectRoute::Legacy),
            (legacy, switched, Some(tombstone)) if legacy == switched => Ok(if tombstone {
                ProjectRoute::Tombstone { migrated: switched }
            } else { ProjectRoute::Live { migrated: switched } }),
            _ => Err(CORRUPT.into()),
        }
    }

    pub(in crate::library) fn route(conn: &Connection, id: &str) -> Result<ProjectRoute> {
        let (legacy, switched, tombstone) = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM project_heads WHERE id=?1),
                    EXISTS(SELECT 1 FROM migration_v2_receipts WHERE project_id=?1),
                    (SELECT tombstone FROM project_heads_v3 WHERE project_id=?1)",
            [id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).map_err(db)?;
        classify(legacy, switched, tombstone)
    }

    pub(in crate::library) fn list_page(conn: &Connection, after: Option<&str>) -> Result<Value> {
        let mut statement = conn.prepare(
            "SELECT old.id AS id, 1 AS legacy, receipt.project_id IS NOT NULL AS switched, NULL AS tombstone,
                    old.payload AS payload
               FROM project_heads old LEFT JOIN migration_v2_receipts receipt ON receipt.project_id=old.id
              WHERE old.id>?1 AND NOT EXISTS(SELECT 1 FROM project_heads_v3 v3 WHERE v3.project_id=old.id)
             UNION ALL
             SELECT v3.project_id, old.id IS NOT NULL, receipt.project_id IS NOT NULL, v3.tombstone, v3.head
               FROM project_heads_v3 v3 LEFT JOIN project_heads old ON old.id=v3.project_id
               LEFT JOIN migration_v2_receipts receipt ON receipt.project_id=v3.project_id
              WHERE v3.project_id>?1 AND (v3.tombstone=0 OR (old.id IS NOT NULL)<>(receipt.project_id IS NOT NULL))
             ORDER BY id LIMIT ?2",
        ).map_err(db)?;
        let mut rows = statement.query(rusqlite::params![after.unwrap_or_default(), PAGE_ROWS as i64 + 1]).map_err(db)?;
        let mut entries = Vec::new();
        let mut bytes = 128;
        let mut last_id = None;
        while let Some(row) = rows.next().map_err(db)? {
            let id: String = row.get(0).map_err(db)?;
            let route = classify(row.get(1).map_err(db)?, row.get(2).map_err(db)?, row.get(3).map_err(db)?)?;
            let authority = match route {
                ProjectRoute::Legacy => "v2",
                ProjectRoute::Live { .. } => "v3",
                _ => return Err(CORRUPT.into()),
            };
            let payload: String = row.get(4).map_err(db)?;
            let head: Value = serde_json::from_str(&payload).map_err(|_| CORRUPT)?;
            if head["id"].as_str() != Some(&id) || head["generation"].as_u64().is_none() { return Err(CORRUPT.into()); }
            if authority == "v3" { crate::library::project_store::canonical::validate_head(&head)?; }
            let mut summary = head["summary"].as_object().cloned().ok_or(CORRUPT)?;
            summary.insert("id".into(), head["id"].clone());
            summary.insert("generation".into(), head["generation"].clone());
            if let Some(revision) = head.get("blockRevision") { summary.insert("blockRevision".into(), revision.clone()); }
            let entry = json!({"authority":authority,"summary":summary});
            // Leave room for the cursor, including JSON escaping of its ID.
            let encoded = serde_json::to_vec(&entry).map_err(|_| CORRUPT)?.len();
            let cursor_bytes = serde_json::to_vec(&id).map_err(|_| CORRUPT)?.len();
            if entries.len() == PAGE_ROWS || bytes + encoded + cursor_bytes >= MAX_MESSAGE_BYTES {
                if last_id.is_none() { return Err("Native project summary exceeds IPC capacity".into()); }
                return Ok(json!({"entries":entries,"next":last_id}));
            }
            bytes += encoded + 1;
            last_id = Some(id);
            entries.push(entry);
        }
        Ok(json!({"entries":entries,"next":null}))
    }

    pub(in crate::library) fn has_active_head(conn: &Connection, id: &str) -> Result<bool> {
        conn.query_row("SELECT tombstone=0 FROM project_heads_v3 WHERE project_id=?1", [id], |row| row.get(0))
            .optional().map(|value| value.unwrap_or(false)).map_err(db)
    }
}

