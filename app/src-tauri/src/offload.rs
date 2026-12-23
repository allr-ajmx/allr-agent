//! Local native compute offload commands (Phase 4 — powered by `mjx-ooxml`).
//!
//! Heavy Office Open XML (`.pptx`, `.docx`, `.xlsx`) creation, lossless parsing,
//! text/range extraction, and CSV transforms execute natively in Rust on the
//! user's own hardware (macOS, Windows, Linux, iOS, Android) via
//! `jaxmatrix/mjx-ooxml-rs` instead of consuming remote container CPU.

use std::io::Cursor;

use base64::Engine as _;
use mjx_ooxml::{
    detect_format, CellData, CellInput, CellWrite, Deck, Document, FormatFamily, PageSize,
    ShapeBounds, SlideSize, Workbook,
};
use serde::{Deserialize, Serialize};
use zip::ZipArchive;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OffloadCapabilities {
    pub runtime: &'static str,
    pub os: &'static str,
    pub arch: &'static str,
    pub ooxml_inspect: bool,
    pub ooxml_create: bool,
    pub mjx_ooxml: bool,
    pub csv_transform: bool,
    pub wasm_fallback: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OoxmlInspection {
    pub kind: String,
    pub engine: String,
    pub entry_count: usize,
    pub uncompressed_bytes: u64,
    pub primary_parts: Vec<String>,
    pub slide_count: usize,
    pub sheet_count: usize,
    pub paragraph_count: usize,
    pub sheet_names: Vec<String>,
    pub text_preview: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedOfficeArtifact {
    pub kind: String,
    pub filename: String,
    pub mime_type: String,
    pub engine: String,
    pub byte_len: usize,
    pub base64_bytes: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlideDraft {
    pub title: String,
    #[serde(default)]
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CsvSummary {
    pub headers: Vec<String>,
    pub row_count: usize,
    pub column_count: usize,
    pub preview_rows: Vec<Vec<String>>,
}

fn col_index_to_a1(mut col: usize) -> String {
    let mut out = String::new();
    loop {
        let rem = col % 26;
        out.insert(0, (b'A' + rem as u8) as char);
        if col < 26 {
            break;
        }
        col = col / 26 - 1;
    }
    out
}

fn format_cell_data(cell: &CellData) -> String {
    if let Some(t) = cell.text() {
        return t.to_string();
    }
    if let Some(n) = cell.number() {
        return if n.fract() == 0.0 {
            format!("{}", n as i64)
        } else {
            format!("{n}")
        };
    }
    if let Some(b) = cell.boolean() {
        return if b { "TRUE" } else { "FALSE" }.to_string();
    }
    if let Some(err) = cell.error_code() {
        return err.to_string();
    }
    String::new()
}

/// Inspect an OOXML archive (`.docx`, `.xlsx`, `.pptx`) on-device using `mjx-ooxml`,
/// falling back gracefully to raw ZIP inspection for non-Office ZIP archives.
pub fn inspect_ooxml_bytes(bytes: &[u8]) -> Result<OoxmlInspection, String> {
    let cursor = Cursor::new(bytes);
    let mut archive =
        ZipArchive::new(cursor).map_err(|e| format!("invalid zip/ooxml archive: {e}"))?;

    let mut primary_parts = Vec::new();
    let mut uncompressed_bytes: u64 = 0;
    let mut zip_slide_count = 0usize;
    let mut zip_sheet_count = 0usize;
    let mut has_word = false;
    let mut has_xl = false;
    let mut has_ppt = false;

    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .map_err(|e| format!("failed reading archive entry {i}: {e}"))?;
        let name = entry.name().to_string();
        uncompressed_bytes = uncompressed_bytes.saturating_add(entry.size());
        if name == "word/document.xml" {
            has_word = true;
            primary_parts.push(name);
        } else if name == "xl/workbook.xml" {
            has_xl = true;
            primary_parts.push(name);
        } else if name == "ppt/presentation.xml" {
            has_ppt = true;
            primary_parts.push(name);
        } else if name.starts_with("ppt/slides/slide") && name.ends_with(".xml") {
            zip_slide_count += 1;
        } else if name.starts_with("xl/worksheets/sheet") && name.ends_with(".xml") {
            zip_sheet_count += 1;
        }
    }
    let entry_count = archive.len();

    if let Ok(format) = detect_format(bytes) {
        match format.family() {
            FormatFamily::Presentation => {
                if let Ok(mut deck) = Deck::open(bytes) {
                    let slide_count = deck.slide_count() as usize;
                    let mut text_preview = Vec::new();
                    for slide_idx in 0..deck.slide_count().min(6) {
                        if let Ok(n_shapes) = deck.shape_count(slide_idx.into()) {
                            let mut slide_lines = Vec::new();
                            for shape_idx in 0..n_shapes.min(12) {
                                if let Ok(txt) = deck.shape_text(slide_idx.into(), shape_idx.into())
                                {
                                    let trimmed = txt.trim();
                                    if !trimmed.is_empty() {
                                        slide_lines.push(trimmed.to_string());
                                    }
                                }
                            }
                            if !slide_lines.is_empty() {
                                text_preview
                                    .push(format!("Slide {}: {}", slide_idx + 1, slide_lines.join(" | ")));
                            }
                        }
                    }
                    return Ok(OoxmlInspection {
                        kind: "pptx".to_string(),
                        engine: "mjx-ooxml".to_string(),
                        entry_count,
                        uncompressed_bytes,
                        primary_parts,
                        slide_count,
                        sheet_count: 0,
                        paragraph_count: 0,
                        sheet_names: Vec::new(),
                        text_preview,
                    });
                }
            }
            FormatFamily::WordProcessing => {
                if let Ok(mut doc) = Document::open(bytes) {
                    let paragraph_count = doc.paragraph_count().unwrap_or(0) as usize;
                    let mut text_preview = Vec::new();
                    for idx in 0..(paragraph_count as u32).min(12) {
                        if let Ok(text) = doc.paragraph_text(idx) {
                            let trimmed = text.trim();
                            if !trimmed.is_empty() {
                                text_preview.push(trimmed.to_string());
                            }
                        }
                    }
                    return Ok(OoxmlInspection {
                        kind: "docx".to_string(),
                        engine: "mjx-ooxml".to_string(),
                        entry_count,
                        uncompressed_bytes,
                        primary_parts,
                        slide_count: 0,
                        sheet_count: 0,
                        paragraph_count,
                        sheet_names: Vec::new(),
                        text_preview,
                    });
                }
            }
            FormatFamily::Spreadsheet => {
                if let Ok(wb) = Workbook::open(bytes) {
                    let summaries = wb.sheets();
                    let sheet_count = summaries.len();
                    let sheet_names: Vec<String> =
                        summaries.into_iter().map(|s| s.name).collect();
                    let mut text_preview = Vec::new();
                    if sheet_count > 0 {
                        if let Ok(block) = wb.read_sheet(0) {
                            for row in block.into_rows().into_iter().take(8) {
                                let line: Vec<String> = row.iter().map(format_cell_data).collect();
                                if line.iter().any(|c| !c.is_empty()) {
                                    text_preview.push(line.join(" | "));
                                }
                            }
                        }
                    }
                    return Ok(OoxmlInspection {
                        kind: "xlsx".to_string(),
                        engine: "mjx-ooxml".to_string(),
                        entry_count,
                        uncompressed_bytes,
                        primary_parts,
                        slide_count: 0,
                        sheet_count,
                        paragraph_count: 0,
                        sheet_names,
                        text_preview,
                    });
                }
            }
            _ => {}
        }
    }

    let kind = if has_word {
        "docx"
    } else if has_xl {
        "xlsx"
    } else if has_ppt {
        "pptx"
    } else {
        "zip"
    }
    .to_string();

    Ok(OoxmlInspection {
        kind,
        engine: "zip-fallback".to_string(),
        entry_count,
        uncompressed_bytes,
        primary_parts,
        slide_count: zip_slide_count,
        sheet_count: zip_sheet_count,
        paragraph_count: 0,
        sheet_names: Vec::new(),
        text_preview: Vec::new(),
    })
}

/// Create a real widescreen `.pptx` presentation locally via `mjx-ooxml`.
pub fn create_deck_bytes(
    slides: &[SlideDraft],
    filename: Option<&str>,
) -> Result<GeneratedOfficeArtifact, String> {
    let mut deck =
        Deck::blank(SlideSize::widescreen()).map_err(|e| format!("mjx-ooxml Deck::blank: {e}"))?;
    let drafts = if slides.is_empty() {
        vec![SlideDraft {
            title: "Allr Workspace Deck".to_string(),
            body: "Generated on-device by mjx-ooxml".to_string(),
        }]
    } else {
        slides.to_vec()
    };

    for slide_draft in &drafts {
        let slide_idx = deck
            .add_slide_with_text(
                &slide_draft.title,
                ShapeBounds::from_inches(0.6, 0.5, 12.1, 1.2),
            )
            .map_err(|e| format!("mjx-ooxml add_slide_with_text: {e}"))?;
        if !slide_draft.body.trim().is_empty() {
            deck.add_text_box(
                slide_idx.into(),
                &slide_draft.body,
                ShapeBounds::from_inches(0.6, 2.0, 12.1, 4.8),
            )
            .map_err(|e| format!("mjx-ooxml add_text_box: {e}"))?;
        }
    }

    let bytes = deck.save().map_err(|e| format!("mjx-ooxml Deck::save: {e}"))?;
    let name = filename
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("presentation.pptx")
        .to_string();

    Ok(GeneratedOfficeArtifact {
        kind: "pptx".to_string(),
        filename: name,
        mime_type: "application/vnd.openxmlformats-officedocument.presentationml.presentation"
            .to_string(),
        engine: "mjx-ooxml".to_string(),
        byte_len: bytes.len(),
        base64_bytes: base64::engine::general_purpose::STANDARD.encode(&bytes),
        summary: format!("{} slide(s), {} bytes", drafts.len(), bytes.len()),
    })
}

/// Create a real `.docx` Word document locally via `mjx-ooxml`.
pub fn create_document_bytes(
    paragraphs: &[String],
    filename: Option<&str>,
) -> Result<GeneratedOfficeArtifact, String> {
    let mut doc =
        Document::blank(PageSize::a4()).map_err(|e| format!("mjx-ooxml Document::blank: {e}"))?;
    let items: Vec<String> = if paragraphs.is_empty() {
        vec!["Created on-device by Allr Workspace (mjx-ooxml).".to_string()]
    } else {
        paragraphs.to_vec()
    };

    for (idx, text) in items.iter().enumerate() {
        if idx > 0 {
            doc.append_paragraph()
                .map_err(|e| format!("mjx-ooxml append_paragraph: {e}"))?;
        }
        doc.append_run(idx as u32, text)
            .map_err(|e| format!("mjx-ooxml append_run: {e}"))?;
    }

    let bytes = doc
        .save()
        .map_err(|e| format!("mjx-ooxml Document::save: {e}"))?;
    let name = filename
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("document.docx")
        .to_string();

    Ok(GeneratedOfficeArtifact {
        kind: "docx".to_string(),
        filename: name,
        mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            .to_string(),
        engine: "mjx-ooxml".to_string(),
        byte_len: bytes.len(),
        base64_bytes: base64::engine::general_purpose::STANDARD.encode(&bytes),
        summary: format!("{} paragraph(s), {} bytes", items.len(), bytes.len()),
    })
}

/// Create a real `.xlsx` Excel workbook locally via `mjx-ooxml`.
pub fn create_workbook_bytes(
    sheet_name: Option<&str>,
    rows: &[Vec<String>],
    filename: Option<&str>,
) -> Result<GeneratedOfficeArtifact, String> {
    let mut wb = Workbook::blank().map_err(|e| format!("mjx-ooxml Workbook::blank: {e}"))?;
    if let Some(name) = sheet_name.map(str::trim).filter(|s| !s.is_empty()) {
        wb.rename_sheet(0, name)
            .map_err(|e| format!("mjx-ooxml rename_sheet: {e}"))?;
    }

    let mut writes = Vec::new();
    for (r_idx, row) in rows.iter().enumerate() {
        for (c_idx, val) in row.iter().enumerate() {
            let cell_ref = format!("{}{}", col_index_to_a1(c_idx), r_idx + 1);
            let trimmed = val.trim();
            let input = if trimmed.is_empty() {
                CellInput::Blank
            } else if let Ok(num) = trimmed.parse::<f64>() {
                if num.is_finite() {
                    CellInput::Number(num)
                } else {
                    CellInput::SharedText(val.clone())
                }
            } else {
                CellInput::SharedText(val.clone())
            };
            writes.push(CellWrite::new(cell_ref, input));
        }
    }
    if !writes.is_empty() {
        wb.write_cells(0, &writes)
            .map_err(|e| format!("mjx-ooxml write_cells: {e}"))?;
    }

    let bytes = wb
        .save()
        .map_err(|e| format!("mjx-ooxml Workbook::save: {e}"))?;
    let name = filename
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("workbook.xlsx")
        .to_string();

    Ok(GeneratedOfficeArtifact {
        kind: "xlsx".to_string(),
        filename: name,
        mime_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet".to_string(),
        engine: "mjx-ooxml".to_string(),
        byte_len: bytes.len(),
        base64_bytes: base64::engine::general_purpose::STANDARD.encode(&bytes),
        summary: format!("{} row(s), {} cell(s), {} bytes", rows.len(), writes.len(), bytes.len()),
    })
}

/// Parse CSV text locally and return headers, dimensions, and up to `max_preview` rows.
pub fn summarize_csv_text(text: &str, max_preview: usize) -> CsvSummary {
    let mut lines = text.lines().filter(|l| !l.trim().is_empty());
    let headers: Vec<String> = match lines.next() {
        Some(line) => parse_csv_line(line),
        None => Vec::new(),
    };
    let column_count = headers.len();
    let mut row_count = 0usize;
    let mut preview_rows = Vec::new();
    for line in lines {
        row_count += 1;
        if preview_rows.len() < max_preview {
            preview_rows.push(parse_csv_line(line));
        }
    }
    CsvSummary {
        headers,
        row_count,
        column_count,
        preview_rows,
    }
}

fn parse_csv_line(line: &str) -> Vec<String> {
    let mut cells = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => {
                if in_quotes && chars.peek() == Some(&'"') {
                    chars.next();
                    current.push('"');
                } else {
                    in_quotes = !in_quotes;
                }
            }
            ',' if !in_quotes => {
                cells.push(current.trim().to_string());
                current.clear();
            }
            _ => current.push(ch),
        }
    }
    cells.push(current.trim().to_string());
    cells
}

#[tauri::command]
pub fn offload_capabilities() -> OffloadCapabilities {
    OffloadCapabilities {
        runtime: "tauri-rust",
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        ooxml_inspect: true,
        ooxml_create: true,
        mjx_ooxml: true,
        csv_transform: true,
        wasm_fallback: true,
    }
}

#[tauri::command]
pub fn offload_inspect_ooxml(base64_bytes: String) -> Result<OoxmlInspection, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_bytes.trim())
        .map_err(|e| format!("invalid base64 payload: {e}"))?;
    inspect_ooxml_bytes(&bytes)
}

