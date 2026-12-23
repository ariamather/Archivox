//! Bind a renderer-prepared layout to the original Relay declaration and its receipt.

use super::{bound_manifest, bound_record, frames, head, metadata_hash, metadata_payload, publish, staged_reference,
    parse_hash, verify_checkout_stage, Hash, RecordRef, RecordTime, Scope, Stage, Transaction, Update, CONFLICT, MAX_GENERATION};
use crate::library::{database_error as db, project_store::{agent::{site_proposal_event, SiteUnitEvent},
    agent_unit, canonical::{canonical_json, head_token, parse_canonical_json}, codec::pages,
    frames::{hash_hex, live::{self as catalog, ProjectRoute}}, migration::workflow_side_digest,
    receipt_result, sides::{self, slots::{read_side_json, read_side_refs, SideKey, SideStore}},
    RecordRoute, Result}};
use rusqlite::params;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

const INVALID: &str = "Invalid Site layout proposal publication";
const WORKFLOW: &str = "SITE_LAYOUT_WORKFLOW_ACTIVE";
const SETS: [&str; 7] = ["parcels", "units", "instances", "ports", "links", "keepouts", "kits"];

fn require(ok: bool) -> Result<()> { ok.then_some(()).ok_or_else(|| INVALID.into()) }

fn text(value: &Value) -> Result<&str> { value.as_str().ok_or_else(|| INVALID.into()) }

fn array(value: &Value) -> Result<&[Value]> { value.as_array().map(Vec::as_slice).ok_or_else(|| INVALID.into()) }

fn fields(value: &Value, mandatory: &[&str], optional: &[&str]) -> Result<()> {
    let object = value.as_object().ok_or(INVALID)?;
    require(mandatory.iter().all(|key| object.contains_key(*key)) &&
        object.keys().all(|key| mandatory.contains(&key.as_str()) || optional.contains(&key.as_str())))
}

