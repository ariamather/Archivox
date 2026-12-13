use super::*;
use project_protocol::{path, token};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::{Arc, Barrier};
use std::time::Instant;

const FIXED_CREATE: &str = r#"{"formatVersion":2,"projectId":"project","opId":"create","expected":null,"mutation":{"kind":"create","head":{"formatVersion":2,"id":"project","baseId":"base","headEditId":null,"latestEditId":null,"cursor":0,"revision":0,"blockRevision":0,"generation":1,"summary":{"title":"Workshop","size":{"width":9,"height":9,"length":9},"updated":1},"sourceId":null,"assetsId":null,"programStateId":null,"inspectionId":null},"base":{"baseId":"base","blocks":[],"parts":[],"workflow":{"guides":[],"ownership":[]}},"edits":[]}}"#;
const FIXED_REPLACE: &str = include_str!("../../../../../tests/studio/phase2-replace-vector.json");

fn create() -> Value {
    serde_json::from_str(FIXED_CREATE).unwrap()
}

pub(super) fn submit(library: &Library, input: &Value) -> Value {
    library.project_commit(&input.to_string()).unwrap()
}

pub(super) fn committed(result: Value) -> Value {
    assert_eq!(result["status"], "committed", "{result}");
    result["receipt"].clone()
}

fn row(library: &Library, store: Store, id: &str) -> Option<Value> {
    library
        .get(vec![Key {
            store,
            id: id.into(),
        }])
        .unwrap()
        .pop()
        .unwrap()
}

pub(super) fn head(library: &Library, id: &str) -> Value {
    row(library, Store::Projects, id).unwrap()
}

pub(super) fn request(op: &str, head: &Value, mutation: Value) -> Value {
    json!({"formatVersion": 2, "projectId": head["id"], "opId": op, "expected": token(head), "mutation": mutation})
}

fn append(op: &str, head: &Value, node: &str, block: Value) -> Value {
    request(
        op,
        head,
        json!({"kind": "append", "updated": 2, "edit": {
            "nodeId": node, "baseId": head["baseId"], "parent": head["headEditId"],
            "position": head["cursor"].as_u64().unwrap() + 1, "blocks": [block], "partChanges": []
        }}),
    )
}

fn block(x: i64, state: &str) -> Value {
    json!({"x": x, "y": 0, "z": 0, "state": state})
}

pub(super) fn create_for(id: &str) -> Value {
    let mut input = create();
    let base = format!("{id}-base");
    input["projectId"] = json!(id);
    input["mutation"]["head"]["id"] = json!(id);
    input["mutation"]["head"]["baseId"] = json!(base);
    input["mutation"]["base"]["baseId"] = json!(base);
    input
}

fn file_library() -> (tempfile::TempDir, Library) {
    let directory = tempfile::tempdir().unwrap();
    let library = Library::open_app_data(directory.path()).unwrap();
    (directory, library)
}

