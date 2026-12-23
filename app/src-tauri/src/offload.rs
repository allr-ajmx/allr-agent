//! Local native compute offload commands (Phase 3 / Strategy A).
//!
//! Heavy document parsing/inspection and structured data transforms run on the
//! user's own device instead of consuming remote container CPU. In Tauri builds
//! this module runs natively in Rust (ready to link `mjx-ooxml` crates directly
//! in Phase 4); in plain browser builds the frontend automatically falls back to
//! the WebWorker / WASM offload runtime with the exact same JSON result shapes.

use std::io::Cursor;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use zip::ZipArchive;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OffloadCapabilities {
    pub runtime: &'static str,
    pub os: &'static str,
    pub arch: &'static str,
    pub ooxml_inspect: bool,
    pub csv_transform: bool,
    pub wasm_fallback: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OoxmlInspection {
    pub kind: String,
    pub entry_count: usize,
    pub uncompressed_bytes: u64,
    pub primary_parts: Vec<String>,
    pub slide_count: usize,
    pub sheet_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CsvSummary {
    pub headers: Vec<String>,
    pub row_count: usize,
    pub column_count: usize,
    pub preview_rows: Vec<Vec<String>>,
}

/// Inspect an OOXML archive (`.docx`, `.xlsx`, `.pptx`) purely in memory on the user's device.
pub fn inspect_ooxml_bytes(bytes: &[u8]) -> Result<OoxmlInspection, String> {
    let cursor = Cursor::new(bytes);
    let mut archive = ZipArchive::new(cursor).map_err(|e| format!("invalid zip/ooxml archive: {e}"))?;

    let mut primary_parts = Vec::new();
    let mut uncompressed_bytes: u64 = 0;
    let mut has_word = false;
    let mut has_xl = false;
    let mut has_ppt = false;
    let mut slide_count = 0usize;
    let mut sheet_count = 0usize;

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
            slide_count += 1;
        } else if name.starts_with("xl/worksheets/sheet") && name.ends_with(".xml") {
            sheet_count += 1;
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
        entry_count: archive.len(),
        uncompressed_bytes,
        primary_parts,
        slide_count,
        sheet_count,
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
pub fn offload_summarize_csv(text: String, max_preview: Option<usize>) -> CsvSummary {
    summarize_csv_text(&text, max_preview.unwrap_or(25).min(200))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    fn make_zip(entries: &[(&str, &str)]) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut buf);
            let opts = SimpleFileOptions::default();
            for (name, body) in entries {
                w.start_file(*name, opts).unwrap();
                w.write_all(body.as_bytes()).unwrap();
            }
            w.finish().unwrap();
        }
        buf.into_inner()
    }

    #[test]
    fn inspects_pptx_and_counts_slides() {
        let bytes = make_zip(&[
            ("[Content_Types].xml", "<Types/>"),
            ("ppt/presentation.xml", "<p:presentation/>"),
            ("ppt/slides/slide1.xml", "<p:sld/>"),
            ("ppt/slides/slide2.xml", "<p:sld/>"),
        ]);
        let info = inspect_ooxml_bytes(&bytes).unwrap();
        assert_eq!(info.kind, "pptx");
        assert_eq!(info.entry_count, 4);
        assert_eq!(info.slide_count, 2);
        assert_eq!(info.primary_parts, vec!["ppt/presentation.xml"]);
    }

    #[test]
    fn inspects_xlsx_and_counts_sheets() {
        let bytes = make_zip(&[
            ("xl/workbook.xml", "<workbook/>"),
            ("xl/worksheets/sheet1.xml", "<worksheet/>"),
            ("xl/worksheets/sheet2.xml", "<worksheet/>"),
            ("xl/worksheets/sheet3.xml", "<worksheet/>"),
        ]);
        let info = inspect_ooxml_bytes(&bytes).unwrap();
        assert_eq!(info.kind, "xlsx");
        assert_eq!(info.sheet_count, 3);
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
