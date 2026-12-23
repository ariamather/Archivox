//! Native validation and planning for projectPersistenceProtocol.ts.
use super::{Store, MAX_GENERATION};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, value::RawValue, Number, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

#[path = "project_references.rs"]
mod project_references;

pub(super) const REFS: [(&str, &str); 5] = [
    ("sourceId", "source"),
    ("assetsId", "assets"),
    ("programStateId", "programState"),
    ("inspectionId", "inspection"),
    ("referenceAssetsId", "referenceAssets"),
];
const SUMMARY: &[&str] = &[
    "title",
    "size",
    "expandable",
    "sourceFormat",
    "origin",
    "archived",
    "workflowMode",
];
const TOKEN: &[&str] = &["generation", "baseId", "headEditId", "revision"];
const MAX: i64 = MAX_GENERATION as i64;

type Validation<T = ()> = Result<T, String>;

fn invalid<T>(field: &str) -> Validation<T> {
    Err(format!("Invalid project persistence {field}"))
}

fn fields(row: &Value, required: &[&str], optional: &[&str]) -> bool {
    row.as_object().is_some_and(|row| {
        required.iter().all(|key| row.contains_key(*key))
            && row
                .keys()
                .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
    })
}

fn integer(value: &Value, min: i64) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number >= min as f64 && number <= MAX as f64).then_some(number as i64)
}

fn is_id(value: &Value, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|id| !id.is_empty() && id.len() <= max)
}

fn is_ref(value: &Value) -> bool {
    value.is_null() || is_id(value, 512)
}

fn token_valid(value: &Value) -> bool {
    fields(value, TOKEN, &[])
        && integer(&value["generation"], 1).is_some()
        && is_id(&value["baseId"], 512)
        && is_ref(&value["headEditId"])
        && integer(&value["revision"], 0).is_some()
}

pub(super) fn is_head(value: &Value) -> bool {
    value["formatVersion"].as_f64() == Some(2.0)
}

pub(super) fn token(head: &Value) -> Value {
    Value::Object(
        TOKEN
            .iter()
            .map(|key| ((*key).to_owned(), head[key].clone()))
            .collect(),
    )
}

fn text(value: &Value, min: usize, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|string| (min..=max).contains(&string.encode_utf16().count()))
}

fn space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000D}' | ' ' | '\u{00A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}'
        | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}')
}

fn nonblank(value: &Value, max: usize) -> bool {
    text(value, 1, max)
        && value
            .as_str()
            .is_some_and(|value| !value.trim_matches(space).is_empty())
}

fn summary_valid(value: &Value, patch: bool) -> Validation {
    let required: &[_] = if patch {
        &[]
    } else {
        &["title", "size", "updated"]
    };
    if !fields(value, required, SUMMARY) {
        return invalid("summary");
    }
    for (key, entry) in value.as_object().unwrap() {
        let valid = match key.as_str() {
            "title" => text(entry, 1, 1024),
            "size" => {
                fields(entry, &["width", "height", "length"], &[])
                    && entry
                        .as_object()
                        .unwrap()
                        .values()
                        .all(|axis| integer(axis, 1).is_some())
            }
            "updated" => integer(entry, 0).is_some(),
            "expandable" | "archived" => entry.is_boolean(),
            "workflowMode" => matches!(entry.as_str(), Some("free" | "strict_replication")),
            "sourceFormat" => matches!(
                entry.as_str(),
                Some("schem" | "litematic" | "nbt" | "schematic")
            ),
            "origin" => {
                fields(entry, &["projectId", "revision"], &[])
                    && is_id(&entry["projectId"], 512)
                    && integer(&entry["revision"], 0).is_some()
            }
            _ => unreachable!(),
        };
        if !valid {
            return invalid("summary");
        }
    }
    Ok(())
}

pub(super) fn validate_head(value: &Value) -> Validation {
    if !fields(
        value,
        &[
            "formatVersion",
            "id",
            "summary",
            "baseId",
            "headEditId",
            "latestEditId",
            "cursor",
            "revision",
            "blockRevision",
            "generation",
            "sourceId",
            "assetsId",
            "programStateId",
            "inspectionId",
        ],
        &["referenceAssetsId"],
    ) || !is_head(value)
        || !is_id(&value["id"], 512)
        || !token_valid(&token(value))
        || !is_ref(&value["latestEditId"])
        || integer(&value["cursor"], 0).is_none()
        || integer(&value["cursor"], 0) > integer(&value["revision"], 0)
        || integer(&value["blockRevision"], 0).is_none()
        || integer(&value["blockRevision"], 0) > integer(&value["revision"], 0)
        || REFS.iter().any(|(key, _)| !is_ref(&value[key]))
        || (value["cursor"] == 0) != value["headEditId"].is_null()
        || (!value["headEditId"].is_null() && value["latestEditId"].is_null())
    {
        return invalid("head");
    }
    summary_valid(&value["summary"], false)
}

fn namespaced(value: &str) -> bool {
    let Some((namespace, path)) = value.split_once(':') else {
        return false;
    };
    let name_char =
        |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_.-".contains(&byte);
    !namespace.is_empty()
        && namespace.bytes().all(name_char)
        && !path.is_empty()
        && path.bytes().all(|byte| name_char(byte) || byte == b'/')
}

fn block_state(value: &str) -> bool {
    let Some((name, properties)) = value.split_once('[') else {
        return namespaced(value);
    };
    let Some(properties) = properties.strip_suffix(']') else {
        return false;
    };
    let property = |text: &str| {
        !text.is_empty()
            && !text
                .chars()
                .any(|c| matches!(c, '=' | '[' | ']' | ',') || space(c))
    };
    namespaced(name)
        && properties.split(',').all(|pair| {
            pair.split_once('=')
                .is_some_and(|(key, value)| property(key) && property(value))
        })
}

