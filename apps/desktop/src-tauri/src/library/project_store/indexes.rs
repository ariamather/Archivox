//! Derived point and prefix indexes. Build private rows and expose them with the head CAS.

use rusqlite::{OptionalExtension, Transaction};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::library::project_store::canonical::{canonical_json, validate_head};
use crate::library::project_store::commit::{EditRequest, StagedStats};
use crate::library::project_store::frames::{Hash, RecordRef};
use crate::library::project_store::codec::heads::DerivedProjectRecordHeads;
use crate::library::project_store::codec::pages::{read_page, DecodedPage, ScopedRecordReader};
use crate::library::project_store::codec::path::{decode_project_path_node, ProjectPathRecord};
use crate::library::project_store::commit::retained::{TransitionCursorCounts, TransitionPriorKey, VerifiedTransitionAppend};
use crate::library::project_store::frames::{check_seal, pin_snapshot, read_pin_record, Txn, RecordTime, Scope, Seal, Stage};
use crate::library::{database_error as db, MAX_GENERATION};

pub(in crate::library) use build::{activate, backfill_prefix, begin, begin_commit, finish_migration,
    retire_migration_measurements, retire_scratch, stage_append, stream_cursor, trim_frontier,
    MeasurementBuild, PrefixBackfill};
pub(in crate::library) use index::{collect_adjacency, retire_directory};

type Result<T> = std::result::Result<T, String>;
type Coord = [i64; 3];
const MAX: i64 = MAX_GENERATION as i64;

fn invalid(field: &str) -> String { format!("Invalid project record measurement: {field}") }

fn require(ok: bool, field: &str) -> Result<()> {
    ok.then_some(()).ok_or_else(|| invalid(field))
}

fn digest(domain: &[u8], chunks: &[&[u8]]) -> Hash {
    let mut hash = Sha256::new();
    hash.update(domain);
    for chunk in chunks { hash.update(chunk); }
    hash.finalize().into()
}

fn counter(n: u64) -> Result<i64> {
    i64::try_from(n).ok().filter(|n| *n <= MAX).ok_or_else(|| invalid("counter overflow"))
}

fn add(before: i64, delta: i64) -> Result<i64> {
    before.checked_add(delta).filter(|n| (0..=MAX).contains(n)).ok_or_else(|| invalid("counter delta"))
}

fn signed_add(before: i64, delta: i64) -> Result<i64> {
    before.checked_add(delta).ok_or_else(|| invalid("signed counter delta"))
}

fn number(value: &Value) -> Result<i64> {
    counter(value.as_u64().ok_or_else(|| invalid("integer field"))?)
}

fn string(value: &Value) -> Result<&str> {
    value.as_str().filter(|value| !value.is_empty()).ok_or_else(|| invalid("identity field"))
}

fn typed(value: &Value, kind: u16) -> Result<RecordRef> {
    let reference: RecordRef = serde_json::from_value(value.clone()).map_err(|_| invalid("typed record address"))?;
    reference.validate()?;
    require(reference.record_type == kind && reference.raw_bytes > 0, "record type or length")?;
    Ok(reference)
}

fn wire(reference: RecordRef) -> Value { serde_json::json!(reference) }

fn optional(value: &Value, kind: u16) -> Result<Option<RecordRef>> {
    if value.is_null() { Ok(None) } else { typed(value, kind).map(Some) }
}

fn ref_bytes(reference: RecordRef) -> [u8; 38] {
    let mut bytes = [0; 38];
    bytes[..2].copy_from_slice(&reference.record_type.to_le_bytes());
    bytes[2..34].copy_from_slice(&reference.hash);
    bytes[34..].copy_from_slice(&reference.raw_bytes.to_le_bytes());
    bytes
}

fn ref_from_bytes(bytes: &[u8], kind: u16) -> Result<RecordRef> {
    require(bytes.len() == 38, "index record address length")?;
    let reference = RecordRef { record_type: u16::from_le_bytes(bytes[..2].try_into().unwrap()),
        hash: bytes[2..34].try_into().unwrap(), raw_bytes: u32::from_le_bytes(bytes[34..].try_into().unwrap()) };
    reference.validate()?;
    require(reference.record_type == kind && reference.raw_bytes > 0, "index record type or length")?;
    Ok(reference)
}

fn size(head: &Value) -> Result<Coord> {
    let size = &head["summary"]["size"];
    Ok([number(&size["width"])?, number(&size["height"])?, number(&size["length"])?])
}

fn inside(coords: Coord, size: Coord) -> bool {
    coords.into_iter().zip(size).all(|(at, extent)| at >= 0 && extent > 0 && at <= (extent - 1) / 16)
}

