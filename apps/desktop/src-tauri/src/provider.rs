use crate::credentials;
use crate::library::is_workflow_instance;
use crate::provider_catalog::{catalog, Dispatch, Effect, Leaf, ModelScope, Profile, ResultKind, ResultPolicy, WorkflowProtocol};
use crate::provider_schema::safe_shape;
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{State, WebviewWindow};
use tokio::sync::oneshot;

const MAX_GENERATION: u64 = 9_007_199_254_740_991;
fn request_timeout() -> Duration {
    Duration::from_millis(catalog().profiles.general.request_ms)
}
const UNAVAILABLE: &str = "unavailable";
const BAD_REPLY: &str = "response";

#[derive(Default)]
pub(crate) struct Provider {
    requests: Mutex<HashMap<(String, String), Pending>>,
}

struct Pending {
    sender: Option<oneshot::Sender<()>>,
    receiver: Option<oneshot::Receiver<()>>,
    created: Instant,
}

impl Provider {
    fn prepare(&self, window: &str, request_id: String) -> Result<(), String> {
        if request_id.len() != 36
            || !request_id
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b'-')
        {
            return Err(UNAVAILABLE.into());
        }
        let mut requests = self.requests.lock().map_err(|_| UNAVAILABLE)?;
        // A page can close between preparation and sending the request.
        requests.retain(|_, pending| {
            pending.receiver.is_none() || pending.created.elapsed() < request_timeout()
        });
        let key = (window.to_owned(), request_id);
        if requests.len() >= 16 || requests.contains_key(&key) {
            return Err(UNAVAILABLE.into());
        }
        let (sender, receiver) = oneshot::channel();
        requests.insert(
            key,
            Pending {
                sender: Some(sender),
                receiver: Some(receiver),
                created: Instant::now(),
            },
        );
        Ok(())
    }

    fn start(&self, key: &(String, String)) -> Result<oneshot::Receiver<()>, String> {
        self.requests
            .lock()
            .map_err(|_| UNAVAILABLE)?
            .get_mut(key)
            .and_then(|pending| pending.receiver.take())
            .ok_or_else(|| UNAVAILABLE.to_owned())
    }

    fn remove(&self, key: &(String, String)) {
        if let Ok(mut requests) = self.requests.lock() {
            requests.remove(key);
        }
    }

    fn cancel(&self, key: &(String, String)) {
        if let Ok(mut requests) = self.requests.lock() {
            if let Some(pending) = requests.get_mut(key) {
                if pending.receiver.is_some() {
                    requests.remove(key);
                } else {
                    // Dropping the sender wakes the active HTTP future's select.
                    pending.sender.take();
                }
            }
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Selection {
    block_count: u64,
    materials: Vec<Material>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Material {
    block_id: String,
    count: u64,
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Proposal {
    Message {
        message: String,
    },
    ReplaceMaterial {
        from_block_id: String,
        to_block_id: String,
    },
}

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum ProviderResponse {
    Proposal(Proposal),
    Completion(Value),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BlockIds {
    from_block_id: String,
    to_block_id: String,
}

fn endpoint(base_url: &str) -> Result<Url, String> {
    let base = base_url.trim();
    let (scheme, address) = base.split_once("://").ok_or("endpoint")?;
    if base.len() > 1600
        || !(scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http"))
        || address.is_empty()
        || base
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '\\' | '?' | '#'))
    {
        return Err("endpoint".into());
    }
    let mut url = Url::parse(base).map_err(|_| "endpoint")?;
    if !url.username().is_empty()
        || url.password().is_some()
        || !(url.scheme() == "https" || url.scheme() == "http" && loopback(&url))
    {
        return Err("endpoint".into());
    }
    let path = format!("{}/chat/completions", url.path().trim_end_matches('/'));
    url.set_path(&path);
    Ok(url)
}

fn loopback(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}

fn profile(endpoint: &Url) -> String {
    format!(
        "provider-{:x}",
        Sha256::digest(endpoint.as_str().as_bytes())
    )
}

fn valid_secret(secret: &str) -> bool {
    (1..=2048).contains(&secret.len()) && secret.bytes().all(|b| b.is_ascii_graphic())
}

async fn provider_secret(endpoint: &Url) -> Result<Option<String>, String> {
    credentials::get(profile(endpoint)).await.map_err(|_| "credentials".into())
}

#[tauri::command]
pub(crate) async fn provider_credential_status(base_url: String) -> Result<bool, String> {
    let endpoint = endpoint(&base_url)?;
    provider_secret(&endpoint).await.map(|secret| secret.is_some())
}

#[tauri::command]
pub(crate) async fn provider_credential_set(
    base_url: String,
    secret: String,
) -> Result<(), String> {
    let endpoint = endpoint(&base_url)?;
    if !valid_secret(&secret) || endpoint.as_str().contains(&secret) {
        return Err("credentials".into());
    }
    credentials::set(profile(&endpoint), secret)
        .await
        .map_err(|_| "credentials".into())
}

#[tauri::command]
pub(crate) async fn provider_credential_delete(base_url: String) -> Result<(), String> {
    let endpoint = endpoint(&base_url)?;
    credentials::delete(profile(&endpoint))
        .await
        .map_err(|_| "credentials".into())
}

#[tauri::command]
pub(crate) fn provider_prepare(
    provider: State<'_, Provider>,
    window: WebviewWindow,
    request_id: String,
) -> Result<(), String> {
    provider.prepare(window.label(), request_id)
}

#[tauri::command]
pub(crate) fn provider_cancel(
    provider: State<'_, Provider>,
    window: WebviewWindow,
    request_id: String,
) {
    provider.cancel(&(window.label().to_owned(), request_id));
}

#[tauri::command]
pub(crate) async fn provider_propose(
    provider: State<'_, Provider>,
    window: WebviewWindow,
    request_id: String,
    base_url: String,
    model: String,
    task: String,
    selection: Selection,
    messages: Option<Vec<Value>>,
    allow_building_view: Option<bool>,
    review_only: Option<bool>,
    allow_build_operations: Option<bool>,
    workflow: Option<WorkflowRequest>,
) -> Result<ProviderResponse, String> {
    let key = (window.label().to_owned(), request_id);
    let mut cancellation = provider.start(&key)?;
    let result = tokio::select! {
        biased;
        _ = &mut cancellation => Err(UNAVAILABLE.into()),
        proposal = propose(&base_url, &model, &task, selection, messages, allow_building_view.unwrap_or(false), review_only.unwrap_or(false), allow_build_operations.unwrap_or(false), workflow) => proposal,
    };
    provider.remove(&key);
    result
}

fn is_block_id(id: &str) -> bool {
    fn id_byte(byte: u8) -> bool {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'.' | b'-')
    }
    id.len() <= 160
        && id.split_once(':').is_some_and(|(namespace, path)| {
            !namespace.is_empty()
                && !path.is_empty()
                && namespace.bytes().all(id_byte)
                && path.bytes().all(|b| id_byte(b) || b == b'/')
        })
}

fn redact(text: &str, secret: Option<&str>) -> String {
    match secret {
        Some(secret) => text.replace(secret, "[已隐藏]"),
        None => text.to_owned(),
    }
}

fn valid_input(
    model: &str,
    task: &str,
    selection: &Selection,
    secret: Option<&str>,
    allow_empty: bool,
) -> bool {
    !model.is_empty()
        && model.encode_utf16().count() <= 200
        && !model.chars().any(char::is_control)
        && !task.is_empty()
        && task.encode_utf16().count() <= 4000
        && selection.block_count <= MAX_GENERATION
        && (allow_empty || selection.block_count > 0)
        && (selection.block_count == 0 || !selection.materials.is_empty())
        && selection.materials.len() <= 64
        && selection.materials.iter().all(|material| {
            is_block_id(&material.block_id)
                && (1..=selection.block_count).contains(&material.count)
        })
        && !secret.is_some_and(|secret| model.contains(secret))
}

fn safe_selection(mut selection: Selection, secret: Option<&str>) -> Selection {
    if let Some(secret) = secret {
        selection
            .materials
            .retain(|material| !material.block_id.contains(secret));
    }
    selection
}

fn body(
    model: &str,
    task: &str,
    selection: Selection,
    secret: Option<&str>,
) -> Result<Value, String> {
    if !valid_input(model, task, &selection, secret, false) {
        return Err("endpoint".into());
    }
    let prompt = json!({ "task": redact(task, secret), "selection": safe_selection(selection, secret) }).to_string();
    Ok(json!({
        "model": model,
        "stream": false,
        "messages": [
            { "role": "system", "content": catalog().prompts.material },
            { "role": "user", "content": prompt },
        ],
        "tools": catalog().tools(Profile::MaterialOnly, ModelScope { selection: true, ..Default::default() }),
    }))
}

fn contains_secret(value: &str, secret: Option<&str>) -> bool {
    secret.is_some_and(|secret| value.contains(secret))
}

fn call_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|id| {
        !id.is_empty()
            && id.len() <= 192
            && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    })
}

fn value_contains_secret(value: &Value, secret: &str) -> bool {
    match value {
        Value::String(text) => text.contains(secret),
        Value::Array(values) => values.iter().any(|value| value_contains_secret(value, secret)),
        Value::Object(fields) => fields.iter()
            .any(|(key, value)| key.contains(secret) || value_contains_secret(value, secret)),
        _ => false,
    }
}

fn redact_read(value: &mut Value, secret: &str) {
    match value {
        Value::String(text) => *text = text.replace(secret, "[已隐藏]"),
        Value::Array(values) => values.iter_mut().for_each(|value| redact_read(value, secret)),
        Value::Object(fields) => {
            fields.retain(|key, _| !key.contains(secret));
            fields.values_mut().for_each(|value| redact_read(value, secret));
        }
        _ => {}
    }
}

fn image_size(url: &str, mimes: &[&str], limit: usize) -> Option<usize> {
    let (header, data) = url.split_once(',')?;
    let mime = header.strip_prefix("data:")?.strip_suffix(";base64")?;
    if !mimes.contains(&mime) || data.len() > limit.div_ceil(3) * 4 { return None; }
    let bytes = STANDARD.decode(data).ok()?;
    let signature = match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        _ => false,
    };
    (signature && bytes.len() <= limit).then_some(bytes.len())
}

