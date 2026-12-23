//! SQLite-backed v3 project record store.

pub(in crate::library) mod canonical;
mod candidate;
pub(in crate::library) mod codec;
pub(in crate::library) mod commit;
pub(in crate::library) mod frames;
pub(in crate::library) mod indexes;
pub(in crate::library) mod maintenance;
pub(in crate::library) mod schema;
pub(in crate::library) mod session;
pub(in crate::library) mod sides;
mod sites;
mod disk;

pub(in crate::library) mod migration;
pub(in crate::library) mod agent;
mod agent_unit;
mod import;

use std::path::Path;
use std::sync::{Arc, Mutex};
use serde_json::Value;
use tauri::ipc::InvokeBody;
use super::Library;
pub(super) use bridge::MAX_MESSAGE_BYTES;
pub(super) use session::check_main;
use session::{trusted_document, DocumentGeneration};
use records::RecordRoute;

type Result<T> = std::result::Result<T, String>;
const UNAVAILABLE: &str = "Native project route is unavailable";
const BAD_ENVELOPE: &str = "Invalid native project library command envelope";

struct MessageBudget(usize);

impl std::io::Write for MessageBudget {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.checked_sub(bytes.len()).ok_or_else(|| std::io::Error::other(BAD_ENVELOPE))?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
}

fn check_budget(body: &Value) -> Result<()> {
    serde_json::to_writer(MessageBudget(MAX_MESSAGE_BYTES), body).map_err(|_| BAD_ENVELOPE.into())
}

pub(super) fn records_envelope(body: &InvokeBody) -> Result<Value> {
    let InvokeBody::Json(body) = body else { return Err(BAD_ENVELOPE.into()); };
    let object = body.as_object().filter(|object| object.len() == 1).ok_or(BAD_ENVELOPE)?;
    let request = object.get("request").filter(|request| request.is_object()).ok_or(BAD_ENVELOPE)?;
    check_budget(body)?;
    Ok(request.clone())
}

pub(super) fn commit_envelope(body: &InvokeBody) -> Result<Value> {
    let InvokeBody::Json(value) = body else { return Err(BAD_ENVELOPE.into()); };
    check_budget(value)?;
    let object = value.as_object().ok_or(BAD_ENVELOPE)?;
    if !value["projectRecordCommit"].is_string()
        || object.keys().any(|key| !matches!(key.as_str(), "projectRecordCommit" | "retainSuccessor" | "snapshotSource" | "draftSource" | "siteUnit" | "siteProposal"))
        || object.contains_key("draftSource") && object.contains_key("snapshotSource") {
        return Err(BAD_ENVELOPE.into());
    }
    Ok(value.clone())
}

#[derive(Default)]
struct Binding {
    epoch: DocumentGeneration,
    closed: bool,
    database: Option<Arc<live::LiveDatabase>>,
    document_trusted: bool,
    document: Option<Arc<live::LiveDocument>>,
}

#[derive(Default)]
pub(crate) struct RecordRuntime(Mutex<Binding>);

impl RecordRuntime {
    pub(crate) fn open_app_data(&self, path: &Path) -> Result<Library> {
        let (database, library) = live::LiveDatabase::open(path)?;
        let mut state = self.0.lock().map_err(|_| UNAVAILABLE)?;
        if state.closed || state.database.is_some() { return Err(UNAVAILABLE.into()); }
        state.database = Some(database);
        Ok(library)
    }

    pub(crate) fn page_started(&self, url: &url::Url, dev: Option<&url::Url>) {
        self.reset_page(false, trusted_document(url, dev));
    }

    pub(super) fn document(&self) -> Result<Arc<live::LiveDocument>> {
        let mut state = self.0.lock().map_err(|_| UNAVAILABLE)?;
        if state.closed || !state.document_trusted { return Err(UNAVAILABLE.into()); }
        if let Some(document) = &state.document { return Ok(Arc::clone(document)); }
        let document = live::LiveDocument::new(state.database.as_ref().cloned().ok_or(UNAVAILABLE)?);
        state.document = Some(Arc::clone(&document));
        Ok(document)
    }

    pub(crate) fn reset(&self, permanent: bool) {
        self.reset_page(permanent, false);
    }

    fn reset_page(&self, permanent: bool, document_trusted: bool) {
        let document = {
            let mut state = self.0.lock().unwrap_or_else(|poison| poison.into_inner());
            if state.epoch.advance().is_none() { state.closed = true; }
            state.closed |= permanent;
            state.document_trusted = document_trusted && !state.closed;
            let document = state.document.take();
            if let Some(document) = &document { document.stop(); }
            document
        };
        if document.is_some() {
            tauri::async_runtime::spawn_blocking(move || drop(document));
        }
    }
}

mod live {
    use std::collections::HashMap;
    use std::path::Path;
    use std::sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex, OnceLock};
    use std::time::Duration;

    use rusqlite::{Connection, TransactionBehavior};
    use serde_json::{json, Value};

    use crate::library::{database_error as db, project_store::frames::live::{self as catalog, ProjectRoute}, Library};
    use super::frames::paths::{app_root, check_optional};
    use super::migration::VerifiedDatabase;
    use super::commit::install_schema;
    use super::bridge::MAX_MESSAGE_BYTES;
    use super::{migration_route::{MigrationRoute, LEGACY_DB}, RecordRoute, Result, BAD_ENVELOPE, UNAVAILABLE};

    const PRINCIPAL: &str = "native-local-studio";
    const MAINTENANCE_WAIT: Duration = Duration::from_secs(60);

    pub(super) struct LiveDatabase {
        gate: Mutex<()>,
        database: Arc<VerifiedDatabase>,
    }

    impl LiveDatabase {
        pub(super) fn open(data: &Path) -> Result<(Arc<Self>, Library)> {
            let path = app_root(data)?;
            for filename in [LEGACY_DB, "archivox-2-projects.sqlite3-wal", "archivox-2-projects.sqlite3-shm",
                "archivox-2-projects.sqlite3-journal", "archivox-2-projects.v2-recovery.sqlite3"] {
                check_optional(&path.join(filename))?;
            }
            let library = Library::open_app_data(&path).map_err(db)?;
            let database = Arc::new(VerifiedDatabase::open(&path)?);
            let mut conn = database.connection()?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db)?;
            install_schema(&tx)?;
            tx.commit().map_err(db)?;
            Ok((Arc::new(Self { gate: Mutex::new(()), database }), library))
        }

        fn check(&self) -> Result<()> {
            self.database.check_files()
        }
    }

    pub(in crate::library) struct LiveDocument {
        database: Arc<LiveDatabase>,
        active: Arc<AtomicBool>,
        publication: Arc<Mutex<()>>,
        data: Mutex<Option<LiveSession>>,
        maintenance: OnceLock<std::thread::Thread>,
    }

    impl LiveDocument {
        pub(super) fn new(database: Arc<LiveDatabase>) -> Arc<Self> {
            Arc::new(Self { database, active: Arc::new(AtomicBool::new(true)), publication: Arc::new(Mutex::new(())),
                data: Mutex::new(None), maintenance: OnceLock::new() })
        }

        pub(super) fn stop(&self) {
            let _publication = self.publication.lock().unwrap_or_else(|poison| poison.into_inner());
            self.active.store(false, Ordering::Release);
            if let Some(thread) = self.maintenance.get() { thread.unpark(); }
        }

        fn check(&self) -> Result<()> {
            if !self.active.load(Ordering::Acquire) { return Err(UNAVAILABLE.into()); }
            self.database.check()
        }

        fn session<T>(self: &Arc<Self>, action: impl FnOnce(&mut LiveSession) -> Result<T>) -> Result<T> {
            let _scheduler = self.database.gate.lock().map_err(|_| UNAVAILABLE)?;
            self.check()?;
            let mut slot = self.data.lock().map_err(|_| UNAVAILABLE)?;
            if slot.is_none() {
                let session = LiveSession::open(&self.database, Arc::clone(&self.active), Arc::clone(&self.publication))?;
                self.check()?;
                let weak = Arc::downgrade(self);
                let worker = std::thread::Builder::new().name("native-project-maintenance".into()).spawn(move || loop {
                    std::thread::park_timeout(MAINTENANCE_WAIT);
                    let Some(document) = weak.upgrade() else { break; };
                    if !document.active.load(Ordering::Acquire) { break; }
                    document.idle();
                }).map_err(super::frames::paths::io)?;
                self.maintenance.get_or_init(|| worker.thread().clone());
                *slot = Some(session);
            }
            let result = action(slot.as_mut().ok_or(UNAVAILABLE)?);
            self.check()?;
            result
        }

        fn idle(&self) {
            let Ok(_scheduler) = self.database.gate.try_lock() else { return; };
            let Ok(mut slot) = self.data.try_lock() else { return; };
            if self.check().is_ok() {
                if let Some(session) = slot.as_mut() {
                    if let Err(error) = session.records.maintain() { eprintln!("Native project maintenance: {error}"); }
                }
            }
        }

        pub(in crate::library) fn records(self: &Arc<Self>, request: Value) -> Result<Value> {
            self.session(|session| session.dispatch(&self.database.database, &self.publication, request, &|| self.check()))
        }

        pub(in crate::library) fn commit(self: &Arc<Self>, envelope: Value) -> Result<Value> {
            self.session(|session| session.records.commit(envelope))
        }

        pub(in crate::library) fn with_records<T>(self: &Arc<Self>, action: impl FnOnce(&mut RecordRoute) -> Result<T>) -> Result<T> {
            self.session(|session| action(&mut session.records))
        }

        /// Pin the selected descriptor through publication. Decoding runs once
        /// in Studio, with the same project-file codec as the browser.
        pub(in crate::library) fn capture_import(self: &Arc<Self>, streams: &crate::project_stream::ProjectStreams,
            request: Value) -> Result<Value> {
            if request["version"] != 3 || request["op"] != "captureImport" { return Err(BAD_ENVELOPE.into()); }
            let selected = streams.selected_reader(request["handle"].as_str().ok_or(BAD_ENVELOPE)?)?;
            self.with_records(|route| {
                route.bind_import(&request, selected)?;
                Ok(Value::Null)
            })
        }
    }

    struct LiveSession {
        catalog: Connection,
        records: RecordRoute,
        migrations: HashMap<String, MigrationRoute>,
    }

    impl LiveSession {
        fn open(data: &LiveDatabase, active: Arc<AtomicBool>, publication: Arc<Mutex<()>>) -> Result<Self> {
            let catalog = data.database.connection()?;
            let records = RecordRoute::open_live(Arc::clone(&data.database), PRINCIPAL, active, publication)?;
            Ok(Self { catalog, records, migrations: HashMap::new() })
        }

        fn dispatch(&mut self, database: &VerifiedDatabase, publication: &Mutex<()>, request: Value,
            active: &dyn Fn() -> Result<()>) -> Result<Value> {
            if request["version"].as_u64() != Some(3) { return Err(BAD_ENVELOPE.into()); }
            match request["op"].as_str() {
                Some("listHeads") => {
                    if request.as_object().is_none_or(|body| body.len() != 3) { return Err(BAD_ENVELOPE.into()); }
                    let after = request.get("after").ok_or(BAD_ENVELOPE)?;
                    let after = if after.is_null() { None } else { Some(catalog::project_id(after)?) };
                    catalog::list_page(&self.catalog, after)
                }
                Some("migration") => self.migrate(database, publication, request, active),
                Some("readHead") => self.read_head(request),
                _ => self.records.dispatch(request),
            }
        }

        fn read_head(&mut self, request: Value) -> Result<Value> {
            if request.as_object().is_none_or(|body| body.len() != 3) { return Err(BAD_ENVELOPE.into()); }
            let id = catalog::project_id(&request["projectId"])?;
            match catalog::route(&self.catalog, id)? {
                ProjectRoute::Live { .. } | ProjectRoute::Tombstone { .. } => {
                    self.records.dispatch(request)
                }
                ProjectRoute::Vacant | ProjectRoute::Legacy => Ok(Value::Null),
            }
        }

        fn migrate(&mut self, database: &VerifiedDatabase, publication: &Mutex<()>, request: Value,
            active: &dyn Fn() -> Result<()>) -> Result<Value> {
            let id = catalog::project_id(&request["projectId"])?.to_owned();
            let action = request["action"].as_str().ok_or(BAD_ENVELOPE)?;
            let route = catalog::route(&self.catalog, &id)?;
            let migrated = matches!(route, ProjectRoute::Live { migrated: true } | ProjectRoute::Tombstone { migrated: true });
            if route != ProjectRoute::Legacy && !(migrated && matches!(action, "receipt" | "switch" | "readStamp")) {
                return Err(UNAVAILABLE.into());
            }
            let read_stamp = action == "readStamp";
            let switching = action == "switch";
            if !self.migrations.contains_key(&id) {
                self.migrations.insert(id.clone(), MigrationRoute::open_live(database, PRINCIPAL, &id)?);
            }
            let bridge = self.migrations.get_mut(&id).ok_or(UNAVAILABLE)?;
            let reply = bridge.dispatch_live(request, active, publication);
            if migrated || (switching && reply.is_ok()) { self.migrations.remove(&id); }
            let reply = reply?;
            if migrated && read_stamp {
                return Ok(json!({"sourceKey":reply["sourceKey"],"authority":"other","head":null,
                    "run":{"primaryKey":null,"byProjectVersion":null,"byReplayGuard":null}}));
            }
            if serde_json::to_vec(&reply).map_err(|_| BAD_ENVELOPE)?.len() > MAX_MESSAGE_BYTES {
                return Err(BAD_ENVELOPE.into());
            }
            Ok(reply)
        }
    }
}

mod migration_route {
    use std::sync::Mutex;

    use serde_json::Value;

    use super::migration::{MigrationAction, MigrationAuthority, MigrationLibrary, VerifiedDatabase};
    use super::migration::bridge::{MigrationBridgeSession, MigrationTiming};
    use super::migration::verify::GeneralMigrationVerifier;
    use super::{Result, UNAVAILABLE};

    pub(super) const LEGACY_DB: &str = "archivox-2-projects.sqlite3";

    struct Grant {
        principal: String,
        project: String,
    }

    impl MigrationAuthority for Grant {
        fn authorize(&self, principal: &str, project_id: &str, _action: MigrationAction) -> Result<()> {
            if principal == self.principal && project_id == self.project { Ok(()) }
            else { Err(UNAVAILABLE.into()) }
        }
    }

    pub(super) struct MigrationRoute {
        session: MigrationBridgeSession,
        grant: Grant,
    }

    impl MigrationRoute {
        pub(super) fn open_live(database: &VerifiedDatabase, principal: &str, project: &str) -> Result<Self> {
            let grant = Grant { principal: principal.into(), project: project.into() };
            let session = MigrationBridgeSession::bind(&grant, principal, project, || MigrationLibrary::reopen(database))?;
            Ok(Self { session, grant })
        }

        pub(super) fn dispatch_live(&mut self, request: Value, cancel: &dyn Fn() -> Result<()>,
            publication: &Mutex<()>) -> Result<Value> {
            let mut verifier = GeneralMigrationVerifier::new(cancel);
            self.session.invoke(request, &self.grant, &MigrationTiming::now, cancel, &mut verifier,
                |library, access, verified, now| {
                    let _publication = publication.lock().map_err(|_| UNAVAILABLE)?;
                    cancel()?;
                    library.switch_authority(access, verified, now)
                })
        }
    }
}

mod records {
    use std::collections::HashMap;
    use std::sync::{atomic::AtomicBool, Arc, Mutex};

    use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
    use serde_json::{json, Value};

    use crate::library::{database_error as db, project_store::canonical::Commit};
    use super::frames::live::{self as catalog, ProjectRoute};
    use super::migration::VerifiedDatabase;
    use super::frames::Hash;
    use super::bridge::{self as bridge, RecordSession};
    use super::commit::{CommitCapture, NativeCommitFacts, NativeRecordCommit, SourceCapture};
    use super::{commit::NativeShrinkValidator, session::{self, ProjectLocks}};
    use super::maintenance::MaintenanceRun;
    use super::frames::{self as store, PinSnapshot, RecordTime, Scope, Stage};
    use super::{side_ipc as sides, Result, UNAVAILABLE};
    use crate::project_stream::SelectedReader;

