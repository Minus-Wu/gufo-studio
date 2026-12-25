use quick_xml::Reader;
use quick_xml::events::Event;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{Cursor, Read};
use std::path::Path;
use std::time::UNIX_EPOCH;
use zip::ZipArchive;

use crate::rag::chunk_text;
use crate::web_search::decode_html_entities;

/// 判斷檔案副檔名或無副檔名常見純文字檔是否支援匯入 RAG 2.0 知識庫（含 PDF / Office / HTML / 程式碼）。
pub fn is_supported_rag_extension(path: &Path) -> bool {
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        let lower = ext.to_ascii_lowercase();
        return matches!(
            lower.as_str(),
            "pdf"
                | "docx"
                | "xlsx"
                | "pptx"
                | "txt"
                | "md"
                | "markdown"
                | "mdx"
                | "json"
                | "jsonl"
                | "csv"
                | "tsv"
                | "yaml"
                | "yml"
                | "toml"
                | "xml"
                | "html"
                | "htm"
                | "css"
                | "scss"
                | "less"
                | "js"
                | "mjs"
                | "cjs"
                | "jsx"
                | "ts"
                | "tsx"
                | "rs"
                | "py"
                | "pyi"
                | "go"
                | "java"
                | "kt"
                | "kts"
                | "c"
                | "h"
                | "cpp"
                | "hpp"
                | "cc"
                | "cs"
                | "rb"
                | "php"
                | "swift"
                | "sh"
                | "bash"
                | "zsh"
                | "ps1"
                | "bat"
                | "cmd"
                | "sql"
                | "graphql"
                | "proto"
                | "ini"
                | "conf"
                | "cfg"
                | "env"
                | "log"
                | "vue"
                | "svelte"
                | "astro"
                | "r"
                | "lua"
                | "dart"
                | "ex"
                | "exs"
        );
    }

    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        return matches!(
            name.to_ascii_lowercase().as_str(),
            "readme" | "license" | "makefile" | "dockerfile" | "changelog"
        );
    }
    false
}

pub fn compute_sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        hex.push_str(&format!("{:02x}", b));
    }
    hex
}

pub fn file_mtime_millis(meta: &std::fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as u64)
}

/// 依檔案副檔名從位元組內容解析純文字或結構化 Markdown，回傳 `(file_type, text)`。
pub fn extract_document_from_bytes(path: &Path, bytes: &[u8]) -> Result<(String, String), String> {
    let file_type = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_else(|| "txt".to_string());

    let text = match file_type.as_str() {
        "pdf" => extract_pdf_text(bytes)?,
        "docx" => extract_docx_text(bytes)?,
        "xlsx" => extract_xlsx_text(bytes)?,
        "pptx" => extract_pptx_text(bytes)?,
        "html" | "htm" => extract_html_markdown(bytes)?,
        _ => extract_plain_utf8(bytes)?,
    };

    if text.trim().is_empty() {
        return Err("檔案解析後未取得任何文字內容".to_string());
    }

    Ok((file_type, text))
}

fn extract_plain_utf8(bytes: &[u8]) -> Result<String, String> {
    if bytes.contains(&0) {
        return Err("偵測到二進位內容 (包含 NUL 位元組)，不支援純文字解析".to_string());
    }
    let raw = String::from_utf8(bytes.to_vec())
        .map_err(|_| "檔案非有效 UTF-8 文字編碼，無法匯入".to_string())?;
    Ok(raw.strip_prefix('\u{FEFF}').unwrap_or(&raw).replace("\r\n", "\n"))
}

fn extract_pdf_text(bytes: &[u8]) -> Result<String, String> {
    let doc = lopdf::Document::load_mem(bytes)
        .map_err(|e| format!("解析 PDF 檔案失敗：{}", e))?;
    if doc.is_encrypted() {
        return Err("不支援加密的 PDF 檔案，請先解除密碼保護後再匯入".to_string());
    }

    let pages = doc.get_pages();
    if pages.is_empty() {
        return Err("PDF 檔案未包含任何頁面".to_string());
    }

    let mut sections = Vec::new();
    for page_num in pages.keys().copied() {
        if let Ok(raw) = doc.extract_text(&[page_num]) {
            let clean = raw
                .replace("\r\n", "\n")
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            if !clean.is_empty() {
                sections.push(format!("## 第 {} 頁\n\n{}", page_num, clean));
            }
        }
    }

    if sections.is_empty() {
        return Err(
            "PDF 未偵測到可擷取的文字層（可能為純掃描圖片 PDF），無法匯入".to_string(),
        );
    }

    Ok(sections.join("\n\n"))
}