fn neighbor(mut at: Coord, direction: usize) -> Coord {
    // Directory and touched-page coordinates have already passed the page codec.
    at[direction / 2] += if direction % 2 == 0 { 1 } else { -1 };
    at
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(in crate::library) struct CursorMeasurements {
    pub(in crate::library) live_blocks: i64,
    pub(in crate::library) pages: i64,
    pub(in crate::library) visible_faces: i64,
    pub(in crate::library) entity_bytes: i64,
}

impl CursorMeasurements {
    fn check(self, size: Coord) -> Result<Self> {
        let blocks = self.live_blocks;
        let pages = self.pages;
        let capacity = size.into_iter().fold(1_i64, i64::saturating_mul);
        let page_capacity = size.into_iter().map(|axis| (axis + 15) / 16).fold(1_i64, i64::saturating_mul);
        require([blocks, pages, self.visible_faces, self.entity_bytes].into_iter().all(|n| (0..=MAX).contains(&n))
            && pages <= blocks && blocks <= capacity && pages <= page_capacity && (blocks + 4095) / 4096 <= pages
            && i128::from(self.visible_faces) <= i128::from(blocks) * 48
            && i128::from(self.entity_bytes) <= i128::from(blocks) * 1048576, "geometry counters")?;
        Ok(self)
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(in crate::library) struct RecordMeasurements {
    pub(in crate::library) cursor: CursorMeasurements,
    pub(in crate::library) history_bytes: i64,
}

impl RecordMeasurements {
    /// The capacity/budget owner independently computes all four space fields.
    pub(in crate::library) fn with_space(self, added_bytes: i64, index_bytes: i64, temporary_bytes: i64,
        available_bytes: Option<i64>) -> StagedStats {
        let CursorMeasurements { live_blocks, pages, visible_faces, entity_bytes } = self.cursor;
        StagedStats { live_blocks, pages, visible_faces, entity_bytes, history_bytes: self.history_bytes,
            added_bytes, index_bytes, temporary_bytes, available_bytes }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct Point {
    base_id: String,
    base_root: RecordRef,
    base_metadata: RecordRef,
    position: i64,
    id: Option<String>,
    path: Option<RecordRef>,
    root: RecordRef,
}

impl Point {
    fn cursor(head: &Value) -> Result<Self> {
        let refs = &head["refs"];
        Ok(Self { base_id: string(&head["baseId"])?.into(), base_root: typed(&refs["base"], 2)?,
            base_metadata: typed(&refs["baseMetadata"], 10)?, position: number(&head["cursor"])?,
            id: head["headEditId"].as_str().map(str::to_owned), path: optional(&refs["cursorNode"], 10)?,
            root: typed(&refs["current"], 2)? })
    }

    fn base(&self) -> Self {
        Self { position: 0, id: None, path: None, root: self.base_root, ..self.clone() }
    }

    fn edge(&self, record: &ProjectPathRecord) -> Result<Self> {
        let node = record.node();
        require(node.base_id == self.base_id, "edge base identity")?;
        Ok(Self { position: counter(node.position)?, id: Some(node.node_id.clone()),
            path: Some(typed(record.reference(), 10)?), root: typed(&node.root, 2)?, ..self.clone() })
    }

    fn same_base(&self, other: &Self) -> bool { self.base() == other.base() }

    fn tip(&self, head: &Value, read: &mut ScopedRecordReader<'_>) -> Result<Self> {
        let position = number(&head["latestVersion"])?;
        if position == self.position { return Ok(self.clone()); }
        let reference = &head["refs"]["tip"];
        let point = self.edge(&decode_project_path_node(reference, &read(reference)?)?)?;
        require(point.position == position && point.id.as_deref() == head["latestEditId"].as_str(), "retained tip identity")?;
        Ok(point)
    }

    fn key(&self) -> Result<Vec<u8>> {
        canonical_json(&serde_json::json!([self.base_id, self.base_root, self.base_metadata,
            self.position, self.id, self.path, self.root]))
    }
}

#[derive(Clone, Copy)]
pub(in crate::library) struct MeasurementPin<'a> {
    pub(in crate::library) scope: &'a Scope,
    pub(in crate::library) pin_id: &'a str,
}

impl MeasurementPin<'_> {
    fn check(self, tx: &Transaction<'_>, head: &Value, now: RecordTime) -> Result<()> {
        let pin = pin_snapshot(tx, self.scope, self.pin_id, now)?;
        let actual: Value = serde_json::from_str(&pin.head).map_err(|_| invalid("stored pin head"))?;
        require(&actual == head, "pin head mismatch")
    }

    fn read(self, tx: &Transaction<'_>, reference: RecordRef, now: RecordTime) -> Result<Vec<u8>> {
        read_pin_record(tx, self.scope, self.pin_id, &reference, now)
    }
}

#[derive(Clone, Copy)]
pub(in crate::library) struct MeasurementStage<'a> {
    pub(in crate::library) scope: &'a Scope,
    pub(in crate::library) lease: &'a Stage,
    pub(in crate::library) seal: &'a Seal,
}

#[derive(Clone, Copy)]
pub(in crate::library) enum MeasurementOwner<'a> {
    Stage(MeasurementStage<'a>),
    Pin(MeasurementPin<'a>),
    Draft(MeasurementStage<'a>, &'a Scope, &'a crate::library::project_store::frames::PinSnapshot),
}

impl MeasurementStage<'_> {
    fn check(self, tx: &Transaction<'_>, now: RecordTime) -> Result<()> {
        check_seal(tx, self.scope, self.lease, self.seal, now)
    }

    fn check_pair(self, tx: &Transaction<'_>, pin: MeasurementPin<'_>) -> Result<()> {
        let matched = tx.query_row("SELECT 1 FROM project_stages AS s JOIN project_pins AS p
            ON p.project_id=s.project_id AND p.principal=s.principal WHERE s.stage_id=?1 AND p.pin_id=?2",
            rusqlite::params![self.lease.stage_id, pin.pin_id], |_| Ok(())).optional().map_err(db)?.is_some();
        require(matched, "stage and pin owner mismatch")
    }

    fn read(self, tx: &Transaction<'_>, pin: Option<MeasurementPin<'_>>, value: &Value, now: RecordTime) -> Result<Vec<u8>> {
        let reference: RecordRef = serde_json::from_value(value.clone()).map_err(|_| invalid("scoped record address"))?;
        reference.validate()?;
        let prior = pin.map(|pin| {
            self.check_pair(tx, pin)?;
            pin_snapshot(tx, pin.scope, pin.pin_id, now)
        }).transpose()?;
        let source = pin.zip(prior.as_ref()).map(|(pin, snapshot)| (pin.scope, snapshot));
        Txn::sealed(tx, self.scope, self.lease, self.seal, source, now)?.get(reference)
    }
}

fn pinned_record(pin: MeasurementPin<'_>, tx: &Transaction<'_>, value: &Value, now: RecordTime) -> Result<Vec<u8>> {
    let reference: RecordRef = serde_json::from_value(value.clone()).map_err(|_| invalid("pinned record address"))?;
    reference.validate()?;
    pin.read(tx, reference, now)
}

fn check_pin_request(tx: &Transaction<'_>, pin: MeasurementPin<'_>, request: EditRequest<'_>, now: RecordTime) -> Result<()> {
    pin.check(tx, request.head, now)?;
    let control = request.commit.as_value();
    require(control["projectId"] == request.head["id"]
        && control["expected"] == crate::library::project_store::canonical::head_token(request.head)?, "pinned request token")
}

/// Bind the row to the exact admitted pin head and transition request.
pub(in crate::library) fn prior_counts(tx: &Transaction<'_>, pin: MeasurementPin<'_>, request: EditRequest<'_>,
    now: RecordTime) -> Result<TransitionCursorCounts> {
    check_pin_request(tx, pin, request, now)?;
    let point = Point::cursor(request.head)?;
    let counts = index::cursor(tx, &point, None)?.check(size(request.head)?)?;
    Ok(TransitionCursorCounts { prior: TransitionPriorKey::from_head(request.head)?,
        live_blocks: u64::try_from(counts.live_blocks).map_err(|_| invalid("prior block count"))?,
        pages: u64::try_from(counts.pages).map_err(|_| invalid("prior page count"))? })
}

#[derive(Clone, Copy)]
struct PageChange {
    at: Coord,
    before: Option<RecordRef>,
    after: Option<RecordRef>,
}

pub(in crate::library) struct MeasuredTransition {
    pub(in crate::library) measurements: RecordMeasurements,
    append: Option<AppendObservation>,
}

struct AppendObservation {
    prior: Point,
    next: Point,
    prefix: index::Prefix,
    tree: Option<tree::Link>,
    changes: Vec<PageChange>,
    stage_id: String,
    stage_seal: Hash,
}

/// Use as the semantic part of `ProjectRecordTransitionBackend::measure` after
/// validating supplied edit facts. Independent space accounting stays outside.
pub(in crate::library) fn measure_transition(tx: &Transaction<'_>, pin: MeasurementPin<'_>, stage: MeasurementStage<'_>,
    request: EditRequest<'_>, heads: &DerivedProjectRecordHeads, append: Option<&VerifiedTransitionAppend>,
    now: RecordTime) -> Result<MeasuredTransition> {
    check_pin_request(tx, pin, request, now)?;
    stage.check(tx, now)?;
    stage.check_pair(tx, pin)?;
    let control = request.commit.as_value();
    let mutation = &control["mutation"];
    let kind = string(&mutation["kind"])?;
    let primary = &heads.primary;
    require(primary["id"] == request.head["id"]
        && control["seal"]["stageId"].as_str() == Some(stage.lease.stage_id.as_str())
        && control["projectId"].as_str() == Some(stage.lease.project_id.as_str())
        && control["opId"].as_str() == Some(stage.lease.op_id.as_str()), "transition scope binding")?;
    let seal: Seal = serde_json::from_value(control["seal"].clone()).map_err(|_| invalid("control seal"))?;
    require(stage.seal == &seal, "transition seal binding")?;
    if kind == "delete" {
        require(append.is_none() && primary["kind"] == "tombstone" && primary["tombstone"] == mutation["tombstone"]
            && number(&primary["generation"])? == add(number(&request.head["generation"])?, 1)?, "delete proof")?;
        return Ok(MeasuredTransition { measurements: RecordMeasurements::default(), append: None });
    }
    validate_head(primary)?;
    let before = Point::cursor(request.head)?;
    let after = Point::cursor(primary)?;
    require(before.same_base(&after), "transition base binding")?;
    if kind == "append" {
        let append = append.ok_or_else(|| invalid("missing verified append"))?;
        return measure_append(tx, pin, stage, request, heads, before, after, append, now);
    }
    require(append.is_none() && primary["latestVersion"] == request.head["latestVersion"]
        && primary["latestEditId"] == request.head["latestEditId"]
        && primary["refs"]["tip"] == request.head["refs"]["tip"], "retained history binding")?;
    match kind {
        "move" => require(mutation["cursor"] == primary["cursor"] && mutation["path"] == primary["refs"]["cursorNode"]
            && mutation["blocksChanged"].as_bool() == Some(before.root != after.root), "move binding")?,
        "copy" | "update" | "none" => require(before == after, "unchanged cursor binding")?,
        _ => return Err(invalid("unsupported retained mutation")),
    }
    if let Some(path) = after.path {
        let point = before.edge(&decode_project_path_node(&wire(path), &pin.read(tx, path, now)?)?)?;
        require(point == after, "target cursor membership")?;
    }
    let tip = before.tip(request.head, &mut |r| pinned_record(pin, tx, r, now))?;
    let cursor = index::cursor(tx, &after, None)?.check(size(primary)?)?;
    let history_bytes = index::prefix(tx, &tip, None)?.total;
    Ok(MeasuredTransition { measurements: RecordMeasurements { cursor, history_bytes }, append: None })
}

fn load_page(page: Option<RecordRef>, read: &mut ScopedRecordReader<'_>) -> Result<Option<DecodedPage>> {
    page.map(|r| read_page(&wire(r), read)).transpose()
}

fn load_plane(page: Option<RecordRef>, direction: usize, read: &mut ScopedRecordReader<'_>) -> Result<faces::Plane> {
    let page = load_page(page, read)?;
    let page = page.as_ref().map(faces::PageFaces::new);
    Ok(faces::plane(page.as_ref(), direction))
}

fn measure_append(tx: &Transaction<'_>, pin: MeasurementPin<'_>, stage: MeasurementStage<'_>, request: EditRequest<'_>,
    heads: &DerivedProjectRecordHeads, before: Point, after: Point, append: &VerifiedTransitionAppend, now: RecordTime) -> Result<MeasuredTransition> {
    let primary = &heads.primary;
    let node = append.path.node();
    let old_size = size(request.head)?;
    let new_size = size(primary)?;
    let old = index::cursor(tx, &before, None)?.check(old_size)?;
    let history = index::prefix(tx, &before, None)?;
    let charge = counter(append.step.encoded_charge())?;
    let prefix = index::Prefix { total: add(history.total, charge)?, charge, step: Some(typed(&node.step, 6)?) };
    let changes = append_changes(append, old_size, new_size)?;
    require(changes.is_empty() == (before.root == after.root), "append directory binding")?;
    let mut prior_read = |r: &Value| pinned_record(pin, tx, r, now);
    let mut reachable = |r: &Value| stage.read(tx, Some(pin), r, now);
    let (cursor, tree) = append_counts(tx, &before, old, old_size, &changes, &mut prior_read, &mut reachable)?;
    let cursor = cursor.check(new_size)?;
    Ok(MeasuredTransition { measurements: RecordMeasurements { cursor, history_bytes: prefix.total },
        append: Some(AppendObservation { prior: before, next: after, prefix, tree, changes,
            stage_id: stage.lease.stage_id.clone(), stage_seal: stage.seal.root }) })
}

fn append_changes(append: &VerifiedTransitionAppend, old: Coord, new: Coord) -> Result<Vec<PageChange>> {
    require(append.touched_pages.len() == append.step.pages().len()
        && append.touched_pages.is_empty() == (append.step.block_count() == 0), "touched step cardinality")?;
    let mut step_pages: Vec<_> = append.step.pages().iter().map(|page| page.coords).collect();
    step_pages.sort_unstable();
    let mut changes = Vec::with_capacity(append.touched_pages.len());
    for (page, step_at) in append.touched_pages.iter().zip(step_pages) {
        let before = page.before().map(|r| typed(&r, 3)).transpose()?;
        let after = page.after().map(|r| typed(&r, 3)).transpose()?;
        let at = page.coords;
        require(at == step_at && changes.last().is_none_or(|last: &PageChange| last.at < at)
            && before != after && (before.is_none() || inside(at, old)) && (after.is_none() || inside(at, new)), "touched page binding")?;
        changes.push(PageChange { at, before, after });
    }
    Ok(changes)
}

fn append_counts(tx: &Transaction<'_>, before: &Point, old: CursorMeasurements, old_size: Coord,
    changes: &[PageChange], prior: &mut ScopedRecordReader<'_>,
    reachable: &mut ScopedRecordReader<'_>) -> Result<(CursorMeasurements, Option<tree::Link>)> {
    let mut totals = AppendTotals::default();
    if changes.is_empty() {
        return Ok((old, None));
    }
    let root = index::directory(tx, before.root, None)?;
    require(root.map_or(0, tree::Link::count) == old.pages, "prior directory count")?;
    let mut sampler = SeamSampler { tx, changes, root, old_size, prior, reachable };
    for &change in changes {
        require(tree::lookup(tx, root, change.at)? == change.before, "prior touched page membership")?;
        sampler.measure(change, &mut totals)?;
    }
    Ok((totals.apply(old)?, root))
}

#[derive(Default)]
struct AppendTotals {
    before: CursorMeasurements,
    after: CursorMeasurements,
    seams: i64,
}

impl AppendTotals {
    fn apply(&self, old: CursorMeasurements) -> Result<CursorMeasurements> {
        let (a, b) = (self.before, self.after);
        Ok(CursorMeasurements { live_blocks: add(old.live_blocks, b.live_blocks - a.live_blocks)?,
            pages: add(old.pages, b.pages - a.pages)?, entity_bytes: add(old.entity_bytes, b.entity_bytes - a.entity_bytes)?,
            visible_faces: add(old.visible_faces, signed_add(b.visible_faces - a.visible_faces, self.seams)?)? })
    }
}

fn count_page(total: &mut CursorMeasurements, page: &DecodedPage, faces: &faces::PageFaces<'_>) -> Result<()> {
    total.live_blocks = add(total.live_blocks, counter(page.non_empty_count() as u64)?)?;
    total.pages = add(total.pages, 1)?;
    total.entity_bytes = add(total.entity_bytes, counter(page.entity_bytes() as u64)?)?;
    total.visible_faces = add(total.visible_faces, faces.isolated())?;
    Ok(())
}

struct SeamSampler<'t, 'db, 'r, 'p, 's> {
    tx: &'t Transaction<'db>,
    changes: &'t [PageChange],
    root: Option<tree::Link>,
    old_size: Coord,
    prior: &'r mut ScopedRecordReader<'p>,
    reachable: &'r mut ScopedRecordReader<'s>,
}

impl SeamSampler<'_, '_, '_, '_, '_> {
    fn measure(&mut self, change: PageChange, totals: &mut AppendTotals) -> Result<()> {
        let old = load_page(change.before, self.prior)?;
        let new = load_page(change.after, self.reachable)?;
        let old_faces = old.as_ref().map(faces::PageFaces::new);
        let new_faces = new.as_ref().map(faces::PageFaces::new);
        if let Some((page, faces)) = old.as_ref().zip(old_faces.as_ref()) { count_page(&mut totals.before, page, faces)?; }
        if let Some((page, faces)) = new.as_ref().zip(new_faces.as_ref()) { count_page(&mut totals.after, page, faces)?; }
        for direction in faces::SIDES {
            let old_edge = faces::plane(old_faces.as_ref(), direction);
            let new_edge = faces::plane(new_faces.as_ref(), direction);
            if old_edge == new_edge { continue; }
            let at = neighbor(change.at, direction);
            let opposite = direction ^ 1;
            let (a, b) = if let Ok(i) = self.changes.binary_search_by_key(&at, |change| change.at) {
                let other = self.changes[i];
                let a = load_plane(other.before, opposite, self.prior)?;
                let b = load_plane(other.after, opposite, self.reachable)?;
                if direction % 2 != 0 && a != b { continue; }
                (a, b)
            } else {
                if !inside(at, self.old_size) { continue; }
                let page = tree::lookup(self.tx, self.root, at)?;
                let edge = load_plane(page, opposite, self.prior)?;
                (edge, edge)
            };
            totals.seams = signed_add(totals.seams, faces::seam(&old_edge, &a, direction) - faces::seam(&new_edge, &b, direction))?;
        }
        Ok(())
    }
}

mod build {
    //! Bounded preparation and constant-time activation. This layer never writes a
    //! head, takes over a source lease, or publishes a migration pointer.

    use std::cell::RefCell;

    use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};

    use super::*;
    use crate::library::project_store::migration::Activation;
    use crate::library::project_store::codec::pages::walk_directory;

    const SNAPSHOT_BATCH: usize = 16;
    const APPEND_BATCH: usize = 32;

    pub(in crate::library) struct MeasurementBuild {
        id: String,
    }

    impl MeasurementBuild {
        pub(in crate::library) fn id(&self) -> &str { &self.id }
    }

    fn immediate(conn: &mut Connection) -> Result<Transaction<'_>> {
        conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db)
    }

    fn owner_marker(tx: &Transaction<'_>, owner: MeasurementOwner<'_>, now: RecordTime) -> Result<index::Marker> {
        let (kind, owner, hash) = match owner {
            MeasurementOwner::Stage(stage) => {
                stage.check(tx, now)?;
                (0, stage.lease.stage_id.clone(), digest(b"VSMEASURE_STAGE1", &[&canonical_json(&serde_json::json!({
                    "seal": stage.seal, "operation": stage.lease.op_id, "project": stage.lease.project_id,
                }))?]))
            }
            MeasurementOwner::Pin(pin) => {
                let source = pin_snapshot(tx, pin.scope, pin.pin_id, now)?;
                (1, source.pin_id, digest(b"VSMEASURE_PIN1", &[source.head.as_bytes()]))
            }
            MeasurementOwner::Draft(stage, scope, pin) => {
                stage.check(tx, now)?;
                require(pin_snapshot(tx, scope, &pin.pin_id, now)? == *pin, "draft measurement source pin")?;
                (0, stage.lease.stage_id.clone(), digest(b"VSMEASURE_DRAFT1", &[&canonical_json(&serde_json::json!({
                    "seal": stage.seal, "operation": stage.lease.op_id, "project": stage.lease.project_id,
                    "sourcePin": pin.pin_id, "sourceHead": pin.head,
                }))?]))
            }
        };
        Ok(index::Marker { kind, owner, hash, state: index::SCRATCH, work: Vec::new(), writer: String::new() })
    }

    fn fresh_id(tx: &Transaction<'_>) -> Result<String> {
        tx.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0)).map_err(db)
    }

    /// A failed publication leaves the prepared observations on disk. Reuse
    /// the idle build for the same sealed stage so its facts do not block retry.
    pub(in crate::library) fn begin_commit(tx: &Transaction<'_>, owner: MeasurementOwner<'_>, now: RecordTime) -> Result<MeasurementBuild> {
        let marker = owner_marker(tx, owner, now)?;
        let id: Option<String> = tx.query_row(
            "SELECT id FROM project_measure_builds WHERE owner_kind=?1 AND owner_id=?2 AND owner_hash=?3
                AND state=?4 AND writer='' LIMIT 1",
            params![marker.kind, marker.owner, marker.hash.as_slice(), index::SCRATCH], |row| row.get(0)).optional().map_err(db)?;
        match id {
            Some(id) => recover(tx, &id, owner, now),
            None => begin(tx, owner, now),
        }
    }

    pub(in crate::library) fn begin(tx: &Transaction<'_>, owner: MeasurementOwner<'_>, now: RecordTime) -> Result<MeasurementBuild> {
        let marker = owner_marker(tx, owner, now)?;
        let id = fresh_id(tx)?;
        tx.execute("INSERT INTO project_measure_builds VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
            params![id, marker.kind, marker.owner, marker.hash.as_slice(), marker.state, marker.stamp(&id).as_slice(),
                marker.work, marker.writer]).map_err(db)?;
        Ok(MeasurementBuild { id })
    }

    fn authorize(tx: &Transaction<'_>, id: &str, owner: MeasurementOwner<'_>, now: RecordTime) -> Result<index::Marker> {
        let requested = owner_marker(tx, owner, now)?;
        let marker = index::marker(tx, id)?;
        require(marker.kind == requested.kind && marker.owner == requested.owner && marker.hash == requested.hash
            && marker.state == index::SCRATCH, "measurement build lease or state")?;
        Ok(marker)
    }

    /// Recover an idle scratch build from an exact native-owned job checkpoint.
    /// Interrupted directory/append writers must instead be retired and rebuilt.
    pub(in crate::library) fn recover(tx: &Transaction<'_>, id: &str, owner: MeasurementOwner<'_>, now: RecordTime) -> Result<MeasurementBuild> {
        let marker = authorize(tx, id, owner, now)?;
        require(marker.writer.is_empty(), "interrupted measurement writer")?;
        Ok(MeasurementBuild { id: id.into() })
    }

    fn save_marker(tx: &Transaction<'_>, id: &str, marker: &index::Marker) -> Result<()> {
        let changed = tx.execute("UPDATE project_measure_builds SET state=?2,stamp=?3,work=?4,writer=?5 WHERE id=?1",
            params![id, marker.state, marker.stamp(id).as_slice(), marker.work, marker.writer]).map_err(db)?;
        require(changed == 1, "build marker disappeared")
    }

    fn start_work(tx: &Transaction<'_>, id: &str, owner: MeasurementOwner<'_>, now: RecordTime) -> Result<String> {
        let mut marker = authorize(tx, id, owner, now)?;
        require(marker.writer.is_empty() && marker.work.is_empty(), "measurement build already has a writer")?;
        marker.writer = fresh_id(tx)?;
        save_marker(tx, id, &marker)?;
        Ok(marker.writer)
    }

    /// Activate inside the same transaction as the head and side rows.
    pub(in crate::library) fn activate(tx: &Transaction<'_>, owner: MeasurementOwner<'_>, build: &MeasurementBuild,
        now: RecordTime) -> Result<()> {
        let mut marker = authorize(tx, build.id(), owner, now)?;
        require(marker.writer.is_empty() && marker.work.is_empty(), "unfinished index frontier")?;
        marker.state = index::ACTIVE;
        save_marker(tx, build.id(), &marker)
    }

    fn release_work(tx: &Transaction<'_>, id: &str, mut marker: index::Marker) -> Result<()> {
        require(marker.work.len() % 64 == 0, "scratch work links")?;
        for bytes in marker.work.chunks_exact(64) { tree::hold(tx, tree::Link::decode(bytes)?, -1)?; }
        marker.work.clear();
        marker.writer.clear();
        marker.state = index::RETIRED;
        save_marker(tx, id, &marker)
    }

    /// Must run under the maintenance fence. `abandoned` authenticates that this
    /// exact owner is expired or released, and that no live planner can resume it.
    /// kind 0 means sealed stage, kind 1 means pin. Active builds only lose scratch.
    pub(in crate::library) fn retire_scratch(tx: &Transaction<'_>, id: &str, limit: u32,
        abandoned: impl FnOnce(i32, &str) -> Result<bool>) -> Result<u32> {
        let marker = index::marker(tx, id)?;
        let mut state = marker.state;
        if state == index::SCRATCH {
            if !abandoned(marker.kind, &marker.owner)? { return Ok(0); }
            release_work(tx, id, marker)?;
            state = index::RETIRED;
        }
        let removed = remove_frontier(tx, id, limit)?;
        let facts = if state == index::RETIRED { index::retire_facts(tx, id, limit - removed)? } else { 0 };
        tx.execute("DELETE FROM project_measure_builds WHERE id=?1 AND NOT EXISTS
                (SELECT 1 FROM project_measure_facts WHERE build=?1) AND NOT EXISTS
                (SELECT 1 FROM project_measure_frontier WHERE build=?1)", [id]).map_err(db)?;
        Ok(removed + facts)
    }

    /// Use only after the migration driver fenced this exact stage from
    /// publication. An already removed scratch is a completed retirement.
    pub(in crate::library) fn retire_migration_measurements(tx: &Transaction<'_>, id: &str, stage_id: &str,
        limit: u32) -> Result<bool> {
        let found = || -> Result<bool> {
            tx.query_row("SELECT EXISTS(SELECT 1 FROM project_measure_builds WHERE id=?1)", [id], |r| r.get(0)).map_err(db)
        };
        if !found()? { return Ok(false); }
        let marker = index::marker(tx, id)?;
        require(marker.kind == 0 && marker.owner == stage_id && marker.state != index::ACTIVE, "abandoned migration measurement")?;
        retire_scratch(tx,id,limit,|_,_| Ok(true))?;
        found()
    }

    fn remove_frontier(tx: &Transaction<'_>, id: &str, limit: u32) -> Result<u32> {
        let count = tx.execute("DELETE FROM project_measure_frontier WHERE (build,stream,coord,axis) IN
                (SELECT build,stream,coord,axis FROM project_measure_frontier WHERE build=?1 ORDER BY stream,coord,axis LIMIT ?2)",
            params![id, i64::from(limit)]).map_err(db)?;
        u32::try_from(count).map_err(|_| invalid("frontier retirement count"))
    }

    /// Release completed streams' boundary planes while retaining the build's
    /// immutable observations for subsequent cursor or prefix work.
    pub(in crate::library) fn trim_frontier(tx: &Transaction<'_>, build: &MeasurementBuild, owner: MeasurementOwner<'_>,
        limit: u32, now: RecordTime) -> Result<u32> {
        let marker = authorize(tx, build.id(), owner, now)?;
        require(marker.writer.is_empty(), "cannot retire a running frontier")?;
        remove_frontier(tx, build.id(), limit)
    }

    fn native_read(tx: &Transaction<'_>, owner: MeasurementOwner<'_>, prior: Option<MeasurementPin<'_>>,
        value: &Value, now: RecordTime) -> Result<Vec<u8>> {
        match owner {
            MeasurementOwner::Stage(stage) => stage.read(tx, prior, value, now),
            MeasurementOwner::Pin(pin) => pinned_record(pin, tx, value, now),
            MeasurementOwner::Draft(stage, scope, pin) => {
                let reference: RecordRef = serde_json::from_value(value.clone()).map_err(|_| invalid("draft measurement address"))?;
                crate::library::project_store::frames::Txn::sealed(tx, stage.scope, stage.lease, stage.seal,
                    Some((scope, pin)), now)?.get(reference)
            }
        }
    }

    fn scope_point(tx: &Transaction<'_>, owner: MeasurementOwner<'_>, prior: Option<MeasurementPin<'_>>,
        head: &Value, now: RecordTime) -> Result<Point> {
        validate_head(head)?;
        let point = Point::cursor(head)?;
        match owner {
            MeasurementOwner::Stage(stage) => {
                require(head["id"].as_str() == Some(stage.lease.project_id.as_str()), "snapshot stage project")?;
                if let Some(prior) = prior {
                    stage.check_pair(tx, prior)?;
                    let source = pin_snapshot(tx, prior.scope, prior.pin_id, now)?;
                    let source: Value = serde_json::from_str(&source.head).map_err(|_| invalid("snapshot prior pin"))?;
                    require(source["id"] == head["id"], "snapshot prior project")?;
                }
            }
            MeasurementOwner::Pin(pin) => {
                let source = pin_snapshot(tx, pin.scope, pin.pin_id, now)?;
                let source: Value = serde_json::from_str(&source.head).map_err(|_| invalid("backfill pin"))?;
                require(head["id"] == source["id"] && point.same_base(&Point::cursor(&source)?)
                    && point.position <= number(&source["latestVersion"])?, "backfill project and path lineage")?;
            }
            MeasurementOwner::Draft(stage, _, pin) => {
                let original: Value = serde_json::from_str(&pin.head).map_err(|_| invalid("draft measurement head"))?;
                require(prior.is_none() && head["id"].as_str() == Some(stage.lease.project_id.as_str())
                    && original["id"] != head["id"] && point.same_base(&Point::cursor(&original)?), "draft measurement base")?;
            }
        }
        if let Some(path) = point.path {
            let reference = wire(path);
            let edge = decode_project_path_node(&reference, &native_read(tx, owner, prior, &reference, now)?)?;
            require(point.edge(&edge)? == point, "scoped cursor path binding")?;
        } else {
            require(point == point.base(), "scoped base point")?;
        }
        // Scope includes these exact base/current refs even if another operation
        // previously activated a deduplicated derived row.
        for reference in [point.base_metadata, point.base_root, point.root] {
            native_read(tx, owner, prior, &wire(reference), now)?;
        }
        Ok(point)
    }

    pub(in crate::library) struct PrefixBackfill {
        build: String,
        current: Point,
        tip: Point,
        total: i64,
    }

    impl PrefixBackfill {
        /// Start once the caller has authenticated the snapshot/retained descriptor.
        /// Feed validated predecessors in chronological order, including redo.
        pub(in crate::library) fn start(tx: &Transaction<'_>, build: &MeasurementBuild, owner: MeasurementOwner<'_>,
            prior: Option<MeasurementPin<'_>>, head: &Value, now: RecordTime) -> Result<Self> {
            authorize(tx, build.id(), owner, now)?;
            if let MeasurementOwner::Pin(pin) = owner { pin.check(tx, head, now)?; }
            let selected = scope_point(tx, owner, prior, head, now)?;
            let tip = selected.tip(head, &mut |r| native_read(tx, owner, prior, r, now))?;
            Ok(Self { build: build.id.clone(), current: selected.base(), tip, total: 0 })
        }

        /// Resume from the exact committed edge in the migration/index job's
        /// checkpoint. The caller revalidates that this edge is on the saved tip's
        /// predecessor chain, using its authenticated path catalog.
        pub(in crate::library) fn resume(tx: &Transaction<'_>, build: &MeasurementBuild, owner: MeasurementOwner<'_>,
            prior: Option<MeasurementPin<'_>>, head: &Value, edge: &ProjectPathRecord, now: RecordTime) -> Result<Self> {
            let mut state = Self::start(tx, build, owner, prior, head, now)?;
            let raw = native_read(tx, owner, prior, edge.reference(), now)?;
            require(decode_project_path_node(edge.reference(), &raw)? == *edge, "scoped backfill checkpoint edge")?;
            let point = state.current.edge(edge)?;
            require(point.position <= state.tip.position && (point.position != state.tip.position || point == state.tip),
                "backfill checkpoint tip binding")?;
            let prefix = index::prefix(tx, &point, Some(build.id()))?;
            require(prefix.step == Some(typed(&edge.node().step, 6)?), "backfill checkpoint charge binding")?;
            state.current = point;
            state.total = prefix.total;
            Ok(state)
        }
    }

    /// Append one decoded edge to the chronological prefix index.
    pub(in crate::library) fn backfill_prefix(tx: &Transaction<'_>, state: &PrefixBackfill,
        edge: &ProjectPathRecord, bytes: u64) -> Result<PrefixBackfill> {
        let node = edge.node();
        let next = state.current.edge(edge)?;
        require(next.position == add(state.current.position, 1)? && next.position <= state.tip.position
            && (next.position != state.tip.position || next == state.tip)
            && node.parent_id == state.current.id.as_deref().unwrap_or(&state.current.base_id)
            && node.previous == state.current.path.map(wire), "backfill successor edge")?;
        let charge = counter(bytes)?;
        let total = add(state.total, charge)?;
        index::put_prefix(tx, &state.build, &next, index::Prefix { total, charge, step: Some(typed(&node.step, 6)?) })?;
        Ok(PrefixBackfill { build: state.build.clone(), current: next,
            tip: state.tip.clone(), total })
    }

    /// Seal complete prefix and selected cursor observations under the exact
    /// verified migration stage before the first live pin can exist.
    pub(in crate::library) fn finish_migration(tx: &Transaction<'_>, scope: &Scope, migration: &Activation,
        state: &PrefixBackfill, history_bytes: u64, now: RecordTime) -> Result<MeasurementBuild> {
        migration.check(tx, scope, now)?;
        let owner = MeasurementOwner::Stage(MeasurementStage { scope, lease: migration.stage(), seal: migration.seal() });
        let marker = authorize(tx, &state.build, owner, now)?;
        let head = migration.head();
        let selected = scope_point(tx, owner, None, head, now)?;
        let counts = index::cursor(tx, &selected, Some(&state.build))?.check(size(head)?)?;
        let directory = index::directory(tx, selected.root, Some(&state.build))?;
        index::prefix(tx, &selected, Some(&state.build))?;
        require(directory.map_or(0, tree::Link::count) == counts.pages && state.current == state.tip
            && marker.work.is_empty() && marker.writer.is_empty()
            && state.total == counter(history_bytes)? && index::prefix(tx, &state.tip, Some(&state.build))?.total == state.total,
            "unfinished migration measurements")?;
        Ok(MeasurementBuild { id: state.build.clone() })
    }

    struct SnapshotPage {
        at: Coord,
        page: RecordRef,
        positive: [Vec<u8>; 3],
        negative: [Vec<u8>; 3],
    }

    #[derive(Default)]
    struct Stream {
        forest: tree::Forest,
        metric: CursorMeasurements,
        pending: Vec<SnapshotPage>,
    }

    fn work(links: impl Iterator<Item = tree::Link>) -> Vec<u8> {
        links.flat_map(tree::Link::bytes).collect()
    }

    fn plane_stamp(id: &str, stream: &str, coord: &[u8], axis: usize, page: RecordRef, raw: &[u8]) -> Hash {
        digest(b"VSMEASURE_FRONTIER1", &[id.as_bytes(), stream.as_bytes(), coord, &[axis as u8], &ref_bytes(page), raw])
    }

    fn earlier_plane(tx: &Transaction<'_>, id: &str, stream: &str, at: Coord, axis: usize, page: RecordRef) -> Result<faces::Plane> {
        let key = tree::key(at);
        let (plane, stamp): (Vec<u8>, Vec<u8>) = tx.query_row(
            "SELECT plane,stamp FROM project_measure_frontier WHERE build=?1 AND stream=?2 AND coord=?3 AND axis=?4",
            params![id, stream, key.as_slice(), axis as i64], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional().map_err(db)?.ok_or_else(|| invalid("missing snapshot frontier plane"))?;
        require(stamp.as_slice() == plane_stamp(id, stream, &key, axis, page, &plane).as_slice(), "snapshot frontier digest")?;
        faces::unpack(&plane)
    }

    impl Stream {
        fn flush(&mut self, conn: &mut Connection, build: &MeasurementBuild, writer: &str, owner: MeasurementOwner<'_>,
            now: RecordTime) -> Result<()> {
            let tx = immediate(conn)?;
            let mut marker = authorize(&tx, build.id(), owner, now)?;
            require(marker.writer == writer && marker.work == work(self.forest.links()), "snapshot work fence")?;
            for page in self.pending.drain(..) {
                let key = tree::key(page.at);
                for axis in 0..3 {
                    let direction = axis * 2 + 1;
                    let at = neighbor(page.at, direction);
                    if !page.negative[axis].is_empty() {
                        if let Some(adjacent) = self.forest.lookup(&tx, at)? {
                            let a = faces::unpack(&page.negative[axis])?;
                            let b = earlier_plane(&tx, build.id(), writer, at, axis, adjacent)?;
                            self.metric.visible_faces = add(self.metric.visible_faces, -faces::seam(&a, &b, direction))?;
                        }
                    }
                    let plane = &page.positive[axis];
                    let stamp = plane_stamp(build.id(), writer, &key, axis, page.page, plane);
                    tx.execute("INSERT INTO project_measure_frontier VALUES(?1,?2,?3,?4,?5,?6)",
                        params![build.id(), writer, key.as_slice(), axis as i64, plane, stamp.as_slice()]).map_err(db)?;
                }
                self.forest.push(&tx, page.at, page.page)?;
            }
            marker.work = work(self.forest.links());
            save_marker(&tx, build.id(), &marker)?;
            tx.commit().map_err(db)
        }
    }

    /// Populate the cursor and adjacency indexes in one bounded pass. Navigation
    /// uses the same path when a historical cursor has no materialized row.
    pub(in crate::library) fn stream_cursor(conn: &mut Connection, build: &MeasurementBuild, owner: MeasurementOwner<'_>,
        prior: Option<MeasurementPin<'_>>, head: &Value,
        clock: impl Fn() -> Result<RecordTime>) -> Result<CursorMeasurements> {
        let extents = size(head)?;
        let point = {
            let tx = conn.transaction().map_err(db)?;
            let now = clock()?;
            let point = scope_point(&tx, owner, prior, head, now)?;
            point
        };
        let writer = {
            let tx = immediate(conn)?;
            let writer = start_work(&tx, build.id(), owner, clock()?)?;
            tx.commit().map_err(db)?;
            writer
        };
        let conn = RefCell::new(conn);
        let mut read = |r: &Value| {
            let mut conn = conn.borrow_mut();
            let tx = conn.transaction().map_err(db)?;
            native_read(&tx, owner, prior, r, clock()?)
        };
        let mut stream = Stream::default();
        let pages = walk_directory(&wire(point.root), &mut read, &mut |at, reference, read| {
            require(inside(at, extents), "snapshot page bounds")?;
            let page = read_page(reference, read)?;
            let faces = faces::PageFaces::new(&page);
            count_page(&mut stream.metric, &page, &faces)?;
            stream.pending.push(SnapshotPage { at, page: typed(reference, 3)?,
                positive: std::array::from_fn(|axis| faces.pack(axis * 2)),
                negative: std::array::from_fn(|axis| faces.pack(axis * 2 + 1)) });
            if stream.pending.len() == SNAPSHOT_BATCH { stream.flush(&mut conn.borrow_mut(), build, &writer, owner, clock()?)?; }
            Ok(())
        })?;
        if !stream.pending.is_empty() { stream.flush(&mut conn.borrow_mut(), build, &writer, owner, clock()?)?; }
        let counts = stream.metric.check(extents)?;
        require(counts.pages == counter(pages as u64)?, "directory length")?;
        let mut conn = conn.borrow_mut();
        let tx = immediate(&mut conn)?;
        let now = clock()?;
        let mut marker = authorize(&tx, build.id(), owner, now)?;
        if let Some(pin) = prior { pin_snapshot(&tx, pin.scope, pin.pin_id, now)?; }
        require(marker.writer == writer && marker.work == work(stream.forest.links()), "snapshot final frontier fence")?;
        let root = stream.forest.finish(&tx)?;
        require(root.map_or(0, tree::Link::count) == counts.pages, "snapshot directory count")?;
        index::put_directory(&tx, build.id(), point.root, root)?;
        index::put_cursor(&tx, build.id(), &point, counts)?;
        if let Some(root) = root { tree::hold(&tx, root, -1)?; }
        marker.work.clear();
        marker.writer.clear();
        save_marker(&tx, build.id(), &marker)?;
        tx.commit().map_err(db)?;
        Ok(counts)
    }

    /// Stage only the bounded, verified append change set, with immutable trie
    /// sharing. A metadata-only append writes cursor and prefix observations alone.
    pub(in crate::library) fn stage_append(conn: &mut Connection, build: &MeasurementBuild, stage: MeasurementStage<'_>,
        measured: &MeasuredTransition, clock: impl Fn() -> Result<RecordTime>) -> Result<()> {
        let append = measured.append.as_ref().ok_or_else(|| invalid("missing measured append"))?;
        require(stage.lease.stage_id == append.stage_id && stage.seal.root == append.stage_seal, "append index stage binding")?;
        let owner = MeasurementOwner::Stage(stage);
        let writer = {
            let tx = immediate(conn)?;
            let now = clock()?;

            let writer = start_work(&tx, build.id(), owner, now)?;
            tx.commit().map_err(db)?;
            writer
        };
        let mut root = append.tree;
        let mut held = None;
        for (ordinal, batch) in append.changes.chunks(APPEND_BATCH).enumerate() {
            let tx = immediate(conn)?;
            let now = clock()?;

            let mut marker = authorize(&tx, build.id(), owner, now)?;
            require(marker.writer == writer && marker.work == work(held.into_iter()), "append work fence")?;
            if ordinal == 0 {
                require(index::directory(&tx, append.prior.root, None)? == root, "append prior adjacency changed")?;
            }
            for change in batch {
                require(tree::lookup(&tx, root, change.at)? == change.before, "append scratch page membership")?;
                root = tree::set(&tx, root, change.at, change.after)?;
            }
            if let Some(root) = root { tree::hold(&tx, root, 1)?; }
            if let Some(old) = held { tree::hold(&tx, old, -1)?; }
            held = root;
            marker.work = work(held.into_iter());
            save_marker(&tx, build.id(), &marker)?;
            tx.commit().map_err(db)?;
        }
        let tx = immediate(conn)?;
        let now = clock()?;

        let mut marker = authorize(&tx, build.id(), owner, now)?;
        require(marker.writer == writer && marker.work == work(held.into_iter()), "append final frontier fence")?;
        if !append.changes.is_empty() {
            require(root.map_or(0, tree::Link::count) == measured.measurements.cursor.pages, "successor directory count")?;
            index::put_directory(&tx, build.id(), append.next.root, root)?;
            if let Some(held) = held { tree::hold(&tx, held, -1)?; }
        }
        index::put_cursor(&tx, build.id(), &append.next, measured.measurements.cursor)?;
        index::put_prefix(&tx, build.id(), &append.next, append.prefix)?;
        marker.work.clear();
        marker.writer.clear();
        save_marker(&tx, build.id(), &marker)?;
        tx.commit().map_err(db)?;
        Ok(())
    }
}

mod faces {
    //! Built-in, unmerged face estimate. Keep in sync with standardVoxelShape and
    //! voxelOcclusion.ts with no preview model or template inputs.

    use sha2::{Digest, Sha256};

    use super::{invalid, Hash, Result};
    use crate::library::project_store::codec::pages::DecodedPage;

    pub(super) const SIDES: std::ops::Range<usize> = 0..6;
    pub(super) const STRIDES: [usize; 3] = [1, 256, 16];
    const PLANE_CELLS: usize = 256;
    const SHAPE_BYTES: usize = 41;

    #[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
    pub(super) struct Shape {
        material: Hash,
        transparent: bool,
        full: bool,
        octants: u8,
        internal: u8,
        // For stairs the bits select exposed boundary octants; for other shapes
        // the value is either zero or one (at most one quad per direction).
        edges: [u8; 6],
    }

    fn stair_octants(facing: &str, turn: &str, top: bool) -> u8 {
        let mut occupied = 0;
        for index in 0..8 {
            let (x, y, z) = (index & 1 != 0, index & 2 != 0, index & 4 != 0);
            let (high, left) = match facing {
                "east" => (x, !z),
                "west" => (!x, z),
                "south" => (z, x),
                _ => (!z, !x),
            };
            let inner = left == turn.ends_with("left");
            let step = match (turn.starts_with("inner"), turn.starts_with("outer")) {
                (true, _) => high || inner,
                (_, true) => high && inner,
                _ => high,
            };
            if y == top || step { occupied |= 1 << index; }
        }
        occupied
    }

    impl Shape {
        fn stairs(&mut self, occupied: u8) {
            self.octants = occupied;
            for index in 0..8 {
                let bit = 1 << index;
                if occupied & bit == 0 { continue; }
                for direction in SIDES {
                    let axis = 1 << (direction / 2);
                    if (index & axis != 0) == (direction % 2 == 0) {
                        self.edges[direction] |= bit;
                    } else if occupied & (1 << (index ^ axis)) == 0 {
                        self.internal += 1;
                    }
                }
            }
        }

        fn resolve(state: &str) -> Self {
            if matches!(state, "minecraft:air" | "minecraft:cave_air" | "minecraft:void_air") {
                return Self::default();
            }
            let (id, props) = state.split_once('[').map_or((state, ""), |(id, props)| {
                (id, props.strip_suffix(']').unwrap_or(props))
            });
            let name = id.rsplit(':').next().unwrap_or(id);
            let mut shape = Self {
                material: Sha256::digest(id.as_bytes()).into(),
                transparent: ["glass", "leaves", "ice", "water"].iter().any(|part| id.contains(*part)),
                ..Self::default()
            };
            let form = props.replace(',', "&");
            let props = url::form_urlencoded::parse(form.as_bytes()).collect::<Vec<_>>();
            let prop = |key: &str| props.iter().find(|(name, _)| name.as_ref() == key).map(|(_, value)| value.as_ref());
            if id == "minecraft:redstone_wire" {
                shape.transparent = true;
                shape.internal = 1 + ["north", "south", "west", "east"].iter()
                    .filter(|side| matches!(prop(side), Some("side" | "up"))).count() as u8;
            } else if name.ends_with("_stairs") {
                shape.stairs(stair_octants(prop("facing").unwrap_or("north"),
                    prop("shape").unwrap_or("straight"), prop("half") == Some("top")));
            } else if name.ends_with("_slab") && prop("type") != Some("double") {
                shape.internal = 1;
                shape.edges = [1; 6];
                shape.edges[if prop("type") == Some("top") { 3 } else { 2 }] = 0;
            } else if matches!(id, "minecraft:lantern" | "minecraft:soul_lantern") {
                shape.transparent = true;
                shape.internal = 24;
                if prop("hanging") != Some("true") {
                    shape.internal -= 1;
                    shape.edges[3] = 1;
                }
            } else {
                shape.full = true;
                shape.edges = [1; 6];
            }
            shape
        }

        fn hides(self, owner: Self) -> bool {
            !self.transparent || (owner.transparent && owner.material == self.material)
        }

        fn hidden_by(self, neighbor: Self, direction: usize) -> u32 {
            let edge = self.edges[direction];
            if !neighbor.hides(self) { return 0; }
            if neighbor.full { return edge.count_ones(); }
            if self.octants == 0 || neighbor.octants == 0 { return 0; }
            let shift = 1 << (direction / 2);
            let coverage = if direction % 2 == 0 { neighbor.octants << shift } else { neighbor.octants >> shift };
            (edge & coverage).count_ones()
        }

        fn encode(self, out: &mut Vec<u8>) {
            out.extend_from_slice(&self.material);
            out.extend([u8::from(self.transparent) | (u8::from(self.full) << 1), self.octants, self.internal]);
            out.extend(self.edges);
        }

        fn decode(raw: &[u8]) -> Result<Self> {
            if raw.len() != SHAPE_BYTES || raw[32] > 3 || raw[34] > 48 {
                return Err(invalid("frontier shape"));
            }
            Ok(Self { material: raw[..32].try_into().unwrap(), transparent: raw[32] & 1 != 0,
                full: raw[32] & 2 != 0, octants: raw[33], internal: raw[34], edges: raw[35..].try_into().unwrap() })
        }
    }

    fn plane_index(direction: usize, offset: usize) -> usize {
        let edge = if direction % 2 == 0 { 15 } else { 0 };
        match direction / 2 {
            0 => offset * 16 + edge,
            1 => edge * 256 + offset,
            _ => (offset / 16) * 256 + edge * 16 + offset % 16,
        }
    }

    pub(super) struct PageFaces<'a> {
        page: &'a DecodedPage,
        shapes: Vec<Shape>,
    }

    impl<'a> PageFaces<'a> {
        pub(super) fn new(page: &'a DecodedPage) -> Self {
            let shapes = std::iter::once(Shape::default()).chain(page.palette().iter().map(|state| Shape::resolve(state))).collect();
            Self { page, shapes }
        }

        fn shape_at(&self, index: usize) -> Shape {
            self.shapes[usize::from(self.page.state_ids()[index])]
        }

        pub(super) fn isolated(&self) -> i64 {
            let mut faces = 0;
            for (index, &id) in self.page.state_ids().iter().enumerate() {
                if id == 0 { continue; }
                let shape = self.shapes[usize::from(id)];
                faces += u32::from(shape.internal);
                for direction in SIDES {
                    let edge = shape.edges[direction];
                    if edge == 0 { continue; }
                    let stride = STRIDES[direction / 2];
                    let coordinate = index / stride % 16;
                    let neighbor = if direction % 2 == 0 {
                        (coordinate != 15).then(|| index + stride)
                    } else {
                        (coordinate != 0).then(|| index - stride)
                    };
                    faces += edge.count_ones() - neighbor.map_or(0, |i| shape.hidden_by(self.shape_at(i), direction));
                }
            }
            i64::from(faces)
        }

        pub(super) fn plane(&self, direction: usize) -> Plane {
            std::array::from_fn(|offset| self.shape_at(plane_index(direction, offset)))
        }

        pub(super) fn pack(&self, direction: usize) -> Vec<u8> {
            // Material IDs are fixed-size digests, so a plane has a fixed byte
            // ceiling even if the page's state strings require ordered shards.
            let mut codes = vec![0; self.shapes.len()];
            let mut palette = Vec::new();
            let mut indices = Vec::with_capacity(PLANE_CELLS * 2);
            for offset in 0..PLANE_CELLS {
                let id = usize::from(self.page.state_ids()[plane_index(direction, offset)]);
                if id != 0 && codes[id] == 0 {
                    self.shapes[id].encode(&mut palette);
                    codes[id] = (palette.len() / SHAPE_BYTES) as u16;
                }
                indices.extend_from_slice(&codes[id].to_le_bytes());
            }
            if palette.is_empty() { return Vec::new(); }
            indices.extend(palette);
            indices
        }
    }

    pub(super) type Plane = [Shape; PLANE_CELLS];

    pub(super) fn unpack(raw: &[u8]) -> Result<Plane> {
        const CODES: usize = PLANE_CELLS * 2;
        if raw.is_empty() { return Ok([Shape::default(); PLANE_CELLS]); }
        if raw.len() < CODES || raw.len() > CODES + PLANE_CELLS * SHAPE_BYTES || (raw.len() - CODES) % SHAPE_BYTES != 0 {
            return Err(invalid("frontier plane size"));
        }
        let shapes = std::iter::once(Ok(Shape::default())).chain(raw[CODES..].chunks_exact(SHAPE_BYTES).map(Shape::decode))
            .collect::<Result<Vec<_>>>()?;
        let mut plane = [Shape::default(); PLANE_CELLS];
        for (shape, code) in plane.iter_mut().zip(raw[..CODES].chunks_exact(2)) {
            *shape = *shapes.get(usize::from(u16::from_le_bytes([code[0], code[1]]))).ok_or_else(|| invalid("frontier palette code"))?;
        }
        Ok(plane)
    }

    pub(super) fn plane(page: Option<&PageFaces<'_>>, direction: usize) -> Plane {
        page.map_or([Shape::default(); PLANE_CELLS], |page| page.plane(direction))
    }

    pub(super) fn seam(a: &Plane, b: &Plane, direction: usize) -> i64 {
        a.iter().zip(b).map(|(&a, &b)| i64::from(a.hidden_by(b, direction) + b.hidden_by(a, direction ^ 1))).sum()
    }
}

