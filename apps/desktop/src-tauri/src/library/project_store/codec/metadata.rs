//! Effective S1 metadata over verified local v3 records.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::library::project_store::canonical::{parse_canonical_json, validate_head};
use crate::library::project_store::frames::{hash_hex, Hash, RecordRef};
use crate::library::project_store::codec::history::{
    read_history_checkpoint, read_retained_history_step, HistoryCheckpoint, HistoryEntry,
    HistoryGuideParent, HistoryPart, HistoryStep,
};
use crate::library::project_store::codec::path::{
    move_project_path, open_project_path, read_project_path_previous, validate_project_path_checkpoint,
    validate_project_path_step, ProjectPathCheckpoint, ProjectPathPoint, ProjectPathRecord,
};
use crate::library::project_store::sides::workflow::{read_workflow, WorkflowEvidence};

use state::{apply_guides, apply_parts, check_state_size, clone_entry, initial_parts, workflow_guides};

type Result<T> = std::result::Result<T, String>;
const SIDE: u16 = 10;
const MAX_SAFE: i64 = (1 << 53) - 1;
const MAX_REPLAY_STEPS: usize = 127;

pub(in crate::library) type MetadataRecordRead<'a> = dyn FnMut(&RecordRef) -> Result<Vec<u8>> + 'a;
pub(in crate::library) type MetadataWorkflowLookup<'a> = dyn FnMut(&Hash) -> Result<(RecordRef, Vec<u8>)> + 'a;
/// Read the canonical named-parts role through the supplied scoped reader, including its root.
/// The sibling codec owns shard roles, order, logical lengths/digests, and S1 part normalization.
pub(in crate::library) type MetadataPartsRead<'a> =
    dyn FnMut(&RecordRef, [i64; 3], &mut MetadataRecordRead<'_>) -> Result<Vec<HistoryPart>> + 'a;

#[derive(Debug)]
pub(in crate::library) struct MetadataBase {
    reference: RecordRef,
    descriptor: Value,
    origin: [i64; 3],
    parts: Option<RecordRef>,
    workflow: Option<RecordRef>,
}

impl MetadataBase {
    pub(in crate::library) fn reference(&self) -> RecordRef { self.reference }
    pub(in crate::library) fn descriptor(&self) -> &Value { &self.descriptor }
    pub(in crate::library) fn origin(&self) -> [i64; 3] { self.origin }
    pub(in crate::library) fn parts(&self) -> Option<RecordRef> { self.parts }
    pub(in crate::library) fn workflow(&self) -> Option<RecordRef> { self.workflow }
    fn title(&self) -> &str { self.descriptor["title"].as_str().expect("decoded base title") }
}

#[derive(Debug)]
pub(in crate::library) struct ProjectMetadataPoint {
    id: String,
    version: u64,
    base_id: String,
    base_title: Rc<str>,
    origin: [i64; 3],
    size: [i64; 3],
    title: Option<String>,
    entry: Option<HistoryEntry>,
    parts: Rc<Vec<Rc<HistoryPart>>>,
    part_bytes: u64,
    guide_parents: Rc<Vec<HistoryGuideParent>>,
    workflow: Option<Rc<WorkflowEvidence>>,
}

impl ProjectMetadataPoint {
    pub(in crate::library) fn id(&self) -> &str { &self.id }
    pub(in crate::library) fn version(&self) -> u64 { self.version }
    pub(in crate::library) fn timeline_title(&self) -> &str { self.title.as_deref().unwrap_or(&self.base_title) }
    pub(in crate::library) fn internal_title(&self) -> Option<&str> { self.title.as_deref() }
    pub(in crate::library) fn entry(&self) -> Option<&HistoryEntry> { self.entry.as_ref() }
    pub(in crate::library) fn parts(&self) -> impl ExactSizeIterator<Item = &HistoryPart> { self.parts.iter().map(Rc::as_ref) }
    pub(in crate::library) fn guide_parents(&self) -> &[HistoryGuideParent] { &self.guide_parents }
    pub(in crate::library) fn workflow(&self) -> Option<&WorkflowEvidence> { self.workflow.as_deref() }
    pub(in crate::library) fn recipe_marker(&self) -> Option<&str> {
        self.entry.as_ref()?.marker.as_deref().filter(|marker| {
            marker.strip_prefix("program-").is_some_and(|hash| hash.len() == 64 &&
                hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
        })
    }
}

#[derive(Debug)]
pub(in crate::library) struct MetadataClosure {
    pub(in crate::library) root: RecordRef,
    /// Full typed refs, root first. Membership was checked in this reader's scope.
    pub(in crate::library) records: Vec<RecordRef>,
}

#[derive(Debug)]
pub(in crate::library) struct EffectiveMetadataRefs {
    pub(in crate::library) parts: Option<MetadataClosure>,
    pub(in crate::library) workflow: Option<MetadataClosure>,
}

#[derive(Debug)]
pub(in crate::library) struct VerifiedBaseMetadata {
    pub(in crate::library) base: MetadataBase,
    pub(in crate::library) point: ProjectMetadataPoint,
    pub(in crate::library) parts: Option<MetadataClosure>,
    pub(in crate::library) checkpoint: Option<MetadataCheckpointLink>,
}

#[derive(Debug)]
pub(in crate::library) struct AppliedMetadataStep {
    pub(in crate::library) point: ProjectMetadataPoint,
    /// The two U1 closures authenticated for this typed step, including an encoded empty index.
    pub(in crate::library) workflow_delta: Option<(MetadataClosure, MetadataClosure)>,
}

#[derive(Debug)]
pub(in crate::library) struct VerifiedMetadataCheckpoint {
    pub(in crate::library) path: ProjectPathCheckpoint,
    pub(in crate::library) workflow: MetadataClosure,
}

/// The checkpoint's metadata and path binding. A fresh checkpoint also needs geometry
/// verification before it can supply a `VerifiedMetadataCheckpoint` for head derivation.
#[derive(Debug)]
pub(in crate::library) struct MetadataCheckpointLink {
    pub(in crate::library) reference: RecordRef,
    pub(in crate::library) workflow: MetadataClosure,
}

#[derive(Debug)]
pub(in crate::library) struct ProjectMetadataReplay {
    pub(in crate::library) head: Value,
    pub(in crate::library) branch: Value,
    pub(in crate::library) base: MetadataBase,
    pub(in crate::library) target: ProjectPathPoint,
    pub(in crate::library) anchor: ProjectPathPoint,
    pub(in crate::library) checkpoint: Option<MetadataCheckpointLink>,
    pub(in crate::library) base_parts: Option<MetadataClosure>,
    pub(in crate::library) point: ProjectMetadataPoint,
    /// Present at the live pinned cursor. Other target refs must be verified after materialization.
    pub(in crate::library) effective: Option<EffectiveMetadataRefs>,
}

/// A reader belongs to one immutable, backend-selected pin or a sealed preflight inventory.
/// Each callback checks actual membership before looking up record bytes. Construct another
/// reader when the set of authorized records changes, including between prior and reachable.
pub(in crate::library) struct ProjectRecordMetadataReader<'a> {
    size: [i64; 3],
    read: &'a mut MetadataRecordRead<'a>,
    lookup_workflow: &'a mut MetadataWorkflowLookup<'a>,
    read_parts: &'a mut MetadataPartsRead<'a>,
    workflows: [Option<Rc<WorkflowEvidence>>; 2],
}

fn invalid(field: &str) -> String { format!("Invalid project record metadata {field}") }

fn require(ok: bool, field: &str) -> Result<()> {
    ok.then_some(()).ok_or_else(|| invalid(field))
}

fn js_space(ch: char) -> bool {
    matches!(ch, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn valid_title(title: &str) -> bool {
    !title.contains('\0') && !title.trim_matches(js_space).is_empty() && title.encode_utf16().take(1025).count() <= 1024
}

fn history_id(id: &str) -> bool {
    if id.contains('\0') || id.trim_matches(js_space).is_empty() {
        return false;
    }
    id.encode_utf16().take(513).count() <= 512 || id.rsplit_once(':').is_some_and(|(prefix, suffix)| {
        !prefix.trim_matches(js_space).is_empty() && prefix.encode_utf16().take(513).count() <= 512 &&
            suffix.parse::<u64>().is_ok_and(|n| n <= MAX_SAFE as u64 && n.to_string() == suffix)
    })
}

fn fields(value: &Value, keys: &[&str]) -> bool {
    value.as_object().is_some_and(|object| object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key)))
}

fn read_size(value: &Value) -> Result<[i64; 3]> {
    let keys = ["width", "height", "length"];
    require(fields(value, &keys), "project size fields")?;
    let mut size = [0; 3];
    for (axis, key) in keys.into_iter().enumerate() {
        size[axis] = value[key].as_i64().filter(|n| (1..=MAX_SAFE).contains(n)).ok_or_else(|| invalid("project size"))?;
    }
    Ok(size)
}

fn check_extent(size: [i64; 3], origin: [i64; 3]) -> Result<()> {
    require((0..3).all(|axis| (origin[axis] + size[axis] - 1).unsigned_abs() <= MAX_SAFE as u64), "geometric extent")
}

fn typed_ref(value: &Value, kind: u16) -> Result<RecordRef> {
    let reference: RecordRef = serde_json::from_value(value.clone()).map_err(|_| invalid("typed address"))?;
    require(reference.record_type == kind && reference.raw_bytes != 0, "typed address role or length")?;
    reference.validate()?;
    Ok(reference)
}

fn optional_ref(value: &Value, kind: u16) -> Result<Option<RecordRef>> {
    if value.is_null() { Ok(None) } else { typed_ref(value, kind).map(Some) }
}

fn read_address(read: &mut MetadataRecordRead<'_>, reference: &RecordRef) -> Result<Vec<u8>> {
    reference.validate()?;
    let bytes = read(reference)?;
    require(bytes.len() == reference.raw_bytes as usize, "record length")?;
    let mut digest = Sha256::new();
    digest.update(b"VSREC1");
    digest.update(reference.record_type.to_le_bytes());
    digest.update(&bytes);
    let actual: Hash = digest.finalize().into();
    require(actual == reference.hash, "record hash")?;
    Ok(bytes)
}

fn read_wire(read: &mut MetadataRecordRead<'_>, value: &Value) -> Result<Vec<u8>> {
    // The path and history readers revalidate payload bytes before decoding them.
    let reference: RecordRef = serde_json::from_value(value.clone()).map_err(|_| invalid("record address"))?;
    reference.validate()?;
    read(&reference)
}

fn workflow_closure(workflow: &WorkflowEvidence) -> MetadataClosure {
    MetadataClosure { root: workflow.records[0], records: workflow.records.clone() }
}

fn default_workflow(workflow: Option<&WorkflowEvidence>) -> bool {
    workflow.is_none_or(|value| value.ownership.is_empty() && value.external_order.is_empty() &&
        value.metadata.as_object().is_some_and(|fields| fields.len() == 1) &&
        value.metadata["guides"].as_array().is_some_and(Vec::is_empty))
}

fn same_workflow(left: Option<&WorkflowEvidence>, right: Option<&WorkflowEvidence>) -> bool {
    match (left, right) {
        (Some(left), Some(right)) => std::ptr::eq(left, right) ||
            (left.metadata == right.metadata && left.external_order == right.external_order &&
                left.ownership.len() == right.ownership.len() && left.ownership.iter().zip(&right.ownership)
                    .all(|(left, right)| left.part == right.part)),
        _ => default_workflow(left) && default_workflow(right),
    }
}

fn checkpoint_path(decoded: &HistoryCheckpoint) -> ProjectPathCheckpoint {
    ProjectPathCheckpoint { reference: decoded.reference().clone(), version: decoded.version(),
        id: decoded.metadata().id.clone(), page_directory: decoded.page_directory().clone(),
        title: decoded.metadata().title.clone() }
}

impl<'a> ProjectRecordMetadataReader<'a> {
    pub(in crate::library) fn new(size: &Value, read: &'a mut MetadataRecordRead<'a>,
        lookup_workflow: &'a mut MetadataWorkflowLookup<'a>, read_parts: &'a mut MetadataPartsRead<'a>) -> Result<Self> {
        Ok(Self { size: read_size(size)?, read, lookup_workflow, read_parts, workflows: [None, None] })
    }

    fn load_workflow(&mut self, hash: &Hash, expected: Option<RecordRef>) -> Result<Rc<WorkflowEvidence>> {
        let index = self.workflows.iter().position(|entry| entry.as_ref().is_some_and(|e| e.records[0].hash == *hash));
        let evidence = if let Some(index) = index {
            self.workflows[index].take().expect("cached workflow")
        } else {
            let index_hash = hash_hex::encode(hash);
            let lookup = &mut *self.lookup_workflow;
            let evidence = read_workflow(&index_hash, &mut |key| {
                // read_workflow validates every hash before asking for bytes.
                let hash = hash_hex::deserialize(Value::String(key.to_owned())).map_err(|_| invalid("workflow hash"))?;
                let (reference, raw) = lookup(&hash)?;
                require(key != index_hash.as_str() || expected.is_none_or(|root| root == reference), "workflow index address")?;
                Ok((json!(reference), raw))
            })?;
            state::check_workflow_size(&evidence, self.size)?;
            Rc::new(evidence)
        };
        require(expected.is_none_or(|reference| reference == evidence.records[0]), "workflow index address")?;
        if self.workflows[0].is_some() {
            self.workflows[1] = self.workflows[0].take();
        }
        self.workflows[0] = Some(evidence.clone());
        Ok(evidence)
    }

    fn load_parts(&mut self, reference: RecordRef) -> Result<(Vec<HistoryPart>, MetadataClosure)> {
        let mut seen = HashSet::from([reference.hash]);
        let mut root_read = false;
        let mut records = vec![reference];
        let read = &mut *self.read;
        let parts = (self.read_parts)(&reference, self.size, &mut |address| {
            let raw = read_address(read, address)?;
            root_read |= *address == reference;
            if seen.insert(address.hash) {
                records.push(*address);
            }
            Ok(raw)
        })?;
        require(root_read, "named-parts root membership")?;
        Ok((parts, MetadataClosure { root: reference, records }))
    }

    fn decode_base(&mut self, reference: RecordRef) -> Result<MetadataBase> {
        require(reference.record_type == SIDE && reference.raw_bytes > 0, "base metadata address")?;
        let raw = read_address(self.read, &reference)?;
        let descriptor = parse_canonical_json(&raw)?;
        require(fields(&descriptor, &["formatVersion", "kind", "title", "origin", "parts", "workflow"])
            && descriptor["formatVersion"].as_u64() == Some(3) && descriptor["kind"] == "baseMetadata"
            && descriptor["title"].as_str().is_some_and(valid_title), "base descriptor")?;
        let origin = descriptor["origin"].as_array().filter(|a| a.len() == 3).ok_or_else(|| invalid("geometric origin"))?;
        let mut axes = [0; 3];
        for (axis, coord) in origin.iter().enumerate() {
            axes[axis] = coord.as_i64().filter(|n| n.unsigned_abs() <= MAX_SAFE as u64).ok_or_else(|| invalid("geometric origin"))?;
        }
        check_extent(self.size, axes)?;
        let parts = optional_ref(&descriptor["parts"], SIDE)?;
        let workflow = optional_ref(&descriptor["workflow"], SIDE)?;
        Ok(MetadataBase { reference, descriptor, origin: axes, parts, workflow })
    }

    /// `base_path` and `reference` come from the same authenticated head or independently
    /// verified import source. A base descriptor has no encoded base ID or directory.
    pub(in crate::library) fn read_base(&mut self, base_path: &Value, reference: RecordRef) -> Result<VerifiedBaseMetadata> {
        let base = self.decode_base(reference)?;
        let token = json!({"position": 0, "editId": null, "path": null});
        let branch = json!({"base": base_path, "cursor": token, "latest": token});
        let opened = open_project_path(&branch, &mut |value| read_wire(self.read, value))?;
        self.base_point(base, base_path, &opened.cursor)
    }

    fn base_point(&mut self, base: MetadataBase, path: &Value, at: &ProjectPathPoint) -> Result<VerifiedBaseMetadata> {
        require(base.title() == at.title, "base path title binding")?;
        let (parts, closure) = match base.parts {
            Some(address) => { let (parts, refs) = self.load_parts(address)?; (parts, Some(refs)) }
            None => (Vec::new(), None),
        };
        let (parts, part_bytes) = initial_parts(parts, self.size)?;
        let workflow = base.workflow.map(|r| self.load_workflow(&r.hash, Some(r))).transpose()?;
        let guide_parents = workflow_guides(workflow.as_deref())?;
        check_state_size(part_bytes, guide_parents.len())?;
        let base_id = path["baseId"].as_str().ok_or_else(|| invalid("base identity"))?;
        let point = ProjectMetadataPoint { id: base_id.to_owned(), version: 0, base_id: base_id.to_owned(),
            base_title: Rc::from(base.title()), origin: base.origin, size: self.size, title: None, entry: None,
            parts, part_bytes, guide_parents: Rc::new(guide_parents), workflow };
        let checkpoint = if path["checkpoint"].is_null() { None } else {
            let decoded = self.read_checkpoint(&path["checkpoint"])?;
            let bind = checkpoint_path(&decoded);
            validate_project_path_checkpoint(path, at, &bind)?;
            let workflow = self.compare_checkpoint(&point, &decoded)?;
            Some(MetadataCheckpointLink { reference: typed_ref(decoded.reference(), 7)?, workflow })
        };
        Ok(VerifiedBaseMetadata { base, point, parts: closure, checkpoint })
    }

    pub(in crate::library) fn read_checkpoint(&mut self, reference: &Value) -> Result<HistoryCheckpoint> {
        read_history_checkpoint(reference, &mut |value| read_wire(self.read, value))
    }

    /// Fresh transitions take the independently pinned display title, and imports use their
    /// independently established title at each predecessor. Bind charge and path separately.
    pub(in crate::library) fn apply(&mut self, before: &ProjectMetadataPoint, step: &HistoryStep,
        display_title: &str) -> Result<AppliedMetadataStep> {
        require(valid_title(display_title), "prior display title")?;
        self.apply_step(before, step, Some(display_title))
    }

    fn apply_step(&mut self, before: &ProjectMetadataPoint, step: &HistoryStep,
        display_title: Option<&str>) -> Result<AppliedMetadataStep> {
        let signed = step.metadata();
        require(history_id(&signed.id) && signed.id != before.id && signed.id != before.base_id && signed.parent_id == before.id &&
            step.version() == before.version + 1, "step identity, parent or version")?;
        require((0..3).all(|axis| self.size[axis] >= before.size[axis]), "step shrinks project size")?;
        check_extent(self.size, before.origin)?;
        require(signed.previous_entry == before.entry, "previous entry mismatch")?;
        let retitle = signed.entry.as_ref().and_then(|entry| entry.title.as_ref());
        if let Some(retitle) = retitle {
            require(valid_title(&retitle.after) && display_title.is_none_or(|title| title == retitle.before.as_str()), "entry title delta")?;
        }
        let mut title = before.title.clone();
        if let Some(change) = &signed.title {
            require(change.before == title && retitle.is_some_and(|entry| entry.after == change.after), "internal title delta")?;
            title = Some(change.after.clone());
        } else {
            require(retitle.is_none(), "missing internal title delta")?;
        }
        let (workflow, workflow_delta) = if let Some(delta) = &signed.workflow {
            let prior = self.load_workflow(&delta.before, None)?;
            require(same_workflow(before.workflow(), Some(&prior)), "workflow before mismatch")?;
            let after = self.load_workflow(&delta.after, None)?;
            require(!same_workflow(Some(&prior), Some(&after)), "empty workflow delta")?;
            let closure = (workflow_closure(&prior), workflow_closure(&after));
            (Some(after), Some(closure))
        } else {
            (before.workflow.clone(), None)
        };
        let guide_parents = apply_guides(before, signed, workflow.as_deref())?;
        let (parts, part_bytes) = apply_parts(before, &signed.parts, self.size, guide_parents.len())?;
        let point = ProjectMetadataPoint { id: signed.id.clone(), version: step.version(), base_id: before.base_id.clone(),
            base_title: before.base_title.clone(), origin: before.origin, size: self.size, title,
            entry: signed.entry.as_ref().map(clone_entry), parts, part_bytes, guide_parents, workflow };
        Ok(AppliedMetadataStep { point, workflow_delta })
    }

    fn compare_checkpoint(&mut self, expected: &ProjectMetadataPoint, decoded: &HistoryCheckpoint) -> Result<MetadataClosure> {
        let actual = decoded.metadata();
        require(self.size == expected.size && decoded.version() == expected.version && actual.id == expected.id &&
            actual.title == expected.title && actual.entry == expected.entry && actual.guide_parents == *expected.guide_parents &&
            expected.parts().eq(actual.parts.iter()), "checkpoint metadata mismatch")?;
        let workflow = self.load_workflow(&actual.workflow, None)?;
        require(same_workflow(expected.workflow(), Some(&workflow)), "checkpoint workflow mismatch")?;
        Ok(workflow_closure(&workflow))
    }

    /// Compare an independently applied point to a fresh type-7 record. `directory`, `blocks`
    /// and `pages` come from the geometry verifier, including pinned counts plus verified deltas.
    pub(in crate::library) fn verify_project_record_checkpoint(&mut self, expected: &ProjectMetadataPoint,
        decoded: &HistoryCheckpoint, directory: &Value, blocks: u64, pages: u64) -> Result<VerifiedMetadataCheckpoint> {
        let path = decoded.bind_verified_root(directory, blocks, pages)?;
        let workflow = self.compare_checkpoint(expected, decoded)?;
        Ok(VerifiedMetadataCheckpoint { path, workflow })
    }

    /// Resolve and compare complete canonical evidence independently from the proposed addresses.
    pub(in crate::library) fn verify_effective_refs(&mut self, point: &ProjectMetadataPoint, parts: &Value,
        workflow: &Value) -> Result<EffectiveMetadataRefs> {
        require(point.size == self.size, "effective project size")?;
        let parts = optional_ref(parts, SIDE)?;
        let workflow = optional_ref(workflow, SIDE)?;
        require(parts.is_none() == point.parts.is_empty() && workflow.is_none() == default_workflow(point.workflow()),
            "effective empty address")?;
        let parts = if let Some(reference) = parts {
            let (actual, closure) = self.load_parts(reference)?;
            require(point.parts().eq(actual.iter()), "effective ordered named parts mismatch")?;
            Some(closure)
        } else { None };
        let workflow = if let Some(reference) = workflow {
            let actual = self.load_workflow(&reference.hash, Some(reference))?;
            require(same_workflow(point.workflow(), Some(&actual)), "effective workflow mismatch")?;
            Some(workflow_closure(&actual))
        } else { None };
        Ok(EffectiveMetadataRefs { parts, workflow })
    }

    /// Decode the selected metadata window from the nearest retained checkpoint.
    pub(in crate::library) fn selected(&mut self, head: &Value, position: Option<u64>) -> Result<ProjectMetadataReplay> {
        validate_head(&head)?;
        require(read_size(&head["summary"]["size"])? == self.size, "pinned project size")?;
        let refs = &head["refs"];
        let base = self.decode_base(typed_ref(&refs["baseMetadata"], SIDE)?)?;
        let latest_position = head["latestVersion"].as_u64().expect("validated head");
        let cursor_position = head["cursor"].as_u64().expect("validated head");
        let latest = json!({"position": latest_position, "editId": head["latestEditId"], "path": refs["tip"]});
        let cursor = json!({"position": cursor_position, "editId": head["headEditId"], "path": refs["cursorNode"]});
        let mut branch = json!({"base": {"baseId": head["baseId"], "root": refs["base"], "title": base.title(),
            "checkpoint": null}, "latest": latest, "cursor": cursor});
        let opened = open_project_path(&branch, &mut |value| read_wire(self.read, value))?;
        require(opened.cursor.root == refs["current"], "pinned cursor directory")?;
        let latest_checkpoint = opened.latest.record.as_ref().map_or(0, |record| record.node().checkpoint_position);
        if latest_checkpoint == 0 {
            branch["base"]["checkpoint"] = head["checkpoint"].clone();
        } else {
            let at = self.select_point(&branch, opened.latest, latest_checkpoint)?;
            require(at.record.as_ref().and_then(|r| r.node().checkpoint.as_ref()) == Some(&head["checkpoint"]),
                "pinned latest checkpoint")?;
        }

        let position = position.unwrap_or(cursor_position);
        let target = self.select_point(&branch, opened.cursor, position)?;
        let (anchor, edges) = self.forward_window(&branch["base"], &target)?;
        let (base, mut point, base_parts, checkpoint) = if let Some(record) = &anchor.record {
            let reference = record.node().checkpoint.as_ref().ok_or_else(|| invalid("checkpoint anchor"))?;
            let (point, checkpoint) = self.read_anchor(&base, &branch["base"], &anchor, reference)?;
            (base, point, None, Some(checkpoint))
        } else {
            let verified = self.base_point(base, &branch["base"], &anchor)?;
            (verified.base, verified.point, verified.parts, verified.checkpoint)
        };
        let mut prior = anchor.record.as_ref();
        for edge in &edges {
            let step = read_retained_history_step(&edge.node().step, &mut |value| read_wire(self.read, value))?;
            let verified = step.path_step();
            validate_project_path_step(&branch["base"], prior, edge, &verified)?;
            // Display titles can be edited or copied between admitted appends. The path
            // and checkpoint carry the timeline title, while each entry preserves display history.
            point = self.apply_step(&point, &step, None)?.point;
            require(point.timeline_title() == edge.node().title, "timeline title binding")?;
            prior = Some(edge);
        }
        let effective = if position == cursor_position {
            Some(self.verify_effective_refs(&point, &refs["parts"], &refs["workflow"])?)
        } else { None };
        Ok(ProjectMetadataReplay { head: head.clone(), branch, base, target, anchor, checkpoint, base_parts, point, effective })
    }

    fn select_point(&mut self, branch: &Value, known: ProjectPathPoint, position: u64) -> Result<ProjectPathPoint> {
        if known.token["position"].as_u64() == Some(position) {
            return Ok(known);
        }
        move_project_path(branch, position, &mut |value| read_wire(self.read, value)).map(|movement| movement.to)
    }

    fn forward_window(&mut self, base: &Value, target: &ProjectPathPoint) -> Result<(ProjectPathPoint, Vec<ProjectPathRecord>)> {
        let anchor_position = target.record.as_ref().map_or(0, |r| r.node().checkpoint_position);
        let mut edges = Vec::new();
        let mut current = target.record.clone();
        while let Some(edge) = current.take() {
            if edge.node().position == anchor_position {
                require(edge.node().checkpoint.is_some(), "replay checkpoint binding")?;
                let anchor = ProjectPathPoint { token: json!({"position": anchor_position, "editId": edge.node().node_id,
                    "path": edge.reference()}), root: edge.node().root.clone(), title: edge.node().title.clone(), record: Some(edge) };
                edges.reverse();
                return Ok((anchor, edges));
            }
            require(edge.node().position > anchor_position && edge.node().checkpoint_position == anchor_position &&
                edges.len() < MAX_REPLAY_STEPS, "bounded checkpoint replay window")?;
            current = read_project_path_previous(&edge, &mut |value| read_wire(self.read, value))?;
            edges.push(edge);
        }
        require(anchor_position == 0, "missing replay anchor")?;
        edges.reverse();
        Ok((ProjectPathPoint { token: json!({"position": 0, "editId": null, "path": null}), root: base["root"].clone(),
            title: base["title"].as_str().ok_or_else(|| invalid("base title"))?.to_owned(), record: None }, edges))
    }

    fn read_anchor(&mut self, base: &MetadataBase, path: &Value, anchor: &ProjectPathPoint,
        reference: &Value) -> Result<(ProjectMetadataPoint, MetadataCheckpointLink)> {
        let decoded = self.read_checkpoint(reference)?;
        let bound = checkpoint_path(&decoded);
        validate_project_path_checkpoint(path, anchor, &bound)?;
        let metadata = decoded.metadata();
        require(metadata.title.as_deref().unwrap_or(base.title()) == anchor.title, "checkpoint timeline title")?;
        if let Some(retitle) = metadata.entry.as_ref().and_then(|entry| entry.title.as_ref()) {
            require(valid_title(&retitle.after) && metadata.title.as_deref() == Some(retitle.after.as_str()),
                "checkpoint entry title binding")?;
        }
        let workflow = self.load_workflow(&metadata.workflow, None)?;
        state::verify_workflow_guides(&workflow, &metadata.guide_parents)?;
        let version = decoded.version();
        // HistoryCheckpoint does not expose ownership of its typed rows. Clone only metadata,
        // after budgeting it, and drop the decoded checkpoint before applying any edges.
        let (parts, part_bytes) = state::checkpoint_parts(&metadata.parts, self.size, metadata.guide_parents.len())?;
        let guide_parents = metadata.guide_parents.iter().map(state::clone_guide).collect();
        let point = ProjectMetadataPoint { id: metadata.id.clone(), version, base_id: path["baseId"].as_str()
            .ok_or_else(|| invalid("base identity"))?.to_owned(), base_title: Rc::from(base.title()), origin: base.origin,
            size: self.size, title: metadata.title.clone(), entry: metadata.entry.as_ref().map(clone_entry),
            parts, part_bytes, guide_parents: Rc::new(guide_parents), workflow: Some(workflow.clone()) };
        Ok((point, MetadataCheckpointLink { reference: typed_ref(decoded.reference(), 7)?, workflow: workflow_closure(&workflow) }))
    }
}

mod state {
    use super::*;
    use crate::library::project_store::codec::history::{
        HistoryAuthor, HistoryBox, HistoryPartDelta, HistoryRetitle, HistoryStepMetadata,
    };

    const MAX_METADATA_STATE: u64 = 512 * 1024 * 1024;
    type OrderedParts = Rc<Vec<Rc<HistoryPart>>>;

    pub(super) fn check_state_size(part_bytes: u64, guide_count: usize) -> Result<()> {
        require(part_bytes + 192 * guide_count as u64 <= MAX_METADATA_STATE, "working state size")
    }

    fn part_cost(part: &HistoryPart) -> u64 {
        let fields = [Some(&part.id), Some(&part.name), part.parent.as_ref(), part.group.as_ref(), part.note.as_ref()];
        let units = fields.into_iter().flatten().chain(part.blocks.iter().flatten()).map(|s| s.encode_utf16().count() as u64).sum::<u64>();
        256 + units * 2 + 64 * part.cells.as_ref().map_or(0, Vec::len) as u64 + 160 * part.boxes.as_ref().map_or(0, Vec::len) as u64
    }

    fn part_extent(part: &HistoryPart, size: [i64; 3]) -> Result<()> {
        require((0..3).all(|i| 0 <= part.bounds.min[i] && part.bounds.min[i] <= part.bounds.max[i] &&
            part.bounds.max[i] < size[i]), "named part outside project size")
    }

    pub(super) fn initial_parts(parts: Vec<HistoryPart>, size: [i64; 3]) -> Result<(OrderedParts, u64)> {
        let bytes = parts_cost(&parts, size, 0)?;
        Ok((Rc::new(parts.into_iter().map(Rc::new).collect()), bytes))
    }

    pub(super) fn checkpoint_parts(parts: &[HistoryPart], size: [i64; 3], guides: usize) -> Result<(OrderedParts, u64)> {
        let bytes = parts_cost(parts, size, guides)?;
        Ok((Rc::new(parts.iter().map(clone_part).collect()), bytes))
    }

    fn parts_cost(parts: &[HistoryPart], size: [i64; 3], guides: usize) -> Result<u64> {
        let mut seen = HashSet::new();
        let mut bytes = 0;
        check_state_size(bytes, guides)?;
        for part in parts {
            require(seen.insert(&part.id), "duplicate named part")?;
            part_extent(part, size)?;
            bytes += part_cost(part);
            check_state_size(bytes, guides)?;
        }
        Ok(bytes)
    }

    fn clone_box(bounds: &HistoryBox) -> HistoryBox { HistoryBox { min: bounds.min, max: bounds.max } }

    fn clone_part(part: &HistoryPart) -> Rc<HistoryPart> {
        Rc::new(HistoryPart { id: part.id.clone(), name: part.name.clone(), bounds: clone_box(&part.bounds),
            manual: part.manual, parent: part.parent.clone(), group: part.group.clone(), note: part.note.clone(),
            boxes: part.boxes.as_ref().map(|rows| rows.iter().map(clone_box).collect()),
            cells: part.cells.clone(), blocks: part.blocks.clone() })
    }

    pub(super) fn clone_entry(entry: &HistoryEntry) -> HistoryEntry {
        let author = entry.author.as_ref().map(|author| match author {
            HistoryAuthor::Agent => HistoryAuthor::Agent,
            HistoryAuthor::User => HistoryAuthor::User,
        });
        let title = entry.title.as_ref().map(|title| HistoryRetitle { before: title.before.clone(), after: title.after.clone() });
        HistoryEntry { id: entry.id.clone(), label: entry.label.clone(), marker: entry.marker.clone(), author, time: entry.time, title }
    }

    pub(super) fn apply_parts(before: &ProjectMetadataPoint, deltas: &[HistoryPartDelta],
        size: [i64; 3], guides: usize) -> Result<(OrderedParts, u64)> {
        if deltas.is_empty() {
            check_state_size(before.part_bytes, guides)?;
            return Ok((before.parts.clone(), before.part_bytes));
        }
        let mut changes = HashMap::with_capacity(deltas.len());
        let mut bytes = i128::from(before.part_bytes);
        let mut expected_existing = 0;
        for delta in deltas {
            require(changes.insert(delta.id.as_str(), delta).is_none() && delta.before != delta.after, "named part delta")?;
            for side in delta.before.iter().chain(&delta.after) {
                require(side.id == delta.id, "named part identity")?;
                part_extent(side, size)?;
            }
            expected_existing += delta.before.is_some() as usize;
            bytes += i128::from(delta.after.as_ref().map_or(0, part_cost)) - i128::from(delta.before.as_ref().map_or(0, part_cost));
        }
        // Compare old values before copying part bodies. Replaced rows keep their original slot.
        let mut found = 0;
        for part in before.parts() {
            if let Some(delta) = changes.get(part.id.as_str()) {
                require(delta.before.as_ref() == Some(part), "named part before mismatch")?;
                found += 1;
            }
        }
        require(found == expected_existing, "missing prior named part")?;
        let bytes = u64::try_from(bytes).map_err(|_| invalid("part state size"))?;
        check_state_size(bytes, guides)?;

        let updated = before.parts.iter().filter_map(|part| match changes.get(part.id.as_str()) {
            Some(delta) => delta.after.as_ref().map(clone_part),
            None => Some(part.clone()),
        });
        // Consume the remaining IDs in delta order, which is their insertion order.
        let inserted = deltas.iter().filter(|delta| delta.before.is_none()).filter_map(|delta| delta.after.as_ref().map(clone_part));
        let parts = updated.chain(inserted).collect();
        Ok((Rc::new(parts), bytes))
    }

    pub(super) fn workflow_guides(workflow: Option<&WorkflowEvidence>) -> Result<Vec<HistoryGuideParent>> {
        let Some(workflow) = workflow else { return Ok(Vec::new()); };
        rows(&workflow.metadata["guides"])?.iter().map(|guide| {
            let id = guide["guideId"].as_str().ok_or_else(|| invalid("workflow guide ID"))?.to_owned();
            let parent = guide.get("parentId").map(|v| v.as_str().map(str::to_owned)
                .ok_or_else(|| invalid("workflow guide parent"))).transpose()?;
            Ok(HistoryGuideParent { id, parent })
        }).collect()
    }

    pub(super) fn clone_guide(guide: &HistoryGuideParent) -> HistoryGuideParent {
        HistoryGuideParent { id: guide.id.clone(), parent: guide.parent.clone() }
    }

    pub(super) fn apply_guides(before: &ProjectMetadataPoint, step: &HistoryStepMetadata,
        after: Option<&WorkflowEvidence>) -> Result<Rc<Vec<HistoryGuideParent>>> {
        let prior = &before.guide_parents;
        if step.workflow.is_none() {
            require(step.guide_parents.is_empty(), "guide parents without workflow delta")?;
            return Ok(prior.clone());
        }
        let registry: HashMap<_, _> = prior.iter().map(|guide| (guide.id.as_str(), &guide.parent)).collect();
        let mut introduced = Vec::new();
        for guide in workflow_guides(after)? {
            match registry.get(guide.id.as_str()) {
                Some(parent) => require(**parent == guide.parent, "changed stable guide parent")?,
                None => introduced.push(guide),
            }
        }
        require(introduced == step.guide_parents, "ordered guide parent delta mismatch")?;
        if introduced.is_empty() {
            return Ok(prior.clone());
        }
        let mut next: Vec<_> = prior.iter().map(clone_guide).collect();
        next.extend(introduced);
        Ok(Rc::new(next))
    }

    pub(super) fn verify_workflow_guides(workflow: &WorkflowEvidence, registry: &[HistoryGuideParent]) -> Result<()> {
        let parents: HashMap<_, _> = registry.iter().map(|guide| (guide.id.as_str(), &guide.parent)).collect();
        for guide in workflow_guides(Some(workflow))? {
            require(parents.get(guide.id.as_str()).is_some_and(|parent| *parent == &guide.parent), "checkpoint workflow guide parent")?;
        }
        Ok(())
    }

    fn rows(value: &Value) -> Result<&[Value]> {
        value.as_array().map(Vec::as_slice).ok_or_else(|| invalid("normalized workflow rows"))
    }

    fn position(value: &Value, size: [i64; 3]) -> Result<()> {
        require(["x", "y", "z"].into_iter().zip(size).all(|(axis, extent)|
            value[axis].as_i64().is_some_and(|n| (0..extent).contains(&n))), "workflow position outside project size")
    }

    fn boxes(values: &Value, size: [i64; 3]) -> Result<()> {
        for bounds in rows(values)? {
            position(&bounds["min"], size)?;
            position(&bounds["max"], size)?;
        }
        Ok(())
    }

    fn at_most(value: &Value, limit: i64) -> Result<()> {
        require(value.as_i64().is_some_and(|n| (0..=limit).contains(&n)), "workflow dimension outside project size")
    }

    fn check_guide_extent(guide: &Value, size: [i64; 3]) -> Result<()> {
        boxes(&guide["boxes"], size)?;
        if let Some(eave) = guide["roofProfile"].get("eaveY") {
            at_most(eave, size[1])?;
        }
        if let Some(slices) = guide["loftProfile"].get("slices") {
            let radius = size[0].max(size[2]) as f64 / 2.0;
            for slice in rows(slices)? {
                require(slice["y"].as_f64().is_some_and(|y| y <= size[1] as f64) &&
                    slice["cx"].as_f64().is_some_and(|x| x <= size[0] as f64 - 0.5) &&
                    slice["cz"].as_f64().is_some_and(|z| z <= size[2] as f64 - 0.5) &&
                    ["rx", "rz"].into_iter().all(|axis| slice[axis].as_f64().is_some_and(|r| r <= radius)),
                    "workflow loft outside project size")?;
            }
        }
        Ok(())
    }

    fn check_macro_extent(plan: &Value, size: [i64; 3]) -> Result<()> {
        for storey in rows(&plan["storeys"])? {
            position(&storey["floor"]["min"], size)?;
            position(&storey["floor"]["max"], size)?;
            at_most(&storey["nextFloorBottomY"], size[1])?;
        }
        for bay in rows(&plan["bays"])? {
            let extent = match bay["axis"].as_str() {
                Some("x") => size[0],
                Some("z") => size[2],
                _ => return Err(invalid("workflow bay axis")),
            };
            at_most(&bay["stride"], extent)?;
        }
        Ok(())
    }

    fn check_interior_extent(plan: &Value, size: [i64; 3]) -> Result<()> {
        position(&plan["entry"], size)?;
        for portal in rows(&plan["portals"])? {
            position(&portal["position"], size)?;
        }
        for row in rows(&plan["mechanicalAxes"])? {
            position(&row["from"], size)?;
            position(&row["to"], size)?;
        }
        for row in rows(&plan["clearances"])?.iter().chain(rows(&plan["permits"])?) {
            boxes(&row["boxes"], size)?;
        }
        Ok(())
    }

    // The U1 reader validates all S1 relationships and checks planned guides against the registry.
    // Only coordinates and limits that depend on this project's admitted size are checked here.
    pub(super) fn check_workflow_size(workflow: &WorkflowEvidence, size: [i64; 3]) -> Result<()> {
        let meta = &workflow.metadata;
        for guide in rows(&meta["guides"])? {
            check_guide_extent(guide, size)?;
        }
        if let Some(plan) = meta.get("macro") {
            check_macro_extent(plan, size)?;
        }
        for plan in [meta.get("interiorPlan"), meta.get("interior")].into_iter().flatten() {
            check_interior_extent(plan, size)?;
        }
        for span in workflow.ownership.iter().flat_map(|part| &part.part.spans) {
            require(span.start.into_iter().zip(size).all(|(coord, extent)| (0..extent).contains(&coord)) &&
                span.length <= size[0] - span.start[0], "workflow ownership outside project size")?;
        }
        Ok(())
    }
}