fn coordinates(row: &Value) -> Option<[i64; 3]> {
    Some([
        integer(&row["x"], -MAX)?,
        integer(&row["y"], -MAX)?,
        integer(&row["z"], -MAX)?,
    ])
}

fn blocks_valid(blocks: &Value, base: bool) -> Validation {
    let Some(blocks) = blocks.as_array() else {
        return invalid("blocks");
    };
    let mut seen = HashSet::with_capacity(blocks.len());
    for block in blocks {
        let entity_ok = block.get("entity").is_none_or(|entity| {
            entity.as_array().is_some_and(|bytes| {
                bytes
                    .iter()
                    .all(|byte| integer(byte, 0).is_some_and(|byte| byte <= 255))
            })
        });
        let state_ok = block["state"].as_str().is_some_and(|state| {
            block_state(state)
                && (state != "minecraft:air" || !base && block.get("entity").is_none())
        });
        let Some(position) = coordinates(block) else {
            return invalid("block");
        };
        if !fields(block, &["x", "y", "z", "state"], &["entity"]) || !entity_ok || !state_ok {
            return invalid("block");
        }
        if !seen.insert(position) {
            return invalid("duplicate block position");
        }
    }
    Ok(())
}

fn contains(bounds: ([i64; 3], [i64; 3]), point: [i64; 3]) -> bool {
    (0..3).all(|axis| (bounds.0[axis]..=bounds.1[axis]).contains(&point[axis]))
}

fn part_box(part: &Value) -> Validation<([i64; 3], [i64; 3])> {
    let coordinate_error = || "Invalid part coordinates".to_owned();
    let bounds = (
        coordinates(&part["min"]).ok_or_else(coordinate_error)?,
        coordinates(&part["max"]).ok_or_else(coordinate_error)?,
    );
    if !contains(bounds, bounds.0) {
        return Err("Invalid part bounds".into());
    }
    Ok(bounds)
}

fn part_valid(part: &Value) -> Validation {
    if !nonblank(&part["id"], 256) {
        return Err("Invalid part ID".into());
    }
    if let Some(removed) = part.get("removed") {
        return if removed == true {
            Ok(())
        } else {
            Err("Invalid part removal".into())
        };
    }
    if !nonblank(&part["name"], 256) || part.get("min").is_none() || part.get("max").is_none() {
        return Err("Invalid named part".into());
    }
    let bounds = part_box(part)?;
    if part.get("manual").is_some_and(|manual| manual != true) {
        return Err("Invalid part source".into());
    }
    if part
        .get("parent")
        .is_some_and(|parent| !nonblank(parent, 256))
    {
        return Err("Invalid part metadata".into());
    }
    if part["parent"] == part["id"] {
        return Err("A part cannot parent itself".into());
    }
    if part.get("group").is_some_and(|group| !nonblank(group, 48))
        || part.get("note").is_some_and(|note| !text(note, 0, 300))
    {
        return Err("Invalid part metadata".into());
    }
    let mut has_geometry = false;
    if let Some(boxes) = part.get("boxes") {
        let boxes = boxes
            .as_array()
            .filter(|boxes| boxes.len() <= 64)
            .ok_or("Invalid part boxes")?;
        for entry in boxes {
            let entry = part_box(entry)?;
            if !contains(bounds, entry.0) || !contains(bounds, entry.1) {
                return Err("Part box exceeds its bounds".into());
            }
        }
        has_geometry |= !boxes.is_empty();
    }
    if let Some(cells) = part.get("cells") {
        let cells = cells
            .as_array()
            .filter(|cells| cells.len() <= 200_000)
            .ok_or("Invalid part cells")?;
        for entry in cells {
            if !contains(
                bounds,
                coordinates(entry).ok_or("Invalid part coordinates")?,
            ) {
                return Err("Part cell exceeds its bounds".into());
            }
        }
        has_geometry |= !cells.is_empty();
    }
    if part.get("blocks").is_some_and(|blocks| {
        !blocks.as_array().is_some_and(|blocks| {
            (1..=64).contains(&blocks.len())
                && blocks.iter().all(|block| {
                    block
                        .as_str()
                        .is_some_and(|name| name.len() <= 512 && namespaced(name))
                })
        })
    }) {
        return Err("Invalid part block filter".into());
    }
    if part["manual"] == true && !has_geometry {
        return Err("A manual part requires a box or a cell".into());
    }
    Ok(())
}

fn parts_valid(parts: &Value, base: bool) -> Validation {
    let Some(parts) = parts.as_array() else {
        return invalid("parts");
    };
    let mut seen = HashSet::with_capacity(parts.len());
    for part in parts {
        part_valid(part)?;
        if base && part.get("removed").is_some() || !seen.insert(part["id"].as_str().unwrap()) {
            return invalid("part");
        }
    }
    Ok(())
}

fn workflow_valid(workflow: &Value) -> Validation {
    if !fields(
        workflow,
        &["guides", "ownership"],
        &["macro", "interiorPlan", "interior", "shellLock", "scopeLock"],
    ) || !workflow["guides"].is_array()
        || !workflow["ownership"].is_array()
    {
        return invalid("scene workflow");
    }
    if let Some(scope) = workflow.get("scopeLock") {
        let parts = workflow_lock_parts(scope, true)?;
        if scope["scopeId"] == "root" {
            if let Some(shell) = workflow.get("shellLock") {
                if scope["baseMarker"] != shell["baseMarker"]
                    || parts != workflow_lock_parts(shell, false)?
                {
                    return invalid("scene workflow scope lock disagrees with the shell lock");
                }
            }
        }
    }
    Ok(())
}

