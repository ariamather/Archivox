//! Native SQLite v2 source, resumable v3 conversion and atomic authority switch.

use rusqlite::{Connection, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

use crate::library::project_store::canonical::canonical_json;
use crate::library::project_store::frames::{hash_hex, Hash};
use crate::library::project_store::frames::{self as records, Scope};
use crate::library::{database_error as db, MAX_GENERATION};


pub(in crate::library) use shadow::{Batch, IndexWrites, Node, Progress};
pub(in crate::library) use sides::{retained_project_side, retained_project_view_ids, workflow_side_digest, SideDomain, SideRow};
pub(in crate::library) use source::{LegacyLink, LegacyRow, LegacyWindow, RunGuard};
pub(in crate::library) use switch::{ActivationPrefix, AuditSource, MigrationVerifier, Proof, VerifiedMigration};
pub(in crate::library) use activation::{Activation, FrozenCatalogBinding, FrozenReceipt};
pub(in crate::library) use schema::VerifiedDatabase;

type Result<T> = std::result::Result<T, String>;
const STALE: &str = "STALE_V2_SOURCE";
const PAGE_LIMIT: usize = 64;

pub(in crate::library) struct MigrationLibrary {
    conn: Connection,
    backup: schema::Backup,
    tip_cache: TipCache,
}

/// One verified tip for this connection. Local writes are limited to shadow/v3;
/// any future local v2 write must clear the cache or bypass the cached reads.
#[derive(Default)]
struct TipCache {
    entry: Option<TipEntry>,
}

struct TipEntry {
    source_key: String,
    scope: MigrationScope,
    data_version: i64,
    schema_version: i64,
    position: u64,
}

/// Implement using live native grants. A deserialized ID, source stamp or
/// proof cannot confer any of these operations.
pub(in crate::library) trait MigrationAuthority {
    fn authorize(&self, principal: &str, project_id: &str, action: MigrationAction) -> Result<()>;
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(in crate::library) enum MigrationAction {
    Read,
    Stage,
    Switch,
}

pub(in crate::library) struct MigrationAccess<'a> {
    pub(in crate::library) authority: &'a dyn MigrationAuthority,
    pub(in crate::library) principal: &'a str,
    pub(in crate::library) project_id: &'a str,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::library) struct MigrationScope {
    pub(in crate::library) project_id: String,
    #[serde(with = "hash_hex")]
    pub(in crate::library) binding: Hash,
    pub(in crate::library) expected: ExpectedV2,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::library) struct ExpectedV2 {
    pub(in crate::library) generation: u64,
    pub(in crate::library) base_id: String,
    pub(in crate::library) head_edit_id: Option<String>,
    pub(in crate::library) revision: u64,
    pub(in crate::library) cursor: u64,
    pub(in crate::library) latest_edit_id: Option<String>,
    pub(in crate::library) block_revision: u64,
}

impl MigrationLibrary {
    /// The caller chooses the isolated test/app-data root from native state.
    /// The source must already exist at the fixed v2 filename.
    pub(in crate::library) fn open_isolated(root: &Path) -> Result<Self> {
        let (conn, backup) = schema::open(root)?;
        Ok(Self { conn, backup, tip_cache: TipCache::default() })
    }

    pub(in crate::library) fn reopen(database: &VerifiedDatabase) -> Result<Self> {
        let (conn, backup) = database.reopen()?;
        Ok(Self { conn, backup, tip_cache: TipCache::default() })
    }

    /// Consume this handle for native v3 routing on the same database. The
    /// caller must gate every write on the project's durable authority route.
    pub(in crate::library) fn into_connection(self) -> Connection {
        self.conn
    }
}

impl MigrationAccess<'_> {
    fn scope(&self, action: MigrationAction) -> Result<Scope> {
        self.authority.authorize(self.principal, self.project_id, action)?;
        Scope::new(self.project_id, self.principal)
    }
}

fn invalid(subject: &str) -> String {
    format!("Invalid native project migration {subject}")
}

fn require(condition: bool, subject: &str) -> Result<()> {
    if condition { Ok(()) } else { Err(invalid(subject)) }
}

fn encode<T: Serialize>(input: &T) -> Result<String> {
    let value = serde_json::to_value(input).map_err(|_| invalid("JSON"))?;
    String::from_utf8(canonical_json(&value)?).map_err(|_| invalid("UTF-8"))
}

fn decode<T: serde::de::DeserializeOwned>(input: &str) -> Result<T> {
    serde_json::from_str(input).map_err(|_| invalid("stored JSON"))
}

fn digest(domain: &str, value: &Value) -> Result<Hash> {
    Ok(Sha256::digest(canonical_json(&json!([domain, value]))?).into())
}

fn number(input: u64) -> Result<i64> {
    require(input <= MAX_GENERATION, "counter")?;
    i64::try_from(input).map_err(|_| invalid("counter"))
}

fn positive(input: i64) -> Result<u64> {
    u64::try_from(input).ok().filter(|n| (1..=MAX_GENERATION).contains(n))
        .ok_or_else(|| invalid("positive counter"))
}

fn immediate(conn: &mut Connection) -> Result<Transaction<'_>> {
    conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db)
}

mod schema {
    use super::*;
    use rusqlite::{params, OpenFlags, OptionalExtension};
    use std::fs::{self, File};
    use std::io::{BufReader, Read};
    use std::path::PathBuf;
    use std::time::Duration;

    use crate::library::project_store::frames::paths::{check_optional, BoundFile};

    const DB_NAME: &str = "archivox-2-projects.sqlite3";
    const BACKUP_NAME: &str = "archivox-2-projects.v2-recovery.sqlite3";
    pub(super) const LEGACY_TABLES: &[&str] = &[
        "agent_receipts", "project_bases", "project_commit_receipts", "project_creation_receipts",
        "project_edits", "project_heads", "project_payloads", "workflow_global_skills",
        "workflow_guidance_blobs", "workflow_guidance_drafts", "workflow_records", "workflow_views",
    ];
    const VERBS: [&str; 3] = ["INSERT", "UPDATE", "DELETE"];

    #[derive(Clone, Debug, Eq, PartialEq)]
    pub(super) struct Backup {
        pub(super) source_key: String,
        digest: Hash,
        path: std::path::PathBuf,
    }

    /// A process-owned proof of the original database and recovery file. Each
    /// new connection rechecks the live fences without scanning backup bytes.
    pub(in crate::library) struct VerifiedDatabase {
        source: PathBuf,
        file: BoundFile,
        backup_file: BoundFile,
        backup_stamp: (u64, std::time::SystemTime),
        backup: Backup,
        database: Hash,
    }

    impl VerifiedDatabase {
        pub(in crate::library) fn open(root: &Path) -> Result<Self> {
            let source = root.join(DB_NAME);
            let file = BoundFile::open(&source)?;
            check_optional(&root.join(BACKUP_NAME))?;
            for filename in ["archivox-2-projects.sqlite3-wal", "archivox-2-projects.sqlite3-shm",
                "archivox-2-projects.sqlite3-journal"] {
                check_optional(&root.join(filename))?;
            }
            let (mut conn, backup) = open(root)?;
            let backup_file = BoundFile::open(&backup.path)?;
            let backup_stamp = backup_file.stamp()?;
            let tx = conn.transaction().map_err(db)?;
            let database = records::project_database_id(&tx)?;
            let verified = Self { source, file, backup_file, backup_stamp, backup, database };
            verified.check_files()?;
            Ok(verified)
        }

        pub(in crate::library) fn check_files(&self) -> Result<()> {
            self.file.check()?;
            self.backup_file.check()?;
            require(self.backup_file.stamp()? == self.backup_stamp, "recovery file changed")
        }

        pub(in crate::library) fn connection(&self) -> Result<Connection> {
            Ok(self.reopen()?.0)
        }

        pub(super) fn reopen(&self) -> Result<(Connection, Backup)> {
            self.check_files()?;
            let mut conn = open_flags(&self.source, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
            configure(&conn)?;
            let tx = conn.transaction().map_err(db)?;
            self.backup.recheck(&tx)?;
            barriers(&tx, false)?;
            require(records::project_database_id(&tx)? == self.database, "reopened database identity")?;
            self.check_files()?;
            tx.commit().map_err(db)?;
            Ok((conn, self.backup.clone()))
        }
    }

    fn open_flags(path: &Path, flags: OpenFlags) -> Result<Connection> {
        let conn = Connection::open_with_flags(path, flags).map_err(db)?;
        conn.busy_timeout(Duration::from_secs(5)).map_err(db)?;
        Ok(conn)
    }

    fn io(error: std::io::Error) -> String { error.to_string() }

    fn fingerprint(path: &Path) -> Result<Hash> {
        let mut reader = BufReader::new(File::open(path).map_err(io)?);
        let mut bytes = [0; 64 * 1024];
        let mut hash = Sha256::new();
        loop {
            let count = reader.read(&mut bytes).map_err(io)?;
            if count == 0 { return Ok(hash.finalize().into()); }
            hash.update(&bytes[..count]);
        }
    }

