//! Canonical local page records. The caller supplies a resolver fenced to its
//! authorized pin, stage or traversal. A content address carries no authority.

use std::collections::HashSet;
use std::mem::size_of;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const PAGE_VOLUME: usize = 4096;
const AIR: &str = "minecraft:air";
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;
const MIN_PAGE_COORD: i64 = (-MAX_SAFE_INTEGER).div_euclid(16);
const MAX_PAGE_COORD: i64 = MAX_SAFE_INTEGER.div_euclid(16);
const MIB: usize = 1024 * 1024;
const MAX_RECORD_BYTES: usize = 4 * MIB;
const MAX_DIRECTORY_BODY: usize = 128 * MIB;
const PAGE_BUDGET: usize = 32 * MIB;
const MAX_STATE_CODE_UNITS: usize = (1 << 28) - 16;
const CHUNK_BYTES: usize = MAX_RECORD_BYTES - 1;
const REF_BYTES: usize = 36;
const SHARD_ROOT_BYTES: usize = 41;
const DIRECTORY_ROW_BYTES: usize = 24 + REF_BYTES;
const PAGE_HEADER_BYTES: usize = 5 + REF_BYTES;
const ENTITY_ROW_BYTES: usize = 2 + REF_BYTES;

type ReadResult<T> = Result<T, String>;
pub(in crate::library) type ScopedRecordReader<'a> = dyn FnMut(&Value) -> Result<Vec<u8>, String> + 'a;
pub(in crate::library) type DirectoryVisitor<'a> =
    dyn FnMut([i64; 3], &Value, &mut ScopedRecordReader<'_>) -> Result<(), String> + 'a;

fn invalid(field: &str) -> String {
    format!("Invalid project page {field}.")
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u16)]
enum RecordType {
    Directory = 2,
    Page = 3,
    Dictionary = 4,
    BlockEntity = 5,
}

struct TypedRef {
    kind: RecordType,
    hash: [u8; 32],
    raw_bytes: usize,
}

impl TypedRef {
    fn new(kind: RecordType, hash: [u8; 32], raw_bytes: usize) -> ReadResult<Self> {
        let valid_length = match kind {
            RecordType::BlockEntity => 4..=MIB,
            _ => 1..=MAX_RECORD_BYTES,
        };
        if !valid_length.contains(&raw_bytes) {
            return Err(invalid("reference raw length"));
        }
        Ok(Self {
            kind,
            hash,
            raw_bytes,
        })
    }

    fn from_wire(value: &Value, kind: RecordType) -> ReadResult<Self> {
        let valid_fields = value.as_object().is_some_and(|object| object.len() == 3);
        if !valid_fields || value["type"].as_f64() != Some(f64::from(kind as u16)) {
            return Err(invalid("reference fields or type"));
        }
        let hash = value["hash"]
            .as_str()
            .and_then(parse_hash)
            .ok_or_else(|| invalid("reference hash"))?;
        let length = value["rawBytes"]
            .as_f64()
            .filter(|n| n.fract() == 0.0 && *n >= 1.0 && *n <= MAX_RECORD_BYTES as f64)
            .ok_or_else(|| invalid("reference raw length"))?;
        Self::new(kind, hash, length as usize)
    }

    fn from_bytes(raw: &[u8], offset: usize, kind: RecordType) -> ReadResult<Self> {
        Self::new(
            kind,
            fixed(raw, offset)?,
            u32::from_le_bytes(fixed(raw, offset + 32)?) as usize,
        )
    }

    fn wire(&self) -> Value {
        let digits = b"0123456789abcdef";
        let mut hash = String::with_capacity(64);
        for byte in self.hash {
            hash.push(char::from(digits[(byte >> 4) as usize]));
            hash.push(char::from(digits[(byte & 15) as usize]));
        }
        json!({ "type": self.kind as u16, "hash": hash, "rawBytes": self.raw_bytes })
    }

