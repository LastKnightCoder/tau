use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

pub(super) const INVALID: &str = "PDF_INK_INVALID";
pub(super) const CHANGED: &str = "PDF_INK_SOURCE_CHANGED";
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub pdf_id: i64,
    pub created_at: i64,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub source_id: Option<String>,
    pub file_path: String,
    pub is_local: bool,
    pub remote_url: String,
    pub revision: String,
    pub page_count: i64,
}

impl Source {
    pub(super) fn check(&self) -> Result<(), String> {
        if !(1..=MAX_SAFE_INTEGER).contains(&self.pdf_id)
            || self.created_at.unsigned_abs() > MAX_SAFE_INTEGER as u64
            || !(1..=MAX_SAFE_INTEGER).contains(&self.page_count)
            || self.revision.len() != 64
            || !self
                .revision
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return Err(CHANGED.into());
        }
        Ok(())
    }

    pub(super) fn check_page(&self, page_index: i64) -> Result<(), String> {
        if (0..self.page_count).contains(&page_index) {
            Ok(())
        } else {
            Err("PDF_INK_PAGE_INVALID".into())
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Stroke {
    pub id: String,
    pub created_at: i64,
    pub ink: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Erasure {
    pub id: String,
    pub stroke_id: String,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub mask: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Target {
    pub id: String,
    pub stroke_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Move {
    pub stroke_id: String,
    pub expected: String,
    pub expected_transform: Option<String>,
    pub placement: String,
    pub dx: f64,
    pub dy: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TransformEdit {
    pub stroke_id: String,
    pub expected: String,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub expected_transform: Option<String>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub transform: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(super) enum Edit {
    Add { stroke: Stroke },
    Move { moves: Vec<Move> },
    Transform { transforms: Vec<TransformEdit> },
    Erase { erasures: Vec<Erasure> },
    Restore { targets: Vec<Target> },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Operation {
    #[serde(default)]
    pub requires: Vec<String>,
    pub id: String,
    pub page_index: i64,
    pub edit: Edit,
}

// 省略表示按默认值解释，显式 null 不属于笔迹格式。
fn optional_number<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Brush {
    mode: f64,
    #[serde(default, deserialize_with = "optional_number")]
    curve: Option<f64>,
    width: f64,
    response: f64,
    beta: f64,
    #[serde(default, deserialize_with = "optional_number")]
    motion_scale: Option<f64>,
}

#[derive(Deserialize)]
struct Ink {
    version: f64,
    tool: String,
    color: String,
    opacity: f64,
    brush: Brush,
    width: f64,
    height: f64,
    samples: String,
}

#[derive(Deserialize)]
struct Mask {
    version: f64,
    radius: f64,
    points: String,
}

#[derive(Deserialize)]
struct Transform {
    version: f64,
    id: String,
    scale: f64,
    rotation: f64,
    tx: f64,
    ty: f64,
}

pub(super) fn transform_id(text: &str) -> Result<String, String> {
    if text.len() > 512 || !text.trim_start().starts_with('{') {
        return Err(INVALID.into());
    }
    let value: Value = serde_json::from_str(text).map_err(|_| INVALID)?;
    let t: Transform = serde_json::from_value(value).map_err(|_| INVALID)?;
    if t.version != 1.
        || !valid_id(&t.id)
        || !(0.05..=20.).contains(&t.scale)
        || t.rotation.abs() > 180.
        || !coordinate(t.tx)
        || !coordinate(t.ty)
    {
        return Err(INVALID.into());
    }
    Ok(t.id)
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn unique<T>(items: &[T], key: impl Fn(&T) -> &str) -> bool {
    let mut ids = HashSet::new();
    (1..=100_000).contains(&items.len())
        && items.iter().all(|item| {
            let id = key(item);
            valid_id(id) && ids.insert(id)
        })
}

fn coordinate(n: f64) -> bool {
    n.abs() <= 10_000_000.
}

fn valid_points(text: &str, stride: usize) -> bool {
    if text.is_empty() || text.len() > 8 * 1024 * 1024 {
        return false;
    }
    let Ok(bytes) = STANDARD.decode(text) else {
        return false;
    };
    if bytes.len() % (stride * 4) != 0 {
        return false;
    }
    let mut time = 0.;
    for point in bytes.chunks_exact(stride * 4) {
        let read =
            |i: usize| f32::from_le_bytes([point[i], point[i + 1], point[i + 2], point[i + 3]]);
        if !coordinate(read(0).into()) || !coordinate(read(4).into()) {
            return false;
        }
        if stride == 4 {
            let p = read(8);
            let t = read(12);
            if !(p == -1. || (0. ..=1.).contains(&p)) || !t.is_finite() || t < time {
                return false;
            }
            time = t;
        }
    }
    true
}

fn valid_ink(text: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return false;
    };
    if !value["brush"].is_object() {
        return false;
    }
    let Ok(ink) = serde_json::from_value::<Ink>(value) else {
        return false;
    };
    let b = ink.brush;
    ink.version == 1.
        && matches!(ink.tool.as_str(), "pen" | "mono" | "high")
        && ink.color.len() == 7
        && ink.color.starts_with('#')
        && ink.color.bytes().skip(1).all(|b| b.is_ascii_hexdigit())
        && ink.opacity > 0.
        && ink.opacity <= 1.
        && ink.width > 0.
        && coordinate(ink.width)
        && ink.height > 0.
        && coordinate(ink.height)
        && (0. ..=14.).contains(&b.mode)
        && b.mode.fract() == 0.
        && b.width > 0.
        && b.width <= 64.
        && (0. ..=1.).contains(&b.response)
        && (0. ..=1.).contains(&b.beta)
        && b.curve.is_none_or(|n| [1., 2., 3.].contains(&n))
        && b.motion_scale
            .is_none_or(|m| ink.tool == "pen" && m > 0. && m <= 1_000_000.)
        && valid_points(&ink.samples, 4)
}

fn valid_mask(text: &str) -> bool {
    if !text.trim_start().starts_with('{') {
        return false;
    }
    let Ok(mask) = serde_json::from_str::<Mask>(text) else {
        return false;
    };
    mask.version == 1.
        && mask.radius > 0.
        && mask.radius <= 100_000.
        && valid_points(&mask.points, 2)
}

pub(super) fn read_operation(source: &Source, packet: &str) -> Result<Operation, String> {
    source.check()?;
    if packet.len() > 16 * 1024 * 1024 {
        return Err(INVALID.into());
    }
    // Serde 默认也可按字段顺序接收元组，重开时 Web 阅读器只能恢复对象格式。
    let value: Value = serde_json::from_str(packet).map_err(|_| INVALID)?;
    let edit = &value["edit"];
    if !edit.is_object()
        || value
            .get("requires")
            .is_some_and(|list| list.as_array().is_none_or(Vec::is_empty))
        || edit.get("stroke").is_some_and(|stroke| !stroke.is_object())
        || ["moves", "transforms", "erasures", "targets"]
            .iter()
            .any(|key| {
                edit[*key]
                    .as_array()
                    .is_some_and(|items| items.iter().any(|item| !item.is_object()))
            })
    {
        return Err(INVALID.into());
    }
    let op: Operation = serde_json::from_value(value).map_err(|_| INVALID)?;
    source.check_page(op.page_index)?;
    if !op.requires.is_empty()
        && (!unique(&op.requires, |id| id)
            || op.requires.contains(&op.id)
            || !matches!(
                &op.edit,
                Edit::Move { .. } | Edit::Transform { .. } | Edit::Erase { .. }
            ))
    {
        return Err(INVALID.into());
    }
    let valid = match &op.edit {
        Edit::Add { stroke: s } => {
            valid_id(&s.id) && (0..=MAX_SAFE_INTEGER).contains(&s.created_at) && valid_ink(&s.ink)
        }
        Edit::Move { moves } => {
            unique(moves, |m| &m.stroke_id)
                && moves.iter().all(|m| {
                    valid_id(&m.expected)
                        && m.expected_transform.as_deref().is_none_or(valid_id)
                        && valid_id(&m.placement)
                        && coordinate(m.dx)
                        && coordinate(m.dy)
                })
        }
        Edit::Transform { transforms } => {
            unique(transforms, |t| &t.stroke_id)
                && transforms.iter().all(|t| {
                    valid_id(&t.expected)
                        && t.expected_transform.as_deref().is_none_or(valid_id)
                        && match &t.transform {
                            Some(text) => transform_id(text)
                                .is_ok_and(|id| Some(&id) != t.expected_transform.as_ref()),
                            None => t.expected_transform.is_some(),
                        }
                })
        }
        Edit::Erase { erasures } => {
            unique(erasures, |e| &e.id)
                && erasures
                    .iter()
                    .all(|e| valid_id(&e.stroke_id) && e.mask.as_deref().is_none_or(valid_mask))
        }
        Edit::Restore { targets } => {
            unique(targets, |e| &e.id) && targets.iter().all(|e| valid_id(&e.stroke_id))
        }
    };
    if !valid || !valid_id(&op.id) {
        return Err(INVALID.into());
    }
    Ok(op)
}
