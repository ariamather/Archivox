//! Isolated native v3 side slots. Callers own the SQL transaction.

use std::collections::HashMap;

use rusqlite::Transaction;
use serde_json::Value;

use crate::library::project_store::canonical::Commit;
use crate::library::project_store::migration::ledger::MigrationSession;
use crate::library::project_store::sides::slots::{
    recheck_project_record_sides, ActiveWorkflowSlot,
    MutationKind, PreparedProjectRecordSides, SideEffects, SideHead, SideKey, SideLive, SideRecheckError, SideStore,
    SideVersion, WriteOrigin,
};
use crate::library::project_store::frames::{self as records, RecordRef, RecordTime, Scope, ScopeBuild, Seal, Stage};
use crate::library::MAX_GENERATION;

pub(in crate::library) use migration::{
    backfill, backfill_page, discard_backfill_page, finalize_backfill, prepare_backfill, verify_legacy_receipts, FrozenSide, LegacyReceipts,
    MigrationSource,
};

use storage::{Entry, Source};

const INVALID: &str = "Invalid v3 project side evidence";
const DENIED: &str = "Project side authorization denied";

pub(in crate::library) use crate::library::project_store::sides::slots::ActiveWorkflow;

#[derive(Clone, Copy)]
struct SideAddress<'a> { store: SideStore, id: &'a str }

#[derive(Clone, Copy)]
struct OperationKey<'a> { project_id: &'a str, op_id: &'a str }

#[derive(Clone, Copy)]
pub(in crate::library) struct SideStage<'a> {
    pub(in crate::library) lease: &'a Stage,
    pub(in crate::library) seal: &'a Seal,
    pub(in crate::library) now: RecordTime,
}

/// Head and attachment-role facts come from the real pin and native planner.
#[derive(Clone, Copy)]
pub(in crate::library) struct SidePlan<'a> {
    pub(in crate::library) before: Option<SideHead<'a>>,
    pub(in crate::library) after: Option<SideHead<'a>>,
    pub(in crate::library) mutation: MutationKind,
}

pub(in crate::library) struct PreparedSides {
    proof: PreparedProjectRecordSides,
}

impl PreparedSides {
    pub(in crate::library) fn proof(&self) -> &PreparedProjectRecordSides { &self.proof }
}

fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value[key].as_str().ok_or_else(|| INVALID.into())
}

fn operation_key(input: &Commit) -> OperationKey<'_> {
    let control = input.as_value();
    OperationKey { project_id: control["projectId"].as_str().unwrap(), op_id: control["opId"].as_str().unwrap() }
}

fn address(key: &SideKey) -> SideAddress<'_> {
    SideAddress { store: key.store, id: &key.id }
}

fn active_key(project_id: &str) -> SideAddress<'_> {
    SideAddress { store: SideStore::WorkflowRuns, id: project_id }
}

fn staged_scope(tx: &Transaction<'_>, principal: &str, input: &Commit, stage: SideStage<'_>) -> Result<Scope, String> {
    let key = operation_key(input);
    let signed: Seal = serde_json::from_value(input.as_value()["seal"].clone()).map_err(|_| INVALID)?;
    if signed != *stage.seal || stage.lease.stage_id != signed.stage_id || stage.lease.project_id != key.project_id
        || stage.lease.op_id != key.op_id
    {
        return Err(INVALID.into());
    }
    let scope = Scope::new(key.project_id, principal)?;
    records::check_seal(tx, &scope, stage.lease, stage.seal, stage.now)?;
    Ok(scope)
}


pub(in crate::library) fn prepare_with(tx: &Transaction<'_>, principal: &str, input: &Commit, stage: SideStage<'_>,
    verify: impl FnOnce(&Scope) -> Result<PreparedProjectRecordSides, String>) -> Result<PreparedSides, String>
{
    let project = operation_key(input).project_id;
    let scope = staged_scope(tx, principal, input, stage)?;
    let proof = verify(&scope)?;
    if !proof.matches_control(input) { return Err(INVALID.into()); }
    if proof.existing_agent_run().is_some() {
        let head: Value = serde_json::from_str(&records::read_head(tx, &scope)?.ok_or(INVALID)?).map_err(|_| INVALID)?;
        if head["summary"]["workflowMode"] == "strict_replication" {
            let active = load_active(tx, project)?;
            check_existing_agent_run(tx, &proof, active.as_ref())?;
        }
    }
    Ok(PreparedSides { proof })
}

fn verified_current(tx: &Transaction<'_>, project: &str, key: SideAddress<'_>) -> Result<Option<Entry>, String> {
    storage::current(tx, project, key)?.map(|entry| {
        storage::require_visible(tx, &entry)?;
        storage::verify_anchor(tx, &entry)?;
        Ok(entry)
    }).transpose()
}

fn check_existing_agent_run(tx: &Transaction<'_>, proof: &PreparedProjectRecordSides, active: Option<&Entry>) -> Result<(), String> {
    let Some(expected) = proof.existing_agent_run() else { return Ok(()); };
    let current = active.ok_or(INVALID)?;
    if current.projection.workflow.as_ref() != Some(expected) || payload::read_value(tx, current)?["run"]["preset"] != "replication" {
        return Err(INVALID.into());
    }
    Ok(())
}