fn read_zip_entry_utf8<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    name: &str,
) -> Result<String, String> {
    let mut entry = archive
        .by_name(name)
        .map_err(|_| format!("壓縮檔缺少必要項目：{}", name))?;
    let mut buf = String::new();
    entry
        .read_to_string(&mut buf)
        .map_err(|e| format!("讀取 {} 失敗：{}", name, e))?;
    Ok(buf)
}

fn heading_level_from_style(val: &str) -> Option<usize> {
    let lower = val.trim().to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("heading")
        && let Ok(n) = rest.trim().parse::<usize>()
    {
        return Some(n.clamp(1, 6));
    }
    if lower == "title" {
        return Some(1);
    }
    if lower == "subtitle" {
        return Some(2);
    }
    if let Some(last_ch) = val.trim().chars().last()
        && val.contains("標題")
        && let Some(d) = last_ch.to_digit(10)
    {
        return Some((d as usize).clamp(1, 6));
    }
    None
}

fn extract_docx_text(bytes: &[u8]) -> Result<String, String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("無法開啟 DOCX 封裝檔：{}", e))?;
    let xml = read_zip_entry_utf8(&mut archive, "word/document.xml")?;

    let mut reader = Reader::from_str(&xml);
    reader.config_mut().trim_text(false);

    let mut out_lines: Vec<String> = Vec::new();
    let mut in_table_row = false;
    let mut row_cells: Vec<String> = Vec::new();
    let mut cell_buf = String::new();
    let mut in_paragraph = false;
    let mut para_buf = String::new();
    let mut heading_level: Option<usize> = None;
    let mut in_text_node = false;
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let name = e.name();
                let local_name = name.local_name();
                let local = local_name.as_ref();
                match local {
                    b"tr" => {
                        in_table_row = true;
                        row_cells.clear();
                    }
                    b"tc" if in_table_row => {
                        cell_buf.clear();
                    }
                    b"p" => {
                        in_paragraph = true;
                        para_buf.clear();
                        heading_level = None;
                    }
                    b"pStyle" if in_paragraph => {
                        for attr in e.attributes().flatten() {
                            if attr.key.local_name().as_ref() == b"val"
                                && let Ok(v) = attr.unescape_value()
                            {
                                heading_level = heading_level_from_style(&v);
                            }
                        }
                    }
                    b"t" => {
                        in_text_node = true;
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let name = e.name();
                let local_name = name.local_name();
                let local = local_name.as_ref();
                match local {
                    b"pStyle" if in_paragraph => {
                        for attr in e.attributes().flatten() {
                            if attr.key.local_name().as_ref() == b"val"
                                && let Ok(v) = attr.unescape_value()
                            {
                                heading_level = heading_level_from_style(&v);
                            }
                        }
                    }
                    b"br" if in_paragraph => {
                        para_buf.push('\n');
                    }
                    b"tab" if in_paragraph => {
                        para_buf.push('\t');
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(ref e)) if in_text_node && in_paragraph => {
                if let Ok(txt) = e.unescape() {
                    para_buf.push_str(&txt);
                }
            }
            Ok(Event::End(ref e)) => {
                let name = e.name();
                let local_name = name.local_name();
                let local = local_name.as_ref();
                match local {
                    b"t" => {
                        in_text_node = false;
                    }
                    b"p" => {
                        let trimmed = para_buf.trim();
                        if !trimmed.is_empty() {
                            if in_table_row {
                                if !cell_buf.is_empty() {
                                    cell_buf.push(' ');
                                }
                                cell_buf.push_str(&trimmed.replace('\n', " "));
                            } else if let Some(lvl) = heading_level {
                                out_lines.push(format!("{} {}", "#".repeat(lvl), trimmed));
                            } else {
                                out_lines.push(trimmed.to_string());
                            }
                        }
                        in_paragraph = false;
                        para_buf.clear();
                        heading_level = None;
                    }
                    b"tc" if in_table_row => {
                        row_cells.push(cell_buf.trim().to_string());
                        cell_buf.clear();
                    }
                    b"tr" if in_table_row => {
                        let line = row_cells
                            .iter()
                            .filter(|c| !c.is_empty())
                            .cloned()
                            .collect::<Vec<_>>()
                            .join(" | ");
                        if !line.is_empty() {
                            out_lines.push(line);
                        }
                        in_table_row = false;
                        row_cells.clear();
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("解析 DOCX XML 失敗：{}", e)),
            _ => {}
        }
        buf.clear();
    }

    Ok(out_lines.join("\n\n"))
}

fn parse_xlsx_shared_strings(xml: &str) -> Result<Vec<String>, String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);
    let mut strings = Vec::new();
    let mut in_si = false;
    let mut in_t = false;
    let mut cur = String::new();
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let name = e.name();
                let local_name = name.local_name();
                let local = local_name.as_ref();
                if local == b"si" {
                    in_si = true;
                    cur.clear();
                } else if local == b"t" && in_si {
                    in_t = true;
                }
            }
            Ok(Event::Text(ref e)) if in_t && in_si => {
                if let Ok(txt) = e.unescape() {
                    cur.push_str(&txt);
                }
            }
            Ok(Event::End(ref e)) => {
                let name = e.name();
                let local_name = name.local_name();
                let local = local_name.as_ref();
                if local == b"t" {
                    in_t = false;
                } else if local == b"si" && in_si {
                    strings.push(cur.clone());
                    cur.clear();
                    in_si = false;
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("解析 XLSX 共用字串失敗：{}", e)),
            _ => {}
        }
        buf.clear();
    }
    Ok(strings)
}

