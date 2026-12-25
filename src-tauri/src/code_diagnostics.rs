//! 多語言編譯、型別與 Lint 診斷偵測與解析引擎。
//!
//! 支援解析：
//! - Rust（`rustc` / `cargo` / `clippy`）
//! - TypeScript（`tsc` 括號格式與冒號格式）
//! - ESLint stylish 格式
//! - 通用 `file:line:col: msg`（Go、Ruff、Mypy、GCC 等）
//!
//! 不需額外 regex 依賴，全部以純字串掃描與路徑正規化實作。

use crate::code_terminal::strip_ansi_codes;
use crate::code_workspace::{canonicalize_workspace_root, run_command};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;

pub const MAX_DIAGNOSTICS: usize = 200;
const MAX_RAW_PREVIEW_BYTES: usize = 16 * 1024;
pub const DEFAULT_DIAG_TIMEOUT_SECS: u64 = 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeDiagnostic {
    pub file: String,
    pub line: usize,
    pub column: Option<usize>,
    pub severity: String,
    pub code: Option<String>,
    pub message: String,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCheckerOption {
    pub id: String,
    pub label: String,
    pub command: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeDiagnosticsReport {
    pub checker: String,
    pub command: String,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub elapsed_ms: u64,
    pub error_count: usize,
    pub warning_count: usize,
    pub diagnostics: Vec<CodeDiagnostic>,
    pub raw_output_preview: String,
}

fn strip_verbatim_prefix(path: &str) -> &str {
    if let Some(rest) = path.strip_prefix("\\\\?\\") {
        rest
    } else if let Some(rest) = path.strip_prefix("//?/") {
        rest
    } else {
        path
    }
}

fn normalize_diag_path(raw: &str, workspace_root: &Path) -> String {
    let trimmed = raw.trim().trim_matches('"');
    let clean_raw = strip_verbatim_prefix(trimmed).replace('\\', "/");
    let root_str = strip_verbatim_prefix(&workspace_root.to_string_lossy()).replace('\\', "/");
    let root_trimmed = root_str.trim_end_matches('/');

    let mut rel = if clean_raw.len() > root_trimmed.len()
        && clean_raw[..root_trimmed.len()].eq_ignore_ascii_case(root_trimmed)
        && clean_raw.as_bytes().get(root_trimmed.len()) == Some(&b'/')
    {
        clean_raw[root_trimmed.len() + 1..].to_string()
    } else {
        clean_raw
    };

    while let Some(stripped) = rel.strip_prefix("./") {
        rel = stripped.to_string();
    }

    // Cargo 在 src-tauri/ 子專案中常回報 `src/...`
    if rel.starts_with("src/")
        && !workspace_root.join(&rel).exists()
        && workspace_root.join("src-tauri").join(&rel).exists()
    {
        rel = format!("src-tauri/{}", rel);
    }

    rel
}

fn looks_like_url_or_timestamp(line: &str) -> bool {
    let lower = line.to_lowercase();
    if lower.contains("http://") || lower.contains("https://") || lower.contains("ftp://") {
        return true;
    }
    false
}

fn is_valid_file_token(token: &str) -> bool {
    let t = token.trim();
    if t.is_empty() || t.len() > 260 {
        return false;
    }
    // 拒絕純數字時間戳或不含副檔名與路徑分隔符的單字
    if t.chars().all(|c| c.is_ascii_digit() || c == ':') {
        return false;
    }
    if t.starts_with('[') || t.starts_with('(') || t.starts_with("http") {
        return false;
    }
    let has_slash = t.contains('/') || t.contains('\\');
    let has_dot = t
        .rsplit(&['/', '\\'][..])
        .next()
        .is_some_and(|name| name.contains('.') && !name.starts_with('.'));
    has_slash || has_dot
}

fn parse_tsc_paren_line(line: &str, root: &Path) -> Option<CodeDiagnostic> {
    // 範例: src/App.tsx(12,5): error TS2322: Type 'number' is not assignable...
    let marker = "): ";
    let idx = line.find(marker)?;
    let prefix = &line[..idx];
    let rest = &line[idx + marker.len()..];
    let open = prefix.rfind('(')?;
    let file_raw = prefix[..open].trim();
    if !is_valid_file_token(file_raw) {
        return None;
    }
    let coords = &prefix[open + 1..];
    let mut parts = coords.split(',');
    let line_no = parts.next()?.trim().parse::<usize>().ok()?;
    let col_no = parts.next().and_then(|s| s.trim().parse::<usize>().ok());

    let (severity, code, message) = parse_ts_message(rest)?;
    Some(CodeDiagnostic {
        file: normalize_diag_path(file_raw, root),
        line: line_no,
        column: col_no,
        severity,
        code,
        message,
        source: "tsc".to_string(),
    })
}

fn parse_tsc_colon_line(line: &str, root: &Path) -> Option<CodeDiagnostic> {
    // 範例: src/App.tsx:12:5 - error TS2322: Type 'number' is not assignable...
    let sep = " - ";
    let idx = line.find(sep)?;
    let loc = &line[..idx];
    let rest = &line[idx + sep.len()..];
    let (file_raw, line_no, col_no) = split_file_line_col(loc)?;
    if !is_valid_file_token(file_raw) {
        return None;
    }
    let (severity, code, message) = parse_ts_message(rest)?;
    Some(CodeDiagnostic {
        file: normalize_diag_path(file_raw, root),
        line: line_no,
        column: col_no,
        severity,
        code,
        message,
        source: "tsc".to_string(),
    })
}

fn parse_ts_message(rest: &str) -> Option<(String, Option<String>, String)> {
    let trimmed = rest.trim();
    let lower = trimmed.to_lowercase();
    let (severity, after_sev) = if lower.starts_with("error ") {
        ("error", trimmed[6..].trim())
    } else if lower.starts_with("warning ") {
        ("warning", trimmed[8..].trim())
    } else {
        return None;
    };
    let colon = after_sev.find(':')?;
    let code_candidate = after_sev[..colon].trim();
    if !code_candidate.starts_with("TS")
        || !code_candidate[2..].chars().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    let msg = after_sev[colon + 1..].trim().to_string();
    if msg.is_empty() {
        return None;
    }
    Some((
        severity.to_string(),
        Some(code_candidate.to_string()),
        msg,
    ))
}

fn parse_rustc_header(line: &str) -> Option<(String, Option<String>, String)> {
    let trimmed = line.trim_start();
    let (severity, rest) = if let Some(r) = trimmed.strip_prefix("error[") {
        ("error", Some(r))
    } else if let Some(r) = trimmed.strip_prefix("warning[") {
        ("warning", Some(r))
    } else if let Some(r) = trimmed.strip_prefix("error: ") {
        return Some(("error".to_string(), None, r.trim().to_string()));
    } else {
        let r = trimmed.strip_prefix("warning: ")?;
        return Some(("warning".to_string(), None, r.trim().to_string()));
    };

    let after_bracket = rest?;
    let close = after_bracket.find("]: ")?;
    let code = after_bracket[..close].trim();
    let msg = after_bracket[close + 3..].trim();
    if code.is_empty() || msg.is_empty() {
        return None;
    }
    Some((severity.to_string(), Some(code.to_string()), msg.to_string()))
}

fn parse_rustc_location(line: &str, root: &Path) -> Option<(String, usize, Option<usize>)> {
    let trimmed = line.trim_start();
    let loc = trimmed.strip_prefix("--> ")?;
    let (file_raw, line_no, col_no) = split_file_line_col(loc)?;
    if !is_valid_file_token(file_raw) {
        return None;
    }
    Some((normalize_diag_path(file_raw, root), line_no, col_no))
}

fn is_eslint_header_line(line: &str) -> bool {
    if line.is_empty() || line.starts_with(' ') || line.starts_with('\t') {
        return false;
    }
    let trimmed = line.trim();
    if trimmed.contains("  ") || looks_like_url_or_timestamp(trimmed) {
        return false;
    }
    if trimmed.ends_with(':') || trimmed.starts_with("✖") {
        return false;
    }
    trimmed
        .rsplit(&['/', '\\'][..])
        .next()
        .is_some_and(|n| {
            matches!(
                Path::new(n).extension().and_then(|e| e.to_str()).map(|s| s.to_lowercase()).as_deref(),
                Some("ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "mts" | "cts" | "vue" | "svelte")
            )
        })
}

struct ParsedEslintIssue {
    line: usize,
    column: Option<usize>,
    severity: String,
    code: Option<String>,
    message: String,
}

fn parse_eslint_issue_line(line: &str) -> Option<ParsedEslintIssue> {
    // 範例: "  12:5  error  'foo' is defined but never used  @typescript-eslint/no-unused-vars"
    if !line.starts_with(' ') && !line.starts_with('\t') {
        return None;
    }
    let trimmed = line.trim();
    let mut parts = trimmed.splitn(2, char::is_whitespace);
    let coords = parts.next()?;
    let rest = parts.next()?.trim();
    let (line_no, col_no) = parse_line_col_pair(coords)?;

    let mut sev_split = rest.splitn(2, char::is_whitespace);
    let sev_raw = sev_split.next()?.to_lowercase();
    let severity = match sev_raw.as_str() {
        "error" => "error",
        "warning" | "warn" => "warning",
        _ => return None,
    };
    let msg_and_rule = sev_split.next()?.trim();
    if msg_and_rule.is_empty() {
        return None;
    }

    // ESLint 以兩個以上空白分隔訊息與規則名稱
    let (message, code) = if let Some(pos) = msg_and_rule.rfind("  ") {
        let m = msg_and_rule[..pos].trim().to_string();
        let r = msg_and_rule[pos..].trim();
        let rule = if !r.is_empty() && !r.contains(' ') {
            Some(r.to_string())
        } else {
            None
        };
        (m, rule)
    } else {
        (msg_and_rule.to_string(), None)
    };

    Some(ParsedEslintIssue {
        line: line_no,
        column: col_no,
        severity: severity.to_string(),
        code,
        message,
    })
}

fn parse_line_col_pair(s: &str) -> Option<(usize, Option<usize>)> {
    let mut iter = s.split(':');
    let line_no = iter.next()?.parse::<usize>().ok()?;
    let col_no = match iter.next() {
        Some(c) => Some(c.parse::<usize>().ok()?),
        None => None,
    };
    if iter.next().is_some() || line_no == 0 {
        return None;
    }
    Some((line_no, col_no))
}

fn split_file_line_col(loc: &str) -> Option<(&str, usize, Option<usize>)> {
    let trimmed = loc.trim();
    let mut parts = trimmed.rsplitn(3, ':');
    let last = parts.next()?.trim();
    let mid = parts.next()?.trim();
    let last_num = last.parse::<usize>().ok()?;
    if let Ok(mid_num) = mid.parse::<usize>() {
        let file = parts.next()?.trim();
        if mid_num == 0 || file.is_empty() {
            return None;
        }
        Some((file, mid_num, Some(last_num)))
    } else {
        // 僅有 file:line，此時 rest 應還原為 file
        let file_end = trimmed.rfind(':')?;
        let file = trimmed[..file_end].trim();
        if last_num == 0 || file.is_empty() {
            return None;
        }
        Some((file, last_num, None))
    }
}

fn parse_generic_colon_diag(line: &str, root: &Path) -> Option<CodeDiagnostic> {
    // 支援 Go、Ruff、Mypy、GCC: file:line:col: message 或 file:line: message
    if looks_like_url_or_timestamp(line) {
        return None;
    }
    let trimmed = line.trim();
    // 尋找 ": " 作為訊息起點，並跳過 Windows 磁碟代號（如 D:\）
    let mut search_from = 0;
    let bytes = trimmed.as_bytes();
    while let Some(rel_idx) = trimmed[search_from..].find(": ") {
        let split_pos = search_from + rel_idx;
        if split_pos > 1 && bytes.get(split_pos - 1).is_some_and(u8::is_ascii_digit) {
            let loc = &trimmed[..split_pos];
            let msg_raw = trimmed[split_pos + 2..].trim();
            if let Some((file_raw, line_no, col_no)) = split_file_line_col(loc)
                && is_valid_file_token(file_raw)
                && !msg_raw.is_empty()
            {
                let (severity, code, message, source) = classify_generic_message(msg_raw);
                return Some(CodeDiagnostic {
                    file: normalize_diag_path(file_raw, root),
                    line: line_no,
                    column: col_no,
                    severity,
                    code,
                    message,
                    source,
                });
            }
        }
        search_from = split_pos + 2;
    }
    None
}

fn classify_generic_message(msg: &str) -> (String, Option<String>, String, String) {
    let lower = msg.to_lowercase();
    let (severity, rest) = if lower.starts_with("error:") {
        ("error", msg[6..].trim())
    } else if lower.starts_with("warning:") {
        ("warning", msg[8..].trim())
    } else if lower.starts_with("warn:") {
        ("warning", msg[5..].trim())
    } else if lower.starts_with("note:") || lower.starts_with("info:") {
        ("info", msg[5..].trim())
    } else {
        ("error", msg)
    };

    // 偵測 Ruff 代碼（如 F401 unused import）或 Mypy 結尾標籤（如 [assignment]）
    if let Some((first, tail)) = rest.split_once(' ')
        && first.len() >= 2
        && first.len() <= 8
        && first.as_bytes()[0].is_ascii_uppercase()
        && first[1..].chars().all(|c| c.is_ascii_digit())
    {
        return (
            severity.to_string(),
            Some(first.to_string()),
            tail.trim().to_string(),
            "ruff".to_string(),
        );
    }

    if rest.ends_with(']')
        && let Some(open) = rest.rfind(" [")
    {
        let code_cand = &rest[open + 2..rest.len() - 1];
        if !code_cand.is_empty()
            && code_cand
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return (
                severity.to_string(),
                Some(code_cand.to_string()),
                rest[..open].trim().to_string(),
                "generic".to_string(),
            );
        }
    }

    (
        severity.to_string(),
        None,
        rest.to_string(),
        "generic".to_string(),
    )
}

/// 解析多語言編譯／型別／Lint 工具輸出，回傳去重且數量受限的診斷清單。
pub fn parse_diagnostics(output: &str, workspace_root: &Path) -> Vec<CodeDiagnostic> {
    let cleaned = strip_ansi_codes(output);
    let mut results = Vec::new();
    let mut seen: HashSet<(String, usize, Option<usize>, String, String)> = HashSet::new();

    let mut pending_rust: Option<(String, Option<String>, String)> = None;
    let mut current_eslint_file: Option<String> = None;

    let mut push_unique = |diag: CodeDiagnostic| {
        if results.len() >= MAX_DIAGNOSTICS {
            return;
        }
        let key = (
            diag.file.clone(),
            diag.line,
            diag.column,
            diag.severity.clone(),
            diag.message.clone(),
        );
        if seen.insert(key) {
            results.push(diag);
        }
    };

    for line in cleaned.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        // 1. Rust 錯誤/警告標頭 + 下一行 `--> file:line:col`
        if let Some(hdr) = parse_rustc_header(line) {
            // 排除 Cargo 總結行（如 `error: could not compile ...` 或 `warning: ... generated 2 warnings`）
            if !hdr.2.starts_with("could not compile")
                && !hdr.2.starts_with("aborting due to")
                && !hdr.2.contains("generated ")
            {
                pending_rust = Some(hdr);
                continue;
            }
        }
        if let Some((file, line_no, col_no)) = parse_rustc_location(line, workspace_root) {
            if let Some((severity, code, message)) = pending_rust.take() {
                push_unique(CodeDiagnostic {
                    file,
                    line: line_no,
                    column: col_no,
                    severity,
                    code,
                    message,
                    source: "cargo".to_string(),
                });
            }
            continue;
        }

        // 2. TypeScript 雙格式
        if let Some(d) = parse_tsc_paren_line(trimmed, workspace_root) {
            pending_rust = None;
            push_unique(d);
            continue;
        }
        if let Some(d) = parse_tsc_colon_line(trimmed, workspace_root) {
            pending_rust = None;
            push_unique(d);
            continue;
        }

        // 3. ESLint stylish 格式
        if is_eslint_header_line(line) {
            current_eslint_file = Some(normalize_diag_path(trimmed, workspace_root));
            continue;
        }
        if let Some(ref file) = current_eslint_file
            && let Some(issue) = parse_eslint_issue_line(line)
        {
            push_unique(CodeDiagnostic {
                file: file.clone(),
                line: issue.line,
                column: issue.column,
                severity: issue.severity,
                code: issue.code,
                message: issue.message,
                source: "eslint".to_string(),
            });
            continue;
        }
        if !line.starts_with(' ') && !line.starts_with('\t') {
            current_eslint_file = None;
        }

        // 4. 通用 Go / Ruff / Mypy / GCC
        if let Some(d) = parse_generic_colon_diag(trimmed, workspace_root) {
            push_unique(d);
        }
    }

    results
}

/// 偵測工作區內可用的編譯、型別與 Lint 檢查器。
pub fn detect_checkers(workspace_root: &str) -> Result<Vec<CodeCheckerOption>, String> {
    let root = canonicalize_workspace_root(workspace_root)?;
    let mut options = Vec::new();

    #[cfg(windows)]
    let (npx_bin, npm_bin) = ("npx.cmd", "npm.cmd");
    #[cfg(not(windows))]
    let (npx_bin, npm_bin) = ("npx", "npm");

    if root.join("tsconfig.json").is_file() {
        options.push(CodeCheckerOption {
            id: "tsc".to_string(),
            label: "TypeScript (tsc)".to_string(),
            command: format!("{} tsc --noEmit", npx_bin),
        });
    }

    let pkg_json = root.join("package.json");
    if pkg_json.is_file()
        && let Ok(text) = std::fs::read_to_string(&pkg_json)
        && let Ok(val) = serde_json::from_str::<serde_json::Value>(&text)
        && val
            .get("scripts")
            .and_then(|s| s.get("lint"))
            .is_some()
    {
        options.push(CodeCheckerOption {
            id: "eslint".to_string(),
            label: "ESLint (lint)".to_string(),
            command: format!("{} run lint", npm_bin),
        });
    }

    if root.join("Cargo.toml").is_file() {
        options.push(CodeCheckerOption {
            id: "cargo".to_string(),
            label: "Cargo Check".to_string(),
            command: "cargo check --all-targets".to_string(),
        });
        options.push(CodeCheckerOption {
            id: "clippy".to_string(),
            label: "Cargo Clippy".to_string(),
            command: "cargo clippy --all-targets -- -D warnings".to_string(),
        });
    } else if root.join("src-tauri").join("Cargo.toml").is_file() {
        options.push(CodeCheckerOption {
            id: "cargo".to_string(),
            label: "Cargo Check (src-tauri)".to_string(),
            command: "cargo check --manifest-path src-tauri/Cargo.toml --all-targets".to_string(),
        });
        options.push(CodeCheckerOption {
            id: "clippy".to_string(),
            label: "Cargo Clippy (src-tauri)".to_string(),
            command:
                "cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings"
                    .to_string(),
        });
    }

    if root.join("pyproject.toml").is_file() || root.join("ruff.toml").is_file() {
        options.push(CodeCheckerOption {
            id: "ruff".to_string(),
            label: "Ruff Check".to_string(),
            command: "ruff check .".to_string(),
        });
    }

    if root.join("go.mod").is_file() {
        options.push(CodeCheckerOption {
            id: "go".to_string(),
            label: "Go Vet".to_string(),
            command: "go vet ./...".to_string(),
        });
    }

    Ok(options)
}

fn truncate_utf8(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…（已截斷）", &input[..end])
}

/// 執行指定或自動偵測的診斷檢查器並解析輸出。
pub async fn run_diagnostics(
    workspace_root: &str,
    checker: Option<&str>,
    command: Option<&str>,
    timeout_secs: Option<u64>,
) -> Result<CodeDiagnosticsReport, String> {
    let root = canonicalize_workspace_root(workspace_root)?;
    let detected = detect_checkers(workspace_root)?;

    let (checker_id, resolved_cmd) = match command.map(str::trim).filter(|s| !s.is_empty()) {
        Some(custom) => (
            checker
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("custom")
                .to_string(),
            custom.to_string(),
        ),
        None => {
            if let Some(req_id) = checker.map(str::trim).filter(|s| !s.is_empty()) {
                let matched = detected
                    .iter()
                    .find(|o| o.id.eq_ignore_ascii_case(req_id))
                    .ok_or_else(|| format!("工作區未偵測到檢查器：{}", req_id))?;
                (matched.id.clone(), matched.command.clone())
            } else {
                let first = detected.first().ok_or_else(|| {
                    "工作區未自動偵測到可用的編譯或 Lint 檢查器，請手動指定 command".to_string()
                })?;
                (first.id.clone(), first.command.clone())
            }
        }
    };

    let timeout = timeout_secs.unwrap_or(DEFAULT_DIAG_TIMEOUT_SECS);
    let result = run_command(workspace_root, &resolved_cmd, Some(timeout)).await?;
    let combined = format!("{}\n{}", result.stdout, result.stderr);
    let diagnostics = parse_diagnostics(&combined, &root);

    let error_count = diagnostics.iter().filter(|d| d.severity == "error").count();
    let warning_count = diagnostics
        .iter()
        .filter(|d| d.severity == "warning")
        .count();

    let preview_src = if !result.stderr.trim().is_empty() && !result.stdout.trim().is_empty() {
        format!("{}\n{}", result.stdout.trim(), result.stderr.trim())
    } else if !result.stderr.trim().is_empty() {
        result.stderr.trim().to_string()
    } else {
        result.stdout.trim().to_string()
    };

    Ok(CodeDiagnosticsReport {
        checker: checker_id,
        command: resolved_cmd,
        exit_code: result.exit_code,
        timed_out: result.timed_out,
        elapsed_ms: result.elapsed_ms,
        error_count,
        warning_count,
        diagnostics,
        raw_output_preview: truncate_utf8(&strip_ansi_codes(&preview_src), MAX_RAW_PREVIEW_BYTES),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gufo_manager::now_unix_millis;
    use std::path::PathBuf;

    fn temp_workspace(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gufo_code_diag_{}_{}_{}",
            name,
            std::process::id(),
            now_unix_millis()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parses_tsc_both_formats() {
        let dir = temp_workspace("tsc");
        let output = "\
src/App.tsx(12,5): error TS2322: Type 'number' is not assignable to type 'string'.
src/utils/helper.ts:44:9 - error TS2304: Cannot find name 'foo'.
";
        let diags = parse_diagnostics(output, &dir);
        assert_eq!(diags.len(), 2);
        assert_eq!(diags[0].file, "src/App.tsx");
        assert_eq!(diags[0].line, 12);
        assert_eq!(diags[0].column, Some(5));
        assert_eq!(diags[0].code.as_deref(), Some("TS2322"));
        assert_eq!(diags[0].source, "tsc");
        assert_eq!(diags[1].file, "src/utils/helper.ts");
        assert_eq!(diags[1].line, 44);
        assert_eq!(diags[1].column, Some(9));
        assert_eq!(diags[1].code.as_deref(), Some("TS2304"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_rustc_and_prefixes_src_tauri() {
        let dir = temp_workspace("rust");
        std::fs::create_dir_all(dir.join("src-tauri/src")).unwrap();
        std::fs::write(dir.join("src-tauri/src/main.rs"), "fn main() {}").unwrap();

        let output = "\
error[E0308]: mismatched types
  --> src\\main.rs:10:15
   |
10 |     let x: i32 = \"hi\";
warning: unused variable: `y`
  --> src/main.rs:12:9
error: could not compile `app` (bin \"app\") due to 1 previous error
";
        let diags = parse_diagnostics(output, &dir);
        assert_eq!(diags.len(), 2);
        assert_eq!(diags[0].file, "src-tauri/src/main.rs");
        assert_eq!(diags[0].line, 10);
        assert_eq!(diags[0].column, Some(15));
        assert_eq!(diags[0].severity, "error");
        assert_eq!(diags[0].code.as_deref(), Some("E0308"));
        assert_eq!(diags[1].severity, "warning");
        assert_eq!(diags[1].file, "src-tauri/src/main.rs");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_eslint_stylish_with_absolute_windows_path() {
        let dir = temp_workspace("eslint");
        let fake_root = Path::new(r"D:\Code\demo");
        let output = "\
D:\\Code\\demo\\src\\App.tsx
  15:7  error    'unused' is assigned a value but never used  @typescript-eslint/no-unused-vars
  22:3  warning  Unexpected console statement                 no-console
";
        let diags = parse_diagnostics(output, fake_root);
        assert_eq!(diags.len(), 2);
        assert_eq!(diags[0].file, "src/App.tsx");
        assert_eq!(diags[0].line, 15);
        assert_eq!(diags[0].column, Some(7));
        assert_eq!(diags[0].severity, "error");
        assert_eq!(
            diags[0].code.as_deref(),
            Some("@typescript-eslint/no-unused-vars")
        );
        assert_eq!(diags[1].severity, "warning");
        assert_eq!(diags[1].code.as_deref(), Some("no-console"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_python_go_and_strips_ansi_and_ignores_urls() {
        let dir = temp_workspace("generic");
        let output = "\
\x1b[31mapp/main.py:8:1: F401 'os' imported but unused\x1b[0m
./pkg/server.go:19:4: undefined: handleReq
see https://example.com:8080/docs for help
12:34:56 info: server started
";
        let diags = parse_diagnostics(output, &dir);
        assert_eq!(diags.len(), 2);
        assert_eq!(diags[0].file, "app/main.py");
        assert_eq!(diags[0].code.as_deref(), Some("F401"));
        assert_eq!(diags[0].source, "ruff");
        assert_eq!(diags[1].file, "pkg/server.go");
        assert_eq!(diags[1].line, 19);
        assert_eq!(diags[1].column, Some(4));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_project_checkers() {
        let dir = temp_workspace("detect");
        std::fs::write(dir.join("tsconfig.json"), "{}").unwrap();
        std::fs::write(
            dir.join("package.json"),
            r#"{"scripts":{"lint":"eslint src"}}"#,
        )
        .unwrap();
        std::fs::create_dir_all(dir.join("src-tauri")).unwrap();
        std::fs::write(dir.join("src-tauri/Cargo.toml"), "[package]\nname=\"t\"").unwrap();
        std::fs::write(dir.join("pyproject.toml"), "[project]\nname=\"p\"").unwrap();
        std::fs::write(dir.join("go.mod"), "module example.com/demo").unwrap();

        let checkers = detect_checkers(&dir.to_string_lossy()).unwrap();
        let ids: Vec<&str> = checkers.iter().map(|c| c.id.as_str()).collect();
        assert!(ids.contains(&"tsc"));
        assert!(ids.contains(&"eslint"));
        assert!(ids.contains(&"cargo"));
        assert!(ids.contains(&"clippy"));
        assert!(ids.contains(&"ruff"));
        assert!(ids.contains(&"go"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
