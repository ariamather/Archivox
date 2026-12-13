use super::{database_error, validate_id, Library, MAX_GENERATION};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::sync::LazyLock;
use tauri::State;

const MISSING: &str = "找不到已挂载 Skill 的对应版本，请重新挂载后保存。";
const CONFLICT: &str = "节点配置已在其它窗口更改，请重新载入后再保存。";
const READ_ONLY: &str = "内置 Skill 只读，无法修改或删除。";
const GC: &str = "DELETE FROM workflow_guidance_blobs
    WHERE content_hash NOT IN (SELECT content_hash FROM workflow_global_skills)
    AND content_hash NOT IN (SELECT content_hash FROM workflow_guidance_pins);";

pub(super) fn open_schema(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(&format!(
        "CREATE TABLE IF NOT EXISTS workflow_global_skills (
            skill_id TEXT PRIMARY KEY, content_hash TEXT NOT NULL, content_bytes INTEGER NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS workflow_guidance_blobs (
            content_hash TEXT PRIMARY KEY, payload TEXT NOT NULL CHECK(json_valid(payload))
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS workflow_guidance_drafts (
            project_id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
            nodes TEXT NOT NULL CHECK(json_type(nodes)='object')
        ) WITHOUT ROWID;
        CREATE VIEW IF NOT EXISTS workflow_guidance_pins AS
            SELECT d.project_id, json_extract(pin.value, '$.contentHash') AS content_hash
            FROM workflow_guidance_drafts d, json_each(d.nodes) node, json_each(node.value, '$.skills') pin;
        CREATE TRIGGER IF NOT EXISTS delete_project_guidance AFTER DELETE ON project_heads BEGIN
            DELETE FROM workflow_guidance_drafts WHERE project_id=OLD.id;
            {GC}
        END;"
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Limits {
    instruction_bytes: usize,
    skill_content_bytes: usize,
    skill_id_bytes: usize,
    skill_name_bytes: usize,
    skill_description_bytes: usize,
    mounted_skills: usize,
    guidance_bytes: usize,
    library_skills: i64,
    library_content_bytes: i64,
    pinned_skill_versions: i64,
}

static LIMITS: LazyLock<Limits> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../../packages/core/src/skills/limits.json"
    ))
    .expect("guidance limits")
});

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Skill {
    content: String,
    content_hash: String,
    description: String,
    name: String,
    skill_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BuiltinDefinition {
    content: String,
    description: String,
    name: String,
    skill_id: String,
}

fn load_builtin_skills(json: &str) -> Vec<Skill> {
    let definitions: Vec<BuiltinDefinition> =
        serde_json::from_str(json).expect("builtin guidance definitions");
    definitions
        .into_iter()
        .map(|definition| {
            let mut skill = Skill {
                content: definition.content,
                content_hash: String::new(),
                description: definition.description,
                name: definition.name,
                skill_id: definition.skill_id,
            };
            skill.content_hash = skill.text_hash();
            skill.validate().expect("valid builtin guidance");
            skill
        })
        .collect()
}

static BUILTINS: LazyLock<Vec<Skill>> = LazyLock::new(|| {
    load_builtin_skills(include_str!(
        "../../../../../packages/core/src/skills/builtins.json"
    ))
});

static HISTORICAL_BUILTINS: LazyLock<Vec<Skill>> = LazyLock::new(|| {
    load_builtin_skills(include_str!(
        "../../../../../packages/core/src/skills/historical-builtins.json"
    ))
});

fn builtin_by_id(id: &str) -> Option<&'static Skill> {
    BUILTINS.iter().find(|skill| skill.skill_id == id)
}

fn builtin_by_hash(hash: &str) -> Option<&'static Skill> {
    BUILTINS
        .iter()
        .chain(HISTORICAL_BUILTINS.iter())
        .find(|skill| skill.content_hash == hash)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pin {
    skill_id: String,
    content_hash: String,
    name: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Draft {
    additional_instructions: String,
    skills: Vec<Pin>,
}

// Match the canonical package serialized by core when checking its UTF-8 size.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Package<'a> {
    additional_instructions: &'a str,
    node_id: &'a str,
    skills: &'a [Skill],
}