fn parse_xlsx_sheet_names(xml: &str) -> Vec<String> {
    let mut reader = Reader::from_str(xml);
    let mut names = Vec::new();
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) | Ok(Event::Empty(ref e)) => {
                if e.name().local_name().as_ref() == b"sheet" {
                    for attr in e.attributes().flatten() {
                        if attr.key.local_name().as_ref() == b"name"
                            && let Ok(val) = attr.unescape_value()
                        {
                            names.push(val.into_owned());
                        }
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    names
}

fn extract_xlsx_text(bytes: &[u8]) -> Result<String, String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("無法開啟 XLSX 封裝檔：{}", e))?;

    let sheet_names = read_zip_entry_utf8(&mut archive, "xl/workbook.xml")
        .map(|xml| parse_xlsx_sheet_names(&xml))
        .unwrap_or_default();

    let shared_strings = read_zip_entry_utf8(&mut archive, "xl/sharedStrings.xml")
        .map(|xml| parse_xlsx_shared_strings(&xml))
        .unwrap_or_else(|_| Ok(Vec::new()))?;

    let mut sheet_files: BTreeMap<u32, String> = BTreeMap::new();
    for i in 0..archive.len() {
        let Ok(file) = archive.by_index(i) else {
            continue;
        };
        let name = file.name().to_string();
        if let Some(rest) = name.strip_prefix("xl/worksheets/sheet")
            && let Some(num_str) = rest.strip_suffix(".xml")
            && let Ok(num) = num_str.parse::<u32>()
        {
            sheet_files.insert(num, name);
        }
    }

    if sheet_files.is_empty() {
        return Err("XLSX 封裝檔未包含工作表內容".to_string());
    }

    let mut sections = Vec::new();
    for (idx, (_num, entry_name)) in sheet_files.into_iter().enumerate() {
        let xml = read_zip_entry_utf8(&mut archive, &entry_name)?;
        let title = sheet_names
            .get(idx)
            .cloned()
            .unwrap_or_else(|| format!("Sheet{}", idx + 1));

        let mut reader = Reader::from_str(&xml);
        let mut rows: Vec<String> = Vec::new();
        let mut current_row: Vec<String> = Vec::new();
        let mut cell_type = String::new();
        let mut in_cell = false;
        let mut in_val = false;
        let mut in_inline_t = false;
        let mut cell_buf = String::new();
        let mut buf = Vec::new();

        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(ref e)) => {
                    let name = e.name();
                    let local_name = name.local_name();
                    let local = local_name.as_ref();
                    match local {
                        b"row" => current_row.clear(),
                        b"c" => {
                            in_cell = true;
                            cell_type.clear();
                            cell_buf.clear();
                            for attr in e.attributes().flatten() {
                                if attr.key.local_name().as_ref() == b"t"
                                    && let Ok(v) = attr.unescape_value()
                                {
                                    cell_type = v.into_owned();
                                }
                            }
                        }
                        b"v" if in_cell => {
                            in_val = true;
                        }
                        b"t" if in_cell && cell_type == "inlineStr" => {
                            in_inline_t = true;
                        }
                        _ => {}
                    }
                }
                Ok(Event::Text(ref e)) if in_val || in_inline_t => {
                    if let Ok(txt) = e.unescape() {
                        cell_buf.push_str(&txt);
                    }
                }
                Ok(Event::End(ref e)) => {
                    let name = e.name();
                    let local_name = name.local_name();
                    let local = local_name.as_ref();
                    match local {
                        b"v" => in_val = false,
                        b"t" => in_inline_t = false,
                        b"c" if in_cell => {
                            let resolved = if cell_type == "s" {
                                cell_buf
                                    .trim()
                                    .parse::<usize>()
                                    .ok()
                                    .and_then(|s_idx| shared_strings.get(s_idx).cloned())
                                    .unwrap_or_default()
                            } else {
                                cell_buf.trim().to_string()
                            };
                            if !resolved.is_empty() {
                                current_row.push(resolved);
                            }
                            in_cell = false;
                            cell_buf.clear();
                        }
                        b"row" => {
                            if !current_row.is_empty() {
                                rows.push(current_row.join(" | "));
                            }
                            current_row.clear();
                        }
                        _ => {}
                    }
                }
                Ok(Event::Eof) => break,
                Err(e) => return Err(format!("解析 XLSX 工作表失敗：{}", e)),
                _ => {}
            }
            buf.clear();
        }

        if !rows.is_empty() {
            sections.push(format!("## 工作表：{}\n\n{}", title, rows.join("\n")));
        }
    }

    Ok(sections.join("\n\n"))
}

