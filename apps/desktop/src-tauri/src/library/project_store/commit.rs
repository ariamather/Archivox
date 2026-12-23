//! Transaction planner for the isolated native v3 record route.

use std::{path::Path, sync::Arc};

use rusqlite::{Connection, Transaction, TransactionBehavior};
use serde_json::Value;

use crate::library::{database_error as db, project_store::canonical::Commit};
use crate::library::project_store::bridge::{CommitOutcome, ProjectAccess, RecordSemantics};
use crate::library::project_store::frames::catalog::{self as catalog, CatalogSourceIdentity};
use crate::library::project_store::codec::heads::DerivedProjectRecordHeads;
use crate::library::project_store::frames::{hash_hex, Hash, RecordRef};
use crate::library::project_store::indexes::{self as measurements, RecordMeasurements};
use crate::library::project_store::sides as sides;
use crate::library::project_store::codec::snapshot::SnapshotCounters;
use crate::library::project_store::frames::{self as records, Expected, PinSnapshot, RecordTime, Scope, Seal, Stage};
use crate::library::project_store::session::{self, CreationDecision, CreationKey, Decision, RecoveryDecision};

type Result<T> = std::result::Result<T, String>;
type Clock<'a> = dyn Fn() -> Result<RecordTime> + 'a;

/// The caller selects a dedicated app-owned v3 directory. The bridge owns
/// one connection and planning uses a second connection to the same file.
pub(in crate::library) fn open(data: &Path) -> Result<Connection> {
    let mut conn = records::open_isolated(data)?;
    let tx = immediate(&mut conn)?;
    install_schema(&tx)?;
    tx.commit().map_err(db)?;
    Ok(conn)
}

pub(in crate::library) use crate::library::project_store::schema::install as install_schema;

/// Source counters read from the content-addressed staged snapshot.
#[derive(Clone)]
pub(in crate::library) struct SnapshotSource {
    pub(in crate::library) expected: Option<Expected>,
    pub(in crate::library) snapshot: RecordRef,
    pub(in crate::library) counters: SnapshotCounters,
}

/// The stage lease, prior pin and optional import source the runtime
/// registered for this operation.
pub(in crate::library) struct CommitCapture {
    pub(in crate::library) lease: Stage,
    pub(in crate::library) pin_id: Option<String>,
    pub(in crate::library) source: Option<SourceCapture>,
}

#[derive(Clone)]
pub(in crate::library) struct SourceCapture {
    pub(in crate::library) identity: CatalogSourceIdentity,
    pub(in crate::library) source: SnapshotSource,
    /// Exact current-only recipe items seen in the decoded import, including
    /// their selected base and marker identities.
    pub(in crate::library) flattened: Vec<crate::library::project_store::sides::attachments::BaseRecipeKey>,
}

/// Runtime-owned inputs that are not content addressed in the control.
pub(in crate::library) trait NativeCommitFacts {
    fn capture(&self, tx: &Transaction<'_>, scope: &Scope, input: &Commit) -> Result<CommitCapture>;
    fn shrink(&self) -> Option<&dyn NativeShrinkValidator>;
    fn draft_copy(&self, _input: &Commit) -> Option<Arc<crate::library::project_store::import::DraftCopy>> { None }
    fn commit_publication(&self, tx: Transaction<'_>) -> Result<()> { tx.commit().map_err(db) }
}

pub(in crate::library) struct NativeRecordCommit<'a> {
    principal: &'a str,
    writer: &'a mut Connection,
    facts: &'a dyn NativeCommitFacts,
    retain_successor: bool,
    successor: Option<PinSnapshot>,
}

impl<'a> NativeRecordCommit<'a> {
    pub(in crate::library) fn new(principal: &'a str, writer: &'a mut Connection, facts: &'a dyn NativeCommitFacts) -> Self {
        Self { principal, writer, facts, retain_successor: false, successor: None }
    }

    pub(in crate::library) fn retain_successor(&mut self, retain: bool) { self.retain_successor = retain; }

    pub(in crate::library) fn take_successor(&mut self) -> Option<PinSnapshot> { self.successor.take() }
}

impl RecordSemantics for NativeRecordCommit<'_> {
    fn receipt(&mut self, conn: &mut Connection, access: ProjectAccess<'_>, op_id: &str, _: RecordTime) -> Result<Option<Value>> {
        let tx = conn.transaction().map_err(db)?;
        session::receipt(&tx, self.principal, access.project_id, op_id)
    }

    fn creation_receipt(&mut self, conn: &mut Connection, key: CreationKey<'_>, _: RecordTime) -> Result<CreationDecision> {
        let tx = conn.transaction().map_err(db)?;
        session::creation_receipt(&tx, key)
    }

    fn recover(&mut self, conn: &mut Connection, access: ProjectAccess<'_>, input: &Commit, _: RecordTime) -> Result<RecoveryDecision> {
        let (project_id, _) = ids(input);
        require(project_id == access.project_id, "recovery project")?;
        if !self.retain_successor {
            let tx = conn.transaction().map_err(db)?;
            return session::recover(&tx, self.principal, input);
        }
        let tx = immediate(conn)?;
        let decision = session::recover(&tx, self.principal, input)?;
        if matches!(&decision, RecoveryDecision::Confirmed { .. }) {
            let pin = records::pin_successor(&tx, access.scope, &input.as_value()["next"], RecordTime::now()?)?;
            self.facts.commit_publication(tx)?;
            self.successor = Some(pin);
        }
        Ok(decision)
    }

    fn commit(&mut self, conn: &mut Connection, access: ProjectAccess<'_>, input: &Commit, _: RecordTime) -> Result<CommitOutcome> {
        let (project_id, _) = ids(input);
        require(project_id == access.project_id, "publication project")?;
        let (outcome, successor) = publication::execute(conn, self.writer, self.principal, self.facts, access.scope, input,
            &RecordTime::now, self.retain_successor)?;
        self.successor = successor;
        Ok(outcome)
    }
}

fn ids(input: &Commit) -> (&str, &str) {
    let control = input.as_value();
    (control["projectId"].as_str().expect("decoded project ID"), control["opId"].as_str().expect("decoded operation ID"))
}

fn immediate(conn: &mut Connection) -> Result<Transaction<'_>> {
    conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db)
}

fn address(value: &Value) -> Result<RecordRef> {
    let reference: RecordRef = serde_json::from_value(value.clone()).map_err(|_| invalid("typed record address"))?;
    reference.validate()?;
    Ok(reference)
}

fn digest(input: &Commit) -> Result<Hash> {
    hash_hex::deserialize(&input.as_value()["digest"]).map_err(|_| invalid("operation digest"))
}

fn invalid(field: &str) -> String { format!("Invalid native project record commit: {field}") }

fn require(ok: bool, field: &str) -> Result<()> { ok.then_some(()).ok_or_else(|| invalid(field)) }

fn terminal(decision: Decision) -> Result<CommitOutcome> {
    Ok(match decision {
        Decision::Replayed { receipt } => CommitOutcome::Replayed { receipt },
        Decision::Conflict { current } => CommitOutcome::Conflict { current },
        Decision::OpIdReused => CommitOutcome::OpIdReused,
        Decision::Ready => return Err(invalid("unsettled operation")),
    })
}

mod publication {
    use std::cell::RefCell;

    use super::*;
    use crate::library::project_store::canonical::head_token;
    use crate::library::project_store::sides::attachments::PreparedProjectRecordAttachments;
    use crate::library::project_store::frames::catalog::{CatalogIngest, CatalogSource, CatalogWrite};
    use crate::library::project_store::commit::delta::{open_project_staged_read, open_project_staged_read_from, recheck_project_staged_read, ProjectStagedReadEvidence};
    use crate::library::project_store::indexes::{MeasurementOwner, MeasurementPin, MeasurementStage, MeasurementBuild};
    use crate::library::project_store::commit::scopes::{self as scopes, SnapshotScopeBuild, VerifiedScopePlan};
    use crate::library::project_store::sides::{PreparedSides, SidePlan, SideStage};
    use crate::library::project_store::commit::{available_bytes, check_local, ActiveWorkflow};
    use crate::library::project_store::session::{Applied, Published};
    use crate::library::project_store::sides::slots::{is_strict_workflow_opening, MutationKind, SideEffects, SideHead,
        SideRecheckError, MAX_SIDE_ENTITY_BYTES};
    use crate::library::project_store::codec::snapshot::VerifiedProjectRecordSnapshot;
    use crate::library::project_store::commit::retained::VerifiedProjectRecordTransition;
    use crate::library::project_store::frames::{MembershipChange, PinSnapshot, ScopeBuild, ScopeSeed};
    use crate::library::project_store::import::DraftCopy as DraftGrant;

    pub(super) struct Input<'a> {
        pub(super) scope: &'a Scope,
        pub(super) commit: &'a Commit,
        pub(super) kind: &'a str,
        pub(super) stamp: u64,
        pub(super) capture: CommitCapture,
        pub(super) seal: Seal,
        pub(super) before: Option<Value>,
        pub(super) pin: Option<PinSnapshot>,
        pub(super) draft: Option<(Arc<DraftGrant>, Scope, PinSnapshot)>,
    }

    impl Input<'_> {
        pub(super) fn measure_pin(&self) -> Result<MeasurementPin<'_>> {
            let pin = self.pin.as_ref().ok_or_else(|| invalid("missing prior pin"))?;
            Ok(MeasurementPin { scope: self.scope, pin_id: &pin.pin_id })
        }

        pub(super) fn measure_stage(&self) -> MeasurementStage<'_> {
            MeasurementStage { scope: self.scope, lease: &self.capture.lease, seal: &self.seal }
        }

        pub(super) fn measure_owner(&self) -> MeasurementOwner<'_> {
            self.draft.as_ref().map_or(MeasurementOwner::Stage(self.measure_stage()), |(_, scope, pin)| {
                MeasurementOwner::Draft(self.measure_stage(), scope, pin)
            })
        }

        pub(super) fn check(&self, tx: &Transaction<'_>, now: RecordTime) -> Result<()> {
            records::check_seal(tx, self.scope, &self.capture.lease, &self.seal, now)?;
            if let Some((_, scope, pin)) = &self.draft {
                require(records::pin_snapshot(tx, scope, &pin.pin_id, now)? == *pin, "detached source pin changed")?;
            }
            match &self.pin {
                Some(pin) => records::check_current_pin(tx, self.scope, pin, now),
                None => require(records::read_head(tx, self.scope)?.is_none(), "occupied create target"),
            }
        }

        pub(super) fn read(&self, tx: &Transaction<'_>, value: &Value, now: RecordTime) -> Result<Vec<u8>> {
            let reference = address(value)?;
            let source = self.draft.as_ref().map(|(_, scope, pin)| (scope, pin)).or_else(|| self.pin.as_ref().map(|pin| (self.scope, pin)));
            records::Txn::sealed(tx, self.scope, &self.capture.lease, &self.seal, source, now)?.get(reference)
        }

        fn side_stage(&self, now: RecordTime) -> SideStage<'_> {
            SideStage { lease: &self.capture.lease, seal: &self.seal, now }
        }

        fn mutation(&self) -> MutationKind {
            match self.kind {
                "create" => MutationKind::Create, "replace" => MutationKind::Replace, "append" => MutationKind::Append,
                "move" => MutationKind::Move, "update" => MutationKind::Update, "copy" => MutationKind::Copy,
                "delete" => MutationKind::Delete, "none" => MutationKind::None, _ => unreachable!("decoded mutation"),
            }
        }

        fn same_capture(&self, live: &CommitCapture) -> bool {
            self.capture.lease == live.lease && self.capture.pin_id == live.pin_id
                && match (&self.capture.source, &live.source) {
                    (None, None) => true,
                    (Some(a), Some(b)) => a.identity == b.identity && a.source.expected == b.source.expected
                        && a.source.snapshot == b.source.snapshot && a.source.counters == b.source.counters && a.flattened == b.flattened,
                    _ => false,
                }
        }
    }

    pub(super) enum Plan {
        Snapshot { proof: VerifiedProjectRecordSnapshot, scope: Option<SnapshotScopeBuild>, source: CatalogSource },
        Transition { verified: VerifiedProjectRecordTransition, attachments: PreparedProjectRecordAttachments,
            measurements: RecordMeasurements, ready: Option<MeasurementBuild> },
        HeadOnly { heads: DerivedProjectRecordHeads, attachments: PreparedProjectRecordAttachments, measurements: RecordMeasurements },
    }

    impl Plan {
        fn heads(&self) -> &DerivedProjectRecordHeads {
            match self {
                Self::Snapshot { proof, .. } => &proof.heads,
                Self::Transition { verified, .. } => &verified.heads,
                Self::HeadOnly { heads, .. } => heads,
            }
        }

        fn attachments(&self) -> &PreparedProjectRecordAttachments {
            match self {
                Self::Snapshot { proof, .. } => &proof.attachments,
                Self::Transition { attachments, .. } | Self::HeadOnly { attachments, .. } => attachments,
            }
        }

        fn scopes(&mut self, kind: &str) -> Result<VerifiedScopePlan<'_>> {
            Ok(match self {
                Self::Snapshot { proof, scope, .. } => VerifiedScopePlan::Snapshot(proof,
                    scope.take().ok_or_else(|| invalid("missing snapshot membership"))?),
                Self::Transition { verified, .. } => {
                    if kind == "copy" {
                        VerifiedScopePlan::HeadOnly(&verified.heads)
                    } else {
                        VerifiedScopePlan::Transition(verified)
                    }
                }
                Self::HeadOnly { heads, .. } => VerifiedScopePlan::HeadOnly(heads),
            })
        }

        fn side_plan<'a>(&'a self, input: &'a Input<'_>) -> SidePlan<'a> {
            let (before_id, after_id) = self.attachments().reference_ids();
            let heads = self.heads();
            SidePlan {
                before: input.before.as_ref().map(|row| SideHead { row, reference_assets_id: before_id }),
                after: (input.kind != "delete").then_some(SideHead { row: &heads.primary, reference_assets_id: after_id }),
                mutation: input.mutation(),
            }
        }

        fn index_measurements(&mut self, conn: &mut Connection, input: &Input<'_>, clock: &Clock<'_>)
            -> Result<(RecordMeasurements, Option<MeasurementBuild>)> {
            match self {
                Self::Snapshot { proof, .. } => {
                    let (stats, ready) = snapshot::index_geometry(conn, input, proof, clock)?;
                    Ok((stats, Some(ready)))
                }
                Self::Transition { measurements, ready, .. } => Ok((*measurements, ready.take())),
                Self::HeadOnly { measurements, .. } => Ok((*measurements, None)),
            }
        }
    }

    fn check_writer(conn: &mut Connection, database: Hash, path: &str) -> Result<()> {
        require(conn.path() == Some(path), "provisional connection path")?;
        let tx = conn.transaction().map_err(db)?;
        require(records::project_database_id(&tx)? == database, "provisional connection database")
    }

    pub(super) fn execute(conn: &mut Connection, writer: &mut Connection, principal: &str,
        facts: &dyn NativeCommitFacts, scope: &Scope, commit: &Commit, clock: &Clock<'_>, retain: bool)
        -> Result<(CommitOutcome, Option<PinSnapshot>)> {
        let successor = retain.then(|| RefCell::new(None));
        let outcome = execute_commit(conn, writer, principal, facts, scope, commit, clock, successor.as_ref())?;
        if retain && matches!(&outcome, CommitOutcome::Replayed { .. }) {
            // Repeat the replay check under the write lock used to publish the reader.
            let tx = immediate(conn)?;
            let outcome = terminal(session::decide(&tx, principal, commit)?)?;
            if !matches!(&outcome, CommitOutcome::Replayed { .. }) { return Ok((outcome, None)); }
            let pin = records::pin_successor(&tx, scope, &commit.as_value()["next"], clock()?)?;
            facts.commit_publication(tx)?;
            return Ok((outcome, Some(pin)));
        }
        let pin = if matches!(&outcome, CommitOutcome::Committed { .. }) { successor.and_then(RefCell::into_inner) } else { None };
        Ok((outcome, pin))
    }

    fn execute_commit(conn: &mut Connection, writer: &mut Connection, principal: &str,
        facts: &dyn NativeCommitFacts, scope: &Scope, commit: &Commit, clock: &Clock<'_>,
        successor: Option<&RefCell<Option<PinSnapshot>>>) -> Result<CommitOutcome> {
        let capture = {
            let tx = conn.transaction().map_err(db)?;
            let decision = session::decide(&tx, principal, commit)?;
            if decision != Decision::Ready { return terminal(decision); }
            check_writer(writer, records::project_database_id(&tx)?, tx.path().ok_or_else(|| invalid("database path"))?)?;
            facts.capture(&tx, scope, commit)?
        };
        let stamp = u64::try_from(clock()?.millis()).map_err(|_| invalid("native clock"))?;
        let outcome = fresh(conn, writer, principal, facts, scope, commit, stamp, capture, clock, successor);
        if !matches!(&outcome, Ok(CommitOutcome::Invalid { .. }) | Err(_)) { return outcome; }
        let tx = conn.transaction().map_err(db)?;
        let decision = session::decide(&tx, principal, commit)?;
        if decision == Decision::Ready { outcome } else { terminal(decision) }
    }

    fn fresh(conn: &mut Connection, writer: &mut Connection, principal: &str,
        facts: &dyn NativeCommitFacts, scope: &Scope, commit: &Commit, stamp: u64, capture: CommitCapture,
        clock: &Clock<'_>, successor: Option<&RefCell<Option<PinSnapshot>>>) -> Result<CommitOutcome> {
        let (project_id, op_id) = ids(commit);
        let control = commit.as_value();
        let expected_seal: Seal = serde_json::from_value(control["seal"].clone()).map_err(|_| invalid("control seal"))?;
        require(expected_seal.stage_id == capture.lease.stage_id && capture.lease.project_id == project_id && capture.lease.op_id == op_id,
            "registered stage")?;
        let (live, seal) = records::recover_stage(conn, scope, &capture.lease.stage_id, op_id, clock()?)?;
        require(live == capture.lease && seal.as_ref() == Some(&expected_seal), "sealed stage lease")?;
        // A previous process or a failed SQLite publication can leave an
        // unpublished prefix attached to this seal. Only the temporary builds
        // are replaced. The sealed records and any published layouts survive.
        {
            let tx = immediate(writer)?;
            records::check_seal(&tx, scope, &live, &expected_seal, clock()?)?;
            tx.execute("DELETE FROM project_scope_builds WHERE stage_id=?1", [&live.stage_id]).map_err(db)?;
            tx.commit().map_err(db)?;
        }
        let tx = conn.transaction().map_err(db)?;
        let decision = session::decide(&tx, principal, commit)?;
        if decision != Decision::Ready { return terminal(decision); }
        let kind = control["mutation"]["kind"].as_str().expect("decoded mutation");
        require((kind == "create") == capture.pin_id.is_none(), "native prior capability")?;
        require(matches!(kind, "create" | "replace") || capture.source.is_none(), "source for retained control")?;
        let draft = facts.draft_copy(commit).map(|grant| {
            require(kind == "create" && capture.pin_id.is_none() && capture.source.is_some(), "draft creation grant")?;
            let (source, selected) = grant.source.read(&tx, principal, clock()?)?;
            check_draft_source(&tx, &grant, &source)?;
            Ok::<_, String>((grant, source, selected))
        }).transpose()?;
        let staged = if let Some((_, source, selected)) = &draft {
            open_project_staged_read_from(&tx, scope, commit, &live, None, Some((source.clone(), selected.clone())), clock)
        } else { open_project_staged_read(&tx, scope, commit, &live, capture.pin_id.as_deref(), clock) };
        let mut staged = match staged {
            Err(error) if kind == "delete" && error.starts_with("Invalid v3 project staged ") =>
                return Ok(CommitOutcome::Invalid { message: format!("Invalid deletion descriptor: {error}") }),
            other => other?,
        };
        let pin = staged.prior().cloned();
        let before = pin.as_ref().map(|pin| serde_json::from_str(&pin.head)).transpose().map_err(|_| invalid("prior head bytes"))?;
        if successor.is_some() && before.as_ref().is_some_and(|head: &Value| head["summary"]["archived"] == true) {
            return Err(invalid("successor publication route"));
        }
        let input = Input { scope, commit, kind, stamp, capture, seal: expected_seal, pin, before, draft };
        input.check(&tx, clock()?)?;
        let prepared = prepare(&tx, writer, principal, facts, &input, &mut staged, clock);
        let (mut plan, side_rows, effects) = match prepared {
            Ok(prepared) => prepared,
            Err(error) => return Ok(CommitOutcome::Invalid { message: error }),
        };
        let effects = match effects {
            Ok(effects) => effects,
            Err(SideRecheckError::Conflict(_)) => return conflict(&input),
            Err(error) => return Ok(CommitOutcome::Invalid { message: side_error(error) }),
        };
        let evidence = staged.finish()?;
        drop(tx);
        let secondary = plan.heads().secondary.as_ref().map(|head| {
            Scope::new(head["id"].as_str().ok_or_else(|| invalid("secondary project"))?, principal)
        }).transpose()?;
        let (measurements, ready) = plan.index_measurements(writer, &input, clock)?;
        let scopes = scopes::prepare_project_scopes(writer, scope, &evidence, plan.scopes(kind)?, clock)?;
        let result = scopes::prepare_result_scope(writer, scope, &evidence, clock)?;
        let side_builds = build_sides(writer, &input, &side_rows, clock)?;
        let catalog_pending = match &plan {
            Plan::Snapshot { proof, source, .. } if input.draft.is_none() => {
                Some((source, snapshot::index_catalog(writer, &input, proof, source, clock)?))
            }
            _ => None,
        };
        let pending = Publication {
            plan: &plan, evidence: &evidence, scopes, result, side_rows, side_builds, effects,
            secondary, stats: measurements, ready, catalog_pending: catalog_pending.as_ref(),
        };
        let outcome = publish(conn, principal, facts, &input, pending, clock, successor);
        if !matches!(&outcome, Ok(CommitOutcome::Committed { .. })) {
            if let Some((source, ingest)) = catalog_pending { snapshot::retire_catalog(writer, source, &ingest); }
        }
        outcome
    }

    fn check_draft_source(tx: &Transaction<'_>, grant: &DraftGrant, source: &Scope) -> Result<()> {
        let active = sides::active_workflow(tx, &grant.source.project_id)?;
        require(active == grant.active, "detached source workflow changed")?;
        let text = records::read_head(tx, source)?.ok_or_else(|| invalid("detached source unavailable"))?;
        let head: Value = serde_json::from_str(&text).map_err(|_| invalid("detached source head"))?;
        require(head["kind"] != "tombstone" && head["summary"]["archived"] != true, "detached source no longer writable")
    }

    type Prepared = (Plan, PreparedSides, std::result::Result<SideEffects, SideRecheckError>);

    fn prepare(tx: &Transaction<'_>, writer: &mut Connection, principal: &str, facts: &dyn NativeCommitFacts,
        input: &Input<'_>, staged: &mut crate::library::project_store::commit::delta::Staged<'_, '_>, clock: &Clock<'_>)
        -> Result<Prepared> {
        let commit = input.commit;
        let opening = input.before.as_ref().is_some_and(|head| head["summary"]["workflowMode"] != "strict_replication")
            && staged.intent().is_some_and(|intent| is_strict_workflow_opening(commit, intent));
        let opening_rows = if opening {
            let now = clock()?;
            Some(sides::prepare_with(tx, principal, commit, input.side_stage(now), |_| {
                staged.prepare_sides(MAX_SIDE_ENTITY_BYTES, None)?.bind_strict_opening_result(commit)
            })?)
        } else { None };
        let plan = if matches!(input.kind, "create" | "replace") {
            snapshot::prepare(tx, writer, input, staged, clock)?
        } else {
            transition::prepare(tx, writer, facts, input, staged, clock, opening_rows.as_ref().map(PreparedSides::proof))?
        };
        let now = clock()?;
        let references = plan.attachments().reference_manifests();
        let rows = match opening_rows {
            Some(rows) => {
                require(references.is_none(), "unexpected replication opening reference changes")?;
                rows
            }
            None => sides::prepare_with(tx, principal, commit, input.side_stage(now), |_| {
                staged.prepare_sides(MAX_SIDE_ENTITY_BYTES, references)
            })?,
        };
        let effects = sides::recheck(tx, principal, commit, input.side_stage(now), &rows, plan.side_plan(input));
        Ok((plan, rows, effects))
    }

    fn side_error(error: SideRecheckError) -> String { format!("Project record side transaction rejected: {error:?}") }

    fn conflict(input: &Input<'_>) -> Result<CommitOutcome> {
        let current = input.before.as_ref().map(head_token).transpose()?.unwrap_or(Value::Null);
        Ok(CommitOutcome::Conflict { current })
    }

    fn build_sides(conn: &mut Connection, input: &Input<'_>, prepared: &PreparedSides, clock: &Clock<'_>) -> Result<Vec<ScopeBuild>> {
        let lease = &input.capture.lease;
        let seal = &input.seal;
        prepared.proof().rows().iter().map(|row| {
            let mut build = records::begin_scope_build(conn, input.scope, lease, seal, ScopeSeed::Empty, clock()?)?;
            for chunk in row.record_refs().chunks(128) {
                let changes = chunk.iter().map(|value| address(value).map(MembershipChange::AddStaged)).collect::<Result<Vec<_>>>()?;
                records::edit_scope(conn, input.scope, lease, seal, &mut build, &changes, clock()?)?;
            }
            Ok(build)
        }).collect()
    }

    /// Free-space floor checked before publication; SQLITE_FULL still rolls back.
    const MIN_FREE_BYTES: i64 = 4 * 1024 * 1024;

    fn storage_refusal(error: &str) -> Option<CommitOutcome> {
        error.contains("database or disk is full").then(|| CommitOutcome::Invalid {
            message: "Project record storage admission rejected: SQLITE_FULL".into(),
        })
    }

    struct Publication<'a, 'ctx> {
        plan: &'a Plan,
        evidence: &'a ProjectStagedReadEvidence<'ctx>,
        scopes: scopes::PreparedProjectScopes<'a, 'ctx>,
        result: Option<scopes::PreparedLedgerResult<'a, 'ctx>>,
        side_rows: PreparedSides,
        side_builds: Vec<ScopeBuild>,
        effects: SideEffects,
        secondary: Option<Scope>,
        stats: RecordMeasurements,
        ready: Option<MeasurementBuild>,
        catalog_pending: Option<&'a (&'a CatalogSource, CatalogIngest)>,
    }

    fn publish(conn: &mut Connection, principal: &str, facts: &dyn NativeCommitFacts,
        input: &Input<'_>, pending: Publication<'_, '_>, clock: &Clock<'_>,
        successor: Option<&RefCell<Option<PinSnapshot>>>) -> Result<CommitOutcome> {
        let Publication { plan, evidence, scopes, result, side_rows, side_builds, effects,
            secondary, stats, ready, catalog_pending } = pending;
        let result = result.as_ref();
        let commit = input.commit;
        if let Some(path) = conn.path().map(std::path::PathBuf::from) {
            if available_bytes(&path).is_some_and(|free| free < MIN_FREE_BYTES) {
                return Ok(CommitOutcome::Invalid { message: "Project record storage admission rejected: LOCAL_SPACE".into() });
            }
        }
        let heads = plan.heads();
        let catalog = catalog::prepare_catalog_publication(commit, heads)?;
        let project_id = ids(commit).0;
        let applied = Applied { primary: &heads.primary, secondary: heads.secondary.as_ref(),
            workflow: effects.workflow.as_ref().map(|run| run.as_guard()), result: result.map(|result| result.reference()) };
        let refusal = RefCell::new(None);
        let published = (|| {
            let tx = immediate(conn)?;
            let published = session::publish(&tx, principal, commit, &applied, |tx| {
                let now = recheck_project_staged_read(evidence, tx, clock)?;
                input.check(tx, now)?;
                let live = facts.capture(tx, input.scope, commit)?;
                require(input.same_capture(&live), "live source and lease capture")?;
                if let Some((grant, source, _)) = &input.draft {
                    let live = facts.draft_copy(commit).ok_or_else(|| invalid("missing live draft grant"))?;
                    require(Arc::ptr_eq(grant, &live), "draft grant changed")?;
                    check_draft_source(tx, grant, source)?;
                }
                if let Some(result) = result { result.retain(tx, input.scope, commit, clock)?; }
                let active = sides::active_workflow(tx, project_id)?
                    .map(|run| ActiveWorkflow { run_id: run.run_id, run_version: run.run_version, archived: run.archived });
                if let Err(reason) = check_local(input.before.as_ref(), commit, &stats.with_space(0, 0, 0, None), active.as_ref()) {
                    let message = format!("Project record storage admission rejected: {reason:?}");
                    *refusal.borrow_mut() = Some(CommitOutcome::Invalid { message: message.clone() });
                    return Err(message);
                }
                let write = match (plan, catalog_pending, &input.draft) {
                    (Plan::Snapshot { .. }, Some((source, ingest)), None) => CatalogWrite::Snapshot { ingest, source, now: snapshot::wall_millis()? },
                    (Plan::Snapshot { .. }, None, Some((grant, scope, pin))) => CatalogWrite::DraftCopy {
                        target: (input.scope, &input.capture.lease, &input.seal), source: (scope, pin), grant, now,
                    },
                    (Plan::Transition { verified, .. }, _, None) => verified.append.as_ref()
                        .map_or(CatalogWrite::Inherit, |append| CatalogWrite::Append { path: &append.path, step: &append.step }),
                    _ => CatalogWrite::Inherit,
                };
                let applied = sides::publish(tx, principal, commit, input.side_stage(now), &side_rows, plan.side_plan(input), &side_builds)
                    .map_err(|error| {
                        if matches!(error, SideRecheckError::Conflict(_)) { *refusal.borrow_mut() = conflict(input).ok(); }
                        side_error(error)
                    })?;
                require(applied.workflow == effects.workflow && applied.replay_guard == effects.replay_guard, "live side effects")?;
                if input.mutation() == MutationKind::Delete {
                    crate::library::guidance::delete_project(tx, project_id)?;
                }
                catalog::publish_catalog(tx, &catalog, input.pin.as_ref().map(|pin| (input.scope, pin, now)), write)?;
                if let Some(build) = &ready {
                    let owner = if input.kind == "move" { MeasurementOwner::Pin(input.measure_pin()?) } else { input.measure_owner() };
                    measurements::activate(tx, owner, build, now)?;
                }
                scopes.publish(tx, secondary.as_ref(), clock)?;
                if let Some(receiving) = successor {
                    *receiving.borrow_mut() = Some(records::pin_successor(tx, input.scope, &commit.as_value()["next"], clock()?)?);
                }
                scopes.close_stage(tx, clock)?;
                Ok(())
            })?;
            if matches!(published, Published::Written { .. }) { facts.commit_publication(tx)?; }
            Ok::<_, String>(published)
        })();
        match published {
            Ok(Published::Written { receipt }) => {
                Ok(CommitOutcome::Committed { receipt })
            }
            Ok(Published::Terminal(decision)) => terminal(decision),
            Err(error) => match refusal.into_inner() {
                Some(refused) => Ok(refused),
                None => storage_refusal(&error).map_or(Err(error), Ok),
            },
        }
    }
}

