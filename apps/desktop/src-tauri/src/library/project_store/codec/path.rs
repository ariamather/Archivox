use crate::library::project_store::canonical::{canonical_json, parse_canonical_json};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

const PATH_TYPE: u16 = 10;
const DIRECTORY_TYPE: u16 = 2;
const STEP_TYPE: u16 = 6;
const CHECKPOINT_TYPE: u16 = 7;
const PATH_TAG: &str = "project.path@3";
const MAX_RECORD_BYTES: u64 = 4 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const CHECKPOINT_STEPS: u64 = 128;
const CHECKPOINT_BYTES: u64 = 16 * 1024 * 1024;
const TITLE_UNITS: usize = 1024;
const OPAQUE_ID_UNITS: usize = 512;

/// Check exact membership in the authenticated prior pin for indexed reads, or in the selected
/// inventory for a background admission audit.
pub(in crate::library) type ProjectPathReader<'a> = dyn FnMut(&Value) -> Result<Vec<u8>, String> + 'a;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::library) struct ProjectPathNode {
    pub(in crate::library) base_id: String,
    pub(in crate::library) node_id: String,
    pub(in crate::library) parent_id: String,
    pub(in crate::library) position: u64,
    pub(in crate::library) previous: Option<Value>,
    pub(in crate::library) step: Value,
    pub(in crate::library) root: Value,
    pub(in crate::library) title: String,
    pub(in crate::library) checkpoint: Option<Value>,
    pub(in crate::library) checkpoint_position: u64,
    pub(in crate::library) bytes_since_checkpoint: u64,
    pub(in crate::library) touched_count: u64,
    pub(in crate::library) retitle_count: u64,
    pub(in crate::library) jumps: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::library) struct ProjectPathRecord {
    reference: Value,
    node: ProjectPathNode,
}

impl ProjectPathRecord {
    pub(in crate::library) fn reference(&self) -> &Value {
        &self.reference
    }

    pub(in crate::library) fn node(&self) -> &ProjectPathNode {
        &self.node
    }


}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::library) struct ProjectPathPoint {
    pub(in crate::library) token: Value,
    pub(in crate::library) root: Value,
    pub(in crate::library) title: String,
    pub(in crate::library) record: Option<ProjectPathRecord>,
}

#[derive(Debug)]
pub(in crate::library) struct OpenProjectPath {
    pub(in crate::library) cursor: ProjectPathPoint,
    pub(in crate::library) latest: ProjectPathPoint,
}

#[derive(Debug)]
pub(in crate::library) struct ProjectPathMove {
    pub(in crate::library) from: ProjectPathPoint,
    pub(in crate::library) to: ProjectPathPoint,
    pub(in crate::library) touched: bool,
    pub(in crate::library) blocks_changed: bool,
    pub(in crate::library) direction: i8,
    pub(in crate::library) title_edge: Option<ProjectPathRecord>,
}

#[derive(Debug, Clone)]
pub(in crate::library) struct ProjectPathRetitle {
    pub(in crate::library) before: String,
    pub(in crate::library) after: String,
}

/// Fields decoded from the referenced type-6 frame.
#[derive(Debug, Clone)]
pub(in crate::library) struct ProjectPathStep {
    pub(in crate::library) reference: Value,
    pub(in crate::library) id: String,
    pub(in crate::library) parent_id: String,
    pub(in crate::library) version: u64,
    pub(in crate::library) block_count: u64,
    pub(in crate::library) encoded_charge: u64,
    pub(in crate::library) retitle: Option<ProjectPathRetitle>,
}

/// Path bindings from the trusted type-7 verifier. Full metadata and geometry are checked there.
#[derive(Debug, Clone)]
pub(in crate::library) struct ProjectPathCheckpoint {
    pub(in crate::library) reference: Value,
    pub(in crate::library) version: u64,
    pub(in crate::library) id: String,
    pub(in crate::library) page_directory: Value,
    pub(in crate::library) title: Option<String>,
}

pub(in crate::library) struct ProjectPathAppend<'a> {
    pub(in crate::library) step: &'a ProjectPathStep,
    pub(in crate::library) root: &'a Value,
    pub(in crate::library) checkpoint: Option<&'a ProjectPathCheckpoint>,
    pub(in crate::library) current_title: &'a str,
}