    fn read(&self, read: &mut ScopedRecordReader<'_>) -> ReadResult<Vec<u8>> {
        let raw = read(&self.wire())?;
        if raw.len() != self.raw_bytes {
            return Err(invalid("returned record length"));
        }
        let mut digest = Sha256::new();
        digest.update(b"VSREC1");
        digest.update((self.kind as u16).to_le_bytes());
        digest.update(&raw);
        let actual: [u8; 32] = digest.finalize().into();
        if actual != self.hash {
            return Err(invalid("typed record hash"));
        }
        Ok(raw)
    }
}

fn parse_hash(text: &str) -> Option<[u8; 32]> {
    fn digit(value: u8) -> Option<u8> {
        match value {
            b'0'..=b'9' => Some(value - b'0'),
            b'a'..=b'f' => Some(value - b'a' + 10),
            _ => None,
        }
    }
    if text.len() != 64 {
        return None;
    }
    let mut hash = [0; 32];
    for (byte, pair) in hash.iter_mut().zip(text.as_bytes().chunks_exact(2)) {
        *byte = (digit(pair[0])? << 4) | digit(pair[1])?;
    }
    Some(hash)
}

fn fixed<const N: usize>(bytes: &[u8], offset: usize) -> ReadResult<[u8; N]> {
    bytes
        .get(offset..)
        .and_then(|rest| rest.first_chunk::<N>())
        .copied()
        .ok_or_else(|| invalid("truncated bytes"))
}

struct Shards {
    root: Vec<u8>,
    kind: RecordType,
    next_ref: usize,
    digest: Sha256,
}

/// A logical body cursor retains one slice. Reads that straddle a slice boundary
/// fill the same destination and hash each slice's body exactly once, on entry.
struct Body {
    shards: Option<Shards>,
    chunk: Vec<u8>,
    offset: usize,
    remaining: usize,
}

impl Body {
    fn open(
        reference: &TypedRef,
        read: &mut ScopedRecordReader<'_>,
        max_length: usize,
        check_size: impl FnOnce(usize) -> ReadResult<()>,
    ) -> ReadResult<Self> {
        let raw = reference.read(read)?;
        if raw[0] == 0 {
            let length = raw.len() - 1;
            if length > max_length {
                return Err(invalid("inline logical body length"));
            }
            check_size(length)?;
            return Ok(Self {
                shards: None,
                chunk: raw,
                offset: 1,
                remaining: length,
            });
        }
        if raw[0] != 1 || raw.len() < SHARD_ROOT_BYTES {
            return Err(invalid("logical body kind or header"));
        }
        let length = u64::from_le_bytes(fixed(&raw, 1)?);
        if length <= CHUNK_BYTES as u64 || length > max_length as u64 {
            return Err(invalid("sharded logical body length"));
        }
        let length = length as usize;
        check_size(length)?;
        let count = length.div_ceil(CHUNK_BYTES);
        if raw.len() != SHARD_ROOT_BYTES + count * REF_BYTES {
            return Err(invalid("shard reference count"));
        }
        for index in 0..count {
            let offset = SHARD_ROOT_BYTES + index * REF_BYTES;
            let next = TypedRef::from_bytes(&raw, offset, reference.kind)?;
            if next.raw_bytes != 1 + CHUNK_BYTES.min(length - index * CHUNK_BYTES) {
                return Err(invalid("shard reference length"));
            }
        }
        Ok(Self {
            shards: Some(Shards {
                root: raw,
                kind: reference.kind,
                next_ref: SHARD_ROOT_BYTES,
                digest: Sha256::new(),
            }),
            chunk: Vec::new(),
            offset: 0,
            remaining: length,
        })
    }

    fn next_chunk(&mut self, read: &mut ScopedRecordReader<'_>) -> ReadResult<()> {
        let shards = self
            .shards
            .as_mut()
            .ok_or_else(|| invalid("missing logical body chunk"))?;
        let reference = TypedRef::from_bytes(&shards.root, shards.next_ref, shards.kind)?;
        self.chunk = Vec::new();
        let raw = reference.read(read)?;
        if raw[0] != 2 {
            return Err(invalid("logical shard kind"));
        }
        shards.digest.update(&raw[1..]);
        shards.next_ref += REF_BYTES;
        self.chunk = raw;
        self.offset = 1;
        Ok(())
    }

