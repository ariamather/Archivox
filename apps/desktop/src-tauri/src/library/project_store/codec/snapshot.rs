//! Isolated v3 snapshot preflight. The planner provides native authority and
//! owns publication, stage completion and all transaction-time rechecks.

use std::cell::RefCell;
use std::fmt;

use serde::Deserialize;
use serde_json::Value;

use crate::library::project_store::canonical::{head_token, matches_project_delta, parse_canonical_json, Commit};
use crate::library::project_store::sides::attachments::{AttachmentDescriptor, AttachmentEvidence, AttachmentReaders, PreparedProjectRecordAttachments};
use crate::library::project_store::frames::RecordRef;
use crate::library::project_store::indexes::geometry::Occupancy;
use crate::library::project_store::codec::heads::{
    derive_project_record_heads, matches_derived_project_record_head, DerivedProjectRecordHeads,
    ProjectHeadAuthority, ProjectHeadRequest,
};
use crate::library::project_store::codec::path::ProjectPathPoint;
use crate::library::project_store::frames::{Expected, Seal};
use crate::library::MAX_GENERATION;

pub(in crate::library) use history::SnapshotRecipes;
pub(in crate::library) use scope::{SnapshotInventory, SnapshotMembership, SnapshotRecordUse};

type Result<T> = std::result::Result<T, String>;

/// All fields are compared by value. Obtain source bindings independently of
/// the control, from a validated import or an authenticated draft capture.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(in crate::library) struct SnapshotBinding<'a> {
    pub(in crate::library) project_id: &'a str,
    pub(in crate::library) op_id: &'a str,
    pub(in crate::library) expected: Option<Expected>,
    pub(in crate::library) snapshot: RecordRef,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(in crate::library) struct SnapshotCounters {
    pub(in crate::library) revision: u64,
    pub(in crate::library) block_revision: u64,
}

pub(in crate::library) struct SnapshotSourceAuthority<'a> {
    pub(in crate::library) binding: SnapshotBinding<'a>,
    pub(in crate::library) counters: SnapshotCounters,
}

pub(in crate::library) type SnapshotDisplayTitle<'a> =
    dyn FnMut(&SnapshotBinding<'_>, u64, &RecordRef, &str) -> Result<Option<String>> + 'a;
/// Inputs to sibling attachment preflight. A null reference is an explicit
/// absence in the staged snapshot and still requires proof.
pub(in crate::library) struct SnapshotAttachmentInput<'a, 'binding> {
    pub(in crate::library) commit: &'a Commit,
    pub(in crate::library) before: Option<&'a Value>,
    pub(in crate::library) binding: &'a SnapshotBinding<'binding>,
    pub(in crate::library) reference: Option<RecordRef>,
    pub(in crate::library) geometry: &'a Occupancy,
    pub(in crate::library) cursor: &'a ProjectPathPoint,
    pub(in crate::library) latest: &'a ProjectPathPoint,
    pub(in crate::library) recipes: &'a SnapshotRecipes,
}

impl<'a> SnapshotAttachmentInput<'a, '_> {
    pub(in crate::library) fn evidence(&self) -> AttachmentEvidence<'a> {
        AttachmentEvidence::Snapshot { snapshot: self.binding.snapshot, geometry: self.geometry,
            cursor: self.cursor, latest: self.latest }
    }
}

/// Run the sibling preflight with planner-owned recipe provenance and codecs.
/// Return the prepared proof for the same request and exact scoped readers.
pub(in crate::library) type SnapshotAttachmentProof<'a> =
    dyn FnMut(SnapshotAttachmentInput<'_, '_>, AttachmentReaders<'_, '_>) -> Result<PreparedProjectRecordAttachments> + 'a;

/// A single verified prefix, emitted in ascending order through redo. At
/// ordinal zero the path and step are absent and both byte counts are zero.
pub(in crate::library) struct SnapshotPrefix<'a> {
    pub(in crate::library) base_id: &'a str,
    pub(in crate::library) base: RecordRef,
    pub(in crate::library) position: u64,
    pub(in crate::library) point: &'a ProjectPathPoint,
    pub(in crate::library) path: Option<RecordRef>,
    pub(in crate::library) step: Option<RecordRef>,
    /// Exact S1 entry marker, when present.
    pub(in crate::library) marker: Option<&'a str>,
    pub(in crate::library) charge: u64,
    pub(in crate::library) history_bytes: u64,
}

/// Write immediately to bounded, provisional storage for this snapshot.
/// Discard the entire prefix index if any subsequent preflight or CAS fails.
pub(in crate::library) type SnapshotPrefixWrite<'a> =
    dyn FnMut(&SnapshotBinding<'_>, SnapshotPrefix<'_>) -> Result<()> + 'a;