fn digest(value: &Value) -> Result<String> {
    Ok(hash_hex::encode(&Sha256::digest(canonical_json(value)?).into()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Wire {
    event_id: String,
    op_id: String,
    #[serde(with = "hash_hex")]
    base_root: Hash,
    stage_digest: String,
    update: Update,
}

pub(in crate::library::project_store) struct Proof {
    wire: Wire,
    event: SiteUnitEvent,
    digest: String,
    row: String,
}

impl Proof {
    pub(in crate::library::project_store) fn new(route: &RecordRoute, value: Value, control: &Value) -> Result<Self> {
        let wire: Wire = serde_json::from_value(value).map_err(|_| INVALID)?;
        let update = &wire.update;
        let expected = update.expected_site_rev.ok_or(INVALID)?;
        require(update.site_rev <= MAX_GENERATION && expected.checked_add(1) == Some(update.site_rev) &&
            update.creation.is_none() && update.site_unit.is_none() && wire.op_id.len() <= 128 &&
            !wire.op_id.is_empty() && wire.op_id.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b)))?;
        let (event, digest) = site_proposal_event(route, &wire.event_id, &wire.op_id, &update.id, expected)?;
        let (address, row) = agent_unit::side_address(&event.project, &event.owner, &wire.op_id, false)?;
        require(control["origin"] == "agent" && control["projectId"] == event.project && control["opId"] == address &&
            control["mutation"]["kind"] == "none" && control["creation"].is_null() && control["guard"].is_null() &&
            control["expected"].is_object() && control["result"].is_object() &&
            control["sideChecks"] == json!([{"store":"agentReceipts","id":row,"generation":null}]) &&
            array(&control["sideRefs"])?.len() == 1 && control["seal"]["stageId"] != update.lease.stage_id)?;
        Ok(Self { wire, event, digest, row })
    }

    pub(in crate::library::project_store) fn stage(&self) -> &Stage { &self.wire.update.lease }

    pub(in crate::library::project_store) fn publish(&self, tx: &Transaction<'_>, principal: &str, control: &Value) -> Result<()> {
        let now = RecordTime::now()?;
        self.event.check_live()?;
        let source = agent_unit::read_head(tx, principal, &self.event.project)?;
        require(source == control["next"] && head_token(&source)? == control["expected"])?;
        let side = self.checked_side(tx, principal, control, &source["generation"])?;
        let update = &self.wire.update;
        let observed = head(tx, &update.id)?.ok_or(CONFLICT)?;
        if Some(observed.summary.site_rev) != update.expected_site_rev || observed.root != self.wire.base_root {
            return Err(CONFLICT.into());
        }
        let mut capture = Capture { tx, update, now, scope: Scope::new(&update.lease.project_id, principal)?, new: BTreeSet::new() };
        verify_checkout_stage(tx, &update.lease, &json!(self.wire.stage_digest))?;
        let result = capture.verify(observed.root, observed.summary.site_rev, &self.event.args["plan"], &self.event.project)?;
        require(side["result"] == result)?;
        let final_time = RecordTime::now()?;
        self.event.check_live()?;
        publish(tx, principal, update, final_time, None, true)?;
        self.event.check_live()?;
        require(update.lease.expires_at > RecordTime::now()?.millis())
    }

    fn checked_side(&self, tx: &Transaction<'_>, principal: &str, control: &Value, generation: &Value) -> Result<Value> {
        let side = sides::read_project_side(tx, &self.event.project, &SideKey { store: SideStore::AgentReceipts, id: self.row.clone() })?
            .ok_or(INVALID)?;
        let operation = &side.value["operation"];
        fields(operation, &["digest", "receipt", "result"], &[])?;
        let receipt = json!({"opId":self.wire.op_id, "action":"site.propose", "projectId":self.event.project,
            "scope":"durable", "status":"committed", "resultRef":self.wire.update.id, "siteRev":self.wire.update.site_rev,
            "before":generation, "after":generation, "changed":0, "replayed":false});
        let key = serde_json::from_str::<Value>(&self.row).map_err(|_| INVALID)?;
        require(side.value["id"] == self.row && operation["digest"] == self.digest && operation["receipt"] == receipt &&
            side.value["receipt"]["windowSessionId"] == self.event.owner && side.value["receipt"]["operationId"] == key[2] &&
            side.value["receipt"]["generationBefore"] == *generation && side.value["receipt"]["generationAfter"] == *generation &&
            side.value["receipt"]["changed"] == 0)?;
        let stored = receipt_result::load(tx, &self.event.project, text(&control["opId"])?)?.ok_or(INVALID)?;
        let compact = parse_canonical_json(&receipt_result::result(tx, principal, &stored)?)?;
        let row_digest = hash_hex::encode(&workflow_side_digest(&side.value, None)?);
        require(compact == json!({"kind":"agent-operation", "id":self.row, "rowDigest":row_digest,
            "operation":{"digest":self.digest,"receipt":receipt}}))?;
        Ok(operation.clone())
    }
}

struct Capture<'a, 'db> {
    tx: &'a Transaction<'db>,
    scope: Scope,
    update: &'a Update,
    now: RecordTime,
    new: BTreeSet<Hash>,
}

impl Capture<'_, '_> {
    fn stage(&mut self, reference: &RecordRef) -> Result<Vec<u8>> {
        let raw = frames::read_stage_record(self.tx, &self.scope, &self.update.lease, reference, self.now)?;
        self.new.insert(reference.hash);
        Ok(raw)
    }

    fn metadata(&mut self, hash: Hash, kind: u8) -> Result<Value> {
        let reference = staged_reference(self.tx, &self.update.lease, &hash)?;
        require(reference.record_type == 10)?;
        let raw = self.stage(&reference)?;
        parse_canonical_json(metadata_payload(&raw, kind)?)
    }

    fn old(&self, hash: Hash, kind: u8) -> Result<Value> {
        let (reference, raw) = bound_record(self.tx, &self.update.id, &hash)?;
        require(reference.record_type == 10)?;
        parse_canonical_json(metadata_payload(&raw, kind)?)
    }

    fn verify(&mut self, base_root: Hash, base_rev: u64, declared: &Value, source: &str) -> Result<Value> {
        let root = self.update.root;
        let index = self.metadata(root, 64)?;
        let old_index = self.old(base_root, 64)?;
        fields(&index, &["version", "current", "snapshots", "history"], &[])?;
        require(index["version"] == 1 && old_index["version"] == 1 && index["snapshots"] == old_index["snapshots"])?;
        let frame = self.metadata(metadata_hash(&index, "current")?, 66)?;
        let old_frame = self.old(metadata_hash(&old_index, "current")?, 66)?;
        fields(&frame, &["siteRev", "units", "plan"], &["name", "field", "palette"])?;
        require(frame["siteRev"] == self.update.site_rev && old_frame["siteRev"] == base_rev &&
            ["name", "field", "palette"].into_iter().all(|key| frame.get(key) == old_frame.get(key)))?;
        let plan = self.metadata(metadata_hash(&frame, "plan")?, 65)?;
        let old_plan = self.old(metadata_hash(&old_frame, "plan")?, 65)?;
        require(plan["id"] == self.update.id && old_plan["id"] == self.update.id)?;
        require(plan == normalize(declared.clone(), &old_plan)?)?;
        self.verify_palette(&old_frame, &old_plan, &plan)?;
        let changed = changed_fields(&old_plan, &plan)?;
        let retired = self.verify_units(&old_index, &old_frame, &old_plan, &frame, &plan, &changed, source)?;
        self.verify_history(&old_index, &old_frame, &index, &frame, &plan, &retired)?;
        self.check_closure()?;
        let units = array(&frame["units"])?.iter().map(|unit| Ok((text(&unit["id"])?.to_owned(), unit["revision"].clone())))
            .collect::<Result<BTreeMap<_, _>>>()?;
        Ok(json!({"siteId":self.update.id, "baseRev":base_rev, "baseRoot":hash_hex::encode(&base_root),
            "siteRev":self.update.site_rev,"root":hash_hex::encode(&root), "units":units,"changedFields":changed}))
    }

    fn verify_palette(&self, old_frame: &Value, old_plan: &Value, plan: &Value) -> Result<()> {
        let Some(reference) = old_frame.get("palette") else {
            return require(plan["style"].get("palette").is_none());
        };
        let binding = self.old(parse_hash(text(reference)?)?, 68)?;
        let catalog = text(&binding["catalogHash"])?;
        require(old_plan["style"]["catalogHash"] == catalog && plan["style"]["catalogHash"] == catalog &&
            plan["style"]["palette"] == digest(&binding)?)
    }

    fn verify_units(&mut self, old_index: &Value, old_frame: &Value, old_plan: &Value, frame: &Value, plan: &Value,
        changed: &[&str], source: &str) -> Result<BTreeMap<String, Value>> {
        let affected = affected_units(old_plan, plan, changed)?;
        let mut inactive = BTreeSet::from([source.to_owned()]);
        let mut old_projects = BTreeMap::new();
        let mut reserved = BTreeSet::new();
        let old_entries = by_id(&old_frame["units"])?;
        for unit in array(&old_plan["units"])? {
            let id = text(&unit["id"])?;
            let entry = *old_entries.get(id).ok_or(INVALID)?;
            let old_project = text(&unit["projectId"])?;
            let manifest = self.old_project(entry)?;
            let actual = catalog::project_id(&manifest["sourceProjectId"])?;
            reserved.extend([old_project.to_owned(), actual.to_owned()]);
            if affected.contains(id) {
                if !manifest["workflowRun"].is_null() { return Err(WORKFLOW.into()); }
                inactive.insert(actual.to_owned());
            }
            if let Some(changed) = array(&plan["units"])?.iter().find(|next| next["id"] == id) {
                if changed["origin"] != unit["origin"] || changed["territory"] != unit["territory"] {
                    self.verify_territory(changed, &manifest)?;
                }
            }
            let mut retired = entry.clone();
            retired["id"] = json!(old_project);
            old_projects.insert(old_project.to_owned(), retired);
        }
        if let Some(history) = old_index.get("history") {
            for entry in array(&history["retired"])? {
                let id = text(&entry["id"])?;
                let manifest = self.old_project(entry)?;
                reserved.extend([id.to_owned(), catalog::project_id(&manifest["sourceProjectId"])?.to_owned()]);
                require(old_projects.insert(id.to_owned(), entry.clone()).is_none())?;
            }
        }
        self.reserve_snapshots(old_index, &mut reserved)?;
        let entries = by_id(&frame["units"])?;
        let old_units = by_id(&old_plan["units"])?;
        let units = array(&plan["units"])?;
        require(units.len() == entries.len() && units.iter().zip(array(&frame["units"])?).all(|(unit, entry)| unit["id"] == entry["id"]))?;
        for unit in units {
            let id = text(&unit["id"])?;
            let entry = *entries.get(id).ok_or(INVALID)?;
            let project = catalog::project_id(&unit["projectId"])?;
            fields(entry, &["id", "revision", "project"], &[])?;
            require(entry["revision"].as_u64().is_some_and(|n| n <= MAX_GENERATION))?;
            if let Some(old) = old_units.get(id) {
                require(old["projectId"] == project && old_entries.get(id) == Some(&entry))?;
            } else {
                require(id.len() <= 256 && catalog::project_id(&unit["id"]).is_ok() && reserved.insert(project.to_owned()) &&
                    catalog::route(self.tx, project)? == ProjectRoute::Vacant)?;
                self.blank_project(entry, unit, project)?;
                inactive.insert(project.to_owned());
            }
        }
        require(inactive.len() == self.update.inactive.len() && self.update.inactive.iter().all(|id| inactive.contains(id)) &&
            self.update.inactive.iter().collect::<BTreeSet<_>>().len() == inactive.len())?;
        for project in inactive {
            if sides::active_workflow(self.tx, &project)?.is_some_and(|row| !row.archived) { return Err(WORKFLOW.into()); }
        }
        Ok(old_projects)
    }

    fn old_project(&self, entry: &Value) -> Result<Value> {
        let reference = RecordRef::deserialize(&entry["project"]).map_err(|_| INVALID)?;
        require(reference.record_type == 1)?;
        bound_manifest(self.tx, &self.update.id, &reference)
    }

    fn verify_territory(&self, unit: &Value, manifest: &Value) -> Result<()> {
        let origin = xyz(&unit["origin"])?;
        let territory = array(&unit["territory"])?.iter().map(bounds).collect::<Result<Vec<_>>>()?;
        let mut read = |value: &Value| {
            let expected = RecordRef::deserialize(value).map_err(|_| INVALID)?;
            let (reference, raw) = bound_record(self.tx, &self.update.id, &expected.hash)?;
            require(reference == expected)?;
            Ok(raw)
        };
        pages::walk_directory(&manifest["currentRoot"], &mut read, &mut |coord, page, read| {
            require(coord.iter().all(|&axis| (0..48).contains(&axis)))?;
            let low = std::array::from_fn(|axis| origin[axis] + 16 * coord[axis]);
            let high = low.map(|value| value + 15);
            if territory.iter().any(|area| contains(area, low) && contains(area, high)) { return Ok(()); }
            let decoded = pages::read_page(page, read)?;
            for (position, state) in decoded.state_ids().iter().enumerate() {
                if *state == 0 { continue; }
                let place = [low[0] + (position & 15) as i64, low[1] + (position >> 8) as i64,
                    low[2] + ((position >> 4) & 15) as i64];
                require(territory.iter().any(|area| contains(area, place)))?;
            }
            Ok(())
        })?;
        Ok(())
    }

    fn reserve_snapshots(&self, index: &Value, reserved: &mut BTreeSet<String>) -> Result<()> {
        for snapshot in array(&index["snapshots"])? {
            fields(snapshot, &["name", "frame"], &[])?;
            let frame = self.old(metadata_hash(snapshot, "frame")?, 66)?;
            let plan = self.old(metadata_hash(&frame, "plan")?, 65)?;
            let units = by_id(&frame["units"])?;
            for unit in array(&plan["units"])? {
                let entry = units.get(text(&unit["id"])?).ok_or(INVALID)?;
                reserved.insert(catalog::project_id(&unit["projectId"])?.to_owned());
                reserved.insert(catalog::project_id(&self.old_project(entry)?["sourceProjectId"])?.to_owned());
            }
        }
        Ok(())
    }

    fn blank_project(&mut self, entry: &Value, unit: &Value, project: &str) -> Result<()> {
        let title = text(&unit["name"])?;
        require(entry["revision"] == 0)?;
        let reference = RecordRef::deserialize(&entry["project"]).map_err(|_| INVALID)?;
        require(reference.record_type == 1)?;
        let manifest = parse_canonical_json(&self.stage(&reference)?)?;
        let root = &manifest["currentRoot"];
        let size = unit_size(unit)?;
        let mut exact = json!({"format":"VOXPROJ6","version":6,"mode":"full","sourceProjectId":project,"sourceRevision":0,
            "title":title,"size":{"width":size[0],"height":size[1],"length":size[2]},"origin":[0,0,0],"expandable":false,
            "baseId":format!("{project}:0"),"baseTitle":title,"baseRoot":root,"currentRoot":root,"cursor":0,"revision":0,
            "blockRevision":0,"latestVersion":0,"redo":0,"headEditId":null,"latestEditId":null});
        let assets = manifest.get("assets");
        if let Some(assets) = assets { exact["assets"] = assets.clone(); }
        require(manifest == exact)?;
        let mut read = |value: &Value| self.stage(&RecordRef::deserialize(value).map_err(|_| INVALID)?);
        // The portable blank writer may encode its empty assets array as an empty reference list.
        if let Some(assets) = assets {
            let payload = read_side_json(assets, &mut read, 512)?;
            fields(&payload, &["kind", "value"], &[])?;
            fields(&payload["value"], &["items"], &[])?;
            require(payload["kind"] == "project.assets@1")?;
            read_side_refs(&payload["value"]["items"], &mut read, 512, 0, None, &mut |_, _, _| Err(INVALID.into()))?;
        }
        let count = pages::walk_directory(root, &mut read, &mut |_, _, _| Err(INVALID.into()))?;
        require(count == 0)
    }

    fn verify_history(&self, old_index: &Value, old_frame: &Value, index: &Value, frame: &Value, plan: &Value,
        projects: &BTreeMap<String, Value>) -> Result<()> {
        let old = old_index.get("history");
        let layout = |frame: &Value| -> Value {
            Value::Object(["plan", "field", "palette"].iter().filter_map(|&key| frame.get(key).map(|v| (key.to_owned(), v.clone()))).collect())
        };
        let mut layouts = match old {
            Some(history) => {
                let layouts = array(&history["layouts"])?;
                let cursor = history["cursor"].as_u64().and_then(|n| usize::try_from(n).ok()).ok_or(INVALID)?;
                require(layouts.len() <= 64 && layouts.get(cursor) == Some(&layout(old_frame)))?;
                layouts[..=cursor].to_vec()
            }
            None => vec![layout(old_frame)],
        };
        layouts.push(layout(frame));
        if layouts.len() > 64 { layouts.remove(0); }
        let live = array(&plan["units"])?.iter().map(|unit| text(&unit["projectId"])).collect::<Result<BTreeSet<_>>>()?;
        let mut retired = BTreeMap::new();
        let mut ordered = Vec::new();
        for entry in &layouts[..layouts.len() - 1] {
            let saved = self.old(metadata_hash(entry, "plan")?, 65)?;
            for unit in array(&saved["units"])? {
                let id = text(&unit["projectId"])?;
                if !live.contains(id) && retired.insert(id.to_owned(), ()).is_none() {
                    ordered.push(projects.get(id).ok_or(INVALID)?.clone());
                }
            }
        }
        require(index["history"] == json!({"layouts":layouts,"cursor":layouts.len() - 1,"retired":ordered}))
    }

    fn check_closure(&self) -> Result<()> {
        let mut statement = self.tx.prepare("SELECT hash FROM project_stage_records AS stage
            WHERE stage_id=?1 AND NOT EXISTS (SELECT 1 FROM project_site_records AS old WHERE id=?2 AND old.hash=stage.hash)").map_err(db)?;
        let mut rows = statement.query(params![self.update.lease.stage_id, self.update.id]).map_err(db)?;
        while let Some(row) = rows.next().map_err(db)? {
            require(self.new.contains(&frames::sql_hash(row, 0).map_err(db)?))?;
        }
        Ok(())
    }
}

fn by_id(rows: &Value) -> Result<BTreeMap<&str, &Value>> {
    let mut found = BTreeMap::new();
    for row in array(rows)? { require(found.insert(text(&row["id"])?, row).is_none())?; }
    Ok(found)
}

fn changed_fields<'a>(before: &'a Value, after: &'a Value) -> Result<Vec<&'a str>> {
    let keys = before.as_object().ok_or(INVALID)?.keys().chain(after.as_object().ok_or(INVALID)?.keys());
    let changed = keys.map(String::as_str).filter(|key| before[*key] != after[*key]).collect::<BTreeSet<_>>();
    require(!changed.is_empty())?;
    Ok(changed.into_iter().collect())
}

fn changed_rows<'a>(before: &'a Value, after: &'a Value, key: &str) -> Result<Vec<&'a Value>> {
    let old = by_id(&before[key])?;
    let new = by_id(&after[key])?;
    Ok(old.iter().filter(|(id, row)| new.get(*id) != Some(row)).map(|(_, row)| *row)
        .chain(new.iter().filter(|(id, row)| old.get(*id) != Some(row)).map(|(_, row)| *row)).collect())
}

fn affected_units<'a>(before: &'a Value, after: &'a Value, fields: &[&str]) -> Result<BTreeSet<&'a str>> {
    let mut affected = BTreeSet::new();
    let mut add = |row: &'a Value, key: &str| -> Result<()> { affected.insert(text(&row[key])?); Ok(()) };
    if fields.iter().any(|field| matches!(*field, "style" | "terrain" | "parcels" | "kits" | "keepouts")) {
        for unit in array(&before["units"])?.iter().chain(array(&after["units"])?) { add(unit, "id")?; }
        return Ok(affected);
    }
    for unit in changed_rows(before, after, "units")? { add(unit, "id")?; }
    for port in changed_rows(before, after, "ports")? { add(port, "unitId")?; }
    let mut links = changed_rows(before, after, "links")?;
    if fields.contains(&"route") {
        for plan in [before, after] {
            links.extend(array(&plan["links"])?.iter().filter(|link| link["id"] == plan["route"]["linkId"]));
        }
    }
    for link in links {
        add(&link["a"], "unitId")?;
        add(&link["b"], "unitId")?;
        if link.get("via").is_some() { add(link, "via")?; }
    }
    if fields.contains(&"checklist") {
        for plan in [before, after] {
            if let Some(checklist) = plan.get("checklist") {
                for row in array(checklist)? { add(row, "unitId")?; }
            }
        }
    }
    Ok(affected)
}

fn xyz(value: &Value) -> Result<[i64; 3]> {
    let v = array(value)?;
    require(v.len() == 3)?;
    Ok([safe(&v[0])?, safe(&v[1])?, safe(&v[2])?])
}

fn safe(value: &Value) -> Result<i64> {
    value.as_i64().filter(|n| n.unsigned_abs() <= MAX_GENERATION).ok_or_else(|| INVALID.into())
}

type Bounds = ([i64; 3], [i64; 3]);

fn contains((min, max): &Bounds, point: [i64; 3]) -> bool {
    (0..3).all(|axis| min[axis] <= point[axis] && point[axis] <= max[axis])
}

fn bounds(value: &Value) -> Result<Bounds> {
    fields(value, &["min", "max"], &[])?;
    let (min, max) = (xyz(&value["min"])?, xyz(&value["max"])?);
    require((0..3).all(|axis| min[axis] <= max[axis]))?;
    Ok((min, max))
}

fn unit_size(unit: &Value) -> Result<[i64; 3]> {
    let origin = xyz(&unit["origin"])?;
    let mut size = [i64::MIN; 3];
    for territory in array(&unit["territory"])? {
        let (_, max) = bounds(territory)?;
        for axis in 0..3 { size[axis] = size[axis].max(max[axis] - origin[axis] + 1); }
    }
    require(size.iter().all(|n| (1..=768).contains(n)))?;
    Ok(size)
}

fn normalize(mut plan: Value, old: &Value) -> Result<Value> {
    fields(&plan, &["format","version","id","terrain","style","parcels","units","instances","ports","links","keepouts","kits"], &["checklist","route"])?;
    require(plan["format"] == "voxel-site" && plan["version"] == 1 && plan["id"] == old["id"] &&
        plan["terrain"]["base"] == old["terrain"]["base"] &&
        plan["style"].get("palette") == old["style"].get("palette"))?;
    let mut ids = BTreeSet::from([text(&plan["id"])?.to_owned(), "terrain".to_owned()]);
    for key in SETS {
        let rows = plan[key].as_array_mut().ok_or(INVALID)?;
        for row in rows.iter() {
            let id = text(&row["id"])?;
            require(!id.trim().is_empty() && id.encode_utf16().count() <= 256 && ids.insert(id.to_owned()))?;
        }
        rows.sort_by(|a, b| a["id"].as_str().unwrap().encode_utf16().cmp(b["id"].as_str().unwrap().encode_utf16()));
    }
    require(plan["instances"] == old["instances"])?;
    normalize_parcels(&mut plan, &mut ids)?;
    validate_style(&plan)?;
    normalize_ports(&mut plan)?;
    validate_references(&mut plan, old)?;
    Ok(plan)
}

fn normalize_parcels(plan: &mut Value, ids: &mut BTreeSet<String>) -> Result<()> {
    let mut pending = BTreeSet::new();
    for parcel in plan["parcels"].as_array_mut().ok_or(INVALID)? {
        fields(parcel, &["id","name","rect","ground","priority"], &[])?;
        pending.insert(text(&parcel["id"])?.to_owned());
        rect(&parcel["rect"])?;
        safe(&parcel["priority"])?;
        let ground = &mut parcel["ground"];
        fields(ground, &["y","margin","maxSlope","foundation"], &["kitId","clear"])?;
        require(safe(&ground["margin"])? >= 0 && ground["maxSlope"].as_f64().is_some_and(|slope| slope >= 0.0) &&
            matches!(text(&ground["foundation"])?, "fill" | "none"))?;
        let height = &ground["y"];
        if height != "auto" {
            let settings = height.as_object().ok_or(INVALID)?;
            require(settings.len() == 1)?;
            safe(settings.get("absolute").or_else(|| settings.get("relative")).ok_or(INVALID)?)?;
        }
        if let Some(clear) = ground.get_mut("clear") {
            let masks = array(clear)?.iter().map(text).collect::<Result<BTreeSet<_>>>()?;
            require(masks.iter().all(|mask| matches!(*mask, "fluid" | "surface" | "vegetation")))?;
            *clear = json!(masks);
        }
    }
    let parcels = array(&plan["parcels"])?;
    let kits = by_id(&plan["kits"])?;
    for parcel in parcels {
        if let Some(kit) = parcel["ground"].get("kitId") { require(kits.contains_key(text(kit)?))?; }
        let area = rect(&parcel["rect"])?;
        let margin = safe(&parcel["ground"]["margin"])?;
        let expanded = [area[0] - margin, area[1] - margin, area[2] + margin, area[3] + margin];
        require(expanded.iter().all(|value| value.unsigned_abs() <= MAX_GENERATION))?;
        for other in parcels.iter().filter(|other| other["id"] != parcel["id"]) {
            let b = rect(&other["rect"])?;
            require(area[0] > b[2] || area[2] < b[0] || area[1] > b[3] || area[3] < b[1])?;
        }
    }
    for area in array(&plan["keepouts"])? {
        fields(area, &["id","rect"], &[])?;
        rect(&area["rect"])?;
    }
    fields(&plan["terrain"], &["base","ops"], &[])?;
    for op in array(&plan["terrain"]["ops"])? {
        fields(op, &["id","kind","parcelId"], &[])?;
        let id = text(&op["id"])?;
        require(op["kind"] == "parcel-grade" && !id.trim().is_empty() && ids.insert(id.to_owned()) &&
            pending.remove(text(&op["parcelId"])?))?;
    }
    require(pending.is_empty())
}

fn rect(value: &Value) -> Result<[i64; 4]> {
    fields(value, &["minX","minZ","maxX","maxZ"], &[])?;
    let area = [safe(&value["minX"])?, safe(&value["minZ"])?, safe(&value["maxX"])?, safe(&value["maxZ"])?];
    require(area[0] <= area[2] && area[1] <= area[3])?;
    Ok(area)
}

fn validate_style(plan: &Value) -> Result<()> {
    for kit in array(&plan["kits"])? {
        fields(kit, &["id","roles"], &[])?;
        fields(&kit["roles"], &[], &["surface","fill","wall","edge"])?;
        for role in kit["roles"].as_object().ok_or(INVALID)?.values() { require(!text(role)?.trim().is_empty())?; }
    }
    let style = &plan["style"];
    fields(style, &[], &["grid","palette","floorElevations","catalogHash"])?;
    if let Some(catalog) = style.get("catalogHash") { parse_hash(text(catalog)?)?; }
    if let Some(grid) = style.get("grid") {
        fields(grid, &["stride","postWidth","originX","originZ"], &[])?;
        let stride = safe(&grid["stride"])?;
        let width = safe(&grid["postWidth"])?;
        require(width >= 1 && width <= stride)?;
        safe(&grid["originX"])?;
        safe(&grid["originZ"])?;
    }
    if let Some(floors) = style.get("floorElevations") {
        for floor in array(floors)? { safe(floor)?; }
    }
    Ok(())
}

fn normalize_ports(plan: &mut Value) -> Result<()> {
    for port in plan["ports"].as_array_mut().ok_or(INVALID)? {
        fields(port, &["id","unitId","kind","box","facing","floorY","clear"], &["contract"])?;
        bounds(&port["box"])?;
        fields(&port["clear"], &["w","h"], &[])?;
        let contract = digest(&json!({"kind":port["kind"],"box":port["box"],"facing":port["facing"],
            "floorY":port["floorY"],"clear":port["clear"]}))?;
        port["contract"] = json!(contract);
    }
    Ok(())
}

fn check_port(port: &Value, unit: &Value) -> Result<()> {
    let (min, max) = bounds(&port["box"])?;
    let (axis, face) = match text(&port["facing"])? {
        "+x" => (0, true), "-x" => (0, false), "+z" => (2, true), "-z" => (2, false), _ => return Err(INVALID.into()),
    };
    let (w, h, floor) = (safe(&port["clear"]["w"])?, safe(&port["clear"]["h"])?, safe(&port["floorY"])?);
    require(w >= 1 && h >= 1 && floor >= min[1] && floor + h - 1 <= max[1] &&
        max[2 - axis] - min[2 - axis] + 1 >= w && min[axis] == max[axis] &&
        matches!(text(&port["kind"])?, "door" | "bridge" | "abut" | "stair"))?;
    let origin = xyz(&unit["origin"])?;
    let low = std::array::from_fn(|axis| min[axis] + origin[axis]);
    let high = std::array::from_fn(|axis| max[axis] + origin[axis]);
    let mut owns = false;
    for area in array(&unit["territory"])? {
        let area = bounds(area)?;
        let edge = if face { area.1[axis] } else { area.0[axis] };
        owns |= edge == low[axis] && contains(&area, low) && contains(&area, high);
    }
    require(owns)
}

fn validate_placements(plan: &Value) -> Result<()> {
    let mut occupied: Vec<(&Value, Bounds)> = Vec::new();
    for item in array(&plan["units"])?.iter().chain(array(&plan["instances"])?) {
        for area in array(&item["territory"])? {
            let (min, max) = bounds(area)?;
            require(!occupied.iter().any(|(owner, (other_min, other_max))| *owner != &item["id"] &&
                (0..3).all(|axis| min[axis] <= other_max[axis] && other_min[axis] <= max[axis])))?;
            occupied.push((&item["id"], (min, max)));
        }
    }
    Ok(())
}

fn validate_references(plan: &mut Value, old: &Value) -> Result<()> {
    let previous = by_id(&old["links"])?;
    let mut project_ids = BTreeSet::new();
    let owned_units = plan["units"].clone();
    let units = by_id(&owned_units)?;
    let parcels = by_id(&plan["parcels"])?;
    for unit in units.values() {
        fields(unit, &["id","name","kind","projectId","origin","territory","air"], &["parcelId"])?;
        let name = text(&unit["name"])?;
        require(!name.is_empty() && name.encode_utf16().count() <= 256 && !name.chars().any(char::is_control))?;
        let origin = xyz(&unit["origin"])?;
        require(origin.iter().all(|n| n % 16 == 0) && matches!(text(&unit["kind"])?, "building" | "connector" | "landscape") &&
            matches!(text(&unit["air"])?, "keep" | "clear") && project_ids.insert(catalog::project_id(&unit["projectId"])?))?;
        if let Some(parcel) = unit.get("parcelId") { require(parcels.contains_key(text(parcel)?))?; }
        let territory = array(&unit["territory"])?;
        require(!territory.is_empty())?;
        for area in territory { bounds(area)?; }
    }
    let owned_ports = plan["ports"].clone();
    let ports = by_id(&owned_ports)?;
    for port in ports.values() { check_port(port, units.get(text(&port["unitId"])?).ok_or(INVALID)?)?; }
    let endpoint = |value: &Value| -> Result<String> {
        fields(value, &["unitId","portId"], &[])?;
        let unit = units.get(text(&value["unitId"])?).ok_or(INVALID)?;
        let port = ports.get(text(&value["portId"])?).ok_or(INVALID)?;
        require(port["unitId"] == unit["id"])?;
        digest(&json!([port["contract"],unit["origin"]]))
    };
    for link in plan["links"].as_array_mut().ok_or(INVALID)? {
        fields(link, &["id","a","b"], &["via","bound"])?;
        require(link["a"]["unitId"] != link["b"]["unitId"])?;
        let bound = json!({"a":endpoint(&link["a"])?,"b":endpoint(&link["b"])?});
        if let Some(via) = link.get("via") {
            require(units.get(text(via)?).is_some_and(|unit| unit["kind"] == "connector"))?;
            if link.get("bound").is_none() && !previous.contains_key(text(&link["id"])?) { link["bound"] = bound.clone(); }
            require(link["bound"] == bound)?;
        }
        if let Some(observed) = link.get("bound") { require(*observed == bound)?; }
    }
    if let Some(route) = plan.get("route") {
        fields(route, &["spawn","destination","linkId"], &[])?;
        xyz(&route["spawn"])?;
        xyz(&route["destination"])?;
        require(by_id(&plan["links"])?.contains_key(text(&route["linkId"])?))?;
    }
    if let Some(checklist) = plan.get("checklist") {
        for row in array(checklist)? {
            fields(row, &["unitId","runId"], &[])?;
            require(!text(&row["runId"])?.trim().is_empty() && units.contains_key(text(&row["unitId"])?))?;
        }
    }
    validate_placements(plan)
}

