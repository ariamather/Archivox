//! Off-edit collection for the native-owned v3 SQLite database.

use rusqlite::{Connection, OptionalExtension, Transaction};

use crate::library::project_store::frames::catalog::retire_catalog_scratch;
use crate::library::project_store::indexes::{self as measurements, collect_adjacency, retire_scratch};
use crate::library::project_store::frames::{self as records, Collected, RecordTime};
use crate::library::database_error as db;

type Result<T> = std::result::Result<T, String>;
// The catalog owner's retirement API accepts 1..=1024 children per pass.
const CATALOG_ROWS: u32 = 1024;

#[derive(Debug, Default)]
pub(in crate::library) struct MaintenanceRun {
    pub(in crate::library) leases: usize,
    /// `None` indicates a zero limit, a changed fence or a clock that moved backwards.
    pub(in crate::library) swept: Option<(Collected, MetadataChanges)>,
}

#[derive(Debug, Default)]
pub(in crate::library) struct MetadataChanges {
    /// Child rows removed from the selected build. A marker alone can retire with zero children.
    pub(in crate::library) measurement_scratch: Option<u32>,
    pub(in crate::library) measurement_facts: usize,
    pub(in crate::library) measurement_scan_advanced: bool,
    pub(in crate::library) adjacency_nodes: u32,
    pub(in crate::library) catalog_work: bool,
}

pub(in crate::library) fn collect(conn: &mut Connection, limit: u32, now: RecordTime,
    clock: impl Fn() -> Result<RecordTime>) -> Result<MaintenanceRun> {
    if limit == 0 { return Ok(MaintenanceRun::default()); }
    let leases = records::retire_expired(conn, limit, now)?;
    let (physical, metadata) = records::prepare_collection_with(conn, limit, now, |tx| prepare(tx, limit))?;
    let swept = records::sweep_if_current_with(conn, physical, clock, |tx, time| metadata.sweep(tx, limit, time))?;
    Ok(MaintenanceRun { leases, swept })
}

struct MetadataPlan {
    scratch: Option<String>,
    facts: Option<facts::FactScan>,
}

fn prepare(tx: &Transaction<'_>, limit: u32) -> Result<MetadataPlan> {
    // Select one build outside the write lock. A physically present owner still
    // protects its scratch, including any lease waiting for bounded retirement.
    let scratch = tx.query_row(
        "SELECT id FROM project_measure_builds AS b
         WHERE state = 2
            OR (state = 0 AND owner_kind = 0 AND NOT EXISTS (SELECT 1 FROM project_stages WHERE stage_id = b.owner_id))
            OR (state = 0 AND owner_kind = 1 AND NOT EXISTS (SELECT 1 FROM project_pins WHERE pin_id = b.owner_id))
            OR (state = 1 AND EXISTS (SELECT 1 FROM project_measure_frontier WHERE build = b.id))
         ORDER BY (state = 1), state DESC, id LIMIT 1", [], |row| row.get(0),
    ).optional().map_err(db)?;
    let preparing: bool = tx.query_row("SELECT EXISTS (SELECT 1 FROM project_measure_builds WHERE state = 0)",
        [], |row| row.get(0)).map_err(db)?;
    // A provisional build may be reusing an active fact without owning that
    // row. Leave active facts alone until the provisional work finishes.
    let facts = if preparing { None } else { Some(facts::plan(tx, limit)?) };
    Ok(MetadataPlan { scratch, facts })
}

fn owner_retired(tx: &Transaction<'_>, kind: i32, id: &str) -> Result<bool> {
    let sql = match kind {
        0 => "SELECT NOT EXISTS (SELECT 1 FROM project_stages WHERE stage_id = ?1)",
        1 => "SELECT NOT EXISTS (SELECT 1 FROM project_pins WHERE pin_id = ?1)",
        _ => return Ok(false),
    };
    tx.query_row(sql, [id], |row| row.get(0)).map_err(db)
}

