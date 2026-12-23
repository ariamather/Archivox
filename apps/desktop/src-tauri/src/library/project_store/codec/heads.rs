//! Derive v3 head rows from a pinned prior and independently verified native facts.

use crate::library::project_store::canonical::{canonical_json, head_token, project_refs_digest, validate_head, Commit};
use crate::library::project_store::codec::path::{
    project_path_move_title, validate_project_path_checkpoint, validate_project_path_step,
    ProjectPathCheckpoint, ProjectPathMove, ProjectPathPoint, ProjectPathRecord, ProjectPathStep,
};
use crate::library::MAX_GENERATION;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

const TYPE_10: u16 = 10;
const MAX_RAW_BYTES: u64 = 4 * 1024 * 1024;
const AXES: [&str; 3] = ["width", "height", "length"];
const BRANCH_SUFFIX: &str = " · 历史分支";

/// Projection of a structurally validated control. No signed head enters derivation.
pub(in crate::library) struct ProjectHeadRequest<'a> {
    project_id: &'a Value,
    op_id: &'a Value,
    expected: &'a Value,
    mutation: &'a Value,
    origin: &'a Value,
}

impl<'a> ProjectHeadRequest<'a> {
    pub(in crate::library) fn from_commit(commit: &'a Commit) -> Self {
        let value = commit.as_value();
        Self {
            project_id: &value["projectId"],
            op_id: &value["opId"],
            expected: &value["expected"],
            mutation: &value["mutation"],
            origin: &value["origin"],
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::library) enum ProjectHeadWriteOrigin {
    User,
    Agent,
    Workflow,
}

/// Resolve from the native entry point and trusted operation scope for this control.
/// Replication authorization requires the bound workflow capability and a live run.
pub(in crate::library) struct ProjectHeadAuthority {
    pub(in crate::library) origin: ProjectHeadWriteOrigin,
    pub(in crate::library) replication_authorized: bool,
}

/// Full typed addresses reconstructed by independent S1 application or replay.
#[derive(Clone, Copy)]
pub(in crate::library) struct ProjectHeadEffectiveRefs<'a> {
    pub(in crate::library) current: &'a Value,
    pub(in crate::library) parts: &'a Value,
    pub(in crate::library) workflow: &'a Value,
}

/// From replay planning with cursor and tip both at the retained point. The
/// caller verifies the checkpoint contents and ancestry under the proper scope.
pub(in crate::library) struct ProjectHeadRetainedCheckpoint<'a> {
    pub(in crate::library) target: &'a ProjectPathPoint,
    pub(in crate::library) anchor: &'a ProjectPathPoint,
    pub(in crate::library) checkpoint: Option<&'a Value>,
}

/// Canonical path base ({baseId, root, title, checkpoint}) and verified type-10
/// base metadata. Geometry and the metadata's referenced records are preflighted.
#[derive(Clone, Copy)]
pub(in crate::library) struct ProjectHeadBase<'a> {
    pub(in crate::library) path: &'a Value,
    pub(in crate::library) metadata: &'a Value,
}

pub(in crate::library) struct ProjectHeadNavigation<'a> {
    pub(in crate::library) base: ProjectHeadBase<'a>,
    pub(in crate::library) movement: &'a ProjectPathMove,
    pub(in crate::library) effective: ProjectHeadEffectiveRefs<'a>,
    /// Exact decoded type-6 step for the indexed move's title edge, if any.
    pub(in crate::library) title_step: Option<&'a ProjectPathStep>,
}

pub(in crate::library) struct ProjectHeadSnapshot<'a> {
    pub(in crate::library) intent: &'a Value,
    pub(in crate::library) base: ProjectHeadBase<'a>,
    pub(in crate::library) cursor: &'a ProjectPathPoint,
    pub(in crate::library) latest: &'a ProjectPathPoint,
    pub(in crate::library) retained_checkpoint: ProjectHeadRetainedCheckpoint<'a>,
    pub(in crate::library) effective: ProjectHeadEffectiveRefs<'a>,
    pub(in crate::library) attachments: &'a Value,
    /// Verified import/draft counters. Retained history alone cannot recover them.
    pub(in crate::library) revision: u64,
    pub(in crate::library) block_revision: u64,
    /// Independently audited path identities, in ascending order, excluding the base.
    pub(in crate::library) node_ids: &'a [String],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::library) enum ProjectHeadEditMode {
    Keep,
    Grow,
    ManualResize,
    WorkflowExpansion,
}

/// Use the size and mode from independent admission. For a scoped edit, bind the
/// exact verified scope reference and native selection/write-domain revisions.
pub(in crate::library) struct ProjectHeadEdit<'a> {
    pub(in crate::library) intent: &'a Value,
    pub(in crate::library) size: &'a Value,
    pub(in crate::library) mode: ProjectHeadEditMode,
    pub(in crate::library) permissions: Option<&'a Value>,
    pub(in crate::library) effective: ProjectHeadEffectiveRefs<'a>,
    pub(in crate::library) attachments: &'a Value,
}

pub(in crate::library) struct ProjectHeadFork<'a> {
    pub(in crate::library) latest: ProjectHeadNavigation<'a>,
    pub(in crate::library) retained_checkpoint: ProjectHeadRetainedCheckpoint<'a>,
}

