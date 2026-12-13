//! Validation of the normalized offline PNGs written by Studio and project imports.
use super::{fields, integer, invalid, space, Validation};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use flate2::{Decompress, FlushDecompress, Status};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

const MAX_BYTES: usize = 2 * 1024 * 1024;
const MAX_NODE_BYTES: usize = 8 * 1024 * 1024;
const MAX_DIMENSION: i64 = 1536;

fn identifier(value: &Value) -> Option<&str> {
    value.as_str().filter(|id| {
        (1..=128).contains(&id.len())
            && id.as_bytes()[0].is_ascii_alphanumeric()
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_.:-".contains(&byte))
    })
}

fn source_url(value: &Value) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    let Some((scheme, rest)) = text.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap();
    text.encode_utf16().count() <= 2048
        && (scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        && !authority.is_empty()
        && !authority.contains('@')
        && !text
            .chars()
            .any(|c| space(c) || c <= '\u{001f}' || c == '\u{007f}' || c == '\\')
        && url::Url::parse(text).is_ok_and(|url| {
            url.has_host() && url.username().is_empty() && url.password().is_none()
        })
}

fn crop(value: &Value) -> bool {
    if !fields(value, &["x", "y", "width", "height"], &[]) {
        return false;
    }
    let Some([x, y, width, height]) = (|| {
        Some([
            value["x"].as_f64()?,
            value["y"].as_f64()?,
            value["width"].as_f64()?,
            value["height"].as_f64()?,
        ])
    })() else {
        return false;
    };
    x >= 0.0 && y >= 0.0 && width > 0.0 && height > 0.0 && x + width <= 1.0 && y + height <= 1.0
}

fn normalized_png(bytes: &[u8], width: usize, height: usize) -> Option<()> {
    let u32_at = |at| Some(u32::from_be_bytes(bytes.get(at..at + 4)?.try_into().ok()?) as usize);
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || bytes.len() < 45
        || u32_at(8)? != 13
        || &bytes[12..16] != b"IHDR"
        || u32_at(16)? != width
        || u32_at(20)? != height
        || bytes[24] != 8
        || !matches!(bytes[25], 2 | 6)
        || bytes[26..29] != [0, 0, 0]
    {
        return None;
    }
    let stride = width * (if bytes[25] == 6 { 4 } else { 3 }) + 1;
    let mut compressed = Vec::new();
    let mut offset = 8;
    let mut ended = false;
    for _ in 0..16_384 {
        let length = u32_at(offset)?;
        let data_start = offset.checked_add(8)?;
        let end = data_start.checked_add(length)?;
        let chunk = bytes.get(offset + 4..end)?;
        if crc32fast::hash(chunk) as usize != u32_at(end)? {
            return None;
        }
        match &chunk[..4] {
            b"IHDR" if offset == 8 => {}
            b"IDAT" => compressed.extend_from_slice(&chunk[4..]),
            b"IEND" if length == 0 && end + 4 == bytes.len() => {
                ended = true;
                break;
            }
            _ => return None,
        }
        offset = end + 4;
    }
    if !ended {
        return None;
    }
    let length = stride * height;
    let mut output = vec![0; length + 1];
    let mut inflate = Decompress::new(true);
    if inflate
        .decompress(&compressed, &mut output, FlushDecompress::Finish)
        .ok()?
        != Status::StreamEnd
        || inflate.total_out() != length as u64
        || inflate.total_in() != compressed.len() as u64
        || output[..length].chunks_exact(stride).any(|row| row[0] > 4)
    {
        return None;
    }
    Some(())
}

pub(super) fn validate(value: &Value) -> Validation {
    let Some(assets) = value.as_array() else {
        return invalid("reference manifest");
    };
    let mut ids = HashSet::new();
    let mut sizes = HashMap::new();
    for asset in assets {
        if !fields(
            asset,
            &[
                "nodeId",
                "refId",
                "mimeType",
                "width",
                "height",
                "byteLength",
                "sha256",
                "base64",
                "facing",
            ],
            &["sourceUrl", "crop"],
        ) || asset["mimeType"] != "image/png"
            || !matches!(
                asset["facing"].as_str(),
                Some("front" | "back" | "left" | "right")
            )
            || asset
                .get("sourceUrl")
                .is_some_and(|value| !source_url(value))
            || asset.get("crop").is_some_and(|value| !crop(value))
        {
            return invalid("reference metadata");
        }
        let (Some(node), Some(id), Some(width), Some(height), Some(encoded)) = (
            identifier(&asset["nodeId"]),
            identifier(&asset["refId"]),
            integer(&asset["width"], 1).filter(|value| *value <= MAX_DIMENSION),
            integer(&asset["height"], 1).filter(|value| *value <= MAX_DIMENSION),
            asset["base64"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= MAX_BYTES.div_ceil(3) * 4),
        ) else {
            return invalid("reference entry");
        };
        let Ok(bytes) = STANDARD.decode(encoded) else {
            return invalid("reference base64");
        };
        let size = sizes.entry(node).or_insert(0);
        *size += bytes.len();
        if *size > MAX_NODE_BYTES {
            return invalid("reference node byte quota (8 MiB)");
        }
        if bytes.len() > MAX_BYTES
            || integer(&asset["byteLength"], 1) != Some(bytes.len() as i64)
            || !ids.insert(id)
            || asset["sha256"] != format!("{:x}", Sha256::digest(&bytes))
            || normalized_png(&bytes, width as usize, height as usize).is_none()
        {
            return invalid("reference copy");
        }
    }
    Ok(())
}
