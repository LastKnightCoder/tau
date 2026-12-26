use serde_json::{Map, Value};

#[derive(Clone, Copy)]
struct InkBounds {
    min_x: f64,
    min_y: f64,
    max_x: f64,
    max_y: f64,
}

impl InkBounds {
    fn extend(&mut self, other: InkBounds) {
        self.min_x = self.min_x.min(other.min_x);
        self.min_y = self.min_y.min(other.min_y);
        self.max_x = self.max_x.max(other.max_x);
        self.max_y = self.max_y.max(other.max_y);
    }
}

fn tilted_ink_bounds(x: f64, y: f64, w: f64, h: f64, rotation: f64) -> InkBounds {
    if rotation == 0.0 {
        return InkBounds {
            min_x: x,
            min_y: y,
            max_x: x + w,
            max_y: y + h,
        };
    }
    let cx = x + w / 2.0;
    let cy = y + h / 2.0;
    let (sin, cos) = rotation.sin_cos();
    let corners = [(x, y), (x + w, y), (x + w, y + h), (x, y + h)];
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for (px, py) in corners {
        let dx = px - cx;
        let dy = py - cy;
        let rx = cx + dx * cos - dy * sin;
        let ry = cy + dx * sin + dy * cos;
        min_x = min_x.min(rx);
        min_y = min_y.min(ry);
        max_x = max_x.max(rx);
        max_y = max_y.max(ry);
    }
    InkBounds {
        min_x,
        min_y,
        max_x,
        max_y,
    }
}

/// 与 packages/whiteboard/src/ink/summary.ts 保持同口径：把原始 s/<id> 笔迹索引汇总成
/// `{ strokeCount, inkBounds }`，既保住 PageSchematic 手写缩略图，又避免列表 IPC 传整份压感采样。
fn summarize_ink_block(data: &Map<String, Value>) -> (i64, Map<String, Value>) {
    if let Some(count) = data.get("strokeCount").and_then(Value::as_i64) {
        if count >= 0 {
            let mut out = Map::new();
            out.insert("strokeCount".to_owned(), Value::from(count));
            if let Some(bounds) = data.get("inkBounds") {
                out.insert("inkBounds".to_owned(), bounds.clone());
            }
            return (count, out);
        }
    }

    let mut removed = std::collections::HashSet::new();
    let mut strokes = Vec::new();
    for (field, val) in data {
        if let Some(key) = field.strip_prefix("s/") {
            strokes.push(key);
        } else if field.starts_with("e/") && val.as_str() == Some("1") {
            if let Some(at) = field[2..].find("/remove-") {
                if at > 0 {
                    removed.insert(&field[2..2 + at]);
                }
            }
        }
    }

    let mut boxes = Vec::new();
    let mut stroke_count = 0i64;
    for key in strokes {
        if removed.contains(key) {
            continue;
        }
        stroke_count += 1;
        let edit_key = format!("e/{key}/geometry");
        let edit = data.get(&edit_key);
        let raw = edit.or_else(|| data.get(&format!("s/{key}")));
        let Some(raw_str) = raw.and_then(Value::as_str) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<Value>(raw_str) else {
            continue;
        };
        let geom = if edit.is_none() {
            let Some(arr) = parsed.as_array() else {
                continue;
            };
            if arr.len() != 9 {
                continue;
            }
            let (Some(x), Some(y), Some(w), Some(h)) = (
                arr[1].as_f64(),
                arr[2].as_f64(),
                arr[3].as_f64(),
                arr[4].as_f64(),
            ) else {
                continue;
            };
            (x, y, w, h, 0.0)
        } else {
            let Some(obj) = parsed.as_object() else {
                continue;
            };
            let (Some(x), Some(y), Some(w), Some(h)) = (
                obj.get("x").and_then(Value::as_f64),
                obj.get("y").and_then(Value::as_f64),
                obj.get("width").and_then(Value::as_f64),
                obj.get("height").and_then(Value::as_f64),
            ) else {
                continue;
            };
            let Some(rotation) = obj.get("rotation").and_then(Value::as_f64) else {
                continue;
            };
            (x, y, w, h, rotation)
        };
        let (x, y, w, h, rotation) = geom;
        if !(x.is_finite()
            && y.is_finite()
            && w.is_finite()
            && h.is_finite()
            && rotation.is_finite())
            || w <= 0.0
            || h <= 0.0
        {
            continue;
        }
        let b = tilted_ink_bounds(x, y, w, h, rotation);
        if (b.min_x + b.min_y + b.max_x + b.max_y).is_finite()
            && b.max_x > b.min_x
            && b.max_y > b.min_y
        {
            boxes.push(b);
        }
    }

    let merged: Vec<InkBounds> = if boxes.len() <= 12 {
        boxes
    } else {
        let mut area = boxes[0];
        for b in &boxes[1..] {
            area.extend(*b);
        }
        let width = area.max_x - area.min_x;
        let height = area.max_y - area.min_y;
        let mut cells: std::collections::BTreeMap<i64, InkBounds> =
            std::collections::BTreeMap::new();
        for b in boxes {
            let col = if width > 0.0 {
                ((((b.min_x + b.max_x) / 2.0 - area.min_x) / width) * 3.0).floor() as i64
            } else {
                0
            };
            let row = if height > 0.0 {
                ((((b.min_y + b.max_y) / 2.0 - area.min_y) / height) * 4.0).floor() as i64
            } else {
                0
            };
            let cell_key = row * 3 + col;
            cells
                .entry(cell_key)
                .and_modify(|existing| existing.extend(b))
                .or_insert(b);
        }
        cells.into_values().collect()
    };

    let mut out = Map::new();
    out.insert("strokeCount".to_owned(), Value::from(stroke_count));
    if !merged.is_empty() {
        let mut flat = Vec::with_capacity(merged.len() * 4);
        for b in merged {
            flat.push(Value::from(b.min_x.floor() as i64));
            flat.push(Value::from(b.min_y.floor() as i64));
            flat.push(Value::from(b.max_x.ceil() as i64));
            flat.push(Value::from(b.max_y.ceil() as i64));
        }
        out.insert("inkBounds".to_owned(), Value::Array(flat));
    }
    (stroke_count, out)
}

