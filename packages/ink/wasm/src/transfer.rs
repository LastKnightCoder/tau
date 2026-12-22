//! Page identity travels with the snapshot; a returned edit must still match its starting revision.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use tau_ink_document::{decode, encode, Document, Frame, MAX_FRAME_BYTES};

const MAX_BYTES: usize = MAX_FRAME_BYTES.div_ceil(3) * 4 + 512;
thread_local! {
    static BUFFER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Sheet {
    page: String,
    base: Option<String>,
    document: Document,
}

fn valid(page: &str, base: &str) -> bool {
    (1..=80).contains(&page.len())
        && page.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        && (base.is_empty() || base.len() == 64 && base.bytes().all(|c| c.is_ascii_hexdigit()))
}

fn export(bytes: &[u8]) -> Option<Vec<u8>> {
    let sheet: Sheet = serde_json::from_slice(bytes).ok()?;
    let base = sheet.base.as_deref().unwrap_or_default();
    if !valid(&sheet.page, base) {
        return None;
    }
    let frame = encode(&Frame::Snapshot(sheet.document)).ok()?;
    let text = format!("tauink1.{}.{base}.{}", sheet.page, STANDARD.encode(frame));
    let hash = Sha256::digest(text.as_bytes());
    Some(format!("{text}.{hash:x}").into_bytes())
}

fn import(bytes: &[u8]) -> Option<Vec<u8>> {
    let (text, tag) = std::str::from_utf8(bytes).ok()?.rsplit_once('.')?;
    if format!("{:x}", Sha256::digest(text.as_bytes())) != tag {
        return None;
    }
    let mut parts = text.split('.');
    if parts.next()? != "tauink1" {
        return None;
    }
    let page = parts.next()?;
    let base = parts.next()?;
    if !valid(page, base) {
        return None;
    }
    let body = STANDARD.decode(parts.next()?).ok()?;
    if parts.next().is_some() {
        return None;
    }
    let Frame::Snapshot(document) = decode(&body).ok()? else {
        return None;
    };
    serde_json::to_vec(&Sheet {
        page: page.into(),
        base: (!base.is_empty()).then(|| base.into()),
        document,
    })
    .ok()
}

#[no_mangle]
pub extern "C" fn packet_input(length: usize) -> *mut u8 {
    if length == 0 || length > MAX_BYTES {
        return std::ptr::null_mut();
    }
    BUFFER.with_borrow_mut(|bytes| {
        bytes.resize(length, 0);
        bytes.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn packet_convert(packing: bool) -> usize {
    BUFFER.with_borrow_mut(|bytes| {
        let result = if packing {
            export(bytes)
        } else {
            import(bytes)
        };
        *bytes = result.filter(|r| r.len() <= MAX_BYTES).unwrap_or_default();
        bytes.len()
    })
}

#[no_mangle]
pub extern "C" fn packet_output() -> *const u8 {
    BUFFER.with_borrow(|bytes| bytes.as_ptr())
}

#[no_mangle]
pub extern "C" fn board_convert(packing: bool) -> usize {
    use tau_ink_document::{decode_board_stroke, encode_board_stroke};
    BUFFER.with_borrow_mut(|bytes| {
        let result = if packing {
            serde_json::from_slice(bytes)
                .ok()
                .and_then(|stroke| encode_board_stroke(&stroke).ok())
                .map(|body| STANDARD.encode(body).into_bytes())
        } else {
            STANDARD
                .decode(&*bytes)
                .ok()
                .and_then(|body| decode_board_stroke(&body).ok())
                .and_then(|stroke| serde_json::to_vec(&stroke).ok())
        };
        *bytes = result.unwrap_or_default();
        bytes.len()
    })
}
