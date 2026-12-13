use super::guidance::Request;
use super::project_sqlite_tests::{committed, create_for, head, request, submit};
use super::*;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::{Arc, Barrier};

fn store() -> (tempfile::TempDir, Library) {
    let dir = tempfile::tempdir().unwrap();
    let library = Library::open(dir.path().join("guidance.sqlite3")).unwrap();
    committed(submit(&library, &create_for("project")));
    (dir, library)
}

fn call(library: &Library, request: Value) -> Result<Value, String> {
    library.guidance(serde_json::from_value::<Request>(request).map_err(|e| e.to_string())?)
}

fn save(library: &Library, id: &str, content: &str) -> Result<Value, String> {
    let hash = format!(
        "{:x}",
        Sha256::digest(json!({"content":content, "description":"", "name":"标记"}).to_string())
    );
    let value = json!({"skillId":id, "contentHash":hash, "name":"标记", "description":"", "content":content});
    call(
        library,
        json!({"kind":"saveSkill", "skill":value, "caller":"user"}),
    )
}

fn read(library: &Library, include: bool) -> Value {
    call(
        library,
        json!({"kind":"read", "projectId":"project", "includeLibrary":include}),
    )
    .unwrap()
}

fn draft(skill: &Value, revision: i64) -> Value {
    let pin = pin(skill);
    json!({"kind":"saveNode", "projectId":"project", "nodeId":"layout.mass", "expectedGuidanceRevision":revision,"caller":"user",
        "draft":{"additionalInstructions":"\n旧版本", "skills":[pin]}})
}

fn pin(skill: &Value) -> Value {
    json!({"skillId":skill["skillId"], "name":skill["name"], "contentHash":skill["contentHash"]})
}