#[derive(Debug)]
pub(in crate::library) struct EncodedProjectPath {
    pub(in crate::library) record: ProjectPathRecord,
    pub(in crate::library) raw: Vec<u8>,
}

struct Base<'a> {
    id: &'a str,
    root: &'a Value,
    title: &'a str,
    checkpoint: Option<&'a Value>,
}

struct Token<'a> {
    position: u64,
    id: Option<&'a str>,
    path: Option<&'a Value>,
}

const NODE_FIELDS: &[&str] = &[
    "tag", "baseId", "nodeId", "parentId", "position", "previous", "step", "root", "title",
    "checkpointPosition", "bytesSinceCheckpoint", "touchedCount", "retitleCount", "jumps",
];

fn invalid(field: &str) -> String {
    format!("Invalid project record path {field}")
}

fn object<'a>(
    value: &'a Value,
    required: &[&str],
    optional: Option<&str>,
) -> Result<&'a Map<String, Value>, String> {
    let row = value.as_object().ok_or_else(|| invalid("fields"))?;
    let extra = optional.is_some_and(|key| row.contains_key(key));
    if row.len() != required.len() + extra as usize
        || required.iter().any(|key| !row.contains_key(*key))
    {
        return Err(invalid("fields"));
    }
    Ok(row)
}

fn integer(value: &Value, minimum: u64, maximum: u64) -> Result<u64, String> {
    value
        .as_u64()
        .filter(|count| (minimum..=maximum).contains(count))
        .ok_or_else(|| invalid("integer"))
}

fn nonblank(value: &str) -> bool {
    // ECMAScript trim includes BOM and excludes Unicode NEXT LINE.
    !value
        .trim_matches(|ch| {
            matches!(ch, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}'
                | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}'
                | '\u{205f}' | '\u{3000}' | '\u{feff}')
        })
        .is_empty()
}

fn valid_title(text: &str) -> bool {
    nonblank(text) && text.encode_utf16().take(TITLE_UNITS + 1).count() <= TITLE_UNITS
}

fn title(value: &Value) -> Result<&str, String> {
    value.as_str().filter(|text| valid_title(text)).ok_or_else(|| invalid("title"))
}

fn history_id(id: &str) -> bool {
    if !nonblank(id) || id.contains('\0') {
        return false;
    }
    if id.encode_utf16().take(OPAQUE_ID_UNITS + 1).count() <= OPAQUE_ID_UNITS {
        return true;
    }
    id.rsplit_once(':').is_some_and(|(prefix, suffix)| {
        nonblank(prefix)
            && prefix.encode_utf16().take(OPAQUE_ID_UNITS + 1).count() <= OPAQUE_ID_UNITS
            && suffix.len() <= 16
            && suffix.parse::<u64>().is_ok_and(|counter| {
                counter <= MAX_SAFE_INTEGER && counter.to_string() == suffix
            })
    })
}

fn identity(value: &Value) -> Result<&str, String> {
    value.as_str().filter(|id| history_id(id)).ok_or_else(|| invalid("identity"))
}