    mod guidance {
        use super::{catalog, db, store, Connection, Hash, ProjectRoute, RecordRoute, Result, Scope,
            TransactionBehavior, Value, UNAVAILABLE};
        use crate::library::{guidance::{self, LiveAction}, project_store::canonical::validate_head,
            project_store::sides::active_workflow};
        use serde::Deserialize;
        use std::sync::atomic::Ordering;

        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Stamp {
            head: Value,
            run_version: Option<u64>,
        }

        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Request {
            version: u8,
            op: String,
            project_id: String,
            stamp: Stamp,
            action: LiveAction,
        }

        pub(super) fn install(conn: &mut Connection) -> Result<Hash> {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db)?;
            let id = store::project_database_id(&tx)?;
            guidance::install_schema(&tx)?;
            tx.commit().map_err(db)?;
            Ok(id)
        }

        pub(super) fn dispatch(route: &mut RecordRoute, request: Value) -> Result<Value> {
            let Request { version, op, project_id, stamp, action } = serde_json::from_value(request).map_err(|_| "Invalid guidance request")?;
            if version != 3 || op != "guidance" { return Err("Invalid guidance request".into()); }
            catalog::project_id(&Value::String(project_id.clone()))?;
            validate_head(&stamp.head)?;
            if stamp.head["id"] != project_id || stamp.head["summary"]["archived"] == true ||
                !matches!(catalog::route(&route.writer, &project_id)?, ProjectRoute::Live { .. }) {
                return Err("工程不存在或已归档。".into());
            }
            let live = &route.live;
            let reading = action.is_read();
            let behavior = if reading { TransactionBehavior::Deferred } else { TransactionBehavior::Immediate };
            let tx = route.writer.transaction_with_behavior(behavior).map_err(db)?;
            let scope = Scope::new(&project_id, &route.principal)?;
            let raw = store::read_head(&tx, &scope)?.ok_or("工程不存在或已归档。")?;
            let head: Value = serde_json::from_str(&raw).map_err(|_| "Invalid guidance project head")?;
            let run_version = active_workflow(&tx, &project_id)?.map(|run| run.run_version);
            if head != stamp.head || run_version != stamp.run_version { return Err("工程或工作流已改变，请重新读取配置。".into()); }
            let result = action.execute(&tx, &project_id)?;
            let _publication = live.publication.lock().map_err(|_| UNAVAILABLE)?;
            if !route.active.load(Ordering::Acquire) { return Err(UNAVAILABLE.into()); }
            live.verified.check_files()?;
            tx.commit().map_err(db)?;
            Ok(result)
        }
    }


    type Key = (String, String);
    const CAPABILITY: &str = "Native project stage, pin or operation capture is unavailable";
    const MAINTENANCE_ROWS: u64 = 4096;

    fn key(project: &str, op: &str) -> (String, String) { (project.to_owned(), op.to_owned()) }

    fn id<'a>(value: &'a Value, field: &str) -> Result<&'a str> {
        value[field].as_str().ok_or_else(|| CAPABILITY.into())
    }

    fn take_successor_flag(value: &mut Value, fields: usize) -> Result<bool> {
        let body = value.as_object_mut().ok_or(CAPABILITY)?;
        let retain = match body.remove("retainSuccessor") {
            None => false,
            Some(Value::Bool(true)) => true,
            _ => return Err(CAPABILITY.into()),
        };
        if body.len() != fields { return Err(CAPABILITY.into()); }
        Ok(retain)
    }

    struct Pin {
        project: String,
        expires: i64,
        handoff: Option<Key>,
    }

    #[derive(Default)]
    pub(super) struct Registry {
        leases: HashMap<String, Stage>,
        pins: HashMap<String, Pin>,
    }

    impl Registry {
        pub(super) fn check_lookup_pin(&self, pin: &str, project: &str, now: RecordTime) -> Result<()> {
            if self.pins.get(pin).is_some_and(|owner| owner.project == project && owner.expires > now.millis() && owner.handoff.is_none()) {
                Ok(())
            } else { Err(CAPABILITY.into()) }
        }

        fn stage(&self, request: &Value) -> Result<&Stage> {
            let stage = self.leases.get(id(&request["lease"], "stageId")?).ok_or(CAPABILITY)?;
            if json!(stage) != request["lease"] { return Err(CAPABILITY.into()); }
            Ok(stage)
        }

        fn prune(&mut self, now: RecordTime) {
            self.pins.retain(|_, pin| pin.expires > now.millis());
            self.leases.retain(|_, lease| lease.expires_at > now.millis());
        }
    }

    pub(in crate::library) struct RecordRoute {
        bridge: Option<RecordSession>,
        pub(in crate::library) writer: Connection,
        pub(super) principal: String,
        pub(super) registry: Registry,
        pub(super) active: Arc<AtomicBool>,
        pub(super) sides: sides::SideRuntime,
        pub(super) agent: super::agent::State,
        pub(super) resources: super::resources::State,
        imports: HashMap<Key, SelectedReader>,
        locks: ProjectLocks,
        live: Live,
    }

    struct Live {
        verified: Arc<VerifiedDatabase>,
        publication: Arc<Mutex<()>>,
    }

    struct PlanInputs<'a> {
        active: &'a AtomicBool,
        live: &'a Live,
        selected: Option<&'a SelectedReader>,
        stage: Option<&'a Stage>,
        pin: Option<String>,
        source: Option<&'a SourceCapture>,
        draft: Option<Arc<super::import::DraftCopy>>,
        unit: Option<super::agent_unit::Proof>,
        proposal: Option<super::sites::proposal::Proof>,
        unit_commit: Option<(&'a str, &'a Value)>,
    }

    impl NativeCommitFacts for PlanInputs<'_> {
        fn capture(&self, _: &rusqlite::Transaction<'_>, _: &Scope, _: &Commit) -> Result<CommitCapture> {
            Ok(CommitCapture { lease: self.stage.ok_or(CAPABILITY)?.clone(), pin_id: self.pin.clone(), source: self.source.cloned() })
        }

        fn shrink(&self) -> Option<&dyn NativeShrinkValidator> { Some(&super::import::shrink::ShrinkValidator) }

        fn draft_copy(&self, _: &Commit) -> Option<Arc<super::import::DraftCopy>> { self.draft.clone() }

        fn commit_publication(&self, tx: rusqlite::Transaction<'_>) -> Result<()> {
            let _lock = self.live.publication.lock().map_err(|_| UNAVAILABLE)?;
            if !self.active.load(std::sync::atomic::Ordering::Acquire) { return Err(UNAVAILABLE.into()); }
            self.live.verified.check_files()?;
            if let Some((principal, control)) = self.unit_commit {
                if let Some(proposal) = &self.proposal {
                    proposal.publish(&tx, principal, control)?;
                } else {
                    super::agent_unit::deny_unproved(&tx, principal, control, self.unit.is_some())?;
                    if let Some(proof) = &self.unit { proof.publish_commit(&tx, principal)?; }
                }
            }
            let commit = || tx.commit().map_err(db);
            match self.selected {
                Some(source) => source.with_current(commit),
                None => commit(),
            }
        }
    }

    impl RecordRoute {
        pub(super) fn open_live(database: Arc<VerifiedDatabase>, principal: &str, active: Arc<AtomicBool>,
            publication: Arc<Mutex<()>>) -> Result<Self> {
            let mut writer = database.connection()?;
            guidance::install(&mut writer)?;
            super::resources::install_schema(&writer)?;
            let bridge = RecordSession::new(database.connection()?, principal)?;
            Ok(Self { bridge: Some(bridge), writer, principal: principal.into(), active,
                registry: Default::default(), sides: Default::default(), agent: Default::default(),
                resources: Default::default(), live: Live { verified: database, publication },
                imports: HashMap::new(), locks: Default::default() })
        }

        fn check_target(&self, project: &str) -> Result<()> {
            if catalog::route(&self.writer, project)? == ProjectRoute::Legacy { return Err(CAPABILITY.into()); }
            Ok(())
        }

        pub(super) fn bind_import(&mut self, request: &Value, selected: SelectedReader) -> Result<()> {
            let operation = key(catalog::project_id(&request["projectId"])?, catalog::project_id(&request["opId"])?);
            selected.recheck()?;
            self.imports.retain(|_, source| source.recheck().is_ok());
            if self.imports.contains_key(&operation) { return Err(CAPABILITY.into()); }
            self.imports.insert(operation, selected);
            Ok(())
        }

        fn check_import(&self, project: &str, op: &str) -> Result<()> {
            if let Some(guard) = self.imports.get(&key(project, op)) { guard.recheck()?; }
            Ok(())
        }

        fn forward(&mut self, request: Value) -> Result<Value> {
            let retain = request["retainSuccessor"] == true;
            let mut request = request;
            let recovering = if request["op"] == "recover" {
                take_successor_flag(&mut request, 3)?;
                Some(super::canonical::decode_commit(id(&request, "control")?.as_bytes())?)
            } else { None };
            if let Some(input) = &recovering {
                self.check_target(id(input.as_value(), "projectId")?)?;
                if retain { self.prepare_successor(input, id(input.as_value(), "projectId")?)?; }
            }
            let facts = PlanInputs { active: &self.active, live: &self.live, selected: None,
                stage: None, pin: None, source: None, draft: None, unit: None, proposal: None, unit_commit: None };
            let mut planner = NativeRecordCommit::new(&self.principal, &mut self.writer, &facts);
            planner.retain_successor(retain);
            let reply = bridge::dispatch(self.bridge.as_mut().ok_or(UNAVAILABLE)?, &mut planner, request);
            let issued = planner.take_successor();
            if let Some(input) = recovering { self.finish_successor(&input, reply, issued) } else { reply }
        }

        pub(super) fn dispatch(&mut self, request: Value) -> Result<Value> {
            if request["version"] != 3 { return Err(super::BAD_ENVELOPE.into()); }
            if sides::handles(request["op"].as_str()) { return sides::dispatch(self, request); }
            let transfer = request["transferId"].as_str().map(str::to_owned);
            let result = self.dispatch_checked(request);
            if let (Err(_), Some(transfer)) = (&result, transfer) {
                // Keep the bridge's transfer error fence even when the local
                // capability check rejected the request before bridge dispatch.
                let _ = self.forward(json!({"version":3,"op":"cancelTransfer","transferId":transfer}));
            }
            result
        }

        pub(super) fn commit_side_view(&mut self, target: &sides::ViewTarget, file: std::fs::File, expires: i64) -> Result<bool> {
            let live = &self.live;
            let tx = self.writer.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db)?;
            let saved = sides::save_view_in(&tx, &self.principal, target, file)?;
            let _publication = live.publication.lock().map_err(|_| UNAVAILABLE)?;
            if !self.active.load(std::sync::atomic::Ordering::Acquire) || RecordTime::now()?.millis() >= expires {
                return Err(UNAVAILABLE.into());
            }
            live.verified.check_files()?;
            if saved { tx.commit().map_err(db)?; }
            Ok(saved)
        }

        fn dispatch_checked(&mut self, request: Value) -> Result<Value> {
            match request["op"].as_str() {
                Some("site") => self.site_request(request),
                Some("agentEditor" | "agentRetire" | "agentFileEffect") => super::agent::dispatch(self, &request),
                Some("siteUnitEvidence") => super::agent_unit::read_evidence(self, &request),
                Some("desktopResources") => super::resources::dispatch(self, request),
                Some("receiptResult" | "supersededResize" | "agentRequestDigest" | "readAgentEvidence") =>
                    super::receipt_result::dispatch(self, request),
                Some("guidance") => guidance::dispatch(self, request),
                Some("lookupBaseRecipe" | "lookupCurrentRecipe" | "lookupRetainedMarker" | "hasNodeId") =>
                    super::lookups::dispatch(self, request),
                Some("beginStage") => {
                    let project = id(&request, "projectId")?;
                    self.check_target(project)?;
                    self.check_import(project, id(&request, "opId")?)?;
                    self.issue(request)
                }
                Some("renewStage" | "seal" | "stageRefs" | "stagePart") => {
                    let lease = self.registry.stage(&request)?;
                    self.check_import(&lease.project_id, &lease.op_id)?;
                    if request["op"] == "renewStage" { self.issue(request) } else { self.forward(request) }
                }
                Some("cancelStage") => {
                    let lease = self.registry.stage(&request)?.clone();
                    let reply = self.forward(request)?;
                    self.clear(&lease.stage_id, &key(&lease.project_id, &lease.op_id));
                    Ok(reply)
                }
                Some("pin") => {
                    let project = id(&request, "projectId")?.to_owned();
                    let reply = self.forward(request)?;
                    let pin = reply.as_str().ok_or(CAPABILITY)?;
                    self.register_pin(pin, project)?;
                    Ok(reply)
                }
                Some("renewPin") if request.get("successor").is_some() => self.claim_successor(request),
                Some("renewPin") => {
                    let pin = id(&request, "pin")?.to_owned();
                    let project = self.registry.pins.get(&pin).filter(|row| row.handoff.is_none()).ok_or(CAPABILITY)?.project.clone();
                    let reply = self.forward(request)?;
                    self.register_pin(&pin, project)?;
                    Ok(reply)
                }
                Some("readPart" | "readWorkflowPart") => {
                    self.registry.pins.get(id(&request, "pin")?).filter(|row| row.handoff.is_none()).ok_or(CAPABILITY)?;
                    self.forward(request)
                }
                Some("release") => {
                    let pin = id(&request, "pin")?.to_owned();
                    let reply = self.forward(request)?;
                    self.registry.pins.remove(&pin);
                    Ok(reply)
                }
                Some("collect") => self.collect_request(&request),
                _ => self.forward(request),
            }
        }

        fn site_request(&mut self, request: Value) -> Result<Value> {
            use super::sites::{self, Request};
            let request = sites::request(request)?;
            let Request::Publish { update } = request else { return sites::query(&mut self.writer, request); };
            let stage = &update.lease;
            if self.registry.leases.get(&stage.stage_id) != Some(stage) { return Err(CAPABILITY.into()); }
            let event = update.creation.as_ref().map(|creation| {
                super::agent::site_creation_event(self, creation).map(|event| (event, creation))
            }).transpose()?;
            let unit = update.site_unit.clone().map(|wire| super::agent_unit::Proof::new(self, wire)).transpose()?;
            let tx = self.writer.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db)?;
            if let Some(proof) = &unit {
                sites::verify_checkout(&tx, &self.principal, &update, proof, RecordTime::now()?)?;
            }
            let name = event.as_ref().map(|(event, creation)| event.registered_name(&tx, &self.principal, creation)).transpose()?;
            sites::publish(&tx, &self.principal, &update, RecordTime::now()?, name, unit.is_some())?;
            let _publication = self.live.publication.lock().map_err(|_| UNAVAILABLE)?;
            if !self.active.load(std::sync::atomic::Ordering::Acquire) { return Err(UNAVAILABLE.into()); }
            self.live.verified.check_files()?;
            if let Some((event, _)) = event { event.check_live()?; }
            if let Some(proof) = unit { proof.check_live()?; }
            tx.commit().map_err(db)?;
            self.registry.leases.remove(&stage.stage_id);
            Ok(Value::Null)
        }

        fn clear(&mut self, stage: &str, operation: &Key) {
            self.registry.leases.remove(stage);
            self.imports.remove(operation);
        }

        fn collect_request(&mut self, request: &Value) -> Result<Value> {
            // Preserve the bridge DTO while always using a disk-backed TEMP
            // collector instead of the publishing connection's in-memory TEMP.
            if request.as_object().is_none_or(|row| row.len() != 3) || request["version"].as_u64() != Some(3) {
                return Err("Invalid v3 project record request".into());
            }
            let limit = request["maxRecords"].as_u64().ok_or("Invalid v3 project record request")?;
            let run = self.collect(limit)?;
            Ok(json!(run.swept.map_or(0, |(physical, _)| physical.records)))
        }

        fn issue(&mut self, request: Value) -> Result<Value> {
            let reply = self.forward(request)?;
            let stage: Stage = serde_json::from_value(reply.clone()).map_err(|_| CAPABILITY)?;
            self.registry.leases.insert(stage.stage_id.clone(), stage);
            Ok(reply)
        }

        fn register_pin(&mut self, id: &str, project: String) -> Result<()> {
            let principal = self.principal.as_str();
            let expires = self.writer.query_row("SELECT expires_at FROM project_pins WHERE pin_id=?1 AND project_id=?2 AND principal=?3",
                params![id, project, principal], |row| row.get::<_, i64>(0)).optional().map_err(db)?.ok_or(CAPABILITY)?;
            self.registry.pins.insert(id.to_owned(), Pin { project, expires, handoff: None });
            Ok(())
        }

        fn prepare_successor(&mut self, input: &Commit, project: &str) -> Result<()> {
            let control = input.as_value();
            if control["expected"].is_null() || control["next"]["id"] != project ||
                control["next"]["summary"]["archived"] == true ||
                !matches!(control["mutation"]["kind"].as_str(), Some("append" | "move" | "update")) {
                return Err(CAPABILITY.into());
            }
            self.bridge.as_mut().ok_or(UNAVAILABLE)?.check_pin_capacity()
        }

        fn finish_successor(&mut self, input: &Commit, reply: Result<Value>, issued: Option<PinSnapshot>) -> Result<Value> {
            let Some(pin) = issued else { return reply; };
            let control = input.as_value();
            let project = id(control, "projectId")?;
            let handoff = key(id(control, "opId")?, id(control, "digest")?);
            let principal = self.principal.as_str().to_owned();
            let scope = Scope::new(project, &principal)?;
            let result = (|| {
                let mut reply = reply?;
                if !matches!(reply["status"].as_str(), Some("committed" | "replayed" | "confirmed")) ||
                    !self.active.load(std::sync::atomic::Ordering::Acquire) { return Err(CAPABILITY.into()); }
                self.bridge.as_mut().ok_or(UNAVAILABLE)?.adopt_successor(project, &principal, &pin)?;
                let replaced: Vec<_> = self.registry.pins.iter().filter(|(_, old)| old.project == project && old.handoff.as_ref() == Some(&handoff))
                    .map(|(id, _)| id.clone()).collect();
                self.registry.pins.insert(pin.pin_id.clone(), Pin { project: project.to_owned(), expires: pin.expires_at,
                    handoff: Some(handoff) });
                reply["readerPin"] = json!(pin.pin_id);
                for old in replaced { self.release_commit_pin(Some(old)); }
                Ok(reply)
            })();
            if result.is_err() {
                self.registry.pins.remove(&pin.pin_id);
                let _ = store::release_pin(&mut self.writer, &scope, &pin.pin_id);
            }
            result
        }

        fn claim_successor(&mut self, request: Value) -> Result<Value> {
            if !self.active.load(std::sync::atomic::Ordering::Acquire) || request["version"] != 3 ||
                request.as_object().is_none_or(|body| body.len() != 4) { return Err(CAPABILITY.into()); }
            let pin = id(&request, "pin")?;
            let claim = &request["successor"];
            if claim.as_object().is_none_or(|body| body.len() != 3) { return Err(CAPABILITY.into()); }
            let project = id(claim, "projectId")?;
            let refs_digest = id(claim, "refsDigest")?;
            let now = RecordTime::now()?;
            if !self.registry.pins.get(pin).is_some_and(|row| row.handoff.is_some() && row.project == project && row.expires > now.millis()) {
                return Err(CAPABILITY.into());
            }
            let scope = Scope::new(project, &self.principal)?;
            let tx = self.writer.transaction().map_err(db)?;
            let snapshot = store::pin_snapshot(&tx, &scope, pin, now)?;
            let head: Value = serde_json::from_str(&snapshot.head).map_err(|_| CAPABILITY)?;
            if head["refsDigest"] != refs_digest || super::canonical::head_token(&head)? != claim["expected"] {
                return Err(CAPABILITY.into());
            }
            self.registry.pins.get_mut(pin).ok_or(CAPABILITY)?.handoff = None;
            Ok(Value::Null)
        }

        pub(super) fn commit(&mut self, mut envelope: Value) -> Result<Value> {
            let encoded = id(&envelope, "projectRecordCommit")?;
            let input = super::canonical::decode_commit(encoded.as_bytes())?;
            let control = input.as_value();
            let project = id(control, "projectId")?;
            let op = id(control, "opId")?;
            let operation = key(project, op);
            let lock = self.locks.get(project)?;
            let _held = ProjectLocks::hold(&lock)?;
            self.check_target(project)?;
            let fields = envelope.as_object_mut().ok_or(CAPABILITY)?;
            let draft_source = fields.remove("draftSource");
            let snapshot_source = fields.remove("snapshotSource");
            let unit = fields.remove("siteUnit").map(|wire| super::agent_unit::Proof::new(self, wire)).transpose()?;
            let proposal = fields.remove("siteProposal").map(|wire| super::sites::proposal::Proof::new(self, wire, control)).transpose()?;
            if let Some(proof) = &unit {
                if draft_source.is_some() { return Err(CAPABILITY.into()); }
                proof.check_commit(control, snapshot_source.as_ref().and_then(|source| source.get("site")), snapshot_source.as_ref())?;
            }
            let retain = take_successor_flag(&mut envelope, 1)?;
            let proposal_stage = if let Some(proof) = &proposal {
                let stage = proof.stage();
                if retain || unit.is_some() || draft_source.is_some() || snapshot_source.is_some() ||
                    self.registry.leases.get(&stage.stage_id) != Some(stage) {
                    return Err(CAPABILITY.into());
                }
                Some(stage.stage_id.clone())
            } else { None };
            if retain { self.prepare_successor(&input, project)?; }
            let stage_id = id(&control["seal"], "stageId")?;
            let fresh = {
                let tx = self.writer.transaction().map_err(db)?;
                session::decide(&tx, &self.principal, &input)? == session::Decision::Ready
            };
            if proposal.is_some() && !fresh { return Err(CAPABILITY.into()); }
            let mut pin = None;
            let mut draft = None;
            let mut source = None;
            if fresh {
                self.check_import(project, op)?;
                if let Some(creation) = control.get("creation") {
                    if legacy_creation(&self.writer, id(creation, "opId")?)? { return Ok(json!({"status":"opIdReused"})); }
                }
                if let Some(wire) = draft_source {
                    let original = serde_json::from_value(wire).map_err(|_| CAPABILITY)?;
                    let stage = self.registry.leases.get(stage_id).ok_or(CAPABILITY)?;
                    let tx = self.writer.transaction().map_err(db)?;
                    let (copy, snapshot) = super::import::draft_copy(&tx, &self.principal, &original, stage, control)?;
                    draft = Some(Arc::new(copy));
                    source = Some(snapshot);
                } else if let Some(mut wire) = snapshot_source {
                    let stage = self.registry.leases.get(stage_id).ok_or(CAPABILITY)?;
                    let tx = self.writer.transaction().map_err(db)?;
                    // A local Unit is already pinned by the Site head. External imports still need an open selection.
                    if let Some(site) = wire.as_object_mut().and_then(|fields| fields.remove("site")) {
                        if !control["expected"].is_null() || wire.get("mode").is_none()
                            || !super::sites::has_manifest(&tx, id(&site, "id")?, id(&site, "manifest")?)? {
                            return Err(CAPABILITY.into());
                        }
                    } else if wire.get("mode").is_some() && !self.imports.contains_key(&operation) {
                        return Err(CAPABILITY.into());
                    }
                    source = Some(super::import::snapshot_source(&tx, &self.principal, stage, control, wire)?);
                }
                if !control["expected"].is_null() {
                    let scope = Scope::new(project, &self.principal)?;
                    let expected = serde_json::from_value(control["expected"].clone()).map_err(|_| CAPABILITY)?;
                    pin = Some(store::pin_head(&mut self.writer, &scope, &expected,
                        RecordTime::now()?.millis() + 120_000, RecordTime::now)?.pin_id);
                }
            }
            let facts = PlanInputs { active: &self.active, live: &self.live, selected: self.imports.get(&operation),
                stage: self.registry.leases.get(stage_id), pin: pin.clone(), source: source.as_ref(), draft, unit,
                proposal, unit_commit: fresh.then_some((&self.principal, control)) };
            let mut planner = NativeRecordCommit::new(&self.principal, &mut self.writer, &facts);
            planner.retain_successor(retain);
            let reply = bridge::dispatch_commit(self.bridge.as_mut().ok_or(UNAVAILABLE)?, &mut planner, envelope);
            let issued = planner.take_successor();
            if reply.as_ref().is_ok_and(|reply| reply["status"] == "committed") {
                if let Some(stage) = proposal_stage { self.registry.leases.remove(&stage); }
            }
            if let Some(pin) = pin {
                store::release_pin(&mut self.writer, &Scope::new(project, &self.principal)?, &pin)?;
            }
            if reply.as_ref().is_ok_and(|reply| matches!(reply["status"].as_str(), Some("committed" | "replayed"))) {
                self.clear(stage_id, &operation);
            }
            self.finish_successor(&input, reply, issued)
        }

        fn release_commit_pin(&mut self, pin: Option<String>) {
            if let Some(pin) = pin {
                let _ = self.dispatch(json!({"version":3,"op":"release","pin":pin}));
            }
        }

        pub(super) fn maintain(&mut self) -> Result<Option<MaintenanceRun>> {
            self.bridge.as_mut().ok_or(UNAVAILABLE)?.retire_idle()?;
            let now = RecordTime::now()?;
            self.registry.prune(now);
            self.imports.retain(|_, source| source.recheck().is_ok());
            self.sides.prune(now);
            self.agent.prune(now.millis());
            self.collect(MAINTENANCE_ROWS).map(Some)
        }

        fn collect(&mut self, limit: u64) -> Result<MaintenanceRun> {
            bridge::collect_scheduled(&mut self.writer, limit)
        }
    }

    impl Drop for RecordRoute {
        fn drop(&mut self) {
            if let Some(bridge) = self.bridge.take() {
                if let Err(error) = bridge.close() { eprintln!("Isolated project session teardown: {error}"); }
            }
        }
    }

    fn legacy_creation(conn: &Connection, op: &str) -> Result<bool> {
        conn.query_row("SELECT EXISTS(SELECT 1 FROM project_creation_receipts WHERE op_id=?1)", [op], |row| row.get(0)).map_err(db)
    }
}

