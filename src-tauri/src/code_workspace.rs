//! 專案程式碼工作區的安全沙箱操作模組。
//!
//! 所有檔案讀寫、搜尋、Git 與終端指令皆限定在使用者明確綁定的 `workspace_root` 目錄內：
//! - 既有路徑會經由 `canonicalize` 並強制驗證 `starts_with(canonical_root)`，避免 `..` 或 symlink 逃逸。
//! - 寫入路徑會拒絕 `..`，並對最近存在的祖先目錄做 `canonicalize` 檢查。
//! - 指令執行使用獨立的子程序與 `kill_on_drop(true)`，逾時只終止自己啟動的子程序，絕不依映像名稱終止。

use serde::{Deserialize, Serialize};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const MAX_READ_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_IMAGE_READ_BYTES: u64 = 16 * 1024 * 1024;
pub const MAX_SEARCH_FILE_BYTES: u64 = 1024 * 1024;
pub const MAX_CMD_OUTPUT_BYTES: usize = 128 * 1024;
pub const MAX_GIT_DIFF_BYTES: usize = 24 * 1024;
pub const DEFAULT_CMD_TIMEOUT_SECS: u64 = 30;
pub const MAX_CMD_TIMEOUT_SECS: u64 = 300;
const DEFAULT_READ_LINE_WINDOW: usize = 500;
const MAX_LCS_CELLS: usize = 2_000_000;

