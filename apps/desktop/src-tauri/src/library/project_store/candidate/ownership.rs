//! Checked VSOWNR01 decoding and streaming serialization of the ownership domain.

use std::cell::Cell;
use std::collections::HashSet;

use serde::ser::{Error as _, SerializeSeq};
use serde::{Serialize, Serializer};

use super::super::frames::{hash_hex, Hash};
use super::super::sides::workflow::ownership::{is_block_state, is_label, CELL_LIMIT, SPAN_LIMIT};
use super::AXIS_LIMIT;

pub(super) const MAX_BYTES: u64 = 256 * 1024 * 1024;
const HEADER_BYTES: u64 = 20;
const MAX_PARTS: u32 = 1024;
const MAX_LAYERS: u8 = 64;
const MAX_PRIORITY: i64 = 9_007_199_254_740_991;
const INVALID: &str = "Invalid workflow ownership binary";
pub(super) const BUDGET: &str = "Invalid workflow ownership byte budget";

pub(in crate::library::project_store) struct Header {
    parts: u32,
    spans: u32,
    layers: u32,
    pub(super) fee: u64,
}

impl Header {
    pub(in crate::library::project_store) fn read(bytes: &[u8], length: u64, expected: usize, budget: u64) -> Result<Self, &'static str> {
        let reader = Cursor::new(bytes);
        if reader.take(8)? != b"VSOWNR01" {
            return Err(INVALID);
        }
        let (parts, spans, layers) = (reader.u32()?, reader.u32()?, reader.u32()?);
        if !(1..=MAX_PARTS).contains(&parts) || spans as usize != expected || spans as usize > SPAN_LIMIT
            || layers > spans.checked_mul(u32::from(MAX_LAYERS)).ok_or(INVALID)?
        {
            return Err(INVALID);
        }
        let span_bytes = weighted(spans, 21)?;
        let layer_bytes = weighted(layers, 4)?;
        let minimum = HEADER_BYTES.checked_add(weighted(parts, 20)?)
            .and_then(|size| size.checked_add(span_bytes))
            .and_then(|size| size.checked_add(layer_bytes))
            .ok_or(INVALID)?;
        if length < minimum {
            return Err(INVALID);
        }
        let records = spans.checked_add(layers).ok_or(INVALID)?;
        let fee = length.checked_add(weighted(records, 32)?).ok_or(BUDGET)?;
        if fee > budget.min(MAX_BYTES) {
            return Err(BUDGET);
        }
        Ok(Self { parts, spans, layers, fee })
    }

    pub(in crate::library::project_store) fn validate(&self, bytes: &[u8]) -> Result<(), &'static str> {
        let reader = Cursor::new(bytes);
        reader.take(HEADER_BYTES as usize)?;
        let (mut spans, mut layers, mut cells) = (self.spans, self.layers, CELL_LIMIT);
        let mut part_ids = HashSet::new();
        let mut layer_ids = HashSet::new();
        let mut intervals = Vec::new();
        for _ in 0..self.parts {
            let part = reader.part()?;
            if !part_ids.insert(part.part_id) {
                return Err(INVALID);
            }
            spans = spans.checked_sub(part.spans.count).ok_or(INVALID)?;
            for _ in 0..part.spans.count {
                let span = reader.span()?;
                layers = layers.checked_sub(span.under.count).ok_or(INVALID)?;
                cells = cells.checked_sub(span.length as usize).ok_or(INVALID)?;
                let Position { x, y, z } = span.start;
                intervals.push([y, z, x, x.checked_add(span.length).ok_or(INVALID)?]);
                layer_ids.clear();
                for _ in 0..span.under.count {
                    let layer = reader.layer()?;
                    if layer.part_id.is_some_and(|id| id == part.part_id || !layer_ids.insert(id)) {
                        return Err(INVALID);
                    }
                }
            }
        }
        if spans != 0 || layers != 0 || !reader.bytes.get().is_empty() {
            return Err(INVALID);
        }
        intervals.sort_unstable();
        if intervals.windows(2).any(|pair| pair[0][..2] == pair[1][..2] && pair[0][3] > pair[1][2]) {
            return Err(INVALID);
        }
        Ok(())
    }

    pub(in crate::library::project_store) fn domain<'a>(&self, bytes: &'a [u8]) -> impl Serialize + 'a {
        let parts = self.parts;
        struct Domain<'a> {
            parts: u32,
            bytes: &'a [u8],
        }
        impl Serialize for Domain<'_> {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                let reader = Cursor::new(self.bytes);
                reader.take(HEADER_BYTES as usize).map_err(S::Error::custom)?;
                let mut seq = serializer.serialize_seq(Some(self.parts as usize))?;
                for _ in 0..self.parts {
                    seq.serialize_element(&reader.part().map_err(S::Error::custom)?)?;
                }
                seq.end()
            }
        }
        Domain { parts, bytes }
    }
}

fn weighted(count: u32, weight: u64) -> Result<u64, &'static str> {
    u64::from(count).checked_mul(weight).ok_or(INVALID)
}