pub(in crate::library) struct SnapshotChecks<'a> {
    pub(in crate::library) display_title_before: Option<&'a mut SnapshotDisplayTitle<'a>>,
    pub(in crate::library) attachments: &'a mut SnapshotAttachmentProof<'a>,
    pub(in crate::library) write_prefix: &'a mut SnapshotPrefixWrite<'a>,
}

pub(in crate::library) struct VerifiedProjectRecordSnapshot {
    /// Includes the unmodified prior path/refs and generation in the derived
    /// replace backup, with the copy metadata applied by the head verifier.
    pub(in crate::library) heads: DerivedProjectRecordHeads,
    pub(in crate::library) cursor_geometry: Occupancy,
    /// Sum of encoded charges for all retained steps, including redo.
    pub(in crate::library) history_bytes: u64,
    pub(in crate::library) recipes: SnapshotRecipes,
    pub(in crate::library) attachments: PreparedProjectRecordAttachments,
    pub(in crate::library) path: Vec<(RecordRef, u64)>,
}

impl fmt::Debug for VerifiedProjectRecordSnapshot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VerifiedProjectRecordSnapshot").field("heads", &self.heads)
            .field("cursor_geometry", &self.cursor_geometry).field("history_bytes", &self.history_bytes)
            .field("recipes", &self.recipes).field("attachments", &self.attachments.after())
            .field("path", &self.path).finish()
    }
}

impl VerifiedProjectRecordSnapshot {
    /// Ascending ordinal, full path address, independently verified node identity.
    pub(in crate::library) fn path(&self) -> impl ExactSizeIterator<Item = (u64, &RecordRef, &str)> {
        self.path.iter().zip(&self.heads.node_ids).enumerate()
            .map(|(index, ((reference, _), id))| (index as u64 + 1, reference, id.as_str()))
    }
}

pub(in crate::library) fn invalid(field: &str) -> String {
    format!("Invalid project record snapshot {field}")
}

pub(in crate::library) fn require(ok: bool, field: &str) -> Result<()> {
    ok.then_some(()).ok_or_else(|| invalid(field))
}

pub(in crate::library) fn count(value: &Value) -> Result<u64> {
    value.as_u64().filter(|n| *n <= MAX_GENERATION).ok_or_else(|| invalid("safe counter"))
}

pub(in crate::library) fn address(value: &Value) -> Result<RecordRef> {
    let reference = RecordRef::deserialize(value).map_err(|_| invalid("record address"))?;
    reference.validate()?;
    Ok(reference)
}

pub(in crate::library) fn typed(value: &Value, kind: u16) -> Result<RecordRef> {
    let reference = address(value)?;
    require(reference.record_type == kind && reference.raw_bytes != 0, "record role or length")?;
    Ok(reference)
}

pub(in crate::library) fn optional(value: &Value, kind: u16) -> Result<Option<RecordRef>> {
    if value.is_null() { Ok(None) } else { typed(value, kind).map(Some) }
}

struct SnapshotIntent {
    descriptor: Value,
    base_metadata: RecordRef,
    tip: Option<RecordRef>,
    cursor_node: Option<RecordRef>,
    checkpoint: Option<RecordRef>,
    attachments: Option<RecordRef>,
    cursor: u64,
    latest: u64,
    counters: SnapshotCounters,
}

impl SnapshotIntent {
    fn decode(raw: &[u8]) -> Result<Self> {
        let descriptor = parse_canonical_json(raw)?;
        let keys = ["formatVersion", "kind", "baseId", "lineage", "summary", "cursor", "latestVersion",
            "revision", "blockRevision", "base", "tip", "cursorNode", "checkpoint", "baseMetadata", "attachments"];
        require(descriptor.as_object().is_some_and(|object| {
            object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key))
        }) && descriptor["kind"] == "snapshot" && descriptor["formatVersion"].as_u64() == Some(3), "intent role")?;
        // The path and head codecs check history IDs, lineage and summary fields
        // on this descriptor. The metadata/geometry codecs check size before path.
        let cursor = count(&descriptor["cursor"])?;
        let latest = count(&descriptor["latestVersion"])?;
        let revision = count(&descriptor["revision"])?;
        let block_revision = count(&descriptor["blockRevision"])?;
        require(cursor <= latest && revision >= latest + u64::from(cursor < latest)
            && block_revision <= revision, "intent counters")?;
        let tip = optional(&descriptor["tip"], 10)?;
        let cursor_node = optional(&descriptor["cursorNode"], 10)?;
        require((latest == 0) == tip.is_none() && (cursor == 0) == cursor_node.is_none()
            && (cursor == latest) == (tip.map(|r| r.hash) == cursor_node.map(|r| r.hash))
            && (cursor != latest || tip == cursor_node), "intent cursor references")?;
        typed(&descriptor["base"], 2)?;
        let base_metadata = typed(&descriptor["baseMetadata"], 10)?;
        let checkpoint = optional(&descriptor["checkpoint"], 7)?;
        let attachments = optional(&descriptor["attachments"], 10)?;
        Ok(Self { descriptor, base_metadata, tip, cursor_node, checkpoint, attachments, cursor, latest,
            counters: SnapshotCounters { revision, block_revision } })
    }
}

