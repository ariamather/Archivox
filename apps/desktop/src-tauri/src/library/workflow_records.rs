use super::{database_error, decode_value, Store};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

pub(super) const INVALID_STORE: &str = "无效的工作流记录类型。";

/// Used by both side-write CAS and workflow read stamps. Neither needs the payload.
pub(super) fn version(
    connection: &Connection,
    store: Store,
    id: &str,
) -> Result<Option<i64>, String> {
    let name = store.workflow_record_name().ok_or(INVALID_STORE)?;
    connection
        .query_row(
            "SELECT run_version FROM workflow_records WHERE store = ?1 AND id = ?2",
            params![name, id],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)
}

pub(super) fn read(
    connection: &Connection,
    store: Store,
    id: &str,
) -> Result<Option<Value>, String> {
    if store == Store::WorkflowRunGuard {
        return connection
            .query_row(
                "SELECT json_extract(payload, '$.run.runId'), run_version, json_type(payload, '$.archived') IS 'true'
                 FROM workflow_records WHERE store = 'workflowRuns' AND id = ?1",
                [id],
                |row| Ok(json!({
                    "runId": row.get::<_, String>(0)?,
                    "runVersion": row.get::<_, i64>(1)?,
                    "archived": row.get::<_, bool>(2)?,
                })),
            )
            .optional()
            .map_err(database_error);
    }
    let name = store.workflow_record_name().ok_or(INVALID_STORE)?;
    let payload: Option<String> = connection
        .query_row(
            "SELECT payload FROM workflow_records WHERE store = ?1 AND id = ?2",
            params![name, id],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;
    payload.as_deref().map(decode_value).transpose()
}