mod snapshot {
    use std::time::{SystemTime, UNIX_EPOCH};

    use serde_json::json;
    use sha2::{Digest, Sha256};

    use super::*;
    use super::publication::{Input, Plan};
    use crate::library::project_store::canonical::project_refs_digest;
    use crate::library::project_store::sides::attachments::{prepare_project_record_attachments, BaseRecipeKey, RecipeBackend,
        RecipeBinding, RecipeProof, RecipeScope};
    use crate::library::project_store::frames::catalog::{CatalogIngest, CatalogRecipes, CatalogSource, CatalogSourceKind};
    use crate::library::project_store::commit::delta::{Staged};
    use crate::library::project_store::codec::domains::NativeAttachmentCodecs;
    use crate::library::project_store::indexes::{PrefixBackfill, MeasurementBuild};
    use crate::library::project_store::codec::path::{decode_project_path_node, ProjectPathRecord};
    use crate::library::project_store::commit::scopes as scopes;
    use crate::library::project_store::codec::snapshot::{verify_project_record_snapshot, SnapshotAttachmentInput, SnapshotBinding,
        SnapshotChecks, SnapshotDisplayTitle, SnapshotPrefix, SnapshotRecipes, SnapshotSourceAuthority,
        VerifiedProjectRecordSnapshot};
    use crate::library::project_store::commit::{ActiveWorkflow as EditWorkflow, EditObservation};

    pub(super) fn wall_millis() -> Result<i64> {
        let millis = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| invalid("native clock"))?.as_millis();
        i64::try_from(millis).map_err(|_| invalid("native clock"))
    }

    struct Recipes<'a, 'b> {
        binding: &'a SnapshotBinding<'b>,
        replay: &'a SnapshotRecipes,
        capture: Option<&'a SourceCapture>,
        inherited: Option<&'a mut dyn FnMut(&BaseRecipeKey) -> Result<Option<BaseRecipeKey>>>,
    }

    impl Recipes<'_, '_> {
        fn check(&self, scope: RecipeScope<'_>) -> Result<()> {
            require(matches!(scope, RecipeScope::Snapshot { project_id, op_id, snapshot } if
                project_id == self.binding.project_id && op_id == self.binding.op_id && snapshot == self.binding.snapshot),
                "snapshot recipe scope")
        }
    }

    impl RecipeBackend for Recipes<'_, '_> {
        fn first_marker(&mut self, scope: RecipeScope<'_>, marker: &str, through: u64) -> Result<Option<u64>> {
            self.check(scope)?;
            Ok(self.replay.full_position(marker).filter(|position| *position <= through))
        }

        fn flattened_recipe(&mut self, scope: RecipeScope<'_>, key: &BaseRecipeKey) -> Result<Option<BaseRecipeKey>> {
            self.check(scope)?;
            if let Some(read) = self.inherited.as_deref_mut() { return read(key); }
            Ok(self.capture.filter(|capture| capture.identity.kind.is_recipe_import())
                .and_then(|capture| capture.flattened.iter().find(|saved| *saved == key)).cloned())
        }
    }

    pub(super) fn prepare(tx: &Transaction<'_>, writer: &mut Connection,
        input: &Input<'_>, staged: &mut Staged<'_, '_>,
        clock: &Clock<'_>) -> Result<Plan> {
        let commit = input.commit;
        let (project_id, op_id) = ids(commit);
        let binding = SnapshotBinding { project_id, op_id, expected: input.pin.as_ref().map(|pin| pin.expected.clone()),
            snapshot: address(&commit.as_value()["mutation"]["snapshot"])? };
        let active = sides::active_workflow(tx, project_id)?
            .map(|run| EditWorkflow { run_id: run.run_id, run_version: run.run_version, archived: run.archived });
        let authority = EditObservation::from_control(commit, active)?.head_authority();
        let capture = input.capture.source.as_ref();
        require(capture.is_none_or(|capture| capture.source.expected == binding.expected && capture.source.snapshot == binding.snapshot
            && capture.identity.capture != [0; 32] && capture.identity.kind != CatalogSourceKind::Migration), "decoded snapshot source")?;
        let source = capture.map(|capture| SnapshotSourceAuthority { binding: binding.clone(), counters: capture.source.counters });
        if let Some(capture) = capture.filter(|capture| capture.identity.kind == CatalogSourceKind::PromotedFullImport) {
            require(capture.flattened.len() == 1, "promoted full base recipe count")?;
        }

        let mut scope = if let Some((grant, source, pin)) = &input.draft {
            scopes::begin_snapshot_scope_from(writer, input.scope, &input.capture.lease, &input.seal,
                None, Some((source, pin, grant.retained_prefix)), &binding, clock)?
        } else {
            scopes::begin_snapshot_scope(writer, input.scope, &input.capture.lease, &input.seal, input.pin.as_ref(), &binding, clock)?
        };
        let original = input.draft.as_ref().map(|(_, _, pin)| serde_json::from_str::<Value>(&pin.head)).transpose()
            .map_err(|_| invalid("draft recipe source head"))?;
        let operation = digest(commit)?;
        let proof = staged.verify(|reads| {
            let mut inventory = reads;
            let mut title = |_: &SnapshotBinding<'_>, _, _: &RecordRef, before: &str| Ok(Some(before.to_owned()));
            let mut prefix = |binding: &SnapshotBinding<'_>, edge: SnapshotPrefix<'_>| {
                scope.observe(writer, input.scope, binding, edge, clock)
            };
            let mut attachments = |request: SnapshotAttachmentInput<'_, '_>, readers: crate::library::project_store::sides::attachments::AttachmentReaders<'_, '_>| {
                let mut backend = input.draft.as_ref().zip(original.as_ref()).map(|((_, source, pin), head)| {
                    Ok::<_, String>((CatalogRecipes::pinned(tx, source, pin, clock()?)?, head))
                }).transpose()?;
                let mut read_inherited = |key: &BaseRecipeKey| backend.as_mut().ok_or_else(|| invalid("missing draft recipe pin"))
                    .and_then(|(backend, head)| backend.flattened_recipe(RecipeScope::Pinned { head }, key));
                let inherited = if input.draft.is_some() { Some(&mut read_inherited as &mut dyn FnMut(&BaseRecipeKey) -> Result<_>) } else { None };
                let mut recipes = Recipes { binding: request.binding, replay: request.recipes, capture, inherited };
                prepare_project_record_attachments(request.commit, request.before, request.evidence(), readers, &mut recipes,
                    &mut NativeAttachmentCodecs)
            };
            let display_title_before: Option<&mut SnapshotDisplayTitle<'_>> = if capture.is_some() { Some(&mut title) } else { None };
            verify_project_record_snapshot(commit, &authority, source.as_ref(), &mut inventory, &mut SnapshotChecks {
                display_title_before, attachments: &mut attachments,
                write_prefix: &mut prefix,
            })
        })?;
        let origin = capture.map(|capture| capture.identity.clone()).unwrap_or_else(|| CatalogSourceIdentity {
            kind: CatalogSourceKind::Snapshot,
            capture: Sha256::new().chain_update(b"VSNATIVE_EMPTY1").chain_update(operation)
                .chain_update(input.stamp.to_le_bytes()).finalize().into(),
            revision: input.stamp,
        });
        let source = CatalogSource::read(&binding, origin, &mut |value| input.read(tx, value, clock()?))?;
        Ok(Plan::Snapshot { proof, scope: Some(scope), source })
    }

    fn read_edge(tx: &Transaction<'_>, input: &Input<'_>, path: RecordRef, now: RecordTime) -> Result<ProjectPathRecord> {
        let wire = json!(path);
        decode_project_path_node(&wire, &input.read(tx, &wire, now)?)
    }

    fn tip_head(head: &Value, edge: &ProjectPathRecord) -> Result<Value> {
        let mut tip = head.clone();
        let node = edge.node();
        require(head["refs"]["tip"] == *edge.reference() && head["latestVersion"] == node.position
            && head["latestEditId"] == node.node_id, "snapshot redo tip")?;
        tip["cursor"] = head["latestVersion"].clone();
        tip["headEditId"] = head["latestEditId"].clone();
        tip["refs"]["cursorNode"] = head["refs"]["tip"].clone();
        tip["refs"]["current"] = node.root.clone();
        tip["root"] = node.root["hash"].clone();
        tip["refsDigest"] = json!(project_refs_digest(&tip["checkpoint"], &tip["refs"])?);
        Ok(tip)
    }

    pub(super) fn index_geometry(conn: &mut Connection, input: &Input<'_>, proof: &VerifiedProjectRecordSnapshot,
        clock: &Clock<'_>) -> Result<(RecordMeasurements, MeasurementBuild)> {
        let owner = input.measure_owner();
        let prior = input.measure_pin().ok();
        let head = &proof.heads.primary;
        let (build, mut prefix) = {
            let tx = immediate(conn)?;
            let now = clock()?;
            let build = measurements::begin_commit(&tx, owner, now)?;
            let prefix = match input.draft.as_ref().and_then(|(grant, _, _)| grant.retained_prefix.1) {
                Some(path) => PrefixBackfill::resume(&tx, &build, owner, prior, head, &read_edge(&tx, input, path, now)?, now)?,
                None => PrefixBackfill::start(&tx, &build, owner, prior, head, now)?,
            };
            tx.commit().map_err(db)?;
            (build, prefix)
        };
        let retained = input.draft.as_ref().map_or(Ok(0), |(grant, _, _)| usize::try_from(grant.retained_prefix.0)
            .map_err(|_| invalid("draft retained measurement ordinal")))?;
        for batch in proof.path.get(retained..).ok_or_else(|| invalid("draft retained measurements"))?.chunks(16) {
            let tx = immediate(conn)?;
            let now = clock()?;
            for &(path, charge) in batch {
                let edge = read_edge(&tx, input, path, now)?;
                prefix = measurements::backfill_prefix(&tx, &prefix, &edge, charge)?;
            }
            tx.commit().map_err(db)?;
        }
        if head["cursor"] != head["latestVersion"] {
            let tip = {
                let tx = conn.transaction().map_err(db)?;
                let edge = read_edge(&tx, input, address(&head["refs"]["tip"])?, clock()?)?;
                tip_head(head, &edge)?
            };
            measurements::stream_cursor(conn, &build, owner, prior, &tip, clock)?;
        }
        let cursor = measurements::stream_cursor(conn, &build, owner, prior, head, clock)?;
        let history_bytes = i64::try_from(proof.history_bytes).map_err(|_| invalid("history byte count"))?;
        Ok((RecordMeasurements { cursor, history_bytes }, build))
    }

    fn flattened<'a>(bindings: &'a [RecipeBinding], capture: &'a SourceCapture) -> impl Iterator<Item = &'a BaseRecipeKey> {
        let promoted = match (capture.identity.kind, capture.flattened.as_slice()) {
            (CatalogSourceKind::PromotedFullImport, [key]) => Some(key),
            _ => None,
        };
        bindings.iter().filter_map(move |binding| match &binding.proof {
            RecipeProof::InstallFlattened(key) => Some(key),
            // A retained occurrence can disappear on fork. Install the separate
            // capture proof only for the exact item validated in the attachment.
            RecipeProof::SnapshotMarker(_) => promoted.filter(|key| key.marker == binding.marker && key.recipe == binding.item),
            _ => None,
        })
    }

    pub(super) fn index_catalog(conn: &mut Connection, input: &Input<'_>, proof: &VerifiedProjectRecordSnapshot,
        source: &CatalogSource, clock: &Clock<'_>) -> Result<CatalogIngest> {
        let mut ingest = {
            let tx = immediate(conn)?;
            input.check(&tx, clock()?)?;
            let ingest = catalog::begin_catalog_ingest(&tx, source, input.capture.lease.expires_at, wall_millis()?)?;
            tx.commit().map_err(db)?;
            ingest
        };
        let indexed = (|| {
            let mut paths = proof.path().map(|(_, reference, _)| *reference).peekable();
            while paths.peek().is_some() {
                let batch: Vec<_> = paths.by_ref().take(64).collect();
                let tx = immediate(conn)?;
                let now = clock()?;
                input.check(&tx, now)?;
                let next = catalog::append_catalog_batch(&tx, &ingest, source, &batch,
                    &mut |value| input.read(&tx, value, now), wall_millis()?)?;
                tx.commit().map_err(db)?;
                ingest = next;
            }
            if let Some(capture) = &input.capture.source {
                for key in flattened(proof.attachments.recipe_bindings().unwrap_or_default(), capture) {
                    let tx = immediate(conn)?;
                    let now = clock()?;
                    input.check(&tx, now)?;
                    let next = catalog::ingest_flattened_recipes(&tx, &ingest, source, std::slice::from_ref(key),
                        &mut |_, key| Ok(capture.flattened.iter().find(|saved| *saved == key).cloned()),
                        &mut |value| input.read(&tx, value, now), wall_millis()?)?;
                    tx.commit().map_err(db)?;
                    ingest = next;
                }
            }
            let tx = immediate(conn)?;
            input.check(&tx, clock()?)?;
            let next = catalog::finish_catalog_ingest(&tx, &ingest, source, wall_millis()?)?;
            tx.commit().map_err(db)?;
            Ok(next)
        })();
        if indexed.is_err() { retire_catalog(conn, source, &ingest); }
        indexed
    }

    pub(super) fn retire_catalog(conn: &mut Connection, source: &CatalogSource, ingest: &CatalogIngest) {
        let mut abort = || {
            let tx = immediate(conn)?;
            catalog::abort_catalog_ingest(&tx, ingest, source, wall_millis()?)?;
            tx.commit().map_err(db)
        };
        // Expired builds are retired by bounded native maintenance.
        let _ = abort();
    }
}