pub(in crate::library) mod bridge {
    //! Main-owned transport for the isolated v3 record database.
    //! The command owner binds the state to an authenticated native session and
    //! serializes dispatch, including the separate semantic commit entry point.

    use std::collections::HashMap;
    use std::time::{Instant, SystemTime, UNIX_EPOCH};

    use rusqlite::{params, Connection};
    use serde::Serialize;
    use serde_json::{json, Value};

    use super::canonical::{decode_commit, encode_receipt, validate_expected, validate_stage, Commit};
    use super::frames::{hash_hex, Hash, RecordRef};
    use super::maintenance::{self as maintenance, MaintenanceRun};
    use super::session::{CreationDecision, CreationKey, RecoveryDecision};
    use super::frames::{self as records, Expected, RecordTime, Scope, Stage};
    use crate::library::{database_error as db, MAX_GENERATION};

    mod transfer {
        use std::collections::{HashMap, VecDeque};
        use std::time::{Duration, Instant};

        use base64::{engine::general_purpose::STANDARD, Engine as _};
        use rusqlite::Connection;
        use serde::Serialize;
        use serde_json::Value;

        use crate::library::project_store::frames::{Hash, RecordRef, HEADER_BYTES, MAX_FRAME_BYTES};
        use crate::library::project_store::frames::{self as records, Scope, Stage};
        use crate::library::database_error as db;
        use super::wire::{reply, PART_BYTES};
        use super::Clock;

        pub(super) const MAX_ACTIVE: usize = 8;
        const MAX_RECENT: usize = 16;
        pub(super) const IDLE: Duration = Duration::from_secs(30);
        const PREFIX_BYTES: usize = 4;
        const MIN_TOTAL: usize = PREFIX_BYTES + HEADER_BYTES;
        const MAX_TOTAL: usize = PREFIX_BYTES + MAX_FRAME_BYTES;
        const BAD_PART: &str = "Project record transfer part is out of sequence or changed";

        pub(super) fn valid_id(id: &str) -> bool {
            let bytes = id.as_bytes();
            bytes.len() == 36 && bytes[14] == b'4' && matches!(bytes[19], b'8' | b'9' | b'a' | b'b')
                && bytes.iter().enumerate().all(|(index, &byte)| match index {
                    8 | 13 | 18 | 23 => byte == b'-',
                    _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
                })
        }

        #[derive(Clone, Debug, Eq, PartialEq)]
        pub(super) enum Lookup {
            Reference(RecordRef),
            Workflow(Hash),
        }

        #[derive(Clone, Debug, Eq, PartialEq)]
        pub(super) enum Binding {
            Stage(Stage),
            Read { pin: String, lookup: Lookup },
        }

        #[derive(Clone, Copy, PartialEq)]
        pub(super) struct Position {
            pub seq: usize,
            pub total: Option<usize>,
            pub offset: usize,
        }

        pub(super) struct Part {
            pub id: String,
            pub binding: Binding,
            pub position: Position,
            pub data: Option<Vec<u8>>,
        }

        impl Part {
            fn validate(&self) -> Result<(), String> {
                let Position { seq, total, offset } = self.position;
                if !valid_id(&self.id) || seq > offset || offset >= MAX_TOTAL
                    || total.is_some_and(|total| !(MIN_TOTAL..=MAX_TOTAL).contains(&total) || offset >= total)
                {
                    return Err(BAD_PART.into());
                }
                if let Binding::Read { lookup: Lookup::Reference(reference), .. } = &self.binding {
                    reference.validate()?;
                }
                Ok(())
            }

            fn first(&self) -> bool {
                self.position.seq == 0 && self.position.offset == 0 && match &self.binding {
                    Binding::Stage(_) => self.position.total.is_some(),
                    Binding::Read { .. } => self.position.total.is_none(),
                }
            }
        }

        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct PartReply<'a> {
            transfer_id: &'a str,
            seq: usize,
            total: usize,
            offset: usize,
            next_offset: usize,
            #[serde(skip_serializing_if = "Option::is_none")]
            data: Option<String>,
        }

        struct LastPart {
            position: Position,
            total: usize,
            data: Vec<u8>,
            replayed: bool,
        }

        impl LastPart {
            fn next_offset(&self) -> usize { self.position.offset + self.data.len() }

            fn reply(&self, part: &Part) -> Result<Value, String> {
                reply(PartReply {
                    transfer_id: &part.id, seq: self.position.seq, total: self.total,
                    offset: self.position.offset, next_offset: self.next_offset(),
                    data: part.data.is_none().then(|| STANDARD.encode(&self.data)),
                })
            }

            fn replay(&mut self, part: &Part) -> Result<Value, String> {
                if self.replayed || self.position != part.position
                    || part.data.as_ref().is_some_and(|bytes| *bytes != self.data)
                {
                    return Err(BAD_PART.into());
                }
                self.replayed = true;
                self.reply(part)
            }
        }

        enum Frame {
            Upload { total: usize, bytes: Vec<u8> },
            Download(Vec<u8>),
        }

        impl Frame {
            fn total(&self) -> usize {
                match self {
                    Self::Upload { total, .. } => *total,
                    Self::Download(bytes) => bytes.len(),
                }
            }

            fn part(&mut self, part: &Part, storage: &mut Storage<'_>) -> Result<LastPart, String> {
                let total = self.total();
                let offset = part.position.offset;
                let data = match (self, &part.binding, &part.data) {
                    (Self::Upload { bytes, .. }, Binding::Stage(lease), Some(data)) => {
                        if offset + data.len() > total { return Err(BAD_PART.into()); }
                        bytes.extend_from_slice(data);
                        if let Some(prefix) = bytes.get(..PREFIX_BYTES) {
                            let span = u32::from_le_bytes(prefix.try_into().unwrap()) as usize;
                            if span != total - PREFIX_BYTES { return Err("Invalid project record span prefix".into()); }
                        }
                        if bytes.len() == total {
                            records::stage_records(storage.connection, storage.scope, lease, bytes, storage.clock.record())?;
                        }
                        data.clone()
                    }
                    (Self::Download(bytes), Binding::Read { .. }, None) => {
                        let end = (offset + PART_BYTES).min(total);
                        bytes.get(offset..end).ok_or(BAD_PART)?.to_vec()
                    }
                    _ => return Err(BAD_PART.into()),
                };
                Ok(LastPart { position: part.position, total, data, replayed: false })
            }
        }

