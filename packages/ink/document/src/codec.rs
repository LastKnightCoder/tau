use crate::{Brush, Change, Document, Error, Stroke};
use flate2::{write::ZlibEncoder, Compression, Decompress, FlushDecompress, Status};
use serde::{Deserialize, Serialize};
use std::{io::Write, sync::Arc};

pub const MAX_FRAME_BYTES: usize = 24 * 1024 * 1024;
const MAGIC: &[u8; 4] = b"INK\x01";

#[derive(Debug, Serialize, Deserialize)]
pub enum Frame {
    Snapshot(Document),
    Delta(Change),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    config: Brush,
    strokes: Vec<Arc<Stroke>>,
}

impl<'de> Deserialize<'de> for Document {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let snapshot = Snapshot::deserialize(deserializer)?;
        Document::new(snapshot.config, snapshot.strokes).map_err(serde::de::Error::custom)
    }
}

// Experimental envelope shared by snapshots and single-gesture deltas.
pub fn encode(frame: &Frame) -> Result<Vec<u8>, Error> {
    let json = serde_json::to_vec(frame).map_err(|_| Error::Invalid)?;
    compress(MAGIC, &json)
}

pub(crate) fn compress(magic: &[u8; 4], payload: &[u8]) -> Result<Vec<u8>, Error> {
    if payload.len() > MAX_FRAME_BYTES {
        return Err(Error::Limit);
    }
    let mut out = magic.to_vec();
    out.extend((payload.len() as u32).to_le_bytes());
    let mut compressor = ZlibEncoder::new(out, Compression::fast());
    compressor.write_all(payload).map_err(|_| Error::Corrupt)?;
    let encoded = compressor.finish().map_err(|_| Error::Corrupt)?;
    if encoded.len() > MAX_FRAME_BYTES {
        return Err(Error::Limit);
    }
    Ok(encoded)
}

pub fn decode(bytes: &[u8]) -> Result<Frame, Error> {
    serde_json::from_slice(&decompress(MAGIC, bytes, MAX_FRAME_BYTES)?).map_err(|_| Error::Corrupt)
}

pub(crate) fn decompress(magic: &[u8; 4], bytes: &[u8], limit: usize) -> Result<Vec<u8>, Error> {
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(Error::Limit);
    }
    let (header, payload) = bytes.split_at_checked(8).ok_or(Error::Corrupt)?;
    if &header[..4] != magic {
        return Err(Error::Version);
    }
    let size = u32::from_le_bytes(header[4..].try_into().map_err(|_| Error::Corrupt)?) as usize;
    if size > limit {
        return Err(Error::Limit);
    }
    let mut plain = vec![0; size + 1];
    let mut decoder = Decompress::new(true);
    let status = decoder
        .decompress(payload, &mut plain, FlushDecompress::Finish)
        .map_err(|_| Error::Corrupt)?;
    if status != Status::StreamEnd
        || decoder.total_in() != payload.len() as u64
        || decoder.total_out() != size as u64
    {
        return Err(Error::Corrupt);
    }
    plain.truncate(size);
    Ok(plain)
}
