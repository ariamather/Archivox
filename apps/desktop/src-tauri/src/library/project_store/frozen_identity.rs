// Included by catalog::ingest. Only native migration activation can create
// these exceptions to the strict base and frozen path identity checks.
use super::*;
use crate::library::project_store::{
    canonical::canonical_json,
    codec::path::reencode_project_path_ref,
    migration::{FrozenCatalogBinding, FrozenReceipt},
};
use std::collections::HashMap;

struct OwnerEvidence {
    base: Base,
    capture: Hash,
    receipt: FrozenReceipt,
    title: String,
}

/// Collected once per actual owner in the read snapshot. Nothing from this
/// inventory is serialized into a published head or accepted from the bridge.
pub(in crate::library) struct FrozenOwners {
    base: Base,
    descriptor: Value,
    owners: HashMap<i64, Option<OwnerEvidence>>,
}

impl FrozenOwners {
    pub(in crate::library) fn observe_base(tx: &Transaction<'_>, head: &Value, descriptor: Value,
        cancel: &impl Fn() -> Result<()>) -> Result<Self> {
        let base = Base::read(&head["baseId"], &head["refs"]["base"], &head["refs"]["baseMetadata"])?;
        let mut inventory = Self { base, descriptor, owners: HashMap::new() };
        if let Some((kind, Some(owner))) = identity(tx, Identity::Base, &inventory.base.id)? {
            require(kind == Identity::Base, "frozen base reservation kind")?;
            inventory.observe(tx, owner, cancel)?;
        }
        Ok(inventory)
    }

    pub(in crate::library) fn observe_node(&mut self, tx: &Transaction<'_>, id: &str,
        cancel: &impl Fn() -> Result<()>) -> Result<()> {
        if let Some((kind, Some(owner))) = identity(tx, Identity::Node, id)? {
            require(kind == Identity::Node, "frozen node reservation kind")?;
            self.observe(tx, owner, cancel)?;
        }
        Ok(())
    }

    fn observe(&mut self, tx: &Transaction<'_>, owner: i64, cancel: &impl Fn() -> Result<()>) -> Result<()> {
        if self.owners.contains_key(&owner) { return Ok(()); }
        let original = read_build(tx, owner)?;
        let source = &original.progress.source;
        let capture = frozen_owner(&original, &self.base)?;
        let evidence = if source.base == self.base { None } else {
            let receipt = FrozenReceipt::read(tx, FrozenCatalogBinding {
                project: &source.project_id, stage_id: &source.op_id, capture, anchor: source.snapshot,
                base_id: &source.base.id, root: source.base.root, metadata: source.base.metadata,
                latest: source.latest, tip: source.tip, cursor: source.cursor, cursor_node: source.cursor_node,
                generation: source.origin.revision,
            })?;
            let title = receipt.initial_title(tx, cancel, |title| {
                let mut projected = self.descriptor.clone();
                projected["title"] = Value::String(title.into());
                let raw = canonical_json(&projected)?;
                let reference = RecordRef { record_type: 10, raw_bytes: raw.len() as u32,
                    hash: digest(b"VSREC1", &[&10u16.to_le_bytes(), &raw]) };
                Ok(reference == source.base.metadata)
            })?;
            Some(OwnerEvidence { base: source.base.clone(), capture, receipt, title })
        };
        self.owners.insert(owner, evidence);
        Ok(())
    }

    fn evidence(&self, tx: &Transaction<'_>, local: &Build, owner: &Build) -> Result<&OwnerEvidence> {
        let evidence = self.owners.get(&owner.id).and_then(Option::as_ref)
            .ok_or_else(|| invalid("missing verified frozen owner"))?;
        require(local.progress.source.base == self.base && owner.progress.source.base == evidence.base
            && frozen_owner(owner, &self.base)? == evidence.capture, "verified frozen owner changed")?;
        evidence.receipt.recheck(tx)?;
        Ok(evidence)
    }

    pub(super) fn check_observed_owner(&self, owner: i64) -> Result<()> {
        require(self.owners.contains_key(&owner), "frozen owner appeared after verification")
    }

    pub(super) fn save_base(&self, tx: &Transaction<'_>, local: &Build, owner: &Build) -> Result<()> {
        self.evidence(tx, local, owner)?;
        let refs = VariantRefs { local: self.base.metadata, owner: owner.progress.source.base.metadata };
        save_variant(tx, local, owner, Identity::Base, &self.base.id, &refs)
    }

    pub(super) fn save_node(&self, tx: &Transaction<'_>, local: &Build, owner: &Build, point: &Point,
        record: &ProjectPathRecord, step: &HistoryStep) -> Result<()> {
        let evidence = self.evidence(tx, local, owner)?;
        let mut projected = record.node().clone();
        require(projected.retitle_count == 0 && self.descriptor["title"].as_str() == Some(projected.title.as_str())
            && step.metadata().entry.as_ref().is_none_or(|entry| entry.title.is_none()), "frozen path before first retitle")?;