        pub(super) struct Storage<'a> {
            pub connection: &'a mut Connection,
            pub scope: &'a Scope,
            pub clock: Clock,
        }

        impl Storage<'_> {
            /// Inspect the exact live owner before serving any part, including cached replies.
            fn check(&mut self, binding: &Binding) -> Result<bool, String> {
                match binding {
                    Binding::Stage(lease) => {
                        let (live, seal) = records::recover_stage(self.connection, self.scope,
                            &lease.stage_id, &lease.op_id, self.clock.record())?;
                        if live != *lease { return Err("Project stage lease changed".into()); }
                        Ok(seal.is_none())
                    }
                    Binding::Read { pin, .. } => {
                        let tx = self.connection.transaction().map_err(db)?;
                        records::pin_snapshot(&tx, self.scope, pin, self.clock.refresh()?)?;
                        Ok(true)
                    }
                }
            }

            fn open(&mut self, part: &Part) -> Result<Frame, String> {
                match &part.binding {
                    Binding::Stage(_) => {
                        let total = part.position.total.ok_or(BAD_PART)?;
                        Ok(Frame::Upload { total, bytes: Vec::with_capacity(total) })
                    }
                    Binding::Read { pin, lookup } => {
                        let tx = self.connection.transaction().map_err(db)?;
                        let now = self.clock.refresh()?;
                        let (reference, raw) = match lookup {
                            Lookup::Reference(reference) => (*reference, records::read_pin_record(&tx, self.scope, pin, reference, now)?),
                            Lookup::Workflow(hash) => records::lookup_pin_workflow(&tx, self.scope, pin, hash, now)?,
                        };
                        records::pin_snapshot(&tx, self.scope, pin, self.clock.refresh()?)?;
                        Ok(Frame::Download(codec_zero(reference, raw)))
                    }
                }
            }
        }

        // SQLite has already verified hash, type, raw length and membership. Re-encode
        // the physical transport only, leaving the address and raw bytes unchanged.
        fn codec_zero(reference: RecordRef, raw: Vec<u8>) -> Vec<u8> {
            let span = HEADER_BYTES as u32 + reference.raw_bytes;
            let mut frame = Vec::with_capacity(PREFIX_BYTES + span as usize);
            frame.extend_from_slice(&span.to_le_bytes());
            frame.extend_from_slice(&reference.record_type.to_le_bytes());
            frame.extend_from_slice(&[0; 6]);
            let len = u64::from(reference.raw_bytes).to_le_bytes();
            frame.extend_from_slice(&len);
            frame.extend_from_slice(&len);
            frame.extend_from_slice(&reference.hash);
            frame.extend_from_slice(&raw);
            frame
        }

        struct Active {
            binding: Binding,
            frame: Frame,
            last: LastPart,
            touched: Instant,
        }

        struct Recent {
            id: String,
            final_part: Option<(Binding, LastPart, Instant)>,
        }

        #[derive(Default)]
        pub(super) struct Transfers {
            active: HashMap<String, Active>,
            recent: VecDeque<Recent>,
        }

        impl Transfers {
            pub(super) fn advance(&mut self, part: Part, storage: &mut Storage<'_>) -> Result<Value, String> {
                part.validate()?;
                let usable = storage.check(&part.binding)?;
                if let Some(entry) = self.recent.iter_mut().find(|entry| entry.id == part.id) {
                    let (binding, last, _) = entry.final_part.as_mut().ok_or(BAD_PART)?;
                    if *binding != part.binding { return Err(BAD_PART.into()); }
                    return last.replay(&part);
                }
                if !usable { return Err("Project stage is sealed".into()); }

                let touched = storage.clock.monotonic;
                let mut frame = match self.active.remove(&part.id) {
                    Some(mut active) => {
                        if active.binding != part.binding { return Err(BAD_PART.into()); }
                        if active.last.position.seq == part.position.seq {
                            let reply = active.last.replay(&part)?;
                            active.touched = touched;
                            self.active.insert(part.id, active);
                            return Ok(reply);
                        }
                        let expected = Position { seq: active.last.position.seq + 1, total: Some(active.frame.total()),
                            offset: active.last.next_offset() };
                        if part.position != expected { return Err(BAD_PART.into()); }
                        active.frame
                    }
                    None if !part.first() => return Err(BAD_PART.into()),
                    None if self.active.len() >= MAX_ACTIVE => return Err("Project record transfer limit reached".into()),
                    None => storage.open(&part)?,
                };
                let last = frame.part(&part, storage)?;
                let reply = last.reply(&part)?;
                if last.next_offset() == frame.total() {
                    self.remember(Recent { id: part.id, final_part: Some((part.binding, last, touched)) });
                } else {
                    self.active.insert(part.id, Active { binding: part.binding, frame, last, touched });
                }
                Ok(reply)
            }

            fn remember(&mut self, entry: Recent) {
                if self.recent.len() == MAX_RECENT { self.recent.pop_front(); }
                self.recent.push_back(entry);
            }

            pub(super) fn retire(&mut self, id: &str) {
                self.active.remove(id);
                if let Some(entry) = self.recent.iter_mut().find(|entry| entry.id == id) {
                    entry.final_part = None;
                } else {
                    self.remember(Recent { id: id.into(), final_part: None });
                }
            }

            pub(super) fn prune(&mut self, now: Instant, live: impl Fn(&Binding) -> bool) {
                let expired = |binding: &Binding, touched| now.saturating_duration_since(touched) >= IDLE || !live(binding);
                let stale: Vec<_> = self.active.iter().filter(|(_, transfer)| expired(&transfer.binding, transfer.touched))
                    .map(|(id, _)| id.clone()).collect();
                for entry in &mut self.recent {
                    if entry.final_part.as_ref().is_some_and(|(binding, _, touched)| expired(binding, *touched)) {
                        entry.final_part = None;
                    }
                }
                for id in stale { self.retire(&id); }
            }
        }
    }

    mod wire {
        use std::io::{self, Write};

        use base64::{engine::general_purpose::STANDARD, Engine as _};
        use serde::{Deserialize, Deserializer};
        use serde_json::Value;

        use crate::library::project_store::canonical::validate_expected;
        use crate::library::project_store::frames::{hash_hex, Hash, RecordRef};
        use crate::library::project_store::frames::{Expected, Stage};

        pub(in crate::library) const MAX_MESSAGE_BYTES: usize = 1024 * 1024;
        pub(super) const PART_BYTES: usize = 512 * 1024;
        const BAD_REQUEST: &str = "Invalid v3 project record request";

        #[derive(Clone, Copy, Deserialize)]
        #[serde(transparent)]
        pub(super) struct WireHash(#[serde(with = "hash_hex")] pub Hash);

        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        pub(super) struct CreationKey {
            pub op_id: String,
            pub request_digest: WireHash,
        }

        #[derive(Deserialize)]
        #[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
        pub(super) enum Request {
            ReadHead { project_id: String },
            Pin { project_id: String, #[serde(deserialize_with = "expected")] expected: Expected },
            RenewPin { pin: String },
            Release { pin: String },
            BeginStage { project_id: String, op_id: String, expires_at: i64 },
            RenewStage { lease: Stage, expires_at: i64 },
            CancelStage { lease: Stage },
            Seal { lease: Stage, delta: WireHash },
            StageRefs { lease: Stage, #[serde(deserialize_with = "nullable")] after: Option<WireHash> },
            Collect { max_records: u64 },
            Receipt { project_id: String, op_id: String },
            CreationReceipt { key: CreationKey },
            Recover { control: String },
            StagePart { lease: Stage, transfer_id: String, seq: usize, total: usize, offset: usize, data: String },
            ReadPart {
                pin: String, transfer_id: String, seq: usize,
                #[serde(deserialize_with = "nullable")] total: Option<usize>, offset: usize,
                #[serde(rename = "ref")] reference: RecordRef,
            },
            ReadWorkflowPart {
                pin: String, transfer_id: String, seq: usize,
                #[serde(deserialize_with = "nullable")] total: Option<usize>, offset: usize, hash: WireHash,
            },
            CancelTransfer { transfer_id: String },
        }

        fn nullable<'de, D: Deserializer<'de>, T: Deserialize<'de>>(input: D) -> Result<Option<T>, D::Error> {
            Option::deserialize(input)
        }

        fn expected<'de, D: Deserializer<'de>>(input: D) -> Result<Expected, D::Error> {
            let value = Value::deserialize(input)?;
            validate_expected(&value).map_err(serde::de::Error::custom)?;
            serde_json::from_value(value).map_err(serde::de::Error::custom)
        }

        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        pub(super) struct CommitRequest {
            pub project_record_commit: String,
        }

        impl Request {
            pub(super) fn parse(mut request: Value) -> Result<Self, String> {
                check_message(&request)?;
                let version = request.as_object_mut().and_then(|object| object.remove("version"));
                if version.as_ref().and_then(Value::as_u64) != Some(3) {
                    return Err(BAD_REQUEST.into());
                }
                serde_json::from_value(request).map_err(|_| BAD_REQUEST.into())
            }
        }

        impl CommitRequest {
            pub(super) fn parse(request: Value) -> Result<Self, String> {
                check_message(&request)?;
                serde_json::from_value(request).map_err(|_| BAD_REQUEST.into())
            }
        }

        struct MessageBudget(usize);

        impl Write for MessageBudget {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                self.0 = self.0.checked_sub(bytes.len()).ok_or_else(|| io::Error::other("message exceeds 1 MiB"))?;
                Ok(bytes.len())
            }

            fn flush(&mut self) -> io::Result<()> { Ok(()) }
        }

        pub(super) fn check_message(value: &Value) -> Result<(), String> {
            serde_json::to_writer(MessageBudget(MAX_MESSAGE_BYTES), value)
                .map_err(|_| "V3 project record message exceeds 1 MiB".into())
        }

        pub(super) fn reply(value: impl serde::Serialize) -> Result<Value, String> {
            let value = serde_json::to_value(value).map_err(|_| "Invalid v3 project record reply")?;
            check_message(&value)?;
            Ok(value)
        }

        pub(super) fn decode_part(data: &str) -> Result<Vec<u8>, String> {
            if data.is_empty() || data.len() > PART_BYTES.div_ceil(3) * 4 {
                return Err("Invalid project record part size".into());
            }
            let bytes = STANDARD.decode(data).map_err(|_| "Invalid project record part base64")?;
            if bytes.len() > PART_BYTES || STANDARD.encode(&bytes) != data {
                return Err("Invalid project record part base64 or size".into());
            }
            Ok(bytes)
        }
    }


    use transfer::{Binding, Lookup, Part, Position, Storage, Transfers};
    use wire::{reply, CommitRequest, Request};

    pub(in crate::library) const PIN_MS: i64 = 120_000;
    const MAX_PINS: usize = 64;
    const STAGE_PAGE: i64 = 256;
    const COLLECT_BATCH: u32 = 4096;
    const NO_PIN: &str = "Project pin is missing, expired, or outside this session";

    pub(in crate::library) use wire::MAX_MESSAGE_BYTES;

    pub(in crate::library) struct ProjectAccess<'a> {
        pub(in crate::library) project_id: &'a str,
        pub(in crate::library) scope: &'a Scope,
    }

    pub(in crate::library) enum CommitOutcome {
        Committed { receipt: Value },
        Replayed { receipt: Value },
        Conflict { current: Value },
        OpIdReused,
        Invalid { message: String },
    }

    /// Publication and replay run in SQLite, independently of the transport.
    pub(in crate::library) trait RecordSemantics {
        fn receipt(&mut self, conn: &mut Connection, access: ProjectAccess<'_>, op_id: &str, now: RecordTime)
            -> Result<Option<Value>, String>;
        fn creation_receipt(&mut self, conn: &mut Connection, key: CreationKey<'_>, now: RecordTime)
            -> Result<CreationDecision, String>;
        fn recover(&mut self, conn: &mut Connection, access: ProjectAccess<'_>, input: &Commit, now: RecordTime)
            -> Result<RecoveryDecision, String>;
        fn commit(&mut self, conn: &mut Connection, access: ProjectAccess<'_>, input: &Commit, now: RecordTime)
            -> Result<CommitOutcome, String>;
    }

    #[derive(Clone, Copy)]
    struct Clock {
        millis: i64,
        record: RecordTime,
        monotonic: Instant,
    }

    impl Clock {
        fn now() -> Result<Self, String> {
            let wall = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| "Invalid v3 record clock")?;
            let millis = i64::try_from(wall.as_millis()).map_err(|_| "Invalid v3 record clock")?;
            Ok(Self { millis, record: RecordTime::now()?, monotonic: Instant::now() })
        }

        fn record(self) -> RecordTime { self.record }

        fn refresh(self) -> Result<RecordTime, String> {
            RecordTime::now()
        }

        fn pin_deadline(self) -> Result<i64, String> {
            let expires = self.millis.checked_add(PIN_MS).ok_or("Invalid project pin clock")?;
            check_expiry(expires, self)?;
            Ok(expires)
        }
    }

    fn check_expiry(expires: i64, clock: Clock) -> Result<(), String> {
        if expires <= clock.millis || !u64::try_from(expires).is_ok_and(|value| value <= MAX_GENERATION) {
            return Err("Invalid project record lease expiry".into());
        }
        Ok(())
    }

    fn identity(id: &str) -> Result<(), String> {
        if id.is_empty() || id.len() > 512 || id.chars().any(char::is_control) {
            return Err("Invalid project record identity".into());
        }
        Ok(())
    }

    fn pin_handle(pin: &str) -> Result<(), String> {
        if pin.len() != 64 || !pin.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')) {
            return Err(NO_PIN.into());
        }
        Ok(())
    }

    struct Pin {
        project_id: String,
        expires_at: i64,
    }

    /// Create from `project_store::frames::open_isolated` and the main session's native
    /// principal. The connection and every pin/transfer remain bound to this state.
    pub(in crate::library) struct RecordSession {
        conn: Connection,
        principal: String,
        pins: HashMap<String, Pin>,
        transfers: Transfers,
    }

    impl RecordSession {
        pub(in crate::library) fn new(conn: Connection, principal: &str) -> Result<Self, String> {
            identity(principal)?;
            Ok(Self { conn, principal: principal.into(), pins: HashMap::new(), transfers: Transfers::default() })
        }

        fn prune(&mut self, clock: Clock) {
            self.pins.retain(|_, row| row.expires_at > clock.millis);
            let pins = &self.pins;
            self.transfers.prune(clock.monotonic, |binding| match binding {
                Binding::Stage(lease) => lease.expires_at > clock.millis,
                Binding::Read { pin, .. } => pins.contains_key(pin),
            });
        }

        /// Invoke from native maintenance when idle, using the same session lock.
        pub(in crate::library) fn retire_idle(&mut self) -> Result<(), String> {
            self.prune(Clock::now()?);
            Ok(())
        }

        /// Consume the state on disconnect or revocation. Retire DB pins eagerly;
        /// their native expiry covers process loss or a failed cleanup. Durable
        /// stages remain available to authorized recovery until their lease expires.
        pub(in crate::library) fn close(mut self) -> Result<(), String> {
            let mut first_error = None;
            for (id, pin) in self.pins {
                let result = Scope::new(&pin.project_id, &self.principal)
                    .and_then(|scope| records::release_pin(&mut self.conn, &scope, &id));
                if let Err(error) = result { first_error.get_or_insert(error); }
            }
            first_error.map_or(Ok(()), Err)
        }

        fn add_pin(&mut self, scope: &Scope, project_id: String, expected: &Expected, clock: Clock) -> Result<Value, String> {
            if self.pins.len() >= MAX_PINS { return Err("Project record pin limit reached".into()); }
            let snapshot = records::pin_head(&mut self.conn, scope, expected, clock.pin_deadline()?, || clock.refresh())?;
            let pin = snapshot.pin_id;
            self.pins.insert(pin.clone(), Pin { project_id, expires_at: snapshot.expires_at });
            reply(pin)
        }

        pub(in crate::library) fn check_pin_capacity(&mut self) -> Result<(), String> {
            self.prune(Clock::now()?);
            if self.pins.len() >= MAX_PINS { return Err("Project record pin limit reached".into()); }
            Ok(())
        }

        pub(in crate::library) fn successor_transaction(&mut self) -> Result<rusqlite::Transaction<'_>, String> {
            self.conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(db)
        }

        pub(in crate::library) fn adopt_successor(&mut self, project: &str, principal: &str, successor: &records::PinSnapshot) -> Result<(), String> {
            self.check_pin_capacity()?;
            if principal != self.principal || self.pins.contains_key(&successor.pin_id) { return Err(NO_PIN.into()); }
            let scope = Scope::new(project, principal)?;
            let tx = self.conn.transaction().map_err(db)?;
            if records::pin_snapshot(&tx, &scope, &successor.pin_id, RecordTime::now()?)? != *successor { return Err(NO_PIN.into()); }
            drop(tx);
            self.pins.insert(successor.pin_id.clone(), Pin { project_id: project.to_owned(), expires_at: successor.expires_at });
            Ok(())
        }

        fn renew_pin(&mut self, pin: &str, clock: Clock) -> Result<Value, String> {
            pin_handle(pin)?;
            let row = self.pins.get_mut(pin).ok_or(NO_PIN)?;
            let scope = Scope::new(&row.project_id, &self.principal)?;
            let expires = clock.pin_deadline()?;
            if expires > row.expires_at {
                records::renew_pin(&mut self.conn, &scope, pin, expires, clock.record())?;
                row.expires_at = expires;
            } else {
                let tx = self.conn.transaction().map_err(db)?;
                records::pin_snapshot(&tx, &scope, pin, clock.refresh()?)?;
            }
            Ok(Value::Null)
        }

        fn release_pin(&mut self, pin: &str, clock: Clock) -> Result<Value, String> {
            pin_handle(pin)?;
            if let Some(row) = self.pins.get(pin) {
                let scope = Scope::new(&row.project_id, &self.principal)?;
                records::release_pin(&mut self.conn, &scope, pin)?;
                self.pins.remove(pin);
                self.prune(clock);
            }
            Ok(Value::Null)
        }

        fn part(&mut self, part: Part, clock: Clock) -> Result<Value, String> {
            let scope = match &part.binding {
                Binding::Stage(lease) => stage_scope(&self.principal, lease, clock)?,
                Binding::Read { pin, .. } => {
                    pin_handle(pin)?;
                    let row = self.pins.get(pin).ok_or(NO_PIN)?;
                    Scope::new(&row.project_id, &self.principal)?
                }
            };
            self.transfers.advance(part, &mut Storage { connection: &mut self.conn, scope: &scope, clock })
        }
    }

    fn stage_scope(principal: &str, lease: &Stage, clock: Clock) -> Result<Scope, String> {
        validate_stage(&serde_json::to_value(lease).map_err(|_| "Invalid v3 stage")?)?;
        check_expiry(lease.expires_at, clock)?;
        Scope::new(&lease.project_id, principal)
    }

    #[derive(Serialize)]
    struct StagePage {
        refs: Vec<RecordRef>,
        done: bool,
    }

    fn stage_refs(conn: &mut Connection, scope: &Scope, lease: &Stage, after: Option<Hash>, clock: Clock) -> Result<Value, String> {
        let (live, seal) = records::recover_stage(conn, scope, &lease.stage_id, &lease.op_id, clock.record())?;
        if live != *lease { return Err("Project stage lease changed".into()); }
        let seal = seal.ok_or("Project stage is not sealed")?;
        let tx = conn.transaction().map_err(db)?;
        records::check_seal(&tx, scope, lease, &seal, clock.refresh()?)?;
        // Empty BLOB precedes every valid 32-byte hash. The composite stage index
        // seeks strictly beyond this cursor and the extra row determines `done`.
        let lower = after.as_ref().map_or(&[][..], |hash| hash.as_slice());
        let mut statement = tx.prepare("SELECT m.hash, r.record_type, r.raw_bytes FROM project_stage_records AS m
            LEFT JOIN project_records AS r USING(hash) WHERE m.stage_id = ?1 AND m.hash > ?2 ORDER BY m.hash LIMIT ?3").map_err(db)?;
        let mut rows = statement.query(params![lease.stage_id, lower, STAGE_PAGE + 1]).map_err(db)?;
        let mut refs = Vec::with_capacity(STAGE_PAGE as usize);
        while let Some(row) = rows.next().map_err(db)? {
            if refs.len() == STAGE_PAGE as usize { return reply(StagePage { refs, done: false }); }
            let hash: Vec<u8> = row.get(0).map_err(db)?;
            let reference = RecordRef { hash: hash.try_into().map_err(|_| "Invalid stage record hash")?,
                record_type: row.get(1).map_err(db)?, raw_bytes: row.get(2).map_err(db)? };
            reference.validate()?;
            refs.push(reference);
        }
        reply(StagePage { refs, done: true })
    }

    pub(in crate::library) fn collect_scheduled(conn: &mut Connection, max_records: u64)
        -> Result<MaintenanceRun, String> {
        collect(conn, max_records, Clock::now()?)
    }

    fn collect(conn: &mut Connection, max_records: u64, clock: Clock)
        -> Result<MaintenanceRun, String> {
        if max_records > MAX_GENERATION { return Err("Invalid project record collection limit".into()); }
        let limit = u32::try_from(max_records.min(u64::from(COLLECT_BATCH))).map_err(|_| "Invalid collection limit")?;
        maintenance::collect(conn, limit, clock.record(), || clock.refresh())
    }

    fn check_receipt(receipt: &Value, project_id: &str, op_id: &str) -> Result<(), String> {
        encode_receipt(receipt)?;
        if receipt["projectId"].as_str() != Some(project_id) || receipt["opId"].as_str() != Some(op_id) {
            return Err("Project receipt identity mismatch".into());
        }
        Ok(())
    }

    fn check_control_receipt(receipt: &Value, input: &Commit) -> Result<(), String> {
        let (project_id, op_id) = control_ids(input)?;
        check_receipt(receipt, project_id, op_id)?;
        if receipt["digest"] != input.as_value()["digest"] { return Err("Project receipt digest mismatch".into()); }
        Ok(())
    }

    fn control_ids(input: &Commit) -> Result<(&str, &str), String> {
        let value = input.as_value();
        value["projectId"].as_str().zip(value["opId"].as_str()).ok_or_else(|| "Missing project control identity".into())
    }

    fn recovery_reply(decision: RecoveryDecision, input: &Commit) -> Result<Value, String> {
        let status = match decision {
            RecoveryDecision::Confirmed { receipt } => {
                check_control_receipt(&receipt, input)?;
                return reply(json!({ "status": "confirmed", "receipt": receipt }));
            }
            RecoveryDecision::Superseded => "superseded",
            RecoveryDecision::Uncommitted => "uncommitted",
            RecoveryDecision::OpIdReused => "opIdReused",
        };
        reply(json!({ "status": status }))
    }

    fn commit_reply(result: CommitOutcome, input: &Commit) -> Result<Value, String> {
        let value = match result {
            CommitOutcome::Committed { receipt } => {
                check_control_receipt(&receipt, input)?;
                json!({ "status": "committed", "receipt": receipt })
            }
            CommitOutcome::Replayed { receipt } => {
                check_control_receipt(&receipt, input)?;
                json!({ "status": "replayed", "receipt": receipt })
            }
            CommitOutcome::Conflict { current } => {
                if !current.is_null() { validate_expected(&current)?; }
                json!({ "status": "conflict", "current": current })
            }
            CommitOutcome::OpIdReused => json!({ "status": "opIdReused" }),
            CommitOutcome::Invalid { message } => json!({ "status": "invalid", "message": message }),
        };
        reply(value)
    }

    fn creation_reply(decision: CreationDecision, key: CreationKey<'_>) -> Result<Value, String> {
        match decision {
            CreationDecision::Missing => Ok(Value::Null),
            CreationDecision::OpIdReused => reply(json!({ "status": "opIdReused" })),
            CreationDecision::Replayed { row } => {
                if row.as_object().is_none_or(|row| row.len() != 3) || row["opId"].as_str() != Some(key.op_id)
                    || row["requestDigest"].as_str() != Some(key.request_digest)
                {
                    return Err("Project creation receipt identity mismatch".into());
                }
                encode_receipt(&row["receipt"])?;
                reply(row)
            }
        }
    }

    /// The command wrapper takes `{ request }` and returns this value directly.
    pub(in crate::library) fn dispatch(session: &mut RecordSession, semantics: &mut dyn RecordSemantics, request: Value) -> Result<Value, String> {
        dispatch_at(session, semantics, request, Clock::now()?)
    }

    fn dispatch_at(session: &mut RecordSession, semantics: &mut dyn RecordSemantics, request: Value, clock: Clock) -> Result<Value, String> {
        session.prune(clock);
        let transfer_id = request["transferId"].as_str().filter(|id| transfer::valid_id(id)).map(str::to_owned);
        let result = Request::parse(request).and_then(|request| execute(session, semantics, request, clock));
        if let (Err(_), Some(id)) = (&result, transfer_id) { session.transfers.retire(&id); }
        result
    }

    fn execute(session: &mut RecordSession, semantics: &mut dyn RecordSemantics,
        request: Request, clock: Clock) -> Result<Value, String> {
        let principal = session.principal.as_str();
        match request {
            Request::ReadHead { project_id } => {
                let scope = Scope::new(&project_id, principal)?;
                let tx = session.conn.transaction().map_err(db)?;
                let head = records::read_head(&tx, &scope)?.map(|text| serde_json::from_str::<Value>(&text)).transpose()
                    .map_err(|_| "Invalid stored v3 project head JSON")?;
                reply(head.filter(|row| row["kind"] != "tombstone"))
            }
            Request::Pin { project_id, expected } => {
                let scope = Scope::new(&project_id, principal)?;
                session.add_pin(&scope, project_id, &expected, clock)
            }
            Request::RenewPin { pin } => session.renew_pin(&pin, clock),
            Request::Release { pin } => session.release_pin(&pin, clock),
            Request::BeginStage { project_id, op_id, expires_at } => {
                identity(&op_id)?;
                check_expiry(expires_at, clock)?;
                let scope = Scope::new(&project_id, principal)?;
                reply(records::begin_stage(&mut session.conn, &scope, &op_id, expires_at, clock.record())?)
            }
            Request::RenewStage { lease, expires_at } => {
                let scope = stage_scope(principal, &lease, clock)?;
                check_expiry(expires_at, clock)?;
                let renewed = records::renew_stage(&mut session.conn, &scope, &lease, expires_at, clock.record())?;
                session.transfers.prune(clock.monotonic, |binding| !matches!(binding, Binding::Stage(bound) if *bound == lease));
                reply(renewed)
            }
            Request::CancelStage { lease } => {
                let scope = stage_scope(principal, &lease, clock)?;
                records::cancel_stage(&mut session.conn, &scope, &lease, clock.record())?;
                session.transfers.prune(clock.monotonic, |binding| !matches!(binding, Binding::Stage(bound) if *bound == lease));
                Ok(Value::Null)
            }
            Request::Seal { lease, delta } => {
                let scope = stage_scope(principal, &lease, clock)?;
                reply(records::seal_stage(&mut session.conn, &scope, &lease, &delta.0, || clock.refresh())?)
            }
            Request::StageRefs { lease, after } => {
                let scope = stage_scope(principal, &lease, clock)?;
                stage_refs(&mut session.conn, &scope, &lease, after.map(|hash| hash.0), clock)
            }
            Request::Collect { max_records } => {
                let run = collect(&mut session.conn, max_records, clock)?;
                reply(run.swept.map_or(0, |(physical, _)| physical.records))
            }
            Request::Receipt { project_id, op_id } => {
                identity(&op_id)?;
                let scope = Scope::new(&project_id, principal)?;
                let grant = ProjectAccess { project_id: &project_id, scope: &scope };
                let receipt = semantics.receipt(&mut session.conn, grant, &op_id, clock.record())?;
                if let Some(receipt) = &receipt { check_receipt(receipt, &project_id, &op_id)?; }
                reply(receipt)
            }
            Request::CreationReceipt { key } => {
                let op_id = key.op_id.as_str();
                if op_id.is_empty() || op_id.len() > 128 || !op_id.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte)) {
                    return Err("Invalid project creation receipt key".into());
                }
                let digest = hash_hex::encode(&key.request_digest.0);
                let key = CreationKey { op_id, request_digest: &digest };
                creation_reply(semantics.creation_receipt(&mut session.conn, key, clock.record())?, key)
            }
            Request::Recover { control } => {
                let input = decode_commit(control.as_bytes())?;
                let (project_id, _) = control_ids(&input)?;
                let scope = Scope::new(project_id, principal)?;
                let grant = ProjectAccess { project_id, scope: &scope };
                recovery_reply(semantics.recover(&mut session.conn, grant, &input, clock.record())?, &input)
            }
            Request::StagePart { lease, transfer_id, seq, total, offset, data } => {
                let part = Part { id: transfer_id, binding: Binding::Stage(lease),
                    position: Position { seq, total: Some(total), offset }, data: Some(wire::decode_part(&data)?) };
                session.part(part, clock)
            }
            Request::ReadPart { pin, transfer_id, seq, total, offset, reference } => {
                let part = Part { id: transfer_id, binding: Binding::Read { pin, lookup: Lookup::Reference(reference) },
                    position: Position { seq, total, offset }, data: None };
                session.part(part, clock)
            }
            Request::ReadWorkflowPart { pin, transfer_id, seq, total, offset, hash } => {
                let part = Part { id: transfer_id, binding: Binding::Read { pin, lookup: Lookup::Workflow(hash.0) },
                    position: Position { seq, total, offset }, data: None };
                session.part(part, clock)
            }
            Request::CancelTransfer { transfer_id } => {
                if !transfer::valid_id(&transfer_id) { return Err("Invalid project record transfer ID".into()); }
                // Fence a first part already in flight even if cancellation gets the session lock first.
                session.transfers.retire(&transfer_id);
                Ok(Value::Null)
            }
        }
    }

    /// Route only the exact v3 `library_commit` argument object here. A transport
    /// failure must be settled through receipts/recovery. There is no commit retry.
    pub(in crate::library) fn dispatch_commit(session: &mut RecordSession, semantics: &mut dyn RecordSemantics, request: Value) -> Result<Value, String> {
        dispatch_commit_at(session, semantics, request, Clock::now()?)
    }

    fn dispatch_commit_at(session: &mut RecordSession, semantics: &mut dyn RecordSemantics, request: Value, clock: Clock) -> Result<Value, String> {
        session.prune(clock);
        let request = CommitRequest::parse(request)?;
        let input = decode_commit(request.project_record_commit.as_bytes())?;
        let (project_id, _) = control_ids(&input)?;
        let principal = session.principal.as_str();
        let scope = Scope::new(project_id, principal)?;
        let access = ProjectAccess { project_id, scope: &scope };
        commit_reply(semantics.commit(&mut session.conn, access, &input, clock.record())?, &input)
    }

}

