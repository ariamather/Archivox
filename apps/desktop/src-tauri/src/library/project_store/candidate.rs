//! VSCAND01 and VSOWNR01 candidate payloads in authenticated VSSBIN01 records.

mod ownership;


use std::collections::{HashMap, HashSet};
use std::io::{self, BufWriter, Write};

use serde::ser::{Serialize, SerializeMap, Serializer};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::canonical::canonical_json;
use super::codec::pages::ScopedRecordReader;
use super::frames::{Hash, RecordRef};
use super::sides::slots::visit_side_binary_with_length;
use super::sides::workflow::ownership::{validate_inline, SPAN_LIMIT};

pub(super) const MAX_BYTES: u64 = 512 * 1024 * 1024;
const MAX_CHANGES: usize = 10_000_000;
const MAX_ENTITY_BYTES: usize = 1024 * 1024;
const AXIS_LIMIT: u16 = 768;
const HEADER: usize = 20;
const ROW: usize = 10;
const INVALID: &str = "Invalid workflow candidate binary";

fn u32_at(bytes: &[u8], at: usize) -> usize {
    u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) as usize
}

fn u16_at(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes(bytes[at..at + 2].try_into().unwrap())
}

fn air(state: &str) -> bool {
    matches!(state.strip_prefix("minecraft:").unwrap_or(state), "air" | "cave_air" | "void_air")
}

pub(super) struct Changes<'a> {
    bytes: &'a [u8],
    palette: Vec<&'a str>,
    rows: &'a [u8],
    entity_offset: usize,
}

pub(super) struct Block<'a> {
    pub(super) x: u16,
    pub(super) y: u16,
    pub(super) z: u16,
    pub(super) state: &'a str,
    pub(super) entity: Option<&'a [u8]>,
}

impl Serialize for Block<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(4 + usize::from(self.entity.is_some())))?;
        if let Some(bytes) = self.entity { map.serialize_entry("entity", bytes)?; }
        map.serialize_entry("state", self.state)?;
        map.serialize_entry("x", &self.x)?;
        map.serialize_entry("y", &self.y)?;
        map.serialize_entry("z", &self.z)?;
        map.end()
    }
}

impl<'a> Changes<'a> {
    pub(super) fn open(bytes: &'a [u8], expected: usize, remaining: &mut u64) -> Result<Self, String> {
        if bytes.len() < HEADER || bytes.len() as u64 > MAX_BYTES || &bytes[..8] != b"VSCAND01" {
            return Err(INVALID.into());
        }
        let count = u32_at(bytes, 8);
        let states = u32_at(bytes, 12);
        let entities = u32_at(bytes, 16);
        if count != expected || count > MAX_CHANGES || states > count || entities > count
            || bytes.len() < HEADER + states * 5 + count * ROW + entities * 8 {
            return Err(INVALID.into());
        }
        let palette_end = bytes.len() - count * ROW - entities * 8;
        let (palette, rows_offset) = read_palette(&bytes[..palette_end], states)?;
        let entity_offset = rows_offset + count * ROW;
        let rows = &bytes[rows_offset..entity_offset];
        validate_rows(rows, palette.len())?;
        let changes = Self { bytes, palette, rows, entity_offset };
        changes.validate_entities(entities, remaining)?;
        Ok(changes)
    }

    fn validate_entities(&self, count: usize, remaining: &mut u64) -> Result<(), String> {
        let mut previous = None;
        let mut offset = self.entity_offset;
        for _ in 0..count {
            if self.bytes.len() - offset < 8 { return Err(INVALID.into()); }
            let row = u32_at(self.bytes, offset);
            let length = u32_at(self.bytes, offset + 4);
            offset += 8;
            if row >= self.rows.len() / ROW || previous.is_some_and(|previous| row <= previous)
                || length > MAX_ENTITY_BYTES || length > self.bytes.len() - offset || air(self.state(row * ROW)) {
                return Err(INVALID.into());
            }
            *remaining = remaining.checked_sub(length as u64).ok_or(INVALID)?;
            offset += length;
            previous = Some(row);
        }
        if offset != self.bytes.len() { return Err(INVALID.into()); }
        Ok(())
    }

