// The catalog compiler expands local references and rejects unknown keywords.
// The native validator implements the same bounded schema vocabulary as Relay.
use regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn pattern_matches(pattern: &str, value: &str) -> bool {
    static PATTERNS: LazyLock<Mutex<HashMap<String, Regex>>> = LazyLock::new(Mutex::default);
    let mut cache = PATTERNS.lock().expect("schema regex cache");
    cache
        .entry(pattern.into())
        .or_insert_with(|| Regex::new(pattern).expect("catalog regex"))
        .is_match(value)
}

fn has_type(value: &Value, kind: &str) -> bool {
    match kind {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "integer" => value
            .as_f64()
            .is_some_and(|number| number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER),
        "number" => value.is_number(),
        "null" => value.is_null(),
        _ => false,
    }
}

fn within(value: f64, min: &Value, max: &Value) -> bool {
    min.as_f64().is_none_or(|bound| value >= bound)
        && max.as_f64().is_none_or(|bound| value <= bound)
}

fn scalar_equal(a: &Value, b: &Value) -> bool {
    if let (Some(x), Some(y)) = (a.as_f64(), b.as_f64()) {
        x == y
    } else {
        a == b
    }
}

fn valid_combinations(value: &Value, schema: &Value, allow_open: bool) -> bool {
    let matches = |rule: &Value| valid(value, rule, allow_open);
    schema["allOf"]
        .as_array()
        .is_none_or(|branches| branches.iter().all(matches))
        && schema["anyOf"]
            .as_array()
            .is_none_or(|branches| branches.iter().any(matches))
        && schema["oneOf"]
            .as_array()
            .is_none_or(|branches| branches.iter().filter(|rule| matches(rule)).count() == 1)
        && schema.get("not").is_none_or(|rule| !matches(rule))
}

fn valid_object(
    fields: &serde_json::Map<String, Value>,
    schema: &Value,
    typed: bool,
    allow_open: bool,
) -> bool {
    if typed
        && !within(
            fields.len() as f64,
            &schema["minProperties"],
            &schema["maxProperties"],
        )
    {
        return false;
    }
    fields.iter().all(|(name, value)| {
        let rule = schema["properties"]
            .get(name)
            .or_else(|| {
                schema["patternProperties"]
                    .as_object()?
                    .iter()
                    .find(|(pattern, _)| pattern_matches(pattern, name))
                    .map(|(_, rule)| rule)
            })
            .or_else(|| schema.get("additionalProperties"));
        match rule {
            Some(rule) if rule.is_object() => valid(value, rule, allow_open),
            Some(rule) if rule == &Value::Bool(true) => !typed || allow_open,
            _ => !typed,
        }
    })
}

fn valid(value: &Value, schema: &Value, allow_open: bool) -> bool {
    let kind = &schema["type"];
    let typed = !kind.is_null();
    if typed
        && !(kind.as_str().is_some_and(|kind| has_type(value, kind))
            || kind.as_array().is_some_and(|kinds| {
                kinds
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|kind| has_type(value, kind))
            }))
    {
        return false;
    }
    if schema
        .get("const")
        .is_some_and(|expected| !scalar_equal(value, expected))
        || schema["enum"]
            .as_array()
            .is_some_and(|items| !items.iter().any(|item| scalar_equal(item, value)))
        || schema["pattern"].as_str().is_some_and(|pattern| {
            !value
                .as_str()
                .is_some_and(|text| pattern_matches(pattern, text))
        })
        || schema["required"].as_array().is_some_and(|fields| {
            !value.is_object()
                || fields
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|field| value.get(field).is_none())
        })
        || !valid_combinations(value, schema, allow_open)
    {
        return false;
    }
    match value {
        Value::Object(fields) => valid_object(fields, schema, typed, allow_open),
        Value::Array(items) if typed => {
            within(items.len() as f64, &schema["minItems"], &schema["maxItems"])
                && (schema["uniqueItems"] != true
                    || items
                        .iter()
                        .enumerate()
                        .all(|(i, item)| !items[..i].contains(item)))
                && items
                    .iter()
                    .all(|item| valid(item, &schema["items"], allow_open))
        }
        Value::String(text) if typed => within(
            text.encode_utf16().count() as f64,
            &schema["minLength"],
            &schema["maxLength"],
        ),
        Value::Number(number) if typed => number
            .as_f64()
            .is_some_and(|number| within(number, &schema["minimum"], &schema["maximum"])),
        _ => true,
    }
}

pub(super) fn safe_shape(value: &Value, depth: usize) -> bool {
    depth <= 64
        && match value {
            Value::Array(items) => items.iter().all(|value| safe_shape(value, depth + 1)),
            Value::Object(fields) => fields.iter().all(|(name, value)| {
                !matches!(name.as_str(), "__proto__" | "prototype" | "constructor")
                    && safe_shape(value, depth + 1)
            }),
            _ => true,
        }
}

pub(super) fn valid_schema(value: &Value, schema: &Value, allow_open: bool) -> bool {
    safe_shape(value, 0) && valid(value, schema, allow_open)
}