fn bind_source(binding: &SnapshotBinding<'_>, intent: &SnapshotIntent,
    source: Option<&SnapshotSourceAuthority<'_>>) -> Result<SnapshotCounters> {
    if let Some(source) = source {
        require(source.binding == *binding, "source binding")?;
        require(source.counters == intent.counters, "source revision counters")?;
        return Ok(source.counters);
    }
    require(binding.expected.is_none() && intent.latest == 0, "missing source revision authority")?;
    let zero = SnapshotCounters { revision: 0, block_revision: 0 };
    require(intent.counters == zero, "fresh create revision counters")?;
    Ok(zero)
}

/// Verify a create or replace and compare the full signed primary after head
/// derivation. Keep the stage and prior pin alive, and discard all provisional
/// observations on error. Side/result reads, inventory completion, uniqueness,
/// admission and atomic publication remain planner obligations.
pub(in crate::library) fn verify_project_record_snapshot(
    commit: &Commit,
    head_authority: &ProjectHeadAuthority,
    source: Option<&SnapshotSourceAuthority<'_>>,
    inventory: &mut dyn SnapshotInventory,
    checks: &mut SnapshotChecks<'_>,
) -> Result<VerifiedProjectRecordSnapshot> {
    let control = commit.as_value();
    let mutation = &control["mutation"];
    let replace = match mutation["kind"].as_str() {
        Some("create") => false,
        Some("replace") => true,
        _ => return Err(invalid("mutation kind")),
    };
    let expected = Option::<Expected>::deserialize(&control["expected"]).map_err(|_| invalid("expected token"))?;
    require(expected.is_some() == replace, "expected token presence")?;
    let binding = SnapshotBinding {
        project_id: control["projectId"].as_str().ok_or_else(|| invalid("project id"))?,
        op_id: control["opId"].as_str().ok_or_else(|| invalid("operation id"))?,
        expected,
        snapshot: typed(&mutation["snapshot"], 10)?,
    };
    let seal = Seal::deserialize(&control["seal"]).map_err(|_| invalid("seal"))?;
    inventory.check_sealed(&binding, &seal)?;
    let before = inventory.prior_head(&binding)?;
    require(before.is_some() == replace, "prior head presence")?;
    if let Some(before) = &before {
        require(before["id"].as_str() == Some(binding.project_id)
            && head_token(before)? == control["expected"], "prior head binding")?;
    }
    let raw = scope::read_delta(inventory, &seal.delta)?;
    require(matches_project_delta(commit, &raw)?, "staged delta binding")?;
    let raw = scope::read_control(inventory, &binding.snapshot)?;
    let intent = SnapshotIntent::decode(&raw)?;
    drop(raw);
    let counters = bind_source(&binding, &intent, source)?;

    let detached = inventory.detached_source();
    require(!detached || (!replace && source.is_some()), "detached snapshot source authority")?;
    let records = scope::Reachable { inventory: RefCell::new(inventory), has_prior: replace || detached };
    let path = history::decode_snapshot(&intent, &binding, source.is_some(), detached, &records, checks)?;
    let (cursor, latest) = path.points();
    let attachments = (checks.attachments)(SnapshotAttachmentInput {
        commit, before: before.as_ref(), binding: &binding, reference: intent.attachments,
        geometry: &path.cursor_geometry, cursor, latest, recipes: &path.recipes,
    }, AttachmentReaders {
        staged: &mut |v| records.read_staged_wire(v),
        prior: &mut |v| records.read_prior_wire(v),
        reachable: &mut |v| records.read_wire(v),
    })?;
    let verified_attachment = attachments.after().map(AttachmentDescriptor::reference);
    let prior_attachment = before.as_ref().map(|head| optional(&head["refs"]["attachments"], 10)).transpose()?.flatten();
    require(verified_attachment == intent.attachments
        && attachments.before().map(AttachmentDescriptor::reference) == prior_attachment, "attachment proof addresses")?;
    let attachment_wire = serde_json::json!(verified_attachment);
    let facts = path.head_facts(&intent, counters, &attachment_wire, replace);
    let heads = derive_project_record_heads(&ProjectHeadRequest::from_commit(commit), before.as_ref(), head_authority, facts)?;
    require(matches_derived_project_record_head(&heads, commit)?, "signed primary mismatch")?;
    Ok(VerifiedProjectRecordSnapshot { heads, cursor_geometry: path.cursor_geometry,
        history_bytes: path.history_bytes, recipes: path.recipes, attachments, path: path.path })
}