mod side_ipc {
    //! Document-bound v3 workflow and agent side reads, plus the dedicated PNG cache writer.

    use std::fs::File;

    use rusqlite::Transaction;
    use serde::Deserialize;
    use serde_json::{json, Value};

    use super::{RecordRoute, Result};
    use crate::library::project_store::frames::{hash_hex, Hash};
    use crate::library::project_store::sides::slots::SideStore;
    use crate::library::project_store::frames::RecordTime;
    use crate::library::{database_error as db, workflow_view_key};

    mod projection {
        use std::collections::{BTreeMap, HashSet};
        use std::io::Write;

        use base64::{engine::general_purpose::STANDARD, Engine as _};
        use rusqlite::Transaction;
        use serde::ser::{Error as _, Serialize, SerializeMap, SerializeSeq, Serializer};
        use serde_json::Value;

        use crate::library::project_store::sides::ProjectSide;
        use crate::library::project_store::{candidate::Payload, frames::{hash_hex, Hash}};

        use super::Result;

        /// Serialize a verified row to the side transfer without building a JSON
        /// Value for every candidate entity byte. Only the exact entity roots inside
        /// candidate changes are translated into the domain's original byte arrays.
        pub(super) fn write_side(write: &mut dyn Write, tx: &Transaction<'_>, row: &ProjectSide, sent: &mut HashSet<Hash>) -> Result<()> {
            if !row.candidates.is_empty() {
                let payloads: BTreeMap<_, _> = row.candidates.iter().filter(|(hash, _)| sent.insert(**hash))
                    .map(|(hash, data)| (hash_hex::encode(hash), WirePayload(data))).collect();
                let projected = WireSide { candidate_side: 2, row: &row.value, payloads };
                return serde_json::to_writer(write, &projected).map_err(|error| error.to_string());
            }
            let mut roots = HashSet::new();
            if let Some(artifacts) = row.value["run"]["artifacts"].as_object() {
                for artifact in artifacts.values() {
                    let Some(changes) = artifact["candidate"]["changes"].as_array() else { continue; };
                    roots.extend(changes.iter().filter_map(|change| change.get("entity")).map(std::ptr::from_ref));
                }
            }
            if roots.is_empty() {
                return serde_json::to_writer(write, &row.value).map_err(|error| error.to_string());
            }
            let projected = Projected { tx, row, roots: &roots, value: &row.value };
            serde_json::to_writer(write, &projected).map_err(|error| error.to_string())
        }

        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct WireSide<'a> {
            candidate_side: u8,
            row: &'a Value,
            payloads: BTreeMap<String, WirePayload<'a>>,
        }

