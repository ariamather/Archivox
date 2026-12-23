//! Canonical type-6 and type-7 history evidence for the local record store.
//! Resolver membership, S1 authority and publication are backend responsibilities.

use serde_json::Value;

use crate::library::project_store::codec::pages::{self, DecodedPage, ScopedRecordReader};
use crate::library::project_store::codec::path::{ProjectPathCheckpoint, ProjectPathRetitle, ProjectPathStep};

use body::{Body, HistoryRef, Working};

type Result<T> = std::result::Result<T, String>;

const STEP: u16 = 6;
const CHECKPOINT: u16 = 7;
const PAGE_VOLUME: u64 = 4096;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const WORKING_BYTES: u64 = 256 * 1024 * 1024;

fn invalid(field: &str) -> String {
    format!("Invalid project history {field}.")
}

pub(in crate::library) type HistoryHash = [u8; 32];

#[derive(Debug, PartialEq, Eq)]
pub(in crate::library) struct HistoryRetitle {
    pub(in crate::library) before: String,
    pub(in crate::library) after: String,
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::library) struct HistoryEntry {
    pub(in crate::library) id: Option<String>,
    pub(in crate::library) label: Option<String>,
    pub(in crate::library) marker: Option<String>,
    pub(in crate::library) author: Option<HistoryAuthor>,
    pub(in crate::library) time: Option<u64>,
    pub(in crate::library) title: Option<HistoryRetitle>,
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::library) enum HistoryAuthor {
    Agent,
    User,
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::library) struct HistoryTitleDelta {
    pub(in crate::library) before: Option<String>,
    pub(in crate::library) after: String,
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::library) struct HistoryBox {
    pub(in crate::library) min: [i64; 3],
    pub(in crate::library) max: [i64; 3],
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::library) struct HistoryPart {
    pub(in crate::library) id: String,
    pub(in crate::library) name: String,
    pub(in crate::library) bounds: HistoryBox,
    pub(in crate::library) manual: bool,
    pub(in crate::library) parent: Option<String>,
    pub(in crate::library) group: Option<String>,
    pub(in crate::library) note: Option<String>,
    pub(in crate::library) boxes: Option<Vec<HistoryBox>>,
    pub(in crate::library) cells: Option<Vec<[i64; 3]>>,
    pub(in crate::library) blocks: Option<Vec<String>>,
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::library) struct HistoryPartDelta {
    pub(in crate::library) id: String,
    pub(in crate::library) before: Option<HistoryPart>,
    pub(in crate::library) after: Option<HistoryPart>,
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::library) struct HistoryGuideParent {
    pub(in crate::library) id: String,
    pub(in crate::library) parent: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::library) struct HistoryWorkflowDelta {
    pub(in crate::library) before: HistoryHash,
    pub(in crate::library) after: HistoryHash,
}

#[derive(Debug)]
pub(in crate::library) struct HistoryStepMetadata {
    pub(in crate::library) id: String,
    pub(in crate::library) parent_id: String,
    pub(in crate::library) entry: Option<HistoryEntry>,
    pub(in crate::library) previous_entry: Option<HistoryEntry>,
    pub(in crate::library) title: Option<HistoryTitleDelta>,
    pub(in crate::library) parts: Vec<HistoryPartDelta>,
    pub(in crate::library) guide_parents: Vec<HistoryGuideParent>,
    pub(in crate::library) workflow: Option<HistoryWorkflowDelta>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::library) enum HistoryPageKind {
    Sparse,
    Dense,
}

#[derive(Debug)]
enum PageCells {
    Uniform(u16),
    Sparse(Vec<(u16, u16)>),
    Dense8(Vec<u8>),
    Dense16(Vec<u16>),
}

#[derive(Debug)]
pub(in crate::library) struct HistoryPageSide {
    reference: HistoryRef,
    cells: PageCells,
    palette: Vec<String>,
    entities: Vec<(u16, Vec<u8>)>,
    non_empty_count: usize,
}

#[derive(Debug)]
pub(in crate::library) struct HistoryPageChange {
    pub(in crate::library) coords: [i64; 3],
    pub(in crate::library) kind: HistoryPageKind,
    pub(in crate::library) before: Option<HistoryPageSide>,
    pub(in crate::library) after: Option<HistoryPageSide>,
    pub(in crate::library) changed_indices: Vec<u16>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::library) struct HistoryOrderCell {
    pub(in crate::library) page_ordinal: u32,
    pub(in crate::library) local_index: u16,
}

#[derive(Debug)]
pub(in crate::library) struct HistoryStep {
    reference: Value,
    header: StepHeader,
    metadata: HistoryStepMetadata,
    pages: Vec<HistoryPageChange>,
    order: Vec<HistoryOrderCell>,
}

impl HistoryStep {
    pub(in crate::library) fn reference(&self) -> &Value { &self.reference }
    pub(in crate::library) fn version(&self) -> u64 { self.header.version }
    pub(in crate::library) fn encoded_charge(&self) -> u64 { self.header.charge }
    pub(in crate::library) fn encoded_checkpoint_bytes(&self) -> u64 { self.header.checkpoint_bytes }
    pub(in crate::library) fn block_count(&self) -> u64 { self.header.block_count }
    pub(in crate::library) fn added(&self) -> u64 { self.header.added }
    pub(in crate::library) fn removed(&self) -> u64 { self.header.removed }
    pub(in crate::library) fn metadata(&self) -> &HistoryStepMetadata { &self.metadata }
    pub(in crate::library) fn pages(&self) -> &[HistoryPageChange] { &self.pages }
    pub(in crate::library) fn order(&self) -> &[HistoryOrderCell] { &self.order }

    /// The v6 decoder bounds both counters when it reads the unsigned header.
    pub(in crate::library) fn path_step(&self) -> ProjectPathStep {
        ProjectPathStep {
            reference: self.reference.clone(),
            id: self.metadata.id.clone(),
            parent_id: self.metadata.parent_id.clone(),
            version: self.version(),
            block_count: self.block_count(),
            encoded_charge: self.encoded_charge(),
            retitle: self.metadata.entry.as_ref().and_then(|entry| entry.title.as_ref()).map(|title| {
                ProjectPathRetitle { before: title.before.clone(), after: title.after.clone() }
            }),
        }
    }
}

