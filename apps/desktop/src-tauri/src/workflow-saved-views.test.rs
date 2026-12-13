fn workflow_view_vectors() -> Value {
    serde_json::from_str(include_str!("../../../../tests/studio/fixtures/workflow-view-keys.json")).unwrap()
}

fn corrupt_view_row(row: &Value, variant: &Value) -> Value {
    let mut row = row.clone();
    let (parent, key) = variant["path"].as_str().unwrap().rsplit_once('/').unwrap();
    let target = row.pointer_mut(parent).unwrap();
    if let Some(value) = variant.get("value") {
        target[key] = value.clone();
    } else {
        target.as_object_mut().unwrap().remove(key);
    }
    row
}

fn expected_view_keys(keys: &Value) -> HashSet<String> {
    keys.as_array().unwrap().iter().map(|id| id.as_str().unwrap().to_owned()).collect()
}

#[test]
fn workflow_view_keys_match_shared_semantic_vectors() {
    let vectors = workflow_view_vectors();
    for vector in vectors["vectors"].as_array().unwrap() {
        assert_eq!(workflow_view_keys(&vector["row"]), Ok(expected_view_keys(&vector["keys"])), "{}", vector["name"]);
    }
    let modular = &vectors["vectors"][0]["row"];
    for variant in vectors["invalid"].as_array().unwrap() {
        assert_eq!(workflow_view_keys(&corrupt_view_row(modular, variant)), Err(BAD_WORKFLOW_VIEW_REFERENCES), "{}", variant["name"]);
    }

}

#[test]
fn workflow_view_keys_bound_each_report_for_semantic_instances() {
    let mut row = workflow_view_vectors()["vectors"][0]["row"].clone();
    row["run"]["artifacts"]["review.roof"]["report"]["views"] = Value::Array((0..=WORKFLOW_VIEW_LIMIT)
        .map(|index| json!({"viewId": format!("view-{index}")})).collect());
    let keys = workflow_view_keys(&row).unwrap();
    let key = |index| json!([row["id"], row["run"]["runId"], "roof", format!("view-{index}")]).to_string();
    assert_eq!(keys.len(), WORKFLOW_VIEW_LIMIT + 1);
    assert!(keys.contains(&key(WORKFLOW_VIEW_LIMIT - 1)));
    assert!(!keys.contains(&key(WORKFLOW_VIEW_LIMIT)));
    row["archived"] = json!(true);
    assert!(workflow_view_keys(&row).unwrap().is_empty());
}

#[test]
fn workflow_view_keys_reject_damage_to_explicit_members() {
    let modular = workflow_view_vectors()["vectors"][0]["row"].clone();
    let mut row = modular.clone();
    let instances: Vec<_> = row["run"]["nodes"].as_object().unwrap().keys().map(|id| json!({"id": id})).collect();
    row["run"]["graph"] = json!({"instances": instances, "edges": []});
    assert_eq!(workflow_view_keys(&row), workflow_view_keys(&modular));
    row["run"]["graph"]["instances"][0] = row["run"]["graph"]["instances"][1].clone();
    assert_eq!(workflow_view_keys(&row), Err(BAD_WORKFLOW_VIEW_REFERENCES));
}

fn run_commit(op: &str, head: &Value, mutation: Value, prior: Value, row: Value) -> Value {
    let mut input = request(op, head, mutation);
    input["checks"] = json!([{"store":"workflowRuns","id":head["id"],"runVersion":prior}]);
    input["writes"] = json!([{"store":"workflowRuns","id":head["id"],"value":row}]);
    input
}

#[test]
fn corrupt_workflow_view_references_abort_the_entire_cleanup_transaction() {
    let directory = tempfile::tempdir().unwrap();
    let library = Library::open(directory.path().join("corrupt-workflow-views.sqlite3")).unwrap();
    let vectors = workflow_view_vectors();
    let active = &vectors["vectors"][0]["row"];
    let id = active["id"].as_str().unwrap();
    let mut other = active.clone();
    other["id"] = json!("other");
    other["run"]["projectId"] = json!("other");
    let mut saved_keys = vec![key(Store::Projects, id), key(Store::WorkflowRuns, id), key(Store::WorkflowRuns, "other")];
    for (project_id, row) in [(id, active), ("other", &other)] {
        committed(submit(&library, &create_for(project_id)));
        committed(submit(&library, &run_commit("start", &head(&library, project_id),
            json!({"kind":"none"}), Value::Null, row.clone())));
        for view in workflow_view_keys(row).unwrap() {
            assert!(library.save_workflow_view(WorkflowViewSave { id: view.clone(), project_id: project_id.into(),
                image: workflow_view_save_fixture()["image"].clone(), generation: 1, run_version: 1 }).unwrap());
            saved_keys.push(key(Store::WorkflowViews, &view));
        }
    }
    let read_saved = || library.get(saved_keys.iter().map(|saved| key(saved.store, &saved.id)).collect()).unwrap();
    let before = read_saved();
    let mut corrupt: Vec<_> = vectors["invalid"].as_array().unwrap().iter().map(|variant| corrupt_view_row(active, variant)).collect();
    corrupt.push(json!({"id": id, "run": {"projectId": id, "runId": active["run"]["runId"]}}));
    for mut row in corrupt {
        row["run"]["runVersion"] = json!(2);
        let input = run_commit("invalid", &head(&library, id), json!({"kind":"update","updated":2}), json!(1), row);
        let error = library.project_commit(&input.to_string()).unwrap_err();
        assert_eq!(error, BAD_WORKFLOW_VIEW_REFERENCES);
        assert_eq!(read_saved(), before);
    }
}