#[test]
fn native_creation_receipt_is_unique_atomic_and_survives_reopen_and_delete() {
    let (_directory, library) = file_library();
    let mut retired = create_for("retired-source");
    retired["mutation"]["head"]["summary"]["sourceFormat"] = json!("json");
    assert_eq!(
        submit(&library, &retired),
        json!({"status": "invalid", "message": "Invalid project persistence summary"})
    );
    assert!(row(&library, Store::Projects, "retired-source").is_none());
    for format in ["schem", "litematic", "nbt", "schematic"] {
        let mut current = create_for(format);
        current["mutation"]["head"]["summary"]["sourceFormat"] = json!(format);
        current["mutation"]["head"]["sourceId"] = json!(format);
        current["payloads"] = json!([{ "id": format, "kind": "source", "value": "AQ==" }]);
        committed(submit(&library, &current));
        assert_eq!(head(&library, format)["summary"]["sourceFormat"], format);
    }
    committed(submit(&library, &create()));
    let library = Library::open(library.path.clone()).unwrap();
    assert_eq!(head(&library, "project")["summary"]["title"], "Workshop");

    let candidate = |id: &str| {
        let mut wire = create_for(id);
        wire["mutation"]["head"]["summary"]["title"] = json!("New build");
        wire.to_string()
    };
    let key = |digest: &str| serde_json::from_value::<ProjectCreationKey>(
        json!({"opId": "new-build", "requestDigest": digest.repeat(64)})
    ).unwrap();

    let conn = library.connection().unwrap();
    conn.execute_batch("CREATE TRIGGER reject_creation_receipt BEFORE INSERT ON project_creation_receipts
        BEGIN SELECT RAISE(ABORT, 'injected'); END;").unwrap();
    assert!(library.project_commit_with_creation(&candidate("rollback"), Some(&key("a"))).is_err());
    assert!(row(&library, Store::Projects, "rollback").is_none());
    assert!(project_sqlite::read_base(&conn, "rollback-base").unwrap().is_none());
    assert!(library.project_creation_receipt("new-build").unwrap().is_null());
    conn.execute_batch("DROP TRIGGER reject_creation_receipt;").unwrap();

    let barrier = Arc::new(Barrier::new(2));
    let results: Vec<_> = std::thread::scope(|scope| {
        let workers: Vec<_> = ["first", "second"].into_iter().map(|id| {
            let barrier = barrier.clone();
            let library = library.clone();
            let wire = candidate(id);
            let key = key("a");
            scope.spawn(move || {
                barrier.wait();
                library.project_commit_with_creation(&wire, Some(&key)).unwrap()
            })
        }).collect();
        workers.into_iter().map(|worker| worker.join().unwrap()).collect()
    });
    assert_eq!(results.iter().filter(|result| result["status"] == "committed").count(), 1);
    assert_eq!(results.iter().filter(|result| result["status"] == "replayed").count(), 1);
    let receipt = &results[0]["receipt"];
    assert_eq!(receipt, &results[1]["receipt"]);
    let target = receipt["projectId"].as_str().unwrap();
    let loser = if target == "first" { "second" } else { "first" };
    assert!(row(&library, Store::Projects, loser).is_none());
    let reopened = Library::open(library.path.clone()).unwrap();
    assert_eq!(reopened.project_creation_receipt("new-build").unwrap()["receipt"], *receipt);
    let mut renamed: Value = serde_json::from_str(&candidate("renamed")).unwrap();
    renamed["mutation"]["head"]["summary"]["title"] = json!("Different build");
    assert_eq!(reopened.project_commit_with_creation(&renamed.to_string(), Some(&key("b"))).unwrap(),
        json!({"status": "opIdReused"}));
    assert!(row(&reopened, Store::Projects, "renamed").is_none());
    let retry = || reopened.project_commit_with_creation(&candidate("retry"), Some(&key("a"))).unwrap();
    committed(submit(&reopened, &request("archive", &head(&reopened, target),
        json!({"kind":"update","updated":2,"summary":{"archived":true}}))));
    assert_eq!(retry(), json!({"status": "replayed", "receipt": receipt}));
    assert_eq!(head(&reopened, target)["summary"]["archived"], true);
    committed(submit(&reopened, &request("delete", &head(&reopened, target), json!({"kind":"delete"}))));
    assert_eq!(retry(), json!({"status": "replayed", "receipt": receipt}));
    assert!(row(&reopened, Store::Projects, target).is_none());
    assert!(row(&reopened, Store::Projects, "retry").is_none());
}

#[test]
fn native_scope_locks_survive_append_checkout_reopen_and_archive() {
    let (_directory, library) = file_library();
    let standalone = json!({"scopeId":"wing","baseMarker":"base-lock","partIds":[]});
    let mut create = create();
    create["mutation"]["base"]["workflow"]["scopeLock"] = standalone.clone();
    committed(submit(&library, &create));
    let head_at_base = head(&library, "project");
    let shell = json!({"baseMarker":"accepted","partIds":[]});
    let workflow = json!({"guides":[],"ownership":[],"shellLock":shell,
        "scopeLock":{"scopeId":"root","baseMarker":"accepted","partIds":[]}});
    let append = request("approve", &head_at_base, json!({"kind":"append","updated":2,
        "edit":{"nodeId":"accepted","baseId":"base","parent":null,"position":1,
            "blocks":[],"partChanges":[],"workflow":workflow}}));
    let mut mismatch = append.clone();
    mismatch["opId"] = json!("mismatched");
    mismatch["mutation"]["edit"]["workflow"]["shellLock"]["baseMarker"] = json!("unrelated");
    assert_eq!(submit(&library, &mismatch),
        json!({"status":"invalid","message":"Invalid project persistence scene workflow scope lock disagrees with the shell lock"}));
    committed(submit(&library, &append));
    let checkout = |id, cursor, current: &Value| request(id, current,
        json!({"kind":"move","cursor":cursor,"blocksChanged":false,"updated":3}));
    committed(submit(&library, &checkout("undo", 0, &head(&library, "project"))));
    assert_eq!(head(&library, "project")["cursor"], 0);
    let reloaded = Library::open(library.path.clone()).unwrap();
    let rows = reloaded.project_history("project", &[]).unwrap();
    assert_eq!(rows["base"]["workflow"]["scopeLock"], standalone);
    assert_eq!(rows["edits"][0]["workflow"], workflow);
    committed(submit(&reloaded, &checkout("redo", 1, &head(&reloaded, "project"))));
    let mut legacy = workflow.clone();
    legacy.as_object_mut().unwrap().remove("scopeLock");
    let append_legacy = request("legacy", &head(&reloaded, "project"), json!({"kind":"append","updated":4,
        "edit":{"nodeId":"legacy","baseId":"base","parent":"accepted","position":2,
            "blocks":[],"partChanges":[],"workflow":legacy}}));
    committed(submit(&reloaded, &append_legacy));
    let archive = request("archive", &head(&reloaded, "project"),
        json!({"kind":"update","updated":5,"summary":{"archived":true}}));
    committed(submit(&reloaded, &archive));
    let rows = library.project_history("project", &[]).unwrap();
    assert_eq!(rows["head"]["summary"]["archived"], true);
    assert_eq!(rows["edits"][0]["workflow"], workflow);
    assert_eq!(rows["edits"][1]["workflow"], legacy);
}

#[test]
fn native_reference_assets_and_strict_mode_share_the_scene_transaction() {
    let (_directory, first) = file_library();
    let mut seed = create();
    seed["mutation"]["head"]["sourceId"] = json!("original-source");
    seed["payloads"] = json!([{"id":"original-source","kind":"source","value":"AA=="}]);
    committed(submit(&first, &seed));
    let library = Library::open(first.path.clone()).unwrap();
    let base = head(&library, "project");
    let run_row = |version, archived| json!({"id":"project", "archived":archived,
        "run":{"projectId":"project","runId":"run","runVersion":version,"preset":"replication",
            "schemaVersion":2,"graph":{"instances":[],"edges":[]},"nodes":{},"artifacts":{}}});
    let with_run = |wire: &mut Value, prior: Value, next: Value| {
        wire["checks"] = json!([{"store":"workflowRuns","id":"project","runVersion":prior}]);
        wire["writes"] = json!([{"store":"workflowRuns","id":"project","value":next}]);
    };
    let mut activate = request("activate", &base,
        json!({"kind":"update","updated":1,"summary":{"workflowMode":"strict_replication"}}));
    activate["writeOrigin"] = json!("workflow");
    activate["expectedWorkflow"] = Value::Null;
    with_run(&mut activate, Value::Null, run_row(1, false));
    let mut wrong_preset = activate.clone();
    wrong_preset["writes"][0]["value"]["run"]["preset"] = json!("standard");
    assert_eq!(submit(&library, &wrong_preset)["status"], "invalid");
    committed(submit(&library, &activate));

    let strict = head(&library, "project");
    let mut bare = append("bare", &strict, "bare-node", block(0, "minecraft:stone"));
    bare["writeOrigin"] = json!("agent");
    assert_eq!(submit(&first, &bare)["status"], "invalid");
    assert!(row(&library, Store::ProjectCommitReceipts, r#"["project","bare"]"#).is_none());

    fn png(width: usize, height: usize, size: usize, compression: flate2::Compression) -> Vec<u8> {
        use std::io::Write;
        let mut pixels = flate2::write::ZlibEncoder::new(Vec::new(), compression);
        pixels.write_all(&vec![0; size]).unwrap();
        let mut header = Vec::new();
        header.extend((width as u32).to_be_bytes());
        header.extend((height as u32).to_be_bytes());
        header.extend([8, 2, 0, 0, 0]);
        let data = pixels.finish().unwrap();
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        for (name, chunk) in [(b"IHDR", header.as_slice()), (b"IDAT", data.as_slice()), (b"IEND", &[])] {
            png.extend((chunk.len() as u32).to_be_bytes());
            let start = png.len();
            png.extend(name);
            png.extend(chunk);
            png.extend(crc32fast::hash(&png[start..]).to_be_bytes());
        }
        png
    }
    let bytes = png(800, 790, (800 * 3 + 1) * 790, flate2::Compression::none());
    let asset = |id: &str| json!({"nodeId":"reference","refId":id,"facing":"front","mimeType":"image/png",
        "width":800,"height":790,"sourceUrl":"https://example.test/front",
        "crop":{"x":0.125,"y":0,"width":0.875,"height":1},"byteLength":bytes.len(),
        "base64":STANDARD.encode(&bytes), "sha256":format!("{:x}",Sha256::digest(&bytes))});
    let mut photos = Vec::new();
    let make_attach = |head: &Value, version, op: &str, photos: &[Value]| {
        let mut wire = request(op, head, json!({"kind":"update","updated":2,"refs":{"referenceAssetsId":op}}));
        wire["writeOrigin"] = json!("workflow");
        wire["expectedWorkflow"] = json!({"runId":"run","runVersion":version});
        wire["payloads"] = json!([{"id":op,"kind":"referenceAssets","value":photos}]);
        with_run(&mut wire, json!(version), run_row(version + 1, false));
        wire
    };
    let mut broken = asset("broken");
    let bad_pixels = png(800, 790, 10, flate2::Compression::default());
    broken["byteLength"] = json!(bad_pixels.len());
    broken["base64"] = json!(STANDARD.encode(&bad_pixels));
    broken["sha256"] = json!(format!("{:x}", Sha256::digest(&bad_pixels)));
    assert_eq!(submit(&library, &make_attach(&strict, 1, "broken", &[broken]))["status"], "invalid");
    assert_eq!(head(&library, "project"), strict);
    for index in 1..=3 {
        let op = format!("plate-{index}");
        photos.push(asset(&op));
        let wire = make_attach(&head(&library, "project"), index, &op, &photos);
        committed(submit(&library, &wire));
        assert_eq!(submit(&library, &wire)["status"], "replayed");
    }
    let before_race = head(&library, "project");
    let barrier = Arc::new(Barrier::new(3));
    let race = |op: &'static str| {
        let connection = library.clone();
        let barrier = barrier.clone();
        let mut next = photos.clone();
        next.push(asset(op));
        let wire = make_attach(&before_race, 4, op, &next);
        std::thread::spawn(move || {
            barrier.wait();
            (submit(&connection, &wire), wire)
        })
    };
    let a = race("race-a");
    let b = race("race-b");
    barrier.wait();
    let mut outcomes = [a.join().unwrap(), b.join().unwrap()];
    outcomes.sort_by(|a, b| a.0["status"].as_str().cmp(&b.0["status"].as_str()));
    let [(win, winner_wire), (lose, _)] = outcomes;
    assert_eq!(win["status"], "committed");
    assert_eq!(lose["status"], "conflict");
    let bundle = library.project_history("project", &[AttachmentRef::SourceId, AttachmentRef::ReferenceAssetsId]).unwrap();
    assert_eq!(bundle["payloads"][0]["value"], "AA==");
    let mut images = bundle["payloads"][1]["value"].as_array().unwrap().clone();
    assert_eq!(images.len(), 4);
    images.push(asset("over-budget"));
    let before_archive = head(&library, "project");
    let oversize = submit(&first, &make_attach(&before_archive, 5, "over-budget", &images));
    assert_eq!(oversize["status"], "invalid");
    assert!(oversize["message"].as_str().unwrap().contains("node byte quota"));

    let mut archive = request("archive", &before_archive, json!({"kind":"none"}));
    with_run(&mut archive, json!(5), run_row(6, true));
    committed(submit(&library, &archive));
    assert_eq!(submit(&first, &winner_wire)["status"], "conflict");
    assert_eq!(head(&first, "project")["summary"]["workflowMode"], "strict_replication");
    let mut unlock = request("unlock", &before_archive, json!({"kind":"update","updated":3,"summary":{"workflowMode":"free"}}));
    unlock["writeOrigin"] = json!("user");
    unlock["expectedWorkflow"] = Value::Null;
    committed(submit(&library, &unlock));
    let mut allowed = append("free", &head(&library, "project"), "free-node", block(0, "minecraft:stone"));
    allowed["writeOrigin"] = json!("agent");
    committed(submit(&first, &allowed));
}

#[test]
fn shared_replace_wire_preserves_the_old_head_and_replays_the_same_receipt() {
    let (_directory, library) = file_library();
    let mut seed = create();
    seed["mutation"]["head"]["sourceId"] = json!("previous-source");
    seed["payloads"] = json!([{"id": "previous-source", "kind": "source", "value": "AA=="}]);
    committed(submit(&library, &seed));
    let before = head(&library, "project");
    let input: Value = serde_json::from_str(FIXED_REPLACE).unwrap();
    let receipt = committed(library.project_commit(FIXED_REPLACE).unwrap());
    assert_eq!(
        receipt,
        json!({
            "id": r#"["project","replace"]"#, "projectId": "project", "opId": "replace",
            "requestDigest": "a86e26ba610d2a68b9009b58fbb366edecee9dda265a8950bc54c7d9fc159fe7",
            "before": token(&before), "after": token(&input["mutation"]["head"]), "createdProjectId": "old-history"
        })
    );
    assert_eq!(head(&library, "project"), input["mutation"]["head"]);
    let mut expected_branch = before;
    expected_branch["id"] = json!("old-history");
    expected_branch["summary"]["title"] = json!("Workshop · 历史分支");
    expected_branch["summary"]["updated"] = json!(7);
    expected_branch["summary"]["archived"] = json!(false);
    expected_branch["summary"]["origin"] = json!({"projectId": "project", "revision": 1});
    assert_eq!(head(&library, "old-history"), expected_branch);
    assert_eq!(
        library.project_commit(FIXED_REPLACE).unwrap(),
        json!({"status":"replayed", "receipt":receipt})
    );
}

#[test]
fn replacement_is_atomic_with_a_previous_redo_and_competing_connections() {
    let (_directory, library) = file_library();
    let mut seed = create();
    seed["mutation"]["head"]["sourceId"] = json!("source");
    seed["mutation"]["head"]["assetsId"] = json!("manifest");
    seed["payloads"] = json!([
        {"id": "source", "kind": "source", "value": "AA=="},
        {"id": "manifest", "kind": "assets", "value": ["asset"]},
        {"id": "asset", "kind": "asset", "value": {"id":"old-asset", "versions":[]}}
    ]);
    committed(submit(&library, &seed));
    let mut previous_redo = append(
        "first",
        &head(&library, "project"),
        "old-redo",
        block(0, "minecraft:stone"),
    );
    previous_redo["mutation"]["edit"]["meta"] =
        json!({"title":{"before":"Workshop","after":"Old redo title"}});
    committed(submit(&library, &previous_redo));
    let undo = request(
        "undo",
        &head(&library, "project"),
        json!({"kind":"move","cursor":0,"blocksChanged":true,"updated":3}),
    );
    committed(submit(&library, &undo));
    let before = head(&library, "project");
    let db = library.connection().unwrap();
    let mut replacement: Value = serde_json::from_str(FIXED_REPLACE).unwrap();
    replacement["expected"] = token(&before);
    replacement["mutation"]["head"]["generation"] =
        json!(before["generation"].as_u64().unwrap() + 1);

    db.execute_batch(
        "CREATE TRIGGER fail_replace BEFORE INSERT ON project_commit_receipts
        WHEN NEW.op_id = 'replace' BEGIN SELECT RAISE(ABORT, 'late replacement failure'); END;",
    )
    .unwrap();
    assert!(library
        .project_commit(&replacement.to_string())
        .unwrap_err()
        .contains("late replacement failure"));
    assert_eq!(head(&library, "project"), before);
    assert!(row(&library, Store::Projects, "old-history").is_none());
    assert!(row(
        &library,
        Store::ProjectCommitReceipts,
        r#"["project","replace"]"#
    )
    .is_none());
    assert!(project_sqlite::read_base(&db, "replacement-base")
        .unwrap()
        .is_none());
    assert!(project_sqlite::read_edits(&db, "replacement-base")
        .unwrap()
        .is_empty());
    assert!(project_sqlite::read_payload_row(&db, "replacement-source")
        .unwrap()
        .is_none());
    db.execute_batch("DROP TRIGGER fail_replace").unwrap();

    let mut competing = replacement.clone();
    competing["opId"] = json!("competing");
    competing["mutation"]["branchId"] = json!("competing-branch");
    competing["mutation"]["head"]["summary"]["title"] = json!("Competitor");
    let barrier = Arc::new(Barrier::new(2));
    let workers: Vec<_> = [replacement, competing]
        .into_iter()
        .map(|input| {
            let library = Library::open(library.path.clone()).unwrap();
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                submit(&library, &input)
            })
        })
        .collect();
    let results: Vec<_> = workers
        .into_iter()
        .map(|worker| worker.join().unwrap())
        .collect();
    let winner = results
        .iter()
        .find(|result| result["status"] == "committed")
        .unwrap();
    let loser = results
        .iter()
        .find(|result| result["status"] == "conflict")
        .unwrap();
    assert_eq!(loser["current"], winner["receipt"]["after"]);
    let branch_id = winner["receipt"]["createdProjectId"].as_str().unwrap();
    assert_eq!(library.list(Store::Projects, None).unwrap().len(), 2);
    let active = head(&library, "project");
    let delete = request("delete-new-root", &active, json!({"kind":"delete"}));
    committed(submit(&library, &delete));
    let old = library
        .project_history(
            branch_id,
            &[AttachmentRef::SourceId, AttachmentRef::AssetsId],
        )
        .unwrap();
    assert_eq!(old["head"]["cursor"], before["cursor"]);
    assert_eq!(old["head"]["revision"], before["revision"]);
    assert_eq!(old["head"]["latestEditId"], "old-redo");
    assert_eq!(old["head"]["summary"]["title"], "Workshop · 历史分支");
    assert_eq!(old["edits"][0]["meta"]["title"]["after"], "Old redo title");
    assert_eq!(old["payloads"][0]["value"], "AA==");
    assert_eq!(old["payloads"][2]["value"]["id"], "old-asset");
}

