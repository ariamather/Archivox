//! Save Copy reads the retained history prefix from the original pin and the new suffix from the staged snapshot.


use rusqlite::Transaction;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::library::{
    project_store::frames::catalog::{CatalogSourceIdentity, CatalogSourceKind},
    project_store::commit::{SnapshotSource, SourceCapture},
    project_store::codec::snapshot::SnapshotCounters,
    project_store::codec::path::decode_project_path_node,
    project_store::frames::{hash_hex, Hash, RecordRef},
    project_store::sides::slots::ActiveWorkflow,
    project_store::sides::active_workflow,
    project_store::frames::{self as store, Expected, PinSnapshot, RecordTime, Scope, Stage},
    MAX_GENERATION,
};

use super::Result;

pub(super) fn invalid(field: &str) -> String { format!("Invalid native Save Copy {field}") }

fn require(ok: bool, field: &str) -> Result<()> {
    ok.then_some(()).ok_or_else(|| invalid(field))
}

fn address(value: &Value) -> Result<RecordRef> {
    let reference = RecordRef::deserialize(value).map_err(|_| invalid("record address"))?;
    reference.validate()?;
    Ok(reference)
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::library) struct Source {
    pub(in crate::library) project_id: String,
    pub(in crate::library) pin_id: String,
    pub(super) expected: Expected,
    #[serde(with = "hash_hex")]
    refs_digest: Hash,
}

pub(in crate::library) struct DraftCopy {
    pub(in crate::library) source: Source,
    pub(in crate::library) active: Option<ActiveWorkflow>,
    pub(in crate::library) retained_prefix: (u64, Option<RecordRef>),
    pub(in crate::library) novel: Vec<Novel>,
}

pub(in crate::library) struct Novel {
    pub(in crate::library) path: RecordRef,
    pub(in crate::library) step: RecordRef,
}

impl Source {
    pub(in crate::library) fn read(&self, tx: &Transaction<'_>, principal: &str, now: RecordTime)
        -> Result<(Scope, PinSnapshot)> {
        let scope = Scope::new(&self.project_id, principal)?;
        let pin = store::pin_snapshot(tx, &scope, &self.pin_id, now)?;
        let head: Value = serde_json::from_str(&pin.head).map_err(|_| invalid("pinned head"))?;
        require(pin.expected == self.expected && head["refsDigest"] == hash_hex::encode(&self.refs_digest), "original pin binding")?;
        Ok((scope, pin))
    }
}

/// Only the compact catalog metadata travels outside the canonical commit.
/// The snapshot itself and its counters come from the staged type-10 record.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SnapshotMetadata {
    #[serde(with = "hash_hex")]
    capture: Hash,
    source_revision: Option<u64>,
    mode: Option<String>,
    #[serde(default)]
    flattened_recipes: Vec<super::sides::attachments::BaseRecipeKey>,
}

pub(super) fn snapshot_source(tx: &Transaction<'_>, principal: &str, stage: &Stage,
    control: &Value, metadata: Value) -> Result<SourceCapture> {
    use super::canonical::parse_canonical_json;
    use super::codec::snapshot::{count, typed};
    let meta: SnapshotMetadata = serde_json::from_value(metadata).map_err(|_| "Invalid snapshot metadata")?;
    let kind = match meta.mode.as_deref() {
        None if meta.source_revision.is_none() && meta.flattened_recipes.is_empty() => CatalogSourceKind::Snapshot,
        Some("current") => CatalogSourceKind::CurrentOnlyImport,
        Some("full") if meta.flattened_recipes.is_empty() => CatalogSourceKind::Snapshot,
        Some("full") => CatalogSourceKind::PromotedFullImport,
        _ => return Err("Invalid snapshot mode".into()),
    };
    let snapshot = typed(&control["mutation"]["snapshot"], 10)?;
    let target = Scope::new(&stage.project_id, principal)?;
    let raw = store::read_stage_record(tx, &target, stage, &snapshot, RecordTime::now()?)?;
    let value = parse_canonical_json(&raw)?;
    let counters = SnapshotCounters { revision: count(&value["revision"])?, block_revision: count(&value["blockRevision"])? };
    let revision = match meta.source_revision {
        Some(n) if n <= MAX_GENERATION => n,
        None if meta.mode.is_none() => counters.revision,
        _ => return Err("Invalid snapshot revision".into()),
    };
    let expected = Option::<Expected>::deserialize(&control["expected"]).map_err(|_| "Invalid snapshot predecessor")?;
    let identity = CatalogSourceIdentity { kind, capture: meta.capture, revision };
    Ok(SourceCapture { identity, source: SnapshotSource { expected, snapshot, counters }, flattened: meta.flattened_recipes })
}