    fn state(&self, offset: usize) -> &'a str {
        self.palette[u32_at(self.rows, offset + 6)]
    }

    pub(super) fn rows(&self) -> impl Iterator<Item = Block<'a>> + '_ {
        let mut offset = self.entity_offset;
        self.rows.chunks_exact(ROW).enumerate().map(move |(index, row)| {
            let entity = if offset < self.bytes.len() && u32_at(self.bytes, offset) == index {
                let start = offset + 8;
                offset = start + u32_at(self.bytes, offset + 4);
                Some(&self.bytes[start..offset])
            } else { None };
            Block { x: u16_at(row, 0), y: u16_at(row, 2), z: u16_at(row, 4),
                state: self.state(index * ROW), entity }
        })
    }
}

fn read_palette(bytes: &[u8], count: usize) -> Result<(Vec<&str>, usize), String> {
    let mut palette = Vec::new();
    let mut seen = HashSet::new();
    let mut offset = HEADER;
    for _ in 0..count {
        if bytes.len() - offset < 4 { return Err(INVALID.into()); }
        let length = u32_at(bytes, offset);
        offset += 4;
        if length == 0 || length > bytes.len() - offset { return Err(INVALID.into()); }
        let state = std::str::from_utf8(&bytes[offset..offset + length]).map_err(|_| INVALID)?;
        if !seen.insert(state) { return Err(INVALID.into()); }
        palette.push(state);
        offset += length;
    }
    Ok((palette, offset))
}

fn validate_rows(rows: &[u8], states: usize) -> Result<(), String> {
    let mut next_state = 0;
    for row in rows.chunks_exact(ROW) {
        let state = u32_at(row, 6);
        if [0, 2, 4].into_iter().any(|axis| u16_at(row, axis) >= AXIS_LIMIT) || state >= states || state > next_state {
            return Err(INVALID.into());
        }
        if state == next_state { next_state += 1; }
    }
    if next_state != states { return Err(INVALID.into()); }
    Ok(())
}

pub(super) struct Payload {
    pub(super) root: Vec<u8>,
    pub(super) bytes: Vec<u8>,
    kind: Kind,
    count: usize,
    fee: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Changes,
    Ownership,
}

impl Kind {
    fn from_value(value: &Value) -> Option<Self> {
        match value["codec"].as_str()? {
            "changes-v1" => Some(Self::Changes),
            "ownership-v1" => Some(Self::Ownership),
            _ => None,
        }
    }
}

struct Binding<'a> {
    location: &'a Value,
    root: &'a Value,
    reference: RecordRef,
    kind: Kind,
    count: usize,
}

impl<'a> Binding<'a> {
    fn new(location: &'a Value, kind: Kind) -> Result<Self, String> {
        if location.as_object().is_none_or(|fields| fields.len() != 3) || Kind::from_value(location) != Some(kind) {
            return Err(INVALID.into());
        }
        let max = match kind { Kind::Changes => MAX_CHANGES, Kind::Ownership => SPAN_LIMIT };
        let count = location["count"].as_u64().filter(|count| *count <= max as u64).ok_or(INVALID)? as usize;
        let root = location.get("bytes")
            .filter(|root| root.as_object().is_some_and(|fields| fields.len() == 3))
            .ok_or(INVALID)?;
        let reference = RecordRef::deserialize(root).map_err(|_| INVALID)?;
        reference.validate()?;
        if reference.record_type != 10 {
            return Err(INVALID.into());
        }
        Ok(Self { location, root, reference, kind, count })
    }

    fn matches(&self, payload: &Payload) -> bool {
        self.kind == payload.kind && self.count == payload.count && self.reference.raw_bytes as usize == payload.root.len()
    }
}