#[derive(Debug)]
pub(in crate::library) struct HistoryCheckpointMetadata {
    pub(in crate::library) id: String,
    pub(in crate::library) entry: Option<HistoryEntry>,
    pub(in crate::library) title: Option<String>,
    pub(in crate::library) workflow: HistoryHash,
    pub(in crate::library) parts: Vec<HistoryPart>,
    pub(in crate::library) guide_parents: Vec<HistoryGuideParent>,
}

#[derive(Debug)]
pub(in crate::library) struct HistoryCheckpoint {
    reference: Value,
    page_directory: Value,
    version: u64,
    block_count: u64,
    page_count: u64,
    metadata: HistoryCheckpointMetadata,
}

impl HistoryCheckpoint {
    pub(in crate::library) fn reference(&self) -> &Value { &self.reference }
    pub(in crate::library) fn page_directory(&self) -> &Value { &self.page_directory }
    pub(in crate::library) fn version(&self) -> u64 { self.version }
    pub(in crate::library) fn block_count(&self) -> u64 { self.block_count }
    pub(in crate::library) fn page_count(&self) -> u64 { self.page_count }
    pub(in crate::library) fn metadata(&self) -> &HistoryCheckpointMetadata { &self.metadata }

    /// For append, pass independently derived successor counts and directory
    /// from verified prior counts plus replay. For import/audit, walk the root.
    pub(in crate::library) fn bind_verified_root(
        &self,
        directory: &Value,
        block_count: u64,
        page_count: u64,
    ) -> Result<ProjectPathCheckpoint> {
        if directory != self.page_directory() || block_count != self.block_count || page_count != self.page_count {
            return Err(invalid("checkpoint directory or counts"));
        }
        Ok(ProjectPathCheckpoint {
            reference: self.reference.clone(),
            version: self.version,
            id: self.metadata.id.clone(),
            page_directory: self.page_directory.clone(),
            title: self.metadata.title.clone(),
        })
    }
}

/// The fresh root must belong to the exact sealed stage. Dependencies may
/// also be read through the retained, authorized pin.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::library) enum AppendedHistoryScope {
    StageRoot,
    Reachable,
}

pub(in crate::library) type AppendedHistoryReader<'a> =
    dyn FnMut(AppendedHistoryScope, &Value) -> Result<Vec<u8>> + 'a;

pub(in crate::library) fn read_appended_history_step(
    reference: &Value,
    read: &mut AppendedHistoryReader<'_>,
) -> Result<HistoryStep> {
    let reference = HistoryRef::from_wire(reference, STEP)?;
    let mut working = Working::default();
    let body = Body::open(&reference, &mut |r| read(AppendedHistoryScope::StageRoot, r), &mut working)?;
    decode_step(reference, body, &mut |r| read(AppendedHistoryScope::Reachable, r), working)
}

/// The caller must supply a reader fenced to an authenticated retained or
/// quarantined import source. This validates wire evidence for one step.
pub(in crate::library) fn read_retained_history_step(
    reference: &Value,
    read: &mut ScopedRecordReader<'_>,
) -> Result<HistoryStep> {
    let reference = HistoryRef::from_wire(reference, STEP)?;
    let mut working = Working::default();
    let body = Body::open(&reference, read, &mut working)?;
    decode_step(reference, body, read, working)
}

#[derive(Debug)]
struct StepHeader {
    version: u64,
    charge: u64,
    checkpoint_bytes: u64,
    page_count: u64,
    block_count: u64,
    added: u64,
    removed: u64,
    part_count: u64,
    guide_count: u64,
}

fn safe(value: u64, field: &str) -> Result<u64> {
    (value <= MAX_SAFE_INTEGER).then_some(value).ok_or_else(|| invalid(field))
}

impl StepHeader {
    fn read(body: &mut Body, read: &mut ScopedRecordReader<'_>) -> Result<Self> {
        let header = Self {
            version: safe(body.u64(read)?, "step version")?,
            charge: safe(body.u64(read)?, "step charge")?,
            checkpoint_bytes: safe(body.u64(read)?, "step checkpoint bytes")?,
            page_count: body.u32(read)?.into(),
            block_count: body.u32(read)?.into(),
            added: body.u32(read)?.into(),
            removed: body.u32(read)?.into(),
            part_count: body.u32(read)?.into(),
            guide_count: body.u32(read)?.into(),
        };
        if header.version == 0 || header.page_count > header.block_count
            || header.block_count > header.page_count * PAGE_VOLUME
            || header.added + header.removed > header.block_count
        {
            return Err(invalid("step counts or version"));
        }
        Ok(header)
    }

    fn geometry_bytes(&self) -> u64 {
        self.page_count * geometry::PAGE_ROW_BYTES as u64 + self.block_count * 6
    }
}

fn decode_step(
    reference: HistoryRef,
    mut body: Body,
    read: &mut ScopedRecordReader<'_>,
    mut working: Working,
) -> Result<HistoryStep> {
    let header = StepHeader::read(&mut body, read)?;
    metadata::reserve_rows(&body, &mut working, header.part_count, header.guide_count, header.geometry_bytes())?;
    geometry::reserve_counts(&header, &mut working)?;
    let metadata = metadata::read_step(&mut body, read, &header, &mut working)?;
    let (pages, order) = geometry::read_changes(&mut body, read, &header, &mut working)?;
    body.finish()?;
    Ok(HistoryStep { reference: reference.wire(), header, metadata, pages, order })
}

/// Verifies the history envelope and checkpoint metadata. Directory contents
/// must be checked before binding this record to a path.
pub(in crate::library) fn read_history_checkpoint(
    reference: &Value,
    read: &mut ScopedRecordReader<'_>,
) -> Result<HistoryCheckpoint> {
    let reference = HistoryRef::from_wire(reference, CHECKPOINT)?;
    let mut working = Working::default();
    let mut body = Body::open(&reference, read, &mut working)?;
    let version = safe(body.u64(read)?, "checkpoint version")?;
    let block_count = safe(body.u64(read)?, "checkpoint block count")?;
    let page_count = u64::from(body.u32(read)?);
    if page_count > block_count || block_count > page_count * PAGE_VOLUME {
        return Err(invalid("checkpoint counts"));
    }
    let part_count = u64::from(body.u32(read)?);
    let guide_count = u64::from(body.u32(read)?);
    let page_directory = HistoryRef::from_bytes(&body.fixed(read)?, 2)?.wire();
    metadata::reserve_rows(&body, &mut working, part_count, guide_count, 0)?;
    let metadata = metadata::read_checkpoint(&mut body, read, part_count, guide_count, &mut working)?;
    body.finish()?;
    Ok(HistoryCheckpoint {
        reference: reference.wire(), page_directory, version, block_count, page_count, metadata,
    })
}