    fn take(&mut self, mut out: &mut [u8], read: &mut ScopedRecordReader<'_>) -> ReadResult<()> {
        if out.len() > self.remaining {
            return Err(invalid("truncated logical body"));
        }
        self.remaining -= out.len();
        while !out.is_empty() {
            if self.offset == self.chunk.len() {
                self.next_chunk(read)?;
            }
            let size = out.len().min(self.chunk.len() - self.offset);
            out[..size].copy_from_slice(&self.chunk[self.offset..self.offset + size]);
            self.offset += size;
            out = &mut out[size..];
        }
        Ok(())
    }

    fn bytes<const N: usize>(&mut self, read: &mut ScopedRecordReader<'_>) -> ReadResult<[u8; N]> {
        let mut bytes = [0; N];
        self.take(&mut bytes, read)?;
        Ok(bytes)
    }

    fn finish(self) -> ReadResult<()> {
        if self.remaining != 0 || self.offset != self.chunk.len() {
            return Err(invalid("trailing logical body bytes"));
        }
        if let Some(shards) = self.shards {
            let actual: [u8; 32] = shards.digest.finalize().into();
            if shards.next_ref != shards.root.len() || actual != fixed::<32>(&shards.root, 9)? {
                return Err(invalid("ordered shard digest"));
            }
        }
        Ok(())
    }
}

/// Visits signed XYZ coordinates in strict order with the full type-3 ref.
/// Visitors can resolve a page through the supplied reader or leave it cold.
/// Treat visitor effects as provisional until the walk returns a validated row
/// count. Callers validate occupied block positions against their scene frame.
pub(in crate::library) fn walk_directory(
    reference: &Value,
    read: &mut ScopedRecordReader<'_>,
    visit: &mut DirectoryVisitor<'_>,
) -> Result<usize, String> {
    let reference = TypedRef::from_wire(reference, RecordType::Directory)?;
    let mut body = Body::open(&reference, read, MAX_DIRECTORY_BODY, |_| Ok(()))?;
    let count = u32::from_le_bytes(body.bytes(read)?) as usize;
    if count.checked_mul(DIRECTORY_ROW_BYTES) != Some(body.remaining) {
        return Err(invalid("directory row count"));
    }
    let mut previous = None;
    for _ in 0..count {
        let row = body.bytes::<DIRECTORY_ROW_BYTES>(read)?;
        let coords = [
            i64::from_le_bytes(fixed(&row, 0)?),
            i64::from_le_bytes(fixed(&row, 8)?),
            i64::from_le_bytes(fixed(&row, 16)?),
        ];
        if !coords
            .iter()
            .all(|coord| (MIN_PAGE_COORD..=MAX_PAGE_COORD).contains(coord))
        {
            return Err(invalid("directory coordinate"));
        }
        if previous.is_some_and(|last| last >= coords) {
            return Err(invalid("directory page order"));
        }
        previous = Some(coords);
        let page = TypedRef::from_bytes(&row, 24, RecordType::Page)?;
        visit(coords, &page.wire(), read)?;
    }
    body.finish()?;
    Ok(count)
}

/// Immutable page in Y/Z/X index order. ID zero denotes air. Nonzero IDs
/// index `palette[id - 1]`. Equality includes the original NBT byte sequences.
#[derive(Debug, PartialEq, Eq)]
pub(in crate::library) struct DecodedPage {
    palette: Vec<String>,
    state_ids: [u16; PAGE_VOLUME],
    non_empty_count: usize,
    entities: Vec<(usize, Vec<u8>)>,
    entity_bytes: usize,
}

impl DecodedPage {
    pub(in crate::library) fn palette(&self) -> &[String] {
        &self.palette
    }

    pub(in crate::library) fn state_ids(&self) -> &[u16; PAGE_VOLUME] {
        &self.state_ids
    }

    pub(in crate::library) fn non_empty_count(&self) -> usize {
        self.non_empty_count
    }

    pub(in crate::library) fn entity_count(&self) -> usize {
        self.entities.len()
    }

    pub(in crate::library) fn entity_bytes(&self) -> usize {
        self.entity_bytes
    }

    pub(in crate::library) fn state_id_at(&self, index: usize) -> Option<u16> {
        self.state_ids.get(index).copied()
    }