fn load_active(tx: &Transaction<'_>, project: &str)
    -> Result<Option<Entry>, String>
{
    let Some(entry) = verified_current(tx, project, active_key(project))? else { return Ok(None); };
    let state = entry.projection.workflow.as_ref().ok_or(INVALID)?;
    let version = storage::by_version(tx, project, state.run_version)?.ok_or(INVALID)?;
    let guard = storage::by_guard(tx, project, state)?.ok_or(INVALID)?;
    if version != entry || guard != entry { return Err(INVALID.into()); }
    if state.archived {
        let archive = SideAddress { store: SideStore::WorkflowArchives, id: &state.run_id };
        let saved = verified_current(tx, project, archive)?.ok_or(INVALID)?;
        payload::check_archive(&entry, &saved)?;
    }
    Ok(Some(entry))
}

pub(in crate::library) fn active_workflow(tx: &Transaction<'_>, project: &str) -> Result<Option<ActiveWorkflow>, String> {
    Ok(load_active(tx, project)?.and_then(|entry| entry.projection.workflow))
}

pub(in crate::library) struct ProjectSide {
    pub(in crate::library) value: Value,
    pub(super) candidates: HashMap<records::Hash, super::candidate::Payload>,
    entry: Entry,
}

impl ProjectSide {
    pub(in crate::library) fn visit_entity(&self, tx: &Transaction<'_>, root: &Value, visit: impl FnMut(&[u8]) -> Result<(), String>)
        -> Result<u64, String>
    {
        payload::visit_entity(tx, &self.entry, root, visit)
    }
}

pub(in crate::library) fn read_project_side(tx: &Transaction<'_>, project: &str, key: &SideKey) -> Result<Option<ProjectSide>, String> {
    let entry = if key.store == SideStore::WorkflowRuns {
        if key.id != project { return Err(DENIED.into()); }
        load_active(tx, project)?
    } else {
        verified_current(tx, project, address(key))?
    };
    entry.map(|entry| {
        let (value, candidates) = payload::read_projection(tx, &entry)?;
        Ok(ProjectSide { value, candidates, entry })
    }).transpose()
}

pub(in crate::library) use storage::archive_owner;

fn read_versions(tx: &Transaction<'_>, project: &str,
    proof: &PreparedProjectRecordSides, active: Option<&Entry>) -> Result<HashMap<SideKey, SideVersion>, String>
{
    let keys: Vec<_> = proof.required_slots().collect();
    keys.into_iter().map(|key| {
        let version = if key.store == SideStore::WorkflowRuns {
            active.and_then(|entry| entry.projection.workflow.as_ref()).map_or(SideVersion::Missing, |run| SideVersion::Run(run.run_version))
        } else if verified_current(tx, project, address(key))?.is_some() {
            SideVersion::Present
        } else { SideVersion::Missing };
        Ok((key.clone(), version))
    }).collect()
}

struct Rechecked {
    effects: SideEffects,
    active: Option<Entry>,
    scope: Scope,
}

fn check(tx: &Transaction<'_>, principal: &str, input: &Commit,
    stage: SideStage<'_>, prepared: &PreparedSides, plan: SidePlan<'_>) -> Result<Rechecked, SideRecheckError>
{
    let project = operation_key(input).project_id;
    let scope = staged_scope(tx, principal, input, stage)?;
    let head: Option<Value> = records::read_head(tx, &scope)?.map(|text| serde_json::from_str(&text)).transpose()
        .map_err(|_| SideRecheckError::Invalid(INVALID.to_owned()))?;
    if head.as_ref() != plan.before.map(|before| before.row) {
        return Err(SideRecheckError::Conflict("Primary side head changed"));
    }
    let active = load_active(tx, project)?;
    if head.as_ref().is_some_and(|head| head["summary"]["workflowMode"] == "strict_replication") {
        check_existing_agent_run(tx, &prepared.proof, active.as_ref())?;
    }
    let versions = read_versions(tx, project, &prepared.proof, active.as_ref())?;
    let origin = match field(input.as_value(), "origin")? {
        "user" => WriteOrigin::User,
        "workflow" => WriteOrigin::Workflow,
        "agent" => WriteOrigin::Agent,
        _ => return Err(INVALID.to_owned().into()),
    };
    let active_workflow = active.as_ref().and_then(|entry| entry.projection.workflow.as_ref())
        .map_or(ActiveWorkflowSlot::Missing, ActiveWorkflowSlot::Present);
    let live = SideLive { authorized_origin: origin, before: plan.before, after: plan.after,
        mutation: plan.mutation, active_workflow, versions: &versions };
    let effects = recheck_project_record_sides(&prepared.proof, input, &live)?;
    Ok(Rechecked { effects, active, scope })
}

pub(in crate::library) fn recheck(tx: &Transaction<'_>, principal: &str, input: &Commit,
    stage: SideStage<'_>, prepared: &PreparedSides, plan: SidePlan<'_>) -> Result<SideEffects, SideRecheckError>
{
    Ok(check(tx, principal, input, stage, prepared, plan)?.effects)
}

/// finishing the stage. Builds are exact side closures in signed slot order.
pub(in crate::library) fn publish(tx: &Transaction<'_>, principal: &str, input: &Commit,
    stage: SideStage<'_>, prepared: &PreparedSides, plan: SidePlan<'_>, builds: &[ScopeBuild])
    -> Result<SideEffects, SideRecheckError>
{
    let checked = check(tx, principal, input, stage, prepared, plan)?;
    let rows = prepared.proof.rows();
    if rows.len() != builds.len() { return Err(INVALID.to_owned().into()); }
    let key = operation_key(input);
    storage::atomic(tx, || {
        for (row, build) in rows.iter().zip(builds) {
            let members = row.record_refs().iter().map(payload::reference).collect::<Result<Vec<_>, _>>()?;
            let root = *members.first().ok_or(INVALID)?;
            let entry = Entry::new(key.project_id, row.key(), Source::Operation, key.op_id, root, row.value())?;
            storage::retain(tx, &checked.scope, stage, build, &entry, &members)?;
            if let SideVersion::Run(version) = row.expected_version() {
                let active = checked.active.as_ref().ok_or(INVALID)?;
                storage::retire(tx, active, version)?;
            }
            storage::insert(tx, &entry)?;
            if row.key().store == SideStore::WorkflowRuns {
                crate::library::project_store::side_ipc::prune_workflow_views(tx, key.project_id, Some(row.value()))?;
            }
        }
        if plan.mutation == MutationKind::Delete {
            crate::library::project_store::side_ipc::prune_workflow_views(tx, key.project_id, None)?;
            if let Some(active) = &checked.active {
                storage::retire(tx, active, active.projection.workflow.as_ref().ok_or(INVALID)?.run_version)?;
            }
        }
        Ok(())
    })?;
    Ok(checked.effects)
}

mod migration {
    //! Backfill from an independently frozen native v2 source into isolated v3 slots.

    use std::collections::HashSet;

    use rusqlite::Transaction;
    use serde_json::{json, Value};

    use crate::library::project_store::canonical::canonical_json;
    use crate::library::project_store::frames::Hash;
    use crate::library::project_store::sides::slots::MAX_SIDE_ENTITY_BYTES;

    use super::{active_key, address, field, payload, records, storage, ActiveWorkflow, Entry, MigrationSession,
        RecordRef, Scope, ScopeBuild, SideAddress, SideKey, SideStage, SideStore, Source, Stage, DENIED, INVALID};
    use storage::MigrationState;

    pub(in crate::library) struct FrozenSide {
        /// Native source row. Normalize legacy encoded binary entities to the
        /// exact v3 typed addresses using their independently decoded bytes.
        pub(in crate::library) value: Value,
        pub(in crate::library) by_project_version: Option<(String, u64)>,
        pub(in crate::library) by_replay_guard: Option<(String, u64, String, bool)>,
    }

    pub(in crate::library) trait MigrationSource {
        /// Reobserve the native snapshot, barrier and migration lease. When the
        /// call includes a stage the native migration grant must also bind it.
        fn snapshot(&self, tx: &Transaction<'_>, principal: &str, project_id: &str, stage: Option<&Stage>) -> Result<&str, String>;

        /// Lookup by the actual scoped v2 key in that frozen source. `None` means
        /// verified absent. The retained v3 scope cannot supply this observation.
        fn side(&self, tx: &Transaction<'_>, project_id: &str, snapshot: &str, key: &SideKey) -> Result<Option<FrozenSide>, String>;

        /// Native confirmation that a particular shadow is abandoned and could
        /// never have become authoritative. Hold that fence through deletion.
        fn abandoned(&self, _tx: &Transaction<'_>, _principal: &str, _project_id: &str, _snapshot: &str) -> Result<(), String> {
            Err(DENIED.into())
        }
    }

    pub(in crate::library) struct PreparedBackfill {
        entry: Entry,
        stage_id: String,
        members: Vec<RecordRef>,
    }

    impl PreparedBackfill {
        /// Build `ScopeSeed::Empty` plus exactly these `AddStaged` addresses.
        pub(in crate::library) fn members(&self) -> &[RecordRef] { &self.members }
    }

    fn authorized_snapshot<'a>(tx: &Transaction<'_>, session: &MigrationSession<'_>, source: &'a dyn MigrationSource,
        project_id: &str, stage: Option<SideStage<'_>>) -> Result<&'a str, String>
    {
        session.check(tx, project_id)?;
        if stage.is_some_and(|stage| stage.lease.project_id != project_id || stage.lease.stage_id != stage.seal.stage_id) {
            return Err(DENIED.into());
        }
        let id = source.snapshot(tx, session.principal, project_id, stage.map(|stage| stage.lease))?;
        if id.is_empty() || id.len() > 512 || id.chars().any(char::is_control) { return Err(INVALID.into()); }
        Ok(id)
    }

    fn source_projection(project_id: &str, key: &SideKey, frozen: &FrozenSide) -> Result<payload::Projection, String> {
        let projection = payload::Projection::from_value(project_id, key, &frozen.value, Source::Migration)?;
        let expected = projection.workflow.as_ref().filter(|_| key.store == SideStore::WorkflowRuns);
        let matches = match expected {
            Some(run) => matches!(&frozen.by_project_version, Some((owner, version)) if owner == project_id && *version == run.run_version)
                && matches!(&frozen.by_replay_guard, Some((owner, version, id, archived))
                    if owner == project_id && *version == run.run_version && *id == run.run_id && *archived == run.archived),
            None => frozen.by_project_version.is_none() && frozen.by_replay_guard.is_none(),
        };
        if !matches { return Err(INVALID.into()); }
        Ok(projection)
    }

    fn check_source(tx: &Transaction<'_>, source: &dyn MigrationSource, entry: &Entry) -> Result<(), String> {
        let original = source.side(tx, &entry.project_id, &entry.source_id, &entry.key)?.ok_or(INVALID)?;
        if source_projection(&entry.project_id, &entry.key, &original)? != entry.projection { return Err(INVALID.into()); }
        Ok(())
    }

    /// The stage contains the `project-side-migration` envelope and only typed
    /// references for binary side fields. Compare its actual content with v2.
    pub(in crate::library) fn prepare_backfill(tx: &Transaction<'_>, session: &MigrationSession<'_>, source: &dyn MigrationSource,
        project_id: &str, key: &SideKey, root: RecordRef, stage: SideStage<'_>) -> Result<PreparedBackfill, String>
    {
        let snapshot = authorized_snapshot(tx, session, source, project_id, Some(stage))?;
        let scope = Scope::new(project_id, session.principal)?;
        records::check_seal(tx, &scope, stage.lease, stage.seal, stage.now)?;
        let mut members = Vec::new();
        let mut seen = HashSet::new();
        let mut read = |value: &Value| {
            let reference = payload::reference(value)?;
            let raw = records::read_stage_record(tx, &scope, stage.lease, &reference, stage.now)?;
            if seen.insert(reference.hash) { members.push(reference); }
            Ok(raw)
        };
        let envelope = payload::decode(&root, &mut read, key, project_id, Source::Migration)?;
        let entry = Entry::new(project_id, key, Source::Migration, snapshot, root, &envelope["value"])?;
        check_source(tx, source, &entry)?;
        let mut remaining = MAX_SIDE_ENTITY_BYTES;
        payload::verify_entities(&envelope["value"], Source::Migration, &mut read, &mut remaining)?;
        Ok(PreparedBackfill { entry, stage_id: stage.lease.stage_id.clone(), members })
    }

    /// Insert one retained side row under the caller's migration IMMEDIATE
    /// transaction. Retry of an identical row re-verifies both domains.
    pub(in crate::library) fn backfill(tx: &Transaction<'_>, session: &MigrationSession<'_>, source: &dyn MigrationSource,
        stage: SideStage<'_>, row: &PreparedBackfill, build: &ScopeBuild) -> Result<(), String>
    {
        let entry = &row.entry;
        let snapshot = authorized_snapshot(tx, session, source, &entry.project_id, Some(stage))?;
        if entry.source_id != snapshot || row.stage_id != stage.lease.stage_id { return Err(DENIED.into()); }
        let scope = Scope::new(&entry.project_id, session.principal)?;
        records::check_seal(tx, &scope, stage.lease, stage.seal, stage.now)?;
        check_source(tx, source, entry)?;
        storage::atomic(tx, || {
            storage::pending_migration(tx, &entry.project_id, snapshot)?;
            if let Some(existing) = storage::current(tx, &entry.project_id, address(&entry.key))? {
                if existing != *entry { return Err(INVALID.into()); }
                return verify_entry(tx, &existing).map(|_| ());
            }
            storage::retain(tx, &scope, stage, build, entry, &row.members)?;
            storage::insert(tx, entry)?;
            verify_entry(tx, entry)?;
            Ok(())
        })
    }

    /// In the same IMMEDIATE transaction as the authority switch, after the
    /// caller proves complete source and retained inventories and verifies the
    /// source barrier. An empty project still gets a terminal migration fence.
    pub(in crate::library) fn finalize_backfill(tx: &Transaction<'_>, session: &MigrationSession<'_>, source: &dyn MigrationSource,
        project_id: &str) -> Result<Option<ActiveWorkflow>, String>
    {
        let snapshot = authorized_snapshot(tx, session, source, project_id, None)?;
        let guard = verify_snapshot(tx, source, project_id, snapshot)?;
        storage::close_migration(tx, project_id, snapshot, MigrationState::Finalized)?;
        Ok(guard)
    }

    /// Release only the abandoned snapshot's side scopes. Retry from the first
    /// remaining row. This never touches ordinary, archived runtime or v2 rows.
    pub(in crate::library) fn discard_backfill_page(tx: &Transaction<'_>, session: &MigrationSession<'_>, source: &dyn MigrationSource,
        project_id: &str, snapshot: &str, limit: u32) -> Result<usize, String>
    {
        if !(1..=16).contains(&limit) || snapshot.is_empty() || snapshot.len() > 512 { return Err(INVALID.into()); }
        session.check(tx, project_id)?;
        source.abandoned(tx, session.principal, project_id, snapshot)?;
        let scope = Scope::new(project_id, session.principal)?;
        storage::atomic(tx, || {
            storage::close_migration(tx, project_id, snapshot, MigrationState::Abandoned)?;
            let keys = storage::migration_keys(tx, project_id, snapshot, None, limit)?;
            for key in &keys {
                let entry = storage::original(tx, project_id, Source::Migration, snapshot, key)?.ok_or(INVALID)?;
                storage::discard(tx, &scope, &entry)?;
            }
            Ok(keys.len())
        })
    }

    fn verify_entry(tx: &Transaction<'_>, entry: &Entry) -> Result<Value, String> {
        if entry.source != Source::Migration { return Err(INVALID.into()); }
        payload::read_value(tx, entry)
    }

    /// At the switch, independently reconcile the active row against both indexes
    /// and its archive. The migration owner separately proves inventory completeness.

    fn verify_snapshot(tx: &Transaction<'_>, source: &dyn MigrationSource, project_id: &str, snapshot: &str)
        -> Result<Option<ActiveWorkflow>, String>
    {
        let key = SideKey { store: SideStore::WorkflowRuns, id: project_id.into() };
        let original = source.side(tx, project_id, snapshot, &key)?;
        let current = storage::current(tx, project_id, active_key(project_id))?;
        match (original, current) {
            (None, None) => Ok(None),
            (Some(original), Some(entry)) => {
                if entry.source != Source::Migration || entry.source_id != snapshot
                    || entry.projection != source_projection(project_id, &key, &original)?
                { return Err(INVALID.into()); }
                let live = entry.projection.workflow.as_ref().ok_or(INVALID)?;
                if storage::by_version(tx, project_id, live.run_version)?.as_ref() != Some(&entry)
                    || storage::by_guard(tx, project_id, live)?.as_ref() != Some(&entry)
                { return Err(INVALID.into()); }
                let value = verify_entry(tx, &entry)?;
                if live.archived {
                    let archive = storage::current(tx, project_id, SideAddress { store: SideStore::WorkflowArchives, id: &live.run_id })?
                        .ok_or(INVALID)?;
                    check_source(tx, source, &archive)?;
                    payload::check_archive(&entry, &archive)?;
                    let mut archive_value = verify_entry(tx, &archive)?;
                    let fields = archive_value.as_object_mut().ok_or(INVALID)?;
                    fields.remove("archiveHead");
                    fields.insert("id".into(), value["id"].clone());
                    if archive_value != value { return Err(INVALID.into()); }
                }
                Ok(Some(live.clone()))
            }
            _ => Err(INVALID.into()),
        }
    }

    /// Keyset page of real side digests. Each verifies the retained bytes and
    /// independently re-reads the v2 source. The owner compares counts and the
    /// ordered source digest and cleans abandoned staging builds at its fence.
    pub(in crate::library) fn backfill_page(tx: &Transaction<'_>, session: &MigrationSession<'_>, source: &dyn MigrationSource,
        project_id: &str, after: Option<&SideKey>, limit: u32) -> Result<Vec<(SideKey, Hash)>, String>
    {
        if !(1..=16).contains(&limit) { return Err(INVALID.into()); }
        let snapshot = authorized_snapshot(tx, session, source, project_id, None)?;
        storage::migration_keys(tx, project_id, snapshot, after, limit)?.into_iter().map(|key| {
            let entry = storage::original(tx, project_id, Source::Migration, snapshot, &key)?.ok_or(INVALID)?;
            if storage::current(tx, project_id, address(&key))?.as_ref() != Some(&entry) { return Err(INVALID.into()); }
            check_source(tx, source, &entry)?;
            verify_entry(tx, &entry)?;
            Ok((key, entry.projection.row_digest))
        }).collect()
    }

    pub(in crate::library) struct LegacyReceipts<'a> {
        pub(in crate::library) op_id: &'a str,
        pub(in crate::library) ordinary: &'a Value,
        pub(in crate::library) expected_ordinary_digest: Hash,
        pub(in crate::library) creation: Option<(&'a str, &'a Value, Hash)>,
    }

    /// Compare actual frozen ordinary and creation receipts with the verified
    /// inventory digests before handing identities to the ledger for quarantine.
    pub(in crate::library) fn verify_legacy_receipts(tx: &Transaction<'_>, session: &MigrationSession<'_>, source: &dyn MigrationSource,
        project_id: &str, receipts: LegacyReceipts<'_>) -> Result<(), String>
    {
        authorized_snapshot(tx, session, source, project_id, None)?;
        let row = receipts.ordinary;
        if row["projectId"] != project_id || row["opId"] != receipts.op_id
            || field(row, "id")?.as_bytes() != canonical_json(&json!([project_id, receipts.op_id]))?.as_slice()
            || !payload::check_digest(field(row, "requestDigest")?) || payload::digest(b"", row)? != receipts.expected_ordinary_digest
        { return Err(INVALID.into()); }
        if let Some((identity, creation, expected)) = receipts.creation {
            if creation["opId"] != identity || !payload::check_digest(field(creation, "requestDigest")?)
                || payload::digest(b"", &creation["receipt"])? != receipts.expected_ordinary_digest
                || payload::digest(b"", creation)? != expected
            { return Err(INVALID.into()); }
        }
        Ok(())
    }
}

mod payload {
    use rusqlite::Transaction;
    use serde::Deserialize;
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};

    use crate::library::project_store::canonical::canonical_json;
    use crate::library::project_store::frames::Hash;
    use crate::library::project_store::codec::pages::ScopedRecordReader;
    use crate::library::project_store::sides::slots::{read_side_json, visit_side_binary, MAX_SIDE_ENTITY_BYTES, MAX_SIDE_EXPANDED_BYTES};
    use crate::library::project_store::candidate;

    use super::{field, storage, ActiveWorkflow, Entry, RecordRef, SideKey, SideStore, Source, INVALID, MAX_GENERATION};

    const ENTITY_BYTES: u64 = 1024 * 1024;

    pub(super) fn digest(domain: &[u8], value: &Value) -> Result<Hash, String> {
        Ok(Sha256::new().chain_update(domain).chain_update(canonical_json(value)?).finalize().into())
    }

    pub(super) fn reference(value: &Value) -> Result<RecordRef, String> {
        let reference = RecordRef::deserialize(value).map_err(|_| INVALID)?;
        reference.validate()?;
        Ok(reference)
    }

    pub(super) fn check_digest(text: &str) -> bool {
        text.len() == 64 && text.bytes().all(|byte| byte.is_ascii_hexdigit())
    }

    fn valid_id(value: &str, max: usize) -> bool {
        (1..=max).contains(&value.len()) && !value.chars().any(char::is_control)
    }

    fn valid_version(version: u64) -> bool { (1..=MAX_GENERATION).contains(&version) }

    fn canonical_id(key: &str, fields: &Value) -> Result<(), String> {
        if canonical_json(fields)?.as_slice() != key.as_bytes() { return Err(INVALID.into()); }
        Ok(())
    }

    fn receipt_key(id: &str, project: &str) -> Result<(), String> {
        let [owner, operation]: [String; 2] = serde_json::from_str(id).map_err(|_| INVALID)?;
        if owner != project || !valid_id(&operation, 512) { return Err(INVALID.into()); }
        canonical_id(id, &json!([owner, operation]))
    }

    fn agent_digest(project: &str, key: &SideKey, value: &Value) -> Result<Option<String>, String> {
        let receipt = &value["receipt"];
        let request = &value["request"];
        let session = field(receipt, "windowSessionId")?;
        let operation = field(receipt, "operationId")?;
        let before = receipt["generationBefore"].as_u64().filter(|value| valid_version(*value)).ok_or(INVALID)?;
        let after = receipt["generationAfter"].as_u64().filter(|value| valid_version(*value)).ok_or(INVALID)?;
        let changed = receipt["changed"].as_u64().filter(|value| *value <= MAX_GENERATION).ok_or(INVALID)?;
        if receipt["projectId"] != project || request["projectId"] != project || request["windowSessionId"] != session
            || request["operationId"] != operation || !valid_id(session, 768) || !valid_id(operation, 768)
            || request["generation"].as_u64() != Some(before) || after != before + u64::from(changed != 0)
            || receipt["committedAt"].as_u64().is_none_or(|time| time > MAX_GENERATION) || !receipt["diff"].is_object()
        { return Err(INVALID.into()); }
        canonical_id(&key.id, &json!([project, session, operation]))?;
        value.get("operation").map(|saved| {
            let request_digest = field(saved, "digest")?;
            let edit = &saved["receipt"];
            if !check_digest(request_digest) || edit["projectId"] != project
                || !valid_id(field(edit, "opId")?, 512) || edit["before"].as_u64() != Some(before)
                || edit["after"].as_u64() != Some(after) || edit["changed"].as_u64() != Some(changed)
            { return Err(INVALID.into()); }
            Ok(request_digest.to_owned())
        }).transpose()
    }

    fn matches_field(value: &Value, key: &str, source: Source, valid: impl FnOnce(&Value) -> bool) -> bool {
        match value.get(key) {
            Some(value) => valid(value),
            None => source == Source::Migration,
        }
    }

    fn workflow(project: &str, value: &Value, source: Source) -> Result<ActiveWorkflow, String> {
        let run = &value["run"];
        if run["projectId"] != project || run["schemaVersion"] != 2 || !run["artifacts"].is_object()
            || !run["nodes"].is_object() || !run["graph"].is_object() || run.get("archived").is_some()
            || !matches!(run["preset"].as_str(), Some("standard" | "exterior" | "create_workshop" | "replication"))
            || !matches_field(run,"baseMarker",source,Value::is_string) || !run.get("currentInstance").is_some_and(|instance| {
                instance.is_null() || instance.as_str().is_some_and(|id| valid_id(id, 512))
            })
        { return Err(INVALID.into()); }
        let archived = value.get("archived").map(|archived| archived.as_bool().ok_or(INVALID)).transpose()?.unwrap_or(false);
        Ok(ActiveWorkflow {
            run_id: field(run, "runId")?.into(), run_version: run["runVersion"].as_u64().ok_or(INVALID)?, archived,
        })
    }

    fn workflow_receipt_digest(project: &str, value: &Value) -> Result<String, String> {
        let digest = field(value, "digest")?.to_owned();
        if value.get("archived").is_some() { return Err(INVALID.into()); }
        if let Some(operation) = value.get("operation") {
            let receipt = &operation["receipt"];
            if !check_digest(field(operation, "digest")?) || receipt["projectId"] != project
                || !valid_id(field(receipt, "opId")?, 512) || receipt["resultRef"] != value["run"]["runId"]
            { return Err(INVALID.into()); }
        }
        Ok(digest)
    }

    #[derive(Debug, Eq, PartialEq)]
    pub(super) struct Projection {
        pub(super) workflow: Option<ActiveWorkflow>,
        pub(super) row_digest: Hash,
        pub(super) run_digest: Option<Hash>,
        pub(super) receipt_digest: Option<String>,
    }

    impl Projection {
        pub(super) fn from_value(project: &str, key: &SideKey, value: &Value, source: Source) -> Result<Self, String> {
            if value["id"] != key.id || value.get("archiveKey").is_some() { return Err(INVALID.into()); }
            let state = (key.store != SideStore::AgentReceipts).then(|| workflow(project, value, source)).transpose()?;
            let check_initial_marker = key.store == SideStore::WorkflowRuns || source == Source::Migration && state.is_some();
            if check_initial_marker && !matches_field(value,"initialBaseMarker",source,Value::is_string) {
                return Err(INVALID.into());
            }
            let receipt_digest = match key.store {
                SideStore::AgentReceipts => agent_digest(project, key, value)?,
                SideStore::WorkflowReceipts => Some(workflow_receipt_digest(project, value)?),
                _ => None,
            };
            let result = Self { row_digest: digest(b"", value)?,
                run_digest: state.as_ref().map(|_| digest(b"", &value["run"])).transpose()?, workflow: state, receipt_digest };
            result.validate(project, key)?;
            Ok(result)
        }

        pub(super) fn validate(&self, project: &str, key: &SideKey) -> Result<(), String> {
            if !valid_id(project, 512) || !valid_id(&key.id, 8192) || self.receipt_digest.as_deref().is_some_and(|text| !check_digest(text)) {
                return Err(INVALID.into());
            }
            let Some(state) = &self.workflow else {
                return if key.store == SideStore::AgentReceipts && self.run_digest.is_none() { Ok(()) } else { Err(INVALID.into()) };
            };
            if !valid_id(&state.run_id, 512) || !valid_version(state.run_version) || self.run_digest.is_none() { return Err(INVALID.into()); }
            match key.store {
                SideStore::WorkflowRuns if key.id == project && self.receipt_digest.is_none() => Ok(()),
                SideStore::WorkflowArchives if key.id == state.run_id && state.archived && self.receipt_digest.is_none() => Ok(()),
                SideStore::WorkflowReceipts if !state.archived && self.receipt_digest.is_some() => receipt_key(&key.id, project),
                _ => Err(INVALID.into()),
            }
        }
    }

    pub(super) fn check_archive(active: &Entry, saved: &Entry) -> Result<(), String> {
        if active.key.store != SideStore::WorkflowRuns || saved.key.store != SideStore::WorkflowArchives
            || active.project_id != saved.project_id || active.projection.workflow != saved.projection.workflow
            || active.projection.run_digest != saved.projection.run_digest || active.source != saved.source
            || active.source_id != saved.source_id
        { return Err(INVALID.into()); }
        Ok(())
    }

    fn check_envelope(envelope: &Value, key: &SideKey, project: &str, source: Source) -> Result<(), String> {
        let fields = envelope.as_object().ok_or(INVALID)?;
        let v2 = source == Source::Operation && key.store != SideStore::AgentReceipts && envelope["version"] == 2;
        if fields.len() != 5 + (source == Source::Migration) as usize || (envelope["version"] != 1 && !v2)
            || envelope["projectId"] != project
        { return Err(INVALID.into()); }
        match source {
            Source::Operation if envelope["kind"] == "project-side-write" && envelope["check"]["store"] == key.store.as_str()
                && envelope["check"]["id"] == key.id => Ok(()),
            Source::Migration if envelope["kind"] == "project-side-migration" && envelope["store"] == key.store.as_str()
                && envelope["id"] == key.id => Ok(()),
            _ => Err(INVALID.into()),
        }
    }

    pub(super) fn decode(root: &RecordRef, reader: &mut ScopedRecordReader<'_>, key: &SideKey, project: &str, source: Source)
        -> Result<Value, String>
    {
        let value = read_side_json(&json!(root), reader, MAX_SIDE_EXPANDED_BYTES)?;
        check_envelope(&value, key, project, source)?;
        if value["version"] == 1 {
            candidate::reject_descriptors(&value["value"])?;
        }
        Ok(value)
    }

    fn verify_projection(entry: &Entry, envelope: &Value) -> Result<(), String> {
        if Projection::from_value(&entry.project_id, &entry.key, &envelope["value"], entry.source)? != entry.projection {
            return Err(INVALID.into());
        }
        Ok(())
    }

    pub(super) fn read_value(tx: &Transaction<'_>, entry: &Entry) -> Result<Value, String> {
        let mut read = |value: &Value| storage::read_member(tx, entry, &reference(value)?);
        let mut envelope = decode(&entry.root, &mut read, &entry.key, &entry.project_id, entry.source)?;
        verify_projection(entry, &envelope)?;
        verify_migrated(&envelope, entry.source, &mut read)?;
        Ok(envelope["value"].take())
    }

    pub(super) fn read_projection(tx: &Transaction<'_>, entry: &Entry)
        -> Result<(Value, std::collections::HashMap<Hash, candidate::Payload>), String>
    {
        let mut seen = std::collections::HashSet::new();
        let mut members = Vec::new();
        let mut read = |value: &Value| {
            let reference = reference(value)?;
            let bytes = storage::read_member(tx, entry, &reference)?;
            if seen.insert(reference.hash) { members.push(reference); }
            Ok(bytes)
        };
        let mut envelope = decode(&entry.root, &mut read, &entry.key, &entry.project_id, entry.source)?;
        verify_projection(entry, &envelope)?;
        let candidates = if envelope["version"] == 2 {
            let mut remaining = MAX_SIDE_ENTITY_BYTES;
            let candidates = candidate::payloads(&envelope["value"], &mut read, &mut remaining)?;
            storage::verify_inventory(tx, entry, &members)?;
            candidates
        } else {
            verify_migrated(&envelope, entry.source, &mut read)?;
            Default::default()
        };
        Ok((envelope["value"].take(), candidates))
    }

    fn verify_migrated(envelope: &Value, source: Source, read: &mut ScopedRecordReader<'_>) -> Result<(), String> {
        if source == Source::Migration {
            // The caller either rechecked the native frozen source or opened a
            // finalized retained row. Use its SQL-bound provenance on readback.
            let mut remaining = MAX_SIDE_ENTITY_BYTES;
            verify_entities(&envelope["value"], source, read, &mut remaining)?;
        }
        Ok(())
    }

    pub(super) fn visit_entity(tx: &Transaction<'_>, entry: &Entry, root: &Value, visit: impl FnMut(&[u8]) -> Result<(), String>)
        -> Result<u64, String>
    {
        visit_side_binary(root, &mut |value| storage::read_member(tx, entry, &reference(value)?), ENTITY_BYTES, visit)
    }

    pub(super) fn verify_entities(value: &Value, source: Source, read: &mut ScopedRecordReader<'_>, remaining: &mut u64)
        -> Result<(), String> {
        let Some(artifacts) = value["run"]["artifacts"].as_object() else { return Ok(()); };
        for (id, artifact) in artifacts {
            let Some(candidate) = artifact.get("candidate") else { continue; };
            if artifact["nodeId"] != id.as_str()
                || !matches_field(candidate,"nodeId",source,|owner| owner == id.as_str())
                || !matches_field(candidate,"projectId",source,|owner| owner == &value["run"]["projectId"]) {
                return Err(INVALID.into());
            }
            let changes = candidate["changes"].as_array().ok_or(INVALID)?;
            for block in changes {
                let Some(root) = block.get("entity") else { continue; };
                if block["state"].as_str().is_none_or(|state| state.is_empty() || state == "minecraft:air") { return Err(INVALID.into()); }
                *remaining -= visit_side_binary(root, read, (*remaining).min(ENTITY_BYTES), |_| Ok(()))?;
            }
        }
        Ok(())
    }

}

mod storage {
    use std::collections::HashSet;

    use rusqlite::{params, OptionalExtension, Row, Transaction};
    use serde_json::{json, Value};

    use crate::library::database_error as db;
    use crate::library::project_store::frames::{hash_hex, verify_frame, Hash};

    use super::payload::{self, Projection};
    use super::{records, ActiveWorkflow, RecordRef, Scope, ScopeBuild, SideAddress, SideKey, SideStage, SideStore, INVALID, MAX_GENERATION};

    pub(super) const SCOPE_KIND: &str = "side";
    const SELECT_COLUMNS: &str = "project_id, store, side_id, source_kind, source_id, retention_id,
        root_hash, root_bytes, run_id, run_version, archive_key, row_digest, run_digest, receipt_digest, binding";

    #[derive(Clone, Copy, Debug, Eq, PartialEq)]
    pub(super) enum Source { Operation = 0, Migration = 1 }

    #[derive(Clone, Copy)]
    pub(super) enum MigrationState { Pending = 0, Finalized = 1, Abandoned = 2 }

    pub(super) fn store(name: &str) -> Result<SideStore, String> {
        match name {
            "agentReceipts" => Ok(SideStore::AgentReceipts),
            "workflowRuns" => Ok(SideStore::WorkflowRuns),
            "workflowReceipts" => Ok(SideStore::WorkflowReceipts),
            "workflowArchives" => Ok(SideStore::WorkflowArchives),
            _ => Err(INVALID.into()),
        }
    }

    fn version_sql(version: u64) -> Result<i64, String> {
        if !(1..=MAX_GENERATION).contains(&version) { return Err(INVALID.into()); }
        i64::try_from(version).map_err(|_| INVALID.into())
    }

    #[derive(Debug, Eq, PartialEq)]
    pub(super) struct Entry {
        pub(super) project_id: String,
        pub(super) key: SideKey,
        pub(super) source: Source,
        pub(super) source_id: String,
        retention_id: String,
        pub(super) root: RecordRef,
        pub(super) projection: Projection,
    }

    impl Entry {
        pub(super) fn new(project_id: &str, key: &SideKey, source: Source, source_id: &str, root: RecordRef, value: &Value)
            -> Result<Self, String>
        {
            root.validate()?;
            if root.record_type != 10 || root.raw_bytes < 48 { return Err(INVALID.into()); }
            let retention_id = retention_id(project_id, key, source, source_id, &root)?;
            let projection = Projection::from_value(project_id, key, value, source)?;
            Ok(Self { project_id: project_id.into(), key: key.clone(), source, source_id: source_id.into(), retention_id,
                root, projection })
        }

        /// Bind the compact observations to the exact immutable address and provenance.
        /// Readers of the logical row also independently derive the projection from bytes.
        fn binding(&self) -> Result<Hash, String> {
            let projection = &self.projection;
            payload::digest(b"VSSIDE-SQL-PROJECTION-1\n", &json!([
                self.retention_id, hash_hex::encode(&projection.row_digest),
                projection.workflow.as_ref().map(ActiveWorkflow::as_guard),
                projection.run_digest.as_ref().map(hash_hex::encode), projection.receipt_digest,
            ]))
        }
    }

    fn retention_id(project_id: &str, key: &SideKey, source: Source, source_id: &str, root: &RecordRef) -> Result<String, String> {
        let digest = payload::digest(b"VSSIDE-SQL-RETENTION-1\n", &json!([project_id, key.store.as_str(), key.id, source as i64, source_id, root]))?;
        Ok(hash_hex::encode(&digest))
    }

    fn workflow_from_sql(row: &Row<'_>) -> rusqlite::Result<Option<ActiveWorkflow>> {
        let fields = (row.get::<_, Option<String>>(8)?, row.get::<_, Option<i64>>(9)?, row.get::<_, Option<i64>>(10)?);
        match fields {
            (None, None, None) => Ok(None),
            (Some(run_id), Some(version), Some(archived @ (0 | 1))) => {
                let run_version = u64::try_from(version).map_err(|_| rusqlite::Error::InvalidQuery)?;
                Ok(Some(ActiveWorkflow { run_id, run_version, archived: archived == 1 }))
            }
            _ => Err(rusqlite::Error::InvalidQuery),
        }
    }

    fn sql_hash(row: &Row<'_>, index: usize) -> rusqlite::Result<Hash> {
        let blob: Vec<u8> = row.get(index)?;
        blob.try_into().map_err(|_| rusqlite::Error::InvalidQuery)
    }

    fn decode_entry(row: &Row<'_>) -> rusqlite::Result<(Entry, Hash)> {
        let name: String = row.get(1)?;
        let source = match row.get::<_, i64>(3)? {
            0 => Source::Operation,
            1 => Source::Migration,
            _ => return Err(rusqlite::Error::InvalidQuery),
        };
        let run_digest = if matches!(row.get_ref(12)?, rusqlite::types::ValueRef::Null) { None } else { Some(sql_hash(row, 12)?) };
        Ok((Entry {
            project_id: row.get(0)?, key: SideKey { store: store(&name).map_err(|_| rusqlite::Error::InvalidQuery)?, id: row.get(2)? },
            source, source_id: row.get(4)?, retention_id: row.get(5)?,
            root: RecordRef { record_type: 10, hash: sql_hash(row, 6)?, raw_bytes: row.get(7)? },
            projection: Projection { workflow: workflow_from_sql(row)?, row_digest: sql_hash(row, 11)?, run_digest,
                receipt_digest: row.get(13)? },
        }, sql_hash(row, 14)?))
    }

    fn query(tx: &Transaction<'_>, suffix: &str, parameters: impl rusqlite::Params) -> Result<Option<Entry>, String> {
        let sql = format!("SELECT {SELECT_COLUMNS} FROM project_record_sides_v3 {suffix}");
        tx.prepare_cached(&sql).map_err(db)?.query_row(parameters, decode_entry).optional().map_err(db)?
            .map(|(row, binding)| {
                row.root.validate()?;
                row.projection.validate(&row.project_id, &row.key)?;
                if row.retention_id != retention_id(&row.project_id, &row.key, row.source, &row.source_id, &row.root)?
                    || row.binding()? != binding
                { return Err(INVALID.into()); }
                Ok(row)
            }).transpose()
    }

    pub(super) fn current(tx: &Transaction<'_>, project: &str, address: SideAddress<'_>) -> Result<Option<Entry>, String> {
        query(tx, "WHERE current = 1 AND store = ?1 AND side_id = ?2 AND project_id = ?3",
            params![address.store.as_str(), address.id, project])
    }

    pub(in crate::library) fn archive_owner(conn: &rusqlite::Connection, id: &str) -> Result<Option<String>, String> {
        conn.query_row(
            "SELECT s.project_id FROM project_record_sides_v3 s
             WHERE s.current=1 AND s.store='workflowArchives' AND s.side_id=?1
             AND (s.source_kind=0 OR EXISTS(SELECT 1 FROM project_record_side_migrations_v3 m
                 WHERE m.project_id=s.project_id AND m.source_id=s.source_id AND m.state=1))",
            [id], |row| row.get(0),
        ).optional().map_err(db)
    }

    pub(super) fn original(tx: &Transaction<'_>, project: &str, source: Source, source_id: &str, key: &SideKey)
        -> Result<Option<Entry>, String>
    {
        query(tx, "WHERE project_id = ?1 AND store = ?2 AND side_id = ?3 AND source_kind = ?4 AND source_id = ?5",
            params![project, key.store.as_str(), key.id, source as i64, source_id])
    }

    pub(super) fn by_version(tx: &Transaction<'_>, project: &str, version: u64) -> Result<Option<Entry>, String> {
        query(tx, "INDEXED BY project_record_sides_v3_byProjectVersion
             WHERE current = 1 AND store = 'workflowRuns' AND project_id = ?1 AND run_version = ?2",
            params![project, version_sql(version)?])
    }

    pub(super) fn by_guard(tx: &Transaction<'_>, project: &str, guard: &ActiveWorkflow) -> Result<Option<Entry>, String> {
        query(tx, "INDEXED BY project_record_sides_v3_byReplayGuard
             WHERE current = 1 AND store = 'workflowRuns' AND project_id = ?1 AND run_version = ?2 AND run_id = ?3 AND archive_key = ?4",
            params![project, version_sql(guard.run_version)?, guard.run_id, i64::from(guard.archived)])
    }

    pub(super) fn migration_keys(tx: &Transaction<'_>, project: &str, source_id: &str, after: Option<&SideKey>, limit: u32)
        -> Result<Vec<SideKey>, String>
    {
        let (after_store, after_id) = after.map_or(("", ""), |key| (key.store.as_str(), key.id.as_str()));
        let mut query = tx.prepare_cached(
            "SELECT store, side_id FROM project_record_sides_v3 INDEXED BY project_record_sides_v3_source
             WHERE project_id = ?1 AND source_kind = 1 AND source_id = ?2 AND (store, side_id) > (?3, ?4)
             ORDER BY store, side_id LIMIT ?5",
        ).map_err(db)?;
        let mut rows = query.query(params![project, source_id, after_store, after_id, limit]).map_err(db)?;
        let mut keys = Vec::new();
        while let Some(row) = rows.next().map_err(db)? {
            let name: String = row.get(0).map_err(db)?;
            keys.push(SideKey { store: store(&name)?, id: row.get(1).map_err(db)? });
        }
        Ok(keys)
    }

    fn migration_state(tx: &Transaction<'_>, project: &str, source: &str) -> Result<Option<i64>, String> {
        tx.query_row("SELECT state FROM project_record_side_migrations_v3 WHERE project_id = ?1 AND source_id = ?2",
            params![project, source], |row| row.get(0)).optional().map_err(db)
    }

    pub(super) fn pending_migration(tx: &Transaction<'_>, project: &str, source: &str) -> Result<(), String> {
        tx.execute("INSERT INTO project_record_side_migrations_v3 VALUES (?1, ?2, 0) ON CONFLICT DO NOTHING",
            params![project, source]).map_err(db)?;
        require_migration(tx, project, source, MigrationState::Pending)
    }

    pub(super) fn require_migration(tx: &Transaction<'_>, project: &str, source: &str, state: MigrationState) -> Result<(), String> {
        if migration_state(tx, project, source)? != Some(state as i64) { return Err(INVALID.into()); }
        Ok(())
    }

    pub(super) fn close_migration(tx: &Transaction<'_>, project: &str, source: &str, state: MigrationState) -> Result<(), String> {
        if matches!(state, MigrationState::Finalized) {
            let foreign: bool = tx.query_row("SELECT EXISTS (SELECT 1 FROM project_record_sides_v3
                 INDEXED BY project_record_sides_v3_source WHERE project_id = ?1 AND source_kind = 1 AND source_id <> ?2)",
                params![project, source], |row| row.get(0)).map_err(db)?;
            if foreign { return Err(INVALID.into()); }
        }
        tx.execute("INSERT INTO project_record_side_migrations_v3 VALUES (?1, ?2, ?3)
             ON CONFLICT(project_id, source_id) DO UPDATE SET state = excluded.state WHERE state = 0",
            params![project, source, state as i64]).map_err(db)?;
        require_migration(tx, project, source, state)
    }

    pub(super) fn require_visible(tx: &Transaction<'_>, entry: &Entry) -> Result<(), String> {
        if entry.source == Source::Migration {
            require_migration(tx, &entry.project_id, &entry.source_id, MigrationState::Finalized)?;
        }
        Ok(())
    }

    pub(super) fn discard(tx: &Transaction<'_>, scope: &Scope, entry: &Entry) -> Result<(), String> {
        require_migration(tx, &entry.project_id, &entry.source_id, MigrationState::Abandoned)?;
        let count = tx.execute("DELETE FROM project_record_sides_v3 WHERE project_id = ?1 AND store = ?2 AND side_id = ?3
             AND source_kind = 1 AND source_id = ?4 AND retention_id = ?5",
            params![entry.project_id, entry.key.store.as_str(), entry.key.id, entry.source_id, entry.retention_id]).map_err(db)?;
        if count != 1 || !records::release_retained_scope(tx, scope, SCOPE_KIND, &entry.retention_id)? { return Err(INVALID.into()); }
        Ok(())
    }

    pub(super) fn insert(tx: &Transaction<'_>, entry: &Entry) -> Result<(), String> {
        let state = entry.projection.workflow.as_ref();
        tx.execute(
            "INSERT INTO project_record_sides_v3 (project_id, store, side_id, source_kind, source_id, retention_id,
                 root_hash, root_bytes, run_id, run_version, archive_key, row_digest, run_digest, receipt_digest, binding)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            params![entry.project_id, entry.key.store.as_str(), entry.key.id, entry.source as i64, entry.source_id, entry.retention_id,
                entry.root.hash.as_slice(), entry.root.raw_bytes, state.map(|state| &state.run_id),
                state.map(|state| version_sql(state.run_version)).transpose()?, state.map(|state| i64::from(state.archived)),
                entry.projection.row_digest.as_slice(), entry.projection.run_digest.as_ref().map(|hash| hash.as_slice()),
                entry.projection.receipt_digest, entry.binding()?.as_slice()],
        ).map(|_| ()).map_err(db)
    }

    pub(super) fn retire(tx: &Transaction<'_>, entry: &Entry, version: u64) -> Result<(), String> {
        let count = tx.execute(
            "UPDATE project_record_sides_v3 SET current = 0
             WHERE current = 1 AND store = 'workflowRuns' AND side_id = ?1 AND project_id = ?1
               AND retention_id = ?2 AND run_version = ?3",
            params![entry.project_id, entry.retention_id, version_sql(version)?],
        ).map_err(db)?;
        if count != 1 { return Err("Project workflow side compare-and-swap failed".into()); }
        Ok(())
    }

    fn scope_root(tx: &Transaction<'_>, entry: &Entry) -> Result<i64, String> {
        tx.query_row("SELECT scope_root FROM project_retained_scopes WHERE kind = 'side' AND owner_id = ?1 AND root_id = ?2",
            params![entry.project_id, entry.retention_id], |row| row.get(0)).optional().map_err(db)?.ok_or_else(|| INVALID.into())
    }

    /// Follow a single hash path in the physical owner's immutable membership trie.
    /// The pool is consulted only after finding the exact typed leaf.
    pub(super) fn read_member(tx: &Transaction<'_>, entry: &Entry, reference: &RecordRef) -> Result<Vec<u8>, String> {
        reference.validate()?;
        let mut node = scope_root(tx, entry)?;
        let mut previous_bit = None;
        let mut lookup = tx.prepare_cached("SELECT bit, left_id, right_id, hash, record_type, raw_bytes FROM project_scope_nodes WHERE id = ?1")
            .map_err(db)?;
        loop {
            let branch = lookup.query_row([node], |row| {
                if let Some(bit) = row.get::<_, Option<u8>>(0)? {
                    let index = usize::from(bit);
                    let right = reference.hash[index / 8] & (0x80 >> (index % 8)) != 0;
                    return Ok(Some((bit, row.get::<_, i64>(if right { 2 } else { 1 })?)));
                }
                if sql_hash(row, 3)? != reference.hash || row.get::<_, u16>(4)? != reference.record_type
                    || row.get::<_, u32>(5)? != reference.raw_bytes
                { return Err(rusqlite::Error::InvalidQuery); }
                Ok(None)
            }).map_err(db)?;
            let Some((bit, child)) = branch else { break; };
            if child >= node || previous_bit.is_some_and(|previous| previous >= bit) { return Err(INVALID.into()); }
            previous_bit = Some(bit);
            node = child;
        }
        let frame: Vec<u8> = tx.query_row(
            "SELECT frame FROM project_records WHERE hash = ?1 AND record_type = ?2 AND raw_bytes = ?3",
            params![reference.hash.as_slice(), reference.record_type, reference.raw_bytes], |row| row.get(0),
        ).map_err(db)?;
        verify_frame(&frame, Some(reference)).map(|(_, bytes)| bytes)
    }

    pub(super) fn verify_anchor(tx: &Transaction<'_>, entry: &Entry) -> Result<(), String> {
        let root = read_member(tx, entry, &entry.root)?;
        if !root.starts_with(b"VSSJSN01") { return Err(INVALID.into()); }
        Ok(())
    }

    /// Require the entire prepared closure and reject unrelated roots within this
    /// build. Work is bounded by this side's own reference count.
    pub(super) fn verify_inventory(tx: &Transaction<'_>, entry: &Entry, members: &[RecordRef]) -> Result<(), String> {
        let mut wanted: HashSet<_> = members.iter().map(|reference| (reference.hash, reference.record_type, reference.raw_bytes)).collect();
        if wanted.is_empty() || wanted.len() != members.len() { return Err(INVALID.into()); }
        let limit = i64::try_from(members.len()).ok().and_then(|count| count.checked_mul(2)).ok_or(INVALID)?;
        let mut query = tx.prepare_cached(
            "WITH RECURSIVE tree(id) AS (
                 SELECT ?1
                 UNION ALL
                 SELECT CASE edge.n WHEN 0 THEN node.left_id ELSE node.right_id END
                 FROM tree JOIN project_scope_nodes AS node ON node.id = tree.id
                 CROSS JOIN (SELECT 0 AS n UNION ALL SELECT 1) AS edge WHERE node.bit IS NOT NULL
                 LIMIT ?2
             ) SELECT node.bit, node.hash, node.record_type, node.raw_bytes
               FROM tree LEFT JOIN project_scope_nodes AS node ON node.id = tree.id",
        ).map_err(db)?;
        let mut rows = query.query(params![scope_root(tx, entry)?, limit]).map_err(db)?;
        let mut count = 0;
        while let Some(row) = rows.next().map_err(db)? {
            count += 1;
            if row.get::<_, Option<i64>>(0).map_err(db)?.is_none()
                && !wanted.remove(&(sql_hash(row, 1).map_err(db)?, row.get(2).map_err(db)?, row.get(3).map_err(db)?))
            { return Err(INVALID.into()); }
        }
        if count != limit - 1 || !wanted.is_empty() { return Err(INVALID.into()); }
        Ok(())
    }

    pub(super) fn retain(tx: &Transaction<'_>, scope: &Scope, stage: SideStage<'_>, build: &ScopeBuild, entry: &Entry,
        members: &[RecordRef]) -> Result<(), String>
    {
        records::retain_scope(tx, scope, stage.lease, stage.seal, build, SCOPE_KIND, &entry.retention_id, stage.now)?;
        verify_inventory(tx, entry, members)?;
        verify_anchor(tx, entry)
    }

    pub(super) fn atomic<T>(tx: &Transaction<'_>, write: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        tx.execute_batch("SAVEPOINT project_side_write").map_err(db)?;
        match write() {
            Ok(value) => {
                tx.execute_batch("RELEASE project_side_write").map_err(db)?;
                Ok(value)
            }
            Err(error) => {
                tx.execute_batch("ROLLBACK TO project_side_write; RELEASE project_side_write").map_err(db)?;
                Err(error)
            }
        }
    }
}

pub(in crate::library) mod slots {
    //! Prepare side rows from sealed, scoped records, then recheck their evidence
    //! against native observations in the same transaction that will publish them.

    use std::collections::HashMap;

    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};

    use crate::library::project_store::canonical::{canonical_json, head_token, Commit};
    use crate::library::project_store::migration::workflow_side_digest;
    use crate::library::project_store::frames::{hash_hex, Hash, RecordRef};
    use crate::library::project_store::codec::pages::ScopedRecordReader;
    use crate::library::MAX_GENERATION;

    pub(in crate::library) use crate::library::project_store::codec::heads::ProjectHeadWriteOrigin as WriteOrigin;
    pub(in crate::library) use records::{
        read_side_json, read_side_refs, visit_side_binary, visit_side_binary_with_length, SideRefVisitor, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS,
    };
    pub(in crate::library) use rows::PreparedSideRow;
    use rows::{prepare_rows, AgentFacts, WorkflowFacts};

    pub(in crate::library) const MAX_SIDE_ENTITY_BYTES: u64 = 128 * 1024 * 1024;

    fn invalid(field: &str) -> String {
        format!("Invalid project record side {field}")
    }

    fn id(value: &Value, max_bytes: usize) -> Option<&str> {
        value.as_str().filter(|id| !id.is_empty() && id.len() <= max_bytes)
    }

    fn uint(value: &Value, minimum: u64) -> Option<u64> {
        value.as_u64().filter(|number| (minimum..=MAX_GENERATION).contains(number))
    }

    #[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
    pub(in crate::library) enum SideStore {
        AgentReceipts,
        WorkflowRuns,
        WorkflowReceipts,
        WorkflowArchives,
    }

    impl SideStore {
        pub(in crate::library) fn as_str(self) -> &'static str {
            match self {
                Self::AgentReceipts => "agentReceipts",
                Self::WorkflowRuns => "workflowRuns",
                Self::WorkflowReceipts => "workflowReceipts",
                Self::WorkflowArchives => "workflowArchives",
            }
        }

        fn parse(value: &Value) -> Result<Self, String> {
            match value.as_str() {
                Some("agentReceipts") => Ok(Self::AgentReceipts),
                Some("workflowRuns") => Ok(Self::WorkflowRuns),
                Some("workflowReceipts") => Ok(Self::WorkflowReceipts),
                Some("workflowArchives") => Ok(Self::WorkflowArchives),
                _ => Err(invalid("store")),
            }
        }
    }

    #[derive(Clone, Debug, Eq, Hash, PartialEq)]
    pub(in crate::library) struct SideKey {
        pub(in crate::library) store: SideStore,
        pub(in crate::library) id: String,
    }

    #[derive(Clone, Copy, Debug, Eq, PartialEq)]
    pub(in crate::library) enum SideVersion {
        Missing,
        Present,
        Run(u64),
    }

    #[derive(Clone, Debug, Eq, PartialEq)]
    pub(in crate::library) struct ActiveWorkflow {
        pub(in crate::library) run_id: String,
        pub(in crate::library) run_version: u64,
        pub(in crate::library) archived: bool,
    }

    impl ActiveWorkflow {
        fn from_guard(value: &Value) -> Result<Self, String> {
            let run_id = id(&value["runId"], 512).ok_or_else(|| invalid("run ID"))?;
            let run_version = uint(&value["runVersion"], 1).ok_or_else(|| invalid("run version"))?;
            let archived = value["archived"].as_bool().unwrap_or(false);
            Ok(Self { run_id: run_id.to_owned(), run_version, archived })
        }

        pub(in crate::library) fn as_guard(&self) -> Value {
            json!({"runId": self.run_id, "runVersion": self.run_version, "archived": self.archived})
        }

        fn valid(&self) -> bool {
            !self.run_id.is_empty() && self.run_id.len() <= 512 && (1..=MAX_GENERATION).contains(&self.run_version)
        }
    }

    #[derive(Clone, Copy)]
    pub(in crate::library) enum ActiveWorkflowSlot<'a> {
        Unread,
        Missing,
        Present(&'a ActiveWorkflow),
    }

    fn origin_name(origin: WriteOrigin) -> &'static str {
        match origin {
            WriteOrigin::User => "user",
            WriteOrigin::Agent => "agent",
            WriteOrigin::Workflow => "workflow",
        }
    }

    #[derive(Clone, Copy, Debug, Eq, PartialEq)]
    pub(in crate::library) enum MutationKind {
        Create,
        Replace,
        Append,
        Move,
        Update,
        Copy,
        Delete,
        None,
    }

    impl MutationKind {
        fn as_str(self) -> &'static str {
            match self {
                Self::Create => "create",
                Self::Replace => "replace",
                Self::Append => "append",
                Self::Move => "move",
                Self::Update => "update",
                Self::Copy => "copy",
                Self::Delete => "delete",
                Self::None => "none",
            }
        }
    }

    /// From the authenticated entry point and durable request, independent of the
    /// staged receipt. The receipt-only flag is a native settlement capability.
    #[derive(Clone, Copy)]
    pub(in crate::library) struct AgentBinding<'a> {
        pub(in crate::library) window_session_id: &'a str,
        pub(in crate::library) operation_id: &'a str,
        pub(in crate::library) request_digest: Option<&'a str>,
        pub(in crate::library) receipt_only: bool,
    }

    #[derive(Clone, Copy)]
    pub(in crate::library) struct SideHead<'a> {
        pub(in crate::library) row: &'a Value,
        /// Role hash from this head's independently verified attachment descriptor.
        pub(in crate::library) reference_assets_id: Option<&'a str>,
    }

    /// Read native authority and these exact slots in the publishing transaction.
    /// `before` is the selected live head. `after` is the independently derived
    /// primary head (absent on deletion). Missing head/slot observations require a
    /// successful lookup. Failed reads must abort the caller's transaction.
    #[derive(Clone, Copy)]
    pub(in crate::library) struct SideLive<'a> {
        pub(in crate::library) authorized_origin: WriteOrigin,
        pub(in crate::library) before: Option<SideHead<'a>>,
        pub(in crate::library) after: Option<SideHead<'a>>,
        pub(in crate::library) mutation: MutationKind,
        pub(in crate::library) active_workflow: ActiveWorkflowSlot<'a>,
        pub(in crate::library) versions: &'a HashMap<SideKey, SideVersion>,
    }

    /// Construct only from reference manifests and exact role addresses already
    /// verified by native attachment handling, including normalized image bytes.
    pub(in crate::library) struct VerifiedReferenceManifest<'a> {
        pub(in crate::library) id: &'a str,
        pub(in crate::library) assets: &'a [Value],
    }

    pub(in crate::library) struct VerifiedReferenceManifests<'a> {
        pub(in crate::library) before: Option<VerifiedReferenceManifest<'a>>,
        pub(in crate::library) after: VerifiedReferenceManifest<'a>,
    }

    struct ReferenceAppend {
        before: Option<String>,
        after: String,
    }

    fn check_reference_append(manifests: VerifiedReferenceManifests<'_>) -> Result<ReferenceAppend, String> {
        let VerifiedReferenceManifests { before, after } = manifests;
        let previous = before.as_ref().map_or(&[][..], |previous| previous.assets);
        let before_id = before.as_ref().map(|previous| previous.id);
        if after.id.is_empty() || after.id.len() > 512 || before_id == Some(after.id)
            || before_id.is_some_and(|id| id.is_empty() || id.len() > 512)
            || after.assets.len().checked_sub(1) != Some(previous.len())
        {
            return Err(invalid("reference attachment"));
        }
        for (left, right) in previous.iter().zip(after.assets) {
            if canonical_json(left)? != canonical_json(right)? {
                return Err(invalid("reference attachment prefix"));
            }
        }
        Ok(ReferenceAppend { before: before_id.map(str::to_owned), after: after.id.to_owned() })
    }

    /// Owns decoded rows and process-local evidence. The public accessors borrow
    /// the payload and keys without allowing a writer to alter what was verified.
    pub(in crate::library) struct PreparedProjectRecordSides {
        digest: String,
        guard: Option<ActiveWorkflow>,
        rows: Vec<PreparedSideRow>,
        agent: Option<AgentFacts>,
        workflow: Option<WorkflowFacts>,
        reference_append: Option<ReferenceAppend>,
        existing_agent_run: Option<ActiveWorkflow>,
    }

    impl PreparedProjectRecordSides {
        pub(in crate::library) fn rows(&self) -> &[PreparedSideRow] {
            &self.rows
        }

        pub(in crate::library) fn existing_agent_run(&self) -> Option<&ActiveWorkflow> { self.existing_agent_run.as_ref() }

        pub(in crate::library) fn matches_control(&self, commit: &Commit) -> bool {
            commit.as_value()["digest"].as_str() == Some(self.digest.as_str())
        }

        pub(in crate::library) fn matches_strict_opening(&self, commit: &Commit, active: Option<(&str, u64, bool)>) -> bool {
            let control = commit.as_value();
            let Some(workflow) = &self.workflow else { return false; };
            self.matches_control(commit) && control["origin"] == "workflow" && self.guard.is_none()
                && workflow.replication && workflow.opening_result_bound
                && active.is_none_or(|(id, _, archived)| archived && id != workflow.after.run_id.as_str())
                && self.rows.first().is_some_and(|slot| slot.expected_version() ==
                    active.map_or(SideVersion::Missing, |(_, version, _)| SideVersion::Run(version)))
        }

        pub(in crate::library) fn bind_strict_opening_result(mut self, commit: &Commit) -> Result<Self, String> {
            if !self.matches_control(commit) { return Err(invalid("replication opening control")); }
            let Some(workflow) = self.workflow.as_mut().filter(|workflow| workflow.opening_receipt) else { return Ok(self); };
            let receipt = &self.rows[1];
            let value = receipt.value();
            // Feed the logical byte arrays at their verified positions without expanding the row.
            let entities: HashMap<_, _> = receipt.entities().iter().map(|entity| {
                let stored = &value["run"]["artifacts"][&entity.node_id]["candidate"]["changes"][entity.change_index]["entity"];
                (std::ptr::from_ref(stored), entity.bytes.as_slice())
            }).collect();
            let digest = receipt.candidate_digest().map_or_else(|| workflow_side_digest(value, Some(&entities)), Ok)?;
            let row_digest = hash_hex::encode(&digest);
            let mut result = json!({"kind":"workflow-execution", "id":value["id"], "digest":value["digest"], "rowDigest":row_digest});
            if let Some(operation) = value.get("operation") {
                result["operation"] = json!({"digest":operation["digest"], "receipt":operation["receipt"]});
            }
            let raw = canonical_json(&result)?;
            let hash: Hash = Sha256::new().chain_update(b"VSREC1").chain_update(10u16.to_le_bytes()).chain_update(&raw).finalize().into();
            let address = RecordRef { record_type: 10, hash, raw_bytes: u32::try_from(raw.len()).map_err(|_| invalid("opening result length"))? };
            let signed: RecordRef = serde_json::from_value(commit.as_value()["result"].clone()).map_err(|_| invalid("replication opening result"))?;
            if address != signed { return Err(invalid("replication opening result binding")); }
            workflow.opening_result_bound = true;
            Ok(self)
        }

        /// Exact keys for slot/version observations. The active workflow slot
        /// always needs its own observation, even when there are no side writes.
        pub(in crate::library) fn required_slots(&self) -> impl Iterator<Item = &SideKey> {
            let lookup = self.workflow.as_ref().and_then(|facts| facts.archive_lookup.as_ref());
            let extra = lookup.filter(|key| self.rows.iter().all(|row| row.key() != *key));
            self.rows.iter().map(PreparedSideRow::key).chain(extra)
        }
    }

    fn matches_opening_receipt(control: &Value, run_id: &str, value: &Value) -> Result<bool, String> {
        let key = canonical_json(&json!([control["projectId"], format!("workflow-create:{run_id}")]))?;
        let digest: Hash = Sha256::digest(&key).into();
        let digest = hash_hex::encode(&digest);
        Ok(value["id"].as_str().is_some_and(|id| id.as_bytes() == key.as_slice()) && value["digest"] == digest
            && control["opId"] == format!("workflow-opening:{digest}"))
    }

    pub(in crate::library) fn is_strict_workflow_opening(commit: &Commit, intent: &Value) -> bool {
        let control = commit.as_value();
        control["origin"] == "workflow" && control["guard"].is_null() && control["mutation"]["kind"] == "update"
            && control["opId"].as_str().and_then(|op| op.strip_prefix("workflow-opening:")).is_some_and(is_hash)
            && control["result"]["type"] == 10 && intent["size"]["kind"] == "keep" && intent["permissions"].is_null()
            && intent.get("attachments").is_none() && intent["summary"] == json!({"workflowMode":"strict_replication"})
    }

    pub(in crate::library) fn prepare_project_record_sides(
        commit: &Commit,
        read_staged: &mut ScopedRecordReader<'_>,
        max_entity_bytes: u64,
        references: Option<VerifiedReferenceManifests<'_>>,
    ) -> Result<PreparedProjectRecordSides, String> {
        if max_entity_bytes > MAX_SIDE_ENTITY_BYTES {
            return Err(invalid("entity budget"));
        }
        let control = commit.as_value();
        let guard = (!control["guard"].is_null()).then(|| ActiveWorkflow::from_guard(&control["guard"])).transpose()?;
        let reference_append = references.map(check_reference_append).transpose()?;
        let (rows, agent, workflow) = prepare_rows(control, guard.as_ref(), read_staged, max_entity_bytes)?;
        let existing_agent_run = existing_agent_run(control, &rows)?;
        Ok(PreparedProjectRecordSides {
            digest: control["digest"].as_str().expect("checked control digest").to_owned(),
            guard, rows, agent, workflow, reference_append, existing_agent_run,
        })
    }

    fn existing_agent_run(control: &Value, rows: &[PreparedSideRow]) -> Result<Option<ActiveWorkflow>, String> {
        if control["origin"] != "agent" { return Ok(None); }
        let Some(row) = rows.iter().find(|row| row.key().store == SideStore::AgentReceipts) else { return Ok(None); };
        let value = row.value();
        let operation = &value["operation"];
        let receipt = &operation["receipt"];
        if receipt["action"] != "workflow.create" { return Ok(None); }
        let run = ActiveWorkflow::from_guard(&operation["result"]["run"])?;
        let address: Hash = Sha256::digest(row.key().id.as_bytes()).into();
        let owner = serde_json::to_string(&json!([control["projectId"], value["receipt"]["windowSessionId"]]))
            .map_err(|_| invalid("existing Agent workflow owner"))?;
        let original: Hash = Sha256::digest(canonical_json(&json!([owner, receipt["opId"]]))?).into();
        if rows.len() != 1 || control["opId"] != format!("agent-edit:{}", hash_hex::encode(&address)) ||
            value["receipt"]["operationId"] != format!("op:{}", hash_hex::encode(&original)) ||
            receipt["scope"] != "durable" || receipt["status"] != "committed" || receipt["changed"] != 0 ||
            receipt["before"] != operation["result"]["revision"] || receipt["resultRef"] != run.run_id || run.archived {
            return Err(invalid("existing Agent workflow result"));
        }
        let compact = canonical_json(&json!({"kind":"agent-operation","id":row.key().id,
            "rowDigest":hash_hex::encode(&workflow_side_digest(value, None)?),
            "operation":{"digest":operation["digest"],"receipt":receipt}}))?;
        let hash: Hash = Sha256::new().chain_update(b"VSREC1").chain_update(10u16.to_le_bytes()).chain_update(&compact).finalize().into();
        let signed: RecordRef = serde_json::from_value(control["result"].clone()).map_err(|_| invalid("existing Agent result address"))?;
        if signed.record_type != 10 || signed.hash != hash || signed.raw_bytes as usize != compact.len() {
            return Err(invalid("existing Agent result binding"));
        }
        Ok(Some(run))
    }

    #[derive(Debug, Eq, PartialEq)]
    pub(in crate::library) enum SideRecheckError {
        Conflict(&'static str),
        Invalid(String),
    }

    impl From<String> for SideRecheckError {
        fn from(error: String) -> Self {
            Self::Invalid(error)
        }
    }

    #[derive(Debug)]
    pub(in crate::library) struct SideEffects {
        /// Present exactly when the writer must publish the active workflow effect.
        pub(in crate::library) workflow: Option<ActiveWorkflow>,
        pub(in crate::library) replay_guard: Value,
    }

    fn recheck_slots<'a>(
        prepared: &PreparedProjectRecordSides,
        live: &SideLive<'a>,
    ) -> Result<Option<&'a ActiveWorkflow>, SideRecheckError> {
        let active = match live.active_workflow {
            ActiveWorkflowSlot::Missing => None,
            ActiveWorkflowSlot::Present(active) if active.valid() => Some(active),
            _ => return Err(invalid("unread or invalid workflow slot").into()),
        };
        let guard_matches = match &prepared.guard {
            None => active.is_none_or(|active| active.archived),
            Some(expected) => active == Some(expected),
        };
        if !guard_matches {
            return Err(SideRecheckError::Conflict("Workflow guard changed"));
        }
        if live.versions.len() != prepared.required_slots().count() {
            return Err(invalid("side read set").into());
        }
        for row in &prepared.rows {
            let observed = *live.versions.get(row.key()).ok_or_else(|| invalid("unread side row"))?;
            if row.key().store == SideStore::WorkflowRuns {
                if observed != active.map_or(SideVersion::Missing, |run| SideVersion::Run(run.run_version)) {
                    return Err(invalid("inconsistent workflow slot indexes").into());
                }
            } else if !matches!(observed, SideVersion::Missing | SideVersion::Present) {
                return Err(invalid("insert-only side row observation").into());
            }
            if observed != row.expected_version() {
                return Err(SideRecheckError::Conflict("Side row changed"));
            }
        }
        Ok(active)
    }

    fn generation(head: Option<SideHead<'_>>) -> Option<u64> {
        head.and_then(|head| uint(&head.row["generation"], 1))
    }

    fn is_hash(value: &str) -> bool {
        value.len() == 64 && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    }

    fn check_head_binding(control: &Value, live: &SideLive<'_>) -> Result<(), SideRecheckError> {
        let before = live.before.map(|head| head.row);
        let after = live.after.map(|head| head.row);
        if before.is_some_and(|head| head["id"] != control["projectId"]) {
            return Err(invalid("live project identity").into());
        }
        let token = before.map(head_token).transpose()?;
        if token.as_ref().unwrap_or(&Value::Null) != &control["expected"] {
            return Err(SideRecheckError::Conflict("Primary head changed"));
        }
        if live.mutation == MutationKind::Delete {
            if after.is_some() {
                return Err(invalid("derived deletion head").into());
            }
        } else if after != Some(&control["next"]) {
            return Err(invalid("derived primary head").into());
        }
        if before.zip(after).is_some_and(|(before, after)| before["generation"] == after["generation"] && before != after) {
            return Err(invalid("unchanged primary head").into());
        }
        let missing = Value::Null;
        let old_descriptor = before.map_or(&missing, |head| &head["refs"]["attachments"]);
        let new_descriptor = after.map_or(&missing, |head| &head["refs"]["attachments"]);
        let from = live.before.and_then(|head| head.reference_assets_id);
        let to = live.after.and_then(|head| head.reference_assets_id);
        if from.is_some_and(|hash| old_descriptor.is_null() || !is_hash(hash))
            || to.is_some_and(|hash| new_descriptor.is_null() || !is_hash(hash))
            || old_descriptor == new_descriptor && from != to
        {
            return Err(invalid("reference role projection").into());
        }
        Ok(())
    }

    fn check_agent_authority(agent: &AgentFacts, live: &SideLive<'_>) -> Result<(), String> {
        if generation(live.before) != Some(agent.before) || generation(live.after) != Some(agent.after) {
            return Err(invalid("agent receipt generation"));
        }
        Ok(())
    }

    fn check_workflow_authority(
        facts: &WorkflowFacts,
        live: &SideLive<'_>,
        active: Option<&ActiveWorkflow>,
    ) -> Result<(), SideRecheckError> {
        if live.authorized_origin == WriteOrigin::Agent {
            return Err(invalid("workflow write origin").into());
        }
        if let Some(active) = active.filter(|run| !run.archived) {
            if active.run_id != facts.after.run_id {
                return Err(invalid("active workflow replacement").into());
            }
        } else {
            if facts.after.archived || active.is_some_and(|active| active.run_id == facts.after.run_id) {
                return Err(invalid("archived workflow reuse").into());
            }
            let archive = facts.archive_lookup.as_ref().and_then(|key| live.versions.get(key));
            match archive {
                Some(SideVersion::Missing) => (),
                Some(SideVersion::Present) => return Err(SideRecheckError::Conflict("Workflow run ID was already archived")),
                _ => return Err(invalid("unread or invalid workflow archive lookup").into()),
            }
        }
        if facts.archive_revision.is_some_and(|revision| Some(revision) != generation(live.before)) {
            return Err(invalid("archive generation").into());
        }
        if facts.after.archived && (live.mutation != MutationKind::None || generation(live.before) != generation(live.after)) {
            return Err(invalid("archive head change").into());
        }
        Ok(())
    }

    fn check_workflow_project(
        prepared: &PreparedProjectRecordSides,
        commit: &Commit,
        live: &SideLive<'_>,
        active: Option<&ActiveWorkflow>,
        before: SideHead<'_>,
        after: SideHead<'_>,
    ) -> Result<(), String> {
        let origin = live.authorized_origin;
        let mutation = live.mutation;
        let (left, right) = (&before.row["summary"], &after.row["summary"]);
        let changes_scene = matches!(mutation, MutationKind::Append | MutationKind::Move | MutationKind::Replace)
            || left["size"] != right["size"];
        let run = active.filter(|run| !run.archived);
        let workflow = prepared.workflow.as_ref();
        let workflow_scene = origin == WriteOrigin::Workflow && run.is_some()
            && workflow.is_some_and(|facts| facts.replication && facts.has_receipt);
        let stationary_opening = mutation == MutationKind::None && workflow.is_none() && prepared.reference_append.is_none() &&
            before.row == after.row && run.is_some() && run == prepared.existing_agent_run.as_ref();
        if left["workflowMode"] == "strict_replication"
            && (origin == WriteOrigin::Agent && !stationary_opening || changes_scene && origin != WriteOrigin::User && !workflow_scene)
        {
            return Err("This project is in strict replication mode. Use the workflow gates or ask the user to switch to free mode.".into());
        }
        let opening = commit.as_value()["opId"].as_str().is_some_and(|op_id| op_id.starts_with("workflow-opening:"));
        let enables_replication = origin == WriteOrigin::Workflow && right["workflowMode"] == "strict_replication"
            && workflow.is_some_and(|facts| facts.replication) && (!opening || !changes_scene
                && prepared.matches_strict_opening(commit, active.map(|run| (run.run_id.as_str(), run.run_version, run.archived))));
        if left["workflowMode"] != right["workflowMode"]
            && (mutation != MutationKind::Update || (origin != WriteOrigin::User && !enables_replication))
        {
            return Err(invalid("workflow mode change"));
        }
        let (from, to) = (before.reference_assets_id, after.reference_assets_id);
        if from == to {
            if prepared.reference_append.is_some() {
                return Err(invalid("unreferenced attachment proof"));
            }
        } else if mutation != MutationKind::Update || origin != WriteOrigin::Workflow
            || !run.zip(workflow).is_some_and(|(run, facts)| !facts.after.archived && facts.after.run_id == run.run_id)
            || !prepared.reference_append.as_ref().is_some_and(|proof| proof.before.as_deref() == from && Some(proof.after.as_str()) == to)
        {
            return Err(invalid("reference attachment authority"));
        }
        Ok(())
    }

    /// Run after authoritative replay, lease/seal and pin checks in the publishing
    /// transaction. Only synchronous comparisons are needed. An unchanged logical
    /// commit may carry a different stage ID, which the caller fences separately.
    pub(in crate::library) fn recheck_project_record_sides(
        prepared: &PreparedProjectRecordSides,
        commit: &Commit,
        live: &SideLive<'_>,
    ) -> Result<SideEffects, SideRecheckError> {
        let control = commit.as_value();
        if control["digest"].as_str() != Some(prepared.digest.as_str())
            || control["origin"].as_str() != Some(origin_name(live.authorized_origin))
            || control["mutation"]["kind"].as_str() != Some(live.mutation.as_str())
        {
            return Err(invalid("prepared control, write origin or mutation").into());
        }
        let active = recheck_slots(prepared, live)?;
        check_head_binding(control, live)?;
        let heads = live.before.zip(live.after);
        if !prepared.rows.is_empty() && (live.mutation == MutationKind::Replace
            || heads.is_none_or(|(before, after)| before.row["summary"]["archived"] == true || after.row["summary"]["archived"] == true))
        {
            return Err(invalid("domain write without writable project").into());
        }
        if let Some(agent) = &prepared.agent {
            check_agent_authority(agent, live)?;
        }
        if let Some(workflow) = &prepared.workflow {
            check_workflow_authority(workflow, live, active)?;
        }
        if let Some((before, after)) = heads {
            check_workflow_project(prepared, commit, live, active, before, after)?;
        } else if prepared.reference_append.is_some() {
            return Err(invalid("unreferenced attachment proof").into());
        }
        let workflow = prepared.workflow.as_ref().map(|facts| facts.after.clone());
        let replay_guard = match &workflow {
            Some(after) => after.as_guard(),
            None if live.mutation == MutationKind::Delete => Value::Null,
            None => control["guard"].clone(),
        };
        Ok(SideEffects { workflow, replay_guard })
    }

    mod records {
        //! Ordered type 8, 9 and 10 side codecs. Each lookup uses the full typed
        //! address. The caller fences the resolver to the authorized record scope.

        use serde::Deserialize;
        use serde_json::Value;
        use sha2::{Digest, Sha256};

        use crate::library::project_store::canonical::parse_canonical_json;
        use crate::library::project_store::frames::{Hash, RecordRef};
        use crate::library::project_store::codec::pages::ScopedRecordReader;

        const CHUNK_TYPE: u16 = 8;
        const TABLE_TYPE: u16 = 9;
        const SIDE_TYPE: u16 = 10;
        const BINARY_TAG: &[u8; 8] = b"VSSBIN01";
        const JSON_TAG: &[u8; 8] = b"VSSJSN01";
        const LIST_TAG: &[u8; 8] = b"VSSREF01";
        const ROWS_TAG: &[u8; 8] = b"VSSROW01";
        const ROOT_BYTES: usize = 48;
        const HASH_BYTES: usize = 32;
        const CHUNK_BYTES: u64 = 64 * 1024;
        const ROW_BYTES: usize = 38;
        const SHARD_BYTES: u64 = 1024 * ROW_BYTES as u64;
        pub(in crate::library) const MAX_SIDE_EXPANDED_BYTES: u64 = 4 * 1024 * 1024 * 1024;
        pub(in crate::library) const MAX_SIDE_REFS: usize = 1_000_000;
        const MAX_JSON_BYTES: u64 = 32 * 1024 * 1024;
        const MAX_JSON_VALUES: usize = 250_000;
        const MAX_JSON_DEPTH: usize = 128;
        pub(super) const SMALL_RECORD_BYTES: u64 = 1024 * 1024;

        fn invalid(field: &str) -> String {
            format!("Invalid v6 side {field}")
        }

        fn check_raw_length(kind: u16, length: u32) -> Result<(), String> {
            if kind == 0 || (64..=127).contains(&kind) {
                return Err(invalid("record type"));
            }
            let max = match kind {
                1 | 5 => SMALL_RECORD_BYTES,
                _ => 4 * SMALL_RECORD_BYTES,
            };
            if u64::from(length) > max {
                return Err(invalid("record raw length"));
            }
            Ok(())
        }

        fn read_verified(
            reference: &RecordRef,
            value: &Value,
            read: &mut ScopedRecordReader<'_>,
        ) -> Result<Vec<u8>, String> {
            let raw = read(value)?;
            if raw.len() != reference.raw_bytes as usize {
                return Err(invalid("returned record length"));
            }
            let mut digest = Sha256::new();
            digest.update(b"VSREC1");
            digest.update(reference.record_type.to_le_bytes());
            digest.update(&raw);
            let actual: Hash = digest.finalize().into();
            if actual != reference.hash {
                return Err(invalid("typed record hash"));
            }
            Ok(raw)
        }

        fn wire(reference: &RecordRef) -> Value {
            serde_json::to_value(reference).expect("typed record address serializes")
        }

        struct Table {
            raw: Vec<u8>,
            length: u64,
            span: u64,
            count: usize,
        }

        impl Table {
            fn read(
                root: &Value,
                kind: u16,
                tag: &[u8; 8],
                limit: u64,
                span: u64,
                read: &mut ScopedRecordReader<'_>,
            ) -> Result<Self, String> {
                let address = RecordRef::deserialize(root).map_err(|_| invalid("record address"))?;
                let max_size = ROOT_BYTES + limit.div_ceil(span) as usize * HASH_BYTES;
                if address.record_type != kind || !(ROOT_BYTES..=max_size).contains(&(address.raw_bytes as usize)) {
                    return Err(invalid("table type or size"));
                }
                let raw = read_verified(&address, &wire(&address), read)?;
                if &raw[..8] != tag {
                    return Err(invalid("table role tag"));
                }
                let length = u64::from_le_bytes(raw[8..16].try_into().unwrap());
                if length > limit {
                    return Err(invalid("payload byte budget"));
                }
                let count = length.div_ceil(span) as usize;
                if raw.len() != ROOT_BYTES + count * HASH_BYTES {
                    return Err(invalid("shard count"));
                }
                Ok(Self { raw, length, span, count })
            }

            fn read_shard(
                &self,
                index: usize,
                kind: u16,
                prefix_bytes: u32,
                read: &mut ScopedRecordReader<'_>,
            ) -> Result<Vec<u8>, String> {
                let offset = ROOT_BYTES + index * HASH_BYTES;
                let size = self.span.min(self.length - index as u64 * self.span) as u32;
                let address = RecordRef {
                    record_type: kind,
                    hash: self.raw[offset..offset + HASH_BYTES].try_into().unwrap(),
                    raw_bytes: prefix_bytes + size,
                };
                read_verified(&address, &wire(&address), read)
            }

            fn verify_digest(&self, digest: Sha256) -> Result<(), String> {
                let actual: Hash = digest.finalize().into();
                if &self.raw[16..ROOT_BYTES] != actual.as_slice() {
                    return Err(invalid("ordered payload digest"));
                }
                Ok(())
            }

            fn visit_body(
                &self,
                read: &mut ScopedRecordReader<'_>,
                mut visit: impl FnMut(&[u8]) -> Result<(), String>,
            ) -> Result<(), String> {
                let mut digest = Sha256::new();
                for index in 0..self.count {
                    let raw = self.read_shard(index, CHUNK_TYPE, 0, read)?;
                    digest.update(&raw);
                    visit(&raw)?;
                }
                self.verify_digest(digest)
            }

            fn read_rows(&self, index: usize, read: &mut ScopedRecordReader<'_>) -> Result<Vec<u8>, String> {
                let raw = self.read_shard(index, TABLE_TYPE, ROWS_TAG.len() as u32, read)?;
                if &raw[..ROWS_TAG.len()] != ROWS_TAG {
                    return Err(invalid("reference shard role tag"));
                }
                Ok(raw)
            }
        }

        fn check_expanded_limit(limit: u64) -> Result<(), String> {
            if limit > MAX_SIDE_EXPANDED_BYTES {
                return Err(invalid("expanded byte limit"));
            }
            Ok(())
        }

        /// Visit exact binary chunks in order. The visitor must discard its provisional
        /// output on error. A successful result verifies the root and complete payload
        /// and returns its logical length. Observe the scoped reads for the typed closure.
        pub(in crate::library) fn visit_side_binary(
            root: &Value,
            read: &mut ScopedRecordReader<'_>,
            max_expanded_bytes: u64,
            mut visit: impl FnMut(&[u8]) -> Result<(), String>,
        ) -> Result<u64, String> {
            visit_side_binary_with_length(root, read, max_expanded_bytes, |_, chunk| visit(chunk))
        }

        pub(in crate::library) fn visit_side_binary_with_length(
            root: &Value,
            read: &mut ScopedRecordReader<'_>,
            max_expanded_bytes: u64,
            mut visit: impl FnMut(u64, &[u8]) -> Result<(), String>,
        ) -> Result<u64, String> {
            check_expanded_limit(max_expanded_bytes)?;
            let table = Table::read(root, SIDE_TYPE, BINARY_TAG, max_expanded_bytes, CHUNK_BYTES, read)?;
            table.visit_body(read, |chunk| visit(table.length, chunk))?;
            Ok(table.length)
        }

        // Bound value count and depth before allocating the parsed JSON tree. The
        // canonical parser checks grammar, duplicate keys, Unicode and number spelling.
        fn check_json_structure(raw: &[u8]) -> Result<(), String> {
            let mut stack = Vec::new();
            let mut values = 1;
            let mut bytes = raw.iter().copied().peekable();
            while let Some(byte) = bytes.next() {
                match byte {
                    b'"' => {
                        while let Some(quoted) = bytes.next() {
                            match quoted {
                                b'"' => break,
                                b'\\' => { bytes.next(); }
                                _ => (),
                            }
                        }
                    }
                    b'[' | b'{' => {
                        stack.push(byte);
                        if stack.len() > MAX_JSON_DEPTH {
                            return Err(invalid("JSON depth"));
                        }
                        if byte == b'[' && bytes.peek() != Some(&b']') {
                            values += 1;
                        }
                    }
                    b']' | b'}' => { stack.pop(); }
                    b':' => values += 1,
                    b',' if stack.last() == Some(&b'[') => values += 1,
                    _ => (),
                }
                if values > MAX_JSON_VALUES {
                    return Err(invalid("JSON value count"));
                }
            }
            Ok(())
        }

        /// Read bounded canonical JSON, with no implicit graph edges inside the value.
        pub(in crate::library) fn read_side_json(
            root: &Value,
            read: &mut ScopedRecordReader<'_>,
            max_expanded_bytes: u64,
        ) -> Result<Value, String> {
            check_expanded_limit(max_expanded_bytes)?;
            let limit = max_expanded_bytes.min(MAX_JSON_BYTES);
            let table = Table::read(root, SIDE_TYPE, JSON_TAG, limit, CHUNK_BYTES, read)?;
            let mut bytes = Vec::with_capacity(table.length as usize);
            table.visit_body(read, |chunk| {
                bytes.extend_from_slice(chunk);
                Ok(())
            })?;
            check_json_structure(&bytes)?;
            parse_canonical_json(&bytes)
        }

        fn check_target(kind: u16, length: u32, expected_type: Option<u16>) -> Result<(), String> {
            if matches!(kind, TABLE_TYPE | 11 | 12) || expected_type.is_some_and(|expected| kind != expected) {
                return Err(invalid("reference target type"));
            }
            check_raw_length(kind, length)
        }

        fn row_address(raw: &[u8]) -> RecordRef {
            RecordRef {
                record_type: u16::from_le_bytes(raw[..2].try_into().unwrap()),
                raw_bytes: u32::from_le_bytes(raw[2..6].try_into().unwrap()),
                hash: raw[6..].try_into().unwrap(),
            }
        }

        fn preflight_rows(
            table: &Table,
            read: &mut ScopedRecordReader<'_>,
            max_expanded_bytes: u64,
            expected_type: Option<u16>,
        ) -> Result<(), String> {
            let mut expanded = table.length;
            let mut digest = Sha256::new();
            for index in 0..table.count {
                let shard = table.read_rows(index, read)?;
                let rows = &shard[ROWS_TAG.len()..];
                digest.update(rows);
                for row in rows.chunks_exact(ROW_BYTES) {
                    let address = row_address(row);
                    check_target(address.record_type, address.raw_bytes, expected_type)?;
                    expanded += u64::from(address.raw_bytes);
                    if expanded > max_expanded_bytes {
                        return Err(invalid("reference expansion"));
                    }
                }
            }
            table.verify_digest(digest)
        }

        pub(in crate::library) type SideRefVisitor<'a> =
            dyn FnMut(&Value, &[u8], &mut ScopedRecordReader<'_>) -> Result<(), String> + 'a;

        /// Verify all rows and the expansion budget before any target reads. Visits
        /// preserve occurrences and expose verified target bytes through the same
        /// scope. A consumer decides the role and closure of any edges in the targets.
        /// Visitor effects stay provisional until the complete list succeeds.
        pub(in crate::library) fn read_side_refs(
            root: &Value,
            read: &mut ScopedRecordReader<'_>,
            max_expanded_bytes: u64,
            max_refs: usize,
            expected_type: Option<u16>,
            visit: &mut SideRefVisitor<'_>,
        ) -> Result<usize, String> {
            check_expanded_limit(max_expanded_bytes)?;
            if max_refs > MAX_SIDE_REFS {
                return Err(invalid("reference count limit"));
            }
            if let Some(kind) = expected_type {
                check_target(kind, 0, None)?;
            }
            let row_cap = max_expanded_bytes.min(max_refs as u64 * ROW_BYTES as u64);
            let table = Table::read(root, TABLE_TYPE, LIST_TAG, row_cap, SHARD_BYTES, read)?;
            if table.length % ROW_BYTES as u64 != 0 {
                return Err(invalid("reference row length"));
            }
            preflight_rows(&table, read, max_expanded_bytes, expected_type)?;
            for index in 0..table.count {
                let shard = table.read_rows(index, read)?;
                for row in shard[ROWS_TAG.len()..].chunks_exact(ROW_BYTES) {
                    let address = row_address(row);
                    let value = wire(&address);
                    let raw = read_verified(&address, &value, read)?;
                    visit(&value, &raw, read)?;
                }
            }
            Ok((table.length / ROW_BYTES as u64) as usize)
        }
    }

    mod rows {
        //! Side envelope bindings and authority facts derived from immutable bytes.

        use std::collections::HashSet;

        use serde_json::{json, Value};

        use crate::library::project_store::canonical::canonical_json;
        use crate::library::project_store::codec::pages::ScopedRecordReader;
        use crate::library::MAX_GENERATION;
        use crate::library::project_store::{candidate, frames::Hash};

        use super::records::{read_side_json, visit_side_binary, MAX_SIDE_EXPANDED_BYTES, SMALL_RECORD_BYTES};
        use super::{id, invalid, uint, ActiveWorkflow, SideKey, SideStore, SideVersion};

        pub(in crate::library) struct SideEntity {
            pub(in crate::library) node_id: String,
            pub(in crate::library) change_index: usize,
            pub(in crate::library) bytes: Vec<u8>,
        }

        pub(in crate::library) struct PreparedSideRow {
            key: SideKey,
            expected_version: SideVersion,
            value: Value,
            entities: Vec<SideEntity>,
            version: u64,
            candidate_digest: Option<Hash>,
            record_refs: Vec<Value>,
        }

        impl PreparedSideRow {
            pub(in crate::library) fn key(&self) -> &SideKey {
                &self.key
            }

            pub(in crate::library) fn expected_version(&self) -> SideVersion {
                self.expected_version
            }

            /// Canonical row fields as decoded. Candidate entities retain their
            /// binary root addresses here and are available as owned bytes by position.
            pub(in crate::library) fn value(&self) -> &Value {
                &self.value
            }

            pub(in crate::library) fn entities(&self) -> &[SideEntity] {
                &self.entities
            }

            pub(super) fn candidate_digest(&self) -> Option<Hash> { self.candidate_digest }

            /// Typed closure in first-read order, with the side root first. Repeated
            /// addresses share an entry within this row and can recur in other rows.
            pub(in crate::library) fn record_refs(&self) -> &[Value] {
                &self.record_refs
            }
        }

        pub(super) struct AgentFacts {
            pub(super) window_session_id: String,
            pub(super) operation_id: String,
            pub(super) request_digest: Option<String>,
            pub(super) before: u64,
            pub(super) after: u64,
            pub(super) changed: u64,
            pub(super) can_settle_only: bool,
        }

        pub(super) struct WorkflowFacts {
            pub(super) after: ActiveWorkflow,
            pub(super) replication: bool,
            pub(super) has_receipt: bool,
            pub(super) opening_receipt: bool,
            pub(super) opening_result_bound: bool,
            pub(super) archive_revision: Option<u64>,
            pub(super) archive_lookup: Option<SideKey>,
        }

        fn decode_envelope(mut decoded: Value, project_id: &Value, check: &Value) -> Result<(u64, Value), String> {
            let envelope = decoded.as_object_mut().ok_or_else(|| invalid("row envelope"))?;
            let version = envelope.get("version").and_then(Value::as_u64).unwrap_or(0);
            if envelope.len() != 5 || envelope.get("kind").and_then(Value::as_str) != Some("project-side-write")
                || (version != 1 && (version != 2 || check["store"] == "agentReceipts"))
                || envelope.get("projectId") != Some(project_id) || envelope.get("check") != Some(check)
            {
                return Err(invalid("ordered row envelope"));
            }
            let value = envelope.remove("value").ok_or_else(|| invalid("row value"))?;
            if !value.is_object() || value["id"] != check["id"] {
                return Err(invalid("row key"));
            }
            if version == 1 {
                candidate::reject_descriptors(&value)?;
            }
            Ok((version, value))
        }

        fn logical_digest(value: &Value) -> Option<&str> {
            value.as_str().filter(|digest| digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit()))
        }

        fn operation<'a>(value: &'a Value, project_id: &Value, commit_digest: &str) -> Result<(&'a str, &'a Value), String> {
            let digest = logical_digest(&value["digest"]).ok_or_else(|| invalid("operation receipt digest"))?;
            let receipt = &value["receipt"];
            if !value.is_object() || !receipt.is_object() || digest.eq_ignore_ascii_case(commit_digest)
                || &receipt["projectId"] != project_id || id(&receipt["opId"], 512).is_none()
            {
                return Err(invalid("operation receipt binding"));
            }
            Ok((digest, receipt))
        }

        fn agent_facts(value: &Value, project_id: &Value, commit_digest: &str) -> Result<AgentFacts, String> {
            let (receipt, request) = (&value["receipt"], &value["request"]);
            let window_session_id = id(&receipt["windowSessionId"], 768).ok_or_else(|| invalid("agent window session ID"))?;
            let operation_id = id(&receipt["operationId"], 768).ok_or_else(|| invalid("agent operation ID"))?;
            let before = uint(&receipt["generationBefore"], 1).ok_or_else(|| invalid("agent before generation"))?;
            let after = uint(&receipt["generationAfter"], before).ok_or_else(|| invalid("agent after generation"))?;
            let changed = uint(&receipt["changed"], 0).ok_or_else(|| invalid("agent changed count"))?;
            let key = canonical_json(&json!([project_id, window_session_id, operation_id]))?;
            if !receipt.is_object() || !request.is_object() || value["id"].as_str().map(str::as_bytes) != Some(key.as_slice())
                || &receipt["projectId"] != project_id || &request["projectId"] != project_id
                || request["windowSessionId"] != window_session_id || request["operationId"] != operation_id
                || uint(&request["generation"], 1) != Some(before) || after != before + (changed != 0) as u64
                || uint(&receipt["committedAt"], 0).is_none() || !receipt["diff"].is_object()
            {
                return Err(invalid("agent receipt binding"));
            }
            let mut request_digest = None;
            let mut can_settle_only = false;
            if let Some(saved_operation) = value.get("operation") {
                let (digest, saved) = operation(saved_operation, project_id, commit_digest)?;
                if saved["before"].as_u64() != Some(before) || saved["after"].as_u64() != Some(after)
                    || saved["changed"].as_u64() != Some(changed)
                {
                    return Err(invalid("agent operation receipt generation"));
                }
                request_digest = Some(digest.to_owned());
                can_settle_only = saved["action"] != "edit_commit";
            }
            Ok(AgentFacts {
                window_session_id: window_session_id.to_owned(), operation_id: operation_id.to_owned(),
                request_digest, before, after, changed, can_settle_only,
            })
        }

        fn workflow_state(value: &Value, project_id: &Value) -> Result<ActiveWorkflow, String> {
            let run = &value["run"];
            if !run.is_object() || &run["projectId"] != project_id || run["schemaVersion"] != 2
                || !matches!(run["preset"].as_str(), Some("standard" | "exterior" | "create_workshop" | "replication"))
                || !run["baseMarker"].is_string()
                || !run.get("currentInstance").is_some_and(|item| item.is_null() || id(item, 512).is_some())
                || !run["nodes"].is_object() || !run["artifacts"].is_object() || !run["graph"].is_object()
                || run.get("archived").is_some() || value.get("archived").is_some_and(|item| !item.is_boolean())
            {
                return Err(invalid("workflow row"));
            }
            let mut state = ActiveWorkflow::from_guard(run)?;
            state.archived = value["archived"] == true;
            Ok(state)
        }

        fn validate_workflow_receipt(value: &Value, project_id: &Value, commit_digest: &str) -> Result<(), String> {
            // Commit decoding proved the canonical [projectId, opId] key. The envelope
            // binds that exact check key to this row, including its value.id.
            if logical_digest(&value["digest"]).is_none() || value.get("archived").is_some() {
                return Err(invalid("workflow receipt binding"));
            }
            if let Some(saved_operation) = value.get("operation") {
                let (_, saved) = operation(saved_operation, project_id, commit_digest)?;
                if saved["resultRef"] != value["run"]["runId"] {
                    return Err(invalid("workflow operation receipt binding"));
                }
            }
            Ok(())
        }

        fn validate_archive(archive: &Value, active: &Value, run_id: &str) -> Result<Option<u64>, String> {
            let archive_fields = archive.as_object().expect("checked archive object");
            let active_fields = active.as_object().expect("checked active object");
            let archive_head = archive.get("archiveHead");
            if archive["id"] != run_id || archive["archived"] != true
                || archive_fields.len() - archive_head.is_some() as usize != active_fields.len()
                || archive_fields.iter().any(|(key, value)| {
                    !matches!(key.as_str(), "id" | "archiveHead") && active_fields.get(key) != Some(value)
                }) || active_fields.contains_key("archiveHead")
            {
                return Err(invalid("workflow archive binding"));
            }
            let Some(head) = archive_head else { return Ok(None); };
            if head.as_object().is_none_or(|fields| fields.len() != 2) || !head["baseMarker"].is_string() {
                return Err(invalid("workflow archive head"));
            }
            uint(&head["revision"], 1).map(Some).ok_or_else(|| invalid("workflow archive revision"))
        }

        struct WorkflowSlot {
            index: usize,
            after: ActiveWorkflow,
        }

        fn workflow_facts(
            rows: &[PreparedSideRow],
            slot: WorkflowSlot,
            guard: Option<&ActiveWorkflow>,
            control: &Value,
        ) -> Result<WorkflowFacts, String> {
            let project_id = &control["projectId"];
            let commit_digest = control["digest"].as_str().expect("checked commit digest");
            let active = &rows[slot.index].value;
            let after = slot.after;
            let mut has_receipt = false;
            let mut opening_receipt = false;
            let mut archived = false;
            let mut archive_revision = None;
            for row in rows.iter().filter(|row| matches!(row.key.store, SideStore::WorkflowReceipts | SideStore::WorkflowArchives)) {
                // Canonical values come from the same parser. Entity addresses bind
                // their exact bytes, which each row verifies through the stage scope.
                if row.value["run"] != active["run"] {
                    return Err(invalid("mismatched workflow run"));
                }
                if row.key.store == SideStore::WorkflowArchives {
                    if !after.archived || archived {
                        return Err(invalid("workflow archive"));
                    }
                    archive_revision = validate_archive(&row.value, active, &after.run_id)?;
                    archived = true;
                } else {
                    if after.archived {
                        return Err(invalid("receipt for archived workflow"));
                    }
                    validate_workflow_receipt(&row.value, project_id, commit_digest)?;
                    has_receipt = true;
                    if rows.len() == 2 && slot.index == 0 {
                        opening_receipt = super::matches_opening_receipt(control, &after.run_id, &row.value)?;
                    }
                }
            }
            if archived != after.archived {
                return Err(invalid("missing workflow archive"));
            }
            let archive_lookup = guard.is_none_or(|guard| guard.archived).then(|| SideKey {
                store: SideStore::WorkflowArchives,
                id: after.run_id.clone(),
            });
            let replication = !archived && active["run"]["preset"] == "replication";
            Ok(WorkflowFacts { after, replication, has_receipt, opening_receipt, opening_result_bound: false, archive_revision, archive_lookup })
        }

        // JSON object enumeration visits array-index property names first in numeric order.
        fn array_index(key: &str) -> Option<u32> {
            let index = key.parse::<u32>().ok()?;
            (index != u32::MAX && index.to_string() == key).then_some(index)
        }

        fn read_entities(
            run: &Value,
            read: &mut ScopedRecordReader<'_>,
            remaining: &mut u64,
        ) -> Result<Vec<SideEntity>, String> {
            let artifacts = run["artifacts"].as_object().expect("checked workflow artifacts");
            let mut ordered: Vec<_> = artifacts.iter().collect();
            ordered.sort_by_cached_key(|(key, _)| array_index(key).unwrap_or(u32::MAX));
            let mut entities = Vec::new();
            for (node_id, artifact) in ordered {
                if node_id.is_empty() || node_id.len() > 512 || !artifact.is_object() || artifact["nodeId"] != node_id.as_str() {
                    return Err(invalid("workflow artifact ID"));
                }
                let Some(candidate) = artifact.get("candidate") else { continue; };
                if !candidate.is_object() || candidate["projectId"] != run["projectId"] || candidate["nodeId"] != node_id.as_str()
                    || id(&candidate["candidateId"], 512).is_none()
                {
                    return Err(invalid("workflow candidate"));
                }
                let changes = candidate["changes"].as_array().ok_or_else(|| invalid("candidate changes"))?;
                for (change_index, block) in changes.iter().enumerate() {
                    if !block.is_object() {
                        return Err(invalid("candidate block"));
                    }
                    let Some(reference) = block.get("entity") else { continue; };
                    if block["state"].as_str().is_none_or(|state| state.is_empty() || state == "minecraft:air") {
                        return Err(invalid("candidate entity block"));
                    }
                    let mut bytes = Vec::new();
                    let length = visit_side_binary(reference, read, (*remaining).min(SMALL_RECORD_BYTES), |chunk| {
                        bytes.extend_from_slice(chunk);
                        Ok(())
                    })?;
                    *remaining -= length;
                    entities.push(SideEntity { node_id: node_id.clone(), change_index, bytes });
                }
            }
            Ok(entities)
        }

        fn read_in_row_scope<T>(
            record_refs: &mut Vec<Value>,
            read_staged: &mut ScopedRecordReader<'_>,
            action: impl FnOnce(&mut ScopedRecordReader<'_>) -> Result<T, String>,
        ) -> Result<T, String> {
            let mut seen: HashSet<_> = record_refs.iter().map(|item| item["hash"].as_str().unwrap().to_owned()).collect();
            action(&mut |reference: &Value| {
                let raw = read_staged(reference)?;
                let hash = reference["hash"].as_str().expect("typed reference hash");
                if seen.insert(hash.to_owned()) {
                    record_refs.push(reference.clone());
                }
                Ok(raw)
            })
        }

        fn read_row(
            check: &Value,
            root: &Value,
            project_id: &Value,
            read_staged: &mut ScopedRecordReader<'_>,
        ) -> Result<PreparedSideRow, String> {
            let store = SideStore::parse(&check["store"])?;
            let id = check["id"].as_str().expect("checked side key").to_owned();
            let expected_version = check["runVersion"].as_u64().map_or(SideVersion::Missing, SideVersion::Run);
            let mut record_refs = Vec::new();
            let decoded = read_in_row_scope(&mut record_refs, read_staged, |read| read_side_json(root, read, MAX_SIDE_EXPANDED_BYTES))?;
            let (version, value) = decode_envelope(decoded, project_id, check)?;
            Ok(PreparedSideRow { key: SideKey { store, id }, expected_version, value,
                entities: Vec::new(), version, candidate_digest: None, record_refs })
        }

        pub(super) fn prepare_rows(
            control: &Value,
            guard: Option<&ActiveWorkflow>,
            read_staged: &mut ScopedRecordReader<'_>,
            mut remaining: u64,
        ) -> Result<(Vec<PreparedSideRow>, Option<AgentFacts>, Option<WorkflowFacts>), String> {
            let project_id = &control["projectId"];
            let commit_digest = control["digest"].as_str().expect("checked commit digest");
            let checks = control["sideChecks"].as_array().expect("checked side slots");
            let roots = control["sideRefs"].as_array().expect("checked side roots");
            let mut rows = Vec::with_capacity(checks.len());
            let mut agent = None;
            let mut slot = None;
            for (check, root) in checks.iter().zip(roots) {
                let row = read_row(check, root, project_id, read_staged)?;
                match row.key.store {
                    SideStore::AgentReceipts => {
                        if agent.is_some() {
                            return Err(invalid("multiple agent receipts"));
                        }
                        agent = Some(agent_facts(&row.value, project_id, commit_digest)?);
                    }
                    SideStore::WorkflowRuns => {
                        let after = workflow_state(&row.value, project_id)?;
                        let previous = check["runVersion"].as_u64().unwrap_or(0);
                        let next = &control["next"];
                        let resume = control["opId"].as_str().is_some_and(|id| id.starts_with("workflow-resume:"));
                        let version_ok = if resume {
                            previous == 0 && guard.is_none() && checks.len() == 1 && control["origin"] == "workflow"
                                && control["mutation"]["kind"] == "none" && next["generation"] == 1
                                && next["refs"]["attachments"]["hash"].as_str().is_some_and(|hash|
                                    control["opId"] == format!("workflow-resume:{}:{hash}", after.run_version))
                        } else {
                            previous < MAX_GENERATION && after.run_version == previous + 1
                        };
                        if !version_ok || !row.value["initialBaseMarker"].is_string() {
                            return Err(invalid("workflow slot version or base marker"));
                        }
                        slot = Some(WorkflowSlot { index: rows.len(), after });
                    }
                    _ => { workflow_state(&row.value, project_id)?; }
                }
                rows.push(row);
            }
            let workflow = slot.map(|slot| workflow_facts(&rows, slot, guard, control)).transpose()?;
            for row in rows.iter_mut().filter(|row| row.key.store != SideStore::AgentReceipts) {
                let run = &row.value["run"];
                if row.version == 2 {
                    let candidates = read_in_row_scope(&mut row.record_refs, read_staged, |read|
                        candidate::payloads(&row.value, read, &mut remaining))?;
                    if row.key.store == SideStore::WorkflowReceipts && workflow.as_ref().is_some_and(|facts| facts.opening_receipt) {
                        row.candidate_digest = Some(candidate::row_digest(&row.value, &candidates)?);
                    }
                } else {
                    row.entities = read_in_row_scope(&mut row.record_refs, read_staged, |read| read_entities(run, read, &mut remaining))?;
                }
            }
            Ok((rows, agent, workflow))
        }
    }
}