mod index {
    //! Derived rows are immutable while published. The build marker gives an
    //! entire backfill one constant-time visibility switch in the owner's CAS.

    use rusqlite::{params, OptionalExtension, Transaction};

    use super::{digest, invalid, ref_bytes, ref_from_bytes, require, tree, CursorMeasurements, Hash, Point, RecordRef, Result, MAX};
    use crate::library::database_error as db;

    const CURSOR: i32 = 1;
    const PREFIX: i32 = 2;
    const DIRECTORY: i32 = 3;
    const VERSION: u8 = 1;
    pub(super) const SCRATCH: i32 = 0;
    pub(super) const ACTIVE: i32 = 1;
    pub(super) const RETIRED: i32 = 2;

    pub(super) struct Marker {
        pub(super) kind: i32,
        pub(super) owner: String,
        pub(super) hash: Hash,
        pub(super) state: i32,
        pub(super) work: Vec<u8>,
        pub(super) writer: String,
    }

    impl Marker {
        pub(super) fn stamp(&self, id: &str) -> Hash {
            digest(b"VSMEASURE_BUILD1", &[id.as_bytes(), &self.kind.to_le_bytes(), &self.hash,
                &self.state.to_le_bytes(), &(self.owner.len() as u64).to_le_bytes(), self.owner.as_bytes(),
                &[self.writer.len() as u8], self.writer.as_bytes(), &self.work])
        }
    }