mod body {
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};

    use super::{invalid, HistoryHash, Result, ScopedRecordReader, WORKING_BYTES};

    pub(super) const REF_BYTES: usize = 36;
    const MAX_RECORD_BYTES: usize = 4 * 1024 * 1024;
    const TAG_BYTES: usize = 2;
    const SLICE_BYTES: usize = 64 * 1024 - TAG_BYTES;
    const DIRECTORY_HEADER: usize = 42;

    #[derive(Default)]
    pub(super) struct Working {
        used: u64,
    }

    impl Working {
        pub(super) fn remaining(&self) -> u64 {
            WORKING_BYTES - self.used
        }

        pub(super) fn check(&self, bytes: u64, field: &str) -> Result<()> {
            if bytes > self.remaining() {
                return Err(format!("Project history {field} exceeds the 256 MiB working-set budget."));
            }
            Ok(())
        }

        pub(super) fn reserve(&mut self, bytes: u64, field: &str) -> Result<()> {
            self.check(bytes, field)?;
            self.used += bytes;
            Ok(())
        }
    }

    pub(super) fn hash_from_json(value: &Value) -> Result<HistoryHash> {
        fn digit(byte: u8) -> Result<u8> {
            match byte {
                b'0'..=b'9' => Ok(byte - b'0'),
                b'a'..=b'f' => Ok(byte - b'a' + 10),
                _ => Err(invalid("hash")),
            }
        }
        let text = value.as_str().filter(|text| text.len() == 64).ok_or_else(|| invalid("hash"))?;
        let mut hash = [0; 32];
        for (byte, pair) in hash.iter_mut().zip(text.as_bytes().chunks_exact(2)) {
            *byte = digit(pair[0])? << 4 | digit(pair[1])?;
        }
        Ok(hash)
    }

    #[derive(Debug)]
    pub(super) struct HistoryRef {
        kind: u16,
        pub(super) hash: HistoryHash,
        raw_bytes: usize,
    }

    impl HistoryRef {
        fn new(kind: u16, hash: HistoryHash, raw_bytes: u64) -> Result<Self> {
            if !(1..=MAX_RECORD_BYTES as u64).contains(&raw_bytes) {
                return Err(invalid("record reference length"));
            }
            Ok(Self { kind, hash, raw_bytes: raw_bytes as usize })
        }

        pub(super) fn from_wire(reference: &Value, kind: u16) -> Result<Self> {
            if !reference.as_object().is_some_and(|object| object.len() == 3)
                || reference["type"].as_u64() != Some(u64::from(kind))
            {
                return Err(invalid("record reference fields or type"));
            }
            let raw_bytes = reference["rawBytes"].as_u64().ok_or_else(|| invalid("record reference length"))?;
            Self::new(kind, hash_from_json(&reference["hash"])?, raw_bytes)
        }

        pub(super) fn from_bytes(raw: &[u8; REF_BYTES], kind: u16) -> Result<Self> {
            let (hash, length) = raw.split_at(32);
            Self::new(kind, hash.try_into().unwrap(), u32::from_le_bytes(length.try_into().unwrap()).into())
        }

        pub(super) fn wire(&self) -> Value {
            let mut hash = String::with_capacity(64);
            let hex = b"0123456789abcdef";
            for byte in self.hash {
                hash.push(char::from(hex[(byte >> 4) as usize]));
                hash.push(char::from(hex[(byte & 15) as usize]));
            }
            json!({ "type": self.kind, "hash": hash, "rawBytes": self.raw_bytes })
        }

        fn read(&self, read: &mut ScopedRecordReader<'_>) -> Result<Vec<u8>> {
            let raw = read(&self.wire())?;
            if raw.len() != self.raw_bytes {
                return Err(invalid("returned record length"));
            }
            let mut digest = Sha256::new();
            digest.update(b"VSREC1");
            digest.update(self.kind.to_le_bytes());
            digest.update(&raw);
            let hash: HistoryHash = digest.finalize().into();
            if hash != self.hash {
                return Err(invalid("typed record hash"));
            }
            Ok(raw)
        }
    }

    struct Shards {
        directory: Vec<u8>,
        kind: u16,
        next_ref: usize,
        digest: Sha256,
    }

    /// One logical body cursor. Slice references are verified on entry, including
    /// repeated hashes, and the ordered body digest is verified on exhaustion.
    pub(super) struct Body {
        shards: Option<Shards>,
        chunk: Vec<u8>,
        offset: usize,
        pub(super) remaining: u64,
    }

    impl Body {
        pub(super) fn open(
            reference: &HistoryRef,
            read: &mut ScopedRecordReader<'_>,
            working: &mut Working,
        ) -> Result<Self> {
            working.reserve(reference.raw_bytes as u64 + 512, "record envelope")?;
            let raw = reference.read(read)?;
            match raw.get(..TAG_BYTES) {
                Some([1, 0]) if raw.len() <= SLICE_BYTES + TAG_BYTES => Ok(Self {
                    remaining: (raw.len() - TAG_BYTES) as u64,
                    chunk: raw,
                    offset: TAG_BYTES,
                    shards: None,
                }),
                Some([1, 1]) if raw.len() >= DIRECTORY_HEADER => {
                    Self::sharded(raw, reference.kind, working)
                }
                _ => Err(invalid("record envelope version, kind or length")),
            }
        }

        fn sharded(raw: Vec<u8>, kind: u16, working: &mut Working) -> Result<Self> {
            let length = u64::from_le_bytes(raw[2..10].try_into().unwrap());
            // The bounded native result and metadata each cost at least their wire
            // size. Longer logical bodies cannot yield an admissible result.
            if length <= SLICE_BYTES as u64 || length > WORKING_BYTES {
                return Err(invalid("sharded body length"));
            }
            let slots = length.div_ceil(SLICE_BYTES as u64) as usize;
            if raw.len() != DIRECTORY_HEADER + slots * REF_BYTES {
                return Err(invalid("shard directory length"));
            }
            for (index, row) in raw[DIRECTORY_HEADER..].chunks_exact(REF_BYTES).enumerate() {
                let reference = HistoryRef::from_bytes(row.try_into().unwrap(), kind)?;
                let expected = (length as usize - index * SLICE_BYTES).min(SLICE_BYTES) + TAG_BYTES;
                if reference.raw_bytes != expected {
                    return Err(invalid("body slice length"));
                }
            }
            working.reserve(2 * (SLICE_BYTES + TAG_BYTES) as u64, "record slice buffers")?;
            Ok(Self {
                shards: Some(Shards { directory: raw, kind, next_ref: DIRECTORY_HEADER, digest: Sha256::new() }),
                chunk: Vec::new(),
                offset: 0,
                remaining: length,
            })
        }

        fn next_chunk(&mut self, read: &mut ScopedRecordReader<'_>) -> Result<()> {
            let shards = self.shards.as_mut().ok_or_else(|| invalid("truncated body"))?;
            let start = shards.next_ref;
            let end = start + REF_BYTES;
            let row = shards.directory.get(start..end).ok_or_else(|| invalid("missing body slice"))?;
            let reference = HistoryRef::from_bytes(row.try_into().unwrap(), shards.kind)?;
            let raw = reference.read(read)?;
            if raw[..TAG_BYTES] != [1, 2] {
                return Err(invalid("body slice version or kind"));
            }
            shards.digest.update(&raw[TAG_BYTES..]);
            shards.next_ref = end;
            self.chunk = raw;
            self.offset = TAG_BYTES;
            Ok(())
        }

        pub(super) fn take(&mut self, mut out: &mut [u8], read: &mut ScopedRecordReader<'_>) -> Result<()> {
            if out.len() as u64 > self.remaining {
                return Err(invalid("truncated body"));
            }
            while !out.is_empty() {
                if self.offset == self.chunk.len() {
                    self.next_chunk(read)?;
                }
                let count = out.len().min(self.chunk.len() - self.offset);
                out[..count].copy_from_slice(&self.chunk[self.offset..self.offset + count]);
                self.offset += count;
                self.remaining -= count as u64;
                out = &mut out[count..];
            }
            Ok(())
        }

        pub(super) fn fixed<const N: usize>(&mut self, read: &mut ScopedRecordReader<'_>) -> Result<[u8; N]> {
            let mut bytes = [0; N];
            self.take(&mut bytes, read)?;
            Ok(bytes)
        }

        pub(super) fn u32(&mut self, read: &mut ScopedRecordReader<'_>) -> Result<u32> {
            Ok(u32::from_le_bytes(self.fixed(read)?))
        }

        pub(super) fn u64(&mut self, read: &mut ScopedRecordReader<'_>) -> Result<u64> {
            Ok(u64::from_le_bytes(self.fixed(read)?))
        }

        pub(super) fn finish(self) -> Result<()> {
            if self.remaining != 0 || self.offset != self.chunk.len() {
                return Err(invalid("unexpected body tail"));
            }
            if let Some(shards) = self.shards {
                let hash: HistoryHash = shards.digest.finalize().into();
                if shards.next_ref != shards.directory.len() || shards.directory[10..DIRECTORY_HEADER] != hash {
                    return Err(invalid("ordered slice digest or tail"));
                }
            }
            Ok(())
        }
    }
}