        struct WirePayload<'a>(&'a Payload);
        struct WireChunks<'a>(&'a [u8]);

        impl Serialize for WirePayload<'_> {
            fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("root", &STANDARD.encode(&self.0.root))?;
                map.serialize_entry("chunks", &WireChunks(&self.0.bytes))?;
                map.end()
            }
        }

        impl Serialize for WireChunks<'_> {
            fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
                let chunks = self.0.chunks(64 * 1024);
                let mut sequence = serializer.serialize_seq(Some(chunks.len()))?;
                for bytes in chunks { sequence.serialize_element(&STANDARD.encode(bytes))?; }
                sequence.end()
            }
        }

        struct Projected<'a, 'db> {
            tx: &'a Transaction<'db>,
            row: &'a ProjectSide,
            roots: &'a HashSet<*const Value>,
            value: &'a Value,
        }

        impl<'a> Projected<'a, '_> {
            fn at(&self, value: &'a Value) -> Self {
                Self { value, ..*self }
            }
        }

        impl Serialize for Projected<'_, '_> {
            fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
                if self.roots.contains(&std::ptr::from_ref(self.value)) {
                    let mut seq = serializer.serialize_seq(None)?;
                    self.row.visit_entity(self.tx, self.value, |bytes| {
                        for byte in bytes {
                            seq.serialize_element(byte).map_err(|error| error.to_string())?;
                        }
                        Ok(())
                    }).map_err(S::Error::custom)?;
                    return seq.end();
                }
                match self.value {
                    Value::Array(values) => {
                        let mut seq = serializer.serialize_seq(Some(values.len()))?;
                        for value in values { seq.serialize_element(&self.at(value))?; }
                        seq.end()
                    }
                    Value::Object(values) => {
                        let mut map = serializer.serialize_map(Some(values.len()))?;
                        for (key, value) in values { map.serialize_entry(key, &self.at(value))?; }
                        map.end()
                    }
                    _ => self.value.serialize(serializer),
                }
            }
        }
    }

    mod read {
        use std::collections::HashSet;
        use std::io::Write;

        use rusqlite::Transaction;
        use serde_json::{json, Value};

        use crate::library::project_store::canonical::validate_head;
        use crate::library::project_store::frames::live::{self as catalog, ProjectRoute};
        use crate::library::project_store::session;
        use crate::library::project_store::sides::{self as side_store, ProjectSide};
        use crate::library::project_store::sides::slots::{ActiveWorkflow, SideKey, SideStore};
        use crate::library::project_store::frames::{self, Hash, Scope};
        use crate::library::{database_error as db, receipt_key, validate_id, workflow_receipt_key, workflow_view_key};

        use super::{project_id, projection, views, RecordRoute, Result, BAD_CONTROL};

        pub(in crate::library::project_store) struct Project {
            pub(super) head: Value,
            id: String,
        }

        impl Project {
            pub(in crate::library::project_store) fn open(tx: &Transaction<'_>, principal: &str,
                id: &str) -> Result<Option<Self>>
            {
                if !is_live(tx, id)? { return Ok(None); }
                let scope = Scope::new(id, principal)?;
                let head = frames::read_head(tx, &scope)?.ok_or(BAD_CONTROL)?;
                let head: Value = serde_json::from_str(&head).map_err(|_| BAD_CONTROL)?;
                validate_head(&head)?;
                if head["id"] != id || head.get("tombstone").is_some() { return Err(BAD_CONTROL.into()); }
                Ok(Some(Self { head, id: id.into() }))
            }

            pub(super) fn active(&self, tx: &Transaction<'_>) -> Result<Option<ActiveWorkflow>> {
                side_store::active_workflow(tx, &self.id)
            }

            fn row(&self, tx: &Transaction<'_>, store: SideStore, id: &str) -> Result<Option<ProjectSide>> {
                side_store::read_project_side(tx, &self.id, &SideKey { store, id: id.into() })
            }

            pub(super) fn run(&self, tx: &Transaction<'_>) -> Result<Option<ProjectSide>> {
                self.row(tx, SideStore::WorkflowRuns, &self.id)
            }
        }

        pub(super) fn is_live(tx: &Transaction<'_>, id: &str) -> Result<bool> {
            Ok(matches!(catalog::route(tx, id)?, ProjectRoute::Live { .. }))
        }

        pub(super) fn stamp(route: &mut RecordRoute, id: &str) -> Result<Value> {
            project_id(id)?;
            let tx = route.writer.transaction().map_err(db)?;
            let Some(project) = Project::open(&tx, &route.principal, id)? else { return Ok(Value::Null); };
            if project.head["summary"]["archived"] == true { return Ok(Value::Null); }
            let run = project.active(&tx)?;
            let mut reply = json!({"head":project.head});
            if let Some(run) = run { reply["runVersion"] = json!(run.run_version); }
            super::super::check_budget(&reply)?;
            Ok(reply)
        }

        pub(super) fn agent(route: &mut RecordRoute, id: &str, key: &str, grouped: bool) -> Result<Value> {
            require_owner(id, &receipt_key(key)?[0])?;
            project_id(id)?;
            let tx = route.writer.transaction().map_err(db)?;
            let Some(project) = Project::open(&tx, &route.principal, id)? else {
                return Ok(if grouped { json!({}) } else { Value::Null });
            };
            let receipt = project.row(&tx, SideStore::AgentReceipts, key)?.map(|row| row.value);
            Ok(if grouped { json!({"project":project.head,"receipt":receipt}) } else { receipt.unwrap_or_default() })
        }

        fn require_owner(project: &str, observed: &str) -> Result<()> {
            if observed == project { Ok(()) } else { Err(BAD_CONTROL.into()) }
        }

        pub(super) fn side_owner(route: &RecordRoute, store: SideStore, key: &str, project: Option<String>) -> Result<Option<String>> {
            match store {
                SideStore::WorkflowArchives => {
                    validate_id(key)?;
                    match project {
                        Some(id) => Ok(Some(id)),
                        None => side_store::archive_owner(&route.writer, key),
                    }
                }
                _ if project.is_some() => Err(BAD_CONTROL.into()),
                SideStore::WorkflowRuns => Ok(Some(project_id(key)?.into())),
                SideStore::WorkflowReceipts => Ok(Some(workflow_receipt_key(key)?[0].clone())),
                _ => Err(BAD_CONTROL.into()),
            }
        }

        pub(super) fn point(route: &mut RecordRoute, store: SideStore, key: &str, owner: &str, write: &mut dyn Write)
            -> Result<bool>
        {
            project_id(owner)?;
            let tx = route.writer.transaction().map_err(db)?;
            let Some(project) = Project::open(&tx, &route.principal, owner)? else { return Ok(false); };
            let Some(row) = project.row(&tx, store, key)? else { return Ok(false); };
            projection::write_side(write, &tx, &row, &mut HashSet::new())?;
            Ok(true)
        }

        pub(super) fn view(route: &mut RecordRoute, key: &str, owner: &str, write: &mut dyn Write) -> Result<bool> {
            project_id(owner)?;
            let tx = route.writer.transaction().map_err(db)?;
            if Project::open(&tx, &route.principal, owner)?.is_none() { return Ok(false); }
            let Some(view) = views::read_view(&tx, owner, key)? else { return Ok(false); };
            write_json(write, &view)?;
            Ok(true)
        }

        pub(super) struct WorkflowState<'a> {
            pub(super) project: &'a str,
            pub(super) receipt: Option<&'a str>,
            pub(super) view: Option<&'a str>,
            pub(super) project_op: Option<&'a str>,
        }

        impl WorkflowState<'_> {
            fn validate(&self) -> Result<()> {
                if let Some(key) = self.receipt { require_owner(self.project, &workflow_receipt_key(key)?[0])?; }
                if let Some(key) = self.view { require_owner(self.project, &workflow_view_key(key)?[0])?; }
                if let Some(op) = self.project_op { project_id(op)?; }
                Ok(())
            }

            pub(super) fn write(&self, route: &mut RecordRoute, write: &mut dyn Write) -> Result<bool> {
                self.validate()?;
                project_id(self.project)?;
                let tx = route.writer.transaction().map_err(db)?;
                let Some(project) = Project::open(&tx, &route.principal, self.project)? else { return Ok(false); };
                write.write_all(b"{\"project\":").map_err(io)?;
                write_json(write, &project.head)?;
                write.write_all(b",\"run\":").map_err(io)?;
                let mut sent = HashSet::new();
                write_side_or_null(write, &tx, project.run(&tx)?, &mut sent)?;
                if let Some(key) = self.receipt {
                    write.write_all(b",\"receipt\":").map_err(io)?;
                    write_side_or_null(write, &tx, project.row(&tx, SideStore::WorkflowReceipts, key)?, &mut sent)?;
                }
                if let Some(id) = self.view {
                    write.write_all(b",\"view\":").map_err(io)?;
                    write_json(write, &views::read_view(&tx, self.project, id)?)?;
                }
                if let Some(op) = self.project_op {
                    let receipt = session::receipt(&tx, &route.principal, self.project, op)?;
                    write.write_all(b",\"projectReceipt\":").map_err(io)?;
                    write_json(write, &receipt)?;
                }
                write.write_all(b"}").map_err(io)?;
                Ok(true)
            }
        }

        fn write_side_or_null(write: &mut dyn Write, tx: &Transaction<'_>, row: Option<ProjectSide>, sent: &mut HashSet<Hash>) -> Result<()> {
            match row {
                Some(row) => projection::write_side(write, tx, &row, sent),
                None => write_json(write, &Value::Null),
            }
        }

        fn write_json(write: &mut dyn Write, value: &impl serde::Serialize) -> Result<()> {
            serde_json::to_writer(write, value).map_err(|error| error.to_string())
        }

        fn io(error: std::io::Error) -> String { error.to_string() }
    }

    mod transfer {
        use std::collections::HashMap;
        use std::fs::File;
        use std::io::{self, BufWriter, Read, Seek, Write};
        use std::sync::{atomic::{AtomicBool, Ordering}, Arc};

        use base64::{engine::general_purpose::STANDARD, Engine as _};
        use rusqlite::Connection;
        use serde_json::{json, Value};
        use sha2::{Digest, Sha256};

        use crate::library::project_store::frames::{hash_hex, Hash};
        use crate::library::project_store::frames::RecordTime;
        use crate::library::{database_error as db, MAX_GENERATION};

        use super::{views::Target, Result};

        const PART_BYTES: usize = 512 * 1024;
        // Match the native project file stream's transfer window. The deadline is
        // absolute on the side wire so the caller can check it independently.
        const LIFETIME_MS: i64 = 15 * 60 * 1000;
        const MAX_ACTIVE: usize = 8;
        const BAD_TRANSFER: &str = "Invalid or expired native project side transfer";

        #[derive(Default)]
        pub(in crate::library::project_store) struct SideRuntime {
            active: HashMap<String, Transfer>,
        }

        struct Transfer {
            owner: String,
            expires: i64,
            total: u64,
            digest: Hash,
            seq: u64,
            offset: u64,
            file: File,
            direction: Direction,
        }

        enum Direction {
            Download,
            Upload { target: Target, sha: Sha256 },
        }

        impl SideRuntime {
            pub(in crate::library::project_store) fn prune(&mut self, now: RecordTime) {
                self.active.retain(|_, transfer| now.millis() < transfer.expires);
            }

            pub(in crate::library::project_store) fn revoke(&mut self, project: &str) {
                self.active.retain(|_, transfer| transfer.owner != project);
            }

            pub(super) fn cancel(&mut self, id: &str) -> Result<Value> {
                check_id(id)?;
                self.active.remove(id);
                Ok(Value::Null)
            }

            pub(super) fn take(&mut self, id: &str, now: RecordTime) -> Result<TransferHandle> {
                check_id(id)?;
                self.prune(now);
                Ok(TransferHandle { id: id.into(), transfer: self.active.remove(id).ok_or(BAD_TRANSFER)? })
            }

            pub(super) fn begin_upload(&mut self, conn: &Connection, target: Target, total: u64, digest: Hash) -> Result<Value> {
                check_total(total)?;
                self.check_slot(RecordTime::now()?)?;
                let file = tempfile::tempfile().map_err(io_error)?;
                let owner = target.project_id.clone();
                self.insert(conn, total, digest, file, owner, Direction::Upload { target, sha: Sha256::new() })
            }

            pub(super) fn begin_download(&mut self, route: &mut super::RecordRoute, owner: String,
                snapshot: impl FnOnce(&mut super::RecordRoute, &mut dyn Write) -> Result<bool>) -> Result<Value>
            {
                self.check_slot(RecordTime::now()?)?;
                let file = tempfile::tempfile().map_err(io_error)?;
                let mut output = DigestWriter { file: BufWriter::new(file), sha: Sha256::new(), len: 0, active: Arc::clone(&route.active) };
                if !snapshot(route, &mut output)? { return Ok(Value::Null); }
                let mut file = output.file.into_inner().map_err(|error| io_error(error.into_error()))?;
                file.rewind().map_err(io_error)?;
                self.insert(&route.writer, output.len, output.sha.finalize().into(), file, owner, Direction::Download)
            }

            fn check_slot(&mut self, now: RecordTime) -> Result<()> {
                self.prune(now);
                if self.active.len() >= MAX_ACTIVE { return Err("Too many open native project side transfers".into()); }
                Ok(())
            }

            fn insert(&mut self, conn: &Connection, total: u64, digest: Hash, file: File, owner: String, direction: Direction)
                -> Result<Value>
            {
                check_total(total)?;
                let id: String = conn.query_row("SELECT lower(hex(randomblob(32)))", [], |row| row.get(0)).map_err(db)?;
                let expires = RecordTime::now()?.millis().checked_add(LIFETIME_MS).ok_or(BAD_TRANSFER)?;
                let reply = json!({"transferId":id,"totalBytes":total,"sha256":hash_hex::encode(&digest),"expiresAt":expires});
                let slot = self.active.entry(id);
                let std::collections::hash_map::Entry::Vacant(slot) = slot else { return Err(BAD_TRANSFER.into()); };
                slot.insert(Transfer { owner, expires, total, digest, seq: 0, offset: 0, file, direction });
                Ok(reply)
            }
        }

        pub(super) struct TransferHandle {
            id: String,
            transfer: Transfer,
        }

        impl TransferHandle {
            pub(super) fn owner(&self) -> &str { &self.transfer.owner }

            fn position(&self, seq: u64, offset: u64, total: u64) -> Result<()> {
                let current = &self.transfer;
                if seq != current.seq || offset != current.offset || total != current.total || offset >= total {
                    return Err(BAD_TRANSFER.into());
                }
                Ok(())
            }

            fn reply(&self) -> Value {
                json!({"transferId":self.id,"seq":self.transfer.seq,"offset":self.transfer.offset,"totalBytes":self.transfer.total})
            }

            fn advance(mut self, runtime: &mut SideRuntime, bytes: usize) -> Result<()> {
                self.transfer.seq += 1;
                self.transfer.offset += bytes as u64;
                if RecordTime::now()?.millis() >= self.transfer.expires { return Err(BAD_TRANSFER.into()); }
                runtime.active.insert(self.id, self.transfer);
                Ok(())
            }

            pub(super) fn download(mut self, runtime: &mut SideRuntime, seq: u64, offset: u64) -> Result<Value> {
                let total = self.transfer.total;
                self.position(seq, offset, total)?;
                if !matches!(self.transfer.direction, Direction::Download) { return Err(BAD_TRANSFER.into()); }
                let bytes = (total - offset).min(PART_BYTES as u64) as usize;
                let mut part = vec![0; bytes];
                self.transfer.file.read_exact(&mut part).map_err(io_error)?;
                let mut reply = self.reply();
                reply["chunk"] = json!(STANDARD.encode(part));
                if total - offset > bytes as u64 {
                    self.advance(runtime, bytes)?;
                } else if RecordTime::now()?.millis() >= self.transfer.expires {
                    return Err(BAD_TRANSFER.into());
                }
                Ok(reply)
            }

            pub(super) fn upload(mut self, runtime: &mut SideRuntime, seq: u64, offset: u64, total: u64, encoded: &str)
                -> Result<Value>
            {
                self.position(seq, offset, total)?;
                let Direction::Upload { sha, .. } = &mut self.transfer.direction else { return Err(BAD_TRANSFER.into()); };
                if encoded.len() > PART_BYTES.div_ceil(3) * 4 { return Err(BAD_TRANSFER.into()); }
                let bytes = STANDARD.decode(encoded).map_err(|_| BAD_TRANSFER)?;
                if bytes.is_empty() || bytes.len() > PART_BYTES || bytes.len() as u64 > total - offset
                    || STANDARD.encode(&bytes) != encoded
                {
                    return Err(BAD_TRANSFER.into());
                }
                self.transfer.file.write_all(&bytes).map_err(io_error)?;
                sha.update(&bytes);
                let reply = self.reply();
                self.advance(runtime, bytes.len())?;
                Ok(reply)
            }

            pub(super) fn finish(self) -> Result<(Target, File, i64)> {
                let Transfer { direction: Direction::Upload { target, sha }, offset, total, digest, file, expires, .. } = self.transfer
                    else { return Err(BAD_TRANSFER.into()); };
                let observed: Hash = sha.finalize().into();
                if offset != total || observed != digest { return Err(BAD_TRANSFER.into()); }
                Ok((target, file, expires))
            }
        }

        fn check_id(id: &str) -> Result<()> {
            if id.len() == 64 && id.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')) { Ok(()) }
            else { Err(BAD_TRANSFER.into()) }
        }

        fn check_total(total: u64) -> Result<()> {
            if (1..=MAX_GENERATION).contains(&total) { Ok(()) } else { Err(BAD_TRANSFER.into()) }
        }

        struct DigestWriter {
            file: BufWriter<File>,
            sha: Sha256,
            len: u64,
            active: Arc<AtomicBool>,
        }

        impl Write for DigestWriter {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                if !self.active.load(Ordering::Acquire) { return Err(io::Error::other(BAD_TRANSFER)); }
                let count = self.file.write(bytes)?;
                self.sha.update(&bytes[..count]);
                self.len += count as u64;
                Ok(count)
            }

            fn flush(&mut self) -> io::Result<()> { self.file.flush() }
        }

        fn io_error(error: io::Error) -> String { error.to_string() }
    }

    mod views {
        use std::fs::File;
        use std::io::{BufReader, Seek};

        use base64::{engine::general_purpose::STANDARD, Engine as _};
        use rusqlite::{params, OptionalExtension, Transaction};
        use serde_json::{json, Value};
        use sha2::{Digest, Sha256};

        use crate::library::project_store::migration::{retained_project_side, retained_project_view_ids};
        use crate::library::{database_error as db, workflow_png, workflow_view_key, workflow_view_keys, MAX_GENERATION};

        use super::{read, Result, BAD_CONTROL};

        const PNG_ERROR: &str = "工作流视图必须为有效的 PNG。";
        const OWNER_ERROR: &str = "工作流视图不属于当前候选。";
        const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

        pub(in crate::library::project_store) struct Target {
            pub(super) project_id: String,
            pub(super) id: String,
            pub(super) generation: u64,
            pub(super) run_version: u64,
        }

        impl Target {
            pub(super) fn validate(&self) -> Result<()> {
                if workflow_view_key(&self.id)?[0] != self.project_id
                    || !(1..=MAX_GENERATION).contains(&self.generation)
                    || !(1..=MAX_GENERATION).contains(&self.run_version)
                {
                    return Err("工作流视图必须与对应的工程和运行版本一同写入。".into());
                }
                super::project_id(&self.project_id).map(|_| ())
            }
        }

        pub(in crate::library) fn install_schema_in(tx: &Transaction<'_>) -> Result<()> {
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS project_workflow_views_v3 (
                    project_id TEXT NOT NULL, id TEXT NOT NULL,
                    png BLOB NOT NULL CHECK(typeof(png)='blob'),
                    digest BLOB NOT NULL CHECK(typeof(digest)='blob' AND length(digest)=32),
                    PRIMARY KEY(project_id,id)
                 ) WITHOUT ROWID;
                 CREATE TABLE IF NOT EXISTS project_workflow_view_masks_v3 (
                    project_id TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(project_id,id)
                 ) WITHOUT ROWID;",
            ).map_err(db)
        }

        fn masked(tx: &Transaction<'_>, project: &str, id: &str) -> Result<bool> {
            tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM project_workflow_view_masks_v3 WHERE project_id=?1 AND id=?2)",
                params![project,id], |row| row.get(0),
            ).map_err(db)
        }

        fn exists(tx: &Transaction<'_>, project: &str, id: &str) -> Result<bool> {
            let native: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM project_workflow_views_v3 WHERE project_id=?1 AND id=?2)",
                params![project,id], |row| row.get(0)).map_err(db)?;
            if native { return Ok(true); }
            if masked(tx, project, id)? { return Ok(false); }
            Ok(retained_project_view_ids(tx, project)?.iter().any(|saved| saved == id))
        }

        pub(super) fn read_view(tx: &Transaction<'_>, project: &str, id: &str) -> Result<Option<Value>> {
            let native: Option<(Vec<u8>, Vec<u8>)> = tx.query_row(
                "SELECT png,digest FROM project_workflow_views_v3 WHERE project_id=?1 AND id=?2",
                params![project,id], |row| Ok((row.get(0)?,row.get(1)?)),
            ).optional().map_err(db)?;
            if let Some((png, digest)) = native {
                let observed: [u8; 32] = Sha256::digest(&png).into();
                if !png.starts_with(PNG_SIGNATURE) || png.len() > crate::library::MAX_WORKFLOW_PNG_BYTES
                    || digest.as_slice() != observed.as_slice()
                {
                    return Err(PNG_ERROR.into());
                }
                return Ok(Some(json!({
                    "id":id,"projectId":project,"image":{"mimeType":"image/png","data":STANDARD.encode(png)},
                })));
            }
            if masked(tx, project, id)? { return Ok(None); }
            retained_project_side(tx, project, "workflowViews", id)
        }

        /// Workflow publication and project deletion invoke this in their existing
        /// write transaction. A removed migrated ID stays masked even if a future
        /// run references it again. A new native save can publish bytes at that ID.
        pub(in crate::library) fn prune_workflow_views(tx: &Transaction<'_>, project: &str, next: Option<&Value>) -> Result<()> {
            if next.is_some_and(|row| row["id"] != project) { return Err(OWNER_ERROR.into()); }
            let kept = next.map(workflow_view_keys).transpose()?.unwrap_or_default();
            let encoded = serde_json::to_string(&kept).map_err(|_| BAD_CONTROL)?;
            tx.execute(
                "DELETE FROM project_workflow_views_v3 WHERE project_id=?1 AND id NOT IN (SELECT value FROM json_each(?2))",
                params![project,encoded],
            ).map_err(db)?;
            let mut insert = tx.prepare_cached("INSERT OR IGNORE INTO project_workflow_view_masks_v3 VALUES(?1,?2)").map_err(db)?;
            for id in retained_project_view_ids(tx, project)? {
                if !kept.contains(&id) { insert.execute(params![project,id]).map_err(db)?; }
            }
            Ok(())
        }

        pub(in crate::library::project_store) fn save_in(tx: &Transaction<'_>, project: &read::Project,
            target: &Target, mut file: File) -> Result<bool>
        {
            if project.head["generation"].as_u64() != Some(target.generation) { return Ok(false); }
            let Some(active) = project.active(tx)? else { return Ok(false); };
            if active.run_version != target.run_version || exists(tx, &target.project_id, &target.id)? {
                return Ok(false);
            }
            let run = project.run(tx)?.ok_or(BAD_CONTROL)?;
            if active.archived || !workflow_view_keys(&run.value)?.contains(&target.id) { return Err(OWNER_ERROR.into()); }

            file.rewind().map_err(io)?;
            let image: Value = serde_json::from_reader(BufReader::new(file)).map_err(|_| PNG_ERROR)?;
            let data = image["data"].as_str().filter(|data| data.starts_with("iVBORw0KGgo")).ok_or(PNG_ERROR)?;
            let png = workflow_png(&image)?;
            if STANDARD.encode(&png) != data { return Err(PNG_ERROR.into()); }
            let digest: [u8; 32] = Sha256::digest(&png).into();
            tx.execute("INSERT INTO project_workflow_views_v3 VALUES(?1,?2,?3,?4)",
                params![target.project_id,target.id,png,digest.as_slice()]).map_err(db)?;
            Ok(true)
        }

        fn io(error: std::io::Error) -> String { error.to_string() }
    }


    pub(in crate::library) use views::{install_schema_in, prune_workflow_views};
    pub(super) use transfer::SideRuntime;
    pub(super) use views::Target as ViewTarget;

    const BAD_CONTROL: &str = "Invalid v3 project side request";

    #[derive(Deserialize)]
    #[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
    enum Request {
        WorkflowReadStamp { project_id: String },
        AgentReceipt { project_id: String, id: String },
        AgentProjectState { project_id: String, id: String },
        WorkflowProjectState { project_id: String, receipt_id: Option<String>, view_id: Option<String>, project_op_id: Option<String> },
        SideRead { store: String, id: String, project_id: Option<String> },
        SideReadPart { transfer_id: String, seq: u64, offset: u64 },
        SideCancelTransfer { transfer_id: String },
        SideViewBegin {
            project_id: String, id: String, generation: u64, run_version: u64, total_bytes: u64,
            #[serde(with = "hash_hex")]
            sha256: Hash,
        },
        SideViewPart { transfer_id: String, seq: u64, offset: u64, total_bytes: u64, chunk: String },
        SideViewCommit { transfer_id: String },
    }

    pub(super) fn handles(op: Option<&str>) -> bool {
        matches!(op, Some("workflowReadStamp" | "agentReceipt" | "agentProjectState" | "workflowProjectState"
            | "sideRead" | "sideReadPart" | "sideCancelTransfer" | "sideViewBegin" | "sideViewPart" | "sideViewCommit"))
    }

    pub(super) fn dispatch(route: &mut RecordRoute, request: Value) -> Result<Value> {
        let id = request["transferId"].as_str().map(str::to_owned);
        let mut state = std::mem::take(&mut route.sides);
        let reply = decode(request).and_then(|request| apply(route, &mut state, request));
        if let (Err(_), Some(id)) = (&reply, id) { let _ = state.cancel(&id); }
        route.sides = state;
        reply
    }

    fn decode(mut input: Value) -> Result<Request> {
        let body = input.as_object_mut().ok_or(BAD_CONTROL)?;
        if body.remove("version").and_then(|version| version.as_u64()) != Some(3) { return Err(BAD_CONTROL.into()); }
        serde_json::from_value(input).map_err(|_| BAD_CONTROL.into())
    }

    fn apply(route: &mut RecordRoute, state: &mut SideRuntime, request: Request) -> Result<Value> {
        let now = RecordTime::now()?;
        state.prune(now);
        match request {
            Request::WorkflowReadStamp { project_id } => read::stamp(route, &project_id),
            Request::AgentReceipt { project_id, id } => agent_reply(route, state, project_id, &id, false),
            Request::AgentProjectState { project_id, id } => agent_reply(route, state, project_id, &id, true),
            Request::WorkflowProjectState { project_id, receipt_id, view_id, project_op_id } => {
                let snapshot = read::WorkflowState { project: &project_id, receipt: receipt_id.as_deref(),
                    view: view_id.as_deref(), project_op: project_op_id.as_deref() };
                state.begin_download(route, project_id.clone(), |route, output| snapshot.write(route, output))
            }
            Request::SideRead { store, id, project_id } => point(route, state, &store, &id, project_id),
            Request::SideReadPart { transfer_id, seq, offset } => {
                let transfer = state.take(&transfer_id, now)?;
                if !authorized(route, transfer.owner())? { return Err(BAD_CONTROL.into()); }
                transfer.download(state, seq, offset)
            }
            Request::SideCancelTransfer { transfer_id } => state.cancel(&transfer_id),
            Request::SideViewBegin { project_id, id, generation, run_version, total_bytes, sha256 } => {
                let target = ViewTarget { project_id, id, generation, run_version };
                target.validate()?;
                self::project_id(&target.project_id)?;
                authorized(route, &target.project_id)?;
                state.begin_upload(&route.writer, target, total_bytes, sha256)
            }
            Request::SideViewPart { transfer_id, seq, offset, total_bytes, chunk } => {
                let transfer = state.take(&transfer_id, now)?;
                authorized(route, transfer.owner())?;
                transfer.upload(state, seq, offset, total_bytes, &chunk)
            }
            Request::SideViewCommit { transfer_id } => {
                let (target, file, expires) = state.take(&transfer_id, now)?.finish()?;
                self::project_id(&target.project_id)?;
                Ok(json!(route.commit_side_view(&target, file, expires)?))
            }
        }
    }

    fn agent_reply(route: &mut RecordRoute, state: &mut SideRuntime, project: String, id: &str, grouped: bool) -> Result<Value> {
        let reply = read::agent(route, &project, id, grouped)?;
        if super::check_budget(&reply).is_ok() { return Ok(reply); }
        state.begin_download(route, project, |_, output| {
            serde_json::to_writer(output, &reply).map_err(|error| error.to_string())?;
            Ok(true)
        })
    }

    fn point(route: &mut RecordRoute, state: &mut SideRuntime, store: &str, id: &str, scope: Option<String>) -> Result<Value> {
        if store == "workflowViews" {
            if scope.is_some() { return Err(BAD_CONTROL.into()); }
            let [owner, ..] = workflow_view_key(id)?;
            return state.begin_download(route, owner.clone(), |route, output| read::view(route, id, &owner, output));
        }
        let store = match store {
            "workflowRuns" => SideStore::WorkflowRuns,
            "workflowArchives" => SideStore::WorkflowArchives,
            "workflowReceipts" => SideStore::WorkflowReceipts,
            _ => return Err(BAD_CONTROL.into()),
        };
        let Some(owner) = read::side_owner(route, store, id, scope)? else { return Ok(Value::Null); };
        state.begin_download(route, owner.clone(), |route, output| read::point(route, store, id, &owner, output))
    }

    fn authorized(route: &mut RecordRoute, project: &str) -> Result<bool> {
        let tx = route.writer.transaction().map_err(db)?;
        read::is_live(&tx, project)
    }

    fn project_id(id: &str) -> Result<&str> {
        if id.is_empty() || id.len() > 512 || id.chars().any(char::is_control) { Err(BAD_CONTROL.into()) } else { Ok(id) }
    }

    pub(super) fn save_view_in(tx: &Transaction<'_>, principal: &str, target: &ViewTarget, file: File)
        -> Result<bool>
    {
        target.validate()?;
        let Some(project) = read::Project::open(tx, principal, &target.project_id)? else { return Ok(false); };
        views::save_in(tx, &project, target, file)
    }
}