fn array_index(key: &str) -> Option<u32> {
    let index: u32 = key.parse().ok()?;
    (index != u32::MAX && index.to_string() == key).then_some(index)
}

fn js_order(left: &str, right: &str) -> std::cmp::Ordering {
    match (array_index(left), array_index(right)) {
        (Some(a), Some(b)) => a.cmp(&b),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => left.encode_utf16().cmp(right.encode_utf16()),
    }
}

fn bindings(row: &Value) -> Result<Vec<Binding<'_>>, String> {
    let run = &row["run"];
    let artifacts = run["artifacts"].as_object().ok_or(INVALID)?;
    let mut ordered: Vec<_> = artifacts.iter().collect();
    ordered.sort_unstable_by(|(left, _), (right, _)| js_order(left, right));
    let mut bindings = Vec::new();
    for (id, artifact) in ordered {
        if id.is_empty() || id.len() > 512 || !artifact.is_object() || artifact["nodeId"] != id.as_str() {
            return Err(INVALID.into());
        }
        let Some(candidate) = artifact.get("candidate") else { continue; };
        if candidate["projectId"] != run["projectId"] || candidate["nodeId"] != id.as_str()
            || candidate["candidateId"].as_str().is_none_or(|id| id.is_empty() || id.len() > 512) {
            return Err(INVALID.into());
        }
        bindings.push(Binding::new(&candidate["changes"], Kind::Changes)?);
        if let Some(ownership) = candidate.get("ownership").filter(|value| !value.is_array()) {
            bindings.push(Binding::new(ownership, Kind::Ownership)?);
        }
    }
    if bindings.is_empty() { return Err(INVALID.into()); }
    Ok(bindings)
}

fn verify_locations(value: &Value, allowed: &HashSet<*const Value>) -> Result<(), String> {
    match value {
        Value::Object(fields) => {
            if Kind::from_value(value).is_some() && !allowed.contains(&std::ptr::from_ref(value)) {
                return Err(INVALID.into());
            }
            fields.values().try_for_each(|field| verify_locations(field, allowed))
        }
        Value::Array(values) => values.iter().try_for_each(|value| verify_locations(value, allowed)),
        _ => Ok(()),
    }
}

pub(super) fn reject_descriptors(row: &Value) -> Result<(), String> {
    verify_locations(row, &HashSet::new())
}