mod transition {
    use super::*;
    use super::publication::{Input, Plan};
    use crate::library::project_store::commit::{ActiveWorkflow as EditWorkflow, EditObservation, EditRequest,
        NativeResizeCheck, NativeShrinkValidator, ProjectRecordEditBackend};
    use crate::library::project_store::sides::attachments::{prepare_project_record_attachments, AttachmentEvidence,
        AttachmentReaders, PreparedProjectRecordAttachments};
    use crate::library::project_store::frames::catalog::CatalogRecipes;
    use crate::library::project_store::commit::delta::{StageReads, Staged};
    use crate::library::project_store::codec::domains::NativeAttachmentCodecs;
    use crate::library::project_store::codec::heads::{derive_project_record_heads, matches_derived_project_record_head,
        ProjectHeadFacts, ProjectHeadRequest};
    use crate::library::project_store::indexes::{MeasurementOwner, MeasurementBuild};
    use crate::library::project_store::sides::slots::PreparedProjectRecordSides;
    use crate::library::project_store::commit::retained::{verify_project_record_transition, NativeProjectRecordTransitionParts,
        ProjectRecordTransitionBackend, TransitionAttachmentEvidence, TransitionAttachmentRequest, TransitionCursorCounts,
        };

    struct Backend<'a> {
        reads: &'a StageReads<'a>,
        shrink: Option<&'a dyn NativeShrinkValidator>,
        active: Option<EditWorkflow>,
        tx: &'a Transaction<'a>,
        input: &'a Input<'a>,
        clock: &'a Clock<'a>,
        attachments: Option<PreparedProjectRecordAttachments>,
        opening: Option<&'a PreparedProjectRecordSides>,
    }

    impl ProjectRecordEditBackend for Backend<'_> {
        fn workflow_opening(&self) -> Option<&PreparedProjectRecordSides> { self.opening }

        fn observe(&mut self, _: EditRequest<'_>) -> Result<EditObservation> {
            EditObservation::from_control(self.input.commit, self.active.clone())
        }

        fn read_staged(&mut self, _: EditRequest<'_>, reference: &RecordRef) -> Result<Vec<u8>> {
            self.reads.staged().read(reference)
        }

        fn read_prior(&mut self, _: EditRequest<'_>, reference: &RecordRef) -> Result<Vec<u8>> {
            self.reads.prior().read(reference)
        }

        fn verify_shrink(&mut self, request: EditRequest<'_>, target: [i64; 3]) -> Result<()> {
            let (project_id, op_id) = ids(request.commit);
            self.shrink.ok_or_else(|| invalid("missing shrink validator"))?.verify_shrink(self.tx, self.input.scope, NativeResizeCheck {
                project_id, op_id, prior: request.head, target, pin_id: self.input.measure_pin()?.pin_id, now: (self.clock)()?,
            })
        }
    }

    impl ProjectRecordTransitionBackend for Backend<'_> {
        fn open(&mut self, input: &Commit) -> Result<Value> {
            require(std::ptr::eq(self.input.commit, input), "transition operation")?;
            self.input.before.clone().ok_or_else(|| invalid("missing prior head"))
        }

        fn stage_member(&mut self, _: EditRequest<'_>, hash: &Hash) -> Result<Option<RecordRef>> { self.reads.stage_member(hash) }

        fn lookup_prior_workflow(&mut self, _: EditRequest<'_>, hash: &Hash) -> Result<(RecordRef, Vec<u8>)> {
            self.reads.prior().lookup_workflow(hash)
        }

        fn prior_counts(&mut self, request: EditRequest<'_>) -> Result<TransitionCursorCounts> {
            measurements::prior_counts(self.tx, self.input.measure_pin()?, request, (self.clock)()?)
        }

        fn has_node_id(&mut self, _: EditRequest<'_>, id: &str) -> Result<bool> { catalog::has_node_id(self.tx, id) }

        fn secondary_available(&mut self, _: EditRequest<'_>, id: &str) -> Result<bool> { catalog::secondary_available(self.tx, id) }

        fn verify_attachments(&mut self, request: TransitionAttachmentRequest<'_>) -> Result<TransitionAttachmentEvidence> {
            let proof = attachments(self.tx, self.input, self.reads, request.evidence, (self.clock)()?)?;
            let root = proof.after().map(|desc| desc.reference());
            self.attachments = Some(proof);
            Ok(TransitionAttachmentEvidence { root })
        }

    }

    fn attachments(tx: &Transaction<'_>, input: &Input<'_>, reads: &StageReads<'_>,
        evidence: AttachmentEvidence<'_>, now: RecordTime) -> Result<PreparedProjectRecordAttachments> {
        let pin = input.pin.as_ref().ok_or_else(|| invalid("attachment prior pin"))?;
        let mut recipes = CatalogRecipes::pinned(tx, input.scope, pin, now)?;
        prepare_project_record_attachments(input.commit, input.before.as_ref(), evidence, AttachmentReaders {
            staged: &mut |value| reads.staged().read_wire(value), prior: &mut |value| reads.prior().read_wire(value),
            reachable: &mut |value| reads.reachable().read_wire(value),
        }, &mut recipes, &mut NativeAttachmentCodecs)
    }

    fn index_move(writer: &mut Connection, tx: &Transaction<'_>, input: &Input<'_>,
        heads: &DerivedProjectRecordHeads, clock: &Clock<'_>)
        -> Result<(MeasurementBuild, RecordMeasurements)> {
        let before = input.before.as_ref().ok_or_else(|| invalid("navigation prior"))?;
        let pin = input.pin.as_ref().ok_or_else(|| invalid("navigation pin"))?;
        let point = &heads.primary;
        let selected = input.measure_pin()?;
        let owner = MeasurementOwner::Pin(selected);
        let tip = before["refs"].get("tip").filter(|v| !v.is_null()).map(address).transpose()?;
        let prefix = records::pinned_prefix(tx, input.scope, pin, before["latestVersion"].as_u64()
            .ok_or_else(|| invalid("navigation tip"))?, tip, clock()?)?;
        let build = {
            let tx = immediate(writer)?;
            let build = measurements::begin_commit(&tx, owner, clock()?)?;
            tx.commit().map_err(db)?;
            build
        };
        let cursor = measurements::stream_cursor(writer, &build, owner, None, point, clock)?;
        let history_bytes = i64::try_from(prefix.point.history_bytes).map_err(|_| invalid("history bytes"))?;
        Ok((build, RecordMeasurements { cursor, history_bytes }))
    }

    pub(super) fn prepare(tx: &Transaction<'_>, writer: &mut Connection,
        facts: &dyn NativeCommitFacts, input: &Input<'_>, staged: &mut Staged<'_, '_>,
        clock: &Clock<'_>, opening: Option<&PreparedProjectRecordSides>) -> Result<Plan> {
        let commit = input.commit;
        let before = input.before.as_ref().ok_or_else(|| invalid("prior head"))?;
        let selected = input.measure_pin()?;
        let now = clock()?;
        if matches!(input.kind, "delete" | "none") {
            let active = sides::active_workflow(tx, ids(commit).0)?
                .map(|run| EditWorkflow { run_id: run.run_id, run_version: run.run_version, archived: run.archived });
            let authority = EditObservation::from_control(commit, active)?.head_authority();
            let (heads, attachment) = staged.verify(|reads| {
                let deletion = if input.kind == "delete" {
                    Some(crate::library::project_store::canonical::parse_canonical_json(&reads.staged()
                        .read_wire(&commit.as_value()["mutation"]["tombstone"])?)?)
                } else { None };
                let head_facts = deletion.as_ref().map_or(ProjectHeadFacts::None, |deletion| ProjectHeadFacts::Delete { deletion });
                let heads = derive_project_record_heads(&ProjectHeadRequest::from_commit(commit), Some(before), &authority, head_facts)?;
                require(matches_derived_project_record_head(&heads, commit)?, "head-only derivation")?;
                Ok((heads, attachments(tx, input, reads, AttachmentEvidence::Inherit, now)?))
            })?;
            let measured = measurements::measure_transition(tx, selected, input.measure_stage(),
                EditRequest { commit, head: before }, &heads, None, now)?;
            return Ok(Plan::HeadOnly { heads, attachments: attachment, measurements: measured.measurements });
        }
        let (verified, attachments) = staged.verify(|reads| {
            let active = sides::active_workflow(tx, ids(commit).0)?
                .map(|run| EditWorkflow { run_id: run.run_id, run_version: run.run_version, archived: run.archived });
            let mut backend = Backend { reads, tx, input, clock, active, shrink: facts.shrink(), attachments: None, opening };
            let verified = verify_project_record_transition(commit, &mut backend, &NativeProjectRecordTransitionParts)
                .map_err(|error| format!("Project record transition rejected: {error:?}"))?;
            let attachment = match backend.attachments {
                Some(attachment) => attachment,
                None => attachments(tx, input, reads, AttachmentEvidence::Inherit, now)?,
            };
            Ok((verified, attachment))
        })?;
        let stage = input.measure_stage();
        let measured = measurements::measure_transition(tx, selected, stage, EditRequest { commit, head: before },
            &verified.heads, verified.append.as_ref(), now);
        let (measurements, ready) = match measured {
            Ok(measured) if verified.append.is_some() => {
                let tx = immediate(writer)?;
                let build = measurements::begin_commit(&tx, MeasurementOwner::Stage(stage), clock()?)?;
                tx.commit().map_err(db)?;
                measurements::stage_append(writer, &build, stage, &measured, clock)?;
                (measured.measurements, Some(build))
            }
            Ok(measured) => (measured.measurements, None),
            Err(error) if input.kind == "move" && error == "Invalid project record measurement: missing point observation" => {
                let (build, measured) = index_move(writer, tx, input, &verified.heads, clock)?;
                (measured, Some(build))
            }
            Err(error) => return Err(error),
        };
        Ok(Plan::Transition { verified, attachments, measurements, ready })
    }
}

pub(in crate::library) mod delta {
    //! Authenticated staged inputs for the isolated v3 native planner.

    use std::cell::RefCell;

    use rusqlite::Transaction;
    use serde::Deserialize;
    use serde_json::Value;

    use crate::library::project_store::canonical::{matches_project_delta, parse_canonical_json, Commit};
    use crate::library::project_store::frames::{Hash, RecordRef, SealRows};
    use crate::library::project_store::sides::slots::{
        prepare_project_record_sides, PreparedProjectRecordSides, VerifiedReferenceManifests,
    };
    use crate::library::project_store::frames::{
        check_seal, lookup_pin_workflow, Txn, pin_snapshot, read_pin_record,
        read_stage_record, visit_stage_metadata, Expected, PinSnapshot, RecordTime, Scope, Seal, Stage,
    };


    // decode_commit already enforces the same cap before exposing the result reference.
    const MAX_RESULT_BYTES: u32 = 16 * 1024;
    type Result<T> = std::result::Result<T, String>;
    type Clock<'a> = dyn Fn() -> Result<RecordTime> + 'a;

    fn invalid(field: &str) -> String {
        format!("Invalid v3 project staged {field}")
    }

    fn address(value: &Value) -> Result<RecordRef> {
        let reference = RecordRef::deserialize(value).map_err(|_| invalid("record reference"))?;
        reference.validate()?;
        Ok(reference)
    }

    fn stage_slot(inventory: &[RecordRef], hash: &Hash) -> Option<usize> {
        inventory.binary_search_by_key(hash, |reference| reference.hash).ok()
    }

    fn require_stage(inventory: &[RecordRef], reference: &RecordRef) -> Result<()> {
        if stage_slot(inventory, &reference.hash).is_some_and(|slot| inventory[slot] == *reference) {
            Ok(())
        } else {
            Err(invalid("record membership"))
        }
    }

    fn collect_inventory(
        tx: &Transaction<'_>, scope: &Scope, lease: &Stage, seal: &Seal, now: RecordTime,
    ) -> Result<Vec<RecordRef>> {
        let mut rows = SealRows::new(seal.delta);
        let mut inventory = Vec::new();
        let mut count = 0u64;
        let mut bytes = 0u64;
        visit_stage_metadata(tx, scope, lease, now, |reference| {
            count = count.checked_add(1).ok_or_else(|| invalid("inventory count"))?;
            bytes = bytes.checked_add(u64::from(reference.raw_bytes)).ok_or_else(|| invalid("inventory bytes"))?;
            if count > seal.count || bytes > seal.bytes {
                return Err(invalid("inventory totals"));
            }
            rows.add(reference)?;
            inventory.try_reserve(1).map_err(|_| invalid("inventory allocation"))?;
            inventory.push(reference);
            Ok(())
        })?;
        if rows.finish()? != (seal.root, seal.count, seal.bytes) {
            return Err(invalid("inventory seal"));
        }
        Ok(inventory)
    }

    struct ReadSources<'tx, 'ctx> {
        tx: &'tx Transaction<'tx>,
        scope: &'ctx Scope,
        lease: Stage,
        seal: Seal,
        prior: Option<PinSnapshot>,
        detached: Option<(Scope, PinSnapshot)>,
        inventory: Vec<RecordRef>,
        clock: &'tx Clock<'tx>,
    }

    impl ReadSources<'_, '_> {
        fn check_live(&self) -> Result<()> {
            check_seal(self.tx, self.scope, &self.lease, &self.seal, (self.clock)()?)
        }

        fn source(&self) -> Option<(&Scope, &PinSnapshot)> {
            self.detached.as_ref().map(|(scope, pin)| (scope, pin))
                .or_else(|| self.prior.as_ref().map(|pin| (self.scope, pin)))
        }
    }

    struct Progress {
        consumed: Vec<bool>,
        remaining: usize,
        claims: Vec<RecordRef>,
        move_path: Option<RecordRef>,
    }

    impl Progress {
        fn approve(&mut self, reference: &RecordRef, stage_slot: Option<usize>) {
            if let Some(slot) = stage_slot {
                if !self.consumed[slot] {
                    self.consumed[slot] = true;
                    self.remaining -= 1;
                }
            } else if self.move_path.as_ref() == Some(reference) {
                self.move_path = None;
            }
            self.claims.retain(|claim| claim != reference);
        }
    }

    /// One inventory and one set of consumed edges per sealed stage.
    pub(super) struct StageReads<'a> {
        source: &'a ReadSources<'a, 'a>,
        progress: &'a RefCell<Progress>,
    }

    #[derive(Clone, Copy)]
    enum ReadScope { Stage, Prior, Reachable }

    impl StageReads<'_> {
        pub(super) fn staged(&self) -> Reader<'_> { Reader { reads: self, scope: ReadScope::Stage } }
        pub(super) fn prior(&self) -> Reader<'_> { Reader { reads: self, scope: ReadScope::Prior } }
        pub(super) fn reachable(&self) -> Reader<'_> { Reader { reads: self, scope: ReadScope::Reachable } }

        pub(super) fn stage_member(&self, hash: &Hash) -> Result<Option<RecordRef>> {
            let inventory = &self.source.inventory;
            Ok(stage_slot(inventory, hash).map(|slot| inventory[slot]))
        }
    }

    pub(super) struct Reader<'a> {
        reads: &'a StageReads<'a>,
        scope: ReadScope,
    }

    impl Reader<'_> {
        pub(super) fn read(&self, reference: &RecordRef) -> Result<Vec<u8>> {
            let source = self.reads.source;
            let slot = match self.scope {
                ReadScope::Prior => None,
                _ => stage_slot(&source.inventory, &reference.hash),
            };
            let now = (source.clock)()?;
            let raw = match self.scope {
                ReadScope::Stage => read_stage_record(source.tx, source.scope, &source.lease, reference, now)?,
                ReadScope::Prior => {
                    let (scope, pin) = source.source().ok_or_else(|| invalid("missing prior pin"))?;
                    read_pin_record(source.tx, scope, &pin.pin_id, reference, now)?
                }
                ReadScope::Reachable => Txn::sealed(source.tx, source.scope, &source.lease, &source.seal, source.source(), now)?
                    .get(*reference)?,
            };
            self.reads.progress.borrow_mut().approve(reference, slot);
            Ok(raw)
        }

        pub(super) fn read_wire(&self, value: &Value) -> Result<Vec<u8>> { self.read(&address(value)?) }

        pub(super) fn lookup_workflow(&self, hash: &Hash) -> Result<(RecordRef, Vec<u8>)> {
            let source = self.reads.source;
            let (scope, pin) = source.source().ok_or_else(|| invalid("missing workflow pin"))?;
            let (reference, raw) = lookup_pin_workflow(source.tx, scope, &pin.pin_id, hash, (source.clock)()?)?;
            self.reads.progress.borrow_mut().approve(&reference, None);
            Ok((reference, raw))
        }
    }

    pub(in crate::library) struct Staged<'tx, 'ctx> {
        sources: ReadSources<'tx, 'ctx>,
        commit: &'ctx Commit,
        intent: Option<Value>,
        progress: RefCell<Progress>,
        sides_prepared: bool,
    }

    /// The control has passed canonical transport and digest checks in decode_commit.
    /// The scope, recovered lease, optional prior pin ID and clock come from the native authority path.
    pub(in crate::library) fn open_project_staged_read<'tx, 'ctx>(
        tx: &'tx Transaction<'tx>, scope: &'ctx Scope, commit: &'ctx Commit, lease: &Stage,
        prior_pin_id: Option<&str>, clock: &'tx Clock<'tx>,
    ) -> Result<Staged<'tx, 'ctx>> {
        open_project_staged_read_from(tx, scope, commit, lease, prior_pin_id, None, clock)
    }

    pub(in crate::library) fn open_project_staged_read_from<'tx, 'ctx>(
        tx: &'tx Transaction<'tx>, scope: &'ctx Scope, commit: &'ctx Commit, lease: &Stage,
        prior_pin_id: Option<&str>, detached: Option<(Scope, PinSnapshot)>, clock: &'tx Clock<'tx>,
    ) -> Result<Staged<'tx, 'ctx>> {
        let control = commit.as_value();
        let seal = Seal::deserialize(&control["seal"]).map_err(|_| invalid("seal"))?;
        if lease.stage_id != seal.stage_id || control["projectId"].as_str() != Some(lease.project_id.as_str())
            || control["opId"].as_str() != Some(lease.op_id.as_str())
        {
            return Err(invalid("lease binding"));
        }
        let now = clock()?;
        check_seal(tx, scope, lease, &seal, now)?;
        let prior = prior_pin_id.map(|id| pin_snapshot(tx, scope, id, now)).transpose()?;
        if let Some(pin) = &prior {
            let expected = Expected::deserialize(&control["expected"]).map_err(|_| invalid("prior pin binding"))?;
            if pin.expected != expected {
                return Err(invalid("prior pin binding"));
            }
        }
        let inventory = collect_inventory(tx, scope, lease, &seal, now)?;
        let mutation = &control["mutation"];
        if detached.is_some() && (prior.is_some() || mutation["kind"] != "create" || !control["expected"].is_null()) {
            return Err(invalid("detached source route"));
        }
        let move_path = if mutation["kind"] == "move" && !mutation["path"].is_null() {
            if prior.is_none() {
                return Err(invalid("prior pin for move path"));
            }
            Some(address(&mutation["path"])?)
        } else {
            None
        };
        if mutation["kind"] == "append" {
            require_stage(&inventory, &address(&mutation["step"])?)?;
            require_stage(&inventory, &address(&mutation["path"])?)?;
        }
        for root in side_roots(commit) {
            require_stage(&inventory, &address(root)?)?;
        }
        let delta_slot = stage_slot(&inventory, &seal.delta).ok_or_else(|| invalid("delta membership"))?;
        let delta = inventory[delta_slot];
        let remaining = inventory.len();
        let mut consumed = Vec::new();
        consumed.try_reserve_exact(remaining).map_err(|_| invalid("inventory allocation"))?;
        consumed.resize(remaining, false);
        let mut session = Staged {
            sources: ReadSources { tx, scope, lease: lease.clone(), seal, prior, detached, inventory, clock },
            commit,
            intent: None,
            progress: RefCell::new(Progress { consumed, remaining, claims: Vec::new(), move_path }),
            sides_prepared: false,
        };
        session.verify_direct(delta)?;
        Ok(session)
    }

    fn side_roots(commit: &Commit) -> &[Value] {
        commit.as_value()["sideRefs"].as_array().expect("checked side roots")
    }

    impl<'tx, 'ctx> Staged<'tx, 'ctx> {
        pub(in crate::library) fn intent(&self) -> Option<&Value> { self.intent.as_ref() }
        pub(in crate::library) fn prior(&self) -> Option<&PinSnapshot> { self.sources.prior.as_ref() }

        pub(super) fn verify<T>(&mut self, action: impl FnOnce(&StageReads<'_>) -> Result<T>) -> Result<T> {
            self.sources.check_live()?;
            action(&StageReads { source: &self.sources, progress: &self.progress })
        }

        fn verify_direct(&mut self, delta: RecordRef) -> Result<()> {
            let commit = self.commit;
            let intent = self.verify(|reads| {
                let stage = reads.staged();
                if !matches_project_delta(commit, &stage.read(&delta)?)? {
                    return Err(invalid("delta binding"));
                }
                let intent = roles::read_intent(commit, &|value| stage.read_wire(value))?;
                if let Some(result) = commit.as_value().get("result") {
                    let reference = address(result)?;
                    if reference.raw_bytes > MAX_RESULT_BYTES {
                        return Err(invalid("result byte limit"));
                    }
                    parse_canonical_json(&stage.read(&reference)?)?;
                }
                Ok(intent)
            })?;
            self.progress.get_mut().claims = roles::claims(intent.as_ref())?;
            let snapshot = intent.as_ref().filter(|value| value["kind"] == "snapshot");
            snapshot.map(|value| self.verify(|reads| {
                let raw = reads.reachable().read_wire(&value["baseMetadata"])?;
                roles::base_metadata(&raw, &value["summary"]["size"])
            })).transpose()?;
            self.intent = intent;
            Ok(())
        }

        /// Run the native side preparer with this exact control and stage-only readers.
        /// Its rows bind the ordered roots and their verified descendants to this session.
        pub(in crate::library) fn prepare_sides(
            &mut self, max_entity_bytes: u64, references: Option<VerifiedReferenceManifests<'_>>,
        ) -> Result<PreparedProjectRecordSides> {
            let commit = self.commit;
            let prepared = self.verify(|reads| {
                let stage = reads.staged();
                let prepared = prepare_project_record_sides(commit, &mut |value| stage.read_wire(value), max_entity_bytes, references)?;
                let roots = side_roots(commit);
                if prepared.rows().len() != roots.len() {
                    return Err(invalid("ordered side closure"));
                }
                for (row, root) in prepared.rows().iter().zip(roots) {
                    if row.record_refs().first() != Some(root) {
                        return Err(invalid("ordered side root"));
                    }
                }
                Ok(prepared)
            })?;
            self.sides_prepared = true;
            Ok(prepared)
        }

        pub(in crate::library) fn finish(self) -> Result<ProjectStagedReadEvidence<'ctx>> {
            self.sources.check_live()?;
            let progress = self.progress.into_inner();
            if progress.move_path.is_some() {
                return Err(invalid("unread pinned move path"));
            }
            if !self.sides_prepared && !side_roots(self.commit).is_empty() {
                return Err(invalid("ordered side closure"));
            }
            if progress.remaining != 0 {
                return Err(invalid("unconsumed inventory"));
            }
            if !progress.claims.is_empty() {
                return Err(invalid("unread mutation claim records"));
            }
            Ok(ProjectStagedReadEvidence {
                commit: self.commit,
                scope: self.sources.scope,
                lease: self.sources.lease,
                seal: self.sources.seal,
                prior: self.sources.prior,
                detached: self.sources.detached,
            })
        }
    }

    /// Bind the completed closure to its stage and optional pin at publication.
    pub(in crate::library) struct ProjectStagedReadEvidence<'ctx> {
        commit: &'ctx Commit,
        scope: &'ctx Scope,
        lease: Stage,
        seal: Seal,
        prior: Option<PinSnapshot>,
        detached: Option<(Scope, PinSnapshot)>,
    }

    impl ProjectStagedReadEvidence<'_> {
        pub(in crate::library) fn commit(&self) -> &Commit { self.commit }
        pub(in crate::library) fn lease(&self) -> &Stage { &self.lease }
        pub(in crate::library) fn seal(&self) -> &Seal { &self.seal }
        pub(in crate::library) fn prior(&self) -> Option<&PinSnapshot> { self.prior.as_ref() }
        pub(in crate::library) fn detached(&self) -> Option<(&Scope, &PinSnapshot)> { self.detached.as_ref().map(|(scope, pin)| (scope, pin)) }
    }

    /// Use a fresh native clock inside the publication transaction, immediately before writes.
    /// The planner must also CAS the head and revalidate live authority, sides and receipt state there.
    pub(in crate::library) fn recheck_project_staged_read(
        evidence: &ProjectStagedReadEvidence<'_>, tx: &Transaction<'_>, clock: impl FnOnce() -> Result<RecordTime>,
    ) -> Result<RecordTime> {
        let now = clock()?;
        check_seal(tx, evidence.scope, &evidence.lease, &evidence.seal, now)?;
        if let Some(prior) = &evidence.prior {
            if pin_snapshot(tx, evidence.scope, &prior.pin_id, now)? != *prior {
                return Err(invalid("prior pin changed during preflight"));
            }
        } else if !evidence.commit.as_value()["expected"].is_null() {
            return Err(invalid("missing prior pin for publication"));
        }
        if let Some((scope, pin)) = &evidence.detached {
            if pin_snapshot(tx, scope, &pin.pin_id, now)? != *pin { return Err(invalid("detached pin changed during preflight")); }
        }
        Ok(now)
    }

    mod roles {
        //! Structural checks for the four canonical local type-10 delta roles.

        use serde_json::Value;

        use crate::library::project_store::canonical::{parse_canonical_json, validate_expected, Commit};
        use crate::library::MAX_GENERATION;
        use super::{address, invalid, RecordRef, Result};

        const AXES: [&str; 3] = ["width", "height", "length"];
        const SUMMARY_OPTIONS: &[&str] = &["expandable", "sourceFormat", "origin", "archived", "workflowMode"];
        const SUMMARY_PATCH: &[&str] = &["title", "expandable", "sourceFormat", "origin", "archived", "workflowMode"];
        const SNAPSHOT_REFS: &[&str] = &["base", "tip", "cursorNode", "checkpoint", "baseMetadata", "attachments"];

        fn fields(value: &Value, required: &[&str], optional: &[&str]) -> bool {
            value.as_object().is_some_and(|object| {
                required.iter().all(|key| object.contains_key(*key))
                    && object.keys().all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
            })
        }

        fn check(valid: bool, field: &str) -> Result<()> {
            valid.then_some(()).ok_or_else(|| invalid(field))
        }

        fn counter(value: &Value) -> Option<u64> {
            value.as_u64().filter(|&value| value <= MAX_GENERATION)
        }

        fn identity(value: &Value) -> bool {
            value.as_str().is_some_and(|id| !id.is_empty() && id.len() <= 512
                && !id.chars().any(|ch| matches!(ch, '\0'..='\u{1f}' | '\u{7f}'..='\u{9f}')))
        }

        // JSON strings are already valid Unicode. Use the exact ECMAScript trim character set.
        fn js_whitespace(ch: char) -> bool {
            matches!(ch, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
                | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
        }

        fn manifest_text(text: &str, units: usize) -> bool {
            text.encode_utf16().count() <= units && !text.contains('\0') && !text.trim_matches(js_whitespace).is_empty()
        }

        fn title(value: &Value) -> bool {
            value.as_str().is_some_and(|text| manifest_text(text, 1024))
        }

        fn history_id(value: &Value) -> bool {
            let Some(id) = value.as_str() else { return false };
            if manifest_text(id, 512) {
                return true;
            }
            id.rsplit_once(':').is_some_and(|(prefix, suffix)| {
                manifest_text(prefix, 512) && suffix.parse::<u64>().is_ok_and(|counter| {
                    counter <= MAX_GENERATION && suffix == counter.to_string()
                })
            })
        }

        fn typed_ref(value: &Value, kind: u16, nullable: bool) -> Result<Option<RecordRef>> {
            if nullable && value.is_null() {
                return Ok(None);
            }
            let reference = address(value)?;
            check(reference.record_type == kind && reference.raw_bytes > 0, "role reference type or length")?;
            Ok(Some(reference))
        }

        fn size(value: &Value) -> Result<[i64; 3]> {
            check(fields(value, &AXES, &[]), "size fields")?;
            let dimension = |axis: &str| value[axis].as_i64()
                .filter(|&value| (1..=MAX_GENERATION as i64).contains(&value))
                .ok_or_else(|| invalid("size dimension"));
            Ok([dimension(AXES[0])?, dimension(AXES[1])?, dimension(AXES[2])?])
        }

        fn origin(value: &Value, dimensions: [i64; 3]) -> Result<()> {
            let coordinates = value.as_array().filter(|axes| axes.len() == 3)
                .ok_or_else(|| invalid("geometric origin"))?;
            let bound = MAX_GENERATION as i64;
            for (value, dimension) in coordinates.iter().zip(dimensions) {
                let first = value.as_i64().filter(|first| (-bound..=bound).contains(first))
                    .ok_or_else(|| invalid("geometric origin"))?;
                check(first + (dimension - 1) <= bound, "geometric extent")?;
            }
            Ok(())
        }

        fn summary_options(value: &Value) -> Result<()> {
            check(
                value.get("expandable").is_none_or(Value::is_boolean)
                    && value.get("archived").is_none_or(Value::is_boolean)
                    && value.get("sourceFormat").is_none_or(|format| {
                        matches!(format.as_str(), Some("schem" | "litematic" | "nbt" | "schematic"))
                    })
                    && value.get("workflowMode").is_none_or(|mode| {
                        matches!(mode.as_str(), Some("free" | "strict_replication"))
                    })
                    && value.get("origin").is_none_or(|origin| {
                        fields(origin, &["projectId", "revision"], &[]) && identity(&origin["projectId"])
                            && counter(&origin["revision"]).is_some()
                    }),
                "summary options",
            )
        }

        fn role(value: &Value, kind: &str, required: &[&str], optional: &[&str]) -> Result<()> {
            check(fields(value, required, optional) && value["formatVersion"].as_u64() == Some(3)
                && value["kind"].as_str() == Some(kind), kind)
        }

        pub(super) fn base_metadata(raw: &[u8], snapshot_size: &Value) -> Result<Value> {
            let value = parse_canonical_json(raw)?;
            role(&value, "baseMetadata", &["formatVersion", "kind", "title", "origin", "parts", "workflow"], &[])?;
            check(title(&value["title"]), "base title")?;
            origin(&value["origin"], size(snapshot_size)?)?;
            typed_ref(&value["parts"], 10, true)?;
            typed_ref(&value["workflow"], 10, true)?;
            Ok(value)
        }

        fn snapshot(value: &Value) -> Result<()> {
            role(value, "snapshot", &[
                "formatVersion", "kind", "baseId", "lineage", "summary", "cursor", "latestVersion", "revision",
                "blockRevision", "base", "tip", "cursorNode", "checkpoint", "baseMetadata", "attachments",
            ], &[])?;
            check(history_id(&value["baseId"]) && identity(&value["lineage"]), "snapshot identity")?;
            let summary = &value["summary"];
            check(fields(summary, &["title", "size", "updated"], SUMMARY_OPTIONS)
                && title(&summary["title"]) && counter(&summary["updated"]).is_some(), "snapshot summary")?;
            size(&summary["size"])?;
            summary_options(summary)?;
            let (Some(cursor), Some(latest), Some(revision), Some(block_revision)) = (
                counter(&value["cursor"]), counter(&value["latestVersion"]),
                counter(&value["revision"]), counter(&value["blockRevision"]),
            ) else { return Err(invalid("snapshot counters")); };
            check(cursor <= latest && latest + u64::from(cursor != latest) <= revision
                && block_revision <= revision, "snapshot counters")?;
            let tip = typed_ref(&value["tip"], 10, true)?;
            let selected = typed_ref(&value["cursorNode"], 10, true)?;
            let same_hash = tip.map(|reference| reference.hash) == selected.map(|reference| reference.hash);
            check((latest == 0) == tip.is_none() && (cursor == 0) == selected.is_none()
                && (cursor == latest) == same_hash && (!same_hash || tip == selected), "snapshot cursor references")?;
            typed_ref(&value["base"], 2, false)?;
            typed_ref(&value["checkpoint"], 7, true)?;
            typed_ref(&value["baseMetadata"], 10, false)?;
            typed_ref(&value["attachments"], 10, true)?;
            Ok(())
        }

        fn size_intent(value: &Value) -> Result<()> {
            if value["kind"] == "keep" {
                return check(fields(value, &["kind"], &[]), "keep size intent");
            }
            check(fields(value, &["kind", "before", "after"], &[])
                && matches!(value["kind"].as_str(), Some("grow" | "resize")), "size intent")?;
            let before = size(&value["before"])?;
            let after = size(&value["after"])?;
            if value["kind"] == "grow" {
                check(before != after && before.iter().zip(after).all(|(&old, new)| new >= old), "growth dimensions")?;
            }
            Ok(())
        }

        fn edit(value: &Value) -> Result<()> {
            role(value, "editIntent", &["formatVersion", "kind", "updated", "size", "permissions"], &["summary", "attachments"])?;
            check(counter(&value["updated"]).is_some(), "edit updated time")?;
            if let Some(patch) = value.get("summary") {
                check(fields(patch, &[], SUMMARY_PATCH) && patch.get("title").is_none_or(title), "edit summary")?;
                summary_options(patch)?;
            }
            typed_ref(&value["attachments"], 10, true)?;
            size_intent(&value["size"])?;
            let permissions = &value["permissions"];
            if !permissions.is_null() {
                check(fields(permissions, &["selectionRevision", "writeDomainRevision", "scope"], &[])
                    && counter(&permissions["selectionRevision"]).is_some()
                    && counter(&permissions["writeDomainRevision"]).is_some(), "edit permissions")?;
                typed_ref(&permissions["scope"], 10, false)?;
            }
            Ok(())
        }

        fn deletion(value: &Value, commit: &Commit) -> Result<()> {
            role(value, "delete", &["formatVersion", "kind", "projectId", "opId", "before"], &[])?;
            let before = &value["before"];
            validate_expected(before)?;
            check(before["headEditId"] != before["baseId"] && before["latestEditId"] != before["baseId"], "deletion expected token")?;
            let control = commit.as_value();
            check(value["projectId"] == control["projectId"] && value["opId"] == control["opId"]
                && *before == control["expected"], "deletion binding")
        }

        pub(super) fn read_intent(
            commit: &Commit, read: &impl Fn(&Value) -> Result<Vec<u8>>,
        ) -> Result<Option<Value>> {
            let mutation = &commit.as_value()["mutation"];
            let key = match mutation["kind"].as_str() {
                Some("create" | "replace") => "snapshot",
                Some("append" | "update") => "intent",
                Some("delete") => "tombstone",
                Some("move" | "copy" | "none") => return Ok(None),
                _ => return Err(invalid("mutation kind")),
            };
            let value = parse_canonical_json(&read(&mutation[key])?)?;
            match key {
                "snapshot" => snapshot(&value)?,
                "intent" => edit(&value)?,
                _ => deletion(&value, commit)?,
            }
            Ok(Some(value))
        }

        pub(super) fn claims(intent: Option<&Value>) -> Result<Vec<RecordRef>> {
            let mut claims: Vec<RecordRef> = Vec::new();
            let Some(value) = intent else { return Ok(claims); };
            let refs: Vec<&Value> = match value["kind"].as_str() {
                Some("snapshot") => SNAPSHOT_REFS.iter().map(|&field| &value[field]).collect(),
                Some("editIntent") => vec![&value["attachments"], &value["permissions"]["scope"]],
                _ => return Ok(claims),
            };
            for reference in refs.into_iter().filter(|value| !value.is_null()) {
                let reference = address(reference)?;
                if let Some(existing) = claims.iter().find(|existing| existing.hash == reference.hash) {
                    check(*existing == reference, "contradictory claim references")?;
                } else {
                    claims.push(reference);
                }
            }
            Ok(claims)
        }
    }

    use crate::library::project_store::codec::snapshot::{
        SnapshotBinding, SnapshotInventory, SnapshotMembership, SnapshotRecordUse,
    };

    impl SnapshotInventory for &StageReads<'_> {
        fn detached_source(&self) -> bool { self.source.detached.is_some() }

        fn check_sealed(&mut self, binding: &SnapshotBinding<'_>, seal: &Seal) -> Result<()> {
            let lease = &self.source.lease;
            if binding.project_id != lease.project_id || binding.op_id != lease.op_id || seal != &self.source.seal {
                return Err(invalid("snapshot lease or seal"));
            }
            require_stage(&self.source.inventory, &binding.snapshot)
        }

        fn prior_head(&mut self, binding: &SnapshotBinding<'_>) -> Result<Option<Value>> {
            match &self.source.prior {
                Some(pin) if binding.expected.as_ref() == Some(&pin.expected) =>
                    serde_json::from_str(&pin.head).map(Some).map_err(|_| invalid("snapshot prior head")),
                None if binding.expected.is_none() => Ok(None),
                _ => Err(invalid("snapshot prior pin")),
            }
        }

        fn stage_member(&mut self, hash: &Hash) -> Result<Option<RecordRef>> { StageReads::stage_member(self, hash) }
        fn read_stage(&mut self, reference: &RecordRef) -> Result<Vec<u8>> { self.staged().read(reference) }
        fn read_prior(&mut self, reference: &RecordRef) -> Result<Vec<u8>> { self.prior().read(reference) }
        fn lookup_prior_workflow(&mut self, hash: &Hash) -> Result<(RecordRef, Vec<u8>)> { self.prior().lookup_workflow(hash) }

        // Reader records consumption at the successful scoped fetch.
        fn observe(&mut self, _: &RecordRef, _: SnapshotMembership, _: SnapshotRecordUse) -> Result<()> { Ok(()) }
    }
}

