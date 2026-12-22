//! Portable ink facts. No display state, page routing, or storage handles.
mod board;
mod codec;
mod samples;

use serde::{Deserialize, Serialize};
use std::{collections::HashSet, sync::Arc};

pub use board::{decode_board_stroke, encode_board_stroke};
pub use codec::{decode, encode, Frame, MAX_FRAME_BYTES};
pub use samples::Samples;

const MAX_STROKES: usize = 1000;
const MAX_POINTS: usize = 200_000;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("不支持的笔迹版本")]
    Version,
    #[error("笔迹数据不完整或已损坏")]
    Corrupt,
    #[error("笔迹超出容量限制")]
    Limit,
    #[error("无效的笔迹数据或编辑目标")]
    Invalid,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Brush {
    pub mode: u8,
    pub width: f64,
    pub response: f64,
    pub beta: f64,
    pub curve: u8,
}

impl Brush {
    fn validate(&self) -> Result<(), Error> {
        if self.mode > 12
            || !(1..=3).contains(&self.curve)
            || !(1.0..=22.0).contains(&self.width)
            || !(0.0..=1.0).contains(&self.response)
            || !(0.0..=0.25).contains(&self.beta)
        {
            return Err(Error::Invalid);
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tool {
    Pen,
    Mono,
    High,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Pen,
    Mouse,
    Touch,
    Synthetic,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Cut {
    pub id: String,
    pub points: Vec<[f64; 2]>,
    pub radius: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Stroke {
    pub id: String,
    pub brush: Brush,
    pub rows: Samples,
    pub dx: f64,
    pub dy: f64,
    pub color: u8,
    pub tool: Tool,
    pub scale: f64,
    pub source: Source,
    pub cuts: Arc<[Cut]>,
}

fn valid_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn coord(value: &f64) -> bool {
    (-10000.0..=10000.0).contains(value)
}

impl Stroke {
    fn validate(&self) -> Result<(), Error> {
        self.brush.validate()?;
        if !valid_id(&self.id)
            || self.color >= 6
            || !(0.1..=1.6).contains(&self.scale)
            || !coord(&self.dx)
            || !coord(&self.dy)
        {
            return Err(Error::Invalid);
        }
        let mut seen = HashSet::new();
        for cut in self.cuts.iter() {
            if !valid_id(&cut.id)
                || !seen.insert(&cut.id)
                || !(1.0..=200.0).contains(&cut.radius)
                || cut.points.is_empty()
                || !cut.points.iter().flatten().all(coord)
            {
                return Err(Error::Invalid);
            }
        }
        Ok(())
    }

    fn point_count(&self) -> usize {
        self.rows.points().len() + self.cuts.iter().map(|c| c.points.len()).sum::<usize>()
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Insert {
    pub index: usize,
    pub stroke: Stroke,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Edit {
    pub id: String,
    pub dx: f64,
    pub dy: f64,
    // 外观修改只记录变化的标量，旧帧缺少字段时沿用原笔。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<f64>,
    // A translation does not rewrite the stroke's masks or samples.
    pub cuts: Option<Arc<[Cut]>>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    pub config: Brush,
    pub remove: Vec<String>,
    pub insert: Vec<Insert>,
    pub edit: Vec<Edit>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Document {
    config: Brush,
    strokes: Vec<Arc<Stroke>>,
}

impl Document {
    pub fn new(config: Brush, strokes: Vec<Arc<Stroke>>) -> Result<Self, Error> {
        for stroke in &strokes {
            stroke.validate()?;
        }
        Self::checked(config, strokes)
    }

    fn checked(config: Brush, strokes: Vec<Arc<Stroke>>) -> Result<Self, Error> {
        config.validate()?;
        if strokes.len() > MAX_STROKES
            || strokes.iter().map(|s| s.point_count()).sum::<usize>() > MAX_POINTS
        {
            return Err(Error::Limit);
        }
        let mut ids = HashSet::new();
        if strokes.iter().any(|s| !ids.insert(&s.id)) {
            return Err(Error::Invalid);
        }
        Ok(Self { config, strokes })
    }

    pub fn strokes(&self) -> &[Arc<Stroke>] {
        &self.strokes
    }
    pub fn config(&self) -> Brush {
        self.config
    }

    /// The insertion indices refer to the final order, after all removals.
    pub fn apply(&self, change: &Change) -> Result<Self, Error> {
        let mut seen = HashSet::new();
        let mut strokes = self.strokes.clone();
        for id in &change.remove {
            if !seen.insert(id) {
                return Err(Error::Invalid);
            }
        }
        strokes.retain(|s| !seen.contains(&s.id));
        if strokes.len() + seen.len() != self.strokes.len() {
            return Err(Error::Invalid);
        }
        if strokes.len() + change.insert.len() > MAX_STROKES {
            return Err(Error::Limit);
        }
        for edit in &change.edit {
            if !seen.insert(&edit.id) {
                return Err(Error::Invalid);
            }
            let prior = strokes
                .iter_mut()
                .find(|s| s.id == edit.id)
                .ok_or(Error::Invalid)?;
            let next = Arc::make_mut(prior);
            next.dx = edit.dx;
            next.dy = edit.dy;
            if let Some(color) = edit.color {
                next.color = color;
            }
            if let Some(width) = edit.width {
                next.brush.width = width;
            }
            if let Some(cuts) = &edit.cuts {
                next.cuts = cuts.clone();
            }
            next.validate()?;
        }
        let mut first = 0;
        for Insert { index, stroke } in &change.insert {
            if !seen.insert(&stroke.id) || *index < first || *index > strokes.len() {
                return Err(Error::Invalid);
            }
            stroke.validate()?;
            strokes.insert(*index, Arc::new(stroke.clone()));
            first = index + 1;
        }
        Self::checked(change.config, strokes)
    }
}