mod lookups {
    //! Live read-only catalog lookups behind the main document's v3 record route.

    use rusqlite::Transaction;
    use serde::{Deserialize, Serialize};
    use serde_json::{json, Value};

    use super::canonical::validate_expected;
    use super::sides::attachments::{BaseRecipeKey, RecipeBackend, RecipeScope};
    use super::frames::catalog::{has_node_id, recipe_index, CatalogPin, CatalogRecipes};
    use super::frames::{hash_hex, Hash, RecordRef};
    use super::frames::{check_current_pin, pin_snapshot, read_pin_record, Expected, PinSnapshot, RecordTime, Scope};
    use crate::library::database_error;
    use super::{RecordRoute, Result};


    const BAD_CONTROL: &str = "Invalid v3 project lookup control";
    const BAD_BINDING: &str = "Invalid v3 project lookup pin binding";

    #[derive(Deserialize)]
    #[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
    enum Request {
        LookupBaseRecipe { version: u8, pin: String, binding: Binding, key: RecipeKey },
        HasNodeId {
            version: u8,
            pin: String,
            binding: Binding,
            lineage: String,
            #[serde(rename = "nodeId")]
            node_id: String,
        },
        LookupCurrentRecipe { version: u8, pin: String, binding: Binding, position: u64, path: Value },
        LookupRetainedMarker { version: u8, pin: String, binding: Binding, marker: String, through: u64 },
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Binding {
        project_id: String,
        expected: Value,
        #[serde(with = "hash_hex")]
        refs_digest: Hash,
        tip: Value,
    }

    #[derive(Deserialize, Serialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct RecipeKey {
        base_id: String,
        base: RecordRef,
        base_metadata: RecordRef,
        marker: String,
        recipe: RecordRef,
    }

    fn is_hash(text: &str) -> bool {
        text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    }