fn extract_pptx_text(bytes: &[u8]) -> Result<String, String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("無法開啟 PPTX 封裝檔：{}", e))?;

    let mut slide_files: BTreeMap<u32, String> = BTreeMap::new();
    for i in 0..archive.len() {
        let Ok(file) = archive.by_index(i) else {
            continue;
        };
        let name = file.name().to_string();
        if let Some(rest) = name.strip_prefix("ppt/slides/slide")
            && let Some(num_str) = rest.strip_suffix(".xml")
            && let Ok(num) = num_str.parse::<u32>()
        {
            slide_files.insert(num, name);
        }
    }

    if slide_files.is_empty() {
        return Err("PPTX 封裝檔未包含任何投影片".to_string());
    }

    let mut sections = Vec::new();
    for (slide_num, entry_name) in slide_files {
        let xml = read_zip_entry_utf8(&mut archive, &entry_name)?;
        let mut reader = Reader::from_str(&xml);
        let mut lines: Vec<String> = Vec::new();
        let mut in_p = false;
        let mut in_t = false;
        let mut para_buf = String::new();
        let mut buf = Vec::new();

        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(ref e)) => {
                    let name = e.name();
                    let local_name = name.local_name();
                    let local = local_name.as_ref();
                    if local == b"p" {
                        in_p = true;
                        para_buf.clear();
                    } else if local == b"t" && in_p {
                        in_t = true;
                    }
                }
                Ok(Event::Text(ref e)) if in_t && in_p => {
                    if let Ok(txt) = e.unescape() {
                        para_buf.push_str(&txt);
                    }
                }
                Ok(Event::End(ref e)) => {
                    let name = e.name();
                    let local_name = name.local_name();
                    let local = local_name.as_ref();
                    if local == b"t" {
                        in_t = false;
                    } else if local == b"p" && in_p {
                        let trimmed = para_buf.trim();
                        if !trimmed.is_empty() {
                            lines.push(trimmed.to_string());
                        }
                        para_buf.clear();
                        in_p = false;
                    }
                }
                Ok(Event::Eof) => break,
                Err(e) => return Err(format!("解析 PPTX 投影片 {} 失敗：{}", slide_num, e)),
                _ => {}
            }
            buf.clear();
        }

        if !lines.is_empty() {
            sections.push(format!("## 投影片 {}\n\n{}", slide_num, lines.join("\n")));
        }
    }

    Ok(sections.join("\n\n"))
}