pub const DEFAULT_IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "dist-portable",
    ".next",
    ".nuxt",
    "build",
    "__pycache__",
    ".venv",
    "venv",
    ".idea",
    ".vscode",
    ".gradle",
    "coverage",
    "gufo-cache",
    "gufo-audio",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeFileEntry {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub depth: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeListFilesResult {
    pub root: String,
    pub entries: Vec<CodeFileEntry>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeReadFileResult {
    pub path: String,
    pub content: String,
    pub total_lines: usize,
    pub start_line: usize,
    pub end_line: usize,
    pub truncated: bool,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeReadImageResult {
    pub path: String,
    pub name: String,
    pub mime: String,
    pub size_bytes: u64,
    pub data_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeWriteImageResult {
    pub path: String,
    pub name: String,
    pub mime: String,
    pub bytes_written: usize,
    pub created: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSearchMatch {
    pub path: String,
    pub line: usize,
    pub column: usize,
    pub preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSearchResult {
    pub query: String,
    pub matches: Vec<CodeSearchMatch>,
    pub truncated: bool,
    pub files_searched: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeEditPreview {
    pub path: String,
    pub diff: String,
    pub added_lines: usize,
    pub removed_lines: usize,
    pub created: bool,
    pub replacements: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeWriteResult {
    pub path: String,
    pub bytes_written: usize,
    pub added_lines: usize,
    pub removed_lines: usize,
    pub created: bool,
    pub replacements: usize,
    pub diff: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeGitEntry {
    pub path: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeGitInfo {
    pub is_git_repo: bool,
    pub branch: String,
    pub entries: Vec<CodeGitEntry>,
    pub diff: Option<String>,
    pub diff_truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCommandResult {
    pub command: String,
    pub cwd: String,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
    pub timed_out: bool,
    pub elapsed_ms: u64,
}

fn to_forward_slash(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn relative_display(root: &Path, target: &Path) -> Result<String, String> {
    let rel = target
        .strip_prefix(root)
        .map_err(|_| "路徑超出工作區範圍，已拒絕存取".to_string())?;
    Ok(to_forward_slash(rel))
}

fn is_ignored_dir_name(name: &str) -> bool {
    DEFAULT_IGNORED_DIRS
        .iter()
        .any(|d| d.eq_ignore_ascii_case(name))
}

fn is_binary_bytes(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(8192)];
    sample.contains(&0)
}

pub fn canonicalize_workspace_root(root: &str) -> Result<PathBuf, String> {
    let trimmed = root.trim();
    if trimmed.is_empty() {
        return Err("尚未綁定程式碼工作區目錄".to_string());
    }
    let path = Path::new(trimmed);
    if !path.exists() {
        return Err(format!("找不到工作區目錄：{}", trimmed));
    }
    if !path.is_dir() {
        return Err(format!("工作區路徑不是資料夾：{}", trimmed));
    }
    std::fs::canonicalize(path).map_err(|e| format!("無法解析工作區目錄：{}", e))
}

/// 解析必須已經存在的路徑，並強制確保真實路徑位於工作區根目錄之下。
pub fn resolve_existing_path(root: &Path, target: &str) -> Result<(PathBuf, String), String> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err("路徑不可為空白".to_string());
    }
    let input = Path::new(trimmed);
    let joined = if input.is_absolute() {
        input.to_path_buf()
    } else {
        root.join(input)
    };
    let canonical =
        std::fs::canonicalize(&joined).map_err(|e| format!("找不到路徑「{}」：{}", trimmed, e))?;
    if !canonical.starts_with(root) {
        return Err(format!("路徑「{}」超出工作區範圍，已拒絕存取", trimmed));
    }
    let rel = relative_display(root, &canonical)?;
    Ok((canonical, rel))
}

/// 解析可寫入（可能尚不存在）的路徑：拒絕 `..`，並驗證最近存在的祖先目錄仍在工作區內。
pub fn resolve_writable_path(root: &Path, target: &str) -> Result<(PathBuf, String), String> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err("檔案路徑不可為空白".to_string());
    }
    let input = Path::new(trimmed);
    if input
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(format!("檔案路徑不可包含上層目錄「..」：{}", trimmed));
    }

    let joined = if input.is_absolute() {
        input.to_path_buf()
    } else {
        root.join(input)
    };

    let mut ancestor = joined.as_path();
    let mut missing_parts: Vec<std::ffi::OsString> = Vec::new();
    while !ancestor.exists() {
        let Some(name) = ancestor.file_name() else {
            return Err(format!("無法解析目標路徑：{}", trimmed));
        };
        missing_parts.push(name.to_os_string());
        let Some(parent) = ancestor.parent() else {
            return Err(format!("無法解析目標路徑：{}", trimmed));
        };
        ancestor = parent;
    }

    let canonical_ancestor =
        std::fs::canonicalize(ancestor).map_err(|e| format!("無法解析父目錄：{}", e))?;
    if !canonical_ancestor.starts_with(root) {
        return Err(format!("路徑「{}」超出工作區範圍，已拒絕存取", trimmed));
    }

    let mut resolved = canonical_ancestor;
    for part in missing_parts.into_iter().rev() {
        let part_path = Path::new(&part);
        let is_normal = part_path.components().count() == 1
            && matches!(part_path.components().next(), Some(Component::Normal(_)));
        if !is_normal {
            return Err(format!("路徑包含不合法區段：{}", trimmed));
        }
        resolved.push(part);
    }

    if resolved == root {
        return Err("目標路徑不可是工作區根目錄本身".to_string());
    }
    let rel = relative_display(root, &resolved)?;
    Ok((resolved, rel))
}

fn split_lines_lossless(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}

/// 產生精簡的 Unified Diff 字串，回傳 `(diff_text, added_lines, removed_lines)`。
pub fn compute_unified_diff(path: &str, old: &str, new: &str) -> (String, usize, usize) {
    if old == new {
        return (String::new(), 0, 0);
    }
    let old_lines = split_lines_lossless(old);
    let new_lines = split_lines_lossless(new);
    let context = 3usize;

    let mut out = format!("--- a/{}\n+++ b/{}\n", path, path);
    let mut added_total = 0usize;
    let mut removed_total = 0usize;

    // 規模在安全門檻內時以 LCS 產生精確逐行 diff
    if old_lines.len().saturating_mul(new_lines.len()) <= MAX_LCS_CELLS {
        #[derive(Clone, Copy)]
        enum Op<'a> {
            Equal(&'a str),
            Remove(&'a str),
            Add(&'a str),
        }

        // 先剝除共同前後綴，大幅縮小 DP 表
        let mut prefix = 0usize;
        while prefix < old_lines.len()
            && prefix < new_lines.len()
            && old_lines[prefix] == new_lines[prefix]
        {
            prefix += 1;
        }
        let mut suffix = 0usize;
        while suffix < old_lines.len() - prefix
            && suffix < new_lines.len() - prefix
            && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
        {
            suffix += 1;
        }

        let old_mid = &old_lines[prefix..old_lines.len() - suffix];
        let new_mid = &new_lines[prefix..new_lines.len() - suffix];

        let mut ops: Vec<Op<'_>> = Vec::with_capacity(old_lines.len() + new_lines.len());
        for &line in &old_lines[..prefix] {
            ops.push(Op::Equal(line));
        }

        let m = old_mid.len();
        let n = new_mid.len();
        if m == 0 {
            for &line in new_mid {
                ops.push(Op::Add(line));
            }
        } else if n == 0 {
            for &line in old_mid {
                ops.push(Op::Remove(line));
            }
        } else {
            let cols = n + 1;
            let mut dp = vec![0u32; (m + 1) * cols];
            for i in (0..m).rev() {
                for j in (0..n).rev() {
                    dp[i * cols + j] = if old_mid[i] == new_mid[j] {
                        dp[(i + 1) * cols + (j + 1)] + 1
                    } else {
                        dp[(i + 1) * cols + j].max(dp[i * cols + (j + 1)])
                    };
                }
            }
            let (mut i, mut j) = (0usize, 0usize);
            while i < m && j < n {
                if old_mid[i] == new_mid[j] {
                    ops.push(Op::Equal(old_mid[i]));
                    i += 1;
                    j += 1;
                } else if dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)] {
                    ops.push(Op::Remove(old_mid[i]));
                    i += 1;
                } else {
                    ops.push(Op::Add(new_mid[j]));
                    j += 1;
                }
            }
            while i < m {
                ops.push(Op::Remove(old_mid[i]));
                i += 1;
            }
            while j < n {
                ops.push(Op::Add(new_mid[j]));
                j += 1;
            }
        }

        for &line in &old_lines[old_lines.len() - suffix..] {
            ops.push(Op::Equal(line));
        }

        // 找出所有變更索引並依上下文距離合併成 hunks
        let changed: Vec<usize> = ops
            .iter()
            .enumerate()
            .filter_map(|(idx, op)| (!matches!(op, Op::Equal(_))).then_some(idx))
            .collect();

        let mut hunk_ranges: Vec<(usize, usize)> = Vec::new();
        for idx in changed {
            let start = idx.saturating_sub(context);
            let end = (idx + context + 1).min(ops.len());
            if let Some(last) = hunk_ranges.last_mut()
                && start <= last.1
            {
                last.1 = last.1.max(end);
            } else {
                hunk_ranges.push((start, end));
            }
        }

        for (h_start, h_end) in hunk_ranges {
            let mut old_line_no = 1usize;
            let mut new_line_no = 1usize;
            for op in &ops[..h_start] {
                match op {
                    Op::Equal(_) => {
                        old_line_no += 1;
                        new_line_no += 1;
                    }
                    Op::Remove(_) => old_line_no += 1,
                    Op::Add(_) => new_line_no += 1,
                }
            }
            let (mut old_count, mut new_count) = (0usize, 0usize);
            for op in &ops[h_start..h_end] {
                match op {
                    Op::Equal(_) => {
                        old_count += 1;
                        new_count += 1;
                    }
                    Op::Remove(_) => {
                        old_count += 1;
                        removed_total += 1;
                    }
                    Op::Add(_) => {
                        new_count += 1;
                        added_total += 1;
                    }
                }
            }
            out.push_str(&format!(
                "@@ -{},{} +{},{} @@\n",
                if old_count == 0 {
                    old_line_no.saturating_sub(1)
                } else {
                    old_line_no
                },
                old_count,
                if new_count == 0 {
                    new_line_no.saturating_sub(1)
                } else {
                    new_line_no
                },
                new_count
            ));
            for op in &ops[h_start..h_end] {
                match op {
                    Op::Equal(line) => {
                        out.push(' ');
                        out.push_str(line);
                        out.push('\n');
                    }
                    Op::Remove(line) => {
                        out.push('-');
                        out.push_str(line);
                        out.push('\n');
                    }
                    Op::Add(line) => {
                        out.push('+');
                        out.push_str(line);
                        out.push('\n');
                    }
                }
            }
        }
        return (out, added_total, removed_total);
    }

    // 超大檔案退化為共同前綴／後綴單一 hunk
    let mut prefix = 0usize;
    while prefix < old_lines.len()
        && prefix < new_lines.len()
        && old_lines[prefix] == new_lines[prefix]
    {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < old_lines.len() - prefix
        && suffix < new_lines.len() - prefix
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }
    let ctx_start = prefix.saturating_sub(context);
    let old_ctx_end = (old_lines.len() - suffix + context).min(old_lines.len());
    let new_ctx_end = (new_lines.len() - suffix + context).min(new_lines.len());
    let old_mid_end = old_lines.len() - suffix;
    let new_mid_end = new_lines.len() - suffix;

    let old_count = old_ctx_end - ctx_start;
    let new_count = new_ctx_end - ctx_start;
    out.push_str(&format!(
        "@@ -{},{} +{},{} @@\n",
        ctx_start + 1,
        old_count,
        ctx_start + 1,
        new_count
    ));
    for line in &old_lines[ctx_start..prefix] {
        out.push(' ');
        out.push_str(line);
        out.push('\n');
    }
    for line in &old_lines[prefix..old_mid_end] {
        out.push('-');
        out.push_str(line);
        out.push('\n');
        removed_total += 1;
    }
    for line in &new_lines[prefix..new_mid_end] {
        out.push('+');
        out.push_str(line);
        out.push('\n');
        added_total += 1;
    }
    for line in &old_lines[old_mid_end..old_ctx_end] {
        out.push(' ');
        out.push_str(line);
        out.push('\n');
    }

    (out, added_total, removed_total)
}

#[allow(clippy::too_many_arguments)]
fn collect_files_recursive(
    root: &Path,
    dir: &Path,
    depth: usize,
    max_depth: usize,
    max_entries: usize,
    query_lower: Option<&str>,
    out: &mut Vec<CodeFileEntry>,
    truncated: &mut bool,
) -> Result<(), String> {
    if depth > max_depth || *truncated {
        return Ok(());
    }
    let read_dir =
        std::fs::read_dir(dir).map_err(|e| format!("讀取目錄「{}」失敗：{}", dir.display(), e))?;
    let mut children: Vec<(PathBuf, String, bool, u64)> = Vec::new();
    for entry_res in read_dir {
        let Ok(entry) = entry_res else { continue };
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().to_string();
        let is_dir = file_type.is_dir();
        if is_dir && is_ignored_dir_name(&name) {
            continue;
        }
        // 略過 symlink 避免跳出工作區或造成循環
        if file_type.is_symlink() {
            continue;
        }
        let size = if is_dir {
            0
        } else {
            entry.metadata().map(|m| m.len()).unwrap_or(0)
        };
        children.push((entry.path(), name, is_dir, size));
    }

    children.sort_by(|a, b| {
        b.2.cmp(&a.2)
            .then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase()))
    });

    for (path, name, is_dir, size) in children {
        if out.len() >= max_entries {
            *truncated = true;
            return Ok(());
        }
        let Ok(rel) = relative_display(root, &path) else {
            continue;
        };
        let matched = match query_lower {
            Some(q) => rel.to_lowercase().contains(q) || name.to_lowercase().contains(q),
            None => true,
        };
        if matched && (!is_dir || query_lower.is_none()) {
            out.push(CodeFileEntry {
                path: rel,
                name,
                is_dir,
                size,
                depth,
            });
        }
        if is_dir {
            collect_files_recursive(
                root,
                &path,
                depth + 1,
                max_depth,
                max_entries,
                query_lower,
                out,
                truncated,
            )?;
        }
    }
    Ok(())
}

pub fn list_files(
    workspace_root: &str,
    subdir: Option<&str>,
    max_depth: Option<usize>,
    max_entries: Option<usize>,
    query: Option<&str>,
) -> Result<CodeListFilesResult, String> {
    let root = canonicalize_workspace_root(workspace_root)?;
    let start_dir = match subdir.map(str::trim).filter(|s| !s.is_empty() && *s != ".") {
        Some(sub) => {
            let (p, _) = resolve_existing_path(&root, sub)?;
            if !p.is_dir() {
                return Err(format!("指定子路徑不是資料夾：{}", sub));
            }
            p
        }
        None => root.clone(),
    };
    let depth_limit = max_depth.unwrap_or(6).clamp(1, 16);
    let entry_limit = max_entries.unwrap_or(250).clamp(1, 1000);
    let query_lower = query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_lowercase());

    let mut entries = Vec::new();
    let mut truncated = false;
    collect_files_recursive(
        &root,
        &start_dir,
        0,
        depth_limit,
        entry_limit,
        query_lower.as_deref(),
        &mut entries,
        &mut truncated,
    )?;

    Ok(CodeListFilesResult {
        root: root.to_string_lossy().to_string(),
        entries,
        truncated,
    })
}

fn detect_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(b"BM") {
        return Some("image/bmp");
    }
    None
}

/// 讀取工作區內的圖片檔案並轉為 data URL（僅允許沙箱內且符合圖片檔頭的檔案）。
pub fn read_image(workspace_root: &str, path: &str) -> Result<CodeReadImageResult, String> {
    let root = canonicalize_workspace_root(workspace_root)?;
    let (resolved, rel) = resolve_existing_path(&root, path)?;
    if !resolved.is_file() {
        return Err(format!("目標路徑不是檔案：{}", rel));
    }
    let meta =
        std::fs::metadata(&resolved).map_err(|e| format!("讀取圖片資訊失敗：{}", e))?;
    let size_bytes = meta.len();
    if size_bytes > MAX_IMAGE_READ_BYTES {
        return Err(format!(
            "圖片過大（{} bytes），超過讀取上限（{} bytes）",
            size_bytes, MAX_IMAGE_READ_BYTES
        ));
    }
    let bytes = std::fs::read(&resolved).map_err(|e| format!("讀取圖片失敗：{}", e))?;
    let mime = detect_image_mime(&bytes)
        .ok_or_else(|| format!("檔案「{}」不是支援的圖片格式（PNG / JPEG / WebP / GIF / BMP）", rel))?;
    let name = resolved
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| rel.clone());
    let data_url = format!(
        "data:{};base64,{}",
        mime,
        crate::image_gallery::encode_base64(&bytes)
    );
    Ok(CodeReadImageResult {
        path: rel,
        name,
        mime: mime.to_string(),
        size_bytes,
        data_url,
    })
}

/// 將 Base64 圖片寫入工作區沙箱內指定路徑（僅允許有效圖片檔頭並防止路徑逃逸）。
pub fn write_image(
    workspace_root: &str,
    path: &str,
    base64_data: &str,
) -> Result<CodeWriteImageResult, String> {
    let root = canonicalize_workspace_root(workspace_root)?;
    let (resolved, rel) = resolve_writable_path(&root, path)?;
    if resolved.exists() && resolved.is_dir() {
        return Err(format!("目標路徑是資料夾，無法寫入圖片：{}", rel));
    }
    let bytes = crate::commands::decode_base64(base64_data)?;
    if bytes.is_empty() {
        return Err("圖片資料為空，無法寫入".to_string());
    }
    if (bytes.len() as u64) > MAX_IMAGE_READ_BYTES {
        return Err(format!(
            "圖片過大（{} bytes），超過寫入上限（{} bytes）",
            bytes.len(),
            MAX_IMAGE_READ_BYTES
        ));
    }
    let mime = detect_image_mime(&bytes).ok_or_else(|| {
        format!(
            "資料不是支援的圖片格式（PNG / JPEG / WebP / GIF / BMP）：{}",
            rel
        )
    })?;
    let created = !resolved.exists();
    if let Some(parent) = resolved.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("建立目錄「{}」失敗：{}", parent.display(), e))?;
    }
    std::fs::write(&resolved, &bytes).map_err(|e| format!("寫入圖片「{}」失敗：{}", rel, e))?;
    let name = resolved
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| rel.clone());
    Ok(CodeWriteImageResult {
        path: rel,
        name,
        mime: mime.to_string(),
        bytes_written: bytes.len(),
        created,
    })
}