fn workflow_lock_parts(lock: &Value, scoped: bool) -> Validation<HashSet<&str>> {
    let required = if scoped {
        &["scopeId", "baseMarker", "partIds"][..]
    } else {
        &["baseMarker", "partIds"][..]
    };
    let label = |value: &Value| nonblank(value, 256)
        && value.as_str().is_some_and(|value| !value.contains('\0'));
    if !fields(lock, required, &[])
        || !label(&lock["baseMarker"])
        || scoped && !label(&lock["scopeId"])
    {
        return invalid("scene workflow lock");
    }
    let Some(part_ids) = lock["partIds"].as_array().filter(|ids| ids.len() <= 1024) else {
        return invalid("scene workflow lock");
    };
    let mut parts = HashSet::with_capacity(part_ids.len());
    for part in part_ids {
        if !label(part) || !parts.insert(part.as_str().unwrap()) {
            return invalid("scene workflow lock");
        }
    }
    Ok(parts)
}

pub(super) fn validate_base(base: &Value) -> Validation {
    if !fields(base, &["baseId", "blocks", "parts", "workflow"], &[])
        || !is_id(&base["baseId"], 512)
    {
        return invalid("base");
    }
    blocks_valid(&base["blocks"], true)?;
    parts_valid(&base["parts"], true)?;
    workflow_valid(&base["workflow"])
}

fn meta_valid(meta: &Value) -> Validation {
    if !fields(
        meta,
        &[],
        &["id", "label", "author", "time", "marker", "title"],
    ) || meta
        .get("title")
        .is_some_and(|title| !fields(title, &["before", "after"], &[]))
    {
        return invalid("edit metadata");
    }
    for (key, max) in [("id", 256), ("label", 1024), ("marker", 256)] {
        if meta.get(key).is_some_and(|entry| !nonblank(entry, max)) {
            return Err(format!("Invalid history {key}"));
        }
    }
    if meta
        .get("author")
        .is_some_and(|author| !matches!(author.as_str(), Some("agent" | "user")))
    {
        return Err("Invalid history author".into());
    }
    if meta
        .get("time")
        .is_some_and(|time| integer(time, 0).is_none())
    {
        return Err("Invalid history time".into());
    }
    if meta.get("title").is_some_and(|title| {
        !nonblank(&title["before"], 1024)
            || !nonblank(&title["after"], 1024)
            || title["before"] == title["after"]
    }) {
        return Err("Invalid history title change".into());
    }
    Ok(())
}

pub(super) fn validate_edit(edit: &Value) -> Validation {
    if !fields(
        edit,
        &[
            "nodeId",
            "parent",
            "baseId",
            "position",
            "blocks",
            "partChanges",
        ],
        &["meta", "workflow"],
    ) || !is_id(&edit["nodeId"], 512)
        || !is_id(&edit["baseId"], 512)
        || !is_ref(&edit["parent"])
        || edit["parent"] == edit["nodeId"]
        || integer(&edit["position"], 1).is_none()
        || edit["parent"].is_null() != (edit["position"] == 1)
    {
        return invalid("edit");
    }
    blocks_valid(&edit["blocks"], false)?;
    parts_valid(&edit["partChanges"], false)?;
    if let Some(meta) = edit.get("meta") {
        meta_valid(meta)?;
    }
    if let Some(workflow) = edit.get("workflow") {
        workflow_valid(workflow)?;
    }
    if edit["blocks"].as_array().unwrap().is_empty()
        && edit["partChanges"].as_array().unwrap().is_empty()
        && edit.get("workflow").is_none()
        && edit["meta"]["marker"].is_null()
        && edit["meta"]["title"].is_null()
    {
        return invalid("empty edit");
    }
    Ok(())
}

pub(super) fn path<'a>(head: &Value, edits: &'a [Value]) -> Validation<Vec<&'a Value>> {
    let mut nodes = HashMap::with_capacity(edits.len());
    for edit in edits {
        if edit["baseId"] != head["baseId"] || nodes.insert(edit["nodeId"].as_str(), edit).is_some()
        {
            return invalid("indexed edit set");
        }
    }
    let mut path = Vec::new();
    let mut next = head["latestEditId"].as_str();
    let mut depth = None;
    while next.is_some() {
        let Some(edit) = nodes.get(&next).copied() else {
            return invalid("edit path");
        };
        let Some(position) = integer(&edit["position"], 1) else {
            return invalid("edit path");
        };
        if depth.is_some_and(|depth| depth != position) || path.len() >= edits.len() {
            return invalid("edit path");
        }
        path.push(edit);
        depth = Some(position - 1);
        next = edit["parent"].as_str();
    }
    path.reverse();
    let cursor = head["cursor"].as_u64().unwrap_or_default();
    let tip = path.len() as u64;
    let selected = if cursor == 0 {
        None
    } else {
        path.get((cursor - 1) as usize)
            .and_then(|row| row["nodeId"].as_str())
    };
    if depth.is_some_and(|depth| depth != 0)
        || cursor > tip
        || head["revision"].as_u64().unwrap_or_default() < tip + u64::from(cursor < tip)
        || selected != head["headEditId"].as_str()
    {
        return invalid("cursor on edit path");
    }
    Ok(path)
}

fn point(value: &Value) -> Option<[f64; 3]> {
    Some([
        value["x"].as_f64()?,
        value["y"].as_f64()?,
        value["z"].as_f64()?,
    ])
}