impl MetadataPlan {
    fn sweep(self, tx: &Transaction<'_>, limit: u32, now: RecordTime) -> Result<MetadataChanges> {
        let mut changes = MetadataChanges::default();
        if let Some(id) = self.scratch {
            changes.measurement_scratch = Some(retire_scratch(tx, &id, limit, |kind, owner| owner_retired(tx, kind, owner))?);
        }
        if let Some(facts) = self.facts {
            (changes.measurement_facts, changes.measurement_scan_advanced) = facts.sweep(tx)?;
        }
        changes.adjacency_nodes = collect_adjacency(tx, limit)?;
        changes.catalog_work = retire_catalog_scratch(tx, now.millis(), limit.min(CATALOG_ROWS))?;
        if changes.measurement_scan_advanced || changes.measurement_facts != 0 || changes.adjacency_nodes != 0 || changes.catalog_work {
            tx.execute("UPDATE project_record_fence SET generation = generation + 1 WHERE id = 1", []).map_err(db)?;
        }
        Ok(changes)
    }
}

mod facts {
    use rusqlite::{params, OptionalExtension, Transaction};
    use serde::Deserialize;
    use serde_json::Value;
    use sha2::{Digest, Sha256};

    use super::{db, measurements, Result};
    use crate::library::project_store::canonical::parse_canonical_json;
    use crate::library::project_store::frames::{Hash, RecordRef};
    use crate::library::MAX_GENERATION;

    const CURSOR: i32 = 1;
    const PREFIX: i32 = 2;
    const DIRECTORY: i32 = 3;
    const VERSION: u8 = 1;
    // Both point IDs allow 529 UTF-16 units. Even with six-byte JSON escapes
    // and four typed addresses their current key encoding fits in this bound.
    const POINT_KEY_BYTES: i64 = 8192;

    struct UnusedFact {
        kind: i32,
        key: Vec<u8>,
        build: String,
        value: Vec<u8>,
        stamp: Hash,
        directory: Option<RecordRef>,
    }

    #[derive(PartialEq, Eq)]
    struct ScanKey(i32, Vec<u8>);

    pub(super) struct FactScan {
        before: Option<ScanKey>,
        after: Option<ScanKey>,
        unused: Vec<UnusedFact>,
    }

    fn typed(reference: RecordRef, kind: u16) -> Option<RecordRef> {
        (reference.record_type == kind && reference.raw_bytes != 0 && reference.validate().is_ok()).then_some(reference)
    }

    fn json_ref(value: &Value, kind: u16) -> Option<RecordRef> {
        typed(RecordRef::deserialize(value).ok()?, kind)
    }

    fn binary_ref(bytes: &[u8], kind: u16) -> Option<RecordRef> {
        if bytes.len() != 38 { return None; }
        typed(RecordRef { record_type: u16::from_le_bytes(bytes[..2].try_into().ok()?),
            hash: bytes[2..34].try_into().ok()?, raw_bytes: u32::from_le_bytes(bytes[34..].try_into().ok()?) }, kind)
    }

    fn counter(bytes: &[u8]) -> Option<u64> {
        let count = u64::from_le_bytes(bytes.try_into().ok()?);
        (count <= MAX_GENERATION).then_some(count)
    }

    fn point_anchors(kind: i32, key: &[u8], value: &[u8]) -> Option<Vec<RecordRef>> {
        let json = if kind == CURSOR { key.strip_suffix(&[VERSION])? } else { key };
        let point = parse_canonical_json(json).ok()?;
        let [base_id, base, metadata, position, node_id, path, root] = point.as_array()?.as_slice() else { return None; };
        let position = position.as_u64().filter(|count| *count <= MAX_GENERATION)?;
        if base_id.as_str()?.is_empty() { return None; }
        let base = json_ref(base, 2)?;
        let root = json_ref(root, 2)?;
        let mut anchors = vec![base, json_ref(metadata, 10)?, root];
        if position == 0 {
            if !node_id.is_null() || !path.is_null() || base != root { return None; }
        } else {
            if node_id.as_str()?.is_empty() { return None; }
            anchors.push(json_ref(path, 10)?);
        }
        match kind {
            CURSOR if value.len() == 32 && value.chunks_exact(8).all(|bytes| counter(bytes).is_some()) => (),
            PREFIX if position != 0 && value.len() == 54 => {
                let total = counter(&value[..8])?;
                let charge = counter(&value[8..16])?;
                if total < position || !(1..=total - position + 1).contains(&charge) { return None; }
                anchors.push(binary_ref(&value[16..], 6)?);
            }
            _ => return None,
        }
        Some(anchors)
    }

