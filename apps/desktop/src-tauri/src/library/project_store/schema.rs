//! Schema for the v3 record store. The isolated database and legacy
//! migration use the same physical tables and publication triggers.
use rusqlite::Transaction;
use crate::library::database_error as db;

type Result<T> = std::result::Result<T, String>;

pub(in crate::library) fn install(tx: &Transaction<'_>) -> Result<()> {
    super::sites::install(tx).map_err(db)?;
    install_receipts(tx)?;
    install_sides(tx)?;
    install_catalog(tx).map_err(db)?;
    install_indexes(tx)?;
    install_collection(tx)
}

// Earlier isolated databases did not set user_version. Keep the v2
// migration database's own user_version untouched.
pub(super) fn install_isolated(tx: &Transaction<'_>) -> Result<()> {
    match tx.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0)).map_err(db)? {
        0 => tx.pragma_update(None, "user_version", 3).map_err(db)?,
        3 => (),
        _ => return Err("Unsupported isolated project store version".into()),
    }
    install_frames(tx).map_err(db)?;
    super::sites::install(tx).map_err(db)
}

pub(in crate::library) fn install_frames(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_records (
             hash BLOB PRIMARY KEY CHECK (typeof(hash) = 'blob' AND length(hash) = 32),
             record_type INTEGER NOT NULL CHECK (record_type BETWEEN 1 AND 10),
             raw_bytes INTEGER NOT NULL CHECK (raw_bytes BETWEEN 0 AND
                 CASE WHEN record_type IN (1,5) THEN 1048576 ELSE 4194304 END),
             frame BLOB NOT NULL CHECK (typeof(frame) = 'blob' AND length(frame) BETWEEN 56 AND 4197371)
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS project_stages (
             stage_id TEXT PRIMARY KEY,
             project_id TEXT NOT NULL,
             op_id TEXT NOT NULL,
             principal TEXT NOT NULL,
             expires_at INTEGER NOT NULL CHECK (expires_at BETWEEN 1 AND 9007199254740991),
             revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991)
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS project_stages_by_expiry ON project_stages(expires_at, stage_id);
         CREATE TABLE IF NOT EXISTS project_closed_stages (
             stage_id TEXT PRIMARY KEY REFERENCES project_stages ON DELETE CASCADE
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS project_stage_records (
             stage_id TEXT NOT NULL REFERENCES project_stages ON DELETE CASCADE,
             hash BLOB NOT NULL REFERENCES project_records,
             PRIMARY KEY (stage_id, hash)
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS project_stage_records_by_hash ON project_stage_records(hash);
         CREATE TABLE IF NOT EXISTS project_seals (
             stage_id TEXT PRIMARY KEY REFERENCES project_stages ON DELETE CASCADE,
             root BLOB NOT NULL CHECK (length(root) = 32),
             delta BLOB NOT NULL CHECK (length(delta) = 32),
             count INTEGER NOT NULL CHECK (count BETWEEN 1 AND 9007199254740991),
             bytes INTEGER NOT NULL CHECK (bytes BETWEEN 0 AND 9007199254740991),
             FOREIGN KEY (stage_id, delta) REFERENCES project_stage_records(stage_id, hash)
                 DEFERRABLE INITIALLY DEFERRED
         ) WITHOUT ROWID;
         CREATE TRIGGER IF NOT EXISTS project_records_immutable BEFORE UPDATE ON project_records
             BEGIN SELECT RAISE(ABORT, 'immutable project record'); END;
         CREATE TRIGGER IF NOT EXISTS project_seals_immutable BEFORE UPDATE ON project_seals
             BEGIN SELECT RAISE(ABORT, 'immutable project seal'); END;
         CREATE TRIGGER IF NOT EXISTS project_seals_retire_with_stage BEFORE DELETE ON project_seals
             WHEN EXISTS (SELECT 1 FROM project_stages WHERE stage_id = OLD.stage_id)
             BEGIN SELECT RAISE(ABORT, 'retire the entire project stage'); END;
         CREATE TRIGGER IF NOT EXISTS project_stage_frozen_insert BEFORE INSERT ON project_stage_records
             WHEN EXISTS (SELECT 1 FROM project_seals WHERE stage_id = NEW.stage_id)
             BEGIN SELECT RAISE(ABORT, 'sealed project stage'); END;
         CREATE TRIGGER IF NOT EXISTS project_stage_frozen_update BEFORE UPDATE ON project_stage_records
             BEGIN SELECT RAISE(ABORT, 'immutable project stage member'); END;
         CREATE TRIGGER IF NOT EXISTS project_stage_frozen_delete BEFORE DELETE ON project_stage_records
             WHEN EXISTS (SELECT 1 FROM project_stages WHERE stage_id = OLD.stage_id)
             BEGIN SELECT RAISE(ABORT, 'retire the entire project stage'); END;
         CREATE TABLE IF NOT EXISTS project_scope_nodes (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             bit INTEGER,
             left_id INTEGER REFERENCES project_scope_nodes,
             right_id INTEGER REFERENCES project_scope_nodes,
             hash BLOB,
             record_type INTEGER,
             raw_bytes INTEGER,
             CHECK ((bit IS NULL AND left_id IS NULL AND right_id IS NULL AND
                     hash IS NOT NULL AND length(hash) = 32 AND record_type IS NOT NULL AND raw_bytes IS NOT NULL) OR
                    (bit IS NOT NULL AND bit BETWEEN 0 AND 255 AND left_id IS NOT NULL AND right_id IS NOT NULL AND
                     left_id < id AND right_id < id AND left_id <> right_id AND hash IS NULL AND
                     record_type IS NULL AND raw_bytes IS NULL))
         );
         CREATE INDEX IF NOT EXISTS project_scope_nodes_left ON project_scope_nodes(left_id) WHERE left_id IS NOT NULL;
         CREATE INDEX IF NOT EXISTS project_scope_nodes_right ON project_scope_nodes(right_id) WHERE right_id IS NOT NULL;
         CREATE TRIGGER IF NOT EXISTS project_scope_nodes_immutable BEFORE UPDATE ON project_scope_nodes
             BEGIN SELECT RAISE(ABORT, 'immutable project scope node'); END;
         CREATE TABLE IF NOT EXISTS project_heads_v3 (
             project_id TEXT PRIMARY KEY,
             generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
             tombstone INTEGER NOT NULL CHECK (tombstone IN (0,1)),
             head TEXT NOT NULL CHECK (json_valid(head)),
             scope_root INTEGER NOT NULL REFERENCES project_scope_nodes
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS project_heads_v3_by_root ON project_heads_v3(scope_root);
         CREATE TABLE IF NOT EXISTS project_pins (
             pin_id TEXT PRIMARY KEY,
             project_id TEXT NOT NULL,
             principal TEXT NOT NULL,
             expires_at INTEGER NOT NULL CHECK (expires_at BETWEEN 1 AND 9007199254740991),
             head TEXT NOT NULL CHECK (json_valid(head)),
             scope_root INTEGER NOT NULL REFERENCES project_scope_nodes
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS project_pins_by_expiry ON project_pins(expires_at, pin_id);
         CREATE INDEX IF NOT EXISTS project_pins_by_root ON project_pins(scope_root);
         CREATE TABLE IF NOT EXISTS project_scope_builds (
             stage_id TEXT NOT NULL REFERENCES project_seals ON DELETE CASCADE,
             build_id TEXT NOT NULL,
             prior_pin TEXT,
             scope_root INTEGER REFERENCES project_scope_nodes,
             revision INTEGER NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991),
             PRIMARY KEY (stage_id, build_id)
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS project_scope_builds_by_root ON project_scope_builds(scope_root);
         CREATE TABLE IF NOT EXISTS project_retained_scopes (
             kind TEXT NOT NULL,
             owner_id TEXT NOT NULL,
             root_id TEXT NOT NULL,
             scope_root INTEGER NOT NULL REFERENCES project_scope_nodes,
             PRIMARY KEY (kind, owner_id, root_id)
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS project_retained_scopes_by_root ON project_retained_scopes(scope_root);
         CREATE TABLE IF NOT EXISTS project_migrations (
             project_id TEXT PRIMARY KEY,
             source TEXT NOT NULL CHECK (json_valid(source)),
             progress TEXT NOT NULL CHECK (json_valid(progress)),
             scope_root INTEGER REFERENCES project_scope_nodes
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS project_migrations_by_root ON project_migrations(scope_root);
         CREATE TABLE IF NOT EXISTS project_record_fence (
             id INTEGER PRIMARY KEY CHECK (id = 1),
             database_id BLOB NOT NULL CHECK (length(database_id) = 32),
             generation INTEGER NOT NULL CHECK (generation BETWEEN 0 AND 9007199254740991),
             lease_generation INTEGER NOT NULL CHECK (lease_generation BETWEEN 0 AND 9007199254740991)
         ) WITHOUT ROWID;
         INSERT OR IGNORE INTO project_record_fence VALUES (1, randomblob(32), 0, 0);",
    )?;
    install_scopes(tx)?;
    // Future native publication and migration paths also advance the fence when they
    // update these root tables directly inside their verified write transactions.
    for (table, counter) in [
        ("project_heads_v3", "generation"), ("project_migrations", "generation"),
        ("project_retained_scopes", "generation"), ("project_scope_builds", "generation"),
        ("project_stages", "lease_generation"), ("project_seals", "lease_generation"),
        ("project_closed_stages", "lease_generation"),
        ("project_pins", "lease_generation"), ("project_scope_layouts", "generation"),
    ] {
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            tx.execute_batch(&format!(
                "CREATE TRIGGER IF NOT EXISTS {table}_fence_{operation} AFTER {operation} ON {table}
                 BEGIN UPDATE project_record_fence SET {counter} = {counter} + 1 WHERE id = 1; END;",
            ))?;
        }
    }
    Ok(())
}

pub(in crate::library) fn install_scopes(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_scope_prefixes (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             parent_id INTEGER REFERENCES project_scope_prefixes,
             skip_id INTEGER REFERENCES project_scope_prefixes,
             position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 9007199254740991),
             point TEXT NOT NULL CHECK (json_valid(point)),
             scope_root INTEGER NOT NULL REFERENCES project_scope_nodes,
             CHECK ((position = 0 AND parent_id IS NULL AND skip_id IS NULL) OR
                    (position > 0 AND parent_id IS NOT NULL AND skip_id IS NOT NULL AND
                     parent_id > 0 AND parent_id < id AND skip_id > 0 AND skip_id <= parent_id))
         );
         CREATE TABLE IF NOT EXISTS project_scope_layouts (
             id INTEGER PRIMARY KEY,
             head_owner TEXT UNIQUE REFERENCES project_heads_v3 ON DELETE CASCADE,
             pin_owner TEXT UNIQUE REFERENCES project_pins ON DELETE CASCADE,
             stage_owner TEXT UNIQUE REFERENCES project_seals ON DELETE CASCADE,
             stage_build TEXT,
             migration_owner TEXT UNIQUE REFERENCES project_migrations ON DELETE CASCADE,
             retained_kind TEXT,
             retained_owner TEXT,
             retained_id TEXT,
             prefix_id INTEGER NOT NULL REFERENCES project_scope_prefixes,
             parts_root INTEGER REFERENCES project_scope_nodes,
             workflow_root INTEGER REFERENCES project_scope_nodes,
             attachments_root INTEGER REFERENCES project_scope_nodes,
             CHECK ((head_owner IS NOT NULL) + (pin_owner IS NOT NULL) +
                    (stage_owner IS NOT NULL) + (migration_owner IS NOT NULL) + (retained_id IS NOT NULL) = 1),
             CHECK ((stage_owner IS NULL) = (stage_build IS NULL)),
             CHECK ((retained_kind IS NULL) = (retained_id IS NULL) AND (retained_owner IS NULL) = (retained_id IS NULL)),
             UNIQUE (retained_kind, retained_owner, retained_id),
             FOREIGN KEY (stage_owner, stage_build) REFERENCES project_scope_builds ON DELETE CASCADE,
             FOREIGN KEY (retained_kind, retained_owner, retained_id) REFERENCES project_retained_scopes ON DELETE CASCADE
         );
         CREATE INDEX IF NOT EXISTS project_scope_prefix_parent ON project_scope_prefixes(parent_id);
         CREATE INDEX IF NOT EXISTS project_scope_prefix_skip ON project_scope_prefixes(skip_id);
         CREATE INDEX IF NOT EXISTS project_scope_prefix_root ON project_scope_prefixes(scope_root);
         CREATE INDEX IF NOT EXISTS project_scope_layout_prefix ON project_scope_layouts(prefix_id);
         CREATE INDEX IF NOT EXISTS project_scope_layout_parts ON project_scope_layouts(parts_root);
         CREATE INDEX IF NOT EXISTS project_scope_layout_workflow ON project_scope_layouts(workflow_root);
         CREATE INDEX IF NOT EXISTS project_scope_layout_attachments ON project_scope_layouts(attachments_root);
         CREATE TRIGGER IF NOT EXISTS project_scope_prefix_immutable BEFORE UPDATE ON project_scope_prefixes
             BEGIN SELECT RAISE(ABORT, 'immutable project scope prefix'); END;",
    )
}

/// Retain committed receipts and migrated operation IDs. The pre-release
/// budgets installed triggers on live tables, so remove those first, in the
/// same transaction as schema installation (including for existing dev DBs).
pub(in crate::library) fn install_receipts(tx: &Transaction<'_>) -> Result<()> {
    let foreign_keys: bool = tx.query_row("PRAGMA foreign_keys", [], |row| row.get(0)).map_err(db)?;
    if !foreign_keys { return Err("Project record database requires foreign keys".into()); }
    tx.execute_batch(
        "DROP TRIGGER IF EXISTS project_record_budget_open_stage;
         DROP TRIGGER IF EXISTS project_record_budget_new_frame;
         DROP TRIGGER IF EXISTS project_record_budget_claim_frame;
         DROP TABLE IF EXISTS project_record_budget_stage;
         DROP TABLE IF EXISTS project_record_budget_unclaimed;
         DROP TABLE IF EXISTS project_record_attempts_v3;
         DROP TABLE IF EXISTS project_record_authority_clock_v3;"
    ).map_err(db)?;

    // Development builds stored approval bookkeeping alongside durable receipts.
    // Rebuild the parent and its creation links together under the installation transaction.
    let upgrade: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('project_record_operations_v3')
        WHERE name='grant_generation')", [], |row| row.get(0)).map_err(db)?;
    if upgrade {
        tx.execute_batch("ALTER TABLE project_record_creation_keys_v3 RENAME TO old_creation_keys;
            ALTER TABLE project_record_operations_v3 RENAME TO old_operations;
            DROP INDEX IF EXISTS project_record_operations_v3_result;").map_err(db)?;
    }
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_record_operations_v3 (
             project_id TEXT NOT NULL CHECK (length(CAST(project_id AS BLOB)) BETWEEN 1 AND 512),
             op_id TEXT NOT NULL CHECK (length(CAST(op_id AS BLOB)) BETWEEN 1 AND 512),
             digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
             control BLOB NOT NULL CHECK (typeof(control) = 'blob' AND length(control) BETWEEN 1 AND 65536),
             receipt BLOB NOT NULL CHECK (typeof(receipt) = 'blob' AND length(receipt) BETWEEN 1 AND 65536),
             secondary BLOB CHECK (secondary IS NULL OR (typeof(secondary) = 'blob' AND length(secondary) BETWEEN 1 AND 65536)),
             result_id TEXT CHECK (result_id = op_id),
             result_kind TEXT GENERATED ALWAYS AS (
                 CASE WHEN result_id IS NOT NULL THEN 'receipt-result' END
             ) STORED,
             PRIMARY KEY (project_id, op_id),
             FOREIGN KEY (result_kind, project_id, result_id) REFERENCES project_retained_scopes (kind, owner_id, root_id)
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS project_record_operations_v3_result
             ON project_record_operations_v3(result_kind, project_id, result_id) WHERE result_id IS NOT NULL;
         CREATE TABLE IF NOT EXISTS project_record_creation_keys_v3 (
             creation_id TEXT PRIMARY KEY CHECK (length(creation_id) BETWEEN 1 AND 128),
             project_id TEXT NOT NULL CHECK (length(CAST(project_id AS BLOB)) BETWEEN 1 AND 512),
             op_id TEXT NOT NULL CHECK (length(CAST(op_id AS BLOB)) BETWEEN 1 AND 512),
             request_digest TEXT CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
             receipt_op_id TEXT GENERATED ALWAYS AS (
                 CASE WHEN request_digest IS NOT NULL THEN op_id END
             ) STORED,
             UNIQUE (project_id, receipt_op_id),
             FOREIGN KEY (project_id, receipt_op_id) REFERENCES project_record_operations_v3 (project_id, op_id)
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS project_record_legacy_operations_v3 (
             project_id TEXT NOT NULL CHECK (length(CAST(project_id AS BLOB)) BETWEEN 1 AND 512),
             op_id TEXT NOT NULL CHECK (length(CAST(op_id AS BLOB)) BETWEEN 1 AND 512),
             PRIMARY KEY (project_id, op_id)
         ) WITHOUT ROWID;",
    ).map_err(db)?;
    if upgrade {
        tx.execute_batch("INSERT INTO project_record_operations_v3
                (project_id,op_id,digest,control,receipt,secondary,result_id)
            SELECT project_id,op_id,digest,control,receipt,secondary,result_id FROM old_operations;
            INSERT INTO project_record_creation_keys_v3 (creation_id,project_id,op_id,request_digest)
            SELECT creation_id,project_id,op_id,request_digest FROM old_creation_keys;
            DROP TABLE old_creation_keys;
            DROP TABLE old_operations;").map_err(db)?;
    }
    for table in ["project_record_operations_v3", "project_record_creation_keys_v3", "project_record_legacy_operations_v3"] {
        for operation in ["UPDATE", "DELETE"] {
            tx.execute_batch(&format!(
                "CREATE TRIGGER IF NOT EXISTS {table}_immutable_{operation} BEFORE {operation} ON {table}
                 BEGIN SELECT RAISE(ABORT, 'immutable project operation ledger'); END;"
            )).map_err(db)?;
        }
    }
    crate::library::project_store::migration::ledger::install(tx)
}

pub(in crate::library) fn install_sides(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_record_side_migrations_v3 (
             project_id TEXT NOT NULL, source_id TEXT NOT NULL,
             state INTEGER NOT NULL CHECK (state IN (0,1,2)),
             PRIMARY KEY (project_id, source_id)
         ) WITHOUT ROWID;
         CREATE UNIQUE INDEX IF NOT EXISTS project_record_side_migrations_v3_one_finalized
             ON project_record_side_migrations_v3(project_id) WHERE state = 1;
         CREATE TRIGGER IF NOT EXISTS project_record_side_migrations_v3_terminal BEFORE UPDATE ON project_record_side_migrations_v3
             WHEN OLD.project_id <> NEW.project_id OR OLD.source_id <> NEW.source_id OR OLD.state <> 0 OR NEW.state NOT IN (1,2)
             BEGIN SELECT RAISE(ABORT, 'terminal side migration fence'); END;
         CREATE TRIGGER IF NOT EXISTS project_record_side_migrations_v3_keep BEFORE DELETE ON project_record_side_migrations_v3
             BEGIN SELECT RAISE(ABORT, 'retain side migration fence'); END;
         CREATE TABLE IF NOT EXISTS project_record_sides_v3 (
             project_id TEXT NOT NULL,
             store TEXT NOT NULL CHECK (store IN ('agentReceipts','workflowRuns','workflowReceipts','workflowArchives')),
             side_id TEXT NOT NULL,
             source_kind INTEGER NOT NULL CHECK (source_kind IN (0,1)),
             source_id TEXT NOT NULL,
             scope_kind TEXT NOT NULL DEFAULT 'side' CHECK (scope_kind = 'side'),
             retention_id TEXT NOT NULL CHECK (length(retention_id) = 64),
             root_hash BLOB NOT NULL CHECK (typeof(root_hash) = 'blob' AND length(root_hash) = 32),
             root_bytes INTEGER NOT NULL CHECK (root_bytes BETWEEN 48 AND 4194304),
             run_id TEXT,
             run_version INTEGER CHECK (run_version BETWEEN 1 AND 9007199254740991),
             archive_key INTEGER CHECK (archive_key IN (0,1)),
             row_digest BLOB NOT NULL CHECK (typeof(row_digest) = 'blob' AND length(row_digest) = 32),
             run_digest BLOB CHECK (typeof(run_digest) = 'blob' AND length(run_digest) = 32 OR run_digest IS NULL),
             receipt_digest TEXT CHECK (length(receipt_digest) = 64),
             binding BLOB NOT NULL CHECK (typeof(binding) = 'blob' AND length(binding) = 32),
             current INTEGER NOT NULL DEFAULT 1 CHECK (current IN (0,1)),
             CHECK ((store = 'agentReceipts' AND run_id IS NULL AND run_version IS NULL AND archive_key IS NULL AND run_digest IS NULL)
                 OR (store <> 'agentReceipts' AND run_id IS NOT NULL AND run_version IS NOT NULL AND archive_key IS NOT NULL AND run_digest IS NOT NULL)),
             CHECK (store <> 'workflowRuns' OR side_id = project_id),
             CHECK (store <> 'workflowArchives' OR (side_id = run_id AND archive_key = 1)),
             CHECK (store <> 'workflowReceipts' OR (archive_key = 0 AND receipt_digest IS NOT NULL)),
             CHECK (store = 'workflowRuns' OR current = 1),
             PRIMARY KEY (project_id, store, side_id, source_kind, source_id),
             UNIQUE (project_id, retention_id),
             FOREIGN KEY (scope_kind, project_id, retention_id) REFERENCES project_retained_scopes (kind, owner_id, root_id)
         ) WITHOUT ROWID;
         CREATE UNIQUE INDEX IF NOT EXISTS project_record_sides_v3_current ON project_record_sides_v3(store, side_id) WHERE current = 1;
         CREATE INDEX IF NOT EXISTS project_record_sides_v3_byProjectVersion ON project_record_sides_v3(project_id, run_version)
             WHERE current = 1 AND store = 'workflowRuns';
         CREATE INDEX IF NOT EXISTS project_record_sides_v3_byReplayGuard ON project_record_sides_v3(project_id, run_version, run_id, archive_key)
             WHERE current = 1 AND store = 'workflowRuns';
         CREATE INDEX IF NOT EXISTS project_record_sides_v3_source ON project_record_sides_v3(project_id, source_kind, source_id, store, side_id);
         CREATE TRIGGER IF NOT EXISTS project_record_sides_v3_immutable BEFORE UPDATE OF project_id, store, side_id,
             source_kind, source_id, scope_kind, retention_id, root_hash, root_bytes, run_id, run_version,
             archive_key, row_digest, run_digest, receipt_digest, binding ON project_record_sides_v3
             BEGIN SELECT RAISE(ABORT, 'immutable project side evidence'); END;
         CREATE TRIGGER IF NOT EXISTS project_record_sides_v3_current_once BEFORE UPDATE OF current ON project_record_sides_v3
             WHEN OLD.store <> 'workflowRuns' OR OLD.current <> 1 OR NEW.current <> 0
             BEGIN SELECT RAISE(ABORT, 'invalid project side retirement'); END;
         CREATE TRIGGER IF NOT EXISTS project_record_sides_v3_keep BEFORE DELETE ON project_record_sides_v3
             WHEN OLD.source_kind <> 1 OR NOT EXISTS (SELECT 1 FROM project_record_side_migrations_v3 AS migration
                 WHERE migration.project_id = OLD.project_id AND migration.source_id = OLD.source_id AND migration.state = 2)
             BEGIN SELECT RAISE(ABORT, 'retain project side evidence'); END;",
    ).map_err(db)?;
    crate::library::project_store::side_ipc::install_schema_in(tx)
}

pub(in crate::library) fn install_catalog(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_catalog_builds (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             project_id TEXT NOT NULL CHECK (length(CAST(project_id AS BLOB)) BETWEEN 1 AND 512),
             op_id TEXT NOT NULL CHECK (length(CAST(op_id AS BLOB)) BETWEEN 1 AND 512),
             state INTEGER NOT NULL CHECK (state BETWEEN 0 AND 3),
             expires INTEGER NOT NULL CHECK (expires BETWEEN 1 AND 9007199254740991),
             payload BLOB NOT NULL CHECK (length(payload) BETWEEN 1 AND 32768),
             checksum BLOB NOT NULL CHECK (length(checksum) = 32),
             UNIQUE (project_id, op_id)
         ) STRICT;
         CREATE INDEX IF NOT EXISTS project_catalog_by_expiry ON project_catalog_builds(state, expires, id);
         CREATE TRIGGER IF NOT EXISTS project_catalog_active_update BEFORE UPDATE ON project_catalog_builds
             WHEN OLD.state = 2 BEGIN SELECT RAISE(ABORT, 'immutable active project catalog'); END;
         CREATE TRIGGER IF NOT EXISTS project_catalog_active_delete BEFORE DELETE ON project_catalog_builds
             WHEN OLD.state = 2 BEGIN SELECT RAISE(ABORT, 'immutable active project catalog'); END;
         CREATE TABLE IF NOT EXISTS project_catalog_ids (
             namespace INTEGER NOT NULL,
             identity TEXT NOT NULL CHECK (length(CAST(identity AS BLOB)) BETWEEN 1 AND 1553),
             kind INTEGER NOT NULL,
             catalog INTEGER REFERENCES project_catalog_builds,
             checksum BLOB NOT NULL CHECK (length(checksum) = 32),
             PRIMARY KEY (namespace, identity),
             CHECK (((namespace = 0 AND kind = 0 OR namespace = 2 AND kind = 1) AND catalog IS NULL)
                 OR (namespace = 1 AND kind IN (2, 3) AND catalog IS NOT NULL))
         ) STRICT, WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS project_catalog_ids_by_build ON project_catalog_ids(catalog, namespace, identity);
         CREATE TRIGGER IF NOT EXISTS project_catalog_id_update BEFORE UPDATE ON project_catalog_ids
             BEGIN SELECT RAISE(ABORT, 'immutable project identity'); END;
         CREATE TRIGGER IF NOT EXISTS project_catalog_id_delete BEFORE DELETE ON project_catalog_ids
             WHEN OLD.catalog IS NULL OR (SELECT state FROM project_catalog_builds WHERE id = OLD.catalog) IS NOT 3
             BEGIN SELECT RAISE(ABORT, 'reserved project identity'); END;
         CREATE TABLE IF NOT EXISTS project_catalog_prefixes (
             catalog INTEGER NOT NULL REFERENCES project_catalog_builds,
             path BLOB NOT NULL CHECK (length(path) = 32),
             payload BLOB NOT NULL CHECK (length(payload) BETWEEN 1 AND 8192),
             checksum BLOB NOT NULL CHECK (length(checksum) = 32),
             PRIMARY KEY (catalog, path)
         ) STRICT, WITHOUT ROWID;
         CREATE TRIGGER IF NOT EXISTS project_catalog_prefix_update BEFORE UPDATE ON project_catalog_prefixes
             BEGIN SELECT RAISE(ABORT, 'immutable project prefix'); END;
         CREATE TRIGGER IF NOT EXISTS project_catalog_prefix_delete BEFORE DELETE ON project_catalog_prefixes
             WHEN (SELECT state FROM project_catalog_builds WHERE id = OLD.catalog) IS NOT 3
             BEGIN SELECT RAISE(ABORT, 'retained project prefix'); END;
         CREATE TABLE IF NOT EXISTS project_catalog_frozen_prefixes (
             catalog INTEGER NOT NULL, path BLOB NOT NULL CHECK(length(path)=32),
             PRIMARY KEY(catalog,path), FOREIGN KEY(catalog,path) REFERENCES project_catalog_prefixes(catalog,path)
         ) STRICT, WITHOUT ROWID;
         CREATE TRIGGER IF NOT EXISTS project_catalog_frozen_prefix_insert BEFORE INSERT ON project_catalog_frozen_prefixes
             WHEN (SELECT state FROM project_catalog_builds WHERE id=NEW.catalog) IS NOT 0
             BEGIN SELECT RAISE(ABORT, 'frozen prefix belongs to an ingesting catalog'); END;
         CREATE TRIGGER IF NOT EXISTS project_catalog_frozen_prefix_update BEFORE UPDATE ON project_catalog_frozen_prefixes
             BEGIN SELECT RAISE(ABORT, 'immutable frozen project prefix'); END;
         CREATE TRIGGER IF NOT EXISTS project_catalog_frozen_prefix_delete BEFORE DELETE ON project_catalog_frozen_prefixes
             WHEN (SELECT state FROM project_catalog_builds WHERE id=OLD.catalog) IS NOT 3
             BEGIN SELECT RAISE(ABORT, 'retained frozen project prefix'); END;
         CREATE TABLE IF NOT EXISTS project_catalog_frozen_variants (
             catalog INTEGER NOT NULL REFERENCES project_catalog_builds,
             kind INTEGER NOT NULL CHECK(kind IN (2,3)),
             identity TEXT NOT NULL CHECK(length(CAST(identity AS BLOB)) BETWEEN 1 AND 1553),
             owner INTEGER NOT NULL REFERENCES project_catalog_builds CHECK(owner <> catalog),
             metadata BLOB NOT NULL CHECK(length(metadata)=32),
             local_ref BLOB NOT NULL CHECK(length(local_ref)=32),
             payload BLOB NOT NULL CHECK(length(payload) BETWEEN 1 AND 1024),
             checksum BLOB NOT NULL CHECK(length(checksum)=32),
             PRIMARY KEY(catalog,kind,identity)
         ) STRICT, WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS project_catalog_frozen_variant_ref
             ON project_catalog_frozen_variants(kind,identity,metadata,local_ref,catalog);
         CREATE TRIGGER IF NOT EXISTS project_catalog_frozen_variant_insert BEFORE INSERT ON project_catalog_frozen_variants
             WHEN (SELECT state FROM project_catalog_builds WHERE id=NEW.catalog) IS NOT 0
               OR (SELECT state FROM project_catalog_builds WHERE id=NEW.owner) IS NOT 2
             BEGIN SELECT RAISE(ABORT, 'frozen variant catalog state'); END;
         CREATE TRIGGER IF NOT EXISTS project_catalog_frozen_variant_update BEFORE UPDATE ON project_catalog_frozen_variants
             BEGIN SELECT RAISE(ABORT, 'immutable frozen project variant'); END;
         CREATE TRIGGER IF NOT EXISTS project_catalog_frozen_variant_delete BEFORE DELETE ON project_catalog_frozen_variants
             WHEN (SELECT state FROM project_catalog_builds WHERE id=OLD.catalog) IS NOT 3
             BEGIN SELECT RAISE(ABORT, 'retained frozen project variant'); END;
         CREATE TABLE IF NOT EXISTS project_catalog_trie (
             catalog INTEGER NOT NULL REFERENCES project_catalog_builds,
             hash BLOB NOT NULL CHECK (length(hash) = 32),
             data BLOB NOT NULL CHECK (length(data) BETWEEN 4 AND 1279),
             PRIMARY KEY (catalog, hash)
         ) STRICT, WITHOUT ROWID;
         CREATE TRIGGER IF NOT EXISTS project_catalog_trie_update BEFORE UPDATE ON project_catalog_trie
             BEGIN SELECT RAISE(ABORT, 'immutable project marker link'); END;
         CREATE TRIGGER IF NOT EXISTS project_catalog_trie_delete BEFORE DELETE ON project_catalog_trie
             WHEN (SELECT state FROM project_catalog_builds WHERE id = OLD.catalog) IS NOT 3
             BEGIN SELECT RAISE(ABORT, 'retained project marker link'); END;",
    )?;
    install_recipes(tx)
}

pub(in crate::library) fn install_recipes(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_catalog_program_prefixes (
            catalog INTEGER NOT NULL, path BLOB NOT NULL,
            data BLOB NOT NULL, checksum BLOB NOT NULL CHECK(length(checksum)=32),
            PRIMARY KEY(catalog,path), FOREIGN KEY(catalog,path) REFERENCES project_catalog_prefixes(catalog,path)
         ) STRICT, WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS project_catalog_recipe_roles (
            role BLOB PRIMARY KEY CHECK(length(role)=32),
            data BLOB NOT NULL, checksum BLOB NOT NULL CHECK(length(checksum)=32)
         ) STRICT, WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS project_catalog_recipe_items (
            role BLOB NOT NULL REFERENCES project_catalog_recipe_roles(role), marker TEXT NOT NULL,
            data BLOB NOT NULL, checksum BLOB NOT NULL CHECK(length(checksum)=32),
            PRIMARY KEY(role,marker)
         ) STRICT, WITHOUT ROWID;",
    )
}

const TREE_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS project_measure_nodes (
        hash BLOB PRIMARY KEY CHECK(length(hash) = 32),
        body BLOB NOT NULL CHECK(length(body) IN (63,130)),
        refs INTEGER NOT NULL CHECK(refs >= 0)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS project_measure_zero_nodes ON project_measure_nodes(hash) WHERE refs = 0;";

const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS project_measure_builds (
        id TEXT PRIMARY KEY,
        owner_kind INTEGER NOT NULL CHECK(owner_kind IN (0,1)),
        owner_id TEXT NOT NULL,
        owner_hash BLOB NOT NULL CHECK(length(owner_hash)=32),
        state INTEGER NOT NULL CHECK(state IN (0,1,2)),
        stamp BLOB NOT NULL CHECK(length(stamp)=32),
        work BLOB NOT NULL CHECK(length(work) <= 12352 AND length(work) % 64 = 0),
        writer TEXT NOT NULL CHECK(length(writer) IN (0,32))
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS project_measure_build_by_owner ON project_measure_builds(owner_kind,owner_id,id);
    CREATE TABLE IF NOT EXISTS project_measure_facts (
        kind INTEGER NOT NULL CHECK(kind IN (1,2,3)),
        identity BLOB NOT NULL,
        build TEXT NOT NULL REFERENCES project_measure_builds(id),
        value BLOB NOT NULL CHECK((kind=1 AND length(value)=32) OR (kind=2 AND length(value)=54)
            OR (kind=3 AND length(value) IN (0,64))),
        stamp BLOB NOT NULL CHECK(length(stamp)=32),
        PRIMARY KEY(kind,identity)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS project_measure_facts_by_build ON project_measure_facts(build,kind,identity);
    CREATE TABLE IF NOT EXISTS project_measure_frontier (
        build TEXT NOT NULL REFERENCES project_measure_builds(id),
        stream TEXT NOT NULL CHECK(length(stream)=32),
        coord BLOB NOT NULL CHECK(length(coord)=24),
        axis INTEGER NOT NULL CHECK(axis BETWEEN 0 AND 2),
        plane BLOB NOT NULL CHECK(length(plane)=0 OR length(plane) BETWEEN 553 AND 11008),
        stamp BLOB NOT NULL CHECK(length(stamp)=32),
        PRIMARY KEY(build,stream,coord,axis)
    ) WITHOUT ROWID;";

pub(in crate::library) fn install_indexes(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(SCHEMA).map_err(db)?;
    tx.execute_batch(TREE_SCHEMA).map_err(db)
}

/// Install after the physical schema and before opening the isolated runtime to
/// writers or collection. The receipt and side schemas have their own owners.
pub(in crate::library) fn install_collection(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS project_measure_build_by_state ON project_measure_builds(state, id);
         CREATE TABLE IF NOT EXISTS project_measure_collection_cursor (
             id INTEGER PRIMARY KEY CHECK (id = 1),
             kind INTEGER NOT NULL CHECK (kind BETWEEN 1 AND 3),
             identity BLOB NOT NULL CHECK (typeof(identity) = 'blob')
         ) WITHOUT ROWID;",
    ).map_err(db)?;
    // A pin-backed backfill can open or activate a build without changing any
    // head, lease or physical membership. Include that visibility switch in GC.
    for (name, operation) in [("insert", "INSERT"), ("update", "UPDATE OF state"), ("delete", "DELETE")] {
        tx.execute_batch(&format!(
            "CREATE TRIGGER IF NOT EXISTS project_measure_build_fence_{name} AFTER {operation} ON project_measure_builds
             BEGIN UPDATE project_record_fence SET generation = generation + 1 WHERE id = 1; END;",
        )).map_err(db)?;
    }
    Ok(())
}