mod history {
    use std::collections::{HashMap, HashSet};

    use serde_json::{json, Value};

    use crate::library::project_store::canonical::parse_canonical_json;
    use crate::library::project_store::frames::{Hash, RecordRef};
    use crate::library::project_store::indexes::geometry::{
        read_occupancy, verify_project_record_geometry, ProjectRecordGeometry,
        Occupancy, ProjectRecordGeometryInput,
    };
    use crate::library::project_store::codec::heads::{
        ProjectHeadBase, ProjectHeadEffectiveRefs, ProjectHeadFacts, ProjectHeadRetainedCheckpoint,
        ProjectHeadSnapshot,
    };
    use crate::library::project_store::codec::history::{read_retained_history_step, HistoryStep};
    use crate::library::project_store::codec::metadata::{ProjectMetadataPoint, ProjectRecordMetadataReader};
    use crate::library::project_store::frames::parts::{read_project_named_parts, verify_project_named_parts};
    use crate::library::project_store::codec::path::{
        decode_project_path_node, validate_project_path_checkpoint, validate_project_path_step,
        ProjectPathPoint, ProjectPathRecord,
    };
    use super::scope::Reachable;
    use super::{invalid, optional, require, typed, Result, SnapshotBinding, SnapshotChecks, SnapshotCounters,
        SnapshotIntent, SnapshotPrefix, MAX_GENERATION};

    // Matches the TS history working-set allowance. Reserve path refs, identity
    // storage (including deduplication and head output) and marker indexes separately
    // from the record decoders' per-step worksets.
    const INDEX_WORKING_BYTES: usize = 256 * 1024 * 1024;
    const REF_BYTES: usize = 160;

    struct Scratch(usize);

    impl Scratch {
        fn reserve(&mut self, bytes: usize) -> Result<()> {
            self.0 = self.0.checked_sub(bytes).ok_or_else(|| invalid("path index working set"))?;
            Ok(())
        }
    }

    #[derive(Debug, Default)]
    pub(in crate::library) struct SnapshotRecipes {
        first: HashMap<String, u64>,
        current: Option<(String, u64)>,
    }

    impl SnapshotRecipes {
        /// First occurrence in the retained history, including redo.
        pub(in crate::library) fn full_position(&self, marker: &str) -> Option<u64> {
            self.first.get(marker).copied()
        }

        /// Last recipe marker at or before the selected cursor.
        pub(in crate::library) fn current(&self) -> Option<(&str, u64)> {
            self.current.as_ref().map(|(marker, position)| (marker.as_str(), *position))
        }

        fn record(&mut self, marker: &str, position: u64, cursor: u64, scratch: &mut Scratch) -> Result<()> {
            if !self.first.contains_key(marker) {
                scratch.reserve(96 + 2 * marker.len())?;
                self.first.insert(marker.to_owned(), position);
            }
            if position <= cursor {
                self.current = Some((marker.to_owned(), position));
            }
            Ok(())
        }
    }

    struct IndexedPath {
        refs: Vec<(RecordRef, u64)>,
        latest_checkpoint: u64,
    }

    fn path_record(records: &Reachable<'_>, reference: &RecordRef) -> Result<ProjectPathRecord> {
        decode_project_path_node(&json!(reference), &records.read(reference)?)
    }

    fn index_path(intent: &SnapshotIntent, records: &Reachable<'_>, scratch: &mut Scratch) -> Result<IndexedPath> {
        let bytes = usize::try_from(intent.latest).ok().and_then(|n| n.checked_mul(REF_BYTES))
            .ok_or_else(|| invalid("path index working set"))?;
        scratch.reserve(bytes)?;
        let mut refs = Vec::new();
        refs.try_reserve_exact(usize::try_from(intent.latest).map_err(|_| invalid("path index allocation"))?)
            .map_err(|_| invalid("path index allocation"))?;
        let mut latest_checkpoint = 0;
        let mut reference = intent.tip;
        for position in (1..=intent.latest).rev() {
            let at = reference.ok_or_else(|| invalid("missing predecessor"))?;
            let record = path_record(records, &at)?;
            let node = record.node();
            require(node.position == position && intent.descriptor["baseId"].as_str() == Some(node.base_id.as_str()),
                "path position or base identity")?;
            if position == intent.latest {
                latest_checkpoint = node.checkpoint_position;
            }
            if position == intent.cursor {
                require(Some(at) == intent.cursor_node, "selected cursor reference")?;
            }
            refs.push((at, 0));
            reference = node.previous.as_ref().map(|value| typed(value, 10)).transpose()?;
        }
        require(reference.is_none(), "extra predecessor")?;
        refs.reverse();
        Ok(IndexedPath { refs, latest_checkpoint })
    }