type Nodes = BTreeMap<String, Draft>;

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Request {
    Read {
        project_id: String,
        #[serde(default = "include_library_by_default")]
        include_library: bool,
    },
    SaveSkill {
        skill: Skill,
        caller: String,
    },
    DeleteSkill {
        skill_id: String,
        caller: String,
    },
    SaveNode {
        project_id: String,
        node_id: String,
        draft: Draft,
        expected_guidance_revision: u64,
        caller: String,
    },
}

fn include_library_by_default() -> bool {
    true
}

fn user(caller: &str) -> Result<(), String> {
    if caller == "user" {
        Ok(())
    } else {
        Err("仅工作台用户可以编辑节点配置。".into())
    }
}

fn text_valid(value: &str, limit: usize, multiline: bool) -> bool {
    value.len() <= limit
        && !value.chars().any(|c| match c {
            '\t' | '\n' => !multiline,
            '\u{2028}' | '\u{2029}' => !multiline,
            '\u{feff}' => true,
            _ => c.is_control(),
        })
}

impl Skill {
    fn text_hash(&self) -> String {
        // Match core's canonical JSON text field order, independent of serde_json's map feature.
        #[derive(Serialize)]
        struct Text<'a> {
            content: &'a str,
            description: &'a str,
            name: &'a str,
        }
        let bytes = serde_json::to_vec(&Text {
            content: &self.content,
            description: &self.description,
            name: &self.name,
        })
        .expect("serialize skill text");
        format!("{:x}", Sha256::digest(bytes))
    }

    fn validate(&self) -> Result<(), String> {
        if !text_valid(&self.skill_id, LIMITS.skill_id_bytes, false)
            || self.skill_id.is_empty()
            || self.skill_id.contains(char::is_whitespace)
            || !text_valid(&self.name, LIMITS.skill_name_bytes, false)
            || self.name.trim().is_empty()
            || !text_valid(&self.description, LIMITS.skill_description_bytes, false)
            || !text_valid(&self.content, LIMITS.skill_content_bytes, true)
            || self.content.trim().is_empty()
        {
            return Err("Skill 字段有误或超出字节上限。".into());
        }
        if self.content_hash != self.text_hash() {
            return Err("Skill 正文校验失败。".into());
        }
        Ok(())
    }
}

impl Pin {
    fn builtin(&self) -> Result<Option<&'static Skill>, String> {
        if builtin_by_id(&self.skill_id).is_none() {
            return Ok(None);
        }
        builtin_by_hash(&self.content_hash)
            .filter(|skill| skill.skill_id == self.skill_id && skill.name == self.name)
            .map(Some)
            .ok_or_else(|| MISSING.into())
    }
}