#[test]
fn wire_numbers_use_javascript_rounding_in_saved_and_replayed_receipts() {
    let (_directory, library) = file_library();
    committed(submit(&library, &create()));
    let wire = r#"{"formatVersion":2.0,"projectId":"project","opId":"numbers","expected":{"generation":1e0,"revision":-0,"baseId":"base","headEditId":null},"mutation":{"kind":"none"},"result":[123456789012345680000,0.8455124082255701,5e-324,1.7976931348623157e308]}"#;
    let receipt = committed(library.project_commit(wire).unwrap());
    assert_eq!(
        receipt["result"],
        json!([
            123456789012345680000_f64,
            0.8455124082255701,
            5e-324,
            f64::MAX
        ])
    );
    let reopened = Library::open(library.path.clone()).unwrap();
    assert_eq!(
        reopened.project_commit(wire).unwrap(),
        json!({"status": "replayed", "receipt": receipt})
    );
    assert_eq!(
        row(
            &reopened,
            Store::ProjectCommitReceipts,
            receipt["id"].as_str().unwrap()
        ),
        Some(receipt)
    );
    assert_eq!(
        reopened
            .project_commit(&wire.replace("5e-324", "1e400"))
            .unwrap()["status"],
        "invalid"
    );
}

#[test]
fn native_protocol_vector_and_cas_replay_survive_two_connections_and_reopen() {
    let (_directory, library) = file_library();
    assert_eq!(FIXED_CREATE.len(), 512);
    let created = committed(library.project_commit(FIXED_CREATE).unwrap());
    assert_eq!(
        created,
        json!({
            "id": "[\"project\",\"create\"]", "projectId": "project", "opId": "create",
            "requestDigest": "34fea82aa036e67cd28f666ba465e1f21f270985fb02472827d5d5a385ca0e83",
            "before": null, "after": {"generation": 1, "baseId": "base", "headEditId": null, "revision": 0}
        })
    );
    let barrier = Arc::new(Barrier::new(3));
    let original = head(&library, "project");
    let submit_in_window = |op| {
        let other_library = Library::open(library.path.clone()).unwrap();
        let encoded = append(op, &original, op, block(1, "minecraft:stone")).to_string();
        let barrier = barrier.clone();
        std::thread::spawn(move || {
            barrier.wait();
            let result = other_library.project_commit(&encoded).unwrap();
            (result, encoded)
        })
    };
    let first = submit_in_window("窗口甲");
    let second = submit_in_window("窗口乙");
    barrier.wait();
    let mut results = [first.join().unwrap(), second.join().unwrap()];
    results.sort_by(|first, second| first.0["status"].as_str().cmp(&second.0["status"].as_str()));
    let [(winner, wire), (loser, _)] = results;
    let receipt = committed(winner);
    assert_eq!(
        loser,
        json!({"status": "conflict", "current": receipt["after"]})
    );
    let path = library.path.clone();
    drop(library);
    let reopened = Library::open(path).unwrap();
    assert_eq!(
        row(
            &reopened,
            Store::ProjectCommitReceipts,
            receipt["id"].as_str().unwrap()
        ),
        Some(receipt.clone())
    );
    assert_eq!(
        reopened.project_commit(&wire).unwrap(),
        json!({"status": "replayed", "receipt": receipt})
    );
    assert_eq!(
        reopened.project_commit(&format!(" {wire}")).unwrap(),
        json!({"status": "opIdReused"})
    );
    let deleted = committed(submit(
        &reopened,
        &request(
            "delete",
            &head(&reopened, "project"),
            json!({"kind": "delete"}),
        ),
    ));
    assert!(deleted["after"].is_null());
    assert_eq!(
        reopened.project_commit(&wire).unwrap(),
        json!({"status": "replayed", "receipt": receipt})
    );
    assert_eq!(
        reopened.project_commit(FIXED_CREATE).unwrap(),
        json!({"status": "replayed", "receipt": created})
    );
    let mut replacement = create_for("project");
    replacement["opId"] = json!("recreate");
    committed(submit(&reopened, &replacement));
    let new_head = head(&reopened, "project");
    assert_eq!(new_head["generation"], original["generation"]);
    assert_ne!(new_head["baseId"], original["baseId"]);
    assert_eq!(submit(&reopened, &append("stale", &original, "stale-node", block(1, "minecraft:stone"))),
        json!({"status": "conflict", "current": token(&new_head)}));
    assert_eq!(reopened.project_commit(&wire).unwrap(), json!({"status": "replayed", "receipt": receipt}));
    assert_eq!(reopened.project_history("project", &[]).unwrap()["edits"], json!([]));
}