fn strip_html_blocks(html: &str, tag: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let open_pat = format!("<{}", tag);
    let close_pat = format!("</{}>", tag);
    let mut out = String::with_capacity(html.len());
    let mut pos = 0usize;

    while pos < html.len() {
        let Some(rel_start) = lower[pos..].find(&open_pat) else {
            out.push_str(&html[pos..]);
            break;
        };
        let abs_start = pos + rel_start;
        let after_name = abs_start + open_pat.len();
        let valid_boundary = html
            .as_bytes()
            .get(after_name)
            .map(|b| b.is_ascii_whitespace() || *b == b'>' || *b == b'/')
            .unwrap_or(false);

        if !valid_boundary {
            out.push_str(&html[pos..after_name]);
            pos = after_name;
            continue;
        }

        out.push_str(&html[pos..abs_start]);
        if let Some(rel_close) = lower[after_name..].find(&close_pat) {
            pos = after_name + rel_close + close_pat.len();
        } else if let Some(rel_gt) = html[after_name..].find('>') {
            pos = after_name + rel_gt + 1;
        } else {
            break;
        }
    }
    out
}

fn extract_html_markdown(bytes: &[u8]) -> Result<String, String> {
    let raw = extract_plain_utf8(bytes)?;
    let mut cleaned = raw;
    for tag in [
        "script", "style", "noscript", "svg", "iframe", "nav", "footer",
    ] {
        cleaned = strip_html_blocks(&cleaned, tag);
    }

    let mut out = String::with_capacity(cleaned.len() / 2);
    let bytes_ref = cleaned.as_bytes();
    let mut pos = 0usize;

    while pos < bytes_ref.len() {
        if bytes_ref[pos] == b'<'
            && let Some(gt_rel) = cleaned[pos..].find('>')
        {
            let inner = cleaned[pos + 1..pos + gt_rel].trim();
            let is_closing = inner.starts_with('/');
            let tag_name = inner
                .trim_start_matches('/')
                .split(|c: char| c.is_whitespace() || c == '/')
                .next()
                .unwrap_or("")
                .to_ascii_lowercase();

            if !is_closing {
                match tag_name.as_str() {
                    "h1" => out.push_str("\n# "),
                    "h2" => out.push_str("\n## "),
                    "h3" => out.push_str("\n### "),
                    "h4" => out.push_str("\n#### "),
                    "h5" => out.push_str("\n##### "),
                    "h6" => out.push_str("\n###### "),
                    "li" => out.push_str("\n- "),
                    "br" | "hr" => out.push('\n'),
                    _ => {}
                }
            } else if matches!(
                tag_name.as_str(),
                "h1" | "h2"
                    | "h3"
                    | "h4"
                    | "h5"
                    | "h6"
                    | "p"
                    | "div"
                    | "li"
                    | "tr"
                    | "article"
                    | "section"
                    | "blockquote"
                    | "pre"
            ) {
                out.push('\n');
            }
            pos += gt_rel + 1;
            continue;
        }

        let Some(next_lt) = cleaned[pos..].find('<') else {
            out.push_str(&cleaned[pos..]);
            break;
        };
        out.push_str(&cleaned[pos..pos + next_lt]);
        pos += next_lt;
    }

    let decoded = decode_html_entities(&out);
    let lines: Vec<String> = decoded
        .lines()
        .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|l| !l.is_empty())
        .collect();
    Ok(lines.join("\n"))
}

