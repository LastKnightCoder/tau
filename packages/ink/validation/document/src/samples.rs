use crate::{Error, MAX_POINTS};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{de::Error as _, Deserialize, Deserializer, Serialize, Serializer};
use std::sync::Arc;

/// Content-space x, y, pressure (-1 when absent), and elapsed milliseconds.
#[derive(Clone, Debug, PartialEq)]
pub struct Samples(Arc<[[f32; 4]]>);

impl Samples {
    pub fn new(points: Vec<[f32; 4]>) -> Result<Self, Error> {
        if points.is_empty() || points.len() > MAX_POINTS {
            return Err(Error::Limit);
        }
        let mut last = 0.0;
        for &[x, y, pressure, time] in &points {
            if !(-10000.0..=10000.0).contains(&x)
                || !(-10000.0..=10000.0).contains(&y)
                || !(pressure == -1.0 || (0.0..=1.0).contains(&pressure))
                || !(last..=3600000.0).contains(&time)
            {
                return Err(Error::Invalid);
            }
            last = time;
        }
        Ok(Self(points.into()))
    }

    pub fn points(&self) -> &[[f32; 4]] {
        &self.0
    }
}

impl Serialize for Samples {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut bytes = Vec::with_capacity(self.0.len() * 16);
        for value in self.0.iter().flatten() {
            bytes.extend(value.to_le_bytes());
        }
        serializer.serialize_str(&STANDARD.encode(bytes))
    }
}

impl<'de> Deserialize<'de> for Samples {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        if text.len() > (16 * MAX_POINTS).div_ceil(3) * 4 {
            return Err(D::Error::custom(Error::Limit));
        }
        let bytes = STANDARD.decode(text).map_err(D::Error::custom)?;
        let (rows, tail) = bytes.as_chunks::<16>();
        if !tail.is_empty() {
            return Err(D::Error::custom(Error::Corrupt));
        }
        let points = rows
            .iter()
            .map(|row| {
                let (lanes, _) = row.as_chunks::<4>();
                std::array::from_fn(|i| f32::from_le_bytes(lanes[i]))
            })
            .collect();
        Self::new(points).map_err(D::Error::custom)
    }
}
