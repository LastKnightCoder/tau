//! Experimental immutable whiteboard original. Position and erasures belong to the host.
use crate::{codec, Brush, Error, Samples, Source, Stroke, Tool, MAX_POINTS};
use serde::{Deserialize, Serialize};

const MAGIC: &[u8; 4] = b"INB\x01";
const HEADER_LIMIT: usize = 512;

#[derive(Serialize, Deserialize)]
struct Header(String, Brush, Tool, u8, f64, Source);

pub fn encode_board_stroke(stroke: &Stroke) -> Result<Vec<u8>, Error> {
    stroke.validate()?;
    if stroke.dx != 0.0 || stroke.dy != 0.0 || !stroke.cuts.is_empty() {
        return Err(Error::Invalid);
    }
    let header = serde_json::to_vec(&Header(
        stroke.id.clone(),
        stroke.brush,
        stroke.tool,
        stroke.color,
        stroke.scale,
        stroke.source,
    ))
    .map_err(|_| Error::Invalid)?;
    if header.len() > HEADER_LIMIT {
        return Err(Error::Limit);
    }
    let rows = stroke.rows.points();
    let mut data = Vec::with_capacity(2 + header.len() + rows.len() * 16);
    data.extend((header.len() as u16).to_le_bytes());
    data.extend(header);
    let start = data.len();
    data.resize(start + rows.len() * 16, 0);
    // 在位模式上做可逆差分，按字节平面排列，使匀速时间、相近压力的高位能连续压缩。
    let mut previous = [0u32; 4];
    for (i, row) in rows.iter().enumerate() {
        for (lane, v) in row.iter().enumerate() {
            let delta = v.to_bits().wrapping_sub(previous[lane]);
            previous[lane] = v.to_bits();
            for (b, value) in delta.to_le_bytes().into_iter().enumerate() {
                data[start + (4 * lane + b) * rows.len() + i] = value;
            }
        }
    }
    codec::compress(MAGIC, &data)
}

pub fn decode_board_stroke(encoded: &[u8]) -> Result<Stroke, Error> {
    let data = codec::decompress(MAGIC, encoded, 2 + HEADER_LIMIT + 16 * MAX_POINTS)?;
    let [a, b, rest @ ..] = data.as_slice() else {
        return Err(Error::Corrupt);
    };
    let size = u16::from_le_bytes([*a, *b]) as usize;
    if size > HEADER_LIMIT {
        return Err(Error::Limit);
    }
    let (header, body) = rest.split_at_checked(size).ok_or(Error::Corrupt)?;
    let Header(id, brush, tool, color, scale, source) =
        serde_json::from_slice(header).map_err(|_| Error::Corrupt)?;
    let count = body.len() / 16;
    if count == 0 || count > MAX_POINTS || body.len() != 16 * count {
        return Err(Error::Corrupt);
    }
    let mut previous = [0u32; 4];
    let mut points = Vec::with_capacity(count);
    for i in 0..count {
        points.push(std::array::from_fn(|lane| {
            let bits =
                u32::from_le_bytes(std::array::from_fn(|b| body[(4 * lane + b) * count + i]));
            previous[lane] = previous[lane].wrapping_add(bits);
            f32::from_bits(previous[lane])
        }));
    }
    let stroke = Stroke {
        id,
        brush,
        rows: Samples::new(points)?,
        tool,
        color,
        scale,
        source,
        dx: 0.0,
        dy: 0.0,
        cuts: [].into(),
    };
    stroke.validate()?;
    Ok(stroke)
}
