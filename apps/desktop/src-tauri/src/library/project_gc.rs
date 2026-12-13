use super::{database_error, project_protocol, Library};
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{json, Value};

/// Must run under the same IMMEDIATE transaction as the root mutation that requested collection.
pub(super) fn collect(connection: &Connection) -> Result<(), String> {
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
    pub(super) fn maintain_projects(&self, encoded: &str) -> Result<Value, String> {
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