fn inspection_valid(value: &Value) -> Validation {
    fn check(value: &Value) -> Option<()> {
        let camera_rows = value["waypoints"]
            .as_array()
            .filter(|rows| rows.len() <= 256)?;
        integer(&value["blocksPerMinute"], 1).filter(|count| *count <= 3600)?;
        let mut ids = HashSet::with_capacity(camera_rows.len());
        for camera in camera_rows {
            if !text(&camera["id"], 1, 256)
                || !ids.insert(camera["id"].as_str()?)
                || !text(&camera["name"], 0, 256)
                || !matches!(
                    camera["projection"].as_str()?,
                    "perspective" | "orthographic"
                )
                || camera["scale"].as_f64()? <= 0.0
            {
                return None;
            }
            point(&camera["eye"])?;
            point(&camera["target"])?;
        }
        let supplies = value["supplies"].as_object()?;
        if supplies.len() > 65_536
            || supplies
                .iter()
                .any(|(name, count)| !namespaced(name) || integer(count, 0).is_none())
        {
            return None;
        }
        if let Some(spawn) = value.get("spawn") {
            if !matches!(
                spawn["facing"].as_str()?,
                "north" | "south" | "east" | "west"
            ) || !coordinates(spawn)?
                .iter()
                .all(|coordinate| *coordinate >= 0)
            {
                return None;
            }
        }
        if let Some(route) = value.get("route") {
            for stop in route
                .as_array()
                .filter(|rows| (2..=64).contains(&rows.len()))?
            {
                let position = point(&stop["position"])?;
                let target = point(&stop["target"])?;
                if position == target
                    || position
                        .iter()
                        .chain(&target)
                        .any(|coordinate| coordinate.abs() > 9999.0)
                    || stop.get("label").is_some_and(|label| !text(label, 0, 60))
                {
                    return None;
                }
                for (key, min, max) in [
                    ("travel", 0.0, 60.0),
                    ("hold", 0.0, 30.0),
                    ("look", 0.0, 240.0),
                    ("fov", 25.0, 90.0),
                ] {
                    if let Some(number) = stop.get(key) {
                        if !(min..=max).contains(&number.as_f64()?) {
                            return None;
                        }
                    }
                }
            }
        }
        Some(())
    }
    check(value).ok_or_else(|| "工程包中的导览或备料记录无效。".into())
}

pub(super) fn validate_reference_assets(value: &Value) -> Validation {
    project_references::validate(value)
}

pub(super) fn validate_payload(payload: &Value) -> Validation {
    if !fields(payload, &["id", "kind", "value"], &[]) || !is_id(&payload["id"], 512) {
        return invalid("payload");
    }
    let value = &payload["value"];
    match payload["kind"].as_str() {
        Some("source") => {
            let Some(source) = value.as_str() else {
                return invalid("source");
            };
            // Only the final quantum needs decoding to check the unused bits.
            let tail = source.trim_end_matches('=');
            if source.len() % 4 != 0
                || source.len() - tail.len() > 2
                || !tail
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"+/".contains(&byte))
            {
                return invalid("source");
            }
            if source.len() != tail.len()
                && STANDARD
                    .decode_slice(&source[source.len() - 4..], &mut [0; 3])
                    .is_err()
            {
                return invalid("source padding");
            }
        }
        Some("assets") => {
            let Some(ids) = value.as_array() else {
                return invalid("asset manifest");
            };
            let mut seen = HashSet::with_capacity(ids.len());
            if !ids
                .iter()
                .all(|id| is_id(id, 512) && seen.insert(id.as_str()))
            {
                return invalid("asset manifest");
            }
        }
        Some("asset")
            if value.is_object()
                && is_id(&value["id"], 512)
                && value.get("projectId").is_none()
                && value["versions"].is_array() => {}
        Some("asset") => return invalid("asset payload"),
        Some("programState") if value.is_array() => {}
        Some("programState") => return invalid("program state"),
        Some("inspection") => inspection_valid(value)?,
        Some("referenceAssets") => project_references::validate(value)?,
        _ => return invalid("payload kind"),
    }
    Ok(())
}

fn validate_update(mutation: &Value) -> Validation {
    if integer(&mutation["updated"], 0).is_none() {
        return invalid("update timestamp");
    }
    if let Some(summary) = mutation.get("summary") {
        summary_valid(summary, true)?;
    }
    if let Some(refs) = mutation.get("refs") {
        if !fields(
            refs,
            &[],
            &["sourceId", "assetsId", "programStateId", "inspectionId", "referenceAssetsId"],
        ) || refs
            .as_object()
            .unwrap()
            .values()
            .any(|value| !is_ref(value))
        {
            return invalid("reference patch");
        }
    }
    Ok(())
}

fn validate_mutation(mutation: &Value) -> Validation {
    if !mutation.is_object() {
        return invalid("mutation");
    }
    match mutation["kind"].as_str() {
        Some(kind @ ("create" | "replace")) => {
            let required: &[&str] = if kind == "replace" {
                &["kind", "head", "base", "edits", "branchId"]
            } else {
                &["kind", "head", "base", "edits"]
            };
            if !fields(mutation, required, &[])
                || !mutation["edits"].is_array()
                || kind == "replace" && !is_id(&mutation["branchId"], 512)
            {
                return invalid(kind);
            }
            let edits = rows(mutation, "edits");
            validate_head(&mutation["head"])?;
            validate_base(&mutation["base"])?;
            for edit in edits {
                validate_edit(edit)?;
            }
            if mutation["base"]["baseId"] != mutation["head"]["baseId"]
                || path(&mutation["head"], edits)?.len() != edits.len()
            {
                return invalid(if kind == "replace" {
                    "replace history"
                } else {
                    "create history"
                });
            }
        }
        Some("append") => {
            if !fields(
                mutation,
                &["kind", "edit", "updated"],
                &["branchId", "summary", "refs"],
            ) || mutation
                .get("branchId")
                .is_some_and(|branch| !is_id(branch, 512))
            {
                return invalid("append");
            }
            validate_edit(&mutation["edit"])?;
            validate_update(mutation)?;
        }
        Some("move") => {
            if !fields(
                mutation,
                &["kind", "cursor", "blocksChanged", "updated"],
                &[],
            ) || integer(&mutation["cursor"], 0).is_none()
                || !mutation["blocksChanged"].is_boolean()
                || integer(&mutation["updated"], 0).is_none()
            {
                return invalid("move");
            }
        }
        Some("update") => {
            if !fields(mutation, &["kind", "updated"], &["summary", "refs"]) {
                return invalid("update");
            }
            validate_update(mutation)?;
        }
        Some("copy") => {
            if !fields(mutation, &["kind", "id", "updated"], &["at"])
                || !is_id(&mutation["id"], 512)
                || integer(&mutation["updated"], 0).is_none()
                || mutation
                    .get("at")
                    .is_some_and(|at| !matches!(at.as_str(), Some("current" | "latest")))
            {
                return invalid("copy");
            }
        }
        Some("delete" | "none") if fields(mutation, &["kind"], &[]) => {}
        Some("delete" | "none") => return invalid("mutation"),
        _ => return invalid("mutation kind"),
    }
    Ok(())
}