    /// The air state is returned for a valid air index. None means out of range.
    pub(in crate::library) fn state_at(&self, index: usize) -> Option<&str> {
        match self.state_id_at(index)? {
            0 => Some(AIR),
            id => Some(&self.palette[usize::from(id) - 1]),
        }
    }

    pub(in crate::library) fn entity_at(&self, index: usize) -> Option<&[u8]> {
        let row = self
            .entities
            .binary_search_by_key(&index, |entry| entry.0)
            .ok()?;
        Some(&self.entities[row].1)
    }

    pub(in crate::library) fn entities(&self) -> impl ExactSizeIterator<Item = (usize, &[u8])> + '_ {
        self.entities.iter().map(|(index, raw)| (*index, raw.as_slice()))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PageKind {
    Uniform,
    Sparse,
    Dense8,
    Dense16,
}

impl PageKind {
    fn read(byte: u8) -> ReadResult<Self> {
        match byte {
            0 => Ok(Self::Uniform),
            1 => Ok(Self::Sparse),
            2 => Ok(Self::Dense8),
            3 => Ok(Self::Dense16),
            _ => Err(invalid("cell encoding kind")),
        }
    }

    fn cell_bytes(self, occupied: usize) -> usize {
        match self {
            Self::Uniform => 2,
            Self::Sparse => occupied * 4,
            Self::Dense8 => PAGE_VOLUME,
            Self::Dense16 => 2 * PAGE_VOLUME,
        }
    }

    fn canonical(occupied: usize, palette_size: usize) -> Self {
        if occupied == PAGE_VOLUME && palette_size == 1 {
            return Self::Uniform;
        }
        let dense = if palette_size <= 255 {
            Self::Dense8
        } else {
            Self::Dense16
        };
        if Self::Sparse.cell_bytes(occupied) <= dense.cell_bytes(occupied) {
            Self::Sparse
        } else {
            dense
        }
    }