pub(super) fn payloads(row: &Value, read: &mut ScopedRecordReader<'_>, remaining_entities: &mut u64)
    -> Result<HashMap<Hash, Payload>, String>
{
    let bindings = bindings(row)?;
    let locations = bindings.iter().map(|binding| std::ptr::from_ref(binding.location)).collect();
    verify_locations(row, &locations)?;
    // Inline arrays from older v2 rows use the existing domain validation rules.
    for artifact in row["run"]["artifacts"].as_object().expect("checked artifacts").values() {
        if let Some(value) = artifact["candidate"].get("ownership").filter(|value| value.is_array()) {
            validate_inline(value)?;
        }
    }
    let mut remaining_ownership = ownership::MAX_BYTES;
    let mut payloads: HashMap<Hash, Payload> = HashMap::new();
    for binding in bindings {
        let hash = binding.reference.hash;
        let remaining = match binding.kind {
            Kind::Changes => &mut *remaining_entities,
            Kind::Ownership => &mut remaining_ownership,
        };
        if let Some(payload) = payloads.get(&hash) {
            if !binding.matches(payload) {
                return Err(INVALID.into());
            }
            let error = match binding.kind { Kind::Changes => INVALID, Kind::Ownership => ownership::BUDGET };
            *remaining = remaining.checked_sub(payload.fee).ok_or(error)?;
        } else {
            payloads.insert(hash, read_payload(&binding, read, remaining)?);
        }
    }
    Ok(payloads)
}

fn read_payload(binding: &Binding<'_>, read: &mut ScopedRecordReader<'_>, remaining: &mut u64) -> Result<Payload, String> {
    let Binding { kind, count, root, .. } = *binding;
    let limit = match kind { Kind::Changes => MAX_BYTES, Kind::Ownership => *remaining };
    let mut root_bytes = Vec::new();
    let mut bytes = Vec::new();
    let mut header = None;
    let before = *remaining;
    visit_side_binary_with_length(root, &mut |wire| {
        let raw = read(wire)?;
        if root_bytes.is_empty() { root_bytes = raw.clone(); }
        Ok(raw)
    }, limit, |length, chunk| {
        if kind == Kind::Ownership && header.is_none() {
            let parsed = ownership::Header::read(chunk, length, count, *remaining)?;
            *remaining = remaining.checked_sub(parsed.fee).ok_or(ownership::BUDGET)?;
            header = Some(parsed);
        }
        bytes.extend_from_slice(chunk);
        Ok(())
    })?;
    match kind {
        Kind::Changes => { Changes::open(&bytes, count, remaining)?; }
        Kind::Ownership => header.ok_or(INVALID)?.validate(&bytes)?,
    }
    Ok(Payload { root: root_bytes, bytes, kind, count, fee: before - *remaining })
}

pub(super) fn row_digest(row: &Value, payloads: &HashMap<Hash, Payload>) -> Result<Hash, String> {
    struct HashWriter(Sha256);
    impl Write for HashWriter {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> { self.0.update(bytes); Ok(bytes.len()) }
        fn flush(&mut self) -> io::Result<()> { Ok(()) }
    }
    let replacements: HashMap<_, _> = bindings(row)?.into_iter()
        .map(|binding| {
            let payload = payloads.get(&binding.reference.hash).filter(|payload| binding.matches(payload)).ok_or(INVALID)?;
            Ok((std::ptr::from_ref(binding.location), payload))
        }).collect::<Result<_, String>>()?;
    let mut writer = BufWriter::new(HashWriter(Sha256::new()));
    stable_json(&mut writer, row, &replacements)?;
    Ok(writer.into_inner().map_err(|error| error.to_string())?.0.finalize().into())
}

fn stable_json(writer: &mut impl Write, value: &Value, replacements: &HashMap<*const Value, &Payload>) -> Result<(), String> {
    fn write(writer: &mut impl Write, bytes: &[u8]) -> Result<(), String> {
        writer.write_all(bytes).map_err(|error| error.to_string())
    }
    if let Some(payload) = replacements.get(&std::ptr::from_ref(value)) {
        if payload.kind == Kind::Ownership {
            let header = ownership::Header::read(&payload.bytes, payload.bytes.len() as u64, payload.count, payload.fee)?;
            return serde_json::to_writer(writer, &header.domain(&payload.bytes)).map_err(|error| error.to_string());
        }
        let mut entity_bytes = payload.fee;
        let parsed = Changes::open(&payload.bytes, payload.count, &mut entity_bytes)?;
        write(writer, b"[")?;
        for (index, row) in parsed.rows().enumerate() {
            if index != 0 { write(writer, b",")?; }
            serde_json::to_writer(&mut *writer, &row).map_err(|error| error.to_string())?;
        }
        return write(writer, b"]");
    }
    match value {
        Value::Object(fields) => {
            let mut keys: Vec<_> = fields.keys().collect();
            keys.sort_unstable_by(|left, right| js_order(left, right));
            write(writer, b"{")?;
            for (index, key) in keys.into_iter().enumerate() {
                if index != 0 { write(writer, b",")?; }
                serde_json::to_writer(&mut *writer, key).map_err(|error| error.to_string())?;
                write(writer, b":")?;
                stable_json(writer, &fields[key], replacements)?;
            }
            write(writer, b"}")
        }
        Value::Array(values) => {
            write(writer, b"[")?;
            for (index, value) in values.iter().enumerate() {
                if index != 0 { write(writer, b",")?; }
                stable_json(writer, value, replacements)?;
            }
            write(writer, b"]")
        }
        scalar => write(writer, &canonical_json(scalar)?),
    }
}