    pub(super) fn marker(tx: &Transaction<'_>, id: &str) -> Result<Marker> {
        let (kind, owner, hash, state, work, writer, stamp): (i32, String, Vec<u8>, i32, Vec<u8>, String, Vec<u8>) = tx.query_row(
            "SELECT owner_kind,owner_id,owner_hash,state,work,writer,stamp FROM project_measure_builds WHERE id=?1", [id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?))
            }).optional().map_err(db)?.ok_or_else(|| invalid("missing index build"))?;
        let hash = hash.try_into().map_err(|_| invalid("build owner hash length"))?;
        let marker = Marker { kind, owner, hash, state, work, writer };
        require(stamp.as_slice() == marker.stamp(id).as_slice() && marker.work.len() <= 193 * 64 && marker.work.len() % 64 == 0
            && (marker.writer.len() == 32 && state == SCRATCH || marker.writer.is_empty() && marker.work.is_empty()),
            "index build digest or frontier size")?;
        Ok(marker)
    }

    struct Fact {
        build: String,
        value: Vec<u8>,
        stamp: Vec<u8>,
    }

    impl Fact {
        fn stamp(&self, kind: i32, key: &[u8]) -> Hash {
            digest(b"VSMEASURE_FACT1", &[&kind.to_le_bytes(), self.build.as_bytes(),
                &(key.len() as u64).to_le_bytes(), key, &self.value])
        }
    }

    fn fact(tx: &Transaction<'_>, kind: i32, key: &[u8]) -> Result<Option<(Fact, i32)>> {
        let row = tx.query_row("SELECT build,value,stamp FROM project_measure_facts WHERE kind=?1 AND identity=?2",
            params![kind, key], |row| Ok(Fact { build: row.get(0)?, value: row.get(1)?, stamp: row.get(2)? }))
            .optional().map_err(db)?;
        let Some(fact) = row else { return Ok(None); };
        require(fact.stamp.as_slice() == fact.stamp(kind, key).as_slice(), "index row digest")?;
        let state = marker(tx, &fact.build)?.state;
        Ok(Some((fact, state)))
    }

    fn read(tx: &Transaction<'_>, kind: i32, key: &[u8], build: Option<&str>) -> Result<Vec<u8>> {
        let (fact, state) = fact(tx, kind, key)?.ok_or_else(|| invalid("missing point observation"))?;
        require(state == ACTIVE || state == SCRATCH && Some(fact.build.as_str()) == build, "inactive point observation")?;
        Ok(fact.value)
    }

    // A competing scratch writer owns its observation until abort/retirement.
    // An already-published exact observation can be reused without copying rows.
    fn put(tx: &Transaction<'_>, kind: i32, key: &[u8], build: &str, value: Vec<u8>) -> Result<bool> {
        require(marker(tx, build)?.state == SCRATCH, "index build no longer writable")?;
        if let Some((old, state)) = fact(tx, kind, key)? {
            require(old.value == value, "contradictory immutable observation")?;
            require(state == ACTIVE || state == SCRATCH && old.build == build, "point owned by another build")?;
            return Ok(false);
        }
        let fact = Fact { build: build.into(), value, stamp: Vec::new() };
        tx.execute("INSERT INTO project_measure_facts VALUES(?1,?2,?3,?4,?5)",
            params![kind, key, build, fact.value, fact.stamp(kind, key).as_slice()]).map_err(db)?;
        Ok(true)
    }

    fn unpack_counter(value: &[u8]) -> Result<i64> {
        let bytes = value.try_into().map_err(|_| invalid("index counter length"))?;
        let n = i64::from_le_bytes(bytes);
        require((0..=MAX).contains(&n), "index counter range")?;
        Ok(n)
    }

    fn cursor_key(point: &Point) -> Result<Vec<u8>> {
        let mut key = point.key()?;
        key.push(VERSION);
        Ok(key)
    }

    pub(super) fn cursor(tx: &Transaction<'_>, point: &Point, build: Option<&str>) -> Result<CursorMeasurements> {
        let raw = read(tx, CURSOR, &cursor_key(point)?, build)?;
        require(raw.len() == 32, "cursor observation length")?;
        Ok(CursorMeasurements { live_blocks: unpack_counter(&raw[..8])?, pages: unpack_counter(&raw[8..16])?,
            visible_faces: unpack_counter(&raw[16..24])?, entity_bytes: unpack_counter(&raw[24..])? })
    }

    pub(super) fn put_cursor(tx: &Transaction<'_>, build: &str, point: &Point, counts: CursorMeasurements) -> Result<()> {
        let value = [counts.live_blocks, counts.pages, counts.visible_faces, counts.entity_bytes].into_iter()
            .flat_map(i64::to_le_bytes).collect();
        put(tx, CURSOR, &cursor_key(point)?, build, value).map(|_| ())
    }

    #[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
    pub(super) struct Prefix {
        pub(super) total: i64,
        pub(super) charge: i64,
        pub(super) step: Option<RecordRef>,
    }

    fn check_prefix(point: &Point, prefix: Prefix) -> Result<()> {
        require(point.position > 0 && (0..=MAX).contains(&prefix.total)
            && (0..=prefix.total).contains(&prefix.charge), "prefix and edge charge")
    }

    pub(super) fn prefix(tx: &Transaction<'_>, point: &Point, build: Option<&str>) -> Result<Prefix> {
        if point.position == 0 { return Ok(Prefix::default()); }
        let raw = read(tx, PREFIX, &point.key()?, build)?;
        require(raw.len() == 54, "prefix observation length")?;
        let result = Prefix { total: unpack_counter(&raw[..8])?, charge: unpack_counter(&raw[8..16])?, step: Some(ref_from_bytes(&raw[16..], 6)?) };
        check_prefix(point, result)?;
        Ok(result)
    }

    pub(super) fn put_prefix(tx: &Transaction<'_>, build: &str, point: &Point, prefix: Prefix) -> Result<()> {
        check_prefix(point, prefix)?;
        let step = prefix.step.ok_or_else(|| invalid("missing charged step address"))?;
        let mut raw = prefix.total.to_le_bytes().to_vec();
        raw.extend_from_slice(&prefix.charge.to_le_bytes());
        raw.extend_from_slice(&ref_bytes(step));
        put(tx, PREFIX, &point.key()?, build, raw).map(|_| ())
    }

    fn directory_key(root: RecordRef) -> [u8; 39] {
        let mut key = [0; 39];
        key[0] = VERSION;
        key[1..].copy_from_slice(&ref_bytes(root));
        key
    }

    pub(super) fn directory(tx: &Transaction<'_>, root: RecordRef, build: Option<&str>) -> Result<Option<tree::Link>> {
        let raw = read(tx, DIRECTORY, &directory_key(root), build)?;
        decode_directory(&raw)
    }

    fn decode_directory(raw: &[u8]) -> Result<Option<tree::Link>> {
        if raw.is_empty() { Ok(None) } else { tree::Link::decode(raw).map(Some) }
    }

    pub(super) fn put_directory(tx: &Transaction<'_>, build: &str, root: RecordRef, link: Option<tree::Link>) -> Result<()> {
        if put(tx, DIRECTORY, &directory_key(root), build, link.map_or_else(Vec::new, |link| link.bytes().to_vec()))? {
            if let Some(link) = link { tree::hold(tx, link, 1)?; }
        }
        Ok(())
    }

    fn retire(tx: &Transaction<'_>, kind: i32, key: &[u8], state: i32) -> Result<bool> {
        let Some((fact, current)) = fact(tx, kind, key)? else { return Ok(false); };
        require(current == state, "index row retirement state")?;
        if kind == DIRECTORY {
            if let Some(link) = decode_directory(&fact.value)? { tree::hold(tx, link, -1)?; }
        }
        tx.execute("DELETE FROM project_measure_facts WHERE kind=?1 AND identity=?2", params![kind, key]).map_err(db)?;
        Ok(true)
    }

    /// Maintenance calls this only under its current global liveness fence.
    pub(in crate::library) fn retire_directory(tx: &Transaction<'_>, root: &RecordRef) -> Result<bool> {
        retire(tx, DIRECTORY, &directory_key(*root), ACTIVE)
    }

    pub(in crate::library) fn collect_adjacency(tx: &Transaction<'_>, limit: u32) -> Result<u32> {
        tree::collect(tx, limit)
    }

    pub(super) fn retire_facts(tx: &Transaction<'_>, id: &str, limit: u32) -> Result<u32> {
        let mut removed = 0;
        for _ in 0..limit {
            let row: Option<(i32, Vec<u8>)> = tx.query_row(
                "SELECT kind,identity FROM project_measure_facts WHERE build=?1 ORDER BY kind,identity LIMIT 1", [id],
                |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(db)?;
            let Some((kind, key)) = row else { break; };
            retire(tx, kind, &key, RETIRED)?;
            removed += 1;
        }
        Ok(removed)
    }
}