fn replay_picture(message: &Value, policy: &ResultPolicy, id: &str, secret: Option<&str>) -> Result<usize, String> {
    let items = message["content"].as_array().ok_or(BAD_REPLY)?;
    let [text, image] = items.as_slice() else { return Err(BAD_REPLY.into()); };
    let url = image["image_url"]["url"].as_str().ok_or(BAD_REPLY)?;
    if message["role"] != "user" || text["type"] != "text" || text["text"] != policy.caption(id)
        || image["type"] != "image_url" || contains_secret(url, secret) {
        return Err(BAD_REPLY.into());
    }
    let mimes: Vec<&str> = policy.mimes.iter().map(String::as_str).collect();
    image_size(url, &mimes, policy.model_limit()).ok_or_else(|| BAD_REPLY.into())
}

fn replay_image_count(policy: &ResultPolicy, args: &Value, data: &Value) -> Result<usize, String> {
    let count = match (data.get("imageFollows"), data.get("imagesFollow")) {
        (None, None) => return Ok(0),
        (Some(Value::Bool(true)), None) if policy.kind == ResultKind::Image => 1,
        (None, Some(count)) if policy.kind == ResultKind::Images =>
            count.as_u64().and_then(|n| usize::try_from(n).ok()).ok_or(BAD_REPLY)?,
        _ => return Err(BAD_REPLY.into()),
    };
    if count > policy.count || data.get("error").is_some() || !policy.matches(args, data)
        || data.get("image").is_some() || data.get("images").is_some() {
        return Err(BAD_REPLY.into());
    }
    Ok(count)
}

fn checked_arguments(raw: &str, limit: usize, secret: Option<&str>) -> Result<Value, String> {
    if raw.len() > limit || contains_secret(raw, secret) { return Err(BAD_REPLY.into()); }
    let args: Value = serde_json::from_str(raw).map_err(|_| BAD_REPLY)?;
    if !args.is_object() || !safe_shape(&args, 0) || secret.is_some_and(|secret| value_contains_secret(&args, secret)) {
        return Err(BAD_REPLY.into());
    }
    Ok(args)
}

fn invocation_input(raw: &str, secret: Option<&str>) -> Result<Value, String> {
    checked_arguments(raw, workflow_protocol().limits.argument_bytes, secret)
}

fn batch_ok(size: usize, parallel: bool) -> bool {
    size == 1 || parallel
}

fn model_body(
    model: &str,
    task: &str,
    selection: Selection,
    secret: Option<&str>,
    messages: &[Value],
    profile: Profile,
    scope: &mut ModelScope,
) -> Result<Value, String> {
    let general = &catalog().profiles.general;
    if !valid_input(model, task, &selection, secret, true)
        || messages.len() > 2 + 6 * general.request_reads + 2 * (general.transfers + general.corrections) {
        return Err("endpoint".into());
    }
    let Some((user, history)) = messages.split_first() else {
        return Err(BAD_REPLY.into());
    };
    if user["role"].as_str() != Some("user") {
        return Err(BAD_REPLY.into());
    }
    let (text, image) = match &user["content"] {
        Value::String(text) => (text.as_str(), None),
        Value::Array(items) => {
            let [text, image] = items.as_slice() else {
                return Err(BAD_REPLY.into());
            };
            if text["type"].as_str() != Some("text") || image["type"].as_str() != Some("image_url") {
                return Err(BAD_REPLY.into());
            }
            let url = image["image_url"]["url"].as_str().ok_or(BAD_REPLY)?;
            let mimes: Vec<&str> = general.attachment_mimes.iter().map(String::as_str).collect();
            if image_size(url, &mimes, general.attachment_bytes).is_none()
                || contains_secret(url, secret) {
                return Err(BAD_REPLY.into());
            }
            (text["text"].as_str().ok_or(BAD_REPLY)?, Some(url))
        }
        _ => return Err(BAD_REPLY.into()),
    };
    if text.len() > 50 * 1024 {
        return Err(BAD_REPLY.into());
    }
    let original: Value = serde_json::from_str(text).map_err(|_| BAD_REPLY)?;
    scope.selection = selection.block_count > 0;
    let mut prompt = json!({ "task": redact(task, secret), "selection": safe_selection(selection, secret) });
    if let Some(value) = original.get("requestId") {
        let id = call_id(value).filter(|id| id.len() <= 80 && !contains_secret(id, secret)).ok_or(BAD_REPLY)?;
        prompt["requestId"] = json!(id);
    }
    let max_reads = if prompt.get("requestId").is_some() { general.request_reads } else { general.reads };
    if let Some(marked) = original.get("markedPositions") {
        let positions = marked.as_array().ok_or(BAD_REPLY)?;
        if positions.len() > general.attachment_positions || positions.iter().any(|item| {
            item.as_object().is_none_or(|obj| obj.len() != 3 || ["x", "y", "z"].iter().any(|axis| {
                obj.get(*axis).and_then(Value::as_i64).is_none_or(|coordinate| coordinate.unsigned_abs() > MAX_GENERATION)
            }))
        }) {
            return Err(BAD_REPLY.into());
        }
        prompt["markedPositions"] = marked.clone();
    }
    let content = if let Some(url) = image {
        json!([{ "type": "text", "text": prompt.to_string() }, { "type": "image_url", "image_url": { "url": url } }])
    } else {
        Value::String(prompt.to_string())
    };
    let mut outgoing = vec![
        json!({ "role": "system", "content": catalog().prompts.studio }),
        json!({ "role": "user", "content": content }),
    ];
    let mut total = 0;
    let mut large_total = 0;
    let mut chunks = 0;
    let mut corrected = 0;
    let mut seen = HashSet::new();
    let mut turns = history.iter();
    while let Some(assistant) = turns.next() {
        let calls = assistant["tool_calls"].as_array().ok_or(BAD_REPLY)?;
        if assistant["role"] != "assistant" || calls.is_empty() || calls.len() > general.parallel {
            return Err(BAD_REPLY.into());
        }
        let mut clean_calls = Vec::new();
        let mut results = Vec::new();
        let mut picture = None;
        let mut image_sources = 0;
        for call in calls {
            let result = turns.next().ok_or(BAD_REPLY)?;
            let id = call_id(&call["id"]).ok_or(BAD_REPLY)?;
            let name = call["function"]["name"].as_str().ok_or(BAD_REPLY)?;
            let raw = call["function"]["arguments"].as_str().ok_or(BAD_REPLY)?;
            let content = result["content"].as_str().ok_or(BAD_REPLY)?;
            let input = invocation_input(raw, secret)?;
            let (offered, args) = catalog().invocation(profile, *scope, name, &input).ok_or(BAD_REPLY)?;
            let leaf = offered.leaf;
            if raw.len() > leaf.argument_bytes(profile) { return Err(BAD_REPLY.into()); }
            let (effect, parallel) = leaf.resolve(args);
            let (used, budget, per_call) = if leaf.model.large_result {
                (&mut large_total, general.large_read_total_bytes, general.large_read_bytes)
            } else {
                (&mut total, general.read_total_bytes, general.read_bytes)
            };
            if result["role"] != "tool" || call["type"] != "function" || result["tool_call_id"] != id
                || !seen.insert(id) || contains_secret(id, secret) || content.len() > per_call
                || !batch_ok(calls.len(), parallel) {
                return Err(BAD_REPLY.into());
            }
            let mut data: Value = serde_json::from_str(content).map_err(|_| BAD_REPLY)?;
            let repair = data["error"]["code"] == "missing_arguments" && offered.missing(&args);
            if repair {
                corrected += 1;
            } else if leaf.model.dispatch != Some(Dispatch::Execute) || !offered.valid(&args) {
                return Err(BAD_REPLY.into());
            } else if effect == Effect::Transfer {
                chunks += 1;
            }
            if chunks > general.transfers || corrected > general.corrections || seen.len() - chunks - corrected > max_reads {
                return Err(BAD_REPLY.into());
            }
            if let Some(change) = &leaf.model.selection_change {
                if data.is_object() && data.get("error").is_none() { scope.selection = args[&change.clear_field] != true; }
            }
            if leaf.result.has_images() { image_sources += 1; }
            if image_sources > general.image_sources { return Err(BAD_REPLY.into()); }
            let count = replay_image_count(&leaf.result, &args, &data)?;
            if count > 0 { picture = Some((&leaf.result, id, count)); }
            scope.used_view |= leaf.model.one_shot_view;
            if let Some(secret) = secret { redact_read(&mut data, secret); }
            let sanitized = data.to_string();
            *used += sanitized.len();
            if sanitized.len() > per_call || *used > budget { return Err(BAD_REPLY.into()); }
            clean_calls.push(json!({"id":id, "type":"function", "function":{"name":name, "arguments":raw}}));
            results.push(json!({"role":"tool", "tool_call_id":id, "content":sanitized}));
        }
        outgoing.push(json!({"role":"assistant", "content":null, "tool_calls":clean_calls}));
        outgoing.extend(results);
        if let Some((policy, id, count)) = picture {
            for _ in 0..count {
                let message = turns.next().ok_or(BAD_REPLY)?;
                replay_picture(message, policy, id, secret)?;
                outgoing.push(message.clone());
            }
        }
    }
    let tools = catalog().tools(profile, *scope);
    Ok(json!({ "model": model, "stream": false, "messages": outgoing, "tools": tools }))
}