struct Cursor<'a> {
    bytes: Cell<&'a [u8]>,
}

impl<'a> Cursor<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes: Cell::new(bytes) }
    }

    fn take(&self, length: usize) -> Result<&'a [u8], &'static str> {
        let (head, tail) = self.bytes.get().split_at_checked(length).ok_or(INVALID)?;
        self.bytes.set(tail);
        Ok(head)
    }

    fn array<const N: usize>(&self) -> Result<[u8; N], &'static str> {
        self.take(N)?.try_into().map_err(|_| INVALID)
    }

    fn u8(&self) -> Result<u8, &'static str> { Ok(self.array::<1>()?[0]) }
    fn u16(&self) -> Result<u16, &'static str> { Ok(u16::from_le_bytes(self.array()?)) }
    fn u32(&self) -> Result<u32, &'static str> { Ok(u32::from_le_bytes(self.array()?)) }

    fn priority(&self) -> Result<i64, &'static str> {
        let value = i64::from_le_bytes(self.array()?);
        (-MAX_PRIORITY..=MAX_PRIORITY).contains(&value).then_some(value).ok_or(INVALID)
    }

    fn text(&self, max: usize) -> Result<&'a str, &'static str> {
        let length = self.u16()? as usize;
        if length == 0 || length > max * 3 {
            return Err(INVALID);
        }
        let text = std::str::from_utf8(self.take(length)?).map_err(|_| INVALID)?;
        is_label(text, max).then_some(text).ok_or(INVALID)
    }

    fn state(&self) -> Result<&'a str, &'static str> {
        let state = self.text(2048)?;
        is_block_state(state).then_some(state).ok_or(INVALID)
    }

    fn part(&self) -> Result<Part<'_, 'a>, &'static str> {
        let part_id = self.text(256)?;
        let guide_id = self.text(256)?;
        let seed = self.u32()?;
        let input_hash = self.text(256)?;
        let history_marker = self.text(256)?;
        let spans = Rows { reader: self, count: self.u32()? };
        Ok(Part { engine_version: "scoped_v2", guide_id, history_marker, input_hash, part_id, seed, spans })
    }

    fn span(&self) -> Result<Span<'_, 'a>, &'static str> {
        let (x, y, z, length) = (self.u16()?, self.u16()?, self.u16()?, self.u16()?);
        let priority = self.priority()?;
        let (flags, count) = (self.u8()?, self.u8()?);
        if [x, y, z].into_iter().any(|axis| axis >= AXIS_LIMIT) || !(1..=AXIS_LIMIT - x).contains(&length)
            || flags & !1 != 0 || count > MAX_LAYERS
        {
            return Err(INVALID);
        }
        let state = self.state()?;
        let entity_hash = (flags != 0).then(|| self.array::<32>()).transpose()?;
        let under = Rows { reader: self, count: u32::from(count) };
        Ok(Span { entity_hash, length, priority, start: Position { x, y, z }, state, under })
    }

    fn layer(&self) -> Result<Layer<'a>, &'static str> {
        let mask = self.u8()?;
        if mask & !3 != 0 {
            return Err(INVALID);
        }
        let state = self.state()?;
        let part_id = (mask & 1 != 0).then(|| self.text(256)).transpose()?;
        let priority = (mask & 2 != 0).then(|| self.priority()).transpose()?;
        Ok(Layer { part_id, priority, state })
    }
}

// Each serializer consumes its nested rows from the same checked cursor. Field
// declaration order matches the domain's stable JSON order.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Part<'r, 'a> {
    engine_version: &'static str,
    guide_id: &'a str,
    history_marker: &'a str,
    input_hash: &'a str,
    part_id: &'a str,
    seed: u32,
    #[serde(serialize_with = "Rows::spans")]
    spans: Rows<'r, 'a>,
}

#[derive(Serialize)]
struct Position {
    x: u16,
    y: u16,
    z: u16,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Span<'r, 'a> {
    #[serde(skip_serializing_if = "Option::is_none", serialize_with = "serialize_entity_hash")]
    entity_hash: Option<Hash>,
    length: u16,
    priority: i64,
    start: Position,
    state: &'a str,
    #[serde(serialize_with = "Rows::layers")]
    under: Rows<'r, 'a>,
}

fn serialize_entity_hash<S: Serializer>(hash: &Option<Hash>, serializer: S) -> Result<S::Ok, S::Error> {
    hash.as_ref().map(hash_hex::encode).serialize(serializer)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Layer<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    part_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    priority: Option<i64>,
    state: &'a str,
}

struct Rows<'r, 'a> {
    reader: &'r Cursor<'a>,
    count: u32,
}

impl Rows<'_, '_> {
    fn spans<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(Some(self.count as usize))?;
        for _ in 0..self.count {
            seq.serialize_element(&self.reader.span().map_err(S::Error::custom)?)?;
        }
        seq.end()
    }

    fn layers<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(Some(self.count as usize))?;
        for _ in 0..self.count {
            seq.serialize_element(&self.reader.layer().map_err(S::Error::custom)?)?;
        }
        seq.end()
    }
}