// 列表只消费位置、样式与笔迹范围，不带出卡片正文和逐点采样。
fn preview_element(mut value: Value) -> Option<Value> {
    let map = value.as_object_mut()?;
    let kind = map.get("type")?.as_str()?;
    let block = matches!(
        kind,
        "host.whiteboard.ink-block" | "host.whiteboard.ink-pack"
    );
    let stroke = matches!(kind, "host.whiteboard.stroke-segment" | "handwrite");
    if let Some(children) = map.remove("children") {
        map.insert("children".into(), preview_children(children));
    }
    map.retain(|key, _| {
        !matches!(key.as_str(), "src" | "url" | "body")
            && !(stroke && matches!(key.as_str(), "points" | "outline"))
    });
    if let Some(data) = map.get_mut("data").and_then(Value::as_object_mut) {
        if block {
            *data = summarize_ink_block(data).1;
        } else {
            data.retain(|key, _| {
                !matches!(key.as_str(), "src" | "url" | "body")
                    && !(stroke && matches!(key.as_str(), "points" | "outline"))
            });
        }
    }
    Some(value)
}

fn preview_children(children: Value) -> Value {
    let Value::Array(items) = children else {
        return Value::Array(vec![]);
    };
    Value::Array(items.into_iter().filter_map(preview_element).collect())
}

pub(super) fn summarize_page_data(raw: Option<String>) -> (i64, i64, Value) {
    let Some(Value::Object(mut page)) = raw.and_then(|s| serde_json::from_str(&s).ok()) else {
        return (0, 0, Value::Array(vec![]));
    };
    let sequences = page
        .get("presentationSequences")
        .and_then(Value::as_array)
        .map_or(0, |arr| arr.len() as i64);
    let elements = preview_children(page.remove("children").unwrap_or_default());
    let count = elements
        .as_array()
        .into_iter()
        .flatten()
        .fold(0i64, |count, el| {
            let size = match el["type"].as_str() {
                Some("host.whiteboard.ink-block" | "host.whiteboard.ink-pack") => {
                    el["data"]["strokeCount"].as_i64().unwrap_or(0)
                }
                _ => 1,
            };
            count.saturating_add(size)
        });
    (count, sequences, elements)
}
