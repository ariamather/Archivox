//! Canonical v3 control bytes and structural validation. Authorization, scoped record
//! reads, and derivation of durable effects belong to the record store and planner.

use crate::library::MAX_GENERATION;
use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

const MAX_JSON_DEPTH: usize = 128;
const MAX_CONTROL_BYTES: usize = 64 * 1024;
const MAX_SIDE_SLOTS: usize = 16;
const MAX_RESULT_BYTES: u64 = 16 * 1024;
const MAX_RECORD_BYTES: u64 = 4 * 1024 * 1024;
const SIDE_ROOT_HEADER_BYTES: u64 = 48;
const TOKEN_FIELDS: &[&str] = &[
    "generation", "baseId", "headEditId", "revision", "cursor", "latestEditId",
    "blockRevision", "root",
];
const HEAD_FIELDS: &[&str] = &[
    "formatVersion", "id", "summary", "latestVersion", "lineage", "baseRoot",
    "checkpoint", "refsDigest", "refs",
];
const COMMIT_FIELDS: &[&str] = &[
    "formatVersion", "projectId", "opId", "digest", "expected", "seal", "next",
    "guard", "origin", "sideChecks", "sideRefs", "mutation",
];
const DELTA_FIELDS: &[&str] = &[
    "formatVersion", "projectId", "opId", "expected", "mutation", "sideChecks",
    "sideRefs", "result",
];
const RECEIPT_FIELDS: &[&str] = &[
    "id", "projectId", "opId", "digest", "before", "after", "replayGuard",
];

/// A structurally checked request with a verified logical digest.
#[derive(Debug)]
pub(in crate::library) struct Commit(Value);

impl Commit {
    pub(in crate::library) fn as_value(&self) -> &Value {
        &self.0
    }
}

fn invalid(field: &str) -> String {
    format!("Invalid v3 project {field}")
}

fn check_depth(depth: usize) -> Result<(), String> {
    if depth > MAX_JSON_DEPTH {
        return Err("v6 JSON nesting exceeds 128 levels".into());
    }
    Ok(())
}

/// Format binary64 with the decimal placement and exponent spelling of JSON.stringify.
fn json_number(number: &Number) -> Result<String, String> {
    if let Some(integer) = number.as_i64() {
        if integer.unsigned_abs() <= MAX_GENERATION {
            return Ok(integer.to_string());
        }
    }
    let value = number.as_f64().filter(|value| value.is_finite())
        .ok_or_else(|| "Invalid v6 JSON number".to_owned())?;
    if value == 0.0 {
        return Ok("0".into());
    }

    // serde_json supplies the shortest round-trippable significand. Adjust its layout
    // to ECMAScript's fixed-point window and explicit positive exponent sign.
    let shortest = Number::from_f64(value.abs()).expect("finite number").to_string();
    let (mantissa, exponent) = match shortest.split_once('e') {
        Some((mantissa, exponent)) => (mantissa, exponent.parse::<i32>().expect("decimal exponent")),
        None => (shortest.as_str(), 0),
    };
    let point = mantissa.find('.').unwrap_or(mantissa.len()) as i32;
    let digits = mantissa.replace('.', "");
    let leading_zeros = digits.len() - digits.trim_start_matches('0').len();
    let point = point + exponent - leading_zeros as i32;
    let digits = digits.trim_matches('0');
    let mut output = String::new();
    if value.is_sign_negative() {
        output.push('-');
    }
    match point {
        1..=21 => {
            let point = point as usize;
            if point >= digits.len() {
                output.push_str(digits);
                output.extend(std::iter::repeat_n('0', point - digits.len()));
            } else {
                output.push_str(&digits[..point]);
                output.push('.');
                output.push_str(&digits[point..]);
            }
        }
        -5..=0 => {
            output.push_str("0.");
            output.extend(std::iter::repeat_n('0', (-point) as usize));
            output.push_str(digits);
        }
        _ => {
            output.push_str(&digits[..1]);
            if digits.len() > 1 {
                output.push('.');
                output.push_str(&digits[1..]);
            }
            output.push_str(&format!("e{:+}", point - 1));
        }
    }
    Ok(output)
}

fn write_string(output: &mut Vec<u8>, value: &str) -> Result<(), String> {
    serde_json::to_writer(output, value).map_err(|error| error.to_string())
}