    fn validate_legacy_schema(conn: &Connection) -> Result<()> {
        for table in LEGACY_TABLES {
            let found = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)", [table],
                |row| row.get::<_, bool>(0),
            ).map_err(db)?;
            require(found, "v2 schema")?;
        }
        Ok(())
    }

    fn integrity(conn: &Connection) -> Result<()> {
        let mut stmt = conn.prepare("PRAGMA integrity_check").map_err(db)?;
        let mut rows = stmt.query([]).map_err(db)?;
        let value: String = rows.next().map_err(db)?.ok_or_else(|| invalid("backup integrity"))?.get(0).map_err(db)?;
        require(value == "ok" && rows.next().map_err(db)?.is_none(), "backup integrity")
    }

    fn barrier(table: &str, verb: &str) -> (String, String) {
        let name = format!("migration_v2_{table}_{verb}");
        let sql = format!("CREATE TRIGGER {name} BEFORE {verb} ON {table} BEGIN SELECT RAISE(ABORT, 'v2 library is frozen for migration'); END");
        (name, sql)
    }

    pub(super) fn barriers(conn: &Connection, install: bool) -> Result<()> {
        for table in LEGACY_TABLES {
            for verb in VERBS {
                let (name, sql) = barrier(table, verb);
                if install {
                    conn.execute_batch(&sql).map_err(db)?;
                } else {
                    let actual: String = conn.query_row(
                        "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?1", [&name], |row| row.get(0),
                    ).map_err(db)?;
                    require(actual == sql, "v2 write barrier")?;
                }
            }
        }
        Ok(())
    }

    fn backup_v2(root: &Path, source: &Path, backup: &Path) -> Result<Hash> {
        // The writer's exclusive WAL transaction spans this whole operation.
        // This separate reader sees exactly the v2 state protected by that lock.
        let scratch = tempfile::Builder::new().prefix(".v2-backup-").tempdir_in(root).map_err(io)?;
        let candidate = scratch.path().join(BACKUP_NAME);
        let filename = candidate.to_str().ok_or_else(|| invalid("native backup filename"))?;
        let reader = open_flags(source, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        reader.execute("VACUUM INTO ?1", [filename]).map_err(db)?;
        let check = open_flags(&candidate, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        validate_legacy_schema(&check)?;
        integrity(&check)?;
        drop(check);
        fs::OpenOptions::new().read(true).write(true).open(&candidate).map_err(io)?.sync_all().map_err(io)?;
        let hash = fingerprint(&candidate)?;
        // A prior process may have stopped after placing the file but before
        // committing its manifest. Under the exclusive lock it has no authority.
        fs::rename(&candidate, backup).map_err(io)?;
        #[cfg(unix)]
        File::open(root).map_err(io)?.sync_all().map_err(io)?;
        Ok(hash)
    }

    fn install(tx: &Transaction<'_>) -> Result<()> {
        crate::library::project_store::schema::install_frames(tx).map_err(db)?;
        tx.execute_batch(
            "CREATE INDEX migration_v2_run_version ON workflow_records(store, project_id, run_version, id);
             CREATE INDEX migration_v2_run_guard ON workflow_records(store, project_id, run_version,
                json_extract(payload,'$.run.runId'), json_type(payload,'$.archived') IS 'true', id);
             CREATE INDEX migration_v2_creation_owner ON project_creation_receipts(json_extract(payload,'$.receipt.projectId'), op_id);
             CREATE INDEX migration_v2_commit_owner ON project_commit_receipts(project_id, id);
             CREATE INDEX migration_v2_side_owner ON workflow_records(project_id, store, id);
             CREATE INDEX migration_v2_view_owner ON workflow_views(project_id, id);
             CREATE INDEX migration_v2_agent_order ON agent_receipts(project_id, json_array(project_id,window_session_id,operation_id));
             CREATE INDEX migration_v2_commit_generation ON project_commit_receipts(project_id,
                json_extract(payload,'$.before.generation'), json_extract(payload,'$.after.generation'));
             CREATE TABLE migration_v2_fence(
                id INTEGER PRIMARY KEY CHECK(id=1), source_key TEXT NOT NULL, backup_hash BLOB NOT NULL CHECK(length(backup_hash)=32)
             ) WITHOUT ROWID;
             CREATE TABLE migration_v2_receipts(
                project_id TEXT PRIMARY KEY, source_key TEXT NOT NULL, binding TEXT NOT NULL, proof TEXT NOT NULL CHECK(json_valid(proof))
             ) WITHOUT ROWID;
             CREATE TRIGGER migration_v2_receipt_update BEFORE UPDATE ON migration_v2_receipts
                BEGIN SELECT RAISE(ABORT, 'immutable migration receipt'); END;
             CREATE TRIGGER migration_v2_receipt_delete BEFORE DELETE ON migration_v2_receipts
                BEGIN SELECT RAISE(ABORT, 'immutable migration receipt'); END;
             CREATE TRIGGER migration_v3_requires_switch BEFORE INSERT ON project_heads_v3
                WHEN EXISTS(SELECT 1 FROM project_heads WHERE id=NEW.project_id)
                AND NOT EXISTS(SELECT 1 FROM migration_v2_receipts WHERE project_id=NEW.project_id)
                BEGIN SELECT RAISE(ABORT, 'existing v2 project requires verified migration'); END;
             CREATE TRIGGER migration_v3_preserve_route BEFORE DELETE ON project_heads_v3
                WHEN EXISTS(SELECT 1 FROM migration_v2_receipts WHERE project_id=OLD.project_id)
                BEGIN SELECT RAISE(ABORT, 'migrated project requires a v3 tombstone'); END;
             CREATE TABLE migration_v2_links(
                binding TEXT NOT NULL, position INTEGER NOT NULL, node_id TEXT NOT NULL, body TEXT NOT NULL,
                PRIMARY KEY(binding,position), UNIQUE(binding,node_id)
             ) WITHOUT ROWID;
             CREATE TABLE migration_v2_pages(
                binding TEXT NOT NULL, x INTEGER NOT NULL, y INTEGER NOT NULL, z INTEGER NOT NULL, body TEXT NOT NULL,
                PRIMARY KEY(binding,x,y,z)
             ) WITHOUT ROWID;
             CREATE TABLE migration_v2_nodes(
                binding TEXT NOT NULL, position INTEGER NOT NULL, node_id TEXT NOT NULL, body TEXT NOT NULL,
                PRIMARY KEY(binding,position), UNIQUE(binding,node_id)
             ) WITHOUT ROWID;
             CREATE TABLE migration_v2_markers(
                binding TEXT NOT NULL, marker TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(binding,marker)
             ) WITHOUT ROWID;
             CREATE TABLE migration_v2_assets(
                binding TEXT NOT NULL, ordinal INTEGER NOT NULL, asset_id TEXT NOT NULL, body TEXT NOT NULL,
                PRIMARY KEY(binding,ordinal), UNIQUE(binding,asset_id)
             ) WITHOUT ROWID;
             CREATE TABLE migration_v2_pending(
                project_id TEXT PRIMARY KEY, source TEXT NOT NULL, sequence INTEGER NOT NULL, stage_id TEXT NOT NULL,
                build_id TEXT, after_hash BLOB
             ) WITHOUT ROWID;
             CREATE TABLE migration_v2_side_rows(
                binding TEXT NOT NULL, store TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL,
                PRIMARY KEY(binding,store,id)
             ) WITHOUT ROWID;
             CREATE TABLE migration_v2_side_ready(
                binding TEXT PRIMARY KEY, digest BLOB NOT NULL CHECK(length(digest)=32), count INTEGER NOT NULL
             ) WITHOUT ROWID;
             CREATE TABLE migration_v2_side_cursor(
                binding TEXT PRIMARY KEY, store TEXT NOT NULL, id TEXT NOT NULL
             ) WITHOUT ROWID;
             CREATE TRIGGER migration_v2_sides_insert BEFORE INSERT ON migration_v2_side_rows
                WHEN EXISTS(SELECT 1 FROM migration_v2_side_ready WHERE binding=NEW.binding)
                BEGIN SELECT RAISE(ABORT, 'sealed migration sides'); END;
             CREATE TRIGGER migration_v2_sides_update BEFORE UPDATE ON migration_v2_side_rows
                BEGIN SELECT RAISE(ABORT, 'immutable migration side'); END;
             CREATE TRIGGER migration_v2_sides_delete BEFORE DELETE ON migration_v2_side_rows
                BEGIN SELECT RAISE(ABORT, 'immutable migration side'); END;
             CREATE TRIGGER migration_v2_side_ready_update BEFORE UPDATE ON migration_v2_side_ready
                BEGIN SELECT RAISE(ABORT, 'immutable migration side digest'); END;
             CREATE TRIGGER migration_v2_side_ready_delete BEFORE DELETE ON migration_v2_side_ready
                BEGIN SELECT RAISE(ABORT, 'immutable migration side digest'); END;",
        ).map_err(db)?;
        barriers(tx, true)
    }

    fn configure(conn: &Connection) -> Result<()> {
        conn.pragma_update(None, "synchronous", "FULL").map_err(db)?;
        conn.pragma_update(None, "foreign_keys", "ON").map_err(db)?;
        conn.pragma_update(None, "temp_store", "FILE").map_err(db)
    }

    pub(super) fn open(root: &Path) -> Result<(Connection, Backup)> {
        let source = root.join(DB_NAME);
        let backup = root.join(BACKUP_NAME);
        let mut conn = open_flags(&source, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        conn.pragma_update(None, "journal_mode", "WAL").map_err(db)?;
        configure(&conn)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Exclusive).map_err(db)?;
        validate_legacy_schema(&tx)?;
        let fenced: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='migration_v2_fence')",
            [], |row| row.get(0),
        ).map_err(db)?;
        let (source_key, digest) = if fenced {
            barriers(&tx, false)?;
            let (key, digest) = fence(&tx)?;
            require(fingerprint(&backup)? == digest, "v2 recovery copy digest")?;
            (key, digest)
        } else {
            let digest = backup_v2(root, &source, &backup)?;
            install(&tx)?;
            let key: String = tx.query_row("SELECT 'sqlite-v2:' || lower(hex(randomblob(32)))", [], |r| r.get(0)).map_err(db)?;
            tx.execute("INSERT INTO migration_v2_fence VALUES (1,?1,?2)", params![key, digest.as_slice()]).map_err(db)?;
            (key, digest)
        };
        super::activation::install(&tx)?;
        tx.commit().map_err(db)?;
        Ok((conn, Backup { source_key, digest, path: backup }))
    }

    fn fence(conn: &Connection) -> Result<(String, Hash)> {
        let (key, hash): (String, Vec<u8>) = conn.query_row("SELECT source_key,backup_hash FROM migration_v2_fence WHERE id=1", [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional().map_err(db)?.ok_or(STALE)?;
        Ok((key, hash.try_into().map_err(|_| invalid("backup hash"))?))
    }

    impl Backup {
        pub(super) fn recheck(&self, conn: &Connection) -> Result<()> {
            let (key, digest) = fence(conn)?;
            if self.source_key != key || self.digest != digest { return Err(STALE.into()); }
            Ok(())
        }

        pub(super) fn verify_file(&self) -> Result<()> {
            require(fingerprint(&self.path)? == self.digest, "v2 recovery copy digest")
        }
    }
}

mod activation {
    use rusqlite::{params, OptionalExtension};

    use super::*;
    use super::switch::{activation_prefix, read_address};
    use crate::library::{
        project_store::frames::catalog::{retire_migration_catalog, FrozenOwners, MigrationCatalog},
        project_store::frames::RecordRef,
        project_store::codec::history::read_retained_history_step,
        project_store::migration::ledger::{MigrationSession, NativeFrozenSource, retire_migration_reservations, MigrationLedger},
        project_store::indexes::{self as measurements, MeasurementOwner, MeasurementStage, PrefixBackfill, MeasurementBuild},
        project_store::codec::path::decode_project_path_node,
        project_store::sides::{discard_backfill_page, FrozenSide, MigrationSource},
        project_store::sides::slots::SideKey,
        project_store::frames::{LayoutProof, MigrationCheckpoint, RecordTime, Seal, Stage},
    };

    mod membership {
        use std::cell::RefCell;

        use super::*;
        use crate::library::{
            project_store::canonical::parse_canonical_json,
            project_store::sides::attachments::walk_project_attachment_after,
            project_store::frames::catalog::recipe_index,
            project_store::codec::domains::NativeAttachmentCodecs,
            project_store::codec::history::read_history_checkpoint,
            project_store::codec::history::read_retained_history_step,
            project_store::codec::pages::{read_page, walk_directory},
            project_store::frames::parts::read_project_named_parts,
            project_store::codec::path::ProjectPathRecord,
            project_store::sides::workflow::read_workflow,
            project_store::frames::{EffectiveScope, MembershipChange, PrefixPoint, ScopeBuild, ScopeSeed},
        };

        type Clock<'a> = dyn Fn() -> Result<RecordTime> + 'a;

        struct Walk<'a> {
            conn: &'a mut Connection,
            migration: &'a Activation,
            scope: &'a Scope,
            build: &'a mut ScopeBuild,
            clock: &'a Clock<'a>,
            changes: Vec<MembershipChange>,
        }

        impl<'a> Walk<'a> {
            fn new(conn: &'a mut Connection, migration: &'a Activation, scope: &'a Scope,
                build: &'a mut ScopeBuild, clock: &'a Clock<'a>) -> Self {
                Self { conn,migration,scope,build,clock,changes: Vec::with_capacity(PAGE_LIMIT) }
            }

            fn flush(&mut self) -> Result<()> {
                if !self.changes.is_empty() {
                    records::edit_scope(self.conn, self.scope, self.migration.stage(), self.migration.seal(),
                        self.build, &self.changes, (self.clock)()?)?;
                    self.changes.clear();
                }
                Ok(())
            }

            fn read(&mut self, reference: &RecordRef) -> Result<Vec<u8>> {
                let raw = {
                    let tx = self.conn.transaction().map_err(db)?;
                    let raw = self.migration.read(&tx, self.scope, reference, (self.clock)()?)?;
                    if !self.build.contains(&tx, *reference)? {
                        self.changes.push(MembershipChange::AddStaged(*reference));
                    }
                    raw
                };
                if self.changes.len() == PAGE_LIMIT { self.flush()?; }
                Ok(raw)
            }

            fn wire(&mut self, wire: &Value) -> Result<Vec<u8>> { self.read(&read_address(wire)?) }

            fn known(&mut self, reference: RecordRef) -> Result<bool> {
                let tx = self.conn.transaction().map_err(db)?;
                self.build.contains(&tx, reference)
            }

            fn directory(&mut self, reference: RecordRef) -> Result<()> {
                if self.known(reference)? { return Ok(()); }
                let shared = RefCell::new(self);
                walk_directory(&json!(reference), &mut |wire| shared.borrow_mut().wire(wire), &mut |_, page, read| {
                    if !shared.borrow_mut().known(read_address(page)?)? { read_page(page, read)?; }
                    Ok(())
                })?;
                Ok(())
            }

            fn workflow(&mut self, hash: &str) -> Result<()> {
                read_workflow(hash, &mut |key| {
                    let hash = hash_hex::deserialize(serde::de::value::StrDeserializer::<serde::de::value::Error>::new(key))
                        .map_err(|_| invalid("activation workflow hash"))?;
                    let reference = {
                        let tx = self.conn.transaction().map_err(db)?;
                        records::lookup_stage_workflow(&tx, self.scope, self.migration.stage(), &hash, (self.clock)()?)?.0
                    };
                    Ok((json!(reference), self.read(&reference)?))
                })?;
                Ok(())
            }

            fn parts(&mut self, reference: RecordRef) -> Result<()> {
                let size = &self.migration.head()["summary"]["size"];
                let extents = [number(source::count(&size["width"])?)?,number(source::count(&size["height"])?)?,
                    number(source::count(&size["length"])?)?];
                read_project_named_parts(&reference, extents, &mut |address| self.read(address))?;
                Ok(())
            }

            fn step(&mut self, wire: &Value) -> Result<()> {
                let step = read_retained_history_step(wire, &mut |wire| self.wire(wire))?;
                if let Some(delta) = &step.metadata().workflow {
                    self.workflow(&hash_hex::encode(&delta.before))?;
                    self.workflow(&hash_hex::encode(&delta.after))?;
                }
                Ok(())
            }

            fn checkpoint(&mut self, reference: RecordRef) -> Result<()> {
                let checkpoint = read_history_checkpoint(&json!(reference), &mut |wire| self.wire(wire))?;
                self.directory(read_address(checkpoint.page_directory())?)?;
                self.workflow(&hash_hex::encode(&checkpoint.metadata().workflow))
            }

            fn attachment(&mut self) -> Result<()> {
                let head = self.migration.head();
                walk_project_attachment_after(head, &mut |wire| self.wire(wire), &mut NativeAttachmentCodecs)?;
                let Some(reference) = nullable(&head["refs"]["attachments"])? else { return Ok(()); };
                let Some(role) = recipe_index::recipe_role(reference, &mut |wire| self.wire(wire))? else { return Ok(()); };
                if !recipe_index::role_index_exists(self.conn, role)? {
                    let items = recipe_index::read_role_items(role, &mut |wire| self.wire(wire))?;
                    recipe_index::install_role_index(self.conn, role, items)?;
                }
                Ok(())
            }
        }

        fn new_scope(conn: &mut Connection, migration: &Activation, scope: &Scope, clock: &Clock<'_>) -> Result<ScopeBuild> {
            records::begin_scope_build(conn, scope, migration.stage(), migration.seal(), ScopeSeed::Empty, clock()?)
        }

        fn nullable(wire: &Value) -> Result<Option<RecordRef>> {
            if wire.is_null() { Ok(None) } else { read_address(wire).map(Some) }
        }

        pub(super) struct History {
            build: ScopeBuild,
            point: PrefixPoint,
        }

        impl History {
            pub(super) fn begin(conn: &mut Connection, migration: &Activation, scope: &Scope, clock: &Clock<'_>) -> Result<Self> {
                let mut build = new_scope(conn, migration, scope, clock)?;
                let head = migration.head();
                let base = read_address(&head["refs"]["base"])?;
                let base_metadata = read_address(&head["refs"]["baseMetadata"])?;
                let checkpoint = if head["latestVersion"] == 0 { nullable(&head["checkpoint"])? } else { None };
                let point = PrefixPoint {
                    base_id: migration.scope.expected.base_id.clone(),base,base_metadata,directory:base,
                    path: None,step: None,edit_id: None,checkpoint,history_bytes: 0,
                };
                let mut walk = Walk::new(conn,migration,scope,&mut build,clock);
                walk.directory(base)?;
                let metadata = parse_canonical_json(&walk.read(&base_metadata)?)?;
                if let Some(parts) = nullable(&metadata["parts"])? { walk.parts(parts)?; }
                if let Some(workflow) = nullable(&metadata["workflow"])? { walk.workflow(&hash_hex::encode(&workflow.hash))?; }
                if let Some(checkpoint) = checkpoint { walk.checkpoint(checkpoint)?; }
                walk.flush()?;
                records::add_prefix(conn,scope,migration.stage(),migration.seal(),&build,0,&point,clock()?)?;
                Ok(Self { build,point })
            }

            pub(super) fn append(&mut self, conn: &mut Connection, migration: &Activation, scope: &Scope,
                path: RecordRef, edge: &ProjectPathRecord, history_bytes: u64, clock: &Clock<'_>) -> Result<()> {
                let node = edge.node();
                let mut walk = Walk::new(conn,migration,scope,&mut self.build,clock);
                walk.read(&path)?;
                walk.step(&node.step)?;
                let directory = read_address(&node.root)?;
                walk.directory(directory)?;
                let checkpoint = node.checkpoint.as_ref().map(read_address).transpose()?;
                if let Some(checkpoint) = checkpoint { walk.checkpoint(checkpoint)?; }
                walk.flush()?;
                self.point.directory = directory;
                self.point.path = Some(path);
                self.point.step = Some(read_address(&node.step)?);
                self.point.edit_id = Some(node.node_id.clone());
                self.point.checkpoint = checkpoint.or(self.point.checkpoint);
                self.point.history_bytes = history_bytes;
                records::add_prefix(conn,scope,migration.stage(),migration.seal(),&self.build,node.position,&self.point,clock()?)
            }

            pub(super) fn bytes(&self) -> u64 { self.point.history_bytes }

            pub(super) fn finish(self, conn: &mut Connection, migration: &Activation, scope: &Scope,
                clock: &Clock<'_>) -> Result<LayoutProof> {
                let refs = &migration.head()["refs"];
                let mut builds = [None,None,None];
                for (index, key) in ["parts","workflow","attachments"].into_iter().enumerate() {
                    let Some(reference) = nullable(&refs[key])? else { continue };
                    let mut build = new_scope(conn,migration,scope,clock)?;
                    let mut walk = Walk::new(conn,migration,scope,&mut build,clock);
                    match key {
                        "parts" => walk.parts(reference)?,
                        "workflow" => walk.workflow(&hash_hex::encode(&reference.hash))?,
                        _ => walk.attachment()?,
                    }
                    walk.flush()?;
                    builds[index] = Some(build);
                }
                let tx = conn.transaction().map_err(db)?;
                let slots = builds.each_ref().map(|build| build.as_ref().map_or(EffectiveScope::Empty,EffectiveScope::Build));
                records::prepare_layout(&tx,scope,migration.stage(),migration.seal(),None,Some(&self.build),slots,clock()?)
            }
        }
    }
    mod overlays {
        use base64::{engine::general_purpose::STANDARD, Engine as _};

        use super::*;
        use crate::library::{
            project_store::sides::{self as side, FrozenSide, LegacyReceipts, MigrationSource, SideStage},
            project_store::sides::slots::{SideKey, SideStore},
            project_store::frames::{MembershipChange, ScopeSeed},
        };

        const CHUNK: usize = 64 * 1024;

        fn typed_key(row: &sides::SideRow) -> Option<SideKey> {
            let store = match row.store.as_str() {
                "agentReceipts" => SideStore::AgentReceipts,
                "workflowArchives" => SideStore::WorkflowArchives,
                "workflowReceipts" => SideStore::WorkflowReceipts,
                "workflowRuns" => SideStore::WorkflowRuns,
                _ => return None,
            };
            Some(SideKey { store, id: row.id.clone() })
        }

        fn frame(kind: u16, raw: &[u8], emit: &mut impl FnMut(&[u8]) -> Result<()>) -> Result<RecordRef> {
            let hash = Sha256::new().chain_update(b"VSREC1").chain_update(kind.to_le_bytes()).chain_update(raw).finalize().into();
            let raw_bytes = u32::try_from(raw.len()).map_err(|_| invalid("typed side frame length"))?;
            let address = RecordRef { record_type: kind, hash, raw_bytes };
            address.validate()?;
            let mut frame = vec![0; 56];
            frame[..2].copy_from_slice(&kind.to_le_bytes());
            frame[8..16].copy_from_slice(&u64::from(raw_bytes).to_le_bytes());
            frame[16..24].copy_from_slice(&u64::from(raw_bytes).to_le_bytes());
            frame[24..56].copy_from_slice(&hash);
            frame.extend_from_slice(raw);
            emit(&frame)?;
            Ok(address)
        }

        fn sharded(tag: &[u8; 8], bytes: &[u8], emit: &mut impl FnMut(&[u8]) -> Result<()>) -> Result<RecordRef> {
            let mut descriptor = tag.to_vec();
            descriptor.extend_from_slice(&u64::try_from(bytes.len()).map_err(|_| invalid("typed side length"))?.to_le_bytes());
            descriptor.extend_from_slice(&Sha256::digest(bytes));
            for chunk in bytes.chunks(CHUNK) { descriptor.extend_from_slice(&frame(8, chunk, emit)?.hash); }
            frame(10, &descriptor, emit)
        }

        fn normalized(mut value: Value, emit: &mut impl FnMut(&[u8]) -> Result<()>) -> Result<Value> {
            let Some(artifacts) = value["run"]["artifacts"].as_object_mut() else { return Ok(value) };
            let mut total = 0;
            for artifact in artifacts.values_mut() {
                let Some(changes) = artifact.get_mut("candidate").and_then(|candidate| candidate.get_mut("changes")) else { continue };
                for block in changes.as_array_mut().ok_or_else(|| invalid("typed side candidate changes"))? {
                    let Some(entity) = block.get_mut("entity") else { continue };
                    require(entity.as_object().is_some_and(|fields| fields.len() == 2) && entity["$type"] == "Uint8Array", "legacy entity encoding")?;
                    let encoded = source::text(&entity["base64"])?;
                    require(encoded.len() <= (1024 * 1024usize).div_ceil(3) * 4, "legacy entity base64 length")?;
                    let bytes = STANDARD.decode(encoded).map_err(|_| invalid("legacy entity base64"))?;
                    require(!bytes.is_empty() && bytes.len() <= 1024 * 1024, "legacy entity byte length")?;
                    total += u64::try_from(bytes.len()).map_err(|_| invalid("legacy entity counter"))?;
                    require(total <= crate::library::project_store::sides::slots::MAX_SIDE_ENTITY_BYTES, "typed side entity inventory")?;
                    *entity = json!(sharded(b"VSSBIN01", &bytes, emit)?);
                }
            }
            Ok(value)
        }

        fn envelope(project: &str, key: &SideKey, value: Value, emit: &mut impl FnMut(&[u8]) -> Result<()>) -> Result<RecordRef> {
            let value = normalized(value, emit)?;
            let raw = canonical_json(&json!({"kind":"project-side-migration","version":1,"projectId":project,
                "store":key.store.as_str(),"id":key.id,"value":value}))?;
            sharded(b"VSSJSN01", &raw, emit)
        }

        pub(in crate::library::project_store::migration) fn stage(conn: &mut Connection, scope: &Scope, source: &MigrationScope, lease: &Stage,
            clock: &impl Fn() -> Result<RecordTime>, cancel: &impl Fn() -> Result<()>) -> Result<()> {
            let binding = shadow::key(source);
            let mut after = (String::new(),String::new());
            loop {
                cancel()?;
                let Some(copy) = sides::retained(conn, &binding, (&after.0,&after.1))? else { return Ok(()) };
                after = (copy.row.store.clone(),copy.row.id.clone());
                let Some(key) = typed_key(&copy.row) else { continue };
                let mut packet = Vec::new();
                envelope(&source.project_id, &key, copy.body, &mut |frame| {
                    cancel()?;
                    if packet.len() + frame.len() + 4 > 4 * 1024 * 1024 && !packet.is_empty() {
                        records::stage_records(conn,scope,lease,&packet,clock()?)?;
                        packet.clear();
                    }
                    shadow::append_packet(&mut packet, frame)
                })?;
                if !packet.is_empty() { records::stage_records(conn,scope,lease,&packet,clock()?)?; }
            }
        }

        struct Snapshot<'a> {
            frozen: Frozen<'a>,
            name: String,
            observed: &'a source::Observation,
        }

        impl MigrationSource for Snapshot<'_> {
            fn snapshot(&self, tx: &Transaction<'_>, principal: &str, project: &str, stage: Option<&Stage>) -> Result<&str> {
                let migration = self.frozen.migration;
                require(principal == migration.principal && stage.is_none_or(|stage| stage == migration.stage()), "side migration owner")?;
                self.frozen.verify_frozen_source(tx, &Scope::new(project,principal)?, project)?;
                Ok(&self.name)
            }

            fn side(&self, tx: &Transaction<'_>, project: &str, snapshot: &str, key: &SideKey) -> Result<Option<FrozenSide>> {
                require(project == self.frozen.migration.project_id() && snapshot == self.name, "side migration scope")?;
                let Some(row) = sides::runtime_row(tx,self.observed,key.store.as_str(),&key.id)? else { return Ok(None) };
                let guard = self.observed.guard.as_ref().filter(|_| key.store == SideStore::WorkflowRuns);
                Ok(Some(FrozenSide {
                    value: normalized(row.body, &mut |_| Ok(()))?,
                    by_project_version: guard.map(|guard| (project.into(),guard.run_version)),
                    by_replay_guard: guard.map(|guard| (project.into(),guard.run_version,guard.run_id.clone(),guard.archived)),
                }))
            }
        }

        pub(super) fn shadow_name(capture: &Hash) -> String { format!("migration:{}", hash_hex::encode(capture)) }

        fn snapshot<'a>(backup: &'a schema::Backup, migration: &'a Activation, observed: &'a source::Observation,
            now: RecordTime) -> Snapshot<'a> {
            Snapshot { frozen: Frozen { backup,migration,now }, name: shadow_name(&migration.capture), observed }
        }

        fn side_stage(migration: &Activation, now: RecordTime) -> SideStage<'_> {
            SideStage { lease: migration.stage(), seal: migration.seal(), now }
        }

        fn typed_row(conn: &mut Connection, scope: &Scope,
            source: &Snapshot<'_>, key: &SideKey, root: RecordRef, clock: &impl Fn() -> Result<RecordTime>) -> Result<Hash> {
            let migration = source.frozen.migration;
            let project = migration.project_id();
            let (row, digest) = {
                let tx = conn.transaction().map_err(db)?;
                let expected = source.side(&tx,project,&source.name,key)?.ok_or_else(|| invalid("frozen typed side row missing"))?;
                let digest = Sha256::digest(canonical_json(&expected.value)?).into();
                let row = side::prepare_backfill(&tx,&MigrationSession { principal: &migration.principal, source: &source.frozen },source,project,key,root,side_stage(migration,clock()?))?;
                (row,digest)
            };
            let mut build = records::begin_scope_build(conn,scope,migration.stage(),migration.seal(),ScopeSeed::Empty,clock()?)?;
            for refs in row.members().chunks(PAGE_LIMIT) {
                let changes: Vec<_> = refs.iter().copied().map(MembershipChange::AddStaged).collect();
                records::edit_scope(conn,scope,migration.stage(),migration.seal(),&mut build,&changes,clock()?)?;
            }
            let tx = immediate(conn)?;
            side::backfill(&tx,&MigrationSession { principal: &migration.principal, source: &source.frozen },source,side_stage(migration,clock()?),&row,&build)?;
            tx.commit().map_err(db)?;
            Ok(digest)
        }

        fn reserve_receipt(tx: &Transaction<'_>, session: &MigrationSession<'_>, scope: &Scope, source: &Snapshot<'_>,
            ledger: &MigrationLedger, row: &sides::SideCopy, now: RecordTime) -> Result<()> {
            let migration = source.frozen.migration;
            let project = migration.project_id();
            let creation = row.row.store == "projectCreationReceipts";
            let claimed = if creation { &row.body["receipt"] } else { &row.body };
            let op_id = source::text(&claimed["opId"])?;
            let ordinary = sides::project_receipt(tx,project,op_id)?;
            require(ordinary == *claimed, "legacy receipt frozen linkage")?;
            let expected_ordinary_digest = Sha256::digest(canonical_json(&ordinary)?).into();
            let creation = creation.then(|| -> Result<_> { Ok((row.row.id.as_str(),&row.body,Sha256::digest(canonical_json(&row.body)?).into())) })
                .transpose()?;
            side::verify_legacy_receipts(tx,session,source,project,LegacyReceipts {
                op_id,ordinary:&ordinary,expected_ordinary_digest,creation,
            })?;
            ledger.reserve(tx,session,scope,migration,op_id,creation.map(|(id,_,_)| id),now)
        }

        struct Inventory { hash: Sha256, count: u64 }

        impl Inventory {
            fn new() -> Self { Self { hash: Sha256::new().chain_update(b"VSMIGRATION-TYPED-SIDES-1\n"),count: 0 } }

            fn add(&mut self, key: &SideKey, digest: Hash) -> Result<()> {
                self.hash.update(canonical_json(&json!([key.store.as_str(),key.id,hash_hex::encode(&digest)]))?);
                self.hash.update(b"\n");
                self.count += 1;
                number(self.count)?;
                Ok(())
            }

            fn seal(self) -> (Hash,u64) { (self.hash.finalize().into(),self.count) }
        }

        pub(super) struct Prepared { ledger: MigrationLedger, keys: u64 }

        pub(super) fn prepare(conn: &mut Connection, backup: &schema::Backup, access: &MigrationAccess<'_>, scope: &Scope,
             migration: &Activation, ledger: MigrationLedger, clock: &impl Fn() -> Result<RecordTime>,
            cancel: &impl Fn() -> Result<()>) -> Result<Prepared> {
            let project = migration.project_id();
            let observed = source::current(conn,backup,project,&migration.scope)?;
            let binding = shadow::key(&migration.scope);
            let mut after = (String::new(),String::new());
            let mut projected = Inventory::new();
            let mut keys = 0;
            loop {
                cancel()?;
                access.scope(MigrationAction::Switch)?;
                let Some(copy) = sides::retained(conn,&binding,(&after.0,&after.1))? else { break };
                after = (copy.row.store.clone(),copy.row.id.clone());
                let now = clock()?;
                let source = snapshot(backup,migration,&observed,now);
                if let Some(key) = typed_key(&copy.row) {
                    let root = envelope(project,&key,copy.body,&mut |_| Ok(()))?;
                    projected.add(&key, typed_row(conn,scope,&source,&key,root,clock)?)?;
                } else if matches!(copy.row.store.as_str(),"projectCommitReceipts"|"projectCreationReceipts") {
                    let tx = immediate(conn)?;
                    reserve_receipt(&tx,&MigrationSession { principal: &migration.principal, source: &source.frozen },scope,&source,&ledger,&copy,now)?;
                    tx.commit().map_err(db)?;
                    keys += 1;
                    number(keys)?;
                }
            }
            let mut retained = Inventory::new();
            let mut after = None;
            loop {
                cancel()?;
                let tx = conn.transaction().map_err(db)?;
                let source = snapshot(backup,migration,&observed,clock()?);
                let page = side::backfill_page(&tx,&MigrationSession { principal: &migration.principal, source: &source.frozen },&source,project,after.as_ref(),1)?;
                let Some((key,digest)) = page.into_iter().next() else { break };
                retained.add(&key,digest)?;
                after = Some(key);
            }
            require(projected.seal() == retained.seal(), "exact typed overlay inventory")?;
            Ok(Prepared { ledger,keys })
        }

        impl Prepared {
            pub(super) fn publish(&self, tx: &Transaction<'_>, backup: &schema::Backup,
                migration: &Activation, scope: &Scope, proof: &Proof, now: RecordTime) -> Result<()> {
                let project = migration.project_id();
                let observed = source::current(tx,backup,project,&migration.scope)?;
                let source = snapshot(backup,migration,&observed,now);
                let session = &MigrationSession { principal: &migration.principal, source: &source.frozen };
                    let guard = side::finalize_backfill(tx,session,&source,project)?.map(|run| RunGuard {
                        run_id: run.run_id,run_version: run.run_version,archived: run.archived,
                    });
                    require(guard == proof.guard, "typed overlay guard")?;
                    self.ledger.publish(tx,session,scope,migration,self.keys,now)
            }
        }
    }

    pub(super) use overlays::stage as stage_overlays;

    pub(super) fn install(tx: &Transaction<'_>) -> Result<()> {
        crate::library::project_store::schema::install(tx)?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS migration_v2_activation(
                project_id TEXT PRIMARY KEY, principal TEXT NOT NULL, binding TEXT NOT NULL,
                capture BLOB NOT NULL CHECK(length(capture)=32), stage TEXT NOT NULL, seal TEXT NOT NULL,
                state INTEGER NOT NULL CHECK(state BETWEEN 0 AND 2), measurement_id TEXT
             ) STRICT, WITHOUT ROWID;",
        ).map_err(db)
    }

    /// Private native admission binding shared by the index owners. The fixed
    /// control anchor binds the proof, exact stage, database and source checkpoint.
    pub(in crate::library) struct Activation {
        database: Hash,
        capture: Hash,
        anchor: RecordRef,
        scope: MigrationScope,
        head: Value,
        principal: String,
        stage: Stage,
        seal: Seal,
    }

    pub(in crate::library) struct FrozenCatalogBinding<'a> {
        pub project: &'a str,
        pub stage_id: &'a str,
        pub capture: Hash,
        pub anchor: RecordRef,
        pub base_id: &'a str,
        pub root: RecordRef,
        pub metadata: RecordRef,
        pub latest: u64,
        pub tip: Option<RecordRef>,
        pub cursor: u64,
        pub cursor_node: Option<RecordRef>,
        pub generation: u64,
    }

    /// The immutable receipt scope can address retained migration indexes after
    /// the original project has changed or its physical records were collected.
    pub(in crate::library) struct FrozenReceipt {
        scope: MigrationScope,
        source_key: String,
        backup_hash: Vec<u8>,
        database: Hash,
        capture: Hash,
        stage: String,
        seal: String,
        title: String,
        latest: u64,
    }

    impl FrozenReceipt {
        pub(in crate::library) fn read(tx: &Transaction<'_>, owner: FrozenCatalogBinding<'_>) -> Result<Self> {
            let (proof, binding, principal, stage_json, seal_json, source_key, backup_hash):
                (String, String, String, String, String, String, Vec<u8>) = tx.query_row(
                "SELECT r.proof, r.binding, a.principal, a.stage, a.seal, f.source_key, f.backup_hash
                 FROM migration_v2_receipts r JOIN migration_v2_fence f ON f.id=1 AND f.source_key=r.source_key
                 JOIN migration_v2_activation a ON a.project_id=r.project_id AND a.binding=r.binding
                 WHERE r.project_id=?1 AND a.capture=?2 AND a.state=1",
                params![owner.project,owner.capture.as_slice()],
                |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?)),
            ).optional().map_err(db)?.ok_or_else(|| invalid("missing frozen catalog receipt"))?;
            let proof: Proof = decode(&proof)?;
            crate::library::project_store::canonical::validate_head(&proof.head)?;
            let stage: Stage = decode(&stage_json)?;
            let seal: Seal = decode(&seal_json)?;
            let head = &proof.head;
            let refs = &head["refs"];
            let expected = &proof.scope.expected;
            require(proof.version == 1 && proof.digest()? == proof.digest && binding == shadow::key(&proof.scope)
                && proof.scope.project_id == owner.project && head["id"] == owner.project
                && expected.base_id == owner.base_id && head["baseId"] == owner.base_id && head["lineage"] == owner.base_id
                && head["generation"] == owner.generation && expected.generation == owner.generation
                && head["latestVersion"] == owner.latest && head["cursor"] == owner.cursor && expected.cursor == owner.cursor
                && head["latestEditId"] == json!(expected.latest_edit_id) && head["headEditId"] == json!(expected.head_edit_id)
                && head["revision"] == expected.revision && head["blockRevision"] == expected.block_revision
                && refs["base"] == json!(owner.root) && refs["baseMetadata"] == json!(owner.metadata)
                && refs["tip"] == json!(owner.tip) && refs["cursorNode"] == json!(owner.cursor_node)
                && stage.project_id == owner.project && stage.stage_id == owner.stage_id && seal.stage_id == owner.stage_id,
                "frozen catalog receipt binding")?;
            let (_, packet) = shadow::control_frame("VSMIGRATION-NATIVE-ADMISSION-1", &json!(stage.stage_id))?;
            let anchor = records::verify_frame(&packet[4..], None)?.0;
            let database = records::project_database_id(tx)?;
            require(anchor == owner.anchor && anchor.hash == seal.delta && owner.capture ==
                digest("VSMIGRATE-ACTIVATION-1", &json!([hash_hex::encode(&database),proof,principal,stage,seal,anchor]))?,
                "frozen catalog activation capture")?;
            let title = head["summary"]["title"].as_str().ok_or_else(|| invalid("frozen display title"))?.to_owned();
            Ok(Self { scope: proof.scope, source_key, backup_hash, database, capture: owner.capture,
                stage: stage_json, seal: seal_json, title, latest: owner.latest })
        }

        pub(in crate::library) fn recheck(&self, tx: &Transaction<'_>) -> Result<()> {
            let matches: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM migration_v2_fence f JOIN migration_v2_receipts r ON r.source_key=f.source_key
                 JOIN migration_v2_activation a ON a.project_id=r.project_id AND a.binding=r.binding
                 WHERE f.id=1 AND f.source_key=?1 AND f.backup_hash=?2 AND r.project_id=?3 AND r.binding=?4
                 AND a.capture=?5 AND a.state=1 AND a.stage=?6 AND a.seal=?7)",
                params![self.source_key,self.backup_hash,self.scope.project_id,shadow::key(&self.scope),
                    self.capture.as_slice(),self.stage,self.seal], |r| r.get(0),
            ).map_err(db)?;
            require(matches && records::project_database_id(tx)? == self.database, "frozen receipt changed")
        }

        pub(in crate::library) fn initial_title(&self, tx: &Transaction<'_>, cancel: &impl Fn() -> Result<()>,
            matches: impl Fn(&str) -> Result<bool>) -> Result<String> {
            if matches(&self.title)? { return Ok(self.title.clone()); }
            let mut position = self.latest;
            let expected = &self.scope.expected;
            let mut id = expected.latest_edit_id.clone();
            let mut child_hash = None;
            let mut earliest = None;
            let binding = shadow::key(&self.scope);
            let mut links = tx.prepare("SELECT position,node_id,body FROM migration_v2_links
                WHERE binding=?1 AND position BETWEEN ?2 AND ?3 ORDER BY position DESC").map_err(db)?;
            while position > 0 {
                cancel()?;
                let first = position.saturating_sub(PAGE_LIMIT as u64 - 1).max(1);
                let mut rows = links.query(params![binding,number(first)?,number(position)?]).map_err(db)?;
                while let Some(row) = rows.next().map_err(db)? {
                    let slot: i64 = row.get(0).map_err(db)?;
                    let node: String = row.get(1).map_err(db)?;
                    let body: String = row.get(2).map_err(db)?;
                    let link: LegacyLink = decode(&body)?;
                    require(slot == number(position)? && link.position == position && link.node_id == node
                        && Some(&link.node_id) == id.as_ref() && link.child_hash == child_hash
                        && (position == expected.cursor) == (id == expected.head_edit_id), "frozen title link chain")?;
                    let edge = source::edit_edge(tx, expected, &link.node_id)?;
                    require(source::count(&edge["position"])? == position
                        && edge["parent"].as_str() == link.parent.as_deref(), "frozen title edge")?;
                    if !edge["meta"]["title"].is_null() {
                        earliest = Some(edge["meta"]["title"]["before"].as_str()
                            .ok_or_else(|| invalid("frozen title before"))?.to_owned());
                    }
                    child_hash = Some(source::link_hash(&self.scope, &link)?);
                    id = link.parent;
                    position -= 1;
                }
                require(position == first - 1, "missing frozen title link")?;
            }
            require(id.is_none(), "frozen title chain base")?;
            let title = earliest.ok_or_else(|| invalid("missing frozen initial title"))?;
            require(matches(&title)?, "frozen base metadata differs beyond title")?;
            Ok(title)
        }

        pub(in crate::library) fn path_at(&self, tx: &Transaction<'_>, position: u64) -> Result<Node> {
            require((1..=self.latest).contains(&position), "frozen path position")?;
            let path = shadow::node_at(tx, &self.scope, position)?.ok_or_else(|| invalid("frozen path index"))?;
            let link = source::link_at(tx, &self.scope, position)?.ok_or_else(|| invalid("frozen path link"))?;
            require(path.id == link.node_id, "frozen path link identity")?;
            Ok(path)
        }
    }

    impl Activation {
        pub(in crate::library) fn project_id(&self) -> &str { &self.scope.project_id }
        pub(in crate::library) fn head(&self) -> &Value { &self.head }
        pub(in crate::library) fn anchor(&self) -> RecordRef { self.anchor }
        pub(in crate::library) fn capture(&self) -> Hash { self.capture }
        pub(in crate::library) fn stage(&self) -> &Stage { &self.stage }
        pub(in crate::library) fn seal(&self) -> &Seal { &self.seal }

        pub(in crate::library) fn check(&self, tx: &Transaction<'_>, scope: &Scope, now: RecordTime) -> Result<()> {
            require(records::project_database_id(tx)? == self.database && !source::switched(tx, self.project_id())?,
                "activation database and route")?;
            let pending: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM migration_v2_activation
                 WHERE project_id=?1 AND principal=?2 AND binding=?3 AND capture=?4 AND state=0 AND stage=?5 AND seal=?6)",
                params![self.project_id(),self.principal,shadow::key(&self.scope),self.capture.as_slice(),
                    encode(&self.stage)?,encode(&self.seal)?], |r| r.get(0)).map_err(db)?;
            require(pending, "activation owner")?;
            records::check_seal(tx, scope, &self.stage, &self.seal, now)
        }

        pub(in crate::library) fn read(&self, tx: &Transaction<'_>, scope: &Scope, reference: &RecordRef,
            now: RecordTime) -> Result<Vec<u8>> {
            records::read_stage_record(tx, scope, &self.stage, reference, now)
        }

        fn owner<'a>(&'a self, scope: &'a Scope) -> MeasurementOwner<'a> {
            MeasurementOwner::Stage(MeasurementStage { scope, lease: &self.stage, seal: &self.seal })
        }
    }

    pub(super) struct IndexedActivation {
        binding: Activation,
        layout: LayoutProof,
        catalog: MigrationCatalog,
        measurements: MeasurementBuild,
        overlays: overlays::Prepared,
    }

    struct Frozen<'a> {
        backup: &'a schema::Backup,
        migration: &'a Activation,
        now: RecordTime,
    }

    impl NativeFrozenSource for Frozen<'_> {
        fn verify_frozen_source(&self, tx: &Transaction<'_>, scope: &Scope, project: &str) -> Result<()> {
            require(project == self.migration.project_id(), "frozen source project")?;
            self.backup.recheck(tx)?;
            self.migration.check(tx, scope, self.now)
        }
    }

    struct Abandoned<'a> {
        backup: &'a schema::Backup,
        access: &'a MigrationAccess<'a>,
        capture: Hash,
        snapshot: String,
    }

    impl NativeFrozenSource for Abandoned<'_> {
        fn verify_frozen_source(&self, tx: &Transaction<'_>, _scope: &Scope, project: &str) -> Result<()> {
            require(project == self.access.project_id && !source::switched(tx,project)?, "abandoned activation route")?;
            self.backup.recheck(tx)?;
            self.access.scope(MigrationAction::Switch)?;
            let abandoned: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM migration_v2_activation WHERE project_id=?1 AND principal=?2 AND capture=?3 AND state=2)",
                params![project,self.access.principal,self.capture.as_slice()], |r| r.get(0)).map_err(db)?;
            require(abandoned, "abandoned activation owner")
        }
    }

    impl MigrationSource for Abandoned<'_> {
        fn snapshot(&self, _: &Transaction<'_>, _: &str, _: &str, _: Option<&Stage>) -> Result<&str> {
            Err(invalid("abandoned activation has no live snapshot"))
        }

        fn side(&self, _: &Transaction<'_>, _: &str, _: &str, _: &SideKey) -> Result<Option<FrozenSide>> {
            Err(invalid("abandoned activation has no live side source"))
        }

        fn abandoned(&self, tx: &Transaction<'_>, principal: &str, project: &str, snapshot: &str) -> Result<()> {
            require(principal == self.access.principal && snapshot == self.snapshot, "abandoned side scope")?;
            self.verify_frozen_source(tx,&Scope::new(project,principal)?,project)
        }
    }

    impl MigrationLibrary {
        /// One bounded restart/reclamation step. An unexpired owner is fenced
        /// from takeover, even if a second caller can read the same frozen source.
        pub(in crate::library) fn retire_activation_step(&mut self, access: &MigrationAccess<'_>, now: RecordTime) -> Result<bool> {
            let scope = access.scope(MigrationAction::Switch)?;
            let tx = immediate(&mut self.conn)?;
            self.backup.recheck(&tx)?;
            type Pending = (String,Vec<u8>,String,String,i64,Option<String>);
            let pending: Option<Pending> = tx.query_row(
                "SELECT principal,capture,stage,seal,state,measurement_id FROM migration_v2_activation WHERE project_id=?1",
                [access.project_id], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?))).optional().map_err(db)?;
            let Some((principal,capture,stage,seal,state,measurement)) = pending else { return Ok(false) };
            if state == 1 { return Ok(false); }
            require(principal == access.principal && !source::switched(&tx,access.project_id)?, "retirement scope")?;
            let stage: Stage = decode(&stage)?;
            let seal: Seal = decode(&seal)?;
            require(stage.project_id == access.project_id && stage.stage_id == seal.stage_id, "retirement stage")?;
            let live = records::check_seal(&tx,&scope,&stage,&seal,now).is_ok();
            require(state == 2 || state == 0 && !live, "another migration activation owns a live stage")?;
            if live { records::defer_stage_retirement(&tx,&scope,&stage,&seal,now)?; }
            let capture: Hash = capture.try_into().map_err(|_| invalid("retirement capture"))?;
            tx.execute("UPDATE migration_v2_activation SET state=2 WHERE project_id=?1 AND capture=?2",
                params![access.project_id,&capture[..]]).map_err(db)?;
            let retired = Abandoned { backup: &self.backup, access, capture, snapshot: overlays::shadow_name(&capture) };
            let more = (|| -> Result<bool> {
                let session = &MigrationSession { principal: access.principal, source: &retired };
                if discard_backfill_page(&tx,session,&retired,access.project_id,&retired.snapshot,1)? > 0 { return Ok(true); }
                if retire_migration_reservations(&tx,session,access.project_id,&stage.stage_id,64)? { return Ok(true); }
                if retire_migration_catalog(&tx,access.project_id,&stage.stage_id,64)? { return Ok(true); }
                if let Some(id) = &measurement {
                    if measurements::retire_migration_measurements(&tx,id,&stage.stage_id,64)? { return Ok(true); }
                }
                tx.execute("DELETE FROM migration_v2_activation WHERE project_id=?1 AND capture=?2 AND state=2",
                    params![access.project_id,capture.as_slice()]).map_err(db)?;
                Ok(false)
            })()?;
            tx.commit().map_err(db)?;
            Ok(more)
        }

        pub(super) fn prepare_activation(&mut self, access: &MigrationAccess<'_>, scope: &Scope, proof: &Proof,
            observed: &MigrationCheckpoint, stage: Stage, seal: Seal, anchor: RecordRef, inventory: &Connection,
            frozen: &FrozenOwners,
            clock: &impl Fn() -> Result<RecordTime>, cancel: &impl Fn() -> Result<()>) -> Result<IndexedActivation> {
            let binding = {
                let tx = immediate(&mut self.conn)?;
                source::current(&tx, &self.backup, access.project_id, &proof.scope)?;
                require(shadow::stored(&tx, scope, &proof.scope)?.as_ref() == Some(observed), "activation checkpoint")?;
                records::check_seal(&tx, scope, &stage, &seal, clock()?)?;
                let control = canonical_json(&json!(["VSMIGRATION-NATIVE-ADMISSION-1",stage.stage_id]))?;
                require(anchor.hash == seal.delta && records::read_stage_record(&tx,scope,&stage,&anchor,clock()?)? == control,
                    "admission control bytes")?;
                let database = records::project_database_id(&tx)?;
                let capture = digest("VSMIGRATE-ACTIVATION-1", &json!([
                    hash_hex::encode(&database),proof,access.principal,stage,seal,anchor,
                ]))?;
                tx.execute("INSERT INTO migration_v2_activation VALUES(?1,?2,?3,?4,?5,?6,0,NULL)",
                    params![access.project_id,access.principal,shadow::key(&proof.scope),capture.as_slice(),encode(&stage)?,encode(&seal)?])
                    .map_err(db)?;
                tx.commit().map_err(db)?;
                Activation { database, capture, anchor, scope: proof.scope.clone(), head: proof.head.clone(),
                    principal: access.principal.into(), stage, seal }
            };
            let result = self.build_activation(access, scope, &binding, inventory, frozen, clock, cancel);
            match result {
                Ok((layout,catalog,measurements,overlays)) => Ok(IndexedActivation { binding,layout,catalog,measurements,overlays }),
                Err(error) => {
                    let tx = immediate(&mut self.conn)?;
                    tx.execute("UPDATE migration_v2_activation SET state=2 WHERE project_id=?1 AND capture=?2 AND state=0",
                        params![access.project_id,binding.capture.as_slice()]).map_err(db)?;
                    tx.commit().map_err(db)?;
                    Err(error)
                }
            }
        }

        fn build_activation(&mut self, access: &MigrationAccess<'_>, scope: &Scope,
            binding: &Activation, inventory: &Connection, frozen: &FrozenOwners,
            clock: &impl Fn() -> Result<RecordTime>, cancel: &impl Fn() -> Result<()>)
            -> Result<(LayoutProof, MigrationCatalog, MeasurementBuild, overlays::Prepared)> {
            let conn = &mut self.conn;
            let head = binding.head();
            let owner = binding.owner(scope);
            let (measurement, mut prefix, mut catalog, ledger) = {
                let tx = immediate(conn)?;
                let now = clock()?;
                binding.check(&tx, scope, now)?;
                let measurement = measurements::begin(&tx, owner, now)?;
                let prefix = PrefixBackfill::start(&tx, &measurement, owner, None, head, now)?;
                let catalog = MigrationCatalog::begin(&tx, binding, scope, frozen, now)?;
                let frozen = Frozen { backup: &self.backup, migration: binding, now };
                let ledger = MigrationLedger::begin(&tx, &MigrationSession { principal: access.principal, source: &frozen }, scope, binding, now)?;
                tx.execute("UPDATE migration_v2_activation SET measurement_id=?2 WHERE project_id=?1",
                    params![access.project_id,measurement.id()]).map_err(db)?;
                tx.commit().map_err(db)?;
                (measurement,prefix,catalog,ledger)
            };
            let mut membership = membership::History::begin(conn, binding, scope, clock)?;
            if let Some(base) = activation_prefix(inventory,0)? {
                require(base.position == 0 && base.edit_id.is_none() && base.marker.is_none() && base.path.is_none()
                    && base.step.is_none() && base.checkpoint.is_none() && base.step_bytes == 0 && base.history_bytes == 0
                    && base.root == read_address(&head["refs"]["base"])?, "verified activation base")?;
            }
            for position in 1..=source::count(&head["latestVersion"])? {
                cancel()?;
                access.scope(MigrationAction::Switch)?;
                let evidence = activation_prefix(inventory,position)?.ok_or_else(|| invalid("missing activation prefix"))?;
                let (path, edge) = {
                    let tx = immediate(conn)?;
                    let now = clock()?;
                    let path = shadow::node_at(&tx, &binding.scope, position)?.ok_or_else(|| invalid("activation edge"))?.path;
                    let raw = binding.read(&tx, scope, &path, now)?;
                    let edge = decode_project_path_node(&json!(path), &raw)?;
                    let step = read_retained_history_step(&edge.node().step,
                        &mut |wire| binding.read(&tx, scope, &read_address(wire)?, now))?;
                    let node = edge.node();
                    let marker = step.metadata().entry.as_ref().and_then(|entry| entry.marker.as_deref());
                    require(evidence.position == node.position && evidence.edit_id.as_deref() == Some(node.node_id.as_str())
                        && evidence.marker.as_deref() == marker && evidence.path == Some(path) && evidence.root == read_address(&node.root)?
                        && evidence.step == Some(read_address(&node.step)?)
                        && evidence.checkpoint == node.checkpoint.as_ref().map(read_address).transpose()?
                        && membership.bytes().checked_add(evidence.step_bytes) == Some(evidence.history_bytes),
                        "independent activation prefix binding")?;
                    prefix = measurements::backfill_prefix(&tx, &prefix, &edge, evidence.step_bytes)?;
                    catalog.append(&tx, binding, scope, &[path], frozen, now)?;
                    tx.commit().map_err(db)?;
                    (path,edge)
                };
                membership.append(conn, binding, scope, path, &edge, evidence.history_bytes, clock)?;
            }
            let counts = measurements::stream_cursor(conn, &measurement, owner, None, head, || { cancel()?; clock() })?;
            if let Some(selected) = activation_prefix(inventory,source::count(&head["cursor"])?)? {
                require(selected.pages == counts.pages as u64 && selected.live_blocks == counts.live_blocks as u64
                    && selected.entity_bytes == counts.entity_bytes as u64 && json!(selected.root) == head["refs"]["current"],
                    "independent activation cursor counters")?;
            }
            let ready = {
                let tx = immediate(conn)?;
                let now = clock()?;
                let ready = measurements::finish_migration(&tx, scope, binding, &prefix, membership.bytes(), now)?;
                catalog.finish(&tx, binding, scope, now)?;
                measurements::trim_frontier(&tx, &measurement, owner, 64, now)?;
                tx.commit().map_err(db)?;
                ready
            };
            let layout = membership.finish(conn, binding, scope, clock)?;
            let overlays = overlays::prepare(conn, &self.backup, access, scope, binding, ledger, clock, cancel)?;
            Ok((layout,catalog,ready,overlays))
        }
    }

    impl IndexedActivation {
        pub(super) fn publish(&self, tx: &Transaction<'_>, backup: &schema::Backup, access: &MigrationAccess<'_>,
            scope: &Scope, proof: &Proof, now: RecordTime) -> Result<()> {
            let binding = &self.binding;
            binding.check(tx, scope, now)?;
            require(binding.head == proof.head && binding.scope == proof.scope && binding.principal == access.principal,
                "publication proof binding")?;
            self.catalog.publish(tx, binding, scope, now)?;
            measurements::activate(tx, binding.owner(scope), &self.measurements, now)?;
            self.overlays.publish(tx, backup, binding, scope, proof, now)?;
            tx.execute("INSERT INTO migration_v2_receipts VALUES(?1,?2,?3,?4)",
                params![access.project_id,backup.source_key,shadow::key(&proof.scope),encode(proof)?]).map_err(db)?;
            records::Txn::sealed(tx, scope, &binding.stage, &binding.seal, None, now)?
                .publish_indexed_head(scope, None, &self.layout, &encode(&proof.head)?)?;
            records::defer_stage_retirement(tx, scope, &binding.stage, &binding.seal, now)?;
            tx.execute("UPDATE migration_v2_activation SET state=1 WHERE project_id=?1 AND capture=?2 AND state=0",
                params![access.project_id,binding.capture.as_slice()]).map_err(db)?;
            Ok(())
        }
    }
}

pub(in crate::library) mod ledger {
    //! Migration reservations for v2 operation and creation identities.