fn checked_message(bytes: &[u8]) -> Result<serde_json::Map<String, Value>, String> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| BAD_REPLY)?;
    let choices = value["choices"].as_array().ok_or(BAD_REPLY)?;
    let [choice] = choices.as_slice() else { return Err(BAD_REPLY.into()); };
    if matches!(choice["finish_reason"].as_str(), Some("length" | "content_filter")) {
        return Err(BAD_REPLY.into());
    }
    choice["message"].as_object().cloned().ok_or_else(|| BAD_REPLY.into())
}

fn completion(
    bytes: &[u8], secret: Option<&str>, profile: Profile, scope: ModelScope, previous: HashSet<&str>,
) -> Result<Value, String> {
    let message = checked_message(bytes)?;
    let calls = match message.get("tool_calls") {
        None | Some(Value::Null) => &[][..],
        Some(Value::Array(calls)) => calls.as_slice(),
        _ => return Err(BAD_REPLY.into()),
    };
    if calls.is_empty() {
        let text = message.get("refusal").and_then(Value::as_str).filter(|text| !text.trim().is_empty())
            .or_else(|| message.get("content").and_then(Value::as_str)).ok_or(BAD_REPLY)?.trim();
        if text.is_empty() || text.encode_utf16().count() > 6000 { return Err(BAD_REPLY.into()); }
        return Ok(json!({ "choices": [{ "message": { "content": redact(text, secret) } }] }));
    }
    let mut clean = Vec::new();
    let mut seen = HashSet::new();
    let mut images = 0;
    let is_workflow = profile == Profile::Workflow;
    let max_parallel = if is_workflow { workflow_protocol().limits.parallel } else { catalog().profiles.general.parallel };
    if calls.len() > max_parallel { return Err(BAD_REPLY.into()); }
    for call in calls {
        let name = call["function"]["name"].as_str().ok_or(BAD_REPLY)?;
        let raw = call["function"]["arguments"].as_str().ok_or(BAD_REPLY)?;
        let input = invocation_input(raw, secret)?;
        let (offered, args) = catalog().invocation(profile, scope, name, &input).ok_or(BAD_REPLY)?;
        let leaf = offered.leaf;
        if raw.len() > leaf.argument_bytes(profile) { return Err(BAD_REPLY.into()); }
        let id = call_id(&call["id"]).filter(|id| !contains_secret(id, secret));
        let (_, parallel) = leaf.resolve(args);
        let repair = id.is_some() && offered.missing(args);
        if call["type"] != "function" || !batch_ok(calls.len(), parallel)
            || id.is_none() && (is_workflow || leaf.model.dispatch == Some(Dispatch::Execute) || !call["id"].is_null())
            || id.is_some_and(|id| previous.contains(id) || !seen.insert(id))
            || !(repair || offered.valid(args)) {
            return Err(BAD_REPLY.into());
        }
        images += usize::from(leaf.result.has_images());
        clean.push(json!({"id":id, "type":"function", "function":{"name":name, "arguments":input.to_string()}}));
    }
    if !is_workflow && images > catalog().profiles.general.image_sources { return Err(BAD_REPLY.into()); }
    Ok(json!({"choices":[{"message":{"tool_calls":clean}}]}))
}

fn parse_reply(bytes: &[u8], secret: Option<&str>) -> Result<Proposal, String> {
    let reply: Value = serde_json::from_slice(bytes).map_err(|_| BAD_REPLY)?;
    let choices = reply
        .get("choices")
        .and_then(Value::as_array)
        .ok_or(BAD_REPLY)?;
    let [choice] = choices.as_slice() else {
        return Err(BAD_REPLY.into());
    };
    if matches!(
        choice["finish_reason"].as_str(),
        Some("length" | "content_filter")
    ) {
        return Err(BAD_REPLY.into());
    }
    let message = choice["message"].as_object().ok_or(BAD_REPLY)?;
    let calls = match message.get("tool_calls") {
        None | Some(Value::Null) => &[][..],
        Some(Value::Array(calls)) => calls.as_slice(),
        _ => return Err(BAD_REPLY.into()),
    };
    if calls.is_empty() {
        let answer = message
            .get("refusal")
            .and_then(Value::as_str)
            .filter(|answer| !answer.trim().is_empty())
            .or_else(|| message.get("content").and_then(Value::as_str))
            .ok_or(BAD_REPLY)?
            .trim();
        if answer.is_empty() || answer.encode_utf16().count() > 6000 {
            return Err(BAD_REPLY.into());
        }
        return Ok(Proposal::Message {
            message: redact(answer, secret),
        });
    }
    let [call] = calls else {
        return Err(BAD_REPLY.into());
    };
    if call["type"].as_str() != Some("function") || call["function"]["name"].as_str() != Some(catalog().profiles.material_only.tool.as_str())
    {
        return Err(BAD_REPLY.into());
    }
    let args = call["function"]["arguments"]
        .as_str()
        .ok_or(BAD_REPLY)?;
    let material = catalog().offered(Profile::MaterialOnly, ModelScope { selection: true, ..Default::default() },
        &catalog().profiles.material_only.tool).ok_or(BAD_REPLY)?;
    let value = checked_arguments(args, material.leaf.argument_bytes(Profile::MaterialOnly), secret)?;
    if !material.valid(&value) { return Err(BAD_REPLY.into()); }
    let BlockIds {
        from_block_id,
        to_block_id,
    } = serde_json::from_value(value).map_err(|_| BAD_REPLY)?;
    Ok(Proposal::ReplaceMaterial {
        from_block_id,
        to_block_id,
    })
}

fn transport_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "timeout".into()
    } else {
        "network".into()
    }
}

async fn propose(
    base_url: &str,
    model: &str,
    task: &str,
    selection: Selection,
    messages: Option<Vec<Value>>,
    allow_building_view: bool,
    review_only: bool,
    allow_build_operations: bool,
    workflow: Option<WorkflowRequest>,
) -> Result<ProviderResponse, String> {
    let endpoint = endpoint(base_url)?;
    let secret = provider_secret(&endpoint).await?;
    if secret.is_none() && !loopback(&endpoint)
        || secret.as_deref().is_some_and(|key| !valid_secret(key))
    {
        return Err("credentials".into());
    }
    let model = model.trim();
    let task = task.trim();
    let secret = secret.as_deref();
    if let Some(workflow) = workflow {
        if messages.is_some() || review_only || allow_build_operations {
            return Err(BAD_REPLY.into());
        }
        return request_workflow_turn(endpoint, model, task, &selection, secret, &workflow, allow_building_view)
            .await.map(ProviderResponse::Completion);
    }
    if let Some(messages) = messages {
        let profile = if review_only { Profile::ReviewOnly } else { Profile::General };
        let previous_calls = transcript_ids(&messages);
        let mut scope = ModelScope {
            images: allow_building_view, build_operations: allow_build_operations && !review_only, ..Default::default()
        };
        let body = model_body(model, task, selection, secret, &messages, profile, &mut scope)?;
        let bytes = request_provider(endpoint, &body, secret).await?;
        let reply = completion(&bytes, secret, profile, scope, previous_calls)?;
        return Ok(ProviderResponse::Completion(reply));
    }
    let body = body(model, task, selection, secret)?;
    let bytes = request_provider(endpoint, &body, secret).await?;
    parse_reply(&bytes, secret).map(ProviderResponse::Proposal)
}