fn parse_markdown_heading(line: &str) -> Option<(usize, &str)> {
    let trimmed = line.trim_start();
    let hashes = trimmed.bytes().take_while(|b| *b == b'#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    let rest = &trimmed[hashes..];
    if !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let title = rest.trim().trim_end_matches('#').trim();
    if title.is_empty() {
        None
    } else {
        Some((hashes, title))
    }
}

fn chunk_by_headings(
    text: &str,
    doc_label: &str,
    chunk_size: u32,
    chunk_overlap: u32,
) -> Vec<String> {
    let mut sections: Vec<(String, String)> = Vec::new();
    let mut heading_stack: Vec<(usize, String)> = Vec::new();
    let mut cur_body = Vec::<String>::new();
    let mut in_fence = false;

    let flush_section = |stack: &[(usize, String)],
                         body: &mut Vec<String>,
                         out: &mut Vec<(String, String)>| {
        let joined = body.join("\n").trim().to_string();
        body.clear();
        if !joined.is_empty() {
            let breadcrumb = stack
                .iter()
                .map(|(_, t)| t.as_str())
                .collect::<Vec<_>>()
                .join(" > ");
            out.push((breadcrumb, joined));
        }
    };

    for line in text.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            cur_body.push(line.to_string());
            continue;
        }
        if !in_fence && let Some((level, title)) = parse_markdown_heading(line) {
            flush_section(&heading_stack, &mut cur_body, &mut sections);
            while heading_stack.last().is_some_and(|(l, _)| *l >= level) {
                heading_stack.pop();
            }
            heading_stack.push((level, title.to_string()));
            cur_body.push(line.to_string());
            continue;
        }
        cur_body.push(line.to_string());
    }
    flush_section(&heading_stack, &mut cur_body, &mut sections);

    if sections.is_empty() {
        return chunk_text(text, chunk_size, chunk_overlap);
    }

    let size = chunk_size.max(150);
    let mut chunks = Vec::new();
    for (breadcrumb, body) in sections {
        let header = if breadcrumb.is_empty() {
            format!("[來源：{}]", doc_label)
        } else {
            format!("[來源：{} | {}]", doc_label, breadcrumb)
        };
        let header_chars = header.chars().count() + 1;
        let inner_budget = size.saturating_sub(header_chars as u32).max(150);
        let sub_pieces = chunk_text(&body, inner_budget, chunk_overlap);
        for piece in sub_pieces {
            chunks.push(format!("{}\n{}", header, piece));
        }
    }
    chunks
}

fn detect_top_level_code_symbol(line: &str) -> Option<String> {
    if line.starts_with(char::is_whitespace) {
        return None;
    }
    let trimmed = line.trim();
    const PREFIXES: &[&str] = &[
        "pub(crate) async fn ",
        "pub(crate) fn ",
        "pub async fn ",
        "pub fn ",
        "async fn ",
        "fn ",
        "pub(crate) struct ",
        "pub struct ",
        "struct ",
        "pub enum ",
        "enum ",
        "pub trait ",
        "trait ",
        "pub type ",
        "impl ",
        "pub mod ",
        "mod ",
        "export async function ",
        "export function ",
        "async function ",
        "function ",
        "export class ",
        "class ",
        "export interface ",
        "interface ",
        "export type ",
        "export const ",
        "def ",
        "async def ",
        "func ",
    ];
    for prefix in PREFIXES {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            let ident: String = rest
                .chars()
                .take_while(|c| c.is_alphanumeric() || *c == '_' || *c == ':')
                .collect();
            if !ident.is_empty() {
                return Some(format!("{}{}", prefix.trim(), format_args!(" {}", ident)));
            }
            return Some(trimmed.chars().take(48).collect());
        }
    }
    None
}

fn chunk_code_structured(
    text: &str,
    doc_label: &str,
    chunk_size: u32,
    chunk_overlap: u32,
) -> Vec<String> {
    let mut blocks: Vec<(Option<String>, String)> = Vec::new();
    let mut cur_symbol: Option<String> = None;
    let mut cur_lines: Vec<String> = Vec::new();

    for line in text.lines() {
        if let Some(sym) = detect_top_level_code_symbol(line) {
            if !cur_lines.is_empty() {
                let body = cur_lines.join("\n").trim().to_string();
                if !body.is_empty() {
                    blocks.push((cur_symbol.take(), body));
                }
                cur_lines.clear();
            }
            cur_symbol = Some(sym);
        }
        cur_lines.push(line.to_string());
    }
    if !cur_lines.is_empty() {
        let body = cur_lines.join("\n").trim().to_string();
        if !body.is_empty() {
            blocks.push((cur_symbol.take(), body));
        }
    }

    if blocks.is_empty() {
        return chunk_text(text, chunk_size, chunk_overlap);
    }

    let size = chunk_size.max(150);
    let max_chars = size as usize;
    let mut merged: Vec<(Option<String>, String)> = Vec::new();
    for (sym, body) in blocks {
        if let Some((last_sym, last_body)) = merged.last_mut()
            && last_body.chars().count() + body.chars().count() + 2 <= max_chars
        {
            if last_sym.is_none() && sym.is_some() {
                *last_sym = sym;
            }
            last_body.push_str("\n\n");
            last_body.push_str(&body);
        } else {
            merged.push((sym, body));
        }
    }

    let mut chunks = Vec::new();
    for (sym, body) in merged {
        let header = match sym {
            Some(s) => format!("[檔案：{} | {}]", doc_label, s),
            None => format!("[檔案：{}]", doc_label),
        };
        let header_chars = header.chars().count() + 1;
        let inner_budget = size.saturating_sub(header_chars as u32).max(150);
        for piece in chunk_text(&body, inner_budget, chunk_overlap) {
            chunks.push(format!("{}\n{}", header, piece));
        }
    }
    chunks
}