    use rusqlite::{params, OptionalExtension, Transaction};

    use crate::library::project_store::migration::Activation;
    use crate::library::project_store::frames::{RecordTime, Scope};
    use crate::library::project_store::session::atomic;
    use crate::library::{database_error as db, MAX_GENERATION};

    const DENIED: &str = "Project migration ledger authorization denied";
    const INVALID: &str = "Invalid project migration ledger evidence";
    const STALE: &str = "Project migration ledger attempt is no longer current";

    fn legacy_id(id: &str) -> bool { (1..=512).contains(&id.len()) }

    fn valid_creation_id(id: &str) -> bool {
        (1..=128).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
    }

    /// The migration owner verifies an exclusive, frozen v2 source and its
    /// isolated destination in the caller's IMMEDIATE migration transaction.
    pub(in crate::library) trait NativeFrozenSource {
        fn verify_frozen_source(&self, tx: &Transaction<'_>, scope: &Scope, project_id: &str) -> Result<(), String>;
    }

    /// The migrating principal and its verified frozen v2 source.
    #[derive(Clone, Copy)]
    pub(in crate::library) struct MigrationSession<'a> {
        pub(in crate::library) principal: &'a str,
        pub(in crate::library) source: &'a dyn NativeFrozenSource,
    }

    impl MigrationSession<'_> {
        pub(in crate::library) fn check(&self, tx: &Transaction<'_>, project_id: &str) -> Result<(), String> {
            self.source.verify_frozen_source(tx, &Scope::new(project_id, self.principal)?, project_id)
        }
    }

    pub(in crate::library) fn install(tx: &Transaction<'_>) -> Result<(), String> {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS project_migration_ledger_v3 (
                stage_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, principal TEXT NOT NULL,
                capture BLOB NOT NULL CHECK(length(capture)=32), state INTEGER NOT NULL CHECK(state IN (0,1,2)),
                entry_count INTEGER NOT NULL DEFAULT 0
             ) STRICT, WITHOUT ROWID;
             CREATE UNIQUE INDEX IF NOT EXISTS project_active_migration_ledger_v3
                ON project_migration_ledger_v3(project_id) WHERE state<>2;
             CREATE TABLE IF NOT EXISTS project_migration_operation_keys_v3 (
                project_id TEXT NOT NULL, op_id TEXT NOT NULL, stage_id TEXT NOT NULL REFERENCES project_migration_ledger_v3,
                PRIMARY KEY(project_id,op_id)
             ) STRICT, WITHOUT ROWID;
             CREATE INDEX IF NOT EXISTS project_migration_operations_by_owner_v3
                ON project_migration_operation_keys_v3(stage_id,project_id,op_id);
             CREATE TABLE IF NOT EXISTS project_migration_creation_keys_v3 (
                creation_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, op_id TEXT NOT NULL,
                stage_id TEXT NOT NULL REFERENCES project_migration_ledger_v3,
                FOREIGN KEY(project_id,op_id) REFERENCES project_migration_operation_keys_v3
             ) STRICT, WITHOUT ROWID;
             CREATE INDEX IF NOT EXISTS project_migration_creations_by_owner_v3
                ON project_migration_creation_keys_v3(stage_id,creation_id);
             CREATE TRIGGER IF NOT EXISTS project_migration_ledger_binding_v3
                BEFORE UPDATE OF stage_id,project_id,principal,capture ON project_migration_ledger_v3
                BEGIN SELECT RAISE(ABORT,'immutable project migration ledger binding'); END;
             CREATE TRIGGER IF NOT EXISTS project_migration_ledger_terminal_v3
                BEFORE UPDATE ON project_migration_ledger_v3 WHEN OLD.state<>0
                BEGIN SELECT RAISE(ABORT,'terminal project migration ledger'); END;
             CREATE TRIGGER IF NOT EXISTS project_migration_ledger_keep_v3
                BEFORE DELETE ON project_migration_ledger_v3 WHEN OLD.state<>2
                BEGIN SELECT RAISE(ABORT,'retain project migration ledger'); END;
             CREATE TRIGGER IF NOT EXISTS project_migration_creation_owner_v3
                BEFORE INSERT ON project_migration_creation_keys_v3 WHEN NOT EXISTS (
                    SELECT 1 FROM project_migration_operation_keys_v3
                    WHERE project_id=NEW.project_id AND op_id=NEW.op_id AND stage_id=NEW.stage_id)
                BEGIN SELECT RAISE(ABORT,'foreign project migration operation'); END;",
        ).map_err(db)?;
        for table in ["project_migration_operation_keys_v3", "project_migration_creation_keys_v3"] {
            tx.execute_batch(&format!(
                "CREATE TRIGGER IF NOT EXISTS {table}_owner BEFORE INSERT ON {table}
                 WHEN NOT EXISTS (SELECT 1 FROM project_migration_ledger_v3 WHERE stage_id=NEW.stage_id
                    AND project_id=NEW.project_id AND state=0)
                 BEGIN SELECT RAISE(ABORT,'invalid project migration key owner'); END;
                 CREATE TRIGGER IF NOT EXISTS {table}_immutable BEFORE UPDATE ON {table}
                 BEGIN SELECT RAISE(ABORT,'immutable project migration key'); END;
                 CREATE TRIGGER IF NOT EXISTS {table}_keep BEFORE DELETE ON {table}
                 WHEN (SELECT state FROM project_migration_ledger_v3 WHERE stage_id=OLD.stage_id) IS NOT 2
                 BEGIN SELECT RAISE(ABORT,'retain project migration key'); END;"
            )).map_err(db)?;
        }
        // The native writer lock orders the inverse checks in reserve() and the
        // existing operation paths. A pending key can block a conflicting writer
        // without becoming readable as a quarantined identity.
        for table in ["project_record_operations_v3", "project_record_legacy_operations_v3"] {
            tx.execute_batch(&format!(
                "CREATE TRIGGER IF NOT EXISTS {table}_migration_key_v3 BEFORE INSERT ON {table}
                 WHEN EXISTS(SELECT 1 FROM project_migration_operation_keys_v3
                             WHERE project_id=NEW.project_id AND op_id=NEW.op_id)
                 BEGIN SELECT RAISE(ABORT,'reserved project migration operation'); END;"
            )).map_err(db)?;
        }
        tx.execute_batch(
            "CREATE TRIGGER IF NOT EXISTS project_record_creation_keys_migration_v3
                BEFORE INSERT ON project_record_creation_keys_v3
                WHEN EXISTS(SELECT 1 FROM project_migration_creation_keys_v3 WHERE creation_id=NEW.creation_id)
                BEGIN SELECT RAISE(ABORT,'reserved project migration creation identity'); END;",
        ).map_err(db)
    }

    pub(in crate::library) struct MigrationLedger {
        stage_id: String,
    }

    impl MigrationLedger {
        pub(in crate::library) fn begin(tx: &Transaction<'_>, session: &MigrationSession<'_>, scope: &Scope,
            migration: &Activation, now: RecordTime) -> Result<Self, String> {
            let project = migration.project_id();
            session.check(tx, project)?;
            migration.check(tx, scope, now)?;
            let stage_id = migration.stage().stage_id.clone();
            tx.execute("INSERT INTO project_migration_ledger_v3(stage_id,project_id,principal,capture,state)
                VALUES(?1,?2,?3,?4,0)", params![stage_id,project,session.principal,migration.capture().as_slice()]).map_err(db)?;
            Ok(Self { stage_id })
        }

        fn check(&self, tx: &Transaction<'_>, session: &MigrationSession<'_>, scope: &Scope, migration: &Activation,
            now: RecordTime) -> Result<i64, String> {
            let project = migration.project_id();
            session.check(tx, project)?;
            migration.check(tx, scope, now)?;
            if self.stage_id != migration.stage().stage_id { return Err(DENIED.into()); }
            tx.query_row("SELECT entry_count FROM project_migration_ledger_v3
                WHERE stage_id=?1 AND project_id=?2 AND principal=?3 AND capture=?4 AND state=0",
                params![self.stage_id,project,session.principal,migration.capture().as_slice()], |r| r.get(0))
                .optional().map_err(db)?.ok_or_else(|| STALE.into())
        }

        /// Call after verifying the actual ordinary row, and any attached creation
        /// row, against the immutable frozen source inventory in this transaction.
        /// Submit ordinary keys first, then creation keys, each exactly once.
        pub(in crate::library) fn reserve(&self, tx: &Transaction<'_>, session: &MigrationSession<'_>, scope: &Scope,
            migration: &Activation, op_id: &str, creation_id: Option<&str>, now: RecordTime) -> Result<(), String> {
            let count = self.check(tx, session, scope, migration, now)?;
            let project = migration.project_id();
            if !legacy_id(project) || !legacy_id(op_id) || creation_id.is_some_and(|id| !valid_creation_id(id)) {
                return Err(DENIED.into());
            }
            atomic(tx, || {
                if let Some(creation_id) = creation_id {
                    let inserted = tx.execute(
                        "INSERT INTO project_migration_creation_keys_v3
                         SELECT ?1,project_id,op_id,stage_id FROM project_migration_operation_keys_v3
                         WHERE project_id=?2 AND op_id=?3 AND stage_id=?4 AND NOT EXISTS
                            (SELECT 1 FROM project_record_creation_keys_v3 WHERE creation_id=?1)",
                        params![creation_id,project,op_id,self.stage_id]).map_err(db)?;
                    if inserted != 1 { return Err(STALE.into()); }
                } else {
                    let inserted = tx.execute(
                        "INSERT INTO project_migration_operation_keys_v3 SELECT ?1,?2,?3
                         WHERE NOT EXISTS(SELECT 1 FROM project_record_operations_v3 WHERE project_id=?1 AND op_id=?2)
                         AND NOT EXISTS(SELECT 1 FROM project_record_legacy_operations_v3 WHERE project_id=?1 AND op_id=?2)",
                        params![project,op_id,self.stage_id]).map_err(db)?;
                    if inserted != 1 { return Err(STALE.into()); }
                }
                let next = count.checked_add(1).ok_or(INVALID)?;
                if u64::try_from(next).map_or(true, |n| n > MAX_GENERATION) { return Err(INVALID.into()); }
                tx.execute("UPDATE project_migration_ledger_v3 SET entry_count=?2 WHERE stage_id=?1",
                    params![self.stage_id,next]).map_err(db)?;
                Ok(())
            })
        }

        pub(in crate::library) fn publish(&self, tx: &Transaction<'_>, session: &MigrationSession<'_>, scope: &Scope,
            migration: &Activation, count: u64, now: RecordTime) -> Result<(), String> {
            if u64::try_from(self.check(tx, session, scope, migration, now)?).ok() != Some(count) { return Err(INVALID.into()); }
            tx.execute("UPDATE project_migration_ledger_v3 SET state=1 WHERE stage_id=?1", [&self.stage_id]).map_err(db)?;
            Ok(())
        }
    }

    /// Called under the native frozen-source fence after the driver has proved
    /// that this stage cannot activate. Deletes at most limit provisional keys.
    pub(in crate::library) fn retire_migration_reservations(tx: &Transaction<'_>, session: &MigrationSession<'_>,
        project: &str, stage_id: &str, limit: u32) -> Result<bool, String> {
        session.check(tx, project)?;
        if !(1..=64).contains(&limit) { return Err(INVALID.into()); }
        atomic(tx, || {
            let state: Option<i64> = tx.query_row("SELECT state FROM project_migration_ledger_v3
                WHERE stage_id=?1 AND project_id=?2 AND principal=?3", params![stage_id,project,session.principal],
                |r| r.get(0)).optional().map_err(db)?;
            match state {
                None => return Ok(false),
                Some(0) => { tx.execute("UPDATE project_migration_ledger_v3 SET state=2 WHERE stage_id=?1", [stage_id]).map_err(db)?; }
                Some(2) => (),
                _ => return Err(STALE.into()),
            }
            let limit = i64::from(limit);
            let created = tx.execute("DELETE FROM project_migration_creation_keys_v3 WHERE creation_id IN
                (SELECT creation_id FROM project_migration_creation_keys_v3 WHERE stage_id=?1 ORDER BY creation_id LIMIT ?2)",
                params![stage_id,limit]).map_err(db)?;
            let left = limit - i64::try_from(created).map_err(|_| INVALID)?;
            if left == 0 { return Ok(true); }
            let removed = tx.execute("DELETE FROM project_migration_operation_keys_v3 WHERE (project_id,op_id) IN
                (SELECT project_id,op_id FROM project_migration_operation_keys_v3 WHERE stage_id=?1 ORDER BY project_id,op_id LIMIT ?2)",
                params![stage_id,left]).map_err(db)?;
            if i64::try_from(removed).map_err(|_| INVALID)? == left { return Ok(true); }
            tx.execute("DELETE FROM project_migration_ledger_v3 WHERE stage_id=?1", [stage_id]).map_err(db)?;
            Ok(false)
        })
    }
}

mod shadow {
    use super::*;
    use crate::library::project_store::frames::{verify_frame, MAX_FRAME_BYTES};
    use crate::library::project_store::frames::{MembershipChange, MigrationCheckpoint, RecordRef, RecordTime, ScopeBuild, ScopeSeed, Seal, Stage};
    use rusqlite::{params, OptionalExtension};


    const RAW_BATCH: u32 = 4 * 1024 * 1024;
    const MAX_CONTROL: usize = 64 * 1024;
    const MAX_PAGES: usize = 256;

    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub(in crate::library) struct Progress {
        pub(in crate::library) version: u8,
        pub(in crate::library) scope: MigrationScope,
        pub(in crate::library) sequence: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub(in crate::library) start: Option<Value>,
        pub(in crate::library) boundary: Value,
    }

    #[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
    #[serde(deny_unknown_fields)]
    pub(in crate::library) struct Page {
        pub(in crate::library) px: i64,
        pub(in crate::library) py: i64,
        pub(in crate::library) pz: i64,
        pub(in crate::library) page: RecordRef,
    }

    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    #[serde(deny_unknown_fields)]
    pub(in crate::library) struct Node {
        pub(in crate::library) position: u64,
        pub(in crate::library) id: String,
        #[serde(rename = "ref")]
        pub(in crate::library) path: RecordRef,
        pub(in crate::library) marker: Option<String>,
    }

    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    #[serde(deny_unknown_fields)]
    pub(in crate::library) struct Asset {
        pub(in crate::library) offset: u64,
        pub(in crate::library) id: String,
        pub(in crate::library) collection: RecordRef,
        pub(in crate::library) metadata: RecordRef,
    }

    #[derive(Default, Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub(in crate::library) struct IndexWrites {
        #[serde(default)]
        pub(in crate::library) base_pages: Vec<Page>,
        pub(in crate::library) node: Option<Node>,
        pub(in crate::library) asset: Option<Asset>,
    }

    /// An internal handle for one prospective acknowledgement. A renderer never
    /// gets a project-record stage ID, expiry, principal, build ID, or raw trie root.
    pub(in crate::library) struct Batch {
        pub(super) lease: Stage,
        pub(super) previous: Option<Progress>,
        pub(super) source: MigrationScope,
    }

    struct Pending {
        build: Option<String>,
        after: Vec<u8>,
    }

    pub(super) fn key(scope: &MigrationScope) -> String { hash_hex::encode(&scope.binding) }

    // project_migrations.source stores JSON text. Pending batches, indexes and
    // proof digests use the raw binding key.
    fn checkpoint_source(scope: &MigrationScope) -> Result<String> { encode(&key(scope)) }

    pub(super) fn stored(tx: &Transaction<'_>, store: &Scope, scope: &MigrationScope)
        -> Result<Option<MigrationCheckpoint>> {
        let source = checkpoint_source(scope)?;
        let row = records::migration_checkpoint(tx, store)?;
        if row.as_ref().is_some_and(|row| row.source != source) { return Err(STALE.into()); }
        Ok(row)
    }

    pub(super) fn compare(tx: &Transaction<'_>, store: &Scope, scope: &MigrationScope, previous: Option<&Progress>)
        -> Result<Option<MigrationCheckpoint>> {
        let row = stored(tx, store, scope)?;
        let body = previous.map(|previous| {
            let raw = encode(previous)?;
            require(previous.version == 1 && previous.scope == *scope && raw.len() <= MAX_CONTROL, "previous checkpoint")?;
            Ok::<_,String>(raw)
        }).transpose()?;
        require(row.as_ref().map(|row| &row.progress) == body.as_ref(), "checkpoint CAS")?;
        Ok(row)
    }

    fn preceding(progress: Option<&Progress>) -> Result<i64> {
        progress.map_or(Ok(-1), |row| number(row.sequence))
    }

    fn pending(tx: &Transaction<'_>, store: &Scope, batch: &Batch) -> Result<Pending> {
        compare(tx, store, &batch.source, batch.previous.as_ref())?;
        tx.query_row(
            "SELECT build_id,coalesce(after_hash,X'') FROM migration_v2_pending
             WHERE project_id=?1 AND source=?2 AND sequence=?3 AND stage_id=?4",
            params![batch.source.project_id, key(&batch.source), preceding(batch.previous.as_ref())?, batch.lease.stage_id],
            |row| Ok(Pending { build: row.get(0)?, after: row.get(1)? }),
        ).optional().map_err(db)?.ok_or_else(|| invalid("migration batch was replaced"))
    }

    fn phase(progress: &Progress) -> Option<&str> { progress.boundary["phase"].as_str() }

    fn transition(batch: &Batch, next: &Progress, writes: &IndexWrites) -> Result<String> {
        let stored = encode(next)?;
        require(next.version == 1 && next.scope == batch.source && stored.len() <= MAX_CONTROL
            && number(next.sequence)? == preceding(batch.previous.as_ref())? + 1
            && writes.base_pages.len() <= MAX_PAGES, "checkpoint shape")?;
        let prior = batch.previous.as_ref().and_then(phase);
        let next_phase = phase(next);
        let allowed = matches!((prior, next_phase),
            (None, Some("index")) |
            (Some("index"), Some("index" | "base" | "readOnly")) |
            (Some("base"), Some("base" | "replay" | "readOnly")) |
            (Some("replay"), Some("replay" | "attachments" | "readOnly")) |
            (Some("attachments"), Some("attachments" | "verifyBase" | "readOnly")) |
            (Some("verifyBase"), Some("verify" | "readOnly")) |
            (Some("verify"), Some("verify" | "verifyAttachments" | "readOnly")) |
            (Some("verifyAttachments"), Some("verifyAttachments" | "ready" | "readOnly")));
        require(allowed && (writes.base_pages.is_empty() || prior == Some("base") && next_phase == Some("base"))
            && (writes.node.is_none() || prior == Some("replay") && next_phase == Some("replay"))
            && (writes.asset.is_none() || prior == Some("attachments") && next_phase == Some("attachments")),
            "checkpoint transition")?;
        Ok(stored)
    }

    pub(super) fn append_packet(packet: &mut Vec<u8>, frame: &[u8]) -> Result<()> {
        require(frame.len() <= MAX_FRAME_BYTES, "stage frame size")?;
        let len = u32::try_from(frame.len()).map_err(|_| invalid("stage frame size"))?;
        packet.extend(len.to_le_bytes());
        packet.extend_from_slice(frame);
        Ok(())
    }

    pub(super) fn control_frame(domain: &str, tag: &Value) -> Result<(Hash, Vec<u8>)> {
        let raw = canonical_json(&json!([domain, tag]))?;
        require(raw.len() <= MAX_CONTROL, "native stage control record")?;
        let mut sha = Sha256::new();
        sha.update(b"VSREC1");
        sha.update(10_u16.to_le_bytes());
        sha.update(&raw);
        let hash: Hash = sha.finalize().into();
        let mut frame = vec![0; 56];
        frame[..2].copy_from_slice(&10_u16.to_le_bytes());
        let len = u64::try_from(raw.len()).map_err(|_| invalid("control record size"))?.to_le_bytes();
        frame[8..16].copy_from_slice(&len);
        frame[16..24].copy_from_slice(&len);
        frame[24..56].copy_from_slice(&hash);
        frame.extend(raw);
        let mut packet = Vec::new();
        append_packet(&mut packet, &frame)?;
        Ok((hash, packet))
    }

    pub(super) fn stage_page(tx: &Transaction<'_>, stage: &Stage, after: &[u8], delta: Hash) -> Result<(Vec<MembershipChange>, Option<Hash>)> {
        let mut sql = tx.prepare(
            "SELECT m.hash,r.record_type,r.raw_bytes FROM project_stage_records m
             LEFT JOIN project_records r USING(hash)
             WHERE m.stage_id=?1 AND m.hash>?2 ORDER BY m.hash LIMIT ?3",
        ).map_err(db)?;
        let mut rows = sql.query(params![stage.stage_id, after, PAGE_LIMIT as i64]).map_err(db)?;
        let mut last = None;
        let mut changes = Vec::new();
        while let Some(row) = rows.next().map_err(db)? {
            let hash: Hash = row.get::<_, Vec<u8>>(0).map_err(db)?.try_into().map_err(|_| invalid("stage record hash"))?;
            let reference = RecordRef { hash, record_type: row.get(1).map_err(db)?, raw_bytes: row.get(2).map_err(db)? };
            reference.validate()?;
            if hash != delta { changes.push(MembershipChange::AddStaged(reference)); }
            last = Some(hash);
        }
        Ok((changes, last))
    }

    fn scoped_kind(tx: &Transaction<'_>, store: &Scope, checkpoint: &MigrationCheckpoint,
        reference: &RecordRef, kind: u16) -> Result<Vec<u8>> {
        require(reference.record_type == kind, "index record type")?;
        records::read_migration_record(tx, store, checkpoint, reference)
    }

    fn write_indexes(tx: &Transaction<'_>, store: &Scope, observed: &source::Observation, writes: &IndexWrites) -> Result<()> {
        let scope = &observed.scope;
        let checkpoint = stored(tx, store, scope)?.ok_or_else(|| invalid("index checkpoint"))?;
        let key = key(scope);
        for page in &writes.base_pages {
            require([page.px,page.py,page.pz].into_iter().all(|n|
                (-(1_i64 << 49)..(1_i64 << 49)).contains(&n)), "safe page coordinates")?;
            scoped_kind(tx, store, &checkpoint, &page.page, 3)?;
            tx.execute("INSERT INTO migration_v2_pages VALUES(?1,?2,?3,?4,?5)
                ON CONFLICT(binding,x,y,z) DO UPDATE SET body=excluded.body",
                params![key, page.px, page.py, page.pz, encode(page)?]).map_err(db)?;
        }
        if let Some(node) = &writes.node {
            let link = source::link_at(tx, scope, node.position)?.ok_or_else(|| invalid("missing legacy link"))?;
            let legacy_marker: Option<String> = tx.query_row(
                "SELECT json_extract(payload,'$.meta.marker') FROM project_edits WHERE id=?1 AND base_id=?2",
                params![link.node_id,scope.expected.base_id], |row| row.get(0),
            ).map_err(db)?;
            require(link.node_id == node.id && legacy_marker == node.marker, "node source identity")?;
            let frame = scoped_kind(tx, store, &checkpoint, &node.path, 10)?;
            let raw = verify_frame(&frame, Some(&node.path))?.1;
            let path = crate::library::project_store::codec::path::decode_project_path_node(&json!(node.path), &raw)?;
            require(path.node().node_id == node.id && path.node().position == node.position
                && path.node().base_id == scope.expected.base_id, "indexed path record")?;
            tx.execute("INSERT INTO migration_v2_nodes VALUES(?1,?2,?3,?4)",
                params![key, number(node.position)?, node.id, encode(node)?]).map_err(db)?;
            if let Some(marker) = &node.marker {
                tx.execute("INSERT INTO migration_v2_markers VALUES(?1,?2,?3)
                    ON CONFLICT(binding,marker) DO UPDATE SET position=min(position,excluded.position)",
                    params![key, marker, number(node.position)?]).map_err(db)?;
            }
        }
        if let Some(asset) = &writes.asset {
            let manifest = observed.head["assetsId"].as_str().ok_or_else(|| invalid("asset manifest"))?;
            let id: String = tx.query_row(
                "SELECT json_extract(payload, '$.value[' || ?2 || ']') FROM project_payloads WHERE id=?1 AND kind='assets'",
                params![manifest, number(asset.offset)?], |row| row.get(0),
            ).map_err(db)?;
            require(asset.id == id, "asset manifest order")?;
            scoped_kind(tx, store, &checkpoint, &asset.collection, 10)?;
            scoped_kind(tx, store, &checkpoint, &asset.metadata, 10)?;
            tx.execute("INSERT INTO migration_v2_assets VALUES(?1,?2,?3,?4)",
                params![key, number(asset.offset)?, asset.id, encode(asset)?]).map_err(db)?;
        }
        Ok(())
    }

    pub(super) fn indexed<T: serde::de::DeserializeOwned>(tx: &Connection, sql: &str, params: impl rusqlite::Params) -> Result<Option<T>> {
        let raw: Option<String> = tx.query_row(sql, params, |row| row.get(0)).optional().map_err(db)?;
        raw.as_deref().map(decode).transpose()
    }

    pub(super) fn node_at(tx: &Connection, scope: &MigrationScope, position: u64) -> Result<Option<Node>> {
        let node: Option<Node> = indexed(tx, "SELECT body FROM migration_v2_nodes WHERE binding=?1 AND position=?2",
            params![key(scope), number(position)?])?;
        require(node.as_ref().is_none_or(|node| node.position == position), "node index slot")?;
        Ok(node)
    }

    fn batch_op(scope: &MigrationScope, previous: Option<&Progress>) -> Result<String> {
        Ok(format!("migration:{}:{}", key(scope), preceding(previous)?))
    }

    impl MigrationLibrary {
        pub(in crate::library) fn progress(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope) -> Result<Option<Progress>> {
            self.read_shadow(access, scope, |tx, store| {
                let source = checkpoint_source(scope)?;
                records::migration_checkpoint(tx, store)?.filter(|row| row.source == source)
                    .map(|row| decode(&row.progress)).transpose()
            })
        }

        pub(in crate::library) fn begin_batch(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope,
            previous: Option<Progress>, expires_at: i64, now: RecordTime) -> Result<Batch> {
            let store = access.scope(MigrationAction::Stage)?;
            {
                let tx = self.conn.transaction().map_err(db)?;
                source::current(&tx, &self.backup, access.project_id, scope)?;
                if previous.is_some() { compare(&tx, &store, scope, previous.as_ref())?; }
            }
            let lease = records::begin_stage(&mut self.conn, &store, &batch_op(scope, previous.as_ref())?, expires_at, now)?;
            let tx = immediate(&mut self.conn)?;
            source::current(&tx, &self.backup, access.project_id, scope)?;
            if previous.is_none() {
                let source = checkpoint_source(scope)?;
                if let Some(obsolete) = records::migration_checkpoint(&tx, &store)?.filter(|row| row.source != source) {
                    records::clear_migration_checkpoint(&tx, &store, &obsolete)?;
                }
            }
            compare(&tx, &store, scope, previous.as_ref())?;
            tx.execute("INSERT INTO migration_v2_pending VALUES(?1,?2,?3,?4,NULL,NULL)
                ON CONFLICT(project_id) DO UPDATE SET source=excluded.source,sequence=excluded.sequence,
                    stage_id=excluded.stage_id,build_id=NULL,after_hash=NULL",
                params![scope.project_id, key(scope), preceding(previous.as_ref())?, lease.stage_id],
            ).map_err(db)?;
            tx.commit().map_err(db)?;
            Ok(Batch { lease, previous, source: scope.clone() })
        }

        /// Resume exactly an attempt kept by native session state. A new
        /// converter may begin a fresh batch and replay from the acknowledged row.
        pub(in crate::library) fn resume_batch(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope,
            previous: Option<Progress>, now: RecordTime) -> Result<Batch> {
            let store = access.scope(MigrationAction::Stage)?;
            let stage_id: String = {
                let tx = self.conn.transaction().map_err(db)?;
                source::current(&tx, &self.backup, access.project_id, scope)?;
                compare(&tx, &store, scope, previous.as_ref())?;
                tx.query_row("SELECT stage_id FROM migration_v2_pending WHERE project_id=?1 AND source=?2 AND sequence=?3",
                    params![scope.project_id,key(scope),preceding(previous.as_ref())?], |row| row.get(0),
                ).optional().map_err(db)?.ok_or_else(|| invalid("missing resumable migration batch"))?
            };
            let (lease, _) = records::recover_stage(&mut self.conn, &store, &stage_id, &batch_op(scope, previous.as_ref())?, now)?;
            let batch = Batch { lease, previous, source: scope.clone() };
            self.check_batch(access, &store, &batch)?;
            Ok(batch)
        }

        pub(in crate::library) fn renew_batch(&mut self, access: &MigrationAccess<'_>, batch: &mut Batch,
            expires_at: i64, now: RecordTime) -> Result<()> {
            let store = access.scope(MigrationAction::Stage)?;
            self.check_batch(access, &store, batch)?;
            batch.lease = records::renew_stage(&mut self.conn, &store, &batch.lease, expires_at, now)?;
            self.check_batch(access, &store, batch)
        }

        fn check_batch(&mut self, access: &MigrationAccess<'_>, store: &Scope, batch: &Batch) -> Result<()> {
            let tx = self.conn.transaction().map_err(db)?;
            source::current_cached(&tx, &self.backup, access.project_id, &batch.source, &mut self.tip_cache)?;
            pending(&tx, store, batch).map(|_| ())
        }

        pub(in crate::library) fn stage(&mut self, access: &MigrationAccess<'_>, batch: &Batch,
            frames: &[&[u8]], now: RecordTime) -> Result<()> {
            let store = access.scope(MigrationAction::Stage)?;
            self.check_batch(access, &store, batch)?;
            require(frames.len() <= PAGE_LIMIT, "stage batch count")?;
            let mut raw_bytes = 0u32;
            let mut packet = Vec::new();
            for frame in frames {
                require(frame.len() <= MAX_FRAME_BYTES, "stage frame size")?;
                let address = verify_frame(frame, None)?.0;
                raw_bytes = raw_bytes.checked_add(address.raw_bytes).filter(|count| *count <= RAW_BATCH)
                    .ok_or_else(|| invalid("stage batch bytes"))?;
                append_packet(&mut packet, frame)?;
            }
            let (_, sealed) = records::recover_stage(&mut self.conn, &store, &batch.lease.stage_id, &batch.lease.op_id, now)?;
            if let Some(seal) = sealed {
                let tx = self.conn.transaction().map_err(db)?;
                pending(&tx, &store, batch)?;
                records::check_seal(&tx, &store, &batch.lease, &seal, now)?;
                for frame in frames {
                    let (address, raw) = verify_frame(frame, None)?;
                    require(records::read_stage_record(&tx, &store, &batch.lease, &address, now)? == raw, "sealed batch retry bytes")?;
                }
            } else {
                records::stage_records(&mut self.conn, &store, &batch.lease, &packet, now)?;
            }
            self.check_batch(access, &store, batch)
        }

        pub(in crate::library) fn abort_batch(&mut self, access: &MigrationAccess<'_>, batch: &Batch) -> Result<()> {
            let store = access.scope(MigrationAction::Stage)?;
            let tx = immediate(&mut self.conn)?;
            source::current(&tx, &self.backup, access.project_id, &batch.source)?;
            pending(&tx, &store, batch)?;
            tx.execute("DELETE FROM migration_v2_pending WHERE stage_id=?1", [&batch.lease.stage_id]).map_err(db)?;
            // The obsolete stage remains fenced until collection retires its lease.
            tx.commit().map_err(db)
        }

        fn batch_build(&mut self, access: &MigrationAccess<'_>, store: &Scope, batch: &Batch, seal: &Seal,
            now: RecordTime) -> Result<(ScopeBuild, Vec<u8>)> {
            let before = {
                let tx = self.conn.transaction().map_err(db)?;
                source::current(&tx, &self.backup, access.project_id, &batch.source)?;
                let work = pending(&tx, store, batch)?;
                if let Some(build) = work.build {
                    return Ok((records::recover_scope_build(&tx, store, &batch.lease, seal, &build, now)?, work.after));
                }
                stored(&tx, store, &batch.source)?
            };
            let seed = before.as_ref().map_or(ScopeSeed::Empty, ScopeSeed::Migration);
            let build = records::begin_scope_build(&mut self.conn, store, &batch.lease, seal, seed, now)?;
            let tx = immediate(&mut self.conn)?;
            let work = pending(&tx, store, batch)?;
            require(work.build.is_none(), "concurrent checkpoint build")?;
            tx.execute("UPDATE migration_v2_pending SET build_id=?2 WHERE stage_id=?1",
                params![batch.lease.stage_id, build.id()]).map_err(db)?;
            tx.commit().map_err(db)?;
            Ok((build, Vec::new()))
        }

        /// Stage scanning and trie construction use bounded transactions. Only
        /// the last transaction advances the converter sequence and scratch.
        pub(in crate::library) fn checkpoint(&mut self, access: &MigrationAccess<'_>, batch: &Batch,
            next: &Progress, writes: &IndexWrites, clock: impl Fn() -> Result<RecordTime>,
            cancel: impl Fn() -> Result<()>) -> Result<()> {
            let body = transition(batch, next, writes)?;
            let store = access.scope(MigrationAction::Stage)?;
            self.check_batch(access, &store, batch)?;
            let (delta, packet) = control_frame("VSMIGRATION-NATIVE-BATCH-1", &json!(batch.lease.stage_id))?;
            let (_, sealed) = records::recover_stage(&mut self.conn, &store, &batch.lease.stage_id, &batch.lease.op_id, clock()?)?;
            if sealed.is_none() { records::stage_records(&mut self.conn, &store, &batch.lease, &packet, clock()?)?; }
            let seal = records::seal_stage(&mut self.conn, &store, &batch.lease, &delta, &clock)?;
            let (mut build, mut after) = self.batch_build(access, &store, batch, &seal, clock()?)?;
            loop {
                cancel()?;
                let (changes, last) = {
                    let tx = self.conn.transaction().map_err(db)?;
                    let work = pending(&tx, &store, batch)?;
                    require(work.build.as_deref() == Some(build.id()) && work.after == after, "checkpoint build cursor")?;
                    stage_page(&tx, &batch.lease, &after, delta)?
                };
                let Some(last) = last else { break };
                records::edit_scope(&mut self.conn, &store, &batch.lease, &seal, &mut build, &changes, clock()?)?;
                let tx = immediate(&mut self.conn)?;
                require(pending(&tx, &store, batch)?.after == after, "concurrent build cursor")?;
                tx.execute("UPDATE migration_v2_pending SET after_hash=?2 WHERE stage_id=?1",
                    params![batch.lease.stage_id, last.as_slice()]).map_err(db)?;
                tx.commit().map_err(db)?;
                after = last.to_vec();
            }
            cancel()?;
            let tx = immediate(&mut self.conn)?;
            access.scope(MigrationAction::Stage)?;
            let observed = source::current(&tx, &self.backup, access.project_id, &batch.source)?;
            require(pending(&tx, &store, batch)?.after == after, "checkpoint final cursor")?;
            let before = compare(&tx, &store, &batch.source, batch.previous.as_ref())?;
            let source = checkpoint_source(&batch.source)?;
            records::checkpoint_migration(&tx, &store, &batch.lease, &seal, &build, before.as_ref(), &source, &body, clock()?)?;
            write_indexes(&tx, &store, &observed, writes)?;
            tx.execute("DELETE FROM migration_v2_pending WHERE stage_id=?1", [&batch.lease.stage_id]).map_err(db)?;
            tx.commit().map_err(db)
        }

        fn read_shadow<T>(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope,
            read: impl FnOnce(&Transaction<'_>, &Scope) -> Result<T>) -> Result<T> {
            let store = access.scope(MigrationAction::Read)?;
            let tx = self.conn.transaction().map_err(db)?;
            source::current_cached(&tx, &self.backup, access.project_id, scope, &mut self.tip_cache)?;
            read(&tx, &store)
        }

        pub(in crate::library) fn read_frame(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope,
            reference: &RecordRef) -> Result<Vec<u8>> {
            self.read_shadow(access, scope, |tx, store| {
                let row = stored(tx, store, scope)?.ok_or_else(|| invalid("missing acknowledged membership"))?;
                records::read_migration_record(tx, store, &row, reference)
            })
        }

        pub(in crate::library) fn workflow_ref(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope, hash: &Hash) -> Result<RecordRef> {
            self.read_shadow(access, scope, |tx, store| {
                let row = stored(tx, store, scope)?.ok_or_else(|| invalid("missing acknowledged membership"))?;
                records::lookup_migration_workflow(tx, store, &row, hash)
            })
        }

        pub(in crate::library) fn base_page(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope,
            [x, y, z]: [i64; 3]) -> Result<Option<RecordRef>> {
            self.read_shadow(access, scope, |tx, _| {
                let page: Option<Page> = indexed(tx, "SELECT body FROM migration_v2_pages WHERE binding=?1 AND x=?2 AND y=?3 AND z=?4",
                    params![key(scope), x, y, z])?;
                require(page.is_none_or(|row| [row.px,row.py,row.pz] == [x,y,z]), "page index slot")?;
                Ok(page.map(|row| row.page))
            })
        }

        pub(in crate::library) fn base_pages(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope,
            after: Option<[i64; 3]>) -> Result<Vec<Page>> {
            self.read_shadow(access, scope, |tx, _| {
                let mut stmt = tx.prepare(if after.is_some() {
                    "SELECT x,y,z,body FROM migration_v2_pages WHERE binding=?1 AND (x,y,z)>(?2,?3,?4) ORDER BY x,y,z LIMIT 64"
                } else {
                    "SELECT x,y,z,body FROM migration_v2_pages WHERE binding=?1 ORDER BY x,y,z LIMIT 64"
                }).map_err(db)?;
                let mut rows = if let Some([x,y,z]) = after { stmt.query(params![key(scope),x,y,z]) } else { stmt.query([key(scope)]) }
                    .map_err(db)?;
                let mut pages = Vec::new();
                while let Some(row) = rows.next().map_err(db)? {
                    let body: String = row.get(3).map_err(db)?;
                    let page: Page = decode(&body)?;
                    require([page.px,page.py,page.pz] == [row.get::<_,i64>(0).map_err(db)?,
                        row.get::<_,i64>(1).map_err(db)?,row.get::<_,i64>(2).map_err(db)?],
                        "page index traversal")?;
                    pages.push(page);
                }
                Ok(pages)
            })
        }

        pub(in crate::library) fn node(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope, position: u64) -> Result<Option<Node>> {
            self.read_shadow(access, scope, |tx, _| node_at(tx, scope, position))
        }

        pub(in crate::library) fn has_node(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope, id: &str) -> Result<bool> {
            self.read_shadow(access, scope, |tx, _| tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM migration_v2_nodes WHERE binding=?1 AND node_id=?2)", params![key(scope), id],
                |row| row.get(0),
            ).map_err(db))
        }

        pub(in crate::library) fn marker_position(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope, marker: &str) -> Result<Option<u64>> {
            self.read_shadow(access, scope, |tx, _| {
                let row: Option<i64> = tx.query_row("SELECT position FROM migration_v2_markers WHERE binding=?1 AND marker=?2",
                    params![key(scope), marker], |row| row.get(0)).optional().map_err(db)?;
                row.map(positive).transpose()
            })
        }

        pub(in crate::library) fn asset(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope, offset: u64) -> Result<Option<Asset>> {
            self.read_shadow(access, scope, |tx, _| {
                let asset: Option<Asset> = indexed(tx, "SELECT body FROM migration_v2_assets WHERE binding=?1 AND ordinal=?2",
                    params![key(scope), number(offset)?])?;
                require(asset.as_ref().is_none_or(|row| row.offset == offset), "asset index slot")?;
                Ok(asset)
            })
        }
    }
}