    fn check_jumps(record: &ProjectPathRecord, path: &[(RecordRef, u64)]) -> Result<()> {
        let node = record.node();
        for (index, reference) in node.jumps.iter().enumerate() {
            // Path decoding has already checked which levels may occur.
            let ancestor = node.position - (2u64 << index);
            require(path.get(ancestor as usize - 1).map(|edge| &edge.0) == Some(&typed(reference, 10)?), "jump ancestry")?;
        }
        Ok(())
    }

    #[derive(Clone, Copy, Eq, PartialEq)]
    struct Counts {
        pages: u64,
        blocks: u64,
        entity_bytes: u64,
    }

    impl Counts {
        fn from_base(base: &Occupancy) -> Self {
            Self { pages: base.pages(), blocks: base.live_blocks(), entity_bytes: base.entity_bytes() }
        }

        fn apply(self, geometry: &ProjectRecordGeometry<'_>) -> Result<Self> {
            let add = |before: u64, delta: i64| {
                before.checked_add_signed(delta).filter(|n| *n <= MAX_GENERATION)
                    .ok_or_else(|| invalid("geometry counter"))
            };
            Ok(Self { pages: add(self.pages, geometry.page_delta)?, blocks: add(self.blocks, geometry.live_block_delta)?,
                entity_bytes: add(self.entity_bytes, geometry.entity_bytes_delta)? })
        }
    }

    fn check_checkpoint(reader: &mut ProjectRecordMetadataReader<'_>, base: &Value, at: &ProjectPathPoint,
        reference: &Value, metadata: &ProjectMetadataPoint, counts: Counts) -> Result<()> {
        let decoded = reader.read_checkpoint(reference)?;
        let proof = reader.verify_project_record_checkpoint(metadata, &decoded, &at.root, counts.blocks, counts.pages)?;
        validate_project_path_checkpoint(base, at, &proof.path)
    }

    fn base_point(base: &Value, title: &str) -> ProjectPathPoint {
        ProjectPathPoint { token: json!({"position": 0, "editId": null, "path": null}), root: base["root"].clone(),
            title: title.to_owned(), record: None }
    }

    fn path_point(record: ProjectPathRecord) -> ProjectPathPoint {
        let node = record.node();
        ProjectPathPoint {
            token: json!({"position": node.position, "editId": node.node_id, "path": record.reference()}),
            root: node.root.clone(), title: node.title.clone(), record: Some(record),
        }
    }

    struct Selection {
        point: ProjectPathPoint,
        counts: Counts,
        parts: Value,
        workflow: Value,
    }

    fn select_edge(records: &Reachable<'_>, point: &ProjectPathPoint, metadata: &ProjectMetadataPoint,
        size: [i64; 3], counts: Counts) -> Result<Selection> {
        let parts = verify_project_named_parts(metadata.parts(), size, &mut |r| records.read(r))?.map(|proof| proof.root);
        // The metadata reader decodes canonical WFI1 closures and binds each step
        // by hash. Default workflow has no effective head address.
        let workflow = metadata.workflow().filter(|value| {
            !(value.ownership.is_empty() && value.external_order.is_empty()
                && value.metadata.as_object().is_some_and(|fields| fields.len() == 1)
                && value.metadata["guides"].as_array().is_some_and(Vec::is_empty))
        }).map(|proof| proof.records[0]);
        Ok(Selection { point: point.clone(), counts, parts: json!(parts), workflow: json!(workflow) })
    }

    pub(super) struct SnapshotPath {
        base: Value,
        base_metadata: Value,
        cursor: Selection,
        latest: ProjectPathPoint,
        anchor: ProjectPathPoint,
        node_ids: Vec<String>,
        pub(super) path: Vec<(RecordRef, u64)>,
        pub(super) cursor_geometry: Occupancy,
        pub(super) history_bytes: u64,
        pub(super) recipes: SnapshotRecipes,
    }

    impl SnapshotPath {
        pub(super) fn points(&self) -> (&ProjectPathPoint, &ProjectPathPoint) {
            (&self.cursor.point, &self.latest)
        }