fn checked_ref(value: &Value, record_type: u16) -> Result<&Value, String> {
    let row = object(value, &["type", "hash", "rawBytes"], None)?;
    let hash = row["hash"].as_str().ok_or_else(|| invalid("reference hash"))?;
    if row["type"].as_u64() != Some(u64::from(record_type))
        || hash.len() != 64
        || !hash.bytes().all(|ch| matches!(ch, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(invalid("reference type or hash"));
    }
    integer(&row["rawBytes"], 1, MAX_RECORD_BYTES)?;
    Ok(value)
}

fn optional_ref(value: &Value, record_type: u16) -> Result<Option<&Value>, String> {
    if value.is_null() {
        return Ok(None);
    }
    checked_ref(value, record_type).map(Some)
}

fn record_ref(record_type: u16, raw: &[u8]) -> Value {
    let mut hash = Sha256::new();
    hash.update(b"VSREC1");
    hash.update(record_type.to_le_bytes());
    hash.update(raw);
    json!({"type": record_type, "hash": format!("{:x}", hash.finalize()), "rawBytes": raw.len()})
}

fn different_root(before: &Value, after: &Value) -> Result<bool, String> {
    if before["hash"] != after["hash"] {
        return Ok(true);
    }
    if before != after {
        return Err(invalid("root reference"));
    }
    Ok(false)
}

// Largest k with position - 2^k >= 1. The direct predecessor represents k = 0.
fn jump_level(position: u64) -> u32 {
    position.saturating_sub(1).checked_ilog2().unwrap_or(0)
}

fn parse_node(value: &Value) -> Result<ProjectPathNode, String> {
    let row = object(value, NODE_FIELDS, Some("checkpoint"))?;
    let base_id = identity(&row["baseId"])?;
    let node_id = identity(&row["nodeId"])?;
    let parent_id = identity(&row["parentId"])?;
    let position = integer(&row["position"], 1, MAX_SAFE_INTEGER)?;
    let previous = optional_ref(&row["previous"], PATH_TYPE)?;
    if row["tag"].as_str() != Some(PATH_TAG)
        || node_id == base_id
        || node_id == parent_id
        || (position == 1) != (parent_id == base_id)
        || (position == 1) != previous.is_none()
    {
        return Err(invalid("node linkage"));
    }
    let checkpoint_position = integer(&row["checkpointPosition"], 0, position)?;
    let bytes_since_checkpoint = integer(&row["bytesSinceCheckpoint"], 0, CHECKPOINT_BYTES - 1)?;
    let checkpoint = row
        .get("checkpoint")
        .map(|value| checked_ref(value, CHECKPOINT_TYPE))
        .transpose()?;
    if (checkpoint_position == position) != checkpoint.is_some()
        || position - checkpoint_position >= CHECKPOINT_STEPS
        || (checkpoint.is_some() && bytes_since_checkpoint != 0)
    {
        return Err(invalid("checkpoint position"));
    }
    let jumps = row["jumps"].as_array().ok_or_else(|| invalid("jumps"))?;
    if jumps.len() != jump_level(position) as usize {
        return Err(invalid("jump count"));
    }
    let mut links = HashSet::with_capacity(jumps.len() + 1);
    for link in previous.into_iter().chain(jumps) {
        let link = checked_ref(link, PATH_TYPE)?;
        if !links.insert(link["hash"].as_str()) {
            return Err(invalid("duplicate links"));
        }
    }
    Ok(ProjectPathNode {
        base_id: base_id.to_owned(),
        node_id: node_id.to_owned(),
        parent_id: parent_id.to_owned(),
        position,
        previous: previous.cloned(),
        step: checked_ref(&row["step"], STEP_TYPE)?.clone(),
        root: checked_ref(&row["root"], DIRECTORY_TYPE)?.clone(),
        title: title(&row["title"])?.to_owned(),
        checkpoint: checkpoint.cloned(),
        checkpoint_position,
        bytes_since_checkpoint,
        touched_count: integer(&row["touchedCount"], 0, position)?,
        retitle_count: integer(&row["retitleCount"], 0, position)?,
        jumps: jumps.clone(),
    })
}

pub(in crate::library) fn decode_project_path_node(
    reference: &Value,
    raw: &[u8],
) -> Result<ProjectPathRecord, String> {
    checked_ref(reference, PATH_TYPE)?;
    if reference["rawBytes"].as_u64() != Some(raw.len() as u64)
        || *reference != record_ref(PATH_TYPE, raw)
    {
        return Err(invalid("record bytes"));
    }
    let node = parse_node(&parse_canonical_json(raw)?)?;
    Ok(ProjectPathRecord {
        reference: reference.clone(),
        node,
    })
}

fn read_node(
    reference: &Value,
    base_id: &str,
    position: u64,
    read: &mut ProjectPathReader<'_>,
) -> Result<ProjectPathRecord, String> {
    checked_ref(reference, PATH_TYPE)?;
    let record = decode_project_path_node(reference, &read(reference)?)?;
    if record.node.base_id != base_id || record.node.position != position {
        return Err(invalid("base or position binding"));
    }
    Ok(record)
}

fn count_change(from: u64, to: u64, distance: u64) -> Result<u64, String> {
    to.checked_sub(from)
        .filter(|delta| *delta <= distance)
        .ok_or_else(|| invalid("cumulative count"))
}

fn jump(
    from: &ProjectPathRecord,
    level: u32,
    read: &mut ProjectPathReader<'_>,
) -> Result<ProjectPathRecord, String> {
    let node = &from.node;
    let link = match level {
        0 => node.previous.as_ref(),
        _ => node.jumps.get((level - 1) as usize),
    };
    let reference = link.ok_or_else(|| invalid("missing link"))?;
    let distance = 1u64 << level;
    let to = read_node(reference, &node.base_id, node.position - distance, read)?;
    if level == 0 && to.node.node_id != node.parent_id {
        return Err(invalid("parent identity"));
    }
    count_change(to.node.touched_count, node.touched_count, distance)?;
    count_change(to.node.retitle_count, node.retitle_count, distance)?;
    if to.node.node_id == node.node_id || to.node.checkpoint_position > node.checkpoint_position {
        return Err(invalid("link order"));
    }
    Ok(to)
}

pub(in crate::library) fn read_project_path_previous(
    from: &ProjectPathRecord,
    read: &mut ProjectPathReader<'_>,
) -> Result<Option<ProjectPathRecord>, String> {
    from.node.previous.as_ref().map(|_| jump(from, 0, read)).transpose()
}

fn seek(
    from: &ProjectPathRecord,
    position: u64,
    read: &mut ProjectPathReader<'_>,
) -> Result<ProjectPathRecord, String> {
    debug_assert!((1..=from.node.position).contains(&position));
    let mut current = from.clone();
    for level in (0..=jump_level(from.node.position)).rev() {
        if current.node.position - position >= 1u64 << level {
            current = jump(&current, level, read)?;
        }
    }
    Ok(current)
}

fn first_matching(
    from: &ProjectPathRecord,
    matches: impl Fn(&ProjectPathNode) -> bool,
    read: &mut ProjectPathReader<'_>,
) -> Result<ProjectPathRecord, String> {
    let mut current = from.clone();
    for level in (0..=jump_level(from.node.position)).rev() {
        if current.node.position - 1 >= 1u64 << level {
            let candidate = jump(&current, level, read)?;
            if matches(&candidate.node) {
                current = candidate;
            }
        }
    }
    Ok(current)
}

fn parse_base(value: &Value) -> Result<Base<'_>, String> {
    let row = object(value, &["baseId", "root", "title", "checkpoint"], None)?;
    Ok(Base {
        id: identity(&row["baseId"])?,
        root: checked_ref(&row["root"], DIRECTORY_TYPE)?,
        title: title(&row["title"])?,
        checkpoint: optional_ref(&row["checkpoint"], CHECKPOINT_TYPE)?,
    })
}