async fn request_provider(
    endpoint: Url,
    body: &Value,
    secret: Option<&str>,
) -> Result<Vec<u8>, String> {
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .resolve(
            "localhost",
            "127.0.0.1:0".parse().expect("valid loopback address"),
        )
        .no_proxy()
        .timeout(request_timeout())
        .build()
        .map_err(transport_error)?;
    let mut request = client
        .post(endpoint)
        .header(reqwest::header::ACCEPT, "application/json")
        .json(body);
    if let Some(secret) = secret {
        request = request.bearer_auth(secret);
    }
    let mut response = request.send().await.map_err(transport_error)?;
    let status = response.status();
    if !status.is_success() {
        return Err(match status.as_u16() {
            401 | 403 => "auth",
            404 => "missing",
            429 => "quota",
            400 | 422 => "rejected",
            _ => "network",
        }
        .into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport_error)? {
        if chunk.len() > catalog().profiles.general.reply_bytes.saturating_sub(bytes.len()) {
            return Err(BAD_REPLY.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WorkflowRequest {
    messages: Vec<Value>,
}

fn workflow_protocol() -> &'static WorkflowProtocol {
    &catalog().profiles.workflow
}

fn workflow_catalog(allow_images: bool) -> Vec<Value> {
    catalog().tools(Profile::Workflow, ModelScope { images: allow_images, ..Default::default() })
}

fn transcript_ids(messages: &[Value]) -> HashSet<&str> {
    messages.iter().filter(|message| message["role"] == "tool")
        .filter_map(|message| message["tool_call_id"].as_str()).collect()
}

struct WorkflowToolCall<'a> {
    id: &'a str,
    name: &'a str,
    input: Value,
    args: Value,
    leaf: &'static Leaf,
}

impl WorkflowToolCall<'_> {
    fn message(&self) -> Value {
        json!({
            "id": self.id, "type": "function",
            "function": { "name": self.name, "arguments": self.input.to_string() },
        })
    }
}

fn workflow_calls<'a>(
    calls: &'a [Value], scope: ModelScope, seen: &mut HashSet<&'a str>, secret: Option<&str>,
) -> Result<Vec<WorkflowToolCall<'a>>, String> {
    let limits = &workflow_protocol().limits;
    if calls.is_empty() || calls.len() > limits.parallel {
        return Err(BAD_REPLY.into());
    }
    calls.iter().map(|call| {
        let id = call_id(&call["id"]).ok_or(BAD_REPLY)?;
        let name = call["function"]["name"].as_str().ok_or(BAD_REPLY)?;
        let arguments = call["function"]["arguments"].as_str().ok_or(BAD_REPLY)?;
        let input = invocation_input(arguments, secret)?;
        let (offered, args) = catalog().invocation(Profile::Workflow, scope, name, &input).ok_or(BAD_REPLY)?;
        if arguments.len() > offered.leaf.argument_bytes(Profile::Workflow) { return Err(BAD_REPLY.into()); }
        let (_, parallel) = offered.leaf.resolve(args);
        if call["type"] != "function" || !batch_ok(calls.len(), parallel)
            || !seen.insert(id) || contains_secret(id, secret) || !offered.valid(&args) {
            return Err(BAD_REPLY.into());
        }
        Ok(WorkflowToolCall { id, name, args: args.clone(), input, leaf: offered.leaf })
    }).collect()
}

fn workflow_summary_matches(input: &Value) -> bool {
    let Some(run) = input["workflow"]["run"].as_object() else { return false; };
    let Some(node_id) = input["nodeId"].as_str() else { return false; };
    let current = run.get("currentInstance");
    if current.and_then(Value::as_str) != Some(node_id) {
        return false;
    }
    let Some(instances) = run.get("instances").and_then(Value::as_array) else { return false; };
    let mut members = HashSet::new();
    for instance in instances {
        let Some(id) = instance["id"].as_str() else { return false; };
        if !is_workflow_instance(id) || !members.insert(id) {
            return false;
        }
    }
    let belongs = |id: &str| members.contains(id);
    if !belongs(node_id) {
        return false;
    }
    // Studio supplies permissions for the provider caller and applies them at dispatch.
    run.get("availableCommands").is_none_or(|commands| {
        commands.as_array().is_some_and(|commands| commands.iter().all(|command| {
            command["nodeId"].as_str().is_some_and(belongs)
                && matches!(command["action"].as_str(), Some("execute" | "approve" | "configure" | "rerun" | "rollback"))
                && command.get("operation").is_none_or(|value| value.as_str().is_some_and(|operation| !operation.is_empty()))
        }))
    })
}

fn workflow_body(
    model: &str, task: &str, selection: &Selection, secret: Option<&str>,
    messages: &[Value], allow_images: bool,
) -> Result<Value, String> {
    if !valid_input(model, task, selection, secret, true) {
        return Err("endpoint".into());
    }
    let protocol = workflow_protocol();
    let limits = &protocol.limits;
    if messages.len() > 1 + limits.turns + limits.reads + limits.turns + limits.images
        || serde_json::to_vec(messages).map_err(|_| BAD_REPLY)?.len() > limits.total_bytes
    {
        return Err(BAD_REPLY.into());
    }
    let (user, history) = messages.split_first().ok_or(BAD_REPLY)?;
    let input = user["content"].as_str().ok_or(BAD_REPLY)?;
    if user["role"] != "user" || input.len() > limits.read_total_bytes {
        return Err(BAD_REPLY.into());
    }
    let input: Value = serde_json::from_str(input).map_err(|_| BAD_REPLY)?;
    if !input["context"].is_object() || !workflow_summary_matches(&input) {
        return Err(BAD_REPLY.into());
    }
    let mut initial = json!({
        "task": task, "nodeId": input["nodeId"], "context": input["context"], "workflow": input["workflow"],
    });
    if let Some(step) = input.get("step") { initial["step"] = step.clone(); }
    if let Some(guidance) = input.get("guidance") {
        if guidance["nodeId"] != input["nodeId"] || !guidance["additionalInstructions"].is_string() || !guidance["skills"].is_array() {
            return Err(BAD_REPLY.into());
        }
        initial["guidance"] = guidance.clone();
    }
    if let Some(secret) = secret {
        redact_read(&mut initial, secret);
    }
    let tools = workflow_catalog(allow_images);
    let mut outgoing = vec![
        json!({"role":"system", "content":catalog().prompts.workflow}),
        json!({"role":"user", "content":initial.to_string()}),
    ];
    let mut turns = history.iter().peekable();
    let mut seen = HashSet::new();
    let mut round = 0;
    let mut reads = 0;
    let mut read_bytes = 0;
    let mut image_count = 0;
    let mut image_bytes = 0;
    while let Some(assistant) = turns.next() {
        round += 1;
        if round > limits.turns || assistant["role"] != "assistant" || assistant.get("content") != Some(&Value::Null) {
            return Err(BAD_REPLY.into());
        }
        let offered = assistant["tool_calls"].as_array().ok_or(BAD_REPLY)?;
        let calls = workflow_calls(offered, ModelScope { images: allow_images, ..Default::default() }, &mut seen, secret)?;
        reads += calls.iter().filter(|call| call.leaf.resolve(&call.args).0 == Effect::Read).count();
        if reads > limits.reads {
            return Err(BAD_REPLY.into());
        }
        outgoing.push(json!({
            "role":"assistant", "content":null, "tool_calls":calls.iter().map(WorkflowToolCall::message).collect::<Vec<_>>(),
        }));
        let mut views = Vec::new();
        for call in &calls {
            let result = turns.next().ok_or(BAD_REPLY)?;
            let content = result["content"].as_str().ok_or(BAD_REPLY)?;
            if result["role"] != "tool" || result["tool_call_id"] != call.id || content.len() > limits.read_bytes {
                return Err(BAD_REPLY.into());
            }
            let mut data: Value = serde_json::from_str(content).map_err(|_| BAD_REPLY)?;
            let count = replay_image_count(&call.leaf.result, &call.args, &data)?;
            if count > 0 {
                if !allow_images { return Err(BAD_REPLY.into()); }
                views.push((call, count));
            }
            if let Some(secret) = secret {
                redact_read(&mut data, secret);
            }
            let sanitized = data.to_string();
            read_bytes += sanitized.len();
            if sanitized.len() > limits.read_bytes || read_bytes > limits.read_total_bytes {
                return Err(BAD_REPLY.into());
            }
            outgoing.push(json!({"role":"tool", "tool_call_id":call.id, "content":sanitized}));
        }
        for (call, count) in views {
            for _ in 0..count {
                let image_message = turns.next().ok_or(BAD_REPLY)?;
                image_count += 1;
                image_bytes += replay_picture(image_message, &call.leaf.result, call.id, secret)?;
                if image_count > limits.images || image_bytes > limits.image_total_bytes {
                    return Err(BAD_REPLY.into());
                }
                outgoing.push(image_message.clone());
            }
        }
    }
    if serde_json::to_vec(&outgoing).map_err(|_| BAD_REPLY)?.len() > limits.total_bytes {
        return Err(BAD_REPLY.into());
    }
    Ok(json!({"model":model, "stream":false, "messages":outgoing, "tools":tools}))
}

async fn request_workflow_turn(
    endpoint: Url, model: &str, task: &str, selection: &Selection, secret: Option<&str>,
    workflow: &WorkflowRequest, allow_images: bool,
) -> Result<Value, String> {
    let body = workflow_body(model, task, selection, secret, &workflow.messages, allow_images)?;
    let bytes = request_provider(endpoint, &body, secret).await?;
    completion(&bytes, secret, Profile::Workflow, ModelScope { images: allow_images, ..Default::default() }, transcript_ids(&workflow.messages))

}

#[cfg(test)]
mod tests {
    use super::{model_body as resolve_model_body, *};

    const TOOL: &str = "edit_preview";
    const VIEW_TOOL: &str = "scene_render";

    fn model_body(model: &str, task: &str, selection: Selection, secret: Option<&str>, messages: Vec<Value>, images: bool, build_operations: bool) -> Result<Value, String> {
        resolve_model_body(model, task, selection, secret, &messages, Profile::General,
            &mut ModelScope { images, build_operations, ..Default::default() })
    }

    fn safe_completion(bytes: &[u8], secret: Option<&str>, images: bool) -> Result<Value, String> {
        completion(bytes, secret, Profile::General, ModelScope { images, selection: true, ..Default::default() }, HashSet::new())
    }