pub(in crate::library) mod attachments {
    //! Native attachment preflight for the isolated v3 store. All readers and
    //! provenance lookups are capabilities held by the backend for this write.

    use std::collections::BTreeMap;

    use serde_json::Value;

    use crate::library::project_store::canonical::{head_token, Commit};
    use crate::library::project_store::frames::{hash_hex, RecordRef};
    use crate::library::project_store::codec::pages::ScopedRecordReader;
    use crate::library::project_store::sides::slots::{VerifiedReferenceManifest, VerifiedReferenceManifests};

    pub(in crate::library) use links::{
        AttachmentEvidence, BaseRecipeKey, RecipeBackend, RecipeBinding, RecipeProof, RecipeScope,
    };
    pub(in crate::library) use slots::{AttachmentCodecs, ContextBundleSource, ScopedRecipeMacro};

    use links::{Context, LinkPlan};
    use payloads::RoleResult;
    use records::{descriptor, nullable_address, Closure};

    type Result<T> = std::result::Result<T, String>;
    type Size = [i64; 3];

    fn invalid(field: &str) -> String {
        format!("Invalid project record attachment {field}")
    }

    // Enum order is the canonical UTF-8 role order.
    #[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
    pub(in crate::library) enum AttachmentRole {
        Assets,
        Attachments,
        ContextBundle,
        Evidence,
        Inspection,
        ManifestExtras,
        Originals,
        Recipes,
        ReferenceAssets,
        SideRefs,
        SiteLink,
        SkillSnapshots,
        WorkflowHistory,
        WorkflowRun,
    }