/// 依檔案類型執行結構感知切塊：保留 Markdown / Office / PDF 標題脈絡或程式碼函式邊界。
pub fn chunk_structured_text(
    text: &str,
    doc_label: &str,
    file_type: &str,
    chunk_size: u32,
    chunk_overlap: u32,
) -> Vec<String> {
    let clean = text.trim();
    if clean.is_empty() {
        return Vec::new();
    }
    let ft = file_type.trim().to_ascii_lowercase();
    if matches!(
        ft.as_str(),
        "md" | "markdown" | "mdx" | "html" | "htm" | "pdf" | "docx" | "xlsx" | "pptx"
    ) {
        return chunk_by_headings(clean, doc_label, chunk_size, chunk_overlap);
    }

    if matches!(
        ft.as_str(),
        "rs" | "ts"
            | "tsx"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "py"
            | "go"
            | "java"
            | "kt"
            | "kts"
            | "c"
            | "cpp"
            | "cc"
            | "h"
            | "hpp"
            | "cs"
            | "rb"
            | "php"
            | "swift"
    ) {
        return chunk_code_structured(clean, doc_label, chunk_size, chunk_overlap);
    }

    chunk_text(clean, chunk_size, chunk_overlap)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use lopdf::{Document, Object, Stream, content::Content, content::Operation, dictionary};
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    /// 使用 lopdf 動態建構 N 頁合法 PDF 測試檔，含可擷取的英文／標題文字。
    pub(crate) fn build_synthetic_pdf(pages: usize, marker_page: usize, marker_text: &str) -> Vec<u8> {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
        });
        let resources_id = doc.add_object(dictionary! {
            "Font" => dictionary! {
                "F1" => font_id,
            },
        });

        let mut kids = Vec::with_capacity(pages);
        for p in 1..=pages {
            let line = if p == marker_page {
                format!("Page {} technical note: {}", p, marker_text)
            } else {
                format!(
                    "Page {} Strix Halo UMA memory architecture overview section {}.",
                    p, p
                )
            };
            let content = Content {
                operations: vec![
                    Operation::new("BT", vec![]),
                    Operation::new("Tf", vec!["F1".into(), 12.into()]),
                    Operation::new("Td", vec![50.into(), 720.into()]),
                    Operation::new("Tj", vec![Object::string_literal(line)]),
                    Operation::new("ET", vec![]),
                ],
            };
            let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode().unwrap()));
            let page_id = doc.add_object(dictionary! {
                "Type" => "Page",
                "Parent" => pages_id,
                "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
                "Resources" => resources_id,
                "Contents" => content_id,
            });
            kids.push(page_id.into());
        }

        let pages_dict = dictionary! {
            "Type" => "Pages",
            "Kids" => kids,
            "Count" => pages as i64,
        };
        doc.objects.insert(pages_id, Object::Dictionary(pages_dict));

        let catalog_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        doc.trailer.set("Root", catalog_id);

        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    fn build_zip(entries: &[(&str, &str)]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut cursor);
            let options = SimpleFileOptions::default();
            for (name, body) in entries {
                zip.start_file(*name, options).unwrap();
                zip.write_all(body.as_bytes()).unwrap();
            }
            zip.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn test_extract_120_page_pdf() {
        let pdf_bytes = build_synthetic_pdf(120, 88, "Radeon 8060S gfx1151 checkpoint");
        let (ft, text) = extract_document_from_bytes(Path::new("manual.pdf"), &pdf_bytes).unwrap();
        assert_eq!(ft, "pdf");
        assert!(text.contains("## 第 1 頁"));
        assert!(text.contains("## 第 120 頁"));
        assert!(text.contains("Radeon 8060S gfx1151 checkpoint"));
    }

    #[test]
    fn test_extract_docx_xlsx_pptx_and_html() {
        let docx_bytes = build_zip(&[(
            "word/document.xml",
            r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
              <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>系統架構</w:t></w:r></w:p>
              <w:p><w:r><w:t>支援本地 SQLite FTS5 混合檢索。</w:t></w:r></w:p>
              <w:tbl><w:tr><w:tc><w:p><w:r><w:t>引擎</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>埠號</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
            </w:body></w:document>"#,
        )]);
        let (ft, docx_text) =
            extract_document_from_bytes(Path::new("spec.docx"), &docx_bytes).unwrap();
        assert_eq!(ft, "docx");
        assert!(docx_text.contains("# 系統架構"));
        assert!(docx_text.contains("SQLite FTS5"));
        assert!(docx_text.contains("引擎 | 埠號"));

        let xlsx_bytes = build_zip(&[
            (
                "xl/workbook.xml",
                r#"<workbook><sheets><sheet name="模型參數" sheetId="1"/></sheets></workbook>"#,
            ),
            (
                "xl/sharedStrings.xml",
                r#"<sst><si><t>Qwen3.8</t></si><si><t>12222</t></si></sst>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                r#"<worksheet><sheetData><row r="1"><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row></sheetData></worksheet>"#,
            ),
        ]);
        let (ft, xlsx_text) =
            extract_document_from_bytes(Path::new("models.xlsx"), &xlsx_bytes).unwrap();
        assert_eq!(ft, "xlsx");
        assert!(xlsx_text.contains("## 工作表：模型參數"));
        assert!(xlsx_text.contains("Qwen3.8 | 12222"));

        let pptx_bytes = build_zip(&[(
            "ppt/slides/slide2.xml",
            r#"<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>效能基準測試</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#,
        )]);
        let (ft, pptx_text) =
            extract_document_from_bytes(Path::new("deck.pptx"), &pptx_bytes).unwrap();
        assert_eq!(ft, "pptx");
        assert!(pptx_text.contains("## 投影片 2"));
        assert!(pptx_text.contains("效能基準測試"));

        let html_bytes = br#"<html><head><style>.x{}</style><script>alert(1)</script></head><body><h1>Title One</h1><p>Body &amp; text</p></body></html>"#;
        let (ft, html_text) =
            extract_document_from_bytes(Path::new("guide.html"), html_bytes).unwrap();
        assert_eq!(ft, "html");
        assert!(html_text.contains("# Title One"));
        assert!(html_text.contains("Body & text"));
        assert!(!html_text.contains("alert(1)"));
    }

    #[test]
    fn test_structured_chunking_markdown_and_code() {
        let md = "# 第一章 總覽\n介紹系統設計。\n\n## 1.1 儲存層\n採用 SQLite WAL 與 FTS5 倒排索引。\n\n```rust\n# not a heading\nfn ok() {}\n```";
        let md_chunks = chunk_structured_text(md, "arch.md", "md", 300, 40);
        assert!(md_chunks.len() >= 2);
        assert!(md_chunks[0].contains("[來源：arch.md | 第一章 總覽]"));
        assert!(md_chunks[1].contains("[來源：arch.md | 第一章 總覽 > 1.1 儲存層]"));
        assert!(md_chunks[1].contains("# not a heading"));

        let rs_code = format!(
            "fn alpha() {{\n    {}\n}}\n\npub fn beta() -> i32 {{\n    42\n}}\n",
            "let x = 1;\n    ".repeat(40)
        );
        let code_chunks = chunk_structured_text(&rs_code, "lib.rs", "rs", 260, 20);
        assert!(code_chunks.len() >= 2);
        assert!(code_chunks.iter().any(|c| c.contains("fn alpha")));
        assert!(code_chunks.iter().any(|c| c.contains("pub fn beta")));
    }
}