mod geometry {
    use std::collections::HashSet;
    use std::mem::size_of;

    use serde_json::Value;

    use super::body::{Body, HistoryRef, Working, REF_BYTES};
    use super::{
        invalid, pages, DecodedPage, HistoryOrderCell, HistoryPageChange, HistoryPageKind,
        HistoryPageSide, PageCells, Result, ScopedRecordReader, StepHeader, MAX_SAFE_INTEGER, PAGE_VOLUME,
    };

    pub(super) const PAGE_ROW_BYTES: usize = 25 + 2 * REF_BYTES;
    const MIN_PAGE_COORD: i64 = (-(MAX_SAFE_INTEGER as i64)).div_euclid(16);
    const MAX_PAGE_COORD: i64 = MAX_SAFE_INTEGER as i64 / 16;
    const PAGE_SCRATCH: u64 = 32 * 1024 * 1024;
    const ORDER_ROW_BYTES: usize = 6;
    const ORDER_BATCH: usize = 4096;

    impl HistoryPageSide {
        pub(in crate::library) fn reference(&self) -> Value {
            self.reference.wire()
        }

        pub(in crate::library) fn non_empty_count(&self) -> usize {
            self.non_empty_count
        }

        /// None denotes air. Indices use the page codec's X-fastest order.
        pub(in crate::library) fn state_at(&self, index: u16) -> Option<&str> {
            if u64::from(index) >= PAGE_VOLUME {
                return None;
            }
            let id = match &self.cells {
                PageCells::Uniform(id) => *id,
                PageCells::Sparse(rows) => {
                    let offset = rows.binary_search_by_key(&index, |&(local_index, _)| local_index).ok()?;
                    rows[offset].1
                }
                PageCells::Dense8(ids) => u16::from(ids[usize::from(index)]),
                PageCells::Dense16(ids) => ids[usize::from(index)],
            };
            id.checked_sub(1).map(|slot| self.palette[usize::from(slot)].as_str())
        }

        pub(in crate::library) fn entity_at(&self, index: u16) -> Option<&[u8]> {
            let offset = self.entities.binary_search_by_key(&index, |&(local_index, _)| local_index).ok()?;
            Some(&self.entities[offset].1)
        }