pub(super) fn rows<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value[key].as_array().map_or(&[], Vec::as_slice)
}

pub(super) fn domain_store(value: &Value) -> Option<Store> {
    match value["store"].as_str()? {
        "agentReceipts" => Some(Store::AgentReceipts),
        "workflowRuns" => Some(Store::WorkflowRuns),
        "workflowReceipts" => Some(Store::WorkflowReceipts),
        "workflowArchives" => Some(Store::WorkflowArchives),
        _ => None,
    }
}

pub(super) fn domain_version(check: &Value) -> Option<i64> {
    integer(&check["runVersion"], 1)
}

fn validate_domain_lists(input: &Value) -> Validation {
    if ["checks", "writes"]
        .iter()
        .any(|key| input.get(key).is_some_and(|value| !value.is_array()))
    {
        return invalid("domain write set");
    }
    let mut checks = HashSet::new();
    for check in rows(input, "checks") {
        let Some(store) = domain_store(check) else {
            return invalid("domain check");
        };
        if !is_id(&check["id"], 8192) {
            return invalid("domain check");
        }
        let valid = if store == Store::WorkflowRuns {
            fields(check, &["store", "id", "runVersion"], &[])
                && (check["runVersion"].is_null() || domain_version(check).is_some())
        } else {
            fields(check, &["store", "id", "generation"], &[]) && check["generation"].is_null()
        };
        if !valid {
            return invalid("domain check version");
        }
        if !checks.insert((store, check["id"].as_str().unwrap())) {
            return invalid("duplicate domain check");
        }
    }
    for write in rows(input, "writes") {
        let Some(store) = domain_store(write) else {
            return invalid("domain write");
        };
        if !fields(write, &["store", "id", "value"], &[])
            || !is_id(&write["id"], 8192)
            || !write["value"].is_object()
            || write["value"]["id"] != write["id"]
        {
            return invalid("domain write");
        }
        if !checks.remove(&(store, write["id"].as_str().unwrap())) {
            return invalid("domain write check");
        }
    }
    if !checks.is_empty() {
        return invalid("unused domain check");
    }
    Ok(())
}

fn needs_exact_number_parse(value: &Value) -> bool {
    match value {
        Value::Number(number) => number.as_i64().is_none_or(|n| !(-MAX..=MAX).contains(&n)),
        Value::Array(rows) => rows.iter().any(needs_exact_number_parse),
        Value::Object(row) => row.values().any(needs_exact_number_parse),
        _ => false,
    }
}

fn parse_raw(raw: &RawValue, depth: usize) -> Option<Value> {
    // Bound recursion before materializing opaque result and domain JSON.
    if depth >= 512 {
        return None;
    }
    let json = raw.get();
    match json.as_bytes().first()? {
        b'{' => {
            let fields: BTreeMap<String, &RawValue> = serde_json::from_str(json).ok()?;
            fields
                .into_iter()
                .map(|(key, value)| Some((key, parse_raw(value, depth + 1)?)))
                .collect::<Option<serde_json::Map<_, _>>>()
                .map(Value::Object)
        }
        b'[' => {
            let rows: Vec<&RawValue> = serde_json::from_str(json).ok()?;
            rows.into_iter()
                .map(|row| parse_raw(row, depth + 1))
                .collect::<Option<Vec<_>>>()
                .map(Value::Array)
        }
        b'-' | b'0'..=b'9' => {
            let value: f64 = json.parse().ok()?;
            if value.fract() == 0.0 && value.abs() <= MAX as f64 {
                Some(Value::Number(Number::from(value as i64)))
            } else {
                Number::from_f64(value).map(Value::Number)
            }
        }
        _ => serde_json::from_str(json).ok(),
    }
}

pub(super) fn parse_json(encoded: &str) -> Option<Value> {
    // For fractions or wide integers use the original numeric lexemes to
    // recover the same nearest IEEE-754 value that JSON.parse produces.
    if let Ok(value) = serde_json::from_str::<Value>(encoded) {
        if !needs_exact_number_parse(&value) {
            return Some(value);
        }
    }
    let raw: &RawValue = serde_json::from_str(encoded).ok()?;
    parse_raw(raw, 0)
}

pub(super) fn decode(encoded: &str) -> Validation<Value> {
    let input =
        parse_json(encoded).ok_or_else(|| "Invalid project persistence JSON value".to_owned())?;
    if !fields(
        &input,
        &["formatVersion", "projectId", "opId", "expected", "mutation"],
        &["checks", "writes", "payloads", "result", "writeOrigin", "expectedWorkflow"],
    ) || !is_head(&input)
        || !is_id(&input["projectId"], 512)
        || !is_id(&input["opId"], 512)
        || input.get("writeOrigin").is_some_and(|origin| !matches!(origin.as_str(), Some("user" | "agent" | "workflow")))
        || input.get("expectedWorkflow").is_some_and(|guard| !guard.is_null() &&
            (!fields(guard, &["runId", "runVersion"], &[]) || !is_id(&guard["runId"], 512) || integer(&guard["runVersion"], 1).is_none()))
        || (!input["expected"].is_null() && !token_valid(&input["expected"]))
    {
        return invalid("request");
    }
    let mutation = &input["mutation"];
    validate_mutation(mutation)?;
    let create = mutation["kind"] == "create";
    let replace = mutation["kind"] == "replace";
    if create != input["expected"].is_null()
        || create
            && (mutation["head"]["id"] != input["projectId"] || mutation["head"]["generation"] != 1)
        || replace
            && (input["expected"].is_null()
                || mutation["head"]["id"] != input["projectId"]
                || mutation["head"]["generation"].as_u64()
                    != input["expected"]["generation"]
                        .as_u64()
                        .map(|value| value + 1)
                || mutation["head"]["baseId"] == input["expected"]["baseId"]
                || mutation["branchId"] == input["projectId"])
        || mutation["kind"] == "copy" && mutation["id"] == input["projectId"]
        || mutation["kind"] == "append" && mutation["branchId"] == input["projectId"]
    {
        return invalid("request target");
    }
    validate_domain_lists(&input)?;
    if input
        .get("payloads")
        .is_some_and(|payloads| !payloads.is_array())
    {
        return invalid("payload list");
    }
    for payload in rows(&input, "payloads") {
        validate_payload(payload)?;
    }
    Ok(input)
}

