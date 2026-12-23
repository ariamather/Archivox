//! The Unit intent is the only authority for the corresponding import and settlement.

use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{agent::{site_unit_event, SiteUnitEvent}, canonical, frames::{self, hash_hex, Scope},
    receipt_result, sides::{self, slots::{SideKey, SideStore}}, sites, RecordRoute, Result};
use crate::library::database_error as db;

const INVALID: &str = "Native Site Unit evidence is unavailable or does not cover this operation";

fn require(ok: bool) -> Result<()> {
    ok.then_some(()).ok_or_else(|| INVALID.into())
}

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key].as_str().filter(|v| !v.trim().is_empty() && v.len() <= 512 && !v.chars().any(char::is_control))
        .ok_or_else(|| INVALID.into())
}

fn digest(value: Value) -> Result<String> {
    Ok(hash_hex::encode(&Sha256::digest(canonical::canonical_json(&value)?).into()))
}

fn valid_op(value: &str) -> bool {
    value.len() <= 128 && !value.is_empty() && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

fn action(value: &str) -> bool { matches!(value, "site.focus_unit" | "site.unfocus_unit") }

fn unit_key(owner: &str, op: &str) -> Result<String> { Ok(format!("unit/{}", digest(json!([owner, op]))?)) }

pub(super) fn side_address(project: &str, owner: &str, op: &str, done: bool) -> Result<(String, String)> {
    let owner_key = serde_json::to_string(&json!([project, owner])).map_err(|_| INVALID)?;
    let key = format!("op:{}{}", digest(json!([owner_key, op]))?, if done { ":done" } else { "" });
    let id = serde_json::to_string(&json!([project, owner, key])).map_err(|_| INVALID)?;
    Ok((format!("agent-edit:{}", hash_hex::encode(&Sha256::digest(id.as_bytes()).into())), id))
}

fn pointer(tx: &Transaction<'_>, key: &str) -> Result<Option<(String, String, String)>> {
    tx.query_row("SELECT project_id, op_id, request_digest FROM project_record_creation_keys_v3 WHERE creation_id=?1",
        [key], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).optional().map_err(db)
}

pub(super) fn read_head(tx: &Transaction<'_>, principal: &str, project: &str) -> Result<Value> {
    let head = frames::read_head(tx, &Scope::new(project, principal)?)?.ok_or(INVALID)?;
    let head: Value = serde_json::from_str(&head).map_err(|_| INVALID)?;
    require(head["summary"]["archived"] != true && head["summary"]["workflowMode"] != "strict_replication")?;
    Ok(head)
}

pub(super) fn check_workflow(tx: &Transaction<'_>, project: &str, expected: &Value) -> Result<()> {
    let observed = sides::active_workflow(tx, project)?;
    if observed.as_ref().is_some_and(|row| !row.archived) {
        let side = sides::read_project_side(tx, project, &SideKey { store: SideStore::WorkflowRuns, id: project.into() })?
            .ok_or(INVALID)?;
        let nodes = side.value["run"]["nodes"].as_object().ok_or(INVALID)?;
        require(side.value["execution"]["attempt"].is_null() && !nodes.values().any(|node|
            matches!(node["status"].as_str(), Some("running" | "awaiting_review"))))?;
    }
    require(match observed {
        None => expected.is_null(),
        Some(row) => expected["runId"] == row.run_id && expected["runVersion"] == row.run_version &&
            expected["archived"].as_bool().unwrap_or(false) == row.archived,
    })
}

pub(super) struct Proof {
    wire: Value,
    event: SiteUnitEvent,
    key: String,
}

impl Proof {
    pub(super) fn new(route: &RecordRoute, wire: Value) -> Result<Self> {
        let event = site_unit_event(route, text(&wire, "eventId")?)?;
        let op = text(&wire, "opId")?;
        let phase = text(&wire, "phase")?;
        let reservation = &wire["reservation"];
        require(valid_op(op) && action(&event.action) && wire["action"] == event.action &&
            event.args["opId"] == op && wire["owner"] == event.owner && wire["source"] == event.project &&
            wire["digest"] == digest(json!([event.action, event.args]))? &&
            event.args["guards"]["projectId"] == event.project &&
            reservation["sourceExpected"]["generation"] == event.args["guards"]["revision"] &&
            reservation["siteId"] == event.args["siteId"] && reservation["unitId"] == event.args["unitId"] &&
            reservation["siteRev"] == event.args["siteRev"])?;
        let original = event.original_editor.as_ref().ok_or(INVALID)?;
        require(event.args["guards"]["contextRevision"] == original.1)?;
        let (project, editor, revision) = &event.editor;
        if phase == "settle" {
            require(reservation["targetId"] == *project && wire["editorScope"] == *editor && wire["contextRevision"] == *revision)?;
        } else {
            require(matches!(phase, "register" | "import" | "resume" | "checkout") && event.project == *project &&
                original == &(editor.clone(), *revision))?;
        }
        let key = unit_key(&event.owner, op)?;
        Ok(Self { wire, event, key })
    }

    pub(super) fn reservation(&self) -> &Value { &self.wire["reservation"] }
    pub(super) fn checkout_manifest(&self) -> &Value { &self.wire["manifestHash"] }
    pub(super) fn checkout_stage(&self) -> &Value { &self.wire["stageDigest"] }
    pub(super) fn phase(&self) -> &str { self.wire["phase"].as_str().unwrap_or_default() }
    pub(super) fn target(&self) -> &Value { &self.wire["target"] }
    pub(super) fn target_workflow(&self) -> &Value { &self.wire["targetWorkflow"] }

    pub(super) fn verify_source(&self, tx: &Transaction<'_>, principal: &str) -> Result<()> {
        let project = &self.event.project;
        let head = read_head(tx, principal, project)?;
        require(canonical::head_token(&head)? == self.reservation()["sourceExpected"])?;
        check_workflow(tx, project, &self.reservation()["sourceWorkflow"])?;
        self.event.check_live()
    }

    pub(super) fn verify_intent(&self, tx: &Transaction<'_>, principal: &str) -> Result<()> {
        self.verify_source(tx, principal)?;
        let (op, row) = self.address(false)?;
        let expected = (self.event.project.clone(), op, text(&self.wire, "digest")?.to_owned());
        require(pointer(tx, &self.key)?.as_ref() == Some(&expected))?;
        let value = self.check_row(tx, principal, row, false)?;
        require(value["result"] == *self.reservation())
    }

    fn address(&self, complete: bool) -> Result<(String, String)> {
        side_address(&self.event.project, &self.event.owner, text(&self.wire, "opId")?, complete)
    }

    fn check_row(&self, tx: &Transaction<'_>, principal: &str, id: String, complete: bool) -> Result<Value> {
        let side = sides::read_project_side(tx, &self.event.project, &SideKey { store: SideStore::AgentReceipts, id: id.clone() })?
            .ok_or(INVALID)?;
        let operation = &side.value["operation"];
        let receipt = &operation["receipt"];
        let reservation = self.reservation();
        let generation = &reservation["sourceExpected"]["generation"];
        let site_rev = if complete { &self.wire["siteRev"] } else { &reservation["siteRev"] };
        require(operation["digest"] == self.wire["digest"] && receipt["opId"] == self.wire["opId"] &&
            receipt["projectId"] == self.event.project && receipt["action"] == self.event.action &&
            receipt["scope"] == "durable" && receipt["status"] == if complete { "committed" } else { "unknown" } &&
            receipt["resultRef"] == reservation["targetId"] && receipt["siteId"] == reservation["siteId"] &&
            receipt["unitId"] == reservation["unitId"] && receipt["siteRev"] == *site_rev &&
            receipt["before"] == *generation && receipt["after"] == *generation && receipt["changed"] == 0)?;
        let (op, _) = self.address(complete)?;
        let stored = receipt_result::load(tx, &self.event.project, &op)?.ok_or(INVALID)?;
        let compact = canonical::parse_canonical_json(&receipt_result::result(tx, principal, &stored)?)?;
        require(compact["kind"] == "agent-operation" && compact["id"] == id &&
            compact["rowDigest"] == digest(side.value.clone())? &&
            compact["operation"] == json!({"digest":self.wire["digest"],"receipt":receipt}))?;
        Ok(operation.clone())
    }

    pub(super) fn check_commit(&self, control: &Value, site: Option<&Value>, snapshot: Option<&Value>) -> Result<()> {
        let phase = self.phase();
        let reservation = self.reservation();
        match phase {
            "register" | "settle" => {
                let complete = phase == "settle";
                let (key, _) = self.address(complete)?;
                require(control["projectId"] == self.event.project && control["opId"] == key &&
                    control["origin"] == "agent" && control["mutation"]["kind"] == "none" &&
                    control["expected"] == reservation["sourceExpected"] && control["result"].is_object() &&
                    control["sideRefs"].as_array().is_some_and(|refs| refs.len() == 1) && site.is_none())
            }
            "import" => {
                let site = site.ok_or(INVALID)?;
                let snapshot = snapshot.ok_or(INVALID)?;
                require(self.event.action == "site.focus_unit" && control["projectId"] == reservation["targetId"] &&
                    control["opId"] == reservation["importOpId"] && control["origin"] == "user" &&
                    control["expected"].is_null() && control["mutation"]["kind"] == "create" &&
                    control["next"]["summary"]["workflowMode"] != "strict_replication" &&
                    control["next"]["summary"]["updated"] == reservation["updated"] &&
                    site["id"] == reservation["siteId"] && site["manifest"] == reservation["originalManifestHash"] &&
                    snapshot["mode"] == reservation["mode"] && snapshot["sourceRevision"] == reservation["originRevision"])
            }
            "resume" => {
                require(self.event.action == "site.focus_unit" && reservation["mode"] == "full" &&
                    reservation["importOpId"].is_string() && control["projectId"] == reservation["targetId"] &&
                    control["origin"] == "workflow" && control["mutation"]["kind"] == "none" &&
                    control["expected"]["generation"] == 1 && control["guard"].is_null() &&
                    text(control, "opId")?.starts_with("workflow-resume:") && site.is_none())
            }
            _ => Err(INVALID.into()),
        }
    }

    fn verify_reservation(&self, tx: &Transaction<'_>, principal: &str) -> Result<()> {
        let reservation = self.reservation();
        let target = text(reservation, "targetId")?;
        if reservation["importOpId"].is_string() {
            require(self.event.action == "site.focus_unit" && target != self.event.project &&
                valid_op(text(reservation, "importOpId")?) && reservation["updated"].as_u64().is_some())?;
            require(frames::read_head(tx, &Scope::new(target, principal)?)?.is_none())
        } else {
            let head = read_head(tx, principal, target)?;
            require((self.event.action == "site.focus_unit" || target == self.event.project) &&
                reservation["originProjectId"] == target && reservation["originRevision"] == head["generation"] &&
                head["root"] == reservation["originalRoot"] && canonical::head_token(&head)? == reservation["reusedExpected"])?;
            check_workflow(tx, target, &reservation["reusedWorkflow"])
        }
    }

    pub(super) fn publish_commit(&self, tx: &Transaction<'_>, principal: &str) -> Result<()> {
        if self.phase() == "register" {
            self.verify_source(tx, principal)?;
            sites::verify_unit_source(tx, self.reservation())?;
            self.verify_reservation(tx, principal)?;
            let (op, row) = self.address(false)?;
            require(self.check_row(tx, principal, row, false)?["result"] == *self.reservation())?;
            tx.execute("INSERT INTO project_record_creation_keys_v3 (creation_id,project_id,op_id,request_digest)
                VALUES (?1,?2,?3,?4)", params![self.key, self.event.project, op, self.wire["digest"].as_str()]).map_err(db)?;
        } else {
            self.verify_intent(tx, principal)?;
            match self.phase() {
                "import" | "resume" => {
                    sites::verify_unit_source(tx, self.reservation())?;
                    self.verify_import(tx, principal)?;
                }
                "settle" => {
                    self.verify_target(tx, principal)?;
                    let (_, row) = self.address(true)?;
                    self.check_row(tx, principal, row, true)?;
                    sites::verify_unit_settlement(tx, self.reservation(), &self.wire["siteRev"], &self.wire["siteRoot"], self.target())?;
                }
                _ => return Err(INVALID.into()),
            }
        }
        self.event.check_live()
    }

    fn verify_import(&self, tx: &Transaction<'_>, principal: &str) -> Result<()> {
        let reservation = self.reservation();
        let target = text(reservation, "targetId")?;
        let head = read_head(tx, principal, target)?;
        let origin = &head["summary"]["origin"];
        require(head["generation"] == 1 && head["refs"]["current"]["hash"] == reservation["originalRoot"] &&
            origin["projectId"] == reservation["originProjectId"] && origin["revision"] == reservation["originRevision"])?;
        let op = text(reservation, "importOpId")?;
        let receipt = receipt_result::load(tx, target, op)?.ok_or(INVALID)?;
        require(receipt["before"].is_null() && receipt["after"] == canonical::head_token(&head)?)
    }

    pub(super) fn verify_target(&self, tx: &Transaction<'_>, principal: &str) -> Result<()> {
        let target = text(self.reservation(), "targetId")?;
        let head = read_head(tx, principal, target)?;
        require(canonical::head_token(&head)? == *self.target())?;
        check_workflow(tx, target, self.target_workflow())
    }

    pub(super) fn verify_checkout(&self, tx: &Transaction<'_>, principal: &str) -> Result<()> {
        require(self.phase() == "checkout" && self.event.action == "site.focus_unit")?;
        self.verify_intent(tx, principal)?;
        self.verify_target(tx, principal)?;
        self.verify_import(tx, principal)
    }

    pub(super) fn check_live(&self) -> Result<()> { self.event.check_live() }
}

pub(super) fn deny_unproved(tx: &Transaction<'_>, principal: &str, control: &Value, has_unit_proof: bool) -> Result<()> {
    let op = text(control, "opId")?;
    let denied = |value: &Value| value.as_str().is_some_and(|name| name == "site.propose" || !has_unit_proof && action(name));
    let project = text(control, "projectId")?;
    if control.get("result").is_some_and(|value| !value.is_null()) {
        let receipt = receipt_result::load(tx, project, op)?.ok_or(INVALID)?;
        let raw = receipt_result::result(tx, principal, &receipt)?;
        let compact = canonical::parse_canonical_json(&raw)?;
        require(!denied(&compact["operation"]["receipt"]["action"]))?;
    }
    for check in control["sideChecks"].as_array().ok_or(INVALID)? {
        if check["store"] != "agentReceipts" { continue; }
        let key = SideKey { store: SideStore::AgentReceipts, id: check["id"].as_str().ok_or(INVALID)?.to_owned() };
        if let Some(row) = sides::read_project_side(tx, project, &key)? {
            require(!denied(&row.value["operation"]["receipt"]["action"]))?;
        }
    }
    Ok(())
}

pub(super) fn read_evidence(route: &mut RecordRoute, request: &Value) -> Result<Value> {
    let event = site_unit_event(route, text(request, "eventId")?)?;
    let owner = text(request, "owner")?;
    let op = text(request, "opId")?;
    require(owner == event.owner && valid_op(op) && event.editor.0 == event.project)?;
    if event.args["opId"] != op {
        require(!action(&event.action))?;
        return Ok(Value::Null);
    }
    let tx = route.writer.transaction().map_err(db)?;
    let Some((project, stored_op, request_digest)) = pointer(&tx, &unit_key(owner, op)?)? else { return Ok(Value::Null); };
    let read = |done| -> Result<Option<Value>> {
        let (id, row) = side_address(&project, owner, op, done)?;
        require(done || stored_op == id)?;
        let Some(receipt) = receipt_result::load(&tx, &project, &id)? else { return Ok(None); };
        let raw = receipt_result::result(&tx, &route.principal, &receipt)?;
        let compact = canonical::parse_canonical_json(&raw)?;
        let detail = &compact["operation"]["receipt"];
        require(compact["kind"] == "agent-operation" && compact["id"] == row &&
            compact["operation"]["digest"] == request_digest && detail["opId"] == op &&
            detail["projectId"] == project && detail["action"].as_str().is_some_and(action) &&
            detail["status"] == if done { "committed" } else { "unknown" })?;
        let key = SideKey { store: SideStore::AgentReceipts, id: row };
        if let Some(side) = sides::read_project_side(&tx, &project, &key)? {
            require(compact["rowDigest"] == digest(side.value.clone())? &&
                side.value["operation"]["receipt"] == *detail)?;
        }
        Ok(Some(json!({ "receipt": receipt, "result": raw })))
    };
    let mut reply = json!({ "pointer": { "sourceProjectId": project, "storageOpId": stored_op, "digest": request_digest },
        "intent": read(false)?.ok_or(INVALID)? });
    if let Some(done) = read(true)? { reply["done"] = done; }
    event.check_live()?;
    Ok(reply)
}