fn write_json(value: &Value, output: &mut Vec<u8>, depth: usize) -> Result<(), String> {
    match value {
        Value::Null => output.extend_from_slice(b"null"),
        Value::Bool(true) => output.extend_from_slice(b"true"),
        Value::Bool(false) => output.extend_from_slice(b"false"),
        Value::Number(number) => output.extend_from_slice(json_number(number)?.as_bytes()),
        Value::String(string) => write_string(output, string)?,
        Value::Array(items) => {
            check_depth(depth)?;
            output.push(b'[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    output.push(b',');
                }
                write_json(item, output, depth + 1)?;
            }
            output.push(b']');
        }
        Value::Object(fields) => {
            check_depth(depth)?;
            let mut entries: Vec<_> = fields.iter().collect();
            entries.sort_unstable_by(|(left, _), (right, _)| left.as_bytes().cmp(right.as_bytes()));
            output.push(b'{');
            for (index, (key, child)) in entries.into_iter().enumerate() {
                if index > 0 {
                    output.push(b',');
                }
                write_string(output, key)?;
                output.push(b':');
                write_json(child, output, depth + 1)?;
            }
            output.push(b'}');
        }
    }
    Ok(())
}

/// The v6 JSON encoding. Callers bound raw byte lengths by record role.
pub(in crate::library) fn canonical_json(value: &Value) -> Result<Vec<u8>, String> {
    let mut output = Vec::new();
    write_json(value, &mut output, 1)?;
    Ok(output)
}

/// Parse bounded-depth JSON and compare it to the v6 encoding. Parse numeric lexemes
/// directly as binary64 and enforce the v6 depth limit independently of serde_json.
pub(in crate::library) fn parse_canonical_json(bytes: &[u8]) -> Result<Value, String> {
    let mut parser = JsonParser { remaining: bytes };
    let value = parser.value(1)?;
    if !parser.remaining.is_empty() || canonical_json(&value)?.as_slice() != bytes {
        return Err("Noncanonical v6 JSON".into());
    }
    Ok(value)
}

struct JsonParser<'a> {
    remaining: &'a [u8],
}

impl JsonParser<'_> {
    fn take(&mut self, prefix: &[u8]) -> bool {
        if let Some(rest) = self.remaining.strip_prefix(prefix) {
            self.remaining = rest;
            return true;
        }
        false
    }

    fn expect(&mut self, prefix: &[u8]) -> Result<(), String> {
        if self.take(prefix) {
            return Ok(());
        }
        Err("Invalid v6 JSON syntax".into())
    }

    fn string(&mut self) -> Result<String, String> {
        if self.remaining.first() != Some(&b'"') {
            return Err("Invalid v6 JSON string".into());
        }
        let mut offset = 1;
        while let Some(byte) = self.remaining.get(offset) {
            match *byte {
                b'\\' => offset += 2,
                b'"' => {
                    let (token, rest) = self.remaining.split_at(offset + 1);
                    self.remaining = rest;
                    return serde_json::from_slice(token).map_err(|_| "Invalid v6 JSON string".into());
                }
                _ => offset += 1,
            }
        }
        Err("Unterminated v6 JSON string".into())
    }

    fn number(&mut self) -> Result<Value, String> {
        let end = self.remaining.iter().take_while(|byte| {
            matches!(**byte, b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E')
        }).count();
        let (token, rest) = self.remaining.split_at(end);
        self.remaining = rest;
        let token = std::str::from_utf8(token).expect("ASCII number token");
        if let Ok(integer) = token.parse::<i64>() {
            if integer.unsigned_abs() <= MAX_GENERATION {
                return Ok(Value::from(integer));
            }
        }
        let number = token.parse::<f64>().ok().and_then(Number::from_f64)
            .ok_or_else(|| "Invalid v6 JSON number".to_owned())?;
        Ok(Value::Number(number))
    }

    fn array(&mut self, depth: usize) -> Result<Value, String> {
        check_depth(depth)?;
        self.expect(b"[")?;
        let mut items = Vec::new();
        if !self.take(b"]") {
            loop {
                items.push(self.value(depth + 1)?);
                if self.take(b"]") {
                    break;
                }
                self.expect(b",")?;
            }
        }
        Ok(Value::Array(items))
    }

    fn object(&mut self, depth: usize) -> Result<Value, String> {
        check_depth(depth)?;
        self.expect(b"{")?;
        let mut fields = Map::new();
        if !self.take(b"}") {
            loop {
                let key = self.string()?;
                self.expect(b":")?;
                if fields.insert(key, self.value(depth + 1)?).is_some() {
                    return Err("Duplicate v6 JSON key".into());
                }
                if self.take(b"}") {
                    break;
                }
                self.expect(b",")?;
            }
        }
        Ok(Value::Object(fields))
    }

    fn value(&mut self, depth: usize) -> Result<Value, String> {
        match self.remaining.first().copied() {
            Some(b'{') => self.object(depth),
            Some(b'[') => self.array(depth),
            Some(b'"') => self.string().map(Value::String),
            Some(b't') if self.take(b"true") => Ok(Value::Bool(true)),
            Some(b'f') if self.take(b"false") => Ok(Value::Bool(false)),
            Some(b'n') if self.take(b"null") => Ok(Value::Null),
            Some(b'-' | b'0'..=b'9') => self.number(),
            _ => Err("Invalid v6 JSON syntax".into()),
        }
    }
}