    fn workflow_completion(bytes: &[u8], secret: Option<&str>, images: bool, seen: &HashSet<&str>) -> Result<Value, String> {
        completion(bytes, secret, Profile::Workflow, ModelScope { images, ..Default::default() }, seen.clone())
    }
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;

    fn selection() -> Selection {
        Selection {
            block_count: 2,
            materials: vec![Material {
                block_id: "minecraft:oak_stairs".into(),
                count: 2,
            }],
        }
    }

    fn shared_catalog_fixture() -> Value {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../tests/fixtures/provider-catalog.json");
        serde_json::from_reader(std::fs::File::open(path).unwrap()).unwrap()
    }

    fn fixture_profile(row: &Value) -> (Profile, ModelScope) {
        let profile = match row["profile"].as_str().unwrap() {
            "materialOnly" => Profile::MaterialOnly,
            "general" => Profile::General,
            "reviewOnly" => Profile::ReviewOnly,
            "workflow" => Profile::Workflow,
            other => panic!("unknown fixture profile {other}"),
        };
        (profile, ModelScope {
            images: row["allowImages"] == true,
            selection: row["selection"] == true,
            used_view: row["usedView"] == true,
            build_operations: row["allowBuildOperations"] == true,
        })
    }

    #[test]
    fn shared_provider_fixture_validates_native_projections_arguments_and_batches() {
        let fixture = shared_catalog_fixture();
        for row in fixture["projections"].as_array().unwrap() {
            let (profile, scope) = fixture_profile(row);
            let tools = catalog().tools(profile, scope);
            let names: Vec<_> = tools.iter().map(|tool| &tool["function"]["name"]).collect();
            if let Some(only) = row["only"].as_array() { assert_eq!(&names, &only.iter().collect::<Vec<_>>()); }
            for (key, visible) in [("includes", true), ("excludes", false)] {
                for id in row[key].as_array().into_iter().flatten().filter_map(Value::as_str) {
                    let leaf = catalog().leaf(id).unwrap();
                    assert_eq!(catalog().can_offer(leaf, profile, scope), visible, "{id} {row}");
                }
            }
        }
        for row in fixture["calls"].as_array().unwrap() {
            let (profile, scope) = fixture_profile(row);
            let name = row["name"].as_str().unwrap();
            let args = &row["args"];
            let leaf = catalog().leaf(row["leaf"].as_str().unwrap()).unwrap();
            let (effect, parallel) = leaf.resolve(if name == "domain_call" { &args["args"] } else { args });
            assert!(effect == serde_json::from_value(row["effect"].clone()).unwrap(), "{row}");
            assert_eq!(parallel, row["parallel"] == true, "{row}");
            if let Some(dispatch) = row.get("dispatch") {
                assert!(leaf.model.dispatch == Some(serde_json::from_value(dispatch.clone()).unwrap()), "{row}");
            }
            let call = workflow_test_call("fixture-call", name, args.clone());
            let response = json!({"choices":[{"message":{"tool_calls":[call]}}]}).to_string();
            let valid = if profile == Profile::MaterialOnly { parse_reply(response.as_bytes(), None).is_ok() }
                else { completion(response.as_bytes(), None, profile, scope, HashSet::new()).is_ok() };
            assert_eq!(valid, row["valid"] == true, "{row}");
            if let Some(confirmation) = row["confirm"].as_bool() {
                assert_eq!(leaf.model.confirm, confirmation, "{row}");

            }
        }
    }