pub fn read_file(
    workspace_root: &str,
    path: &str,
    start_line: Option<usize>,
    end_line: Option<usize>,
) -> Result<CodeReadFileResult, String> {
    let root = canonicalize_workspace_root(workspace_root)?;
    let (resolved, rel) = resolve_existing_path(&root, path)?;
    if !resolved.is_file() {
        return Err(format!("目標路徑不是檔案：{}", rel));
    }
    let meta =
        std::fs::metadata(&resolved).map_err(|e| format!("讀取檔案資訊失敗：{}", e))?;
    let size_bytes = meta.len();
    if size_bytes > MAX_READ_BYTES {
        return Err(format!(
            "檔案過大（{} bytes），超過單檔讀取上限（{} bytes）",
            size_bytes, MAX_READ_BYTES
        ));
    }
    let bytes = std::fs::read(&resolved).map_err(|e| format!("讀取檔案失敗：{}", e))?;
    if is_binary_bytes(&bytes) {
        return Err(format!("檔案「{}」為二進位格式，無法以文字讀取", rel));
    }
    let text = String::from_utf8(bytes)
        .map_err(|_| format!("檔案「{}」不是有效的 UTF-8 文字檔", rel))?;

    let lines = split_lines_lossless(&text);
    let total_lines = lines.len();
    if total_lines == 0 {
        return Ok(CodeReadFileResult {
            path: rel,
            content: String::new(),
            total_lines: 0,
            start_line: 1,
            end_line: 0,
            truncated: false,
            size_bytes,
        });
    }

    let s = start_line.unwrap_or(1).max(1).min(total_lines);
    let requested_end = end_line.unwrap_or_else(|| s.saturating_add(DEFAULT_READ_LINE_WINDOW - 1));
    let e = requested_end.max(s).min(total_lines);
    let truncated = e < total_lines || s > 1;
    let slice = lines[(s - 1)..e].join("\n");

    Ok(CodeReadFileResult {
        path: rel,
        content: slice,
        total_lines,
        start_line: s,
        end_line: e,
        truncated,
        size_bytes,
    })
}