pub(super) fn draft_copy(tx: &Transaction<'_>, principal: &str, source: &Source, stage: &Stage, control: &Value)
    -> Result<(DraftCopy, SourceCapture)> {
    let now = RecordTime::now()?;
    let (scope, pin) = source.read(tx, principal, now)?;
    let target = Scope::new(&stage.project_id, principal)?;
    let snapshot = address(&control["mutation"]["snapshot"])?;
    let next = &control["next"];
    let count = |key: &str| next[key].as_u64().filter(|n| *n <= MAX_GENERATION).ok_or_else(|| invalid(key));
    let mut position = count("latestVersion")?;
    let mut path = next["refs"].get("tip").filter(|v| !v.is_null()).map(address).transpose()?;
    let head: Value = serde_json::from_str(&pin.head).map_err(|_| invalid("pinned head"))?;
    let latest = head["latestVersion"].as_u64().ok_or_else(|| invalid("latest version"))?;
    let mut novel = Vec::new();
    while let Some(reference) = path {
        if position <= latest && store::pinned_prefix_at(tx, &scope, &pin, position, now)?.point.path == path { break; }
        let raw = store::read_stage_record(tx, &target, stage, &reference, now)?;
        let edge = decode_project_path_node(&json!(reference), &raw)?;
        require(edge.node().position == position && position > 0, "path position")?;
        novel.push(Novel { path: reference, step: address(&edge.node().step)? });
        path = edge.node().previous.as_ref().map(address).transpose()?;
        position -= 1;
    }
    require(position == 0 || path.is_some(), "missing prefix")?;
    novel.reverse();
    let active = active_workflow(tx, &source.project_id)?;
    let draft = DraftCopy { source: source.clone(), active, retained_prefix: (position, path), novel };
    let counters = SnapshotCounters { revision: count("revision")?, block_revision: count("blockRevision")? };
    let identity = CatalogSourceIdentity { kind: CatalogSourceKind::Snapshot, capture: snapshot.hash, revision: counters.revision };
    Ok((draft, SourceCapture { identity, source: SnapshotSource { expected: None, snapshot, counters }, flattened: Vec::new() }))
}

pub(super) mod shrink {
    //! Native shrink preflight over the exact admitted SQLite head. Ordinary edits
    //! never enter this path.

    use rusqlite::Transaction;
    use serde::Deserialize;
    use serde_json::{json, Value};

    use crate::library::{
        project_store::canonical::{parse_canonical_json, validate_head},
        project_store::commit::{PlotSize, Point},
        project_store::commit::{NativeResizeCheck, NativeShrinkValidator},
        project_store::frames::{Hash, RecordRef},
        project_store::codec::metadata::ProjectRecordMetadataReader,
        project_store::frames::parts::read_project_named_parts,
        project_store::codec::path::open_project_path,
        project_store::frames::{check_current_pin, lookup_pin_workflow, pin_snapshot, read_pin_record, PinSnapshot,
            RecordTime, Scope},
        MAX_GENERATION,
    };

    mod attachments {
        use serde_json::{json, Value};

        use crate::library::{
            project_protocol::validate_payload,
            project_store::sides::attachments::{read_project_attachment_descriptor, AttachmentDescriptor, AttachmentRole, BaseRecipeKey,
                RecipeBackend, RecipeScope},
            project_store::frames::catalog::CatalogRecipes,
            project_store::codec::pages::ScopedRecordReader,
            project_store::sides::slots::{read_side_json, read_side_refs, visit_side_binary, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS},
        };

        use super::{address, axes, contains, fits, history::Retained, invalid, navigation, require, source, Pinned, PlotSize,
            RecordRef, Result};

        fn envelope(reference: &Value, role: &str, read: &mut ScopedRecordReader<'_>) -> Result<Value> {
            let mut row = read_side_json(reference, read, MAX_SIDE_EXPANDED_BYTES)?;
            let fields = row.as_object_mut().ok_or_else(|| invalid("attachment envelope"))?;
            require(fields.len() == 2 && fields.get("kind").and_then(Value::as_str) == Some(role), "attachment role")?;
            fields.remove("value").ok_or_else(|| invalid("missing attachment body"))
        }

        type ItemVisitor<'a> = dyn FnMut(RecordRef, Value, &mut ScopedRecordReader<'_>) -> Result<()> + 'a;

        fn items(root: &Value, role: &str, read: &mut ScopedRecordReader<'_>, visit: &mut ItemVisitor<'_>) -> Result<()> {
            address(root, 9)?;
            let kind = format!("project.{role}.item@1");
            read_side_refs(root, read, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS, Some(10), &mut |wire, raw, read| {
                let item = address(wire, 10)?;
                let row = envelope(wire, &kind, &mut |part| {
                    if part == wire { Ok(raw.to_vec()) } else { read(part) }
                })?;
                visit(item, row, read)
            })?;
            Ok(())
        }

        fn original(root: Option<RecordRef>, format: Option<&Value>, target: PlotSize, read: &mut ScopedRecordReader<'_>) -> Result<()> {
            let Some(root) = root else {
                return require(format.is_none(), "missing original blueprint collection");
            };
            let mut primary = false;
            items(&json!(root), "originals", read, &mut |_, row, read| {
                let fields = row.as_object().ok_or_else(|| invalid("original item"))?;
                require(row["id"].as_str().is_some_and(|id| !id.is_empty()) && fields.contains_key("bytes")
                    && fields.keys().all(|key| matches!(key.as_str(), "id" | "bytes" | "name" | "format" | "primary")),
                    "original identity or fields")?;
                let Some(flag) = fields.get("primary") else { return Ok(()); };
                require(flag.as_bool() == Some(true) && !primary && format == fields.get("format"), "primary original identity or format")?;
                primary = true;
                let format = format.map(|value| value.as_str().ok_or_else(|| invalid("source format"))).transpose()?.unwrap_or("schem");
                address(&row["bytes"], 10)?;
                let mut bytes = Vec::new();
                visit_side_binary(&row["bytes"], read, source::MAX_INPUT_BYTES as u64, |slice| {
                    bytes.extend_from_slice(slice);
                    Ok(())
                })?;
                require(fits(source::dimensions(format, &bytes)?, target), "original blueprint would clip")
            })?;
            require(format.is_none() || primary, "missing primary original blueprint")
        }

        fn recipe_box(value: &Value, target: PlotSize) -> Result<()> {
            let from = axes(&value["from"], ["x", "y", "z"])?;
            let to = axes(&value["to"], ["x", "y", "z"])?;
            require(from.into_iter().zip(to).all(|(min, max)| min <= max) && contains(target, to), "retained recipe box would clip")
        }

        fn recipe_footprint(row: &Value, target: PlotSize) -> Result<()> {
            let parts = row["recipe"]["parts"].as_array().ok_or_else(|| invalid("retained recipe parts"))?;
            for part in parts {
                recipe_box(&part["bounds"], target)?;
                if let Some(own) = part.get("own") { recipe_box(own, target)?; }
            }
            Ok(())
        }

        fn recipes(pin: &Pinned<'_, '_>, root: RecordRef, retained: &mut Retained, target: PlotSize,
            read: &mut ScopedRecordReader<'_>) -> Result<()> {
            let collection = envelope(&json!(root), "project.recipes@1", read)?;
            require(collection.as_object().is_some_and(|fields| fields.len() == 1), "recipe collection fields")?;
            let head = pin.head;
            let scope = RecipeScope::Pinned { head };
            let latest = head["latestVersion"].as_u64().ok_or_else(|| invalid("recipe history range"))?;
            let mut catalog = CatalogRecipes::pinned(pin.tx, pin.scope, &pin.pin, pin.now)?;
            let base_id = head["baseId"].as_str().ok_or_else(|| invalid("recipe base identity"))?;
            let base = address(&head["refs"]["base"], 2)?;
            let base_metadata = address(&head["refs"]["baseMetadata"], 10)?;
            items(&collection["items"], "recipes", read, &mut |item, row, read| {
                let marker = row["marker"].as_str().ok_or_else(|| invalid("recipe marker"))?;
                if let Some(position) = catalog.first_marker(scope, marker, latest)? {
                    retained.check_marker(position, marker, read)?;
                } else {
                    let key = BaseRecipeKey { base_id: base_id.into(), base, base_metadata, marker: marker.into(), recipe: item };
                    require(catalog.flattened_recipe(scope, &key)?.as_ref() == Some(&key), "missing exact flattened recipe provenance")?;
                }
                recipe_footprint(&row, target)
            })
        }

        fn role(descriptor: Option<&AttachmentDescriptor>, role: AttachmentRole) -> Option<RecordRef> {
            descriptor.and_then(|descriptor| descriptor.role(role))
        }

        pub(super) fn verify(pin: &Pinned<'_, '_>, retained: &mut Retained, target: PlotSize, previous: PlotSize,
            read: &mut ScopedRecordReader<'_>) -> Result<()> {
            let attached = &pin.head["refs"]["attachments"];
            let reference = (!attached.is_null()).then(|| address(attached, 10)).transpose()?;
            let descriptor = read_project_attachment_descriptor(reference, read)?;
            let descriptor = descriptor.as_ref();
            original(role(descriptor, AttachmentRole::Originals), pin.head["summary"].get("sourceFormat"), target, read)?;
            if let Some(root) = role(descriptor, AttachmentRole::Recipes) {
                recipes(pin, root, retained, target, read)?;
            }
            if let Some(root) = role(descriptor, AttachmentRole::Inspection) {
                let value = envelope(&json!(root), "project.inspection@1", read)?;
                let payload = json!({"id": "pinned-inspection", "kind": "inspection", "value": value});
                validate_payload(&payload)?;
                navigation::verify(&payload["value"], &pin.head["refs"]["current"], &retained.geometry, previous, target, read)?;
            }
            Ok(())
        }
    }

    mod history {
        use std::fs::File;
        use std::io::{Read, Seek, SeekFrom, Write};

        use serde_json::{json, Value};

        use crate::library::{
            project_store::indexes::geometry::{read_occupancy, Occupancy},
            project_store::codec::history::{read_retained_history_step, HistoryStep},
            project_store::codec::metadata::{ProjectMetadataPoint, ProjectRecordMetadataReader},
            project_store::codec::pages::ScopedRecordReader,
            project_store::codec::path::{decode_project_path_node, open_project_path, read_project_path_previous, validate_project_path_checkpoint,
                OpenProjectPath, ProjectPathPoint, ProjectPathRecord},
        };

        use super::{address, contains, dimensions, invalid, require, PlotSize, RecordRef, Result};

        /// Fixed-width references in reverse order. Memory use does not depend on the
        /// branch length. Temporary storage belongs to this check and drops on error.
        struct PathIndex {
            file: File,
            latest: u64,
        }

        impl PathIndex {
            fn build(mut edge: Option<ProjectPathRecord>, latest: u64, read: &mut ScopedRecordReader<'_>) -> Result<Self> {
                let mut writer = std::io::BufWriter::new(tempfile::tempfile().map_err(|e| e.to_string())?);
                for position in (1..=latest).rev() {
                    let current = edge.take().ok_or_else(|| invalid("missing retained path edge"))?;
                    require(current.node().position == position, "retained path order")?;
                    let reference = address(current.reference(), 10)?;
                    writer.write_all(&reference.hash).and_then(|()| writer.write_all(&reference.raw_bytes.to_le_bytes()))
                        .map_err(|e| e.to_string())?;
                    edge = read_project_path_previous(&current, read)?;
                }
                require(edge.is_none(), "unexpected retained path predecessor")?;
                let file = writer.into_inner().map_err(|e| e.to_string())?;
                Ok(Self { file, latest })
            }

            fn reference(&mut self, position: u64) -> Result<RecordRef> {
                require((1..=self.latest).contains(&position), "retained index position")?;
                let offset = (self.latest - position) * 36;
                let mut row = [0; 36];
                self.file.seek(SeekFrom::Start(offset)).and_then(|_| self.file.read_exact(&mut row)).map_err(|e| e.to_string())?;
                Ok(RecordRef { record_type: 10, hash: row[..32].try_into().unwrap(),
                    raw_bytes: u32::from_le_bytes(row[32..].try_into().unwrap()) })
            }

            fn edge(&mut self, position: u64, read: &mut ScopedRecordReader<'_>) -> Result<ProjectPathRecord> {
                let reference = json!(self.reference(position)?);
                decode_project_path_node(&reference, &read(&reference)?)
            }

            fn check_jumps(&mut self, edge: &ProjectPathRecord) -> Result<()> {
                let node = edge.node();
                for (level, reference) in node.jumps.iter().enumerate() {
                    let ancestor = node.position - (2u64 << level);
                    require(self.reference(ancestor)? == address(reference, 10)?, "retained jump ancestry")?;
                }
                Ok(())
            }
        }

        pub(super) struct Retained {
            path: Option<PathIndex>,
            pub(super) geometry: Occupancy,
        }

        impl Retained {
            pub(super) fn check_marker(&mut self, position: u64, marker: &str, read: &mut ScopedRecordReader<'_>) -> Result<()> {
                let edge = self.path.as_mut().ok_or_else(|| invalid("missing recipe history"))?.edge(position, read)?;
                let step = bound_step(&edge, read)?;
                require(step.metadata().entry.as_ref().and_then(|entry| entry.marker.as_deref()) == Some(marker),
                    "recipe history marker")
            }
        }

        fn bound_step(edge: &ProjectPathRecord, read: &mut ScopedRecordReader<'_>) -> Result<HistoryStep> {
            let node = edge.node();
            let step = read_retained_history_step(&node.step, read)?;
            require(step.version() == node.position && step.metadata().id == node.node_id
                && step.metadata().parent_id == node.parent_id, "retained step identity")?;
            Ok(step)
        }

        fn check_changes(step: &HistoryStep, target: PlotSize) -> Result<()> {
            // Includes deletion, block-entity-only edits and cells that exist only on redo.
            for page in step.pages() {
                for &index in &page.changed_indices {
                    require(page.position(index).is_some_and(|point| contains(target, point)), "retained edit would clip")?;
                }
            }
            Ok(())
        }

        #[derive(Clone, Copy)]
        struct Counts { blocks: u64, pages: u64 }

        impl Counts {
            fn new(geometry: &Occupancy) -> Self {
                Self { blocks: geometry.live_blocks(), pages: geometry.pages() }
            }

            fn step(&mut self, step: &HistoryStep) -> Result<()> {
                self.blocks = self.blocks.checked_sub(step.removed()).and_then(|n| n.checked_add(step.added()))
                    .ok_or_else(|| invalid("retained block counters"))?;
                for page in step.pages() {
                    self.pages = (self.pages + u64::from(page.after.is_some())).checked_sub(u64::from(page.before.is_some()))
                        .ok_or_else(|| invalid("retained page counters"))?;
                }
                Ok(())
            }

            fn check(self, geometry: &Occupancy) -> Result<()> {
                require(self.blocks == geometry.live_blocks() && self.pages == geometry.pages(), "cursor geometry counters")
            }
        }

        fn check_checkpoint(metadata: &mut ProjectRecordMetadataReader<'_>, point: &ProjectMetadataPoint, counts: Counts,
            base: &Value, at: &ProjectPathPoint, reference: &Value) -> Result<()> {
            let decoded = metadata.read_checkpoint(reference)?;
            let verified = metadata.verify_project_record_checkpoint(point, &decoded, &at.root, counts.blocks, counts.pages)?;
            validate_project_path_checkpoint(base, at, &verified.path)
        }

        struct BranchReplay<'a> {
            head: &'a Value,
            base: &'a Value,
            cursor: ProjectPathPoint,
            prior_root: Value,
            checkpoint: Value,
            checkpoint_position: u64,
            counts: Counts,
        }

        impl BranchReplay<'_> {
            fn check_effective(&self, metadata: &mut ProjectRecordMetadataReader<'_>, point: &ProjectMetadataPoint) -> Result<Counts> {
                let refs = &self.head["refs"];
                metadata.verify_effective_refs(point, &refs["parts"], &refs["workflow"])?;
                Ok(self.counts)
            }

            fn advance(&mut self, metadata: &mut ProjectRecordMetadataReader<'_>, state: &ProjectMetadataPoint,
                edge: ProjectPathRecord, target: PlotSize, read: &mut ScopedRecordReader<'_>) -> Result<ProjectMetadataPoint> {
                let node = edge.node();
                require(Some(node.base_id.as_str()) == self.base["baseId"].as_str(), "retained base identity")?;
                let step = bound_step(&edge, read)?;
                let touched = step.block_count() != 0;
                let root = address(&node.root, 2)?;
                require(touched == (root.hash != address(&self.prior_root, 2)?.hash), "retained step root effect")?;
                if touched {
                    // Each new retained root must still be a readable member. Its
                    // cell changes are checked by the type-6 record, so the full
                    // directory need only be walked for the base and current cursor.
                    read(&node.root)?;
                    self.prior_root = node.root.clone();
                } else {
                    require(node.root == self.prior_root, "retained root address changed without a cell effect")?;
                }
                check_changes(&step, target)?;
                self.counts.step(&step)?;
                // Retained entries preserve their display title independently of the
                // timeline title, including across summary-only renames and copies.
                let historical_title = step.metadata().entry.as_ref().and_then(|entry| entry.title.as_ref())
                    .map_or_else(|| state.timeline_title(), |title| title.before.as_str());
                let state = metadata.apply(state, &step, historical_title)?.point;
                require(state.timeline_title() == node.title, "retained timeline title")?;
                if let Some(reference) = &node.checkpoint {
                    let at = ProjectPathPoint { token: json!({"position": node.position, "editId": node.node_id, "path": edge.reference()}),
                        root: node.root.clone(), title: node.title.clone(), record: Some(edge.clone()) };
                    check_checkpoint(metadata, &state, self.counts, self.base, &at, reference)?;
                    self.checkpoint = reference.clone();
                    self.checkpoint_position = node.position;
                }
                require(node.checkpoint_position == self.checkpoint_position, "retained checkpoint chain")?;
                Ok(state)
            }
        }

        pub(super) fn verify(head: &Value, base: &Value, opened: OpenProjectPath, mut state: ProjectMetadataPoint,
            metadata: &mut ProjectRecordMetadataReader<'_>, target: PlotSize, read: &mut ScopedRecordReader<'_>) -> Result<Retained> {
            let size = dimensions(target);
            let base_geometry = read_occupancy(&base["root"], &size, read)?;
            let cursor_position = head["cursor"].as_u64().ok_or_else(|| invalid("cursor position"))?;
            let latest = head["latestVersion"].as_u64().ok_or_else(|| invalid("latest position"))?;
            let mut replay = BranchReplay { head, base, cursor: opened.cursor, prior_root: base["root"].clone(),
                checkpoint: base["checkpoint"].clone(), checkpoint_position: 0, counts: Counts::new(&base_geometry) };
            if !replay.checkpoint.is_null() {
                let at = open_project_path(&json!({"base": base, "cursor": {"position": 0, "editId": null, "path": null},
                    "latest": {"position": 0, "editId": null, "path": null}}), read)?.cursor;
                check_checkpoint(metadata, &state, replay.counts, base, &at, &replay.checkpoint)?;
            }
            let mut cursor = if cursor_position == 0 { Some(replay.check_effective(metadata, &state)?) } else { None };
            let mut path = (latest > 0).then(|| PathIndex::build(opened.latest.record, latest, read)).transpose()?;
            if let Some(path) = &mut path {
                for position in 1..=latest {
                    let edge = path.edge(position, read)?;
                    path.check_jumps(&edge)?;
                    if position == cursor_position {
                        require(replay.cursor.record.as_ref() == Some(&edge), "retained cursor ancestry")?;
                    }
                    state = replay.advance(metadata, &state, edge, target, read)?;
                    if position == cursor_position {
                        cursor = Some(replay.check_effective(metadata, &state)?);
                    }
                }
            }
            require(replay.checkpoint == head["checkpoint"], "latest retained checkpoint")?;
            let geometry = if replay.cursor.root == base["root"] { base_geometry }
                else { read_occupancy(&replay.cursor.root, &size, read)? };
            cursor.ok_or_else(|| invalid("missing retained cursor"))?.check(&geometry)?;
            Ok(Retained { path, geometry })
        }
    }

    mod navigation {
        use serde_json::Value;

        use crate::library::{
            project_store::indexes::geometry::Occupancy,
            project_store::codec::pages::{read_page, walk_directory, ScopedRecordReader},
        };

        use super::{axes, contains, invalid, require, PlotSize, Point, Result};

        fn air(state: &str) -> bool {
            matches!(state.strip_prefix("minecraft:").unwrap_or(state), "air" | "cave_air" | "void_air")
        }

        fn kind(state: &str) -> &str {
            let state = state.strip_prefix("minecraft:").unwrap_or(state);
            state.split_once('[').map_or(state, |(name, _)| name)
        }

        fn nonsolid(state: &str) -> bool {
            matches!(kind(state), "short_grass" | "tall_grass" | "fern" | "large_fern" | "torch" | "wall_torch" |
                "redstone_wire" | "lily_pad" | "fire")
        }

        fn top(state: &str) -> f64 {
            if nonsolid(state) || matches!(kind(state), "water" | "lava" | "bubble_column") { return 0.0; }
            if let Some((name, properties)) = state.split_once('[') {
                if name.ends_with("_slab") && properties.trim_end_matches(']').split(',').any(|field| field == "type=bottom") {
                    return 0.5;
                }
            }
            1.0
        }

        #[derive(Default)]
        struct SpawnColumn {
            occupied: bool,
            /// The two floor candidates and every possible clearance cell for them.
            states: [Option<String>; 4],
        }

        impl SpawnColumn {
            fn read(root: &Value, spawn: Point, geom: &Occupancy, read: &mut ScopedRecordReader<'_>) -> Result<Self> {
                let mut column = Self::default();
                if geom.live_blocks() == 0 { return Ok(column); }
                let [x, y, z] = spawn;
                let cx = x.div_euclid(16);
                let cz = z.div_euclid(16);
                walk_directory(root, read, &mut |[px, py, pz], reference, read| {
                    let intersects = px == cx && pz == cz && ((y - 1).div_euclid(16)..=(y + 2).div_euclid(16)).contains(&py);
                    if column.occupied && !intersects { return Ok(()); }
                    let page = read_page(reference, read)?;
                    column.occupied |= page.palette().iter().any(|state| !air(state));
                    if intersects {
                        for (slot, dy) in column.states.iter_mut().zip(-1..=2) {
                            let row = y + dy - 16 * py;
                            if (0..16).contains(&row) {
                                let index = 256 * row + 16 * z.rem_euclid(16) + x.rem_euclid(16);
                                *slot = page.state_at(index as usize).filter(|state| !air(state)).map(str::to_owned);
                            }
                        }
                    }
                    Ok(())
                })?;
                Ok(column)
            }

            fn feet(&self, spawn: Point, size: PlotSize) -> Option<f64> {
                if !contains(size, spawn) { return None; }
                let y = spawn[1];
                if !self.occupied { return (y == 0 && size[1] >= 2).then_some(0.0); }
                // A supported floor at y or y-1 also proves membership in the
                // occupied build bounds used by Studio's standAt.
                for floor in [1, 0] {
                    let Some(state) = self.states[floor].as_deref() else { continue; };
                    let top = top(state);
                    // Work relative to the saved Y so half-block clearance stays
                    // exact even for retained axes above the ordinary plot limit.
                    let feet = floor as f64 - 1.0 + top;
                    if top == 0.0 || feet >= 1.0 || feet + 1.8 > (size[1] - y) as f64 { continue; }
                    let start = (feet.floor() + 1.0) as usize;
                    let end = ((feet + 1.8).ceil() + 1.0) as usize;
                    if (start..end).all(|index| index == floor || self.states[index].as_deref().is_none_or(nonsolid)) {
                        return Some(feet);
                    }
                }
                None
            }
        }

        fn tour_point(value: &Value, size: PlotSize, margin: f64) -> Result<[f64; 3]> {
            let mut point = [0.0; 3];
            for (axis, key) in ["x", "y", "z"].into_iter().enumerate() {
                let min = if axis == 1 { -8.0 } else { -margin };
                point[axis] = value[key].as_f64().filter(|at| (min..=size[axis] as f64 + margin).contains(at))
                    .ok_or_else(|| invalid("tour stop is too far from the resized plot"))?;
            }
            Ok(point)
        }

        pub(super) fn verify(settings: &Value, root: &Value, geometry: &Occupancy, previous: PlotSize,
            target: PlotSize, read: &mut ScopedRecordReader<'_>) -> Result<()> {
            if let Some(value) = settings.get("spawn") {
                let spawn = axes(value, ["x", "y", "z"])?;
                let column = SpawnColumn::read(root, spawn, geometry, read)?;
                let feet = column.feet(spawn, previous).ok_or_else(|| invalid("saved spawn has no supported clear standing area"))?;
                require(column.feet(spawn, target) == Some(feet), "saved spawn would clip or move")?;
            }
            if let Some(route) = settings.get("route") {
                let stops = route.as_array().ok_or_else(|| invalid("saved tour"))?;
                let margin = target.into_iter().max().unwrap() as f64;
                for stop in stops {
                    let eye = tour_point(&stop["position"], target, margin)?;
                    let look = tour_point(&stop["target"], target, margin)?;
                    let distance_squared: f64 = eye.into_iter().zip(look).map(|(a, b)| (a - b).powi(2)).sum();
                    require(distance_squared >= 0.25, "tour position and target are too close")?;
                }
            }
            Ok(())
        }
    }

    mod source {
        //! Read the declared dimensions of a pinned original. Blueprint offsets do
        //! not move the local resize footprint. Litematica uses signed region boxes
        //! because its optional Metadata.EnclosingSize is only a hint.

        use std::collections::{HashMap, HashSet};
        use std::io::Read;

        use flate2::read::MultiGzDecoder;

        use super::{invalid, require, PlotSize, Result};

        // These are the existing Studio source-import NBT bounds in nbt-limits.ts
        // and java-structure.ts. They do not constrain the local record store.
        pub(super) const MAX_INPUT_BYTES: usize = 32 * 1024 * 1024;
        const MAX_DEPTH: usize = 128;
        const GENERAL_ENTRIES: usize = 250_000;
        const STRUCTURE_ENTRIES: usize = 1_000_000;
        const MAX_CELLS: i64 = 1_000_000;
        const MAX_REGIONS: usize = 1024;
        const WIDTHS: [usize; 7] = [0, 1, 2, 4, 8, 4, 8];

        #[derive(Clone, Copy)]
        struct Tag<'a> { kind: u8, bytes: &'a [u8] }

        type Fields<'a> = HashMap<Vec<u16>, Tag<'a>>;

        struct Reader<'a> {
            bytes: &'a [u8],
            at: usize,
            left: usize,
        }

        impl<'a> Reader<'a> {
            fn new(bytes: &'a [u8], entries: usize) -> Self { Self { bytes, at: 0, left: entries } }

            fn take(&mut self, count: usize) -> Result<&'a [u8]> {
                let end = self.at.checked_add(count).ok_or_else(|| invalid("original NBT length"))?;
                let bytes = self.bytes.get(self.at..end).ok_or_else(|| invalid("truncated original NBT"))?;
                self.at = end;
                Ok(bytes)
            }

            fn byte(&mut self) -> Result<u8> { Ok(self.take(1)?[0]) }

            fn count(&mut self, count: usize) -> Result<()> {
                self.left = self.left.checked_sub(count).ok_or_else(|| invalid("original NBT entry limit"))?;
                Ok(())
            }

            fn length(&mut self) -> Result<usize> {
                let size = i32::from_be_bytes(self.take(4)?.try_into().unwrap());
                usize::try_from(size).map_err(|_| invalid("negative original NBT length"))
            }

            fn string(&mut self) -> Result<Vec<u16>> {
                let size = u16::from_be_bytes(self.take(2)?.try_into().unwrap()) as usize;
                let text = modified_utf8(self.take(size)?)?;
                require(text.first() != Some(&0xfeff), "unsupported original NBT string prefix")?;
                Ok(text)
            }

            fn compound(&mut self, depth: usize, keep_fields: bool) -> Result<Fields<'a>> {
                let mut fields = HashMap::new();
                let mut names = HashSet::new();
                loop {
                    let kind = self.byte()?;
                    if kind == 0 { return Ok(fields); }
                    let name = self.string()?;
                    require(!name.iter().copied().eq(b"__proto__".iter().copied().map(u16::from)), "invalid original NBT field")?;
                    let first = self.at;
                    self.skip(kind, depth + 1)?;
                    let fresh = if keep_fields {
                        fields.insert(name, Tag { kind, bytes: &self.bytes[first..self.at] }).is_none()
                    } else { names.insert(name) };
                    require(fresh, "duplicate original NBT field")?;
                }
            }

            fn list(&mut self, depth: usize) -> Result<()> {
                let element = self.byte()?;
                let length = self.length()?;
                require(element <= 12 && (element != 0 || length == 0), "original NBT list element")?;
                if let Some(width) = WIDTHS.get(usize::from(element)) {
                    self.count(length)?;
                    self.take(width * length)?;
                } else {
                    for _ in 0..length { self.skip(element, depth + 1)?; }
                }
                Ok(())
            }

            fn skip(&mut self, kind: u8, depth: usize) -> Result<()> {
                require(depth <= MAX_DEPTH, "original NBT nesting limit")?;
                self.count(1)?;
                match kind {
                    1..=6 => { self.take(WIDTHS[usize::from(kind)])?; }
                    7 => { let length = self.length()?; self.take(length)?; }
                    8 => { self.string()?; }
                    9 => self.list(depth)?,
                    10 => { self.compound(depth, false)?; }
                    11 | 12 => {
                        let length = self.length()?;
                        self.count(length)?;
                        self.take(length * if kind == 11 { 4 } else { 8 })?;
                    }
                    _ => return Err(invalid("unsupported original NBT tag")),
                }
                Ok(())
            }
        }

        fn modified_utf8(mut text: &[u8]) -> Result<Vec<u16>> {
            // Use decoded UTF-16 keys so equivalent sequences have one identity,
            // including the overlong encodings accepted by the Studio source reader.
            let mut units = Vec::new();
            while let Some((&first, tail)) = text.split_first() {
                let trailing = |index: usize| tail.get(index).copied().filter(|n| (0x80..=0xbf).contains(n))
                    .map(|n| u16::from(n & 0x3f)).ok_or_else(|| invalid("invalid original NBT string"));
                let (unit, consumed) = match first {
                    0x01..=0x7f => (u16::from(first), 0),
                    0xc0..=0xdf => ((u16::from(first & 0x1f) << 6) | trailing(0)?, 1),
                    0xe0..=0xef => ((u16::from(first & 0x0f) << 12) | (trailing(0)? << 6) | trailing(1)?, 2),
                    _ => return Err(invalid("invalid original NBT string")),
                };
                units.push(unit);
                text = &tail[consumed..];
            }
            Ok(units)
        }

        fn compound(tag: Tag<'_>, entries: usize) -> Result<Fields<'_>> {
            require(tag.kind == 10, "expected original NBT compound")?;
            let mut reader = Reader::new(tag.bytes, entries);
            reader.count(1)?;
            let fields = reader.compound(0, true)?;
            require(reader.at == tag.bytes.len(), "trailing original NBT data")?;
            Ok(fields)
        }

        fn get<'a>(fields: &Fields<'a>, name: &[u8]) -> Option<Tag<'a>> {
            let key: Vec<_> = name.iter().copied().map(u16::from).collect();
            fields.get(&key).copied()
        }

        fn field<'a>(fields: &Fields<'a>, name: &[u8], kind: u8) -> Result<Tag<'a>> {
            get(fields, name).filter(|tag| tag.kind == kind)
                .ok_or_else(|| invalid("missing or mistyped original NBT field"))
        }

        fn int(fields: &Fields<'_>, name: &[u8]) -> Result<i64> {
            Ok(i64::from(i32::from_be_bytes(field(fields, name, 3)?.bytes.try_into().unwrap())))
        }

        fn shorts(fields: &Fields<'_>) -> Result<PlotSize> {
            let mut size = [0; 3];
            for (axis, key) in [b"Width".as_slice(), b"Height", b"Length"].into_iter().enumerate() {
                size[axis] = i64::from(u16::from_be_bytes(field(fields, key, 2)?.bytes.try_into().unwrap()));
            }
            Ok(size)
        }

        fn volume(size: PlotSize) -> Result<i64> {
            require(size.iter().all(|n| (1..=65535).contains(n)), "original blueprint dimensions")?;
            let volume = size.into_iter().product();
            require(volume <= MAX_CELLS, "original blueprint exceeds the source format's volume limit")?;
            Ok(volume)
        }

        fn collection_size(tag: Tag<'_>) -> usize {
            // The structural reader already verified the count and consumed the
            // exact payload. A List prefixes its count with the element type.
            let at = usize::from(tag.kind == 9);
            u32::from_be_bytes(tag.bytes[at..at + 4].try_into().unwrap()) as usize
        }

        fn sponge(fields: &Fields<'_>) -> Result<PlotSize> {
            if let Some(tag) = get(fields, b"Schematic") {
                let fields = compound(tag, GENERAL_ENTRIES)?;
                require(int(&fields, b"Version")? == 3, "Sponge version")?;
                int(&fields, b"DataVersion")?;
                let size = shorts(&fields)?;
                if let Some(blocks) = get(&fields, b"Blocks") {
                    let blocks = compound(blocks, GENERAL_ENTRIES)?;
                    field(&blocks, b"Palette", 10)?;
                    require(collection_size(field(&blocks, b"Data", 7)?) >= volume(size)? as usize, "Sponge source array size")?;
                }
                return Ok(size);
            }
            let version = int(fields, b"Version")?;
            require(matches!(version, 1 | 2), "legacy Sponge version")?;
            if version == 2 || get(fields, b"DataVersion").is_some() { int(fields, b"DataVersion")?; }
            let size = shorts(fields)?;
            field(fields, b"Palette", 10)?;
            require(collection_size(field(fields, b"BlockData", 7)?) >= volume(size)? as usize, "legacy Sponge source array size")?;
            Ok(size)
        }

        fn mcedit(fields: &Fields<'_>) -> Result<PlotSize> {
            let mut material = Reader::new(field(fields, b"Materials", 8)?.bytes, GENERAL_ENTRIES);
            require(material.string()?.into_iter().eq(b"Alpha".iter().copied().map(u16::from)), "MCEdit Alpha source")?;
            if get(fields, b"DataVersion").is_some() {
                require(int(fields, b"DataVersion")? <= 1343, "MCEdit Alpha data version")?;
            }
            let size = shorts(fields)?;
            let cells = volume(size)? as usize;
            for name in [b"Blocks".as_slice(), b"Data"] {
                require(collection_size(field(fields, name, 7)?) == cells, "MCEdit source array size")?;
            }
            if get(fields, b"AddBlocks").is_some() {
                require(collection_size(field(fields, b"AddBlocks", 7)?) <= cells.div_ceil(2), "MCEdit AddBlocks array size")?;
            }
            Ok(size)
        }

        fn structure(fields: &Fields<'_>) -> Result<PlotSize> {
            let size = field(fields, b"size", 9)?.bytes;
            require(size.len() == 17 && size[..5] == [3, 0, 0, 0, 3], "Java structure dimensions")?;
            let size = std::array::from_fn(|axis| {
                let first = 5 + axis * 4;
                i64::from(i32::from_be_bytes(size[first..first + 4].try_into().unwrap()))
            });
            let blocks = field(fields, b"blocks", 9)?;
            require(collection_size(blocks) <= volume(size)? as usize, "Java structure block count")?;
            if get(fields, b"palettes").is_some() {
                let alternatives = field(fields, b"palettes", 9)?;
                require(get(fields, b"palette").is_none() && alternatives.bytes[0] == 9
                    && collection_size(alternatives) > 0, "Java structure palette alternatives")?;
            } else {
                field(fields, b"palette", 9)?;
            }
            Ok(size)
        }

        fn vector(region: &Fields<'_>, name: &[u8]) -> Result<PlotSize> {
            let fields = compound(field(region, name, 10)?, GENERAL_ENTRIES)?;
            Ok([int(&fields, b"x")?, int(&fields, b"y")?, int(&fields, b"z")?])
        }

        fn litematica(fields: &Fields<'_>) -> Result<PlotSize> {
            require((4..=7).contains(&int(fields, b"Version")?), "Litematica version")?;
            let regions = compound(field(fields, b"Regions", 10)?, GENERAL_ENTRIES)?;
            require((1..=MAX_REGIONS).contains(&regions.len()), "Litematica region count")?;
            let mut min = [i64::MAX; 3];
            let mut max = [i64::MIN; 3];
            let mut cells = 0;
            for tag in regions.into_values() {
                let region = compound(tag, GENERAL_ENTRIES)?;
                let position = vector(&region, b"Position")?;
                let size = vector(&region, b"Size")?;
                let count = volume(size.map(i64::abs))? as usize;
                let palette = field(&region, b"BlockStatePalette", 9)?;
                let colors = collection_size(palette);
                require(colors != 0 && palette.bytes[0] == 10, "Litematica region palette")?;
                let bits = (usize::BITS - (colors - 1).leading_zeros()).max(2) as usize;
                let words = collection_size(field(&region, b"BlockStates", 12)?);
                require(words == (bits * count).div_ceil(64), "Litematica packed state length")?;
                cells += count as i64;
                require(cells <= MAX_CELLS, "Litematica cumulative source volume")?;
                for axis in 0..3 {
                    let end = position[axis] + size[axis] - size[axis].signum();
                    require(i32::try_from(end).is_ok(), "Litematica signed region extent")?;
                    min[axis] = min[axis].min(position[axis].min(end));
                    max[axis] = max[axis].max(position[axis].max(end));
                }
            }
            Ok(std::array::from_fn(|axis| max[axis] - min[axis] + 1))
        }

        pub(super) fn dimensions(format: &str, bytes: &[u8]) -> Result<PlotSize> {
            require(!bytes.is_empty() && bytes.len() <= MAX_INPUT_BYTES, "original blueprint byte length")?;
            let decoded;
            let raw: &[u8] = if bytes.starts_with(&[0x1f, 0x8b]) {
                let mut output = Vec::new();
                MultiGzDecoder::new(bytes).take((MAX_INPUT_BYTES + 1) as u64).read_to_end(&mut output)
                    .map_err(|_| invalid("original blueprint gzip"))?;
                require(output.len() <= MAX_INPUT_BYTES, "expanded original blueprint byte length")?;
                decoded = output;
                &decoded
            } else {
                require(format == "nbt", "original blueprint requires gzip")?;
                bytes
            };
            let entries = if format == "nbt" { STRUCTURE_ENTRIES } else { GENERAL_ENTRIES };
            let mut reader = Reader::new(raw, entries);
            require(reader.byte()? == 10, "original NBT root")?;
            reader.string()?;
            let fields = compound(Tag { kind: 10, bytes: &raw[reader.at..] }, entries)?;
            let size = match format {
                "nbt" => structure(&fields),
                "schem" => sponge(&fields),
                "schematic" => mcedit(&fields),
                "litematic" => litematica(&fields),
                _ => Err(invalid("unsupported original blueprint format")),
            }?;
            volume(size)?;
            Ok(size)
        }
    }


    type Result<T> = std::result::Result<T, String>;

    pub(in crate::library::project_store) struct ShrinkValidator;

    fn invalid(reason: &str) -> String { format!("Project shrink refused: {reason}") }

    fn require(condition: bool, reason: &str) -> Result<()> {
        condition.then_some(()).ok_or_else(|| invalid(reason))
    }

    fn address(value: &Value, kind: u16) -> Result<RecordRef> {
        let reference = RecordRef::deserialize(value).map_err(|_| invalid("record address"))?;
        reference.validate()?;
        require(reference.record_type == kind && reference.raw_bytes != 0, "record type or length")?;
        Ok(reference)
    }

    fn contains(size: PlotSize, point: Point) -> bool {
        point.into_iter().zip(size).all(|(at, extent)| (0..extent).contains(&at))
    }

    fn fits(needed: PlotSize, available: PlotSize) -> bool {
        needed.into_iter().zip(available).all(|(span, extent)| (1..=extent).contains(&span))
    }

    fn axes(value: &Value, names: [&str; 3]) -> Result<Point> {
        let mut point = [0; 3];
        for (axis, name) in names.into_iter().enumerate() {
            point[axis] = value[name].as_i64().filter(|n| (0..=MAX_GENERATION as i64).contains(n))
                .ok_or_else(|| invalid("invalid coordinate or extent"))?;
        }
        Ok(point)
    }

    fn dimensions(size: PlotSize) -> Value {
        json!({"width": size[0], "height": size[1], "length": size[2]})
    }

    struct Pinned<'a, 'db> {
        tx: &'a Transaction<'db>,
        scope: &'a Scope,
        pin: PinSnapshot,
        head: &'a Value,
        now: RecordTime,
    }

    impl Pinned<'_, '_> {
        fn read(&self, reference: &RecordRef) -> Result<Vec<u8>> {
            read_pin_record(self.tx, self.scope, &self.pin.pin_id, reference, self.now)
        }

        fn wire(&self, reference: &Value) -> Result<Vec<u8>> {
            let reference = RecordRef::deserialize(reference).map_err(|_| invalid("pinned record address"))?;
            self.read(&reference)
        }

        fn check(&self, target: PlotSize, previous: PlotSize) -> Result<()> {
            let head = self.head;
            let refs = &head["refs"];
            let base_metadata = address(&refs["baseMetadata"], 10)?;
            let descriptor = parse_canonical_json(&self.read(&base_metadata)?)?;
            let mut base = json!({"baseId": head["baseId"], "root": refs["base"],
                "title": descriptor["title"], "checkpoint": null});
            let branch = json!({"base": base, "cursor": {"position": head["cursor"], "editId": head["headEditId"], "path": refs["cursorNode"]},
                "latest": {"position": head["latestVersion"], "editId": head["latestEditId"], "path": refs["tip"]}});
            let mut read = |value: &Value| self.wire(value);
            let opened = open_project_path(&branch, &mut read)?;
            require(opened.cursor.root == refs["current"], "selected cursor root")?;
            if opened.latest.record.as_ref().is_none_or(|record| record.node().checkpoint_position == 0) {
                base["checkpoint"] = head["checkpoint"].clone();
            }
            let mut typed = |reference: &RecordRef| self.read(reference);
            let mut workflow = |hash: &Hash| lookup_pin_workflow(self.tx, self.scope, &self.pin.pin_id, hash, self.now);
            let mut parts = read_project_named_parts;
            let mut metadata = ProjectRecordMetadataReader::new(&dimensions(target), &mut typed, &mut workflow, &mut parts)?;
            let initial = metadata.read_base(&base, base_metadata)?.point;
            let mut retained = history::verify(self.head, &base, opened, initial, &mut metadata, target, &mut read)?;
            attachments::verify(self, &mut retained, target, previous, &mut read)
        }
    }

    impl NativeShrinkValidator for ShrinkValidator {
        fn verify_shrink(&self, tx: &Transaction<'_>, scope: &Scope, check: NativeResizeCheck<'_>) -> Result<()> {
            let pin = pin_snapshot(tx, scope, check.pin_id, check.now)?;
            let head: Value = serde_json::from_str(&pin.head).map_err(|_| invalid("invalid pin head"))?;
            require(&head == check.prior && head["id"].as_str() == Some(check.project_id), "prior pin or project changed")?;
            check_current_pin(tx, scope, &pin, check.now)?;
            validate_head(&head)?;
            require(!check.op_id.is_empty() && head["summary"]["archived"].as_bool() != Some(true)
                && head["summary"]["workflowMode"] != "strict_replication", "invalid operation or protected project")?;
            let previous = axes(&head["summary"]["size"], ["width", "height", "length"])?;
            require(check.target.iter().all(|axis| (1..=MAX_GENERATION as i64).contains(axis))
                && !fits(previous, check.target), "target is not a shrink")?;
            // NativeEdit already matches the exact digest to the authenticated grant and
            // checks eligibility, live workflow, the write lock, and the manual target.
            let pinned = Pinned { tx, scope, pin, head: &head, now: check.now };
            pinned.check(check.target, previous)
        }
    }
}