        pub(super) fn head_facts<'a>(&'a self, intent: &'a SnapshotIntent, counters: SnapshotCounters, attachments: &'a Value, replace: bool)
            -> ProjectHeadFacts<'a> {
            let facts = ProjectHeadSnapshot {
                intent: &intent.descriptor,
                base: ProjectHeadBase { path: &self.base, metadata: &self.base_metadata },
                cursor: &self.cursor.point, latest: &self.latest,
                retained_checkpoint: ProjectHeadRetainedCheckpoint { target: &self.latest, anchor: &self.anchor,
                    checkpoint: intent.checkpoint.as_ref().map(|_| &intent.descriptor["checkpoint"]) },
                effective: ProjectHeadEffectiveRefs { current: &self.cursor.point.root,
                    parts: &self.cursor.parts, workflow: &self.cursor.workflow },
                attachments,
                revision: counters.revision, block_revision: counters.block_revision, node_ids: &self.node_ids,
            };
            // The head derivation checks both counters against verified retained
            // touched/retitle counts and the selected-to-tip root relation.
            if replace { ProjectHeadFacts::Replace(facts) } else { ProjectHeadFacts::Create(facts) }
        }
    }

    struct Transition<'a, 'inventory> {
        base: &'a Value,
        size: &'a Value,
        records: &'a Reachable<'inventory>,
    }

    impl Transition<'_, '_> {
        fn apply(&self, latest: &ProjectPathPoint, record: &ProjectPathRecord, step: &HistoryStep,
            counts: Counts) -> Result<Counts> {
            let node = record.node();
            let step_proof = step.path_step();
            validate_project_path_step(self.base, latest.record.as_ref(), record, &step_proof)?;
            let geometry = verify_project_record_geometry(ProjectRecordGeometryInput {
                prior_root: &latest.root, prior_size: self.size, target_size: self.size, step,
            }, &node.root, &mut |v| self.records.read_wire(v), &mut |v| self.records.read_wire(v))?;
            counts.apply(&geometry)
        }
    }

    fn display_title(checks: &mut SnapshotChecks<'_>, binding: &SnapshotBinding<'_>, step: &HistoryStep,
        reference: &RecordRef) -> Result<Option<String>> {
        if let (Some(title), Some(lookup)) = (step.metadata().entry.as_ref().and_then(|entry| entry.title.as_ref()),
            checks.display_title_before.as_deref_mut()) {
            return lookup(binding, step.version(), reference, &title.before);
        }
        Ok(None)
    }

    pub(super) fn decode_snapshot(intent: &SnapshotIntent, binding: &SnapshotBinding<'_>, has_source: bool, detached: bool,
        records: &Reachable<'_>, checks: &mut SnapshotChecks<'_>) -> Result<SnapshotPath> {
        let mut scratch = Scratch(if detached { usize::MAX } else { INDEX_WORKING_BYTES });
        let mut path = index_path(intent, records, &mut scratch)?;
        let descriptor = &intent.descriptor;
        let size = &descriptor["summary"]["size"];
        let base_metadata = parse_canonical_json(&records.read(&intent.base_metadata)?)?;
        let title = base_metadata["title"].as_str().ok_or_else(|| invalid("base title"))?;
        let mut base = json!({"baseId": descriptor["baseId"], "root": descriptor["base"], "title": title,
            "checkpoint": null});
        let mut read = |reference: &RecordRef| records.read(reference);
        let mut workflow = |hash: &Hash| records.workflow(hash);
        let mut named_parts = read_project_named_parts;
        let mut metadata = ProjectRecordMetadataReader::new(size, &mut read, &mut workflow, &mut named_parts)?;
        let mut point = metadata.read_base(&base, intent.base_metadata)?.point;
        metadata.verify_effective_refs(&point, &base_metadata["parts"], &base_metadata["workflow"])?;
        let base_geometry = read_occupancy(&base["root"], size, &mut |v| records.read_wire(v))?;
        if !has_source {
            require(base_geometry.live_blocks() == 0 && base_metadata["parts"].is_null()
                && base_metadata["workflow"].is_null(), "missing source revision authority")?;
        }
        let mut counts = Counts::from_base(&base_geometry);
        let mut latest = base_point(&base, title);
        let mut anchor = latest.clone();
        if path.latest_checkpoint == 0 && intent.checkpoint.is_some() {
            base["checkpoint"] = descriptor["checkpoint"].clone();
            check_checkpoint(&mut metadata, &base, &latest, &base["checkpoint"], &point, counts)?;
        }
        let base_id = point.id().to_owned();
        let base_ref = typed(&base["root"], 2)?;
        (checks.write_prefix)(binding, SnapshotPrefix {
            base_id: &base_id, base: base_ref, position: 0, point: &latest,
            path: None, step: None, marker: None, charge: 0, history_bytes: 0,
        })?;
        let mut cursor = (intent.cursor == 0).then(|| Selection {
            point: latest.clone(), counts, parts: base_metadata["parts"].clone(), workflow: base_metadata["workflow"].clone(),
        });
        let mut seen = HashSet::from([point.id().to_owned()]);
        let mut node_ids = Vec::new();
        let mut recipes = SnapshotRecipes::default();
        let mut history_bytes = 0u64;
        let transition = Transition { base: &base, size, records };
        for index in 0..path.refs.len() {
            let reference = path.refs[index].0;
            let record = path_record(records, &reference)?;
            let node = record.node();
            scratch.reserve(160 + 3 * node.node_id.len())?;
            require(seen.insert(node.node_id.clone()), "duplicate node identity")?;
            node_ids.push(node.node_id.clone());
            check_jumps(&record, &path.refs)?;
            let step_reference = typed(&node.step, 6)?;
            let step = read_retained_history_step(&node.step, &mut |v| records.read_wire(v))?;
            let charge = step.encoded_charge();
            path.refs[index].1 = charge;
            counts = transition.apply(&latest, &record, &step, counts)?;
            let title = if has_source { display_title(checks, binding, &step, &step_reference)? } else { None };
            point = metadata.apply(&point, &step, title.as_deref().unwrap_or_else(|| point.timeline_title()))?.point;
            require(point.timeline_title() == node.title, "timeline title")?;
            history_bytes = history_bytes.checked_add(charge).filter(|n| *n <= MAX_GENERATION)
                .ok_or_else(|| invalid("retained history bytes"))?;
            latest = path_point(record);
            let position = step.version();
            if let Some(checkpoint) = latest.record.as_ref().and_then(|r| r.node().checkpoint.as_ref()) {
                check_checkpoint(&mut metadata, &base, &latest, checkpoint, &point, counts)?;
                anchor = latest.clone();
            }
            if let Some(marker) = point.recipe_marker() {
                recipes.record(marker, position, intent.cursor, &mut scratch)?;
            }
            if position == intent.cursor {
                cursor = Some(select_edge(records, &latest, &point, base_geometry.size(), counts)?);
            }
            (checks.write_prefix)(binding, SnapshotPrefix {
                base_id: &base_id, base: base_ref, position, point: &latest, path: Some(reference),
                step: Some(step_reference), marker: point.entry().and_then(|entry| entry.marker.as_deref()),
                charge, history_bytes,
            })?;
        }
        let checkpoint = anchor.record.as_ref().and_then(|r| r.node().checkpoint.as_ref()).unwrap_or(&base["checkpoint"]);
        require(optional(checkpoint, 7)? == intent.checkpoint, "retained checkpoint reference")?;
        let cursor = cursor.ok_or_else(|| invalid("missing selected cursor"))?;
        let cursor_geometry = Occupancy {
            root: typed(&cursor.point.root, 2)?, size: base_geometry.size(), pages: cursor.counts.pages,
            live_blocks: cursor.counts.blocks, entity_bytes: cursor.counts.entity_bytes,
        };
        Ok(SnapshotPath { base, base_metadata, cursor, latest, anchor, node_ids, path: path.refs,
            cursor_geometry, history_bytes, recipes })
    }
}