mod tree {
    //! Compressed immutable coordinate trie. Inline branch commitments authenticate
    //! negative lookups without walking an overlay chain or trusting a missing row.

    use rusqlite::{params, OptionalExtension, Transaction};

    use super::{digest, invalid, ref_bytes, ref_from_bytes, Coord, Hash, RecordRef, Result};
    use crate::library::{database_error as db, MAX_GENERATION};

    type Key = [u8; 24];
    const BITS: u8 = 192;
    const LINK_BYTES: usize = 64;

    pub(super) fn key(coords: Coord) -> Key {
        let mut key = [0; 24];
        for (axis, coord) in coords.into_iter().enumerate() {
            let signed_order = (coord as u64) ^ (1 << 63);
            key[axis * 8..axis * 8 + 8].copy_from_slice(&signed_order.to_be_bytes());
        }
        key
    }

    fn split(a: Key, b: Key) -> u8 {
        for (index, (a, b)) in a.into_iter().zip(b).enumerate() {
            if a != b { return (index * 8 + (a ^ b).leading_zeros() as usize) as u8; }
        }
        BITS
    }

    fn right(key: Key, bit: u8) -> bool {
        key[usize::from(bit / 8)] & (128 >> (bit % 8)) != 0
    }

    #[derive(Clone, Copy, Debug, Eq, PartialEq)]
    pub(super) struct Link {
        pub(super) hash: Hash,
        min: Key,
        count: i64,
    }