mod sides {
    use super::*;
    use std::collections::HashMap;
    use crate::library::project_protocol::parse_json;
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use rusqlite::{params, OptionalExtension};

    const STORES: [&str; 9] = [
        "agentReceipts", "guidanceDrafts", "projectCommitReceipts", "projectCreationReceipts", "skillBlobs",
        "skillHeads", "workflowArchives", "workflowReceipts", "workflowRuns",
    ];
    const VIEW: &str = "workflowViews";

    #[derive(Clone, Copy)]
    pub(in crate::library) enum SideDomain { Legacy, Retained }

    #[derive(Clone, Debug, Eq, PartialEq, Serialize)]
    pub(in crate::library) struct SideRow {
        pub(in crate::library) store: String,
        pub(in crate::library) id: String,
        #[serde(with = "hash_hex")]
        pub(in crate::library) digest: Hash,
    }

    pub(super) struct SideCopy {
        pub(super) row: SideRow,
        pub(super) body: Value,
    }

    #[derive(Clone, Debug, Eq, PartialEq)]
    pub(super) struct SideSeal {
        pub(super) digest: Hash,
        pub(super) count: u64,
    }

    fn stores() -> impl Iterator<Item = &'static str> { STORES.into_iter().chain([VIEW]) }

    fn array_index(key: &str) -> Option<u32> {
        let n: u32 = key.parse().ok()?;
        (n != u32::MAX && n.to_string() == key).then_some(n)
    }

    /// S0 uses JSON.stringify after sorting object keys by JS string order. JS
    /// enumerates array-index property names before all other property names.
    fn digest_binary_array(sha: &mut Sha256, bytes: &[u8]) {
        let mut chunk = Vec::with_capacity(8192);
        sha.update(b"[");
        for (index, &byte) in bytes.iter().enumerate() {
            if chunk.len() + 4 > chunk.capacity() {
                sha.update(&chunk);
                chunk.clear();
            }
            if index > 0 { chunk.push(b','); }
            if byte >= 100 { chunk.push(b'0' + byte / 100); }
            if byte >= 10 { chunk.push(b'0' + (byte / 10) % 10); }
            chunk.push(b'0' + byte % 10);
        }
        sha.update(&chunk);
        sha.update(b"]");
    }

    fn stable_side(sha: &mut Sha256, input: &Value, depth: usize, entities: Option<&HashMap<*const Value, &[u8]>>) -> Result<()> {
        require(depth <= 128, "side JSON depth")?;
        if let Some(bytes) = entities.and_then(|entities| entities.get(&std::ptr::from_ref(input))) {
            digest_binary_array(sha, bytes);
            return Ok(());
        }
        match input {
            Value::Object(object) => {
                let mut keys: Vec<_> = object.keys().collect();
                keys.sort_unstable_by(|a, b| match (array_index(a), array_index(b)) {
                    (Some(a), Some(b)) => a.cmp(&b),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (None, None) => a.encode_utf16().cmp(b.encode_utf16()),
                });
                sha.update(b"{");
                for (index, key) in keys.into_iter().enumerate() {
                    if index > 0 { sha.update(b","); }
                    sha.update(serde_json::to_vec(key).map_err(|_| invalid("side key"))?);
                    sha.update(b":");
                    stable_side(sha, &object[key], depth + 1, entities)?;
                }
                sha.update(b"}");
            }
            Value::Array(items) => {
                sha.update(b"[");
                for (index, item) in items.iter().enumerate() {
                    if index > 0 { sha.update(b","); }
                    stable_side(sha, item, depth + 1, entities)?;
                }
                sha.update(b"]");
            }
            scalar => sha.update(canonical_json(scalar)?),
        }
        Ok(())
    }

    pub(in crate::library) fn workflow_side_digest(body: &Value, entities: Option<&HashMap<*const Value, &[u8]>>) -> Result<Hash> {
        let mut sha = Sha256::new();
        stable_side(&mut sha, body, 0, entities)?;
        Ok(sha.finalize().into())
    }

    fn copy(store: &str, id: String, body: Value) -> Result<SideCopy> {
        require(!id.is_empty(), "side row key")?;
        let digest = workflow_side_digest(&body, None)?;
        Ok(SideCopy { row: SideRow { store: store.into(), id, digest }, body })
    }

    // Recover the same binary64 values as JSON.parse before hashing or comparing
    // logical side rows. Both frozen payloads and retained bodies can contain
    // signed workflow evidence with fractional coordinates.
    fn side_json(raw: &str) -> Result<Value> {
        parse_json(raw).ok_or_else(|| invalid("side JSON"))
    }

    fn read_side_json(conn: &Connection, sql: &str, params: impl rusqlite::Params) -> Result<Option<Value>> {
        let raw: Option<String> = conn.query_row(sql, params, |row| row.get(0)).optional().map_err(db)?;
        raw.as_deref().map(side_json).transpose()
    }

    fn is_hash(value: &Value) -> bool {
        value.as_str().is_some_and(|hash| hash.len() == 64 &&
            hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
    }

    fn guidances(conn: &Connection, project: &str, from: &str, store: &str) -> Result<Option<(String, Value)>> {
        // Reachable pin rows, and each pinned skill's current global head/blob.
        // Built-in pins have no SQLite rows and are resolved by the existing
        // native built-in skill registry.
        const PINS: &str =
            "WITH pins AS (SELECT json_extract(skill.value,'$.skillId') AS skill_id,
                 json_extract(skill.value,'$.contentHash') AS hash,json_extract(skill.value,'$.name') AS name
             FROM workflow_guidance_drafts d, json_each(d.nodes) n, json_each(n.value,'$.skills') skill
             WHERE d.project_id=?1)";
        let sql = if store == "skillHeads" {
            format!("{PINS} SELECT skill_id,json_object('skillId',skill_id,'contentHash',content_hash),content_bytes
                FROM workflow_global_skills WHERE skill_id>?2 AND skill_id IN (SELECT skill_id FROM pins)
                ORDER BY skill_id LIMIT 1")
        } else {
            format!("{PINS} SELECT content_hash,payload,NULL FROM workflow_guidance_blobs WHERE content_hash>?2 AND
                content_hash IN (SELECT hash FROM pins UNION SELECT h.content_hash FROM workflow_global_skills h
                  JOIN pins p ON h.skill_id=p.skill_id) ORDER BY content_hash LIMIT 1")
        };
        let row: Option<(String, String, Option<i64>)> = conn.query_row(&sql, params![project,from], |r|
            Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(db)?;
        let Some((id, payload, len)) = row else { return Ok(None) };
        let value = side_json(&payload)?;
        require(is_hash(&value["contentHash"]), "guidance hash")?;
        if let Some(len) = len {
            let hash = source::text(&value["contentHash"])?;
            let blob = guidance_blob(conn, hash)?;
            require(value["skillId"] == id, "global skill head")?;
            crate::library::guidance::validate_migrated_skill_head(&id, hash, len, blob.as_ref())?;
        } else {
            verify_blob(&value, &id)?;
        }
        Ok(Some((id,value)))
    }

    fn verify_blob(value: &Value, hash: &str) -> Result<()> {
        crate::library::guidance::migration_skill(Some(value), hash).map(|_| ())
    }

    fn guidance_blob(conn: &Connection, hash: &str) -> Result<Option<Value>> {
        shadow::indexed(conn, "SELECT payload FROM workflow_guidance_blobs WHERE content_hash=?1", [hash])
    }

    fn check_pins(conn: &Connection, nodes: &Value) -> Result<()> {
        crate::library::guidance::verify_migrated_draft(nodes, |hash| guidance_blob(conn, hash))
    }

    fn normalize_workflow(value: &mut Value) -> Result<()> {
        let artifacts = value["run"]["artifacts"].as_object_mut().ok_or_else(|| invalid("workflow artifacts"))?;
        for artifact in artifacts.values_mut() {
            let Some(changes) = artifact.get_mut("candidate").and_then(|candidate| candidate.get_mut("changes")) else { continue };
            for change in changes.as_array_mut().ok_or_else(|| invalid("candidate changes"))? {
                let Some(entity) = change.get_mut("entity") else { continue };
                let bytes: Option<Vec<u8>> = entity.as_array().ok_or_else(|| invalid("candidate entity bytes"))?
                    .iter().map(|item| item.as_u64().and_then(|n| u8::try_from(n).ok())).collect();
                let bytes = bytes.ok_or_else(|| invalid("candidate entity bytes"))?;
                *entity = json!({"$type":"Uint8Array","base64":STANDARD.encode(bytes)});
            }
        }
        Ok(())
    }

    fn workflow_side(conn: &Connection, observed: &source::Observation, store: &str, id: &str, version: i64, value: &Value) -> Result<()> {
        let project = &observed.scope.project_id;
        let guard = source::guard_for(value, project, version)?;
        require(value["id"] == id, "workflow side key")?;
        match store {
            "workflowRuns" => require(id == project && observed.guard.as_ref() == Some(&guard), "live workflow row"),
            "workflowArchives" => {
                require(guard.archived && guard.run_id == id, "archive guard")?;
                if let Some(active) = observed.guard.as_ref().filter(|active| active.run_id == guard.run_id) {
                    require(active == &guard, "archive version")?;
                    let primary = read_side_json(conn, "SELECT payload FROM workflow_records WHERE store='workflowRuns' AND id=?1",
                        [project])?.ok_or_else(|| invalid("archive without recorded run"))?;
                    require(encode(&primary["run"])? == encode(&value["run"])?, "archive content")?;
                }
                Ok(())
            }
            "workflowReceipts" => {
                let key = crate::library::workflow_receipt_key(id)?;
                require(key[0] == *project && encode(&key)? == id && is_hash(&value["digest"]), "workflow receipt guard")?;
                let archived: Option<(String, i64, String)> = conn.query_row(
                    "SELECT project_id,run_version,payload FROM workflow_records WHERE store='workflowArchives' AND id=?1",
                    [&guard.run_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                ).optional().map_err(db)?;
                if let Some((owner, version, raw)) = archived {
                    let archive = side_json(&raw)?;
                    let upper = source::guard_for(&archive, project, version)?;
                    require(owner == *project && upper.archived && upper.run_id == guard.run_id &&
                        guard.run_version <= upper.run_version, "receipt archive version")?;
                }
                if let Some(active) = observed.guard.as_ref().filter(|active| active.run_id == guard.run_id) {
                    require(guard.run_version <= active.run_version, "receipt run version")?;
                }
                Ok(())
            }
            _ => Err(invalid("workflow side store")),
        }
    }

    type SideColumns = (String, String, i64, Option<String>, Option<String>);

    fn next_legacy(conn: &Connection, observed: &source::Observation, store: &str, after: &str) -> Result<Option<SideCopy>> {
        let project = &observed.scope.project_id;
        let statement = match store {
            "agentReceipts" => "SELECT json_array(project_id,window_session_id,operation_id),payload,0,window_session_id,operation_id
                FROM agent_receipts INDEXED BY migration_v2_agent_order WHERE project_id=?1 AND json_array(project_id,window_session_id,operation_id)>?2
                ORDER BY json_array(project_id,window_session_id,operation_id) LIMIT 1",
            "guidanceDrafts" => "SELECT project_id,json_object('projectId',project_id,'guidanceRevision',revision,'nodes',json(nodes)),
                revision,NULL,NULL FROM workflow_guidance_drafts WHERE project_id=?1 AND project_id>?2",
            "projectCommitReceipts" => "SELECT id,payload,0,op_id,NULL FROM project_commit_receipts WHERE project_id=?1 AND id>?2 ORDER BY id LIMIT 1",
            "projectCreationReceipts" => "SELECT op_id,payload,0,NULL,NULL FROM project_creation_receipts
                WHERE json_extract(payload,'$.receipt.projectId')=?1 AND op_id>?2 ORDER BY op_id LIMIT 1",
            "skillBlobs" | "skillHeads" => return guidances(conn, project, after, store)?
                .map(|(id,value)| copy(store,id,value)).transpose(),
            "workflowArchives" | "workflowReceipts" | "workflowRuns" =>
                "SELECT id,payload,run_version,NULL,NULL FROM workflow_records INDEXED BY migration_v2_side_owner
                WHERE project_id=?1 AND id>?2 AND store=?3 ORDER BY id LIMIT 1",
            VIEW => return view(conn, observed, after),
            _ => return Err(invalid("side store")),
        };
        let mut stmt = conn.prepare_cached(statement).map_err(db)?;
        let read = |r: &rusqlite::Row<'_>| -> rusqlite::Result<SideColumns> {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        };
        let row = if store.starts_with("workflow") {
            stmt.query_row(params![project, after, store], read)
        } else {
            stmt.query_row(params![project, after], read)
        }.optional().map_err(db)?;
        row.map(|row| checked_legacy(conn, observed, store, row)).transpose()
    }

    pub(super) fn runtime_row(conn: &Connection, observed: &source::Observation, store: &str, id: &str) -> Result<Option<SideCopy>> {
        let project = &observed.scope.project_id;
        let sql = match store {
            "agentReceipts" => {
                let key = crate::library::receipt_key(id)?;
                require(project == &key[0], "agent receipt project")?;
                let row: Option<SideColumns> = conn.query_row(
                    "SELECT ?4,payload,0,window_session_id,operation_id FROM agent_receipts
                     WHERE project_id=?1 AND window_session_id=?2 AND operation_id=?3",
                    params![project,key[1],key[2],id], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).optional().map_err(db)?;
                return row.map(|row| checked_legacy(conn,observed,store,row)).transpose();
            }
            "workflowArchives" | "workflowReceipts" | "workflowRuns" =>
                "SELECT id,payload,run_version,NULL,NULL FROM workflow_records WHERE project_id=?1 AND id=?2 AND store=?3",
            _ => return Err(invalid("typed side store")),
        };
        let row: Option<SideColumns> = conn.query_row(sql, params![project,id,store],
            |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).optional().map_err(db)?;
        row.map(|row| checked_legacy(conn,observed,store,row)).transpose()
    }

    fn checked_legacy(conn: &Connection, observed: &source::Observation, store: &str,
        (id,raw,version,extra,last): SideColumns) -> Result<SideCopy> {
        let project = &observed.scope.project_id;
        let mut value = side_json(&raw)?;
        match store {
            "agentReceipts" => check_agent(conn, project, &id, &value, extra.as_deref(), last.as_deref())?,
            "guidanceDrafts" => {
                positive(version)?;
                check_pins(conn, &value["nodes"])?;
            }
            "projectCommitReceipts" => {
                let operation = extra.as_deref().ok_or_else(|| invalid("commit operation"))?;
                require(value["projectId"] == *project && value["opId"] == operation && value["id"] == id
                    && id == encode(&[project.as_str(), operation])?
                    && is_hash(&value["requestDigest"]), "commit receipt key")?;
            }
            "projectCreationReceipts" => {
                let receipt = &value["receipt"];
                let ordinary = project_receipt(conn, project, source::text(&receipt["opId"])?)?;
                require(value["opId"] == id && is_hash(&value["requestDigest"]) && encode(receipt)? == encode(&ordinary)?,
                    "creation receipt and commit binding")?;
            }
            _ => {
                workflow_side(conn, observed, store, &id, version, &value)?;
                normalize_workflow(&mut value)?;
            }
        }
        copy(store,id,value)
    }

    pub(super) fn project_receipt(conn: &Connection, project: &str, op: &str) -> Result<Value> {
        read_side_json(conn, "SELECT payload FROM project_commit_receipts WHERE project_id=?1 AND op_id=?2", params![project,op])?
            .ok_or_else(|| invalid("missing ordinary project receipt"))
    }

    fn check_agent(conn: &Connection, project: &str, id: &str, value: &Value, session: Option<&str>, op: Option<&str>) -> Result<()> {
        let receipt = &value["receipt"];
        let key = crate::library::receipt_key(id)?;
        require(value["id"] == id && key[0] == project && session == Some(key[1].as_str()) && op == Some(key[2].as_str())
            && receipt["projectId"] == project && receipt["windowSessionId"] == key[1] && receipt["operationId"] == key[2],
            "agent receipt owner")?;
        let before = number(source::count(&receipt["generationBefore"])?)?;
        let after = number(source::count(&receipt["generationAfter"])?)?;
        let tied: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM project_commit_receipts WHERE project_id=?1
                AND json_extract(payload,'$.before.generation')=?2 AND json_extract(payload,'$.after.generation')=?3)",
            params![project,before,after], |r| r.get(0),
        ).map_err(db)?;
        require(before > 0 && before <= after && tied, "agent receipt transaction")
    }

    fn view(conn: &Connection, observed: &source::Observation, after: &str) -> Result<Option<SideCopy>> {
        let id = &observed.scope.project_id;
        let row: Option<(String, Vec<u8>)> = conn.query_row(
            "SELECT id,png FROM workflow_views INDEXED BY migration_v2_view_owner
             WHERE project_id=?1 AND id>?2 ORDER BY id LIMIT 1",
            params![id,after], |r| Ok((r.get(0)?, r.get(1)?)),
        ).optional().map_err(db)?;
        let Some((key,png)) = row else { return Ok(None) };
        let run: Value = shadow::indexed(conn, "SELECT payload FROM workflow_records WHERE store='workflowRuns' AND id=?1", [id])?
            .ok_or_else(|| invalid("workflow view run"))?;
        require(crate::library::workflow_view_keys(&run)?.contains(&key) && png.starts_with(b"\x89PNG\r\n\x1a\n")
            && png.len() <= crate::library::MAX_WORKFLOW_PNG_BYTES, "workflow view binding")?;
        let value = json!({ "id": key, "projectId": id, "image": { "mimeType": "image/png", "data": STANDARD.encode(png) } });
        copy(VIEW,key,value).map(Some)
    }

    pub(super) fn legacy(conn: &Connection, observed: &source::Observation, after: (&str,&str)) -> Result<Option<SideCopy>> {
        for store in stores().filter(|store| *store >= after.0) {
            let id = if store == after.0 { after.1 } else { "" };
            if let Some(row) = next_legacy(conn, observed, store, id)? { return Ok(Some(row)); }
        }
        Ok(None)
    }

    fn checked_copy(store: String, id: String, hash: String, raw: String) -> Result<SideCopy> {
        require(stores().any(|name| name == store), "retained side store")?;
        let row = copy(&store,id,side_json(&raw)?)?;
        require(hash_hex::encode(&row.row.digest) == hash, "retained side row digest")?;
        Ok(row)
    }

    /// The durable switch verified and sealed this inventory. Check the bindings
    /// by index without re-reading either the v2 side bodies or the full inventory.
    fn retained_view_binding(tx: &Transaction<'_>, project: &str) -> Result<Option<String>> {
        let installed: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='migration_v2_receipts')",
            [], |row| row.get(0),
        ).map_err(db)?;
        if !installed { return Ok(None); }
        let Some((binding, raw, source_matches, digest, count)): Option<(String, String, bool, Option<Vec<u8>>, Option<i64>)> =
            tx.query_row(
                "SELECT r.binding,r.proof,coalesce(f.source_key=r.source_key,0),s.digest,s.count
                 FROM migration_v2_receipts r LEFT JOIN migration_v2_fence f ON f.id=1
                 LEFT JOIN migration_v2_side_ready s ON s.binding=r.binding WHERE r.project_id=?1",
                [project], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?)),
            ).optional().map_err(db)? else { return Ok(None); };
        let proof: super::Proof = decode(&raw)?;
        require(source_matches && proof.version == 1 && proof.scope.project_id == project
            && shadow::key(&proof.scope) == binding && proof.digest()? == proof.digest
            && digest.as_deref() == Some(proof.side_digest.as_slice()) && count == Some(number(proof.side_count)?),
            "retained view switch binding")?;
        Ok(Some(binding))
    }

    pub(in crate::library) fn retained_project_side(tx: &Transaction<'_>, project: &str, store: &str, id: &str) -> Result<Option<Value>> {
        match store {
            VIEW => require(crate::library::workflow_view_key(id)?[0] == project, "retained view address")?,
            "guidanceDrafts" => require(id == project, "retained guidance draft address")?,
            "skillBlobs" => require(is_hash(&json!(id)), "retained skill blob address")?,
            _ => return Err(invalid("retained side address")),
        }
        let Some(binding) = retained_view_binding(tx, project)? else { return Ok(None); };
        let row: Option<(String, String)> = tx.query_row(
            "SELECT digest,body FROM migration_v2_side_rows WHERE binding=?1 AND store=?2 AND id=?3",
            params![binding,store,id], |row| Ok((row.get(0)?,row.get(1)?)),
        ).optional().map_err(db)?;
        row.map(|(hash, raw)| {
            let value = checked_copy(store.into(), id.into(), hash, raw)?.body;
            match store {
                VIEW => require(value["id"] == id && value["projectId"] == project, "retained view owner")?,
                "guidanceDrafts" => require(value["projectId"] == project, "retained guidance owner")?,
                "skillBlobs" => verify_blob(&value, id)?,
                _ => unreachable!(),
            }
            Ok(value)
        }).transpose()
    }

    pub(in crate::library) fn retained_project_view_ids(tx: &Transaction<'_>, project: &str) -> Result<Vec<String>> {
        let Some(binding) = retained_view_binding(tx, project)? else { return Ok(Vec::new()); };
        let mut query = tx.prepare_cached(
            "SELECT id FROM migration_v2_side_rows WHERE binding=?1 AND store='workflowViews' ORDER BY id",
        ).map_err(db)?;
        let rows = query.query_map([binding], |row| row.get::<_, String>(0)).map_err(db)?;
        rows.map(|row| {
            let id = row.map_err(db)?;
            require(crate::library::workflow_view_key(&id)?[0] == project, "retained view owner")?;
            Ok(id)
        }).collect()
    }

    pub(super) fn retained(conn: &Connection, binding: &str, after: (&str,&str)) -> Result<Option<SideCopy>> {
        let row: Option<(String,String,String,String)> = conn.query_row(
            "SELECT store,id,digest,body FROM migration_v2_side_rows WHERE binding=?1 AND (store,id)>(?2,?3)
             ORDER BY store,id LIMIT 1", params![binding,after.0,after.1],
            |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)),
        ).optional().map_err(db)?;
        row.map(|(store,id,hash,raw)| checked_copy(store,id,hash,raw)).transpose()
    }

    pub(super) fn ready(conn: &Connection, scope: &MigrationScope) -> Result<Option<SideSeal>> {
        let row: Option<(Vec<u8>,i64)> = conn.query_row("SELECT digest,count FROM migration_v2_side_ready WHERE binding=?1",
            [shadow::key(scope)], |r| Ok((r.get(0)?,r.get(1)?))).optional().map_err(db)?;
        row.map(|(digest,count)| -> Result<_> {
            let count = u64::try_from(count).ok().filter(|n| *n <= MAX_GENERATION).ok_or_else(|| invalid("side count"))?;
            Ok(SideSeal { digest: digest.try_into().map_err(|_| invalid("side digest"))?, count })
        }).transpose()
    }

    fn check_ready(tx: &Transaction<'_>, store: &Scope, progress: &Progress) -> Result<()> {
        require(progress.boundary["phase"] == "ready", "side checkpoint phase")?;
        shadow::compare(tx, store, &progress.scope, Some(progress)).map(|_| ())
    }

    pub(super) fn audit(tx: &Transaction<'_>, observed: &source::Observation, cancel: &impl Fn() -> Result<()>) -> Result<SideSeal> {
        let binding = shadow::key(&observed.scope);
        let mut after = (String::new(),String::new());
        let mut count = 0u64;
        let mut sha = Sha256::new();
        sha.update(b"VSMIGRATION-V2-SIDES-1\n");
        loop {
            cancel()?;
            let next = legacy(tx, observed, (&after.0,&after.1))?;
            let retained = retained(tx, &binding, (&after.0,&after.1))?;
            let Some(next) = next else {
                require(retained.is_none(), "extra retained side row")?;
                break;
            };
            let row = next.row;
            require(retained.is_some_and(|item| item.row == row), "retained side inventory")?;
            sha.update(canonical_json(&json!([row.store,row.id,hash_hex::encode(&row.digest)]))?);
            sha.update(b"\n");
            count += 1;
            number(count)?;
            after = (row.store,row.id);
        }
        Ok(SideSeal { digest: sha.finalize().into(), count })
    }

    impl MigrationLibrary {
        /// Copy one real legacy side row. Interruption restarts at the last durable
        /// row; no JS payload is accepted as retained side evidence.
        pub(in crate::library) fn prepare_side_step(&mut self, access: &MigrationAccess<'_>, progress: &Progress) -> Result<bool> {
            let store = access.scope(MigrationAction::Stage)?;
            let tx = immediate(&mut self.conn)?;
            let scope = &progress.scope;
            let observed = source::current(&tx, &self.backup, access.project_id, scope)?;
            check_ready(&tx, &store, progress)?;
            let binding = shadow::key(scope);
            let previous: Option<(String,String)> = tx.query_row("SELECT store,id FROM migration_v2_side_cursor WHERE binding=?1",
                [&binding], |r| Ok((r.get(0)?,r.get(1)?))).optional().map_err(db)?;
            let (after_store,after_id) = previous.as_ref().map_or(("",""), |(store,id)| (store.as_str(),id.as_str()));
            let Some(SideCopy { row, body }) = legacy(&tx, &observed, (after_store,after_id))? else { return Ok(true) };
            tx.execute("INSERT INTO migration_v2_side_rows VALUES(?1,?2,?3,?4,?5)",
                params![binding,row.store,row.id,hash_hex::encode(&row.digest),encode(&body)?]).map_err(db)?;
            tx.execute("INSERT INTO migration_v2_side_cursor VALUES(?1,?2,?3)
                ON CONFLICT(binding) DO UPDATE SET store=excluded.store,id=excluded.id",
                params![binding,row.store,row.id]).map_err(db)?;
            tx.commit().map_err(db)?;
            Ok(false)
        }

        pub(in crate::library) fn side_rows(&mut self, access: &MigrationAccess<'_>, progress: &Progress,
            domain: SideDomain, after: Option<(&str,&str)>) -> Result<Vec<SideRow>> {
            let store = access.scope(MigrationAction::Read)?;
            let tx = self.conn.transaction().map_err(db)?;
            let observed = source::current(&tx, &self.backup, access.project_id, &progress.scope)?;
            check_ready(&tx, &store, progress)?;
            let mut after = after.map(|(store,id)| (store.to_owned(),id.to_owned())).unwrap_or_default();
            let mut out = Vec::new();
            for _ in 0..PAGE_LIMIT {
                let key = (&*after.0,&*after.1);
                let next = match domain {
                    SideDomain::Legacy => legacy(&tx, &observed, key)?,
                    SideDomain::Retained => retained(&tx, &shadow::key(&progress.scope), key)?,
                };
                let Some(next) = next else { break };
                after = (next.row.store.clone(),next.row.id.clone());
                out.push(next.row);
            }
            Ok(out)
        }

        /// Historical evidence route for already migrated projects. Runtime writes
        /// use a separate v3 domain; this lookup does not materialize a grant.
        pub(in crate::library) fn retained_side(&mut self, access: &MigrationAccess<'_>, store: &str, id: &str) -> Result<Option<Value>> {
            access.scope(MigrationAction::Read)?;
            let tx = self.conn.transaction().map_err(db)?;
            self.backup.recheck(&tx)?;
            let row: Option<(String,String)> = tx.query_row(
                "SELECT s.digest,s.body FROM migration_v2_receipts r JOIN migration_v2_side_ready seal USING(binding)
                 JOIN migration_v2_side_rows s USING(binding) WHERE r.project_id=?1 AND r.source_key=?2 AND s.store=?3 AND s.id=?4",
                params![access.project_id,self.backup.source_key,store,id], |r| Ok((r.get(0)?,r.get(1)?)),
            ).optional().map_err(db)?;
            row.map(|(hash,raw)| checked_copy(store.to_owned(),id.to_owned(),hash,raw).map(|row| row.body)).transpose()
        }
    }
}

