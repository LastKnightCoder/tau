use crate::Filter;

/// 平台在落笔时完成工具宽度与压力响应换算。同一接触内参数保持不变。
#[derive(Clone, Copy, PartialEq)]
pub struct Brush {
    pub mode: u32,
    pub width: f32,
    pub response: f32,
    pub beta: f32,
    pub curve: u32,
}

/// 每个正在书写的触点独占一份状态。不保留原始点和预览轮廓。
#[derive(Default)]
pub struct StrokeStream {
    current: Option<(Brush, Filter)>,
}

impl StrokeStream {
    /// 新接触先废弃上一笔。续批校验失败不消耗输入，也不改变已接受的前缀。
    pub fn process(&mut self, rows: &mut [f32], start: bool, brush: Brush) -> bool {
        if start {
            self.current = None;
        }
        if rows.is_empty() {
            return false;
        }
        let Brush {
            mode,
            width,
            response,
            beta,
            curve,
        } = brush;
        if start {
            let mut filter = Filter::default();
            if !filter.process(rows, mode, width, response, beta, curve) {
                return false;
            }
            self.current = Some((brush, filter));
            return true;
        }
        self.current.as_mut().is_some_and(|(active, filter)| {
            *active == brush && filter.process(rows, mode, width, response, beta, curve)
        })
    }
}