    #[tokio::test]
    async fn shared_http_photo_transcript_replays_pixels_and_rejects_duplicate_call_id() {
        let fixture = shared_catalog_fixture();
        let photos: Vec<Value> = ["png", "jpeg", "webp"].into_iter().map(|format| {
            let data = fixture["pixelPayloads"][format].as_str().unwrap();
            json!({"role":"user","content":[{"type":"text","text":"Image for tool call photo-id"},
                {"type":"image_url","image_url":{"url":format!("data:image/{format};base64,{data}")}}]})
        }).collect();
        let read = domain_test_call("photo-id", "inbox", "images", json!({"requestId":"r1"}));
        let mut replay = vec![
            json!({"role":"user","content":"{}"}),
            json!({"role":"assistant","content":null,"tool_calls":[read.clone()]}),
            workflow_test_result("photo-id", json!({"requestId":"r1","imagesFollow":3})),
        ];
        replay.extend(photos.clone());
        let body = model_body("fixture", "Read the references", selection(), None, replay.clone(), true, false).unwrap();
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = endpoint(&format!("http://{}/v1", server.local_addr().unwrap())).unwrap();
        let fixture_call = read.clone();
        let server = std::thread::spawn(move || {
            let (socket, _) = server.accept().unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = BufReader::new(socket);
            let mut line = String::new();
            request.read_line(&mut line).unwrap();
            assert_eq!(line.trim(), "POST /v1/chat/completions HTTP/1.1");
            let mut length = 0;
            loop {
                line.clear();
                request.read_line(&mut line).unwrap();
                if line.trim().is_empty() { break; }
                let (name, value) = line.split_once(':').unwrap();
                if name.eq_ignore_ascii_case("content-length") { length = value.trim().parse().unwrap(); }
            }
            let mut payload = vec![0; length];
            request.read_exact(&mut payload).unwrap();
            let payload: Value = serde_json::from_slice(&payload).unwrap();
            assert_eq!(payload["messages"][2]["tool_calls"], json!([fixture_call]));
            assert_eq!(payload["messages"][3]["tool_call_id"], "photo-id");
            assert_eq!(&payload["messages"].as_array().unwrap()[4..], &photos);
            let reply = json!({"choices":[{"message":{"tool_calls":[fixture_call]}}]}).to_string();
            write!(request.get_mut(), "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len()).unwrap();
        });
        let reply = request_provider(url, &body, None).await.unwrap();
        assert!(completion(&reply, None, Profile::General, ModelScope { images: true, selection: true, ..Default::default() }, transcript_ids(&replay)).is_err());
        server.join().unwrap();

        replay[4]["content"][0]["text"] = json!("Image for tool call other-id");
        assert!(model_body("fixture", "Read the references", selection(), None, replay, true, false).is_err());
    }

    #[test]
    fn credentials_are_bound_to_normalized_provider_endpoints() {
        let primary = endpoint("https://MODEL.example:443/v1/").unwrap();
        assert_eq!(
            primary.as_str(),
            "https://model.example/v1/chat/completions"
        );
        assert_eq!(
            profile(&primary),
            profile(&endpoint("https://model.example/v1").unwrap())
        );
        assert_ne!(
            profile(&primary),
            profile(&endpoint("https://model.example/other/v1").unwrap())
        );
        assert_ne!(
            profile(&primary),
            profile(&endpoint("https://other.example/v1").unwrap())
        );
        assert!(loopback(&endpoint("http://[::1]:6020/v1").unwrap()));
        assert!(loopback(&endpoint("http://localhost:6020/v1").unwrap()));
        for invalid in [
            "http://model.example/v1",
            "https://secret@model.example/v1",
            "https://model.example/v1?secret=value",
        ] {
            assert!(endpoint(invalid).is_err());
        }
    }

    #[test]
    fn cancellation_is_bound_to_window_and_works_before_and_after_start() {
        let provider = Provider::default();
        let request_id = "00000000-0000-0000-0000-000000000000".to_owned();
        let key = ("original".to_owned(), request_id.clone());
        provider.prepare(&key.0, request_id.clone()).unwrap();
        provider.cancel(&("another".to_owned(), request_id.clone()));
        let mut receiver = provider.start(&key).unwrap();
        assert!(matches!(
            receiver.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        provider.cancel(&key);
        assert!(matches!(
            receiver.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        assert!(provider.prepare(&key.0, request_id.clone()).is_err());
        provider.remove(&key);
        provider.prepare(&key.0, request_id).unwrap();
        provider.cancel(&key);
        assert!(provider.start(&key).is_err());
    }

    #[test]
    fn native_build_catalog_shares_the_browser_schema_and_honors_view_consent() {
        let first = json!({"role": "user", "content": "{}"});
        let tools = |allow| model_body("local", "Inspect", selection(), None, vec![first.clone()], allow, true).unwrap()["tools"].clone();
        let contains = |list: &Value, name: &str| list.as_array().unwrap().iter().any(|tool| tool["function"]["name"] == name);
        assert!(contains(&tools(false), "scene_read_blocks"));
        assert!(contains(&tools(false), "scene_parts"));
        assert!(contains(&tools(false), "domain_call"));
        assert!(!contains(&tools(false), VIEW_TOOL));
        assert!(contains(&tools(true), VIEW_TOOL));
        let input = json!({"domain":"construction","action":"preview_operations","args":{}});
        assert!(catalog().invocation(Profile::General, ModelScope::default(), "domain_call", &input).is_none());
        assert!(catalog().invocation(Profile::General, ModelScope { build_operations: true, ..Default::default() }, "domain_call", &input).is_some());
    }

    #[test]
    fn general_provider_batches_only_independent_reads_and_preserves_tool_ids() {
        let call = |name: &str, id: &str| json!({"id": id, "type": "function", "function": {"name": name, "arguments": "{}"}});
        let state = call("scene_state", "s");
        let context = call("scene_context", "c");
        let completion = |calls: Vec<Value>| safe_completion(json!({"choices":[{"message":{"tool_calls":calls}}]}).to_string().as_bytes(), None, false);
        assert!(completion(vec![state.clone(), context.clone()]).is_ok());
        assert!(completion(vec![state.clone(), state.clone()]).is_err());
        assert!(completion(vec![state.clone(), domain_test_call("upload", "project", "upload_chunk", json!({"opId":"upload","uploadId":"upload","index":0,"total":1,"data":"x"}))]).is_err());
        assert!(completion(vec![domain_test_call("set", "construction", "set_selection", json!({"opId":"set","guards":{"projectId":"p","revision":0,"contextRevision":0},"clear":true})), context.clone()]).is_err());
        assert!(completion((0..7).map(|i| call("scene_state", &i.to_string())).collect()).is_err());
        let mut replay = vec![json!({"role":"user","content":"{}"}),
            json!({"role":"assistant","tool_calls":[state,context]}),
            json!({"role":"tool","tool_call_id":"s","content":"{}"}),
            json!({"role":"tool","tool_call_id":"c","content":"{}"})];
        let body = model_body("local", "Inspect", selection(), None, replay.clone(), false, false).unwrap();
        assert_eq!(body["messages"][2]["tool_calls"], replay[1]["tool_calls"]);
        assert_eq!(body["messages"][3]["tool_call_id"], "s");
        assert_eq!(body["messages"][4]["tool_call_id"], "c");
        replay.swap(2, 3);
        assert!(model_body("local", "Inspect", selection(), None, replay, false, false).is_err());
    }

    #[test]
    fn native_tool_turns_keep_credentials_in_the_host() {
        let secret = r#"abc"123"#;
        let image = "data:image/png;base64,iVBORw0KGgo=";
        let marked = json!({ "requestId": "saved-request-1", "markedPositions": [{ "x": 1, "y": 2, "z": 3 }] });
        let messages = vec![
            json!({ "role": "user", "content": [
                { "type": "text", "text": marked.to_string() },
                { "type": "image_url", "image_url": { "url": image } },
            ] }),
            json!({ "role": "assistant", "tool_calls": [{ "type": "function", "id": "read-call", "function": {
                "name": "scene_state", "arguments": "{}",
            } }] }),
            json!({ "role": "tool", "tool_call_id": "read-call", "content": json!({ "projectTitle": secret }).to_string() }),
        ];
        let body = model_body("test-model", &format!("open a window {secret}"), selection(), Some(secret), messages, false, false).unwrap();
        let prompt: Value = serde_json::from_str(body["messages"][1]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(prompt["task"], "open a window [已隐藏]");
        assert_eq!(prompt["requestId"], marked["requestId"]);
        assert_eq!(prompt["markedPositions"], marked["markedPositions"]);
        assert_eq!(body["messages"][1]["content"][1]["image_url"]["url"], image);
        let read: Value = serde_json::from_str(body["messages"][3]["content"].as_str().unwrap()).unwrap();
        assert_eq!(read["projectTitle"], "[已隐藏]");
        assert!(body["tools"].as_array().unwrap().iter().all(|tool| {
            !tool["function"]["name"].as_str().unwrap().contains("apply")
        }));

        let result = |name: &str, args: Value| {
            json!({ "choices": [{ "message": { "tool_calls": [{ "type": "function", "id": "next", "function": {
                "name": name, "arguments": args.to_string(),
            } }] } }] }).to_string()
        };
        let guard = json!({"projectId":"p","revision":0,"contextRevision":0,"selectionRevision":0});
        let build = result("edit_preview", json!({"opId":"p","guards":guard,"edit":{"kind":"cells",
            "edits":[{"position":{"x":1,"y":2,"z":3},"state":null}]}}));
        assert!(safe_completion(build.as_bytes(), Some(secret), false).is_ok());
        let untrusted = result("edit_preview", json!({"opId":"p","guards":guard,"edit":{"kind":"cells","edits":[secret]}}));
        assert!(safe_completion(untrusted.as_bytes(), Some(secret), false).is_err());
        let apply = result("edit_commit", json!({"opId":"next","previewId":"candidate"}));
        assert!(safe_completion(apply.as_bytes(), Some(secret), false).is_err());
    }

    #[test]
    fn native_building_view_requires_consent_and_is_a_single_multimodal_followup() {
        let view = json!({ "id": "view-call", "type": "function", "function": {
            "name": VIEW_TOOL, "arguments": r#"{"source":"direction","direction":"front"}"#,
        } });
        let answer = json!({ "choices": [{ "message": { "tool_calls": [view.clone()] } }] }).to_string();
        assert!(safe_completion(answer.as_bytes(), None, false).is_err());
        assert!(safe_completion(answer.as_bytes(), None, true).is_ok());
        let first = json!({ "role": "user", "content": "{}" });
        let start = model_body("test-model", "inspect", selection(), None, vec![first.clone()], true, false).unwrap();
        assert!(start["tools"].as_array().unwrap().iter().any(|tool| tool["function"]["name"] == VIEW_TOOL));
        let url = "data:image/jpeg;base64,/9j/2Q==";
        let thread = vec![
            first,
            json!({ "role": "assistant", "tool_calls": [view] }),
            json!({ "role": "tool", "tool_call_id": "view-call", "content": r#"{"view":"front","imageFollows":true}"# }),
            json!({ "role": "user", "content": [{ "type": "text", "text": "Image for tool call view-call" },
                { "type": "image_url", "image_url": { "url": url } }] }),
        ];
        assert!(model_body("test-model", "inspect", selection(), None, thread.clone(), false, false).is_err());
        let followup = model_body("test-model", "inspect", selection(), None, thread.clone(), true, false).unwrap();
        assert!(followup["tools"].as_array().unwrap().iter().all(|tool| tool["function"]["name"] != VIEW_TOOL));
        assert_eq!(followup["messages"][4]["content"][1]["image_url"]["url"], url);
        let mut invalid = thread;
        invalid[3]["content"][1]["image_url"]["url"] = json!("https://unrelated.test/screenshot.jpg");
        assert!(model_body("test-model", "inspect", selection(), None, invalid, true, false).is_err());
    }

    #[test]
    fn native_program_transcript_uses_the_same_transfer_limits_as_the_web_model() {
        let first = json!({"role": "user", "content": "{}"});
        let mut history = vec![first];
        let mut push = |id: &str, domain: &str, action: &str, args: Value, result: Value| {
            history.push(json!({"role":"assistant","tool_calls":[domain_test_call(id, domain, action, args)]}));
            history.push(json!({"role":"tool", "tool_call_id":id, "content":result.to_string()}));
        };
        let code = "/".repeat(160_000);
        let chunk = "A".repeat(600_000);
        push("retry", "program", "preview", json!({"label":"test", "code":code}),
            json!({"error":{"code":"missing_arguments", "missing":["$.args.guards"]}}));
        push("chunk", "project", "upload_chunk", json!({"opId":"chunk","uploadId":"large","index":0,"total":1,"data":chunk}), json!({"received":1}));
        push("recipe", "program", "recipe", json!({}), json!({"recipe":{"code":code}}));
        let body = model_body("test-model", "inspect", selection(), None, history.clone(), false, true).unwrap();
        assert_eq!(body["messages"][4]["tool_calls"][0]["function"]["arguments"], history[3]["tool_calls"][0]["function"]["arguments"]);
        let recipe: Value = serde_json::from_str(body["messages"][7]["content"].as_str().unwrap()).unwrap();
        assert_eq!(recipe["recipe"]["code"].as_str().unwrap().len(), 160_000);
        history[2]["content"] = json!("{}");
        assert!(model_body("test-model", "inspect", selection(), None, history, false, true).is_err());
    }

    #[test]
    fn native_request_lookup_allows_paging_two_references_and_checking_their_blocks() {
        let mut messages = vec![json!({"role":"user","content":r#"{"requestId":"r1"}"#})];
        for n in 0..8 {
            let id = format!("r{n}");
            messages.push(json!({"role":"assistant", "tool_calls":[{"id":id,"type":"function",
                "function":{"name":"domain_call", "arguments":r#"{"domain":"inbox","action":"marks","args":{"requestId":"r1","format":"cells"}}"#}}]}));
            messages.push(json!({"role":"tool","tool_call_id":id,"content":r#"{"items":[],"nextOffset":null}"#}));
        }
        assert!(model_body("local", "lookup", selection(), None, messages.clone(), false, false).is_ok());
        messages[0]["content"] = json!("{}");
        assert!(model_body("local", "lookup", selection(), None, messages, false, false).is_err());
    }

    #[tokio::test]
    async fn native_http_sends_only_scoped_payload_and_extracts_tool_call() {
        let secret = "dummy-provider-key";
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = endpoint(&format!("http://{}/v1", server.local_addr().unwrap())).unwrap();
        let server = std::thread::spawn(move || {
            let (socket, _) = server.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = BufReader::new(socket);
            let mut request_line = String::new();
            request.read_line(&mut request_line).unwrap();
            assert_eq!(request_line.trim(), "POST /v1/chat/completions HTTP/1.1");
            let mut length = 0;
            let mut authorized = false;
            loop {
                let mut header = String::new();
                request.read_line(&mut header).unwrap();
                if header.trim().is_empty() {
                    break;
                }
                let (name, value) = header.trim().split_once(':').unwrap();
                if name.eq_ignore_ascii_case("content-length") {
                    length = value.trim().parse().unwrap();
                }
                if name.eq_ignore_ascii_case("authorization") {
                    authorized = value.trim() == format!("Bearer {secret}");
                }
            }
            assert!(authorized);
            let mut payload = vec![0; length];
            request.read_exact(&mut payload).unwrap();
            assert!(!String::from_utf8_lossy(&payload).contains(secret));
            let payload: Value = serde_json::from_slice(&payload).unwrap();
            let prompt: Value =
                serde_json::from_str(payload["messages"][1]["content"].as_str().unwrap()).unwrap();
            assert_eq!(prompt["task"], "换楼梯 [已隐藏]");
            assert_eq!(
                prompt["selection"],
                serde_json::to_value(selection()).unwrap()
            );
            assert_eq!(payload["tools"][0]["function"]["name"], TOOL);
            let response = json!({ "choices": [{ "message": { "tool_calls": [{
                "type": "function", "function": {
                    "name": TOOL, "arguments": r#"{"fromBlockId":"minecraft:oak_stairs","toBlockId":"minecraft:stone_brick_stairs"}"#,
                },
            }] } }] }).to_string();
            write!(request.get_mut(), "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", response.len(), response).unwrap();
        });
        let body = body(
            "test-model",
            &format!("换楼梯 {secret}"),
            selection(),
            Some(secret),
        )
        .unwrap();
        let reply = request_provider(url, &body, Some(secret)).await.unwrap();
        let proposal = parse_reply(&reply, Some(secret)).unwrap();
        server.join().unwrap();
        assert_eq!(
            serde_json::to_value(proposal).unwrap(),
            json!({
                "kind": "replace-material", "fromBlockId": "minecraft:oak_stairs", "toBlockId": "minecraft:stone_brick_stairs",
            })
        );
    }

    fn workflow_initial(node: &str) -> Value {
        json!({"role":"user", "content":json!({
            "task":"brick workshop", "nodeId":node,
            "context":{"projectId":"workshop","revision":3,"contextRevision":0},
            "workflow":{"run":{"runId":"run","runVersion":12,"currentInstance":node,"instances":[{"id":node}]}},
        }).to_string()})
    }

    fn workflow_test_call(id: &str, name: &str, args: Value) -> Value {
        json!({"id":id, "type":"function", "function":{"name":name, "arguments":args.to_string()}})
    }

    #[test]
    fn workflow_sends_only_the_current_nodes_guidance_and_preserves_catalog() {
        let fixture: Value = serde_json::from_str(include_str!("../../../../packages/core/test/fixtures/workflow-guidance.json")).unwrap();
        let guidance = &fixture["guidance"];
        let node = guidance["nodeId"].as_str().unwrap();
        let mut input: Value = serde_json::from_str(workflow_initial(node)["content"].as_str().unwrap()).unwrap();
        input["guidance"] = guidance.clone();
        let message = |input: &Value| vec![json!({"role":"user","content":input.to_string()})];
        let body = workflow_body("fixture", "build", &selection(), None, &message(&input), true).unwrap();
        let sent: Value = serde_json::from_str(body["messages"][1]["content"].as_str().unwrap()).unwrap();
        assert_eq!(&sent["guidance"], guidance);
        assert_eq!(body["tools"], json!(workflow_catalog(true)));
        input["guidance"]["nodeId"] = json!("build.other");
        assert!(workflow_body("fixture", "build", &selection(), None, &message(&input), true).is_err());
    }

    fn domain_test_call(id: &str, domain: &str, action: &str, args: Value) -> Value {
        workflow_test_call(id, "domain_call", json!({"domain":domain,"action":action,"args":args}))
    }

    fn workflow_test_result(id: &str, data: Value) -> Value {
        json!({"role":"tool", "tool_call_id":id, "content":data.to_string()})
    }

    fn workflow_test_view(id: &str) -> Value {
        json!({"role":"user", "content":[
            {"type":"text","text":format!("Candidate PNG for tool call {id}")},
            {"type":"image_url","image_url":{"url":concat!(
                "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8",
                "/x8AAwMCAO+aN/oAAAAASUVORK5CYII=")}},
        ]})
    }

    #[test]
    fn workflow_native_prompt_preserves_provider_permissions_for_the_current_instance() {
        let mut input: Value = serde_json::from_str(workflow_initial("ref.photo")["content"].as_str().unwrap()).unwrap();
        let prepare = json!([{"nodeId": "ref.photo", "action": "configure", "operation": "reference"}]);
        input["workflow"]["run"]["availableCommands"] = prepare.clone();
        let replay = |value: &Value| vec![json!({"role":"user", "content":value.to_string()})];
        let body = workflow_body("fixture", "prepare", &selection(), None, &replay(&input), true).unwrap();
        let sent: Value = serde_json::from_str(body["messages"][1]["content"].as_str().unwrap()).unwrap();
        assert_eq!(sent["nodeId"], "ref.photo");
        assert_eq!(sent["workflow"]["run"]["currentInstance"], "ref.photo");
        assert_eq!(sent["workflow"]["run"]["availableCommands"], prepare);

        let mut automatic = input.clone();
        let run = &mut automatic["workflow"]["run"];
        let approval = json!([{"nodeId":"review.g2", "action":"approve", "operation":"G2"}]);
        run["humanApproval"] = json!(false);
        run["currentInstance"] = json!("review.g2");
        run["instances"] = json!([{"id":"review.g2", "typeId":"review"}]);
        run["availableCommands"] = approval.clone();
        run["nodeContract"] = json!({"nodeId":"review.g2", "action":"execute", "required":[],
            "approve":{"required":["operation=G2"],"requiresHuman":false,"exampleInput":{"operation":"G2"}}});
        automatic["nodeId"] = json!("review.g2");
        automatic["context"]["authorCommands"] = json!([]);
        let body = workflow_body("fixture", "inspect", &selection(), None, &replay(&automatic), false).unwrap();
        let sent: Value = serde_json::from_str(body["messages"][1]["content"].as_str().unwrap()).unwrap();
        assert_eq!(sent["workflow"]["run"], automatic["workflow"]["run"]);
        assert_eq!(sent["context"]["authorCommands"], json!([]));
        assert!(body["tools"].as_array().unwrap().iter().any(|tool| tool["function"]["name"] == "domain_call"));
        let request = json!({"domain":"workflow","action":"view","args":{"runId":"run","candidateId":"p","viewId":"v"}});
        assert!(catalog().invocation(Profile::Workflow, ModelScope::default(), "domain_call", &request).is_none());

        automatic["workflow"]["run"]["availableCommands"][0]["nodeId"] = json!("ref.photo");
        assert!(workflow_body("fixture", "inspect", &selection(), None, &replay(&automatic), false).is_err());
        automatic["workflow"]["run"]["availableCommands"][0]["nodeId"] = json!("review.g2");
        automatic["workflow"]["run"]["availableCommands"][0]["action"] = json!("waive");
        assert!(workflow_body("fixture", "inspect", &selection(), None, &replay(&automatic), false).is_err());

        input["nodeId"] = json!("plan.brief");
        assert!(workflow_body("fixture", "prepare", &selection(), None, &replay(&input), true).is_err());
        input["workflow"]["run"]["currentInstance"] = Value::Null;
        assert!(workflow_body("fixture", "prepare", &selection(), None, &replay(&input), true).is_err());
        input["nodeId"] = json!("ref.photo");
        let run = input["workflow"]["run"].as_object_mut().unwrap();
        run.remove("currentInstance");
        run.insert("currentNode".into(), json!("ref.photo"));
        assert!(workflow_body("fixture", "prepare", &selection(), None, &replay(&input), true).is_err());
    }

    #[test]
    fn workflow_native_summary_checks_semantic_ids_and_instance_membership() {
        let current = "build.shell-v2_1";
        let long = "a".repeat(64);
        let input = json!({"nodeId": current, "workflow": {"run": {
            "currentInstance": current,
            "instances": [{"id": current}, {"id": long}, {"id": "ref.photo"}],
            "availableCommands": [{"nodeId": long, "action": "approve", "operation": "repair"},
                {"nodeId": "ref.photo", "action": "configure"}],
        }}});
        assert!(workflow_summary_matches(&input));
        let mut summary = input.clone();
        summary["workflow"]["run"].as_object_mut().unwrap().remove("instances");
        assert!(!workflow_summary_matches(&summary));

        for instances in [json!([]), Value::Null, json!([current]), json!([{"id": current}, {"id": current}]),
            json!([{"id": long}, {"id": "ref.photo"}]), json!([{"id": current}, {"id": long}])]
        {
            let mut invalid = input.clone();
            invalid["workflow"]["run"]["instances"] = instances;
            assert!(!workflow_summary_matches(&invalid));
        }
        for id in ["", "N1", "N4", "R0", "Build.shell", "1shell", "é", "shell/roof", "shell\n", &"a".repeat(65)] {
            let mut invalid = input.clone();
            invalid["workflow"]["run"]["instances"][0]["id"] = json!(id);
            invalid["workflow"]["run"]["currentInstance"] = json!(id);
            invalid["nodeId"] = json!(id);
            assert!(!workflow_summary_matches(&invalid), "{id:?}");
        }
        for command in [json!({"nodeId": "build.walls", "action": "execute"}),
            json!({"nodeId": current, "action": "unsupported"}), json!({"nodeId": current, "action": "configure", "operation": ""})]
        {
            let mut invalid = input.clone();
            invalid["workflow"]["run"]["availableCommands"][0] = command;
            assert!(!workflow_summary_matches(&invalid));
        }
    }

    #[test]
    fn workflow_native_replay_enforces_node_budgets_and_call_matching() {
        let get = domain_test_call("read-a", "workflow", "get", json!({}));
        let other = workflow_test_call("read-b", "scene_state", json!({}));
        let write = domain_test_call("write", "workflow", "step", json!({"guards":{"projectId":"project","revision":0,"contextRevision":0},"runId":"run","expectedRunVersion":0,"opId":"write","nodeId":"build.shell","action":"execute"}));
        let attach = domain_test_call("attach", "workflow", "attach_reference", json!({"guards":{"projectId":"project","revision":0,"contextRevision":0},
            "runId":"run","expectedRunVersion":0,"opId":"attach","image":{"base64":"image","facing":"front"}}));
        let response = |calls: Vec<Value>| json!({"choices":[{"message":{"tool_calls":calls}}]}).to_string();
        assert!(workflow_completion(response(vec![get.clone(), other]).as_bytes(), None, true, &HashSet::new()).is_ok());
        assert!(workflow_completion(response(vec![get.clone(), get.clone()]).as_bytes(), None, true, &HashSet::new()).is_err());
        assert!(workflow_completion(response(vec![write, get.clone()]).as_bytes(), None, true, &HashSet::new()).is_err());
        assert!(workflow_completion(response(vec![attach.clone(), get]).as_bytes(), None, true, &HashSet::new()).is_err());
        assert!(workflow_completion(response(vec![attach]).as_bytes(), None, true, &HashSet::new()).is_ok());

        let prior = HashSet::from(["read-a"]);
        let repeated = domain_test_call("read-a", "workflow", "get", json!({}));
        assert!(workflow_completion(response(vec![repeated]).as_bytes(), None, true, &prior).is_err());

        let mut replay = vec![workflow_initial("review.shell")];
        let limits = &workflow_protocol().limits;
        for index in 0..limits.reads {
            let id = format!("read-{index}");
            replay.push(json!({"role":"assistant","content":null,"tool_calls":[
                domain_test_call(&id, "workflow", "get",json!({})),
            ]}));
            replay.push(workflow_test_result(&id, json!({"status":"waiting_for_user"})));
        }
        assert!(workflow_body("fixture", "inspect", &selection(), None, &replay, true).is_ok());
        let mut wrong_id = replay.clone();
        wrong_id[2]["tool_call_id"] = json!("read-1");
        assert!(workflow_body("fixture", "inspect", &selection(), None, &wrong_id, true).is_err());
        replay.push(json!({"role":"assistant","content":null,"tool_calls":[
            domain_test_call("one-more", "workflow", "get",json!({})),
        ]}));
        replay.push(workflow_test_result("one-more", json!({})));
        assert!(workflow_body("fixture", "inspect", &selection(), None, &replay, true).is_err());

        let mut images = vec![workflow_initial("review.shell")];
        for index in 0..limits.images {
            let id = format!("view-{index}");
            images.extend([
                json!({"role":"assistant","content":null,"tool_calls":[
                    domain_test_call(&id, "workflow", "view", json!({"runId":"run","candidateId":"candidate","viewId":id})),
                ]}),
                workflow_test_result(&id, json!({"viewId":id,"candidateId":"candidate","imageFollows":true})),
                workflow_test_view(&id),
            ]);
        }
        assert!(workflow_body("fixture", "inspect", &selection(), None, &images, true).is_ok());
        assert!(workflow_body("fixture", "inspect", &selection(), None, &images, false).is_err());
        let mut wrong_view = images.clone();
        wrong_view[3] = workflow_test_view("other-call");
        assert!(workflow_body("fixture", "inspect", &selection(), None, &wrong_view, true).is_err());
        images.extend([
            json!({"role":"assistant","content":null,"tool_calls":[
                domain_test_call("extra", "workflow", "view", json!({"runId":"run","candidateId":"candidate","viewId":"extra"})),
            ]}),
            workflow_test_result("extra", json!({"viewId":"extra","candidateId":"candidate","imageFollows":true})),
            workflow_test_view("extra"),
        ]);
        assert!(workflow_body("fixture", "inspect", &selection(), None, &images, true).is_err());
    }

    #[test]
    fn workflow_native_replay_binds_replication_pngs_to_the_requested_packet() {
        let request = json!({"runId":"run","stage":"Check-2","kind":"pair","refId":"photo","packetId":"packet"});
        let mut result = request.clone();
        result["imageFollows"] = json!(true);
        let mut replay = vec![
            workflow_initial("review.shell"),
            json!({"role":"assistant","content":null,"tool_calls":[domain_test_call("pair", "workflow", "view", request)]}),
            workflow_test_result("pair", result.clone()),
            workflow_test_view("pair"),
        ];
        assert!(workflow_body("fixture", "inspect", &selection(), None, &replay, true).is_ok());
        result["packetId"] = json!("other");
        replay[2] = workflow_test_result("pair", result);
        assert!(workflow_body("fixture", "inspect", &selection(), None, &replay, true).is_err());
    }

    #[tokio::test]
    async fn workflow_native_http_replays_parallel_reads_and_two_pngs_in_one_node() {
        let secret = "unused-workflow-fixture-secret";
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = endpoint(&format!("http://{}/v1", server.local_addr().unwrap())).unwrap();
        let server = std::thread::spawn(move || {
            for (round, count) in [3, 3, 2, 2, 0].into_iter().enumerate() {
                let (socket, _) = server.accept().unwrap();
                socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut request = BufReader::new(socket);
                let mut line = String::new();
                request.read_line(&mut line).unwrap();
                assert_eq!(line.trim(), "POST /v1/chat/completions HTTP/1.1");
                let mut length = 0;
                let mut authorized = false;
                loop {
                    line.clear();
                    request.read_line(&mut line).unwrap();
                    if line.trim().is_empty() { break; }
                    let (name, value) = line.split_once(':').unwrap();
                    if name.eq_ignore_ascii_case("content-length") { length = value.trim().parse().unwrap(); }
                    if name.eq_ignore_ascii_case("authorization") { authorized = value.trim() == format!("Bearer {secret}"); }
                }
                assert!(authorized);
                let mut payload = vec![0; length];
                request.read_exact(&mut payload).unwrap();
                assert!(!String::from_utf8_lossy(&payload).contains(secret));
                let payload: Value = serde_json::from_slice(&payload).unwrap();
                let messages = payload["messages"].as_array().unwrap();
                assert_eq!(messages[0]["role"], "system");
                assert_eq!(messages.iter().filter(|message| message["role"] == "tool").count(), [0, 3, 6, 8, 10][round]);
                assert_eq!(messages.iter().filter(|message| message["content"].is_array()).count(), if round == 4 { 2 } else { 0 });
                if round == 4 {
                    assert_eq!(messages[messages.len() - 3]["tool_call_id"], "turn-3-1");
                    assert_eq!(messages[messages.len() - 2]["content"][0]["text"], "Candidate PNG for tool call turn-3-0");
                    assert_eq!(messages[messages.len() - 1]["content"][0]["text"], "Candidate PNG for tool call turn-3-1");
                }
                assert!(payload["tools"].as_array().unwrap().iter().any(|tool| tool["function"]["name"] == "domain_call"));
                let message = if count == 0 {
                    json!({"content":"finished inspection"})
                } else {
                    let calls: Vec<_> = (0..count).map(|index| {
                        let id = format!("turn-{round}-{index}");
                        if round == 3 {
                            domain_test_call(&id, "workflow", "view", json!({"runId":"run","candidateId":"candidate","viewId":id}))
                        } else {
                            if index == 0 { domain_test_call(&id, "workflow", "get", json!({})) }
                            else { workflow_test_call(&id, ["scene_state", "scene_context"][index - 1], json!({})) }
                        }
                    }).collect();
                    json!({"tool_calls":calls})
                };
                let response = json!({"choices":[{"message":message}]}).to_string();
                write!(request.get_mut(), "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", response.len(), response).unwrap();
            }
        });
        let mut replay = WorkflowRequest { messages: vec![workflow_initial("review.shell")] };
        for _ in 0..4 {
            let answer = request_workflow_turn(url.clone(), "fixture", secret, &selection(), Some(secret), &replay, true).await.unwrap();
            let calls = answer["choices"][0]["message"]["tool_calls"].as_array().unwrap();
            replay.messages.push(json!({"role":"assistant","content":null,"tool_calls":calls}));
            let mut evidence = Vec::new();
            for call in calls {
                let id = call["id"].as_str().unwrap();
                let args: Value = serde_json::from_str(call["function"]["arguments"].as_str().unwrap()).unwrap();
                let result = if args["domain"] == "workflow" && args["action"] == "view" {
                    evidence.push(workflow_test_view(id));
                    json!({"candidateId":"candidate","viewId":id,"imageFollows":true})
                } else {
                    json!({"status":"waiting_for_user"})
                };
                replay.messages.push(workflow_test_result(id, result));
            }
            replay.messages.extend(evidence);
        }
        let answer = request_workflow_turn(url, "fixture", secret, &selection(), Some(secret), &replay, true).await.unwrap();
        assert_eq!(answer["choices"][0]["message"]["content"], "finished inspection");
        server.join().unwrap();
    }
}