fn parse_token(value: &Value, maximum: u64) -> Result<Token<'_>, String> {
    let row = object(value, &["position", "editId", "path"], None)?;
    let position = integer(&row["position"], 0, maximum)?;
    if position != 0 {
        return Ok(Token {
            position,
            id: Some(identity(&row["editId"])?),
            path: Some(checked_ref(&row["path"], PATH_TYPE)?),
        });
    }
    if !row["editId"].is_null() || !row["path"].is_null() {
        return Err(invalid("base token"));
    }
    Ok(Token { position, id: None, path: None })
}

fn position(record: Option<&ProjectPathRecord>) -> u64 {
    record.map_or(0, |record| record.node.position)
}

fn assert_token(token: &Token<'_>, record: Option<&ProjectPathRecord>) -> Result<(), String> {
    if token.position != position(record)
        || token.id != record.map(|record| record.node.node_id.as_str())
        || token.path != record.map(ProjectPathRecord::reference)
    {
        return Err(invalid("branch token identity"));
    }
    Ok(())
}

fn point(base: &Base<'_>, record: Option<ProjectPathRecord>) -> ProjectPathPoint {
    let token = json!({"position": position(record.as_ref()),
        "editId": record.as_ref().map(|item| &item.node.node_id),
        "path": record.as_ref().map(ProjectPathRecord::reference)});
    let (root, title) = match &record {
        Some(item) => (&item.node.root, item.node.title.as_str()),
        None => (base.root, base.title),
    };
    ProjectPathPoint {
        token,
        root: root.clone(),
        title: title.to_owned(),
        record,
    }
}

fn open_branch<'a>(
    branch: &'a Value,
    read: &mut ProjectPathReader<'_>,
) -> Result<(Base<'a>, OpenProjectPath), String> {
    let row = object(branch, &["base", "cursor", "latest"], None)?;
    let base = parse_base(&row["base"])?;
    let latest = parse_token(&row["latest"], MAX_SAFE_INTEGER)?;
    let cursor = parse_token(&row["cursor"], latest.position)?;
    let tip = latest
        .path
        .map(|path| read_node(path, base.id, latest.position, read))
        .transpose()?;
    assert_token(&latest, tip.as_ref())?;
    let current = match tip.as_ref() {
        Some(tip) if cursor.position != 0 => Some(seek(tip, cursor.position, read)?),
        _ => None,
    };
    assert_token(&cursor, current.as_ref())?;
    let opened = OpenProjectPath {
        cursor: point(&base, current),
        latest: point(&base, tip),
    };
    Ok((base, opened))
}