mod source {
    use super::*;
    use rusqlite::{params, OptionalExtension};

    use crate::library::{project_protocol as protocol, project_sqlite};


    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub(in crate::library) struct RunGuard {
        pub(in crate::library) run_id: String,
        pub(in crate::library) run_version: u64,
        pub(in crate::library) archived: bool,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::library) struct SourceStamp {
        pub(in crate::library) source_key: String,
        pub(in crate::library) authority: &'static str,
        pub(in crate::library) head: Value,
        run: RunIndexes,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct RunIndexes {
        primary_key: Option<String>,
        by_project_version: Option<(String, u64)>,
        by_replay_guard: Option<(String, u64, String, u8)>,
        #[serde(skip_serializing_if = "Option::is_none")]
        row: Option<Value>,
    }

    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub(in crate::library) struct LegacyLink {
        pub(in crate::library) position: u64,
        pub(in crate::library) node_id: String,
        pub(in crate::library) parent: Option<String>,
        #[serde(with = "optional_hash")]
        pub(in crate::library) child_hash: Option<Hash>,
    }

    mod optional_hash {
        use super::*;
        pub(super) fn serialize<S: serde::Serializer>(input: &Option<Hash>, out: S) -> std::result::Result<S::Ok, S::Error> {
            input.as_ref().map(hash_hex::encode).serialize(out)
        }
        pub(super) fn deserialize<'de, D: serde::Deserializer<'de>>(input: D) -> std::result::Result<Option<Hash>, D::Error> {
            Option::<String>::deserialize(input)?.map(|value| {
                hash_hex::deserialize(serde::de::value::StringDeserializer::<D::Error>::new(value))
            }).transpose()
        }
    }

    #[derive(Clone, Copy)]
    pub(in crate::library) enum LegacyRow<'a> {
        Base(&'a str),
        Edit(&'a str),
        Payload(&'a str),
    }

    pub(in crate::library) struct LegacyWindow {
        pub(in crate::library) offset: u64,
        pub(in crate::library) total: u64,
        pub(in crate::library) bytes: Vec<u8>,
    }

    pub(super) struct Observation {
        pub(super) head: Value,
        pub(super) guard: Option<RunGuard>,
        pub(super) scope: MigrationScope,
        pub(super) tip: u64,
    }

    pub(super) fn count(value: &Value) -> Result<u64> {
        // v2 JSON permits ECMAScript's equivalent integer spelling 1.0.
        value.as_f64().filter(|n| n.fract() == 0.0 && (0.0..=MAX_GENERATION as f64).contains(n))
            .map(|n| n as u64).ok_or_else(|| invalid("legacy counter"))
    }

    fn expected(head: &Value) -> Result<ExpectedV2> {
        Ok(ExpectedV2 {
            generation: count(&head["generation"])?,
            base_id: text(&head["baseId"])?.into(),
            head_edit_id: optional_text(&head["headEditId"])?.map(str::to_owned),
            revision: count(&head["revision"])?,
            cursor: count(&head["cursor"])?,
            latest_edit_id: optional_text(&head["latestEditId"])?.map(str::to_owned),
            block_revision: count(&head["blockRevision"])?,
        })
    }

    pub(super) fn text(value: &Value) -> Result<&str> {
        value.as_str().filter(|id| !id.is_empty() && id.len() <= 512).ok_or_else(|| invalid("legacy ID"))
    }

    fn optional_text(value: &Value) -> Result<Option<&str>> {
        if value.is_null() { Ok(None) } else { text(value).map(Some) }
    }

    pub(super) fn guard_for(row: &Value, owner: &str, version: i64) -> Result<RunGuard> {
        let run = &row["run"];
        let version = positive(version)?;
        require(run["projectId"] == owner && count(&run["runVersion"])? == version
            && count(&run["schemaVersion"])? == 2
            && row.get("archived").is_none_or(Value::is_boolean) && row.get("archiveKey").is_none(), "workflow row")?;
        Ok(RunGuard {
            run_id: text(&run["runId"])?.to_owned(), run_version: version, archived: row["archived"] == true,
        })
    }

    fn run(conn: &Connection, project: &str) -> Result<(RunIndexes, Option<RunGuard>)> {
        let primary: Option<(String, i64, String, Option<String>)> = conn.query_row(
            "SELECT project_id,run_version,
                json_object('id', payload -> '$.id', 'archived', json(coalesce(payload -> '$.archived','false')),
                    'run',json_object('projectId',payload -> '$.run.projectId','runId',payload -> '$.run.runId',
                        'runVersion',payload -> '$.run.runVersion','schemaVersion',payload -> '$.run.schemaVersion')),
                json_type(payload,'$.archiveKey')
             FROM workflow_records WHERE store='workflowRuns' AND id=?1",
            [project], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        ).optional().map_err(db)?;
        let mut stmt = conn.prepare(
            "SELECT id,run_version FROM workflow_records INDEXED BY migration_v2_run_version
             WHERE store='workflowRuns' AND project_id=?1 LIMIT 2",
        ).map_err(db)?;
        let mut rows = stmt.query([project]).map_err(db)?;
        let version: Option<(String, i64)> = rows.next().map_err(db)?
            .map(|r| -> rusqlite::Result<_> { Ok((r.get(0)?, r.get(1)?)) }).transpose().map_err(db)?;
        require(rows.next().map_err(db)?.is_none(), "duplicate active workflow")?;
        let Some((owner, row_version, payload, unexpected_archive_key)) = primary else {
            require(version.is_none(), "workflow version without primary row")?;
            return Ok((RunIndexes { primary_key: None, by_project_version: None, by_replay_guard: None, row: None }, None));
        };
        let mut row: Value = decode(&payload)?;
        require(owner == project && row["id"] == project && version == Some((project.to_owned(), row_version))
            && unexpected_archive_key.is_none(),
            "workflow primary and version index")?;
        let guard = guard_for(&row, project, row_version)?;
        let archive_key = u8::from(guard.archived);
        let replay: Option<String> = conn.query_row(
            "SELECT id FROM workflow_records INDEXED BY migration_v2_run_guard
             WHERE store='workflowRuns' AND project_id=?1 AND run_version=?2
             AND json_extract(payload,'$.run.runId')=?3 AND (json_type(payload,'$.archived') IS 'true')=?4",
            params![project, row_version, guard.run_id, archive_key], |r| r.get(0),
        ).optional().map_err(db)?;
        require(replay.as_deref() == Some(project), "workflow replay guard index")?;
        row["archiveKey"] = json!(archive_key);
        Ok((RunIndexes {
            primary_key: Some(project.into()), by_project_version: Some((project.into(), guard.run_version)),
            by_replay_guard: Some((project.into(), guard.run_version, guard.run_id.clone(), archive_key)), row: Some(row),
        }, Some(guard)))
    }

    pub(super) fn switched(conn: &Connection, project: &str) -> Result<bool> {
        let (receipt, head): (bool, bool) = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM migration_v2_receipts WHERE project_id=?1),
                    EXISTS(SELECT 1 FROM project_heads_v3 WHERE project_id=?1)",
            [project], |r| Ok((r.get(0)?, r.get(1)?)),
        ).map_err(db)?;
        require(receipt == head, "project authority route")?;
        Ok(receipt)
    }

    fn stamp(conn: &Connection, backup: &schema::Backup, project: &str) -> Result<(SourceStamp, Option<RunGuard>)> {
        backup.recheck(conn)?;
        let authority = if switched(conn, project)? { "other" } else { "v2" };
        let head = project_sqlite::read_head(conn, project)?.unwrap_or(Value::Null);
        let (run, guard) = run(conn, project)?;
        Ok((SourceStamp { source_key: backup.source_key.clone(), authority, head, run }, guard))
    }

    fn edit(conn: &Connection, expected: &ExpectedV2, id: &str) -> Result<Value> {
        let payload: String = conn.query_row(
            "SELECT payload FROM project_edits WHERE id=?1 AND base_id=?2",
            params![id, expected.base_id], |r| r.get(0),
        ).optional().map_err(db)?.ok_or_else(|| invalid("legacy edit absent"))?;
        let row: Value = decode(&payload)?;
        protocol::validate_edit(&row)?;
        require(row["nodeId"] == id && row["baseId"] == expected.base_id, "legacy edit identity")?;
        Ok(row)
    }

    /// The history count and digest pass only needs the frozen edge metadata.
    pub(super) fn edit_edge(conn: &Connection, expected: &ExpectedV2, id: &str) -> Result<Value> {
        let projection: String = conn.query_row(
            "SELECT json_object('nodeId',payload -> '$.nodeId','baseId',payload -> '$.baseId',
                'parent',payload -> '$.parent','position',payload -> '$.position',
                'meta',json_object('marker',payload -> '$.meta.marker','title',payload -> '$.meta.title'))
             FROM project_edits WHERE id=?1 AND base_id=?2",
            params![id,expected.base_id], |r| r.get(0)).map_err(db)?;
        let row: Value = decode(&projection)?;
        require(row["nodeId"] == id && row["baseId"] == expected.base_id
            && (row["parent"].is_null() || row["parent"].is_string())
            && (row["meta"]["marker"].is_null() || row["meta"]["marker"].is_string()), "legacy structural edit identity")?;
        Ok(row)
    }

    fn tip(conn: &Connection, expected: &ExpectedV2) -> Result<u64> {
        let position = match &expected.latest_edit_id {
            Some(id) => {
                let position: String = conn.query_row(
                    "SELECT payload -> '$.position' FROM project_edits WHERE id=?1 AND base_id=?2",
                    params![id, expected.base_id], |r| r.get(0),
                ).map_err(db)?;
                count(&decode(&position)?)?
            }
            None => 0,
        };
        validate_tip(expected, position)?;
        Ok(position)
    }

    fn validate_tip(expected: &ExpectedV2, position: u64) -> Result<()> {
        require(position <= MAX_GENERATION, "legacy counter")?;
        require((position > 0) == expected.latest_edit_id.is_some(), "legacy tip ordinal")?;
        require(expected.cursor <= position
            && position <= expected.revision.saturating_sub(u64::from(expected.cursor < position)),
            "legacy cursor and latest")
    }

    fn observe_source(conn: &Connection, backup: &schema::Backup, project: &str)
        -> Result<(SourceStamp, Option<RunGuard>, ExpectedV2)> {
        let (stamp, guard) = stamp(conn, backup, project)?;
        if stamp.authority != "v2" || stamp.head.is_null() { return Err(STALE.into()); }
        let expected = expected(&stamp.head)?;
        Ok((stamp, guard, expected))
    }

    fn observed_scope(project: &str, stamp: &SourceStamp, guard: &Option<RunGuard>, expected: ExpectedV2)
        -> Result<MigrationScope> {
        let binding = digest("VSLEGACY-V2-SOURCE-1", &json!({
            "sourceKey": stamp.source_key, "head": stamp.head, "guard": guard
        }))?;
        Ok(MigrationScope { project_id: project.into(), binding, expected })
    }

    fn check_scope(observed: &MigrationScope, requested: &MigrationScope) -> Result<()> {
        if observed != requested { return Err(STALE.into()); }
        Ok(())
    }

    pub(super) fn observe(conn: &Connection, backup: &schema::Backup, project: &str) -> Result<Observation> {
        let (stamp, guard, expected) = observe_source(conn, backup, project)?;
        let tip = tip(conn, &expected)?;
        let scope = observed_scope(project, &stamp, &guard, expected)?;
        Ok(Observation { head: stamp.head, guard, scope, tip })
    }

    pub(super) fn current(conn: &Connection, backup: &schema::Backup, project: &str, scope: &MigrationScope) -> Result<Observation> {
        if project != scope.project_id { return Err(STALE.into()); }
        let observed = observe(conn, backup, project)?;
        check_scope(&observed.scope, scope)?;
        Ok(observed)
    }

    pub(super) fn current_cached(tx: &Transaction<'_>, backup: &schema::Backup, project: &str,
        requested: &MigrationScope, cache: &mut TipCache) -> Result<Observation> {
        let cached = cache.entry.take();
        if project != requested.project_id { return Err(STALE.into()); }
        let (stamp, guard, expected) = observe_source(tx, backup, project)?;
        let scope = observed_scope(project, &stamp, &guard, expected)?;
        check_scope(&scope, requested)?;

        // The fence read in stamp has already pinned the main database snapshot.
        // Read both versions in that snapshot, on the connection that owns the cache.
        let data_version = tx.query_row("PRAGMA main.data_version", [], |row| row.get(0)).map_err(db)?;
        let schema_version = tx.query_row("PRAGMA main.schema_version", [], |row| row.get(0)).map_err(db)?;
        let entry = if let Some(entry) = cached.filter(|entry| entry.source_key == stamp.source_key
            && entry.scope == scope && entry.data_version == data_version && entry.schema_version == schema_version) {
            validate_tip(&scope.expected, entry.position)?;
            entry
        } else {
            schema::barriers(tx, false)?;
            let position = tip(tx, &scope.expected)?;
            TipEntry { source_key: stamp.source_key, scope: scope.clone(), data_version, schema_version, position }
        };
        let tip = entry.position;
        cache.entry = Some(entry);
        Ok(Observation { head: stamp.head, guard, scope, tip })
    }

    fn binding(scope: &MigrationScope) -> String { hash_hex::encode(&scope.binding) }

    fn link_where(conn: &Connection, key: &str, query: &str, arg: &dyn rusqlite::ToSql) -> Result<Option<LegacyLink>> {
        let body: Option<String> = conn.query_row(query, params![key, arg], |r| r.get(0)).optional().map_err(db)?;
        body.as_deref().map(decode).transpose()
    }

    pub(super) fn link_at(conn: &Connection, scope: &MigrationScope, position: u64) -> Result<Option<LegacyLink>> {
        link_where(conn, &binding(scope), "SELECT body FROM migration_v2_links WHERE binding=?1 AND position=?2", &number(position)?)
            .and_then(|link| {
                require(link.as_ref().is_none_or(|row| row.position == position), "legacy link slot")?;
                Ok(link)
            })
    }

    pub(super) fn link_hash(scope: &MigrationScope, link: &LegacyLink) -> Result<Hash> {
        digest("VSLEGACY-V2-LINK-1", &json!([
            binding(scope), link.position, link.node_id, link.parent, link.child_hash.as_ref().map(hash_hex::encode)
        ]))
    }

    fn put_link(conn: &Connection, observed: &Observation, link: &LegacyLink) -> Result<()> {
        let scope = &observed.scope;
        let expected = &scope.expected;
        require((1..=observed.tip).contains(&link.position), "link position")?;
        let row = edit(conn, expected, &link.node_id)?;
        require(count(&row["position"])? == link.position && optional_text(&row["parent"])? == link.parent.as_deref()
            && (link.position == expected.cursor) == (Some(link.node_id.as_str()) == expected.head_edit_id.as_deref()),
            "legacy link and cursor")?;
        if link.position == observed.tip {
            require(link.child_hash.is_none() && Some(&link.node_id) == expected.latest_edit_id.as_ref(), "legacy tip")?;
        } else {
            let child = link_at(conn, scope, link.position + 1)?.ok_or_else(|| invalid("missing acknowledged child"))?;
            require(child.parent.as_deref() == Some(&link.node_id) && link.child_hash == Some(link_hash(scope, &child)?),
                "legacy child proof")?;
        }
        conn.execute(
            "INSERT INTO migration_v2_links VALUES(?1,?2,?3,?4) ON CONFLICT(binding,position) DO NOTHING",
            params![binding(scope), number(link.position)?, link.node_id, encode(link)?],
        ).map_err(db)?;
        require(link_at(conn, scope, link.position)?.as_ref() == Some(link), "legacy link replay")
    }

    fn allowed_edit(conn: &Connection, scope: &MigrationScope, id: &str) -> Result<bool> {
        if scope.expected.latest_edit_id.as_deref() == Some(id) { return Ok(true); }
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM migration_v2_links WHERE binding=?1 AND node_id=?2
                UNION ALL SELECT 1 FROM migration_v2_links WHERE binding=?1 AND position=(
                    SELECT min(position) FROM migration_v2_links WHERE binding=?1)
                    AND json_extract(body,'$.parent')=?2)",
            params![binding(scope), id], |r| r.get(0),
        ).map_err(db)?)
    }

    fn payload_kind(conn: &Connection, observation: &Observation, id: &str) -> Result<&'static str> {
        for (field,kind) in protocol::REFS {
            if observation.head[field] == id { return Ok(kind); }
        }
        let manifest = observation.head["assetsId"].as_str().ok_or_else(|| invalid("payload outside scope"))?;
        let owned: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM project_payloads AS p, json_each(p.payload,'$.value') AS member
                WHERE p.id=?1 AND p.kind='assets' AND p.payload ->> '$.id'=p.id AND p.payload ->> '$.kind'=p.kind
                AND json_type(p.payload,'$.value')='array' AND member.value=?2)",
            params![manifest,id], |r| r.get(0),
        ).map_err(db)?;
        require(owned, "payload outside scope")?;
        Ok("asset")
    }

    pub(super) fn read_row(conn: &Connection, observation: &Observation, input: LegacyRow<'_>) -> Result<Value> {
        let scope = &observation.scope;
        match input {
            LegacyRow::Base(id) => {
                require(id == scope.expected.base_id, "base outside scope")?;
                let row = project_sqlite::read_base(conn, id)?.ok_or_else(|| invalid("missing base"))?;
                require(row["baseId"] == id, "legacy base identity")?;
                Ok(row)
            }
            LegacyRow::Edit(id) => {
                require(allowed_edit(conn, scope, id)?, "edit outside retained path")?;
                edit(conn, &scope.expected, id)
            }
            LegacyRow::Payload(id) => project_sqlite::read_payload(conn, id, payload_kind(conn, observation, id)?),
        }
    }

    pub(super) fn window(conn: &Connection, observed: &Observation, input: LegacyRow<'_>, offset: u64, bytes: u32) -> Result<LegacyWindow> {
        require(bytes <= 1024 * 1024, "legacy read window")?;
        let expected = &observed.scope.expected;
        let (table, where_sql, slot, id) = match input {
            LegacyRow::Base(id) => {
                require(expected.base_id == id, "base outside scope")?;
                ("project_bases", "id=?1 AND payload ->> '$.baseId'=?2", expected.base_id.as_str(), id)
            }
            LegacyRow::Edit(id) => {
                require(allowed_edit(conn, &observed.scope, id)?, "edit outside retained path")?;
                ("project_edits", "id=?1 AND base_id=?2 AND payload ->> '$.nodeId'=?1 AND payload ->> '$.baseId'=?2",
                    expected.base_id.as_str(), id)
            }
            LegacyRow::Payload(id) => ("project_payloads",
                "id=?1 AND kind=?2 AND payload ->> '$.id'=?1 AND payload ->> '$.kind'=?2", payload_kind(conn, observed, id)?, id),
        };
        // Only the static identifiers and predicates above are interpolated.
        let query = format!("SELECT length(CAST(payload AS BLOB)),substr(CAST(payload AS BLOB),?3+1,?4)
            FROM {table} WHERE {where_sql}");
        let (total, data): (i64,Vec<u8>) = conn.query_row(&query, params![id,slot,number(offset)?,i64::from(bytes)],
            |r| Ok((r.get(0)?,r.get(1)?))).map_err(db)?;
        let total = positive(total)?;
        require(offset <= total && data.len() as u64 == (total - offset).min(u64::from(bytes)), "legacy read span")?;
        Ok(LegacyWindow { offset,total,bytes:data })
    }

    impl MigrationLibrary {
        pub(in crate::library) fn read_stamp(&mut self, access: &MigrationAccess<'_>) -> Result<SourceStamp> {
            access.scope(MigrationAction::Read)?;
            let tx = self.conn.transaction().map_err(db)?;
            stamp(&tx, &self.backup, access.project_id).map(|value| value.0)
        }

        pub(in crate::library) fn source_scope(&mut self, access: &MigrationAccess<'_>) -> Result<MigrationScope> {
            access.scope(MigrationAction::Read)?;
            let tx = self.conn.transaction().map_err(db)?;
            observe(&tx, &self.backup, access.project_id).map(|value| value.scope)
        }

        pub(in crate::library) fn read_legacy(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope,
            input: LegacyRow<'_>) -> Result<Value> {
            access.scope(MigrationAction::Read)?;
            let tx = self.conn.transaction().map_err(db)?;
            let observed = current(&tx, &self.backup, access.project_id, scope)?;
            read_row(&tx, &observed, input)
        }

        /// Bounded byte projection for the native transport. Offsets are UTF-8
        /// bytes in one SQLite row, so callers decode only after assembly.
        pub(in crate::library) fn legacy_window(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope,
            input: LegacyRow<'_>, offset: u64, bytes: u32) -> Result<LegacyWindow> {
            access.scope(MigrationAction::Read)?;
            let tx = self.conn.transaction().map_err(db)?;
            let observed = current_cached(&tx, &self.backup, access.project_id, scope, &mut self.tip_cache)?;
            window(&tx, &observed, input, offset, bytes)
        }

        pub(in crate::library) fn write_link(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope,
            link: &LegacyLink) -> Result<()> {
            access.scope(MigrationAction::Stage)?;
            let tx = immediate(&mut self.conn)?;
            let observed = current(&tx, &self.backup, access.project_id, scope)?;
            put_link(&tx, &observed, link)?;
            tx.commit().map_err(db)
        }

        pub(in crate::library) fn read_link(&mut self, access: &MigrationAccess<'_>, scope: &MigrationScope,
            position: u64) -> Result<Option<LegacyLink>> {
            access.scope(MigrationAction::Read)?;
            let tx = self.conn.transaction().map_err(db)?;
            current(&tx, &self.backup, access.project_id, scope)?;
            link_at(&tx, scope, position)
        }
    }
}

mod switch {
    use super::*;
    use crate::library::project_store::canonical::{parse_canonical_json, validate_head};
    use crate::library::project_store::frames::{verify_frame, RecordRef};
    use crate::library::project_store::codec::history::read_retained_history_step;
    use crate::library::project_store::codec::path::{decode_project_path_node, validate_project_path_jumps};
    use crate::library::project_store::frames::{MigrationCheckpoint, RecordTime, Seal, Stage};
    use crate::library::project_store::frames::catalog::FrozenOwners;
    use rusqlite::params;

    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub(in crate::library) struct Proof {
        pub(in crate::library) version: u8,
        pub(in crate::library) scope: MigrationScope,
        pub(in crate::library) head: Value,
        pub(in crate::library) guard: Option<source::RunGuard>,
        #[serde(with = "hash_hex")]
        pub(in crate::library) history_digest: Hash,
        #[serde(with = "hash_hex")]
        pub(in crate::library) side_digest: Hash,
        pub(in crate::library) side_count: u64,
        #[serde(with = "hash_hex")]
        pub(in crate::library) digest: Hash,
    }

    impl Proof {
        pub(super) fn digest(&self) -> Result<Hash> {
            digest("VSMIGRATION-V2-TO-V3-1", &json!({
                "version": self.version, "scope": self.scope, "head": self.head, "guard": self.guard,
                "historyDigest": hash_hex::encode(&self.history_digest),
                "sideDigest": hash_hex::encode(&self.side_digest), "sideCount": self.side_count,
            }))
        }
    }

    /// This evidence is constructed exclusively by verify_migration. It borrows
    /// no renderer-selected seal, physical path, or record inventory.
    pub(in crate::library) struct VerifiedMigration {
        proof: Proof,
        observed: MigrationCheckpoint,
        indexed: activation::IndexedActivation,
        side: sides::SideSeal,
    }

    /// Verify source equivalence before admitting the candidate for publication.
    /// Reads of typed references collect the closure for the durable v3 stage.
    pub(in crate::library) trait MigrationVerifier {
        fn independently_verify(&mut self, source: &AuditSource<'_, '_>, candidate: &Value) -> Result<Value>;

        /// Yield the completed audit's chronological native observations, including
        /// the base at ordinal zero and every redo edge.
        fn visit_activation_prefixes(&self, _visit: &mut dyn FnMut(ActivationPrefix) -> Result<()>) -> Result<()> { Ok(()) }
    }

    #[derive(Deserialize, Serialize)]
    pub(in crate::library) struct ActivationPrefix {
        pub(in crate::library) position: u64,
        pub(in crate::library) edit_id: Option<String>,
        pub(in crate::library) marker: Option<String>,
        pub(in crate::library) path: Option<RecordRef>,
        pub(in crate::library) root: RecordRef,
        pub(in crate::library) step: Option<RecordRef>,
        pub(in crate::library) checkpoint: Option<RecordRef>,
        pub(in crate::library) step_bytes: u64,
        pub(in crate::library) history_bytes: u64,
        pub(in crate::library) live_blocks: u64,
        pub(in crate::library) pages: u64,
        pub(in crate::library) entity_bytes: u64,
    }

    pub(super) fn activation_prefix(inventory: &Connection, position: u64) -> Result<Option<ActivationPrefix>> {
        shadow::indexed(inventory,"SELECT body FROM prefixes WHERE position=?1",[number(position)?])
    }

    pub(in crate::library) struct AuditSource<'a, 'db> {
        tx: &'a Transaction<'db>,
        store: &'a Scope,
        observed: &'a source::Observation,
        checkpoint: &'a MigrationCheckpoint,
        inventory: &'a Connection,
    }

    impl<'a, 'db> AuditSource<'a, 'db> {
        pub(in crate::library) fn source_head(&self) -> &Value { &self.observed.head }
        pub(in crate::library) fn scope(&self) -> &MigrationScope { &self.observed.scope }
        pub(in crate::library) fn latest_position(&self) -> u64 { self.observed.tip }
        pub(in crate::library) fn guard(&self) -> Option<&source::RunGuard> { self.observed.guard.as_ref() }

        pub(in crate::library) fn read_legacy(&self, row: LegacyRow<'_>) -> Result<Value> {
            source::read_row(self.tx, self.observed, row)
        }

        pub(in crate::library) fn legacy_window(&self, row: LegacyRow<'_>, offset: u64, bytes: u32) -> Result<LegacyWindow> {
            source::window(self.tx, self.observed, row, offset, bytes)
        }

        pub(in crate::library) fn legacy_link(&self, position: u64) -> Result<Option<LegacyLink>> {
            source::link_at(self.tx, self.scope(), position)
        }

        pub(in crate::library) fn node(&self, position: u64) -> Result<Option<Node>> {
            shadow::node_at(self.tx, self.scope(), position)
        }


        pub(in crate::library) fn probe_record(&self, reference: &RecordRef) -> Result<Vec<u8>> {
            let frame = records::read_migration_record(self.tx, self.store, self.checkpoint, reference)?;
            Ok(verify_frame(&frame, Some(reference))?.1)
        }

        pub(in crate::library) fn read_record(&self, reference: &RecordRef) -> Result<Vec<u8>> {
            let raw = self.probe_record(reference)?;
            self.inventory.execute("INSERT INTO admitted VALUES(?1,?2,?3) ON CONFLICT(hash) DO NOTHING",
                params![reference.hash.as_slice(),reference.record_type,reference.raw_bytes]).map_err(db)?;
            Ok(raw)
        }

        pub(in crate::library) fn lookup_workflow(&self, hash: &Hash) -> Result<RecordRef> {
            records::lookup_migration_workflow(self.tx, self.store, self.checkpoint, hash)
        }

    }

    pub(super) fn read_address(input: &Value) -> Result<RecordRef> {
        let address = RecordRef::deserialize(input).map_err(|_| invalid("record address"))?;
        address.validate()?;
        Ok(address)
    }