#[test]
fn late_receipt_abort_rolls_back_head_new_node_domain_row_view_cleanup_and_payload() {
    let (_directory, library) = file_library();
    let mut seed = create();
    seed["mutation"]["head"]["sourceId"] = json!("original");
    seed["payloads"] = json!([{"id":"original","kind":"source","value":"AP8="}]);
    committed(submit(&library, &seed));
    let before = head(&library, "project");
    let view = r#"["project","run","candidate","view"]"#;
    let db = library.connection().unwrap();
    db.execute(
        "INSERT INTO workflow_views(id, project_id, png) VALUES (?1, 'project', x'89504E470D0A1A0A')", [view],
    ).unwrap();
    db.execute_batch(
        "CREATE TRIGGER fail_receipt BEFORE INSERT ON project_commit_receipts
       WHEN NEW.op_id = 'abort' BEGIN SELECT RAISE(ABORT, 'fault after all writes'); END;",
    )
    .unwrap();
    let mut input = append("abort", &before, "node", block(0, "minecraft:stone"));
    input["mutation"]["refs"] = json!({"sourceId": "source"});
    input["payloads"] = json!([{"id": "source", "kind": "source", "value": "AQ=="}]);
    let mut run = json!({"runId": "run", "projectId": "wrong-owner", "runVersion": 1, "graph": {"instances": [], "edges": []}, "nodes": {}, "artifacts": {}});
    let workflow_receipt_id = r#"["project","abort"]"#;
    input["checks"] = json!([{"store": "workflowRuns", "id": "project", "runVersion": null},
        {"store":"workflowReceipts","id":workflow_receipt_id,"generation":null}]);
    input["writes"] =
        json!([{"store": "workflowRuns", "id": "project", "value": {"id": "project", "run": run}},
            {"store":"workflowReceipts","id":workflow_receipt_id,"value":{"id":workflow_receipt_id,
                "digest":"a".repeat(64),"run":run}}]);
    assert_eq!(
        submit(&library, &input),
        json!({"status": "invalid", "message": "Invalid project persistence workflow run"})
    );
    run["projectId"] = json!("project");
    run["schemaVersion"] = json!(99);
    input["writes"][0]["value"]["run"] = run.clone();
    input["writes"][1]["value"]["run"] = run.clone();
    assert_eq!(library.project_commit(&input.to_string()).unwrap_err(), BAD_WORKFLOW_VIEW_REFERENCES);
    assert_eq!(head(&library, "project"), before);
    assert!(row(&library, Store::WorkflowViews, view).is_some());
    run["schemaVersion"] = json!(2);
    input["writes"][0]["value"]["run"] = run.clone();
    input["writes"][1]["value"]["run"] = run;
    let wire = input.to_string();
    assert!(library
        .project_commit(&wire)
        .unwrap_err()
        .contains("fault after all writes"));
    let reopened = Library::open(library.path.clone()).unwrap();
    assert_eq!(head(&reopened, "project"), before);
    assert!(project_sqlite::read_edits(&db, "base").unwrap().is_empty());
    assert!(project_sqlite::read_payload(&db, "source", "source").is_err());
    assert_eq!(project_sqlite::read_payload(&db, "original", "source").unwrap()["value"], "AP8=");
    assert!(row(&reopened, Store::WorkflowRuns, "project").is_none());
    assert!(row(&reopened, Store::WorkflowReceipts, workflow_receipt_id).is_none());
    assert!(row(&reopened, Store::WorkflowViews, view).is_some());
    assert!(row(
        &reopened,
        Store::ProjectCommitReceipts,
        r#"["project","abort"]"#
    )
    .is_none());
    db.execute_batch("DROP TRIGGER fail_receipt").unwrap();
    committed(reopened.project_commit(&wire).unwrap());
    assert!(row(&reopened, Store::WorkflowViews, view).is_none());
    assert_eq!(
        row(&reopened, Store::WorkflowRuns, "project").unwrap()["run"]["runVersion"],
        1
    );
    assert_eq!(head(&reopened, "project")["sourceId"], "source");
    assert!(project_sqlite::read_payload(&db, "original", "source").is_err());
    assert_eq!(project_sqlite::read_payload(&db, "source", "source").unwrap()["value"], "AQ==");
    assert_eq!(
        row(&reopened, Store::WorkflowReceipts, workflow_receipt_id).unwrap()["run"],
        row(&reopened, Store::WorkflowRuns, "project").unwrap()["run"]
    );
    let stale_side = json!({"formatVersion": 2, "projectId": "project", "opId": "stale-side",
        "expected": token(&head(&reopened, "project")), "mutation": {"kind": "none"},
        "checks": input["checks"], "writes": input["writes"]});
    assert_eq!(
        submit(&reopened, &stale_side),
        json!({"status": "conflict", "current": stale_side["expected"]})
    );
}

