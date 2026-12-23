use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::sync::LazyLock;

mod live;
pub(super) use live::{delete_project, install_schema, LiveAction};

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
        BUILTINS.iter().chain(HISTORICAL_BUILTINS.iter())
            .find(|skill| skill.content_hash == self.content_hash && skill.skill_id == self.skill_id && skill.name == self.name)
            .map(Some)
            .ok_or_else(|| MISSING.into())
    }
}

pub(super) fn migration_skill(value: Option<&Value>, hash: &str) -> Result<Skill, String> {
    let skill = if let Some(value) = value {
        serde_json::from_value::<Skill>(value.clone()).map_err(|_| MISSING)?
    } else {
        builtin_by_hash(hash).ok_or(MISSING)?.clone()
    };
    if skill.content_hash != hash { return Err(MISSING.into()); }
    skill.validate()?;
    Ok(skill)
}

pub(super) fn validate_migrated_skill_head(id: &str, hash: &str, length: i64, value: Option<&Value>) -> Result<(), String> {
    if builtin_by_id(id).is_some() { return Err(READ_ONLY.into()); }
    let mut skill = migration_skill(value, hash)?;
    if i64::try_from(skill.content.len()).ok() != Some(length) { return Err(MISSING.into()); }
    skill.skill_id = id.into();
    skill.validate()
}

pub(super) fn verify_migrated_draft(nodes: &Value, load: impl Fn(&str) -> Result<Option<Value>, String>) -> Result<(), String> {
    let nodes: Nodes = serde_json::from_value(nodes.clone()).map_err(|_| "节点配置记录损坏。")?;
    for (node, draft) in &nodes {
        validate_node_draft(node, draft, |pin| {
            pin.builtin()?;
            let body = load(&pin.content_hash)?;
            let mut skill = migration_skill(body.as_ref(), &pin.content_hash)?;
            if skill.name != pin.name { return Err(MISSING.into()); }
            skill.skill_id.clone_from(&pin.skill_id);
            skill.validate()?;
            Ok(skill)
        })?;
    }
    Ok(())
}


fn validate_node_draft(
    node: &str,
    draft: &Draft,
    mut load: impl FnMut(&Pin) -> Result<Skill, String>,
) -> Result<(), String> {
    if !super::is_workflow_instance(node) { return Err("工作流节点无效。".into()); }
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
        skills.push(load(pin)?);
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