    fn ready_head<'a>(observed: &source::Observation, progress: &'a Progress) -> Result<&'a Value> {
        let head = &progress.boundary["head"];
        require(progress.version == 1 && progress.scope == observed.scope && progress.boundary["phase"] == "ready",
            "ready progress")?;
        require(source::count(&head["latestVersion"])? == observed.tip, "history step count differs from frozen v2")?;
        validate_head(head)?;
        let expected = &observed.scope.expected;
        let source_token = serde_json::to_value(expected).map_err(|_| invalid("source token"))?;
        let fields = source_token.as_object().ok_or_else(|| invalid("source token fields"))?;
        for (key,value) in fields {
            require(head[key] == *value, "v3 source token")?;
        }
        require(head["id"] == observed.scope.project_id && head["lineage"] == expected.base_id
            && encode(&head["summary"])? == encode(&observed.head["summary"])?,
            "v3 source identity and summary")?;
        Ok(head)
    }

    fn history(source: &AuditSource<'_, '_>, head: &Value, cancel: &impl Fn() -> Result<()>) -> Result<(Hash, FrozenOwners)> {
        let read = |wire: &Value| source.read_record(&read_address(wire)?);
        let refs = &head["refs"];
        // Head anchors are scoped before any native semantic decoder uses them.
        for name in ["base","baseMetadata","current","parts","workflow","attachments"] {
            if !refs[name].is_null() { read(&refs[name])?; }
        }
        let base_metadata = parse_canonical_json(&read(&refs["baseMetadata"])?)?;
        require(base_metadata.as_object().is_some_and(|fields| fields.len() == 6
            && ["formatVersion","kind","title","origin","parts","workflow"].iter().all(|key| fields.contains_key(*key)))
            && base_metadata["kind"] == "baseMetadata" && base_metadata["formatVersion"] == 3
            && base_metadata["origin"] == json!([0,0,0]), "legacy base metadata descriptor")?;
        for field in ["parts","workflow"] {
            if !base_metadata[field].is_null() {
                let reference = read_address(&base_metadata[field])?;
                require(reference.record_type == 10 && reference.raw_bytes > 0, "legacy base metadata reference")?;
            }
        }
        let mut history = digest("VSMIGRATION-V3-HISTORY-1", &json!([refs["base"],refs["baseMetadata"]]))?;
        let mut previous = Value::Null;
        let mut prior_id: Option<String> = None;
        let mut selected = Value::Null;
        let mut selected_root = refs["base"].clone();
        let mut tip_root = refs["base"].clone();
        let mut checkpoint = Value::Null;
        let mut touched = 0u64;
        let mut title = base_metadata["title"].as_str().ok_or_else(|| invalid("base title"))?.to_owned();
        let mut saw_retitle = false;
        let mut frozen = FrozenOwners::observe_base(source.tx, head, base_metadata, cancel)?;
        for position in 1..=source.latest_position() {
            cancel()?;
            let indexed = source.node(position)?.ok_or_else(|| invalid("missing v3 path index"))?;
            let link = source.legacy_link(position)?.ok_or_else(|| invalid("missing legacy path index"))?;
            let legacy = source::edit_edge(source.tx, &source.scope().expected, &link.node_id)?;
            let path_ref = json!(indexed.path);
            let point = decode_project_path_node(&path_ref, &read(&path_ref)?)?;
            let node = point.node();
            let expected_parent = prior_id.as_deref().unwrap_or(&source.scope().expected.base_id);
            require(node.position == position && node.node_id == indexed.id && indexed.id == link.node_id
                && node.base_id == source.scope().expected.base_id && node.parent_id == expected_parent
                && link.parent == prior_id && source::count(&legacy["position"])? == position
                && legacy["parent"].as_str() == prior_id.as_deref()
                && node.previous.as_ref().unwrap_or(&Value::Null) == &previous, "history source edge")?;
            validate_project_path_jumps(&point, &mut |wire| read(wire))?;
            let step = read_retained_history_step(&node.step, &mut |wire| read(wire))?;
            let entry = step.metadata().entry.as_ref();
            let marker = entry.and_then(|item| item.marker.as_deref());
            require(step.version() == position && step.metadata().id == node.node_id && step.metadata().parent_id == node.parent_id
                && marker == indexed.marker.as_deref() && marker == legacy["meta"]["marker"].as_str(),
                "history step identity and marker")?;
            if let Some(marker) = marker {
                let first: i64 = source.tx.query_row("SELECT position FROM migration_v2_markers WHERE binding=?1 AND marker=?2",
                    params![shadow::key(source.scope()),marker], |r| r.get(0)).map_err(db)?;
                let first = positive(first)?;
                require(first <= position && source.node(first)?.is_some_and(|row| row.marker.as_deref() == Some(marker)),
                    "history marker index")?;
            }
            let retitle = entry.and_then(|item| item.title.as_ref());
            if let Some(change) = retitle {
                require(legacy["meta"]["title"]["before"] == change.before && legacy["meta"]["title"]["after"] == change.after
                    && title == change.before, "history title change")?;
                saw_retitle = true;
                title.clone_from(&change.after);
            } else {
                require(legacy["meta"]["title"].is_null(), "missing history title change")?;
            }
            touched += u64::from(step.block_count() != 0);
            require(node.touched_count == touched && node.title == title, "history path counters and title")?;
            read(&node.root)?;
            if let Some(anchor) = &node.checkpoint {
                read(anchor)?;
                checkpoint = anchor.clone();
            }
            if position == source.scope().expected.cursor {
                selected = path_ref.clone();
                selected_root = node.root.clone();
                require(source.scope().expected.head_edit_id.as_deref() == Some(node.node_id.as_str()), "selected legacy edit")?;
            }
            tip_root = node.root.clone();
            prior_id = Some(node.node_id.clone());
            previous = path_ref;
            history = digest("VSMIGRATION-V3-EDGE-1", &json!([hash_hex::encode(&history),previous]))?;
            frozen.observe_node(source.tx, &node.node_id, cancel)?;
        }
        require(saw_retitle || Some(title.as_str()) == source.source_head()["summary"]["title"].as_str(),
            "unrenamed legacy base title")?;
        let expected = &source.scope().expected;
        let block_move = expected.cursor < source.latest_position() && tip_root != selected_root;
        let only_move = expected.cursor < source.latest_position() && expected.revision - source.latest_position() == 1;
        require(prior_id == expected.latest_edit_id && previous == refs["tip"] && selected == refs["cursorNode"]
            && selected_root == refs["current"] && checkpoint == head["checkpoint"]
            && expected.block_revision >= touched + u64::from(block_move)
            && expected.revision - expected.block_revision >= source.latest_position() - touched + u64::from(only_move && !block_move),
            "retained history anchors and revision bounds")?;
        Ok((history, frozen))
    }

    fn seal_sides(tx: &Transaction<'_>, scope: &MigrationScope, evidence: &sides::SideSeal) -> Result<()> {
        if let Some(seal) = sides::ready(tx, scope)? {
            return require(seal == *evidence, "existing side seal");
        }
        tx.execute("INSERT INTO migration_v2_side_ready VALUES(?1,?2,?3)",
            params![shadow::key(scope),evidence.digest.as_slice(),number(evidence.count)?]).map_err(db)?;
        Ok(())
    }

    impl MigrationLibrary {
        pub(in crate::library) fn receipt(&mut self, access: &MigrationAccess<'_>) -> Result<Option<Proof>> {
            access.scope(MigrationAction::Read)?;
            let tx = self.conn.transaction().map_err(db)?;
            self.backup.recheck(&tx)?;
            let proof: Option<Proof> = shadow::indexed(&tx,
                "SELECT proof FROM migration_v2_receipts WHERE project_id=?1 AND source_key=?2",
                params![access.project_id,self.backup.source_key])?;
            require(proof.is_some() == source::switched(&tx,access.project_id)?, "historical migration receipt route")?;
            if let Some(proof) = &proof {
                require(proof.version == 1 && proof.scope.project_id == access.project_id && proof.digest()? == proof.digest,
                    "historical migration receipt")?;
            }
            Ok(proof)
        }

        /// Perform expensive audits in a read snapshot. The temporary inventory
        /// is disk-backed and only contains exact records read by the native audit.
        pub(in crate::library) fn verify_migration(&mut self, access: &MigrationAccess<'_>, progress: &Progress,
            claimed: &Proof, verifier: &mut dyn MigrationVerifier, expires_at: i64,
            clock: impl Fn() -> Result<RecordTime>, cancel: impl Fn() -> Result<()>) -> Result<VerifiedMigration> {
            let store = access.scope(MigrationAction::Switch)?;
            self.backup.verify_file()?;
            while self.retire_activation_step(access, clock()?)? { cancel()?; }
            let temp = tempfile::tempdir().map_err(|err| err.to_string())?;
            let inventory = Connection::open(temp.path().join("migration-verified-membership.sqlite3")).map_err(db)?;
            inventory.execute_batch("CREATE TABLE admitted(hash BLOB PRIMARY KEY, type INTEGER NOT NULL, size INTEGER NOT NULL)
                WITHOUT ROWID; CREATE TABLE prefixes(position INTEGER PRIMARY KEY, body TEXT NOT NULL);
                BEGIN IMMEDIATE;").map_err(db)?;
            let (checkpoint, proof, side, frozen) = {
                let tx = self.conn.transaction().map_err(db)?;
                let observed = source::current(&tx, &self.backup, access.project_id, &progress.scope)?;
                let checkpoint = shadow::compare(&tx, &store, &progress.scope, Some(progress))?
                    .ok_or_else(|| invalid("unacknowledged ready progress"))?;
                let candidate = ready_head(&observed, progress)?;
                let audit = AuditSource { tx: &tx, store: &store, observed: &observed, checkpoint: &checkpoint, inventory: &inventory };
                let (history_digest, frozen) = history(&audit, candidate, &cancel)?;
                require(progress.boundary["historyDigest"] == hash_hex::encode(&history_digest), "computed history digest")?;
                let independent_head = verifier.independently_verify(&audit, candidate)?;
                require(encode(&independent_head)? == encode(candidate)?, "independently derived shadow head")?;
                let mut next = 0;
                verifier.visit_activation_prefixes(&mut |prefix| {
                    cancel()?;
                    require(prefix.position == next && prefix.position <= observed.tip, "audit prefix sequence")?;
                    inventory.execute("INSERT INTO prefixes VALUES(?1,?2)", params![number(next)?,encode(&prefix)?]).map_err(db)?;
                    next += 1;
                    Ok(())
                })?;
                require(next == observed.tip + 1 || (observed.tip == 0 && next == 0), "missing native prefix evidence")?;
                let side = sides::audit(&tx, &observed, &cancel)?;
                let mut proof = Proof { version: 1, scope: observed.scope, head: independent_head, guard: observed.guard,
                    history_digest, side_digest: side.digest, side_count: side.count, digest: [0; 32] };
                proof.digest = proof.digest()?;
                require(encode(&proof)? == encode(claimed)?, "native proof disagrees with converter")?;
                (checkpoint, proof, side, frozen)
            };
            inventory.execute_batch("COMMIT").map_err(db)?;
            let tx = immediate(&mut self.conn)?;
            source::current(&tx, &self.backup, access.project_id, &proof.scope)?;
            require(shadow::compare(&tx, &store, &proof.scope, Some(progress))?.as_ref() == Some(&checkpoint),
                "verified checkpoint changed")?;
            // The immutable retained rows already matched an independent scan.
            // Bind the completed row frontier so a raced insert cannot be sealed.
            let count: i64 = tx.query_row("SELECT count(*) FROM migration_v2_side_rows WHERE binding=?1",
                [shadow::key(&proof.scope)], |r| r.get(0)).map_err(db)?;
            require(count == number(side.count)?, "retained side frontier")?;
            seal_sides(&tx, &proof.scope, &side)?;
            tx.commit().map_err(db)?;
            let (stage, seal, anchor) = self.stage_verified(access, &store, &proof, &checkpoint, &inventory, expires_at, &clock, &cancel)?;
            let indexed = self.prepare_activation(access,&store,&proof,&checkpoint,stage,seal,anchor,&inventory,&frozen,&clock,&cancel)?;
            Ok(VerifiedMigration { proof, observed: checkpoint, indexed, side })
        }

        fn stage_verified(&mut self, access: &MigrationAccess<'_>, store: &Scope, proof: &Proof, checkpoint: &MigrationCheckpoint,
            inventory: &Connection, expires_at: i64, clock: &impl Fn() -> Result<RecordTime>, cancel: &impl Fn() -> Result<()>)
            -> Result<(Stage, Seal, RecordRef)> {
            let op = format!("migration-admitted:{}", hash_hex::encode(&proof.digest));
            let stage = records::begin_stage(&mut self.conn, store, &op, expires_at, clock()?)?;
            let (delta, packet) = shadow::control_frame("VSMIGRATION-NATIVE-ADMISSION-1", &json!(stage.stage_id))?;
            let anchor = verify_frame(&packet[4..], None)?.0;
            records::stage_records(&mut self.conn, store, &stage, &packet, clock()?)?;
            let mut query = inventory.prepare("SELECT hash,type,size FROM admitted ORDER BY hash").map_err(db)?;
            let mut rows = query.query([]).map_err(db)?;
            let mut packet = Vec::new();
            let mut frames = 0;
            while let Some(row) = rows.next().map_err(db)? {
                cancel()?;
                let address = RecordRef {
                    hash: row.get::<_,Vec<u8>>(0).map_err(db)?.try_into().map_err(|_| invalid("admitted hash"))?,
                    record_type: row.get(1).map_err(db)?, raw_bytes: row.get(2).map_err(db)?,
                };
                let frame = {
                    let tx = self.conn.transaction().map_err(db)?;
                    self.backup.recheck(&tx)?;
                    require(access.project_id == proof.scope.project_id, "admitted project")?;
                    records::read_migration_record(&tx, store, checkpoint, &address)?
                };
                if frames == PAGE_LIMIT || !packet.is_empty() && packet.len() + frame.len() + 4 > 4 * 1024 * 1024 {
                    records::stage_records(&mut self.conn, store, &stage, &packet, clock()?)?;
                    packet.clear();
                    frames = 0;
                }
                shadow::append_packet(&mut packet, &frame)?;
                frames += 1;
            }
            if !packet.is_empty() {
                records::stage_records(&mut self.conn, store, &stage, &packet, clock()?)?;
            }
            activation::stage_overlays(&mut self.conn,store,&proof.scope,&stage,clock,cancel)?;
            let seal = records::seal_stage(&mut self.conn, store, &stage, &delta, clock)?;
            Ok((stage,seal,anchor))
        }

        /// The only v2 -> v3 authority mutation. The typed admission is private
        /// to this module and its trusted full audit, and expires with its stage.
        pub(in crate::library) fn switch_authority(&mut self, access: &MigrationAccess<'_>, verified: VerifiedMigration,
            now: RecordTime) -> Result<Proof> {
            let store = access.scope(MigrationAction::Switch)?;
            self.backup.verify_file()?;
            let tx = immediate(&mut self.conn)?;
            access.scope(MigrationAction::Switch)?;
            let proof = verified.proof;
            let observed = source::current(&tx, &self.backup, access.project_id, &proof.scope)?;
            require(observed.guard == proof.guard &&
                shadow::stored(&tx, &store, &proof.scope)?.as_ref() == Some(&verified.observed)
                && sides::ready(&tx, &proof.scope)?.as_ref() == Some(&verified.side), "verified authority CAS")?;
            verified.indexed.publish(&tx,&self.backup,access,&store,&proof,now)?;
            tx.execute("DELETE FROM migration_v2_pending WHERE project_id=?1", [access.project_id]).map_err(db)?;
            records::clear_migration_checkpoint(&tx, &store, &verified.observed)?;
            tx.commit().map_err(db)?;
            Ok(proof)
        }
    }
}

pub(in crate::library) mod bridge {
    //! Scoped version-3 migration branch of the isolated library_records transport.
    //! A native dispatcher owns one session per authorized project and serializes its calls.

    use std::path::Path;
    use std::time::{SystemTime, UNIX_EPOCH};

    use rusqlite::Connection;
    use serde_json::{json, Value};

    use crate::library::project_store::migration::{
        Batch, MigrationAccess, MigrationAction, MigrationAuthority, MigrationLibrary, MigrationScope,
        MigrationVerifier, Progress, Proof, VerifiedMigration,
    };
    use crate::library::project_store::frames::Hash;
    use crate::library::project_store::frames::{RecordTime, Scope};
    use crate::library::{database_error, MAX_GENERATION};

    mod transfer {
        use sha2::{Digest, Sha256};

        use crate::library::project_store::frames::{Hash, HEADER_BYTES, MAX_FRAME_BYTES};
        use super::{invalid, require, wire, Result};

        #[derive(Clone, Copy, Eq, PartialEq)]
        struct Part {
            frame: u64,
            seq: u64,
            total: u64,
            offset: u64,
            bytes: Hash,
        }

        /// At most one physical frame and one receipt for a lost acknowledgement.
        #[derive(Default)]
        pub(super) struct Upload {
            frame: u64,
            total: u64,
            bytes: Vec<u8>,
            last: Option<Part>,
        }

        impl Upload {
            pub(super) fn is_partial(&self) -> bool { !self.bytes.is_empty() }

            pub(super) fn part(&mut self, frame: u64, seq: u64, total: u64, offset: u64, bytes: &[u8],
                stage: impl FnOnce(&[u8]) -> Result<()>) -> Result<u64> {
                wire::counter(frame)?;
                wire::segment(seq, offset)?;
                require((HEADER_BYTES as u64..=MAX_FRAME_BYTES as u64).contains(&total)
                    && offset < total && bytes.len() as u64 == (total - offset).min(wire::PART_BYTES as u64), "upload span")?;
                let part = Part { frame, seq, total, offset, bytes: Sha256::digest(bytes).into() };
                let next = offset + bytes.len() as u64;
                if self.last == Some(part) { return Ok(next); }
                require(frame == self.frame && offset == self.bytes.len() as u64
                    && (offset == 0 || total == self.total), "upload order")?;
                self.total = total;
                self.bytes.extend_from_slice(bytes);
                if next == total {
                    let next_frame = self.frame.checked_add(1).ok_or_else(|| invalid("upload frame sequence"))?;
                    if let Err(error) = stage(&self.bytes) {
                        self.bytes.truncate(offset as usize);
                        return Err(error);
                    }
                    self.bytes = Vec::new();
                    self.frame = next_frame;
                }
                self.last = Some(part);
                Ok(next)
            }
        }
    }
    mod wire {
        use std::io::{self, Write};

        use base64::{engine::general_purpose::STANDARD, Engine as _};
        use serde::{Deserialize, Deserializer, Serialize};
        use serde_json::{json, Value};

        use crate::library::project_store::migration::{IndexWrites, LegacyLink, LegacyRow, Progress, Proof, SideDomain, SideRow};
        use crate::library::project_store::frames::{hash_hex, Hash, RecordRef};
        use crate::library::MAX_GENERATION;
        use super::{invalid, require, Result};

        const MESSAGE_BYTES: usize = 1024 * 1024;
        // Leave room for the invoke protocol's own framing in addition to {request}.
        const ENVELOPE_BYTES: usize = 1024;
        const CONTROL_BYTES: usize = 64 * 1024;
        const SIDE_PAGE_LIMIT: usize = 64;
        pub(super) const PART_BYTES: usize = 512 * 1024;

        #[derive(Clone, Copy, Deserialize, Serialize)]
        #[serde(transparent)]
        pub(super) struct WireHash(#[serde(with = "hash_hex")] pub(super) Hash);

        #[derive(Clone, Copy, Deserialize, Serialize)]
        #[serde(rename_all = "camelCase")]
        pub(super) enum RowKind { Base, Edit, Payload }

        impl RowKind {
            pub(super) fn address(self, id: &str) -> LegacyRow<'_> {
                match self {
                    Self::Base => LegacyRow::Base(id),
                    Self::Edit => LegacyRow::Edit(id),
                    Self::Payload => LegacyRow::Payload(id),
                }
            }
        }

        #[derive(Clone, Copy, Deserialize)]
        #[serde(rename_all = "camelCase")]
        pub(super) enum Domain { Legacy, Retained }

        impl From<Domain> for SideDomain {
            fn from(domain: Domain) -> Self {
                match domain {
                    Domain::Legacy => Self::Legacy,
                    Domain::Retained => Self::Retained,
                }
            }
        }

        fn nullable<'de, D: Deserializer<'de>, T: Deserialize<'de>>(input: D) -> std::result::Result<Option<T>, D::Error> {
            Option::deserialize(input)
        }

        #[derive(Deserialize)]
        #[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
        pub(super) enum Request {
            ReadStamp {},
            Receipt {},
            LegacyPart {
                binding: WireHash, kind: RowKind, id: String, seq: u64, offset: u64,
                #[serde(deserialize_with = "nullable")] total: Option<u64>,
            },
            FramePart {
                binding: WireHash, #[serde(rename = "ref")] reference: RecordRef, seq: u64, offset: u64,
                #[serde(deserialize_with = "nullable")] total: Option<u64>,
            },
            ReadLink { binding: WireHash, position: u64 },
            WriteLink { binding: WireHash, #[serde(deserialize_with = "link")] link: LegacyLink },
            Progress { binding: WireHash },
            BeginBatch {
                binding: WireHash, attempt: u64,
                #[serde(deserialize_with = "nullable")] previous: Option<Progress>,
            },
            StagePart { batch: String, frame: u64, seq: u64, total: u64, offset: u64, data: String },
            ReleaseBatch { batch: String },
            Checkpoint { batch: String, next: Progress, writes: IndexWrites },
            WorkflowRef { binding: WireHash, hash: WireHash },
            BasePage { binding: WireHash, coords: [i64; 3] },
            BasePages { binding: WireHash, #[serde(deserialize_with = "nullable")] after: Option<[i64; 3]> },
            Node { binding: WireHash, position: u64 },
            HasNode { binding: WireHash, id: String },
            MarkerPosition { binding: WireHash, marker: String },
            Asset { binding: WireHash, offset: u64 },
            PrepareSides { binding: WireHash, sequence: u64 },
            SideRows {
                binding: WireHash, sequence: u64, domain: Domain,
                #[serde(deserialize_with = "nullable")] after: Option<(String, String)>,
            },
            Switch { progress: Progress, proof: Proof },
        }

        fn link<'de, D: Deserializer<'de>>(input: D) -> std::result::Result<LegacyLink, D::Error> {
            let value = Value::deserialize(input)?;
            if !fields(&value, &["position", "nodeId", "parent", "childHash"], &[]) {
                return Err(serde::de::Error::custom("invalid migration link fields"));
            }
            serde_json::from_value(value).map_err(serde::de::Error::custom)
        }

        impl Request {
            pub(super) fn parse(mut request: Value, project: &str) -> Result<Self> {
                budget(&request, MESSAGE_BYTES - ENVELOPE_BYTES - r#"{"request":}"#.len())?;
                let map = request.as_object_mut().ok_or_else(|| invalid("request"))?;
                require(map.remove("version").as_ref().and_then(Value::as_u64) == Some(3)
                    && map.remove("op").as_ref().and_then(Value::as_str) == Some("migration")
                    && map.remove("projectId").as_ref().and_then(Value::as_str) == Some(project), "route")?;
                serde_json::from_value(request).map_err(|_| invalid("request fields"))
            }
        }

        struct Budget(usize);

        impl Write for Budget {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                self.0 = self.0.checked_sub(bytes.len()).ok_or_else(|| io::Error::other("IPC size"))?;
                Ok(bytes.len())
            }

            fn flush(&mut self) -> io::Result<()> { Ok(()) }
        }

        fn budget(data: &impl Serialize, bytes: usize) -> Result<()> {
            serde_json::to_writer(Budget(bytes), data).map_err(|_| invalid("message size"))
        }

        pub(super) fn reply(data: impl Serialize) -> Result<Value> {
            budget(&data, MESSAGE_BYTES - ENVELOPE_BYTES)?;
            serde_json::to_value(data).map_err(|_| invalid("reply"))
        }

        pub(super) fn identity(id: &str) -> Result<()> {
            require(!id.is_empty() && id.len() <= 512, "row identity")
        }

        pub(super) fn side_identity(id: &str) -> Result<()> {
            // The legacy store's compound keys (e.g. workflow views) use this bound.
            require(!id.is_empty() && id.len() <= 8192, "side row identity")
        }

        pub(super) fn side_page(rows: Vec<SideRow>) -> Result<Value> {
            require(rows.len() <= SIDE_PAGE_LIMIT, "side page count")?;
            let count = rows.len();
            let mut remaining = MESSAGE_BYTES - ENVELOPE_BYTES - r#"{"rows":[],"more":false}"#.len();
            let mut page = Vec::with_capacity(count);
            for row in rows {
                side_identity(&row.id)?;
                let size = serde_json::to_vec(&row).map_err(|_| invalid("side row"))?.len() + 1;
                let Some(next) = remaining.checked_sub(size) else { break };
                remaining = next;
                page.push(row);
            }
            let more = page.len() < count || count == SIDE_PAGE_LIMIT;
            require(!more || !page.is_empty(), "side page size")?;
            reply(json!({"rows":page,"more":more}))
        }

        pub(super) fn counter(n: u64) -> Result<()> { require(n <= MAX_GENERATION, "counter") }

        pub(super) fn coords(values: [i64; 3]) -> Result<()> {
            require(values.iter().all(|n| (-(1_i64 << 49)..(1_i64 << 49)).contains(n)), "page coordinates")
        }

        fn fields(value: &Value, required: &[&str], optional: &[&str]) -> bool {
            let Some(object) = value.as_object() else { return false };
            required.iter().all(|key| object.contains_key(*key))
                && object.keys().all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
        }

        fn hash(value: &Value) -> bool {
            value.as_str().is_some_and(|text| text.len() == 64
                && text.bytes().all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f')))
        }

        fn uint(value: &Value) -> bool { value.as_u64().is_some_and(|n| n <= MAX_GENERATION) }

        fn id(value: &Value) -> bool { value.as_str().is_some_and(|s| identity(s).is_ok()) }

        fn title(value: &Value) -> bool { value.as_str().is_some_and(|s| s.len() <= 4096) }

        fn ref_type(value: &Value, kind: u16) -> bool {
            RecordRef::deserialize(value).is_ok_and(|reference| reference.record_type == kind && reference.validate().is_ok())
        }

        fn cursor(value: &Value) -> bool {
            fields(value, &["root", "path", "parts", "workflow"], &[]) && ref_type(&value["root"], 2)
                && ["path", "parts", "workflow"].iter().all(|field| value[*field].is_null() || ref_type(&value[*field], 10))
        }

        fn path(value: &Value) -> bool {
            let base = &value["base"];
            fields(value, &["base", "latest", "cursor", "checkpoint", "historyDigest"], &[])
                && fields(base, &["root", "metadata", "title"], &[])
                && ref_type(&base["root"], 2) && ref_type(&base["metadata"], 10) && title(&base["title"])
                && cursor(&value["latest"]) && (value["cursor"].is_null() || cursor(&value["cursor"]))
                && (value["checkpoint"].is_null() || ref_type(&value["checkpoint"], 7)) && hash(&value["historyDigest"])
        }

        fn replay(value: &Value, binding: &str) -> bool {
            fields(value, &["version", "binding", "tip", "consumed", "parent", "previous", "anchor"], &[])
                && value["version"] == 1 && value["binding"] == binding && uint(&value["tip"]) && uint(&value["consumed"])
                && (value["parent"].is_null() || id(&value["parent"]))
                && (value["previous"].is_null() || hash(&value["previous"]))
                && (value["anchor"].is_null() || hash(&value["anchor"]))
        }

        fn reverse(value: &Value, binding: &str) -> bool {
            fields(value, &["version", "binding", "tip", "position", "nodeId", "anchor"], &[])
                && value["version"] == 1 && value["binding"] == binding && uint(&value["tip"]) && uint(&value["position"])
                && id(&value["nodeId"]) && hash(&value["anchor"])
        }

        fn attachment(value: &Value, binding: &str) -> bool {
            fields(value, &["version", "binding", "ref", "asset"], &[]) && value["version"] == 1 && value["binding"] == binding
                && uint(&value["ref"]) && (value["asset"].is_null() || uint(&value["asset"]))
        }

        fn roles(value: &Value) -> bool {
            value.as_object().is_some_and(|roles| roles.iter().all(|(role, value)| match role.as_str() {
                "attachments" | "originals" | "sideRefs" => ref_type(value, 9),
                "assets" | "evidence" | "inspection" | "recipes" | "referenceAssets" | "skillSnapshots" | "workflowHistory"
                    | "workflowRun" | "siteLink" | "contextBundle" | "manifestExtras" => ref_type(value, 10),
                _ => false,
            }))
        }

        fn reason(value: &Value) -> bool {
            fields(value, &["code", "bytes", "limit", "rowId", "x", "y", "z"], &["version"])
                && value["code"] == "BLOCK_ENTITY_TOO_LARGE" && id(&value["rowId"])
                && uint(&value["bytes"]) && uint(&value["limit"]) && value.get("version").is_none_or(uint)
                && ["x", "y", "z"].iter().all(|axis| {
                    value[*axis].as_i64().is_some_and(|coordinate| coordinate.unsigned_abs() <= MAX_GENERATION)
                })
        }

        pub(super) fn progress(value: &Progress) -> Result<()> {
            budget(value, CONTROL_BYTES)?;
            counter(value.sequence)?;
            require(value.version == 1, "checkpoint version")?;
            let boundary = &value.boundary;
            let binding = hash_hex::encode(&value.scope.binding);
            let (required, optional): (&[&str], &[&str]) = match boundary["phase"].as_str() {
                Some("index") => (&["phase"], &["reverse", "baseTitle"]),
                Some("base") => (&["phase", "replay", "baseTitle", "offset", "pages"], &[]),
                Some("replay") => (&["phase", "replay", "path"], &[]),
                Some("attachments") => (&["phase", "path", "latestVersion", "roles", "assetCount"], &["attachment"]),
                Some("verifyBase" | "ready") => (&["phase", "head", "historyDigest"], &[]),
                Some("verify") => (&["phase", "head", "historyDigest", "replay", "path"], &[]),
                Some("verifyAttachments") => (&["phase", "head", "historyDigest", "path", "roles", "assetCount"], &["attachment"]),
                Some("readOnly") => (&["phase", "reason"], &[]),
                _ => return Err(invalid("checkpoint phase")),
            };
            require(fields(boundary, required, optional) && value.start.as_ref().is_none_or(|start| {
                fields(start, &["replay", "baseTitle"], &[]) && replay(&start["replay"], &binding) && title(&start["baseTitle"])
            }), "checkpoint fields")?;
            for (field, payload) in boundary.as_object().ok_or_else(|| invalid("checkpoint boundary"))? {
                let valid = match field.as_str() {
                    "phase" => true,
                    "baseTitle" => title(payload),
                    "reverse" => reverse(payload, &binding),
                    "replay" => replay(payload, &binding),
                    "attachment" => attachment(payload, &binding),
                    "path" => path(payload),
                    "roles" => roles(payload),
                    "head" => crate::library::project_store::canonical::validate_head(payload).is_ok(),
                    "historyDigest" => hash(payload),
                    "reason" => reason(payload),
                    "offset" | "pages" | "latestVersion" | "assetCount" => uint(payload),
                    _ => false,
                };
                require(valid, "checkpoint field value")?;
            }
            Ok(())
        }

        pub(super) fn proof(value: &Proof) -> Result<()> {
            budget(value, CONTROL_BYTES)?;
            counter(value.side_count)?;
            require(value.version == 1, "proof version")?;
            crate::library::project_store::canonical::validate_head(&value.head)
        }

        pub(super) fn segment(seq: u64, offset: u64) -> Result<()> {
            counter(offset)?;
            require(seq.checked_mul(PART_BYTES as u64) == Some(offset), "segment sequence")
        }

        pub(super) fn read_position(seq: u64, offset: u64, claimed: Option<u64>) -> Result<()> {
            segment(seq, offset)?;
            require(match claimed {
                Some(total) => seq != 0 && offset < total && total <= MAX_GENERATION,
                None => seq == 0,
            }, "read position")
        }

        pub(super) fn read_part(binding: WireHash, address: Value, seq: u64, offset: u64, claimed: Option<u64>,
            total: u64, bytes: &[u8]) -> Result<Value> {
            counter(total)?;
            require(offset < total && claimed.is_none_or(|claimed| claimed == total)
                && bytes.len() as u64 == (total - offset).min(PART_BYTES as u64), "read span")?;
            reply(json!({
                "binding":binding, "address":address, "seq":seq, "offset":offset, "total":total,
                "nextOffset":offset + bytes.len() as u64, "data":STANDARD.encode(bytes)
            }))
        }

        pub(super) fn decode(data: &str) -> Result<Vec<u8>> {
            require(!data.is_empty() && data.len() <= PART_BYTES.div_ceil(3) * 4, "segment size")?;
            let bytes = STANDARD.decode(data).map_err(|_| invalid("segment base64"))?;
            require(!bytes.is_empty() && bytes.len() <= PART_BYTES && STANDARD.encode(&bytes) == data, "canonical base64")?;
            Ok(bytes)
        }
    }


    use transfer::Upload;
    use wire::{reply, Request};

    type Result<T> = std::result::Result<T, String>;
    const STALE: &str = "STALE_V2_SOURCE";
    const MISSING_BATCH: &str = "Invalid native project migration missing resumable migration batch";
    const MISSING_LEASE: &str = "Project stage is missing, expired, or outside the scope";
    const UNEXTENDED: &str = "Project stage renewal must extend expiry";
    const LEASE_MS: i64 = 30 * 60 * 1000;
    const RENEW_MS: i64 = 60 * 1000;

    fn invalid(field: &str) -> String { format!("Invalid v3 migration bridge {field}") }

    fn require(condition: bool, field: &str) -> Result<()> {
        if condition { Ok(()) } else { Err(invalid(field)) }
    }

    /// Both values come from the native scheduler. IPC has no time or expiry fields.
    #[derive(Clone, Copy)]
    pub(in crate::library) struct MigrationTiming {
        pub(in crate::library) now: RecordTime,
        pub(in crate::library) lease_until: i64,
    }

    impl MigrationTiming {
        pub(in crate::library) fn now() -> Result<Self> {
            let millis = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| invalid("clock"))?.as_millis();
            let lease_until = i64::try_from(millis).ok().and_then(|ms| ms.checked_add(LEASE_MS))
                .filter(|expiry| u64::try_from(*expiry).is_ok_and(|n| n <= MAX_GENERATION))
                .ok_or_else(|| invalid("expiry"))?;
            Ok(Self { now: RecordTime::now()?, lease_until })
        }
    }

    pub(in crate::library) struct MigrationBridgeSession {
        library: MigrationLibrary,
        principal: String,
        project_id: String,
        state: State,
    }

    struct State {
        epoch: String,
        generation: u64,
        source: Option<MigrationScope>,
        active: Option<ActiveBatch>,
    }

    struct ActiveBatch {
        handle: String,
        attempt: u64,
        source: MigrationScope,
        previous: Option<Progress>,
        batch: Batch,
        renewed_through: i64,
        upload: Upload,
    }

    impl MigrationBridgeSession {
        /// Called only from trusted, isolated routing. Opening installs v2 write
        /// barriers at the fixed database filename in this native-selected root.
        pub(in crate::library) fn open_isolated(root: &Path, authority: &dyn MigrationAuthority, principal: &str,
            project_id: &str) -> Result<Self> {
            Self::bind(authority, principal, project_id, || MigrationLibrary::open_isolated(root))
        }

        pub(in crate::library) fn bind(authority: &dyn MigrationAuthority, principal: &str, project_id: &str,
            open: impl FnOnce() -> Result<MigrationLibrary>) -> Result<Self> {
            Scope::new(project_id, principal)?;
            authority.authorize(principal, project_id, MigrationAction::Read)?;
            authority.authorize(principal, project_id, MigrationAction::Stage)?;
            let epoch = Connection::open_in_memory().map_err(database_error)?
                .query_row("SELECT lower(hex(randomblob(32)))", [], |row| row.get(0)).map_err(database_error)?;
            Ok(Self {
                library: open()?,
                principal: principal.into(),
                project_id: project_id.into(),
                state: State { epoch, generation: 0, source: None, active: None },
            })
        }