    impl Request {
        fn controls(&self) -> Result<(&str, &Binding, Expected)> {
            let (version, pin, binding) = match self {
                Self::LookupBaseRecipe { version, pin, binding, .. } | Self::HasNodeId { version, pin, binding, .. } |
                Self::LookupCurrentRecipe { version, pin, binding, .. } | Self::LookupRetainedMarker { version, pin, binding, .. } =>
                    (*version, pin, binding),
            };
            if version != 3 || !is_hash(pin) { return Err(BAD_CONTROL.into()); }
            validate_expected(&binding.expected)?;
            let expected = Expected::deserialize(&binding.expected).map_err(|_| BAD_CONTROL)?;
            Ok((pin, binding, expected))
        }

        fn lookup(self, tx: &Transaction<'_>, scope: &Scope, selected: &PinSnapshot, head: &Value,
            now: RecordTime) -> Result<Value> {
            match self {
                Self::LookupBaseRecipe { key, .. } => lookup_base_recipe(tx, scope, selected, head, key, now),
                Self::HasNodeId { lineage, node_id, .. } => {
                    if head["lineage"].as_str() != Some(lineage.as_str()) { return Err(BAD_BINDING.into()); }
                    CatalogPin::open(tx, scope, selected, now)?;
                    Ok(json!(has_node_id(tx, &node_id)?))
                }
                Self::LookupCurrentRecipe { position, path, .. } => {
                    check_current_pin(tx, scope, selected, now)?;
                    let path = Option::<RecordRef>::deserialize(path).map_err(|_| BAD_CONTROL)?;
                    if let Some(path) = path { path.validate()?; }
                    recipe_index::current_recipe(tx, scope, selected, head, position, path, now)
                }
                Self::LookupRetainedMarker { marker, through, .. } => {
                    if !recipe_index::is_program_marker(&marker) { return Err(BAD_CONTROL.into()); }
                    check_current_pin(tx, scope, selected, now)?;
                    let mut recipes = CatalogRecipes::pinned(tx, scope, selected, now)?;
                    Ok(json!(recipes.first_marker(RecipeScope::Pinned { head }, &marker, through)?))
                }
            }
        }
    }

    fn lookup_base_recipe(tx: &Transaction<'_>, scope: &Scope, selected: &PinSnapshot, head: &Value,
        key: RecipeKey, now: RecordTime) -> Result<Value> {
        if !key.marker.strip_prefix("program-").is_some_and(is_hash) || key.recipe.record_type != 10 || key.recipe.raw_bytes == 0 {
            return Err(BAD_CONTROL.into());
        }
        key.recipe.validate()?;
        // Resolve the typed address only through the pin. A present global record
        // and an unknown address take the same failure path when both are outside it.
        read_pin_record(tx, scope, &selected.pin_id, &key.recipe, now)?;
        let candidate = BaseRecipeKey { base_id: key.base_id.clone(), base: key.base, base_metadata: key.base_metadata,
            marker: key.marker.clone(), recipe: key.recipe };
        let mut recipes = CatalogRecipes::pinned(tx, scope, selected, now)?;
        if recipes.flattened_recipe(RecipeScope::Pinned { head }, &candidate)?.is_none() { return Ok(Value::Null); }
        serde_json::to_value(key).map_err(|_| BAD_CONTROL.into())
    }

    /// Called by RecordRoute only after the main document and scheduler gates.
    pub(super) fn dispatch(route: &mut RecordRoute, request: Value) -> Result<Value> {
        let request: Request = serde_json::from_value(request).map_err(|_| BAD_CONTROL)?;
        let (pin, binding, expected) = request.controls()?;
        let tx = route.writer.transaction().map_err(database_error)?;
        let scope = Scope::new(&binding.project_id, &route.principal)?;
        let now = RecordTime::now()?;
        route.registry.check_lookup_pin(pin, &binding.project_id, now)?;
        let selected = pin_snapshot(&tx, &scope, pin, now)?;
        let head: Value = serde_json::from_str(&selected.head).map_err(|_| BAD_BINDING)?;
        let refs_digest = hash_hex::encode(&binding.refs_digest);
        if selected.expected != expected || head["refsDigest"].as_str() != Some(refs_digest.as_str())
            || head["refs"]["tip"] != binding.tip {
            return Err(BAD_BINDING.into());
        }
        let reply = request.lookup(&tx, &scope, &selected, &head, now)?;
        if RecordTime::now()?.millis() >= selected.expires_at { return Err(BAD_BINDING.into()); }
        Ok(reply)
    }
}

mod receipt_result {
    //! Read immutable operation results through their committed retained scope.
    use rusqlite::{OptionalExtension, Transaction};
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};

    use crate::library::{database_error as db, project_store::canonical::{decode_commit, decode_receipt, parse_canonical_json},
        project_store::frames::{hash_hex, RecordRef}, project_store::frames::{self, Scope}, project_store::session};
    use super::{RecordRoute, Result, BAD_ENVELOPE};

    fn field<'a>(row: &'a Value, key: &str) -> Result<&'a str> {
        row[key].as_str().ok_or_else(|| BAD_ENVELOPE.into())
    }

    pub(super) fn load(tx: &Transaction<'_>, project: &str, op: &str) -> Result<Option<Value>> {
        tx.query_row("SELECT receipt FROM project_record_operations_v3 WHERE project_id=?1 AND op_id=?2",
            [project, op], |row| row.get::<_,Vec<u8>>(0)).optional().map_err(db)?
            .map(|bytes| decode_receipt(&bytes)).transpose()
    }

    pub(super) fn result(tx: &Transaction<'_>, principal: &str, receipt: &Value) -> Result<Vec<u8>> {
        let reference: RecordRef = serde_json::from_value(receipt["result"].clone()).map_err(|_| BAD_ENVELOPE)?;
        let scope = Scope::new(field(receipt, "projectId")?, principal)?;
        frames::read_retained_record(tx, &scope, session::RESULT_SCOPE, field(receipt,"opId")?, &reference)
    }

    pub(super) fn dispatch(route: &mut RecordRoute, request: Value) -> Result<Value> {
        let tx = route.writer.transaction().map_err(db)?;
        let principal = &route.principal;
        match field(&request, "op")? {
            "receiptResult" => {
                let receipt = decode_receipt(field(&request, "receipt")?.as_bytes())?;
                if load(&tx, field(&receipt,"projectId")?, field(&receipt,"opId")?)?.as_ref() != Some(&receipt) {
                    return Err(BAD_ENVELOPE.into());
                }
                Ok(json!(result(&tx, principal, &receipt)?))
            }
            "supersededResize" => {
                let input = decode_commit(field(&request,"control")?.as_bytes())?;
                let control = input.as_value();
                let Some(receipt) = load(&tx, field(control,"projectId")?, field(control,"opId")?)? else { return Ok(Value::Null) };
                if receipt["digest"] != control["digest"] || receipt["after"].is_null() { return Ok(Value::Null); }
                let generation: Option<i64> = tx.query_row("SELECT generation FROM project_heads_v3
                    WHERE project_id=?1 AND tombstone=0", [field(control,"projectId")?], |row| row.get(0)).optional().map_err(db)?;
                if generation <= receipt["after"]["generation"].as_i64() { return Ok(Value::Null); }
                let mut reply = json!({"receipt":receipt});
                if receipt.get("result").is_some() { reply["result"] = json!(result(&tx, principal, &receipt)?); }
                Ok(reply)
            }
            "agentRequestDigest" | "readAgentEvidence" => {
                let query = &request["query"];
                let project = field(query,"initiatingProjectId")?;
                let op = field(query,"operationId")?;
                if op.starts_with("create:") {
                    return tx.query_row("SELECT request_digest FROM project_record_creation_keys_v3 WHERE creation_id=?1",
                        [op], |r| r.get::<_,Option<String>>(0)).optional().map(|digest| json!(digest.flatten())).map_err(db);
                }
                let side = request["selector"]["sideOperationId"].as_str().unwrap_or(op);
                let key = serde_json::to_vec(&json!([project,query["windowSessionId"],side])).map_err(|_| BAD_ENVELOPE)?;
                let edit = format!("agent-edit:{}", hash_hex::encode(&Sha256::digest(key).into()));
                let kind = request["selector"]["kind"].as_str();
                let ids: &[&str] = match kind {
                    _ if request["op"] == "agentRequestDigest" => &[&edit, op],
                    Some("side") => &[&edit],
                    Some("delete" | "resize") => &[op],
                    _ => return Err(BAD_ENVELOPE.into()),
                };
                for &id in ids {
                    let Some(receipt) = load(&tx,project,id)? else { continue };
                    if receipt.get("result").is_none() { continue; }
                    let raw = result(&tx,principal,&receipt)?;
                    let value = parse_canonical_json(&raw)?;
                    let digest = value["operation"]["digest"].as_str().or_else(|| value["requestDigest"].as_str());
                    if request["op"] == "agentRequestDigest" { return Ok(json!(digest)); }
                    if digest.is_none() || digest != request["requestDigest"].as_str() { return Ok(Value::Null); }
                    if kind == Some("delete") && !receipt["after"].is_null() { return Ok(Value::Null); }
                    let superseded = session::receipt(&tx,principal,project,id)?.is_none();
                    if kind == Some("resize") && (!superseded || value["operation"]["receipt"]["action"] != "project.resize") {
                        return Ok(Value::Null);
                    }
                    return Ok(json!({"receipt":receipt,"result":raw,"superseded":superseded}));
                }
                Ok(Value::Null)
            }
            _ => Err(BAD_ENVELOPE.into()),
        }
    }
}

pub(super) mod resources {
    //! The main document retains original resource archives in installation order.

    use std::sync::atomic::Ordering;

    use base64::{engine::general_purpose::STANDARD, Engine};
    use rusqlite::{params, Connection, OptionalExtension as _};
    use serde::Deserialize;
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};

    use super::{RecordRoute, Result};
    use crate::library::{database_error as db, project_store::frames::hash_hex, read_nonnegative_integer};

    const DENIED: &str = "Native resource archive or scope changed";
    const VANILLA_LENGTH: usize = 23_028_853;
    const VANILLA_SHA: &str = "56b71336d2b4fdffd197f56595b0da93e32a946f78f382a299b8f4b92758bb0f";
    const VANILLA_KEY: &str = "minecraft:1.20.1";
    const PART: usize = 48 * 1024;

    #[derive(Default)]
    pub(super) struct State {
        official: Option<(String, Vec<u8>)>,
    }

    pub(super) fn install_schema(conn: &Connection) -> Result<()> {
        conn.execute_batch("DROP TABLE IF EXISTS desktop_resource_epoch_v1;
        CREATE TABLE IF NOT EXISTS desktop_resource_archives_v1 (
            key TEXT PRIMARY KEY, name TEXT NOT NULL, sequence INTEGER NOT NULL UNIQUE, raw BLOB NOT NULL
        );").map_err(db)
    }

    fn require(valid: bool) -> Result<()> {
        valid.then_some(()).ok_or_else(|| DENIED.into())
    }

    fn source_key(raw: &[u8]) -> String {
        let digest = hash_hex::encode(&Sha256::digest(raw).into());
        if raw.len() == VANILLA_LENGTH && digest == VANILLA_SHA { VANILLA_KEY.into() } else { format!("sha256:{digest}") }
    }

    fn manifests(conn: &Connection) -> Result<Vec<Value>> {
        let mut sql = conn.prepare("SELECT key,name,length(raw) FROM desktop_resource_archives_v1 ORDER BY sequence").map_err(db)?;
        let rows = sql.query_map([], |row| {
            let (key, name): (String, String) = (row.get(0)?, row.get(1)?);
            let length = read_nonnegative_integer(row, 2)?;
            Ok(json!({"key":key,"name":name,"length":length}))
        }).map_err(db)?;
        rows.collect::<rusqlite::Result<_>>().map_err(db)
    }

    pub(in crate::library) fn import_selected(route: &mut RecordRoute, files: Vec<(String, Vec<u8>)>) -> Result<Value> {
        let mut imported = Vec::new();
        for (name, raw) in files {
            require(!raw.is_empty() && raw.len() <= crate::files::RESOURCE_ARCHIVE_BYTES)?;
            let key = source_key(&raw);
            imported.push((key, name, raw));
        }
        if !imported.is_empty() {
            require(route.active.load(Ordering::Acquire))?;
            let tx = route.writer.transaction().map_err(db)?;
            let mut sequence: i64 = tx.query_row("SELECT coalesce(max(sequence),0) FROM desktop_resource_archives_v1",
                [], |row| row.get(0)).map_err(db)?;
            require(sequence >= 0)?;
            for (key, name, raw) in imported {
                sequence = sequence.checked_add(1).ok_or(DENIED)?;
                let (name, order) = if key == VANILLA_KEY { ("1.20.1.jar", 0) } else { (name.as_str(), sequence) };
                tx.execute("INSERT INTO desktop_resource_archives_v1 VALUES (?1,?2,?3,?4)
                    ON CONFLICT(key) DO UPDATE SET name=excluded.name,sequence=excluded.sequence,raw=excluded.raw
                    WHERE desktop_resource_archives_v1.sequence<>excluded.sequence OR desktop_resource_archives_v1.name<>excluded.name
                        OR desktop_resource_archives_v1.raw<>excluded.raw", params![key, name, order, raw]).map_err(db)?;
            }
            require(route.active.load(Ordering::Acquire))?;
            tx.commit().map_err(db)?;
        }
        Ok(json!(manifests(&route.writer)?))
    }

    #[derive(Deserialize)]
    #[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
    enum Action {
        List,
        Read { key: String, offset: usize },
        Remove { key: String },
        BeginOfficial { transfer_id: String },
        OfficialPart { transfer_id: String, offset: usize, data: String },
        FinishOfficial { transfer_id: String },
        CancelOfficial { transfer_id: String },
    }

    fn take_official(state: &mut State, transfer_id: &str) -> Result<(String, Vec<u8>)> {
        require(state.official.as_ref().is_some_and(|(id, _)| id == transfer_id))?;
        state.official.take().ok_or_else(|| DENIED.into())
    }

    pub(super) fn dispatch(route: &mut RecordRoute, request: Value) -> Result<Value> {
        require(request.as_object().is_some_and(|body| body.len() == 3))?;
        match Action::deserialize(&request["resources"]).map_err(|_| DENIED)? {
            Action::List => Ok(json!(manifests(&route.writer)?)),
            Action::Read { key, offset } => {
                require(offset < crate::files::RESOURCE_ARCHIVE_BYTES)?;
                let position = i64::try_from(offset).map_err(|_| DENIED)?.checked_add(1).ok_or(DENIED)?;
                let length = i64::try_from(PART).map_err(|_| DENIED)?;
                let bytes: Option<Vec<u8>> = route.writer.query_row(
                    "SELECT substr(raw,?2,?3) FROM desktop_resource_archives_v1 WHERE key=?1 AND ?2<=length(raw)",
                    params![key, position, length], |row| row.get(0)).optional().map_err(db)?;
                Ok(json!(STANDARD.encode(bytes.ok_or(DENIED)?)))
            }
            Action::Remove { key } => {
                require(key != VANILLA_KEY)?;
                let tx = route.writer.transaction().map_err(db)?;
                tx.execute("DELETE FROM desktop_resource_archives_v1 WHERE key=?1", [key]).map_err(db)?;
                tx.commit().map_err(db)?;
                Ok(json!(manifests(&route.writer)?))
            }
            Action::BeginOfficial { transfer_id } => {
                require(route.resources.official.is_none() && transfer_id.len() == 36
                    && transfer_id.bytes().all(|ch| ch.is_ascii_hexdigit() || ch == b'-'))?;
                route.resources.official = Some((transfer_id, Vec::new()));
                Ok(Value::Null)
            }
            Action::OfficialPart { transfer_id, offset, data } => {
                let (id, mut upload) = take_official(&mut route.resources, &transfer_id)?;
                require(offset == upload.len() && offset < VANILLA_LENGTH)?;
                let length = PART.min(VANILLA_LENGTH - offset);
                require(data.len() == 4 * length.div_ceil(3))?;
                let raw = STANDARD.decode(&data).map_err(|_| DENIED)?;
                require(raw.len() == length && STANDARD.encode(&raw) == data)?;
                upload.extend(raw);
                route.resources.official = Some((id, upload));
                Ok(Value::Null)
            }
            Action::FinishOfficial { transfer_id } => {
                let (_, upload) = take_official(&mut route.resources, &transfer_id)?;
                require(source_key(&upload) == VANILLA_KEY)?;
                import_selected(route, vec![("1.20.1.jar".into(), upload)])
            }
            Action::CancelOfficial { transfer_id } => {
                if route.resources.official.as_ref().is_some_and(|(id, _)| *id == transfer_id) { route.resources.official = None; }
                Ok(Value::Null)
            }
        }
    }
}