    impl AttachmentRole {
        const ALL: [Self; 14] = [
            Self::Assets, Self::Attachments, Self::ContextBundle, Self::Evidence, Self::Inspection,
            Self::ManifestExtras, Self::Originals, Self::Recipes, Self::ReferenceAssets, Self::SideRefs,
            Self::SiteLink, Self::SkillSnapshots, Self::WorkflowHistory, Self::WorkflowRun,
        ];

        pub(in crate::library) fn name(self) -> &'static str {
            match self {
                Self::Assets => "assets",
                Self::Attachments => "attachments",
                Self::ContextBundle => "contextBundle",
                Self::Evidence => "evidence",
                Self::Inspection => "inspection",
                Self::ManifestExtras => "manifestExtras",
                Self::Originals => "originals",
                Self::Recipes => "recipes",
                Self::ReferenceAssets => "referenceAssets",
                Self::SideRefs => "sideRefs",
                Self::SiteLink => "siteLink",
                Self::SkillSnapshots => "skillSnapshots",
                Self::WorkflowHistory => "workflowHistory",
                Self::WorkflowRun => "workflowRun",
            }
        }

        fn record_type(self) -> u16 {
            match self {
                Self::Attachments | Self::Originals | Self::SideRefs => 9,
                _ => 10,
            }
        }
    }

    #[derive(Clone, Debug, Eq, PartialEq)]
    pub(in crate::library) struct AttachmentDescriptor {
        reference: RecordRef,
        roles: BTreeMap<AttachmentRole, RecordRef>,
    }

    impl AttachmentDescriptor {
        pub(in crate::library) fn reference(&self) -> RecordRef {
            self.reference
        }

        pub(in crate::library) fn roles(&self) -> impl ExactSizeIterator<Item = (AttachmentRole, RecordRef)> + '_ {
            self.roles.iter().map(|(&role, &reference)| (role, reference))
        }

        pub(in crate::library) fn role(&self, role: AttachmentRole) -> Option<RecordRef> {
            self.roles.get(&role).copied()
        }
    }

    struct ReferenceManifest {
        id: String,
        rows: Vec<Value>,
    }

    impl ReferenceManifest {
        fn borrow(&self) -> VerifiedReferenceManifest<'_> {
            VerifiedReferenceManifest { id: &self.id, assets: &self.rows }
        }
    }

    /// The read closures contain full addresses, deduplicated in first-read
    /// order within each scope. Unchanged roles retain their authenticated edges
    /// through the selected prior head. A changed-role read may reuse a pinned
    /// dependency; the backend still determines which reads consumed the seal.
    pub(in crate::library) struct PreparedProjectRecordAttachments {
        before: Option<AttachmentDescriptor>,
        after: Option<AttachmentDescriptor>,
        prior_reads: Vec<RecordRef>,
        reachable_reads: Vec<RecordRef>,
        changed: Vec<AttachmentRole>,
        before_reference_id: Option<String>,
        after_reference_id: Option<String>,
        before_references: Option<ReferenceManifest>,
        after_references: Option<ReferenceManifest>,
        // None means no recipe collection was traversed. A traversed empty
        // collection has Some(empty). The collection address comes from after.
        recipe_bindings: Option<Vec<RecipeBinding>>,
        site_link: Option<Value>,
        manifest_extras: Option<Value>,
    }

    impl PreparedProjectRecordAttachments {
        pub(in crate::library) fn before(&self) -> Option<&AttachmentDescriptor> { self.before.as_ref() }
        pub(in crate::library) fn after(&self) -> Option<&AttachmentDescriptor> { self.after.as_ref() }
        pub(in crate::library) fn prior_reads(&self) -> &[RecordRef] { &self.prior_reads }
        pub(in crate::library) fn reachable_reads(&self) -> &[RecordRef] { &self.reachable_reads }
        pub(in crate::library) fn changed_roles(&self) -> &[AttachmentRole] { &self.changed }
        pub(in crate::library) fn reference_ids(&self) -> (Option<&str>, Option<&str>) {
            (self.before_reference_id.as_deref(), self.after_reference_id.as_deref())
        }
        pub(in crate::library) fn reference_manifests(&self) -> Option<VerifiedReferenceManifests<'_>> {
            Some(VerifiedReferenceManifests {
                before: self.before_references.as_ref().map(ReferenceManifest::borrow),
                after: self.after_references.as_ref()?.borrow(),
            })
        }
        pub(in crate::library) fn recipe_collection(&self) -> Option<RecordRef> {
            role(self.after(), AttachmentRole::Recipes)
        }
        pub(in crate::library) fn recipe_bindings(&self) -> Option<&[RecipeBinding]> { self.recipe_bindings.as_deref() }
        pub(in crate::library) fn site_link(&self) -> Option<&Value> { self.site_link.as_ref() }
        pub(in crate::library) fn manifest_extras(&self) -> Option<&Value> { self.manifest_extras.as_ref() }
    }

    /// read_staged: exact sealed inventory. read_prior: exact selected prior pin.
    /// read_reachable: sealed inventory first, otherwise exact eligible prior
    /// membership. The backend keeps the scopes live through publication.
    pub(in crate::library) struct AttachmentReaders<'a, 'scope> {
        pub(in crate::library) staged: &'a mut ScopedRecordReader<'scope>,
        pub(in crate::library) prior: &'a mut ScopedRecordReader<'scope>,
        pub(in crate::library) reachable: &'a mut ScopedRecordReader<'scope>,
    }

    fn role(descriptor: Option<&AttachmentDescriptor>, role: AttachmentRole) -> Option<RecordRef> {
        descriptor.and_then(|descriptor| descriptor.role(role))
    }

    fn check_originals(context: &Context, descriptor: Option<&AttachmentDescriptor>) -> Result<()> {
        if context.source_format.is_some() && role(descriptor, AttachmentRole::Originals).is_none() {
            return Err(invalid("source format without originals"));
        }
        Ok(())
    }

    fn same_address(left: Option<RecordRef>, right: Option<RecordRef>) -> Result<bool> {
        if let (Some(left), Some(right)) = (left, right) {
            if left.hash == right.hash && left != right {
                return Err(invalid("conflicting typed address"));
            }
        }
        Ok(left == right)
    }

    pub(in crate::library) fn read_project_attachment_descriptor(
        reference: Option<RecordRef>,
        read: &mut ScopedRecordReader<'_>,
    ) -> Result<Option<AttachmentDescriptor>> {
        reference.map(|reference| descriptor(reference, read)).transpose()
    }

    /// Walk the complete attachment closure of the already verified successor.
    /// The supplied reader serves only membership reads. Recipe marker and
    /// flattened-source authority were established by attachment preflight.
    pub(in crate::library) fn walk_project_attachment_after(
        successor: &Value,
        read: &mut ScopedRecordReader<'_>,
        codecs: &mut dyn AttachmentCodecs,
    ) -> Result<()> {
        let context = Context::new(&successor["summary"])?;
        let reference = nullable_address(&successor["refs"]["attachments"])?;
        let after = read_project_attachment_descriptor(reference, read)?;
        check_originals(&context, after.as_ref())?;
        if let Some(after) = after {
            for (role, root) in after.roles() {
                // Keep the same role budgets and validators as semantic preflight.
                // Their decoded facts are not provenance for this publication.
                Closure::default().scan(role, root, &context, false, read, codecs)?;
            }
        }
        Ok(())
    }

    /// Resolve the attachment claim from actual staged intent and independent
    /// transition evidence. The planner derives the next head, validates signed
    /// side effects, and rechecks the pin, lease, authority and plan before CAS.
    pub(in crate::library) fn prepare_project_record_attachments(
        request: &Commit,
        before: Option<&Value>,
        evidence: AttachmentEvidence<'_>,
        readers: AttachmentReaders<'_, '_>,
        recipes: &mut dyn RecipeBackend,
        codecs: &mut dyn AttachmentCodecs,
    ) -> Result<PreparedProjectRecordAttachments> {
        let control = request.as_value();
        let kind = control["mutation"]["kind"].as_str().ok_or_else(|| invalid("mutation"))?;
        if (kind == "create") != before.is_none() {
            return Err(invalid("prior head presence"));
        }
        if let Some(head) = before {
            if head["id"] != control["projectId"] || head_token(head)? != control["expected"] {
                return Err(invalid("prior head binding"));
            }
        }

        let before_ref = before.map(|head| nullable_address(&head["refs"]["attachments"])).transpose()?.flatten();
        let previous = before.map(|head| links::Context::new(&head["summary"])).transpose()?;
        let plan = LinkPlan::new(control, before, previous, evidence, readers.staged)?;
        let mut prior_scope = Closure::default();
        let mut reachable_scope = Closure::default();
        let prior = prior_scope.read_descriptor(before_ref, readers.prior)?;
        let next_ref = plan.as_ref().map_or(
            if kind == "delete" { None } else { before_ref },
            |plan| plan.reference,
        );
        let reuse = same_address(before_ref, next_ref)?;
        // A replacement verifies every role even when the descriptor is equal.
        let snapshot = plan.as_ref().is_some_and(LinkPlan::is_snapshot);
        let after = if reuse && !snapshot {
            prior.clone()
        } else {
            reachable_scope.read_descriptor(next_ref, readers.reachable)?
        };
        if let Some(plan) = &plan { check_originals(&plan.context, after.as_ref())?; }

        let mut result = PreparedProjectRecordAttachments {
            before_reference_id: role(prior.as_ref(), AttachmentRole::ReferenceAssets)
                .map(|reference| hash_hex::encode(&reference.hash)),
            after_reference_id: role(after.as_ref(), AttachmentRole::ReferenceAssets)
                .map(|reference| hash_hex::encode(&reference.hash)),
            before: prior, after, prior_reads: Vec::new(), reachable_reads: Vec::new(),
            changed: Vec::new(), before_references: None, after_references: None,
            recipe_bindings: None, site_link: None, manifest_extras: None,
        };
        for current_role in AttachmentRole::ALL {
            let old = role(result.before(), current_role);
            let new = role(result.after(), current_role);
            let changed = !same_address(old, new)?;
            if changed {
                result.changed.push(current_role);
            }
            if let (Some(plan), Some(reference)) = (&plan, new) {
                if changed || snapshot || plan.needs_recheck(current_role, previous) {
                    let collect_references = plan.reference_append && changed && current_role == AttachmentRole::ReferenceAssets;
                    let resolved = if changed || snapshot {
                        reachable_scope.scan(current_role, reference, &plan.context, collect_references, readers.reachable, codecs)?
                    } else {
                        prior_scope.scan(current_role, reference, &plan.context, collect_references, readers.prior, codecs)?
                    };
                    result.apply(resolved, plan, recipes)?;
                }
            }
        }
        if result.after_references.is_some() {
            if let (Some(reference), Some(context)) = (role(result.before(), AttachmentRole::ReferenceAssets), previous) {
                let RoleResult::References(rows) = prior_scope.scan(
                    AttachmentRole::ReferenceAssets, reference, &context, true, readers.prior, codecs,
                )? else { return Err(invalid("before reference manifest")); };
                result.before_references = Some(rows);
            }
        }
        prior_scope.check_compatible(&reachable_scope)?;
        result.prior_reads = prior_scope.into_refs();
        result.reachable_reads = reachable_scope.into_refs();
        Ok(result)
    }

    impl PreparedProjectRecordAttachments {
        fn apply(&mut self, result: RoleResult, plan: &LinkPlan<'_>, recipes: &mut dyn RecipeBackend) -> Result<()> {
            match result {
                RoleResult::Verified => (),
                RoleResult::Recipes(items) => self.recipe_bindings = Some(plan.bind_recipes(items, recipes)?),
                RoleResult::References(rows) => self.after_references = Some(rows),
                RoleResult::SiteLink(value) => self.site_link = Some(value),
                RoleResult::Extras(value) => self.manifest_extras = Some(value),
            }
            Ok(())
        }
    }

    mod links {
        use serde_json::Value;

        use crate::library::{
            project_store::commit::VerifiedProjectRecordEdit,
            project_store::frames::RecordRef,
            project_store::indexes::geometry::{ProjectRecordGeometry, Occupancy},
            project_store::codec::heads::{ProjectHeadEffectiveRefs, ProjectHeadWriteOrigin},
            project_store::codec::pages::ScopedRecordReader,
            project_store::codec::path::{ProjectPathPoint, ProjectPathRecord},
        };

        use super::records::{address, bool_field, direct_json, nullable_address, number, shape};
        use super::{invalid, AttachmentRole, Result, Size};

        /// Native replay and admission facts. Construct from the exact staged request,
        /// verified path and selected prior pin. These facts are not an IPC DTO.
        pub(in crate::library) enum AttachmentEvidence<'a> {
            Snapshot {
                snapshot: RecordRef,
                geometry: &'a Occupancy,
                cursor: &'a ProjectPathPoint,
                latest: &'a ProjectPathPoint,
            },
            Update(&'a VerifiedProjectRecordEdit),
            Append {
                edit: &'a VerifiedProjectRecordEdit,
                geometry: &'a ProjectRecordGeometry<'a>,
                successor: &'a ProjectPathRecord,
            },
            Inherit,
        }

        #[derive(Clone, Copy)]
        pub(in crate::library) enum RecipeScope<'a> {
            /// Bind to an independently verified normalized capture and the exact
            /// reader for that import. The signed intent is an identity, not evidence
            /// that the input was current-only.
            Snapshot { project_id: &'a str, op_id: &'a str, snapshot: RecordRef },
            /// Complete backend-selected head row, including tip, refs digest, path
            /// counters, CAS token and base edges, held under an immutable live pin.
            Pinned { head: &'a Value },
        }

        #[derive(Clone, Debug, Eq, PartialEq, serde::Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        pub(in crate::library) struct BaseRecipeKey {
            pub(in crate::library) base_id: String,
            pub(in crate::library) base: RecordRef,
            pub(in crate::library) base_metadata: RecordRef,
            pub(in crate::library) marker: String,
            pub(in crate::library) recipe: RecordRef,
        }

        #[derive(Debug, Eq, PartialEq)]
        pub(in crate::library) enum RecipeProof {
            SnapshotMarker(u64),
            RetainedMarker(u64),
            SuccessorMarker(u64),
            /// New provenance to install with this capture and resulting head.
            InstallFlattened(BaseRecipeKey),
            /// Existing provenance checked under the exact prior pin. Keep its durable row.
            RetainFlattened(BaseRecipeKey),
        }

        #[derive(Debug, Eq, PartialEq)]
        pub(in crate::library) struct RecipeBinding {
            pub(in crate::library) marker: String,
            pub(in crate::library) item: RecordRef,
            pub(in crate::library) proof: RecipeProof,
        }

        pub(in crate::library) trait RecipeBackend {
            /// First occurrence on the exact verified branch, or proven absence.
            /// Snapshot scope permits lookup through latestVersion, including redo.
            /// Pinned scope must use a fenced index tied to the whole selected head.
            fn first_marker(&mut self, scope: RecipeScope<'_>, marker: &str, through: u64) -> Result<Option<u64>>;

            /// Return the stored exact key, or proven absence. Snapshot evidence exists
            /// only for an independently validated current-only source. Pinned evidence
            /// comes from a live durable provenance row for this base and recipe item.
            fn flattened_recipe(&mut self, scope: RecipeScope<'_>, key: &BaseRecipeKey) -> Result<Option<BaseRecipeKey>>;
        }

        #[derive(Clone, Copy)]
        pub(super) struct Context {
            pub(super) size: Size,
            pub(super) source_format: Option<SourceFormat>,
        }

        #[derive(Clone, Copy, PartialEq, Eq)]
        pub(super) enum SourceFormat {
            Schem,
            Litematic,
            Nbt,
            Schematic,
        }

        impl SourceFormat {
            pub(super) fn optional(value: Option<&Value>) -> Result<Option<Self>> {
                value.map(|value| match value.as_str() {
                    Some("schem") => Ok(Self::Schem),
                    Some("litematic") => Ok(Self::Litematic),
                    Some("nbt") => Ok(Self::Nbt),
                    Some("schematic") => Ok(Self::Schematic),
                    _ => Err(invalid("source format")),
                }).transpose()
            }
        }

        fn size(value: &Value) -> Result<Size> {
            Ok([number(&value["width"], 1)?, number(&value["height"], 1)?, number(&value["length"], 1)?])
        }

        impl Context {
            pub(super) fn new(summary: &Value) -> Result<Self> {
                Ok(Self { size: size(&summary["size"])?, source_format: SourceFormat::optional(summary.get("sourceFormat"))? })
            }
        }

        struct Base {
            id: String,
            geometry: RecordRef,
            metadata: RecordRef,
        }

        impl Base {
            fn read(id: &Value, root: &Value, metadata: &Value) -> Result<Self> {
                let id = id.as_str().filter(|id| !id.is_empty()).ok_or_else(|| invalid("base ID"))?;
                Ok(Self { id: id.to_owned(), geometry: address(root, 2)?, metadata: address(metadata, 10)? })
            }
        }

        pub(super) struct LinkPlan<'a> {
            pub(super) reference: Option<RecordRef>,
            pub(super) context: Context,
            pub(super) reference_append: bool,
            scope: RecipeScope<'a>,
            base: Base,
            through: u64,
            latest: u64,
            successor: Option<(&'a str, u64)>,
        }

        fn request_id<'a>(control: &'a Value, field: &str) -> Result<&'a str> {
            control[field].as_str().ok_or_else(|| invalid("control identity"))
        }

        impl<'a> LinkPlan<'a> {
            pub(super) fn new(
                control: &'a Value,
                before: Option<&'a Value>,
                previous: Option<Context>,
                evidence: AttachmentEvidence<'a>,
                staged: &mut ScopedRecordReader<'_>,
            ) -> Result<Option<Self>> {
                let mutation = &control["mutation"];
                let kind = mutation["kind"].as_str();
                let plan = match (kind, evidence) {
                    (Some("create" | "replace"), AttachmentEvidence::Snapshot { snapshot, geometry, cursor, latest }) => {
                        Self::snapshot(control, snapshot, geometry, cursor, latest, staged)?
                    }
                    (Some("update"), AttachmentEvidence::Update(edit)) => {
                        Self::edit(control, before.unwrap(), previous.unwrap(), edit, None, staged)?
                    }
                    (Some("append"), AttachmentEvidence::Append { edit, geometry, successor }) => {
                        Self::edit(control, before.unwrap(), previous.unwrap(), edit, Some((geometry, successor)), staged)?
                    }
                    (Some("move" | "copy" | "none" | "delete"), AttachmentEvidence::Inherit) => return Ok(None),
                    _ => return Err(invalid("transition evidence binding")),
                };
                Ok(Some(plan))
            }

            fn snapshot(
                control: &'a Value,
                snapshot: RecordRef,
                geometry: &Occupancy,
                cursor: &ProjectPathPoint,
                tip: &ProjectPathPoint,
                staged: &mut ScopedRecordReader<'_>,
            ) -> Result<Self> {
                if snapshot != address(&control["mutation"]["snapshot"], 10)? {
                    return Err(invalid("snapshot address"));
                }
                let intent = direct_json(snapshot, 4 * 1024 * 1024, staged)?;
                shape(&intent, &["formatVersion", "kind", "baseId", "lineage", "summary", "cursor", "latestVersion",
                    "revision", "blockRevision", "base", "tip", "cursorNode", "checkpoint", "baseMetadata", "attachments"], &[])?;
                let context = Context::new(&intent["summary"])?;
                if intent["formatVersion"] != 3 || intent["kind"] != "snapshot"
                    || geometry.size() != context.size || geometry.root() != cursor.root
                    || cursor.token["position"] != intent["cursor"] || cursor.token["path"] != intent["cursorNode"]
                    || tip.token["position"] != intent["latestVersion"] || tip.token["path"] != intent["tip"]
                    || (intent["cursor"] == 0 && cursor.root != intent["base"])
                {
                    return Err(invalid("verified snapshot facts"));
                }
                let latest = number(&intent["latestVersion"], 0)? as u64;
                if number(&intent["cursor"], 0)? as u64 > latest {
                    return Err(invalid("snapshot cursor"));
                }
                Ok(Self {
                    scope: RecipeScope::Snapshot {
                        project_id: request_id(control, "projectId")?,
                        op_id: request_id(control, "opId")?,
                        snapshot,
                    },
                    base: Base::read(&intent["baseId"], &intent["base"], &intent["baseMetadata"])?,
                    context,
                    reference: nullable_address(&intent["attachments"])?,
                    through: latest, latest, successor: None, reference_append: false,
                })
            }

            fn edit(
                control: &'a Value,
                before: &'a Value,
                previous: Context,
                edit: &VerifiedProjectRecordEdit,
                append: Option<(&'a ProjectRecordGeometry<'a>, &'a ProjectPathRecord)>,
                staged: &mut ScopedRecordReader<'_>,
            ) -> Result<Self> {
                let mutation = &control["mutation"];
                let address = address(&mutation["intent"], 10)?;
                let intent = direct_json(address, 4 * 1024 * 1024, staged)?;
                let refs = &before["refs"];
                let claim = intent.get("attachments").unwrap_or(&refs["attachments"]);
                let current = append.map_or(&refs["current"], |(geometry, _)| &geometry.root);
                let effective = ProjectHeadEffectiveRefs { current, parts: &refs["parts"], workflow: &refs["workflow"] };
                let admission = edit.head_edit(effective, claim)?;
                let origin = edit.head_authority().origin;
                let origin_name = match origin {
                    ProjectHeadWriteOrigin::User => "user",
                    ProjectHeadWriteOrigin::Agent => "agent",
                    ProjectHeadWriteOrigin::Workflow => "workflow",
                };
                if admission.intent != &intent || control["origin"] != origin_name {
                    return Err(invalid("edit admission binding"));
                }
                let context = Context {
                    size: size(admission.size)?,
                    source_format: match intent["summary"].get("sourceFormat") {
                        Some(value) => SourceFormat::optional(Some(value))?,
                        None => previous.source_format,
                    },
                };
                let change = &intent["size"];
                let size_matches = match change["kind"].as_str() {
                    Some("keep") => context.size == previous.size,
                    Some("grow" | "resize") => size(&change["before"])? == previous.size
                        && size(&change["after"])? == context.size,
                    _ => false,
                };
                if !size_matches {
                    return Err(invalid("edit size evidence"));
                }
                let latest = number(&before["latestVersion"], 0)? as u64;
                let cursor = number(&before["cursor"], 0)? as u64;
                let successor = append.map(|(geometry, successor)| {
                    append_marker(mutation, before, geometry, successor, &context, previous.size, cursor)
                }).transpose()?.flatten();
                let reference_append = append.is_none() && origin == ProjectHeadWriteOrigin::Workflow
                    && control["guard"].is_object() && bool_field(&control["guard"], "archived")? != Some(true)
                    && control["sideChecks"].as_array().is_some_and(|checks| checks.iter().any(|check| check["store"] == "workflowRuns"));
                Ok(Self {
                    context, reference: nullable_address(claim)?, reference_append,
                    scope: RecipeScope::Pinned { head: before },
                    base: Base::read(&before["baseId"], &refs["base"], &refs["baseMetadata"])?,
                    through: if append.is_some() { cursor } else { latest },
                    latest, successor,
                })
            }

            pub(super) fn is_snapshot(&self) -> bool {
                matches!(self.scope, RecipeScope::Snapshot { .. })
            }

            pub(super) fn needs_recheck(&self, role: AttachmentRole, previous: Option<Context>) -> bool {
                let Some(previous) = previous else { return false; };
                match role {
                    AttachmentRole::Originals => previous.source_format != self.context.source_format,
                    AttachmentRole::Recipes => self.through < self.latest
                        || self.context.size.iter().zip(previous.size).any(|(next, old)| *next < old),
                    _ => false,
                }
            }

            pub(super) fn bind_recipes(
                &self,
                items: Vec<(String, RecordRef)>,
                backend: &mut dyn RecipeBackend,
            ) -> Result<Vec<RecipeBinding>> {
                items.into_iter().map(|(marker, item)| {
                    let proof = self.prove_recipe(&marker, item, backend)?;
                    Ok(RecipeBinding { marker, item, proof })
                }).collect()
            }

            fn prove_recipe(&self, marker: &str, item: RecordRef, backend: &mut dyn RecipeBackend) -> Result<RecipeProof> {
                if let Some((_, position)) = self.successor.filter(|(next, _)| *next == marker) {
                    return Ok(RecipeProof::SuccessorMarker(position));
                }
                if self.through != 0 {
                    if let Some(position) = backend.first_marker(self.scope, marker, self.through)? {
                        if position == 0 || position > self.latest {
                            return Err(invalid("retained marker position"));
                        }
                        if position <= self.through {
                            return Ok(if self.is_snapshot() { RecipeProof::SnapshotMarker(position) }
                                else { RecipeProof::RetainedMarker(position) });
                        }
                    }
                }
                let key = BaseRecipeKey {
                    base_id: self.base.id.clone(), base: self.base.geometry, base_metadata: self.base.metadata,
                    marker: marker.to_owned(), recipe: item,
                };
                if backend.flattened_recipe(self.scope, &key)?.as_ref() != Some(&key) {
                    return Err(invalid("exact flattened recipe provenance"));
                }
                Ok(if self.is_snapshot() { RecipeProof::InstallFlattened(key) } else { RecipeProof::RetainFlattened(key) })
            }
        }

        fn append_marker<'a>(
            mutation: &Value,
            before: &Value,
            geometry: &'a ProjectRecordGeometry<'_>,
            successor: &ProjectPathRecord,
            context: &Context,
            prior_size: Size,
            cursor: u64,
        ) -> Result<Option<(&'a str, u64)>> {
            let node = successor.node();
            let step = geometry.step();
            let metadata = step.metadata();
            let parent = before["headEditId"].as_str().or_else(|| before["baseId"].as_str());
            if successor.reference() != &mutation["path"] || step.reference() != &mutation["step"]
                || &node.step != step.reference() || before["baseId"].as_str() != Some(node.base_id.as_str())
                || node.position != cursor + 1 || Some(node.parent_id.as_str()) != parent
                || node.previous.as_ref() != before["refs"].get("cursorNode").filter(|ref_value| !ref_value.is_null())
                || metadata.id != node.node_id || metadata.parent_id != node.parent_id || step.version() != node.position
                || geometry.prior_root != before["refs"]["current"] || geometry.root != node.root
                || geometry.prior_size != prior_size || geometry.target_size != context.size
            {
                return Err(invalid("verified successor marker binding"));
            }
            Ok(metadata.entry.as_ref().and_then(|entry| entry.marker.as_deref()).map(|marker| (marker, node.position)))
        }
    }

    mod payloads {
        use std::collections::{HashMap, HashSet};

        use base64::{engine::general_purpose::STANDARD, Engine as _};
        use serde_json::{json, Value};

        use crate::library::{
            project_protocol::validate_payload,
            project_store::frames::{hash_hex, RecordRef},
            project_store::codec::pages::{read_page, walk_directory, ScopedRecordReader},
            project_store::sides::slots::{visit_side_binary, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS},
            MAX_GENERATION,
        };

        use super::links::{Context, SourceFormat};
        use super::records::{
            address, bool_field, collection, direct_json, envelope, items, number, object, opaque_address,
            read_json, shape, text, verified_read, wire, Identities, SMALL_RECORD_BYTES,
        };
        use super::slots::{verify_context_bundle, verify_site_link};
        use super::{invalid, AttachmentCodecs, AttachmentRole, ReferenceManifest, Result};

        use recipe::verify_recipe;

        const REFERENCE_BYTES: u64 = 2 * 1024 * 1024;
        const NODE_REFERENCE_BYTES: u64 = 8 * 1024 * 1024;

        pub(super) enum RoleResult {
            Verified,
            Recipes(Vec<(String, RecordRef)>),
            References(ReferenceManifest),
            SiteLink(Value),
            Extras(Value),
        }

        pub(super) fn verify_role(
            role: AttachmentRole,
            reference: RecordRef,
            context: &Context,
            collect_references: bool,
            read: &mut ScopedRecordReader<'_>,
            codecs: &mut dyn AttachmentCodecs,
        ) -> Result<RoleResult> {
            match role {
                AttachmentRole::Assets => verify_assets(reference, read)?,
                AttachmentRole::Attachments => {
                    let mut count = 0;
                    verify_attachments(reference, "attachments", read, &mut count)?;
                }
                AttachmentRole::ContextBundle => verify_context_bundle(reference, read, codecs)?,
                AttachmentRole::Evidence | AttachmentRole::SkillSnapshots | AttachmentRole::WorkflowHistory => {
                    verify_archive(role.name(), reference, false, read)?;
                }
                AttachmentRole::Inspection => verify_inspection(reference, read)?,
                AttachmentRole::ManifestExtras => return Ok(RoleResult::Extras(verify_extras(reference, read)?)),
                AttachmentRole::Originals => verify_originals(reference, context.source_format, read)?,
                AttachmentRole::Recipes => return Ok(RoleResult::Recipes(verify_recipes(reference, context, read, codecs)?)),
                AttachmentRole::ReferenceAssets => {
                    if let Some(manifest) = verify_references(reference, collect_references, read)? {
                        return Ok(RoleResult::References(manifest));
                    }
                }
                AttachmentRole::SideRefs => verify_side_refs(reference, read)?,
                AttachmentRole::SiteLink => {
                    let value = read_json(reference, read)?;
                    verify_site_link(&value)?;
                    return Ok(RoleResult::SiteLink(value));
                }
                AttachmentRole::WorkflowRun => verify_archive(role.name(), reference, true, read)?,
            }
            Ok(RoleResult::Verified)
        }

        fn verify_binary(value: &Value, read: &mut ScopedRecordReader<'_>) -> Result<()> {
            let reference = address(value, 10)?;
            visit_side_binary(&wire(reference), read, MAX_SIDE_EXPANDED_BYTES, |_| Ok(()))?;
            Ok(())
        }

        fn verify_extras(reference: RecordRef, read: &mut ScopedRecordReader<'_>) -> Result<Value> {
            let value = direct_json(reference, SMALL_RECORD_BYTES, read)?;
            shape(&value, &["tag"], &["extensions", "optionalRefs"])?;
            if value["tag"] != "project.attachments.extras@3" {
                return Err(invalid("manifest extras tag"));
            }
            if let Some(extensions) = value.get("extensions") {
                object(extensions)?;
            }
            if let Some(refs) = value.get("optionalRefs") {
                let refs = refs.as_array().ok_or_else(|| invalid("optional manifest references"))?;
                for target in refs {
                    verified_read(opaque_address(target)?, read)?;
                }
            }
            Ok(value)
        }

        fn media_type(value: &Value) -> Result<()> {
            let mime = value.as_str().filter(|mime| mime.len() <= 255)
                .ok_or_else(|| invalid("media type"))?;
            let (kind, name) = mime.split_once('/').ok_or_else(|| invalid("media type"))?;
            let token = |part: &str| !part.is_empty() && part.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&byte)
            });
            if !token(kind) || !token(name) {
                return Err(invalid("media type"));
            }
            Ok(())
        }

        fn count_item(count: &mut usize) -> Result<()> {
            *count += 1;
            if *count > MAX_SIDE_REFS { return Err(invalid("side item count")); }
            Ok(())
        }

        fn verify_attachments(
            root: RecordRef,
            role: &str,
            read: &mut ScopedRecordReader<'_>,
            count: &mut usize,
        ) -> Result<()> {
            let mut ids = Identities::default();
            items(root, role, read, &mut |_, row, read| {
                count_item(count)?;
                shape(&row, &["id", "bytes"], &["name", "mediaType"])?;
                ids.add(text(&row["id"], 512)?, 0)?;
                if let Some(name) = row.get("name") { text(name, 1024)?; }
                if let Some(media) = row.get("mediaType") { media_type(media)?; }
                verify_binary(&row["bytes"], read)
            })
        }

        fn verify_originals(root: RecordRef, source_format: Option<SourceFormat>, read: &mut ScopedRecordReader<'_>) -> Result<()> {
            let mut ids = Identities::default();
            let mut primary = false;
            items(root, "originals", read, &mut |_, row, read| {
                shape(&row, &["id", "bytes"], &["name", "format", "primary"])?;
                ids.add(text(&row["id"], 512)?, 0)?;
                if let Some(name) = row.get("name") { text(name, 1024)?; }
                let format = SourceFormat::optional(row.get("format"))?;
                if let Some(flag) = bool_field(&row, "primary")? {
                    if !flag || primary || format != source_format {
                        return Err(invalid("primary original or source format"));
                    }
                    primary = true;
                }
                verify_binary(&row["bytes"], read)
            })?;
            if source_format.is_some() && !primary {
                return Err(invalid("source format without primary original"));
            }
            Ok(())
        }

        fn verify_side_refs(root: RecordRef, read: &mut ScopedRecordReader<'_>) -> Result<()> {
            let mut ids = Identities::default();
            items(root, "sideRefs", read, &mut |_, row, read| {
                match row["kind"].as_str() {
                    Some("metadata") => shape(&row, &["id", "category", "kind", "data"], &[])?,
                    Some("binary") => shape(&row, &["id", "category", "kind", "bytes"], &[])?,
                    _ => return Err(invalid("side reference kind")),
                }
                ids.add(text(&row["id"], 512)?, 0)?;
                text(&row["category"], 512)?;
                if let Some(data) = row.get("data") { object(data) } else { verify_binary(&row["bytes"], read) }
            })
        }

        fn inspection_point(value: &Value) -> Result<()> {
            shape(value, &["x", "y", "z"], &[])
        }

        fn verify_inspection(root: RecordRef, read: &mut ScopedRecordReader<'_>) -> Result<()> {
            let value = envelope(read_json(root, read)?, "project.inspection@1")?;
            shape(&value, &["waypoints", "supplies", "blocksPerMinute"], &["spawn", "route"])?;
            let cameras = value["waypoints"].as_array().ok_or_else(|| invalid("inspection cameras"))?;
            for camera in cameras {
                shape(camera, &["id", "name", "projection", "scale", "eye", "target"], &[])?;
                inspection_point(&camera["eye"])?;
                inspection_point(&camera["target"])?;
            }
            if let Some(spawn) = value.get("spawn") {
                shape(spawn, &["x", "y", "z", "facing"], &[])?;
            }
            if let Some(route) = value.get("route") {
                for stop in route.as_array().ok_or_else(|| invalid("inspection route"))? {
                    shape(stop, &["position", "target"], &["travel", "hold", "look", "fov", "label"])?;
                    inspection_point(&stop["position"])?;
                    inspection_point(&stop["target"])?;
                }
            }
            validate_payload(&json!({"id": hash_hex::encode(&root.hash), "kind": "inspection", "value": value}))
        }

        fn verify_archive(role: &str, root: RecordRef, single: bool, read: &mut ScopedRecordReader<'_>) -> Result<()> {
            let mut count = 0;
            let mut ids = Identities::default();
            let mut visit = |_: RecordRef, row: Value, read: &mut ScopedRecordReader<'_>| {
                count_item(&mut count)?;
                shape(&row, &["id", "originalBinding", "data"], &["approvalBindings", "blobs"])?;
                ids.add(text(&row["id"], 512)?, 0)?;
                object(&row["originalBinding"])?;
                text(&row["originalBinding"]["projectId"], 512)?;
                object(&row["data"])?;
                if let Some(approvals) = row.get("approvalBindings") {
                    let approvals = approvals.as_array().ok_or_else(|| invalid("archive approvals"))?;
                    let mut approvals_seen = Identities::default();
                    for approval in approvals {
                        count_item(&mut count)?;
                        shape(approval, &["id", "binding"], &[])?;
                        approvals_seen.add(text(&approval["id"], 512)?, 0)?;
                        object(&approval["binding"])?;
                    }
                }
                if let Some(blobs) = row.get("blobs") {
                    verify_attachments(address(blobs, 9)?, "workflowBlobs", read, &mut count)?;
                }
                Ok(())
            };
            if single {
                visit(root, envelope(read_json(root, read)?, &format!("project.{role}@1"))?, read)
            } else {
                items(collection(root, role, read)?, role, read, &mut visit)
            }
        }

        fn verify_assets(root: RecordRef, read: &mut ScopedRecordReader<'_>) -> Result<()> {
            let name = "assets";
            let mut ids = Identities::default();
            let mut lineages = HashMap::<String, (String, HashSet<i64>)>::new();
            items(collection(root, name, read)?, name, read, &mut |_, row, read| {
                shape(
                    &row, &["id", "title", "width", "length", "pageDirectory", "pageCount"],
                    &["height", "version", "lineageId", "sourceId", "sourceProjectId", "sourceProjectTitle", "sourceVersion", "created"],
                )?;
                let id = text(&row["id"], 512)?;
                let title = text(&row["title"], 1024)?;
                ids.add(&format!("asset:{id}"), 0)?;
                let lineage = row.get("lineageId").map(|value| text(value, 512)).transpose()?.unwrap_or(id);
                let version = row.get("version").map(|value| number(value, 1)).transpose()?.unwrap_or(1);
                if !lineages.contains_key(lineage) {
                    ids.add(&format!("lineage:{lineage}"), 128 + 2 * title.encode_utf16().count())?;
                }
                let (lineage_title, versions) = lineages.entry(lineage.to_owned())
                    .or_insert_with(|| (title.to_owned(), HashSet::new()));
                if lineage_title.as_str() != title || !versions.insert(version) {
                    return Err(invalid("asset lineage title or duplicate version"));
                }
                asset_source(&row)?;
                let max_y = row.get("height").map(|value| number(value, 1).map(|height| height - 1))
                    .transpose()?.unwrap_or(MAX_GENERATION as i64);
                let upper = [number(&row["width"], 1)? - 1, max_y, number(&row["length"], 1)? - 1];
                let directory = wire(address(&row["pageDirectory"], 2)?);
                let expected = number(&row["pageCount"], 1)? as u64;
                let mut visited = 0;
                let count = walk_directory(&directory, read, &mut |coords, page, read| {
                    visited += 1;
                    if visited > expected || (0..3).any(|axis| coords[axis] < 0 || coords[axis] > upper[axis] / 16) {
                        return Err(invalid("asset page count or bounds"));
                    }
                    let first = coords.map(|coord| coord * 16);
                    let page = read_page(page, read)?;
                    if (0..3).any(|axis| first[axis] + 15 > upper[axis]) {
                        for (index, id) in page.state_ids().iter().enumerate() {
                            let offset = [index & 15, index >> 8, (index >> 4) & 15];
                            if *id != 0 && (0..3).any(|axis| first[axis] + offset[axis] as i64 > upper[axis]) {
                                return Err(invalid("asset occupied cell bounds"));
                            }
                        }
                    }
                    Ok(())
                })?;
                if count as u64 != expected {
                    return Err(invalid("asset page count"));
                }
                Ok(())
            })
        }

        fn asset_source(row: &Value) -> Result<()> {
            if let Some(source) = row.get("sourceId") {
                text(source, 512)?;
            } else if ["sourceProjectId", "sourceProjectTitle", "sourceVersion"].iter().any(|key| row.get(*key).is_some()) {
                return Err(invalid("asset source identity"));
            }
            if let Some(value) = row.get("sourceProjectId") { text(value, 512)?; }
            if let Some(value) = row.get("sourceProjectTitle") { text(value, 1024)?; }
            if let Some(value) = row.get("sourceVersion") { number(value, 1)?; }
            if let Some(value) = row.get("created") { number(value, 0)?; }
            Ok(())
        }

        fn verify_recipes(
            root: RecordRef,
            context: &Context,
            read: &mut ScopedRecordReader<'_>,
            codecs: &mut dyn AttachmentCodecs,
        ) -> Result<Vec<(String, RecordRef)>> {
            let mut ids = Identities::default();
            let mut recipes = Vec::new();
            items(collection(root, "recipes", read)?, "recipes", read, &mut |item, row, _| {
                let marker = verify_recipe(item, &row, context.size, codecs)?;
                ids.add(marker, 0)?;
                recipes.push((marker.to_owned(), item));
                Ok(())
            })?;
            Ok(recipes)
        }

        fn verify_references(
            root: RecordRef,
            collect: bool,
            read: &mut ScopedRecordReader<'_>,
        ) -> Result<Option<ReferenceManifest>> {
            let mut ids = Identities::default();
            let mut nodes = HashMap::<String, u64>::new();
            let mut rows = Vec::new();
            let name = "referenceAssets";
            items(collection(root, name, read)?, name, read, &mut |item, mut row, read| {
                shape(&row, &["nodeId", "refId", "mimeType", "width", "height", "byteLength", "sha256", "facing", "bytes"],
                    &["sourceUrl", "crop"])?;
                let node = text(&row["nodeId"], 128)?;
                let id = text(&row["refId"], 128)?;
                ids.add(&format!("reference:{id}"), 0)?;
                if !nodes.contains_key(node) { ids.add(&format!("node:{node}"), 0)?; }
                let length = number(&row["byteLength"], 1)? as u64;
                let used = nodes.entry(node.to_owned()).or_default();
                *used += length;
                if length > REFERENCE_BYTES || *used > NODE_REFERENCE_BYTES {
                    return Err(invalid("reference PNG byte limits"));
                }
                let binary = address(&row["bytes"], 10)?;
                let mut bytes = Vec::with_capacity(length as usize);
                let actual = visit_side_binary(&wire(binary), read, length, |chunk| {
                    bytes.extend_from_slice(chunk);
                    Ok(())
                })?;
                if actual != length {
                    return Err(invalid("reference PNG byte length"));
                }

                // Reuse the native normalized PNG validator. An authenticated item
                // address binds all metadata and image bytes with bounded residency.
                // The side verifier compares these ordered items for prefix equality.
                let metadata = row.as_object_mut().expect("reference row object");
                metadata.remove("bytes");
                metadata.insert("base64".into(), Value::String(STANDARD.encode(bytes)));
                let payload = json!({"id": "attachment-proof", "kind": "referenceAssets", "value": [row]});
                validate_payload(&payload)?;
                if collect {
                    rows.push(wire(item));
                }
                Ok(())
            })?;
            Ok(collect.then(|| ReferenceManifest { id: hash_hex::encode(&root.hash), rows }))
        }

        mod recipe {
            use std::collections::HashSet;

            use serde_json::Value;

            use crate::library::{project_store::canonical::canonical_json, project_store::frames::RecordRef};

            use super::super::records::{bool_field, hash_text, js_space, number, shape, text};
            use super::super::{invalid, AttachmentCodecs, Result, ScopedRecipeMacro, Size};

            fn point(value: &Value, size: Size) -> Result<Size> {
                shape(value, &["x", "y", "z"], &[])?;
                let point = [number(&value["x"], 0)?, number(&value["y"], 0)?, number(&value["z"], 0)?];
                if point.iter().zip(size).any(|(coordinate, extent)| *coordinate >= extent) {
                    return Err(invalid("recipe coordinates outside verified dimensions"));
                }
                Ok(point)
            }

            fn bounds(value: &Value, size: Size) -> Result<()> {
                shape(value, &["from", "to"], &[])?;
                let from = point(&value["from"], size)?;
                let to = point(&value["to"], size)?;
                if from.iter().zip(to).any(|(min, max)| *min > max) {
                    return Err(invalid("recipe box order"));
                }
                Ok(())
            }

            fn materials(value: &Value) -> Result<()> {
                let fields = value.as_object().filter(|fields| fields.len() <= 64)
                    .ok_or_else(|| invalid("recipe material map"))?;
                for (role, state) in fields {
                    let role = role.strip_prefix('@').ok_or_else(|| invalid("recipe role"))?;
                    if !(1..=48).contains(&role.len()) || !role.as_bytes()[0].is_ascii_lowercase()
                        || !role.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_-".contains(&byte))
                    {
                        return Err(invalid("recipe role"));
                    }
                    let state = text(state, 512)?;
                    let (namespace, path) = state.split_once(':').ok_or_else(|| invalid("recipe material state"))?;
                    let name_char = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_.-".contains(&byte);
                    let name = path.split('[').next().expect("string has first segment");
                    if namespace.is_empty() || !namespace.bytes().all(name_char)
                        || name.is_empty() || !name.bytes().all(|byte| name_char(byte) || byte == b'/')
                    {
                        return Err(invalid("recipe material state"));
                    }
                }
                Ok(())
            }

            fn options(item: RecordRef, value: &Value, codecs: &mut dyn AttachmentCodecs) -> Result<()> {
                shape(value, &["autoConnect", "allowOverwriteUnowned"], &["macro", "guideId", "materials"])?;
                bool_field(value, "autoConnect")?;
                bool_field(value, "allowOverwriteUnowned")?;
                let raw = canonical_json(value)?;
                let json = std::str::from_utf8(&raw).expect("canonical JSON is UTF-8");
                if json.encode_utf16().count() > 160_000 {
                    return Err(invalid("recipe options text budget"));
                }
                if let Some(choices) = value.get("materials") {
                    materials(choices)?;
                }
                match (value.get("macro"), value.get("guideId")) {
                    (None, None) => Ok(()),
                    (Some(plan), Some(guide)) if plan.is_object() => {
                        codecs.validate_scoped_recipe_macro(ScopedRecipeMacro::new(item, plan, text(guide, 256)?))
                    }
                    _ => Err(invalid("recipe macro and guide pair")),
                }
            }

            pub(super) fn verify_recipe<'a>(
                item: RecordRef,
                value: &'a Value,
                size: Size,
                codecs: &mut dyn AttachmentCodecs,
            ) -> Result<&'a str> {
                shape(value, &["marker", "recipe"], &[])?;
                let marker = text(&value["marker"], 72)?;
                if !marker.strip_prefix("program-").is_some_and(|hash| {
                    hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
                }) {
                    return Err(invalid("recipe marker"));
                }
                let row = &value["recipe"];
                shape(row, &["code", "seed", "parts"], &["source", "engine", "catalogHash", "options"])?;
                let code = row["code"].as_str().ok_or_else(|| invalid("recipe code"))?;
                if code.trim_matches(js_space).is_empty() || code.encode_utf16().count() > 160_000 {
                    return Err(invalid("recipe code length"));
                }
                if number(&row["seed"], 0)? > i64::from(u32::MAX) {
                    return Err(invalid("recipe seed"));
                }
                let parts = row["parts"].as_array().filter(|parts| parts.len() <= 256)
                    .ok_or_else(|| invalid("recipe part list"))?;
                let mut paths = HashSet::new();
                for part in parts {
                    shape(part, &["name", "bounds", "writes"], &["own"])?;
                    let name = text(&part["name"], 240)?;
                    if !paths.insert(name) || name.split('/').any(|segment| {
                        segment.is_empty() || segment.trim_matches(js_space) != segment || segment.encode_utf16().count() > 80
                    }) {
                        return Err(invalid("recipe part path"));
                    }
                    number(&part["writes"], 1)?;
                    bounds(&part["bounds"], size)?;
                    if let Some(own) = part.get("own") { bounds(own, size)?; }
                }
                if row["source"] == "program" {
                    if row["engine"] != "scoped_v2" {
                        return Err(invalid("recipe program engine"));
                    }
                    hash_text(&row["catalogHash"])?;
                    options(item, &row["options"], codecs)?;
                } else if row.get("source").is_some_and(|source| source != "gmv1")
                    || ["engine", "catalogHash", "options"].iter().any(|key| row.get(*key).is_some())
                {
                    return Err(invalid("recipe source"));
                }
                Ok(marker)
            }
        }
    }

    mod records {
        use std::collections::{BTreeMap, HashMap, HashSet};

        use serde::Deserialize;
        use serde_json::Value;
        use sha2::{Digest, Sha256};

        use crate::library::{
            project_store::canonical::parse_canonical_json,
            project_store::frames::{Hash, RecordRef},
            project_store::codec::pages::ScopedRecordReader,
            project_store::sides::slots::{read_side_json, read_side_refs, SideRefVisitor, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS},
            MAX_GENERATION,
        };

        use super::links::Context;
        use super::payloads::{verify_role, RoleResult};
        use super::{invalid, AttachmentCodecs, AttachmentDescriptor, AttachmentRole, Result};

        pub(super) const SMALL_RECORD_BYTES: u32 = 1024 * 1024;
        const MAX_RAW_BYTES: u32 = 4 * SMALL_RECORD_BYTES;
        const DESCRIPTOR_BYTES: u32 = 2048;
        const IDENTITY_BYTES: usize = 32 * 1024 * 1024;

        pub(super) fn shape(value: &Value, required: &[&str], optional: &[&str]) -> Result<()> {
            let object = value.as_object().ok_or_else(|| invalid("object fields"))?;
            if !required.iter().all(|field| object.contains_key(*field))
                || !object.keys().all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
            {
                return Err(invalid("object fields"));
            }
            Ok(())
        }

        pub(super) fn object(value: &Value) -> Result<()> {
            value.is_object().then_some(()).ok_or_else(|| invalid("object"))
        }

        pub(super) fn bool_field(value: &Value, field: &str) -> Result<Option<bool>> {
            value.get(field).map(|value| value.as_bool().ok_or_else(|| invalid(field))).transpose()
        }

        pub(super) fn number(value: &Value, min: i64) -> Result<i64> {
            value.as_i64().filter(|count| (min..=MAX_GENERATION as i64).contains(count))
                .ok_or_else(|| invalid("safe integer"))
        }

        // ECMAScript trim whitespace, including BOM and excluding U+0085.
        pub(super) fn js_space(c: char) -> bool {
            matches!(c, '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}'
                | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
        }

        pub(super) fn text(value: &Value, max_utf16: usize) -> Result<&str> {
            value.as_str().filter(|value| !value.trim_matches(js_space).is_empty()
                && !value.contains('\0') && value.encode_utf16().count() <= max_utf16)
                .ok_or_else(|| invalid("text"))
        }

        pub(super) fn hash_text(value: &Value) -> Result<&str> {
            value.as_str().filter(|hash| hash.len() == 64 && hash.bytes().all(|byte| {
                byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
            })).ok_or_else(|| invalid("lowercase SHA-256"))
        }

        fn check_address(reference: RecordRef) -> Result<()> {
            let limit = if reference.record_type == 5 { SMALL_RECORD_BYTES } else { MAX_RAW_BYTES };
            if matches!(reference.record_type, 0 | 1 | 11 | 12 | 64..=127) || reference.raw_bytes > limit {
                return Err(invalid("record type or raw length"));
            }
            Ok(())
        }

        pub(super) fn opaque_address(value: &Value) -> Result<RecordRef> {
            let reference = RecordRef::deserialize(value).map_err(|_| invalid("typed reference"))?;
            check_address(reference)?;
            Ok(reference)
        }

        pub(super) fn address(value: &Value, kind: u16) -> Result<RecordRef> {
            let reference = opaque_address(value)?;
            if reference.record_type != kind || reference.raw_bytes == 0 {
                return Err(invalid("typed reference role or length"));
            }
            Ok(reference)
        }

        pub(super) fn nullable_address(value: &Value) -> Result<Option<RecordRef>> {
            if value.is_null() { return Ok(None); }
            Ok(Some(address(value, 10)?))
        }

        pub(super) fn wire(reference: RecordRef) -> Value {
            serde_json::to_value(reference).expect("typed address serializes")
        }

        pub(super) fn verified_read(reference: RecordRef, read: &mut ScopedRecordReader<'_>) -> Result<Vec<u8>> {
            check_address(reference)?;
            let raw = read(&wire(reference))?;
            if raw.len() != reference.raw_bytes as usize {
                return Err(invalid("returned record length"));
            }
            let mut digest = Sha256::new();
            digest.update(b"VSREC1");
            digest.update(reference.record_type.to_le_bytes());
            digest.update(&raw);
            let hash: Hash = digest.finalize().into();
            if hash != reference.hash {
                return Err(invalid("typed record hash"));
            }
            Ok(raw)
        }

        pub(super) fn direct_json(reference: RecordRef, max_bytes: u32, read: &mut ScopedRecordReader<'_>) -> Result<Value> {
            if reference.record_type != 10 || !(1..=max_bytes).contains(&reference.raw_bytes) {
                return Err(invalid("direct JSON type or length"));
            }
            parse_canonical_json(&verified_read(reference, read)?)
        }

        fn remember(seen: &mut HashMap<Hash, RecordRef>, reference: RecordRef) -> Result<bool> {
            if let Some(prior) = seen.get(&reference.hash) {
                if *prior != reference {
                    return Err(invalid("conflicting typed address"));
                }
                return Ok(false);
            }
            seen.insert(reference.hash, reference);
            Ok(true)
        }

        pub(super) fn descriptor(reference: RecordRef, read: &mut ScopedRecordReader<'_>) -> Result<AttachmentDescriptor> {
            let value = direct_json(reference, DESCRIPTOR_BYTES, read)?;
            shape(&value, &["tag", "roles"], &[])?;
            let fields = value["roles"].as_object().filter(|fields| !fields.is_empty())
                .ok_or_else(|| invalid("descriptor roles"))?;
            if value["tag"] != "project.attachments@3" {
                return Err(invalid("descriptor tag"));
            }
            let mut roles = BTreeMap::new();
            let mut seen = HashMap::new();
            for role in AttachmentRole::ALL {
                if let Some(field) = fields.get(role.name()) {
                    let root = address(field, role.record_type())?;
                    if role == AttachmentRole::ManifestExtras && root.raw_bytes > SMALL_RECORD_BYTES {
                        return Err(invalid("manifest extras length"));
                    }
                    remember(&mut seen, root)?;
                    roles.insert(role, root);
                }
            }
            if roles.len() != fields.len() {
                return Err(invalid("unknown descriptor role"));
            }
            Ok(AttachmentDescriptor { reference, roles })
        }

        #[derive(Default)]
        pub(super) struct Closure {
            seen: HashMap<Hash, RecordRef>,
            ordered: Vec<RecordRef>,
        }

        impl Closure {
            fn add(&mut self, reference: RecordRef) -> Result<()> {
                if remember(&mut self.seen, reference)? {
                    self.ordered.push(reference);
                }
                Ok(())
            }

            pub(super) fn check_compatible(&self, other: &Self) -> Result<()> {
                for reference in &other.ordered {
                    if self.seen.get(&reference.hash).is_some_and(|known| known != reference) {
                        return Err(invalid("conflicting scoped address"));
                    }
                }
                Ok(())
            }

            pub(super) fn into_refs(self) -> Vec<RecordRef> { self.ordered }

            pub(super) fn read_descriptor(
                &mut self,
                reference: Option<RecordRef>,
                read: &mut ScopedRecordReader<'_>,
            ) -> Result<Option<AttachmentDescriptor>> {
                super::read_project_attachment_descriptor(reference, &mut |value| {
                    let reference = address(value, 10)?;
                    let bytes = read(value)?;
                    self.add(reference)?;
                    Ok(bytes)
                })
            }

            pub(super) fn scan(
                &mut self,
                role: AttachmentRole,
                reference: RecordRef,
                context: &Context,
                collect_references: bool,
                read: &mut ScopedRecordReader<'_>,
                codecs: &mut dyn AttachmentCodecs,
            ) -> Result<RoleResult> {
                // The context slot owns separate budgets for binary authentication,
                // physical verification, logical expansion and extra decoder reads.
                // Its range resolver sees whole chunks even for short logical reads.
                let mut remaining = (role != AttachmentRole::ContextBundle).then_some(MAX_SIDE_EXPANDED_BYTES);
                verify_role(role, reference, context, collect_references, &mut |value| {
                    let reference = opaque_address(value)?;
                    if let Some(remaining) = &mut remaining {
                        *remaining = remaining.checked_sub(u64::from(reference.raw_bytes))
                            .ok_or_else(|| invalid("role read expansion"))?;
                    }
                    // Delegated readers check typed hashes themselves. Opaque and
                    // direct reads add the same check before exposing their result.
                    let raw = read(value)?;
                    self.add(reference)?;
                    Ok(raw)
                }, codecs)
            }
        }

        pub(super) fn read_json(reference: RecordRef, read: &mut ScopedRecordReader<'_>) -> Result<Value> {
            read_side_json(&wire(reference), read, MAX_SIDE_EXPANDED_BYTES)
        }

        pub(super) fn envelope(value: Value, kind: &str) -> Result<Value> {
            shape(&value, &["kind", "value"], &[])?;
            let mut fields = match value {
                Value::Object(fields) => fields,
                _ => unreachable!("shape already checked"),
            };
            if fields["kind"] != kind {
                return Err(invalid("side envelope role"));
            }
            Ok(fields.remove("value").expect("shape checked"))
        }

        pub(super) fn collection(reference: RecordRef, name: &str, read: &mut ScopedRecordReader<'_>) -> Result<RecordRef> {
            let value = envelope(read_json(reference, read)?, &format!("project.{name}@1"))?;
            shape(&value, &["items"], &[])?;
            address(&value["items"], 9)
        }

        pub(super) fn items(
            root: RecordRef,
            name: &str,
            read: &mut ScopedRecordReader<'_>,
            visit: &mut dyn FnMut(RecordRef, Value, &mut ScopedRecordReader<'_>) -> Result<()>,
        ) -> Result<()> {
            let tag = format!("project.{name}.item@1");
            let mut visitor = |value: &Value, raw: &[u8], read: &mut ScopedRecordReader<'_>| {
                let reference = address(value, 10)?;
                let payload = read_json(reference, &mut |target| {
                    if target == value { Ok(raw.to_vec()) } else { read(target) }
                })?;
                visit(reference, envelope(payload, &tag)?, read)
            };
            let visitor: &mut SideRefVisitor<'_> = &mut visitor;
            read_side_refs(&wire(root), read, MAX_SIDE_EXPANDED_BYTES, MAX_SIDE_REFS, Some(10), visitor)?;
            Ok(())
        }

        #[derive(Default)]
        pub(super) struct Identities {
            seen: HashSet<String>,
            bytes: usize,
        }

        impl Identities {
            pub(super) fn add(&mut self, id: &str, retained: usize) -> Result<()> {
                self.bytes += 64 + 2 * id.encode_utf16().count() + retained;
                if self.bytes > IDENTITY_BYTES || !self.seen.insert(id.to_owned()) {
                    return Err(invalid("duplicate identity or identity budget"));
                }
                Ok(())
            }
        }
    }

    mod slots {
        use std::collections::VecDeque;

        use serde_json::Value;

        use crate::library::{
            project_store::frames::{Hash, RecordRef},
            project_store::codec::pages::ScopedRecordReader,
            project_store::sides::slots::visit_side_binary,
            MAX_GENERATION,
        };

        use super::records::{hash_text, number, object, opaque_address, verified_read, wire};
        use super::{invalid, Result};

        const BLOCK_BYTES: u64 = 64 * 1024;
        const MAX_CONTEXT_BYTES: u64 = 2 * 1024 * 1024 * 1024;
        const MAX_CONTEXT_EXPANSION: u64 = 4 * 1024 * 1024 * 1024;
        const MAX_RANGE: usize = 1024 * 1024;
        const TABLE_HEAD: u64 = 48;
        const HASH_BYTES: u64 = 32;
        const CACHE_BLOCKS: usize = 2;
        const MAX_SAFE: i64 = MAX_GENERATION as i64;

        fn outer_bytes(file: u64) -> Option<u64> {
            file.div_ceil(BLOCK_BYTES).checked_mul(HASH_BYTES)?.checked_add(TABLE_HEAD)?.checked_add(file)
        }

        fn physical_resolver_bytes(file: u64) -> Option<u64> {
            // One complete container pass. Trailer discovery may fetch two boundary
            // blocks and the data and directory passes can share a boundary block.
            file.checked_add(3 * BLOCK_BYTES)
        }

        fn decoder_resolver_bytes(file: u64) -> Option<u64> {
            file.checked_add(MAX_CONTEXT_EXPANSION)
        }

        /// Native-only domain adapters. The caller supplies a strict independent
        /// codec for each delegated role. Success attests to the exact input below.
        /// Never implement these methods as a default acceptance or a peer verdict.
        pub(in crate::library) trait AttachmentCodecs {
            /// Open the authenticated byte source as a standalone VOXPAGE1 file. Verify
            /// physical header/trailer/directory/frames and logical manifest/pages,
            /// signed bounds, safe range and expansion, retaining original bytes.
            fn validate_context_bundle(&mut self, source: &mut ContextBundleSource<'_, '_>) -> Result<()>;

            /// Apply the scoped_v2 macro-plan geometry, guide and loft budgets,
            /// including exact canonical normalized fields and guide membership.
            fn validate_scoped_recipe_macro(&mut self, input: ScopedRecipeMacro<'_>) -> Result<()>;
        }

        /// Valid only during a native parser call. Every range is derived from the
        /// exact verified binary table and resolves via the original scoped reader.
        pub(in crate::library) struct ContextBundleSource<'a, 'scope> {
            reference: RecordRef,
            table: Vec<u8>,
            length: u64,
            read: &'a mut ScopedRecordReader<'scope>,
            cached: VecDeque<(u64, Vec<u8>)>,
            resolver_remaining: u64,
            decoding: bool,
        }

        impl ContextBundleSource<'_, '_> {
            pub(in crate::library) fn reference(&self) -> RecordRef { self.reference }
            pub(in crate::library) fn len(&self) -> u64 { self.length }

            /// After physical verification, start the one independent allowance for
            /// cache fills during logical traversal. Never reset a decoder allowance.
            pub(in crate::library) fn begin_decoder_reads(&mut self, max_fetch: u64) -> Result<()> {
                if self.decoding {
                    return Err(invalid("context decoder phase"));
                }
                self.resolver_remaining = decoder_resolver_bytes(self.length)
                    .ok_or_else(|| invalid("context decoder resolver overflow"))?.min(max_fetch);
                self.decoding = true;
                Ok(())
            }

            pub(in crate::library) fn read_range(&mut self, offset: u64, length: usize) -> Result<Vec<u8>> {
                if length > MAX_RANGE || offset > self.length || length as u64 > self.length - offset {
                    return Err(invalid("context bundle range"));
                }
                let mut bytes = Vec::with_capacity(length);
                while bytes.len() < length {
                    let position = offset + bytes.len() as u64;
                    let index = position / BLOCK_BYTES;
                    let within = (position % BLOCK_BYTES) as usize;
                    let block = self.block(index)?;
                    let count = (length - bytes.len()).min(block.len() - within);
                    bytes.extend_from_slice(&block[within..within + count]);
                }
                Ok(bytes)
            }

            fn block(&mut self, index: u64) -> Result<&[u8]> {
                let entry = if let Some(at) = self.cached.iter().position(|(cached, _)| *cached == index) {
                    self.cached.remove(at).expect("cached position")
                } else {
                    let start = (TABLE_HEAD + HASH_BYTES * index) as usize;
                    let hash: Hash = self.table[start..start + HASH_BYTES as usize].try_into()
                        .expect("verified table address");
                    let size = BLOCK_BYTES.min(self.length - index * BLOCK_BYTES);
                    self.resolver_remaining = self.resolver_remaining.checked_sub(size)
                        .ok_or_else(|| invalid("context bundle resolver budget"))?;
                    let chunk = verified_read(RecordRef { record_type: 8, hash, raw_bytes: size as u32 }, self.read)?;
                    if self.cached.len() == CACHE_BLOCKS {
                        self.cached.pop_front();
                    }
                    (index, chunk)
                };
                self.cached.push_back(entry);
                Ok(&self.cached.back().expect("loaded block").1)
            }
        }

        /// Exact recipe item and the unnormalized macro value to validate. This view
        /// has no public constructor or deserialize implementation.
        pub(in crate::library) struct ScopedRecipeMacro<'a> {
            item: RecordRef,
            macro_plan: &'a Value,
            guide_id: &'a str,
        }

        impl<'a> ScopedRecipeMacro<'a> {
            pub(super) fn new(item: RecordRef, macro_plan: &'a Value, guide_id: &'a str) -> Self {
                Self { item, macro_plan, guide_id }
            }
            pub(in crate::library) fn item(&self) -> RecordRef { self.item }
            pub(in crate::library) fn macro_plan(&self) -> &Value { self.macro_plan }
            pub(in crate::library) fn guide_id(&self) -> &str { self.guide_id }
        }

        pub(super) fn verify_context_bundle(
            reference: RecordRef,
            read: &mut ScopedRecordReader<'_>,
            codecs: &mut dyn AttachmentCodecs,
        ) -> Result<()> {
            authenticate_context_bundle(
                reference, read, MAX_CONTEXT_BYTES,
                outer_bytes(MAX_CONTEXT_BYTES).ok_or_else(|| invalid("context outer byte budget overflow"))?,
                |source| codecs.validate_context_bundle(source),
            )
        }

        fn authenticate_context_bundle(
            reference: RecordRef,
            read: &mut ScopedRecordReader<'_>,
            max_file: u64,
            max_authenticated: u64,
            validate: impl FnOnce(&mut ContextBundleSource<'_, '_>) -> Result<()>,
        ) -> Result<()> {
            let root = wire(reference);
            let mut table = None;
            let mut first = None;
            let mut authentication_remaining = max_authenticated;
            let length = visit_side_binary(&root, &mut |value| {
                let size = u64::from(opaque_address(value)?.raw_bytes);
                authentication_remaining = authentication_remaining.checked_sub(size)
                    .ok_or_else(|| invalid("context outer byte budget"))?;
                let raw = read(value)?;
                if value == &root {
                    table = Some(raw.clone());
                }
                Ok(raw)
            }, max_file, |chunk| {
                if first.is_none() {
                    first = Some(chunk.to_vec());
                }
                Ok(())
            })?;
            if length < 16 + 96 {
                return Err(invalid("context bundle length"));
            }
            let first = first.expect("nonempty verified context");
            if &first[..8] != b"VOXPAGE1" || first[8..12] != [1, 0, 0, 0] {
                return Err(invalid("context bundle magic, version or required features"));
            }
            let mut source = ContextBundleSource {
                reference,
                table: table.expect("binary reader resolves root"),
                length,
                read,
                cached: VecDeque::from([(0, first)]),
                resolver_remaining: physical_resolver_bytes(length)
                    .ok_or_else(|| invalid("context physical resolver overflow"))?,
                decoding: false,
            };
            validate(&mut source)
        }

        fn point(value: &Value) -> Result<[i64; 3]> {
            let values = value.as_array().filter(|values| values.len() == 3)
                .ok_or_else(|| invalid("SiteLink coordinate"))?;
            Ok([number(&values[0], -MAX_SAFE)?, number(&values[1], -MAX_SAFE)?, number(&values[2], -MAX_SAFE)?])
        }

        pub(super) fn verify_site_link(value: &Value) -> Result<()> {
            object(value)?;
            let frame = &value["frame"];
            let envelope = &value["envelope"];
            object(frame)?;
            object(envelope)?;
            if value["version"] != 1 || ["siteId", "unitId"].iter().any(|key| {
                value[*key].as_str().is_none_or(str::is_empty)
            }) {
                return Err(invalid("SiteLink identity or version"));
            }
            hash_text(&value["contextHash"])?;
            hash_text(&value["terrainDigest"])?;
            if value.get("sourceHash") != Some(&Value::Null) {
                hash_text(&value["sourceHash"])?;
            }
            number(&value["planRev"], 0)?;
            let lower = point(&envelope["min"])?;
            let upper = point(&envelope["max"])?;
            let origin = point(&frame["worldOrigin"])?;
            if lower.iter().zip(upper).any(|(min, max)| *min > max) {
                return Err(invalid("SiteLink envelope order"));
            }
            for [x, y, z] in [lower, upper] {
                let endpoint = match frame["rotation"].as_i64() {
                    Some(0) => [x, y, z],
                    Some(90) => [-z, y, x],
                    Some(180) => [-x, y, -z],
                    Some(270) => [z, y, -x],
                    _ => return Err(invalid("SiteLink rotation")),
                };
                if endpoint.iter().zip(origin).any(|(point, origin)| !(-MAX_SAFE..=MAX_SAFE).contains(&(*point + origin))) {
                    return Err(invalid("SiteLink reversible frame"));
                }
            }
            Ok(())
        }
    }
}

