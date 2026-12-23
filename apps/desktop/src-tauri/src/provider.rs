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
use std::sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Manager, State, WebviewWindow};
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
    cancelled: Arc<AtomicBool>,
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
                cancelled: Arc::new(AtomicBool::new(false)),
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

    fn event_cancellation(&self, key: &(String, String)) -> Result<Arc<AtomicBool>, String> {
        self.requests.lock().map_err(|_| UNAVAILABLE)?.get(key).map(|pending| Arc::clone(&pending.cancelled))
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
                pending.cancelled.store(true, Ordering::Release);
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
    provider.cancel(&(window.label().to_owned(), request_id.clone()));
    if window.label() == "main" {
        if let Ok(document) = crate::library::agent_document(window.app_handle()) {
            tauri::async_runtime::spawn_blocking(move || { let _ = document.provider_retire(&request_id); });
        }
    }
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
) -> Result<Value, String> {
    let document = if window.label() == "main" { Some(crate::library::agent_document(window.app_handle())?) } else { None };
    let context = if let Some(document) = document {
        super::blocking(move || document.provider_context()).await?
    } else { None };
    let expires = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|_| UNAVAILABLE)?
        .checked_add(request_timeout()).and_then(|time| i64::try_from(time.as_millis()).ok()).ok_or(UNAVAILABLE)?;
    let key = (window.label().to_owned(), request_id);
    let cancelled = provider.event_cancellation(&key)?;
    let mut cancellation = provider.start(&key)?;
    let result = tokio::select! {
        biased;
        _ = &mut cancellation => Err(UNAVAILABLE.into()),
        proposal = propose(&base_url, &model, &task, selection, messages, allow_building_view.unwrap_or(false), review_only.unwrap_or(false), allow_build_operations.unwrap_or(false), workflow) => proposal,
    };
    let reply = match result {
        Ok(response) => serde_json::to_value(response).map_err(|_| BAD_REPLY.into()),
        Err(error) => Err(error),
    };
    let reply = async {
        let mut reply = reply?;
        if let Some(context) = context {
            let wire = reply.clone();
            let request = key.1.clone();
            let delivery = super::blocking(move || context.delivery(&request, &wire, expires, &cancelled));
            let events = tokio::select! { biased;
                _ = &mut cancellation => return Err(UNAVAILABLE.into()),
                events = delivery => events?,
            };
            reply["desktopAgentEvents"] = events;
        }
        Ok(reply)
    }.await;
    provider.remove(&key);
    reply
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

