use flate2::{Decompress, FlushDecompress, Status};
use serde_json::{json, Map, Value};

const DAMAGED: &str = "REPLICA_STORAGE_DAMAGED: 旧行不能证明无损转换，原材料保留";

struct Reader<'a> {
    bytes: &'a [u8],
    position: usize,
}
impl<'a> Reader<'a> {
    fn take(&mut self, length: usize) -> Result<&'a [u8], String> {
        let end = self.position.checked_add(length).ok_or(DAMAGED)?;
        let bytes = self.bytes.get(self.position..end).ok_or(DAMAGED)?;
        self.position = end;
        Ok(bytes)
    }
    fn byte(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    fn flag(&mut self) -> Result<bool, String> {
        match self.byte()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(DAMAGED.into()),
        }
    }
    fn uint(&mut self) -> Result<usize, String> {
        let mut value = 0u64;
        for shift in (0..=49).step_by(7) {
            let byte = self.byte()?;
            value |= u64::from(byte & 127) << shift;
            if byte < 128 && value <= 9_007_199_254_740_991 {
                return usize::try_from(value).map_err(|_| DAMAGED.into());
            }
        }
        Err(DAMAGED.into())
    }
    fn count(&mut self) -> Result<usize, String> {
        let count = self.uint()?;
        if count > self.bytes.len() - self.position {
            return Err(DAMAGED.into());
        }
        Ok(count)
    }
    fn data(&mut self) -> Result<&'a [u8], String> {
        let length = self.uint()?;
        self.take(length)
    }
    fn text(&mut self) -> Result<String, String> {
        std::str::from_utf8(self.data()?)
            .map(str::to_owned)
            .map_err(|_| DAMAGED.into())
    }
    fn reference(&mut self) -> Result<Value, String> {
        Ok(json!({"table":self.text()?,"key":self.text()?,"birth":self.text()?}))
    }
    fn sql(&mut self) -> Result<Value, String> {
        Ok(match self.byte()? {
            0 => json!({"kind":"null"}),
            1 => {
                let integer = match self.byte()? {
                    0 => {
                        let first = self.byte()?;
                        let negative = first & 64 != 0;
                        let mut value = u64::from(first & 63);
                        let mut more = first & 128 != 0;
                        let mut shift = 6;
                        while more {
                            if shift > 48 {
                                return Err(DAMAGED.into());
                            }
                            let next = self.byte()?;
                            value |= u64::from(next & 127) << shift;
                            shift += 7;
                            more = next & 128 != 0;
                        }
                        if value > 9_007_199_254_740_991 {
                            return Err(DAMAGED.into());
                        }
                        if negative {
                            -(value as i64)
                        } else {
                            value as i64
                        }
                    }
                    1 => i64::from_be_bytes(self.take(8)?.try_into().map_err(|_| DAMAGED)?),
                    _ => return Err(DAMAGED.into()),
                };
                json!({"kind":"integer","value":integer.to_string()})
            }
            2 => {
                let value = f64::from_be_bytes(self.take(8)?.try_into().map_err(|_| DAMAGED)?);
                if !value.is_finite() {
                    return Err(DAMAGED.into());
                }
                json!({"kind":"real","value":value})
            }
            3 => json!({"kind":"text","value":self.text()?}),
            4 => {
                const DIGITS: &[u8] = b"0123456789abcdef";
                let bytes = self.data()?;
                let mut value = String::with_capacity(bytes.len().checked_mul(2).ok_or(DAMAGED)?);
                for byte in bytes {
                    value.push(DIGITS[usize::from(byte >> 4)] as char);
                    value.push(DIGITS[usize::from(byte & 15)] as char);
                }
                json!({"kind":"blob","value":value})
            }
            _ => return Err(DAMAGED.into()),
        })
    }
    fn field(&mut self) -> Result<Value, String> {
        match self.byte()? {
            1 => Ok(json!({"kind":"reference","target":self.reference()?})),
            0 => {
                let count = self.count()?;
                let mut values = Vec::with_capacity(count);
                for _ in 0..count {
                    values.push(self.sql()?);
                }
                let mut field = json!({"kind":"values","values":values});
                if self.flag()? {
                    let count = self.count()?;
                    let mut references = Vec::with_capacity(count);
                    for _ in 0..count {
                        references
                            .push(json!({"target":self.reference()?,"required":self.flag()?}));
                    }
                    field["references"] = json!(references);
                }
                Ok(field)
            }
            _ => Err(DAMAGED.into()),
        }
    }
    fn end(&self) -> Result<(), String> {
        if self.position != self.bytes.len() {
            return Err(DAMAGED.into());
        }
        Ok(())
    }
}

pub(super) fn key(bytes: &[u8]) -> Result<Value, String> {
    if !bytes.starts_with(&[0xa1, 1]) {
        let value: Value = serde_json::from_slice(bytes).map_err(|_| DAMAGED)?;
        if !value.is_array() {
            return Err(DAMAGED.into());
        }
        return Ok(value);
    }
    let mut reader = Reader { bytes, position: 2 };
    let count = reader.count()?;
    let mut values = Vec::with_capacity(count);
    for _ in 0..count {
        values.push(reader.sql()?);
    }
    reader.end()?;
    Ok(Value::Array(values))
}