    fn directory_anchor(key: &[u8], value: &[u8]) -> Option<RecordRef> {
        if !value.is_empty() && (value.len() != 64 || counter(&value[56..])? == 0) { return None; }
        binary_ref(key.strip_prefix(&[VERSION])?, 2)
    }

    fn stamp_fact(kind: i32, key: &[u8], build: &str, value: &[u8]) -> Hash {
        Sha256::new().chain_update(b"VSMEASURE_FACT1").chain_update(kind.to_le_bytes()).chain_update(build.as_bytes())
            .chain_update((key.len() as u64).to_le_bytes()).chain_update(key).chain_update(value).finalize().into()
    }

    /// Every supported fact requires all of its decoded anchor addresses. A hash
    /// anywhere in the global mark protects that anchor. Unsupported or altered
    /// rows do not give us permission to retire a fact.
    pub(super) fn plan(tx: &Transaction<'_>, limit: u32) -> Result<FactScan> {
        let before = tx.query_row("SELECT kind, identity FROM project_measure_collection_cursor WHERE id = 1",
            [], |row| Ok(ScanKey(row.get(0)?, row.get(1)?))).optional().map_err(db)?;
        let (start_kind, start_id) = before.as_ref().map_or((0, &[][..]), |key| (key.0, key.1.as_slice()));
        let mut select = tx.prepare(
            "SELECT f.kind, f.identity, f.build, f.value, f.stamp, b.state FROM project_measure_facts AS f
             JOIN project_measure_builds AS b ON b.id = f.build
             WHERE (f.kind, f.identity) > (?1, ?2) AND length(f.identity) <= ?3
             ORDER BY f.kind, f.identity LIMIT ?4",
        ).map_err(db)?;
        let mut marked = tx.prepare("SELECT EXISTS (SELECT 1 FROM v3_live_records WHERE hash = ?1)").map_err(db)?;
        let mut rows = select.query(params![start_kind, start_id, POINT_KEY_BYTES, i64::from(limit)]).map_err(db)?;
        let mut unused = Vec::new();
        let mut after = None;
        for _ in 0..limit {
            let Some(row) = rows.next().map_err(db)? else { after = None; break; };
            let kind: i32 = row.get(0).map_err(db)?;
            let key: Vec<u8> = row.get(1).map_err(db)?;
            after = Some(ScanKey(kind, key.clone()));
            if row.get::<_, i32>(5).map_err(db)? != 1 { continue; }
            let value: Vec<u8> = row.get(3).map_err(db)?;
            let directory = directory_anchor(&key, &value).filter(|_| kind == DIRECTORY);
            let anchors = directory.map(|root| vec![root]).or_else(|| point_anchors(kind, &key, &value));
            let Some(anchors) = anchors else { continue; };
            let mut all_present = true;
            for anchor in anchors {
                let present: bool = marked.query_row([anchor.hash.as_slice()], |r| r.get(0)).map_err(db)?;
                all_present &= present;
                if !all_present { break; }
            }
            if all_present { continue; }
            let build: String = row.get(2).map_err(db)?;
            if build.len() != 32 { continue; }
            let stamp: Vec<u8> = row.get(4).map_err(db)?;
            let actual = stamp_fact(kind, &key, &build, &value);
            if stamp.as_slice() == actual.as_slice() {
                unused.push(UnusedFact { kind, key, build, value, stamp: actual, directory });
            }
        }
        Ok(FactScan { before, after, unused })
    }

    impl FactScan {
        pub(super) fn sweep(self, tx: &Transaction<'_>) -> Result<(usize, bool)> {
            let mut count = 0;
            for fact in self.unused {
                if fact.retire(tx)? { count += 1; }
            }
            let advanced = self.before != self.after;
            if advanced {
                if let Some(ScanKey(kind, key)) = self.after {
                    tx.execute("INSERT INTO project_measure_collection_cursor VALUES (1, ?1, ?2)
                        ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, identity=excluded.identity", params![kind, key]).map_err(db)?;
                } else {
                    tx.execute("DELETE FROM project_measure_collection_cursor WHERE id = 1", []).map_err(db)?;
                }
            }
            Ok((count, advanced))
        }
    }