#[test]
fn workflow_saved_pngs_survive_approval_and_reopen_with_scoped_cas_and_cleanup() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workflow-views.sqlite3");
    let library = Library::open(path.clone()).unwrap();
    let image = json!({"mimeType": "image/png", "data":
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGxkAAAAASUVORK5CYII="});
    let view_id = |project_id: &str, run_id, candidate_id, view_id| json!([project_id, run_id, candidate_id, view_id]).to_string();
    let save_view = |library: &Library, project_id, run_id, candidate_id, view, generation, version| {
        let id = view_id(project_id, run_id, candidate_id, view);
        library.save_workflow_view(WorkflowViewSave { id, project_id: project_id.into(), image: image.clone(),
            generation, run_version: version })
    };
    let review = |project_id, run_id, version| {
        let mut row = json!({"id":project_id,"run":{"projectId":project_id,"runId":run_id,"runVersion":version,
            "schemaVersion":2,"graph":{"edges":[]},"artifacts":{}}});
        row["run"]["graph"]["instances"] = json!([{"id": "build.shell"}, {"id": "review.shell"}]);
        row["run"]["nodes"] = json!({"build.shell": {"status": "succeeded"}, "review.shell": {"status": "awaiting_review"}});
        row["run"]["artifacts"]["build.shell"]["candidate"] = json!({"candidateId": "shell", "baseGeneration": 1});
        row["run"]["artifacts"]["review.shell"] = json!({"report": {"candidateId": "shell", "views": [{"viewId": "outside"}]}});
        row
    };
    for id in ["one", "two"] {
        committed(submit(&library, &create_for(id)));
        committed(submit(&library, &run_commit("start", &head(&library, id), json!({"kind":"none"}), Value::Null, review(id, id, 1))));
    }
    assert!(save_view(&library, "one", "one", "shell", "outside", 1, 1).unwrap());
    assert!(!save_view(&library, "one", "one", "shell", "outside", 1, 1).unwrap());
    assert!(save_view(&library, "two", "one", "shell", "outside", 1, 1).is_err());
    assert!(save_view(&library, "one", "one", "shell", "unknown", 1, 1).is_err());
    assert!(save_view(&library, "two", "two", "shell", "outside", 1, 1).unwrap());

    let mut interior = review("one", "one", 2);
    interior["execution"]["accepted"]["review.shell"] = json!({"candidateId": "shell", "verdict": "pass", "generation": 2});
    interior["run"]["nodes"]["review.shell"]["status"] = json!("succeeded");
    interior["run"]["graph"]["instances"].as_array_mut().unwrap()
        .extend([json!({"id": "build.interior"}), json!({"id": "review.interior"})]);
    interior["run"]["nodes"]["build.interior"]["status"] = json!("succeeded");
    interior["run"]["nodes"]["review.interior"]["status"] = json!("awaiting_review");
    interior["run"]["artifacts"]["build.interior"] = json!({"candidate": {"candidateId": "rooms", "baseGeneration": 2}});
    interior["run"]["artifacts"]["review.interior"] = json!({"report": {"candidateId": "rooms", "views": [{"viewId": "inside"}]}});
    let mut approved = interior.clone();
    committed(submit(&library, &run_commit("approve-shell", &head(&library, "one"),
        json!({"kind":"update","updated":2,"summary":{"title":"Shell"}}), json!(1), interior)));
    assert!(!save_view(&library, "one", "one", "rooms", "inside", 1, 2).unwrap());
    assert!(!save_view(&library, "one", "one", "rooms", "inside", 2, 1).unwrap());
    assert!(save_view(&library, "one", "one", "rooms", "inside", 2, 2).unwrap());
    approved["run"]["runVersion"] = json!(3);
    approved["run"]["nodes"]["review.interior"]["status"] = json!("succeeded");
    approved["execution"]["accepted"]["review.interior"] = json!({"candidateId": "rooms", "verdict": "pass", "generation": 3});
    committed(submit(&library, &run_commit("approve-interior", &head(&library, "one"),
        json!({"kind":"update","updated":3,"summary":{"title":"Interior"}}), json!(2), approved)));
    drop(library);

    let reopened = Library::open(path).unwrap();
    let outside = view_id("one", "one", "shell", "outside");
    let inside = view_id("one", "one", "rooms", "inside");
    let other = view_id("two", "two", "shell", "outside");
    let read_view = |id| reopened.get(vec![key(Store::WorkflowViews, id)]).unwrap().remove(0);
    for id in [&outside, &inside, &other] {
        assert_eq!(read_view(id).unwrap()["image"], image);
    }
    let connection = reopened.connection().unwrap();
    let png: Vec<u8> = connection.query_row("SELECT png FROM workflow_views WHERE id = ?1", [&outside], |row| row.get(0)).unwrap();
    assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
    drop(connection);

    let replacement = review("one", "replacement", 4);
    committed(submit(&reopened, &run_commit("replacement", &head(&reopened, "one"),
        json!({"kind":"none"}), json!(3), replacement)));
    assert!(read_view(&outside).is_none());
    assert!(read_view(&inside).is_none());
    assert!(read_view(&other).is_some());
    assert!(save_view(&reopened, "one", "one", "shell", "outside", 3, 4).is_err());
    committed(submit(&reopened, &request("delete", &head(&reopened, "two"), json!({"kind":"delete"}))));
    assert!(read_view(&other).is_none());
}
