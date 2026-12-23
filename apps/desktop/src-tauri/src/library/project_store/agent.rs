//! Native Agent events, scoped to the main document that received them.

use std::collections::HashMap;
use std::sync::{atomic::{AtomicBool, Ordering}, Arc};

use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use super::{canonical::canonical_json, frames::{self, hash_hex, Scope}, live::LiveDocument,
    sides::{read_project_side, slots::{SideKey, SideStore}}, sites::{self, Creation}, RecordRoute, Result};
use crate::library::{database_error as db, project_store::frames::RecordTime};

const DENIED: &str = "Native Agent event is unavailable or does not cover this request";
const LOCAL_OWNER: &str = "archivox-local-mcp-v1";
fn require(ok: bool) -> Result<()> { ok.then_some(()).ok_or_else(|| DENIED.into()) }

fn random_id(route: &RecordRoute) -> Result<String> {
    route.writer.query_row("SELECT lower(hex(randomblob(32)))", [], |row| row.get(0)).map_err(db)
}

fn identity(value: &str) -> bool {
    !value.is_empty() && value.len() <= 512 && !value.chars().any(char::is_control)
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum Source {
    Relay { lease: String, call: String },
    Provider { request: String, call: String },
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Selector {
    id: String,
    owner: String,
    project_id: String,
    expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    editor_scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_revision: Option<u64>,
}

#[derive(Clone)]
struct VerifiedEvent {
    selector: Selector,
    source: Source,
    action: String,
    args: Value,
}

struct RelayLease {
    origin: String,
    project: String,
    expires: i64,
}

#[derive(Default)]
pub(super) struct State {
    leases: HashMap<String, RelayLease>,
    events: HashMap<String, VerifiedEvent>,
    provider_owner: Option<String>,
    editor: Option<(String, String, u64)>,
    outcomes: HashMap<String, (i64, Value)>,
}

impl State {
    pub(super) fn prune(&mut self, now: i64) {
        self.leases.retain(|_, lease| lease.expires > now);
        self.events.retain(|_, event| event.selector.expires_at > now);
        self.outcomes.retain(|_, (deadline, _)| *deadline > now);
    }

    pub(super) fn current_agent_editor(&self) -> Option<(&str, &str, u64)> {
        self.editor.as_ref().map(|(p,s,e)| (p.as_str(), s.as_str(), *e))
    }
}

fn expire(route: &mut RecordRoute) -> Result<()> {
    route.agent.prune(RecordTime::now()?.millis());
    Ok(())
}

fn retire_where(route: &mut RecordRoute, predicate: impl Fn(&VerifiedEvent) -> bool) -> Result<()> {
    route.agent.events.retain(|_, event| !predicate(event));
    Ok(())
}

fn verified_event(route: &RecordRoute, id: &str) -> Result<VerifiedEvent> {
    let now = RecordTime::now()?.millis();
    let event = route.agent.events.get(id).filter(|e| e.selector.expires_at > now).ok_or(DENIED)?;
    if let Source::Relay { lease, .. } = &event.source {
        require(route.agent.leases.get(lease).is_some_and(|current| current.expires > now))?;
    }
    Ok(event.clone())
}

pub(super) struct SiteUnitEvent {
    pub(super) project: String,
    pub(super) owner: String,
    pub(super) action: String,
    pub(super) args: Value,
    pub(super) editor: (String, String, u64),
    pub(super) original_editor: Option<(String, u64)>,
    deadline: i64,
}

impl SiteUnitEvent {
    pub(super) fn check_live(&self) -> Result<()> {
        require(self.deadline > RecordTime::now()?.millis())
    }
}

pub(super) fn site_unit_event(route: &RecordRoute, id: &str) -> Result<SiteUnitEvent> {
    let event = verified_event(route, id)?;
    let Source::Relay { lease, .. } = &event.source else { return Err(DENIED.into()); };
    let lease = route.agent.leases.get(lease).ok_or(DENIED)?;
    let (project, editor, revision) = route.agent.current_agent_editor().ok_or(DENIED)?;
    require(event.selector.owner == LOCAL_OWNER && lease.project == event.selector.project_id)?;
    Ok(SiteUnitEvent {
        project: event.selector.project_id,
        owner: event.selector.owner,
        action: event.action,
        args: event.args,
        editor: (project.to_owned(), editor.to_owned(), revision),
        original_editor: event.selector.editor_scope.zip(event.selector.context_revision),
        deadline: event.selector.expires_at.min(lease.expires),
    })
}

pub(super) fn site_proposal_event(route: &RecordRoute, id: &str, op_id: &str, site_id: &str,
    expected: u64) -> Result<(SiteUnitEvent, String)> {
    let event = site_unit_event(route, id)?;
    let (project, editor, context_revision) = &event.editor;
    require(event.action == "site.propose" && event.args.as_object().is_some_and(|args| args.len() == 3) &&
        event.args["opId"] == op_id &&
        event.args["plan"]["id"] == site_id && event.args["siteRev"] == expected &&
        project == &event.project &&
        event.original_editor.as_ref().is_some_and(|(scope, revision)| scope == editor && revision == context_revision))?;
    let digest = site_digest(json!(["site.propose", event.args]))?;
    Ok((event, digest))
}

pub(super) struct SiteCreationEvent {
    selector: Selector,
    name: String,
    guards: Value,
    deadline: i64,
}

pub(super) fn site_creation_event(route: &RecordRoute, creation: &Creation) -> Result<SiteCreationEvent> {
    let event = verified_event(route, &creation.event_id)?;
    let Source::Relay { lease, .. } = &event.source else { return Err(DENIED.into()); };
    let lease = route.agent.leases.get(lease).ok_or(DENIED)?;
    let (project, editor, revision) = route.agent.current_agent_editor().ok_or(DENIED)?;
    let guards = &event.args["guards"];
    require(event.action == "site.create" && event.args["opId"] == creation.op_id &&
        event.selector.owner == LOCAL_OWNER && event.selector.project_id == project &&
        lease.project == project &&
        event.selector.editor_scope.as_deref() == Some(editor) && event.selector.context_revision == Some(revision) &&
        guards["projectId"] == project && guards["contextRevision"] == revision)?;
    let name = event.args["name"].as_str().and_then(sites::normalize_name).ok_or(DENIED)?.to_owned();
    let deadline = event.selector.expires_at.min(lease.expires);
    Ok(SiteCreationEvent { selector: event.selector, name, guards: guards.clone(), deadline })
}

fn site_digest(value: Value) -> Result<String> {
    Ok(hash_hex::encode(&Sha256::digest(canonical_json(&value)?).into()))
}

impl SiteCreationEvent {
    pub(super) fn check_live(&self) -> Result<()> {
        require(self.deadline > RecordTime::now()?.millis())
    }

    pub(super) fn registered_name(&self, tx: &rusqlite::Transaction<'_>, principal: &str, creation: &Creation) -> Result<&str> {
        let project = &self.selector.project_id;
        let owner = &self.selector.owner;
        let scope = Scope::new(project, principal)?;
        let head: Value = serde_json::from_str(&frames::read_head(tx, &scope)?.ok_or(DENIED)?).map_err(|_| DENIED)?;
        require(head["id"] == *project && head["generation"] == self.guards["revision"] && head["summary"]["archived"] != true)?;
        let owner_key = serde_json::to_string(&json!([project, owner])).map_err(|_| DENIED)?;
        let key = format!("op:{}", site_digest(json!([owner_key, creation.op_id]))?);
        let digest = site_digest(json!(["site.create", { "name": self.name, "opId": creation.op_id, "guards": self.guards }]))?;
        require(creation.proof == site_digest(json!(["site.create", key, digest, creation.id]))?)?;
        let side_id = serde_json::to_string(&json!([project, owner, key])).map_err(|_| DENIED)?;
        let row = read_project_side(tx, project, &SideKey { store: SideStore::AgentReceipts, id: side_id })?.ok_or(DENIED)?;
        let operation = &row.value["operation"];
        let receipt = &operation["receipt"];
        require(operation["digest"] == digest && receipt["action"] == "site.create" && receipt["scope"] == "durable" &&
            receipt["status"] == "unknown" && receipt["projectId"] == *project && receipt["opId"] == creation.op_id &&
            receipt["resultRef"] == creation.id && receipt["changed"] == 0 &&
            receipt["before"] == head["generation"] && receipt["after"] == head["generation"])?;
        self.check_live()?;
        Ok(&self.name)
    }
}

fn insert(route: &mut RecordRoute, source: Source, owner: String, project_id: String,
    editor: Option<(String,u64)>, action: String, args: Value, expires_at: i64) -> Result<Selector> {
    if let Some(event) = route.agent.events.values().find(|event| event.source == source) {
        return Ok(event.selector.clone());
    }
    let (editor_scope, context_revision) = editor.unzip();
    let selector = Selector { id: random_id(route)?, owner, project_id, expires_at, editor_scope, context_revision };
    route.agent.events.insert(selector.id.clone(), VerifiedEvent { selector: selector.clone(), source, action, args });
    Ok(selector)
}

fn invocation(name: &str, input: Value) -> Option<(String, Value)> {
    static CATALOG: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| {
        serde_json::from_str(include_str!("../../../../../relay/generated/catalog.runtime.json")).expect("checked runtime catalog")
    });
    input.as_object()?;
    if name == "domain_call" {
        let (domain, action) = (input["domain"].as_str()?, input["action"].as_str()?);
        let key = format!("{domain}.{action}");
        let exposure = &CATALOG["leaves"][&key]["exposure"];
        if exposure["kind"] != "domain" || exposure["domain"] != domain || exposure["action"] != action { return None; }
        return input.get("args").filter(|args| args.is_object()).cloned().map(|args| (key, args));
    }
    CATALOG["wireGroups"].get(name)?;
    let action = match name {
        "edit_preview" => {
            input["guards"].as_object()?;
            match input["edit"]["kind"].as_str()? {
                "material" => "edit_material",
                "cells" => "edit_cells",
                _ => return None,
            }
        }
        "scene_render" if !matches!(input["source"].as_str(), Some("direction" | "scene" | "viewport")) ||
            (input["source"] == "direction" && input.get("download").is_some()) => return None,
        _ => name,
    };
    Some((action.to_owned(), input))
}

/// Narrow transport bridge. Provider and relay code never receive RecordRoute.
#[derive(Clone)]
pub(crate) struct Document(Arc<LiveDocument>);

impl Document {
    pub(in crate::library) fn new(document: Arc<LiveDocument>) -> Self { Self(document) }

    pub(crate) fn relay_registered(&self, lease: &str, origin: &str, session: &str, project: &str, expires: i64) -> Result<()> {
        self.0.with_records(|route| {
            expire(route)?;
            require([lease, origin, session, project].into_iter().all(identity) && expires > RecordTime::now()?.millis()
                && !route.agent.leases.contains_key(lease))?;
            route.agent.leases.insert(lease.to_owned(), RelayLease { origin: origin.into(),
                project: project.into(), expires });
            Ok(())
        })
    }

    pub(crate) fn relay_poll(&self, lease: &str, origin: &str) -> Result<()> {
        self.0.with_records(|route| {
            expire(route)?;
            let now = RecordTime::now()?.millis();
            require(route.agent.leases.get(lease).is_some_and(|entry| entry.origin == origin && entry.expires > now))
        })
    }

    pub(crate) fn relay_retire(&self, lease: &str, origin: &str) -> Result<()> {
        self.0.with_records(|route| {
            if route.agent.leases.get(lease).is_some_and(|entry| entry.origin == origin) {
                route.agent.leases.remove(lease);
                retire_where(route, |event| matches!(&event.source, Source::Relay { lease: key, .. } if key == lease))?;
            }
            Ok(())
        })
    }

    /// Called only for a 200 reply to native /studio/poll, after the relay has
    /// checked the lease, origin and optional project against the server window.
    pub(crate) fn relay_delivery(&self, lease: &str, origin: &str, project: Option<&str>, expires: i64, reply: &Value) -> Result<Value> {
        self.0.with_records(|route| {
            let now = RecordTime::now()?.millis();
            let active = route.agent.leases.get_mut(lease).filter(|entry| entry.origin == origin && entry.expires > now).ok_or(DENIED)?;
            require(expires > now && reply["status"] == "connected")?;
            active.expires = expires;
            let Some(project) = project else { return Ok(Value::Null); };
            let changed = active.project != project;
            active.project = project.into();
            if changed {
                retire_where(route, |event| matches!(&event.source, Source::Relay { lease: key, .. } if key == lease))?;
            }
            let call = &reply["call"];
            let Some(call_id) = call["id"].as_str().filter(|id| identity(id)) else { return Ok(Value::Null); };
            let Some((action, args)) = call["name"].as_str().and_then(|name| invocation(name, call["args"].clone()))
                else { return Ok(Value::Null); };
            let start_by = RecordTime::from_millis(reply["startBy"].as_i64().ok_or(DENIED)?)?;
            let finish_by = reply.get("finishBy").map(|time| RecordTime::from_millis(time.as_i64().ok_or(DENIED)?)).transpose()?;
            require(finish_by.is_none_or(|finish| finish.millis() >= start_by.millis()))?;
            require(action != "site.propose" || finish_by.is_some())?;
            let until = finish_by.unwrap_or(start_by).millis();
            if start_by.millis() <= now || until <= now { return Ok(Value::Null); }
            let scope = route.agent.current_agent_editor().filter(|(current, ..)| *current == project)
                .map(|(_, scope, epoch)| (scope.to_owned(), epoch));
            let source = Source::Relay { lease: lease.to_owned(), call: call_id.to_owned() };
            let selector = insert(route, source, LOCAL_OWNER.into(), project.into(), scope, action, args, until)?;
            Ok(json!(selector))
        })
    }

    pub(crate) fn provider_context(&self) -> Result<Option<ProviderContext>> {
        self.0.with_records(|route| {
            expire(route)?;
            let Some((project, scope, context_revision)) = route.agent.current_agent_editor() else { return Ok(None); };
            Ok(Some(ProviderContext { project: project.to_owned(), editor: scope.to_owned(), context_revision, document: self.clone() }))
        })
    }

    pub(crate) fn provider_retire(&self, request: &str) -> Result<()> {
        self.0.with_records(|route| retire_where(route, |event| matches!(&event.source, Source::Provider { request: id, .. } if id == request)))
    }
}

pub(crate) struct ProviderContext {
    project: String,
    editor: String,
    context_revision: u64,
    document: Document,
}

impl ProviderContext {
    /// The reply must have passed native provider catalog and schema checks.
    pub(crate) fn delivery(self, request: &str, reply: &Value, expires: i64, cancelled: &Arc<AtomicBool>) -> Result<Value> {
        self.document.0.with_records(|route| {
            require(!cancelled.load(Ordering::Acquire))?;
            if route.agent.current_agent_editor().is_none_or(|(project, editor, epoch)|
                (project, editor, epoch) != (self.project.as_str(), self.editor.as_str(), self.context_revision)) { return Ok(json!({})); }
            let mut events = serde_json::Map::new();
            let owner = match &route.agent.provider_owner {
                Some(owner) => owner.clone(),
                None => { let owner = random_id(route)?; route.agent.provider_owner = Some(owner.clone()); owner }
            };
            if reply["kind"] == "replace-material" {
                let source = Source::Provider { request: request.to_owned(), call: "$material".into() };
                let args = json!({"fromBlockId":reply["fromBlockId"], "toBlockId":reply["toBlockId"]});
                let selector = insert(route, source, owner, self.project.clone(),
                    Some((self.editor.clone(), self.context_revision)), "edit_material".into(), args, expires)?;
                events.insert("$material".into(), json!(selector));
                require(!cancelled.load(Ordering::Acquire))?;
                return Ok(json!(events));
            }
            let Some(calls) = reply["choices"][0]["message"]["tool_calls"].as_array() else { return Ok(json!(events)); };
            for call in calls {
                let Some(id) = call["id"].as_str().filter(|id| identity(id)) else { continue; };
                let function = &call["function"];
                let Some((action, args)) = function["name"].as_str().and_then(|name| {
                    let args = serde_json::from_str(function["arguments"].as_str()?).ok()?;
                    invocation(name, args)
                }) else { continue; };
                let source = Source::Provider { request: request.to_owned(), call: id.to_owned() };
                let selector = insert(route, source, owner.clone(), self.project.clone(),
                    Some((self.editor.clone(), self.context_revision)), action, args, expires)?;
                events.insert(id.to_owned(), json!(selector));
            }
            require(!cancelled.load(Ordering::Acquire))?;
            Ok(json!(events))
        })
    }
}
/// Editor notifications scope provider replies to the still-open document.
/// User confirmation and preview state live in the renderer.
pub(super) fn dispatch(route: &mut RecordRoute, request: &Value) -> Result<Value> {
    let field = |key: &str| request[key].as_str().filter(|s| identity(s)).ok_or(DENIED);
    match request["op"].as_str() {
        Some("agentEditor") => {
            let scope = field("scopeId")?;
            if request.get("projectId").is_some() {
                let project = field("projectId")?;
                let revision = request["contextRevision"].as_u64().ok_or(DENIED)?;
                route.agent.editor = Some((project.into(), scope.into(), revision));
            } else if route.agent.editor.as_ref().is_some_and(|(_, id, _)| id == scope) {
                route.agent.editor = None;
            }
        }
        Some("agentRetire") => {
            let id = field("event")?;
            route.agent.events.remove(id);
        }
        Some("agentFileEffect") => {
            let now = RecordTime::now()?.millis();
            return Ok(route.agent.outcomes.get(field("event")?).filter(|(deadline, _)| *deadline > now)
                .map(|(_, result)| result.clone()).unwrap_or_default());
        }
        _ => return Err(DENIED.into()),
    }
    Ok(Value::Null)
}

pub(crate) struct AgentFileEffect {
    document: Arc<LiveDocument>,
    id: String,
    event: VerifiedEvent,
    expire_on_drop: bool,
}

impl AgentFileEffect {
    pub(in crate::library) fn begin(document: Arc<LiveDocument>, id: String, kind: &str, project_mode: Option<&str>) -> Result<Self> {
        let event = document.with_records(|route| verified_event(route, &id))?;
        require(event.args["download"] == true && match event.action.as_str() {
            "scene_render" => kind == "png" && project_mode.is_none(),
            "project.export" if kind == "voxelproj" => {
                let requested = event.args.get("mode").map_or(Some("full"), Value::as_str);
                event.args["format"] == kind && matches!(project_mode, Some("full" | "current")) && project_mode == requested
            }
            "project.export" => kind != "voxelsite" && project_mode.is_none() && event.args["format"] == kind,
            _ => false,
        })?;
        Ok(Self { document, id, event, expire_on_drop: project_mode.is_some() })
    }

    pub(crate) fn recheck(&self) -> Result<()> {
        self.document.with_records(|route| verified_event(route, &self.id).map(|_| ()))
    }

    pub(crate) fn publishing(&mut self) {
        // After attempting publication, only a successful publish can settle the effect here.
        self.expire_on_drop = false;
    }

    fn report(&mut self, status: &str) {
        self.expire_on_drop = false;
        let id = std::mem::take(&mut self.id);
        let _ = self.document.with_records(|route| {
            // A dialog may finish after the relay deadline. Keep its result briefly for the original writer.
            let deadline = RecordTime::now()?.millis() + 60_000;
            route.agent.events.remove(&id);
            if status != "expired" || !route.agent.outcomes.contains_key(&id) {
                route.agent.outcomes.insert(id, (deadline, json!({"event":self.event.selector,"status":status})));
            }
            Ok(())
        });
    }

    pub(crate) fn committed(mut self) { self.report("committed"); }
    pub(crate) fn declined(mut self) { self.report("declined"); }
}

impl Drop for AgentFileEffect {
    fn drop(&mut self) {
        if self.expire_on_drop { self.report("expired"); }
    }
}

