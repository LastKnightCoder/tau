//! Run explicitly with cargo run --release -p tau-ink-store --example dense.
use std::{fs, time::Instant};
use tau_ink_document::{Brush, Change, Edit, Insert, Samples, Source, Stroke, Tool};
use tau_ink_store::Store;

fn change() -> Change {
    Change {
        config: Brush {
            mode: 10,
            width: 5.5,
            beta: 0.075,
            response: 0.95,
            curve: 3,
        },
        remove: vec![],
        insert: vec![],
        edit: vec![],
    }
}

fn main() {
    let dir = std::env::temp_dir().join(format!("ink-dense-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let path = dir.join("trial.sqlite");
    let mut store = Store::open(&path).unwrap();
    let mut initial = change();
    for i in 0..800 {
        let rows = Samples::new(
            (0..73)
                .map(|j| {
                    let phase = (i * 73 + j) as f32 * 0.17;
                    [
                        ((i % 20) * 40 + j / 2) as f32,
                        (i / 20 * 10) as f32 + phase.sin(),
                        0.5 + 0.4 * phase.cos(),
                        (j * 4) as f32,
                    ]
                })
                .collect(),
        )
        .unwrap();
        initial.insert.push(Insert {
            index: i,
            stroke: Stroke {
                id: format!("pen-{i}"),
                brush: initial.config,
                rows,
                dx: 0.,
                dy: 0.,
                color: 0,
                tool: Tool::Pen,
                scale: 1.,
                source: Source::Synthetic,
                cuts: [].into(),
            },
        });
    }
    let first = store.commit("board", None, initial).unwrap();
    let mut token = first.token;
    let mut us = Vec::new();
    let mut bytes = 0;
    for i in 1..=160 {
        let mut input = change();
        input.edit.push(Edit {
            id: "pen-0".into(),
            dx: i as f64,
            dy: 2.,
            color: None,
            width: None,
            cuts: None,
        });
        let t = Instant::now();
        let result = store.commit("board", Some(&token), input).unwrap();
        us.push(t.elapsed().as_micros());
        bytes += result.bytes;
        token = result.token;
    }
    us.sort_unstable();
    let t = Instant::now();
    store.drain().unwrap();
    let wait = t.elapsed().as_micros();
    drop(store);
    let db = rusqlite::Connection::open(&path).unwrap();
    let base: i64 = db
        .query_row("SELECT min(revision) FROM frames", [], |r| r.get(0))
        .unwrap();
    assert!(base > 1, "missing fold");
    drop(db);
    let mut reopened = Store::open(&path).unwrap();
    let page = reopened.read("board").unwrap().unwrap();
    assert_eq!(page.token(), token);
    assert_eq!(page.document().strokes()[0].dx, 160.);
    println!(
        "initial={} edits={} p95_us={} max_us={} base={base} drain_us={wait}",
        first.bytes, bytes, us[151], us[159]
    );
    drop(reopened);
    fs::remove_dir_all(dir).unwrap();
}