#[test]
fn concurrent_cas_and_project_delete_preserve_pinned_versions_until_released() {
    let (_dir, library) = store();
    let empty = read(&library, true);
    let golden: Value = serde_json::from_str(include_str!(
        "../../../../../packages/core/test/fixtures/workflow-guidance.json"
    ))
    .unwrap();
    let skill = &golden["guidance"]["skills"][0];
    call(
        &library,
        json!({"kind":"saveSkill", "skill":skill, "caller":"user"}),
    )
    .unwrap();
    let mut golden_draft = draft(skill, 0);
    let node = golden["guidance"]["nodeId"].as_str().unwrap();
    golden_draft["nodeId"] = json!(node);
    golden_draft["draft"]["additionalInstructions"] =
        golden["guidance"]["additionalInstructions"].clone();
    let barrier = Arc::new(Barrier::new(2));
    let workers: Vec<_> = (0..2)
        .map(|_| {
            let store = library.clone();
            let barrier = barrier.clone();
            let request = golden_draft.clone();
            std::thread::spawn(move || {
                barrier.wait();
                call(&store, request)
            })
        })
        .collect();
    let results: Vec<_> = workers
        .into_iter()
        .map(|worker| worker.join().unwrap())
        .collect();
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(
        results
            .iter()
            .filter(|r| r.as_ref().is_err_and(|e| e.contains("重新载入")))
            .count(),
        1
    );
    let next = save(&library, skill["skillId"].as_str().unwrap(), "新版").unwrap();
    let current = read(&library, true);
    assert_eq!(current["guidanceRevision"], 1);
    assert_eq!(current["nodes"], json!({(node): golden_draft["draft"]}));
    assert_eq!(current["library"].as_array().unwrap().last(), Some(&next));
    assert_eq!(current["blobs"].as_object().unwrap().len(), 4);
    assert_eq!(read(&library, false)["blobs"].as_object().unwrap().len(), 3);
    call(
        &library,
        json!({"kind":"deleteSkill","skillId":skill["skillId"],"caller":"user"}),
    )
    .unwrap();
    let current = read(&library, true);
    assert_eq!(
        current["blobs"][skill["contentHash"].as_str().unwrap()],
        *skill
    );
    assert_eq!(current["blobs"].as_object().unwrap().len(), 3);
    assert_eq!(current["library"], empty["library"]);
    assert_eq!(call(&library, draft(skill, 1)).unwrap(), 2);
    let conn = library.connection().unwrap();
    let generation: i64 = conn
        .query_row(
            "SELECT json_extract(payload,'$.generation') FROM project_heads WHERE id='project'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(generation, 1);
    conn.execute("DELETE FROM project_heads WHERE id='project'", [])
        .unwrap();
    assert_eq!(read(&library, true), empty);
    assert_eq!(
        conn.query_row("SELECT count(*) FROM workflow_guidance_blobs", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert!(call(&library, draft(skill, 0)).is_err());
}

#[test]
fn skill_and_draft_writes_enforce_user_identity_hashes_package_size_and_visible_quota() {
    let (_dir, library) = store();
    let first = save(&library, "first", &"中".repeat(5300)).unwrap();
    let mut request = draft(&first, 0);
    request["caller"] = json!("mcp");
    assert!(call(&library, request.clone()).is_err());
    request["caller"] = json!("user");
    request["draft"]["tools"] = json!([]);
    assert!(call(&library, request.clone()).is_err());
    request["draft"]["tools"] = Value::Null;
    assert!(call(&library, request).is_err());
    let mut corrupt = first.clone();
    corrupt["name"] = json!("改名");
    assert!(call(
        &library,
        json!({"kind":"saveSkill","skill":corrupt,"caller":"user"})
    )
    .is_err());
    let mut too_large = draft(&first, 0);
    let second = save(&library, "second", &"x".repeat(16_384)).unwrap();
    too_large["draft"]["skills"]
        .as_array_mut()
        .unwrap()
        .push(pin(&second));
    assert!(call(&library, too_large).is_err());
    assert_eq!(read(&library, false)["guidanceRevision"], 0);
    call(&library, draft(&first, 0)).unwrap();
    call(
        &library,
        json!({"kind":"deleteSkill","skillId":"first","caller":"user"}),
    )
    .unwrap();
    for id in 1..32 {
        save(&library, &id.to_string(), &"x".repeat(16_384)).unwrap();
    }
    assert!(save(&library, "overflow", "x").is_err());
    // 512 KiB visible plus the pinned 15.5 KiB from the deleted skill.
    let current = read(&library, true);
    assert_eq!(current["library"].as_array().unwrap().len(), 34);
    assert_eq!(current["blobs"].as_object().unwrap().len(), 4);
    assert_eq!(
        read(&library, false)["blobs"][first["contentHash"].as_str().unwrap()],
        first
    );
    for id in 1..32 {
        save(&library, &id.to_string(), "tiny").unwrap();
    }
    for id in 32..64 {
        save(&library, &id.to_string(), "tiny").unwrap();
    }
    assert_eq!(
        read(&library, true)["library"].as_array().unwrap().len(),
        66
    );
    assert!(save(&library, "over-count", "tiny").is_err());
}

#[test]
fn unmount_releases_capacity_at_the_distinct_pin_limit() {
    let (_dir, library) = store();
    let mut version = 0;
    for project in 0..8 {
        let id = format!("p{project}");
        committed(submit(&library, &create_for(&id)));
        for node in 1..=8 {
            let mut pins = Vec::new();
            for slot in 0..4 {
                version += 1;
                let skill = save(&library, &format!("s{slot}"), &version.to_string()).unwrap();
                pins.push(pin(&skill));
            }
            call(&library, json!({"kind":"saveNode","projectId":id,"nodeId":format!("layout.stage-{node}"),
                "caller":"user","expectedGuidanceRevision":node-1,"draft":{"additionalInstructions":"","skills":pins}})).unwrap();
        }
    }
    let embedded = read(&library, true)["library"][0].clone();
    committed(submit(&library, &create_for("builtin-only")));
    let mut mount = draft(&embedded, 0);
    mount["projectId"] = json!("builtin-only");
    assert_eq!(call(&library, mount).unwrap(), 1);
    let latest = save(&library, "s0", "new").unwrap();
    let mut root = draft(&latest, 8);
    root["projectId"] = json!("p0");
    root["nodeId"] = json!("reference.style");
    assert!(call(&library, root.clone())
        .unwrap_err()
        .contains("挂载版本上限"));
    let saved = call(
        &library,
        json!({"kind":"read", "projectId":"p0", "includeLibrary":false}),
    )
    .unwrap();
    assert_eq!(saved["guidanceRevision"], 8);
    assert!(saved["nodes"].get("reference.style").is_none());
    let mut unmount = root.clone();
    unmount["nodeId"] = json!("layout.stage-1");
    unmount["draft"]["skills"] = json!([]);
    assert_eq!(call(&library, unmount).unwrap(), 9);
    root["expectedGuidanceRevision"] = json!(9);
    assert_eq!(call(&library, root).unwrap(), 10);
}

#[test]
fn semantic_node_id_and_exact_canonical_byte_limit() {
    let (_dir, library) = store();
    let skill = save(&library, "quotes", &format!("中文{}", "\"".repeat(12_000))).unwrap();
    let mut request = draft(&skill, 0);
    for node in ["", "Layout.mass", "1.layout", "layout/child", "layout\n"] {
        request["nodeId"] = json!(node);
        assert!(call(&library, request.clone())
            .unwrap_err()
            .contains("工作流节点无效"));
    }
    request["nodeId"] = json!("x".repeat(65));
    assert!(call(&library, request.clone()).is_err());
    let node = format!("layout.rooms_2-{}", "x".repeat(49));
    assert_eq!(node.len(), 64);
    request["nodeId"] = json!(node);
    let package = json!({"additionalInstructions":"", "nodeId":node, "skills":[skill]});
    let remaining = 24_576 - package.to_string().len();
    request["draft"]["additionalInstructions"] = json!("x".repeat(remaining + 1));
    assert!(call(&library, request.clone())
        .unwrap_err()
        .contains("超过字节上限"));
    assert_eq!(read(&library, false)["guidanceRevision"], 0);
    request["draft"]["additionalInstructions"] = json!("x".repeat(remaining));
    assert_eq!(call(&library, request).unwrap(), 1);
}

#[test]
fn project_commit_deletes_guidance_atomically_and_preserves_creation_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let library = Library::open_app_data(dir.path()).unwrap();
    let empty = read(&library, false);
    let head = json!({"formatVersion":2,"id":"project","baseId":"base","headEditId":null,
        "latestEditId":null,"cursor":0,"revision":0,"blockRevision":0,"generation":1,
        "summary":{"title":"Workshop","size":{"width":9,"height":9,"length":9},"updated":1},
        "sourceId":null,"assetsId":null,"programStateId":null,"inspectionId":null});
    let create = json!({"formatVersion":2,"projectId":"project","opId":"create","expected":null,
        "mutation":{"kind":"create","head":head,"base":{"baseId":"base","blocks":[],"parts":[],
            "workflow":{"guides":[],"ownership":[]}},"edits":[]}})
    .to_string();
    let key = serde_json::from_value::<ProjectCreationKey>(
        json!({"opId":"new-build", "requestDigest":"a".repeat(64)}),
    )
    .unwrap();
    let created = library
        .project_commit_with_creation(&create, Some(&key))
        .unwrap();
    assert_eq!(created["status"], "committed");
    let skill = save(&library, "pinned", "text").unwrap();
    call(&library, draft(&skill, 0)).unwrap();
    call(
        &library,
        json!({"kind":"deleteSkill", "skillId":"pinned", "caller":"user"}),
    )
    .unwrap();
    let delete = json!({"formatVersion":2,"projectId":"project","opId":"delete",
        "expected":project_protocol::token(&head),"mutation":{"kind":"delete"}})
    .to_string();
    let conn = library.connection().unwrap();
    conn.execute_batch(
        "CREATE TRIGGER reject_guidance_delete AFTER DELETE ON workflow_guidance_drafts
        BEGIN SELECT RAISE(ABORT, 'injected'); END;",
    )
    .unwrap();
    assert!(library.project_commit(&delete).is_err());
    assert_eq!(read(&library, false)["guidanceRevision"], 1);
    assert_eq!(
        read(&library, false)["blobs"][skill["contentHash"].as_str().unwrap()],
        skill
    );
    conn.execute_batch("DROP TRIGGER reject_guidance_delete;")
        .unwrap();
    let reopened = Library::open(library.path.clone()).unwrap();
    assert_eq!(
        reopened.project_commit(&delete).unwrap()["status"],
        "committed"
    );
    assert_eq!(read(&reopened, false), empty);
    assert_eq!(
        reopened
            .project_commit_with_creation(&create, Some(&key))
            .unwrap(),
        json!({"status":"replayed", "receipt":created["receipt"]})
    );
    assert!(call(&reopened, draft(&skill, 0))
        .unwrap_err()
        .contains("工程不存在"));
}

#[test]
fn embedded_guidance_matches_core_hashes_and_mounts_without_sqlite_rows() {
    let (_dir, library) = store();
    let hashes: Value = serde_json::from_str(include_str!(
        "../../../../../packages/core/test/fixtures/builtin-guidance-hashes.json"
    ))
    .unwrap();
    let hashes = &hashes["current"];
    let fresh = read(&library, true);
    let builtins = fresh["library"].as_array().unwrap();
    assert_eq!(builtins.len(), hashes.as_object().unwrap().len());
    assert_eq!(fresh["guidanceRevision"], 0);
    assert_eq!(fresh["nodes"], json!({}));
    let frozen = read(&library, false);
    assert_eq!(frozen["library"], json!([]));
    assert_eq!(frozen["blobs"], fresh["blobs"]);
    for skill in builtins {
        let id = skill["skillId"].as_str().unwrap();
        let hash = skill["contentHash"].as_str().unwrap();
        assert_eq!(hash, hashes[id]);
        assert_eq!(fresh["blobs"][hash], *skill);
        assert!(save(&library, id, "overwrite")
            .unwrap_err()
            .contains("只读"));
        assert!(call(
            &library,
            json!({"kind":"deleteSkill","skillId":id,"caller":"user"})
        )
        .unwrap_err()
        .contains("只读"));
    }

    let conn = library.connection().unwrap();
    let count = |table| {
        conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap()
    };
    let schema = || {
        conn.query_row(
            "SELECT group_concat(sql, '\n') FROM
        (SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name)",
            [],
            |r| r.get::<_, String>(0),
        )
        .unwrap()
    };
    let before_schema = schema();
    assert_eq!(count("workflow_global_skills"), 0);
    assert_eq!(count("workflow_guidance_blobs"), 0);
    let custom = save(&library, "custom", "Use stone.").unwrap();
    let second = save(&library, "second", "Use bricks.").unwrap();
    let mounted = json!([
        pin(&custom),
        pin(&builtins[1]),
        pin(&second),
        pin(&builtins[0])
    ]);
    let mut forged = draft(&builtins[0], 0);
    forged["draft"]["skills"][0]["contentHash"] = builtins[1]["contentHash"].clone();
    assert!(call(&library, forged).unwrap_err().contains("挂载"));
    let mut request = draft(&builtins[0], 0);
    request["draft"]["skills"] = mounted.clone();
    assert_eq!(call(&library, request.clone()).unwrap(), 1);
    assert_eq!(
        read(&library, false)["nodes"]["layout.mass"]["skills"],
        mounted
    );

    call(
        &library,
        json!({"kind":"deleteSkill","skillId":"custom","caller":"user"}),
    )
    .unwrap();
    assert_eq!(count("workflow_guidance_blobs"), 2);
    request["expectedGuidanceRevision"] = json!(1);
    request["draft"]["skills"] = json!([]);
    assert_eq!(call(&library, request).unwrap(), 2);
    let unmounted = read(&library, false);
    assert_eq!(unmounted["nodes"]["layout.mass"]["skills"], json!([]));
    assert_eq!(unmounted["blobs"], frozen["blobs"]);
    assert_eq!(count("workflow_guidance_blobs"), 1);
    assert_eq!(call(&library, draft(&builtins[0], 2)).unwrap(), 3);
    assert_eq!(count("workflow_global_skills"), 1);
    assert_eq!(count("workflow_guidance_blobs"), 1);
    assert_eq!(schema(), before_schema);
}

#[test]
fn historical_build_pin_and_captured_run_survive_native_reopen() {
    let (_dir, library) = store();
    let hashes: Value = serde_json::from_str(include_str!(
        "../../../../../packages/core/test/fixtures/builtin-guidance-hashes.json"
    ))
    .unwrap();
    let archived: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../../packages/core/src/skills/historical-builtins.json"
    ))
    .unwrap();
    let mut old = archived[0].clone();
    let id = old["skillId"].as_str().unwrap().to_owned();
    let old_hash = hashes["historical"][&id].as_str().unwrap();
    old["contentHash"] = json!(old_hash);
    let node = "build.shell";
    let instructions = "Original build instructions";
    let nodes = json!({node: {"additionalInstructions":instructions, "skills":[pin(&old)]}});
    let conn = library.connection().unwrap();
    conn.execute(
        "INSERT INTO workflow_guidance_drafts VALUES ('project', 1, ?1)",
        [nodes.to_string()],
    )
    .unwrap();
    // Previously, a user skill could share the embedded body without writing a blob row.
    conn.execute(
        "INSERT INTO workflow_global_skills VALUES ('historical-copy', ?1, ?2)",
        params![old_hash, old["content"].as_str().unwrap().len() as i64],
    )
    .unwrap();
    drop(conn);

    let run = json!({"projectId":"project", "runId":"historic", "runVersion":1, "schemaVersion":2,
        "graph":{"instances":[{"id":node}],"edges":[]}, "nodes":{node:{"status":"ready"}}, "artifacts":{}});
    let receipt_id = r#"["project","workflow-final:historic"]"#;
    let capture =
        json!({node: {"nodeId":node, "additionalInstructions":instructions, "skills":[old]}});
    let receipt = json!({"id":receipt_id, "digest":"a".repeat(64), "run":run, "result":{},
        "guidanceCapture":capture});
    let mut start = request(
        "historic-run",
        &head(&library, "project"),
        json!({"kind":"none"}),
    );
    start["checks"] = json!([{"store":"workflowRuns","id":"project","runVersion":null},
        {"store":"workflowReceipts","id":receipt_id,"generation":null}]);
    start["writes"] = json!([{"store":"workflowRuns","id":"project","value":{"id":"project","run":run}},
        {"store":"workflowReceipts","id":receipt_id,"value":receipt}]);
    committed(submit(&library, &start));

    let path = library.path.clone();
    drop(library);
    let reopened = Library::open(path).unwrap();
    let fresh = read(&reopened, true);
    assert_eq!(fresh["nodes"], nodes);
    assert_eq!(fresh["blobs"][old_hash], old);
    let listed = fresh["library"].as_array().unwrap();
    assert_eq!(
        listed.iter().filter(|skill| skill["skillId"] == id).count(),
        1
    );
    let current = listed.iter().find(|skill| skill["skillId"] == id).unwrap();
    assert_eq!(current["contentHash"], hashes["current"][&id]);
    assert!(listed
        .iter()
        .any(|skill| skill["skillId"] == "historical-copy" && skill["contentHash"] == old_hash));
    assert_eq!(
        reopened
            .connection()
            .unwrap()
            .query_row("SELECT count(*) FROM workflow_guidance_blobs", [], |row| {
                row.get::<_, i64>(0)
            },)
            .unwrap(),
        0
    );
    let mut update = draft(current, 1);
    update["nodeId"] = json!(node);
    assert_eq!(call(&reopened, update).unwrap(), 2);
    let frozen = reopened
        .get(vec![Key {
            store: Store::WorkflowReceipts,
            id: receipt_id.into(),
        }])
        .unwrap();
    assert_eq!(frozen, vec![Some(receipt)]);
    assert_eq!(
        read(&reopened, false)["nodes"][node]["skills"],
        json!([pin(current)])
    );
}
