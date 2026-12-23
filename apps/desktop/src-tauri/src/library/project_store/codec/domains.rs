//! Native codecs for independently scoped project attachments.

use crate::library::project_store::sides::attachments::{AttachmentCodecs, ContextBundleSource, ScopedRecipeMacro};


type Result<T> = std::result::Result<T, String>;

/// Stateless validator for the isolated native record planner. The attachment
/// planner authenticates the outer records and keeps the original bytes.
pub(in crate::library) struct NativeAttachmentCodecs;

impl AttachmentCodecs for NativeAttachmentCodecs {
    fn validate_context_bundle(&mut self, source: &mut ContextBundleSource<'_, '_>) -> Result<()> {
        context::validate(source, context::Limits::PORTABLE)
    }

    fn validate_scoped_recipe_macro(&mut self, input: ScopedRecipeMacro<'_>) -> Result<()> {
        if input.item().record_type != 10 {
            return Err("Invalid scoped_v2 recipe item type".into());
        }
        recipe::validate(input.macro_plan(), input.guide_id())
    }
}

mod context {
    use std::collections::BTreeMap;

    use serde_json::{json, Value};

    use crate::library::{
        project_store::canonical::parse_canonical_json,
        project_store::sides::attachments::ContextBundleSource,
        project_store::frames::{Hash, RecordRef, HEADER_BYTES},
        project_store::codec::pages::{read_page, walk_directory},
    };

    use super::Result;

    const FILE_HEADER: u32 = 16;
    const TRAILER: u32 = 96;
    const FANOUT: usize = 1024;
    const MAX_DEPTH: usize = 128;
    const LEAF: u16 = 11;
    const INNER: u16 = 12;
    const MIB: u64 = 1024 * 1024;
    const CHUNK_BYTES: u64 = 64 * 1024;
    const MAX_SAFE: i64 = (1 << 53) - 1;
    const PORTABLE_FILE: u64 = 2048 * MIB;
    const PORTABLE_EXPANDED: u64 = 4096 * MIB;

    pub(in crate::library) type ReadRange<'a> = dyn FnMut(u64, usize) -> Result<Vec<u8>> + 'a;

    fn exact_read(read: &mut ReadRange<'_>, offset: u64, len: usize) -> Result<Vec<u8>> {
        let raw = read(offset, len)?;
        if raw.len() != len {
            return Err(invalid("range read length mismatch"));
        }
        Ok(raw)
    }

    #[derive(Clone, Copy)]
    pub(super) struct Limits {
        pub(super) file: u64,
        pub(super) expanded: u64,
        pub(super) records: usize,
        pub(super) directory: u64,
        pub(super) decoder_stored: u64,
        pub(super) decoder_fetch: u64,
    }

    impl Limits {
        pub(super) const PORTABLE: Self = Self {
            file: PORTABLE_FILE,
            expanded: PORTABLE_EXPANDED,
            records: 1_000_000,
            directory: 128 * MIB,
            decoder_stored: PORTABLE_FILE + PORTABLE_EXPANDED,
            decoder_fetch: PORTABLE_FILE + PORTABLE_EXPANDED,
        };
    }

    fn invalid(field: &str) -> String {
        format!("Invalid context PageBundle {field}")
    }

    // Callers establish the shape of the fixed header/row before decoding fields.
    fn bytes<const N: usize>(raw: &[u8], at: usize) -> [u8; N] {
        raw[at..at + N].try_into().expect("checked field extent")
    }

    #[derive(Clone, Copy)]
    struct Region {
        offset: u32,
        span: u32,
    }

    impl Region {
        fn parse(raw: &[u8], at: usize, upper: u32) -> Result<Self> {
            let offset = u64::from_le_bytes(bytes(raw, at));
            let span = u64::from_le_bytes(bytes(raw, at + 8));
            if offset < u64::from(FILE_HEADER) || span < HEADER_BYTES as u64
                || offset > u64::from(upper) || span > u64::from(upper) - offset
            {
                return Err(invalid("record interval"));
            }
            Ok(Self { offset: offset as u32, span: span as u32 })
        }

        fn end(self) -> u32 {
            self.offset + self.span
        }
    }

    struct Trailer {
        start: u32,
        root: Region,
        root_hash: Hash,
        manifest: Hash,
        count: usize,
    }

    impl Trailer {
        fn read(source: &mut ContextBundleSource<'_, '_>, limits: Limits) -> Result<Self> {
            let length = source.len();
            if !(u64::from(FILE_HEADER + TRAILER)..=limits.file).contains(&length)
                || source.reference().record_type != 10
            {
                return Err(invalid("source length or type"));
            }
            let read = &mut |at, len| source.read_range(at, len);
            let header = exact_read(read, 0, FILE_HEADER as usize)?;
            // Bytes 12–15 are opaque optional flags, including the reserved keep
            // bit. The original attachment is retained and receives no new semantics.
            if &header[..12] != b"VOXPAGE1\x01\x00\x00\x00" {
                return Err(invalid("magic, version or required features"));
            }
            let start = u32::try_from(length).map_err(|_| invalid("source offset range"))? - TRAILER;
            Self::decode(read, start, limits)
        }

        fn decode(read: &mut ReadRange<'_>, start: u32, limits: Limits) -> Result<Self> {
            let raw = exact_read(read, u64::from(start), TRAILER as usize)?;
            if &raw[..8] != b"VOXEND01" {
                return Err(invalid("trailer magic"));
            }
            let count = u64::from_le_bytes(bytes(&raw, 88));
            if !(1..=limits.records as u64).contains(&count) {
                return Err(invalid("record count budget"));
            }
            Ok(Self {
                start,
                root: Region::parse(&raw, 8, start)?,
                root_hash: bytes(&raw, 24),
                manifest: bytes(&raw, 56),
                count: count as usize,
            })
        }
    }

    struct Entry {
        hash: Hash,
        region: Region,
    }

    /// Tree order need not match physical order. Keep decoded input chunks only
    /// for the legal directory suffix and drop them before streaming data frames.
    /// Otherwise a permuted directory can repeatedly fetch the same scoped shard.
    struct DirectoryRanges {
        start: u64,
        end: u64,
        chunks: BTreeMap<u64, Vec<u8>>,
    }