pub(super) fn conflict(current: Option<&Value>) -> Value {
    let current = current.map_or(Value::Null, token);
    json!({"status": "conflict", "current": current})
}

pub(super) fn early(
    input: &Value,
    digest: &str,
    current: Option<&Value>,
    receipt: Option<Value>,
    active: Option<&Value>,
) -> Option<Value> {
    if let Some(guard) = input.get("expectedWorkflow") {
        let replayed = receipt.as_ref().filter(|receipt| receipt["requestDigest"] == digest);
        let next = replayed.and_then(|_| rows(input, "writes").iter()
            .find(|write| domain_store(write) == Some(Store::WorkflowRuns)).map(|write| &write["value"]));
        let run = next.map_or(guard, |row| &row["run"]);
        let matches = if run.is_null() {
            active.is_none_or(|row| row["archived"] == true)
        } else {
            active.is_some_and(|row| row["run"]["runId"] == run["runId"]
                && row["run"]["runVersion"] == run["runVersion"]
                && (row["archived"] == true) == next.is_some_and(|next| next["archived"] == true))
        };
        if !matches || current.is_none_or(|row| row["summary"]["archived"] == true ||
            replayed.is_some_and(|receipt| receipt["after"] != token(row))) {
            return Some(conflict(current));
        }
    }
    if let Some(receipt) = receipt {
        return Some(if receipt["requestDigest"] == digest {
            json!({"status": "replayed", "receipt": receipt})
        } else {
            json!({"status": "opIdReused"})
        });
    }
    let expected = &input["expected"];
    let matches = match current {
        None => expected.is_null(),
        Some(current) => {
            TOKEN.iter().all(|key| current[*key] == expected[*key])
        }
    };
    (!matches).then(|| conflict(current))
}

fn increment(value: &Value) -> Validation<Value> {
    let Some(value) = integer(value, 0).filter(|value| *value < MAX) else {
        return invalid("counter overflow");
    };
    Ok(json!(value + 1))
}

fn merged(base: &Value, patch: &Value) -> Value {
    let mut result = base.as_object().unwrap().clone();
    if let Some(patch) = patch.as_object() {
        result.extend(patch.clone());
    }
    Value::Object(result)
}

fn move_head(
    head: &Value,
    path: &[&Value],
    cursor: u64,
    changed: Option<bool>,
) -> Validation<Value> {
    if cursor > path.len() as u64 {
        return invalid("target cursor");
    }
    let previous = head["cursor"].as_u64().unwrap();
    if previous == cursor {
        return Ok(head.clone());
    }
    let crossed = &path[previous.min(cursor) as usize..previous.max(cursor) as usize];
    let touched = crossed.iter().any(|edit| !rows(edit, "blocks").is_empty());
    if changed == Some(true) && !touched || changed == Some(false) && touched && crossed.len() == 1
    {
        return invalid("move block effects");
    }
    // The last title operation in the traversal determines the result.
    let title = if cursor > previous {
        crossed
            .iter()
            .rev()
            .find_map(|edit| edit["meta"]["title"].get("after"))
    } else {
        crossed
            .iter()
            .find_map(|edit| edit["meta"]["title"].get("before"))
    };
    let mut result = head.clone();
    if let Some(title) = title {
        result["summary"]["title"] = title.clone();
    }
    result["cursor"] = json!(cursor);
    result["headEditId"] = cursor
        .checked_sub(1)
        .map_or(Value::Null, |index| path[index as usize]["nodeId"].clone());
    result["revision"] = increment(&head["revision"])?;
    if changed.unwrap_or(touched) {
        result["blockRevision"] = increment(&head["blockRevision"])?;
    }
    Ok(result)
}

fn copy_head(mut head: Value, source: &Value, id: &Value, updated: &Value, suffix: &str) -> Value {
    head["id"] = id.clone();
    head["generation"] = json!(1);
    let summary = &mut head["summary"];
    summary["title"] = json!(format!("{}{suffix}", summary["title"].as_str().unwrap()));
    summary["updated"] = updated.clone();
    summary["archived"] = json!(false);
    summary["origin"] = json!({"projectId": source["id"], "revision": source["generation"]});
    head
}

fn replacement_branch(head: &Value, id: &Value, updated: &Value) -> Value {
    let suffix = " · 历史分支";
    let mut remaining = 1024 - suffix.encode_utf16().count();
    let title = head["summary"]["title"].as_str().unwrap();
    let mut branch = head.clone();
    if let Some((end, _)) = title.char_indices().find(|&(_, character)| {
        let units = character.len_utf16();
        if units > remaining {
            return true;
        }
        remaining -= units;
        false
    }) {
        branch["summary"]["title"] = json!(&title[..end]);
    }
    copy_head(branch, head, id, updated, suffix)
}