#[allow(clippy::too_many_arguments)]
fn search_in_dir(
    root: &Path,
    dir: &Path,
    query: &str,
    query_lower: &str,
    case_sensitive: bool,
    ext_filter: Option<&str>,
    max_results: usize,
    matches: &mut Vec<CodeSearchMatch>,
    files_searched: &mut usize,
    truncated: &mut bool,
) {
    if *truncated {
        return;
    }
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<(PathBuf, String, bool)> = Vec::new();
    for entry_res in read_dir {
        let Ok(entry) = entry_res else { continue };
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let is_dir = ft.is_dir();
        if is_dir && is_ignored_dir_name(&name) {
            continue;
        }
        paths.push((entry.path(), name, is_dir));
    }
    paths.sort_by_key(|a| a.1.to_lowercase());

    for (path, _name, is_dir) in paths {
        if *truncated {
            return;
        }
        if is_dir {
            search_in_dir(
                root,
                &path,
                query,
                query_lower,
                case_sensitive,
                ext_filter,
                max_results,
                matches,
                files_searched,
                truncated,
            );
            continue;
        }
        if let Some(ext) = ext_filter {
            let file_ext = path
                .extension()
                .map(|e| e.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            if file_ext != ext {
                continue;
            }
        }
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if meta.len() > MAX_SEARCH_FILE_BYTES {
            continue;
        }
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        if is_binary_bytes(&bytes) {
            continue;
        }
        let Ok(text) = String::from_utf8(bytes) else {
            continue;
        };
        *files_searched += 1;
        let Ok(rel) = relative_display(root, &path) else {
            continue;
        };
        for (idx, line) in split_lines_lossless(&text).into_iter().enumerate() {
            let pos = if case_sensitive {
                line.find(query)
            } else {
                line.to_lowercase().find(query_lower)
            };
            if let Some(byte_col) = pos {
                let col = line[..byte_col].chars().count() + 1;
                let preview = if line.chars().count() > 240 {
                    format!("{}...", line.chars().take(240).collect::<String>())
                } else {
                    line.to_string()
                };
                matches.push(CodeSearchMatch {
                    path: rel.clone(),
                    line: idx + 1,
                    column: col,
                    preview,
                });
                if matches.len() >= max_results {
                    *truncated = true;
                    return;
                }
            }
        }
    }
}

pub fn search_code(
    workspace_root: &str,
    query: &str,
    subdir: Option<&str>,
    case_sensitive: Option<bool>,
    file_ext: Option<&str>,
    max_results: Option<usize>,
) -> Result<CodeSearchResult, String> {
    let trimmed_query = query.trim();
    if trimmed_query.is_empty() {
        return Err("搜尋關鍵字不可為空白".to_string());
    }
    let root = canonicalize_workspace_root(workspace_root)?;
    let start_dir = match subdir.map(str::trim).filter(|s| !s.is_empty() && *s != ".") {
        Some(sub) => {
            let (p, _) = resolve_existing_path(&root, sub)?;
            if !p.is_dir() {
                return Err(format!("搜尋目錄不存在或不是資料夾：{}", sub));
            }
            p
        }
        None => root.clone(),
    };
    let case_sens = case_sensitive.unwrap_or(false);
    let ext_filter = file_ext
        .map(|s| s.trim().trim_start_matches('.').to_lowercase())
        .filter(|s| !s.is_empty());
    let limit = max_results.unwrap_or(50).clamp(1, 200);
    let query_lower = trimmed_query.to_lowercase();

    let mut matches = Vec::new();
    let mut files_searched = 0usize;
    let mut truncated = false;
    search_in_dir(
        &root,
        &start_dir,
        trimmed_query,
        &query_lower,
        case_sens,
        ext_filter.as_deref(),
        limit,
        &mut matches,
        &mut files_searched,
        &mut truncated,
    );

    Ok(CodeSearchResult {
        query: trimmed_query.to_string(),
        matches,
        truncated,
        files_searched,
    })
}

fn compute_edit_replacement(
    original: &str,
    old_text: &str,
    new_text: &str,
    replace_all: bool,
) -> Result<(String, usize), String> {
    if old_text.is_empty() {
        return Err("old_text 不可為空白".to_string());
    }

    let direct_count = original.matches(old_text).count();
    if direct_count > 0 {
        if direct_count > 1 && !replace_all {
            return Err(format!(
                "找到 {} 處相符片段，請提供更多前後文以確保唯一匹配，或設定 replace_all=true",
                direct_count
            ));
        }
        let updated = if replace_all {
            original.replace(old_text, new_text)
        } else {
            original.replacen(old_text, new_text, 1)
        };
        return Ok((updated, if replace_all { direct_count } else { 1 }));
    }

    // 若原檔為 CRLF 而模型傳入 LF，自動正規化比對並保留 CRLF
    let uses_crlf = original.contains("\r\n");
    if uses_crlf {
        let norm_orig = original.replace("\r\n", "\n");
        let norm_old = old_text.replace("\r\n", "\n");
        let norm_count = norm_orig.matches(&norm_old).count();
        if norm_count > 0 {
            if norm_count > 1 && !replace_all {
                return Err(format!(
                    "找到 {} 處相符片段（已忽略換行符差異），請提供更多前後文以確保唯一匹配，或設定 replace_all=true",
                    norm_count
                ));
            }
            let norm_new = new_text.replace("\r\n", "\n");
            let updated_lf = if replace_all {
                norm_orig.replace(&norm_old, &norm_new)
            } else {
                norm_orig.replacen(&norm_old, &norm_new, 1)
            };
            let updated_crlf = updated_lf.replace('\n', "\r\n");
            return Ok((updated_crlf, if replace_all { norm_count } else { 1 }));
        }
    }

    Err("在目標檔案中找不到相符的 old_text 內容".to_string())
}

fn prepare_edit_internal(
    workspace_root: &str,
    path: &str,
    old_text: &str,
    new_text: &str,
    replace_all: bool,
) -> Result<(PathBuf, String, String, CodeEditPreview), String> {
    let root = canonicalize_workspace_root(workspace_root)?;
    let (resolved, rel) = resolve_existing_path(&root, path)?;
    if !resolved.is_file() {
        return Err(format!("目標路徑不是檔案：{}", rel));
    }
    let meta =
        std::fs::metadata(&resolved).map_err(|e| format!("讀取檔案資訊失敗：{}", e))?;
    if meta.len() > MAX_READ_BYTES {
        return Err("目標檔案過大，無法進行行內編輯".to_string());
    }
    let bytes = std::fs::read(&resolved).map_err(|e| format!("讀取檔案失敗：{}", e))?;
    if is_binary_bytes(&bytes) {
        return Err(format!("檔案「{}」為二進位格式，無法編輯", rel));
    }
    let original = String::from_utf8(bytes)
        .map_err(|_| format!("檔案「{}」不是有效的 UTF-8 文字檔", rel))?;

    let (updated, replacements) =
        compute_edit_replacement(&original, old_text, new_text, replace_all)?;
    let (diff, added_lines, removed_lines) = compute_unified_diff(&rel, &original, &updated);
    let preview = CodeEditPreview {
        path: rel.clone(),
        diff,
        added_lines,
        removed_lines,
        created: false,
        replacements,
    };
    Ok((resolved, rel, updated, preview))
}

pub fn preview_edit(
    workspace_root: &str,
    path: &str,
    old_text: &str,
    new_text: &str,
    replace_all: bool,
) -> Result<CodeEditPreview, String> {
    let (_, _, _, preview) =
        prepare_edit_internal(workspace_root, path, old_text, new_text, replace_all)?;
    Ok(preview)
}

pub fn edit_file(
    workspace_root: &str,
    path: &str,
    old_text: &str,
    new_text: &str,
    replace_all: bool,
) -> Result<CodeWriteResult, String> {
    let (resolved, rel, updated, preview) =
        prepare_edit_internal(workspace_root, path, old_text, new_text, replace_all)?;
    let bytes = updated.as_bytes();
    std::fs::write(&resolved, bytes).map_err(|e| format!("寫入檔案「{}」失敗：{}", rel, e))?;
    Ok(CodeWriteResult {
        path: rel,
        bytes_written: bytes.len(),
        added_lines: preview.added_lines,
        removed_lines: preview.removed_lines,
        created: false,
        replacements: preview.replacements,
        diff: preview.diff,
    })
}

fn prepare_write_internal(
    workspace_root: &str,
    path: &str,
    content: &str,
) -> Result<(PathBuf, String, CodeEditPreview), String> {
    let root = canonicalize_workspace_root(workspace_root)?;
    let (resolved, rel) = resolve_writable_path(&root, path)?;
    if resolved.exists() && resolved.is_dir() {
        return Err(format!("目標路徑是資料夾，無法覆寫為檔案：{}", rel));
    }
    let created = !resolved.exists();
    let old_content = if created {
        String::new()
    } else {
        let bytes = std::fs::read(&resolved).map_err(|e| format!("讀取既有檔案失敗：{}", e))?;
        if is_binary_bytes(&bytes) {
            return Err(format!("既有檔案「{}」為二進位格式，拒絕覆寫", rel));
        }
        String::from_utf8(bytes)
            .map_err(|_| format!("既有檔案「{}」不是有效的 UTF-8 文字檔，拒絕覆寫", rel))?
    };
    let (diff, added_lines, removed_lines) = compute_unified_diff(&rel, &old_content, content);
    let preview = CodeEditPreview {
        path: rel.clone(),
        diff,
        added_lines,
        removed_lines,
        created,
        replacements: 1,
    };
    Ok((resolved, rel, preview))
}

pub fn preview_write(
    workspace_root: &str,
    path: &str,
    content: &str,
) -> Result<CodeEditPreview, String> {
    let (_, _, preview) = prepare_write_internal(workspace_root, path, content)?;
    Ok(preview)
}

pub fn write_file(
    workspace_root: &str,
    path: &str,
    content: &str,
) -> Result<CodeWriteResult, String> {
    let (resolved, rel, preview) = prepare_write_internal(workspace_root, path, content)?;
    if let Some(parent) = resolved.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("建立目錄「{}」失敗：{}", parent.display(), e))?;
    }
    let bytes = content.as_bytes();
    std::fs::write(&resolved, bytes).map_err(|e| format!("寫入檔案「{}」失敗：{}", rel, e))?;
    Ok(CodeWriteResult {
        path: rel,
        bytes_written: bytes.len(),
        added_lines: preview.added_lines,
        removed_lines: preview.removed_lines,
        created: preview.created,
        replacements: 1,
        diff: preview.diff,
    })
}