        // Every earlier local point was already admitted in parent order. The
        // local path audit binds these references to that same parent chain.
        let ancestor = |reference: &Value, position: u64| -> Result<Value> {
            let local_point = frozen_prefix(tx, local.id, address(reference, 10)?)?;
            let indexed = evidence.receipt.path_at(tx, position)?;
            let original = frozen_prefix(tx, owner.id, indexed.path)?;
            require(original.position == position && local_point.position == position
                && indexed.id == original.node_id && original.node_id == local_point.node_id
                && original.root == local_point.root, "common frozen ancestor")?;
            wire(original.reference)
        };
        if let Some(previous) = &projected.previous {
            projected.previous = Some(ancestor(previous, point.position - 1)?);
        }
        for (level, jump) in projected.jumps.iter_mut().enumerate() {
            let position = point.position.checked_sub(2u64.pow(level as u32 + 1))
                .ok_or_else(|| invalid("frozen jump position"))?;
            *jump = ancestor(jump, position)?;
        }
        projected.title.clone_from(&evidence.title);
        let reference = address(&reencode_project_path_ref(projected)?, 10)?;
        let indexed = evidence.receipt.path_at(tx, point.position)?;
        require(indexed.id == point.node_id && indexed.path == reference, "reprojected frozen node index")?;
        shared_frozen_point(tx, owner, &evidence.base, &Point { reference, ..point.clone() })?;
        save_variant(tx, local, owner, Identity::Node, &point.node_id,
            &VariantRefs { local: point.reference, owner: reference })
    }
}

fn migration_capture(build: &Build) -> Result<Hash> {
    let source = &build.progress.source;
    require(source.origin.kind == CatalogSourceKind::Migration
        && source.legacy_binding == Some(source.origin.capture), "frozen migration origin")?;
    Ok(source.origin.capture)
}

fn frozen_owner(original: &Build, local: &Base) -> Result<Hash> {
    let base = &original.progress.source.base;
    require(original.state == State::Active && base.id == local.id && base.root == local.root,
        "shared frozen base identity")?;
    migration_capture(original)
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct VariantRefs {
    local: RecordRef,
    owner: RecordRef,
}

fn variant_checksum(local: &Build, owner: &Build, kind: Identity, id: &str, bytes: &[u8]) -> Result<Hash> {
    require(local.database == owner.database, "frozen variant database")?;
    let local_capture = migration_capture(local)?;
    let owner_capture = frozen_owner(owner, &local.progress.source.base)?;
    Ok(digest(b"VSCATFROZENVARIANT1", &[
        &local.database, &local.id.to_le_bytes(), &owner.id.to_le_bytes(), &local_capture, &owner_capture,
        &(kind as i64).to_le_bytes(), &(id.len() as u64).to_le_bytes(), id.as_bytes(),
        &encode(&local.progress.source.base)?, &encode(&owner.progress.source.base)?, bytes,
    ]))
}

fn save_variant(tx: &Transaction<'_>, local: &Build, owner: &Build, kind: Identity, id: &str, refs: &VariantRefs) -> Result<()> {
    let bytes = encode(refs)?;
    let checksum = variant_checksum(local, owner, kind, id, &bytes)?;
    tx.execute("INSERT INTO project_catalog_frozen_variants VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![local.id,kind as i64,id,owner.id,local.progress.source.base.metadata.hash.as_slice(),
            refs.local.hash.as_slice(),bytes,checksum.as_slice()]).map_err(db)?;
    Ok(())
}

fn read_variant(tx: &Transaction<'_>, local: &Build, owner: &Build, kind: Identity, id: &str,
    reference: RecordRef) -> Result<RecordRef> {
    let (recorded_owner, metadata, hash, bytes, checksum): (i64, Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>) = tx.query_row(
        "SELECT owner, metadata, local_ref, payload, checksum FROM project_catalog_frozen_variants
         WHERE catalog=?1 AND kind=?2 AND identity=?3",
        params![local.id,kind as i64,id], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)),
    ).optional().map_err(db)?.ok_or_else(|| invalid("missing frozen variant"))?;
    require(recorded_owner == owner.id && metadata == local.progress.source.base.metadata.hash && hash == reference.hash
        && stored_hash(checksum)? == variant_checksum(local, owner, kind, id, &bytes)?, "frozen variant checksum")?;
    let refs: VariantRefs = decode(&bytes)?;
    require(refs.local == reference && refs.owner != reference, "frozen variant reference")?;
    check_ref(refs.owner, 10)
}

pub(super) fn check_base(tx: &Transaction<'_>, local: &Build, original: &Build) -> Result<()> {
    let base = &local.progress.source.base;
    if base == &original.progress.source.base { return same_frozen_base(local, original); }
    let reference = read_variant(tx, local, original, Identity::Base, &base.id, base.metadata)?;
    require(reference == original.progress.source.base.metadata, "frozen base variant reference")
}

pub(super) fn check_point(tx: &Transaction<'_>, local: &Build, owner: i64, point: &Point) -> Result<()> {
    let original = read_build(tx, owner)?;
    let base = &local.progress.source.base;
    if base == &original.progress.source.base {
        return shared_frozen_point(tx, &original, base, point);
    }
    frozen_prefix(tx, local.id, point.reference)?;
    let reference = read_variant(tx, local, &original, Identity::Node, &point.node_id, point.reference)?;
    shared_frozen_point(tx, &original, &original.progress.source.base, &Point { reference, ..point.clone() })
}

pub(super) fn active_variant(tx: &Transaction<'_>, kind: Identity, id: &str, base: &Base,
    reference: RecordRef) -> Result<Build> {
    let catalog: i64 = tx.query_row(
        "SELECT v.catalog FROM project_catalog_frozen_variants v
         JOIN project_catalog_builds b ON b.id=v.catalog AND b.state=2
         WHERE v.kind=?1 AND v.identity=?2 AND v.metadata=?3 AND v.local_ref=?4 ORDER BY v.catalog LIMIT 1",
        params![kind as i64,id,base.metadata.hash.as_slice(),reference.hash.as_slice()], |r| r.get(0),
    ).optional().map_err(db)?.ok_or_else(|| invalid("missing active frozen variant"))?;
    let build = read_build(tx, catalog)?;
    require(build.state == State::Active && &build.progress.source.base == base, "active frozen variant binding")?;
    Ok(build)
}