fn validate_domain_writes(
    input: &Value,
    before: Option<&Value>,
    after: Option<&Value>,
) -> Validation {
    let writes = rows(input, "writes");
    if writes.is_empty() {
        return Ok(());
    }
    let (Some(before), Some(after)) = (before, after) else {
        return invalid("domain write without live project");
    };
    let active = writes
        .iter()
        .find(|write| domain_store(write) == Some(Store::WorkflowRuns))
        .map(|write| &write["value"]);
    for write in writes {
        let value = &write["value"];
        let store = domain_store(write).unwrap();
        if store == Store::AgentReceipts {
            let receipt = &value["receipt"];
            let request = &value["request"];
            let id = json!([
                before["id"],
                receipt["windowSessionId"],
                receipt["operationId"]
            ])
            .to_string();
            if !receipt.is_object()
                || !request.is_object()
                || !is_id(&receipt["windowSessionId"], 768)
                || !is_id(&receipt["operationId"], 768)
                || write["id"] != id
                || receipt["projectId"] != before["id"]
                || request["projectId"] != before["id"]
                || request["windowSessionId"] != receipt["windowSessionId"]
                || request["operationId"] != receipt["operationId"]
                || receipt["generationBefore"] != before["generation"]
                || request["generation"] != before["generation"]
                || receipt["generationAfter"] != after["generation"]
                || integer(&receipt["changed"], 0).is_none()
                || (receipt["changed"] == 0) != (before["generation"] == after["generation"])
            {
                return invalid("agent receipt");
            }
            continue;
        }
        let run = &value["run"];
        if !run.is_object()
            || run["projectId"] != before["id"]
            || !is_id(&run["runId"], 512)
            || integer(&run["runVersion"], 1).is_none()
        {
            return invalid("workflow run");
        }
        if store == Store::WorkflowRuns {
            // Versions belong to the project slot, including when a new run replaces an archive.
            let previous = rows(input, "checks")
                .iter()
                .find(|check| check["id"] == write["id"] && domain_store(check) == Some(store))
                .and_then(domain_version)
                .unwrap_or(0);
            if write["id"] != before["id"] || run["runVersion"] != increment(&json!(previous))? {
                return invalid("workflow run version");
            }
        } else {
            let Some(active) = active.filter(|active| active["run"] == *run) else {
                return invalid("workflow receipt without matching active run");
            };
            if store == Store::WorkflowArchives {
                if active["archived"] != true
                    || value["archived"] != true
                    || write["id"] != run["runId"]
                {
                    return invalid("workflow archive");
                }
            } else {
                let id = write["id"].as_str().unwrap();
                let key: Value = serde_json::from_str(id)
                    .map_err(|_| "Invalid project persistence workflow receipt".to_owned())?;
                if active["archived"] == true
                    || !key.as_array().is_some_and(|key| {
                        key.len() == 2 && key[0] == before["id"] && is_id(&key[1], 512)
                    })
                    || key.to_string() != id
                    || !value["digest"].as_str().is_some_and(|digest| {
                        digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
                    })
                {
                    return invalid("workflow receipt");
                }
            }
        }
    }
    Ok(())
}

fn validate_payload_links(
    input: &Value,
    before: Option<&Value>,
    after: Option<&Value>,
    kinds: &HashMap<String, String>,
) -> Validation {
    let mut received = HashMap::new();
    for payload in rows(input, "payloads") {
        if received
            .insert(payload["id"].as_str().unwrap(), payload)
            .is_some()
        {
            return invalid("duplicate payload ID");
        }
    }
    let mut touched = HashSet::new();
    let mut require = |id, kind| {
        let payload = received.get(id).copied();
        if payload
            .and_then(|payload| payload["kind"].as_str())
            .or_else(|| kinds.get(id).map(String::as_str))
            != Some(kind)
        {
            return invalid("payload reference");
        }
        touched.insert(id);
        Ok(payload)
    };
    if let Some(after) = after {
        for (key, kind) in REFS {
            if let Some(id) = after[key]
                .as_str()
                .filter(|id| before.and_then(|before| before[key].as_str()) != Some(*id))
            {
                if let Some(manifest) = require(id, kind)?.filter(|_| kind == "assets") {
                    for asset in rows(manifest, "value") {
                        require(asset.as_str().unwrap(), "asset")?;
                    }
                }
            }
        }
    }
    if received.keys().any(|id| !touched.contains(id)) {
        return invalid("unreferenced payload");
    }
    Ok(())
}

fn validate_workflow_project_write(
    input: &Value, before: &Value, after: &Value, previous_references: Option<&Value>,
) -> Validation {
    let mutation = &input["mutation"];
    let kind = mutation["kind"].as_str().unwrap();
    let origin = input["writeOrigin"].as_str();
    let changes_scene = matches!(kind, "append" | "move" | "replace") || before["summary"]["size"] != after["summary"]["size"];
    let writes = rows(input, "writes");
    let run = writes.iter().find(|write| domain_store(write) == Some(Store::WorkflowRuns) && write["id"] == before["id"]);
    let strict_run = run.is_some_and(|write| write["value"]["archived"] != true
        && write["value"]["run"]["preset"] == "replication");
    let workflow_scene_write = origin == Some("workflow") && strict_run
        && writes.iter().any(|write| domain_store(write) == Some(Store::WorkflowReceipts));
    if before["summary"]["workflowMode"] == "strict_replication" &&
        (origin == Some("agent") || changes_scene && origin != Some("user") && !workflow_scene_write) {
        return Err("This project is in strict replication mode. Use the workflow gates or ask the user to switch to free mode.".into());
    }
    if before["summary"]["workflowMode"] != after["summary"]["workflowMode"] &&
        (kind != "update" || input.get("expectedWorkflow").is_none() ||
            origin != Some("user") && !(origin == Some("workflow") && after["summary"]["workflowMode"] == "strict_replication" && strict_run)) {
        return invalid("workflow mode change");
    }
    if before["referenceAssetsId"] != after["referenceAssetsId"] {
        let previous = previous_references.map_or(&[][..], |row| rows(row, "value"));
        let incoming = rows(input, "payloads").iter()
            .find(|payload| payload["id"] == after["referenceAssetsId"] && payload["kind"] == "referenceAssets");
        if kind != "update" || origin != Some("workflow") || input["expectedWorkflow"].is_null() ||
            run.is_none_or(|write| write["value"]["run"]["runId"] != input["expectedWorkflow"]["runId"] || write["value"]["archived"] == true) ||
            !before["referenceAssetsId"].is_null() && previous_references.is_none() ||
            incoming.is_none_or(|payload| {
                let next = rows(payload, "value");
                next.len() != previous.len() + 1 || !next.starts_with(previous)
            }) {
            return invalid("reference attachment");
        }
    }
    Ok(())
}