        pub(in crate::library) fn entities(&self) -> impl ExactSizeIterator<Item = (u16, &[u8])> + '_ {
            self.entities.iter().map(|(index, bytes)| (*index, bytes.as_slice()))
        }
    }

    fn cell_position(coords: [i64; 3], index: u16) -> [i64; 3] {
        [
            coords[0] * 16 + i64::from(index & 15),
            coords[1] * 16 + i64::from(index >> 8),
            coords[2] * 16 + i64::from((index >> 4) & 15),
        ]
    }

    impl HistoryPageChange {
        pub(in crate::library) fn position(&self, local_index: u16) -> Option<[i64; 3]> {
            if u64::from(local_index) >= PAGE_VOLUME {
                return None;
            }
            let position = cell_position(self.coords, local_index);
            position.iter().all(|axis| axis.unsigned_abs() <= MAX_SAFE_INTEGER).then_some(position)
        }
    }

    pub(super) fn check_occupied_coords(coords: [i64; 3], page: &DecodedPage) -> Result<()> {
        if coords.contains(&MIN_PAGE_COORD) {
            for (index, id) in page.state_ids().iter().enumerate() {
                if *id != 0 && cell_position(coords, index as u16).contains(&(-(MAX_SAFE_INTEGER as i64) - 1)) {
                    return Err(invalid("unsafe cell position"));
                }
            }
        }
        Ok(())
    }

    struct PageRow {
        coords: [i64; 3],
        kind: HistoryPageKind,
        before: Option<HistoryRef>,
        after: Option<HistoryRef>,
    }

    fn optional_ref(raw: &[u8; REF_BYTES]) -> Result<Option<HistoryRef>> {
        if raw.iter().all(|byte| *byte == 0) { Ok(None) } else { HistoryRef::from_bytes(raw, 3).map(Some) }
    }

    impl PageRow {
        fn read(body: &mut Body, read: &mut ScopedRecordReader<'_>) -> Result<Self> {
            let raw = body.fixed::<PAGE_ROW_BYTES>(read)?;
            let coords = std::array::from_fn(|axis| i64::from_le_bytes(raw[axis * 8..axis * 8 + 8].try_into().unwrap()));
            if !coords.iter().all(|coord| (MIN_PAGE_COORD..=MAX_PAGE_COORD).contains(coord)) {
                return Err(invalid("step page coordinate"));
            }
            let kind = match raw[24] {
                0 => HistoryPageKind::Sparse,
                1 => HistoryPageKind::Dense,
                _ => return Err(invalid("step page kind")),
            };
            let before = optional_ref(raw[25..25 + REF_BYTES].try_into().unwrap())?;
            let after = optional_ref(raw[25 + REF_BYTES..].try_into().unwrap())?;
            if before.as_ref().map(|r| r.hash) == after.as_ref().map(|r| r.hash) {
                return Err(invalid("step page references"));
            }
            Ok(Self { coords, kind, before, after })
        }
    }

    fn pack_cells(page: &DecodedPage) -> PageCells {
        let ids = page.state_ids();
        let count = page.non_empty_count();
        let palette_size = page.palette().len();
        if count == ids.len() && palette_size == 1 {
            PageCells::Uniform(1)
        } else if count * 4 <= ids.len() * if palette_size <= 255 { 1 } else { 2 } {
            let mut rows = Vec::with_capacity(count);
            rows.extend(ids.iter().enumerate().filter_map(|(index, &id)| (id != 0).then_some((index as u16, id))));
            PageCells::Sparse(rows)
        } else if palette_size <= 255 {
            PageCells::Dense8(ids.iter().map(|&id| id as u8).collect())
        } else {
            PageCells::Dense16(ids.to_vec())
        }
    }

    fn side_cost(page: &DecodedPage) -> u64 {
        let palette = page.palette().iter().map(|s| size_of::<String>() + s.len()).sum::<usize>();
        let entities = page.entity_count() * size_of::<(u16, Vec<u8>)>() + page.entity_bytes();
        let count = page.non_empty_count();
        let cells = if count == PAGE_VOLUME as usize && page.palette().len() == 1 {
            0
        } else {
            (4 * count).min(page.state_ids().len() * if page.palette().len() <= 255 { 1 } else { 2 })
        };
        (palette + entities + cells) as u64
    }

    fn read_side(
        reference: Option<HistoryRef>,
        coords: [i64; 3],
        read: &mut ScopedRecordReader<'_>,
        working: &mut Working,
    ) -> Result<Option<HistoryPageSide>> {
        let Some(reference) = reference else { return Ok(None) };
        // The shared reader bounds all native page, dictionary and BE scratch.
        // Check overlap with both previously retained sides and this conversion.
        working.check(PAGE_SCRATCH, "page decoding")?;
        let page = pages::read_page(&reference.wire(), read)?;
        check_occupied_coords(coords, &page)?;
        let cost = side_cost(&page);
        working.check(PAGE_SCRATCH + cost, "page conversion")?;
        working.reserve(cost, "retained page sides")?;
        Ok(Some(HistoryPageSide {
            reference,
            cells: pack_cells(&page),
            palette: page.palette().to_vec(),
            entities: page.entities().map(|(index, raw)| (index as u16, raw.to_vec())).collect(),
            non_empty_count: page.non_empty_count(),
        }))
    }

    #[derive(Default)]
    struct Counts {
        changed: u64,
        added: u64,
        removed: u64,
    }

    impl Counts {
        fn add(&mut self, before: bool, after: bool, header: &StepHeader) -> Result<()> {
            self.changed += 1;
            self.added += (!before) as u64;
            self.removed += (!after) as u64;
            if self.changed > header.block_count || self.added > header.added || self.removed > header.removed {
                return Err(invalid("step change counts"));
            }
            Ok(())
        }

        fn check(&self, header: &StepHeader) -> Result<()> {
            if self.changed != header.block_count || self.added != header.added || self.removed != header.removed {
                return Err(invalid("step change counts"));
            }
            Ok(())
        }
    }

    fn inspect_page(
        page: &mut HistoryPageChange,
        counts: &mut Counts,
        header: &StepHeader,
    ) -> Result<()> {
        for index in 0..PAGE_VOLUME as u16 {
            let from = page.before.as_ref().and_then(|side| side.state_at(index));
            let to = page.after.as_ref().and_then(|side| side.state_at(index));
            if from.is_none() && to.is_none() {
                continue;
            }
            let before_entity = page.before.as_ref().and_then(|side| side.entity_at(index));
            let after_entity = page.after.as_ref().and_then(|side| side.entity_at(index));
            if from == to && before_entity == after_entity {
                if page.kind == HistoryPageKind::Sparse {
                    return Err(invalid("unchanged sparse cell"));
                }
                continue;
            }
            counts.add(from.is_some(), to.is_some(), header)?;
            page.changed_indices.push(index);
        }
        if page.changed_indices.is_empty() {
            return Err(invalid("empty page change"));
        }
        Ok(())
    }

    pub(super) fn reserve_counts(header: &StepHeader, working: &mut Working) -> Result<()> {
        working.reserve(
            header.page_count * (size_of::<HistoryPageChange>() as u64 + 160)
                + header.block_count * (size_of::<HistoryOrderCell>() as u64 + 8)
                + header.block_count.min(ORDER_BATCH as u64) * ORDER_ROW_BYTES as u64,
            "page and cell order counts",
        )
    }

    fn read_order(
        body: &mut Body,
        read: &mut ScopedRecordReader<'_>,
        pages: &[HistoryPageChange],
        count: usize,
    ) -> Result<Vec<HistoryOrderCell>> {
        let mut order = Vec::with_capacity(count);
        let mut seen: Vec<_> = pages.iter().map(|page| vec![0u8; page.changed_indices.len().div_ceil(8)]).collect();
        let mut batch = vec![0; ORDER_BATCH.min(count) * ORDER_ROW_BYTES];
        while order.len() < count {
            let bytes = ORDER_BATCH.min(count - order.len()) * ORDER_ROW_BYTES;
            body.take(&mut batch[..bytes], read)?;
            for row in batch[..bytes].chunks_exact(ORDER_ROW_BYTES) {
                let page_ordinal = u32::from_le_bytes(row[..4].try_into().unwrap());
                let local_index = u16::from_le_bytes(row[4..].try_into().unwrap());
                let ordinal = page_ordinal as usize;
                let page = pages.get(ordinal).ok_or_else(|| invalid("order page ordinal"))?;
                let slot = page.changed_indices.binary_search(&local_index).map_err(|_| invalid("unchanged order cell"))?;
                let byte = &mut seen[ordinal][slot / 8];
                let bit = 1 << (slot % 8);
                if *byte & bit != 0 {
                    return Err(invalid("duplicate order cell"));
                }
                *byte |= bit;
                order.push(HistoryOrderCell { page_ordinal, local_index });
            }
        }
        Ok(order)
    }

    pub(super) fn read_changes(
        body: &mut Body,
        read: &mut ScopedRecordReader<'_>,
        header: &StepHeader,
        working: &mut Working,
    ) -> Result<(Vec<HistoryPageChange>, Vec<HistoryOrderCell>)> {
        if body.remaining != header.geometry_bytes() {
            return Err(invalid("page or order byte count"));
        }
        let count = header.page_count as usize;
        let mut keys = HashSet::with_capacity(count);
        let mut pages = Vec::with_capacity(count);
        let mut counts = Counts::default();
        for _ in 0..count {
            let row = PageRow::read(body, read)?;
            if !keys.insert(row.coords) {
                return Err(invalid("duplicate step page coordinate"));
            }
            let mut page = HistoryPageChange {
                coords: row.coords,
                kind: row.kind,
                before: read_side(row.before, row.coords, read, working)?,
                after: read_side(row.after, row.coords, read, working)?,
                changed_indices: Vec::new(),
            };
            inspect_page(&mut page, &mut counts, header)?;
            pages.push(page);
        }
        counts.check(header)?;
        let order = read_order(body, read, &pages, header.block_count as usize)?;
        Ok((pages, order))
    }
}