/// The selected tip and its jumps must have been admitted under the pinned branch.
pub(in crate::library) fn open_project_path(
    branch: &Value,
    read: &mut ProjectPathReader<'_>,
) -> Result<OpenProjectPath, String> {
    open_branch(branch, read).map(|(_, opened)| opened)
}

fn validate_checkpoint_at(
    base: &Base<'_>,
    record: Option<&ProjectPathRecord>,
    decoded: &ProjectPathCheckpoint,
) -> Result<(), String> {
    checked_ref(&decoded.reference, CHECKPOINT_TYPE)?;
    checked_ref(&decoded.page_directory, DIRECTORY_TYPE)?;
    let (expected, id, root, title, require_title) = match record {
        Some(record) => {
            let node = &record.node;
            (
                node.checkpoint.as_ref(),
                node.node_id.as_str(),
                &node.root,
                node.title.as_str(),
                node.retitle_count != 0,
            )
        }
        None => (base.checkpoint, base.id, base.root, base.title, false),
    };
    if expected != Some(&decoded.reference)
        || decoded.version != position(record)
        || decoded.id != id
        || &decoded.page_directory != root
        || decoded.title.as_deref().unwrap_or(title) != title
        || (require_title && decoded.title.is_none())
    {
        return Err(invalid("checkpoint binding"));
    }
    Ok(())
}

pub(in crate::library) fn validate_project_path_checkpoint(
    base: &Value,
    at: &ProjectPathPoint,
    decoded: &ProjectPathCheckpoint,
) -> Result<(), String> {
    let base = parse_base(base)?;
    if at.record.as_ref().is_some_and(|record| record.node.base_id != base.id) {
        return Err(invalid("checkpoint base"));
    }
    validate_checkpoint_at(&base, at.record.as_ref(), decoded)
}

fn derive_edge(
    base: &Base<'_>,
    previous: Option<&ProjectPathRecord>,
    root: &Value,
    step: &ProjectPathStep,
    checkpoint: Option<&Value>,
) -> Result<ProjectPathNode, String> {
    checked_ref(root, DIRECTORY_TYPE)?;
    checked_ref(&step.reference, STEP_TYPE)?;
    if let Some(reference) = checkpoint {
        checked_ref(reference, CHECKPOINT_TYPE)?;
    }
    let prior = previous.map(ProjectPathRecord::node);
    let position = position(previous) + 1;
    let parent_id = prior.map_or(base.id, |node| node.node_id.as_str());
    if position > MAX_SAFE_INTEGER
        || prior.is_some_and(|node| node.base_id != base.id)
        || !history_id(&step.id)
        || step.id == base.id
        || step.id == parent_id
        || step.parent_id != parent_id
        || step.version != position
        || step.block_count > MAX_SAFE_INTEGER
    {
        return Err(invalid("step binding"));
    }
    let touched = step.block_count != 0;
    if touched != different_root(prior.map_or(base.root, |node| &node.root), root)? {
        return Err(invalid("step root effect"));
    }
    let checkpoint_position = prior.map_or(0, |node| node.checkpoint_position);
    let bytes = step.encoded_charge + prior.map_or(0, |node| node.bytes_since_checkpoint);
    let due = position - checkpoint_position >= CHECKPOINT_STEPS || bytes >= CHECKPOINT_BYTES;
    if due != checkpoint.is_some() {
        return Err(invalid("checkpoint cadence"));
    }
    let title = match &step.retitle {
        Some(retitle) => retitle.after.as_str(),
        None => prior.map_or(base.title, |node| node.title.as_str()),
    };
    if !valid_title(title) {
        return Err(invalid("title"));
    }
    Ok(ProjectPathNode {
        base_id: base.id.to_owned(),
        node_id: step.id.clone(),
        parent_id: parent_id.to_owned(),
        position,
        previous: previous.map(|item| item.reference.clone()),
        step: step.reference.clone(),
        root: root.clone(),
        title: title.to_owned(),
        checkpoint: checkpoint.cloned(),
        checkpoint_position: if due { position } else { checkpoint_position },
        bytes_since_checkpoint: if due { 0 } else { bytes },
        touched_count: prior.map_or(0, |node| node.touched_count) + touched as u64,
        retitle_count: prior.map_or(0, |node| node.retitle_count) + step.retitle.is_some() as u64,
        jumps: Vec::new(),
    })
}