        /// The dispatcher supplies live grants, an out-of-band cancellation probe,
        /// native time, and an independent semantic verifier. The publisher only
        /// receives native-admitted evidence and must commit the authoritative CAS.
        /// Use MigrationLibrary::switch_authority for the existing transaction.
        pub(in crate::library) fn invoke(&mut self, request: Value, authority: &dyn MigrationAuthority,
            timing: &dyn Fn() -> Result<MigrationTiming>, cancel: &dyn Fn() -> Result<()>,
            verifier: &mut dyn MigrationVerifier,
            publish: impl FnOnce(&mut MigrationLibrary, &MigrationAccess<'_>, VerifiedMigration, RecordTime) -> Result<Proof>)
            -> Result<Value> {
            let Self { library, principal, project_id, state } = self;
            let request = Request::parse(request, project_id)?;
            let access = MigrationAccess { authority, principal, project_id };
            authority.authorize(principal, project_id, request.action())?;
            cancel()?;
            match request {
                Request::Switch { progress, proof } => {
                    wire::progress(&progress)?;
                    wire::proof(&proof)?;
                    require(proof.scope == progress.scope && proof.scope.project_id == access.project_id, "switch scope")?;
                    if let Some(committed) = library.receipt(&access)? {
                        require(committed == proof, "historical receipt mismatch")?;
                        return reply(committed);
                    }
                    let verified = library.verify_migration(&access, &progress, &proof, verifier, timing()?.lease_until,
                        || timing().map(|time| time.now), cancel)?;
                    cancel()?;
                    let committed = publish(library, &access, verified, timing()?.now)?;
                    require(committed == proof && library.receipt(&access)?.as_ref() == Some(&committed), "durable switch receipt")?;
                    state.active = None;
                    state.source = None;
                    reply(committed)
                }
                _ => state.dispatch(library, &access, request, timing, cancel),
            }
        }
    }

    impl Request {
        fn action(&self) -> MigrationAction {
            match self {
                Self::BeginBatch { .. } | Self::StagePart { .. } | Self::ReleaseBatch { .. }
                    | Self::Checkpoint { .. } | Self::WriteLink { .. } | Self::PrepareSides { .. } => MigrationAction::Stage,
                Self::Switch { .. } => MigrationAction::Switch,
                _ => MigrationAction::Read,
            }
        }
    }

    impl State {
        fn scope(&mut self, library: &mut MigrationLibrary, access: &MigrationAccess<'_>, binding: Hash) -> Result<MigrationScope> {
            if let Some(scope) = self.source.as_ref().filter(|scope| scope.binding == binding) {
                return Ok(scope.clone());
            }
            let scope = library.source_scope(access)?;
            if scope.binding != binding { return Err(STALE.into()); }
            self.source = Some(scope.clone());
            Ok(scope)
        }

        fn begin(&mut self, library: &mut MigrationLibrary, access: &MigrationAccess<'_>, scope: MigrationScope,
            previous: Option<Progress>, attempt: u64, timing: MigrationTiming) -> Result<Value> {
            wire::counter(attempt)?;
            if let Some(progress) = &previous { wire::progress(progress)?; }
            require(library.progress(access, &scope)? == previous, "acknowledged batch boundary")?;
            if let Some(active) = self.active.as_mut().filter(|active| active.attempt == attempt) {
                require(active.source == scope && active.previous == previous, "batch attempt binding")?;
                active.renew(library, access, timing)?;
                return reply(&active.handle);
            }
            let batch = match library.resume_batch(access, &scope, previous.clone(), timing.now) {
                Ok(mut batch) => {
                    match library.renew_batch(access, &mut batch, timing.lease_until, timing.now) {
                        Ok(()) => batch,
                        Err(error) if error == UNEXTENDED => batch,
                        Err(error) if error == MISSING_LEASE =>
                            library.begin_batch(access, &scope, previous.clone(), timing.lease_until, timing.now)?,
                        Err(error) => return Err(error),
                    }
                }
                Err(error) if error == MISSING_BATCH || error == MISSING_LEASE || (error == STALE && previous.is_none()) =>
                    library.begin_batch(access, &scope, previous.clone(), timing.lease_until, timing.now)?,
                Err(error) => return Err(error),
            };
            self.generation = self.generation.checked_add(1).ok_or_else(|| invalid("batch generation"))?;
            let handle = format!("{}:{:016x}", self.epoch, self.generation);
            self.active = Some(ActiveBatch {
                handle: handle.clone(), attempt, source: scope, previous, batch,
                renewed_through: timing.lease_until, upload: Upload::default(),
            });
            reply(handle)
        }

        fn batch(&mut self, handle: &str) -> Result<&mut ActiveBatch> {
            self.active.as_mut().filter(|active| active.handle == handle).ok_or_else(|| invalid("batch handle"))
        }

        fn ready(&mut self, library: &mut MigrationLibrary, access: &MigrationAccess<'_>, binding: Hash,
            sequence: u64) -> Result<Progress> {
            wire::counter(sequence)?;
            let scope = self.scope(library, access, binding)?;
            library.progress(access, &scope)?
                .filter(|row| row.sequence == sequence && row.boundary["phase"] == "ready")
                .ok_or_else(|| invalid("ready boundary"))
        }

        fn dispatch(&mut self, library: &mut MigrationLibrary, access: &MigrationAccess<'_>, request: Request,
            timing: &dyn Fn() -> Result<MigrationTiming>, cancel: &dyn Fn() -> Result<()>) -> Result<Value> {
            match request {
                Request::ReadStamp {} => reply(library.read_stamp(access)?),
                Request::Receipt {} => reply(library.receipt(access)?),
                Request::LegacyPart { binding, kind, id, seq, offset, total } => {
                    wire::identity(&id)?;
                    wire::read_position(seq, offset, total)?;
                    let scope = self.scope(library, access, binding.0)?;
                    let window = library.legacy_window(access, &scope, kind.address(&id), offset, wire::PART_BYTES as u32)?;
                    require(window.offset == offset, "legacy offset")?;
                    wire::read_part(binding, json!({"kind":kind,"id":id}), seq, offset, total, window.total, &window.bytes)
                }
                Request::FramePart { binding, reference, seq, offset, total } => {
                    reference.validate()?;
                    wire::read_position(seq, offset, total)?;
                    let scope = self.scope(library, access, binding.0)?;
                    // Recheck storage membership on every call. The store verifies one bounded frame.
                    let frame = library.read_frame(access, &scope, &reference)?;
                    let at = usize::try_from(offset).map_err(|_| invalid("frame offset"))?;
                    let part = frame.get(at..frame.len().min(at.saturating_add(wire::PART_BYTES)))
                        .ok_or_else(|| invalid("frame offset"))?;
                    wire::read_part(binding, json!({"ref": reference}), seq, offset, total, frame.len() as u64, part)
                }
                Request::ReadLink { binding, position } => {
                    wire::counter(position)?;
                    let scope = self.scope(library, access, binding.0)?;
                    reply(library.read_link(access, &scope, position)?)
                }
                Request::WriteLink { binding, link } => {
                    wire::counter(link.position)?;
                    wire::identity(&link.node_id)?;
                    if let Some(parent) = &link.parent { wire::identity(parent)?; }
                    let scope = self.scope(library, access, binding.0)?;
                    library.write_link(access, &scope, &link)?;
                    reply(())
                }
                Request::Progress { binding } => {
                    let scope = self.scope(library, access, binding.0)?;
                    reply(library.progress(access, &scope)?)
                }
                Request::BeginBatch { binding, attempt, previous } => {
                    let scope = self.scope(library, access, binding.0)?;
                    self.begin(library, access, scope, previous, attempt, timing()?)
                }
                Request::StagePart { batch, frame, seq, total, offset, data } => {
                    let active = self.batch(&batch)?;
                    let time = timing()?;
                    active.renew(library, access, time)?;
                    let bytes = wire::decode(&data)?;
                    let lease = &active.batch;
                    let next = active.upload.part(frame, seq, total, offset, &bytes, |complete| {
                        cancel()?;
                        library.stage(access, lease, &[complete], time.now)
                    })?;
                    reply(json!({"batch":batch,"frame":frame,"seq":seq,"total":total,"offset":offset,"nextOffset":next}))
                }
                Request::ReleaseBatch { batch } => {
                    if self.active.as_ref().is_some_and(|active| active.handle == batch) {
                        self.active = None;
                    }
                    reply(())
                }
                Request::Checkpoint { batch, next, writes } => {
                    wire::progress(&next)?;
                    let active = self.batch(&batch)?;
                    require(!active.upload.is_partial(), "unfinished frame")?;
                    active.renew(library, access, timing()?)?;
                    library.checkpoint(access, &active.batch, &next, &writes, || timing().map(|time| time.now), cancel)?;
                    self.active = None;
                    reply(())
                }
                Request::WorkflowRef { binding, hash } => {
                    let scope = self.scope(library, access, binding.0)?;
                    reply(library.workflow_ref(access, &scope, &hash.0)?)
                }
                Request::BasePage { binding, coords } => {
                    wire::coords(coords)?;
                    let scope = self.scope(library, access, binding.0)?;
                    reply(library.base_page(access, &scope, coords)?)
                }
                Request::BasePages { binding, after } => {
                    if let Some(coords) = after { wire::coords(coords)?; }
                    let scope = self.scope(library, access, binding.0)?;
                    reply(library.base_pages(access, &scope, after)?)
                }
                Request::Node { binding, position } => {
                    wire::counter(position)?;
                    let scope = self.scope(library, access, binding.0)?;
                    reply(library.node(access, &scope, position)?)
                }
                Request::HasNode { binding, id } => {
                    wire::identity(&id)?;
                    let scope = self.scope(library, access, binding.0)?;
                    reply(library.has_node(access, &scope, &id)?)
                }
                Request::MarkerPosition { binding, marker } => {
                    wire::identity(&marker)?;
                    let scope = self.scope(library, access, binding.0)?;
                    reply(library.marker_position(access, &scope, &marker)?)
                }
                Request::Asset { binding, offset } => {
                    wire::counter(offset)?;
                    let scope = self.scope(library, access, binding.0)?;
                    reply(library.asset(access, &scope, offset)?)
                }
                Request::PrepareSides { binding, sequence } => {
                    let progress = self.ready(library, access, binding.0, sequence)?;
                    reply(library.prepare_side_step(access, &progress)?)
                }
                Request::SideRows { binding, sequence, domain, after } => {
                    if let Some((store, id)) = &after {
                        wire::identity(store)?;
                        wire::side_identity(id)?;
                    }
                    let progress = self.ready(library, access, binding.0, sequence)?;
                    let after = after.as_ref().map(|(store, id)| (store.as_str(), id.as_str()));
                    wire::side_page(library.side_rows(access, &progress, domain.into(), after)?)
                }
                Request::Switch { .. } => Err(invalid("dispatch")),
            }
        }
    }

    impl ActiveBatch {
        fn renew(&mut self, library: &mut MigrationLibrary, access: &MigrationAccess<'_>, time: MigrationTiming) -> Result<()> {
            if time.lease_until.saturating_sub(self.renewed_through) >= RENEW_MS {
                library.renew_batch(access, &mut self.batch, time.lease_until, time.now)?;
                self.renewed_through = time.lease_until;
            }
            Ok(())
        }
    }
}

pub(in crate::library) mod verify {
    //! Final-state equivalence for a frozen v2 project.

    use std::collections::HashSet;

    use super::{ActivationPrefix, AuditSource, LegacyRow, MigrationVerifier};
    use crate::library::{
        MAX_GENERATION,
        project_protocol::{validate_base, validate_edit},
        project_store::{
            canonical::{canonical_json, parse_canonical_json},
            codec::{
                history::{read_history_checkpoint, read_retained_history_step},
                pages::{read_page, walk_directory, ScopedRecordReader},
                path::{decode_project_path_node, validate_project_path_checkpoint, validate_project_path_step,
                    ProjectPathCheckpoint, ProjectPathPoint},
            },
            frames::{hash_hex, parts::read_project_named_parts, Hash, RecordRef},
            sides::workflow::read_workflow,
        },
    };
    use rusqlite::{params, Connection};
    use serde::Deserialize;
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};

    type Result<T> = std::result::Result<T, String>;
    type CheckCancel<'a> = dyn Fn() -> Result<()> + 'a;

    fn invalid(field: &str) -> String { format!("Invalid native migration equivalence: {field}") }
    fn require(condition: bool, field: &str) -> Result<()> {
        condition.then_some(()).ok_or_else(|| invalid(field))
    }
    fn sql(error: rusqlite::Error) -> String { format!("Native migration scratch: {error}") }
    fn text<'a>(value: &'a Value, field: &str) -> Result<&'a str> {
        value.as_str().ok_or_else(|| invalid(field))
    }
    fn count(value: &Value) -> Result<u64> {
        value.as_u64().filter(|n| *n <= MAX_GENERATION).ok_or_else(|| invalid("counter"))
    }
    fn integer(n: u64) -> Result<i64> {
        require(n <= MAX_GENERATION, "counter")?;
        i64::try_from(n).map_err(|_| invalid("SQLite counter"))
    }
    fn size(value: &Value) -> Result<[i64; 3]> {
        let [width,height,length] = ["width","height","length"].map(|key| integer(count(&value[key])?));
        Ok([width?,height?,length?])
    }
    fn address(wire: &Value) -> Result<RecordRef> {
        let reference = RecordRef::deserialize(wire).map_err(|_| invalid("record reference"))?;
        reference.validate()?;
        Ok(reference)
    }
    fn typed(wire: &Value, kind: u16) -> Result<RecordRef> {
        let reference = address(wire)?;
        require(reference.record_type == kind && reference.raw_bytes > 0, "record type and nonempty length")?;
        Ok(reference)
    }
    fn record_ref(kind: u16, bytes: &[u8]) -> Result<RecordRef> {
        let raw_bytes = u32::try_from(bytes.len()).map_err(|_| invalid("record length"))?;
        let hash = Sha256::new().chain_update(b"VSREC1").chain_update(kind.to_le_bytes())
            .chain_update(bytes).finalize().into();
        let reference = RecordRef { record_type: kind, raw_bytes, hash };
        reference.validate()?;
        Ok(reference)
    }
    fn read(source: &AuditSource<'_, '_>, reference: &Value) -> Result<Vec<u8>> {
        source.read_record(&address(reference)?)
    }
    fn workflow(source: &AuditSource<'_, '_>, hash: &Hash) -> Result<(RecordRef, Vec<u8>)> {
        let reference = source.lookup_workflow(hash)?;
        require(&reference.hash == hash && reference.record_type == 10, "scoped workflow address")?;
        Ok((reference, source.read_record(&reference)?))
    }

    struct Scratch {
        conn: Connection,
        _temp: tempfile::TempDir,
    }

    impl Scratch {
        fn new() -> Result<Self> {
            let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
            let conn = Connection::open(temp.path().join("migration-equivalence.sqlite3")).map_err(sql)?;
            conn.execute_batch(
                "PRAGMA temp_store=FILE;
                 CREATE TABLE cells(px INTEGER,py INTEGER,pz INTEGER,cell INTEGER,state TEXT NOT NULL,entity BLOB,
                   PRIMARY KEY(px,py,pz,cell)) WITHOUT ROWID;
                 CREATE TABLE writes(ordinal INTEGER PRIMARY KEY,px INTEGER,py INTEGER,pz INTEGER,cell INTEGER,
                   state TEXT,entity BLOB, UNIQUE(px,py,pz,cell));
                 CREATE TABLE markers(marker TEXT PRIMARY KEY) WITHOUT ROWID;
                 CREATE TABLE prefixes(position INTEGER PRIMARY KEY, body TEXT NOT NULL);
                 BEGIN IMMEDIATE;",
            ).map_err(sql)?;
            Ok(Self { conn, _temp: temp })
        }
    }