    impl Link {
        pub(super) fn count(self) -> i64 { self.count }

        pub(super) fn bytes(self) -> [u8; LINK_BYTES] {
            let mut raw = [0; LINK_BYTES];
            raw[..32].copy_from_slice(&self.hash);
            raw[32..56].copy_from_slice(&self.min);
            raw[56..].copy_from_slice(&self.count.to_le_bytes());
            raw
        }

        pub(super) fn decode(raw: &[u8]) -> Result<Self> {
            if raw.len() != LINK_BYTES { return Err(invalid("adjacency link length")); }
            let count = i64::from_le_bytes(raw[56..].try_into().unwrap());
            if !(1..=MAX_GENERATION as i64).contains(&count) { return Err(invalid("adjacency page count")); }
            Ok(Self { hash: raw[..32].try_into().unwrap(), min: raw[32..56].try_into().unwrap(), count })
        }
    }

    enum Node {
        Leaf(Key, RecordRef),
        Branch(u8, [Link; 2]),
    }

    fn decode(raw: &[u8]) -> Result<Node> {
        match (raw.first(), raw.len()) {
            (Some(0), 63) => Ok(Node::Leaf(raw[1..25].try_into().unwrap(), ref_from_bytes(&raw[25..], 3)?)),
            (Some(1), 130) => {
                let bit = raw[1];
                let a = Link::decode(&raw[2..66])?;
                let b = Link::decode(&raw[66..])?;
                if bit >= BITS || a.min >= b.min || split(a.min, b.min) != bit || a.hash == b.hash {
                    return Err(invalid("adjacency branch ordering"));
                }
                Ok(Node::Branch(bit, [a, b]))
            }
            _ => Err(invalid("adjacency node shape")),
        }
    }