pub(super) fn length(bytes: &[u8], prefix: &[u8; 4]) -> Result<(usize, usize), String> {
    if !bytes.starts_with(prefix) {
        return Err(DAMAGED.into());
    }
    let end = bytes[4..bytes.len().min(15)]
        .iter()
        .position(|byte| *byte == b'|')
        .ok_or(DAMAGED)?
        + 4;
    let text = std::str::from_utf8(&bytes[4..end]).map_err(|_| DAMAGED)?;
    let length = text.parse::<u32>().map_err(|_| DAMAGED)?;
    if length == 0 || length.to_string() != text {
        return Err(DAMAGED.into());
    }
    Ok((length as usize, end + 1))
}

pub(super) fn decode(
    bytes: &[u8],
    reference: [&str; 3],
    dictionary: &[u8],
) -> Result<Value, String> {
    decode_limited(bytes, reference, dictionary, u32::MAX as usize)
}

pub(super) fn decode_limited(
    bytes: &[u8],
    reference: [&str; 3],
    dictionary: &[u8],
    limit: usize,
) -> Result<Value, String> {
    let (logical_bytes, start) = length(bytes, &[0x54, 0x52, 1, 0])?;
    if logical_bytes > limit {
        return Err(DAMAGED.into());
    }
    let mut outer = Reader {
        bytes,
        position: start,
    };
    let expected = outer.uint()?;
    if expected == 0 || expected > limit {
        return Err(DAMAGED.into());
    }
    let compressed = &bytes[outer.position..];
    let mut decoder = Decompress::new(true);
    let mut buffer = vec![0; expected.min(65536)];
    let mut restored = Vec::new();
    let mut provided = false;
    loop {
        let before_in = decoder.total_in();
        let before_out = decoder.total_out();
        let result = decoder.decompress(
            &compressed[before_in as usize..],
            &mut buffer,
            FlushDecompress::None,
        );
        if decoder.total_out() > expected as u64 {
            return Err(DAMAGED.into());
        }
        restored.extend_from_slice(&buffer[..(decoder.total_out() - before_out) as usize]);
        match result {
            Ok(Status::StreamEnd) => break,
            Err(error) if error.needs_dictionary().is_some() && !provided => {
                if decoder.set_dictionary(dictionary).map_err(|_| DAMAGED)?
                    != error.needs_dictionary().ok_or(DAMAGED)?
                {
                    return Err(DAMAGED.into());
                }
                provided = true;
            }
            Err(_) => return Err(DAMAGED.into()),
            _ if decoder.total_in() == before_in && decoder.total_out() == before_out => {
                return Err(DAMAGED.into())
            }
            _ => {}
        }
    }
    if restored.len() != expected || decoder.total_in() != compressed.len() as u64 {
        return Err(DAMAGED.into());
    }
    let mut reader = Reader {
        bytes: &restored,
        position: 0,
    };
    let deleted = reader.flag()?;
    let count = reader.count()?;
    let mut versions = Vec::with_capacity(count);
    for _ in 0..count {
        let clock = reader.text()?;
        let actor = reader.text()?;
        let sequence = reader.text()?;
        let event = reader.text()?;
        versions.push((
            json!({"clock":clock,"actor":actor,"sequence":sequence}),
            event,
        ));
    }
    let lifecycle = versions.get(reader.uint()?).ok_or(DAMAGED)?.clone();
    let mut fields = Map::new();
    let count = reader.count()?;
    for _ in 0..count {
        let id = reader.text()?;
        let (stamp, event) = versions.get(reader.uint()?).ok_or(DAMAGED)?.clone();
        let value = reader.field()?;
        let mut field = json!({"stamp":stamp,"event":event,"value":value});
        if reader.flag()? {
            let count = reader.count()?;
            let mut sources = Vec::with_capacity(count);
            for _ in 0..count {
                sources.push(reader.text()?);
            }
            field["sources"] = json!(sources);
        }
        if fields.insert(id, field).is_some() {
            return Err(DAMAGED.into());
        }
    }
    reader.end()?;
    let row = json!({"ref":{"table":reference[0],"key":reference[1],"birth":reference[2]},"deleted":deleted,"lifecycle":lifecycle.0,"lifecycleEvent":lifecycle.1,"fields":fields});
    if super::json_bytes(&row)? != logical_bytes as u64 {
        return Err(DAMAGED.into());
    }
    Ok(row)
}

pub(super) struct Witness {
    pub origin: i64,
    pub bytes: u64,
    pub sha: String,
}
pub(super) fn witness(bytes: &[u8]) -> Result<Option<Witness>, String> {
    if !bytes.starts_with(&[0x54, 0x57]) {
        return Ok(None);
    }
    let (logical_bytes, start) = length(bytes, &[0x54, 0x57, 1, 0])?;
    let mut reader = Reader {
        bytes,
        position: start,
    };
    let origin = reader.uint()?;
    let digest = reader.data()?;
    reader.end()?;
    if origin == 0 || digest.len() != 32 {
        return Err(DAMAGED.into());
    }
    let mut sha = String::with_capacity(64);
    const DIGITS: &[u8] = b"0123456789abcdef";
    for byte in digest {
        sha.push(DIGITS[usize::from(byte >> 4)] as char);
        sha.push(DIGITS[usize::from(byte & 15)] as char);
    }
    Ok(Some(Witness {
        origin: origin as i64,
        bytes: logical_bytes as u64,
        sha,
    }))
}
