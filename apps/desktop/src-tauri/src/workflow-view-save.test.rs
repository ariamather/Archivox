fn workflow_view_save_fixture() -> Value {
    serde_json::from_str(include_str!("../../../../tests/studio/fixtures/workflow-view-save.json")).unwrap()
}

fn seed_workflow_view_save(library: &Library, request: &Value, cached_image: &Value, setup: &str) {
    let mut row = workflow_view_vectors()["vectors"][0]["row"].clone();
    let id = row["id"].as_str().unwrap().to_owned();
    let connection = library.connection().unwrap();
    if setup != "missingProject" {
        committed(submit(library, &create_for(&id)));
        for generation in 1..request["generation"].as_u64().unwrap() {
            committed(submit(library, &project_sqlite_tests::request(
                &format!("advance-{generation}"), &head(library, &id), json!({"kind":"update","updated":generation + 1,"summary":{"title":format!("Saved {generation}")}}),
            )));
        }
    }
    if setup != "missingRun" {
        match setup {
            "missingSchemaVersion" => { row["run"].as_object_mut().unwrap().remove("schemaVersion"); }
            "wrongSchemaVersion" => row["run"]["schemaVersion"] = json!(1),
            "archived" => row["archived"] = json!(true),
            _ => (),
        }
        connection.execute(
            "INSERT INTO workflow_records (store, id, project_id, run_version, payload)
             VALUES ('workflowRuns', ?1, ?1, 1, ?2)",
            params![id, row.to_string()],
        ).unwrap();
    }
    if setup == "cachedView" {
        connection.execute(
            "INSERT INTO workflow_views (id, project_id, png) VALUES (?1, ?2, ?3)",
            params![request["id"].as_str().unwrap(), id, workflow_png(cached_image).unwrap()],
        ).unwrap();
    }
}

fn workflow_view_save_request(image: &Value) -> Value {
    let vectors = workflow_view_vectors();
    let vector = &vectors["vectors"][0];
    json!({
        "id": vector["keys"][1], "projectId": vector["row"]["id"], "generation": 5, "runVersion": 1, "image": image,
    })
}

#[test]
fn workflow_view_save_matches_shared_storage_cases() {
    let fixture = workflow_view_save_fixture();
    let request = workflow_view_save_request(&fixture["image"]);
    let id = request["id"].as_str().unwrap();
    let directory = tempfile::tempdir().unwrap();
    for (index, variant) in fixture["cases"].as_array().unwrap().iter().enumerate() {
        let name = variant["name"].as_str().unwrap();
        let setup = variant["setup"].as_str().unwrap_or_default();
        let library = Library::open(directory.path().join(format!("{index}.sqlite3"))).unwrap();
        seed_workflow_view_save(&library, &request, &fixture["cachedImage"], setup);
        let mut attempt = request.clone();
        if let Some(fields) = variant["request"].as_object() {
            attempt.as_object_mut().unwrap().extend(fields.clone());
        }
        if setup == "oversizedPng" {
            attempt["image"]["data"] = json!(format!("iVBORw0KGgo{}", "A".repeat(MAX_WORKFLOW_PNG_BYTES / 3 * 4 - 7)));
        }
        let result = library.save_workflow_view(serde_json::from_value(attempt).unwrap());
        let expected = match variant["expected"].as_str().unwrap() {
            "saved" => {
                assert_eq!(result, Ok(true), "{name}");
                Some(&fixture["image"])
            }
            "conflict" => {
                assert_eq!(result, Ok(false), "{name}");
                (setup == "cachedView").then_some(&fixture["cachedImage"])
            }
            "invalid" => {
                assert!(result.as_ref().is_err_and(|error| error.contains("工作流视图")), "{name}: {result:?}");
                None
            }
            _ => panic!("Unknown expectation for {name}"),
        };
        let stored = library.get(vec![key(Store::WorkflowViews, id)]).unwrap().remove(0);
        assert_eq!(stored, expected.map(|image| json!({"id": id, "projectId": request["projectId"], "image": image})), "{name}");
        let count: i64 = library.connection().unwrap().query_row("SELECT count(*) FROM workflow_views", [], |row| row.get(0)).unwrap();
        assert_eq!(count, i64::from(expected.is_some()), "{name}");
    }
}

#[test]
fn workflow_view_save_concurrent_connections_store_only_the_winning_bytes() {
    let fixture = workflow_view_save_fixture();
    let request = workflow_view_save_request(&fixture["image"]);
    let id = request["id"].as_str().unwrap();
    let directory = tempfile::tempdir().unwrap();
    let library = Library::open(directory.path().join("concurrent.sqlite3")).unwrap();
    seed_workflow_view_save(&library, &request, &fixture["cachedImage"], "");
    let barrier = Arc::new(Barrier::new(2));
    let submit = |mut attempt: Value, image: &Value| {
        let library = library.clone();
        let barrier = Arc::clone(&barrier);
        attempt["image"] = image.clone();
        std::thread::spawn(move || {
            barrier.wait();
            library.save_workflow_view(serde_json::from_value(attempt).unwrap()).unwrap()
        })
    };
    let first = submit(request.clone(), &fixture["image"]);
    let second = submit(request.clone(), &fixture["cachedImage"]);
    let first_won = first.join().unwrap();
    assert_ne!(first_won, second.join().unwrap());
    let stored = library.get(vec![key(Store::WorkflowViews, id)]).unwrap().remove(0).unwrap();
    assert_eq!(stored["image"], fixture[if first_won { "image" } else { "cachedImage" }]);
}