mod scope {
    use std::cell::RefCell;

    use sha2::{Digest, Sha256};

    use crate::library::project_store::frames::{Hash, RecordRef};
    use crate::library::project_store::frames::Seal;
    use super::{invalid, require, Result, SnapshotBinding, Value};

    #[derive(Clone, Copy, Debug, Eq, PartialEq)]
    pub(in crate::library) enum SnapshotMembership {
        Stage,
        PriorPin,
    }

    #[derive(Clone, Copy, Debug, Eq, PartialEq)]
    pub(in crate::library) enum SnapshotRecordUse {
        /// Consumed for the operation, without adding it to the new head's graph.
        Control,
        /// Part of the verified new head's retained closure, including redo.
        Retained,
    }

    /// Backend selected for this invocation. Stage lookups use only that lease,
    /// and prior lookups use only the independently authorized immutable pin.
    pub(in crate::library) trait SnapshotInventory {
        fn detached_source(&self) -> bool { false }
        /// Check native principal/project, operation, lease identity, expiry and
        /// the full stored seal (including agreement with the actual inventory).
        fn check_sealed(&mut self, binding: &SnapshotBinding<'_>, seal: &Seal) -> Result<()>;
        /// Read the exact pinned prior row after establishing its authority.
        /// On create, establish authoritative project absence and return None.
        fn prior_head(&mut self, binding: &SnapshotBinding<'_>) -> Result<Option<Value>>;
        /// Return None only for actual absence in the live sealed inventory.
        fn stage_member(&mut self, hash: &Hash) -> Result<Option<RecordRef>>;
        fn read_stage(&mut self, reference: &RecordRef) -> Result<Vec<u8>>;
        fn read_prior(&mut self, reference: &RecordRef) -> Result<Vec<u8>>;
        /// U1 edges store hash only. Resolve a full type-10 address in the prior pin.
        fn lookup_prior_workflow(&mut self, hash: &Hash) -> Result<(RecordRef, Vec<u8>)>;
        /// Deduplicate successful reads in provisional backend indexes. Retained
        /// observations may repeat and do not authorize publication before success.
        fn observe(&mut self, reference: &RecordRef, scope: SnapshotMembership, usage: SnapshotRecordUse) -> Result<()>;
    }

    fn authenticate(reference: &RecordRef, raw: &[u8]) -> Result<()> {
        reference.validate()?;
        require(raw.len() == reference.raw_bytes as usize, "record length")?;
        let mut hash = Sha256::new();
        hash.update(b"VSREC1");
        hash.update(reference.record_type.to_le_bytes());
        hash.update(raw);
        let actual: Hash = hash.finalize().into();
        require(actual == reference.hash, "record hash")
    }

    fn read_staged(inventory: &mut dyn SnapshotInventory, reference: &RecordRef, usage: SnapshotRecordUse) -> Result<Vec<u8>> {
        reference.validate()?;
        let raw = inventory.read_stage(reference)?;
        authenticate(reference, &raw)?;
        inventory.observe(reference, SnapshotMembership::Stage, usage)?;
        Ok(raw)
    }

    fn read_pinned(inventory: &mut dyn SnapshotInventory, reference: &RecordRef, usage: SnapshotRecordUse) -> Result<Vec<u8>> {
        reference.validate()?;
        let raw = inventory.read_prior(reference)?;
        authenticate(reference, &raw)?;
        inventory.observe(reference, SnapshotMembership::PriorPin, usage)?;
        Ok(raw)
    }

    pub(super) fn read_control(inventory: &mut dyn SnapshotInventory, reference: &RecordRef) -> Result<Vec<u8>> {
        require(inventory.stage_member(&reference.hash)?.as_ref() == Some(reference), "staged intent membership")?;
        read_staged(inventory, reference, SnapshotRecordUse::Control)
    }

    pub(super) fn read_delta(inventory: &mut dyn SnapshotInventory, hash: &Hash) -> Result<Vec<u8>> {
        let reference = inventory.stage_member(hash)?.filter(|r| r.hash == *hash && r.record_type == 10 && r.raw_bytes > 0)
            .ok_or_else(|| invalid("staged delta membership or role"))?;
        read_staged(inventory, &reference, SnapshotRecordUse::Control)
    }

    pub(super) struct Reachable<'a> {
        pub(super) inventory: RefCell<&'a mut dyn SnapshotInventory>,
        pub(super) has_prior: bool,
    }