    pub(in crate::library) struct GeneralMigrationVerifier<'a> {
        cancel: &'a CheckCancel<'a>,
        completed: Option<Scratch>,
    }

    impl<'a> GeneralMigrationVerifier<'a> {
        pub(in crate::library) fn new(cancel: &'a CheckCancel<'a>) -> Self {
            Self { cancel, completed: None }
        }

        pub(super) fn visit_prefixes(&self, mut visit: impl FnMut(ActivationPrefix) -> Result<()>) -> Result<()> {
            let scratch = self.completed.as_ref().ok_or_else(|| invalid("no completed equivalence check"))?;
            let mut query = scratch.conn.prepare("SELECT body FROM prefixes ORDER BY position").map_err(sql)?;
            let mut rows = query.query([]).map_err(sql)?;
            while let Some(row) = rows.next().map_err(sql)? {
                (self.cancel)()?;
                let body: String = row.get(0).map_err(sql)?;
                visit(serde_json::from_str(&body).map_err(|_| invalid("prefix scratch row"))?)?;
            }
            Ok(())
        }
    }

    impl MigrationVerifier for GeneralMigrationVerifier<'_> {
        fn independently_verify(&mut self, source: &AuditSource<'_, '_>, candidate: &Value) -> Result<Value> {
            self.completed = None;
            (self.cancel)()?;
            let scratch = Scratch::new()?;
            let final_geometry = compare_final_blocks(source, candidate, &scratch, self.cancel)?;
            admit_history(source, candidate, final_geometry, &scratch, self.cancel)?;
            attachments::audit(source, &candidate["refs"]["attachments"], &scratch, self.cancel)?;
            self.completed = Some(scratch);
            Ok(candidate.clone())
        }

        fn visit_activation_prefixes(&self, visit: &mut dyn FnMut(ActivationPrefix) -> Result<()>) -> Result<()> {
            self.visit_prefixes(visit)
        }
    }

    fn compare_final_blocks(
        source: &AuditSource<'_, '_>, head: &Value, scratch: &Scratch, cancel: &CheckCancel<'_>,
    ) -> Result<cells::GeometryCounts> {
        let expected = &source.scope().expected;
        let historical = [MAX_GENERATION as i64; 3];
        let db = &scratch.conn;
        let base = cells::load(db, historical, true, cancel, |visit| {
            legacy::read_blocks(source, LegacyRow::Base(&expected.base_id), cancel, visit)
        })?;
        validate_base(&base)?;
        require(base["baseId"] == expected.base_id, "legacy base identity")?;
        // The v2 base plus writes through the selected cursor is the v2 scene.
        // Hash it once, independently of the v3 history step contents.
        for position in 1..=expected.cursor {
            cancel()?;
            let link = source.legacy_link(position)?.ok_or_else(|| invalid("missing legacy history step"))?;
            let edit = cells::load(db, historical, false, cancel, |visit| {
                legacy::read_blocks(source, LegacyRow::Edit(&link.node_id), cancel, visit)
            })?;
            validate_edit(&edit)?;
            cells::apply_writes(db)?;
        }
        let bounds = size(&head["summary"]["size"])?;
        let legacy = cells::legacy_hash(db, bounds, cancel)?;
        let mut read = |wire: &Value| { cancel()?; read(source, wire) };
        let (converted, counts) = cells::directory_hash(&head["refs"]["current"], bounds, &mut read, cancel)?;
        require(legacy == converted, "final block hash differs from frozen v2")?;
        Ok(counts)
    }

    fn save_prefix(db: &Connection, prefix: &ActivationPrefix) -> Result<()> {
        let body = serde_json::to_string(prefix).map_err(|_| invalid("prefix encoding"))?;
        db.execute("INSERT INTO prefixes VALUES(?1,?2)", params![integer(prefix.position)?, body]).map_err(sql)?;
        Ok(())
    }

    fn admit_directory(
        root: RecordRef, seen: &mut HashSet<Hash>, read: &mut ScopedRecordReader<'_>,
    ) -> Result<()> {
        if seen.insert(root.hash) {
            walk_directory(&json!(root), read, &mut |_, wire, read| {
                if seen.insert(typed(wire, 3)?.hash) {
                    read_page(wire, read)?;
                }
                Ok(())
            })?;
        }
        Ok(())
    }

    fn admit_workflow(source: &AuditSource<'_, '_>, hash: &str, seen: &mut HashSet<Hash>, cancel: &CheckCancel<'_>) -> Result<()> {
        let root = hash_hex::deserialize(Value::String(hash.to_owned())).map_err(|_| invalid("workflow hash"))?;
        if seen.insert(root) {
            read_workflow(hash, &mut |key| {
                cancel()?;
                let key = hash_hex::deserialize(Value::String(key.to_owned())).map_err(|_| invalid("workflow hash"))?;
                let (reference, raw) = workflow(source, &key)?;
                Ok((json!(reference), raw))
            })?;
        }
        Ok(())
    }

    fn admit_history(
        source: &AuditSource<'_, '_>, head: &Value, counts: cells::GeometryCounts, scratch: &Scratch, cancel: &CheckCancel<'_>,
    ) -> Result<()> {
        let refs = &head["refs"];
        let base = typed(&refs["base"], 2)?;
        let metadata = parse_canonical_json(&read(source, &refs["baseMetadata"])?)?;
        let base_path = json!({"baseId":source.scope().expected.base_id,"root":base,"title":metadata["title"],"checkpoint":null});
        let mut read_wire = |wire: &Value| { cancel()?; read(source, wire) };
        let mut seen = HashSet::new();
        admit_directory(base, &mut seen, &mut read_wire)?;
        let selected_bounds = size(&head["summary"]["size"])?;
        for (descriptor, bounds) in [(&metadata, [MAX_GENERATION as i64; 3]), (refs, selected_bounds)] {
            if !descriptor["parts"].is_null() {
                read_project_named_parts(&typed(&descriptor["parts"], 10)?, bounds, &mut |reference| {
                    cancel()?;
                    source.read_record(reference)
                })?;
            }
            if !descriptor["workflow"].is_null() {
                let reference = typed(&descriptor["workflow"], 10)?;
                require(source.lookup_workflow(&reference.hash)? == reference, "workflow reference")?;
                admit_workflow(source, &hash_hex::encode(&reference.hash), &mut seen, cancel)?;
            }
        }

        let cursor = source.scope().expected.cursor;
        let mut prefix = ActivationPrefix {
            position: 0, edit_id: None, marker: None, path: None, root: base, step: None, checkpoint: None,
            step_bytes: 0, history_bytes: 0, live_blocks: 0, pages: 0, entity_bytes: 0,
        };
        let mut previous = None;
        for position in 0..=source.latest_position() {
            cancel()?;
            if position != 0 {
                let indexed = source.node(position)?.ok_or_else(|| invalid("missing acknowledged v3 path"))?;
                let path = json!(indexed.path);
                let record = decode_project_path_node(&path, &read_wire(&path)?)?;
                let node = record.node();
                let step = read_retained_history_step(&node.step, &mut read_wire)?;
                validate_project_path_step(&base_path, previous.as_ref(), &record, &step.path_step())?;
                let root = typed(&node.root, 2)?;
                admit_directory(root, &mut seen, &mut read_wire)?;
                if let Some(delta) = &step.metadata().workflow {
                    for hash in [delta.before, delta.after] {
                        admit_workflow(source, &hash_hex::encode(&hash), &mut seen, cancel)?;
                    }
                }
                let checkpoint = node.checkpoint.as_ref().map(|wire| typed(wire, 7)).transpose()?;
                if let Some(checkpoint) = checkpoint {
                    let decoded = read_history_checkpoint(&json!(checkpoint), &mut read_wire)?;
                    let path_checkpoint = ProjectPathCheckpoint {
                        reference: decoded.reference().clone(), version: decoded.version(), id: decoded.metadata().id.clone(),
                        page_directory: decoded.page_directory().clone(), title: decoded.metadata().title.clone(),
                    };
                    let at = ProjectPathPoint {
                        token: json!({"position":position,"editId":node.node_id,"path":indexed.path}),
                        root: node.root.clone(), title: node.title.clone(), record: Some(record.clone()),
                    };
                    validate_project_path_checkpoint(&base_path, &at, &path_checkpoint)?;
                    admit_workflow(source, &hash_hex::encode(&decoded.metadata().workflow), &mut seen, cancel)?;
                }
                if let Some(marker) = indexed.marker.as_ref() {
                    scratch.conn.execute("INSERT OR IGNORE INTO markers VALUES(?1)", [marker]).map_err(sql)?;
                }
                let step_bytes = step.encoded_charge();
                let history_bytes = prefix.history_bytes.checked_add(step_bytes)
                    .filter(|&bytes| bytes <= MAX_GENERATION).ok_or_else(|| invalid("history byte count"))?;
                prefix = ActivationPrefix {
                    position, edit_id: Some(indexed.id), marker: indexed.marker, path: Some(indexed.path),
                    root, step: Some(typed(&node.step, 6)?), checkpoint, step_bytes, history_bytes,
                    live_blocks: 0, pages: 0, entity_bytes: 0,
                };
                previous = Some(record);
            }
            if position == cursor {
                prefix.live_blocks = counts.blocks;
                prefix.pages = counts.pages;
                prefix.entity_bytes = counts.entities;
            }
            save_prefix(&scratch.conn, &prefix)?;
        }
        Ok(())
    }

    mod attachments {
        use std::collections::{BTreeMap, BTreeSet};

        use crate::library::{
            project_protocol::validate_reference_assets,
            project_store::sides::{
                attachments::{read_project_attachment_descriptor, AttachmentRole},
                slots::{read_side_json, read_side_refs, visit_side_binary, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS},
            },
        };

        use super::*;

        type Hashes = BTreeSet<Hash>;

        fn hash(body: &Value) -> Result<Hash> {
            Ok(Sha256::digest(canonical_json(body)?).into())
        }

        fn linked(id: &str, category: &str, data: Value) -> Value {
            json!({"id":id,"category":category,"kind":"metadata","data":data})
        }

        fn role_value(reference: &Value, read: &mut ScopedRecordReader<'_>, tag: &str) -> Result<Value> {
            let mut envelope = read_side_json(reference, read, MAX_SIDE_EXPANDED_BYTES)?;
            legacy::fields(&envelope, &["kind", "value"], &[])?;
            require(envelope["kind"] == tag, "attachment envelope role")?;
            Ok(envelope["value"].take())
        }

        fn items_hashes(
            reference: RecordRef, role: AttachmentRole, read: &mut ScopedRecordReader<'_>,
            item_hash: &mut dyn FnMut(Value, &mut ScopedRecordReader<'_>) -> Result<Hash>,
        ) -> Result<Hashes> {
            let name = role.name();
            let items = match role {
                AttachmentRole::Originals | AttachmentRole::SideRefs => json!(reference),
                _ => {
                    let value = role_value(&json!(reference), read, &format!("project.{name}@1"))?;
                    legacy::fields(&value, &["items"], &[])?;
                    json!(typed(&value["items"], 9)?)
                }
            };
            let item_kind = format!("project.{name}.item@1");
            let mut hashes = Hashes::new();
            read_side_refs(&items, read, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS, Some(10), &mut |wire, _, read| {
                let item = role_value(wire, read, &item_kind)?;
                hashes.insert(item_hash(item, read)?);
                Ok(())
            })?;
            Ok(hashes)
        }

        fn binary_digest(reference: &Value, read: &mut ScopedRecordReader<'_>, limit: u64) -> Result<(u64, Hash)> {
            let mut digest = Sha256::new();
            let length = visit_side_binary(reference, read, limit, |chunk| { digest.update(chunk); Ok(()) })?;
            Ok((length, digest.finalize().into()))
        }

        fn original_hash(metadata: Value, (length, digest): (u64, Hash)) -> Result<Hash> {
            hash(&json!([metadata, length, hash_hex::encode(&digest)]))
        }

        fn asset_hashes(
            source: &AuditSource<'_, '_>, id: &str, scratch: &Scratch, cancel: &CheckCancel<'_>,
        ) -> Result<(Hashes, Hashes)> {
            let db = &scratch.conn;
            let mut hashes = Hashes::new();
            let mut links = Hashes::new();
            db.execute("DELETE FROM cells", []).map_err(sql)?;
            legacy::read_payload_rows(source, id, "assets", cancel, |offset, id| {
                let id = text(&id, "asset manifest item")?;
                let mut geometry = Vec::new();
                let payload = cells::load(db, [MAX_GENERATION as i64; 3], true, cancel, |visit| {
                    legacy::read_asset(source, id, cancel, visit, &mut |mut version| {
                        geometry.push(cells::legacy_hash(db, size(&version["size"])?, cancel)?);
                        version.as_object_mut().ok_or_else(|| invalid("legacy asset version"))?.remove("blocks");
                        db.execute("DELETE FROM cells", []).map_err(sql)?;
                        Ok(version)
                    })
                })?;
                require(payload["id"] == id && payload["kind"] == "asset", "legacy asset payload identity")?;
                let mut metadata = legacy::object(&payload["value"])?.clone();
                let versions = metadata.remove("versions").ok_or_else(|| invalid("legacy asset versions"))?;
                let rows = items(&versions)?;
                require(rows.len() == geometry.len() && !rows.is_empty(), "legacy asset version count")?;
                let lineage = metadata.get("id").and_then(Value::as_str).ok_or_else(|| invalid("asset lineage"))?;
                let title = metadata.get("title").and_then(Value::as_str).ok_or_else(|| invalid("asset title"))?;
                for (version, blocks) in rows.iter().zip(geometry) {
                    let body = expected_item(lineage, title, version)?;
                    hashes.insert(hash(&json!([body, hash_hex::encode(&blocks)]))?);
                }
                let kind = "legacy-v2-asset";
                links.insert(hash(&linked(&format!("{kind}:{offset}"), kind,
                    json!({"id":id,"asset":metadata,"versions":versions})))?);
                Ok(())
            })?;
            Ok((hashes, links))
        }

        fn asset_item_hash(mut item: Value, read: &mut ScopedRecordReader<'_>, cancel: &CheckCancel<'_>) -> Result<Hash> {
            let (blocks, counts) = cells::directory_hash(&item["pageDirectory"], size(&item)?, read, cancel)?;
            require(counts.blocks > 0 && count(&item["pageCount"])? == counts.pages, "converted asset dimensions and pages")?;
            let fields = item.as_object_mut().ok_or_else(|| invalid("converted asset item"))?;
            fields.remove("pageDirectory");
            fields.remove("pageCount");
            hash(&json!([item, hash_hex::encode(&blocks)]))
        }

        pub(super) fn audit(
            source: &AuditSource<'_, '_>, candidate: &Value, scratch: &Scratch, cancel: &CheckCancel<'_>,
        ) -> Result<()> {
            let descriptor = (!candidate.is_null()).then(|| typed(candidate, 10)).transpose()?;
            let mut read = |wire: &Value| { cancel()?; read(source, wire) };
            let mut roles: BTreeMap<_, _> = read_project_attachment_descriptor(descriptor, &mut read)?
                .iter().flat_map(|descriptor| descriptor.roles()).collect();
            let mut links = Hashes::new();
            let mut take = |role: AttachmentRole| {
                roles.remove(&role).ok_or_else(|| invalid(&format!("missing {} attachment role", role.name())))
            };
            let head = source.source_head();
            let summary = &head["summary"];
            let payload_refs = project(head, &["sourceId", "assetsId", "programStateId", "inspectionId", "referenceAssetsId"])?;
            if legacy::object(&payload_refs)?.values().any(|value| !value.is_null()) || payload_refs.get("referenceAssetsId").is_some() {
                let kind = "legacy-v2-payload-refs";
                links.insert(hash(&linked(kind, kind, payload_refs))?);
            }
            if let Some(id) = head["sourceId"].as_str() {
                let mut metadata = json!({"id":id,"primary":true});
                if let Some(format) = summary.get("sourceFormat") { metadata["format"] = format.clone(); }
                let expected = original_hash(metadata, original::digest(source, id, cancel)?)?;
                let role = AttachmentRole::Originals;
                let actual = items_hashes(take(role)?, role, &mut read, &mut |mut item, read| {
                    let bytes = item.as_object_mut().and_then(|fields| fields.remove("bytes"))
                        .ok_or_else(|| invalid("converted original bytes"))?;
                    original_hash(item, binary_digest(&bytes, read, MAX_SIDE_EXPANDED_BYTES)?)
                })?;
                require(actual == Hashes::from([expected]), "original attachment hashes differ")?;
            }
            if let Some(id) = head["assetsId"].as_str() {
                let (expected, asset_links) = asset_hashes(source, id, scratch, cancel)?;
                links.extend(asset_links);
                let role = AttachmentRole::Assets;
                let actual = items_hashes(take(role)?, role, &mut read, &mut |item, read| asset_item_hash(item, read, cancel))?;
                require(actual == expected, "asset attachment hashes differ")?;
            }
            if let Some(id) = head["programStateId"].as_str() {
                let mut expected = Hashes::new();
                let bounds = size(&summary["size"])?;
                legacy::read_payload_rows(source, id, "programState", cancel, |ordinal, row| {
                    let marker = text(&row["marker"], "legacy program marker")?;
                    let retained: bool = scratch.conn.query_row("SELECT EXISTS(SELECT 1 FROM markers WHERE marker=?1)", [marker],
                        |row| row.get(0)).map_err(sql)?;
                    if retained {
                        expected.insert(hash(&recipe::normalized(marker, &row["recipe"], bounds)?)?);
                    }
                    let kind = "legacy-v2-program-state";
                    links.insert(hash(&linked(&format!("{kind}:{ordinal}"), kind, json!({"payloadId":id,"record":row})))?);
                    Ok(())
                })?;
                let role = AttachmentRole::Recipes;
                let actual = items_hashes(take(role)?, role, &mut read, &mut |item, _| hash(&item))?;
                require(actual == expected, "recipe attachment hashes differ")?;
            }
            if let Some(id) = head["inspectionId"].as_str() {
                let row = legacy::read_value(source, LegacyRow::Payload(id), cancel)?;
                require(row["id"] == id && row["kind"] == "inspection", "legacy inspection identity")?;
                let normalized = normalized_inspection(&row["value"])?;
                let expected = hash(&normalized)?;
                if hash(&row["value"])? != expected {
                    let kind = "legacy-v2-inspection";
                    links.insert(hash(&linked(kind, kind, json!({"payloadId":id,"record":row["value"]})))?);
                }
                let actual = role_value(&json!(take(AttachmentRole::Inspection)?), &mut read, "project.inspection@1")?;
                require(hash(&actual)? == expected, "inspection attachment hash differs")?;
            }
            if let Some(id) = head["referenceAssetsId"].as_str() {
                let mut expected = Hashes::new();
                legacy::read_payload_rows(source, id, "referenceAssets", cancel, |_, row| {
                    let mut rows = Value::Array(vec![row]);
                    validate_reference_assets(&rows)?;
                    let metadata = &mut rows[0];
                    metadata.as_object_mut().ok_or_else(|| invalid("legacy reference image"))?.remove("base64");
                    expected.insert(hash(metadata)?);
                    Ok(())
                })?;
                let role = AttachmentRole::ReferenceAssets;
                let actual = items_hashes(take(role)?, role, &mut read, &mut |mut item, read| {
                    let bytes = item.as_object_mut().and_then(|fields| fields.remove("bytes"))
                        .ok_or_else(|| invalid("reference image bytes"))?;
                    let length = count(&item["byteLength"])?;
                    let digest = hash_hex::deserialize(&item["sha256"]).map_err(|_| invalid("reference image hash"))?;
                    require(binary_digest(&bytes, read, length)? == (length, digest), "reference image bytes differ")?;
                    hash(&item)
                })?;
                require(actual == expected, "reference image attachment hashes differ")?;
            }
            if !links.is_empty() {
                let role = AttachmentRole::SideRefs;
                let actual = items_hashes(take(role)?, role, &mut read, &mut |item, _| hash(&item))?;
                require(actual == links, "legacy attachment linkage hashes differ")?;
            }
            require(roles.is_empty(), "extra converted attachment roles")
        }
    }

    use legacy::{items, project};

    fn expected_item(id: &str, title: &str, version: &Value) -> Result<Value> {
        let number = count(&version["version"])?;
        require(number > 0, "legacy asset version")?;
        count(&version["created"])?;
        let [width,height,length] = size(&version["size"])?;
        let mut item = json!({
            "id":format!("{id}@{number}"), "title":title, "lineageId":id, "version":number, "created":version["created"],
            "width":width, "height":height, "length":length,
        });
        if let Some(source) = version.get("source").filter(|source| !source.is_null()) {
            legacy::object(source)?;
            for (key, projected) in [("assetId","sourceId"),("projectId","sourceProjectId"),
                ("projectTitle","sourceProjectTitle"),("version","sourceVersion")]
            {
                if let Some(value) = source.get(key) { item[projected] = value.clone(); }
            }
            for key in ["sourceId","sourceProjectId","sourceProjectTitle"] {
                if let Some(value) = item.get(key) {
                    let value = text(value,"asset source")?;
                    let limit = if key == "sourceProjectTitle" { 1024 } else { 512 };
                    require(!value.trim().is_empty() && value.encode_utf16().count() <= limit, "asset source identity")?;
                }
            }
            let extras = ["sourceProjectId","sourceProjectTitle","sourceVersion"];
            require(item.get("sourceId").is_some() || extras.iter().all(|key| item.get(*key).is_none()), "asset source tuple")?;
            if let Some(version) = item.get("sourceVersion") { require(count(version)? > 0, "asset source version")?; }
        }
        Ok(item)
    }

    fn coordinate(value: &Value) -> Result<Value> { project(value,&["x","y","z"]) }

    fn normalized_inspection(value: &Value) -> Result<Value> {
        let mut normalized = project(value,&["supplies","blocksPerMinute"])?;
        normalized["waypoints"] = Value::Array(items(&value["waypoints"])?.iter().map(|row| {
            let mut camera = project(row,&["id","name","projection","scale"])?;
            camera["eye"] = coordinate(&row["eye"])?;
            camera["target"] = coordinate(&row["target"])?;
            Ok(camera)
        }).collect::<Result<_>>()?);
        if let Some(spawn) = value.get("spawn") { normalized["spawn"] = project(spawn,&["x","y","z","facing"])?; }
        if let Some(route) = value.get("route") {
            normalized["route"] = Value::Array(items(route)?.iter().map(|row| {
                let mut stop = project(row,&["travel","hold","look","fov","label"])?;
                stop["position"] = coordinate(&row["position"])?;
                stop["target"] = coordinate(&row["target"])?;
                Ok(stop)
            }).collect::<Result<_>>()?);
        }
        Ok(normalized)
    }

    mod original {
        use std::io::{BufReader, Read};

        use base64::{engine::general_purpose::STANDARD, Engine as _};
        use sha2::{Digest, Sha256};

        use crate::library::project_store::migration::{AuditSource, LegacyRow};
        use crate::library::project_store::migration::verify::{
            invalid, legacy::RowReader, require, CheckCancel, Hash, Result,
        };

        fn byte(input: &mut impl Read) -> Result<Option<u8>> {
            let mut buf = [0];
            let count = input.read(&mut buf).map_err(|error| error.to_string())?;
            Ok((count != 0).then_some(buf[0]))
        }

        fn next(input: &mut impl Read) -> Result<Option<u8>> {
            while let Some(ch) = byte(input)? {
                if !matches!(ch,b' ' | b'\t' | b'\n' | b'\r') { return Ok(Some(ch)); }
            }
            Ok(None)
        }

        fn quoted(input: &mut impl Read) -> Result<String> {
            require(next(input)? == Some(b'"'), "legacy original field string")?;
            let mut raw = vec![b'"'];
            let mut escaped = false;
            loop {
                let ch = byte(input)?.ok_or_else(|| invalid("truncated legacy original field"))?;
                raw.push(ch);
                require(raw.len() <= 4096, "legacy original field length")?;
                if !escaped && ch == b'"' { break; }
                escaped = !escaped && ch == b'\\';
            }
            serde_json::from_slice(&raw).map_err(|_| invalid("legacy original field JSON"))
        }

        fn escaped_ascii(input: &mut impl Read) -> Result<u8> {
            let ch = byte(input)?.ok_or_else(|| invalid("truncated original escape"))?;
            if ch == b'/' { return Ok(ch); }
            require(ch == b'u', "legacy base64 escape")?;
            let mut scalar = 0u16;
            for _ in 0..4 {
                let char = char::from(byte(input)?.ok_or_else(|| invalid("truncated original Unicode escape"))?);
                scalar = scalar * 16 + char.to_digit(16).ok_or_else(|| invalid("legacy base64 Unicode digit"))? as u16;
            }
            u8::try_from(scalar).map_err(|_| invalid("legacy base64 ASCII"))
        }

        fn base64_digest(input: &mut impl Read) -> Result<(u64,Hash)> {
            require(next(input)? == Some(b'"'), "legacy original base64 string")?;
            let mut hash = Sha256::new();
            let mut length = 0u64;
            let mut data = [0;8192];
            let mut decoded = [0;6144];
            let mut used = 0;
            let mut padded = false;
            loop {
                let ch = byte(input)?.ok_or_else(|| invalid("truncated original base64"))?;
                let end = ch == b'"';
                if !end {
                    require(!padded, "legacy original base64 trailing bytes")?;
                    data[used] = if ch == b'\\' { escaped_ascii(input)? } else { ch };
                    used += 1;
                }
                if (end || used == data.len()) && used != 0 {
                    let count = STANDARD.decode_slice(&data[..used],&mut decoded).map_err(|_| invalid("legacy original base64"))?;
                    padded = data[used - 1] == b'=';
                    hash.update(&decoded[..count]);
                    length += count as u64;
                    used = 0;
                }
                if end { return Ok((length,hash.finalize().into())); }
            }
        }

        pub(super) fn digest(source: &AuditSource<'_, '_>, id: &str, cancel: &CheckCancel<'_>) -> Result<(u64,Hash)> {
            let mut input = BufReader::new(RowReader::new(source,LegacyRow::Payload(id),cancel));
            require(next(&mut input)? == Some(b'{'), "legacy original payload")?;
            let (mut owner,mut kind,mut bytes) = (None,None,None);
            for ordinal in 0..3 {
                if ordinal != 0 { require(next(&mut input)? == Some(b','), "legacy original fields")?; }
                let key = quoted(&mut input)?;
                require(next(&mut input)? == Some(b':'), "legacy original field delimiter")?;
                match key.as_str() {
                    "id" if owner.is_none() => owner = Some(quoted(&mut input)?),
                    "kind" if kind.is_none() => kind = Some(quoted(&mut input)?),
                    "value" if bytes.is_none() => bytes = Some(base64_digest(&mut input)?),
                    _ => return Err(invalid("legacy original fields")),
                }
            }
            require(next(&mut input)? == Some(b'}') && next(&mut input)?.is_none()
                && owner.as_deref() == Some(id) && kind.as_deref() == Some("source"), "legacy original row identity")?;
            bytes.ok_or_else(|| invalid("missing original bytes"))
        }
    }
    mod recipe {
        use std::collections::HashSet;

        use serde_json::{json, Value};

        use crate::library::project_store::frames::{hash_hex,Hash,RecordRef};
        use crate::library::project_store::codec::metadata::ProjectRecordMetadataReader;
        use crate::library::project_store::frames::parts::read_project_named_parts;
        use crate::library::project_store::migration::verify::{
            canonical_json, count, integer, invalid, legacy::{fields,items,object}, record_ref, require, text, Result,
        };

        fn position(point: &Value, size: [i64;3]) -> Result<[i64;3]> {
            fields(point,&["x","y","z"],&[])?;
            let [x,y,z] = ["x","y","z"].map(|key| integer(count(&point[key])?));
            let point = [x?,y?,z?];
            require(point.into_iter().zip(size).all(|(axis,extent)| axis < extent), "legacy recipe bounds")?;
            Ok(point)
        }

        fn bounds(value: &Value, size: [i64;3]) -> Result<()> {
            fields(value,&["from","to"],&[])?;
            let from = position(&value["from"],size)?;
            let to = position(&value["to"],size)?;
            require(from.into_iter().zip(to).all(|(min,max)| min <= max),"legacy recipe box order")
        }

        fn macro_plan(plan: &Value, guide: &str) -> Result<()> {
            // The U1 validator owns macro shape and the guide registry. The fixture
            // envelope is synthesized only to validate original v2 recipe data.
            let index = json!({"metadata":{"guides":plan["guides"],"macro":plan},"ownership":[],"externalOrder":[]});
            let mut raw = b"WFI1".to_vec();
            raw.extend(canonical_json(&index)?);
            let workflow = record_ref(10,&raw)?;
            let metadata = canonical_json(&json!({
                "kind":"baseMetadata","formatVersion":3,"origin":[0,0,0],"title":"Recipe",
                "parts":null,"workflow":workflow,
            }))?;
            let descriptor = record_ref(10,&metadata)?;
            let mut read = |reference: &RecordRef| {
                require(*reference == descriptor,"legacy recipe metadata edge")?;
                Ok(metadata.clone())
            };
            let mut lookup = |key: &Hash| {
                require(*key == workflow.hash,"legacy recipe workflow edge")?;
                Ok((workflow,raw.clone()))
            };
            let mut parts = read_project_named_parts;
            // Matches readScopedProgramOptions' maxPlotAxis for the replayable
            // macro inputs, independently of the historical project's current size.
            let dimensions = json!({"width":768,"height":768,"length":768});
            let empty = record_ref(2,&[0;5])?;
            let base = json!({"baseId":"recipe","root":empty,"title":"Recipe","checkpoint":null});
            ProjectRecordMetadataReader::new(&dimensions,&mut read,&mut lookup,&mut parts)?.read_base(&base,descriptor)?;
            let guides = items(&plan["guides"])?;
            require(guides.iter().any(|item| item["guideId"] == guide), "legacy recipe target guide")
        }

        fn options(input: &Value) -> Result<Value> {
            fields(input,&[],&["autoConnect","allowOverwriteUnowned","macro","guideId","materials"])?;
            let raw = canonical_json(input)?;
            let json = std::str::from_utf8(&raw).map_err(|_| invalid("legacy recipe options UTF-8"))?;
            require(json.encode_utf16().count() <= 160_000, "legacy recipe options text")?;
            let mut value = input.clone();
            for key in ["autoConnect","allowOverwriteUnowned"] {
                let flag = input.get(key).map(|value| value.as_bool().ok_or_else(|| invalid("legacy recipe flag"))).transpose()?;
                value[key] = Value::Bool(flag.unwrap_or(false));
            }
            match (input.get("macro"),input.get("guideId")) {
                (Some(plan),Some(guide)) => macro_plan(plan,text(guide,"legacy recipe guide")?)?,
                (None,None) => {},
                _ => return Err(invalid("legacy recipe macro and guide pair")),
            }
            if let Some(materials) = input.get("materials") {
                let materials = object(materials)?;
                require(materials.len() <= 64,"legacy recipe material count")?;
                for (role,state) in materials {
                    let role = role.strip_prefix('@').ok_or_else(|| invalid("legacy recipe material role"))?;
                    require((1..=48).contains(&role.len()) && role.as_bytes()[0].is_ascii_lowercase()
                        && role.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_-".contains(&byte)),
                        "legacy recipe material role")?;
                    let state = text(state,"legacy recipe material state")?;
                    require(state.encode_utf16().count() <= 512 && !state.contains('\0'), "legacy recipe material state")?;
                    let name = state.split('[').next().unwrap_or_default();
                    let (namespace,path) = name.split_once(':').ok_or_else(|| invalid("legacy recipe material namespace"))?;
                    let name_char = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_.-".contains(&b);
                    require(!namespace.is_empty() && namespace.bytes().all(name_char) && !path.is_empty()
                        && path.bytes().all(|byte| name_char(byte) || byte == b'/'), "legacy recipe material name")?;
                }
            }
            Ok(value)
        }

        pub(super) fn normalized(marker: &str, source: &Value, size: [i64;3]) -> Result<Value> {
            let digest = marker.strip_prefix("program-").ok_or_else(|| invalid("legacy recipe marker"))?;
            hash_hex::deserialize(Value::String(digest.into())).map_err(|_| invalid("legacy recipe marker digest"))?;
            fields(source,&["code","seed","parts"],&["source","engine","catalogHash","options"])?;
            let code = text(&source["code"],"legacy recipe code")?;
            require(!code.trim().is_empty() && code.encode_utf16().count() <= 160_000
                && count(&source["seed"])? <= u64::from(u32::MAX),"legacy recipe code or seed")?;
            let parts = items(&source["parts"])?;
            require(parts.len() <= 256,"legacy recipe parts count")?;
            let mut names = HashSet::new();
            for part in parts {
                fields(part,&["name","bounds","writes"],&["own"])?;
                let name = text(&part["name"],"legacy recipe part name")?;
                require(name.encode_utf16().count() <= 240 && names.insert(name)
                    && name.split('/').all(|segment| !segment.is_empty() && segment.trim() == segment && segment.encode_utf16().count() <= 80)
                    && count(&part["writes"])? > 0, "legacy recipe part shape")?;
                bounds(&part["bounds"],size)?;
                if let Some(own) = part.get("own") { bounds(own,size)?; }
            }
            let mut result = source.clone();
            if source["source"] == "program" {
                require(source["engine"] == "scoped_v2","legacy recipe engine")?;
                hash_hex::deserialize(&source["catalogHash"]).map_err(|_| invalid("legacy recipe catalog hash"))?;
                result["options"] = options(&source["options"])?;
            } else {
                require(source.get("source").is_none_or(|value| value == "gmv1")
                    && ["engine","catalogHash","options"].iter().all(|key| source.get(key).is_none()),"legacy recipe source")?;
            }
            Ok(json!({"marker":marker,"recipe":result}))
        }
    }


    mod cells {
        use rusqlite::{params, Connection};
        use serde_json::Value;

        use crate::library::project_store::codec::pages::{read_page, walk_directory, ScopedRecordReader};
        use super::legacy::Block;
        use super::{require, sql, CheckCancel, Result};
        use sha2::{Digest, Sha256};

        const AIR: &str = "minecraft:air";

        fn state_valid(state: &str) -> bool {
            let (name, properties) = state.split_once('[').map_or((state, None), |(n, p)| (n, Some(p)));
            let Some((namespace, path)) = name.split_once(':') else { return false };
            let ident = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_.-".contains(&byte);
            let property = |key: &str| !key.is_empty() && !key.chars().any(|ch| {
                (ch.is_whitespace() && ch != '\u{85}') || matches!(ch, '\u{feff}' | '=' | '[' | ']' | ',')
            });
            !namespace.is_empty() && namespace.bytes().all(ident)
                && !path.is_empty() && path.bytes().all(|byte| ident(byte) || byte == b'/')
                && properties.is_none_or(|props| props.strip_suffix(']').is_some_and(|props| {
                    props.split(',').all(|pair| pair.split_once('=').is_some_and(|(key, value)| property(key) && property(value)))
                }))
        }

        fn slot([x,y,z]: [i64;3]) -> ([i64;3], i64) {
            ([x / 16, y / 16, z / 16], (y % 16) * 256 + (z % 16) * 16 + x % 16)
        }

        pub(super) fn load(
            db: &Connection, bounds: [i64; 3], base: bool, cancel: &CheckCancel<'_>,
            input: impl FnOnce(&mut dyn FnMut(Block) -> Result<()>) -> Result<Value>,
        ) -> Result<Value> {
            let query = if base { "INSERT INTO cells VALUES(?1,?2,?3,?4,?5,?6)" }
                else { "INSERT INTO writes(px,py,pz,cell,state,entity) VALUES(?1,?2,?3,?4,?5,?6)" };
            let mut put = db.prepare_cached(query).map_err(sql)?;
            input(&mut |block| {
                cancel()?;
                let point = [block.x, block.y, block.z];
                require(point.into_iter().zip(bounds).all(|(axis, limit)| axis >= 0 && axis < limit), "legacy block bounds")?;
                let solid = block.state != AIR;
                require(state_valid(&block.state) && (solid || !base && block.entity.is_none()), "legacy block state")?;
                let ([px,py,pz], index) = slot(point);
                // A duplicate position is source corruption, including repeated air.
                put.execute(params![px,py,pz,index,solid.then_some(block.state),block.entity]).map_err(sql)?;
                Ok(())
            })
        }

        pub(super) struct GeometryCounts {
            pub(super) pages: u64,
            pub(super) blocks: u64,
            pub(super) entities: u64,
        }

        fn hash_cell(
            digest: &mut Sha256, page: [i64; 3], index: u16, state: &str, entity: Option<&[u8]>, bounds: [i64; 3],
        ) -> Result<()> {
            let offsets = [index & 15, index >> 8, (index >> 4) & 15];
            for ((axis, offset), bound) in page.into_iter().zip(offsets).zip(bounds) {
                let coordinate = axis * 16 + i64::from(offset);
                require((0..bound).contains(&coordinate), "final block outside project size")?;
                digest.update(coordinate.to_le_bytes());
            }
            digest.update((state.len() as u64).to_le_bytes());
            digest.update(state.as_bytes());
            digest.update([u8::from(entity.is_some())]);
            if let Some(entity) = entity {
                digest.update((entity.len() as u64).to_le_bytes());
                digest.update(entity);
            }
            Ok(())
        }

        pub(super) fn legacy_hash(db: &Connection, bounds: [i64; 3], cancel: &CheckCancel<'_>) -> Result<super::Hash> {
            let mut digest = Sha256::new_with_prefix(b"VSMIGRATION-BLOCKS-1");
            let mut query = db.prepare("SELECT px,py,pz,cell,state,entity FROM cells ORDER BY px,py,pz,cell").map_err(sql)?;
            let mut rows = query.query([]).map_err(sql)?;
            while let Some(row) = rows.next().map_err(sql)? {
                cancel()?;
                let page = [row.get(0).map_err(sql)?, row.get(1).map_err(sql)?, row.get(2).map_err(sql)?];
                let state: String = row.get(4).map_err(sql)?;
                let entity: Option<Vec<u8>> = row.get(5).map_err(sql)?;
                hash_cell(&mut digest, page, row.get(3).map_err(sql)?, &state, entity.as_deref(), bounds)?;
            }
            Ok(digest.finalize().into())
        }

        pub(super) fn directory_hash(
            root: &Value, bounds: [i64; 3], read: &mut ScopedRecordReader<'_>, cancel: &CheckCancel<'_>,
        ) -> Result<(super::Hash, GeometryCounts)> {
            let mut digest = Sha256::new_with_prefix(b"VSMIGRATION-BLOCKS-1");
            let mut counts = GeometryCounts { pages: 0, blocks: 0, entities: 0 };
            let pages = walk_directory(root, read, &mut |coords, reference, read| {
                cancel()?;
                let page = read_page(reference, read)?;
                for (index, state) in page.state_ids().iter().enumerate() {
                    if *state != 0 {
                        let state = &page.palette()[usize::from(*state) - 1];
                        hash_cell(&mut digest, coords, index as u16, state, page.entity_at(index), bounds)?;
                    }
                }
                counts.blocks += page.non_empty_count() as u64;
                counts.entities += page.entity_bytes() as u64;
                Ok(())
            })?;
            counts.pages = pages as u64;
            Ok((digest.finalize().into(), counts))
        }

        pub(super) fn apply_writes(db: &Connection) -> Result<()> {
            db.execute_batch(
                "DELETE FROM cells WHERE (px,py,pz,cell) IN (SELECT px,py,pz,cell FROM writes WHERE state IS NULL);
                 INSERT INTO cells SELECT px,py,pz,cell,state,entity FROM writes WHERE state IS NOT NULL
                   ON CONFLICT(px,py,pz,cell) DO UPDATE SET state=excluded.state,entity=excluded.entity;
                 DELETE FROM writes;",
            ).map_err(sql)
        }


    }

    mod legacy {
        use std::fmt;
        use std::io::{self, Read};

        use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
        use serde::{Deserialize, Deserializer};
        use serde_json::{Map, Value};

        use crate::library::project_store::migration::{AuditSource, LegacyRow};
        use super::{invalid, require, CheckCancel, Result};

        const WINDOW: u32 = 1024 * 1024;
        const MAX_ENTITY_BYTES: usize = 1024 * 1024;

        type DecodeResult<T,E> = std::result::Result<T,E>;

        struct CheckedValue(Value);

        impl<'de> Deserialize<'de> for CheckedValue {
            fn deserialize<D: Deserializer<'de>>(de: D) -> DecodeResult<Self,D::Error> {
                de.deserialize_any(CheckedJson).map(Self)
            }
        }

        struct CheckedJson;

        impl<'de> Visitor<'de> for CheckedJson {
            type Value = Value;
            fn expecting(&self,fmt: &mut fmt::Formatter<'_>) -> fmt::Result { fmt.write_str("unambiguous legacy JSON") }
            fn visit_unit<E: de::Error>(self) -> DecodeResult<Value,E> { Ok(Value::Null) }
            fn visit_bool<E: de::Error>(self,value: bool) -> DecodeResult<Value,E> { Ok(Value::Bool(value)) }
            fn visit_i64<E: de::Error>(self,value: i64) -> DecodeResult<Value,E> { Ok(Value::Number(value.into())) }
            fn visit_u64<E: de::Error>(self,value: u64) -> DecodeResult<Value,E> { Ok(Value::Number(value.into())) }
            fn visit_f64<E: de::Error>(self,value: f64) -> DecodeResult<Value,E> {
                serde_json::Number::from_f64(value).map(Value::Number).ok_or_else(|| de::Error::custom("nonfinite legacy number"))
            }
            fn visit_str<E: de::Error>(self,value: &str) -> DecodeResult<Value,E> { Ok(Value::String(value.into())) }
            fn visit_string<E: de::Error>(self,value: String) -> DecodeResult<Value,E> { Ok(Value::String(value)) }
            fn visit_seq<S: SeqAccess<'de>>(self,mut seq: S) -> DecodeResult<Value,S::Error> {
                let mut values = Vec::new();
                while let Some(CheckedValue(value)) = seq.next_element()? { values.push(value); }
                Ok(Value::Array(values))
            }
            fn visit_map<A: MapAccess<'de>>(self,mut map: A) -> DecodeResult<Value,A::Error> {
                let mut values = Map::new();
                while let Some(key) = map.next_key::<String>()? {
                    if values.contains_key(&key) { return Err(de::Error::custom("duplicate legacy JSON key")); }
                    let CheckedValue(value) = map.next_value()?;
                    values.insert(key,value);
                }
                Ok(Value::Object(values))
            }
        }

        /// The source capability owns the row selection. The reader holds one window
        /// and passes the same frozen row to every subsequent read.
        pub(super) struct RowReader<'a, 'tx, 'db> {
            source: &'a AuditSource<'tx, 'db>,
            row: LegacyRow<'a>,
            cancel: &'a CheckCancel<'a>,
            offset: u64,
            total: Option<u64>,
            window: io::Cursor<Vec<u8>>,
        }

        impl<'a, 'tx, 'db> RowReader<'a, 'tx, 'db> {
            pub(super) fn new(source: &'a AuditSource<'tx, 'db>, row: LegacyRow<'a>, cancel: &'a CheckCancel<'a>) -> Self {
                Self { source, row, cancel, offset: 0, total: None, window: io::Cursor::new(Vec::new()) }
            }
        }

        impl Read for RowReader<'_, '_, '_> {
            fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
                if output.is_empty() { return Ok(0); }
                if self.window.position() == self.window.get_ref().len() as u64 {
                    if self.total == Some(self.offset) { return Ok(0); }
                    (self.cancel)().map_err(io::Error::other)?;
                    let next = self.source.legacy_window(self.row, self.offset, WINDOW).map_err(io::Error::other)?;
                    if next.offset != self.offset || self.total.is_some_and(|total| total != next.total) || next.bytes.is_empty() {
                        return Err(io::Error::other(invalid("legacy row window")));
                    }
                    self.offset += next.bytes.len() as u64;
                    self.total = Some(next.total);
                    self.window = io::Cursor::new(next.bytes);
                }
                self.window.read(output)
            }
        }

        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        pub(super) struct Block {
            pub(super) x: i64,
            pub(super) y: i64,
            pub(super) z: i64,
            pub(super) state: String,
            #[serde(default, deserialize_with = "entity")]
            pub(super) entity: Option<Vec<u8>>,
        }

        fn entity<'de, D: Deserializer<'de>>(de: D) -> std::result::Result<Option<Vec<u8>>, D::Error> {
            struct Entity;
            impl<'de> Visitor<'de> for Entity {
                type Value = Option<Vec<u8>>;
                fn expecting(&self, fmt: &mut fmt::Formatter<'_>) -> fmt::Result { fmt.write_str("bounded legacy BE bytes") }
                fn visit_seq<S: SeqAccess<'de>>(self, mut seq: S) -> std::result::Result<Self::Value, S::Error> {
                    let mut bytes = Vec::new();
                    while let Some(byte) = seq.next_element::<u8>()? {
                        if bytes.len() == MAX_ENTITY_BYTES {
                            return Err(de::Error::custom("legacy block entity exceeds 1 MiB"));
                        }
                        bytes.push(byte);
                    }
                    Ok(Some(bytes))
                }
            }
            de.deserialize_seq(Entity)
        }

        #[derive(Clone, Copy)]
        enum Fields { Row, Blocks }

        struct DecodeBlocks<'a> {
            fields: Fields,
            visit: &'a mut dyn FnMut(Block) -> Result<()>,
        }

        impl<'de> DeserializeSeed<'de> for DecodeBlocks<'_> {
            type Value = Value;
            fn deserialize<D: Deserializer<'de>>(self, de: D) -> std::result::Result<Value, D::Error> {
                match self.fields {
                    Fields::Row => de.deserialize_map(self),
                    Fields::Blocks => de.deserialize_seq(self),
                }
            }
        }

        impl<'de> Visitor<'de> for DecodeBlocks<'_> {
            type Value = Value;
            fn expecting(&self, fmt: &mut fmt::Formatter<'_>) -> fmt::Result { fmt.write_str("legacy geometry row") }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> std::result::Result<Value, A::Error> {
                let mut fields = Map::new();
                while let Some(key) = map.next_key::<String>()? {
                    if fields.contains_key(&key) { return Err(de::Error::custom("duplicate legacy row field")); }
                    let value = if key == "blocks" {
                        map.next_value_seed(DecodeBlocks { fields: Fields::Blocks, visit: &mut *self.visit })?
                    } else {
                        map.next_value::<CheckedValue>()?.0
                    };
                    fields.insert(key, value);
                }
                if !fields.contains_key("blocks") { return Err(de::Error::custom("missing legacy blocks")); }
                Ok(Value::Object(fields))
            }
            fn visit_seq<S: SeqAccess<'de>>(self, mut seq: S) -> std::result::Result<Value, S::Error> {
                // Keep a validation sample so the v2 edit validator can still
                // distinguish an empty row. The stream verifies every actual block.
                let mut sample = Vec::new();
                while let Some(block) = seq.next_element::<Block>()? {
                    if sample.is_empty() {
                        sample.push(serde_json::json!({"x":block.x,"y":block.y,"z":block.z,"state":block.state}));
                    }
                    (self.visit)(block).map_err(de::Error::custom)?;
                }
                Ok(Value::Array(sample))
            }
        }

        pub(super) fn read_blocks(
            source: &AuditSource<'_, '_>, row: LegacyRow<'_>, cancel: &CheckCancel<'_>,
            visit: &mut dyn FnMut(Block) -> Result<()>,
        ) -> Result<Value> {
            let mut decoder = serde_json::Deserializer::from_reader(RowReader::new(source, row, cancel));
            let value = DecodeBlocks { fields: Fields::Row, visit }.deserialize(&mut decoder)
                .map_err(|error| invalid(&format!("legacy geometry row: {error}")))?;
            decoder.end().map_err(|error| invalid(&format!("legacy row end: {error}")))?;
            Ok(value)
        }

        pub(super) fn read_value(source: &AuditSource<'_, '_>, row: LegacyRow<'_>, cancel: &CheckCancel<'_>) -> Result<Value> {
            let mut decoder = serde_json::Deserializer::from_reader(RowReader::new(source,row,cancel));
            let CheckedValue(value) = CheckedValue::deserialize(&mut decoder).map_err(|error| invalid(&format!("legacy row: {error}")))?;
            decoder.end().map_err(|error| invalid(&format!("legacy row end: {error}")))?;
            Ok(value)
        }

        pub(super) fn object(value: &Value) -> Result<&Map<String, Value>> {
            value.as_object().ok_or_else(|| invalid("legacy object"))
        }
        pub(super) fn items(value: &Value) -> Result<&[Value]> {
            value.as_array().map(Vec::as_slice).ok_or_else(|| invalid("legacy array"))
        }
        pub(super) fn fields(value: &Value, required: &[&str], optional: &[&str]) -> Result<()> {
            let map = object(value)?;
            require(required.iter().all(|key| map.contains_key(*key))
                && map.keys().all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str())), "legacy field shape")
        }

        pub(super) fn project(value: &Value, keys: &[&str]) -> Result<Value> {
            let source = object(value)?;
            Ok(Value::Object(keys.iter().filter_map(|&key| Some((key.to_owned(), source.get(key)?.clone()))).collect()))
        }

        #[derive(Clone, Copy)]
        enum AssetFields { Payload, Metadata, Versions }

        struct DecodeAsset<'a> {
            fields: AssetFields,
            block: &'a mut dyn FnMut(Block) -> Result<()>,
            version: &'a mut dyn FnMut(Value) -> Result<Value>,
        }

        impl<'de> DeserializeSeed<'de> for DecodeAsset<'_> {
            type Value = Value;
            fn deserialize<D: Deserializer<'de>>(self, de: D) -> std::result::Result<Value, D::Error> {
                match self.fields {
                    AssetFields::Payload | AssetFields::Metadata => de.deserialize_map(self),
                    AssetFields::Versions => de.deserialize_seq(self),
                }
            }
        }

        impl<'de> Visitor<'de> for DecodeAsset<'_> {
            type Value = Value;
            fn expecting(&self, fmt: &mut fmt::Formatter<'_>) -> fmt::Result { fmt.write_str("legacy asset payload") }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> std::result::Result<Value, A::Error> {
                let mut out = Map::new();
                while let Some(key) = map.next_key::<String>()? {
                    if out.contains_key(&key) { return Err(de::Error::custom("duplicate legacy asset field")); }
                    let nested = match (self.fields,key.as_str()) {
                        (AssetFields::Payload,"value") => Some(AssetFields::Metadata),
                        (AssetFields::Metadata,"versions") => Some(AssetFields::Versions),
                        _ => None,
                    };
                    let value = if let Some(fields) = nested {
                        map.next_value_seed(DecodeAsset { fields,block:&mut *self.block,version:&mut *self.version })?
                    } else { map.next_value::<CheckedValue>()?.0 };
                    out.insert(key,value);
                }
                Ok(Value::Object(out))
            }
            fn visit_seq<S: SeqAccess<'de>>(self, mut seq: S) -> std::result::Result<Value, S::Error> {
                let mut versions = Vec::new();
                while let Some(row) = seq.next_element_seed(DecodeBlocks { fields:Fields::Row,visit:&mut *self.block })? {
                    versions.push((self.version)(row).map_err(de::Error::custom)?);
                }
                Ok(Value::Array(versions))
            }
        }

        pub(super) fn read_asset(
            source: &AuditSource<'_, '_>, id: &str, cancel: &CheckCancel<'_>,
            block: &mut dyn FnMut(Block) -> Result<()>, version: &mut dyn FnMut(Value) -> Result<Value>,
        ) -> Result<Value> {
            let mut decoder = serde_json::Deserializer::from_reader(RowReader::new(source,LegacyRow::Payload(id),cancel));
            let value = DecodeAsset { fields:AssetFields::Payload,block,version }.deserialize(&mut decoder)
                .map_err(|error| invalid(&format!("legacy asset row: {error}")))?;
            decoder.end().map_err(|error| invalid(&format!("legacy asset end: {error}")))?;
            Ok(value)
        }

        struct DecodePayload<'a> {
            array: bool,
            visit: &'a mut dyn FnMut(usize, Value) -> Result<()>,
        }

        impl<'de> DeserializeSeed<'de> for DecodePayload<'_> {
            type Value = Value;
            fn deserialize<D: Deserializer<'de>>(self,de: D) -> std::result::Result<Value,D::Error> {
                if self.array { de.deserialize_seq(self) } else { de.deserialize_map(self) }
            }
        }

        impl<'de> Visitor<'de> for DecodePayload<'_> {
            type Value = Value;
            fn expecting(&self,fmt: &mut fmt::Formatter<'_>) -> fmt::Result { fmt.write_str("legacy payload list") }
            fn visit_map<A: MapAccess<'de>>(self,mut map: A) -> std::result::Result<Value,A::Error> {
                let mut fields = Map::new();
                while let Some(key) = map.next_key::<String>()? {
                    if fields.contains_key(&key) { return Err(de::Error::custom("duplicate legacy payload field")); }
                    let value = if key == "value" {
                        map.next_value_seed(DecodePayload { array:true,visit:&mut *self.visit })?
                    } else { map.next_value::<CheckedValue>()?.0 };
                    fields.insert(key,value);
                }
                Ok(Value::Object(fields))
            }
            fn visit_seq<S: SeqAccess<'de>>(self,mut seq: S) -> std::result::Result<Value,S::Error> {
                let mut count = 0;
                while let Some(CheckedValue(value)) = seq.next_element()? {
                    (self.visit)(count,value).map_err(de::Error::custom)?;
                    count += 1;
                }
                Ok(serde_json::json!(count))
            }
        }

        pub(super) fn read_payload_rows(
            source: &AuditSource<'_, '_>, id: &str, kind: &str, cancel: &CheckCancel<'_>,
            mut visit: impl FnMut(usize,Value) -> Result<()>,
        ) -> Result<usize> {
            let mut decoder = serde_json::Deserializer::from_reader(RowReader::new(source,LegacyRow::Payload(id),cancel));
            let value = DecodePayload { array:false,visit:&mut visit }
                .deserialize(&mut decoder).map_err(|error| invalid(&format!("legacy {kind} row: {error}")))?;
            decoder.end().map_err(|error| invalid(&format!("legacy payload end: {error}")))?;
            fields(&value,&["id","kind","value"],&[])?;
            require(value["id"] == id && value["kind"] == kind,"legacy payload list identity")?;
            value["value"].as_u64().and_then(|n| usize::try_from(n).ok()).ok_or_else(|| invalid("legacy payload row count"))
        }
    }
}