    impl DirectoryRanges {
        fn read(
            &mut self, source: &mut ContextBundleSource<'_, '_>, offset: u64, len: usize,
        ) -> Result<Vec<u8>> {
            let end = offset.checked_add(len as u64).ok_or_else(|| invalid("directory read range"))?;
            if offset < self.start || end > self.end || len as u64 > CHUNK_BYTES {
                return Err(invalid("directory read range"));
            }
            let mut out = Vec::with_capacity(len);
            let mut at = offset;
            while at < end {
                let aligned = at - at % CHUNK_BYTES;
                let chunk = match self.chunks.entry(aligned) {
                    std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                    std::collections::btree_map::Entry::Vacant(entry) => {
                        let span = (self.end - aligned).min(CHUNK_BYTES) as usize;
                        entry.insert(exact_read(&mut |at, size| source.read_range(at, size), aligned, span)?)
                    }
                };
                let from = (at - aligned) as usize;
                let count = (chunk.len() - from).min((end - at) as usize);
                out.extend_from_slice(&chunk[from..from + count]);
                at += count as u64;
            }
            Ok(out)
        }
    }

    struct DecoderWork {
        stored_remaining: u64,
        raw_remaining: u64,
    }

    impl DecoderWork {
        fn start(source: &mut ContextBundleSource<'_, '_>, limits: Limits) -> Result<Self> {
            // Allow the physical file's stored bytes once plus the existing logical
            // expansion allowance for repeat work. Charge the complete stored
            // payload even on a cache hit. Header work is bounded by the number
            // of positive-length logical references and the resolver-fill meter.
            let bytes = source.len().checked_add(limits.expanded)
                .ok_or_else(|| invalid("page decoder budget overflow"))?;
            source.begin_decoder_reads(bytes.min(limits.decoder_fetch))?;
            Ok(Self { stored_remaining: bytes.min(limits.decoder_stored), raw_remaining: limits.expanded })
        }

        fn charge(&mut self, region: Region, reference: RecordRef) -> Result<()> {
            self.raw_remaining = self.raw_remaining.checked_sub(u64::from(reference.raw_bytes))
                .ok_or_else(|| invalid("page closure expansion budget"))?;
            let stored = u64::from(region.span) - HEADER_BYTES as u64;
            self.stored_remaining = self.stored_remaining.checked_sub(stored)
                .ok_or_else(|| invalid("page decoder stored work budget"))?;
            Ok(())
        }
    }

    struct Directory {
        entries: Vec<Entry>,
        nodes: BTreeMap<u32, u32>,
        node_raw: u64,
        node_stored: u64,
        limits: Limits,
        trailer: Trailer,
    }

