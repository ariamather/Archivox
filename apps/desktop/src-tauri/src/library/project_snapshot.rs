use super::project_sqlite::{read_head, AttachmentRef};
use super::{database_error, validate_id, workflow_records, Library, Store};
use rusqlite::Connection;
use serde_json::{json, Value};

pub(super) const INVALID_READ: &str = "请选择一种本机工程库读取方式。";

pub(super) fn read(
    library: &Library,
    history: Option<&str>,
    refs: Option<&[AttachmentRef]>,
    stamp: Option<&str>,
) -> Result<Value, String> {
    match (history, refs, stamp) {
        (Some(id), refs, None) => library.project_history(id, refs.unwrap_or_default()),
        (None, None, Some(id)) => library.workflow_read_stamp(id),
        _ => Err(INVALID_READ.into()),
    }
}

impl Library {
    /// Read the projection and its validated head from the same SQLite snapshot.
    pub(super) fn with_project_head(
        &self,
        id: &str,
        project: impl FnOnce(&Connection, Value) -> Result<Value, String>,
    ) -> Result<Value, String> {
        validate_id(id)?;
        let mut connection = self.connection().map_err(database_error)?;
        let tx = connection.transaction().map_err(database_error)?;
        match read_head(&tx, id)? {
            Some(head) => project(&tx, head),
            None => Ok(Value::Null),
        }
    }

    pub(super) fn workflow_read_stamp(&self, id: &str) -> Result<Value, String> {
        self.with_project_head(id, |tx, head| {
            if head["summary"]["archived"] == true {
                return Ok(Value::Null);
            }
            let mut stamp = json!({ "head": head });
            if let Some(version) = workflow_records::version(tx, Store::WorkflowRuns, id)? {
                stamp["runVersion"] = json!(version);
            }
            Ok(stamp)
        })
    }
}