#[test]
fn selected_attachments_and_owner_assets_survive_deleting_either_shared_head() {
    let (_directory, library) = file_library();
    let mut input = create();
    let initial = &mut input["mutation"]["head"];
    initial["sourceId"] = json!("source");
    initial["assetsId"] = json!("manifest");
    initial["programStateId"] = json!("program");
    initial["inspectionId"] = json!("inspection");
    input["payloads"] = json!([
        {"id": "source", "kind": "source", "value": "AP8="},
        {"id": "manifest", "kind": "assets", "value": ["b", "a"]},
        {"id": "a", "kind": "asset", "value": {"id": "tower", "versions": []}},
        {"id": "b", "kind": "asset", "value": {"id": "stair", "versions": []}},
        {"id": "program", "kind": "programState", "value": []},
        {"id": "inspection", "kind": "inspection", "value": {"waypoints": [], "supplies": {}, "blocksPerMinute": 20}},
    ]);
    committed(submit(&library, &input));
    let history = library
        .project_history(
            "project",
            &[
                AttachmentRef::AssetsId,
                AttachmentRef::SourceId,
                AttachmentRef::AssetsId,
            ],
        )
        .unwrap();
    let ids: Vec<_> = protocol_rows(&history)
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["manifest", "b", "a", "source"]);
    assert!(protocol_rows(&history)[1]["value"]
        .get("projectId")
        .is_none());
    let first_head = head(&library, "project");
    assert_eq!(first_head, history["head"]);
    assert_eq!(
        library.list(Store::Projects, None).unwrap()[0]["title"],
        "Workshop"
    );
    committed(submit(
        &library,
        &append("first", &first_head, "one", block(0, "minecraft:stone")),
    ));
    let mut title = append(
        "title",
        &head(&library, "project"),
        "redo",
        block(0, "minecraft:stone"),
    );
    title["mutation"]["edit"]["blocks"] = json!([]);
    title["mutation"]["edit"]["meta"] =
        json!({"title": {"before": "Workshop", "after": "Renamed"}});
    committed(submit(&library, &title));
    let undone = request(
        "undo",
        &head(&library, "project"),
        json!({"kind": "move", "cursor": 1, "blocksChanged": false, "updated": 3}),
    );
    committed(submit(&library, &undone));
    let mut fork = append(
        "fork",
        &head(&library, "project"),
        "new",
        block(0, "minecraft:air"),
    );
    fork["mutation"]["branchId"] = json!("branch");
    assert_eq!(
        committed(submit(&library, &fork))["createdProjectId"],
        "branch"
    );
    assert_eq!(
        head(&library, "branch")["summary"]["title"],
        "Renamed · 历史分支"
    );
    assert_eq!(head(&library, "branch")["headEditId"], "redo");
    let copy = request(
        "copy",
        &head(&library, "project"),
        json!({"kind": "copy", "id": "copy", "updated": 4}),
    );
    let copied = committed(submit(&library, &copy));
    assert_eq!(copied["before"], copied["after"]);
    assert_eq!(copied["createdProjectId"], "copy");
    let copy_assets = library.list(Store::Assets, Some("copy")).unwrap();
    assert_eq!(
        copy_assets,
        [
            json!({"projectId": "copy", "id": "stair", "versions": []}),
            json!({"projectId": "copy", "id": "tower", "versions": []}),
        ]
    );
    for id in ["project", "copy"] {
        committed(submit(
            &library,
            &request("delete", &head(&library, id), json!({"kind": "delete"})),
        ));
    }
    let reopened = Library::open(library.path.clone()).unwrap();
    let branch = reopened
        .project_history(
            "branch",
            &[
                AttachmentRef::AssetsId,
                AttachmentRef::InspectionId,
                AttachmentRef::ProgramStateId,
            ],
        )
        .unwrap();
    assert_eq!(branch["edits"].as_array().unwrap().len(), 3);
    assert_eq!(
        path(&branch["head"], branch["edits"].as_array().unwrap())
            .unwrap()
            .last()
            .unwrap()["nodeId"],
        "redo"
    );
    assert_eq!(protocol_rows(&branch).len(), 5);
    assert_eq!(
        reopened.list(Store::Assets, Some("branch")).unwrap()[0]["projectId"],
        "branch"
    );
    let selected = reopened.project_history("branch", &[AttachmentRef::SourceId]).unwrap();
    assert_eq!(protocol_rows(&selected)[0]["value"], "AP8=");
    assert!(reopened.project_history("project", &[]).unwrap().is_null());
    reopened
        .connection()
        .unwrap()
        .execute("DELETE FROM project_payloads WHERE id = 'source'", [])
        .unwrap();
    assert!(reopened
        .project_history("branch", &[])
        .unwrap()
        .get("payloads")
        .is_none());
    assert!(reopened
        .project_history("branch", &[AttachmentRef::SourceId])
        .is_err());
}

fn protocol_rows(history: &Value) -> &[Value] {
    project_protocol::rows(history, "payloads")
}

#[test]
fn collection_preserves_shared_redo_and_fork_histories_in_either_deletion_order() {
    for (target, survivor) in [("project", "copy"), ("project", "branch"), ("branch", "project")] {
        let (_directory, library) = file_library();
        let mut seed = create();
        seed["mutation"]["head"]["referenceAssetsId"] = json!("references");
        seed["payloads"] = json!([{"id":"references","kind":"referenceAssets","value":[]}]);
        committed(submit(&library, &seed));
        committed(submit(&library, &append("stone", &head(&library, "project"), "stone", block(0, "minecraft:stone"))));
        let mut rename = append("rename", &head(&library, "project"), "rename", block(0, "minecraft:stone"));
        rename["mutation"]["edit"]["blocks"] = json!([]);
        rename["mutation"]["edit"]["meta"] = json!({"title":{"before":"Workshop","after":"Renamed"}});
        committed(submit(&library, &rename));
        let move_cursor = |id: &str, op: &str, cursor: u64| {
            committed(submit(&library, &request(op, &head(&library, id), json!({
                "kind":"move", "cursor":cursor, "blocksChanged":survivor == "project", "updated":3
            }))));
        };
        committed(submit(&library, &request("undo", &head(&library, "project"),
            json!({"kind":"move","cursor":1,"blocksChanged":false,"updated":3}))));
        let root = head(&library, "project");
        let fork = if survivor == "copy" {
            request("copy", &root, json!({"kind":"copy","id":"copy","updated":4}))
        } else {
            let mut edit = append("fork", &root, "forked", block(0, "minecraft:bricks"));
            edit["mutation"]["branchId"] = json!("branch");
            edit
        };
        committed(submit(&library, &fork));
        let loader = library.clone();
        let collector = std::thread::spawn(move || loader.maintain_projects(r#"{"kind":"collect"}"#).unwrap());
        let removed = head(&library, target);
        committed(submit(&library, &request("delete", &removed, json!({"kind":"delete"}))));
        assert_eq!(collector.join().unwrap()["status"], "collected");
        let graph = library.project_history(survivor, &[AttachmentRef::ReferenceAssetsId]).unwrap();
        let nodes = graph["edits"].as_array().unwrap();
        assert_eq!(nodes.len(), if survivor == "copy" { 2 } else { 3 });
        assert_eq!(path(&graph["head"], nodes).unwrap().last().unwrap()["nodeId"],
            if survivor == "project" { "forked" } else { "rename" });
        assert_eq!(protocol_rows(&graph)[0]["id"], "references");
        if graph["head"]["cursor"] == 2 {
            move_cursor(survivor, "undo-first", 1);
        }
        move_cursor(survivor, "redo", 2);
        assert_eq!(head(&library, survivor)["summary"]["title"], if survivor == "project" { "Workshop" } else { "Renamed" });
        move_cursor(survivor, "undo-again", 1);
        assert_eq!(head(&library, survivor)["summary"]["title"], "Workshop");
        assert_eq!(submit(&library, &request("stale", &removed, json!({"kind":"delete"}))),
            json!({"status":"conflict","current":null}));
        let receipt = committed(submit(&library, &request("delete-final", &head(&library, survivor), json!({"kind":"delete"}))));
        assert_eq!(row(&library, Store::ProjectCommitReceipts, &json!([survivor, "delete-final"]).to_string()), Some(receipt));
        let connection = library.connection().unwrap();
        for table in ["project_bases", "project_edits", "project_payloads"] {
            let count: i64 = connection.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0)).unwrap();
            assert_eq!(count, 0, "{table}");
        }
    }
}