    fn body(tx: &Transaction<'_>, hash: Hash) -> Result<Vec<u8>> {
        let raw: Vec<u8> = tx.query_row("SELECT body FROM project_measure_nodes WHERE hash=?1", [hash.as_slice()], |r| r.get(0))
            .optional().map_err(db)?.ok_or_else(|| invalid("missing adjacency node"))?;
        if digest(b"VSMEASURE_NODE1", &[&raw]) != hash { return Err(invalid("adjacency node digest")); }
        Ok(raw)
    }

    fn read(tx: &Transaction<'_>, link: Link, from: u8) -> Result<Node> {
        let node = decode(&body(tx, link.hash)?)?;
        let valid = match node {
            Node::Leaf(at, _) => at == link.min && link.count == 1,
            Node::Branch(bit, [a, b]) => bit >= from && link.min == a.min && a.count.checked_add(b.count) == Some(link.count),
        };
        if !valid { return Err(invalid("adjacency parent commitment")); }
        Ok(node)
    }

    pub(super) fn lookup(tx: &Transaction<'_>, root: Option<Link>, coords: Coord) -> Result<Option<RecordRef>> {
        let sought = key(coords);
        let mut link = root;
        let mut from = 0;
        while let Some(current) = link {
            match read(tx, current, from)? {
                Node::Leaf(at, page) => return Ok((at == sought).then_some(page)),
                Node::Branch(bit, children) => {
                    if split(sought, current.min) < bit { return Ok(None); }
                    link = Some(children[usize::from(right(sought, bit))]);
                    from = bit + 1;
                }
            }
        }
        Ok(None)
    }

    pub(super) fn hold(tx: &Transaction<'_>, link: Link, change: i32) -> Result<()> {
        let count = tx.execute("UPDATE project_measure_nodes SET refs=refs+?2 WHERE hash=?1 AND typeof(refs+?2)='integer' AND refs+?2 >= 0",
            params![link.hash.as_slice(), change]).map_err(db)?;
        if count != 1 { return Err(invalid("adjacency reference accounting")); }
        Ok(())
    }

    fn store(tx: &Transaction<'_>, min: Key, count: i64, raw: &[u8], children: &[Link]) -> Result<Link> {
        let hash = digest(b"VSMEASURE_NODE1", &[raw]);
        if tx.execute("INSERT INTO project_measure_nodes VALUES(?1,?2,0) ON CONFLICT(hash) DO NOTHING",
            params![hash.as_slice(), raw]).map_err(db)? == 1 {
            for &child in children { hold(tx, child, 1)?; }
        } else if body(tx, hash)? != raw {
            return Err(invalid("adjacency digest collision"));
        }
        Ok(Link { hash, min, count })
    }

    pub(super) fn leaf(tx: &Transaction<'_>, at: Key, page: RecordRef) -> Result<Link> {
        let mut raw = [0; 63];
        raw[1..25].copy_from_slice(&at);
        raw[25..].copy_from_slice(&ref_bytes(page));
        store(tx, at, 1, &raw, &[])
    }

    fn branch(tx: &Transaction<'_>, a: Link, b: Link) -> Result<Link> {
        let bit = split(a.min, b.min);
        if bit == BITS || a.min >= b.min { return Err(invalid("adjacency join order")); }
        let count = a.count.checked_add(b.count).filter(|n| *n <= MAX_GENERATION as i64)
            .ok_or_else(|| invalid("adjacency count overflow"))?;
        let mut raw = [0; 130];
        raw[..2].copy_from_slice(&[1, bit]);
        raw[2..66].copy_from_slice(&a.bytes());
        raw[66..].copy_from_slice(&b.bytes());
        store(tx, a.min, count, &raw, &[a, b])
    }

    pub(super) fn set(tx: &Transaction<'_>, root: Option<Link>, coords: Coord, page: Option<RecordRef>) -> Result<Option<Link>> {
        let at = key(coords);
        let leaf = page.map(|page| leaf(tx, at, page)).transpose()?;
        let mut chain = Vec::new();
        let mut current = root;
        let mut from = 0;
        while let Some(link) = current {
            let node = read(tx, link, from)?;
            let bit = match node {
                Node::Leaf(other, _) if other == at => { current = None; break; }
                Node::Leaf(..) => BITS,
                Node::Branch(bit, _) => bit,
            };
            let diverge = split(at, link.min);
            if diverge < bit {
                if leaf.is_none() { return Err(invalid("adjacency removal of absent page")); }
                chain.push((link, right(at, diverge)));
                current = None;
                break;
            }
            let Node::Branch(_, children) = node else { return Err(invalid("adjacency branch")); };
            let side = usize::from(right(at, bit));
            chain.push((children[side ^ 1], side == 1));
            current = Some(children[side]);
            from = bit + 1;
        }
        if current.is_some() || root.is_none() && leaf.is_none() { return Err(invalid("adjacency replacement")); }
        let root = chain.into_iter().rev().try_fold(leaf, |changed, (other, on_right)| -> Result<Option<Link>> {
            Ok(Some(match changed {
                None => other,
                Some(changed) if on_right => branch(tx, other, changed)?,
                Some(changed) => branch(tx, changed, other)?,
            }))
        })?;
        Ok(root)
    }

    /// The sorted frontier stack has at most one pending join per coordinate bit.
    /// Each item holds one SQL reference while it can outlive a batch transaction.
    #[derive(Default)]
    pub(super) struct Forest {
        left: Vec<(u8, Link)>,
        last: Option<Link>,
        last_key: Option<Key>,
    }

    impl Forest {
        pub(super) fn lookup(&self, tx: &Transaction<'_>, coords: Coord) -> Result<Option<RecordRef>> {
            let sought = key(coords);
            let at = self.left.partition_point(|(_, link)| link.min <= sought);
            let root = self.last.filter(|link| link.min <= sought)
                .or_else(|| at.checked_sub(1).map(|i| self.left[i].1));
            lookup(tx, root, coords)
        }

        pub(super) fn push(&mut self, tx: &Transaction<'_>, coords: Coord, page: RecordRef) -> Result<()> {
            let at = key(coords);
            let leaf = leaf(tx, at, page)?;
            hold(tx, leaf, 1)?;
            if let (Some(previous), Some(mut tail)) = (self.last_key, self.last) {
                if previous >= at { return Err(invalid("snapshot adjacency order")); }
                let bit = split(previous, at);
                while self.left.last().is_some_and(|&(older, _)| older >= bit) {
                    let (_, a) = self.left.pop().unwrap();
                    tail = Self::join(tx, a, tail)?;
                }
                self.left.push((bit, tail));
            }
            self.last = Some(leaf);
            self.last_key = Some(at);
            Ok(())
        }

        fn join(tx: &Transaction<'_>, a: Link, b: Link) -> Result<Link> {
            let parent = branch(tx, a, b)?;
            hold(tx, parent, 1)?;
            hold(tx, a, -1)?;
            hold(tx, b, -1)?;
            Ok(parent)
        }

        pub(super) fn finish(&mut self, tx: &Transaction<'_>) -> Result<Option<Link>> {
            while let (Some((_, a)), Some(b)) = (self.left.pop(), self.last) {
                self.last = Some(Self::join(tx, a, b)?);
            }
            Ok(self.last)
        }

        pub(super) fn links(&self) -> impl Iterator<Item = Link> + '_ {
            self.left.iter().map(|&(_, link)| link).chain(self.last)
        }
    }

    /// Bounded removal of unreachable derived trie nodes. Each removal may make
    /// its direct children eligible for the next iteration.
    pub(super) fn collect(tx: &Transaction<'_>, limit: u32) -> Result<u32> {
        let mut removed = 0;
        for _ in 0..limit {
            let hash: Option<Vec<u8>> = tx.query_row("SELECT hash FROM project_measure_nodes WHERE refs=0 ORDER BY hash LIMIT 1",
                [], |r| r.get(0)).optional().map_err(db)?;
            let Some(hash) = hash else { break; };
            let hash: Hash = hash.try_into().map_err(|_| invalid("adjacency node hash length"))?;
            let node = decode(&body(tx, hash)?)?;
            tx.execute("DELETE FROM project_measure_nodes WHERE hash=?1 AND refs=0", [hash.as_slice()]).map_err(db)?;
            if let Node::Branch(_, children) = node {
                for child in children { hold(tx, child, -1)?; }
            }
            removed += 1;
        }
        Ok(removed)
    }
}

pub(in crate::library) mod geometry {
    //! Typed directory edges and occupancy used for resize and checkpoint bounds.

    use serde::Deserialize;
    use serde_json::{json, Value};

    use crate::library::project_store::frames::{hash_hex, RecordRef};
    use crate::library::project_store::codec::history::{HistoryPageSide, HistoryStep};
    use crate::library::project_store::codec::pages::{read_page, walk_directory, DecodedPage, ScopedRecordReader};

    type Result<T> = std::result::Result<T, String>;
    type Point = [i64; 3];
    const PAGE_SIZE: i64 = 16;
    const MAX_SAFE: i64 = (1 << 53) - 1;
    const MAX_INDEX_BYTES: usize = 64 * 1024 * 1024;
    const INDEX_BYTES_PER_PAGE: usize = 512;
    const DIRECTORY_TYPE: u16 = 2;
    const PAGE_TYPE: u16 = 3;
    const AIR: &str = "minecraft:air";