pub(in crate::library) mod workflow {
    //! U1 workflow evidence from a caller's authorized record snapshot.

    use crate::library::project_store::canonical::{canonical_json, parse_canonical_json};
    use crate::library::project_store::frames::{hash_hex, Hash, RecordRef};
    use serde_json::{Map, Value};
    use sha2::{Digest, Sha256};
    use std::collections::HashSet;
    use std::ops::Range;

    const SIDE: u16 = 10;
    const MAX_RECORD: usize = 4 * 1024 * 1024;
    const MAX_OWNERSHIP: usize = 64 * 1024 * 1024;
    const MAX_METADATA: usize = 128 * 1024 * 1024;
    const GUIDE_LIMIT: usize = 256;
    const PART_LIMIT: usize = GUIDE_LIMIT * 4;
    const MAX_SAFE: i64 = 9_007_199_254_740_991;
    const INDEX_MAGIC: &[u8; 4] = b"WFI1";
    const PART_MAGIC: &[u8; 4] = b"WOP1";
    const METADATA_MAGIC: &[u8; 4] = b"WFM1";
    const ORDINAL: usize = 4;
    const IDENTITY: usize = 5;
    const PART_HEADER: usize = IDENTITY + 32;
    const METADATA_HEADER: usize = IDENTITY;
    const METADATA_FIELDS: &[&str] = &["guides", "macro", "interiorPlan", "interior", "shellLock", "scopeLock"];
    const BODY_FIELDS: &[&str] = &["byteLength", "chunks", "digest"];