    fn decode(self, cells: &[u8]) -> ReadResult<[u16; PAGE_VOLUME]> {
        let mut ids = [0; PAGE_VOLUME];
        match self {
            Self::Uniform => ids.fill(u16::from_le_bytes(fixed(cells, 0)?)),
            Self::Sparse => {
                let mut previous = None;
                for row in cells.chunks_exact(4) {
                    let index = usize::from(u16::from_le_bytes(fixed(row, 0)?));
                    let id = u16::from_le_bytes(fixed(row, 2)?);
                    if index >= PAGE_VOLUME || previous.is_some_and(|last| last >= index) || id == 0
                    {
                        return Err(invalid("sparse cell order, index or air entry"));
                    }
                    ids[index] = id;
                    previous = Some(index);
                }
            }
            Self::Dense8 => {
                for (id, &byte) in ids.iter_mut().zip(cells) {
                    *id = u16::from(byte);
                }
            }
            Self::Dense16 => {
                for (id, word) in ids.iter_mut().zip(cells.chunks_exact(2)) {
                    *id = u16::from_le_bytes(fixed(word, 0)?);
                }
            }
        }
        Ok(ids)
    }
}

fn canonical_palette_size(
    ids: &[u16; PAGE_VOLUME],
    count: usize,
    kind: PageKind,
) -> ReadResult<usize> {
    let mut used = [false; PAGE_VOLUME + 1];
    let mut highest = 0;
    let mut occupied = 0;
    for id in ids.iter().copied().map(usize::from).filter(|&id| id != 0) {
        if id > PAGE_VOLUME {
            return Err(invalid("cell state index"));
        }
        occupied += 1;
        highest = highest.max(id);
        used[id] = true;
    }
    if occupied != count
        || !used[1..highest + 1].iter().all(|seen| *seen)
        || kind != PageKind::canonical(count, highest)
    {
        return Err(invalid("noncanonical cell data"));
    }
    Ok(highest)
}

fn budget(required: u64, part: &str) -> ReadResult<()> {
    if required > PAGE_BUDGET as u64 {
        return Err(format!("Project page {part} exceeds the 32 MiB resident budget."));
    }
    Ok(())
}

fn page_cost(raw_bytes: usize, entity_bytes: u64) -> u64 {
    // Match the codec's source/owned/exported copies, including repeated BEs.
    2 * (raw_bytes + PAGE_VOLUME * size_of::<u16>()) as u64 + 3 * entity_bytes
}

fn dictionary_cost(length: usize) -> u64 {
    let wire_bytes = if length <= CHUNK_BYTES {
        length + 1
    } else {
        length + SHARD_ROOT_BYTES + length.div_ceil(CHUNK_BYTES) * (REF_BYTES + 1)
    };
    2 * wire_bytes as u64 + 4 * length as u64
}

fn entity_refs(raw: &[u8], ids: &[u16; PAGE_VOLUME]) -> ReadResult<Vec<(usize, TypedRef)>> {
    let mut previous = None;
    let mut refs = Vec::with_capacity(raw.len() / ENTITY_ROW_BYTES);
    for row in raw.chunks_exact(ENTITY_ROW_BYTES) {
        let index = usize::from(u16::from_le_bytes(fixed(row, 0)?));
        if previous.is_some_and(|last| last >= index) || ids.get(index).is_none_or(|&id| id == 0) {
            return Err(invalid("block entity order, index or air entry"));
        }
        previous = Some(index);
        refs.push((index, TypedRef::from_bytes(row, 2, RecordType::BlockEntity)?));
    }
    Ok(refs)
}

/// Verifies and decodes a canonical type-3 page plus its dictionary and BEs.
/// Every dereference goes through the same resolver, including repeated refs.
/// The 32 MiB check is per page. There is no cumulative portable file meter.
pub(in crate::library) fn read_page(
    reference: &Value,
    read: &mut ScopedRecordReader<'_>,
) -> Result<DecodedPage, String> {
    let reference = TypedRef::from_wire(reference, RecordType::Page)?;
    budget(page_cost(reference.raw_bytes, 0), "cell data")?;
    let raw = reference.read(read)?;
    let kind = PageKind::read(raw[0])?;
    let count = usize::from(u16::from_le_bytes(fixed(&raw, 1)?));
    let entity_count = usize::from(u16::from_le_bytes(fixed(&raw, 3)?));
    if count == 0 || count > PAGE_VOLUME || entity_count > count {
        return Err(invalid("cell or entity count"));
    }
    let end_cells = PAGE_HEADER_BYTES + kind.cell_bytes(count);
    if raw.len() != end_cells + entity_count * ENTITY_ROW_BYTES {
        return Err(invalid("page raw length"));
    }
    let ids = kind.decode(&raw[PAGE_HEADER_BYTES..end_cells])?;
    let palette_size = canonical_palette_size(&ids, count, kind)?;
    let dictionary = TypedRef::from_bytes(&raw, 5, RecordType::Dictionary)?;
    let refs = entity_refs(&raw[end_cells..], &ids)?;
    let entity_bytes: u64 = refs
        .iter()
        .map(|(_, reference)| reference.raw_bytes as u64)
        .sum();
    let base = page_cost(raw.len(), entity_bytes);
    budget(base, "block entities")?;
    let check_dictionary = |length| budget(base + dictionary_cost(length), "state dictionary");
    // The root's raw length is a lower bound. For sharded dictionaries the
    // logical size is checked from the root before fetching any shard.
    check_dictionary(dictionary.raw_bytes - 1)?;
    let body = Body::open(&dictionary, read, PAGE_BUDGET, check_dictionary)?;
    let palette = read_dictionary(body, palette_size, read)?;

    let mut entities = Vec::with_capacity(entity_count);
    for (index, reference) in refs {
        let bytes = reference.read(read)?;
        check_entity(&bytes)?;
        entities.push((index, bytes));
    }
    Ok(DecodedPage {
        palette,
        state_ids: ids,
        non_empty_count: count,
        entities,
        entity_bytes: entity_bytes as usize,
    })
}

fn read_dictionary(
    mut body: Body,
    expected: usize,
    read: &mut ScopedRecordReader<'_>,
) -> ReadResult<Vec<String>> {
    let count = usize::from(u16::from_le_bytes(body.bytes(read)?));
    if count != expected {
        return Err(invalid("dictionary size for page"));
    }
    let mut palette: Vec<String> = Vec::with_capacity(count);
    for _ in 0..count {
        let length = u32::from_le_bytes(body.bytes(read)?) as usize;
        if length == 0 || length > body.remaining || length.div_ceil(3) > MAX_STATE_CODE_UNITS {
            return Err(invalid("dictionary state length"));
        }
        let mut bytes = vec![0; length];
        body.take(&mut bytes, read)?;
        let state = String::from_utf8(bytes).map_err(|_| invalid("dictionary UTF-8 state"))?;
        if state.encode_utf16().count() > MAX_STATE_CODE_UNITS || !valid_state(&state) {
            return Err(invalid("dictionary block state"));
        }
        // Rust string comparison uses UTF-8 bytes, in Unicode scalar order.
        if palette.last().is_some_and(|last| last >= &state) {
            return Err(invalid("dictionary state order"));
        }
        palette.push(state);
    }
    body.finish()?;
    Ok(palette)
}

fn valid_state(state: &str) -> bool {
    if state == AIR {
        return false;
    }
    let (name, properties) = state
        .split_once('[')
        .map_or((state, None), |(name, props)| (name, Some(props)));
    let Some((namespace, path)) = name.split_once(':') else {
        return false;
    };
    let name_char =
        |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_.-".contains(&byte);
    !namespace.is_empty()
        && namespace.bytes().all(name_char)
        && !path.is_empty()
        && path.bytes().all(|byte| name_char(byte) || byte == b'/')
        && properties.is_none_or(valid_properties)
}

fn valid_properties(properties: &str) -> bool {
    let Some(properties) = properties.strip_suffix(']') else {
        return false;
    };
    properties.split(',').all(|pair| {
        pair.split_once('=')
            .is_some_and(|(key, value)| valid_property(key) && valid_property(value))
    })
}

fn valid_property(value: &str) -> bool {
    !value.is_empty()
        && !value.chars().any(|ch| {
            // ECMAScript regexp \s, which differs from Rust's Unicode whitespace.
            matches!(ch, '=' | '[' | ']' | ',' | '\u{0009}'..='\u{000D}' | ' ' | '\u{00A0}' | '\u{1680}'
                | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}'
                | '\u{3000}' | '\u{FEFF}')
        })
}