    impl Reachable<'_> {
        pub(super) fn read(&self, reference: &RecordRef) -> Result<Vec<u8>> {
            reference.validate()?;
            let mut inventory = self.inventory.borrow_mut();
            if let Some(member) = inventory.stage_member(&reference.hash)? {
                require(member == *reference, "staged reachable reference")?;
                return read_staged(&mut **inventory, reference, SnapshotRecordUse::Retained);
            }
            require(self.has_prior, "missing reachable membership")?;
            read_pinned(&mut **inventory, reference, SnapshotRecordUse::Retained)
        }

        pub(super) fn read_wire(&self, value: &Value) -> Result<Vec<u8>> {
            self.read(&super::address(value)?)
        }

        pub(super) fn read_staged_wire(&self, value: &Value) -> Result<Vec<u8>> {
            read_control(&mut **self.inventory.borrow_mut(), &super::address(value)?)
        }

        pub(super) fn read_prior_wire(&self, value: &Value) -> Result<Vec<u8>> {
            require(self.has_prior, "missing attachment prior membership")?;
            read_pinned(&mut **self.inventory.borrow_mut(), &super::address(value)?, SnapshotRecordUse::Control)
        }

        pub(super) fn workflow(&self, hash: &Hash) -> Result<(RecordRef, Vec<u8>)> {
            let mut inventory = self.inventory.borrow_mut();
            if let Some(member) = inventory.stage_member(hash)? {
                require(member.hash == *hash && member.record_type == 10 && member.raw_bytes > 0, "staged workflow role")?;
                let raw = read_staged(&mut **inventory, &member, SnapshotRecordUse::Retained)?;
                return Ok((member, raw));
            }
            require(self.has_prior, "missing workflow membership")?;
            let (reference, raw) = inventory.lookup_prior_workflow(hash)?;
            require(reference.hash == *hash && reference.record_type == 10 && reference.raw_bytes > 0, "pinned workflow role")?;
            authenticate(&reference, &raw)?;
            inventory.observe(&reference, SnapshotMembership::PriorPin, SnapshotRecordUse::Retained)?;
            Ok((reference, raw))
        }
    }
}