    fn lookup_entry<'a>(entries: &'a [Entry], key: &Hash) -> Result<&'a Entry> {
        entries.binary_search_by_key(key, |entry| entry.hash)
            .map(|index| &entries[index]).map_err(|_| invalid("record missing from directory"))
    }

    impl Directory {
        fn new(trailer: Trailer, limits: Limits) -> Self {
            Self { entries: Vec::new(), nodes: BTreeMap::new(), node_raw: 0, node_stored: 0, limits, trailer }
        }

        fn lookup(&self, key: &Hash) -> Result<&Entry> {
            lookup_entry(&self.entries, key)
        }

        fn visit(
            &mut self,
            read: &mut ReadRange<'_>,
            region: Region,
            hash: Hash,
            depth: usize,
            first_key: Option<Hash>,
        ) -> Result<()> {
            if depth > MAX_DEPTH {
                return Err(invalid("directory depth"));
            }
            self.reserve_node(region)?;
            let header = frame::Header::read(read, region, hash)?;
            let row_size = match header.reference.record_type {
                LEAF => 48,
                INNER => 80,
                _ => return Err(invalid("directory node type")),
            };
            let raw_len = header.reference.raw_bytes as usize;
            self.node_raw = self.node_raw.checked_add(raw_len as u64)
                .ok_or_else(|| invalid("directory raw budget overflow"))?;
            if !(4 + row_size..=4 + FANOUT * row_size).contains(&raw_len)
                || self.node_raw > self.limits.directory.min(self.limits.expanded)
            {
                return Err(invalid("directory raw size or budget"));
            }
            let raw = header.payload(read, region)?;
            let count = u32::from_le_bytes(bytes(&raw, 0)) as usize;
            if count > FANOUT || raw_len != 4 + count * row_size {
                return Err(invalid("directory row count"));
            }
            if first_key.is_some_and(|first| first != bytes(&raw, 4)) {
                return Err(invalid("directory child first key"));
            }
            let mut previous = None;
            for row in raw[4..].chunks_exact(row_size) {
                let key = bytes(row, 0);
                if previous.is_some_and(|last| last >= key) {
                    return Err(invalid("directory key order"));
                }
                previous = Some(key);
                let child = Region::parse(row, row_size - 16, self.trailer.start)?;
                if row_size == 80 {
                    self.visit(read, child, bytes(row, 32), depth + 1, Some(key))?;
                } else {
                    self.add_entry(key, child)?;
                }
            }
            Ok(())
        }

        fn reserve_node(&mut self, region: Region) -> Result<()> {
            self.node_stored = self.node_stored.checked_add(u64::from(region.span))
                .ok_or_else(|| invalid("directory stored budget overflow"))?;
            if self.node_stored > self.limits.directory
                || u64::from(region.offset) < u64::from(self.trailer.start).saturating_sub(self.limits.directory)
            {
                return Err(invalid("directory stored budget"));
            }
            if self.nodes.range(..region.end()).next_back().is_some_and(|(_, end)| *end > region.offset) {
                return Err(invalid("overlapping directory node intervals"));
            }
            self.nodes.insert(region.offset, region.end());
            Ok(())
        }

        fn add_entry(&mut self, hash: Hash, region: Region) -> Result<()> {
            if self.entries.len() == self.trailer.count
                || self.entries.last().is_some_and(|last| last.hash >= hash)
            {
                return Err(invalid("global leaf order or record count"));
            }
            self.entries.push(Entry { hash, region });
            Ok(())
        }

        fn verify_index(&mut self, read: &mut ReadRange<'_>) -> Result<Vec<usize>> {
            self.visit(read, self.trailer.root, self.trailer.root_hash, 1, None)?;
            if self.entries.len() != self.trailer.count {
                return Err(invalid("trailer record count"));
            }
            self.lookup(&self.trailer.manifest)?;
            let mut physical: Vec<_> = (0..self.entries.len()).collect();
            physical.sort_unstable_by_key(|index| self.entries[*index].region.offset);
            self.verify_layout(&physical)?;
            Ok(physical)
        }

        fn verify_data(
            &self,
            read: &mut ReadRange<'_>,
            physical: Vec<usize>,
            mut observe: impl FnMut(RecordRef, Vec<u8>),
        ) -> Result<()> {
            let mut remaining = self.limits.expanded.checked_sub(self.node_raw)
                .ok_or_else(|| invalid("physical expansion budget"))?;
            for index in physical {
                let entry = &self.entries[index];
                let header = frame::Header::data(read, entry)?;
                let reference = header.reference;
                remaining = remaining.checked_sub(u64::from(reference.raw_bytes))
                    .ok_or_else(|| invalid("physical expansion budget"))?;
                let raw = header.payload(read, entry.region)?;
                observe(reference, raw);
            }
            Ok(())
        }

        fn verify_layout(&self, physical: &[usize]) -> Result<()> {
            let mut offset = FILE_HEADER;
            for &index in physical {
                let region = self.entries[index].region;
                if region.offset != offset {
                    return Err(invalid("data interval gap or overlap"));
                }
                offset = region.end();
            }
            for (&start, &end) in &self.nodes {
                if start != offset {
                    return Err(invalid("directory interval gap or overlap"));
                }
                offset = end;
            }
            if offset != self.trailer.start {
                return Err(invalid("unlisted region before trailer"));
            }
            Ok(())
        }
    }

    fn verified_page_manifest(
        source: &mut ContextBundleSource<'_, '_>,
        directory: &mut Directory,
    ) -> Result<(RecordRef, Vec<u8>)> {
        let end = u64::from(directory.trailer.start);
        let mut ranges = DirectoryRanges {
            start: end.saturating_sub(directory.limits.directory), end, chunks: BTreeMap::new(),
        };
        let physical = directory.verify_index(&mut |at, len| ranges.read(source, at, len))?;
        drop(ranges);
        let mut manifest = None;
        directory.verify_data(&mut |at, len| source.read_range(at, len), physical, |reference, raw| {
            if reference.hash == directory.trailer.manifest {
                manifest = Some((reference, raw));
            }
        })?;
        manifest.ok_or_else(|| invalid("manifest missing from directory"))
    }

    struct Bounds {
        min: [i64; 3],
        max: [i64; 3],
    }

    fn point(value: &Value) -> Result<[i64; 3]> {
        let values = value.as_array().filter(|row| row.len() == 3)
            .ok_or_else(|| invalid("manifest coordinate tuple"))?;
        let safe = |at: usize| values[at].as_i64().filter(|n| (-MAX_SAFE..=MAX_SAFE).contains(n))
            .ok_or_else(|| invalid("manifest coordinate range"));
        Ok([safe(0)?, safe(1)?, safe(2)?])
    }

    fn reference(value: &Value) -> Result<RecordRef> {
        // The portable PageBundle manifest may carry optional fields alongside this
        // reference. Project only the known address, without rewriting the source.
        let fields = json!({"type": value["type"], "hash": value["hash"], "rawBytes": value["rawBytes"]});
        serde_json::from_value(fields).map_err(|_| invalid("typed record reference"))
    }

    fn manifest(raw: &[u8]) -> Result<(RecordRef, Bounds)> {
        let value = parse_canonical_json(raw)?;
        if value["version"] != 1 {
            return Err(invalid("manifest version"));
        }
        let bounds = Bounds { min: point(&value["bounds"]["min"])?, max: point(&value["bounds"]["max"])? };
        point(&value["origin"])?;
        if (0..3).any(|axis| bounds.min[axis] > bounds.max[axis]) {
            return Err(invalid("manifest bounds order"));
        }
        let root = reference(&value["pageRoot"])?;
        if root.record_type != 2 || root.raw_bytes == 0 {
            return Err(invalid("manifest page root type or length"));
        }
        root.validate()?;
        Ok((root, bounds))
    }

    fn verify_root(
        source: &mut ContextBundleSource<'_, '_>,
        directory: &Directory,
        root: RecordRef,
        bounds: &Bounds,
    ) -> Result<()> {
        let mut work = DecoderWork::start(source, directory.limits)?;
        let read_range: &mut ReadRange<'_> = &mut |at, len| source.read_range(at, len);
        let read = &mut |value: &Value| {
            let requested: RecordRef = serde_json::from_value(value.clone())
                .map_err(|_| invalid("page closure reference"))?;
            let entry = directory.lookup(&requested.hash)?;
            work.charge(entry.region, requested)?;
            let header = frame::Header::data(read_range, entry)?;
            if header.reference != requested {
                return Err(invalid("page closure reference identity"));
            }
            header.payload(read_range, entry.region)
        };
        walk_directory(&json!(root), read, &mut |coords, page, read| {
            let page = read_page(page, read)?;
            let base = coords.map(|coordinate| coordinate * 16);
            if (0..3).all(|axis| base[axis] >= bounds.min[axis] && base[axis] + 15 <= bounds.max[axis]) {
                return Ok(());
            }
            for (index, _) in page.state_ids().iter().enumerate().filter(|(_, id)| **id != 0) {
                let cell = [base[0] + (index % 16) as i64, base[1] + (index / 256) as i64,
                    base[2] + (index / 16 % 16) as i64];
                if (0..3).any(|axis| !(bounds.min[axis]..=bounds.max[axis]).contains(&cell[axis])) {
                    return Err(invalid("occupied cell outside declared bounds"));
                }
            }
            Ok(())
        })?;
        Ok(())
    }

    pub(super) fn validate(source: &mut ContextBundleSource<'_, '_>, limits: Limits) -> Result<()> {
        let trailer = Trailer::read(source, limits)?;
        let mut directory = Directory::new(trailer, limits);
        let (reference, raw) = verified_page_manifest(source, &mut directory)?;
        if reference.record_type != 1 {
            return Err(invalid("manifest record type"));
        }
        let (root, bounds) = manifest(&raw)?;
        drop(raw);
        verify_root(source, &directory, root, &bounds)
    }

    mod frame {
        use sha2::{Digest, Sha256};

        use crate::library::project_store::frames::{verify_frame, Hash, RecordRef, HEADER_BYTES};

        use super::{bytes, exact_read, invalid, Entry, ReadRange, Region, Result, CHUNK_BYTES, INNER, LEAF, MIB};

        const IO: u64 = CHUNK_BYTES;

        pub(super) struct Header {
            pub(super) reference: RecordRef,
            wire: Vec<u8>,
        }

        impl Header {
            pub(super) fn read(read: &mut ReadRange<'_>, region: Region, hash: Hash) -> Result<Self> {
                let wire = exact_read(read, u64::from(region.offset), HEADER_BYTES)?;
                let record_type = u16::from_le_bytes(bytes(&wire, 0));
                let raw = u64::from_le_bytes(bytes(&wire, 8));
                let stored = u64::from_le_bytes(bytes(&wire, 16));
                let raw_limit = if matches!(record_type, 1 | 5) { MIB } else { 4 * MIB };
                let codec_ok = match wire[2] {
                    0 => stored == raw,
                    1 => stored >= 8,
                    _ => false,
                };
                if matches!(record_type, 0 | 64..=127) || wire[3..8] != [0; 5]
                    || raw > raw_limit || stored != u64::from(region.span) - HEADER_BYTES as u64
                    || !codec_ok || bytes::<32>(&wire, 24) != hash
                {
                    return Err(invalid("frame type, flags, length, codec or hash"));
                }
                Ok(Self { reference: RecordRef { record_type, hash, raw_bytes: raw as u32 }, wire })
            }

            pub(super) fn data(read: &mut ReadRange<'_>, entry: &Entry) -> Result<Self> {
                let header = Self::read(read, entry.region, entry.hash)?;
                if matches!(header.reference.record_type, LEAF | INNER) {
                    return Err(invalid("directory frame in data region"));
                }
                Ok(header)
            }

            pub(super) fn payload(self, read: &mut ReadRange<'_>, region: Region) -> Result<Vec<u8>> {
                let mut offset = u64::from(region.offset) + HEADER_BYTES as u64;
                let end = u64::from(region.end());
                let record = self.reference;
                let limit = if matches!(record.record_type, 1 | 5) { MIB } else { 4 * MIB };
                // The store frame verifier also applies the local encoder's stored-size
                // ceiling. Portable files permit longer zlib streams, physical directory
                // types and opaque types that aren't legal local frame types.
                if record.record_type <= 10 && end - offset <= limit + 5 * (1 + limit.div_ceil(7000)) + 6 {
                    let mut frame = self.wire;
                    frame.reserve((end - offset) as usize);
                    append(read, &mut frame, &mut offset, end)?;
                    return verify_frame(&frame, Some(&record)).map(|(_, raw)| raw);
                }
                let raw = if self.wire[2] == 0 {
                    let mut raw = Vec::with_capacity(record.raw_bytes as usize);
                    append(read, &mut raw, &mut offset, end)?;
                    raw
                } else {
                    deflate::inflate(offset, end, record.raw_bytes as usize, &mut |at, count| exact_read(read, at, count))?
                };
                let mut digest = Sha256::new();
                digest.update(b"VSREC1");
                digest.update(record.record_type.to_le_bytes());
                digest.update(&raw);
                let actual: Hash = digest.finalize().into();
                if actual != record.hash {
                    return Err(invalid("frame raw SHA-256"));
                }
                Ok(raw)
            }
        }

        fn append(
            read: &mut ReadRange<'_>, output: &mut Vec<u8>, offset: &mut u64, end: u64,
        ) -> Result<()> {
            while *offset < end {
                let count = (end - *offset).min(IO);
                output.extend_from_slice(&exact_read(read, *offset, count as usize)?);
                *offset += count;
            }
            Ok(())
        }

        mod deflate {
            //! Portable zlib counterpart for frames outside the store encoder's size or
            //! type range. Keep only one compressed range and the bounded raw record.

            use std::sync::LazyLock;

            use super::{invalid, Result, IO};

            fn malformed() -> String {
                invalid("zlib DEFLATE stream")
            }

            type Read<'a> = dyn FnMut(u64, usize) -> Result<Vec<u8>> + 'a;

            struct Input<'a> {
                read: &'a mut Read<'a>,
                offset: u64,
                end: u64,
                chunk: Vec<u8>,
                cursor: usize,
                bits: u32,
                available: usize,
            }

            impl Input<'_> {
                fn fill(&mut self) -> Result<()> {
                    if self.offset == self.end {
                        return Err(malformed());
                    }
                    let count = (self.end - self.offset).min(IO);
                    self.chunk = (self.read)(self.offset, count as usize)?;
                    self.offset += count;
                    self.cursor = 0;
                    Ok(())
                }

                fn read_bits(&mut self, width: usize) -> Result<usize> {
                    while self.available < width {
                        if self.cursor == self.chunk.len() {
                            self.fill()?;
                        }
                        self.bits |= u32::from(self.chunk[self.cursor]) << self.available;
                        self.available += 8;
                        self.cursor += 1;
                    }
                    let value = self.bits & ((1 << width) - 1);
                    self.bits >>= width;
                    self.available -= width;
                    Ok(value as usize)
                }

                fn align(&mut self) {
                    debug_assert!(self.available < 8);
                    self.bits = 0;
                    self.available = 0;
                }

                fn copy_bytes(&mut self, mut count: usize, output: &mut Vec<u8>) -> Result<()> {
                    debug_assert_eq!(self.available, 0);
                    while count != 0 {
                        if self.cursor == self.chunk.len() {
                            self.fill()?;
                        }
                        let size = count.min(self.chunk.len() - self.cursor);
                        output.extend_from_slice(&self.chunk[self.cursor..self.cursor + size]);
                        self.cursor += size;
                        count -= size;
                    }
                    Ok(())
                }

                fn remaining_bytes(&self) -> u64 {
                    self.end - self.offset + (self.chunk.len() - self.cursor) as u64
                }
            }

            struct Huffman {
                width: usize,
                counts: [u16; 16],
                symbols: Vec<u16>,
            }

            enum Alphabet {
                CodeLengths,
                Literals,
                Distances,
            }

            impl Huffman {
                fn build(lengths: &[u8], alphabet: Alphabet) -> Result<Self> {
                    let width = usize::from(lengths.iter().copied().max().unwrap_or(0));
                    let mut counts = [0u16; 16];
                    for &length in lengths.iter().filter(|&&length| length != 0) {
                        counts[usize::from(length)] += 1;
                    }
                    let mut left = 1i32;
                    for &count in &counts[1..width + 1] {
                        left = left * 2 - i32::from(count);
                        if left < 0 {
                            return Err(malformed());
                        }
                    }
                    let incomplete_legal = match alphabet {
                        Alphabet::CodeLengths => false,
                        Alphabet::Literals => width == 1,
                        Alphabet::Distances => width <= 1,
                    };
                    if left != 0 && !incomplete_legal {
                        return Err(malformed());
                    }
                    let mut starts = [0usize; 16];
                    for length in 1..starts.len() {
                        starts[length] = starts[length - 1] + usize::from(counts[length - 1]);
                    }
                    let mut symbols = vec![0; lengths.len()];
                    for (symbol, &length) in lengths.iter().enumerate().filter(|(_, length)| **length != 0) {
                        let index = &mut starts[usize::from(length)];
                        symbols[*index] = symbol as u16;
                        *index += 1;
                    }
                    Ok(Self { width, counts, symbols })
                }

                fn read(&self, input: &mut Input<'_>) -> Result<usize> {
                    let mut code = 0;
                    let mut first = 0;
                    let mut index = 0;
                    for &count in self.counts.iter().skip(1).take(self.width) {
                        code = (code << 1) | input.read_bits(1)?;
                        let count = usize::from(count);
                        if (first..first + count).contains(&code) {
                            return Ok(usize::from(self.symbols[index + code - first]));
                        }
                        index += count;
                        first = (first + count) << 1;
                    }
                    Err(malformed())
                }
            }

            struct Codes {
                literals: Huffman,
                distances: Huffman,
            }

            static FIXED: LazyLock<Codes> = LazyLock::new(|| {
                let mut lengths = [8; 288];
                lengths[144..256].fill(9);
                lengths[256..280].fill(7);
                Codes {
                    literals: Huffman::build(&lengths, Alphabet::Literals).expect("fixed literal codes"),
                    distances: Huffman::build(&[5; 32], Alphabet::Distances).expect("fixed distance codes"),
                }
            });

            fn dynamic(input: &mut Input<'_>) -> Result<Codes> {
                const ORDER: [usize; 19] = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
                let literal = input.read_bits(5)? + 257;
                let distance = input.read_bits(5)? + 1;
                let count = input.read_bits(4)? + 4;
                if literal > 286 {
                    return Err(malformed());
                }
                let mut alphabet = [0; 19];
                for &symbol in &ORDER[..count] {
                    alphabet[symbol] = input.read_bits(3)? as u8;
                }
                let codes = Huffman::build(&alphabet, Alphabet::CodeLengths)?;
                let mut lengths = Vec::with_capacity(literal + distance);
                while lengths.len() < literal + distance {
                    let (length, repeat) = match codes.read(input)? {
                        symbol @ 0..=15 => (symbol as u8, 1),
                        16 => (*lengths.last().ok_or_else(malformed)?, input.read_bits(2)? + 3),
                        17 => (0, input.read_bits(3)? + 3),
                        18 => (0, input.read_bits(7)? + 11),
                        _ => return Err(malformed()),
                    };
                    let end = lengths.len() + repeat;
                    if end > literal + distance {
                        return Err(malformed());
                    }
                    lengths.resize(end, length);
                }
                if lengths[256] == 0 {
                    return Err(malformed());
                }
                let (literals, distances) = lengths.split_at(literal);
                Ok(Codes {
                    literals: Huffman::build(literals, Alphabet::Literals)?,
                    distances: Huffman::build(distances, Alphabet::Distances)?,
                })
            }

            fn copy_match(
                input: &mut Input<'_>, codes: &Codes, raw: &mut Vec<u8>, symbol: usize, length: usize, window: usize,
            ) -> Result<()> {
                const BASE: [usize; 29] = [
                    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115,
                    131, 163, 195, 227, 258,
                ];
                let index = symbol - 257;
                let base = *BASE.get(index).ok_or_else(malformed)?;
                let extra = if (8..28).contains(&index) { (index >> 2) - 1 } else { 0 };
                let count = base + input.read_bits(extra)?;
                let symbol = codes.distances.read(input)?;
                let distance = match symbol {
                    0..=3 => symbol + 1,
                    4..=29 => {
                        let extra = (symbol >> 1) - 1;
                        ((2 + (symbol & 1)) << extra) + 1 + input.read_bits(extra)?
                    }
                    _ => return Err(malformed()),
                };
                if distance > raw.len().min(window) || count > length - raw.len() {
                    return Err(malformed());
                }
                for _ in 0..count {
                    raw.push(raw[raw.len() - distance]);
                }
                Ok(())
            }

            fn compressed(input: &mut Input<'_>, codes: &Codes, raw: &mut Vec<u8>, length: usize, window: usize) -> Result<()> {
                loop {
                    match codes.literals.read(input)? {
                        symbol @ 0..=255 if raw.len() < length => raw.push(symbol as u8),
                        0..=255 => return Err(malformed()),
                        256 => return Ok(()),
                        symbol => copy_match(input, codes, raw, symbol, length, window)?,
                    }
                }
            }

            fn checksum(raw: &[u8]) -> [u8; 4] {
                let (mut low, mut high) = (1u32, 0u32);
                for block in raw.chunks(4096) {
                    for &byte in block {
                        low += u32::from(byte);
                        high += low;
                    }
                    low %= 65521;
                    high %= 65521;
                }
                ((high << 16) | low).to_be_bytes()
            }

            pub(super) fn inflate<'a>(offset: u64, end: u64, length: usize, read: &'a mut Read<'a>) -> Result<Vec<u8>> {
                let mut input = Input { read, offset, end, chunk: Vec::new(), cursor: 0, bits: 0, available: 0 };
                let method = input.read_bits(8)?;
                let flags = input.read_bits(8)?;
                if method & 15 != 8 || method >> 4 > 7 || ((method << 8) | flags) % 31 != 0 || flags & 32 != 0 {
                    return Err(malformed());
                }
                let window = 1 << ((method >> 4) + 8);
                let mut raw = Vec::with_capacity(length);
                loop {
                    let last = input.read_bits(1)? != 0;
                    match input.read_bits(2)? {
                        0 => {
                            input.align();
                            let count = input.read_bits(16)?;
                            if count ^ 0xffff != input.read_bits(16)? || count > length - raw.len() {
                                return Err(malformed());
                            }
                            input.copy_bytes(count, &mut raw)?;
                        }
                        1 => compressed(&mut input, &FIXED, &mut raw, length, window)?,
                        2 => {
                            let codes = dynamic(&mut input)?;
                            compressed(&mut input, &codes, &mut raw, length, window)?;
                        }
                        _ => return Err(malformed()),
                    }
                    if last {
                        break;
                    }
                }
                input.align();
                if raw.len() != length || input.remaining_bytes() != 4 {
                    return Err(malformed());
                }
                let mut trailer = Vec::with_capacity(4);
                input.copy_bytes(4, &mut trailer)?;
                if trailer.as_slice() != checksum(&raw).as_slice() {
                    return Err(invalid("zlib checksum"));
                }
                Ok(raw)
            }
        }
    }

}