fn new_git_command(root: &Path) -> std::process::Command {
    let mut cmd = std::process::Command::new("git");
    cmd.current_dir(root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub fn git_info(
    workspace_root: &str,
    include_diff: bool,
    diff_path: Option<&str>,
) -> Result<CodeGitInfo, String> {
    let root = canonicalize_workspace_root(workspace_root)?;
    let branch_out = match new_git_command(&root)
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .output()
    {
        Ok(o) if o.status.success() => o,
        _ => {
            return Ok(CodeGitInfo {
                is_git_repo: false,
                branch: String::new(),
                entries: Vec::new(),
                diff: None,
                diff_truncated: false,
            });
        }
    };
    let branch = String::from_utf8_lossy(&branch_out.stdout).trim().to_string();

    let status_out = new_git_command(&root)
        .args(["status", "--porcelain=v1", "-uall"])
        .output()
        .map_err(|e| format!("執行 git status 失敗：{}", e))?;
    let status_text = String::from_utf8_lossy(&status_out.stdout);
    let mut entries = Vec::new();
    for line in status_text.lines() {
        if line.len() < 4 {
            continue;
        }
        let status = line[..2].trim().to_string();
        let raw_path = line[3..].trim();
        let path = raw_path
            .rsplit(" -> ")
            .next()
            .unwrap_or(raw_path)
            .trim_matches('"')
            .replace('\\', "/");
        if !path.is_empty() {
            entries.push(CodeGitEntry { path, status });
        }
    }

    let (diff, diff_truncated) = if include_diff {
        let mut diff_cmd = new_git_command(&root);
        diff_cmd.arg("diff");
        if let Some(p) = diff_path.map(str::trim).filter(|s| !s.is_empty()) {
            let (_, rel) = resolve_existing_path(&root, p)?;
            diff_cmd.arg("--").arg(rel);
        }
        match diff_cmd.output() {
            Ok(o) => {
                let raw = String::from_utf8_lossy(&o.stdout);
                if raw.len() > MAX_GIT_DIFF_BYTES {
                    let mut end = MAX_GIT_DIFF_BYTES;
                    while !raw.is_char_boundary(end) {
                        end -= 1;
                    }
                    (Some(raw[..end].to_string()), true)
                } else {
                    (Some(raw.to_string()), false)
                }
            }
            Err(_) => (None, false),
        }
    } else {
        (None, false)
    };

    Ok(CodeGitInfo {
        is_git_repo: true,
        branch,
        entries,
        diff,
        diff_truncated,
    })
}

async fn read_stream_capped<R: AsyncRead + Unpin>(
    mut stream: R,
    limit: usize,
) -> (String, bool) {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let mut truncated = false;
    loop {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if buf.len() < limit {
                    let take = n.min(limit - buf.len());
                    buf.extend_from_slice(&chunk[..take]);
                    if take < n {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
        }
    }
    (String::from_utf8_lossy(&buf).to_string(), truncated)
}

/// 在工作區目錄執行 shell 指令，支援逾時與輸出截斷；僅操作自己啟動的子程序。
pub async fn run_command(
    workspace_root: &str,
    command: &str,
    timeout_secs: Option<u64>,
) -> Result<CodeCommandResult, String> {
    let trimmed_cmd = command.trim();
    if trimmed_cmd.is_empty() {
        return Err("指令不可為空白".to_string());
    }
    let root = canonicalize_workspace_root(workspace_root)?;
    let timeout = timeout_secs
        .unwrap_or(DEFAULT_CMD_TIMEOUT_SECS)
        .clamp(1, MAX_CMD_TIMEOUT_SECS);
    let cwd_str = root.to_string_lossy().to_string();

    #[cfg(windows)]
    let mut cmd = {
        let mut c = tokio::process::Command::new("powershell");
        let wrapped = format!(
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; [Console]::InputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; {}",
            trimmed_cmd
        );
        c.args(["-NoProfile", "-NonInteractive", "-Command", &wrapped]);
        c.creation_flags(CREATE_NO_WINDOW);
        c
    };

    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = tokio::process::Command::new("sh");
        c.args(["-c", trimmed_cmd]);
        c
    };

    cmd.current_dir(&root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let started = Instant::now();
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("啟動指令失敗：{}", e))?;
    let child_pid = child.id();
    let stdout_handle = child.stdout.take();
    let stderr_handle = child.stderr.take();

    let mut stdout_task = tokio::spawn(async move {
        match stdout_handle {
            Some(s) => read_stream_capped(s, MAX_CMD_OUTPUT_BYTES).await,
            None => (String::new(), false),
        }
    });
    let mut stderr_task = tokio::spawn(async move {
        match stderr_handle {
            Some(s) => read_stream_capped(s, MAX_CMD_OUTPUT_BYTES).await,
            None => (String::new(), false),
        }
    });

    let wait_res = tokio::time::timeout(Duration::from_secs(timeout), child.wait()).await;
    let (exit_code, timed_out) = match wait_res {
        Ok(Ok(status)) => (status.code(), false),
        Ok(Err(e)) => return Err(format!("等待指令結束失敗：{}", e)),
        Err(_) => {
            // 僅依自己啟動的子程序 PID 終止整個程序樹（含孫程序，例如 cargo / rustc），絕不使用 /IM 映像名稱。
            #[cfg(windows)]
            if let Some(pid) = child_pid {
                let _ = tokio::process::Command::new("taskkill")
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .creation_flags(CREATE_NO_WINDOW)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .await;
            }
            let _ = child.kill().await;
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            (None, true)
        }
    };

    let (stdout, out_trunc) =
        match tokio::time::timeout(Duration::from_secs(2), &mut stdout_task).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => (String::new(), false),
            Err(_) => {
                stdout_task.abort();
                (String::new(), true)
            }
        };
    let (stderr, err_trunc) =
        match tokio::time::timeout(Duration::from_secs(2), &mut stderr_task).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => (String::new(), false),
            Err(_) => {
                stderr_task.abort();
                (String::new(), true)
            }
        };

    Ok(CodeCommandResult {
        command: trimmed_cmd.to_string(),
        cwd: cwd_str,
        exit_code,
        stdout,
        stderr,
        truncated: out_trunc || err_trunc,
        timed_out,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gufo_manager::now_unix_millis;

    fn temp_workspace(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gufo_code_ws_{}_{}_{}",
            name,
            std::process::id(),
            now_unix_millis()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn blocks_path_traversal_outside_workspace() {
        let dir = temp_workspace("sandbox");
        let root_str = dir.to_string_lossy().to_string();
        std::fs::write(dir.join("ok.txt"), "hello").unwrap();

        assert!(read_file(&root_str, "../outside.txt", None, None).is_err());
        assert!(write_file(&root_str, "../evil.txt", "nope").is_err());
        assert!(preview_write(&root_str, "a/../../evil.txt", "nope").is_err());
        assert!(write_file(&root_str, ".", "nope").is_err());

        let outside = dir.parent().unwrap().join(format!("gufo_outside_{}.txt", std::process::id()));
        std::fs::write(&outside, "secret").unwrap();
        assert!(read_file(&root_str, &outside.to_string_lossy(), None, None).is_err());
        let _ = std::fs::remove_file(&outside);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lists_files_and_skips_ignored_dirs() {
        let dir = temp_workspace("list");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(dir.join(".git/objects")).unwrap();
        std::fs::write(dir.join("src/main.rs"), "fn main() {}").unwrap();
        std::fs::write(dir.join("README.md"), "# demo").unwrap();
        std::fs::write(dir.join("node_modules/pkg/index.js"), "ignored").unwrap();

        let res = list_files(&dir.to_string_lossy(), None, None, None, None).unwrap();
        let paths: Vec<&str> = res.entries.iter().map(|e| e.path.as_str()).collect();
        assert!(paths.contains(&"src"));
        assert!(paths.contains(&"src/main.rs"));
        assert!(paths.contains(&"README.md"));
        assert!(!paths.iter().any(|p| p.contains("node_modules")));
        assert!(!paths.iter().any(|p| p.contains(".git")));

        let filtered = list_files(&dir.to_string_lossy(), None, None, None, Some("main")).unwrap();
        assert_eq!(filtered.entries.len(), 1);
        assert_eq!(filtered.entries[0].path, "src/main.rs");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_line_slices_and_rejects_binary() {
        let dir = temp_workspace("read");
        let root_str = dir.to_string_lossy().to_string();
        std::fs::write(dir.join("lines.txt"), "l1\nl2\nl3\nl4\nl5").unwrap();
        std::fs::write(dir.join("bin.dat"), [0u8, 1, 2, 3]).unwrap();

        let res = read_file(&root_str, "lines.txt", Some(2), Some(4)).unwrap();
        assert_eq!(res.content, "l2\nl3\nl4");
        assert_eq!(res.total_lines, 5);
        assert_eq!((res.start_line, res.end_line), (2, 4));
        assert!(res.truncated);

        assert!(read_file(&root_str, "bin.dat", None, None).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_workspace_images_and_rejects_non_images_or_traversal() {
        let dir = temp_workspace("read_img");
        let root_str = dir.to_string_lossy().to_string();
        std::fs::create_dir_all(dir.join("shots")).unwrap();

        let png_bytes: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00];
        let jpg_bytes: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10];
        std::fs::write(dir.join("shots/a.png"), png_bytes).unwrap();
        std::fs::write(dir.join("shots/b.jpg"), jpg_bytes).unwrap();
        std::fs::write(dir.join("shots/not_img.txt"), b"hello world").unwrap();

        let png_res = read_image(&root_str, "shots/a.png").unwrap();
        assert_eq!(png_res.path, "shots/a.png");
        assert_eq!(png_res.name, "a.png");
        assert_eq!(png_res.mime, "image/png");
        assert!(png_res.data_url.starts_with("data:image/png;base64,"));

        let jpg_res = read_image(&root_str, "shots/b.jpg").unwrap();
        assert_eq!(jpg_res.mime, "image/jpeg");
        assert!(jpg_res.data_url.starts_with("data:image/jpeg;base64,"));

        assert!(read_image(&root_str, "shots/not_img.txt").is_err());
        assert!(read_image(&root_str, "../outside.png").is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn searches_code_with_case_and_ext_filters() {
        let dir = temp_workspace("search");
        let root_str = dir.to_string_lossy().to_string();
        std::fs::write(dir.join("a.rs"), "let Needle = 1;\nlet other = 2;").unwrap();
        std::fs::write(dir.join("b.txt"), "needle in text").unwrap();

        let ci = search_code(&root_str, "needle", None, Some(false), None, None).unwrap();
        assert_eq!(ci.matches.len(), 2);

        let cs = search_code(&root_str, "needle", None, Some(true), None, None).unwrap();
        assert_eq!(cs.matches.len(), 1);
        assert_eq!(cs.matches[0].path, "b.txt");

        let rs_only = search_code(&root_str, "needle", None, Some(false), Some(".rs"), None).unwrap();
        assert_eq!(rs_only.matches.len(), 1);
        assert_eq!(rs_only.matches[0].path, "a.rs");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn previews_and_edits_file_with_uniqueness_and_crlf() {
        let dir = temp_workspace("edit");
        let root_str = dir.to_string_lossy().to_string();
        let file = dir.join("app.ts");
        std::fs::write(&file, "const a = 1;\r\nconst b = 1;\r\n").unwrap();

        // 非唯一匹配應拒絕
        assert!(preview_edit(&root_str, "app.ts", "= 1", "= 2", false).is_err());

        // dry-run 不寫磁碟
        let preview = preview_edit(&root_str, "app.ts", "const a = 1;\n", "const a = 42;\n", false).unwrap();
        assert_eq!((preview.added_lines, preview.removed_lines), (1, 1));
        assert!(preview.diff.contains("-const a = 1;"));
        assert!(preview.diff.contains("+const a = 42;"));
        assert!(std::fs::read_to_string(&file).unwrap().contains("const a = 1;"));

        let written = edit_file(&root_str, "app.ts", "const a = 1;\n", "const a = 42;\n", false).unwrap();
        assert_eq!(written.replacements, 1);
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "const a = 42;\r\nconst b = 1;\r\n"
        );

        let all = edit_file(&root_str, "app.ts", "= 1", "= 9", true).unwrap();
        assert_eq!(all.replacements, 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn writes_new_nested_file_and_overwrites() {
        let dir = temp_workspace("write");
        let root_str = dir.to_string_lossy().to_string();

        let p = preview_write(&root_str, "sub/dir/hello.rs", "fn hi() {}\n").unwrap();
        assert!(p.created);
        assert!(!dir.join("sub/dir/hello.rs").exists());

        let w = write_file(&root_str, "sub/dir/hello.rs", "fn hi() {}\n").unwrap();
        assert!(w.created);
        assert_eq!(
            std::fs::read_to_string(dir.join("sub/dir/hello.rs")).unwrap(),
            "fn hi() {}\n"
        );

        let overwrite = write_file(&root_str, "sub/dir/hello.rs", "fn bye() {}\n").unwrap();
        assert!(!overwrite.created);
        assert_eq!((overwrite.added_lines, overwrite.removed_lines), (1, 1));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_image_saves_nested_png_overwrites_and_rejects_invalid_inputs() {
        let dir = temp_workspace("write_img");
        let root_str = dir.to_string_lossy().to_string();
        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

        let created = write_image(&root_str, "assets/icons/rabbit.png", png_b64).unwrap();
        assert!(created.created);
        assert_eq!(created.path, "assets/icons/rabbit.png");
        assert_eq!(created.name, "rabbit.png");
        assert_eq!(created.mime, "image/png");
        assert!(created.bytes_written > 0);

        let read_back = read_image(&root_str, "assets/icons/rabbit.png").unwrap();
        assert_eq!(read_back.mime, "image/png");
        assert!(read_back.data_url.starts_with("data:image/png;base64,"));

        let overwritten = write_image(&root_str, "assets/icons/rabbit.png", png_b64).unwrap();
        assert!(!overwritten.created);

        // 拒絕路徑穿越
        assert!(write_image(&root_str, "../escape.png", png_b64).is_err());
        // 拒絕非圖片資料（"hello"）
        assert!(write_image(&root_str, "assets/fake.png", "aGVsbG8=").is_err());
        // 拒絕寫入已存在的資料夾
        std::fs::create_dir_all(dir.join("assets/dir")).unwrap();
        assert!(write_image(&root_str, "assets/dir", png_b64).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn git_info_handles_non_git_directory() {
        let dir = temp_workspace("nogit");
        let info = git_info(&dir.to_string_lossy(), true, None).unwrap();
        assert!(!info.is_git_repo);
        assert!(info.entries.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn run_command_captures_output_exit_code_and_timeout() {
        let dir = temp_workspace("cmd");
        let root_str = dir.to_string_lossy().to_string();

        #[cfg(windows)]
        let ok_cmd = "Write-Output 'gufo-ok'";
        #[cfg(not(windows))]
        let ok_cmd = "echo gufo-ok";
        let ok = run_command(&root_str, ok_cmd, Some(10)).await.unwrap();
        assert_eq!(ok.exit_code, Some(0));
        assert!(!ok.timed_out);
        assert!(ok.stdout.contains("gufo-ok"));

        #[cfg(windows)]
        let fail_cmd = "exit 7";
        #[cfg(not(windows))]
        let fail_cmd = "exit 7";
        let fail = run_command(&root_str, fail_cmd, Some(10)).await.unwrap();
        assert_eq!(fail.exit_code, Some(7));

        #[cfg(windows)]
        let slow_cmd = "Start-Sleep -Seconds 10";
        #[cfg(not(windows))]
        let slow_cmd = "sleep 10";
        let timed = run_command(&root_str, slow_cmd, Some(1)).await.unwrap();
        assert!(timed.timed_out);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn run_command_preserves_utf8_traditional_chinese_output_on_windows() {
        let dir = temp_workspace("cmd_utf8");
        let root_str = dir.to_string_lossy().to_string();

        let res = run_command(&root_str, "Write-Output '測試繁體中文輸出成功'", Some(10))
            .await
            .unwrap();
        assert_eq!(res.exit_code, Some(0));
        assert!(
            res.stdout.contains("測試繁體中文輸出成功"),
            "stdout was: {:?}",
            res.stdout
        );
        assert!(!res.stdout.contains('\u{FFFD}'));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn run_command_timeout_terminates_child_process_tree_promptly() {
        let dir = temp_workspace("cmd_tree_timeout");
        let root_str = dir.to_string_lossy().to_string();

        // 啟動會繼承 stdout 的孫程序，確認逾時後會終止整棵程序樹且快速返回
        let cmd = "powershell -NoProfile -Command \"Start-Sleep -Seconds 30\" | Select-Object -Last 1";
        let res = run_command(&root_str, cmd, Some(1)).await.unwrap();
        assert!(res.timed_out);
        assert!(
            res.elapsed_ms < 8000,
            "expected prompt timeout termination, got {}ms",
            res.elapsed_ms
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