#[tauri::command]
pub fn offload_create_deck(
    slides: Vec<SlideDraft>,
    filename: Option<String>,
) -> Result<GeneratedOfficeArtifact, String> {
    create_deck_bytes(&slides, filename.as_deref())
}

#[tauri::command]
pub fn offload_create_document(
    paragraphs: Vec<String>,
    filename: Option<String>,
) -> Result<GeneratedOfficeArtifact, String> {
    create_document_bytes(&paragraphs, filename.as_deref())
}

#[tauri::command]
pub fn offload_create_workbook(
    sheet_name: Option<String>,
    rows: Vec<Vec<String>>,
    filename: Option<String>,
) -> Result<GeneratedOfficeArtifact, String> {
    create_workbook_bytes(sheet_name.as_deref(), &rows, filename.as_deref())
}

#[tauri::command]
pub fn offload_summarize_csv(text: String, max_preview: Option<usize>) -> CsvSummary {
    summarize_csv_text(&text, max_preview.unwrap_or(25).min(200))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_real_pptx_through_mjx_ooxml() {
        let artifact = create_deck_bytes(
            &[
                SlideDraft {
                    title: "Q4 Strategy".to_string(),
                    body: "Zero Hermes UI coupling".to_string(),
                },
                SlideDraft {
                    title: "Offload Compute".to_string(),
                    body: "Runs natively on macOS, iOS, Android, Windows, Linux".to_string(),
                },
            ],
            Some("strategy.pptx"),
        )
        .unwrap();

        assert_eq!(artifact.kind, "pptx");
        assert_eq!(artifact.engine, "mjx-ooxml");
        let raw = base64::engine::general_purpose::STANDARD
            .decode(&artifact.base64_bytes)
            .unwrap();
        let inspected = inspect_ooxml_bytes(&raw).unwrap();
        assert_eq!(inspected.kind, "pptx");
        assert_eq!(inspected.engine, "mjx-ooxml");
        assert_eq!(inspected.slide_count, 2);
        assert!(inspected.text_preview.iter().any(|l| l.contains("Q4 Strategy")));
    }

    #[test]
    fn round_trips_real_docx_through_mjx_ooxml() {
        let artifact = create_document_bytes(
            &[
                "Allr Platform Specification".to_string(),
                "Powered by mjx-ooxml pure Rust engine.".to_string(),
            ],
            Some("spec.docx"),
        )
        .unwrap();

        let raw = base64::engine::general_purpose::STANDARD
            .decode(&artifact.base64_bytes)
            .unwrap();
        let inspected = inspect_ooxml_bytes(&raw).unwrap();
        assert_eq!(inspected.kind, "docx");
        assert_eq!(inspected.engine, "mjx-ooxml");
        assert_eq!(inspected.paragraph_count, 2);
        assert_eq!(inspected.text_preview[0], "Allr Platform Specification");
    }

    #[test]
    fn round_trips_real_xlsx_through_mjx_ooxml() {
        let artifact = create_workbook_bytes(
            Some("Metrics"),
            &[
                vec!["Component".into(), "Tests".into()],
                vec!["mjx-hermes-agent".into(), "453".into()],
                vec!["openviking".into(), "405".into()],
            ],
            Some("metrics.xlsx"),
        )
        .unwrap();

        let raw = base64::engine::general_purpose::STANDARD
            .decode(&artifact.base64_bytes)
            .unwrap();
        let inspected = inspect_ooxml_bytes(&raw).unwrap();
        assert_eq!(inspected.kind, "xlsx");
        assert_eq!(inspected.engine, "mjx-ooxml");
        assert_eq!(inspected.sheet_count, 1);
        assert_eq!(inspected.sheet_names, vec!["Metrics"]);
        assert!(inspected.text_preview.iter().any(|r| r.contains("453")));
    }

    #[test]
    fn summarizes_csv_with_quoted_commas() {
        let csv = "Name,Role,City\n\"Agrawal, Akhil\",Founder,Bangalore\nAlice,Engineer,NYC\n";
        let summary = summarize_csv_text(csv, 10);
        assert_eq!(summary.headers, vec!["Name", "Role", "City"]);
        assert_eq!(summary.row_count, 2);
        assert_eq!(summary.column_count, 3);
        assert_eq!(summary.preview_rows[0], vec!["Agrawal, Akhil", "Founder", "Bangalore"]);
    }
}