mod metadata {
    use std::collections::{HashMap, HashSet};
    use std::mem::size_of;

    use serde_json::Value;

    use crate::library::project_store::canonical::parse_canonical_json;
    use super::body::{hash_from_json, Body, Working};
    use super::{
        invalid, HistoryAuthor, HistoryBox, HistoryCheckpointMetadata, HistoryEntry, HistoryGuideParent,
        HistoryPart, HistoryPartDelta, HistoryRetitle, HistoryStepMetadata, HistoryTitleDelta,
        HistoryWorkflowDelta, Result, ScopedRecordReader, StepHeader, MAX_SAFE_INTEGER,
    };

    const MAX_JSON_BYTES: u64 = 32 * 1024 * 1024;

    pub(super) fn reserve_rows(
        body: &Body,
        working: &mut Working,
        parts: u64,
        guides: u64,
        geometry: u64,
    ) -> Result<()> {
        if (parts + guides + 1) * 5 + geometry > body.remaining {
            return Err(invalid("metadata or geometry byte count"));
        }
        working.reserve(
            parts * (size_of::<HistoryPartDelta>() as u64 + 96)
                + guides * (size_of::<HistoryGuideParent>() as u64 + 176),
            "metadata row counts",
        )
    }

    fn parse_cost(raw: &[u8]) -> u64 {
        let mut cost = 2 * raw.len() as u64;
        let mut bytes = raw.iter().copied();
        let mut quoted = false;
        while let Some(byte) = bytes.next() {
            match byte {
                b'"' => quoted = !quoted,
                b'\\' if quoted => { bytes.next(); }
                b'{' if !quoted => cost += 704,
                b'[' if !quoted => cost += 64,
                b',' | b':' if !quoted => cost += 40,
                _ => {}
            }
        }
        cost
    }

    fn read_json(body: &mut Body, read: &mut ScopedRecordReader<'_>, working: &mut Working) -> Result<Value> {
        let length = u64::from(body.u32(read)?);
        if length == 0 || length > MAX_JSON_BYTES || length > body.remaining {
            return Err(invalid("JSON field length"));
        }
        // Charge the joined field and typed output, then price the native JSON
        // maps and arrays before parsing. Parser workspace is reused per field.
        working.reserve(4 * length, "metadata payload")?;
        let mut bytes = vec![0; length as usize];
        body.take(&mut bytes, read)?;
        working.check(parse_cost(&bytes), "metadata parsing")?;
        parse_canonical_json(&bytes)
    }

    fn fields(value: &Value, required: &[&str], optional: &[&str], label: &str) -> Result<()> {
        if value.as_object().is_some_and(|object| {
            required.iter().all(|key| object.contains_key(*key))
                && object.keys().all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
        }) {
            Ok(())
        } else {
            Err(invalid(label))
        }
    }