pub(super) struct Plan {
    pub(super) projects: Vec<(String, Option<Value>)>,
    pub(super) receipt: Value,
}

pub(super) fn plan(
    input: &Value,
    digest: &str,
    receipt_id: &str,
    before: Option<&Value>,
    history: &[Value],
    kinds: &HashMap<String, String>,
    previous_references: Option<&Value>,
) -> Validation<Plan> {
    let mutation = &input["mutation"];
    let updated = &mutation["updated"];
    let mut projects = Vec::new();
    let kind = mutation["kind"].as_str().unwrap();
    let mut after = before.cloned();
    if kind == "create" {
        after = Some(mutation["head"].clone());
    } else if let Some(before) = before {
        match kind {
            "replace" => {
                let replacement = &mutation["head"];
                if before["summary"]["archived"] == true
                    || before["summary"].get("archived") != replacement["summary"].get("archived")
                    || before["summary"].get("origin") != replacement["summary"].get("origin")
                    || !rows(input, "writes").is_empty()
                {
                    return invalid("replace scope");
                }
                let branch = &mutation["branchId"];
                projects.push((
                    branch.as_str().unwrap().into(),
                    Some(replacement_branch(
                        before,
                        branch,
                        &replacement["summary"]["updated"],
                    )),
                ));
                after = Some(replacement.clone());
            }
            "append" => {
                let edit = &mutation["edit"];
                let branch = mutation.get("branchId");
                if edit["baseId"] != before["baseId"]
                    || edit["parent"] != before["headEditId"]
                    || edit["position"].as_u64()
                        != before["cursor"].as_u64().map(|cursor| cursor + 1)
                    || (before["headEditId"] != before["latestEditId"]) != branch.is_some()
                {
                    return invalid("append linkage");
                }
                let title = &edit["meta"]["title"];
                let title_patch = mutation["summary"].get("title");
                if !title.is_null()
                    && (title["before"] != before["summary"]["title"]
                        || title_patch.is_some_and(|title_patch| title_patch != &title["after"]))
                {
                    return invalid("append title change");
                }
                if let Some(branch) = branch {
                    let path = path(before, history)?;
                    let latest = move_head(before, &path, path.len() as u64, None)?;
                    projects.push((
                        branch.as_str().unwrap().into(),
                        Some(copy_head(latest, before, branch, updated, " · 历史分支")),
                    ));
                }
                let mut next = merged(before, &mutation["refs"]);
                next["summary"] = merged(&before["summary"], &mutation["summary"]);
                if !title.is_null() {
                    next["summary"]["title"] = title["after"].clone();
                }
                next["summary"]["updated"] = updated.clone();
                next["cursor"] = edit["position"].clone();
                next["headEditId"] = edit["nodeId"].clone();
                next["latestEditId"] = edit["nodeId"].clone();
                next["generation"] = increment(&before["generation"])?;
                next["revision"] = increment(&before["revision"])?;
                if !rows(edit, "blocks").is_empty() {
                    next["blockRevision"] = increment(&before["blockRevision"])?;
                }
                after = Some(next);
            }
            "move" => {
                let changed = mutation["blocksChanged"].as_bool().unwrap();
                if mutation["cursor"] == before["cursor"] {
                    if changed {
                        return invalid("move block effects");
                    }
                } else {
                    let mut next = move_head(
                        before,
                        &path(before, history)?,
                        mutation["cursor"].as_u64().unwrap(),
                        Some(changed),
                    )?;
                    next["summary"]["updated"] = updated.clone();
                    next["generation"] = increment(&before["generation"])?;
                    after = Some(next);
                }
            }
            "update" => {
                let mut next = merged(before, &mutation["refs"]);
                next["summary"] = merged(&before["summary"], &mutation["summary"]);
                if next != *before {
                    next["summary"]["updated"] = updated.clone();
                    next["generation"] = increment(&before["generation"])?;
                    after = Some(next);
                }
            }
            "copy" => {
                let from = if mutation["at"] == "latest"
                    && before["headEditId"] != before["latestEditId"]
                {
                    let path = path(before, history)?;
                    move_head(before, &path, path.len() as u64, None)?
                } else {
                    before.clone()
                };
                let id = &mutation["id"];
                projects.push((
                    id.as_str().unwrap().into(),
                    Some(copy_head(from, before, id, updated, " · 副本")),
                ));
            }
            "delete" => after = None,
            "none" => {}
            _ => unreachable!(),
        }
    }
    let created = projects.first().map(|(id, _)| json!(id));
    if after.as_ref() != before {
        projects.push((input["projectId"].as_str().unwrap().into(), after.clone()));
    }
    for (_, value) in &projects {
        if let Some(value) = value {
            validate_head(value)?;
        }
    }
    validate_payload_links(input, before, after.as_ref(), kinds)?;
    validate_domain_writes(input, before, after.as_ref())?;
    if let (Some(before), Some(after)) = (before, after.as_ref()) {
        validate_workflow_project_write(input, before, after, previous_references)?;
    }
    let mut receipt = json!({
        "id": receipt_id, "projectId": input["projectId"], "opId": input["opId"], "requestDigest": digest,
        "before": before.map(token), "after": after.as_ref().map(token),
    });
    if let Some(created) = created {
        receipt["createdProjectId"] = created;
    }
    if let Some(result) = input.get("result") {
        receipt["result"] = result.clone();
    }
    Ok(Plan { projects, receipt })
}