fn fields(value: &Value, required: &[&str], optional: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        required.iter().all(|key| object.contains_key(*key))
            && object.len() == required.len() + optional.iter()
                .filter(|key| object.contains_key(**key)).count()
    })
}

fn uint(value: &Value) -> Option<u64> {
    if let Some(integer) = value.as_u64() {
        return (integer <= MAX_GENERATION).then_some(integer);
    }
    value.as_f64().filter(|number| {
        !number.is_sign_negative() && number.fract() == 0.0 && *number <= MAX_GENERATION as f64
    }).map(|number| number as u64)
}

fn positive(value: &Value) -> bool {
    uint(value).is_some_and(|number| number > 0)
}

fn identity(value: &Value, max_bytes: usize) -> bool {
    value.as_str().is_some_and(|id| {
        !id.is_empty() && id.len() <= max_bytes
            && !id.chars().any(|ch| matches!(ch, '\0'..='\u{1f}' | '\u{7f}'..='\u{9f}'))
    })
}

// ECMAScript trim includes BOM and excludes NEL. History IDs use this test and
// UTF-16 lengths; the other control IDs use the byte bounds in identity.
fn js_whitespace(ch: char) -> bool {
    matches!(ch, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn history_id(value: &Value) -> bool {
    let Some(id) = value.as_str() else { return false };
    let units = id.encode_utf16().count();
    if units > 529 || id.contains('\0') || id.trim_matches(js_whitespace).is_empty() {
        return false;
    }
    if units <= 512 {
        return true;
    }
    let Some((prefix, suffix)) = id.rsplit_once(':') else { return false };
    prefix.encode_utf16().count() <= 512 && !prefix.trim_matches(js_whitespace).is_empty()
        && !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit())
        && (suffix == "0" || !suffix.starts_with('0'))
        && suffix.parse::<u64>().is_ok_and(|counter| counter <= MAX_GENERATION)
}

fn hash(value: &Value) -> bool {
    value.as_str().is_some_and(|hash| {
        hash.len() == 64 && hash.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    })
}

// Each call supplies the exact allowed role type. All of these roles have the
// ordinary v6 raw record limit, with the additional result limit where applicable.
fn reference(value: &Value, kind: u64, max_bytes: u64) -> bool {
    fields(value, &["type", "hash", "rawBytes"], &[])
        && uint(&value["type"]) == Some(kind) && hash(&value["hash"])
        && uint(&value["rawBytes"]).is_some_and(|len| (1..=max_bytes).contains(&len))
}

fn nullable_ref(value: &Value, kind: u64) -> bool {
    value.is_null() || reference(value, kind, MAX_RECORD_BYTES)
}

fn same_ref(left: &Value, right: &Value) -> bool {
    if left.is_null() || right.is_null() {
        return left.is_null() && right.is_null();
    }
    uint(&left["type"]) == uint(&right["type"]) && left["hash"] == right["hash"]
        && uint(&left["rawBytes"]) == uint(&right["rawBytes"])
}

fn expected_values(value: &Value) -> bool {
    let (Some(cursor), Some(revision), Some(block_revision)) = (
        uint(&value["cursor"]), uint(&value["revision"]), uint(&value["blockRevision"]),
    ) else { return false };
    let head = &value["headEditId"];
    let latest = &value["latestEditId"];
    positive(&value["generation"]) && history_id(&value["baseId"]) && hash(&value["root"])
        && revision >= cursor && block_revision <= revision
        && (head.is_null() || history_id(head)) && (latest.is_null() || history_id(latest))
        && (cursor == 0) == head.is_null() && (cursor == 0 || !latest.is_null())
        && (head == latest || revision - cursor >= 2)
}

fn is_expected(value: &Value) -> bool {
    fields(value, TOKEN_FIELDS, &[]) && expected_values(value)
}

pub(in crate::library) fn validate_expected(value: &Value) -> Result<(), String> {
    is_expected(value).then_some(()).ok_or_else(|| invalid("expected head"))
}

fn same_token(left: &Value, right: &Value, ignore_generation: bool) -> bool {
    if left.is_null() || right.is_null() {
        return left.is_null() && right.is_null();
    }
    (ignore_generation || uint(&left["generation"]) == uint(&right["generation"]))
        && ["revision", "cursor", "blockRevision"].into_iter()
            .all(|key| uint(&left[key]) == uint(&right[key]))
        && ["baseId", "headEditId", "latestEditId", "root"].into_iter()
            .all(|key| left[key] == right[key])
}

fn valid_summary(value: &Value) -> bool {
    let size = &value["size"];
    fields(value, &["title", "size", "updated"],
        &["expandable", "sourceFormat", "origin", "archived", "workflowMode"])
        && value["title"].as_str().is_some_and(|title| {
            !title.is_empty() && title.encode_utf16().count() <= 1024
        })
        && uint(&value["updated"]).is_some()
        && fields(size, &["width", "height", "length"], &[])
        && ["width", "height", "length"].into_iter().all(|axis| positive(&size[axis]))
        && value.get("expandable").is_none_or(Value::is_boolean)
        && value.get("archived").is_none_or(Value::is_boolean)
        && value.get("sourceFormat").is_none_or(|format| {
            matches!(format.as_str(), Some("schem" | "litematic" | "nbt" | "schematic"))
        })
        && value.get("workflowMode").is_none_or(|mode| {
            matches!(mode.as_str(), Some("free" | "strict_replication"))
        })
        && value.get("origin").is_none_or(|origin| {
            fields(origin, &["projectId", "revision"], &[])
                && identity(&origin["projectId"], 512) && uint(&origin["revision"]).is_some()
        })
}

fn valid_head_refs(refs: &Value) -> bool {
    fields(refs, &["current", "base", "tip", "cursorNode", "parts", "workflow",
        "baseMetadata", "attachments"], &[])
        && reference(&refs["current"], 2, MAX_RECORD_BYTES)
        && reference(&refs["base"], 2, MAX_RECORD_BYTES)
        && reference(&refs["baseMetadata"], 10, MAX_RECORD_BYTES)
        && ["tip", "cursorNode", "parts", "workflow", "attachments"].into_iter()
            .all(|key| nullable_ref(&refs[key], 10))
}

fn domain_digest(domain: &[u8], bytes: &[u8]) -> String {
    let mut digest = Sha256::new();
    digest.update(domain);
    digest.update(bytes);
    format!("{:x}", digest.finalize())
}

/// Hash ASCII VSHEADREF3 followed by canonical {checkpoint,refs}.
pub(in crate::library) fn project_refs_digest(checkpoint: &Value, refs: &Value) -> Result<String, String> {
    if !nullable_ref(checkpoint, 7) || !valid_head_refs(refs) {
        return Err(invalid("head references"));
    }
    let projection = serde_json::json!({ "checkpoint": checkpoint, "refs": refs });
    Ok(domain_digest(b"VSHEADREF3", &canonical_json(&projection)?))
}

fn valid_path_counters(head: &Value) -> bool {
    let (Some(latest), Some(cursor), Some(revision)) = (
        uint(&head["latestVersion"]), uint(&head["cursor"]), uint(&head["revision"]),
    ) else { return false };
    let tip = &head["refs"]["tip"];
    let selected = &head["refs"]["cursorNode"];
    let at_tip = cursor == latest;
    latest >= cursor && latest <= revision && (at_tip || latest < revision)
        && (latest == 0) == head["latestEditId"].is_null()
        && at_tip == (head["latestEditId"] == head["headEditId"])
        && (latest == 0) == tip.is_null() && (cursor == 0) == selected.is_null()
        && at_tip == (tip.get("hash") == selected.get("hash"))
        && (!at_tip || same_ref(tip, selected))
        && (cursor != 0 || head["root"] == head["baseRoot"])
}

/// Check the complete live head shape, counters, linkage and reference digest.
pub(in crate::library) fn validate_head(value: &Value) -> Result<(), String> {
    if !fields(value, TOKEN_FIELDS, HEAD_FIELDS)
        || HEAD_FIELDS.iter().any(|key| value.get(*key).is_none())
        || uint(&value["formatVersion"]) != Some(3) || !identity(&value["id"], 512)
        || !expected_values(value) || !valid_summary(&value["summary"])
        || !identity(&value["lineage"], 512) || !hash(&value["baseRoot"]) || !hash(&value["refsDigest"])
    {
        return Err(invalid("head"));
    }
    let refs = &value["refs"];
    let digest = project_refs_digest(&value["checkpoint"], refs)?;
    if value["root"] != refs["current"]["hash"] || value["baseRoot"] != refs["base"]["hash"]
        || value["root"] == value["baseRoot"] && !same_ref(&refs["current"], &refs["base"])
        || !valid_path_counters(value) || value["refsDigest"].as_str() != Some(digest.as_str())
    {
        return Err(invalid("head binding"));
    }
    Ok(())
}

fn pick(value: &Value, keys: &[&str]) -> Map<String, Value> {
    keys.iter().filter_map(|key| value.get(*key).map(|field| ((*key).to_owned(), field.clone())))
        .collect()
}

pub(in crate::library) fn head_token(head: &Value) -> Result<Value, String> {
    validate_head(head)?;
    Ok(Value::Object(pick(head, TOKEN_FIELDS)))
}

fn validate_guard(value: &Value) -> Result<(), String> {
    if value.is_null() || fields(value, &["runId", "runVersion"], &["archived"])
        && identity(&value["runId"], 512) && positive(&value["runVersion"])
        && value.get("archived").is_none_or(Value::is_boolean)
    {
        return Ok(());
    }
    Err(invalid("workflow guard"))
}

fn valid_creation(value: &Value) -> bool {
    fields(value, &["opId", "requestDigest"], &[]) && hash(&value["requestDigest"])
        && value["opId"].as_str().is_some_and(|id| {
            !id.is_empty() && id.len() <= 128
                && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
        })
}

pub(in crate::library) fn validate_stage(value: &Value) -> Result<(), String> {
    if !fields(value, &["stageId", "projectId", "opId", "expiresAt"], &[])
        || !["stageId", "projectId", "opId"].into_iter().all(|key| identity(&value[key], 512))
        || !positive(&value["expiresAt"])
    {
        return Err(invalid("stage"));
    }
    Ok(())
}

pub(in crate::library) fn validate_seal(value: &Value) -> Result<(), String> {
    let valid_total = uint(&value["count"]).zip(uint(&value["bytes"])).is_some_and(|(count, bytes)| {
        count > 0 && bytes >= count && u128::from(bytes) <= u128::from(count) * u128::from(MAX_RECORD_BYTES)
    });
    if !fields(value, &["stageId", "root", "delta", "count", "bytes"], &[])
        || !identity(&value["stageId"], 512) || !hash(&value["root"]) || !hash(&value["delta"])
        || !valid_total
    {
        return Err(invalid("seal"));
    }
    Ok(())
}

fn validate_mutation(value: &Value) -> Result<&str, String> {
    let kind = value["kind"].as_str().ok_or_else(|| invalid("mutation"))?;
    let valid = match kind {
        "create" => fields(value, &["kind", "snapshot"], &[])
            && reference(&value["snapshot"], 10, MAX_RECORD_BYTES),
        "replace" => fields(value, &["kind", "snapshot", "branchId"], &[])
            && reference(&value["snapshot"], 10, MAX_RECORD_BYTES)
            && identity(&value["branchId"], 512),
        "append" => fields(value, &["kind", "step", "path", "intent"], &["branchId"])
            && reference(&value["step"], 6, MAX_RECORD_BYTES)
            && reference(&value["path"], 10, MAX_RECORD_BYTES)
            && reference(&value["intent"], 10, MAX_RECORD_BYTES)
            && value.get("branchId").is_none_or(|id| identity(id, 512)),
        "move" => fields(value, &["kind", "cursor", "path", "blocksChanged", "updated"], &[])
            && uint(&value["cursor"]).is_some() && nullable_ref(&value["path"], 10)
            && (uint(&value["cursor"]) == Some(0)) == value["path"].is_null()
            && value["blocksChanged"].is_boolean() && uint(&value["updated"]).is_some(),
        "update" => fields(value, &["kind", "intent"], &[])
            && reference(&value["intent"], 10, MAX_RECORD_BYTES),
        "copy" => fields(value, &["kind", "id", "at", "updated"], &[])
            && identity(&value["id"], 512) && matches!(value["at"].as_str(), Some("current" | "latest"))
            && uint(&value["updated"]).is_some(),
        "delete" => fields(value, &["kind", "tombstone"], &[])
            && reference(&value["tombstone"], 10, MAX_RECORD_BYTES),
        "none" => fields(value, &["kind"], &[]),
        _ => false,
    };
    valid.then_some(kind).ok_or_else(|| invalid("mutation"))
}

fn valid_side_check(check: &Value, store: &str, id: &str, project_id: &str) -> bool {
    if store == "workflowRuns" {
        return fields(check, &["store", "id", "runVersion"], &[]) && id == project_id
            && (check["runVersion"].is_null() || positive(&check["runVersion"]));
    }
    if !fields(check, &["store", "id", "generation"], &[])
        || !check["generation"].is_null() || !identity(&check["id"], 8192)
    {
        return false;
    }
    let (parts, limit) = match store {
        "workflowArchives" => return identity(&check["id"], 512),
        "workflowReceipts" => (2, 512),
        "agentReceipts" => (3, 768),
        _ => return false,
    };
    parse_canonical_json(id.as_bytes()).is_ok_and(|key| {
        key.as_array().is_some_and(|key| {
            key.len() == parts && key[0].as_str() == Some(project_id)
                && key[1..].iter().all(|part| identity(part, limit))
        })
    })
}

fn validate_sides(checks: &Value, refs: &Value, project_id: &str, kind: &str, guard: &Value) -> Result<(), String> {
    let (Some(checks), Some(refs)) = (checks.as_array(), refs.as_array()) else {
        return Err(invalid("side slots"));
    };
    if checks.len() != refs.len() || checks.len() > MAX_SIDE_SLOTS {
        return Err(invalid("side slots"));
    }
    if !checks.is_empty() && matches!(kind, "create" | "replace" | "delete") {
        return Err(invalid("side write target"));
    }
    let mut keys = HashSet::new();
    let mut hashes = HashSet::new();
    let mut has_run = false;
    let mut needs_run = false;
    for (check, reference_value) in checks.iter().zip(refs) {
        let (Some(store), Some(id), Some(hash)) = (
            check["store"].as_str(), check["id"].as_str(), reference_value["hash"].as_str(),
        ) else { return Err(invalid("side slot")); };
        if !valid_side_check(check, store, id, project_id)
            || !reference(reference_value, 10, MAX_RECORD_BYTES)
            || uint(&reference_value["rawBytes"]).is_none_or(|len| len < SIDE_ROOT_HEADER_BYTES)
        {
            return Err(invalid("side slot"));
        }
        if store == "workflowRuns" && !guard.is_null()
            && uint(&check["runVersion"]) != uint(&guard["runVersion"])
        {
            return Err(invalid("side run guard"));
        }
        if !keys.insert((store, id)) || !hashes.insert(hash) {
            return Err(invalid("duplicate side slot"));
        }
        has_run |= store == "workflowRuns";
        needs_run |= matches!(store, "workflowReceipts" | "workflowArchives");
    }
    if needs_run && !has_run {
        return Err(invalid("side run binding"));
    }
    Ok(())
}

fn difference(before: &Value, after: &Value) -> Option<u64> {
    uint(after)?.checked_sub(uint(before)?)
}

fn advances(before: &Value, after: &Value) -> bool {
    difference(before, after) == Some(1)
}

fn valid_append(next: &Value, before: &Value, mutation: &Value, id: &Value) -> bool {
    let blocks = difference(&before["blockRevision"], &next["blockRevision"]);
    advances(&before["cursor"], &next["cursor"])
        && advances(&before["generation"], &next["generation"])
        && advances(&before["revision"], &next["revision"])
        && next["cursor"] == next["latestVersion"] && next["headEditId"] != before["headEditId"]
        && next["latestEditId"] != before["latestEditId"] && same_ref(&mutation["path"], &next["refs"]["tip"])
        && (before["headEditId"] != before["latestEditId"]) == mutation.get("branchId").is_some()
        && mutation["branchId"] != *id && matches!(blocks, Some(0 | 1))
        && (blocks != Some(0) || next["root"] == before["root"])
}

fn validate_move(next: &Value, before: &Value, mutation: &Value) -> Result<(), String> {
    if next["cursor"] != mutation["cursor"] || next["latestEditId"] != before["latestEditId"]
        || !same_ref(&next["refs"]["cursorNode"], &mutation["path"])
    {
        return Err(invalid("move path"));
    }
    let blocks_changed = mutation["blocksChanged"] == Value::Bool(true);
    if mutation["cursor"] == before["cursor"] {
        if blocks_changed || !same_token(next, before, false) {
            return Err(invalid("unchanged move"));
        }
        return Ok(());
    }
    if !advances(&before["generation"], &next["generation"])
        || !advances(&before["revision"], &next["revision"])
        || next["headEditId"] == before["headEditId"] || next["summary"]["updated"] != mutation["updated"]
        || difference(&before["blockRevision"], &next["blockRevision"]) != Some(blocks_changed as u64)
        || !blocks_changed && next["root"] != before["root"]
    {
        return Err(invalid("move counters"));
    }
    Ok(())
}

fn validate_live_transition(input: &Value, kind: &str) -> Result<(), String> {
    let (next, before, mutation, project_id) = (
        &input["next"], &input["expected"], &input["mutation"], &input["projectId"],
    );
    validate_head(next)?;
    if next["id"] != *project_id {
        return Err(invalid("next project identity"));
    }
    if kind == "create" {
        if !before.is_null() || uint(&next["generation"]) != Some(1) || !input["guard"].is_null() {
            return Err(invalid("creation target"));
        }
        return Ok(());
    }
    if before.is_null() {
        return Err(invalid("missing expected head"));
    }
    if kind == "replace" {
        if !advances(&before["generation"], &next["generation"]) || next["baseId"] == before["baseId"]
            || mutation["branchId"] == *project_id
        {
            return Err(invalid("replace target"));
        }
        return Ok(());
    }
    if next["baseId"] != before["baseId"] {
        return Err(invalid("base identity"));
    }
    match kind {
        "append" if valid_append(next, before, mutation, project_id) => Ok(()),
        "append" => Err(invalid("append counters or path")),
        "move" => validate_move(next, before, mutation),
        "update" if same_token(next, before, true)
            && matches!(difference(&before["generation"], &next["generation"]), Some(0 | 1)) => Ok(()),
        "update" => Err(invalid("update counters")),
        "copy" if mutation["id"] != *project_id && same_token(next, before, false) => Ok(()),
        "copy" => Err(invalid("copy target")),
        "none" if same_token(next, before, false) => Ok(()),
        "none" => Err(invalid("unchanged head")),
        _ => Err(invalid("mutation")),
    }
}

fn validate_next(input: &Value, kind: &str) -> Result<(), String> {
    if kind != "delete" {
        return validate_live_transition(input, kind);
    }
    let next = &input["next"];
    if !fields(next, &["formatVersion", "kind", "id", "generation", "tombstone"], &[])
        || uint(&next["formatVersion"]) != Some(3) || next["kind"].as_str() != Some("tombstone")
        || next["id"] != input["projectId"] || input["expected"].is_null()
        || !advances(&input["expected"]["generation"], &next["generation"])
        || !reference(&next["tombstone"], 10, MAX_RECORD_BYTES)
        || !same_ref(&next["tombstone"], &input["mutation"]["tombstone"])
    {
        return Err(invalid("tombstone"));
    }
    Ok(())
}

fn validate_commit(value: &Value) -> Result<(), String> {
    if !fields(value, COMMIT_FIELDS, &["creation", "result"]) || uint(&value["formatVersion"]) != Some(3)
        || !identity(&value["projectId"], 512) || !identity(&value["opId"], 512)
        || !hash(&value["digest"]) || !value["expected"].is_null() && !is_expected(&value["expected"])
    {
        return Err(invalid("commit"));
    }
    if !matches!(value["origin"].as_str(), Some("user" | "agent" | "workflow")) {
        return Err(invalid("write origin"));
    }
    validate_guard(&value["guard"])?;
    validate_seal(&value["seal"])?;
    let kind = validate_mutation(&value["mutation"])?;
    validate_sides(
        &value["sideChecks"], &value["sideRefs"], value["projectId"].as_str().expect("validated project ID"),
        kind, &value["guard"],
    )?;
    if let Some(creation) = value.get("creation") {
        if !valid_creation(creation) || kind != "create" {
            return Err(invalid("creation binding"));
        }
    }
    if value.get("result").is_some_and(|result| !reference(result, 10, MAX_RESULT_BYTES)) {
        return Err(invalid("result reference"));
    }
    validate_next(value, kind)
}

fn control_bytes(value: &Value) -> Result<Vec<u8>, String> {
    let bytes = canonical_json(value)?;
    if bytes.len() > MAX_CONTROL_BYTES {
        return Err(invalid("control byte limit"));
    }
    Ok(bytes)
}

fn read_control(bytes: &[u8]) -> Result<Value, String> {
    if bytes.len() > MAX_CONTROL_BYTES {
        return Err(invalid("control byte limit"));
    }
    parse_canonical_json(bytes)
}

fn logical_digest(commit: &Value) -> Result<String, String> {
    let mut logical = commit.clone();
    logical.as_object_mut().ok_or_else(|| invalid("commit"))?.remove("digest");
    logical["seal"].as_object_mut().ok_or_else(|| invalid("seal"))?.remove("stageId");
    Ok(domain_digest(b"VSCOMMIT3", &control_bytes(&logical)?))
}

/// Accept only canonical signed transport bytes whose complete shape and digest agree.
pub(in crate::library) fn decode_commit(bytes: &[u8]) -> Result<Commit, String> {
    let value = read_control(bytes)?;
    validate_commit(&value)?;
    if value["digest"].as_str() != Some(logical_digest(&value)?.as_str()) {
        return Err(invalid("commit digest"));
    }
    Ok(Commit(value))
}

/// Encode the full transport, including the digest and stage ID.
pub(in crate::library) fn encode_commit(commit: &Commit) -> Result<Vec<u8>, String> {
    control_bytes(commit.as_value())
}

/// Project the ordered side checks and roots and the other fields of the type-10 delta.
pub(in crate::library) fn project_delta_bytes(commit: &Commit) -> Result<Vec<u8>, String> {
    let mut delta = pick(commit.as_value(), DELTA_FIELDS);
    delta.insert("kind".into(), Value::from("delta"));
    control_bytes(&Value::Object(delta))
}

/// Compare the typed address and raw bytes of a delta obtained through a verified lease.
pub(in crate::library) fn matches_project_delta(commit: &Commit, raw: &[u8]) -> Result<bool, String> {
    Ok(raw.len() <= MAX_CONTROL_BYTES && raw == project_delta_bytes(commit)?.as_slice()
        && commit.as_value()["seal"]["delta"].as_str() == Some(domain_digest(b"VSREC1\x0a\x00", raw).as_str()))
}

fn validate_receipt(value: &Value) -> Result<(), String> {
    if !fields(value, RECEIPT_FIELDS, &["createdProjectId", "result"])
        || !identity(&value["projectId"], 512) || !identity(&value["opId"], 512) || !hash(&value["digest"])
        || !value["before"].is_null() && !is_expected(&value["before"])
        || !value["after"].is_null() && !is_expected(&value["after"])
        || value["before"].is_null() && value["after"].is_null()
        || value.get("createdProjectId").is_some_and(|id| !identity(id, 512) || *id == value["projectId"])
        || value.get("result").is_some_and(|result| !reference(result, 10, MAX_RESULT_BYTES))
    {
        return Err(invalid("receipt"));
    }
    let key = canonical_json(&Value::Array(vec![value["projectId"].clone(), value["opId"].clone()]))?;
    if value["id"].as_str().map(str::as_bytes) != Some(key.as_slice()) {
        return Err(invalid("receipt identity"));
    }
    validate_guard(&value["replayGuard"])
}

pub(in crate::library) fn encode_receipt(receipt: &Value) -> Result<Vec<u8>, String> {
    validate_receipt(receipt)?;
    control_bytes(receipt)
}

pub(in crate::library) fn decode_receipt(bytes: &[u8]) -> Result<Value, String> {
    let receipt = read_control(bytes)?;
    validate_receipt(&receipt)?;
    Ok(receipt)
}

fn same_guard(left: &Value, right: &Value) -> bool {
    if left.is_null() || right.is_null() {
        return left.is_null() && right.is_null();
    }
    left["runId"] == right["runId"] && uint(&left["runVersion"]) == uint(&right["runVersion"])
        && left["archived"].as_bool().unwrap_or(false) == right["archived"].as_bool().unwrap_or(false)
}

/// Compare a structurally valid receipt to the original request and the independently
/// derived post-write guard. The caller establishes authority and current state.
pub(in crate::library) fn matches_receipt(receipt: &Value, commit: &Commit, replay_guard: &Value) -> Result<bool, String> {
    validate_receipt(receipt)?;
    validate_guard(replay_guard)?;
    let control = commit.as_value();
    let mutation = &control["mutation"];
    let created_id = match mutation["kind"].as_str() {
        Some("copy") => mutation.get("id"),
        Some("append" | "replace") => mutation.get("branchId"),
        _ => None,
    };
    let after = if mutation["kind"].as_str() == Some("delete") { &Value::Null } else { &control["next"] };
    Ok(receipt["projectId"] == control["projectId"] && receipt["opId"] == control["opId"]
        && receipt["digest"] == control["digest"] && same_token(&receipt["before"], &control["expected"], false)
        && same_token(&receipt["after"], after, false) && same_guard(&receipt["replayGuard"], replay_guard)
        && receipt.get("createdProjectId") == created_id && same_ref(&receipt["result"], &control["result"]))
}