    type Lookup<'a> = dyn FnMut(&str) -> Result<(Value, Vec<u8>), String> + 'a;

    #[derive(Debug, PartialEq, Eq)]
    pub(in crate::library) struct WorkflowLayer {
        pub state: String,
        pub part_id: Option<String>,
        pub priority: Option<i64>,
    }

    #[derive(Debug, PartialEq, Eq)]
    pub(in crate::library) struct WorkflowSpan {
        pub start: [i64; 3],
        pub length: i64,
        pub state: String,
        pub priority: i64,
        pub under: Vec<WorkflowLayer>,
        pub entity_hash: Option<String>,
    }

    #[derive(Debug, PartialEq, Eq)]
    pub(in crate::library) struct WorkflowPart {
        pub part_id: String,
        pub guide_id: String,
        pub seed: u32,
        pub input_hash: String,
        pub history_marker: String,
        pub spans: Vec<WorkflowSpan>,
    }

    // All accepted ownership parts have engineVersion "scoped_v2".
    #[derive(Debug)]
    pub(in crate::library) struct WorkflowPartEvidence {
        pub part: WorkflowPart,
        pub ordered_digest: Hash,
        pub records: Range<usize>,
        pub body_bytes: usize,
        pub cells: usize,
    }

    #[derive(Debug)]
    pub(in crate::library) struct WorkflowAccounting {
        pub record_bytes: usize,
        pub metadata_bytes: usize,
        pub ownership_bytes: usize,
        pub spans: usize,
        pub cells: usize,
    }

