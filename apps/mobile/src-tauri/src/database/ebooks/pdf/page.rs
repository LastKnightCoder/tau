use super::*;

pub(super) struct Page(FPDF_PAGE);
impl Drop for Page {
    fn drop(&mut self) {
        unsafe { FPDF_ClosePage(self.0) }
    }
}
impl Document {
    pub(super) fn page(&self, index: i32) -> Result<Page, String> {
        if !(0..self.count).contains(&index) {
            return Err("PDF_PAGE".into());
        }
        let raw = unsafe { FPDF_LoadPage(self.raw, index) };
        if raw.is_null() {
            return Err("PDF_PAGE".into());
        }
        Ok(Page(raw))
    }
    pub(super) fn sizes(&self, start: i32, limit: i32) -> Result<Value, String> {
        if !(0..self.count).contains(&start) {
            return Err("PDF_PAGE".into());
        }
        let mut sizes = vec![];
        // 页面大小接口已经交换了横竖边，跨端标注则以旋转前的裁剪框为准。
        for index in start..self.count.min(start.saturating_add(limit.clamp(1, 128))) {
            let page = self.page(index)?;
            let rotation = page.rotation();
            let (width, height) = page.size();
            if !(width.is_finite() && height.is_finite() && width > 0. && height > 0.) {
                return Err("PDF_PAGE".into());
            }
            sizes.push((width, height, rotation * 90));
        }
        Ok(json!(sizes))
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Region {
    width: i32,
    height: i32,
    left: i32,
    top: i32,
    full_width: i32,
    full_height: i32,
    rotation: i32,
    #[serde(default)]
    overlays: Vec<Overlay>,
}

#[derive(Deserialize)]
struct Overlay {
    names: Vec<String>,
    // 无 NM 的原件标注只有在文件摘要及位置一致时才能与书库记录绑定。
    anonymous: Option<[f64; 4]>,
}

struct HiddenAnnotation(FPDF_ANNOTATION, i32);

impl Drop for HiddenAnnotation {
    fn drop(&mut self) {
        unsafe {
            FPDFAnnot_SetFlags(self.0, self.1);
            FPDFPage_CloseAnnot(self.0);
        }
    }
}

impl Page {
    fn rotation(&self) -> i32 {
        unsafe { FPDFPage_GetRotation(self.0) }.rem_euclid(4)
    }

    fn size(&self) -> (f32, f32) {
        let (w, h) = unsafe { (FPDF_GetPageWidthF(self.0), FPDF_GetPageHeightF(self.0)) };
        if self.rotation() % 2 == 0 {
            (w, h)
        } else {
            (h, w)
        }
    }

    fn hide_overlays(&self, overlays: &[Overlay]) -> Vec<HiddenAnnotation> {
        let mut hidden = Vec::new();
        if overlays.is_empty() {
            return hidden;
        }
        unsafe {
            for index in 0..FPDFPage_GetAnnotCount(self.0) {
                let ann = FPDFPage_GetAnnot(self.0, index);
                if ann.is_null() {
                    continue;
                }
                let subtype = FPDFAnnot_GetSubtype(ann) as u32;
                if !matches!(
                    subtype,
                    FPDF_ANNOT_HIGHLIGHT
                        | FPDF_ANNOT_UNDERLINE
                        | FPDF_ANNOT_SQUIGGLY
                        | FPDF_ANNOT_STRIKEOUT
                        | FPDF_ANNOT_TEXT
                        | FPDF_ANNOT_SQUARE
                ) {
                    FPDFPage_CloseAnnot(ann);
                    continue;
                }
                let name =
                    wide(|buf, n| FPDFAnnot_GetStringValue(ann, c"NM".as_ptr(), buf.cast(), n));
                let matched = if let Some(name) = name.filter(|name| !name.trim().is_empty()) {
                    overlays.iter().any(|row| row.names.contains(&name))
                } else {
                    let mut rect = std::mem::zeroed();
                    FPDFAnnot_GetRect(ann, &mut rect) != 0 && {
                        let actual = self.rect(rect);
                        overlays
                            .iter()
                            .filter_map(|row| row.anonymous)
                            .any(|expected| {
                                actual
                                    .iter()
                                    .zip(expected)
                                    .all(|(a, b)| (a - b).abs() < 0.01)
                            })
                    }
                };
                let flags = FPDFAnnot_GetFlags(ann);
                if matched && FPDFAnnot_SetFlags(ann, flags | FPDF_ANNOT_FLAG_HIDDEN as i32) != 0 {
                    hidden.push(HiddenAnnotation(ann, flags));
                } else {
                    FPDFPage_CloseAnnot(ann);
                }
            }
        }
        hidden
    }

    pub(super) fn render(&self, r: Region) -> Result<Vec<u8>, String> {
        if !(1..=8192).contains(&r.width)
            || !(1..=8192).contains(&r.height)
            || r.width * r.height > 2_097_152
            || !(1..=1_000_000).contains(&r.full_width)
            || !(1..=1_000_000).contains(&r.full_height)
            || r.left.unsigned_abs() > 1_000_000
            || r.top.unsigned_abs() > 1_000_000
            || !(0..4).contains(&r.rotation)
        {
            return Err("PDF_RENDER_SIZE".into());
        }
        let _hidden = self.hide_overlays(&r.overlays);
        let mut pixels = vec![255u8; (r.width * r.height * 4) as usize];
        unsafe {
            let bitmap = FPDFBitmap_CreateEx(
                r.width,
                r.height,
                FPDFBitmap_BGRA as i32,
                pixels.as_mut_ptr().cast(),
                r.width * 4,
            );
            if bitmap.is_null() {
                return Err("PDF_RENDER".into());
            }
            FPDF_RenderPageBitmap(
                bitmap,
                self.0,
                -r.left,
                -r.top,
                r.full_width,
                r.full_height,
                (r.rotation - self.rotation()).rem_euclid(4),
                (FPDF_RENDER_LIMITEDIMAGECACHE | FPDF_REVERSE_BYTE_ORDER | FPDF_ANNOT) as i32,
            );
            FPDFBitmap_Destroy(bitmap);
        }
        Ok(pixels)
    }
    // PDFium 自动应用原书旋转；撤销它后，文字、链接与书库批注共用页坐标。
    fn rect(&self, rect: FS_RECTF) -> [f64; 4] {
        unsafe {
            let (w, h) = self.size();
            let width = (w * 1000.) as i32;
            let height = (h * 1000.) as i32;
            let rotation = (-self.rotation()).rem_euclid(4);
            let point = |x: f32, y: f32| {
                let (mut px, mut py) = (0, 0);
                FPDF_PageToDevice(
                    self.0, 0, 0, width, height, rotation, x as f64, y as f64, &mut px, &mut py,
                );
                (px as f64 / 1000., py as f64 / 1000.)
            };
            let (x, y) = point(rect.left, rect.bottom);
            let (x2, y2) = point(rect.right, rect.top);
            [x.min(x2), y.min(y2), (x2 - x).abs(), (y2 - y).abs()]
        }
    }
    pub(super) fn text(&self, geometry: bool) -> Result<Value, String> {
        unsafe {
            let text = FPDFText_LoadPage(self.0);
            if text.is_null() {
                return Err("PDF_TEXT".into());
            }
            let count = FPDFText_CountChars(text);
            if !(0..=100_000).contains(&count) {
                FPDFText_ClosePage(text);
                return Err("PDF_TEXT_SIZE".into());
            }
            let mut content = String::new();
            let mut glyphs = Vec::new();
            for index in 0..count {
                let ch = char::from_u32(FPDFText_GetUnicode(text, index))
                    .unwrap_or(char::REPLACEMENT_CHARACTER);
                if ch == '\r' {
                    content.push('\n')
                } else if ch == '\n' && index > 0 && FPDFText_GetUnicode(text, index - 1) == 13 {
                    continue;
                } else {
                    content.push(ch)
                }
                if geometry {
                    let mut rect = std::mem::zeroed();
                    FPDFText_GetLooseCharBox(text, index, &mut rect);
                    let [x, y, w, h] = self.rect(rect);
                    for _ in 0..ch.len_utf16() {
                        glyphs.push([x, y, w, h, FPDFText_GetFontSize(text, index)])
                    }
                }
            }
            FPDFText_ClosePage(text);
            Ok(json!({"text":content,"glyphs":glyphs}))
        }
    }
    pub(super) fn links(&self, doc: FPDF_DOCUMENT) -> Value {
        let mut rows = vec![];
        unsafe {
            let mut index = 0;
            let mut link = null_mut();
            while FPDFLink_Enumerate(self.0, &mut index, &mut link) != 0 && rows.len() < 4096 {
                let mut rect = std::mem::zeroed();
                if FPDFLink_GetAnnotRect(link, &mut rect) == 0 {
                    continue;
                }
                let mut dest = FPDFLink_GetDest(doc, link);
                let action = FPDFLink_GetAction(link);
                let mut uri = None;
                if !action.is_null() && dest.is_null() {
                    dest = FPDFAction_GetDest(doc, action);
                    let size = FPDFAction_GetURIPath(doc, action, null_mut(), 0);
                    if (2..=8192).contains(&size) {
                        let mut bytes = vec![0u8; size as usize];
                        FPDFAction_GetURIPath(doc, action, bytes.as_mut_ptr().cast(), size);
                        bytes.pop();
                        uri = String::from_utf8(bytes)
                            .ok()
                            .filter(|s| s.starts_with("https://") || s.starts_with("http://"));
                    }
                }
                let target = if dest.is_null() {
                    -1
                } else {
                    FPDFDest_GetDestPageIndex(doc, dest)
                };
                if target >= 0 || uri.is_some() {
                    rows.push(json!({"rect":self.rect(rect),"index":target,"uri":uri}))
                }
            }
        }
        Value::Array(rows)
    }
}