mod recipe {
    use std::collections::{HashMap, HashSet};

    use serde_json::Value;

    use super::Result;

    use geometry::Box3;

    const AXIS: i32 = 768;
    const GUIDE_LIMIT: usize = 256;
    const BOX_LIMIT: usize = 64;
    const FRONT: &[&str] = &["+x", "-x", "+z", "-z"];

    fn invalid(field: &str) -> String {
        format!("Invalid scoped_v2 macro {field}")
    }

    fn shape(value: &Value, required: &[&str], optional: &[&str]) -> Result<()> {
        let fields = value.as_object().ok_or_else(|| invalid("object"))?;
        if !required.iter().all(|key| fields.contains_key(*key))
            || fields.keys().any(|key| !(required.contains(&key.as_str()) || optional.contains(&key.as_str())))
        {
            return Err(invalid("normalized fields"));
        }
        Ok(())
    }

    fn list(value: &Value, min: usize, max: usize) -> Result<&[Value]> {
        value.as_array().filter(|items| (min..=max).contains(&items.len()))
            .map(Vec::as_slice).ok_or_else(|| invalid("list count"))
    }

    fn finite(value: &Value, min: f64, max: f64) -> Result<f64> {
        value.as_f64().filter(|number| number.is_finite() && (min..=max).contains(number))
            .ok_or_else(|| invalid("number range"))
    }

