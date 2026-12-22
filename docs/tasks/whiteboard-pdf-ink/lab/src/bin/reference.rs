use tau_ink_core::{Filter, MAX_SAMPLES};
use std::{
    env,
    io::{self, Read, Write},
    time::Instant,
};

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().collect();
    let mut payload = Vec::new();
    io::stdin()
        .take((16 * MAX_SAMPLES + 1) as u64)
        .read_to_end(&mut payload)?;
    assert!(!payload.is_empty() && payload.len().is_multiple_of(16));
    let mut rows: Vec<_> = payload
        .chunks_exact(4)
        .map(|bytes| f32::from_le_bytes(bytes.try_into().unwrap()))
        .collect();
    let mode = args[1].parse().unwrap();
    let width = args[2].parse().unwrap();
    let response = args[3].parse().unwrap();
    let beta = args[4].parse().unwrap();
    let batch: usize = args[5].parse().unwrap();
    let curve = args[6].parse().unwrap();
    let mut filter = Filter::default();
    let start = Instant::now();
    for part in rows.chunks_mut(batch * 4) {
        assert!(filter.process(part, mode, width, response, beta,curve));
    }
    if args.get(7).map(String::as_str) == Some("--edges") {
        let mut piece = Vec::new();
        let mut visible = Vec::new();
        let mut stable = 0;
        for offset in (0..rows.len()).step_by(batch * 4) {
            let rejoin = offset.min(16);
            let end = (offset + batch * 4).min(rows.len());
            let split = tau_ink_core::envelope(&rows[offset-rejoin..end], rejoin/4, &mut piece, mode).unwrap();
            visible.truncate(stable);
            let first = if offset == 0 { 0 } else { 4 };
            if first > 0 {
                assert_eq!(visible[stable-4..stable],piece[..4],"续批衔接点不同");
            }
            visible.extend_from_slice(&piece[first..]);
            stable += split-first;
            assert_eq!(visible[visible.len()-4..], rows[end-4..end], "笔尾未及时出现");
        }
        rows = visible;
        payload.resize(rows.len()*4,0);
    }
    eprintln!("{}", start.elapsed().as_micros());
    for (out, value) in payload.chunks_exact_mut(4).zip(rows) {
        out.copy_from_slice(&value.to_le_bytes());
    }
    io::stdout().write_all(&payload)
}