pub(in crate::library) struct ProjectHeadAppend<'a> {
    pub(in crate::library) edit: ProjectHeadEdit<'a>,
    pub(in crate::library) base: ProjectHeadBase<'a>,
    pub(in crate::library) cursor: &'a ProjectPathPoint,
    /// Construct with the path verifier, including its jump and ID checks.
    pub(in crate::library) successor: &'a ProjectPathRecord,
    pub(in crate::library) step: &'a ProjectPathStep,
    pub(in crate::library) checkpoint: Option<&'a ProjectPathCheckpoint>,
    /// Presence of actual decoded S1 named-parts and workflow deltas on this step.
    pub(in crate::library) parts_changed: bool,
    pub(in crate::library) workflow_changed: bool,
    pub(in crate::library) fork: Option<ProjectHeadFork<'a>>,
}

/// These are in-process facts. Resolve roles out of exact scoped record membership,
/// verify bytes before decode, and independently validate state, scope and policy.
/// Each fact set is tied to this request and pin by native preflight.
pub(in crate::library) enum ProjectHeadFacts<'a> {
    Create(ProjectHeadSnapshot<'a>),
    Replace(ProjectHeadSnapshot<'a>),
    Append(ProjectHeadAppend<'a>),
    Move(ProjectHeadNavigation<'a>),
    Update(ProjectHeadEdit<'a>),
    Copy { latest: Option<ProjectHeadNavigation<'a>> },
    Delete { deletion: &'a Value },
    None,
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::library) struct DerivedProjectRecordHeads {
    /// Complete live row or tombstone. Delete uses a null receipt after-token.
    pub(in crate::library) primary: Value,
    pub(in crate::library) primary_changed: bool,
    pub(in crate::library) secondary: Option<Value>,
    /// Reserve in the committing transaction, including existing tombstoned IDs.
    pub(in crate::library) project_ids: Vec<String>,
    pub(in crate::library) base_ids: Vec<String>,
    pub(in crate::library) node_ids: Vec<String>,
    pub(in crate::library) tombstone_id: Option<String>,
}

fn require(condition: bool, field: &str) -> Result<(), String> {
    condition.then_some(()).ok_or_else(|| format!("Invalid project record head transition: {field}"))
}

fn exact(left: &Value, right: &Value) -> Result<bool, String> {
    Ok(canonical_json(left)? == canonical_json(right)?)
}

fn fields(value: &Value, required: &[&str], optional: &[&str]) -> bool {
    value.as_object().is_some_and(|row| {
        required.iter().all(|key| row.contains_key(*key))
            && row.keys().all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
    })
}

fn counter(value: &Value) -> Result<u64, String> {
    if let Some(number) = value.as_u64().filter(|number| *number <= MAX_GENERATION) {
        return Ok(number);
    }
    Err("Invalid project record head transition: safe counter".into())
}

fn advance(value: &Value, by: bool) -> Result<u64, String> {
    let next = counter(value)? + by as u64;
    require(next <= MAX_GENERATION, "counter overflow")?;
    Ok(next)
}

fn whitespace(ch: char) -> bool {
    matches!(ch, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn history_id(id: &str) -> bool {
    if id.contains('\0') || id.trim_matches(whitespace).is_empty() {
        return false;
    }
    id.encode_utf16().take(513).count() <= 512 || id.rsplit_once(':').is_some_and(|(prefix, suffix)| {
        prefix.encode_utf16().take(513).count() <= 512 && !prefix.trim_matches(whitespace).is_empty()
            && suffix.len() <= 16 && suffix.parse::<u64>().is_ok_and(|n| n <= MAX_GENERATION && n.to_string() == suffix)
    })
}

fn descriptor_title(value: &Value) -> bool {
    value.as_str().is_some_and(|title| {
        !title.contains('\0') && !title.trim_matches(whitespace).is_empty() && title.encode_utf16().count() <= 1024
    })
}

fn reference(value: &Value, record_type: u16, nullable: bool) -> bool {
    (nullable && value.is_null()) || (fields(value, &["type", "hash", "rawBytes"], &[])
        && value["type"].as_u64() == Some(u64::from(record_type))
        && value["rawBytes"].as_u64().is_some_and(|raw| (1..=MAX_RAW_BYTES).contains(&raw))
        && value["hash"].as_str().is_some_and(|hash| hash.len() == 64
            && hash.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))))
}

fn type_10_ref(raw: &[u8]) -> Value {
    let mut hash = Sha256::new();
    hash.update(b"VSREC1");
    hash.update(TYPE_10.to_le_bytes());
    hash.update(raw);
    json!({"type": TYPE_10, "hash": format!("{:x}", hash.finalize()), "rawBytes": raw.len()})
}

fn descriptor(value: &Value, address: &Value, role: &str) -> Result<(), String> {
    require(value["formatVersion"].as_u64() == Some(3) && value["kind"].as_str() == Some(role), role)?;
    require(reference(address, TYPE_10, false) && *address == type_10_ref(&canonical_json(value)?),
        "type-10 descriptor address")
}

fn checked_head(mut row: Value) -> Result<Value, String> {
    let digest = project_refs_digest(&row["checkpoint"], &row["refs"])?;
    row["refsDigest"] = Value::from(digest);
    validate_head(&row)?;
    Ok(row)
}

fn validate_size(value: &Value) -> Result<(), String> {
    require(fields(value, &AXES, &[]) && AXES.into_iter().all(|axis| counter(&value[axis]).is_ok_and(|n| n > 0)), "size")
}

fn size_fits(old: &Value, new: &Value) -> bool {
    AXES.into_iter().all(|axis| old[axis].as_u64() <= new[axis].as_u64())
}

fn validate_base(base: ProjectHeadBase<'_>, metadata_ref: &Value) -> Result<(), String> {
    let path = base.path;
    let meta = base.metadata;
    descriptor(meta, metadata_ref, "baseMetadata")?;
    require(fields(path, &["baseId", "root", "title", "checkpoint"], &[])
        && path["baseId"].as_str().is_some_and(history_id) && reference(&path["root"], 2, false)
        && reference(&path["checkpoint"], 7, true)
        && fields(meta, &["formatVersion", "kind", "title", "origin", "parts", "workflow"], &[])
        && descriptor_title(&meta["title"]) && meta["title"] == path["title"]
        && meta["origin"].as_array().is_some_and(|axes| axes.len() == 3
            && axes.iter().all(|axis| axis.as_i64().is_some_and(|n| n.unsigned_abs() <= MAX_GENERATION)))
        && reference(&meta["parts"], TYPE_10, true) && reference(&meta["workflow"], TYPE_10, true), "base metadata")
}

fn validate_live_base(before: &Value, base: ProjectHeadBase<'_>) -> Result<(), String> {
    require(base.path["baseId"] == before["baseId"] && base.path["root"] == before["refs"]["base"], "live base binding")?;
    validate_base(base, &before["refs"]["baseMetadata"])
}

fn path_point(base: &Value, record: Option<&ProjectPathRecord>) -> ProjectPathPoint {
    let token = json!({"position": record.map_or(0, |r| r.node().position),
        "editId": record.map(|r| &r.node().node_id), "path": record.map(ProjectPathRecord::reference)});
    let root = record.map_or(&base["root"], |r| &r.node().root).clone();
    let title = record.map_or_else(|| base["title"].as_str().unwrap_or_default(), |r| r.node().title.as_str()).to_owned();
    ProjectPathPoint { token, root, title, record: record.cloned() }
}

fn validate_point(base: &Value, point: &ProjectPathPoint) -> Result<(), String> {
    // ProjectPathRecord is constructed only by the typed path codec/verifier.
    let record = point.record.as_ref();
    let token = &point.token;
    require(fields(token, &["position", "editId", "path"], &[])
        && token["position"].as_u64() == Some(position(point))
        && token["editId"] == json!(record.map(|record| &record.node().node_id))
        && &token["path"] == record.map_or(&Value::Null, ProjectPathRecord::reference), "path point token")?;
    match record {
        Some(record) => {
            let node = record.node();
            require(base["baseId"].as_str() == Some(node.base_id.as_str()) && point.root == node.root
                && point.title == node.title, "path point state")
        }
        None => require(point.root == base["root"] && base["title"].as_str() == Some(point.title.as_str()), "base point state"),
    }
}

fn position(point: &ProjectPathPoint) -> u64 {
    point.record.as_ref().map_or(0, |record| record.node().position)
}

fn checkpoint_position(point: &ProjectPathPoint) -> u64 {
    point.record.as_ref().map_or(0, |record| record.node().checkpoint_position)
}

fn bind_cursor(before: &Value, point: &ProjectPathPoint) -> Result<(), String> {
    require(point.token["position"] == before["cursor"] && point.token["editId"] == before["headEditId"]
        && point.token["path"] == before["refs"]["cursorNode"] && point.root == before["refs"]["current"], "live cursor binding")
}

fn bind_tip(before: &Value, point: &ProjectPathPoint) -> Result<(), String> {
    require(point.token["position"] == before["latestVersion"] && point.token["editId"] == before["latestEditId"]
        && point.token["path"] == before["refs"]["tip"], "live tip binding")?;
    if let Some(checkpoint) = point.record.as_ref().and_then(|record| record.node().checkpoint.as_ref()) {
        require(*checkpoint == before["checkpoint"], "live tip checkpoint")?;
    }
    Ok(())
}

fn bind_effective(base: ProjectHeadBase<'_>, point: &ProjectPathPoint, effective: ProjectHeadEffectiveRefs<'_>) -> Result<(), String> {
    require(point.root == *effective.current && reference(effective.parts, TYPE_10, true)
        && reference(effective.workflow, TYPE_10, true), "effective scene references")?;
    require(point.record.is_some() || (base.metadata["parts"] == *effective.parts
        && base.metadata["workflow"] == *effective.workflow), "effective base metadata")
}

fn bind_retained_checkpoint<'a>(base: &Value, point: &ProjectPathPoint, proof: &ProjectHeadRetainedCheckpoint<'a>) -> Result<&'a Value, String> {
    validate_point(base, proof.anchor)?;
    let at = checkpoint_position(point);
    require(point == proof.target && position(proof.anchor) == at
        && (at != position(point) || proof.anchor == point), "retained checkpoint path")?;
    let checkpoint = match &proof.anchor.record {
        Some(record) => record.node().checkpoint.as_ref().ok_or("Missing retained project checkpoint")?,
        None => &base["checkpoint"],
    };
    let claimed = proof.checkpoint.unwrap_or(&Value::Null);
    require(checkpoint == claimed, "retained checkpoint reference")?;
    Ok(claimed)
}

fn root_changed(before: &Value, after: &Value) -> Result<bool, String> {
    let changed = before["hash"] != after["hash"];
    require(changed || before == after, "root reference binding")?;
    Ok(changed)
}

fn snapshot_ids(facts: &ProjectHeadSnapshot<'_>) -> Result<Vec<String>, String> {
    let base = facts.base.path["baseId"].as_str().ok_or("Missing project base identity")?;
    let ids = facts.node_ids;
    let at = |point| usize::try_from(position(point)).ok().and_then(|pos| pos.checked_sub(1));
    let selected = at(facts.cursor).and_then(|index| ids.get(index));
    require(u64::try_from(ids.len()).ok() == Some(position(facts.latest))
        && ids.last().map(String::as_str) == facts.latest.token["editId"].as_str()
        && selected.map(String::as_str) == facts.cursor.token["editId"].as_str(), "snapshot path identities")?;
    let mut seen = HashSet::from([base]);
    require(ids.iter().all(|id| history_id(id) && seen.insert(id.as_str())), "duplicate or invalid snapshot identity")?;
    Ok(ids.to_vec())
}

fn snapshot_counters(facts: &ProjectHeadSnapshot<'_>) -> Result<(), String> {
    let version = position(facts.latest);
    let blocks = path_count(facts.latest, |record| record.node().touched_count);
    let redo = position(facts.cursor) < version;
    let moved_blocks = redo && root_changed(&facts.cursor.root, &facts.latest.root)?;
    let no_block_move = redo && facts.revision == version + 1 && !moved_blocks;
    require(facts.revision <= MAX_GENERATION && facts.block_revision <= facts.revision
        && facts.revision >= version + redo as u64 && facts.block_revision >= blocks + moved_blocks as u64
        && facts.revision - facts.block_revision >= version - blocks + no_block_move as u64, "retained revision counters")
}

fn snapshot_head(project_id: &Value, generation: u64, address: &Value, facts: &ProjectHeadSnapshot<'_>) -> Result<Value, String> {
    let intent = facts.intent;
    descriptor(intent, address, "snapshot")?;
    require(fields(intent, &["formatVersion", "kind", "baseId", "lineage", "summary", "cursor", "latestVersion",
        "revision", "blockRevision", "base", "tip", "cursorNode", "checkpoint", "baseMetadata", "attachments"], &[])
        && descriptor_title(&intent["summary"]["title"]), "snapshot shape")?;
    validate_base(facts.base, &intent["baseMetadata"])?;
    let base = facts.base.path;
    validate_point(base, facts.cursor)?;
    validate_point(base, facts.latest)?;
    let checkpoint = bind_retained_checkpoint(base, facts.latest, &facts.retained_checkpoint)?;
    require(intent["baseId"] == base["baseId"] && intent["base"] == base["root"]
        && intent["cursor"] == facts.cursor.token["position"] && intent["latestVersion"] == facts.latest.token["position"]
        && intent["cursorNode"] == facts.cursor.token["path"] && intent["tip"] == facts.latest.token["path"]
        && intent["checkpoint"] == *checkpoint && intent["revision"].as_u64() == Some(facts.revision)
        && intent["blockRevision"].as_u64() == Some(facts.block_revision)
        && intent["attachments"] == *facts.attachments, "snapshot evidence")?;
    snapshot_counters(facts)?;
    bind_effective(facts.base, facts.cursor, facts.effective)?;
    let effective = facts.effective;
    checked_head(json!({
        "formatVersion": 3, "id": project_id, "generation": generation, "baseId": base["baseId"],
        "lineage": intent["lineage"], "summary": intent["summary"], "cursor": facts.cursor.token["position"],
        "headEditId": facts.cursor.token["editId"], "root": effective.current["hash"],
        "latestVersion": facts.latest.token["position"], "latestEditId": facts.latest.token["editId"],
        "revision": facts.revision, "blockRevision": facts.block_revision, "baseRoot": base["root"]["hash"],
        "checkpoint": checkpoint, "refs": {"current": effective.current, "base": base["root"],
            "tip": facts.latest.token["path"], "cursorNode": facts.cursor.token["path"], "baseMetadata": intent["baseMetadata"],
            "parts": effective.parts, "workflow": effective.workflow, "attachments": facts.attachments}
    }))
}

fn transition_origin(authority: &ProjectHeadAuthority, before: &Value, restricted: bool) -> Result<(), String> {
    if before["summary"]["workflowMode"].as_str() == Some("strict_replication") {
        require(authority.origin != ProjectHeadWriteOrigin::Agent
            && (!restricted || authority.origin == ProjectHeadWriteOrigin::User || authority.replication_authorized),
            "strict replication origin")?;
    }
    Ok(())
}

fn bind_edit_size(before: &Value, edit: &ProjectHeadEdit<'_>, block_count: Option<u64>,
    authority: &ProjectHeadAuthority) -> Result<(), String> {
    use ProjectHeadEditMode::{Grow, Keep, ManualResize, WorkflowExpansion};
    use ProjectHeadWriteOrigin::Workflow;

    let change = &edit.intent["size"];
    let old = &before["summary"]["size"];
    validate_size(edit.size)?;
    if edit.mode == Keep {
        return require(fields(change, &["kind"], &[]) && change["kind"].as_str() == Some("keep")
            && edit.size == old, "keep size");
    }
    require(fields(change, &["kind", "before", "after"], &[]) && change["before"] == *old
        && change["after"] == *edit.size && edit.size != old, "size evidence")?;
    let kind = change["kind"].as_str();
    let permits_ordinary_resize = before["summary"]["workflowMode"].as_str() != Some("strict_replication")
        && authority.origin != Workflow;
    let admitted = match edit.mode {
        Grow => kind == Some("grow") && block_count.is_some_and(|count| count > 0)
            && permits_ordinary_resize && before["summary"]["expandable"].as_bool() == Some(true) && size_fits(old, edit.size),
        ManualResize => kind == Some("resize") && block_count.is_none() && permits_ordinary_resize,
        WorkflowExpansion => kind == Some("resize") && block_count == Some(0)
            && authority.origin == Workflow && size_fits(old, edit.size),
        Keep => unreachable!("keep returned above"),
    };
    require(admitted, "size mode or origin")
}

fn bind_permissions(edit: &ProjectHeadEdit<'_>, is_append: bool, archived: bool) -> Result<(), String> {
    let signed = &edit.intent["permissions"];
    let Some(verified) = edit.permissions else {
        return require(signed.is_null() && !is_append && edit.mode == ProjectHeadEditMode::Keep, "missing edit scope");
    };
    require(!archived && fields(verified, &["selectionRevision", "writeDomainRevision", "scope"], &[])
        && counter(&verified["selectionRevision"]).is_ok() && counter(&verified["writeDomainRevision"]).is_ok()
        && reference(&verified["scope"], TYPE_10, false) && signed == verified, "edit scope binding")
}

fn edit_fields(before: &Value, address: &Value, facts: &ProjectHeadEdit<'_>, block_count: Option<u64>,
    authority: &ProjectHeadAuthority) -> Result<(Value, Value), String> {
    let intent = facts.intent;
    descriptor(intent, address, "editIntent")?;
    require(fields(intent, &["formatVersion", "kind", "updated", "size", "permissions"], &["summary", "attachments"]), "edit intent shape")?;
    counter(&intent["updated"])?;
    bind_permissions(facts, block_count.is_some(), archived(before))?;
    bind_edit_size(before, facts, block_count, authority)?;
    transition_origin(authority, before, block_count.is_some() || facts.mode != ProjectHeadEditMode::Keep)?;

    let mut summary = before["summary"].clone();
    if let Some(patch) = intent.get("summary") {
        require(fields(patch, &[], &["title", "expandable", "sourceFormat", "origin", "archived", "workflowMode"])
            && patch.get("title").is_none_or(descriptor_title), "edit summary fields")?;
        for (key, value) in patch.as_object().expect("validated summary patch") {
            summary[key.as_str()] = value.clone();
        }
    }
    if summary["workflowMode"] != before["summary"]["workflowMode"] {
        require(block_count.is_none() && facts.mode == ProjectHeadEditMode::Keep
            && (authority.origin == ProjectHeadWriteOrigin::User
                || (authority.replication_authorized && summary["workflowMode"].as_str() == Some("strict_replication"))),
            "edit workflow mode change")?;
    }
    summary["size"] = facts.size.clone();

    let mut refs = before["refs"].clone();
    require(facts.attachments == intent.get("attachments").unwrap_or(&refs["attachments"]), "attachment evidence")?;
    set_effective(&mut refs, facts.effective);
    refs["attachments"] = facts.attachments.clone();
    Ok((summary, refs))
}

fn set_effective(refs: &mut Value, effective: ProjectHeadEffectiveRefs<'_>) {
    refs["current"] = effective.current.clone();
    refs["parts"] = effective.parts.clone();
    refs["workflow"] = effective.workflow.clone();
}

fn effective_from_refs(refs: &Value) -> ProjectHeadEffectiveRefs<'_> {
    ProjectHeadEffectiveRefs { current: &refs["current"], parts: &refs["parts"], workflow: &refs["workflow"] }
}

fn path_count(point: &ProjectPathPoint, count: impl FnOnce(&ProjectPathRecord) -> u64) -> u64 {
    point.record.as_ref().map_or(0, count)
}

fn interval_count(low: u64, high: u64, distance: u64) -> Result<u64, String> {
    high.checked_sub(low).filter(|count| *count <= distance).ok_or_else(|| {
        "Invalid project record head transition: path interval count".into()
    })
}

fn navigation_title(before: &Value, facts: &ProjectHeadNavigation<'_>, low: &ProjectPathPoint,
    high: &ProjectPathPoint, distance: u64) -> Result<String, String> {
    let retitles = |point| path_count(point, |record| record.node().retitle_count);
    let retitled = interval_count(retitles(low), retitles(high), distance)? > 0;
    let movement = facts.movement;
    require(movement.title_edge.is_some() == retitled && facts.title_step.is_some() == retitled, "move title evidence")?;
    if let Some(edge) = &movement.title_edge {
        let node = edge.node();
        let ordinal = if movement.direction > 0 { retitles(high) } else { retitles(low) + 1 };
        require(facts.base.path["baseId"].as_str() == Some(node.base_id.as_str())
            && node.position > position(low) && node.position <= position(high) && node.retitle_count == ordinal
            && (node.position != position(high) || *edge.reference() == high.token["path"]), "move title edge")?;
    }
    let current = before["summary"]["title"].as_str().expect("validated head title");
    project_path_move_title(movement, current, facts.title_step)
}

fn navigation(before: &Value, facts: &ProjectHeadNavigation<'_>) -> Result<String, String> {
    let ProjectPathMove { from, to, direction, blocks_changed, touched, .. } = facts.movement;
    let base = facts.base;
    validate_live_base(before, base)?;
    validate_point(base.path, from)?;
    validate_point(base.path, to)?;
    bind_cursor(before, from)?;
    bind_effective(base, from, effective_from_refs(&before["refs"]))?;
    bind_effective(base, to, facts.effective)?;

    let target = position(to);
    let source = position(from);
    let delta = target as i64 - source as i64;
    let latest = counter(&before["latestVersion"])?;
    require(target <= latest && i64::from(*direction) == delta.signum(), "move direction or range")?;
    if target == latest {
        bind_tip(before, to)?;
    }
    if delta == 0 {
        bind_cursor(before, to)?;
        require(before["refs"]["parts"] == *facts.effective.parts && before["refs"]["workflow"] == *facts.effective.workflow,
            "unchanged move metadata")?;
    }
    let (low, high) = if delta < 0 { (to, from) } else { (from, to) };
    let distance = delta.unsigned_abs();
    let touches = |point| path_count(point, |record| record.node().touched_count);
    let has_touches = interval_count(touches(low), touches(high), distance)? > 0;
    require(*blocks_changed == root_changed(&from.root, &to.root)? && *touched == has_touches
        && (!*blocks_changed || has_touches) && (distance != 1 || *blocks_changed == has_touches), "move block effects")?;
    navigation_title(before, facts, low, high, distance)
}

fn moved_head(before: &Value, facts: &ProjectHeadNavigation<'_>, title: String, generation: &Value, updated: &Value) -> Result<Value, String> {
    let movement = facts.movement;
    if movement.direction == 0 {
        return Ok(before.clone());
    }
    let mut row = before.clone();
    let to = &movement.to;
    row["generation"] = generation.clone();
    row["summary"]["title"] = Value::from(title);
    row["summary"]["updated"] = updated.clone();
    row["root"] = facts.effective.current["hash"].clone();
    row["cursor"] = to.token["position"].clone();
    row["headEditId"] = to.token["editId"].clone();
    row["revision"] = Value::from(advance(&before["revision"], true)?);
    row["blockRevision"] = Value::from(advance(&before["blockRevision"], movement.blocks_changed)?);
    set_effective(&mut row["refs"], facts.effective);
    row["refs"]["cursorNode"] = to.token["path"].clone();
    checked_head(row)
}

fn latest_head(before: &Value, facts: &ProjectHeadNavigation<'_>) -> Result<Value, String> {
    let title = navigation(before, facts)?;
    bind_tip(before, &facts.movement.to)?;
    moved_head(before, facts, title, &before["generation"], &before["summary"]["updated"])
}

fn archived(before: &Value) -> bool {
    before["summary"]["archived"].as_bool() == Some(true)
}

fn copied_head(from: &Value, source: &Value, id: &Value, updated: &Value, suffix: &str, truncate: bool) -> Result<Value, String> {
    require(*id != source["id"], "secondary project identity")?;
    let title = from["summary"]["title"].as_str().expect("validated copy source title");
    let mut title = title.to_owned();
    if truncate {
        let mut remaining = 1024 - suffix.encode_utf16().count();
        let end = title.char_indices().find_map(|(index, ch)| {
            match remaining.checked_sub(ch.len_utf16()) {
                Some(units) => { remaining = units; None }
                None => Some(index),
            }
        });
        if let Some(end) = end {
            title.truncate(end);
        }
    }
    title.push_str(suffix);
    let mut row = from.clone();
    row["id"] = id.clone();
    row["generation"] = json!(1);
    row["summary"]["title"] = Value::from(title);
    row["summary"]["updated"] = updated.clone();
    row["summary"]["archived"] = json!(false);
    row["summary"]["origin"] = json!({"projectId": source["id"], "revision": source["generation"]});
    validate_head(&row)?;
    Ok(row)
}

fn append_checkpoint(before: &Value, facts: &ProjectHeadAppend<'_>) -> Result<Value, String> {
    let base = facts.base.path;
    let cursor = facts.cursor;
    let Some(fork) = &facts.fork else {
        let local = match &cursor.record {
            Some(record) => record.node().checkpoint.as_ref(),
            None => Some(&base["checkpoint"]),
        };
        require(local.is_none_or(|reference| *reference == before["checkpoint"]), "live checkpoint binding")?;
        return Ok(before["checkpoint"].clone());
    };

    let retained = bind_retained_checkpoint(base, cursor, &fork.retained_checkpoint)?;
    let new_position = checkpoint_position(cursor);
    let old_position = checkpoint_position(&fork.latest.movement.to);
    require(old_position >= new_position && (old_position > position(cursor) || old_position == new_position)
        && (old_position == new_position) == (*retained == before["checkpoint"]), "fork checkpoint binding")?;
    Ok(retained.clone())
}

fn append_head(before: &Value, mutation: &Value, facts: &ProjectHeadAppend<'_>, authority: &ProjectHeadAuthority) -> Result<DerivedProjectRecordHeads, String> {
    require(!archived(before), "archived append")?;
    let behind = counter(&before["cursor"])? < counter(&before["latestVersion"])?;
    require(behind == mutation.get("branchId").is_some() && behind == facts.fork.is_some(), "append branch binding")?;
    validate_live_base(before, facts.base)?;
    validate_point(facts.base.path, facts.cursor)?;
    bind_cursor(before, facts.cursor)?;
    bind_effective(facts.base, facts.cursor, effective_from_refs(&before["refs"]))?;

    let node = facts.successor.node();
    require(mutation["path"] == *facts.successor.reference() && mutation["step"] == facts.step.reference
        && before["latestEditId"].as_str() != Some(node.node_id.as_str()), "append addresses or identity")?;
    validate_project_path_step(facts.base.path, facts.cursor.record.as_ref(), facts.successor, facts.step)?;
    let (mut summary, mut refs) = edit_fields(before, &mutation["intent"], &facts.edit, Some(facts.step.block_count), authority)?;
    require(node.root == refs["current"] && facts.parts_changed == (refs["parts"] != before["refs"]["parts"])
        && facts.workflow_changed == (refs["workflow"] != before["refs"]["workflow"]), "append effective references")?;

    if let Some(title) = &facts.step.retitle {
        require(before["summary"]["title"].as_str() == Some(title.before.as_str())
            && facts.edit.intent["summary"].get("title").is_none_or(|signed| signed.as_str() == Some(title.after.as_str())), "append title")?;
        summary["title"] = Value::from(title.after.clone());
    }
    let updated = &facts.edit.intent["updated"];
    summary["updated"] = updated.clone();
    let secondary = facts.fork.as_ref().map(|fork| {
        require(fork.latest.base.path == facts.base.path && fork.latest.base.metadata == facts.base.metadata,
            "fork base binding")?;
        let latest = latest_head(before, &fork.latest)?;
        copied_head(&latest, before, &mutation["branchId"], updated, BRANCH_SUFFIX, false)
    }).transpose()?;

    let mut checkpoint = append_checkpoint(before, facts)?;
    require(facts.checkpoint.is_some() == node.checkpoint.is_some(), "append checkpoint evidence")?;
    if let Some(decoded) = facts.checkpoint {
        let at = path_point(facts.base.path, Some(facts.successor));
        validate_project_path_checkpoint(facts.base.path, &at, decoded)?;
        checkpoint = decoded.reference.clone();
    }
    refs["tip"] = facts.successor.reference().clone();
    refs["cursorNode"] = refs["tip"].clone();
    let mut row = before.clone();
    row["generation"] = Value::from(advance(&before["generation"], true)?);
    row["revision"] = Value::from(advance(&before["revision"], true)?);
    row["blockRevision"] = Value::from(advance(&before["blockRevision"], facts.step.block_count > 0)?);
    row["cursor"] = Value::from(node.position);
    row["latestVersion"] = Value::from(node.position);
    row["headEditId"] = Value::from(node.node_id.clone());
    row["latestEditId"] = row["headEditId"].clone();
    row["root"] = refs["current"]["hash"].clone();
    row["summary"] = summary;
    row["checkpoint"] = checkpoint;
    row["refs"] = refs;
    Ok(result(checked_head(row)?, true, secondary, Vec::new(), vec![node.node_id.clone()]))
}

fn result(primary: Value, primary_changed: bool, secondary: Option<Value>, base_ids: Vec<String>, node_ids: Vec<String>) -> DerivedProjectRecordHeads {
    let project_id = secondary.as_ref().or_else(|| {
        (primary_changed && primary["generation"].as_u64() == Some(1)).then_some(&primary)
    });
    let project_ids = project_id.iter().map(|row| row["id"].as_str().expect("validated project id").to_owned()).collect();
    let tombstone_id = (primary["kind"].as_str() == Some("tombstone"))
        .then(|| primary["id"].as_str().expect("validated tombstone id").to_owned());
    DerivedProjectRecordHeads { primary, primary_changed, secondary, project_ids, base_ids, node_ids, tombstone_id }
}

fn update_head(before: &Value, mutation: &Value, facts: &ProjectHeadEdit<'_>, authority: &ProjectHeadAuthority) -> Result<DerivedProjectRecordHeads, String> {
    let (mut summary, refs) = edit_fields(before, &mutation["intent"], facts, None, authority)?;
    require(["current", "parts", "workflow"].into_iter().all(|key| refs[key] == before["refs"][key]), "update scene")?;
    let changed = !exact(&summary, &before["summary"])? || refs["attachments"] != before["refs"]["attachments"];
    if !changed {
        return Ok(result(before.clone(), false, None, Vec::new(), Vec::new()));
    }
    let mut row = before.clone();
    row["refs"] = refs;
    row["generation"] = Value::from(advance(&before["generation"], true)?);
    summary["updated"] = facts.intent["updated"].clone();
    row["summary"] = summary;
    Ok(result(checked_head(row)?, true, None, Vec::new(), Vec::new()))
}

fn derive_live(request: &ProjectHeadRequest<'_>, before: &Value, authority: &ProjectHeadAuthority,
    facts: ProjectHeadFacts<'_>) -> Result<DerivedProjectRecordHeads, String> {
    let mutation = request.mutation;
    let (primary, changed, secondary) = match (mutation["kind"].as_str(), facts) {
        (Some("replace"), ProjectHeadFacts::Replace(facts)) => {
            let primary = snapshot_head(request.project_id, advance(&before["generation"], true)?, &mutation["snapshot"], &facts)?;
            require(!archived(before) && before["summary"]["archived"] == primary["summary"]["archived"]
                && exact(&before["summary"]["origin"], &primary["summary"]["origin"])?
                && before["summary"]["workflowMode"] == primary["summary"]["workflowMode"] && before["baseId"] != primary["baseId"], "replace scope")?;
            let secondary = copied_head(before, before, &mutation["branchId"], &primary["summary"]["updated"], BRANCH_SUFFIX, true)?;
            let ids = snapshot_ids(&facts)?;
            let base = facts.base.path["baseId"].as_str().expect("validated base id").to_owned();
            return Ok(result(primary, true, Some(secondary), vec![base], ids));
        }
        (Some("append"), ProjectHeadFacts::Append(facts)) => return append_head(before, mutation, &facts, authority),
        (Some("move"), ProjectHeadFacts::Move(facts)) => {
            transition_origin(authority, before, true)?;
            let title = navigation(before, &facts)?;
            let movement = facts.movement;
            require(movement.to.token["position"] == mutation["cursor"] && movement.to.token["path"] == mutation["path"]
                && mutation["blocksChanged"].as_bool() == Some(movement.blocks_changed), "move mutation binding")?;
            counter(&mutation["updated"])?;
            let changed = movement.direction != 0;
            let generation = Value::from(advance(&before["generation"], changed)?);
            (moved_head(before, &facts, title, &generation, &mutation["updated"])?, changed, None)
        }
        (Some("update"), ProjectHeadFacts::Update(facts)) => return update_head(before, mutation, &facts, authority),
        (Some("copy"), ProjectHeadFacts::Copy { latest }) => {
            transition_origin(authority, before, false)?;
            let needs_latest = mutation["at"].as_str() == Some("latest")
                && counter(&before["cursor"])? < counter(&before["latestVersion"])?;
            require(needs_latest == latest.is_some(), "copy position evidence")?;
            let tip = latest.as_ref().map(|facts| latest_head(before, facts)).transpose()?;
            let copy = copied_head(tip.as_ref().unwrap_or(before), before, &mutation["id"], &mutation["updated"], " · 副本", false)?;
            (before.clone(), false, Some(copy))
        }
        (Some("delete"), ProjectHeadFacts::Delete { deletion }) => {
            descriptor(deletion, &mutation["tombstone"], "delete")?;
            require(fields(deletion, &["formatVersion", "kind", "projectId", "opId", "before"], &[])
                && deletion["projectId"] == *request.project_id && deletion["opId"] == *request.op_id
                && exact(&deletion["before"], request.expected)?, "delete descriptor")?;
            let tombstone = json!({"formatVersion": 3, "kind": "tombstone", "id": request.project_id,
                "generation": advance(&before["generation"], true)?, "tombstone": mutation["tombstone"]});
            (tombstone, true, None)
        }
        (Some("none"), ProjectHeadFacts::None) => (before.clone(), false, None),
        _ => return Err("Invalid project record head transition: mutation facts".into()),
    };
    Ok(result(primary, changed, secondary, Vec::new(), Vec::new()))
}

/// Example: project `from_commit`, then derive with `Some(pinned_head)` and
/// `ProjectHeadFacts::Move` from an indexed move and independent S1 replay. Compare
/// the return value to the signed control only after derivation succeeds.
/// The caller owns scope, live CAS, reachability, side effects and durable uniqueness.
pub(in crate::library) fn derive_project_record_heads(request: &ProjectHeadRequest<'_>, before: Option<&Value>,
    authority: &ProjectHeadAuthority, facts: ProjectHeadFacts<'_>) -> Result<DerivedProjectRecordHeads, String> {
    let origin = match authority.origin {
        ProjectHeadWriteOrigin::User => "user",
        ProjectHeadWriteOrigin::Agent => "agent",
        ProjectHeadWriteOrigin::Workflow => "workflow",
    };
    require(request.origin.as_str() == Some(origin) && (!authority.replication_authorized || origin == "workflow"),
        "signed origin binding")?;

    if let Some(before) = before {
        require(before["id"] == *request.project_id && exact(&head_token(before)?, request.expected)?, "live project identity or token")?;
        return derive_live(request, before, authority, facts);
    }
    require(request.expected.is_null() && request.mutation["kind"].as_str() == Some("create"), "missing live head")?;
    let ProjectHeadFacts::Create(facts) = facts else {
        return Err("Invalid project record head transition: create facts".into());
    };
    let primary = snapshot_head(request.project_id, 1, &request.mutation["snapshot"], &facts)?;
    let node_ids = snapshot_ids(&facts)?;
    let base = facts.base.path["baseId"].as_str().expect("validated base id").to_owned();
    Ok(result(primary, true, None, vec![base], node_ids))
}

/// Full canonical equality against the validated signed `next`, including null
/// slots, lengths, summary fields, and the refs digest.
pub(in crate::library) fn matches_derived_project_record_head(derived: &DerivedProjectRecordHeads, commit: &Commit) -> Result<bool, String> {
    exact(&derived.primary, &commit.as_value()["next"])
}