    fn integer(value: &Value, min: i32, max: i32) -> Result<i32> {
        let number = finite(value, f64::from(min), f64::from(max))?;
        if number.fract() != 0.0 {
            return Err(invalid("integer"));
        }
        Ok(number as i32)
    }

    fn label(value: &Value, max: usize) -> Result<&str> {
        // Match ECMAScript String.trim and UTF-16 text bounds.
        let space = |c| matches!(c, '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}'
            | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}');
        value.as_str().filter(|s| !s.trim_matches(space).is_empty()
            && s.encode_utf16().count() <= max && !s.contains('\0'))
            .ok_or_else(|| invalid("label"))
    }

    fn choice<'a>(value: &'a Value, allowed: &[&str]) -> Result<&'a str> {
        value.as_str().filter(|name| allowed.contains(name)).ok_or_else(|| invalid("choice"))
    }

    fn optional<'a, T>(value: &'a Value, key: &str, read: impl FnOnce(&'a Value) -> Result<T>) -> Result<Option<T>> {
        value.get(key).map(read).transpose()
    }

    fn boolean(value: &Value) -> Result<bool> {
        value.as_bool().ok_or_else(|| invalid("boolean"))
    }

    struct Guide<'a> {
        id: &'a str,
        parent: Option<&'a str>,
        storey: Option<&'a str>,
        kind: &'a str,
        boxes: Vec<Box3>,
    }

    impl<'a> Guide<'a> {
        fn read(value: &'a Value, loft_budget: &mut loft::Budget) -> Result<Self> {
            shape(value, &["guideId", "name", "kind", "boxes"], &[
                "parentId", "front", "storeyId", "zoneIntent", "roofProfile", "loftProfile",
                "layoutFeature", "openingIntent", "symmetryIntent", "surfaceTreatment",
            ])?;
            let id = label(&value["guideId"], 256)?;
            if id == "outside" {
                return Err(invalid("reserved portal guide"));
            }
            label(&value["name"], 1024)?;
            let kind = choice(&value["kind"], &["mass", "foundation", "shell", "roof", "floor", "stair", "opening"])?;
            let feature = optional(value, "layoutFeature", |v| choice(v, &["column_axis", "stair_edge"]))?;
            if kind == "stair" && feature != Some("stair_edge") {
                return Err(invalid("interior stair guide"));
            }
            optional(value, "front", |v| choice(v, FRONT))?;
            optional(value, "symmetryIntent", boolean)?;
            for field in ["zoneIntent", "openingIntent", "surfaceTreatment"] {
                optional(value, field, |v| label(v, 1024))?;
            }
            optional(value, "roofProfile", roof)?;
            let boxes = list(&value["boxes"], 1, BOX_LIMIT)?.iter().map(Box3::read).collect::<Result<Vec<_>>>()?;
            if let Some(profile) = value.get("loftProfile") {
                if !matches!(kind, "mass" | "shell") || feature.is_some() || value.get("roofProfile").is_some() {
                    return Err(invalid("loft guide kind or conflicting geometry"));
                }
                loft::validate(profile, &boxes, loft_budget)?;
            }
            Ok(Self { id, kind, boxes, parent: optional(value, "parentId", |v| label(v, 256))?,
                storey: optional(value, "storeyId", |v| label(v, 256))? })
        }
    }

    fn roof(value: &Value) -> Result<()> {
        shape(value, &[], &["style", "pitch", "ridgeAxis", "eaveY"])?;
        optional(value, "style", |v| label(v, 256))?;
        optional(value, "pitch", |v| finite(v, -f64::MAX, f64::MAX))?;
        optional(value, "ridgeAxis", |v| choice(v, &["x", "z"]))?;
        optional(value, "eaveY", |v| integer(v, 0, AXIS))?;
        Ok(())
    }

    fn validate_guides(guides: &[Guide<'_>], index: &HashMap<&str, usize>) -> Result<()> {
        let mut masses: Vec<&Guide<'_>> = Vec::new();
        for guide in guides {
            if let Some(parent_id) = guide.parent {
                let mut seen = HashSet::from([guide.id]);
                let mut next = Some(parent_id);
                while let Some(id) = next {
                    let parent = index.get(id).ok_or_else(|| invalid("unknown parent guide"))?;
                    if !seen.insert(id) {
                        return Err(invalid("guide parent cycle"));
                    }
                    next = guides[*parent].parent;
                }
                if guide.boxes.iter().any(|part| !geometry::covers(part, &guides[index[parent_id]].boxes)) {
                    return Err(invalid("guide outside parent box union"));
                }
            } else if guide.kind == "mass" {
                if masses.iter().any(|mass| mass.boxes.iter().any(|a|
                    guide.boxes.iter().any(|b| a.intersects(b, &[0, 1, 2]))))
                {
                    return Err(invalid("overlapping root mass guides"));
                }
                masses.push(guide);
            }
        }
        Ok(())
    }

    struct Storey<'a> {
        id: &'a str,
        floor: Box3,
        next_floor: i32,
    }

    impl<'a> Storey<'a> {
        fn read(value: &'a Value) -> Result<Self> {
            shape(value, &["storeyId", "floor", "surfaceY", "nextFloorBottomY"], &[])?;
            let floor = Box3::read(&value["floor"])?;
            let top = f64::from(floor.max[1]);
            let surface = finite(&value["surfaceY"], top, top + 1.0)?;
            if surface == top {
                return Err(invalid("storey surface height"));
            }
            Ok(Self { id: label(&value["storeyId"], 256)?, floor,
                next_floor: integer(&value["nextFloorBottomY"], surface.ceil() as i32 + 1, AXIS)? })
        }
    }

    fn validate_storeys(value: &Value, guides: &[Guide<'_>], envelope: &[Box3]) -> Result<()> {
        let mut storeys = list(value, 0, GUIDE_LIMIT)?.iter().map(Storey::read).collect::<Result<Vec<_>>>()?;
        // Stable sort preserves the reader's chosen next floor in case of a Y tie.
        storeys.sort_by_key(|row| row.floor.min[1]);
        let mut index = HashMap::new();
        for row in &storeys {
            if index.insert(row.id, row).is_some() {
                return Err(invalid("duplicate storey ID"));
            }
            let above = storeys.iter().find(|other| other.id != row.id && other.floor.min[1] >= row.floor.min[1]
                && other.floor.intersects(&row.floor, &[0, 2]));
            if above.is_some_and(|other| other.floor.min[1] != row.next_floor) || !geometry::covers(&row.floor, envelope) {
                return Err(invalid("storey next floor or mass coverage"));
            }
        }
        for guide in guides {
            if let Some(id) = guide.storey {
                let storey = index.get(id).ok_or_else(|| invalid("unknown guide storey"))?;
                if guide.kind == "floor" && guide.boxes.iter().any(|part| !storey.floor.contains(part)) {
                    return Err(invalid("floor guide outside storey floor"));
                }
            }
        }
        Ok(())
    }

    fn validate_bays(value: &Value, guides: &HashMap<&str, usize>) -> Result<()> {
        let mut seen = HashSet::new();
        for bay in list(value, 0, GUIDE_LIMIT * 2)? {
            shape(bay, &["guideId", "axis", "stride", "postWidth"], &["exempt", "symmetryIntent"])?;
            let id = label(&bay["guideId"], 256)?;
            let axis = choice(&bay["axis"], &["x", "z"])?;
            if !guides.contains_key(id) || !seen.insert((axis, id)) {
                return Err(invalid("unknown or duplicate facade guide"));
            }
            let stride = integer(&bay["stride"], 1, AXIS)?;
            integer(&bay["postWidth"], 1, stride)?;
            optional(bay, "exempt", boolean)?;
            optional(bay, "symmetryIntent", boolean)?;
        }
        Ok(())
    }

    pub(super) fn validate(value: &Value, selected: &str) -> Result<()> {
        // The surrounding attachment reader meters the full options JSON and
        // authenticates the exact type-10 item before delegating here.
        shape(value, &["guides", "storeys", "front", "bays"], &["eaveY"])?;
        choice(&value["front"], FRONT)?;
        let mut loft_budget = loft::Budget::default();
        let guides = list(&value["guides"], 1, GUIDE_LIMIT)?.iter()
            .map(|guide| Guide::read(guide, &mut loft_budget)).collect::<Result<Vec<_>>>()?;
        let mut index = HashMap::new();
        for (position, guide) in guides.iter().enumerate() {
            if index.insert(guide.id, position).is_some() {
                return Err(invalid("duplicate guide ID"));
            }
        }
        if !index.contains_key(selected) {
            return Err(invalid("selected guide missing"));
        }
        validate_guides(&guides, &index)?;
        let building = if guides.iter().any(|guide| guide.kind == "mass") { "mass" } else { "shell" };
        let envelope: Vec<_> = guides.iter().filter(|guide| guide.kind == building)
            .flat_map(|guide| guide.boxes.iter().copied()).collect();
        let lower_eave = envelope.iter().map(|part| part.min[1]).min().ok_or_else(|| invalid("missing mass or shell"))?;
        let upper_eave = guides.iter().flat_map(|guide| &guide.boxes).map(|part| part.max[1] + 1)
            .max().expect("nonempty guide boxes");
        optional(value, "eaveY", |v| integer(v, lower_eave, upper_eave))?;
        validate_storeys(&value["storeys"], &guides, &envelope)?;
        validate_bays(&value["bays"], &index)
    }

    mod geometry {
        use serde_json::Value;

        use super::{integer, invalid, shape, Result, AXIS};

        #[derive(Clone, Copy)]
        pub(super) struct Box3 {
            pub(super) min: [i32; 3],
            pub(super) max: [i32; 3],
        }

        impl Box3 {
            pub(super) fn read(value: &Value) -> Result<Self> {
                fn point(value: &Value) -> Result<[i32; 3]> {
                    shape(value, &["x", "y", "z"], &[])?;
                    let coordinate = |axis: &str| integer(&value[axis], 0, AXIS - 1);
                    Ok([coordinate("x")?, coordinate("y")?, coordinate("z")?])
                }
                shape(value, &["min", "max"], &[])?;
                let min = point(&value["min"])?;
                let max = point(&value["max"])?;
                if (0..3).any(|axis| min[axis] > max[axis]) {
                    return Err(invalid("reversed box bounds"));
                }
                Ok(Self { min, max })
            }

            pub(super) fn intersects(&self, other: &Self, axes: &[usize]) -> bool {
                axes.iter().all(|&axis| self.min[axis] <= other.max[axis] && other.min[axis] <= self.max[axis])
            }

            pub(super) fn contains(&self, inner: &Self) -> bool {
                (0..3).all(|axis| self.min[axis] <= inner.min[axis] && inner.max[axis] <= self.max[axis])
            }
        }

        fn changes(target: &Box3, boxes: &[&Box3], axis: usize) -> Vec<i32> {
            let mut result = Vec::with_capacity(1 + boxes.len() * 2);
            result.push(target.min[axis]);
            for part in boxes {
                if part.min[axis] > target.min[axis] {
                    result.push(part.min[axis]);
                }
                if part.max[axis] < target.max[axis] {
                    result.push(part.max[axis] + 1);
                }
            }
            result.sort_unstable();
            result.dedup();
            result
        }

        /// The active box union changes only at closed-cell boundary planes.
        pub(super) fn covers(target: &Box3, boxes: &[Box3]) -> bool {
            if boxes.iter().any(|part| part.contains(target)) {
                return true;
            }
            let overlapping: Vec<_> = boxes.iter().filter(|part| target.intersects(part, &[0, 1, 2])).collect();
            for y in changes(target, &overlapping, 1) {
                let layer: Vec<_> = overlapping.iter().copied().filter(|part| (part.min[1]..=part.max[1]).contains(&y)).collect();
                for z in changes(target, &layer, 2) {
                    let mut row: Vec<_> = layer.iter().filter(|part| (part.min[2]..=part.max[2]).contains(&z))
                        .map(|part| (part.min[0], part.max[0])).collect();
                    row.sort_unstable();
                    let mut end = target.min[0] - 1;
                    for (start, last) in row {
                        if start > end + 1 {
                            break;
                        }
                        end = end.max(last);
                        if end >= target.max[0] {
                            break;
                        }
                    }
                    if end < target.max[0] {
                        return false;
                    }
                }
            }
            true
        }
    }

    mod loft {
        use serde_json::Value;

        use super::{choice, finite, geometry, invalid, list, shape, Box3, Result, AXIS};

        const MAX_SLICES: usize = 64;
        const MAX_GUIDE_WORK: usize = 600_000;
        const MAX_LAYOUT_WORK: usize = 2_000_000;
        const MAX_RECIPE_SLICES: usize = 4096;
        const RADIANS: f64 = std::f64::consts::PI / 180.0;

        #[derive(Default)]
        pub(super) struct Budget {
            slices: usize,
            work: usize,
        }

        impl Budget {
            fn add_slices(&mut self, slices: usize) -> Result<()> {
                // The recipe cap is lower than the per-layout cap of 256 * 64.
                self.slices += slices;
                if self.slices > MAX_RECIPE_SLICES {
                    return Err(invalid("loft slice budget"));
                }
                Ok(())
            }

            fn add_work(&mut self, guide: &mut usize, work: usize) -> Result<()> {
                // The layout cap also guarantees the recipe's 8,000,000 work cap.
                *guide += work;
                self.work += work;
                if *guide > MAX_GUIDE_WORK || self.work > MAX_LAYOUT_WORK {
                    return Err(invalid("loft coverage work budget"));
                }
                Ok(())
            }
        }

        #[derive(Clone, Copy)]
        struct Slice {
            y: f64,
            cx: f64,
            cz: f64,
            rx: f64,
            rz: f64,
            yaw: f64,
        }

        impl Slice {
            fn read(value: &Value) -> Result<Self> {
                // The TS reader resolves center, interpolation and yaw defaults. The
                // persisted macro already contains that normalized output.
                shape(value, &["y", "cx", "cz", "rx", "rz", "yaw"], &[])?;
                let extent = f64::from(AXIS);
                let cx = finite(&value["cx"], -0.5, extent - 0.5)?;
                let cz = finite(&value["cz"], -0.5, extent - 0.5)?;
                let rx = finite(&value["rx"], 0.0, extent / 2.0)?;
                let rz = finite(&value["rz"], 0.0, extent / 2.0)?;
                if rx == 0.0 || rz == 0.0 {
                    return Err(invalid("loft radius"));
                }
                Ok(Self { y: finite(&value["y"], 0.0, extent)?, cx, cz, rx, rz,
                    yaw: finite(&value["yaw"], -1440.0, 1440.0)? })
            }

            fn interpolate(self, next: Self, y: f64) -> Self {
                if y <= self.y {
                    return self;
                }
                if y >= next.y {
                    return next;
                }
                let ratio = (y - self.y) / (next.y - self.y);
                let mix = |first: f64, last: f64| first + (last - first) * ratio;
                Self { y, cx: mix(self.cx, next.cx), cz: mix(self.cz, next.cz),
                    rx: mix(self.rx, next.rx), rz: mix(self.rz, next.rz), yaw: mix(self.yaw, next.yaw) }
            }
        }

        fn cosine(degrees: f64) -> f64 {
            let reduced = degrees % 360.0;
            let wrapped = if reduced < 0.0 { reduced + 360.0 } else { reduced };
            match wrapped {
                0.0 => 1.0,
                90.0 | 270.0 => 0.0,
                180.0 => -1.0,
                _ => (wrapped * RADIANS).cos(),
            }
        }

        fn projection(start: f64, end: f64, peak: f64) -> f64 {
            if ((start - peak) / 180.0).ceil() <= ((end - peak) / 180.0).floor() {
                return 1.0;
            }
            cosine(start - peak).abs().max(cosine(end - peak).abs())
        }

        fn first_overlapping_cell(center: f64, half: f64) -> i32 {
            let floor = center.floor();
            let cell = if center > floor + 0.5 { floor + 1.0 } else { floor };
            (cell - (half - (center - (cell - 0.5))).ceil().max(0.0)) as i32
        }

        fn last_overlapping_cell(center: f64, half: f64) -> i32 {
            let floor = center.floor();
            let cell = if center >= floor + 0.5 { floor + 1.0 } else { floor };
            (cell + (half - (cell + 0.5 - center)).ceil().max(0.0)) as i32
        }

        fn segment_envelope(first: Slice, last: Slice, layer: i32) -> Box3 {
            let rx = first.rx.max(last.rx);
            let rz = first.rz.max(last.rz);
            let major = rx.max(rz);
            let minor = rx.min(rz);
            let start = first.yaw.min(last.yaw);
            let end = first.yaw.max(last.yaw);
            let peak_x = if rx >= rz { 0.0 } else { 90.0 };
            let radius = |peak| {
                let p = projection(start, end, peak);
                if major == minor || p == 1.0 { major } else { (major * p).hypot(minor * (1.0 - p * p).sqrt()) }
            };
            let hx = radius(peak_x);
            let hz = radius(90.0 - peak_x);
            Box3 {
                min: [first_overlapping_cell(first.cx.min(last.cx), hx), layer,
                    first_overlapping_cell(first.cz.min(last.cz), hz)],
                max: [last_overlapping_cell(first.cx.max(last.cx), hx), layer,
                    last_overlapping_cell(first.cz.max(last.cz), hz)],
            }
        }

        fn coverage(slices: &[Slice], boxes: &[Box3], budget: &mut Budget) -> Result<()> {
            let mut breaks: Vec<_> = boxes.iter().flat_map(|part| [part.min[1], part.max[1] + 1]).collect();
            breaks.sort_unstable();
            breaks.dedup();
            let mut work = 0;
            for window in slices.windows(2) {
                let (first, last) = (window[0], window[1]);
                let mut heights = vec![first.y];
                heights.extend(breaks.iter().map(|&y| f64::from(y)).filter(|&y| first.y < y && y < last.y));
                heights.push(last.y);
                budget.add_work(&mut work, breaks.len() + heights.len() * boxes.len())?;
                for cut in heights.windows(2) {
                    let (from, to) = (cut[0], cut[1]);
                    let active: Vec<_> = boxes.iter().copied()
                        .filter(|part| f64::from(part.min[1]) <= from && to <= f64::from(part.max[1] + 1)).collect();
                    let target = segment_envelope(first.interpolate(last, from), first.interpolate(last, to), from.floor() as i32);
                    if active.iter().any(|part| part.contains(&target)) {
                        continue;
                    }
                    budget.add_work(&mut work, active.len().pow(2))?;
                    if !geometry::covers(&target, &active) {
                        return Err(invalid("loft envelope outside guide box union"));
                    }
                }
            }
            Ok(())
        }

        pub(super) fn validate(value: &Value, boxes: &[Box3], budget: &mut Budget) -> Result<()> {
            shape(value, &["kind", "interpolation", "slices"], &[])?;
            choice(&value["kind"], &["ellipse"])?;
            choice(&value["interpolation"], &["linear"])?;
            let rows = list(&value["slices"], 2, MAX_SLICES)?;
            budget.add_slices(rows.len())?;
            let slices = rows.iter().map(Slice::read).collect::<Result<Vec<_>>>()?;
            if slices.windows(2).any(|pair| pair[0].y >= pair[1].y) {
                return Err(invalid("loft slice height order"));
            }
            coverage(&slices, boxes, budget)
        }
    }
}