    fn js_whitespace(ch: char) -> bool {
        matches!(ch, '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    }

    fn text(value: &Value, limit: usize, allow_blank: bool) -> Result<&str> {
        value.as_str().filter(|s| {
            (allow_blank || !s.trim_matches(js_whitespace).is_empty())
                && (limit == usize::MAX || s.encode_utf16().take(limit + 1).count() <= limit)
        }).ok_or_else(|| invalid("metadata text"))
    }

    fn identity(value: &Value) -> Result<String> {
        Ok(text(value, usize::MAX, false)?.to_owned())
    }

    fn optional_text(value: Option<&Value>, limit: usize, allow_blank: bool) -> Result<Option<String>> {
        value.map(|v| text(v, limit, allow_blank).map(str::to_owned)).transpose()
    }

    fn nullable<T>(value: &Value, decode: impl FnOnce(&Value) -> Result<T>) -> Result<Option<T>> {
        if value.is_null() { Ok(None) } else { decode(value).map(Some) }
    }

    fn title(value: &Value) -> Result<String> {
        Ok(text(value, 1024, false)?.to_owned())
    }

    fn tuple<const N: usize>(value: &Value) -> Result<&[Value; N]> {
        value.as_array().and_then(|items| items.as_slice().try_into().ok())
            .ok_or_else(|| invalid("metadata tuple"))
    }

    fn entry(value: &Value) -> Result<HistoryEntry> {
        fields(value, &[], &["id", "label", "marker", "author", "time", "title"], "entry fields")?;
        let author = match value.get("author") {
            None => None,
            Some(v) if v == "agent" => Some(HistoryAuthor::Agent),
            Some(v) if v == "user" => Some(HistoryAuthor::User),
            _ => return Err(invalid("entry author")),
        };
        let time = value.get("time").map(|v| {
            v.as_u64().filter(|time| *time <= MAX_SAFE_INTEGER).ok_or_else(|| invalid("entry time"))
        }).transpose()?;
        let retitle = value.get("title").map(|v| {
            fields(v, &["before", "after"], &[], "entry title fields")?;
            let before = title(&v["before"])?;
            let after = title(&v["after"])?;
            if before == after {
                return Err(invalid("entry title delta"));
            }
            Ok(HistoryRetitle { before, after })
        }).transpose()?;
        Ok(HistoryEntry {
            id: optional_text(value.get("id"), 256, false)?,
            label: optional_text(value.get("label"), 1024, false)?,
            marker: optional_text(value.get("marker"), 256, false)?,
            author,
            time,
            title: retitle,
        })
    }

    fn position(value: &Value) -> Result<[i64; 3]> {
        fields(value, &["x", "y", "z"], &[], "part position fields")?;
        let axis = |key| value[key].as_i64().filter(|n| n.unsigned_abs() <= MAX_SAFE_INTEGER)
            .ok_or_else(|| invalid("part position integer"));
        Ok([axis("x")?, axis("y")?, axis("z")?])
    }

    fn part_box(value: &Value) -> Result<HistoryBox> {
        let bounds = HistoryBox { min: position(&value["min"])?, max: position(&value["max"])? };
        if !contains(&bounds, bounds.min) {
            return Err(invalid("part bounds"));
        }
        Ok(bounds)
    }

    fn contains(bounds: &HistoryBox, position: [i64; 3]) -> bool {
        (0..3).all(|i| (bounds.min[i]..=bounds.max[i]).contains(&position[i]))
    }

    fn part_array<T>(
        value: Option<&Value>,
        limit: usize,
        decode: impl FnMut(&Value) -> Result<T>,
    ) -> Result<Option<Vec<T>>> {
        value.map(|v| {
            let items = v.as_array().filter(|items| items.len() <= limit).ok_or_else(|| invalid("part array length"))?;
            items.iter().map(decode).collect()
        }).transpose()
    }

    fn block_filter(value: &Value) -> Result<String> {
        let state = text(value, 512, false)?;
        let name_byte = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_.-".contains(&byte);
        if !state.split_once(':').is_some_and(|(namespace, path)| {
            !namespace.is_empty() && !path.is_empty() && namespace.bytes().all(name_byte)
                && path.bytes().all(|byte| name_byte(byte) || byte == b'/')
        }) {
            return Err(invalid("part block filter"));
        }
        Ok(state.to_owned())
    }

    fn part(value: &Value) -> Result<HistoryPart> {
        fields(value, &["id", "name", "min", "max"],
            &["manual", "parent", "group", "note", "boxes", "cells", "blocks"], "part fields")?;
        let id = text(&value["id"], 256, false)?.to_owned();
        let name = text(&value["name"], 256, false)?.to_owned();
        let bounds = part_box(value)?;
        let parent = optional_text(value.get("parent"), 256, false)?;
        if parent.as_deref() == Some(id.as_str()) {
            return Err(invalid("part parent cycle"));
        }
        let manual = match value.get("manual") {
            None => false,
            Some(Value::Bool(true)) => true,
            _ => return Err(invalid("part source")),
        };
        let boxes = part_array(value.get("boxes"), 64, |v| {
            fields(v, &["min", "max"], &[], "part box fields")?;
            let row = part_box(v)?;
            if !contains(&bounds, row.min) || !contains(&bounds, row.max) {
                return Err(invalid("part box outside bounds"));
            }
            Ok(row)
        })?;
        let cells = part_array(value.get("cells"), 200_000, |v| {
            let row = position(v)?;
            if !contains(&bounds, row) {
                return Err(invalid("part cell outside bounds"));
            }
            Ok(row)
        })?;
        if manual && boxes.as_ref().is_none_or(Vec::is_empty) && cells.as_ref().is_none_or(Vec::is_empty) {
            return Err(invalid("manual part without geometry"));
        }
        let blocks = part_array(value.get("blocks"), 64, block_filter)?;
        if let Some(blocks) = &blocks {
            if blocks.is_empty() {
                return Err(invalid("empty part block filter"));
            }
            check_unique(blocks, String::as_str, "duplicate part block filter")?;
        }
        Ok(HistoryPart {
            id, name, bounds, manual, parent,
            group: optional_text(value.get("group"), 48, false)?,
            note: optional_text(value.get("note"), 300, true)?,
            boxes, cells, blocks,
        })
    }

    fn part_delta(value: &Value) -> Result<HistoryPartDelta> {
        let [id, before, after] = tuple(value)?;
        let id = identity(id)?;
        let before = nullable(before, part)?;
        let after = nullable(after, part)?;
        if before == after || before.iter().chain(after.iter()).any(|side| side.id != id) {
            return Err(invalid("part delta"));
        }
        Ok(HistoryPartDelta { id, before, after })
    }

    fn guide(value: &Value) -> Result<HistoryGuideParent> {
        let [id, parent] = tuple(value)?;
        let id = identity(id)?;
        let parent = nullable(parent, identity)?;
        if parent.as_deref() == Some(id.as_str()) {
            return Err(invalid("guide parent cycle"));
        }
        Ok(HistoryGuideParent { id, parent })
    }

    fn working_list<T>(
        body: &mut Body,
        read: &mut ScopedRecordReader<'_>,
        working: &mut Working,
        count: u64,
        decode: fn(&Value) -> Result<T>,
        key: impl Fn(&T) -> &str,
    ) -> Result<Vec<T>> {
        if count > body.remaining / 5 {
            return Err(invalid("metadata list length"));
        }
        let mut rows = Vec::with_capacity(count as usize);
        for _ in 0..count {
            rows.push(decode(&read_json(body, read, working)?)?);
        }
        check_unique(&rows, key, "duplicate metadata identity")?;
        Ok(rows)
    }

    fn check_unique<T>(rows: &[T], key: impl Fn(&T) -> &str, field: &str) -> Result<()> {
        let mut seen = HashSet::with_capacity(rows.len());
        if rows.iter().all(|row| seen.insert(key(row))) {
            Ok(())
        } else {
            Err(invalid(field))
        }
    }

    fn workflow(value: &Value) -> Result<HistoryWorkflowDelta> {
        fields(value, &["before", "after"], &[], "workflow hash fields")?;
        let before = hash_from_json(&value["before"])?;
        let after = hash_from_json(&value["after"])?;
        if before == after {
            return Err(invalid("empty workflow delta"));
        }
        Ok(HistoryWorkflowDelta { before, after })
    }

    fn step_title(value: &Value, current: Option<&HistoryEntry>) -> Result<Option<HistoryTitleDelta>> {
        let expected = current.and_then(|entry| entry.title.as_ref()).map(|title| &title.after);
        if let Some(after) = expected {
            let [before, wire_after] = tuple(value)?;
            if wire_after.as_str() != Some(after.as_str()) {
                return Err(invalid("entry title delta"));
            }
            return Ok(Some(HistoryTitleDelta { before: nullable(before, title)?, after: after.clone() }));
        }
        if !value.is_null() {
            return Err(invalid("title delta without entry title"));
        }
        Ok(None)
    }

    pub(super) fn read_step(
        body: &mut Body,
        read: &mut ScopedRecordReader<'_>,
        header: &StepHeader,
        working: &mut Working,
    ) -> Result<HistoryStepMetadata> {
        let info = read_json(body, read, working)?;
        fields(&info, &["id", "parentId", "entry", "previousEntry", "title"], &["workflow"], "step metadata fields")?;
        let id = identity(&info["id"])?;
        let parent_id = identity(&info["parentId"])?;
        if id == parent_id {
            return Err(invalid("step parent cycle"));
        }
        let current = nullable(&info["entry"], entry)?;
        let previous_entry = nullable(&info["previousEntry"], entry)?;
        let title = step_title(&info["title"], current.as_ref())?;
        let workflow = info.get("workflow").map(workflow).transpose()?;
        drop(info);
        if header.guide_count != 0 && workflow.is_none() {
            return Err(invalid("guide parents without workflow delta"));
        }
        if header.block_count == 0 && header.part_count == 0 && workflow.is_none()
            && !current.as_ref().is_some_and(|entry| entry.marker.is_some() || entry.title.is_some())
        {
            return Err(invalid("empty step"));
        }
        let parts = working_list(body, read, working, header.part_count, part_delta, |row| &row.id)?;
        let guide_parents = working_list(body, read, working, header.guide_count, guide, |row| &row.id)?;
        check_guide_registry(&guide_parents, false)?;
        Ok(HistoryStepMetadata { id, parent_id, entry: current, previous_entry, title, parts, guide_parents, workflow })
    }

    fn check_guide_registry(rows: &[HistoryGuideParent], complete: bool) -> Result<()> {
        let indices: HashMap<_, _> = rows.iter().enumerate()
            .map(|(i, row)| (row.id.as_str(), i)).collect();
        let mut marks = vec![0_u8; rows.len()];
        let mut chain = Vec::new();
        for start in 0..rows.len() {
            let mut at = Some(start);
            while let Some(index) = at {
                match marks[index] {
                    2 => break,
                    1 => return Err(invalid("guide parent cycle")),
                    _ => {}
                }
                marks[index] = 1;
                chain.push(index);
                let Some(parent) = rows[index].parent.as_deref() else { break };
                at = indices.get(parent).copied();
                if complete && at.is_none() {
                    return Err(invalid("checkpoint guide parent missing"));
                }
            }
            for index in chain.drain(..) {
                marks[index] = 2;
            }
        }
        Ok(())
    }

    pub(super) fn read_checkpoint(
        body: &mut Body,
        read: &mut ScopedRecordReader<'_>,
        part_count: u64,
        guide_count: u64,
        working: &mut Working,
    ) -> Result<HistoryCheckpointMetadata> {
        let info = read_json(body, read, working)?;
        fields(&info, &["id", "entry", "title", "workflow"], &[], "checkpoint metadata fields")?;
        let id = identity(&info["id"])?;
        let entry = nullable(&info["entry"], entry)?;
        let title = nullable(&info["title"], title)?;
        let workflow = hash_from_json(&info["workflow"])?;
        drop(info);
        let parts = working_list(body, read, working, part_count, part, |part| &part.id)?;
        let guide_parents = working_list(body, read, working, guide_count, guide, |row| &row.id)?;
        check_guide_registry(&guide_parents, true)?;
        Ok(HistoryCheckpointMetadata { id, entry, title, workflow, parts, guide_parents })
    }
}