const MAX_NBT_ENTRIES: usize = 250_000;
const MAX_NBT_DEPTH: usize = 128;

fn check_entity(bytes: &[u8]) -> ReadResult<()> {
    let mut nbt = EntityCursor {
        remaining: bytes,
        entries: 0,
    };
    if nbt.byte()? != 10 {
        return Err(invalid("NBT root compound"));
    }
    nbt.string()?.try_for_each(|unit| unit.map(|_| ()))?;
    nbt.payload(10, 0)?;
    if !nbt.remaining.is_empty() {
        return Err(invalid("trailing NBT bytes"));
    }
    Ok(())
}

// Validate Java NBT without materializing a tag tree or re-encoding the BE.
struct EntityCursor<'a> {
    remaining: &'a [u8],
    entries: usize,
}

impl<'a> EntityCursor<'a> {
    fn take(&mut self, length: usize) -> ReadResult<&'a [u8]> {
        let (bytes, rest) = self
            .remaining
            .split_at_checked(length)
            .ok_or_else(|| invalid("truncated NBT"))?;
        self.remaining = rest;
        Ok(bytes)
    }

    fn byte(&mut self) -> ReadResult<u8> {
        Ok(self.take(1)?[0])
    }

    fn length(&mut self) -> ReadResult<usize> {
        let length = i32::from_be_bytes(fixed(self.take(4)?, 0)?);
        usize::try_from(length).map_err(|_| invalid("negative NBT collection length"))
    }

    fn string(&mut self) -> ReadResult<ModifiedUtf8<'a>> {
        let length = usize::from(u16::from_be_bytes(fixed(self.take(2)?, 0)?));
        let bytes = self.take(length)?;
        if bytes.starts_with(b"\xef\xbb\xbf") {
            return Err(invalid("NBT string begins with U+FEFF"));
        }
        Ok(ModifiedUtf8(bytes))
    }

    fn charge(&mut self, entries: usize) -> ReadResult<()> {
        if entries > MAX_NBT_ENTRIES - self.entries {
            return Err(invalid("NBT entry limit"));
        }
        self.entries += entries;
        Ok(())
    }

    fn array(&mut self, length: usize, width: usize) -> ReadResult<()> {
        let bytes = length.checked_mul(width).ok_or_else(|| invalid("NBT array length"))?;
        self.take(bytes)?;
        Ok(())
    }

    fn list(&mut self, depth: usize) -> ReadResult<()> {
        let kind = self.byte()?;
        let length = self.length()?;
        if kind > 12 || (kind == 0 && length != 0) {
            return Err(invalid("NBT list element type"));
        }
        if let Some(width) = numeric_width(kind) {
            self.charge(length)?;
            return self.array(length, width);
        }
        if length > MAX_NBT_ENTRIES - self.entries {
            return Err(invalid("NBT entry limit"));
        }
        for _ in 0..length {
            self.payload(kind, depth + 1)?;
        }
        Ok(())
    }

    fn compound(&mut self, depth: usize) -> ReadResult<()> {
        let mut names = HashSet::new();
        loop {
            let kind = self.byte()?;
            if kind == 0 {
                return Ok(());
            }
            // Compare decoded Java UTF-16 units so equivalent modified UTF-8
            // encodings of the same field are still duplicates.
            let name = self.string()?.collect::<ReadResult<Vec<u16>>>()?;
            if name
                .iter()
                .copied()
                .eq(b"__proto__".iter().copied().map(u16::from))
                || !names.insert(name)
            {
                return Err(invalid("duplicate or unsupported NBT compound field"));
            }
            self.payload(kind, depth + 1)?;
        }
    }

    fn payload(&mut self, kind: u8, depth: usize) -> ReadResult<()> {
        self.charge(1)?;
        if depth > MAX_NBT_DEPTH {
            return Err(invalid("NBT nesting limit"));
        }
        if let Some(width) = numeric_width(kind) {
            return self.array(1, width);
        }
        match kind {
            7 => {
                let length = self.length()?;
                self.array(length, 1)
            }
            8 => self.string()?.try_for_each(|unit| unit.map(|_| ())),
            9 => self.list(depth),
            10 => self.compound(depth),
            11 | 12 => {
                let length = self.length()?;
                self.charge(length)?;
                self.array(length, if kind == 11 { 4 } else { 8 })
            }
            _ => Err(invalid("NBT tag type")),
        }
    }
}