    impl UnusedFact {
        pub(super) fn retire(self, tx: &Transaction<'_>) -> Result<bool> {
            let same: bool = tx.query_row(
                "SELECT EXISTS (SELECT 1 FROM project_measure_facts AS f JOIN project_measure_builds AS b ON b.id = f.build
                 WHERE f.kind = ?1 AND f.identity = ?2 AND f.build = ?3 AND f.stamp = ?4 AND f.value = ?5 AND b.state = 1)",
                params![self.kind, self.key, self.build, self.stamp.as_slice(), self.value], |row| row.get(0),
            ).map_err(db)?;
            if !same { return Ok(false); }
            if let Some(root) = self.directory { return measurements::retire_directory(tx, &root); }
            // The owner's cursor/prefix APIs take a full head or decoded edge,
            // which may already be physically absent. Their facts have no trie
            // holds. Validate the exact active marker without retiring any scratch.
            measurements::retire_scratch(tx, &self.build, 0, |_, _| Ok(false))?;
            tx.execute("DELETE FROM project_measure_facts WHERE kind = ?1 AND identity = ?2 AND build = ?3 AND stamp = ?4",
                params![self.kind, self.key, self.build, self.stamp.as_slice()]).map(|count| count == 1).map_err(db)
        }
    }
}

pub(in crate::library) mod gc {
    use crate::library::{database_error, project_protocol, Library};
    use rusqlite::{Connection, TransactionBehavior};
    use serde_json::{json, Value};

    /// Must run under the same IMMEDIATE transaction as the root mutation that requested collection.
    pub(in crate::library) fn collect(connection: &Connection) -> Result<(), String> {
        connection.execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS gc_bases(id TEXT PRIMARY KEY) WITHOUT ROWID;
            CREATE TEMP TABLE IF NOT EXISTS gc_payloads(id TEXT PRIMARY KEY) WITHOUT ROWID;
            CREATE TEMP TABLE IF NOT EXISTS gc_manifests(id TEXT PRIMARY KEY) WITHOUT ROWID;
            DELETE FROM gc_bases;
            DELETE FROM gc_payloads;
            DELETE FROM gc_manifests;
            INSERT OR IGNORE INTO gc_bases SELECT json_extract(payload, '$.baseId') FROM project_heads;
            INSERT OR IGNORE INTO gc_payloads SELECT ref.value FROM project_heads AS root, json_each(root.payload) AS ref
                WHERE ref.key IN ('sourceId','assetsId','programStateId','inspectionId','referenceAssetsId') AND ref.type = 'text';
            INSERT OR IGNORE INTO gc_manifests SELECT json_extract(payload, '$.assetsId') FROM project_heads;",
        ).map_err(database_error)?;
        let missing_manifest: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM gc_manifests AS root WHERE NOT EXISTS (
                SELECT 1 FROM project_payloads AS manifest WHERE id = root.id AND kind = 'assets' AND json_type(payload, '$.value') = 'array'
                AND NOT EXISTS (SELECT 1 FROM json_each(manifest.payload, '$.value') WHERE type != 'text')))",
            [], |row| row.get(0),
        ).map_err(database_error)?;
        if missing_manifest {
            return Err("工程素材清单丢失或损坏。".into());
        }
        connection.execute_batch(
            "INSERT OR IGNORE INTO gc_payloads SELECT asset.value FROM gc_manifests AS root
                JOIN project_payloads AS manifest ON manifest.id = root.id, json_each(manifest.payload, '$.value') AS asset;
            DELETE FROM project_edits WHERE base_id NOT IN (SELECT id FROM gc_bases);
            DELETE FROM project_bases WHERE id NOT IN (SELECT id FROM gc_bases);
            DELETE FROM project_payloads WHERE id NOT IN (SELECT id FROM gc_payloads);",
        ).map_err(database_error)?;
        Ok(())
    }

    impl Library {
        pub(in crate::library) fn maintain_projects(&self, encoded: &str) -> Result<Value, String> {
            if project_protocol::parse_json(encoded).as_ref() != Some(&json!({"kind":"collect"})) {
                return Err("Invalid project maintenance request.".into());
            }
            let mut connection = self.connection().map_err(database_error)?;
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(database_error)?;
            collect(&transaction)?;
            transaction.commit().map_err(database_error)?;
            Ok(json!({"status":"collected"}))
        }
    }
}