/// Binds a verified step to a path edge. The caller independently verifies root application.
pub(in crate::library) fn validate_project_path_step(
    base: &Value,
    previous: Option<&ProjectPathRecord>,
    record: &ProjectPathRecord,
    decoded: &ProjectPathStep,
) -> Result<(), String> {
    let node = &record.node;
    let mut expected = derive_edge(
        &parse_base(base)?,
        previous,
        &node.root,
        decoded,
        node.checkpoint.as_ref(),
    )?;
    expected.jumps.clone_from(&node.jumps);
    if expected != *node {
        return Err(invalid("step edge"));
    }
    Ok(())
}

fn append_jumps(
    previous: Option<&ProjectPathRecord>,
    position: u64,
    read: &mut ProjectPathReader<'_>,
) -> Result<Vec<Value>, String> {
    let levels = jump_level(position);
    let mut jumps = Vec::with_capacity(levels as usize);
    let mut halfway = previous.cloned();
    for level in 1..=levels {
        // The ancestor at half the distance supplies the other half of the jump.
        let from = halfway.as_ref().ok_or_else(|| invalid("jump predecessor"))?;
        let ancestor = jump(from, level - 1, read)?;
        jumps.push(ancestor.reference.clone());
        halfway = Some(ancestor);
    }
    Ok(jumps)
}

/// Use during background admission/audit with every direct predecessor visited in turn.
pub(in crate::library) fn validate_project_path_jumps(
    record: &ProjectPathRecord,
    read: &mut ProjectPathReader<'_>,
) -> Result<(), String> {
    let previous = read_project_path_previous(record, read)?;
    if append_jumps(previous.as_ref(), record.node.position, read)? != record.node.jumps {
        return Err(invalid("jump lineage"));
    }
    Ok(())
}

fn encode_node(node: ProjectPathNode) -> Result<EncodedProjectPath, String> {
    let mut value = json!({
        "tag": PATH_TAG, "baseId": node.base_id, "nodeId": node.node_id, "parentId": node.parent_id,
        "position": node.position, "previous": node.previous, "step": node.step, "root": node.root,
        "title": node.title, "checkpointPosition": node.checkpoint_position,
        "bytesSinceCheckpoint": node.bytes_since_checkpoint, "touchedCount": node.touched_count,
        "retitleCount": node.retitle_count, "jumps": node.jumps,
    });
    if let Some(checkpoint) = &node.checkpoint {
        value["checkpoint"] = checkpoint.clone();
    }
    let raw = canonical_json(&value)?;
    let reference = record_ref(PATH_TYPE, &raw);
    checked_ref(&reference, PATH_TYPE)?;
    Ok(EncodedProjectPath {
        record: ProjectPathRecord { reference, node },
        raw,
    })
}

/// Re-encode a verified path for native frozen identity comparison.
pub(in crate::library) fn reencode_project_path_ref(node: ProjectPathNode) -> Result<Value, String> {
    Ok(encode_node(node)?.record.reference)
}

/// `has_node_id` returns false only after an authoritative, bounded lookup under the pinned
/// history identity epoch, including retained redo and the durable global reservation rules.
pub(in crate::library) fn derive_project_path_append(
    branch: &Value,
    input: ProjectPathAppend<'_>,
    read_prior: &mut ProjectPathReader<'_>,
    has_node_id: &mut dyn FnMut(&str) -> Result<bool, String>,
) -> Result<EncodedProjectPath, String> {
    let (base, opened) = open_branch(branch, read_prior)?;
    let previous = opened.cursor.record.as_ref();
    let checkpoint = input.checkpoint.map(|checkpoint| &checkpoint.reference);
    let mut node = derive_edge(&base, previous, input.root, input.step, checkpoint)?;
    if has_node_id(&node.node_id)? {
        return Err(invalid("duplicate step identity"));
    }
    if input
        .step
        .retitle
        .as_ref()
        .is_some_and(|retitle| retitle.before != input.current_title)
    {
        return Err(invalid("retitle before"));
    }
    node.jumps = append_jumps(previous, node.position, read_prior)?;
    let successor = encode_node(node)?;
    if let Some(decoded) = input.checkpoint {
        validate_checkpoint_at(&base, Some(&successor.record), decoded)?;
    }
    Ok(successor)
}