pub(in crate::library) mod retained {
    //! Semantic preflight for retained native v3 mutations. All capabilities here
    //! are local to the backend and have no control-message representation.

    use std::cell::RefCell;

    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};

    use crate::library::project_store::canonical::{
        head_token, matches_project_delta, parse_canonical_json, Commit,
    };
    use crate::library::project_store::commit::{
        validate_commit, EditObservation,
        EditRequest, PlotSize, ProjectRecordEditBackend,
        VerifiedProjectRecordEdit,
    };
    use crate::library::project_store::sides::attachments::AttachmentEvidence;
    use crate::library::project_store::frames::{hash_hex, Hash, RecordRef};
    use crate::library::project_store::indexes::geometry::{ProjectRecordGeometry, ProjectRecordTouchedPage};
    use crate::library::project_store::codec::heads::{
        derive_project_record_heads, matches_derived_project_record_head, DerivedProjectRecordHeads,
        ProjectHeadAuthority, ProjectHeadBase, ProjectHeadEffectiveRefs, ProjectHeadFacts, ProjectHeadRequest,
        ProjectHeadWriteOrigin,
    };
    use crate::library::project_store::codec::history::{HistoryPart, HistoryStep};
    use crate::library::project_store::codec::metadata::{
        MetadataRecordRead, ProjectMetadataPoint, ProjectMetadataReplay, ProjectRecordMetadataReader,
    };
    use crate::library::project_store::frames::parts::{read_project_named_parts, write_project_named_parts};
    use crate::library::project_store::codec::path::{ProjectPathCheckpoint, ProjectPathRecord, ProjectPathStep};
    use crate::library::MAX_GENERATION;

    use retained::{prepare_append, prepare_navigation};

    type Result<T> = std::result::Result<T, String>;

    #[derive(Clone, Debug, PartialEq, Eq)]
    pub(in crate::library) struct TransitionPriorKey {
        pub(in crate::library) project_id: String,
        pub(in crate::library) expected: Value,
        pub(in crate::library) refs_digest: Hash,
    }

    impl TransitionPriorKey {
        pub(in crate::library) fn from_head(head: &Value) -> Result<Self> {
            let expected = head_token(head)?;
            Ok(Self {
                project_id: head["id"].as_str().ok_or_else(|| invalid("prior project ID"))?.to_owned(),
                expected,
                refs_digest: parse_hash(&head["refsDigest"])?,
            })
        }
    }

    pub(in crate::library) struct TransitionCursorCounts {
        pub(in crate::library) prior: TransitionPriorKey,
        pub(in crate::library) live_blocks: u64,
        pub(in crate::library) pages: u64,
    }

    pub(in crate::library) type InternNamedPartsRecord<'a> =
        dyn FnMut(u16, &[u8]) -> Result<RecordRef> + 'a;

    /// Adapter for the native named-parts codec. Encode in S1 external order,
    /// emitting every dependency and finally the root through the interner.
    pub(in crate::library) trait ProjectRecordTransitionParts {
        fn read(&self, root: &RecordRef, size: PlotSize, read: &mut MetadataRecordRead<'_>)
            -> Result<Vec<HistoryPart>>;

        fn encode(&self, point: &ProjectMetadataPoint, size: PlotSize,
            intern: &mut InternNamedPartsRecord<'_>) -> Result<RecordRef>;
    }

    /// The isolated native planner uses the same named-parts codec for pinned reads
    /// and canonical regeneration. The interner checks the raw bytes in scope.
    pub(in crate::library) struct NativeProjectRecordTransitionParts;

    impl ProjectRecordTransitionParts for NativeProjectRecordTransitionParts {
        fn read(&self, root: &RecordRef, size: PlotSize, read: &mut MetadataRecordRead<'_>) -> Result<Vec<HistoryPart>> {
            read_project_named_parts(root, size, read)
        }

        fn encode(&self, point: &ProjectMetadataPoint, size: PlotSize,
            intern: &mut InternNamedPartsRecord<'_>) -> Result<RecordRef> {
            let closure = write_project_named_parts(point.parts(), size, &mut |reference, raw| {
                let actual = intern(reference.record_type, raw)?;
                require(actual == *reference, "regenerated named-parts address")
            })?.ok_or_else(|| invalid("missing regenerated named-parts root"))?;
            Ok(closure.root)
        }
    }

    pub(in crate::library) struct TransitionAttachmentRequest<'a> {
        pub(in crate::library) edit: EditRequest<'a>,
        pub(in crate::library) intent: &'a Value,
        pub(in crate::library) prior: &'a ProjectMetadataPoint,
        pub(in crate::library) successor: Option<&'a ProjectMetadataPoint>,
        pub(in crate::library) step: Option<&'a HistoryStep>,
        /// The native attachment verifier consumes these proofs for this request.
        pub(in crate::library) evidence: AttachmentEvidence<'a>,
    }

    /// Implementations consume this proof only after checking attachment roles,
    /// their canonical closure and the before/after recipe, source and history bindings.
    pub(in crate::library) struct TransitionAttachmentEvidence {
        pub(in crate::library) root: Option<RecordRef>,
    }

    /// Backend for one fresh operation after guarded replay, with an admitted pin
    /// and sealed stage chosen under the native grant. Receipts, seal inventory
    /// accounting, side/result admission and publication stay with the planner.
    pub(in crate::library) trait ProjectRecordTransitionBackend: ProjectRecordEditBackend {
        /// Authenticate the pin, exact lease/seal, native grant and operation.
        /// Return the full admitted pin head, independent of the signed next.
        fn open(&mut self, commit: &Commit) -> Result<Value>;

        /// None means checked absence from the exact sealed inventory. Errors,
        /// contradictory references and corrupt stage hits must never fall back.
        fn stage_member(&mut self, request: EditRequest<'_>, hash: &Hash) -> Result<Option<RecordRef>>;
        fn lookup_prior_workflow(&mut self, request: EditRequest<'_>, hash: &Hash) -> Result<(RecordRef, Vec<u8>)>;

        fn prior_counts(&mut self, request: EditRequest<'_>) -> Result<TransitionCursorCounts>;
        fn has_node_id(&mut self, request: EditRequest<'_>, id: &str) -> Result<bool>;
        fn secondary_available(&mut self, request: EditRequest<'_>, id: &str) -> Result<bool>;

        fn verify_attachments(&mut self, request: TransitionAttachmentRequest<'_>) -> Result<TransitionAttachmentEvidence>;

    }

    #[derive(Debug)]
    pub(in crate::library) enum TransitionError {
        Invalid(String),
        SecondaryOccupied,
    }

    impl From<String> for TransitionError {
        fn from(error: String) -> Self { Self::Invalid(error) }
    }

    /// Verified input for indexing, retention and local measurements.
    pub(in crate::library) struct VerifiedTransitionAppend {
        pub(in crate::library) path: ProjectPathRecord,
        pub(in crate::library) step: HistoryStep,
        pub(in crate::library) checkpoint: Option<VerifiedTransitionCheckpoint>,
        pub(in crate::library) touched_pages: Vec<ProjectRecordTouchedPage>,
        pub(in crate::library) live_block_delta: i64,
        pub(in crate::library) page_delta: i64,
        pub(in crate::library) entity_bytes_delta: i64,
    }

    pub(in crate::library) struct VerifiedTransitionCheckpoint {
        pub(in crate::library) path: ProjectPathCheckpoint,
        pub(in crate::library) live_blocks: u64,
        pub(in crate::library) pages: u64,
    }

    pub(in crate::library) struct VerifiedProjectRecordTransition {
        pub(in crate::library) heads: DerivedProjectRecordHeads,
        pub(in crate::library) append: Option<VerifiedTransitionAppend>,
    }

    #[derive(Clone, Copy)]
    enum ReadScope { Prior, Stage, Reachable }

    struct Session<'a, 'b> {
        request: EditRequest<'a>,
        backend: RefCell<&'b mut dyn ProjectRecordTransitionBackend>,
    }

    fn invalid(field: &str) -> String { format!("Invalid project record transition: {field}") }

    fn require(ok: bool, field: &str) -> Result<()> {
        ok.then_some(()).ok_or_else(|| invalid(field))
    }

    fn parse_hash(value: &Value) -> Result<Hash> {
        hash_hex::deserialize(value).map_err(|_| invalid("hash"))
    }

    fn address(value: &Value) -> Result<RecordRef> {
        let reference: RecordRef = serde_json::from_value(value.clone()).map_err(|_| invalid("typed address"))?;
        reference.validate()?;
        Ok(reference)
    }

    fn raw_address(kind: u16, raw: &[u8]) -> Result<RecordRef> {
        let raw_bytes = u32::try_from(raw.len()).map_err(|_| invalid("raw record length"))?;
        let mut reference = RecordRef { record_type: kind, raw_bytes, hash: [0; 32] };
        reference.validate()?;
        let mut digest = Sha256::new();
        digest.update(b"VSREC1");
        digest.update(kind.to_le_bytes());
        digest.update(raw);
        reference.hash = digest.finalize().into();
        Ok(reference)
    }

    impl Session<'_, '_> {
        fn read(&self, scope: ReadScope, reference: &RecordRef) -> Result<Vec<u8>> {
            reference.validate()?;
            let mut backend = self.backend.borrow_mut();
            let request = self.request;
            let staged = match scope {
                ReadScope::Prior => false,
                ReadScope::Stage => {
                    require(backend.stage_member(request, &reference.hash)? == Some(*reference), "missing staged address")?;
                    true
                }
                ReadScope::Reachable => match backend.stage_member(request, &reference.hash)? {
                    Some(member) => {
                        require(member == *reference, "staged address mismatch")?;
                        true
                    }
                    None => false,
                },
            };
            let raw = if staged { backend.read_staged(request, reference)? } else { backend.read_prior(request, reference)? };
            require(raw.len() == reference.raw_bytes as usize && raw_address(reference.record_type, &raw)? == *reference,
                "scoped record bytes")?;
            Ok(raw)
        }

        fn wire(&self, scope: ReadScope, value: &Value) -> Result<Vec<u8>> {
            self.read(scope, &address(value)?)
        }

        fn workflow(&self, scope: ReadScope, hash: &Hash) -> Result<(RecordRef, Vec<u8>)> {
            if !matches!(scope, ReadScope::Prior) {
                let staged = self.backend.borrow_mut().stage_member(self.request, hash)?;
                if let Some(reference) = staged {
                    require(reference.hash == *hash && reference.record_type == 10, "staged workflow address")?;
                    return Ok((reference, self.read(ReadScope::Stage, &reference)?));
                }
                require(matches!(scope, ReadScope::Reachable), "missing staged workflow")?;
            }
            let (reference, raw) = self.backend.borrow_mut().lookup_prior_workflow(self.request, hash)?;
            require(reference.hash == *hash && reference.record_type == 10 && raw_address(10, &raw)? == reference,
                "pinned workflow bytes")?;
            Ok((reference, raw))
        }

        fn metadata<T>(&self, size: &Value, scope: ReadScope, codec: &dyn ProjectRecordTransitionParts,
            operation: impl FnOnce(&mut ProjectRecordMetadataReader<'_>) -> Result<T>) -> Result<T> {
            let mut read = |reference: &RecordRef| self.read(scope, reference);
            let mut workflow = |hash: &Hash| self.workflow(scope, hash);
            let mut parts = |root: &RecordRef, size, read: &mut MetadataRecordRead<'_>| codec.read(root, size, read);
            let mut reader = ProjectRecordMetadataReader::new(size, &mut read, &mut workflow, &mut parts)?;
            operation(&mut reader)
        }

        fn selected(&self, codec: &dyn ProjectRecordTransitionParts, position: Option<u64>) -> Result<ProjectMetadataReplay> {
            self.metadata(&self.request.head["summary"]["size"], ReadScope::Prior, codec, |metadata| {
                metadata.selected(self.request.head, position)
            })
        }

        fn intent(&self) -> Result<Value> {
            parse_canonical_json(&self.wire(ReadScope::Stage, &self.request.commit.as_value()["mutation"]["intent"])?)
        }

        fn admit_edit(&self, prior: &ProjectMetadataReplay, geometry: Option<&ProjectRecordGeometry<'_>>) -> Result<VerifiedProjectRecordEdit> {
            let workflow = if self.request.head["refs"]["workflow"].is_null() { None } else { prior.point.workflow() };
            validate_commit(self.request.commit, self.request.head, geometry, workflow, &mut **self.backend.borrow_mut())
        }

        fn attachments(&self, intent: &Value, prior: &ProjectMetadataPoint, successor: Option<&ProjectMetadataPoint>,
            evidence: AttachmentEvidence<'_>) -> Result<Value> {
            let expected = intent.get("attachments").unwrap_or(&self.request.head["refs"]["attachments"]);
            let step = match evidence {
                AttachmentEvidence::Append { geometry, .. } => Some(geometry.step()),
                _ => None,
            };
            let proof = self.backend.borrow_mut().verify_attachments(TransitionAttachmentRequest {
                edit: self.request, intent, prior, successor, step, evidence,
            })?;
            let verified = json!(proof.root);
            require(&verified == expected, "attachment role evidence")?;
            Ok(verified)
        }
    }

    fn bind_authority(request: EditRequest<'_>, observed: &EditObservation) -> Result<ProjectHeadAuthority> {
        let control = request.commit.as_value();
        let origin = match observed.origin {
            ProjectHeadWriteOrigin::User => "user",
            ProjectHeadWriteOrigin::Agent => "agent",
            ProjectHeadWriteOrigin::Workflow => "workflow",
        };
        require(control["origin"] == origin, "write origin")?;
        let guard = &control["guard"];
        let active = observed.active_workflow.as_ref();
        let valid_guard = if guard.is_null() {
            active.is_none_or(|run| run.archived)
        } else {
            active.is_some_and(|run| guard["runId"] == run.run_id && guard["runVersion"].as_u64() == Some(run.run_version)
                && guard["archived"].as_bool().unwrap_or(false) == run.archived)
        };
        require(valid_guard, "live workflow guard")?;
        Ok(observed.head_authority())
    }

    fn prior_base(prior: &ProjectMetadataReplay) -> ProjectHeadBase<'_> {
        ProjectHeadBase { path: &prior.branch["base"], metadata: prior.base.descriptor() }
    }

    fn prior_refs(head: &Value) -> ProjectHeadEffectiveRefs<'_> {
        let refs = &head["refs"];
        ProjectHeadEffectiveRefs { current: &refs["current"], parts: &refs["parts"], workflow: &refs["workflow"] }
    }

    fn derive(session: &Session<'_, '_>, authority: &ProjectHeadAuthority, facts: ProjectHeadFacts<'_>) -> Result<DerivedProjectRecordHeads> {
        let request = session.request;
        derive_project_record_heads(&ProjectHeadRequest::from_commit(request.commit), Some(request.head), authority, facts)
    }

    fn prepare_update(session: &Session<'_, '_>, prior: &ProjectMetadataReplay)
        -> Result<(DerivedProjectRecordHeads, VerifiedProjectRecordEdit)> {
        let edit = session.admit_edit(prior, None)?;
        let attachments = session.attachments(&session.intent()?, &prior.point, None, AttachmentEvidence::Update(&edit))?;
        let facts = edit.head_edit(prior_refs(session.request.head), &attachments)?;
        let heads = derive(session, &edit.head_authority(), ProjectHeadFacts::Update(facts))?;
        Ok((heads, edit))
    }

    /// Verify a fresh retained commit and compare the complete derived primary to
    /// signed next. No mutation or durable state is published by this entry point.
    pub(in crate::library) fn verify_project_record_transition(commit: &Commit, backend: &mut dyn ProjectRecordTransitionBackend,
        codec: &dyn ProjectRecordTransitionParts) -> std::result::Result<VerifiedProjectRecordTransition, TransitionError> {
        let control = commit.as_value();
        let kind = control["mutation"]["kind"].as_str().ok_or_else(|| invalid("mutation kind"))?;
        require(matches!(kind, "append" | "move" | "copy" | "update"), "unsupported mutation")?;
        let before = backend.open(commit)?;
        require(before["id"] == control["projectId"] && head_token(&before)? == control["expected"], "pinned prior head")?;
        let request = EditRequest { commit, head: &before };
        let observed = backend.observe(request)?;
        let authority = bind_authority(request, &observed)?;
        let delta = parse_hash(&control["seal"]["delta"])?;
        let reference = backend.stage_member(request, &delta)?.filter(|r| r.hash == delta && r.record_type == 10)
            .ok_or_else(|| invalid("sealed delta address"))?;

        let session = Session { request, backend: RefCell::new(backend) };
        require(matches_project_delta(commit, &session.read(ReadScope::Stage, &reference)?)?, "sealed delta bytes")?;
        let prior = session.selected(codec, None)?;
        let (heads, append) = match kind {
            "append" => {
                let (heads, _, append) = prepare_append(&session, &prior, codec)?;
                (heads, Some(append))
            }
            "update" => {
                let (heads, _) = prepare_update(&session, &prior)?;
                (heads, None)
            }
            _ => (prepare_navigation(&session, &prior, &authority, codec)?, None),
        };
        require(matches_derived_project_record_head(&heads, commit)?,
            if kind == "copy" { "unchanged primary" } else { "independently derived primary" })?;
        let backend = session.backend.into_inner();
        if let Some(secondary) = &heads.secondary {
            let id = secondary["id"].as_str().ok_or_else(|| invalid("secondary identity"))?;
            if !backend.secondary_available(request, id)? {
                return Err(TransitionError::SecondaryOccupied);
            }
        }
        Ok(VerifiedProjectRecordTransition { heads, append })
    }

    mod retained {
        use super::*;
        use crate::library::project_store::indexes::geometry::{verify_project_record_geometry, ProjectRecordGeometryInput};
        use crate::library::project_store::codec::heads::{
            ProjectHeadAppend, ProjectHeadFork, ProjectHeadNavigation, ProjectHeadRetainedCheckpoint,
        };
        use crate::library::project_store::codec::history::{
            read_appended_history_step, read_retained_history_step, AppendedHistoryScope,
        };
        use crate::library::project_store::codec::path::{
            decode_project_path_node, move_project_path, validate_project_path_step, verify_project_path_append,
            ProjectPathAppend, ProjectPathMove,
        };

        struct Effective {
            parts: Value,
            workflow: Value,
        }

        impl Effective {
            fn with_root<'a>(&'a self, current: &'a Value) -> ProjectHeadEffectiveRefs<'a> {
                ProjectHeadEffectiveRefs { current, parts: &self.parts, workflow: &self.workflow }
            }
        }

        struct Navigation {
            movement: ProjectPathMove,
            effective: Effective,
            title_step: Option<ProjectPathStep>,
        }

        impl Navigation {
            fn facts<'a>(&'a self, prior: &'a ProjectMetadataReplay) -> ProjectHeadNavigation<'a> {
                ProjectHeadNavigation {
                    base: prior_base(prior),
                    movement: &self.movement,
                    effective: self.effective.with_root(&self.movement.to.root),
                    title_step: self.title_step.as_ref(),
                }
            }
        }

        fn size_axes(size: &Value) -> Result<PlotSize> {
            let axis = |key: &str| size[key].as_i64().filter(|&n| (1..=MAX_GENERATION as i64).contains(&n))
                .ok_or_else(|| invalid("target size"));
            Ok([axis("width")?, axis("height")?, axis("length")?])
        }

        fn regenerate_parts(session: &Session<'_, '_>, codec: &dyn ProjectRecordTransitionParts,
            point: &ProjectMetadataPoint, size: &Value) -> Result<Value> {
            if point.parts().len() == 0 {
                return Ok(Value::Null);
            }
            let mut last = None;
            let root = codec.encode(point, size_axes(size)?, &mut |kind, raw| {
                require(matches!(kind, 8..=10), "regenerated named-parts type")?;
                let reference = raw_address(kind, raw)?;
                require(session.read(ReadScope::Reachable, &reference)?.as_slice() == raw, "regenerated named-parts bytes")?;
                last = Some(reference);
                Ok(reference)
            })?;
            require(root.record_type == 10 && last == Some(root), "regenerated named-parts root")?;
            Ok(json!(root))
        }

        fn workflow_root(point: &ProjectMetadataPoint) -> Value {
            // The effective head omits a default workflow. Checkpoints and deltas can
            // still carry its authenticated WFI1 index.
            let workflow = point.workflow().filter(|workflow| {
                !workflow.ownership.is_empty() || !workflow.external_order.is_empty()
                    || workflow.metadata.as_object().is_none_or(|fields| fields.len() != 1)
                    || workflow.metadata["guides"].as_array().is_none_or(|guides| !guides.is_empty())
            });
            json!(workflow.map(|workflow| workflow.records[0]))
        }

        fn title_step(session: &Session<'_, '_>, edge: &ProjectPathRecord) -> Result<ProjectPathStep> {
            let reference = &edge.node().step;
            let step = read_retained_history_step(reference, &mut |r| session.wire(ReadScope::Prior, r))?;
            Ok(step.path_step())
        }

        fn navigate(session: &Session<'_, '_>, prior: &ProjectMetadataReplay, position: u64,
            codec: &dyn ProjectRecordTransitionParts) -> Result<Navigation> {
            let movement = move_project_path(&prior.branch, position, &mut |r| session.wire(ReadScope::Prior, r))?;
            let title_step = movement.title_edge.as_ref().map(|edge| title_step(session, edge)).transpose()?;
            let before = session.request.head;
            let refs = prior_refs(before);
            let mut effective = Effective { parts: refs.parts.clone(), workflow: refs.workflow.clone() };
            if movement.direction != 0 {
                let target = session.selected(codec, Some(position))?;
                require(target.target == movement.to, "replayed navigation target")?;
                effective.workflow = workflow_root(&target.point);
                effective.parts = if position == 0 {
                    json!(target.base_parts.as_ref().map(|closure| closure.root))
                } else if target.point.parts().eq(prior.point.parts()) {
                    refs.parts.clone()
                } else {
                    regenerate_parts(session, codec, &target.point, &before["summary"]["size"])?
                };
                if movement.blocks_changed {
                    session.wire(ReadScope::Prior, &movement.to.root)?;
                }
            }
            Ok(Navigation { movement, effective, title_step })
        }

        pub(super) fn prepare_navigation(session: &Session<'_, '_>, prior: &ProjectMetadataReplay,
            authority: &ProjectHeadAuthority, codec: &dyn ProjectRecordTransitionParts) -> Result<DerivedProjectRecordHeads> {
            let mutation = &session.request.commit.as_value()["mutation"];
            if mutation["kind"] == "move" {
                let cursor = mutation["cursor"].as_u64().ok_or_else(|| invalid("move cursor"))?;
                let navigation = navigate(session, prior, cursor, codec)?;
                return derive(session, authority, ProjectHeadFacts::Move(navigation.facts(prior)));
            }

            let before = session.request.head;
            let tip = before["latestVersion"].as_u64().ok_or_else(|| invalid("pinned tip position"))?;
            let behind = before["cursor"].as_u64() != Some(tip);
            let latest = (mutation["at"] == "latest" && behind).then(|| navigate(session, prior, tip, codec)).transpose()?;
            derive(session, authority, ProjectHeadFacts::Copy { latest: latest.as_ref().map(|target| target.facts(prior)) })
        }

        fn after_count(prior: u64, delta: i64) -> Result<u64> {
            prior.checked_add_signed(delta).filter(|&n| n <= MAX_GENERATION).ok_or_else(|| invalid("checkpoint count delta"))
        }

        fn checkpoint_counts(session: &Session<'_, '_>, geometry: &ProjectRecordGeometry<'_>) -> Result<(u64, u64)> {
            let counts = session.backend.borrow_mut().prior_counts(session.request)?;
            require(counts.prior == TransitionPriorKey::from_head(session.request.head)? && counts.live_blocks <= MAX_GENERATION
                && counts.pages <= counts.live_blocks && counts.live_blocks.div_ceil(4096) <= counts.pages, "pinned checkpoint counts")?;
            let blocks = after_count(counts.live_blocks, geometry.live_block_delta)?;
            let pages = after_count(counts.pages, geometry.page_delta)?;
            require(pages <= blocks && blocks.div_ceil(4096) <= pages, "successor checkpoint counts")?;
            Ok((blocks, pages))
        }

        fn verify_append_metadata(session: &Session<'_, '_>, prior: &ProjectMetadataReplay,
            target_size: &Value, geometry: &ProjectRecordGeometry<'_>, claimed: &ProjectPathRecord,
            codec: &dyn ProjectRecordTransitionParts) -> Result<(ProjectMetadataPoint, Option<VerifiedTransitionCheckpoint>, Effective)> {
            let title = session.request.head["summary"]["title"].as_str().ok_or_else(|| invalid("pinned title"))?;
            session.metadata(target_size, ReadScope::Reachable, codec, |metadata| {
                let step = geometry.step();
                let applied = metadata.apply(&prior.point, step, title)?;
                let checkpoint = claimed.node().checkpoint.as_ref().map(|reference| {
                    let decoded = metadata.read_checkpoint(reference)?;
                    let (live_blocks, pages) = checkpoint_counts(session, geometry)?;
                    let verified = metadata.verify_project_record_checkpoint(&applied.point, &decoded, &geometry.root, live_blocks, pages)?;
                    Ok::<_, String>(VerifiedTransitionCheckpoint { path: verified.path, live_blocks, pages })
                }).transpose()?;
                let old = prior_refs(session.request.head);
                let effective = Effective {
                    parts: if step.metadata().parts.is_empty() { old.parts.clone() }
                        else { regenerate_parts(session, codec, &applied.point, target_size)? },
                    workflow: if step.metadata().workflow.is_none() { old.workflow.clone() }
                        else { workflow_root(&applied.point) },
                };
                Ok((applied.point, checkpoint, effective))
            })
        }

        pub(super) fn prepare_append(session: &Session<'_, '_>, prior: &ProjectMetadataReplay,
            codec: &dyn ProjectRecordTransitionParts) -> Result<(DerivedProjectRecordHeads, VerifiedProjectRecordEdit, VerifiedTransitionAppend)> {
            let request = session.request;
            let before = request.head;
            let mutation = &request.commit.as_value()["mutation"];
            let tip = before["latestVersion"].as_u64().ok_or_else(|| invalid("pinned tip position"))?;
            let behind = before["cursor"].as_u64() != Some(tip);
            require(behind == mutation.get("branchId").is_some(), "fork binding")?;
            let intent = session.intent()?;
            let old_size = &before["summary"]["size"];
            let target_size = match intent["size"]["kind"].as_str() {
                Some("keep") => old_size,
                Some("grow" | "resize") => &intent["size"]["after"],
                _ => return Err(invalid("append size intent")),
            };
            let old = size_axes(old_size)?;
            let target = size_axes(target_size)?;
            require(old.iter().zip(target).all(|(&a, b)| a <= b), "append shrinks project size")?;

            let raw_path = session.wire(ReadScope::Stage, &mutation["path"])?;
            let claimed = decode_project_path_node(&mutation["path"], &raw_path)?;
            let step = read_appended_history_step(&mutation["step"], &mut |scope, reference| {
                let scope = match scope {
                    AppendedHistoryScope::StageRoot => ReadScope::Stage,
                    AppendedHistoryScope::Reachable => ReadScope::Reachable,
                };
                session.wire(scope, reference)
            })?;
            let charged = step.path_step();
            let base = prior_base(prior);
            validate_project_path_step(base.path, prior.target.record.as_ref(), &claimed, &charged)?;
            let geometry = verify_project_record_geometry(ProjectRecordGeometryInput {
                prior_root: &before["refs"]["current"], prior_size: old_size, target_size, step: &step,
            }, &claimed.node().root, &mut |r| session.wire(ReadScope::Prior, r), &mut |r| session.wire(ReadScope::Reachable, r))?;
            let edit = session.admit_edit(prior, Some(&geometry))?;
            require(edit.size() == target_size, "admitted geometry size")?;
            let (applied, checkpoint, effective) = verify_append_metadata(session, prior, target_size, &geometry, &claimed, codec)?;
            let current_title = before["summary"]["title"].as_str().ok_or_else(|| invalid("pinned title"))?;
            let checkpoint_path = checkpoint.as_ref().map(|checkpoint| &checkpoint.path);
            let path = verify_project_path_append(&prior.branch, ProjectPathAppend {
                step: &charged, root: &geometry.root, checkpoint: checkpoint_path, current_title,
            }, (&mutation["path"], &raw_path), &mut |r| session.wire(ReadScope::Prior, r),
                &mut |id| session.backend.borrow_mut().has_node_id(request, id))?;

            let latest = behind.then(|| navigate(session, prior, tip, codec)).transpose()?;
            let retained = prior.checkpoint.as_ref().map(|checkpoint| json!(checkpoint.reference));
            let fork = latest.as_ref().map(|navigation| ProjectHeadFork {
                latest: navigation.facts(prior),
                retained_checkpoint: ProjectHeadRetainedCheckpoint {
                    target: &prior.target, anchor: &prior.anchor, checkpoint: retained.as_ref(),
                },
            });
            let attachments = session.attachments(&intent, &prior.point, Some(&applied), AttachmentEvidence::Append {
                edit: &edit, geometry: &geometry, successor: &path,
            })?;
            let facts = ProjectHeadAppend {
                edit: edit.head_edit(effective.with_root(&geometry.root), &attachments)?,
                base, cursor: &prior.target, successor: &path, step: &charged, checkpoint: checkpoint_path,
                parts_changed: !step.metadata().parts.is_empty(), workflow_changed: step.metadata().workflow.is_some(), fork,
            };
            let heads = derive(session, &edit.head_authority(), ProjectHeadFacts::Append(facts))?;
            let append = VerifiedTransitionAppend { path, checkpoint, touched_pages: geometry.touched_pages,
                live_block_delta: geometry.live_block_delta, page_delta: geometry.page_delta, entity_bytes_delta: geometry.entity_bytes_delta,
                step,
            };
            Ok((heads, edit, append))
        }
    }
}

pub(in crate::library) mod scopes {
    //! Persistent membership for the isolated v3 planner. Scope inputs and the
    //! closure visitors are native capabilities. The planner owns semantic CAS,
    //! side writes, receipts, stage retirement and the IMMEDIATE transaction.

    use rusqlite::{Connection, Transaction};
    use serde::Deserialize;
    use serde_json::Value;

    use crate::library::project_store::canonical::{parse_canonical_json, Commit};
    use crate::library::project_store::sides::attachments::walk_project_attachment_after;
    use crate::library::project_store::commit::delta::{recheck_project_staged_read, ProjectStagedReadEvidence};
    use crate::library::project_store::codec::domains::NativeAttachmentCodecs;
    use crate::library::project_store::frames::{Hash, RecordRef};
    use crate::library::project_store::codec::heads::{matches_derived_project_record_head, DerivedProjectRecordHeads};
    use crate::library::project_store::codec::path::{decode_project_path_node, ProjectPathRecord};
    use crate::library::project_store::codec::snapshot::{SnapshotBinding, SnapshotPrefix, VerifiedProjectRecordSnapshot};
    use crate::library::project_store::commit::retained::VerifiedProjectRecordTransition;
    use crate::library::project_store::frames::{
        add_prefix, begin_prefix_build, begin_detached_prefix_build, begin_scope_build, check_current_pin, check_seal,
        defer_stage_retirement, pin_snapshot, pinned_prefix, prepare_layout, project_database_id, Txn,
        read_stage_record, recover_scope_build, EffectiveScope, LayoutProof, PinSnapshot, PrefixPoint,
        RecordTime, Scope, ScopeBuild, ScopeSeed, Seal, Stage,
    };
    use crate::library::{database_error as db, MAX_GENERATION};

    use walk::Batch;

    type Result<T> = std::result::Result<T, String>;
    type Clock<'a> = dyn Fn() -> Result<RecordTime> + 'a;

    fn invalid(field: &str) -> String { format!("Invalid v3 project scope {field}") }

    fn address(value: &Value) -> Result<RecordRef> {
        let reference = RecordRef::deserialize(value).map_err(|_| invalid("address"))?;
        reference.validate()?;
        Ok(reference)
    }

    fn nullable(value: &Value, kind: u16) -> Result<Option<RecordRef>> {
        if value.is_null() { return Ok(None); }
        let reference = address(value)?;
        if reference.record_type != kind || reference.raw_bytes == 0 { return Err(invalid("record role")); }
        Ok(Some(reference))
    }

    fn hash(value: &Value) -> Result<Hash> {
        #[derive(Deserialize)]
        struct Wire(#[serde(with = "crate::library::project_store::frames::hash_hex")] Hash);
        Ok(Wire::deserialize(value).map_err(|_| invalid("workflow hash"))?.0)
    }

    fn wire(reference: RecordRef) -> Value { serde_json::json!(reference) }

    fn size(value: &Value) -> Result<[i64; 3]> {
        let axis = |key: &str| value[key].as_u64().filter(|n| (1..=MAX_GENERATION).contains(n))
            .and_then(|n| i64::try_from(n).ok()).ok_or_else(|| invalid("size"));
        Ok([axis("width")?, axis("height")?, axis("length")?])
    }

    #[derive(Clone, Copy)]
    struct Inputs<'a> {
        scope: &'a Scope,
        lease: &'a Stage,
        seal: &'a Seal,
        prior: Option<&'a PinSnapshot>,
        detached: Option<(&'a Scope, &'a PinSnapshot)>,
        clock: &'a Clock<'a>,
    }

    impl<'a> Inputs<'a> {
        fn txn(self, tx: &'a Transaction<'a>, now: RecordTime) -> Result<Txn<'a>> {
            Txn::sealed(tx, self.scope, self.lease, self.seal, self.read_pin(), now)
        }

        fn binding(self) -> (&'a Scope, &'a Stage, &'a Seal, Option<&'a PinSnapshot>) {
            (self.scope, self.lease, self.seal, self.prior)
        }

        fn selected(self) -> ScopeSeed<'a> { self.prior.map_or(ScopeSeed::Empty, ScopeSeed::SelectFrom) }

        fn read_pin(self) -> Option<(&'a Scope, &'a PinSnapshot)> {
            self.detached.or_else(|| self.prior.map(|pin| (self.scope, pin)))
        }

        fn build(self, conn: &mut Connection, seed: ScopeSeed<'_>) -> Result<ScopeBuild> {
            begin_scope_build(conn, self.scope, self.lease, self.seal, seed, (self.clock)()?)
        }

        fn check(self, tx: &Transaction<'_>, now: RecordTime) -> Result<()> {
            check_seal(tx, self.scope, self.lease, self.seal, now)?;
            if let Some(prior) = self.prior {
                if pin_snapshot(tx, self.scope, &prior.pin_id, now)? != *prior { return Err(invalid("pin changed")); }
            }
            if let Some((scope, pin)) = self.detached {
                if pin_snapshot(tx, scope, &pin.pin_id, now)? != *pin { return Err(invalid("detached scope pin changed")); }
            }
            Ok(())
        }
    }

    /// Create or replace snapshot prefix sink. Use a separately opened writer
    /// against the same native-selected SQLite file while replay holds a reader.
    pub(in crate::library) struct SnapshotScopeBuild {
        database: Hash,
        lease: Stage,
        seal: Seal,
        prior: Option<PinSnapshot>,
        detached: Option<(Scope, PinSnapshot, u64)>,
        snapshot: RecordRef,
        base_checkpoint: Option<RecordRef>,
        base: RecordRef,
        base_metadata: RecordRef,
        base_id: String,
        size: [i64; 3],
        history: ScopeBuild,
        point: Option<PrefixPoint>,
        position: u64,
        failed: bool,
    }

    fn check_snapshot_binding(inputs: Inputs<'_>, binding: &SnapshotBinding<'_>) -> Result<()> {
        if binding.project_id != inputs.lease.project_id || binding.op_id != inputs.lease.op_id ||
            binding.expected.as_ref() != inputs.prior.map(|pin| &pin.expected) {
            return Err(invalid("snapshot binding"));
        }
        Ok(())
    }

    pub(in crate::library) fn begin_snapshot_scope(conn: &mut Connection, scope: &Scope, lease: &Stage, seal: &Seal,
        prior: Option<&PinSnapshot>, binding: &SnapshotBinding<'_>, clock: &Clock<'_>) -> Result<SnapshotScopeBuild> {
        begin_snapshot_scope_from(conn, scope, lease, seal, prior, None, binding, clock)
    }

    pub(in crate::library) fn begin_snapshot_scope_from(conn: &mut Connection, scope: &Scope, lease: &Stage, seal: &Seal,
        prior: Option<&PinSnapshot>, detached: Option<(&Scope, &PinSnapshot, (u64, Option<RecordRef>))>,
        binding: &SnapshotBinding<'_>, clock: &Clock<'_>) -> Result<SnapshotScopeBuild> {
        if detached.is_some() && prior.is_some() { return Err(invalid("detached target prior")); }
        let inputs = Inputs { scope, lease, seal, prior, detached: detached.map(|(source, pin, _)| (source, pin)), clock };
        check_snapshot_binding(inputs, binding)?;
        let (database, intent, base_checkpoint) = {
            let tx = conn.transaction().map_err(db)?;
            let now = clock()?;
            inputs.check(&tx, now)?;
            let raw = read_stage_record(&tx, scope, lease, &binding.snapshot, now)?;
            let intent = parse_canonical_json(&raw)?;
            if binding.snapshot.record_type != 10 || intent["formatVersion"] != 3 || intent["kind"] != "snapshot" {
                return Err(invalid("snapshot role"));
            }
            let base_checkpoint = if let Some((source, pin)) = inputs.detached {
                pinned_prefix(&tx, source, pin, 0, None, now)?.point.checkpoint
            } else { match nullable(&intent["tip"], 10)? {
                Some(tip) => {
                    let raw = inputs.txn(&tx, now)?.get(tip)?;
                    if decode_project_path_node(&wire(tip), &raw)?.node().checkpoint_position == 0 {
                        nullable(&intent["checkpoint"], 7)?
                    } else { None }
                }
                None => nullable(&intent["checkpoint"], 7)?,
            } };
            (project_database_id(&tx)?, intent, base_checkpoint)
        };
        let history = if let Some((source, pin, retained)) = detached {
            begin_detached_prefix_build(conn, scope, lease, seal, (source, pin), retained, clock()?)?
        } else { inputs.build(conn, inputs.selected())? };
        Ok(SnapshotScopeBuild {
            database, lease: lease.clone(), seal: seal.clone(), prior: prior.cloned(), snapshot: binding.snapshot, base_checkpoint,
            detached: detached.map(|(scope, pin, retained)| (scope.clone(), pin.clone(), retained.0)),
            base: address(&intent["base"])?,
            base_metadata: address(&intent["baseMetadata"])?,
            base_id: intent["baseId"].as_str().ok_or_else(|| invalid("base ID"))?.to_owned(),
            size: size(&intent["summary"]["size"])?,
            history, point: None, position: 0, failed: false,
        })
    }

    fn point_from_path(record: &ProjectPathRecord, previous: &PrefixPoint, charge: u64) -> Result<PrefixPoint> {
        let node = record.node();
        if node.base_id != previous.base_id || nullable(node.previous.as_ref().unwrap_or(&Value::Null), 10)? != previous.path ||
            node.parent_id != previous.edit_id.as_ref().unwrap_or(&previous.base_id).as_str() {
            return Err(invalid("path predecessor"));
        }
        Ok(PrefixPoint {
            base_id: previous.base_id.clone(), base: previous.base, base_metadata: previous.base_metadata,
            directory: address(&node.root)?, path: Some(address(record.reference())?), step: Some(address(&node.step)?),
            edit_id: Some(node.node_id.clone()), checkpoint: node.checkpoint.as_ref().map(address).transpose()?.or(previous.checkpoint),
            history_bytes: previous.history_bytes.checked_add(charge).filter(|n| *n <= MAX_GENERATION)
                .ok_or_else(|| invalid("retained history bytes"))?,
        })
    }

    fn write_point(conn: &mut Connection, inputs: Inputs<'_>, history: &mut ScopeBuild, position: u64,
        point: &PrefixPoint, checkpoint: Option<RecordRef>, base_size: Option<[i64; 3]>) -> Result<()> {
        let mut batch = Batch::new(conn, inputs, history);
        if let Some(size) = base_size { batch.base_metadata(point.base_metadata, size)?; }
        if let Some(path) = point.path { batch.read_ref(path)?; }
        if let Some(step) = point.step { batch.step(step)?; }
        batch.directory(point.directory)?;
        if let Some(checkpoint) = checkpoint { batch.checkpoint(checkpoint)?; }
        batch.flush()?;
        add_prefix(conn, inputs.scope, inputs.lease, inputs.seal, history, position, point, (inputs.clock)()?)
    }

    impl SnapshotScopeBuild {
        pub(in crate::library) fn observe(&mut self, conn: &mut Connection, scope: &Scope, binding: &SnapshotBinding<'_>,
            edge: SnapshotPrefix<'_>, clock: &Clock<'_>) -> Result<()> {
            if self.failed { return Err(invalid("failed snapshot build")); }
            self.failed = true;
            let detached = self.detached.as_ref().map(|(scope, pin, _)| (scope, pin));
            let inputs = Inputs { scope, lease: &self.lease, seal: &self.seal, prior: self.prior.as_ref(), detached, clock };
            check_snapshot_binding(inputs, binding)?;
            {
                let tx = conn.transaction().map_err(db)?;
                if project_database_id(&tx)? != self.database || binding.snapshot != self.snapshot ||
                    edge.base != self.base || edge.base_id != self.base_id {
                    return Err(invalid("snapshot prefix binding"));
                }
            }
            let (point, checkpoint, base_size) = if let Some(previous) = &self.point {
                let record = edge.point.record.as_ref().ok_or_else(|| invalid("snapshot path record"))?;
                if edge.position != self.position + 1 || record.node().position != edge.position {
                    return Err(invalid("snapshot prefix ordinal"));
                }
                let point = point_from_path(record, previous, edge.charge)?;
                let checkpoint = record.node().checkpoint.as_ref().map(address).transpose()?;
                (point, checkpoint, None)
            } else {
                if edge.position != 0 || edge.charge != 0 || edge.point.record.is_some() {
                    return Err(invalid("snapshot base ordinal"));
                }
                let point = PrefixPoint { base_id: self.base_id.clone(), base: self.base, base_metadata: self.base_metadata,
                    directory: self.base, path: None, step: None, edit_id: None, checkpoint: self.base_checkpoint, history_bytes: 0 };
                (point, self.base_checkpoint, Some(self.size))
            };
            if point.path != edge.path || point.step != edge.step || point.directory != address(&edge.point.root)? ||
                point.history_bytes != edge.history_bytes {
                return Err(invalid("snapshot prefix observation"));
            }
            if let Some((scope, pin, through)) = &self.detached {
                if edge.position <= *through {
                    let tx = conn.transaction().map_err(db)?;
                    let admitted = pinned_prefix(&tx, scope, pin, edge.position, point.path, clock()?)?;
                    if admitted.point != point { return Err(invalid("detached retained prefix identity")); }
                } else { write_point(conn, inputs, &mut self.history, edge.position, &point, checkpoint, base_size)?; }
            } else { write_point(conn, inputs, &mut self.history, edge.position, &point, checkpoint, base_size)?; }
            self.point = Some(point);
            self.position = edge.position;
            self.failed = false;
            Ok(())
        }
    }

    fn append_prefix(conn: &mut Connection, inputs: Inputs<'_>, plan: &VerifiedProjectRecordTransition) -> Result<ScopeBuild> {
        let prior = inputs.prior.ok_or_else(|| invalid("append pin"))?;
        let before: Value = serde_json::from_str(&prior.head).map_err(|_| invalid("pin head"))?;
        let path = nullable(&before["refs"]["cursorNode"], 10)?;
        let append = plan.append.as_ref().ok_or_else(|| invalid("verified append"))?;
        let previous = {
            let tx = conn.transaction().map_err(db)?;
            pinned_prefix(&tx, inputs.scope, prior, prior.expected.cursor, path, (inputs.clock)()?)?.point
        };
        let position = append.path.node().position;
        if position != prior.expected.cursor + 1 {
            return Err(invalid("append ordinal"));
        }
        let point = point_from_path(&append.path, &previous, append.step.encoded_charge())?;
        if point.step != Some(address(append.step.reference())?) {
            return Err(invalid("append step"));
        }
        let checkpoint = append.path.node().checkpoint.as_ref().map(address).transpose()?;
        let mut build = begin_prefix_build(conn, inputs.scope, inputs.lease, inputs.seal, prior, path, (inputs.clock)()?)?;
        write_point(conn, inputs, &mut build, position, &point, checkpoint, None)?;
        Ok(build)
    }

    pub(in crate::library) enum VerifiedScopePlan<'a> {
        Snapshot(&'a VerifiedProjectRecordSnapshot, SnapshotScopeBuild),
        Transition(&'a VerifiedProjectRecordTransition),
        HeadOnly(&'a DerivedProjectRecordHeads),
    }

    enum Component {
        Empty,
        Reuse,
        Build(ScopeBuild),
    }

    impl Component {
        fn proof(&self) -> EffectiveScope<'_> {
            match self {
                Self::Empty => EffectiveScope::Empty,
                Self::Reuse => EffectiveScope::Reuse,
                Self::Build(build) => EffectiveScope::Build(build),
            }
        }
    }

    fn prepare_components(conn: &mut Connection, inputs: Inputs<'_>, before: &Value, next: &Value,
        snapshot: Option<&VerifiedProjectRecordSnapshot>) -> Result<[Component; 3]> {
        let summary_size = size(&next["summary"]["size"])?;
        let mut components = [Component::Empty, Component::Empty, Component::Empty];
        for (index, field) in ["parts", "workflow", "attachments"].into_iter().enumerate() {
            let Some(reference) = nullable(&next["refs"][field], 10)? else { continue; };
            if snapshot.is_none() && nullable(&before["refs"][field], 10)? == Some(reference) {
                components[index] = Component::Reuse;
                continue;
            }
            let mut build = inputs.build(conn, inputs.selected())?;
            let mut batch = Batch::new(conn, inputs, &mut build);
            match field {
                "parts" => batch.parts(reference, summary_size)?,
                "workflow" => batch.workflow(reference.hash, Some(reference), false)?,
                _ => {
                    if let Some(snapshot) = snapshot {
                        let proof = &snapshot.attachments;
                        if proof.after().map(|after| after.reference()) != Some(reference) {
                            return Err(invalid("verified snapshot attachment"));
                        }
                        for reference in proof.reachable_reads() { batch.read_ref(*reference)?; }
                    } else {
                        walk_project_attachment_after(next, &mut |value| batch.read(value), &mut NativeAttachmentCodecs)?;
                    }
                    batch.index_recipe_role(reference)?;
                }
            }
            batch.flush()?;
            components[index] = Component::Build(build);
        }
        Ok(components)
    }

    struct IndexedHead {
        history: Option<ScopeBuild>,
        components: [Component; 3],
        layout: LayoutProof,
    }

    impl IndexedHead {
        fn recheck(&self, tx: &Transaction<'_>, inputs: Inputs<'_>, now: RecordTime) -> Result<LayoutProof> {
            let layout = prepare_layout(tx, inputs.scope, inputs.lease, inputs.seal, inputs.prior,
                self.history.as_ref(), self.components.each_ref().map(Component::proof), now)?;
            if layout != self.layout { return Err(invalid("prepared membership changed")); }
            Ok(layout)
        }
    }

    enum HeadMembership {
        Indexed(IndexedHead),
        Tombstone(ScopeBuild),
    }

    struct PreparedHead {
        payload: String,
        membership: HeadMembership,
    }

    fn indexed_head(conn: &mut Connection, inputs: Inputs<'_>, head: &Value, history: Option<ScopeBuild>,
        components: [Component; 3]) -> Result<PreparedHead> {
        let tx = conn.transaction().map_err(db)?;
        let layout = prepare_layout(&tx, inputs.scope, inputs.lease, inputs.seal, inputs.prior, history.as_ref(),
            components.each_ref().map(Component::proof), (inputs.clock)()?)?;
        let payload = serde_json::to_string(head).map_err(|err| err.to_string())?;
        Ok(PreparedHead { payload, membership: HeadMembership::Indexed(IndexedHead { history, components, layout }) })
    }

    pub(in crate::library) struct PreparedProjectScopes<'a, 'ctx> {
        database: Hash,
        source: &'a Scope,
        evidence: &'a ProjectStagedReadEvidence<'ctx>,
        primary: Option<PreparedHead>,
        secondary: Option<PreparedHead>,
    }

    pub(in crate::library) fn prepare_project_scopes<'a, 'ctx>(conn: &mut Connection, scope: &'a Scope,
        evidence: &'a ProjectStagedReadEvidence<'ctx>, plan: VerifiedScopePlan<'_>, clock: &Clock<'_>)
        -> Result<PreparedProjectScopes<'a, 'ctx>> {
        let inputs = Inputs { scope, lease: evidence.lease(), seal: evidence.seal(), prior: evidence.prior(), detached: evidence.detached(), clock };
        let database = {
            let tx = conn.transaction().map_err(db)?;
            let now = recheck_project_staged_read(evidence, &tx, clock)?;
            inputs.check(&tx, now)?;
            project_database_id(&tx)?
        };
        let control = evidence.commit().as_value();
        let before = inputs.prior.map(|pin| serde_json::from_str::<Value>(&pin.head)).transpose()
            .map_err(|_| invalid("prior head JSON"))?.unwrap_or(Value::Null);
        let kind = control["mutation"]["kind"].as_str().ok_or_else(|| invalid("mutation kind"))?;
        let (heads, history, snapshot) = match plan {
            VerifiedScopePlan::Snapshot(plan, build) if matches!(kind, "create" | "replace") => {
                let head = &plan.heads.primary;
                if build.failed || build.database != database || build.lease != *inputs.lease || build.seal != *inputs.seal ||
                    build.prior.as_ref() != inputs.prior || build.detached.as_ref().map(|(scope, pin, _)| (scope, pin)) != inputs.detached
                    || build.snapshot != address(&control["mutation"]["snapshot"])? ||
                    build.position != head["latestVersion"].as_u64().ok_or_else(|| invalid("snapshot tip"))? ||
                    build.point.as_ref().is_none_or(|point| point.history_bytes != plan.history_bytes) {
                    return Err(invalid("complete snapshot build identity"));
                }
                (&plan.heads, Some(build.history), Some(plan))
            }
            VerifiedScopePlan::Transition(plan) if matches!(kind, "append" | "move" | "update") => {
                if !matches_derived_project_record_head(&plan.heads, evidence.commit())? { return Err(invalid("verified transition head")); }
                let history = if kind == "append" { Some(append_prefix(conn, inputs, plan)?) } else { None };
                (&plan.heads, history, None)
            }
            VerifiedScopePlan::HeadOnly(heads) if matches!(kind, "copy" | "delete" | "none") => (heads, None, None),
            _ => return Err(invalid("semantic plan role")),
        };
        if !matches_derived_project_record_head(heads, evidence.commit())? ||
            (!heads.primary_changed && heads.primary != before) {
            return Err(invalid("derived head binding"));
        }
        let primary = if !heads.primary_changed {
            None
        } else if kind == "delete" {
            let reference = address(&heads.primary["tombstone"])?;
            if reference != address(&control["mutation"]["tombstone"])? { return Err(invalid("tombstone binding")); }
            let mut build = inputs.build(conn, inputs.selected())?;
            let mut batch = Batch::new(conn, inputs, &mut build);
            batch.staged(reference)?;
            batch.flush()?;
            Some(PreparedHead { payload: heads.primary.to_string(), membership: HeadMembership::Tombstone(build) })
        } else {
            let components = prepare_components(conn, inputs, &before, &heads.primary, snapshot)?;
            Some(indexed_head(conn, inputs, &heads.primary, history, components)?)
        };
        let secondary = heads.secondary.as_ref().map(|head| {
            let components = prepare_components(conn, inputs, &before, head, None)?;
            indexed_head(conn, inputs, head, None, components)
        }).transpose()?;
        Ok(PreparedProjectScopes { database, source: scope, evidence, primary, secondary })
    }

    impl PreparedProjectScopes<'_, '_> {
        fn inputs<'a>(&'a self, tx: &Transaction<'_>, clock: &'a Clock<'a>) -> Result<(Inputs<'a>, RecordTime)> {
            let evidence = self.evidence;
            let inputs = Inputs { scope: self.source, lease: evidence.lease(), seal: evidence.seal(),
                prior: evidence.prior(), detached: evidence.detached(), clock };
            if project_database_id(tx)? != self.database { return Err(invalid("prepared database")); }
            let now = recheck_project_staged_read(evidence, tx, clock)?;
            inputs.check(tx, now)?;
            if let Some(pin) = inputs.prior { check_current_pin(tx, inputs.scope, pin, now)?; }
            Ok((inputs, now))
        }

        /// Called inside the planner's IMMEDIATE transaction after live policy and
        /// receipt reconciliation. Roll back the outer transaction on any error.
        /// The planner installs sides and the receipt and retires the stage there.
        pub(in crate::library) fn publish(&self, tx: &Transaction<'_>, secondary: Option<&Scope>, clock: &Clock<'_>) -> Result<()> {
            if self.secondary.is_some() != secondary.is_some() { return Err(invalid("authorized secondary target")); }
            let (inputs, now) = self.inputs(tx, clock)?;
            tx.execute_batch("SAVEPOINT project_scope_publish").map_err(db)?;
            if let Err(error) = self.publish_heads(tx, secondary, inputs, now) {
                tx.execute_batch("ROLLBACK TO project_scope_publish; RELEASE project_scope_publish").map_err(db)?;
                return Err(error);
            }
            tx.execute_batch("RELEASE project_scope_publish").map_err(db)
        }

        fn publish_heads(&self, tx: &Transaction<'_>, secondary: Option<&Scope>, inputs: Inputs<'_>, now: RecordTime) -> Result<()> {
            // A rewound fork must publish the backup against the unchanged source
            // pin before the primary CAS advances the source head.
            if let (Some(head), Some(target)) = (&self.secondary, secondary) {
                head.publish(tx, inputs, target, None, now)?;
            }
            if let Some(head) = &self.primary { head.publish(tx, inputs, self.source, inputs.prior, now)?; }
            Ok(())
        }

        /// Call after the planner writes. The ledger retains its result before its
        /// apply callback and saves its receipt within the same outer transaction.
        pub(in crate::library) fn close_stage(&self, tx: &Transaction<'_>, clock: &Clock<'_>) -> Result<()> {
            if project_database_id(tx)? != self.database { return Err(invalid("prepared database")); }
            let now = recheck_project_staged_read(self.evidence, tx, clock)?;
            defer_stage_retirement(tx, self.source, self.evidence.lease(), self.evidence.seal(), now)
        }
    }

    impl PreparedHead {
        fn publish(&self, tx: &Transaction<'_>, inputs: Inputs<'_>, target: &Scope,
            before: Option<&PinSnapshot>, now: RecordTime) -> Result<()> {
            let txn = inputs.txn(tx, now)?;
            match &self.membership {
                HeadMembership::Indexed(head) => {
                    let layout = head.recheck(tx, inputs, now)?;
                    txn.publish_indexed_head(target, before, &layout, &self.payload)
                }
                HeadMembership::Tombstone(build) => txn.publish_head(build, target, before, &self.payload),
            }
        }
    }

    pub(in crate::library) struct PreparedLedgerResult<'a, 'ctx> {
        evidence: &'a ProjectStagedReadEvidence<'ctx>,
        database: Hash,
        reference: RecordRef,
        build: ScopeBuild,
    }

    /// Build the signed singleton outside the publication lock. Only the ledger
    /// installs its durable retention, under the receipt's project and operation.
    pub(in crate::library) fn prepare_result_scope<'a, 'ctx>(conn: &mut Connection, scope: &Scope,
        evidence: &'a ProjectStagedReadEvidence<'ctx>, clock: &Clock<'_>) -> Result<Option<PreparedLedgerResult<'a, 'ctx>>> {
        let Some(value) = evidence.commit().as_value().get("result") else { return Ok(None); };
        let reference = nullable(value, 10)?.ok_or_else(|| invalid("signed result address"))?;
        let inputs = Inputs { scope, lease: evidence.lease(), seal: evidence.seal(), prior: evidence.prior(), detached: None, clock };
        let database = {
            let tx = conn.transaction().map_err(db)?;
            let now = recheck_project_staged_read(evidence, &tx, clock)?;
            inputs.check(&tx, now)?;
            project_database_id(&tx)?
        };
        let mut build = inputs.build(conn, ScopeSeed::Empty)?;
        let mut batch = Batch::new(conn, inputs, &mut build);
        batch.staged(reference)?;
        batch.flush()?;
        Ok(Some(PreparedLedgerResult { evidence, database, reference, build }))
    }

    impl PreparedLedgerResult<'_, '_> {
        pub(in crate::library) fn reference(&self) -> RecordRef { self.reference }

        /// Retain the staged result under the receipt's project and operation in
        /// the publication transaction, before the receipt row references it.
        pub(in crate::library) fn retain(&self, tx: &Transaction<'_>, scope: &Scope, input: &Commit, clock: &Clock<'_>) -> Result<()> {
            let evidence = self.evidence;
            if input.as_value() != evidence.commit().as_value() || project_database_id(tx)? != self.database {
                return Err(invalid("result operation or database"));
            }
            let now = recheck_project_staged_read(evidence, tx, clock)?;
            let lease = evidence.lease();
            let seal = evidence.seal();
            let current = recover_scope_build(tx, scope, lease, seal, self.build.id(), now)?;
            if current != self.build || !current.contains(tx, self.reference)? {
                return Err(invalid("result membership changed"));
            }
            read_stage_record(tx, scope, lease, &self.reference, now)?;
            let op_id = input.as_value()["opId"].as_str().ok_or_else(|| invalid("result operation"))?;
            crate::library::project_store::frames::retain_scope(tx, scope, lease, seal, &self.build,
                crate::library::project_store::session::RESULT_SCOPE, op_id, now)
        }
    }

    mod walk {
        use rusqlite::Connection;

        use crate::library::project_store::frames::catalog::recipe_index;
        use crate::library::project_store::canonical::parse_canonical_json;
        use crate::library::project_store::frames::hash_hex;
        use crate::library::project_store::codec::history::{read_history_checkpoint, read_retained_history_step};
        use crate::library::project_store::codec::pages::{read_page, walk_directory};
        use crate::library::project_store::frames::parts::read_project_named_parts;
        use crate::library::project_store::sides::workflow::read_workflow;
        use crate::library::project_store::frames::{edit_scope_from, read_stage_record, MembershipChange, ScopeBuild};
        use super::{address, invalid, nullable, wire, Hash, Inputs, RecordRef, Result, Value};

        const BATCH: usize = 128;

        /// One bounded, provisional trie writer. The reader only sees the exact stage
        /// or authorized pin. Callers can choose stage-only resolution for durable sides.
        pub(super) struct Batch<'a, 's> {
            conn: &'a mut Connection,
            inputs: Inputs<'s>,
            build: &'a mut ScopeBuild,
            pending: Vec<MembershipChange>,
            failed: bool,
        }

        impl<'a, 's> Batch<'a, 's> {
            pub(super) fn new(conn: &'a mut Connection, inputs: Inputs<'s>, build: &'a mut ScopeBuild) -> Self {
                Self { conn, inputs, build, pending: Vec::with_capacity(BATCH), failed: false }
            }

            pub(super) fn flush(&mut self) -> Result<()> {
                if self.failed { return Err(invalid("failed closure read")); }
                if !self.pending.is_empty() {
                    let (scope, lease, seal, _) = self.inputs.binding();
                    edit_scope_from(self.conn, scope, lease, seal, self.build, self.inputs.detached, &self.pending, (self.inputs.clock)()?)?;
                    self.pending.clear();
                }
                Ok(())
            }

            fn record(&mut self, hash: &Hash, expected: Option<RecordRef>) -> Result<(RecordRef, Vec<u8>)> {
                if self.failed { return Err(invalid("failed closure read")); }
                self.failed = true;
                let (reference, raw, change) = {
                    let tx = self.conn.transaction().map_err(crate::library::database_error)?;
                    self.inputs.txn(&tx, (self.inputs.clock)()?)?.resolve(hash, expected)?
                };
                self.pending.push(change);
                self.failed = false;
                self.flush_if_full()?;
                Ok((reference, raw))
            }

            fn flush_if_full(&mut self) -> Result<()> {
                if self.pending.len() == BATCH {
                    if let Err(error) = self.flush() {
                        self.failed = true;
                        return Err(error);
                    }
                }
                Ok(())
            }

            pub(super) fn read_ref(&mut self, reference: RecordRef) -> Result<Vec<u8>> {
                self.record(&reference.hash, Some(reference)).map(|(_, raw)| raw)
            }

            pub(super) fn read(&mut self, value: &Value) -> Result<Vec<u8>> {
                let reference = address(value).inspect_err(|_| self.failed = true)?;
                self.read_ref(reference)
            }

            pub(super) fn staged(&mut self, reference: RecordRef) -> Result<Vec<u8>> {
                if self.failed { return Err(invalid("failed closure read")); }
                self.failed = true;
                let raw = {
                    let tx = self.conn.transaction().map_err(crate::library::database_error)?;
                    let (scope, lease, _, _) = self.inputs.binding();
                    read_stage_record(&tx, scope, lease, &reference, (self.inputs.clock)()?)?
                };
                self.pending.push(MembershipChange::AddStaged(reference));
                self.failed = false;
                self.flush_if_full()?;
                Ok(raw)
            }

            fn contains(&mut self, reference: RecordRef) -> Result<bool> {
                let tx = self.conn.transaction().map_err(crate::library::database_error)?;
                self.build.contains(&tx, reference)
            }

            pub(super) fn directory(&mut self, reference: RecordRef) -> Result<()> {
                if self.contains(reference)? { return Ok(()); }
                // A recurring page in this prefix needs no second decode. Each first
                // page visit authenticates its dictionary, shards and entity payloads.
                // Both closures share this bounded writer synchronously.
                let batch = std::cell::RefCell::new(self);
                walk_directory(&wire(reference), &mut |value| batch.borrow_mut().read(value),
                    &mut |_, page, read| {
                        let present = batch.borrow_mut().contains(address(page)?)?;
                        if !present { read_page(page, read)?; }
                        Ok(())
                    })?;
                Ok(())
            }

            pub(super) fn workflow(&mut self, hash: Hash, expected: Option<RecordRef>, skip_known: bool) -> Result<()> {
                if skip_known {
                    // A hash-only workflow root can already be present even when the
                    // previous state no longer references it. Such a prefix retains it.
                    let tx = self.conn.transaction().map_err(crate::library::database_error)?;
                    let known = self.build.find(&tx, &hash)?;
                    if let Some(reference) = known {
                        if reference.record_type != 10 || expected.is_some_and(|wanted| reference != wanted) {
                            return Err(invalid("retained workflow address"));
                        }
                        drop(tx);
                        let bytes = self.read_ref(reference)?;
                        return bytes.starts_with(b"WFI1").then_some(()).ok_or_else(|| invalid("retained workflow role"));
                    }
                }
                read_workflow(&hash_hex::encode(&hash), &mut |key| {
                    let value = serde_json::json!(key);
                    let hash = super::hash(&value)?;
                    let exact = expected.filter(|ref_| ref_.hash == hash);
                    let (reference, raw) = self.record(&hash, exact)?;
                    Ok((wire(reference), raw))
                })?;
                Ok(())
            }

            pub(super) fn parts(&mut self, reference: RecordRef, size: [i64; 3]) -> Result<()> {
                read_project_named_parts(&reference, size, &mut |ref_| self.read_ref(*ref_))?;
                Ok(())
            }

            pub(super) fn index_recipe_role(&mut self, reference: RecordRef) -> Result<()> {
                let Some(role) = recipe_index::recipe_role(reference, &mut |wire| self.read(wire))? else { return Ok(()); };
                if !recipe_index::role_index_exists(self.conn, role)? {
                    let entries = recipe_index::read_role_items(role, &mut |wire| self.read(wire))?;
                    recipe_index::install_role_index(self.conn, role, entries)?;
                }
                Ok(())
            }

            pub(super) fn base_metadata(&mut self, reference: RecordRef, size: [i64; 3]) -> Result<()> {
                let metadata = parse_canonical_json(&self.read_ref(reference)?)?;
                if metadata["formatVersion"] != 3 || metadata["kind"] != "baseMetadata" {
                    return Err(invalid("base metadata role"));
                }
                if let Some(parts) = nullable(&metadata["parts"], 10)? { self.parts(parts, size)?; }
                if let Some(workflow) = nullable(&metadata["workflow"], 10)? {
                    self.workflow(workflow.hash, Some(workflow), true)?;
                }
                Ok(())
            }

            pub(super) fn step(&mut self, reference: RecordRef) -> Result<()> {
                let step = read_retained_history_step(&wire(reference), &mut |value| self.read(value))?;
                if let Some(delta) = &step.metadata().workflow {
                    self.workflow(delta.before, None, true)?;
                    self.workflow(delta.after, None, true)?;
                }
                Ok(())
            }

            pub(super) fn checkpoint(&mut self, reference: RecordRef) -> Result<()> {
                let checkpoint = read_history_checkpoint(&wire(reference), &mut |value| self.read(value))?;
                self.directory(address(checkpoint.page_directory())?)?;
                self.workflow(checkpoint.metadata().workflow, None, true)
            }
        }
    }
}

mod edit {
    //! Structural commit validation for v3 edits. The renderer is local and
    //! trusted, so only the size rules, the counter limits and the mutation
    //! whitelist remain. The expected-head CAS and receipts live in `session`.

    use rusqlite::Transaction;
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};

    use crate::library::project_store::canonical::{head_token, parse_canonical_json, validate_head, Commit};
    use crate::library::project_store::frames::{Hash, RecordRef};
    use crate::library::project_store::indexes::geometry::ProjectRecordGeometry;
    use crate::library::project_store::codec::heads::{
        ProjectHeadAuthority, ProjectHeadEdit, ProjectHeadEditMode, ProjectHeadEffectiveRefs, ProjectHeadWriteOrigin,
    };
    use crate::library::project_store::sides::slots::{is_strict_workflow_opening, PreparedProjectRecordSides};
    use crate::library::project_store::sides::workflow::WorkflowEvidence;
    use crate::library::project_store::frames::{RecordTime, Scope};
    use crate::library::MAX_GENERATION;

    type Result<T> = std::result::Result<T, String>;

    const DESCRIPTOR_TYPE: u16 = 10;
    const SCOPE_TAG: &str = "project.edit-scope@3";
    const MAX_SCOPE_BYTES: u32 = 4096;
    const MAX_DESCRIPTOR_BYTES: u32 = 4 * 1024 * 1024;
    // H1–H3 and the workflow build-volume limit, from agent-tools/build-limits.ts.
    const MAX_PLOT_AXIS: i64 = 768;
    const MAX_WORKFLOW_CELLS: u64 = 67_108_864;
    const AIR: &str = "minecraft:air";
    const SIZE_FIELDS: [&str; 3] = ["width", "height", "length"];
    /// Mutation kinds accepted by the v3 commit route.
    pub(in crate::library) const MUTATIONS: [&str; 8] = ["create", "replace", "append", "move", "update", "copy", "delete", "none"];

    pub(in crate::library) type Point = [i64; 3];
    pub(in crate::library) type PlotSize = [i64; 3]; // X/width, Y/height, Z/length

    fn invalid(field: &str) -> String { format!("Invalid project record commit: {field}") }

    fn require(ok: bool, field: &str) -> Result<()> { ok.then_some(()).ok_or_else(|| invalid(field)) }

    fn fields(value: &Value, required: &[&str], optional: &[&str]) -> bool {
        value.as_object().is_some_and(|object| {
            required.iter().all(|key| object.contains_key(*key))
                && object.keys().all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
        })
    }

    fn counter(value: &Value) -> Option<u64> { value.as_u64().filter(|&number| number <= MAX_GENERATION) }

    fn ref_address(value: &Value, limit: u32) -> Result<RecordRef> {
        let address: RecordRef = serde_json::from_value(value.clone()).map_err(|_| invalid("record address"))?;
        require(address.record_type == DESCRIPTOR_TYPE && (1..=limit).contains(&address.raw_bytes), "record address")?;
        address.validate()?;
        Ok(address)
    }

    fn descriptor(reference: &RecordRef, raw: &[u8], limit: u32) -> Result<Value> {
        require(reference.record_type == DESCRIPTOR_TYPE && (1..=limit).contains(&reference.raw_bytes)
            && raw.len() == reference.raw_bytes as usize, "record type or length")?;
        let actual: Hash = Sha256::new().chain_update(b"VSREC1").chain_update(DESCRIPTOR_TYPE.to_le_bytes()).chain_update(raw)
            .finalize().into();
        require(actual == reference.hash, "record hash")?;
        parse_canonical_json(raw)
    }

    fn axes(value: &Value, names: [&str; 3], minimum: u64) -> Result<[i64; 3]> {
        require(fields(value, &names, &[]), "axis fields")?;
        let mut result = [0; 3];
        for (axis, name) in names.into_iter().enumerate() {
            result[axis] = counter(&value[name]).filter(|&number| number >= minimum).ok_or_else(|| invalid("axis value"))? as i64;
        }
        Ok(result)
    }

    #[derive(Clone, Debug, PartialEq, Eq)]
    pub(in crate::library) struct ActiveWorkflow {
        pub(in crate::library) run_id: String,
        pub(in crate::library) run_version: u64,
        pub(in crate::library) archived: bool,
    }

    /// Measured local quantities. `available_bytes` is None when the volume does
    /// not report free space; SQLITE_FULL still rolls the transaction back.
    pub(in crate::library) struct StagedStats {
        pub(in crate::library) live_blocks: i64,
        pub(in crate::library) pages: i64,
        pub(in crate::library) visible_faces: i64,
        pub(in crate::library) entity_bytes: i64,
        pub(in crate::library) history_bytes: i64,
        pub(in crate::library) added_bytes: i64,
        pub(in crate::library) index_bytes: i64,
        pub(in crate::library) temporary_bytes: i64,
        pub(in crate::library) available_bytes: Option<i64>,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(in crate::library) struct LocalRefusal {
        pub(in crate::library) code: &'static str,
        pub(in crate::library) metric: &'static str,
        pub(in crate::library) actual: i128,
        pub(in crate::library) limit: i128,
    }

    fn refusal(code: &'static str, metric: &'static str, actual: impl Into<i128>, limit: impl Into<i128>) -> LocalRefusal {
        LocalRefusal { code, metric, actual: actual.into(), limit: limit.into() }
    }

    fn check_stats(stats: &StagedStats) -> std::result::Result<(), LocalRefusal> {
        let metrics = [
            ("liveBlocks", stats.live_blocks), ("pages", stats.pages), ("visibleFaces", stats.visible_faces),
            ("entityBytes", stats.entity_bytes), ("historyBytes", stats.history_bytes), ("addedBytes", stats.added_bytes),
            ("indexBytes", stats.index_bytes), ("temporaryBytes", stats.temporary_bytes),
        ];
        for (metric, value) in metrics.into_iter().chain(stats.available_bytes.map(|value| ("availableBytes", value))) {
            if !(0..=MAX_GENERATION as i64).contains(&value) {
                return Err(refusal("LOCAL_COUNTER", metric, value, if value < 0 { 0 } else { MAX_GENERATION }));
            }
        }
        let required = i128::from(stats.added_bytes) + i128::from(stats.index_bytes) + i128::from(stats.temporary_bytes);
        if required > i128::from(MAX_GENERATION) {
            return Err(refusal("LOCAL_COUNTER", "requiredBytes", required, MAX_GENERATION));
        }
        if let Some(available) = stats.available_bytes.filter(|&available| required > i128::from(available)) {
            return Err(refusal("LOCAL_SPACE", "availableBytes", required, available));
        }
        Ok(())
    }

    /// Counter limits and the mutation whitelist for one control against its prior head.
    pub(in crate::library) fn check_local(head: Option<&Value>, commit: &Commit, stats: &StagedStats,
        guard: Option<&ActiveWorkflow>) -> std::result::Result<(), LocalRefusal> {
        let mutation = &commit.as_value()["mutation"];
        let kind = mutation["kind"].as_str().filter(|kind| MUTATIONS.contains(kind))
            .ok_or_else(|| refusal("LOCAL_INTEGRITY", "mutation", 0, 1))?;
        let create = kind == "create";
        if head.is_none() != create {
            return Err(refusal("LOCAL_INTEGRITY", "head", head.is_some() as u8, (!create) as u8));
        }
        if let Some(head) = head {
            validate_head(head).map_err(|_| refusal("LOCAL_INTEGRITY", "head", 0, 1))?;
            let advances_revision = kind == "append" || (kind == "move" && mutation["cursor"] != head["cursor"]);
            let advances_generation = advances_revision || matches!(kind, "replace" | "delete");
            for (metric, advances) in [("generation", advances_generation), ("revision", advances_revision)] {
                if advances && counter(&head[metric]) == Some(MAX_GENERATION) {
                    return Err(refusal("LOCAL_COUNTER", metric, MAX_GENERATION + 1, MAX_GENERATION));
                }
            }
        }
        if guard.is_some_and(|run| run.run_id.is_empty() || !(1..=MAX_GENERATION).contains(&run.run_version)) {
            return Err(refusal("LOCAL_INTEGRITY", "guard", 0, 1));
        }
        if create && guard.is_some() { return Err(refusal("LOCAL_LOCK", "workflow", 1, 0)); }
        if kind == "replace" && head.is_some_and(|head| head["summary"]["archived"].as_bool() == Some(true)) {
            return Err(refusal("LOCAL_LOCK", "archived", 1, 0));
        }
        check_stats(stats)
    }

    /// The written origin and the live workflow slot at the observed head.
    #[derive(Clone, PartialEq, Eq)]
    pub(in crate::library) struct EditObservation {
        pub(in crate::library) origin: ProjectHeadWriteOrigin,
        pub(in crate::library) active_workflow: Option<ActiveWorkflow>,
    }

    impl EditObservation {
        pub(in crate::library) fn from_control(commit: &Commit, active_workflow: Option<ActiveWorkflow>) -> Result<Self> {
            let origin = match commit.as_value()["origin"].as_str() {
                Some("user") => ProjectHeadWriteOrigin::User,
                Some("agent") => ProjectHeadWriteOrigin::Agent,
                Some("workflow") => ProjectHeadWriteOrigin::Workflow,
                _ => return Err(invalid("origin")),
            };
            Ok(Self { origin, active_workflow })
        }

        fn active_run(&self) -> bool { self.active_workflow.as_ref().is_some_and(|run| !run.archived) }

        pub(in crate::library) fn head_authority(&self) -> ProjectHeadAuthority {
            ProjectHeadAuthority { origin: self.origin, replication_authorized: self.origin == ProjectHeadWriteOrigin::Workflow }
        }
    }

    #[derive(Clone, Copy)]
    pub(in crate::library) struct EditRequest<'a> {
        pub(in crate::library) commit: &'a Commit,
        pub(in crate::library) head: &'a Value,
    }

    pub(in crate::library) struct NativeResizeCheck<'a> {
        pub(in crate::library) project_id: &'a str,
        pub(in crate::library) op_id: &'a str,
        pub(in crate::library) prior: &'a Value,
        pub(in crate::library) target: PlotSize,
        pub(in crate::library) pin_id: &'a str,
        pub(in crate::library) now: RecordTime,
    }

    /// Shrinking must not drop retained history, parts, recipes or navigation.
    pub(in crate::library) trait NativeShrinkValidator {
        fn verify_shrink(&self, tx: &Transaction<'_>, scope: &Scope, check: NativeResizeCheck<'_>) -> Result<()>;
    }

    /// Scoped readers for one edit, plus the optional shrink check.
    pub(in crate::library) trait ProjectRecordEditBackend {
        fn workflow_opening(&self) -> Option<&PreparedProjectRecordSides> { None }
        fn observe(&mut self, request: EditRequest<'_>) -> Result<EditObservation>;
        fn read_staged(&mut self, request: EditRequest<'_>, reference: &RecordRef) -> Result<Vec<u8>>;
        fn read_prior(&mut self, request: EditRequest<'_>, reference: &RecordRef) -> Result<Vec<u8>>;
        fn verify_shrink(&mut self, request: EditRequest<'_>, target: PlotSize) -> Result<()>;
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum ScopeMode { Edit, ManualResize, WorkflowExpansion }

    struct BoundScope { mode: ScopeMode, permissions: Value }

    pub(in crate::library) struct VerifiedProjectRecordEdit {
        observed: EditObservation,
        intent: Value,
        permissions: Option<Value>,
        size: Value,
        mode: ProjectHeadEditMode,
        root: Value,
        replication_authorized: bool,
    }

    impl VerifiedProjectRecordEdit {
        pub(in crate::library) fn size(&self) -> &Value { &self.size }
        pub(in crate::library) fn mode(&self) -> ProjectHeadEditMode { self.mode }

        pub(in crate::library) fn head_authority(&self) -> ProjectHeadAuthority {
            ProjectHeadAuthority { origin: self.observed.origin, replication_authorized: self.replication_authorized }
        }

        pub(in crate::library) fn head_edit<'a>(&'a self, effective: ProjectHeadEffectiveRefs<'a>, attachments: &'a Value)
            -> Result<ProjectHeadEdit<'a>> {
            require(effective.current == &self.root, "effective root")?;
            Ok(ProjectHeadEdit { intent: &self.intent, size: &self.size, mode: self.mode,
                permissions: self.permissions.as_ref(), effective, attachments })
        }
    }

    fn strict(head: &Value) -> bool { head["summary"]["workflowMode"].as_str() == Some("strict_replication") }

    fn title_character_is_whitespace(ch: char) -> bool {
        // ECMAScript trim includes the BOM and excludes NEXT LINE.
        ch == '\u{feff}' || (ch.is_whitespace() && ch != '\u{85}')
    }

    fn read_edit_intent(request: EditRequest<'_>, backend: &mut dyn ProjectRecordEditBackend) -> Result<Value> {
        let reference = ref_address(&request.commit.as_value()["mutation"]["intent"], MAX_DESCRIPTOR_BYTES)?;
        let intent = descriptor(&reference, &backend.read_staged(request, &reference)?, MAX_DESCRIPTOR_BYTES)?;
        require(fields(&intent, &["formatVersion", "kind", "updated", "size", "permissions"], &["summary", "attachments"])
            && counter(&intent["formatVersion"]) == Some(3) && intent["kind"].as_str() == Some("editIntent")
            && counter(&intent["updated"]).is_some(), "edit intent fields")?;
        if let Some(patch) = intent.get("summary") {
            require(fields(patch, &[], &["title", "expandable", "sourceFormat", "origin", "archived", "workflowMode"]), "edit summary fields")?;
            require(patch.get("title").is_none_or(|value| value.as_str().is_some_and(|title| {
                !title.contains('\0') && !title.trim_matches(title_character_is_whitespace).is_empty()
            })), "edit title")?;
            let mut candidate = request.head.clone();
            for (key, value) in patch.as_object().expect("checked summary patch") {
                candidate["summary"][key.as_str()] = value.clone();
            }
            validate_head(&candidate)?;
        }
        if let Some(attachments) = intent.get("attachments").filter(|value| !value.is_null()) {
            ref_address(attachments, MAX_DESCRIPTOR_BYTES)?;
        }
        Ok(intent)
    }

    fn read_scope(request: EditRequest<'_>, backend: &mut dyn ProjectRecordEditBackend, intent: &Value) -> Result<Option<BoundScope>> {
        let permissions = &intent["permissions"];
        let append = request.commit.as_value()["mutation"]["kind"] == "append";
        if permissions.is_null() {
            require(!append && intent["size"]["kind"].as_str() == Some("keep"), "missing edit permissions")?;
            return Ok(None);
        }
        require(request.head["summary"]["archived"].as_bool() != Some(true), "archived project edit")?;
        require(fields(permissions, &["scope", "selectionRevision", "writeDomainRevision"], &[])
            && counter(&permissions["selectionRevision"]).is_some() && counter(&permissions["writeDomainRevision"]).is_some(),
            "edit permissions fields")?;
        let address = ref_address(&permissions["scope"], MAX_SCOPE_BYTES)?;
        let scope = descriptor(&address, &backend.read_staged(request, &address)?, MAX_SCOPE_BYTES)?;
        require(fields(&scope, &["tag", "sessionId", "mode", "selection", "writeRange"], &[])
            && scope["tag"].as_str() == Some(SCOPE_TAG), "edit scope fields or tag")?;
        let mode = match scope["mode"].as_str() {
            Some("edit") => ScopeMode::Edit,
            Some("manualResize") => ScopeMode::ManualResize,
            Some("workflowExpansion") => ScopeMode::WorkflowExpansion,
            _ => return Err(invalid("edit scope mode")),
        };
        Ok(Some(BoundScope { mode, permissions: json!({"scope": address, "selectionRevision": permissions["selectionRevision"],
            "writeDomainRevision": permissions["writeDomainRevision"]}) }))
    }

    fn check_strict(commit: &Commit, head: &Value, observed: &EditObservation, intent: &Value, opening: bool) -> Result<()> {
        use ProjectHeadWriteOrigin::{Agent, User, Workflow};
        let append = commit.as_value()["mutation"]["kind"] == "append";
        let keep = intent["size"]["kind"].as_str() == Some("keep");
        let origin = observed.origin;
        let gated = origin == Workflow && observed.active_run();
        require(!strict(head) || (origin != Agent && (!(append || !keep) || origin == User || gated)), "strict replication")?;
        if let Some(mode) = intent["summary"].get("workflowMode").filter(|mode| *mode != &head["summary"]["workflowMode"]) {
            require(!append && keep && (origin == User || ((gated || opening) && mode == "strict_replication")), "workflow mode change")?;
        }
        Ok(())
    }

    fn inside(extent: PlotSize, at: Point) -> bool { (0..3).all(|axis| (0..extent[axis]).contains(&at[axis])) }

    fn fits(value: PlotSize, available: PlotSize) -> bool { (0..3).all(|axis| value[axis] <= available[axis]) }

    fn bind_workflow(head: &Value, workflow: Option<&WorkflowEvidence>) -> Result<()> {
        let expected = &head["refs"]["workflow"];
        match workflow {
            Some(state) => require(state.records.first() == Some(&ref_address(expected, MAX_DESCRIPTOR_BYTES)?), "pinned workflow reference"),
            None => require(expected.is_null(), "missing pinned workflow state"),
        }
    }

    fn resize_eligible(head: &Value, observed: &EditObservation, workflow: Option<&WorkflowEvidence>) -> Result<()> {
        require(!strict(head) && !observed.active_run(), "strict replication or active run prevents resize")?;
        if let Some(state) = workflow {
            let metadata = &state.metadata;
            require(metadata.get("shellLock").is_none() && metadata.get("scopeLock").is_none() && state.ownership.is_empty()
                && metadata["interior"]["permits"].as_array().is_none_or(Vec::is_empty), "workflow protection prevents resize")?;
        }
        Ok(())
    }

    fn validate_extent(request: EditRequest<'_>, backend: &mut dyn ProjectRecordEditBackend, target: PlotSize) -> Result<()> {
        let reference = ref_address(&request.head["refs"]["baseMetadata"], MAX_DESCRIPTOR_BYTES)?;
        let value = descriptor(&reference, &backend.read_prior(request, &reference)?, MAX_DESCRIPTOR_BYTES)?;
        require(fields(&value, &["formatVersion", "kind", "title", "origin", "parts", "workflow"], &[])
            && counter(&value["formatVersion"]) == Some(3) && value["kind"].as_str() == Some("baseMetadata"), "base metadata role")?;
        let origin = value["origin"].as_array().filter(|axes| axes.len() == 3).ok_or_else(|| invalid("geometric origin"))?;
        let max = MAX_GENERATION as i64;
        require(origin.iter().zip(target).all(|(value, span)| value.as_i64().is_some_and(|start| {
            (-max..=max).contains(&start) && start + (span - 1) <= max
        })), "geometric extent")
    }

    /// Derive the plot extent from the verified net writes, bounded by `limit`.
    fn derive_extent(geometry: &ProjectRecordGeometry<'_>, limit: PlotSize) -> Result<PlotSize> {
        let old = geometry.prior_size;
        let mut extent = old;
        for (before, after) in geometry.before_writes().zip(geometry.net_writes()) {
            let at = after.position;
            require(before.position == at && before != after && inside(limit, at)
                && (before.state == AIR || inside(old, at)), "verified cell or plot bound")?;
            if after.state == AIR {
                require(before.state != AIR && after.entity.is_none(), "invalid erase")?;
                continue;
            }
            for (axis, coordinate) in at.into_iter().enumerate() {
                extent[axis] = extent[axis].max(coordinate + 1);
            }
        }
        Ok(extent)
    }

    fn edit_size<'a>(head: &Value, change: &'a Value) -> Result<(PlotSize, PlotSize, &'a str)> {
        let old = axes(&head["summary"]["size"], SIZE_FIELDS, 1)?;
        let kind = change["kind"].as_str().ok_or_else(|| invalid("size intent kind"))?;
        if kind == "keep" {
            require(fields(change, &["kind"], &[]), "keep size shape")?;
            return Ok((old, old, kind));
        }
        require(matches!(kind, "grow" | "resize") && fields(change, &["kind", "before", "after"], &[])
            && axes(&change["before"], SIZE_FIELDS, 1)? == old, "size intent before")?;
        let target = axes(&change["after"], SIZE_FIELDS, 1)?;
        require(target != old && fits(target, old.map(|axis| axis.max(MAX_PLOT_AXIS)))
            && (kind != "grow" || fits(old, target)), "size declaration")?;
        Ok((old, target, kind))
    }

    fn verify_size(request: EditRequest<'_>, backend: &mut dyn ProjectRecordEditBackend, observed: &EditObservation,
        scope: Option<&BoundScope>, intent: &Value, geometry: Option<&ProjectRecordGeometry<'_>>,
        workflow: Option<&WorkflowEvidence>) -> Result<(PlotSize, ProjectHeadEditMode)> {
        use ProjectHeadEditMode::{Grow, Keep, ManualResize, WorkflowExpansion};
        let append = request.commit.as_value()["mutation"]["kind"] == "append";
        let (old, target, kind) = edit_size(request.head, &intent["size"])?;
        require(geometry.is_some() == append, "append geometry or update with step")?;
        if let Some(geometry) = geometry {
            require(geometry.prior_root == request.head["refs"]["current"] && geometry.prior_size == old
                && geometry.target_size == target && geometry.step().reference() == &request.commit.as_value()["mutation"]["step"],
                "geometry, head or step binding")?;
        }
        bind_workflow(request.head, workflow)?;
        let mode = match (kind, scope.map(|scope| scope.mode), geometry) {
            ("keep", None | Some(ScopeMode::Edit), None) => Keep,
            ("keep" | "grow", Some(ScopeMode::Edit), Some(geometry)) => {
                let grow = kind == "grow";
                let mut limit = old;
                if grow {
                    require(observed.origin != ProjectHeadWriteOrigin::Workflow
                        && request.head["summary"]["expandable"].as_bool() == Some(true), "growth origin or fixed plot")?;
                    resize_eligible(request.head, observed, workflow)?;
                    limit = old.map(|axis| axis.max(MAX_PLOT_AXIS));
                }
                let derived = derive_extent(geometry, limit)?;
                require(derived == target && (!grow || derived != old), "growth plan or kept size")?;
                if grow { Grow } else { Keep }
            }
            ("resize", Some(ScopeMode::ManualResize), None) => {
                require(observed.origin != ProjectHeadWriteOrigin::Workflow, "manual resize origin")?;
                resize_eligible(request.head, observed, workflow)?;
                if !fits(old, target) { backend.verify_shrink(request, target)?; }
                ManualResize
            }
            ("resize", Some(ScopeMode::WorkflowExpansion), Some(geometry)) => {
                let volume = target.into_iter().try_fold(1_u64, |volume, axis| volume.checked_mul(axis as u64));
                require(observed.active_run() && fits(old, target) && geometry.net_writes().len() == 0
                    && volume.is_some_and(|cells| cells <= MAX_WORKFLOW_CELLS), "workflow expansion")?;
                WorkflowExpansion
            }
            _ => return Err(invalid("size mode or missing scope")),
        };
        if mode != Keep { validate_extent(request, backend, target)?; }
        Ok((target, mode))
    }

    /// Validate an append or update against its pinned prior head: size rules,
    /// strict-replication policy and the edit intent shape.
    pub(in crate::library) fn validate_commit(commit: &Commit, head: &Value, geometry: Option<&ProjectRecordGeometry<'_>>,
        workflow: Option<&WorkflowEvidence>, backend: &mut dyn ProjectRecordEditBackend) -> Result<VerifiedProjectRecordEdit> {
        let request = EditRequest { commit, head };
        let control = commit.as_value();
        require(matches!(control["mutation"]["kind"].as_str(), Some("append" | "update"))
            && head["id"] == control["projectId"] && head_token(head)? == control["expected"], "edit mutation or expected head")?;
        let observed = backend.observe(request)?;
        let intent = read_edit_intent(request, backend)?;
        let scope = read_scope(request, backend, &intent)?;
        let opening = is_strict_workflow_opening(commit, &intent) && backend.workflow_opening().is_some_and(|sides| {
            let active = observed.active_workflow.as_ref().map(|run| (run.run_id.as_str(), run.run_version, run.archived));
            sides.matches_strict_opening(commit, active)
        });
        check_strict(commit, head, &observed, &intent, opening)?;
        let (size, mode) = verify_size(request, backend, &observed, scope.as_ref(), &intent, geometry, workflow)?;
        let root = geometry.map_or(&head["refs"]["current"], |facts| &facts.root);
        let replication_authorized = opening || observed.origin == ProjectHeadWriteOrigin::Workflow;
        Ok(VerifiedProjectRecordEdit { observed, intent,
            permissions: scope.map(|scope| scope.permissions), size: json!({"width": size[0], "height": size[1], "length": size[2]}),
            mode, root: root.clone(), replication_authorized })
    }

    /// Basic free-space check before publication. SQLite reports SQLITE_FULL and
    /// rolls back if the volume fills anyway.
    pub(in crate::library) fn available_bytes(path: &std::path::Path) -> Option<i64> {
        super::super::disk::available(path).and_then(|bytes| i64::try_from(bytes).ok())
    }
}

pub(in crate::library) use edit::*;