    fn invalid(field: &str) -> String {
        format!("Invalid project record geometry {field}.")
    }

    fn typed_ref(value: &Value, record_type: u16) -> Result<RecordRef> {
        let reference = RecordRef::deserialize(value).map_err(|_| invalid("record reference"))?;
        if reference.record_type != record_type || reference.raw_bytes == 0 {
            return Err(invalid("record reference type or length"));
        }
        reference.validate()?;
        Ok(reference)
    }

    fn wire(reference: RecordRef) -> Value {
        json!({ "type": reference.record_type, "hash": hash_hex::encode(&reference.hash), "rawBytes": reference.raw_bytes })
    }

    fn size(value: &Value) -> Result<Point> {
        let mut size = [0; 3];
        for (extent, axis) in size.iter_mut().zip(["width", "height", "length"]) {
            *extent = value[axis]
                .as_f64()
                .filter(|n| (1.0..=MAX_SAFE as f64).contains(n) && n.fract() == 0.0)
                .ok_or_else(|| invalid("local project size"))? as i64;
        }
        Ok(size)
    }

    fn origin(coords: Point) -> Result<Point> {
        let mut point = [0; 3];
        for (out, coord) in point.iter_mut().zip(coords) {
            *out = coord.checked_mul(PAGE_SIZE)
                .filter(|value| (-MAX_SAFE..=MAX_SAFE).contains(value))
                .ok_or_else(|| invalid("page origin"))?;
        }
        Ok(point)
    }

    fn position(first: Point, index: usize) -> Point {
        // Origins are validated signed safe multiples of 16, and index < 4096.
        [
            first[0] + (index & 15) as i64,
            first[1] + (index >> 8) as i64,
            first[2] + ((index >> 4) & 15) as i64,
        ]
    }

    fn inside(point: Point, size: Point) -> bool {
        (0..3).all(|axis| (0..size[axis]).contains(&point[axis]))
    }

    fn require_inside(point: Point, size: Point, role: &str) -> Result<()> {
        inside(point, size).then_some(()).ok_or_else(|| {
            invalid(&format!("{role} outside local project size at {},{},{}", point[0], point[1], point[2]))
        })
    }

    fn add_unsigned(before: u64, added: u64, field: &str) -> Result<u64> {
        before.checked_add(added).filter(|&count| count <= MAX_SAFE as u64).ok_or_else(|| invalid(field))
    }

    #[derive(Debug)]
    pub(in crate::library) struct Occupancy {
        pub(in crate::library) root: RecordRef,
        pub(in crate::library) size: Point,
        pub(in crate::library) pages: u64,
        pub(in crate::library) live_blocks: u64,
        pub(in crate::library) entity_bytes: u64,
    }

    impl Occupancy {
        pub(in crate::library) fn root(&self) -> Value { wire(self.root) }
        pub(in crate::library) fn size(&self) -> Point { self.size }
        pub(in crate::library) fn pages(&self) -> u64 { self.pages }
        pub(in crate::library) fn live_blocks(&self) -> u64 { self.live_blocks }
        pub(in crate::library) fn entity_bytes(&self) -> u64 { self.entity_bytes }
    }

    /// Read occupancy for a base checkpoint or shrink. Publication never compares this to an index build.
    pub(in crate::library) fn read_occupancy(
        root: &Value,
        project_size: &Value,
        read: &mut ScopedRecordReader<'_>,
    ) -> Result<Occupancy> {
        let mut counts = Occupancy {
            root: typed_ref(root, DIRECTORY_TYPE)?,
            size: size(project_size)?,
            pages: 0,
            live_blocks: 0,
            entity_bytes: 0,
        };
        let count = walk_directory(root, read, &mut |coords, reference, read| {
            let first = origin(coords)?;
            require_inside(first, counts.size, "base page")?;
            let page = read_page(reference, read)?;
            for (index, id) in page.state_ids().iter().enumerate() {
                if *id == 0 {
                    continue;
                }
                let point = position(first, index);
                require_inside(point, counts.size, "base page")?;
            }
            counts.live_blocks = add_unsigned(counts.live_blocks, page.non_empty_count() as u64, "base block count")?;
            counts.entity_bytes = add_unsigned(counts.entity_bytes, page.entity_bytes() as u64, "base entity bytes")?;
            Ok(())
        })?;
        counts.pages = count as u64;
        Ok(counts)
    }

    pub(in crate::library) struct ProjectRecordGeometryInput<'a, 'step> {
        pub(in crate::library) prior_root: &'a Value,
        pub(in crate::library) prior_size: &'a Value,
        pub(in crate::library) target_size: &'a Value,
        pub(in crate::library) step: &'step HistoryStep,
    }

    #[derive(Debug)]
    pub(in crate::library) struct ProjectRecordTouchedPage {
        pub(in crate::library) coords: Point,
        before: Option<RecordRef>,
        after: Option<RecordRef>,
    }

    impl ProjectRecordTouchedPage {
        pub(in crate::library) fn before(&self) -> Option<Value> { self.before.map(wire) }
        pub(in crate::library) fn after(&self) -> Option<Value> { self.after.map(wire) }
    }

    #[derive(Debug)]
    pub(in crate::library) struct ProjectRecordGeometry<'step> {
        step: &'step HistoryStep,
        pub(in crate::library) prior_root: Value,
        pub(in crate::library) root: Value,
        pub(in crate::library) prior_size: Point,
        pub(in crate::library) target_size: Point,
        pub(in crate::library) touched_pages: Vec<ProjectRecordTouchedPage>,
        pub(in crate::library) live_block_delta: i64,
        pub(in crate::library) page_delta: i64,
        pub(in crate::library) entity_bytes_delta: i64,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(in crate::library) struct ProjectRecordWrite<'a> {
        pub(in crate::library) position: Point,
        pub(in crate::library) state: &'a str,
        pub(in crate::library) entity: Option<&'a [u8]>,
    }

    impl ProjectRecordGeometry<'_> {
        pub(in crate::library) fn step(&self) -> &HistoryStep { self.step }

        /// S1 first-write order, including explicit air on removal.
        pub(in crate::library) fn net_writes(&self) -> impl ExactSizeIterator<Item = ProjectRecordWrite<'_>> + '_ {
            self.ordered_writes(true)
        }

        /// Same order as net_writes, with the prior state and original entity bytes.
        pub(in crate::library) fn before_writes(&self) -> impl ExactSizeIterator<Item = ProjectRecordWrite<'_>> + '_ {
            self.ordered_writes(false)
        }

        fn ordered_writes(&self, after: bool) -> impl ExactSizeIterator<Item = ProjectRecordWrite<'_>> + '_ {
            self.step.order().iter().map(move |order| {
                // History verifies every ordinal and index; geometry has bound
                // both sides of every effective write to the local extents.
                let page = &self.step.pages()[order.page_ordinal as usize];
                let index = order.local_index;
                let side = if after { &page.after } else { &page.before };
                let (state, entity) = history_cell(side.as_ref(), index);
                ProjectRecordWrite { position: page.position(index).expect("verified write position"), state: state.unwrap_or(AIR), entity }
            })
        }
    }

    fn history_cell(page: Option<&HistoryPageSide>, index: u16) -> (Option<&str>, Option<&[u8]>) {
        (page.and_then(|page| page.state_at(index)), page.and_then(|page| page.entity_at(index)))
    }

    fn decoded_cell(page: Option<&DecodedPage>, index: usize) -> (Option<&str>, Option<&[u8]>) {
        let Some(page) = page else { return (None, None) };
        let state = page.state_at(index).filter(|state| *state != AIR);
        (state, page.entity_at(index))
    }

    /// Bind the row set named by the step. Both directory readers check canonical
    /// ordering. Hash the unchanged rows in that order to avoid buffering cold pages.
    fn edges(root: &Value, slots: &mut [ProjectRecordTouchedPage], after: bool, read: &mut ScopedRecordReader<'_>)
        -> Result<[u8; 32]> {
        use sha2::{Digest, Sha256};
        let mut cold = Sha256::new();
        walk_directory(root, read, &mut |coords, wire, _| {
            let page = typed_ref(wire, PAGE_TYPE)?;
            if let Ok(i) = slots.binary_search_by_key(&coords, |slot| slot.coords) {
                if after { slots[i].after = Some(page); } else { slots[i].before = Some(page); }
            } else {
                for axis in coords { cold.update(axis.to_le_bytes()); }
                cold.update(page.hash);
                cold.update(page.raw_bytes.to_le_bytes());
            }
            Ok(())
        })?;
        Ok(cold.finalize().into())
    }

    pub(in crate::library) fn verify_project_record_geometry<'step>(
        input: ProjectRecordGeometryInput<'_, 'step>, claimed_root: &Value,
        read_prior: &mut ScopedRecordReader<'_>, read_result: &mut ScopedRecordReader<'_>,
    ) -> Result<ProjectRecordGeometry<'step>> {
        let prior = typed_ref(input.prior_root, DIRECTORY_TYPE)?;
        let next = typed_ref(claimed_root, DIRECTORY_TYPE)?;
        let prior_size = size(input.prior_size)?;
        let target_size = size(input.target_size)?;
        let step = input.step;
        if step.pages().len() > MAX_INDEX_BYTES / INDEX_BYTES_PER_PAGE {
            return Err(invalid("touched-page index budget"));
        }
        let mut touched_pages = step.pages().iter().map(|change| ProjectRecordTouchedPage {
            coords: change.coords, before: None, after: None,
        }).collect::<Vec<_>>();
        touched_pages.sort_unstable_by_key(|page| page.coords);
        if touched_pages.is_empty() {
            if prior != next { return Err(invalid("metadata-only directory change")); }
        } else if edges(input.prior_root, &mut touched_pages, false, read_prior)?
                != edges(claimed_root, &mut touched_pages, true, read_result)? {
            return Err(invalid("untouched directory rows"));
        }
        let mut page_delta = 0;
        let mut entity_bytes_delta = 0;
        let mut live_block_delta = 0;
        for change in step.pages() {
            let slot = &touched_pages[touched_pages.binary_search_by_key(&change.coords, |page| page.coords).unwrap()];
            let before = slot.before().map(|r| read_page(&r, read_prior)).transpose()?;
            let after = slot.after().map(|r| read_page(&r, read_result)).transpose()?;
            page_delta += after.is_some() as i64 - before.is_some() as i64;
            let entities = |page: &DecodedPage| page.entity_bytes() as i64;
            entity_bytes_delta += after.as_ref().map_or(0, entities) - before.as_ref().map_or(0, entities);
            let occupied = |page: &DecodedPage| page.non_empty_count() as i64;
            live_block_delta += after.as_ref().map_or(0, occupied) - before.as_ref().map_or(0, occupied);
            let first = origin(change.coords)?;
            for &index in &change.changed_indices {
                let point = position(first, index as usize);
                require_inside(point, target_size, "successor cell")?;
                if decoded_cell(before.as_ref(), index as usize) != history_cell(change.before.as_ref(), index)
                    || decoded_cell(after.as_ref(), index as usize) != history_cell(change.after.as_ref(), index) {
                    return Err(invalid("changed cell address"));
                }
            }
        }
        if live_block_delta != step.added() as i64 - step.removed() as i64 {
            return Err(invalid("step occupancy delta"));
        }
        Ok(ProjectRecordGeometry { step, prior_root: wire(prior), root: wire(next), prior_size, target_size,
            touched_pages, live_block_delta, page_delta, entity_bytes_delta })
    }
}