fn stored_nodes(conn: &Connection, project_id: &str) -> Result<(i64, Nodes), String> {
    let row: Option<(i64, String)> = conn
        .query_row(
            "SELECT revision, nodes FROM workflow_guidance_drafts WHERE project_id=?1",
            [project_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(database_error)?;
    match row {
        Some((rev, json)) => Ok((
            rev,
            serde_json::from_str(&json).map_err(|_| "节点配置记录损坏。")?,
        )),
        None => Ok((0, Nodes::new())),
    }
}

fn load_blob(conn: &Connection, hash: &str) -> Result<Skill, String> {
    if let Some(builtin) = builtin_by_hash(hash) {
        return Ok(builtin.clone());
    }
    let raw: Option<String> = conn
        .query_row(
            "SELECT payload FROM workflow_guidance_blobs WHERE content_hash=?1",
            [hash],
            |r| r.get(0),
        )
        .optional()
        .map_err(database_error)?;
    let blob: Skill = serde_json::from_str(&raw.ok_or(MISSING)?).map_err(|_| MISSING)?;
    if blob.content_hash != hash {
        return Err(MISSING.into());
    }
    Ok(blob)
}

fn snapshot(conn: &Connection, project_id: &str, include_library: bool) -> Result<Value, String> {
    validate_id(project_id)?;
    let (revision, nodes) = stored_nodes(conn, project_id)?;
    let mut blobs: BTreeMap<_, _> = BUILTINS
        .iter()
        .map(|skill| (skill.content_hash.clone(), skill.clone()))
        .collect();
    for pin in nodes.values().flat_map(|draft| &draft.skills) {
        pin.builtin()?;
        if !blobs.contains_key(&pin.content_hash) {
            blobs.insert(
                pin.content_hash.clone(),
                load_blob(conn, &pin.content_hash)?,
            );
        }
    }
    let mut library = Vec::new();
    if include_library {
        library.extend(BUILTINS.iter().cloned());
        let mut stmt = conn
            .prepare("SELECT skill_id, content_hash FROM workflow_global_skills ORDER BY skill_id")
            .map_err(database_error)?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(database_error)?;
        for row in rows {
            let (id, hash) = row.map_err(database_error)?;
            if !blobs.contains_key(&hash) {
                blobs.insert(hash.clone(), load_blob(conn, &hash)?);
            }
            library.push(Skill {
                skill_id: id,
                ..blobs[&hash].clone()
            });
        }
    }
    Ok(json!({"guidanceRevision":revision, "nodes":nodes, "library":library, "blobs":blobs}))
}

fn save_skill(conn: &Connection, skill: &Skill) -> Result<Value, String> {
    if builtin_by_id(&skill.skill_id).is_some() {
        return Err(READ_ONLY.into());
    }
    skill.validate()?;
    let (count, bytes): (i64, i64) = conn.query_row(
        "SELECT count(*), coalesce(sum(content_bytes),0) FROM workflow_global_skills WHERE skill_id<>?1", [&skill.skill_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    ).map_err(database_error)?;
    if count >= LIMITS.library_skills
        || bytes + skill.content.len() as i64 > LIMITS.library_content_bytes
    {
        return Err("已达到 Skill 库数量或正文字节上限。".into());
    }
    let payload = json!(skill);
    store_skill_body(conn, skill, &payload)?;
    conn.execute(
        "INSERT INTO workflow_global_skills VALUES (?1,?2,?3) ON CONFLICT(skill_id) DO UPDATE SET
         content_hash=excluded.content_hash, content_bytes=excluded.content_bytes",
        params![
            skill.skill_id,
            skill.content_hash,
            skill.content.len() as i64
        ],
    )
    .map_err(database_error)?;
    conn.execute_batch(GC).map_err(database_error)?;
    Ok(payload)
}

fn store_skill_body(conn: &Connection, skill: &Skill, payload: &Value) -> Result<(), String> {
    let blob = match builtin_by_hash(&skill.content_hash) {
        Some(builtin) => builtin.clone(),
        None => {
            let inserted = conn.execute(
                "INSERT INTO workflow_guidance_blobs VALUES (?1,?2) ON CONFLICT(content_hash) DO NOTHING",
                params![skill.content_hash, payload.to_string()],
            ).map_err(database_error)?;
            if inserted != 0 {
                return Ok(());
            }
            load_blob(conn, &skill.content_hash)?
        }
    };
    if blob.content != skill.content
        || blob.description != skill.description
        || blob.name != skill.name
    {
        return Err("Skill 正文校验失败。".into());
    }
    Ok(())
}

fn load_mountable_pin(conn: &Connection, nodes: &Nodes, pin: &Pin) -> Result<Skill, String> {
    if let Some(builtin) = pin.builtin()? {
        return Ok(builtin.clone());
    }
    let visible: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM workflow_global_skills WHERE skill_id=?1 AND content_hash=?2)",
        params![pin.skill_id, pin.content_hash], |r| r.get(0),
    ).map_err(database_error)?;
    let already_pinned = nodes
        .values()
        .flat_map(|d| &d.skills)
        .any(|p| p.skill_id == pin.skill_id && p.content_hash == pin.content_hash);
    if !visible && !already_pinned {
        return Err(MISSING.into());
    }
    let blob = load_blob(conn, &pin.content_hash)?;
    if blob.name != pin.name {
        return Err(MISSING.into());
    }
    let mounted = Skill {
        skill_id: pin.skill_id.clone(),
        ..blob
    };
    mounted.validate()?;
    Ok(mounted)
}

fn validate_draft(
    conn: &Connection,
    nodes: &Nodes,
    node: &str,
    draft: &Draft,
) -> Result<(), String> {
    if !text_valid(
        &draft.additional_instructions,
        LIMITS.instruction_bytes,
        true,
    ) || draft.skills.len() > LIMITS.mounted_skills
    {
        return Err("节点指令或 Skill 数量无效。".into());
    }
    let mut skills = Vec::new();
    let mut ids = HashSet::new();
    for pin in &draft.skills {
        if !ids.insert(&pin.skill_id) {
            return Err(MISSING.into());
        }
        skills.push(load_mountable_pin(conn, nodes, pin)?);
    }
    let package = Package {
        additional_instructions: &draft.additional_instructions,
        node_id: node,
        skills: &skills,
    };
    if serde_json::to_vec(&package)
        .map_err(|e| e.to_string())?
        .len()
        > LIMITS.guidance_bytes
    {
        return Err("节点配置超过字节上限，请缩短指令或卸载 Skill。".into());
    }
    Ok(())
}

fn save_node(
    conn: &Connection,
    project: &str,
    node: &str,
    draft: Draft,
    expected: u64,
) -> Result<Value, String> {
    validate_id(project)?;
    if !super::is_workflow_instance(node) {
        return Err("工作流节点无效。".into());
    }
    let exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM project_heads WHERE id=?1)",
            [project],
            |r| r.get(0),
        )
        .map_err(database_error)?;
    if !exists {
        return Err("工程不存在。".into());
    }
    let (revision, mut nodes) = stored_nodes(conn, project)?;
    if expected >= MAX_GENERATION || revision != expected as i64 {
        return Err(CONFLICT.into());
    }

    validate_draft(conn, &nodes, node, &draft)?;
    nodes.insert(node.into(), draft);
    conn.execute("INSERT INTO workflow_guidance_drafts VALUES (?1,?2,?3) ON CONFLICT(project_id) DO UPDATE SET
        revision=excluded.revision, nodes=excluded.nodes", params![project, revision+1, json!(nodes).to_string()]).map_err(database_error)?;
    let builtin_ids = json!(BUILTINS
        .iter()
        .map(|skill| &skill.skill_id)
        .collect::<Vec<_>>());
    let pins: i64 = conn
        .query_row(
            "SELECT count(DISTINCT json_extract(pin.value, '$.contentHash'))
             FROM workflow_guidance_drafts d, json_each(d.nodes) node, json_each(node.value, '$.skills') pin
             WHERE json_extract(pin.value, '$.skillId') NOT IN (SELECT value FROM json_each(?1))",
            [builtin_ids.to_string()],
            |r| r.get(0),
        )
        .map_err(database_error)?;
    if pins > LIMITS.pinned_skill_versions {
        return Err("已达到工程挂载版本上限，请先卸载不用的 Skill。".into());
    }
    conn.execute_batch(GC).map_err(database_error)?;
    Ok(json!(revision + 1))
}