/// Resolve `staged` through the authenticated seal inventory before calling. Prior reads
/// stay pinned even when a physically identical record is also present in the stage.
pub(in crate::library) fn verify_project_path_append(
    branch: &Value,
    input: ProjectPathAppend<'_>,
    staged: (&Value, &[u8]),
    read_prior: &mut ProjectPathReader<'_>,
    has_node_id: &mut dyn FnMut(&str) -> Result<bool, String>,
) -> Result<ProjectPathRecord, String> {
    let (reference, raw) = staged;
    checked_ref(reference, PATH_TYPE)?;
    let successor = derive_project_path_append(branch, input, read_prior, has_node_id)?;
    if successor.record.reference() != reference || successor.raw.as_slice() != raw {
        return Err(invalid("successor path bytes"));
    }
    Ok(successor.record)
}

pub(in crate::library) fn move_project_path(
    branch: &Value,
    target_position: u64,
    read: &mut ProjectPathReader<'_>,
) -> Result<ProjectPathMove, String> {
    use std::cmp::Ordering;

    let (base, OpenProjectPath { cursor: from, latest }) = open_branch(branch, read)?;
    let current_position = position(from.record.as_ref());
    if target_position > position(latest.record.as_ref()) {
        return Err(invalid("move position"));
    }
    let (direction, upper) = match target_position.cmp(&current_position) {
        Ordering::Equal => {
            return Ok(ProjectPathMove {
                to: from.clone(),
                from,
                touched: false,
                blocks_changed: false,
                direction: 0,
                title_edge: None,
            });
        }
        Ordering::Less => (-1, from.record.as_ref()),
        Ordering::Greater => (1, latest.record.as_ref()),
    };
    let upper = upper.ok_or_else(|| invalid("move upper bound"))?;
    let target = if target_position == 0 {
        None
    } else {
        Some(seek(upper, target_position, read)?)
    };
    let (low, high) = if direction < 0 {
        (target.as_ref(), Some(upper))
    } else {
        (from.record.as_ref(), target.as_ref())
    };
    let high = high.ok_or_else(|| invalid("move upper bound"))?;
    let distance = target_position.abs_diff(current_position);
    let touched = count_change(
        low.map_or(0, |item| item.node.touched_count),
        high.node.touched_count,
        distance,
    )? != 0;
    let lower_titles = low.map_or(0, |item| item.node.retitle_count);
    let retitled = count_change(lower_titles, high.node.retitle_count, distance)? != 0;
    let target_root = target.as_ref().map_or(base.root, |item| &item.node.root);
    let blocks_changed = different_root(&from.root, target_root)?;
    if (blocks_changed && !touched) || (distance == 1 && touched != blocks_changed) {
        return Err(invalid("move root effect"));
    }
    let mut title_edge = None;
    if retitled {
        let wanted = if direction > 0 { high.node.retitle_count } else { lower_titles + 1 };
        let edge = if distance == 1 {
            high.clone()
        } else {
            first_matching(high, |node| node.retitle_count >= wanted, read)?
        };
        if edge.node.position <= position(low) {
            return Err(invalid("retitle position"));
        }
        title_edge = Some(edge);
    }
    Ok(ProjectPathMove {
        from,
        to: point(&base, target),
        touched,
        blocks_changed,
        direction,
        title_edge,
    })
}

pub(in crate::library) fn project_path_move_title(
    movement: &ProjectPathMove,
    current_title: &str,
    decoded: Option<&ProjectPathStep>,
) -> Result<String, String> {
    let Some(edge) = &movement.title_edge else {
        return Ok(current_title.to_owned());
    };
    let node = &edge.node;
    let step = decoded.ok_or_else(|| invalid("missing retitle step"))?;
    let title = step.retitle.as_ref().ok_or_else(|| invalid("missing retitle"))?;
    if step.reference != node.step
        || step.id != node.node_id
        || step.parent_id != node.parent_id
        || step.version != node.position
        || title.after != node.title
    {
        return Err(invalid("retitle step binding"));
    }
    Ok(if movement.direction > 0 {
        title.after.clone()
    } else {
        title.before.clone()
    })
}