    #[derive(Debug)]
    pub(in crate::library) struct WorkflowEvidence {
        pub metadata: Value,
        /// Ownership in UTF-8 part ID order. Span and layer order are preserved.
        pub ownership: Vec<WorkflowPartEvidence>,
        pub external_order: Vec<String>,
        /// Verified closure in index, metadata, then sorted-part/ordinal order.
        pub records: Vec<RecordRef>,
        pub metadata_records: Range<usize>,
        pub accounting: WorkflowAccounting,
    }

    fn invalid(field: &str) -> String {
        format!("Invalid v6 workflow {field}")
    }

    fn object<'a>(value: &'a Value, keys: &[&str], field: &str) -> Result<&'a Map<String, Value>, String> {
        value.as_object().filter(|map| map.keys().all(|key| keys.contains(&key.as_str())))
            .ok_or_else(|| invalid(field))
    }

    fn list<'a>(value: &'a Value, min: usize, max: usize, field: &str) -> Result<&'a [Value], String> {
        value.as_array().map(Vec::as_slice).filter(|items| (min..=max).contains(&items.len()))
            .ok_or_else(|| invalid(field))
    }

    fn integer(value: &Value, min: i64, max: i64, field: &str) -> Result<i64, String> {
        value.as_i64().filter(|number| (min..=max).contains(number)).ok_or_else(|| invalid(field))
    }

    fn finite(value: &Value, min: f64, max: f64, field: &str) -> Result<f64, String> {
        value.as_f64().filter(|number| number.is_finite() && (min..=max).contains(number))
            .ok_or_else(|| invalid(field))
    }

    fn js_space(ch: char) -> bool {
        matches!(ch, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    }

    fn label<'a>(value: &'a Value, max: usize, field: &str) -> Result<&'a str, String> {
        value.as_str().filter(|text| ownership::is_label(text, max)).ok_or_else(|| invalid(field))
    }

    fn choice<'a>(value: &'a Value, choices: &[&str], field: &str) -> Result<&'a str, String> {
        value.as_str().filter(|text| choices.contains(text)).ok_or_else(|| invalid(field))
    }

    fn hash_text(text: &str) -> bool {
        text.len() == 64 && text.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    }

    fn hash_field(value: &Value) -> Result<&str, String> {
        value.as_str().filter(|text| hash_text(text)).ok_or_else(|| invalid("hash"))
    }

    fn side_digest(raw: &[u8]) -> Hash {
        let mut digest = Sha256::new();
        digest.update(b"VSREC1");
        digest.update(SIDE.to_le_bytes());
        digest.update(raw);
        digest.finalize().into()
    }

    fn read_side(hash: &str, expected: Option<usize>, lookup: &mut Lookup<'_>) -> Result<(RecordRef, Vec<u8>), String> {
        let (header, raw) = lookup(hash)?;
        let reference: RecordRef = serde_json::from_value(header).map_err(|_| invalid("record reference"))?;
        if reference.record_type != SIDE || raw.len() > MAX_RECORD || reference.raw_bytes as usize != raw.len()
            || expected.is_some_and(|length| length != raw.len()) || hash_hex::encode(&reference.hash) != hash
            || side_digest(&raw) != reference.hash
        {
            return Err(invalid("record type, length or hash"));
        }
        Ok((reference, raw))
    }

    struct Body<'a> {
        byte_length: usize,
        digest: &'a str,
        chunks: Vec<&'a str>,
    }

    impl<'a> Body<'a> {
        fn read(value: &'a Value, limit: usize, header: usize) -> Result<Self, String> {
            let byte_length = integer(&value["byteLength"], 1, limit as i64, "body length")? as usize;
            let count = byte_length.div_ceil(MAX_RECORD - header);
            let chunks = list(&value["chunks"], count, count, "chunk count")?.iter()
                .map(hash_field).collect::<Result<_, _>>()?;
            Ok(Self { byte_length, digest: hash_field(&value["digest"])?, chunks })
        }

        fn check_refs(&self, seen: &mut HashSet<&'a str>) -> Result<(), String> {
            for &chunk in &self.chunks {
                if !seen.insert(chunk) {
                    return Err(invalid("duplicate or cyclic chunk reference"));
                }
            }
            Ok(())
        }
    }

    struct PartDescriptor<'a> {
        id: &'a str,
        body: Body<'a>,
    }

    fn read_descriptors(rows: &Value) -> Result<Vec<PartDescriptor<'_>>, String> {
        let mut previous = None;
        let mut descriptors = Vec::new();
        for value in list(rows, 0, PART_LIMIT, "ownership descriptors")? {
            object(value, &["partId", "byteLength", "chunks", "digest"], "ownership descriptor")?;
            let id = label(&value["partId"], 256, "part ID")?;
            if previous.is_some_and(|prior| prior >= id) {
                return Err(invalid("part ID order or duplicate ID"));
            }
            previous = Some(id);
            descriptors.push(PartDescriptor { id, body: Body::read(value, MAX_OWNERSHIP, PART_HEADER)? });
        }
        Ok(descriptors)
    }

    fn external_order(value: &Value, parts: &[PartDescriptor<'_>]) -> Result<Vec<String>, String> {
        let mut seen = HashSet::new();
        let mut order = Vec::with_capacity(parts.len());
        for entry in list(value, parts.len(), parts.len(), "external order length")? {
            let id = label(entry, 256, "external part ID")?;
            if !seen.insert(id) || parts.binary_search_by(|part| part.id.cmp(id)).is_err() {
                return Err(invalid("external order permutation"));
            }
            order.push(id.to_owned());
        }
        Ok(order)
    }

    fn validate_graph<'a>(hash: &'a str, metadata: Option<&Body<'a>>, parts: &[PartDescriptor<'a>]) -> Result<usize, String> {
        let mut seen = HashSet::from([hash]);
        if let Some(body) = metadata {
            body.check_refs(&mut seen)?;
        }
        let mut total = 0;
        for part in parts {
            total += part.body.byte_length;
            if total > MAX_OWNERSHIP {
                return Err(invalid("aggregate ownership length"));
            }
            part.body.check_refs(&mut seen)?;
        }
        Ok(total)
    }

    fn read_body(body: &Body<'_>, part_id: Option<&str>, lookup: &mut Lookup<'_>, records: &mut Vec<RecordRef>)
        -> Result<(Vec<u8>, Hash), String>
    {
        let identity = part_id.map(|id| -> Hash { Sha256::digest(id.as_bytes()).into() });
        let (header, magic) = if identity.is_some() { (PART_HEADER, PART_MAGIC) } else { (METADATA_HEADER, METADATA_MAGIC) };
        let mut digest = Sha256::new();
        let mut bytes = Vec::new();
        for (ordinal, hash) in body.chunks.iter().enumerate() {
            let size = (MAX_RECORD - header).min(body.byte_length - bytes.len());
            let (reference, mut raw) = read_side(hash, Some(header + size), lookup)?;
            if !raw.starts_with(magic) || raw[ORDINAL] as usize != ordinal
                || identity.is_some_and(|id| raw[IDENTITY..header] != id[..])
            {
                return Err(invalid("chunk kind, ordinal or part identity"));
            }
            digest.update(&raw[header..]);
            if body.chunks.len() == 1 {
                drop(raw.drain(..header));
                bytes = raw;
            } else {
                if bytes.is_empty() {
                    bytes.reserve_exact(body.byte_length);
                }
                bytes.extend_from_slice(&raw[header..]);
            }
            records.push(reference);
        }
        let digest = digest.finalize().into();
        if hash_hex::encode(&digest) != body.digest {
            return Err(invalid("ordered body digest"));
        }
        Ok((bytes, digest))
    }

    fn sharded_metadata(value: &Value, index_bytes: usize) -> Result<Option<Body<'_>>, String> {
        if value.get("byteLength").is_none() {
            object(value, METADATA_FIELDS, "metadata")?;
            return Ok(None);
        }
        object(value, BODY_FIELDS, "metadata descriptor")?;
        let body = Body::read(value, MAX_METADATA, METADATA_HEADER)?;
        let inline_bytes = index_bytes - canonical_json(value)?.len() + body.byte_length;
        if inline_bytes <= MAX_RECORD {
            return Err(invalid("unnecessary metadata shards"));
        }
        Ok(Some(body))
    }

    /// The resolver must check membership under a server-owned scope, pin, lease or
    /// transaction. This verifies the bytes and their exact workflow closure.
    pub(in crate::library) fn read_workflow(
        hash: &str,
        lookup: &mut dyn FnMut(&str) -> Result<(Value, Vec<u8>), String>,
    ) -> Result<WorkflowEvidence, String> {
        if !hash_text(hash) {
            return Err(invalid("index hash"));
        }
        let (root, raw) = read_side(hash, None, lookup)?;
        let index_bytes = raw.len();
        let mut index = parse_canonical_json(raw.strip_prefix(INDEX_MAGIC).ok_or_else(|| invalid("index kind"))?)?;
        drop(raw);
        object(&index, &["metadata", "ownership", "externalOrder"], "index")?;
        let metadata = index.as_object_mut().and_then(|map| map.remove("metadata")).ok_or_else(|| invalid("metadata"))?;
        let metadata_shards = sharded_metadata(&metadata, index_bytes)?;
        let parts = read_descriptors(&index["ownership"])?;
        let external_order = external_order(&index["externalOrder"], &parts)?;
        let ownership_bytes = validate_graph(hash, metadata_shards.as_ref(), &parts)?;
        let mut records = vec![root];
        let (metadata, metadata_bytes) = match metadata_shards {
            Some(descriptor) => {
                let (body, _) = read_body(&descriptor, None, lookup, &mut records)?;
                (parse_canonical_json(&body)?, body.len())
            }
            None => {
                let bytes = canonical_json(&metadata)?.len();
                (metadata, bytes)
            }
        };
        let metadata_records = 1..records.len();
        object(&metadata, METADATA_FIELDS, "metadata")?;
        let guides = geometry::read_guides(&metadata["guides"])?;
        let registry = geometry::index_guides(&guides)?;
        let mut ownership = Vec::with_capacity(parts.len());
        let mut totals = ownership::Totals::default();
        for descriptor in parts {
            let start = records.len();
            let (bytes, ordered_digest) = read_body(&descriptor.body, Some(descriptor.id), lookup, &mut records)?;
            let previous_cells = totals.cells;
            let part = ownership::read_part(&bytes, descriptor.id, &mut totals)?;
            if !registry.contains_key(part.guide_id.as_str()) {
                return Err(invalid("unknown ownership guide"));
            }
            ownership.push(WorkflowPartEvidence {
                part, ordered_digest, records: start..records.len(), body_bytes: bytes.len(),
                cells: totals.cells - previous_cells,
            });
        }
        let (spans, cells) = totals.finish()?;
        plans::validate_plans(&metadata, &registry, &ownership)?;
        let accounting = WorkflowAccounting {
            record_bytes: records.iter().map(|record| record.raw_bytes as usize).sum(),
            metadata_bytes, ownership_bytes, spans, cells,
        };
        Ok(WorkflowEvidence { metadata, ownership, external_order, records, metadata_records, accounting })
    }

    mod geometry {
        use super::{choice, finite, integer, invalid, label, list, object, GUIDE_LIMIT, MAX_SAFE};
        use serde_json::Value;
        use std::collections::HashMap;

        pub(super) type Point = [i64; 3];
        pub(super) const X: usize = 0;
        pub(super) const Y: usize = 1;
        pub(super) const Z: usize = 2;
        pub(super) const AXES: [usize; 3] = [X, Y, Z];
        pub(super) const HORIZONTAL: [usize; 2] = [X, Z];
        pub(super) const EXTERIOR: &[&str] = &["mass", "foundation", "shell", "roof", "floor"];
        pub(super) const ROOMS: &[&str] = &["room", "corridor"];
        const GUIDE_KINDS: &[&str] = &["mass", "foundation", "shell", "roof", "floor",
            "room", "corridor", "stair", "mechanical", "opening"];
        const GUIDE_FIELDS: &[&str] = &["guideId", "name", "parentId", "kind", "boxes", "front", "storeyId",
            "zoneIntent", "roofProfile", "loftProfile", "layoutFeature", "openingIntent", "symmetryIntent", "surfaceTreatment"];
        const BOX_LIMIT: usize = 64;
        const MAX_LOFT_SLICES: usize = 64;
        const LOFT_COORDINATE: f64 = (1u64 << 51) as f64;

        #[derive(Clone, Copy, Debug)]
        pub(super) struct GridBox {
            pub min: Point,
            pub max: Point,
        }

        impl GridBox {
            pub(super) fn intersects(self, other: Self, axes: &[usize]) -> bool {
                axes.iter().all(|&axis| self.min[axis] <= other.max[axis] && other.min[axis] <= self.max[axis])
            }

            pub(super) fn contains(self, other: Self) -> bool {
                AXES.iter().all(|&axis| self.min[axis] <= other.min[axis] && self.max[axis] >= other.max[axis])
            }

            pub(super) fn touches(self, point: Point) -> bool {
                self.contains(Self { min: point, max: point })
            }

            pub(super) fn offset_y(self, cells: i64) -> Self {
                let mut bounds = self;
                bounds.min[Y] += cells;
                bounds.max[Y] += cells;
                bounds
            }
        }

        pub(super) fn position(value: &Value) -> Result<Point, String> {
            object(value, &["x", "y", "z"], "position")?;
            Ok([
                integer(&value["x"], 0, MAX_SAFE - 1, "position x")?,
                integer(&value["y"], 0, MAX_SAFE - 1, "position y")?,
                integer(&value["z"], 0, MAX_SAFE - 1, "position z")?,
            ])
        }

        pub(super) fn grid_box(value: &Value) -> Result<GridBox, String> {
            object(value, &["min", "max"], "box")?;
            let min = position(&value["min"])?;
            let max = position(&value["max"])?;
            if AXES.iter().any(|&axis| min[axis] > max[axis]) {
                return Err(invalid("reversed box"));
            }
            Ok(GridBox { min, max })
        }

        pub(super) fn boxes(value: &Value) -> Result<Vec<GridBox>, String> {
            list(value, 1, BOX_LIMIT, "boxes")?.iter().map(grid_box).collect()
        }

        fn boundaries(target: GridBox, sources: &[GridBox], axis: usize) -> Vec<i64> {
            let mut cuts = vec![target.min[axis]];
            for source in sources {
                if source.min[axis] > target.min[axis] {
                    cuts.push(source.min[axis]);
                }
                if source.max[axis] < target.max[axis] {
                    cuts.push(source.max[axis] + 1);
                }
            }
            cuts.sort_unstable();
            cuts.dedup();
            cuts
        }

        fn row_covered(target: GridBox, layer: &[GridBox], z: i64, intervals: &mut Vec<(i64, i64)>) -> bool {
            intervals.clear();
            intervals.extend(layer.iter().filter(|volume| (volume.min[Z]..=volume.max[Z]).contains(&z))
                .map(|volume| (volume.min[X], volume.max[X])));
            intervals.sort_unstable();
            let mut end = target.min[X] - 1;
            for &(start, next) in intervals.iter() {
                if start > end + 1 {
                    break;
                }
                end = end.max(next);
                if end >= target.max[X] {
                    return true;
                }
            }
            false
        }

        /// Closed-box union coverage over coordinate slabs, with no iteration over voxels.
        pub(super) fn covers(target: GridBox, sources: &[GridBox]) -> bool {
            if sources.iter().any(|source| source.contains(target)) {
                return true;
            }
            let overlapping: Vec<_> = sources.iter().copied().filter(|source| source.intersects(target, &AXES)).collect();
            let mut layer = Vec::new();
            let mut intervals = Vec::new();
            for y in boundaries(target, &overlapping, Y) {
                layer.clear();
                layer.extend(overlapping.iter().copied().filter(|source| (source.min[Y]..=source.max[Y]).contains(&y)));
                for z in boundaries(target, &layer, Z) {
                    if !row_covered(target, &layer, z, &mut intervals) {
                        return false;
                    }
                }
            }
            true
        }

        pub(super) fn front(value: &Value) -> Result<(usize, i64), String> {
            match value.as_str() {
                Some("+x") => Ok((X, 1)),
                Some("-x") => Ok((X, -1)),
                Some("+z") => Ok((Z, 1)),
                Some("-z") => Ok((Z, -1)),
                _ => Err(invalid("front")),
            }
        }

        pub(super) fn horizontal_axis(value: &Value) -> Result<usize, String> {
            match value.as_str() {
                Some("x") => Ok(X),
                Some("z") => Ok(Z),
                _ => Err(invalid("horizontal axis")),
            }
        }

        pub(super) fn optional_bool(value: Option<&Value>) -> Result<(), String> {
            if value.is_some_and(|value| !value.is_boolean()) {
                return Err(invalid("boolean intent"));
            }
            Ok(())
        }

        fn read_roof(value: &Value) -> Result<(), String> {
            let fields = object(value, &["style", "pitch", "ridgeAxis", "eaveY"], "roof profile")?;
            if let Some(style) = fields.get("style") {
                label(style, 256, "roof style")?;
            }
            if let Some(pitch) = fields.get("pitch") {
                finite(pitch, f64::NEG_INFINITY, f64::INFINITY, "roof pitch")?;
            }
            if let Some(axis) = fields.get("ridgeAxis") {
                horizontal_axis(axis)?;
            }
            if let Some(y) = fields.get("eaveY") {
                integer(y, 0, MAX_SAFE, "roof eave height")?;
            }
            Ok(())
        }

        #[derive(Clone, Copy)]
        struct LoftSlice {
            y: f64,
            center: [f64; 2],
            radius: [f64; 2],
            yaw: f64,
        }

        fn read_slice(row: &Value) -> Result<LoftSlice, String> {
            object(row, &["y", "cx", "cz", "rx", "rz", "yaw"], "loft slice")?;
            let center = [finite(&row["cx"], -0.5, LOFT_COORDINATE, "loft center x")?,
                finite(&row["cz"], -0.5, LOFT_COORDINATE, "loft center z")?];
            let radius = [finite(&row["rx"], 0.0, LOFT_COORDINATE / 2.0, "loft radius x")?,
                finite(&row["rz"], 0.0, LOFT_COORDINATE / 2.0, "loft radius z")?];
            if radius.contains(&0.0) {
                return Err(invalid("zero loft radius"));
            }
            let y = finite(&row["y"], 0.0, LOFT_COORDINATE, "loft height")?;
            let yaw = finite(&row["yaw"], -1440.0, 1440.0, "loft yaw")?;
            Ok(LoftSlice { y, center, radius, yaw })
        }

        fn interpolate(a: LoftSlice, b: LoftSlice, y: f64) -> LoftSlice {
            if y <= a.y {
                return a;
            }
            if y >= b.y {
                return b;
            }
            let t = (y - a.y) / (b.y - a.y);
            let mix = |start, end| start + (end - start) * t;
            LoftSlice { y, center: std::array::from_fn(|i| mix(a.center[i], b.center[i])),
                radius: std::array::from_fn(|i| mix(a.radius[i], b.radius[i])), yaw: mix(a.yaw, b.yaw) }
        }

        fn abs_cos(degrees: f64) -> f64 {
            let reduced = degrees % 360.0;
            let wrapped = if reduced < 0.0 { reduced + 360.0 } else { reduced };
            match wrapped {
                0.0 | 180.0 => 1.0,
                90.0 | 270.0 => 0.0,
                _ => (wrapped * (std::f64::consts::PI / 180.0)).cos().abs(),
            }
        }

        fn projected_radius(start: f64, end: f64, major: f64, minor: f64, peak: f64) -> f64 {
            if major == minor || ((start - peak) / 180.0).ceil() <= ((end - peak) / 180.0).floor() {
                return major;
            }
            let projection = abs_cos(start - peak).max(abs_cos(end - peak));
            (major * projection).hypot(minor * (1.0 - projection * projection).sqrt())
        }

        fn first_cell(center: f64, radius: f64) -> i64 {
            let floor = center.floor();
            let cell = floor + f64::from(u8::from(center > floor + 0.5));
            (cell - (radius - (center - (cell - 0.5))).ceil().max(0.0)) as i64
        }

        fn last_cell(center: f64, radius: f64) -> i64 {
            let floor = center.floor();
            let cell = floor + f64::from(u8::from(center >= floor + 0.5));
            (cell + (radius - (cell + 0.5 - center)).ceil().max(0.0)) as i64
        }

        fn segment_envelope(a: LoftSlice, b: LoftSlice, layer: i64) -> GridBox {
            let rx = a.radius[0].max(b.radius[0]);
            let rz = a.radius[1].max(b.radius[1]);
            let start = a.yaw.min(b.yaw);
            let end = a.yaw.max(b.yaw);
            let peak_x = if rx >= rz { 0.0 } else { 90.0 };
            let half_x = projected_radius(start, end, rx.max(rz), rx.min(rz), peak_x);
            let half_z = projected_radius(start, end, rx.max(rz), rx.min(rz), 90.0 - peak_x);
            GridBox {
                min: [first_cell(a.center[0].min(b.center[0]), half_x), layer, first_cell(a.center[1].min(b.center[1]), half_z)],
                max: [last_cell(a.center[0].max(b.center[0]), half_x), layer, last_cell(a.center[1].max(b.center[1]), half_z)],
            }
        }

        fn charge(work: &mut usize, delta: usize, limit: usize) -> Result<(), String> {
            *work += delta;
            if *work > limit {
                return Err(invalid("loft profile work budget"));
            }
            Ok(())
        }

        fn loft_coverage(slices: &[LoftSlice], boxes: &[GridBox], layout_work: &mut usize) -> Result<(), String> {
            let mut work = 0;
            let limit = (2_000_000 - *layout_work).min(600_000);
            let mut breaks: Vec<_> = boxes.iter().flat_map(|bounds| [bounds.min[Y], bounds.max[Y] + 1]).collect();
            breaks.sort_unstable();
            breaks.dedup();
            let mut heights = Vec::new();
            let mut active = Vec::new();
            for pair in slices.windows(2) {
                let [a, b] = [pair[0], pair[1]];
                if a.y >= b.y {
                    return Err(invalid("loft slice order"));
                }
                heights.clear();
                heights.push(a.y);
                heights.extend(breaks.iter().map(|&level| level as f64).filter(|&level| a.y < level && level < b.y));
                heights.push(b.y);
                charge(&mut work, breaks.len() + heights.len() * boxes.len(), limit)?;
                for cut in heights.windows(2) {
                    let (from, to) = (cut[0], cut[1]);
                    active.clear();
                    active.extend(boxes.iter().copied().filter(|bounds| bounds.min[Y] as f64 <= from && to <= (bounds.max[Y] + 1) as f64));
                    let target = segment_envelope(interpolate(a, b, from), interpolate(a, b, to), from.floor() as i64);
                    if active.iter().any(|volume| volume.contains(target)) {
                        continue;
                    }
                    charge(&mut work, active.len().pow(2), limit)?;
                    if !covers(target, &active) {
                        return Err(invalid("loft envelope leaves guide boxes"));
                    }
                }
            }
            *layout_work += work;
            Ok(())
        }

        fn read_loft(value: &Value, boxes: &[GridBox], layout_work: &mut usize) -> Result<(), String> {
            // S1 already resolves centers, yaw and interpolation in the normalized wire state.
            object(value, &["kind", "interpolation", "slices"], "loft profile")?;
            choice(&value["kind"], &["ellipse"], "loft kind")?;
            choice(&value["interpolation"], &["linear"], "loft interpolation")?;
            let slices = list(&value["slices"], 2, MAX_LOFT_SLICES, "loft slices")?.iter()
                .map(read_slice).collect::<Result<Vec<_>, _>>()?;
            loft_coverage(&slices, boxes, layout_work)
        }

        pub(super) struct Guide<'a> {
            pub raw: &'a Value,
            pub id: &'a str,
            pub parent: Option<&'a str>,
            pub kind: &'a str,
            pub boxes: Vec<GridBox>,
            pub storey: Option<&'a str>,
            pub feature: Option<&'a str>,
        }

        fn read_guide<'a>(row: &'a Value, loft_work: &mut usize) -> Result<Guide<'a>, String> {
            let fields = object(row, GUIDE_FIELDS, "guide")?;
            let id = label(&row["guideId"], 256, "guide ID")?;
            if id == "outside" {
                return Err(invalid("reserved guide ID"));
            }
            label(&row["name"], 1024, "guide name")?;
            let kind = choice(&row["kind"], GUIDE_KINDS, "guide kind")?;
            let boxes = boxes(&row["boxes"])?;
            let parent = fields.get("parentId").map(|value| label(value, 256, "parent guide ID")).transpose()?;
            let storey = fields.get("storeyId").map(|value| label(value, 256, "guide storey ID")).transpose()?;
            let feature = fields.get("layoutFeature")
                .map(|value| choice(value, &["column_axis", "stair_edge"], "layout feature")).transpose()?;
            for field in ["zoneIntent", "openingIntent", "surfaceTreatment"] {
                if let Some(value) = fields.get(field) {
                    label(value, 1024, field)?;
                }
            }
            optional_bool(fields.get("symmetryIntent"))?;
            if let Some(value) = fields.get("front") {
                front(value)?;
            }
            if let Some(value) = fields.get("roofProfile") {
                read_roof(value)?;
            }
            if let Some(value) = fields.get("loftProfile") {
                if !matches!(kind, "mass" | "shell") || fields.contains_key("roofProfile") || feature.is_some() {
                    return Err(invalid("loft guide kind or conflicting profile"));
                }
                read_loft(value, &boxes, loft_work)?;
            }
            Ok(Guide { raw: row, id, parent, kind, boxes, storey, feature })
        }

        pub(super) fn read_guides(value: &Value) -> Result<Vec<Guide<'_>>, String> {
            let mut loft_work = 0;
            list(value, 0, GUIDE_LIMIT, "guides")?.iter().map(|guide| read_guide(guide, &mut loft_work)).collect()
        }

        pub(super) type GuideMap<'a, 'b> = HashMap<&'a str, &'b Guide<'a>>;

        pub(super) fn index_guides<'a, 'b>(guides: impl IntoIterator<Item = &'b Guide<'a>>) -> Result<GuideMap<'a, 'b>, String>
        where
            'a: 'b,
        {
            let guides: Vec<_> = guides.into_iter().collect();
            if guides.len() > GUIDE_LIMIT {
                return Err(invalid("combined guide count"));
            }
            let by_id: GuideMap<'a, 'b> = guides.iter().map(|&guide| (guide.id, guide)).collect();
            if by_id.len() != guides.len() {
                return Err(invalid("duplicate guide ID"));
            }
            for guide in &guides {
                if let Some(parent) = guide.parent {
                    let parent = by_id.get(parent).ok_or_else(|| invalid("unknown guide parent"))?;
                    if guide.boxes.iter().any(|&volume| !covers(volume, &parent.boxes)) {
                        return Err(invalid("guide outside parent"));
                    }
                }
            }
            let ancestors = guides.iter().map(|guide| guide_ancestors(guide, &by_id)).collect::<Result<Vec<_>, _>>()?;
            for (i, first) in guides.iter().enumerate() {
                for (j, second) in guides.iter().enumerate().skip(i + 1) {
                    let both_roots = first.kind == "mass" && second.kind == "mass" && first.parent.is_none() && second.parent.is_none();
                    let exclusive_rooms = matches!((first.kind, second.kind), ("room", "room" | "corridor") | ("corridor", "room"));
                    if !(both_roots || exclusive_rooms) || ancestors[i].contains(&second.id) || ancestors[j].contains(&first.id) {
                        continue;
                    }
                    if first.boxes.iter().any(|a| second.boxes.iter().any(|b| a.intersects(*b, &AXES))) {
                        return Err(invalid("overlapping guides"));
                    }
                }
            }
            Ok(by_id)
        }

        fn guide_ancestors<'a>(guide: &Guide<'a>, by_id: &GuideMap<'a, '_>) -> Result<Vec<&'a str>, String> {
            let mut ancestors = Vec::new();
            let mut next = guide.parent;
            while let Some(id) = next {
                if ancestors.len() >= by_id.len() {
                    return Err(invalid("guide parent cycle"));
                }
                ancestors.push(id);
                next = by_id[id].parent;
            }
            Ok(ancestors)
        }
    }

    pub(in crate::library::project_store) mod ownership {
        use super::{choice, hash_field, integer, invalid, js_space, label, list, object, parse_canonical_json,
            WorkflowLayer, WorkflowPart, WorkflowSpan, MAX_SAFE, PART_LIMIT};
        use super::geometry::position;
        use serde_json::Value;
        use std::collections::HashSet;

        pub(in crate::library::project_store) const SPAN_LIMIT: usize = 1_500_000;
        pub(in crate::library::project_store) const CELL_LIMIT: usize = 10_000_000;
        const SPANS_KEY: &[u8] = b",\"spans\":[";
        const HEADER_FIELDS: &[&str] = &["engineVersion", "guideId", "historyMarker", "inputHash", "partId", "seed"];
        // Each accepted label is at most 256 UTF-16 units, each occupying at most six
        // canonical JSON bytes. The fixed syntax and safe-integer seed fit in 128 bytes.
        const MAX_HEADER_BYTES: usize = 4 * 256 * 6 + 128;
        const MAX_LAYER_BYTES: usize = (2048 + 256) * 6 + 128;
        const MAX_SPAN_BYTES: usize = 2048 * 6 + 64 * MAX_LAYER_BYTES + 512;

        #[derive(Default)]
        pub(super) struct Totals {
            intervals: Vec<[i64; 4]>,
            pub(super) cells: usize,
        }

        impl Totals {
            fn record(&mut self, span: &WorkflowSpan) -> Result<(), String> {
                let [x, y, z] = span.start;
                let len = span.length as usize;
                if len > CELL_LIMIT - self.cells {
                    return Err(invalid("owned cell limit"));
                }
                self.cells += len;
                self.intervals.push([y, z, x, x + span.length]);
                Ok(())
            }

            pub(super) fn finish(mut self) -> Result<(usize, usize), String> {
                self.intervals.sort_unstable();
                for pair in self.intervals.windows(2) {
                    let [y, z, _, end] = pair[0];
                    let [next_y, next_z, start, _] = pair[1];
                    if y == next_y && z == next_z && end > start {
                        return Err(invalid("overlapping visible spans"));
                    }
                }
                Ok((self.intervals.len(), self.cells))
            }
        }

        fn resource_name(state: &str) -> bool {
            let name_char = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_.-".contains(&byte);
            state.split_once(':').is_some_and(|(namespace, path)| {
                !namespace.is_empty() && namespace.bytes().all(name_char)
                    && !path.is_empty() && path.bytes().all(|byte| name_char(byte) || byte == b'/')
            })
        }

        fn block_property(text: &str) -> bool {
            !text.is_empty() && !text.chars().any(|ch| matches!(ch, '=' | '[' | ']' | ',') || js_space(ch))
        }

        pub(in crate::library::project_store) fn is_label(text: &str, max: usize) -> bool {
            !text.contains('\0') && !text.trim_matches(js_space).is_empty() && text.encode_utf16().count() <= max
        }

        pub(in crate::library::project_store) fn is_block_state(state: &str) -> bool {
            let Some((name, properties)) = state.split_once('[') else {
                return resource_name(state);
            };
            resource_name(name) && properties.strip_suffix(']').is_some_and(|properties| {
                properties.split(',').all(|pair| {
                    pair.split_once('=').is_some_and(|(key, value)| block_property(key) && block_property(value))
                })
            })
        }

        fn block_state(value: &Value) -> Result<String, String> {
            let state = label(value, 2048, "owned block state")?;
            if !is_block_state(state) {
                return Err(invalid("owned block state"));
            }
            Ok(state.to_owned())
        }

        fn read_layers(value: &Value, part_id: &str) -> Result<Vec<WorkflowLayer>, String> {
            let layers = list(value, 0, 64, "ownership layers")?;
            let mut ids = HashSet::new();
            ids.insert(part_id);
            let mut result = Vec::with_capacity(layers.len());
            for layer in layers {
                let fields = object(layer, &["state", "partId", "priority"], "ownership layer")?;
                let part_id = fields.get("partId").map(|value| label(value, 256, "layer owner")).transpose()?;
                if part_id.is_some_and(|id| !ids.insert(id)) {
                    return Err(invalid("duplicate layer owner"));
                }
                let priority = fields.get("priority").map(|value| integer(value, -MAX_SAFE, MAX_SAFE, "layer priority")).transpose()?;
                result.push(WorkflowLayer { state: block_state(&layer["state"])?, part_id: part_id.map(str::to_owned), priority });
            }
            Ok(result)
        }

        fn read_span(value: &Value, part_id: &str) -> Result<WorkflowSpan, String> {
            let fields = object(value, &["start", "length", "state", "priority", "under", "entityHash"], "ownership span")?;
            let start = position(&value["start"])?;
            let length = integer(&value["length"], 1, MAX_SAFE - start[0], "span length")?;
            let state = block_state(&value["state"])?;
            let priority = integer(&value["priority"], -MAX_SAFE, MAX_SAFE, "span priority")?;
            let under = read_layers(&value["under"], part_id)?;
            let entity_hash = fields.get("entityHash").map(hash_field).transpose()?.map(str::to_owned);
            Ok(WorkflowSpan { start, length, state, priority, under, entity_hash })
        }

        pub(in crate::library::project_store) fn validate_inline(value: &Value) -> Result<(), String> {
            let mut ids = HashSet::new();
            let mut totals = Totals::default();
            for part in list(value, 0, PART_LIMIT, "inline ownership parts")? {
                let fields = part.as_object().filter(|fields| fields.len() == HEADER_FIELDS.len() + 1)
                    .ok_or_else(|| invalid("inline ownership part"))?;
                let part_id = label(&part["partId"], 256, "inline part ID")?;
                if !ids.insert(part_id) {
                    return Err(invalid("duplicate part ID"));
                }
                for name in ["guideId", "inputHash", "historyMarker"] {
                    label(&part[name], 256, "inline ownership label")?;
                }
                choice(&part["engineVersion"], &["scoped_v2"], "inline engine version")?;
                integer(&part["seed"], 0, i64::from(u32::MAX), "inline ownership seed")?;
                for span in list(fields.get("spans").ok_or_else(|| invalid("inline spans"))?, 0,
                    SPAN_LIMIT - totals.intervals.len(), "inline spans")?
                {
                    let span = read_span(span, part_id)?;
                    totals.record(&span)?;
                }
            }
            totals.finish().map(|_| ())
        }

        /// Locate one row of the canonical span array. The canonical parser checks the
        /// resulting slice, including UTF-8, delimiters, escaping, and key order.
        fn span_end(bytes: &[u8]) -> Result<usize, String> {
            if bytes.first() != Some(&b'{') {
                return Err(invalid("span object"));
            }
            let mut depth = 0usize;
            let mut quoted = false;
            let mut escaped = false;
            for (index, &byte) in bytes.iter().take(MAX_SPAN_BYTES).enumerate() {
                if quoted {
                    if escaped {
                        escaped = false;
                    } else if byte == b'\\' {
                        escaped = true;
                    } else if byte == b'"' {
                        quoted = false;
                    }
                    continue;
                }
                match byte {
                    b'"' => quoted = true,
                    b'{' | b'[' => {
                        depth += 1;
                        if depth > 3 {
                            return Err(invalid("span nesting"));
                        }
                    }
                    b'}' | b']' => {
                        depth -= 1;
                        if depth == 0 {
                            return Ok(index + 1);
                        }
                    }
                    _ => (),
                }
            }
            Err(invalid("span boundary"))
        }

        fn read_spans(mut rows: &[u8], part_id: &str, totals: &mut Totals) -> Result<Vec<WorkflowSpan>, String> {
            let mut spans = Vec::new();
            if rows.is_empty() {
                return Ok(spans);
            }
            loop {
                if totals.intervals.len() >= SPAN_LIMIT {
                    return Err(invalid("ownership span limit"));
                }
                let end = span_end(rows)?;
                let span = read_span(&parse_canonical_json(&rows[..end])?, part_id)?;
                totals.record(&span)?;
                spans.push(span);
                if end == rows.len() {
                    return Ok(spans);
                }
                rows = rows[end..].strip_prefix(b",").ok_or_else(|| invalid("span separator"))?;
            }
        }

        pub(super) fn read_part(bytes: &[u8], expected_id: &str, totals: &mut Totals) -> Result<WorkflowPart, String> {
            // "spans" is the final key. The unescaped delimiter cannot occur inside a
            // valid header string. Check the header and each row separately to avoid
            // materializing a second ownership tree as generic JSON.
            let at = bytes.windows(SPANS_KEY.len()).take(MAX_HEADER_BYTES).position(|part| part == SPANS_KEY)
                .ok_or_else(|| invalid("part header"))?;
            let mut header = bytes[..at].to_vec();
            header.push(b'}');
            let header = parse_canonical_json(&header)?;
            object(&header, HEADER_FIELDS, "part header")?;
            let part_id = label(&header["partId"], 256, "decoded part ID")?;
            if part_id != expected_id {
                return Err(invalid("decoded part identity"));
            }
            let guide_id = label(&header["guideId"], 256, "ownership guide ID")?.to_owned();
            choice(&header["engineVersion"], &["scoped_v2"], "ownership engine version")?;
            let seed = integer(&header["seed"], 0, i64::from(u32::MAX), "ownership seed")? as u32;
            let input_hash = label(&header["inputHash"], 256, "ownership input hash")?.to_owned();
            let history_marker = label(&header["historyMarker"], 256, "ownership history marker")?.to_owned();
            let rows = bytes[at + SPANS_KEY.len()..].strip_suffix(b"]}").ok_or_else(|| invalid("part terminator"))?;
            let spans = read_spans(rows, part_id, totals)?;
            Ok(WorkflowPart { part_id: part_id.to_owned(), guide_id, seed, input_hash, history_marker, spans })
        }
    }

    mod plans {
        use super::geometry::{boxes, covers, front, grid_box, horizontal_axis, index_guides, optional_bool,
            position, read_guides, GridBox, Guide, GuideMap, Point, AXES, EXTERIOR, HORIZONTAL, ROOMS, X, Y, Z};
        use super::{finite, hash_text, integer, invalid, label, list, object, WorkflowPartEvidence,
            GUIDE_LIMIT, MAX_SAFE, PART_LIMIT};
        use serde_json::Value;
        use std::collections::{HashMap, HashSet};

        struct Storey {
            floor: GridBox,
            surface: f64,
            next_floor: i64,
        }

        impl Storey {
            fn usable_volume(&self) -> GridBox {
                let mut volume = self.floor;
                volume.min[Y] = self.surface.ceil() as i64;
                volume.max[Y] = self.next_floor - 1;
                volume
            }
        }

        fn read_storey(row: &Value) -> Result<(&str, Storey), String> {
            object(row, &["storeyId", "floor", "surfaceY", "nextFloorBottomY"], "storey")?;
            let id = label(&row["storeyId"], 256, "storey ID")?;
            let floor = grid_box(&row["floor"])?;
            let surface = finite(&row["surfaceY"], floor.max[Y] as f64, (floor.max[Y] + 1) as f64, "storey surface")?;
            if surface == floor.max[Y] as f64 {
                return Err(invalid("storey surface on top cell"));
            }
            let next_floor = integer(&row["nextFloorBottomY"], surface.ceil() as i64 + 1, MAX_SAFE, "next storey floor")?;
            Ok((id, Storey { floor, surface, next_floor }))
        }

        fn read_storeys<'a>(value: &'a Value, envelope: &[GridBox]) -> Result<HashMap<&'a str, Storey>, String> {
            let mut storeys = HashMap::new();
            let mut ids = Vec::new();
            for row in list(value, 0, GUIDE_LIMIT, "storeys")? {
                let (id, storey) = read_storey(row)?;
                if storeys.insert(id, storey).is_some() {
                    return Err(invalid("duplicate storey ID"));
                }
                ids.push(id);
            }
            ids.sort_by_key(|id| storeys[id].floor.min[Y]);
            for id in &ids {
                let storey = &storeys[id];
                let above = ids.iter().filter(|other| *other != id).map(|other| &storeys[other]).find(|other| {
                    other.floor.min[Y] >= storey.floor.min[Y] && storey.floor.intersects(other.floor, &HORIZONTAL)
                });
                if above.is_some_and(|other| other.floor.min[Y] != storey.next_floor) || !covers(storey.floor, envelope) {
                    return Err(invalid("storey floor alignment or envelope"));
                }
            }
            Ok(storeys)
        }

        fn level<'a>(guide: &Guide<'_>, storeys: &'a HashMap<&str, Storey>) -> Result<Option<&'a Storey>, String> {
            guide.storey.map(|id| storeys.get(id).ok_or_else(|| invalid("unknown guide storey"))).transpose()
        }

        fn check_registry(guides: &[Guide<'_>], registry: &GuideMap<'_, '_>) -> Result<(), String> {
            if guides.iter().any(|guide| registry.get(guide.id).is_none_or(|registered| guide.raw != registered.raw)) {
                return Err(invalid("planned guide differs from registry"));
            }
            Ok(())
        }

        struct Macro<'a> {
            guides: Vec<Guide<'a>>,
            envelope: Vec<GridBox>,
            storeys: HashMap<&'a str, Storey>,
        }

        fn read_bays(value: &Value, guides: &GuideMap<'_, '_>) -> Result<(), String> {
            let mut seen = HashSet::new();
            for row in list(value, 0, GUIDE_LIMIT * 2, "facade bays")? {
                let fields = object(row, &["guideId", "axis", "stride", "postWidth", "exempt", "symmetryIntent"], "facade bay")?;
                let guide = label(&row["guideId"], 256, "facade bay guide")?;
                let axis = horizontal_axis(&row["axis"])?;
                let stride = integer(&row["stride"], 1, MAX_SAFE, "facade bay stride")?;
                integer(&row["postWidth"], 1, stride, "facade bay post width")?;
                optional_bool(fields.get("exempt"))?;
                optional_bool(fields.get("symmetryIntent"))?;
                if !guides.contains_key(guide) || !seen.insert((axis, guide)) {
                    return Err(invalid("unknown or duplicate facade bay guide"));
                }
            }
            Ok(())
        }

        fn macro_layout<'a>(value: &'a Value, registry: &GuideMap<'_, '_>) -> Result<Macro<'a>, String> {
            let fields = object(value, &["front", "guides", "storeys", "bays", "eaveY"], "macro plan")?;
            front(&value["front"])?;
            let guides = read_guides(&value["guides"])?;
            let by_id = index_guides(&guides)?;
            check_registry(&guides, registry)?;
            let envelope_kind = if guides.iter().any(|guide| guide.kind == "mass") { "mass" } else { "shell" };
            let envelope: Vec<_> = guides.iter().filter(|guide| guide.kind == envelope_kind)
                .flat_map(|guide| guide.boxes.iter().copied()).collect();
            if envelope.is_empty() {
                return Err(invalid("macro building envelope"));
            }
            let storeys = read_storeys(&value["storeys"], &envelope)?;
            for guide in &guides {
                let exterior_stair = guide.kind == "stair" && guide.feature == Some("stair_edge");
                if matches!(guide.kind, "room" | "corridor" | "stair" | "mechanical") && !exterior_stair {
                    return Err(invalid("interior guide in macro plan"));
                }
                if let Some(storey) = level(guide, &storeys)? {
                    if guide.kind == "floor" && guide.boxes.iter().any(|bounds| !storey.floor.contains(*bounds)) {
                        return Err(invalid("floor guide outside its storey"));
                    }
                }
            }
            read_bays(&value["bays"], &by_id)?;
            if let Some(y) = fields.get("eaveY") {
                let min = envelope.iter().map(|bounds| bounds.min[Y]).min().unwrap();
                let max = guides.iter().flat_map(|guide| guide.boxes.iter()).map(|bounds| bounds.max[Y]).max().unwrap() + 1;
                integer(y, min, max, "macro eave height")?;
            }
            Ok(Macro { guides, envelope, storeys })
        }

        struct Lock<'a> {
            marker: &'a str,
            parts: HashSet<&'a str>,
            scope: Option<&'a str>,
        }

        fn part_by_id<'a>(parts: &'a [WorkflowPartEvidence], id: &str) -> Option<&'a WorkflowPartEvidence> {
            parts.binary_search_by(|part| part.part.part_id.as_str().cmp(id)).ok().map(|index| &parts[index])
        }

        fn read_lock<'a>(value: &'a Value, scoped: bool, ownership: &[WorkflowPartEvidence]) -> Result<Lock<'a>, String> {
            let keys: &[_] = if scoped { &["baseMarker", "partIds", "scopeId"] } else { &["baseMarker", "partIds"] };
            object(value, keys, "workflow lock")?;
            let scope = if scoped { Some(label(&value["scopeId"], 256, "lock scope")?) } else { None };
            let marker = label(&value["baseMarker"], 256, "lock marker")?;
            let mut parts = HashSet::new();
            for entry in list(&value["partIds"], 0, PART_LIMIT, "locked parts")? {
                let id = label(entry, 256, "locked part ID")?;
                if !parts.insert(id) || part_by_id(ownership, id).is_none() {
                    return Err(invalid("unknown or duplicate locked part"));
                }
            }
            Ok(Lock { marker, parts, scope })
        }

        fn validate_root_lock(shell: Option<&Lock<'_>>, scope: Option<&Lock<'_>>) -> Result<(), String> {
            if let Some(root) = scope.filter(|lock| lock.scope == Some("root")) {
                // S1 would synthesize a missing shell lock, so the wire state must already have it.
                if shell.is_none_or(|lock| lock.marker != root.marker || lock.parts != root.parts) {
                    return Err(invalid("root scope lock disagrees with shell"));
                }
            }
            Ok(())
        }

        fn interior_guides(guides: &[Guide<'_>], layout: &Macro<'_>, registry: &GuideMap<'_, '_>) -> Result<(), String> {
            check_registry(guides, registry)?;
            for guide in guides {
                if EXTERIOR.contains(&guide.kind) || guide.boxes.iter().any(|&bounds| !covers(bounds, &layout.envelope)) {
                    return Err(invalid("interior guide kind or envelope"));
                }
                let storey = level(guide, &layout.storeys)?;
                if ROOMS.contains(&guide.kind) && !layout.storeys.is_empty() {
                    let fits = |storey: &Storey| guide.boxes.iter().all(|bounds| storey.usable_volume().contains(*bounds));
                    if !storey.map_or_else(|| layout.storeys.values().any(fits), fits) {
                        return Err(invalid("room outside usable storey"));
                    }
                }
            }
            Ok(())
        }

        const PORTAL_GUIDES: &[&str] = &["room", "corridor", "stair", "opening"];

        fn portal_endpoint(id: &str, at: Point, side: Point, guides: &GuideMap<'_, '_>, envelope: &[GridBox]) -> Result<(), String> {
            if id == "outside" {
                if envelope.iter().any(|bounds| bounds.touches(side)) {
                    return Err(invalid("outside portal faces into building"));
                }
                return Ok(());
            }
            let guide = guides.get(id).ok_or_else(|| invalid("unknown portal guide"))?;
            if !PORTAL_GUIDES.contains(&guide.kind) || !guide.boxes.iter().any(|bounds| bounds.touches(at) || bounds.touches(side)) {
                return Err(invalid("portal endpoint kind or contact"));
            }
            Ok(())
        }

        fn portal_reachability(entrance: Option<&str>, adjacency: &HashMap<&str, Vec<&str>>, guides: &[Guide<'_>]) -> Result<(), String> {
            let entrance = entrance.ok_or_else(|| invalid("entry is missing an outside portal"))?;
            let mut reachable = HashSet::from([entrance]);
            let mut pending = vec![entrance];
            while let Some(id) = pending.pop() {
                for &peer in adjacency.get(id).into_iter().flatten() {
                    if peer != "outside" && reachable.insert(peer) {
                        pending.push(peer);
                    }
                }
            }
            if guides.iter().any(|guide| PORTAL_GUIDES.contains(&guide.kind) && guide.kind != "opening" && !reachable.contains(guide.id)) {
                return Err(invalid("interior guide disconnected from entry"));
            }
            Ok(())
        }

        fn validate_portals(value: &Value, entry: Point, guides: &[Guide<'_>], by_id: &GuideMap<'_, '_>, envelope: &[GridBox]) -> Result<(), String> {
            let mut seen = HashSet::new();
            let mut adjacency: HashMap<&str, Vec<&str>> = HashMap::new();
            let mut entrance = None;
            for row in list(value, 0, PART_LIMIT, "portals")? {
                object(row, &["portalId", "from", "to", "position", "facing"], "portal")?;
                let id = label(&row["portalId"], 256, "portal ID")?;
                let from = label(&row["from"], 256, "portal from")?;
                let to = label(&row["to"], 256, "portal to")?;
                if from == to || !seen.insert(id) {
                    return Err(invalid("portal duplicate ID or endpoints"));
                }
                let at = position(&row["position"])?;
                let (axis, sign) = front(&row["facing"])?;
                for (endpoint, direction) in [(from, -sign), (to, sign)] {
                    let mut side = at;
                    side[axis] += direction;
                    portal_endpoint(endpoint, at, side, by_id, envelope)?;
                }
                adjacency.entry(from).or_default().push(to);
                adjacency.entry(to).or_default().push(from);
                if entrance.is_none() && at == entry {
                    if from == "outside" {
                        entrance = Some(to);
                    } else if to == "outside" {
                        entrance = Some(from);
                    }
                }
            }
            portal_reachability(entrance, &adjacency, guides)
        }

        fn validate_clearances(value: &Value, guides: &GuideMap<'_, '_>) -> Result<(), String> {
            let mut seen = HashSet::new();
            for row in list(value, 0, GUIDE_LIMIT, "clearances")? {
                object(row, &["guideId", "boxes"], "clearance")?;
                let id = label(&row["guideId"], 256, "clearance guide ID")?;
                let guide = guides.get(id).ok_or_else(|| invalid("unknown clearance guide"))?;
                if !matches!(guide.kind, "corridor" | "stair" | "opening") || !seen.insert(id) {
                    return Err(invalid("clearance guide kind or duplicate"));
                }
                let volumes = boxes(&row["boxes"])?;
                let adjacent: Vec<_> = volumes.iter().flat_map(|bounds| [bounds.offset_y(-1), bounds.offset_y(1)]).collect();
                for volume in volumes {
                    if !covers(volume, &guide.boxes) || volume.min[Y] == volume.max[Y] && !covers(volume, &adjacent) {
                        return Err(invalid("clearance outside guide or missing vertical pair"));
                    }
                }
            }
            Ok(())
        }

        fn validate_axes(value: &Value, guides: &GuideMap<'_, '_>) -> Result<(), String> {
            for row in list(value, 0, PART_LIMIT, "mechanical axes")? {
                object(row, &["guideId", "from", "to"], "mechanical axis")?;
                let id = label(&row["guideId"], 256, "mechanical guide ID")?;
                let guide = guides.get(id).ok_or_else(|| invalid("unknown mechanical guide"))?;
                let from = position(&row["from"])?;
                let to = position(&row["to"])?;
                let aligned = AXES.iter().filter(|&&axis| from[axis] != to[axis]).count() == 1;
                let segment = GridBox {
                    min: std::array::from_fn(|axis| from[axis].min(to[axis])),
                    max: std::array::from_fn(|axis| from[axis].max(to[axis])),
                };
                if guide.kind != "mechanical" || !aligned || !covers(segment, &guide.boxes) {
                    return Err(invalid("mechanical guide kind or axis geometry"));
                }
            }
            Ok(())
        }

        struct Permit<'a> {
            host: &'a str,
            volumes: Vec<GridBox>,
        }

        fn read_permits<'a>(rows: &'a [Value], shell: &Lock<'_>, guides: &GuideMap<'_, '_>, parts: &[WorkflowPartEvidence])
            -> Result<Vec<Permit<'a>>, String>
        {
            let mut seen = HashSet::new();
            let mut permits = Vec::new();
            for row in rows {
                object(row, &["apertureId", "hostPartId", "boxes", "purpose", "baseMarker"], "aperture permit")?;
                let id = label(&row["apertureId"], 256, "aperture ID")?;
                let host = label(&row["hostPartId"], 256, "aperture host ID")?;
                if !seen.insert(id) || row["baseMarker"].as_str() != Some(shell.marker) || !shell.parts.contains(host) {
                    return Err(invalid("aperture duplicate or shell binding"));
                }
                let kind = part_by_id(parts, host).and_then(|part| guides.get(part.part.guide_id.as_str())).map(|guide| guide.kind);
                match (row["purpose"].as_str(), kind) {
                    (Some("stairwell"), Some("floor")) | (Some("doorway"), Some("shell")) |
                    (Some("shaft"), Some("floor" | "shell")) => (),
                    _ => return Err(invalid("aperture purpose or host kind")),
                }
                permits.push(Permit { host, volumes: boxes(&row["boxes"])? });
            }
            Ok(permits)
        }

        type Rows = HashMap<(i64, i64), Vec<(i64, i64)>>;

        fn add_host_span(rows: &mut HashMap<&str, Rows>, host: &str, state: &str, point: Point, end: i64) {
            if state != "minecraft:air" {
                if let Some(rows) = rows.get_mut(host) {
                    rows.entry((point[Y], point[Z])).or_default().push((point[X], end));
                }
            }
        }

        fn merge_adjacent(intervals: &mut Vec<(i64, i64)>) {
            intervals.sort_unstable();
            let mut used = 0;
            for index in 0..intervals.len() {
                let (start, end) = intervals[index];
                if used > 0 && intervals[used - 1].1 == start {
                    intervals[used - 1].1 = end;
                } else {
                    intervals[used] = (start, end);
                    used += 1;
                }
            }
            intervals.truncate(used);
        }

        fn host_covers(rows: &Rows, target: GridBox) -> bool {
            let height = i128::from(target.max[Y] - target.min[Y] + 1);
            let depth = i128::from(target.max[Z] - target.min[Z] + 1);
            if height * depth > rows.len() as i128 {
                return false;
            }
            for y in target.min[Y]..=target.max[Y] {
                for z in target.min[Z]..=target.max[Z] {
                    let Some(intervals) = rows.get(&(y, z)) else { return false; };
                    let index = intervals.partition_point(|&(_, end)| end <= target.min[X]);
                    if intervals.get(index).is_none_or(|&(start, end)| start > target.min[X] || end <= target.max[X]) {
                        return false;
                    }
                }
            }
            true
        }

        fn validate_coverage(permits: &[Permit<'_>], parts: &[WorkflowPartEvidence]) -> Result<(), String> {
            let mut by_host: HashMap<_, Rows> = permits.iter().map(|permit| (permit.host, HashMap::new())).collect();
            for evidence in parts {
                let part = &evidence.part;
                for span in &part.spans {
                    let end = span.start[X] + span.length;
                    add_host_span(&mut by_host, &part.part_id, &span.state, span.start, end);
                    for layer in &span.under {
                        if let Some(host) = &layer.part_id {
                            add_host_span(&mut by_host, host, &layer.state, span.start, end);
                        }
                    }
                }
            }
            for rows in by_host.values_mut() {
                for intervals in rows.values_mut() {
                    merge_adjacent(intervals);
                }
            }
            for permit in permits {
                if permit.volumes.iter().any(|&target| !host_covers(&by_host[permit.host], target)) {
                    return Err(invalid("aperture outside host ownership"));
                }
            }
            Ok(())
        }

        fn validate_permits(value: &Value, shell: Option<&Lock<'_>>, guides: &GuideMap<'_, '_>, parts: &[WorkflowPartEvidence]) -> Result<(), String> {
            let rows = list(value, 0, PART_LIMIT, "aperture permits")?;
            if rows.is_empty() {
                return Ok(());
            }
            let shell = shell.ok_or_else(|| invalid("preconstruction aperture permit"))?;
            validate_coverage(&read_permits(rows, shell, guides, parts)?, parts)
        }

        fn interior_layout(value: &Value, layout: &Macro<'_>, shell: Option<&Lock<'_>>, registry: &GuideMap<'_, '_>,
            parts: &[WorkflowPartEvidence]) -> Result<(), String>
        {
            object(value, &["baseMarker", "guides", "entry", "portals", "clearances", "mechanicalAxes", "permits"], "interior plan")?;
            let marker = label(&value["baseMarker"], 256, "interior marker")?;
            let bound = match shell {
                Some(lock) => lock.marker == marker,
                None => marker.strip_prefix("macro:").is_some_and(hash_text),
            };
            if !bound {
                return Err(invalid("interior marker binding"));
            }
            let guides = read_guides(&value["guides"])?;
            let by_id = index_guides(layout.guides.iter().chain(&guides))?;
            interior_guides(&guides, layout, registry)?;
            let entry = position(&value["entry"])?;
            validate_portals(&value["portals"], entry, &guides, &by_id, &layout.envelope)?;
            validate_clearances(&value["clearances"], &by_id)?;
            validate_axes(&value["mechanicalAxes"], &by_id)?;
            validate_permits(&value["permits"], shell, &by_id, parts)
        }

        pub(super) fn validate_plans(metadata: &Value, registry: &GuideMap<'_, '_>, parts: &[WorkflowPartEvidence]) -> Result<(), String> {
            let shell = metadata.get("shellLock").map(|value| read_lock(value, false, parts)).transpose()?;
            let scope = metadata.get("scopeLock").map(|value| read_lock(value, true, parts)).transpose()?;
            validate_root_lock(shell.as_ref(), scope.as_ref())?;
            let layout = metadata.get("macro").map(|value| macro_layout(value, registry)).transpose()?;
            if let Some(plan) = metadata.get("interiorPlan") {
                let layout = layout.as_ref().ok_or_else(|| invalid("interior plan requires macro guides"))?;
                interior_layout(plan, layout, None, registry, parts)?;
            }
            if let Some(interior) = metadata.get("interior") {
                let layout = layout.as_ref().ok_or_else(|| invalid("interior requires macro guides"))?;
                let shell = shell.as_ref().ok_or_else(|| invalid("interior requires accepted shell"))?;
                interior_layout(interior, layout, Some(shell), registry, parts)?;
            }
            Ok(())
        }
    }
}

