use super::{builtin_by_hash, builtin_by_id, migration_skill, user, validate_node_draft, Draft, Nodes, Pin, Skill,
    BUILTINS, CONFLICT, LIMITS, MISSING, READ_ONLY};
use crate::library::{database_error as db, project_store::migration::retained_project_side, read_nonnegative_integer, MAX_GENERATION};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

type Result<T> = std::result::Result<T, String>;

pub(in crate::library) fn install_schema(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS guidance_skill_heads_v3(
            skill_id TEXT PRIMARY KEY, content_hash TEXT, content_bytes INTEGER
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS guidance_skill_content_v3 ON guidance_skill_heads_v3(content_hash);
        CREATE TABLE IF NOT EXISTS guidance_skill_blobs_v3(
            content_hash TEXT PRIMARY KEY, payload TEXT NOT NULL CHECK(json_valid(payload))
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS guidance_drafts_v3(
            project_id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
            nodes TEXT NOT NULL CHECK(json_type(nodes)='object')
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS guidance_pins_v3(
            project_id TEXT NOT NULL, content_hash TEXT NOT NULL, PRIMARY KEY(project_id, content_hash),
            FOREIGN KEY(project_id) REFERENCES guidance_drafts_v3(project_id) ON DELETE CASCADE
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS guidance_pin_content_v3 ON guidance_pins_v3(content_hash);
        CREATE VIEW IF NOT EXISTS guidance_directory_v3 AS
            SELECT skill_id,content_hash,content_bytes FROM guidance_skill_heads_v3 WHERE content_hash IS NOT NULL
            UNION ALL
            SELECT skill_id,content_hash,content_bytes FROM workflow_global_skills legacy
             WHERE NOT EXISTS(SELECT 1 FROM guidance_skill_heads_v3 live WHERE live.skill_id=legacy.skill_id);"
    ).map_err(db)
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(in crate::library) enum LiveAction {
    Read { include_library: bool },
    SaveSkill { skill: Skill, caller: String },
    DeleteSkill { skill_id: String, caller: String },
    SaveNode { node_id: String, draft: Draft, expected_guidance_revision: u64, caller: String },
}

impl LiveAction {
    pub(in crate::library) fn is_read(&self) -> bool { matches!(self, Self::Read { .. }) }

    pub(in crate::library) fn execute(self, tx: &Transaction<'_>, project: &str) -> Result<Value> {
        match self {
            Self::Read { include_library } => snapshot(tx, project, include_library),
            Self::SaveSkill { skill, caller } => {
                user(&caller)?;
                save_skill(tx, &skill)?;
                Ok(json!(skill))
            }
            Self::DeleteSkill { skill_id, caller } => {
                user(&caller)?;
                delete_skill(tx, &skill_id)?;
                Ok(Value::Null)
            }
            Self::SaveNode { node_id, draft, expected_guidance_revision, caller } => {
                user(&caller)?;
                save_node(tx, project, &node_id, draft, expected_guidance_revision)
            }
        }
    }
}

fn nodes(tx: &Transaction<'_>, project: &str) -> Result<(u64, Nodes, bool)> {
    let overlay: Option<(u64, String)> = tx.query_row(
        "SELECT revision,nodes FROM guidance_drafts_v3 WHERE project_id=?1", [project],
        |row| Ok((read_nonnegative_integer(row, 0)?, row.get(1)?)),
    ).optional().map_err(db)?;
    if let Some((revision, raw)) = overlay {
        let nodes = serde_json::from_str(&raw).map_err(|_| "节点配置记录损坏。")?;
        return Ok((revision, nodes, false));
    }
    let Some(seed) = retained_project_side(tx, project, "guidanceDrafts", project)? else {
        return Ok((0, Nodes::new(), false));
    };
    let revision = seed["guidanceRevision"].as_u64().filter(|value| (1..=MAX_GENERATION).contains(value))
        .ok_or("节点配置版本损坏。")?;
    let nodes = serde_json::from_value(seed["nodes"].clone()).map_err(|_| "节点配置记录损坏。")?;
    Ok((revision, nodes, true))
}

fn live_body(tx: &Transaction<'_>, hash: &str) -> Result<Option<Skill>> {
    let raw: Option<String> = tx.query_row(
        "SELECT payload FROM guidance_skill_blobs_v3 WHERE content_hash=?1", [hash], |row| row.get(0),
    ).optional().map_err(db)?;
    raw.map(|raw| {
        let value = serde_json::from_str(&raw).map_err(|_| MISSING)?;
        migration_skill(Some(&value), hash)
    }).transpose()
}

fn directory_body(tx: &Transaction<'_>, hash: &str) -> Result<Skill> {
    if let Some(skill) = builtin_by_hash(hash) { return Ok(skill.clone()); }
    if let Some(skill) = live_body(tx, hash)? { return Ok(skill); }
    let raw: Option<String> = tx.query_row(
        "SELECT payload FROM workflow_guidance_blobs WHERE content_hash=?1", [hash], |row| row.get(0),
    ).optional().map_err(db)?;
    let value = serde_json::from_str(&raw.ok_or(MISSING)?).map_err(|_| MISSING)?;
    migration_skill(Some(&value), hash)
}

fn pinned_body(tx: &Transaction<'_>, project: &str, seeded: bool, pin: &Pin) -> Result<Skill> {
    let builtin = pin.builtin()?.or_else(|| builtin_by_hash(&pin.content_hash));
    if seeded {
        let held = retained_project_side(tx, project, "skillBlobs", &pin.content_hash)?;
        if let Some(value) = held.as_ref() { return migration_skill(Some(value), &pin.content_hash); }
        return builtin.cloned().ok_or_else(|| MISSING.into());
    }
    if let Some(skill) = builtin { return Ok(skill.clone()); }
    live_body(tx, &pin.content_hash)?.ok_or_else(|| MISSING.into())
}

fn alias(pin: &Pin, mut skill: Skill) -> Result<Skill> {
    if skill.name != pin.name || skill.content_hash != pin.content_hash { return Err(MISSING.into()); }
    skill.skill_id.clone_from(&pin.skill_id);
    skill.validate()?;
    Ok(skill)
}

fn directory(tx: &Transaction<'_>) -> Result<Vec<Skill>> {
    let mut stmt = tx.prepare("SELECT skill_id,content_hash,content_bytes FROM guidance_directory_v3 ORDER BY skill_id")
        .map_err(db)?;
    let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?)))
        .map_err(db)?;
    rows.map(|row| {
        let (id, hash, bytes) = row.map_err(db)?;
        if builtin_by_id(&id).is_some() { return Err(READ_ONLY.into()); }
        let skill = Skill { skill_id: id, ..directory_body(tx, &hash)? };
        skill.validate()?;
        if i64::try_from(skill.content.len()).ok() != Some(bytes) { return Err(MISSING.into()); }
        Ok(skill)
    }).collect()
}

fn snapshot(tx: &Transaction<'_>, project: &str, include_library: bool) -> Result<Value> {
    let (revision, nodes, seeded) = nodes(tx, project)?;
    let mut blobs: BTreeMap<String, Skill> = BUILTINS.iter().map(|skill| (skill.content_hash.clone(), skill.clone())).collect();
    for (node, draft) in &nodes {
        validate_node_draft(node, draft, |pin| {
            let body = pinned_body(tx, project, seeded, pin)?;
            let mounted = alias(pin, body.clone())?;
            blobs.entry(pin.content_hash.clone()).or_insert(body);
            Ok(mounted)
        })?;
    }
    let mut library = Vec::new();
    if include_library {
        library.extend(BUILTINS.iter().cloned());
        for skill in directory(tx)? {
            blobs.entry(skill.content_hash.clone()).or_insert_with(|| skill.clone());
            library.push(skill);
        }
    }
    Ok(json!({"guidanceRevision":revision,"nodes":nodes,"library":library,"blobs":blobs}))
}

fn store_blob(tx: &Transaction<'_>, skill: &Skill) -> Result<()> {
    if builtin_by_hash(&skill.content_hash).is_none() {
        let raw = serde_json::to_string(skill).map_err(|error| error.to_string())?;
        tx.execute("INSERT INTO guidance_skill_blobs_v3 VALUES(?1,?2) ON CONFLICT(content_hash) DO NOTHING",
            params![skill.content_hash, raw]).map_err(db)?;
        live_body(tx, &skill.content_hash)?.ok_or(MISSING)?;
    }
    Ok(())
}

fn visible_hash(tx: &Transaction<'_>, id: &str) -> Result<Option<String>> {
    tx.query_row("SELECT content_hash FROM guidance_directory_v3 WHERE skill_id=?1", [id], |row| row.get(0))
        .optional().map_err(db)
}

fn collect(tx: &Transaction<'_>, hash: &str) -> Result<()> {
    tx.execute("DELETE FROM guidance_skill_blobs_v3 WHERE content_hash=?1
        AND NOT EXISTS(SELECT 1 FROM guidance_skill_heads_v3 WHERE content_hash=?1)
        AND NOT EXISTS(SELECT 1 FROM guidance_pins_v3 WHERE content_hash=?1)", [hash]).map_err(db)?;
    Ok(())
}

fn save_skill(tx: &Transaction<'_>, skill: &Skill) -> Result<()> {
    if builtin_by_id(&skill.skill_id).is_some() { return Err(READ_ONLY.into()); }
    skill.validate()?;
    let previous = visible_hash(tx, &skill.skill_id)?;
    let others: Vec<Skill> = directory(tx)?.into_iter().filter(|entry| entry.skill_id != skill.skill_id).collect();
    let quota = "已达到 Skill 库数量或正文字节上限。";
    let content_bytes = i64::try_from(skill.content.len()).map_err(|_| quota)?;
    let count = i64::try_from(others.len()).map_err(|_| quota)?;
    let bytes = others.iter().try_fold(content_bytes, |total, entry| {
        let length = i64::try_from(entry.content.len()).map_err(|_| quota)?;
        total.checked_add(length).ok_or(quota)
    })?;
    if count >= LIMITS.library_skills || bytes > LIMITS.library_content_bytes {
        return Err(quota.into());
    }
    store_blob(tx, skill)?;
    tx.execute("INSERT INTO guidance_skill_heads_v3 VALUES(?1,?2,?3) ON CONFLICT(skill_id)
        DO UPDATE SET content_hash=excluded.content_hash,content_bytes=excluded.content_bytes",
        params![skill.skill_id, skill.content_hash, content_bytes]).map_err(db)?;
    if let Some(hash) = previous { collect(tx, &hash)?; }
    Ok(())
}

fn delete_skill(tx: &Transaction<'_>, id: &str) -> Result<()> {
    if builtin_by_id(id).is_some() { return Err(READ_ONLY.into()); }
    let Some(hash) = visible_hash(tx, id)? else { return Ok(()); };
    tx.execute("DELETE FROM guidance_skill_heads_v3 WHERE skill_id=?1", [id]).map_err(db)?;
    tx.execute("INSERT INTO guidance_skill_heads_v3 SELECT skill_id,NULL,NULL FROM workflow_global_skills WHERE skill_id=?1", [id])
        .map_err(db)?;
    collect(tx, &hash)
}

fn mount(tx: &Transaction<'_>, project: &str, seeded: bool, prior: &Nodes, pin: &Pin) -> Result<Skill> {
    let pinned = prior.values().flat_map(|draft| &draft.skills)
        .any(|earlier| earlier.skill_id == pin.skill_id && earlier.content_hash == pin.content_hash);
    let body = if pin.builtin()?.is_some() || pinned {
        pinned_body(tx, project, seeded, pin)?
    } else {
        if visible_hash(tx, &pin.skill_id)?.as_deref() != Some(&pin.content_hash) { return Err(MISSING.into()); }
        directory_body(tx, &pin.content_hash)?
    };
    alias(pin, body)
}

fn project_pins(tx: &Transaction<'_>, project: &str) -> Result<Vec<String>> {
    let mut stmt = tx.prepare("SELECT content_hash FROM guidance_pins_v3 WHERE project_id=?1").map_err(db)?;
    let rows = stmt.query_map([project], |row| row.get(0)).map_err(db)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db)
}

fn check_pin_quota(tx: &Transaction<'_>) -> Result<()> {
    let builtin_ids = json!(BUILTINS.iter().map(|skill| &skill.skill_id).collect::<Vec<_>>()).to_string();
    let count: i64 = tx.query_row(
        "SELECT count(*) FROM (
           SELECT content_hash FROM guidance_pins_v3
           UNION
           SELECT json_extract(pin.value,'$.contentHash') FROM workflow_guidance_drafts d
             JOIN project_heads old ON old.id=d.project_id
             LEFT JOIN project_heads_v3 head ON head.project_id=d.project_id
             LEFT JOIN guidance_drafts_v3 live ON live.project_id=d.project_id,
             json_each(d.nodes) node, json_each(node.value,'$.skills') pin
           WHERE live.project_id IS NULL AND coalesce(head.tombstone,0)=0
             AND json_extract(pin.value,'$.skillId') NOT IN (SELECT value FROM json_each(?1))
         )", [&builtin_ids], |row| row.get(0),
    ).map_err(db)?;
    if count > LIMITS.pinned_skill_versions { return Err("已达到工程挂载版本上限，请先卸载不用的 Skill。".into()); }
    Ok(())
}