#[test]
fn a_corrupt_live_manifest_aborts_deletion_and_its_operation_receipt() {
    let (_directory, library) = file_library();
    let mut input = create();
    input["mutation"]["head"]["assetsId"] = json!("manifest");
    input["mutation"]["head"]["sourceId"] = json!("original");
    input["payloads"] = json!([
        {"id":"manifest","kind":"assets","value":[]},
        {"id":"original","kind":"source","value":"AP8="},
    ]);
    committed(submit(&library, &input));
    let before = head(&library, "project");
    committed(submit(&library, &request("copy", &before, json!({"kind":"copy","id":"copy","updated":2}))));
    let corrupt = json!({"id":"manifest","kind":"assets","value":[42]});
    let conn = library.connection().unwrap();
    conn.execute("UPDATE project_payloads SET payload = ?1 WHERE id = 'manifest'", [corrupt.to_string()]).unwrap();
    let wire = request("delete", &before, json!({"kind":"delete"})).to_string();
    assert!(library.project_commit(&wire).unwrap_err().contains("工程素材清单"));
    assert_eq!(head(&library, "project"), before);
    assert!(row(&library, Store::ProjectCommitReceipts, r#"["project","delete"]"#).is_none());
    assert_eq!(project_sqlite::read_payload(&conn, "original", "source").unwrap()["value"], "AP8=");
    conn.execute("UPDATE project_payloads SET payload = ?1 WHERE id = 'manifest'",
        [input["payloads"][0].to_string()]).unwrap();
    committed(library.project_commit(&wire).unwrap());
    assert!(library.project_history("project", &[]).unwrap().is_null());
    let history = library.project_history("copy", &[AttachmentRef::AssetsId, AttachmentRef::SourceId]).unwrap();
    assert_eq!(history["head"]["baseId"], before["baseId"]);
    assert_eq!(protocol_rows(&history)[1]["value"], "AP8=");
}

#[test]
fn bulk_history_uses_base_index_and_append_can_skip_base_history_and_attachments() {
    let (_directory, library) = file_library();
    let mut input = create();
    let edits: Vec<_> = (1..=5000).map(|position| {
        let parent = (position > 1).then(|| format!("n-{}", position - 1));
        json!({"nodeId": format!("n-{position}"), "parent": parent, "baseId": "base", "position": position,
            "blocks": [block(position, "minecraft:stone")], "partChanges": []})
    }).collect();
    input["mutation"]["edits"] = Value::Array(edits);
    let initial = &mut input["mutation"]["head"];
    initial["headEditId"] = json!("n-5000");
    initial["latestEditId"] = json!("n-5000");
    initial["cursor"] = json!(5000);
    initial["revision"] = json!(5000);
    initial["blockRevision"] = json!(5000);
    initial["sourceId"] = json!("large-attachment");
    input["payloads"] = json!([{"id": "large-attachment", "kind": "source", "value": "AP8="}]);
    committed(submit(&library, &input));
    let reopened = Library::open(library.path.clone()).unwrap();
    let rows = reopened.project_history("project", &[]).unwrap();
    let edits = project_protocol::rows(&rows, "edits");
    assert_eq!(edits.len(), 5000);
    assert_eq!(
        path(&rows["head"], edits).unwrap()[4999]["nodeId"],
        "n-5000"
    );
    let db = reopened.connection().unwrap();
    let plan: String = db
        .query_row(
            "EXPLAIN QUERY PLAN SELECT payload FROM project_edits WHERE base_id = ?1 ORDER BY id",
            ["base"],
            |row| row.get(3),
        )
        .unwrap();
    assert!(plan.contains("project_edits_by_base"), "{plan}");
    // A point append still works with unavailable unrelated large rows. The
    // corrupted fixture stays local to this assertion.
    db.execute("DELETE FROM project_bases", []).unwrap();
    db.execute("DELETE FROM project_payloads", []).unwrap();
    db.execute("DELETE FROM project_edits WHERE id != 'n-5000'", [])
        .unwrap();
    assert!(reopened.project_history("project", &[]).is_err());
    let next = committed(submit(
        &reopened,
        &append(
            "next",
            &rows["head"],
            "n-5001",
            block(5001, "minecraft:stone"),
        ),
    ));
    assert_eq!(next["after"]["headEditId"], "n-5001");
}

#[test]
fn cold_schema_keeps_the_development_database_untouched_and_reopens_current_rows() {
    let directory = tempfile::tempdir().unwrap();
    let old_path = directory.path().join("projects.sqlite3");
    {
        let old = Connection::open(&old_path).unwrap();
        old.execute_batch("PRAGMA user_version = 7;
            CREATE TABLE library_records (store TEXT, id TEXT, payload TEXT);
            INSERT INTO library_records VALUES ('projects', 'project', 'development sentinel');").unwrap();
    }
    let before = std::fs::read(&old_path).unwrap();
    let library = Library::open_app_data(directory.path()).unwrap();
    assert_eq!(library.path, directory.path().join("archivox-2-projects.sqlite3"));
    assert!(library.list(Store::Projects, None).unwrap().is_empty());
    let conn = library.connection().unwrap();
    let mut statement = conn.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").unwrap();
    let tables = statement.query_map([], |row| row.get::<_, String>(0)).unwrap()
        .collect::<rusqlite::Result<Vec<_>>>().unwrap();
    assert_eq!(tables, ["agent_receipts", "project_bases", "project_commit_receipts", "project_creation_receipts",
        "project_edits", "project_heads", "project_payloads", "workflow_global_skills", "workflow_guidance_blobs",
        "workflow_guidance_drafts", "workflow_records", "workflow_views"]);
    for (kind, payload) in [("oldKind", "{}"), ("referenceAssets", "invalid JSON")] {
        assert!(conn.execute("INSERT INTO project_payloads VALUES ('invalid', ?1, ?2)", params![kind, payload]).is_err());
    }
    assert!(library.maintain_projects(r#"{"kind":"claim"}"#).is_err());
    let mut create = create();
    create["mutation"]["head"]["sourceId"] = json!("source");
    create["mutation"]["head"]["assetsId"] = json!("manifest");
    create["payloads"] = json!([
        {"id":"source","kind":"source","value":"AP8="},
        {"id":"manifest","kind":"assets","value":["tower"]},
        {"id":"tower","kind":"asset","value":{"id":"tower","title":"塔楼","versions":[]}},
    ]);
    let receipt = committed(submit(&library, &create));
    drop(statement);
    drop(conn);
    drop(library);
    let reopened = Library::open_app_data(directory.path()).unwrap();
    assert_eq!(reopened.list(Store::Projects, None).unwrap(), [json!({"id":"project","generation":1,
        "title":"Workshop","updated":1,"size":{"width":9,"height":9,"length":9}})]);
    let history = reopened.project_history("project", &[AttachmentRef::SourceId, AttachmentRef::AssetsId]).unwrap();
    assert_eq!(history["head"], create["mutation"]["head"]);
    assert_eq!(history["base"], create["mutation"]["base"]);
    assert_eq!(history["payloads"], create["payloads"]);
    assert_eq!(reopened.list(Store::Assets, Some("project")).unwrap()[0]["title"], "塔楼");
    assert!(reopened.list(Store::Assets, Some("other")).unwrap().is_empty());
    assert_eq!(submit(&reopened, &create), json!({"status":"replayed","receipt":receipt}));
    assert_eq!(std::fs::read(&old_path).unwrap(), before);
    let legacy = Connection::open_with_flags(&old_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    assert_eq!(legacy.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0)).unwrap(), 7);
    assert_eq!(legacy.query_row("SELECT payload FROM library_records", [], |row| row.get::<_, String>(0)).unwrap(), "development sentinel");
}

#[test]
fn agent_receipts_are_atomic_scoped_and_survive_reopen_until_owner_deletion() {
    let (directory, library) = file_library();
    for id in ["project", "other"] {
        committed(submit(&library, &create_for(id)));
    }
    let with_receipt = |mut input: Value, window: &str, operation: &str, after: u64, changed: u64| {
        let owner = input["projectId"].clone();
        let before = input["expected"]["generation"].clone();
        let id = json!([owner, window, operation]).to_string();
        input["checks"] = json!([{"store":"agentReceipts","id":id,"generation":null}]);
        input["writes"] = json!([{"store":"agentReceipts","id":id,"value":{"id":id,
            "request":{"projectId":owner,"windowSessionId":window,"operationId":operation,"generation":before},
            "receipt":{"projectId":owner,"windowSessionId":window,"operationId":operation,
                "generationBefore":before,"generationAfter":after,"changed":changed}}}]);
        (input, id)
    };
    let initial = head(&library, "project");
    let (failed, failed_id) = with_receipt(append("failed", &initial, "failed-node", block(0, "minecraft:stone")), "first", "op", 2, 1);
    let conn = library.connection().unwrap();
    conn.execute_batch("CREATE TRIGGER fail_agent_commit BEFORE INSERT ON project_commit_receipts
        WHEN NEW.op_id = 'failed' BEGIN SELECT RAISE(ABORT, 'injected'); END;").unwrap();
    assert!(library.project_commit(&failed.to_string()).unwrap_err().contains("injected"));
    assert_eq!(head(&library, "project"), initial);
    assert!(row(&library, Store::AgentReceipts, &failed_id).is_none());
    let (invalid, _) = with_receipt(request("invalid", &initial, json!({"kind":"none"})), "first", "op", 2, 1);
    assert_eq!(submit(&library, &invalid)["status"], "invalid");

    let barrier = Arc::new(Barrier::new(2));
    let results = std::thread::scope(|scope| {
        let workers: Vec<_> = ["first", "second"].into_iter().map(|window| {
            let barrier = barrier.clone();
            let library = library.clone();
            let (input, id) = with_receipt(append(window, &initial, window, block(0, "minecraft:stone")), window, "op", 2, 1);
            scope.spawn(move || {
                barrier.wait();
                (submit(&library, &input), id, input)
            })
        }).collect();
        workers.into_iter().map(|worker| worker.join().unwrap()).collect::<Vec<_>>()
    });
    let (_, winner, wire) = results.iter().find(|(result, ..)| result["status"] == "committed").unwrap();
    let (_, loser, _) = results.iter().find(|(result, ..)| result["status"] == "conflict").unwrap();
    assert!(row(&library, Store::AgentReceipts, loser).is_none());
    for owner in ["project", "other"] {
        let current = head(&library, owner);
        let (noop, _) = with_receipt(request("noop", &current, json!({"kind":"none"})), "no-op", "op",
            current["generation"].as_u64().unwrap(), 0);
        committed(submit(&library, &noop));
    }
    committed(submit(&library, &request("undo", &head(&library, "project"),
        json!({"kind":"move","cursor":0,"blocksChanged":true,"updated":3}))));
    let reopened = Library::open_app_data(directory.path()).unwrap();
    assert_eq!(row(&reopened, Store::AgentReceipts, winner), Some(wire["writes"][0]["value"].clone()));
    let mut reused = wire.clone();
    reused["opId"] = json!("reused-side-id");
    reused["expected"] = token(&head(&reopened, "project"));
    assert_eq!(submit(&reopened, &reused)["status"], "conflict");
    committed(submit(&reopened, &request("delete", &head(&reopened, "project"), json!({"kind":"delete"}))));
    assert!(row(&reopened, Store::AgentReceipts, winner).is_none());
    assert!(row(&reopened, Store::AgentReceipts, r#"["project","no-op","op"]"#).is_none());
    assert!(row(&reopened, Store::AgentReceipts, r#"["other","no-op","op"]"#).is_some());
}

#[test]
fn workflow_receipts_and_archives_reopen_and_cascade_with_the_owner() {
    let (directory, library) = file_library();
    let attach_run = |library: &Library, id: &str, version: u64| {
        let before = head(library, id);
        let mut wire = request(&format!("run-{version}"), &before, json!({"kind":"none"}));
        let mut run = json!({"id":id,"run":{"projectId":id,"runId":id,"runVersion":version,
            "schemaVersion":2,"graph":{"instances":[{"id":"build.shell"}],"edges":[]},
            "nodes":{"build.shell":{"status":"succeeded"}},
            "artifacts":{"build.shell":{"candidate":{"candidateId":"candidate","baseGeneration":1,"changes":[{"entity":[2,1,255]}]}}}
        }});
        if id == "project" {
            run["run"]["humanApproval"] = json!(false);
        }
        let previous = if version == 1 { Value::Null } else { json!(version - 1) };
        wire["checks"] = json!([{"store":"workflowRuns","id":id,"runVersion":previous}]);
        wire["writes"] = json!([{"store":"workflowRuns","id":id,"value":run}]);
        wire
    };
    assert_eq!(library.workflow_read_stamp("missing").unwrap(), Value::Null);
    for id in ["project", "other"] {
        committed(submit(&library, &create_for(id)));
        assert_eq!(library.workflow_read_stamp(id).unwrap(), json!({"head": head(&library, id)}));
        committed(submit(&library, &attach_run(&library, id, 1)));
    }
    let mut update = attach_run(&library, "project", 2);
    let actor = json!({"kind":"system","actorId":"workflow-auto"});
    let hashes = json!({"candidateHash":"1".repeat(64),"packHash":"2".repeat(64),
        "cameraHash":"3".repeat(64),"checklistHash":"4".repeat(64)});
    let accepted = &mut update["writes"][0]["value"]["run"];
    accepted["replication"] = json!({
        "acceptance":{"basis":"structural","actor":actor,"candidateId":"candidate","hashes":hashes},
        "evidence":{"receipt":{"version":1,"hashes":hashes,"items":[{
            "checkId":"facade","observed":{"kind":"unknown"},"verdict":"unknown","candBoxSource":"full-panel"
        }]}}
    });
    let accepted = accepted.clone();
    let receipt_id = r#"["project","shared"]"#;
    let receipt = json!({"id":receipt_id,"digest":"a".repeat(64),"run":accepted,
        "result":{"status":"succeeded","run":{"humanApproval":false,"replicationAcceptance":accepted["replication"]["acceptance"]}}});
    update["checks"].as_array_mut().unwrap().push(json!({"store":"workflowReceipts","id":receipt_id,"generation":null}));
    update["writes"].as_array_mut().unwrap().push(json!({"store":"workflowReceipts","id":receipt_id,"value":receipt}));
    let transaction_receipt = committed(submit(&library, &update));
    drop(library);
    let library = Library::open_app_data(directory.path()).unwrap();
    assert_eq!(row(&library, Store::WorkflowRuns, "project").unwrap()["run"], accepted);
    let legacy = row(&library, Store::WorkflowRuns, "other").unwrap();
    assert!(legacy["run"].get("humanApproval").is_none());
    let mut archive = attach_run(&library, "project", 3);
    archive["writes"][0]["value"]["archived"] = json!(true);
    archive["writes"][0]["value"]["run"]["replication"] = accepted["replication"].clone();
    let archived = archive["writes"][0]["value"].clone();
    archive["checks"].as_array_mut().unwrap().push(json!({"store":"workflowArchives","id":"project","generation":null}));
    archive["writes"].as_array_mut().unwrap().push(json!({"store":"workflowArchives","id":"project","value":archived}));
    committed(submit(&library, &archive));
    assert_eq!(library.workflow_read_stamp("project").unwrap(), json!({"head": head(&library, "project"), "runVersion": 3}));
    assert_eq!(row(&library, Store::WorkflowRunGuard, "project"),
        Some(json!({"runId":"project","runVersion":3,"archived":true})));
    drop(library);
    let library = Library::open_app_data(directory.path()).unwrap();
    assert_eq!(row(&library, Store::WorkflowRuns, "project"), Some(archived.clone()));
    let mut replacement = attach_run(&library, "project", 4);
    replacement["writes"][0]["value"]["run"]["runId"] = json!("new-run");
    replacement["writes"][0]["value"]["run"]["runVersion"] = json!(1);
    assert_eq!(submit(&library, &replacement)["status"], "invalid");
    replacement["writes"][0]["value"]["run"]["runVersion"] = json!(4);
    replacement["mutation"] = json!({"kind":"update","summary":{"title":"Replacement"},"updated":4});
    committed(submit(&library, &replacement));
    assert_eq!(library.workflow_read_stamp("project").unwrap(), json!({"head": head(&library, "project"), "runVersion": 4}));
    assert_eq!(row(&library, Store::WorkflowRunGuard, "project"),
        Some(json!({"runId":"new-run","runVersion":4,"archived":false})));
    drop(library);
    let reopened = Library::open_app_data(directory.path()).unwrap();
    assert_eq!(row(&reopened, Store::WorkflowReceipts, receipt_id), Some(receipt));
    assert_eq!(submit(&reopened, &update), json!({"status":"replayed","receipt":transaction_receipt}));
    assert_eq!(row(&reopened, Store::WorkflowArchives, "project"), Some(archived.clone()));
    assert_eq!(row(&reopened, Store::WorkflowRuns, "project"), Some(replacement["writes"][0]["value"].clone()));
    committed(submit(&reopened, &request("archive-project", &head(&reopened, "project"),
        json!({"kind":"update","updated":5,"summary":{"archived":true}}))));
    assert_eq!(reopened.workflow_read_stamp("project").unwrap(), Value::Null);
    committed(submit(&reopened, &request("delete", &head(&reopened, "project"), json!({"kind":"delete"}))));
    assert!(row(&reopened, Store::WorkflowRuns, "project").is_none());
    assert!(row(&reopened, Store::WorkflowReceipts, receipt_id).is_none());
    assert!(row(&reopened, Store::WorkflowArchives, "project").is_none());
    assert_eq!(row(&reopened, Store::WorkflowRuns, "other"), Some(legacy));
}

#[test]
fn workflow_read_stamp_keeps_the_head_and_run_from_one_snapshot() {
    let (_directory, library) = file_library();
    committed(submit(&library, &create()));
    let writer = Library::open(library.path.clone()).unwrap();
    let thread = std::thread::spawn(move || {
        for version in 1..=24_u64 {
            let mut wire = request(&format!("stamp-{version}"), &head(&writer, "project"),
                json!({"kind":"update","updated":version,"summary":{"title":format!("Run {version}")}}));
            let prior = version.checked_sub(1).filter(|previous| *previous > 0);
            wire["checks"] = json!([{"store":"workflowRuns","id":"project","runVersion":prior}]);
            wire["writes"] = json!([{"store":"workflowRuns","id":"project","value":{"id":"project","run":{
                "schemaVersion":2,"projectId":"project","runId":"run","runVersion":version,
                "graph":{"instances":[],"edges":[]},"nodes":{},"artifacts":{}
            }}}]);
            committed(submit(&writer, &wire));
        }
    });
    while !thread.is_finished() {
        let stamp = library.workflow_read_stamp("project").unwrap();
        let version = stamp["runVersion"].as_u64().unwrap_or(0);
        assert_eq!(stamp["head"]["generation"], json!(version + 1));
        if version > 0 {
            assert_eq!(stamp["head"]["summary"]["title"], json!(format!("Run {version}")));
        }
    }
    thread.join().unwrap();
    assert_eq!(library.workflow_read_stamp("project").unwrap()["runVersion"], json!(24));
}

fn micros(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1_000_000.0
}

fn p95(samples: &[f64]) -> f64 {
    let mut sorted = samples.to_vec();
    sorted.sort_by(f64::total_cmp);
    sorted[(95 * sorted.len()).div_ceil(100) - 1]
}

#[test]
#[ignore = "run in release mode to collect per-edit SQLite timing samples"]
fn sqlite_single_cell_microbenchmark() {
    let sample_count = std::env::var("VOXEL_SQLITE_BENCH_SAMPLES")
        .ok()
        .map(|value| value.parse::<usize>().unwrap())
        .unwrap_or(32);
    assert!(sample_count >= 30);
    for (count, width, height) in [(64_000, 128, 48), (589_824, 192, 16)] {
        let (_directory, library) = file_library();
        let mut seed = create();
        seed["mutation"]["head"]["summary"]["size"] =
            json!({"width": width, "height": height, "length": width});
        seed["mutation"]["base"]["blocks"] = Value::Array((0..count).map(|index| json!({
            "x": index % width, "y": index / (width * width), "z": index / width % width,
            "state": "minecraft:barrel", "entity": [10, 0, 0, 0],
        })).collect());
        committed(submit(&library, &seed));
        drop(seed);
        let connection = library.connection().unwrap();
        let journal: String = connection
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        let sync: i64 = connection
            .query_row("PRAGMA synchronous", [], |row| row.get(0))
            .unwrap();
        assert_eq!((journal.as_str(), sync), ("wal", 2));
        let mut current = head(&library, "project");
        let mut roundtrip = Vec::with_capacity(sample_count);
        let mut transaction = Vec::with_capacity(sample_count);
        let mut serialization = Vec::with_capacity(sample_count);
        let mut request_bytes = Vec::with_capacity(sample_count);
        let mut invoke_argument_bytes = Vec::with_capacity(sample_count);
        for index in 0..(sample_count * 2 + 8) {
            let op = format!("delta-{index:03}");
            let state = if index % 2 == 0 {
                "minecraft:stone"
            } else {
                "minecraft:oak_planks"
            };
            let input = append(&op, &current, &op, block(0, state));
            let start = Instant::now();
            let wire = input.to_string();
            let encode_time = micros(start);
            let result = if index % 2 == 0 {
                let start = Instant::now();
                let result = library.project_commit(&wire).unwrap();
                if index >= 8 {
                    roundtrip.push(micros(start));
                    serialization.push(encode_time);
                    request_bytes.push(wire.len());
                    invoke_argument_bytes.push(json!({"projectCommit": wire}).to_string().len());
                }
                result
            } else {
                let input = project_protocol::decode(&wire).unwrap();
                let digest = format!("{:x}", Sha256::digest(wire.as_bytes()));
                let mut connection = library.connection().unwrap();
                let start = Instant::now();
                let result = library
                    .project_transaction(&mut connection, &input, &digest, None)
                    .unwrap();
                if index >= 8 {
                    transaction.push(micros(start));
                }
                result
            };
            let receipt = committed(result);
            assert_eq!(receipt["after"]["revision"], index + 1);
            current = head(&library, "project");
        }
        assert_eq!(roundtrip.len(), sample_count);
        assert_eq!(transaction.len(), sample_count);
        println!(
            "{}",
            json!({"fixtureBlocksWithEntity": count, "samplesPerMetric": sample_count,
                "journalMode": journal, "synchronous": "FULL", "busyTimeoutMs": 5000,
                "requestBytes": request_bytes, "invokeArgumentJsonBytes": invoke_argument_bytes,
                "rustSerializationUs": serialization, "rustSerializationP95Us": p95(&serialization),
                "inProcessRoundtripUs": roundtrip, "inProcessRoundtripP95Us": p95(&roundtrip),
                "sqliteTransactionUs": transaction, "sqliteTransactionP95Us": p95(&transaction),
            })
        );
    }
}