impl Library {
    pub(super) fn guidance(&self, request: Request) -> Result<Value, String> {
        let mut conn = self.connection().map_err(database_error)?;
        let mode = if matches!(request, Request::Read { .. }) {
            TransactionBehavior::Deferred
        } else {
            TransactionBehavior::Immediate
        };
        let tx = conn
            .transaction_with_behavior(mode)
            .map_err(database_error)?;
        let result = match request {
            Request::Read {
                project_id,
                include_library,
            } => snapshot(&tx, &project_id, include_library)?,
            Request::SaveSkill { caller, skill } => {
                user(&caller)?;
                save_skill(&tx, &skill)?
            }
            Request::DeleteSkill { caller, skill_id } => {
                user(&caller)?;
                if builtin_by_id(&skill_id).is_some() {
                    return Err(READ_ONLY.into());
                }
                tx.execute(
                    "DELETE FROM workflow_global_skills WHERE skill_id=?1",
                    [skill_id],
                )
                .map_err(database_error)?;
                tx.execute_batch(GC).map_err(database_error)?;
                Value::Null
            }
            Request::SaveNode {
                caller,
                project_id,
                node_id,
                draft,
                expected_guidance_revision,
            } => {
                user(&caller)?;
                save_node(
                    &tx,
                    &project_id,
                    &node_id,
                    draft,
                    expected_guidance_revision,
                )?
            }
        };
        tx.commit().map_err(database_error)?;
        Ok(result)
    }
}

#[tauri::command]
pub(crate) async fn library_guidance(
    library: State<'_, Library>,
    request: Request,
) -> Result<Value, String> {
    let library = library.inner().clone();
    crate::blocking(move || library.guidance(request)).await
}