fn save_node(tx: &Transaction<'_>, project: &str, node: &str, draft: Draft, expected: u64) -> Result<Value> {
    let (revision, mut nodes, seeded) = nodes(tx, project)?;
    if revision != expected || revision >= MAX_GENERATION { return Err(CONFLICT.into()); }
    let mut mounted = BTreeMap::new();
    validate_node_draft(node, &draft, |pin| {
        let skill = mount(tx, project, seeded, &nodes, pin)?;
        mounted.entry(pin.content_hash.clone()).or_insert_with(|| skill.clone());
        Ok(skill)
    })?;
    nodes.insert(node.into(), draft);
    let mut pins = BTreeSet::new();
    for pin in nodes.values().flat_map(|draft| &draft.skills) {
        if pin.builtin()?.is_some() { continue; }
        if pins.insert(pin.content_hash.as_str()) {
            let body = match mounted.get(&pin.content_hash) {
                Some(skill) => skill.clone(),
                None => pinned_body(tx, project, seeded, pin)?,
            };
            if body.name != pin.name { return Err(MISSING.into()); }
            store_blob(tx, &body)?;
        }
    }
    let previous = project_pins(tx, project)?;
    let next = revision + 1;
    let stored_revision = i64::try_from(next).map_err(|_| CONFLICT)?;
    tx.execute("INSERT INTO guidance_drafts_v3 VALUES(?1,?2,?3) ON CONFLICT(project_id)
        DO UPDATE SET revision=excluded.revision,nodes=excluded.nodes",
        params![project, stored_revision, serde_json::to_string(&nodes).map_err(|error| error.to_string())?]).map_err(db)?;
    tx.execute("DELETE FROM guidance_pins_v3 WHERE project_id=?1", [project]).map_err(db)?;
    for hash in &pins {
        tx.execute("INSERT INTO guidance_pins_v3 VALUES(?1,?2)", params![project, hash]).map_err(db)?;
    }
    check_pin_quota(tx)?;
    for hash in previous { if !pins.contains(hash.as_str()) { collect(tx, &hash)?; } }
    Ok(json!(next))
}

pub(in crate::library) fn delete_project(tx: &Transaction<'_>, project: &str) -> Result<()> {
    let installed: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='guidance_drafts_v3')",
        [], |row| row.get(0),
    ).map_err(db)?;
    if !installed { return Ok(()); }
    let hashes = project_pins(tx, project)?;
    tx.execute("DELETE FROM guidance_pins_v3 WHERE project_id=?1", [project]).map_err(db)?;
    tx.execute("DELETE FROM guidance_drafts_v3 WHERE project_id=?1", [project]).map_err(db)?;
    for hash in hashes { collect(tx, &hash)?; }
    Ok(())
}