fn numeric_width(kind: u8) -> Option<usize> {
    match kind {
        1 => Some(1),
        2 => Some(2),
        3 | 5 => Some(4),
        4 | 6 => Some(8),
        _ => None,
    }
}

/// Java modified UTF-8 uses UTF-16 units, including isolated surrogates, and
/// encodes NUL with two bytes. Keep the BE bytes while checking string syntax.
struct ModifiedUtf8<'a>(&'a [u8]);

impl Iterator for ModifiedUtf8<'_> {
    type Item = ReadResult<u16>;

    fn next(&mut self) -> Option<Self::Item> {
        let (&lead, rest) = self.0.split_first()?;
        let decoded = match (lead, rest) {
            (1..=0x7f, _) => Some((u16::from(lead), rest)),
            (0xc0..=0xdf, [a @ 0x80..=0xbf, tail @ ..]) => {
                Some(((u16::from(lead & 0x1f) << 6) | u16::from(*a & 0x3f), tail))
            }
            (0xe0..=0xef, [a @ 0x80..=0xbf, b @ 0x80..=0xbf, tail @ ..]) => {
                let unit = (u16::from(lead & 0x0f) << 12)
                    | (u16::from(*a & 0x3f) << 6)
                    | u16::from(*b & 0x3f);
                Some((unit, tail))
            }
            _ => None,
        };
        match decoded {
            Some((unit, tail)) => {
                self.0 = tail;
                Some(Ok(unit))
            }
            None => {
                self.0 = &[];
                Some(Err(invalid("NBT modified UTF-8")))
            }
        }
    }
}
