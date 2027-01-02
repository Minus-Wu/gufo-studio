//! 外部代理（Antigravity）對話紀錄匯入、檢視與 repo 交接接續模組。
//!
//! 安全與資料邊界：
//! - 來源目錄（預設 `%USERPROFILE%\.gemini\antigravity`）一律**只讀**，絕不寫入。
//! - 讀取 `conversation_summaries.db` 與 `conversations/<uuid>.db` 時先將主檔與存在的 `-wal`/`-shm`
//!   複製到系統暫存目錄，開啟複本查詢完成後由 RAII guard 立即刪除，避免與執行中的 Antigravity 衝突。
//! - `source_id` 嚴格驗證 UUID 格式，防止路徑穿越。
//! - 重新匯入時保留既有的內部 `id`、`repo_id`、`linked_at`、`continued_session_id` 與既有手動分類 `folder_id`。

use crate::chat_store::{
    ChatStore, StoredChatMessage, compact_preview, format_unix_ms_utc, next_id,
    save_messages_in_shard,
};
use crate::gufo_manager::now_unix_millis;
use crate::project_repos::{ProjectRepo, RepoStorageMode};
use crate::project_shards::shard_key;
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub(crate) const SOURCE_ANTIGRAVITY: &str = "antigravity";
pub(crate) const SOURCE_OPENCODE: &str = "opencode";
pub(crate) const SOURCE_CLAUDE_CODE: &str = "claude_code";
pub(crate) const SOURCE_COPILOT_VSCODE: &str = "copilot_vscode";
pub(crate) const SOURCE_COPILOT_CLI: &str = "copilot_cli";

pub(crate) const MAX_TOOL_ARG_VALUE_CHARS: usize = 200;
pub(crate) const MAX_TOOL_SUMMARY_CHARS: usize = 500;
pub(crate) const MAX_TOOL_INPUT_CHARS: usize = 2_000;
pub(crate) const MAX_TOOL_OUTPUT_CHARS: usize = 1_500;
pub(crate) const MAX_REASONING_CHARS: usize = 20_000;
pub(crate) const MAX_TITLE_FALLBACK_CHARS: usize = 60;
const MAX_AGENT_IMAGE_BYTES: usize = 15 * 1024 * 1024;
const MIN_HANDOFF_BUDGET_CHARS: usize = 4_000;
const DEFAULT_HANDOFF_BUDGET_CHARS: usize = 16_000;
const MAX_HANDOFF_USER_ITEMS: usize = 30;
const MAX_HANDOFF_USER_CHARS: usize = 300;
const MAX_HANDOFF_ASSISTANT_CHARS: usize = 2_000;
const HANDOFF_SUMMARY_RATIO_NUM: usize = 4;
const HANDOFF_SUMMARY_RATIO_DEN: usize = 10;

pub fn normalize_agent_source(raw: Option<&str>) -> Result<&'static str, String> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None | Some(SOURCE_ANTIGRAVITY) => Ok(SOURCE_ANTIGRAVITY),
        Some(SOURCE_OPENCODE) => Ok(SOURCE_OPENCODE),
        Some(SOURCE_CLAUDE_CODE) => Ok(SOURCE_CLAUDE_CODE),
        Some(SOURCE_COPILOT_VSCODE) => Ok(SOURCE_COPILOT_VSCODE),
        Some(SOURCE_COPILOT_CLI) => Ok(SOURCE_COPILOT_CLI),
        Some(other) => Err(format!("不支援的對話來源：{}", other)),
    }
}

pub fn agent_source_label(source: &str) -> &'static str {
    match source {
        SOURCE_OPENCODE => "OpenCode",
        SOURCE_CLAUDE_CODE => "Claude Code",
        SOURCE_COPILOT_VSCODE => "GitHub Copilot (VS Code)",
        SOURCE_COPILOT_CLI => "GitHub Copilot CLI",
        _ => "Antigravity",
    }
}

pub(crate) fn is_safe_source_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentImageRef {
    pub id: String,
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolCall {
    pub name: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<AgentImageRef>,
    #[serde(default)]
    pub is_error: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMessage {
    pub id: String,
    /// `"user"` | `"assistant"` | `"checkpoint"`
    pub role: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(default)]
    pub tool_calls: Vec<AgentToolCall>,
    #[serde(default)]
    pub attachments: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<AgentImageRef>,
    pub timestamp: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub is_error: bool,
}

pub(crate) fn agent_media_folder_name(source: &str, source_id: &str) -> String {
    format!("{}__{}", source, source_id)
}

fn allowed_image_ext(mime_type: &str) -> Option<(&'static str, &'static str)> {
    match mime_type.trim().to_ascii_lowercase().as_str() {
        "image/png" => Some(("png", "image/png")),
        "image/jpeg" | "image/jpg" => Some(("jpg", "image/jpeg")),
        "image/webp" => Some(("webp", "image/webp")),
        "image/gif" => Some(("gif", "image/gif")),
        _ => None,
    }
}

pub(crate) fn validate_agent_media_id(media_id: &str) -> Result<(&str, &str), String> {
    let trimmed = media_id.trim();
    if trimmed.is_empty() || trimmed.contains('\\') || trimmed.contains("..") {
        return Err("無效的媒體識別碼".to_string());
    }
    let mut parts = trimmed.split('/');
    let Some(folder) = parts.next() else {
        return Err("無效的媒體識別碼".to_string());
    };
    let Some(filename) = parts.next() else {
        return Err("無效的媒體識別碼".to_string());
    };
    if parts.next().is_some() {
        return Err("無效的媒體識別碼".to_string());
    }
    if folder.is_empty()
        || folder.len() > 160
        || !folder
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("無效的媒體目錄識別碼".to_string());
    }
    if filename.is_empty()
        || filename.len() > 80
        || !filename
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b'_')
    {
        return Err("無效的媒體檔名".to_string());
    }
    let ext_ok = [".png", ".jpg", ".jpeg", ".webp", ".gif"]
        .iter()
        .any(|ext| filename.to_ascii_lowercase().ends_with(ext));
    if !ext_ok {
        return Err("不支援的圖片格式".to_string());
    }
    Ok((folder, filename))
}

pub(crate) fn save_agent_image_base64(
    media_root: &Path,
    source: &str,
    source_id: &str,
    mime_type: &str,
    b64: &str,
    label: Option<String>,
) -> Option<AgentImageRef> {
    use sha2::{Digest, Sha256};

    if !is_safe_source_id(source_id) {
        return None;
    }
    let (ext, canonical_mime) = allowed_image_ext(mime_type)?;
    let bytes = crate::commands::decode_base64(b64).ok()?;
    if bytes.is_empty() || bytes.len() > MAX_AGENT_IMAGE_BYTES {
        return None;
    }
    let digest = Sha256::digest(&bytes);
    let mut hex = String::with_capacity(16);
    for b in &digest[..8] {
        hex.push_str(&format!("{:02x}", b));
    }
    let folder = agent_media_folder_name(source, source_id);
    let filename = format!("{}.{}", hex, ext);
    let dir = media_root.join(&folder);
    let file_path = dir.join(&filename);
    if !file_path.is_file() {
        std::fs::create_dir_all(&dir).ok()?;
        let tmp_path = dir.join(format!(".{}.tmp-{}", filename, std::process::id()));
        if std::fs::write(&tmp_path, &bytes).is_err() {
            let _ = std::fs::remove_file(&tmp_path);
            return None;
        }
        if std::fs::rename(&tmp_path, &file_path).is_err() {
            let _ = std::fs::remove_file(&tmp_path);
            if !file_path.is_file() {
                return None;
            }
        }
    }
    Some(AgentImageRef {
        id: format!("{}/{}", folder, filename),
        mime_type: canonical_mime.to_string(),
        label: label.filter(|s| !s.trim().is_empty()),
    })
}

fn remove_xml_block(mut text: String, tag: &str) -> String {
    let open = format!("<{}>", tag);
    let close = format!("</{}>", tag);
    while let Some(start) = text.find(&open) {
        let after_open = start + open.len();
        if let Some(rel_end) = text[after_open..].find(&close) {
            let end = after_open + rel_end + close.len();
            text.replace_range(start..end, "\n");
        } else {
            break;
        }
    }
    text
}

/// 移除 `<system-reminder>` 與 `<local-command-caveat>` 區塊，避免污染標題與摘要。
pub(crate) fn strip_system_reminders(raw: &str) -> String {
    let cleaned = remove_xml_block(raw.to_string(), "system-reminder");
    let cleaned = remove_xml_block(cleaned, "local-command-caveat");
    cleaned.trim().to_string()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTranscript {
    pub messages: Vec<AgentMessage>,
    pub handoff_summary: String,
    pub started_at: u64,
    pub last_activity_at: u64,
    pub step_count: usize,
    pub skipped_lines: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFolder {
    pub id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub sort_order: i64,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConversationSummary {
    pub id: String,
    pub source: String,
    pub source_id: String,
    pub title: String,
    pub preview: String,
    pub workspace_paths: Vec<String>,
    pub parent_source_id: String,
    pub message_count: usize,
    pub started_at: u64,
    pub last_activity_at: u64,
    pub imported_at: u64,
    pub repo_id: Option<String>,
    pub repo_name: Option<String>,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub continued_session_id: Option<String>,
    pub has_handoff_summary: bool,
    pub folder_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConversationDetail {
    #[serde(flatten)]
    pub summary: AgentConversationSummary,
    pub messages: Vec<AgentMessage>,
    pub handoff_summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentImportCandidate {
    pub source_id: String,
    pub title: String,
    pub workspace_paths: Vec<String>,
    pub last_activity_at: u64,
    pub size: u64,
    pub is_subagent: bool,
    pub already_imported: bool,
    pub needs_update: bool,
    /// `"transcript"` | `"db"` | `"fts"`
    pub source_kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentImportScan {
    pub source: String,
    pub source_dir: String,
    pub candidates: Vec<AgentImportCandidate>,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentImportResult {
    pub imported: usize,
    pub updated: usize,
    pub unchanged: usize,
    pub failed: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLinkTarget {
    pub repo: ProjectRepo,
    pub project_name: Option<String>,
    /// `"exact"` | `"contains"` | `"name"` | `None`
    pub match_kind: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentContinueResult {
    pub session_id: String,
    pub project_id: Option<String>,
    pub repo_id: String,
}

#[derive(Debug, Clone, Default)]
struct SummaryRow {
    title: String,
    preview: String,
    workspace_paths: Vec<String>,
    parent_conversation_id: String,
    nesting_depth: i64,
    last_modified_ms: u64,
    step_count: usize,
    fts_size: u64,
}

/// 確保讀取外部 SQLite 複本的暫存目錄無論成功或錯誤都會被移除。
pub(crate) struct TempDirGuard(PathBuf);

impl TempDirGuard {
    pub(crate) fn new(prefix: &str) -> Result<Self, String> {
        let dir = std::env::temp_dir().join(format!(
            "{}-{}-{}",
            prefix,
            std::process::id(),
            now_unix_millis()
        ));
        std::fs::create_dir_all(&dir).map_err(|e| format!("建立暫存目錄失敗：{}", e))?;
        Ok(Self(dir))
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(crate) fn copy_sqlite_to_temp(
    src_db: &Path,
    dst_dir: &Path,
    file_name: &str,
) -> Result<PathBuf, String> {
    let dst_db = dst_dir.join(file_name);
    std::fs::copy(src_db, &dst_db).map_err(|e| format!("複製資料庫失敗：{}", e))?;
    let src_str = src_db.to_string_lossy();
    for suffix in ["-wal", "-shm"] {
        let src_side = PathBuf::from(format!("{}{}", src_str, suffix));
        if src_side.is_file() {
            let dst_side = dst_dir.join(format!("{}{}", file_name, suffix));
            let _ = std::fs::copy(&src_side, &dst_side);
        }
    }
    Ok(dst_db)
}

// ── 輕量 Protobuf Wire Decoder（用於解析 conversations/*.db 的 steps 表） ──

struct ProtoField<'a> {
    field_num: u32,
    wire_type: u8,
    varint: u64,
    bytes: &'a [u8],
}

fn read_varint(data: &[u8], pos: &mut usize) -> Option<u64> {
    let mut val = 0u64;
    let mut shift = 0u32;
    loop {
        if *pos >= data.len() || shift >= 64 {
            return None;
        }
        let b = data[*pos];
        *pos += 1;
        val |= u64::from(b & 0x7f) << shift;
        if (b & 0x80) == 0 {
            return Some(val);
        }
        shift += 7;
    }
}

fn decode_proto_fields(data: &[u8]) -> Option<Vec<ProtoField<'_>>> {
    let mut fields = Vec::new();
    let mut pos = 0usize;
    while pos < data.len() {
        let tag = read_varint(data, &mut pos)?;
        let field_num = u32::try_from(tag >> 3).ok()?;
        let wire_type = (tag & 0x07) as u8;
        if field_num == 0 {
            return None;
        }
        match wire_type {
            0 => {
                let varint = read_varint(data, &mut pos)?;
                fields.push(ProtoField {
                    field_num,
                    wire_type,
                    varint,
                    bytes: &[],
                });
            }
            1 => {
                let end = pos.checked_add(8)?;
                if end > data.len() {
                    return None;
                }
                fields.push(ProtoField {
                    field_num,
                    wire_type,
                    varint: 0,
                    bytes: &data[pos..end],
                });
                pos = end;
            }
            2 => {
                let len = usize::try_from(read_varint(data, &mut pos)?).ok()?;
                let end = pos.checked_add(len)?;
                if end > data.len() {
                    return None;
                }
                fields.push(ProtoField {
                    field_num,
                    wire_type,
                    varint: 0,
                    bytes: &data[pos..end],
                });
                pos = end;
            }
            5 => {
                let end = pos.checked_add(4)?;
                if end > data.len() {
                    return None;
                }
                fields.push(ProtoField {
                    field_num,
                    wire_type,
                    varint: 0,
                    bytes: &data[pos..end],
                });
                pos = end;
            }
            _ => return None,
        }
    }
    Some(fields)
}

fn proto_first_bytes<'a>(fields: &[ProtoField<'a>], num: u32) -> Option<&'a [u8]> {
    fields
        .iter()
        .find(|f| f.field_num == num && f.wire_type == 2)
        .map(|f| f.bytes)
}

fn proto_first_str<'a>(fields: &[ProtoField<'a>], num: u32) -> Option<&'a str> {
    let bytes = proto_first_bytes(fields, num)?;
    let s = std::str::from_utf8(bytes).ok()?;
    if s.is_empty() { None } else { Some(s) }
}

fn proto_first_varint(fields: &[ProtoField<'_>], num: u32) -> Option<u64> {
    fields
        .iter()
        .find(|f| f.field_num == num && f.wire_type == 0)
        .map(|f| f.varint)
}

fn proto_all_bytes<'a>(fields: &[ProtoField<'a>], num: u32) -> Vec<&'a [u8]> {
    fields
        .iter()
        .filter(|f| f.field_num == num && f.wire_type == 2)
        .map(|f| f.bytes)
        .collect()
}

fn proto_timestamp_ms(meta_fields: &[ProtoField<'_>]) -> u64 {
    let Some(ts_bytes) = proto_first_bytes(meta_fields, 1) else {
        return 0;
    };
    let Some(ts_fields) = decode_proto_fields(ts_bytes) else {
        return 0;
    };
    let secs = proto_first_varint(&ts_fields, 1).unwrap_or(0);
    let nanos = proto_first_varint(&ts_fields, 2).unwrap_or(0);
    secs.saturating_mul(1_000).saturating_add(nanos / 1_000_000)
}

fn strip_summary_tag(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(inner) = trimmed.strip_prefix("<summary>") {
        return inner
            .strip_suffix("</summary>")
            .unwrap_or(inner)
            .trim()
            .to_string();
    }
    trimmed.to_string()
}

fn parse_error_detail_text(error_details: Option<&[u8]>) -> Option<String> {
    let bytes = error_details?;
    let fields = decode_proto_fields(bytes)?;
    proto_first_str(&fields, 2)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn summarize_tool_args_json(name: &str, args_json: &str) -> String {
    let trimmed = args_json.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(trimmed) {
        return summarize_tool_args(name, &map);
    }
    let flat = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars_with_ellipsis(&flat, MAX_TOOL_SUMMARY_CHARS)
}

fn flush_db_assistant_turn(
    messages: &mut Vec<AgentMessage>,
    current: &mut Option<AgentMessage>,
    pending_by_call_id: &mut HashMap<String, usize>,
) {
    if let Some(msg) = current.take() {
        let has_visible = !msg.content.trim().is_empty()
            || msg.reasoning.as_deref().is_some_and(|r| !r.trim().is_empty())
            || !msg.tool_calls.is_empty()
            || msg.is_error;
        if has_visible {
            messages.push(msg);
        }
    }
    pending_by_call_id.clear();
}

/// 從 `conversations/<uuid>.db` 的 `steps` 表解析對話紀錄。
fn parse_conv_db_conn(conn: &Connection, source_id: &str) -> Result<ParsedTranscript, String> {
    let mut stmt = conn
        .prepare(
            "SELECT idx, step_type, status, step_payload, error_details
             FROM steps
             ORDER BY idx ASC",
        )
        .map_err(|e| format!("查詢對話步驟表失敗：{}", e))?;

    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, Option<Vec<u8>>>(3)?,
                r.get::<_, Option<Vec<u8>>>(4)?,
            ))
        })
        .map_err(|e| format!("讀取對話步驟失敗：{}", e))?;

    let mut messages: Vec<AgentMessage> = Vec::new();
    let mut current_assistant: Option<AgentMessage> = None;
    let mut pending_by_call_id: HashMap<String, usize> = HashMap::new();
    let mut handoff_summary = String::new();
    let mut started_at: u64 = 0;
    let mut last_activity_at: u64 = 0;
    let mut step_count: usize = 0;
    let mut skipped_lines: usize = 0;

    for row in rows {
        let Ok((idx, step_type, status, payload_opt, error_details_opt)) = row else {
            skipped_lines += 1;
            continue;
        };
        step_count += 1;
        let Some(payload) = payload_opt.as_deref() else {
            continue;
        };
        let Some(top) = decode_proto_fields(payload) else {
            skipped_lines += 1;
            continue;
        };
        let meta_fields = proto_first_bytes(&top, 5).and_then(decode_proto_fields);
        let ts = meta_fields.as_deref().map(proto_timestamp_ms).unwrap_or(0);
        if ts > 0 {
            if started_at == 0 {
                started_at = ts;
            }
            last_activity_at = ts;
        }
        let err_detail_text = parse_error_detail_text(error_details_opt.as_deref());

        match step_type {
            // USER_INPUT
            14 => {
                flush_db_assistant_turn(
                    &mut messages,
                    &mut current_assistant,
                    &mut pending_by_call_id,
                );
                let content = proto_first_bytes(&top, 19)
                    .and_then(decode_proto_fields)
                    .and_then(|f19| {
                        proto_first_str(&f19, 2).or_else(|| {
                            proto_first_bytes(&f19, 3)
                                .and_then(decode_proto_fields)
                                .and_then(|f3| proto_first_str(&f3, 1))
                        })
                    })
                    .map(extract_user_request)
                    .unwrap_or_default();
                if !content.is_empty() {
                    messages.push(AgentMessage {
                        id: format!("{}-{}", source_id, idx),
                        role: "user".to_string(),
                        content,
                        reasoning: None,
                        tool_calls: Vec::new(),
                        attachments: Vec::new(),
                        images: Vec::new(),
                        timestamp: ts,
                        model: None,
                        is_error: false,
                    });
                }
            }
            // PLANNER_RESPONSE
            15 => {
                let turn = current_assistant.get_or_insert_with(|| AgentMessage {
                    id: format!("{}-{}", source_id, idx),
                    role: "assistant".to_string(),
                    content: String::new(),
                    reasoning: None,
                    tool_calls: Vec::new(),
                    attachments: Vec::new(),
                    images: Vec::new(),
                    timestamp: ts,
                    model: None,
                    is_error: false,
                });
                if turn.timestamp == 0 && ts > 0 {
                    turn.timestamp = ts;
                }
                if let Some(f20) = proto_first_bytes(&top, 20).and_then(decode_proto_fields) {
                    if let Some(text) = proto_first_str(&f20, 1).or_else(|| proto_first_str(&f20, 8))
                    {
                        append_text_block(&mut turn.content, text);
                    }
                    if let Some(thinking) = proto_first_str(&f20, 3) {
                        append_reasoning(&mut turn.reasoning, thinking);
                    }
                    for tc_bytes in proto_all_bytes(&f20, 7) {
                        let Some(tc_fields) = decode_proto_fields(tc_bytes) else {
                            continue;
                        };
                        let call_id = proto_first_str(&tc_fields, 1).unwrap_or("");
                        let name = proto_first_str(&tc_fields, 2)
                            .or_else(|| proto_first_str(&tc_fields, 9))
                            .unwrap_or("tool")
                            .to_string();
                        let args_json = proto_first_str(&tc_fields, 3).unwrap_or("");
                        let summary = summarize_tool_args_json(&name, args_json);
                        let tool_idx = turn.tool_calls.len();
                        turn.tool_calls.push(AgentToolCall {
                            name,
                            summary,
                            input: None,
                            output: None,
                            images: Vec::new(),
                            is_error: false,
                        });
                        if !call_id.is_empty() {
                            pending_by_call_id.insert(call_id.to_string(), tool_idx);
                        }
                    }
                }
                // 注意：status == 5 在舊版 DB 中為正常中止/略過狀態，非錯誤；僅 status == 7 或有 error_details 才標為錯誤
                if status == 7 || err_detail_text.is_some() {
                    turn.is_error = true;
                    let msg = err_detail_text.as_deref().unwrap_or("執行失敗");
                    append_text_block(&mut turn.content, &format!("⚠️ {}", msg));
                }
            }
            // CHECKPOINT
            23 => {
                flush_db_assistant_turn(
                    &mut messages,
                    &mut current_assistant,
                    &mut pending_by_call_id,
                );
                let summary_raw = proto_first_bytes(&top, 30)
                    .and_then(decode_proto_fields)
                    .and_then(|f30| proto_first_str(&f30, 5).or_else(|| proto_first_str(&f30, 19)))
                    .map(strip_summary_tag)
                    .unwrap_or_default();
                if !summary_raw.is_empty() {
                    handoff_summary = summary_raw.clone();
                    messages.push(AgentMessage {
                        id: format!("{}-{}", source_id, idx),
                        role: "checkpoint".to_string(),
                        content: summary_raw,
                        reasoning: None,
                        tool_calls: Vec::new(),
                        attachments: Vec::new(),
                        images: Vec::new(),
                        timestamp: ts,
                        model: None,
                        is_error: false,
                    });
                }
            }
            // ERROR_MESSAGE
            17 => {
                let turn = current_assistant.get_or_insert_with(|| AgentMessage {
                    id: format!("{}-{}", source_id, idx),
                    role: "assistant".to_string(),
                    content: String::new(),
                    reasoning: None,
                    tool_calls: Vec::new(),
                    attachments: Vec::new(),
                    images: Vec::new(),
                    timestamp: ts,
                    model: None,
                    is_error: false,
                });
                turn.is_error = true;
                let err_msg = proto_first_bytes(&top, 24)
                    .and_then(decode_proto_fields)
                    .and_then(|f24| proto_first_bytes(&f24, 3))
                    .and_then(decode_proto_fields)
                    .and_then(|f3| proto_first_str(&f3, 2).map(ToString::to_string))
                    .or(err_detail_text)
                    .unwrap_or_else(|| "未知錯誤".to_string());
                append_text_block(&mut turn.content, &format!("⚠️ {}", err_msg));
            }
            // 系統／內部步驟一律略過
            90 | 98 | 99 | 101 => {}
            // 工具執行步驟：透過 metadata.f4.f1 (call_id) 補齊工具摘要與輸出
            _ => {
                if let Some(meta) = meta_fields.as_deref() {
                    let call_id = proto_first_bytes(meta, 4)
                        .and_then(decode_proto_fields)
                        .and_then(|f4| proto_first_str(&f4, 1));
                    let action_summary = proto_first_str(meta, 30);
                    if let Some(cid) = call_id
                        && let Some(&tool_idx) = pending_by_call_id.get(cid)
                        && let Some(turn) = current_assistant.as_mut()
                        && let Some(tc) = turn.tool_calls.get_mut(tool_idx)
                    {
                        if tc.summary.is_empty()
                            && let Some(sum) = action_summary
                        {
                            tc.summary = truncate_chars_with_ellipsis(sum, MAX_TOOL_SUMMARY_CHARS);
                        }
                        if status == 7 || err_detail_text.is_some() {
                            tc.is_error = true;
                            if let Some(err) = err_detail_text.as_deref() {
                                tc.output =
                                    Some(truncate_chars_with_ellipsis(err, MAX_TOOL_OUTPUT_CHARS));
                            }
                        }
                        if tc.output.is_none() {
                            let extracted = match step_type {
                                33 => proto_first_bytes(&top, 42)
                                    .and_then(decode_proto_fields)
                                    .and_then(|f| proto_first_str(&f, 5)),
                                85 => proto_first_bytes(&top, 97)
                                    .and_then(decode_proto_fields)
                                    .and_then(|f| proto_first_str(&f, 2)),
                                132 => proto_first_bytes(&top, 148)
                                    .and_then(decode_proto_fields)
                                    .and_then(|f| proto_first_str(&f, 4)),
                                _ => None,
                            };
                            if let Some(out) = extracted {
                                let clean = out.trim();
                                if !clean.is_empty() {
                                    tc.output = Some(truncate_chars_with_ellipsis(
                                        clean,
                                        MAX_TOOL_OUTPUT_CHARS,
                                    ));
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    flush_db_assistant_turn(
        &mut messages,
        &mut current_assistant,
        &mut pending_by_call_id,
    );

    Ok(ParsedTranscript {
        messages,
        handoff_summary,
        started_at,
        last_activity_at,
        step_count,
        skipped_lines,
    })
}

fn parse_conv_db_file(db_path: &Path, source_id: &str) -> Result<ParsedTranscript, String> {
    let tmp = TempDirGuard::new("gufo-agent-convdb")?;
    let file_name = format!("{}.db", source_id);
    let dst_db = copy_sqlite_to_temp(db_path, tmp.path(), &file_name)?;
    let conn = Connection::open(&dst_db).map_err(|e| format!("開啟對話資料庫複本失敗：{}", e))?;
    parse_conv_db_conn(&conn, source_id)
}

fn read_first_user_title_from_conv_db(db_path: &Path, source_id: &str) -> Option<String> {
    let tmp = TempDirGuard::new("gufo-agent-dbtitle").ok()?;
    let dst_db = copy_sqlite_to_temp(db_path, tmp.path(), &format!("{}.db", source_id)).ok()?;
    let conn = Connection::open(&dst_db).ok()?;
    let payload: Vec<u8> = conn
        .query_row(
            "SELECT step_payload FROM steps WHERE step_type = 14 ORDER BY idx ASC LIMIT 1",
            [],
            |r| r.get(0),
        )
        .ok()?;
    let top = decode_proto_fields(&payload)?;
    let f19 = proto_first_bytes(&top, 19).and_then(decode_proto_fields)?;
    let raw = proto_first_str(&f19, 2).or_else(|| {
        proto_first_bytes(&f19, 3)
            .and_then(decode_proto_fields)
            .and_then(|f3| proto_first_str(&f3, 1))
    })?;
    let clean = extract_user_request(raw);
    let title = compact_single_line(&clean, MAX_TITLE_FALLBACK_CHARS);
    if title.is_empty() { None } else { Some(title) }
}

/// 針對舊版加密 `.pb` 對話，從 `conversation_summaries.db` 的 `conversations_fts` 降級復原純文字。
fn read_fts_messages(
    root: &Path,
    source_id: &str,
    last_activity_at: u64,
) -> Result<ParsedTranscript, String> {
    let src_db = root.join("conversation_summaries.db");
    if !src_db.is_file() {
        return Err("找不到摘要資料庫".to_string());
    }
    let tmp = TempDirGuard::new("gufo-agent-fts")?;
    let dst_db = copy_sqlite_to_temp(&src_db, tmp.path(), "conversation_summaries.db")?;
    let conn = Connection::open(&dst_db).map_err(|e| format!("開啟摘要資料庫複本失敗：{}", e))?;
    let mut stmt = conn
        .prepare(
            "SELECT chunk_index, user_body, agent_body
             FROM conversations_fts
             WHERE conversation_id = ?1 AND chunk_index >= 0
             ORDER BY chunk_index ASC",
        )
        .map_err(|e| format!("查詢摘要索引失敗：{}", e))?;

    let rows = stmt
        .query_map(params![source_id], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1).unwrap_or_default(),
                r.get::<_, String>(2).unwrap_or_default(),
            ))
        })
        .map_err(|e| format!("讀取摘要索引內容失敗：{}", e))?;

    let mut messages = Vec::new();
    for row in rows {
        let Ok((chunk_idx, user_body, agent_body)) = row else {
            continue;
        };
        let u = user_body.trim();
        if !u.is_empty() {
            messages.push(AgentMessage {
                id: format!("{}-fts-{}-u", source_id, chunk_idx),
                role: "user".to_string(),
                content: u.to_string(),
                reasoning: None,
                tool_calls: Vec::new(),
                attachments: Vec::new(),
                images: Vec::new(),
                timestamp: last_activity_at,
                model: None,
                is_error: false,
            });
        }
        let a = agent_body.trim();
        if !a.is_empty() {
            messages.push(AgentMessage {
                id: format!("{}-fts-{}-a", source_id, chunk_idx),
                role: "assistant".to_string(),
                content: a.to_string(),
                reasoning: None,
                tool_calls: Vec::new(),
                attachments: Vec::new(),
                images: Vec::new(),
                timestamp: last_activity_at,
                model: None,
                is_error: false,
            });
        }
    }

    Ok(ParsedTranscript {
        step_count: messages.len(),
        messages,
        handoff_summary: String::new(),
        started_at: last_activity_at,
        last_activity_at,
        skipped_lines: 0,
    })
}

enum SourceKind {
    Transcript(PathBuf),
    ConvDb(PathBuf),
    FtsFallback,
}

impl SourceKind {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Transcript(_) => "transcript",
            Self::ConvDb(_) => "db",
            Self::FtsFallback => "fts",
        }
    }
}

pub(crate) fn file_mtime_ms(path: &Path) -> u64 {
    std::fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn conv_db_combined_size(db_path: &Path) -> u64 {
    let base = std::fs::metadata(db_path).map(|m| m.len()).unwrap_or(0);
    let wal_path = PathBuf::from(format!("{}-wal", db_path.to_string_lossy()));
    let wal = std::fs::metadata(&wal_path).map(|m| m.len()).unwrap_or(0);
    base.saturating_add(wal)
}

fn resolve_source_kind(
    root: &Path,
    source_id: &str,
    summary: Option<&SummaryRow>,
) -> Option<(SourceKind, u64, u64)> {
    let brain_dir = root.join("brain");
    if let Some((t_path, size, mtime_ms)) = find_transcript_file(&brain_dir, source_id) {
        return Some((SourceKind::Transcript(t_path), size, mtime_ms));
    }
    let db_path = root.join("conversations").join(format!("{}.db", source_id));
    if db_path.is_file() {
        let size = conv_db_combined_size(&db_path);
        let mtime_ms = file_mtime_ms(&db_path);
        return Some((SourceKind::ConvDb(db_path), size, mtime_ms));
    }
    if let Some(s) = summary
        && s.fts_size > 0
    {
        return Some((SourceKind::FtsFallback, s.fts_size, s.last_modified_ms));
    }
    None
}

// ── 純函式：格式驗證、截斷、時間、路徑與摘要 ──

/// 驗證 36 字元標準 UUID 格式（只允許十六進位字元與固定位置的 `-`），避免路徑穿越。
pub fn is_valid_uuid(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, b) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if *b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

/// 依 Unicode 字元數截斷，避免切在 UTF-8 多位元組字元中間。
fn truncate_chars(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let mut chars = text.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        if max_chars > 1 {
            let trimmed: String = head.chars().take(max_chars - 1).collect();
            format!("{}…", trimmed)
        } else {
            "…".to_string()
        }
    } else {
        head
    }
}

/// 依 Unicode 字元數截斷（保留 max_chars 字元後加上 `…`，適用於欄位顯示）。
pub(crate) fn truncate_chars_with_ellipsis(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", head)
    } else {
        head
    }
}

/// 以 Howard Hinnant days-from-civil 演算法將西曆日期換算為自 1970-01-01 起的天數。
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let d = day as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

/// 解析 RFC 3339 / SQLite 時間字串（例如 `2026-12-25T08:47:18Z` 或 `2026-02-19 14:03:56.8625606+00:00`）。
pub fn parse_rfc3339_millis(raw: &str) -> Option<u64> {
    let s = raw.trim();
    let bytes = s.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let minute: i64 = s.get(14..16)?.parse().ok()?;
    let second: i64 = s.get(17..19)?.parse().ok()?;

    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }

    let mut rest = &s[19..];
    let mut millis: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits_len = after_dot
            .bytes()
            .take_while(|b| b.is_ascii_digit())
            .count();
        let frac = &after_dot[..digits_len];
        let mut ms_buf = String::with_capacity(3);
        for i in 0..3 {
            ms_buf.push(frac.as_bytes().get(i).copied().map(char::from).unwrap_or('0'));
        }
        millis = ms_buf.parse().ok()?;
        rest = &after_dot[digits_len..];
    }

    let rest = rest.trim();
    let offset_secs: i64 = if rest.is_empty() || rest.eq_ignore_ascii_case("Z") {
        0
    } else if rest.starts_with('+') || rest.starts_with('-') {
        let sign = if rest.starts_with('-') { -1 } else { 1 };
        let tz = &rest[1..];
        let (hh_str, mm_str) = if let Some((h, m)) = tz.split_once(':') {
            (h, m)
        } else if tz.len() == 4 {
            (&tz[..2], &tz[2..4])
        } else {
            return None;
        };
        let tz_h: i64 = hh_str.parse().ok()?;
        let tz_m: i64 = mm_str.parse().ok()?;
        if !(0..=23).contains(&tz_h) || !(0..=59).contains(&tz_m) {
            return None;
        }
        sign * (tz_h * 3600 + tz_m * 60)
    } else {
        return None;
    };

    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3_600 + minute * 60 + second - offset_secs;
    let total_ms = secs.checked_mul(1_000)?.checked_add(millis)?;
    if total_ms < 0 {
        return None;
    }
    Some(total_ms as u64)
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 將 `file:///d%3A/Users/x` 等 URI 轉為 Windows 風格路徑（如 `d:\Users\x`）。
pub fn file_uri_to_path(uri: &str) -> Option<String> {
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        return None;
    }
    let body = if let Some(rest) = trimmed.strip_prefix("file:///") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix("file://localhost/") {
        rest
    } else {
        trimmed.strip_prefix("FILE:///")?
    };
    let decoded = percent_decode_utf8(body);
    let cleaned = decoded.replace('/', "\\");
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn strip_xml_block(mut text: String, tag: &str) -> String {
    let open = format!("<{}>", tag);
    let close = format!("</{}>", tag);
    while let Some(start) = text.find(&open) {
        if let Some(rel_end) = text[start..].find(&close) {
            let end = start + rel_end + close.len();
            text.replace_range(start..end, "");
        } else {
            text.truncate(start);
            break;
        }
    }
    text
}

/// 從 `USER_INPUT.content` 萃取出實際使用者訊息。
pub fn extract_user_request(content: &str) -> String {
    let open = "<USER_REQUEST>";
    let close = "</USER_REQUEST>";
    if let Some(start) = content.find(open) {
        let inner_start = start + open.len();
        if let Some(rel_end) = content[inner_start..].find(close) {
            return content[inner_start..inner_start + rel_end].trim().to_string();
        }
        return content[inner_start..].trim().to_string();
    }
    let stripped = strip_xml_block(content.to_string(), "ADDITIONAL_METADATA");
    let stripped = strip_xml_block(stripped, "USER_SETTINGS_CHANGE");
    stripped.trim().to_string()
}

fn decode_tool_arg_value(raw: &serde_json::Value) -> String {
    match raw {
        serde_json::Value::String(s) => {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(s) {
                match parsed {
                    serde_json::Value::String(inner) => inner,
                    other => other.to_string(),
                }
            } else {
                s.clone()
            }
        }
        other => other.to_string(),
    }
}

/// 從 `tool_calls[].args` 摘要出最能代表該次呼叫的文字。
pub fn summarize_tool_args(_name: &str, args: &serde_json::Map<String, serde_json::Value>) -> String {
    const PRIORITY_KEYS: &[&str] = &[
        "CommandLine",
        "Path",
        "AbsolutePath",
        "TargetFile",
        "query",
        "Url",
        "focus",
        "Message",
        "Prompt",
        "Recipient",
    ];
    for key in PRIORITY_KEYS {
        if let Some(val) = args.get(*key) {
            let decoded = decode_tool_arg_value(val);
            let single_line = decoded.split_whitespace().collect::<Vec<_>>().join(" ");
            let capped = truncate_chars_with_ellipsis(&single_line, MAX_TOOL_ARG_VALUE_CHARS);
            return truncate_chars_with_ellipsis(&capped, MAX_TOOL_SUMMARY_CHARS);
        }
    }
    let pairs: Vec<String> = args
        .iter()
        .map(|(k, v)| {
            let decoded = decode_tool_arg_value(v);
            let single_line = decoded.split_whitespace().collect::<Vec<_>>().join(" ");
            let capped = truncate_chars_with_ellipsis(&single_line, MAX_TOOL_ARG_VALUE_CHARS);
            format!("{}={}", k, capped)
        })
        .collect();
    truncate_chars_with_ellipsis(&pairs.join(" "), MAX_TOOL_SUMMARY_CHARS)
}

fn strip_generic_header_lines(content: &str) -> String {
    let mut lines = content.lines().peekable();
    let mut skipped = 0;
    while skipped < 2 {
        match lines.peek() {
            Some(line)
                if line.starts_with("Created At:") || line.starts_with("Completed At:") =>
            {
                lines.next();
                skipped += 1;
            }
            _ => break,
        }
    }
    lines.collect::<Vec<_>>().join("\n").trim().to_string()
}

fn attachment_basename(uri: &str) -> String {
    let decoded = percent_decode_utf8(uri.trim());
    let cleaned = decoded.trim_end_matches(&['/', '\\'][..]);
    cleaned
        .rsplit(&['/', '\\'][..])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(&decoded)
        .to_string()
}

pub(crate) fn append_text_block(target: &mut String, addition: &str) {
    let clean = addition.trim();
    if clean.is_empty() {
        return;
    }
    if !target.is_empty() {
        target.push_str("\n\n");
    }
    target.push_str(clean);
}

pub(crate) fn append_reasoning(target: &mut Option<String>, addition: &str) {
    let clean = addition.trim();
    if clean.is_empty() {
        return;
    }
    let buf = target.get_or_insert_with(String::new);
    let current_len = buf.chars().count();
    if current_len >= MAX_REASONING_CHARS {
        return;
    }
    let sep = if buf.is_empty() { "" } else { "\n\n" };
    let remaining = MAX_REASONING_CHARS.saturating_sub(current_len + sep.chars().count());
    if remaining == 0 {
        return;
    }
    buf.push_str(sep);
    buf.push_str(&truncate_chars_with_ellipsis(clean, remaining));
}

#[derive(Deserialize)]
struct RawToolCall {
    #[serde(default)]
    name: String,
    #[serde(default)]
    args: Option<serde_json::Map<String, serde_json::Value>>,
}

#[derive(Deserialize)]
struct RawMedia {
    #[serde(default)]
    uri: String,
}

#[derive(Deserialize)]
struct RawTranscriptLine {
    #[serde(default)]
    step_index: i64,
    #[serde(rename = "type", default)]
    step_type: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    thinking: Option<String>,
    #[serde(default)]
    tool_calls: Option<Vec<RawToolCall>>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    exit_code: Option<i64>,
    #[serde(default)]
    media: Option<Vec<RawMedia>>,
}

fn flush_assistant_turn(
    messages: &mut Vec<AgentMessage>,
    current: &mut Option<AgentMessage>,
    pending_tools: &mut VecDeque<(usize, usize)>,
) {
    if let Some(msg) = current.take() {
        let has_visible = !msg.content.trim().is_empty()
            || msg.reasoning.as_deref().is_some_and(|r| !r.trim().is_empty())
            || !msg.tool_calls.is_empty()
            || msg.is_error;
        if has_visible {
            messages.push(msg);
        }
    }
    pending_tools.clear();
}

/// 逐行解析 Antigravity 的 `transcript_full.jsonl` 或 `transcript.jsonl`。
pub fn parse_transcript<R: BufRead>(mut reader: R, source_id: &str) -> ParsedTranscript {
    let mut messages: Vec<AgentMessage> = Vec::new();
    let mut current_assistant: Option<AgentMessage> = None;
    // (在 messages 中尚未 push，所以固定索引目前 current_assistant.tool_calls 位置)
    let mut pending_tool_indices: VecDeque<(usize, usize)> = VecDeque::new();
    let mut handoff_summary = String::new();
    let mut started_at: u64 = 0;
    let mut last_activity_at: u64 = 0;
    let mut step_count: usize = 0;
    let mut skipped_lines: usize = 0;

    let mut line_buf = String::new();
    loop {
        line_buf.clear();
        let bytes_read = match reader.read_line(&mut line_buf) {
            Ok(n) => n,
            Err(_) => {
                skipped_lines += 1;
                break;
            }
        };
        if bytes_read == 0 {
            break;
        }
        let trimmed = line_buf.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<RawTranscriptLine>(trimmed) else {
            skipped_lines += 1;
            continue;
        };
        step_count += 1;
        let ts = parse_rfc3339_millis(&entry.created_at).unwrap_or(0);
        if ts > 0 {
            if started_at == 0 {
                started_at = ts;
            }
            last_activity_at = ts;
        }

        match entry.step_type.as_str() {
            "USER_INPUT" => {
                flush_assistant_turn(&mut messages, &mut current_assistant, &mut pending_tool_indices);
                let content = extract_user_request(entry.content.as_deref().unwrap_or(""));
                let attachments = entry
                    .media
                    .unwrap_or_default()
                    .into_iter()
                    .map(|m| attachment_basename(&m.uri))
                    .filter(|s| !s.is_empty())
                    .collect();
                messages.push(AgentMessage {
                    id: format!("{}-{}", source_id, entry.step_index),
                    role: "user".to_string(),
                    content,
                    reasoning: None,
                    tool_calls: Vec::new(),
                    attachments,
                    images: Vec::new(),
                    timestamp: ts,
                    model: None,
                    is_error: false,
                });
            }
            "PLANNER_RESPONSE" => {
                let turn = current_assistant.get_or_insert_with(|| AgentMessage {
                    id: format!("{}-{}", source_id, entry.step_index),
                    role: "assistant".to_string(),
                    content: String::new(),
                    reasoning: None,
                    tool_calls: Vec::new(),
                    attachments: Vec::new(),
                    images: Vec::new(),
                    timestamp: ts,
                    model: None,
                    is_error: false,
                });
                if turn.timestamp == 0 && ts > 0 {
                    turn.timestamp = ts;
                }
                if turn.model.is_none()
                    && let Some(m) = entry.model.as_deref().map(str::trim).filter(|s| !s.is_empty())
                {
                    turn.model = Some(m.to_string());
                }
                if let Some(text) = entry.content.as_deref() {
                    append_text_block(&mut turn.content, text);
                }
                if let Some(think) = entry.thinking.as_deref() {
                    append_reasoning(&mut turn.reasoning, think);
                }
                if let Some(calls) = entry.tool_calls {
                    for call in calls {
                        let summary = call
                            .args
                            .as_ref()
                            .map(|m| summarize_tool_args(&call.name, m))
                            .unwrap_or_default();
                        let idx = turn.tool_calls.len();
                        turn.tool_calls.push(AgentToolCall {
                            name: call.name,
                            summary,
                            input: None,
                            output: None,
                            images: Vec::new(),
                            is_error: false,
                        });
                        pending_tool_indices.push_back((0, idx));
                    }
                }
                if entry.status.eq_ignore_ascii_case("ERROR") {
                    turn.is_error = true;
                    let err_msg = entry
                        .error
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("執行失敗");
                    append_text_block(&mut turn.content, &format!("⚠️ {}", err_msg));
                }
            }
            "GENERIC" => {
                if let Some((_, tool_idx)) = pending_tool_indices.pop_front()
                    && let Some(turn) = current_assistant.as_mut()
                    && let Some(tc) = turn.tool_calls.get_mut(tool_idx)
                {
                    let body = strip_generic_header_lines(entry.content.as_deref().unwrap_or(""));
                    if !body.is_empty() {
                        tc.output = Some(truncate_chars_with_ellipsis(&body, MAX_TOOL_OUTPUT_CHARS));
                    } else if let Some(err) = entry.error.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        tc.output = Some(truncate_chars_with_ellipsis(err, MAX_TOOL_OUTPUT_CHARS));
                    }
                    let has_err = entry.error.as_deref().is_some_and(|s| !s.trim().is_empty())
                        || entry.exit_code.is_some_and(|c| c != 0)
                        || entry.status.eq_ignore_ascii_case("ERROR");
                    if has_err {
                        tc.is_error = true;
                    }
                }
            }
            "CHECKPOINT" => {
                flush_assistant_turn(&mut messages, &mut current_assistant, &mut pending_tool_indices);
                let content = entry.content.unwrap_or_default().trim().to_string();
                if !content.is_empty() {
                    handoff_summary = content.clone();
                }
                messages.push(AgentMessage {
                    id: format!("{}-{}", source_id, entry.step_index),
                    role: "checkpoint".to_string(),
                    content,
                    reasoning: None,
                    tool_calls: Vec::new(),
                    attachments: Vec::new(),
                    images: Vec::new(),
                    timestamp: ts,
                    model: None,
                    is_error: false,
                });
            }
            "ERROR_MESSAGE" => {
                let turn = current_assistant.get_or_insert_with(|| AgentMessage {
                    id: format!("{}-{}", source_id, entry.step_index),
                    role: "assistant".to_string(),
                    content: String::new(),
                    reasoning: None,
                    tool_calls: Vec::new(),
                    attachments: Vec::new(),
                    images: Vec::new(),
                    timestamp: ts,
                    model: None,
                    is_error: false,
                });
                turn.is_error = true;
                let err_msg = entry
                    .error
                    .as_deref()
                    .or(entry.content.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("未知錯誤");
                append_text_block(&mut turn.content, &format!("⚠️ {}", err_msg));
            }
            // SYSTEM_MESSAGE 與未知型別一律略過
            _ => {}
        }
    }

    flush_assistant_turn(&mut messages, &mut current_assistant, &mut pending_tool_indices);

    ParsedTranscript {
        messages,
        handoff_summary,
        started_at,
        last_activity_at,
        step_count,
        skipped_lines,
    }
}

fn normalize_match_path(path: &str) -> String {
    let mut s = path.trim().replace('\\', "/").to_lowercase();
    while s.starts_with("//?/") {
        s = s[4..].to_string();
    }
    while s.ends_with('/') && s.len() > 1 {
        s.pop();
    }
    s
}

/// 比對原工作區路徑清單與儲存庫路徑，回傳 `"exact"` / `"contains"` / `"name"` / `None`。
pub fn path_match_kind(workspace_paths: &[String], repo_local_path: &str) -> Option<&'static str> {
    let repo_norm = normalize_match_path(repo_local_path);
    if repo_norm.is_empty() {
        return None;
    }
    let repo_name = repo_norm.rsplit('/').next().filter(|s| !s.is_empty());

    let mut best: Option<&'static str> = None;
    for wp in workspace_paths {
        let wp_norm = normalize_match_path(wp);
        if wp_norm.is_empty() {
            continue;
        }
        if wp_norm == repo_norm {
            return Some("exact");
        }
        let is_prefix = |parent: &str, child: &str| {
            child
                .strip_prefix(parent)
                .is_some_and(|rest| rest.starts_with('/'))
        };
        if is_prefix(&wp_norm, &repo_norm) || is_prefix(&repo_norm, &wp_norm) {
            best = Some("contains");
            continue;
        }
        if best.is_none()
            && let (Some(rn), Some(wn)) = (
                repo_name,
                wp_norm.rsplit('/').next().filter(|s| !s.is_empty()),
            )
            && rn == wn
        {
            best = Some("name");
        }
    }
    best
}

fn match_rank(kind: Option<&str>) -> u8 {
    match kind {
        Some("exact") => 0,
        Some("contains") => 1,
        Some("name") => 2,
        _ => 3,
    }
}

pub(crate) fn compact_single_line(text: &str, max_chars: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars_with_ellipsis(&flat, max_chars)
}

/// 產生給本機語言引擎接續開發的交接摘要 Markdown，保證總字元數不超過 `budget_chars`（下限 4,000）。
pub fn build_handoff(
    detail: &AgentConversationDetail,
    repo_name: &str,
    repo_path: &str,
    budget_chars: usize,
) -> String {
    let budget = budget_chars.max(MIN_HANDOFF_BUDGET_CHARS);
    let summary = &detail.summary;

    let ws_display = if summary.workspace_paths.is_empty() {
        "（未記錄）".to_string()
    } else {
        summary.workspace_paths.join("、")
    };
    let period = match (summary.started_at, summary.last_activity_at) {
        (0, 0) => "（未記錄）".to_string(),
        (s, 0) => format_unix_ms_utc(s),
        (0, e) => format_unix_ms_utc(e),
        (s, e) => format!("{} ～ {}", format_unix_ms_utc(s), format_unix_ms_utc(e)),
    };

    let source_label = agent_source_label(&summary.source);
    let mut out = format!(
        "# 交接：{}\n\n- 來源：{} 對話 `{}`\n- 原工作區：{}\n- 接續儲存庫：{}（{}）\n- 期間：{}\n",
        summary.title, source_label, summary.source_id, ws_display, repo_name, repo_path, period
    );

    // 先前的壓縮摘要（最多占預算的 40%）
    let checkpoint = detail.handoff_summary.trim();
    if !checkpoint.is_empty() {
        let cap = (budget * HANDOFF_SUMMARY_RATIO_NUM) / HANDOFF_SUMMARY_RATIO_DEN;
        let header = "\n## 先前的壓縮摘要\n\n";
        let current_len = out.chars().count();
        let avail = budget.saturating_sub(current_len + header.chars().count());
        if avail > 32 {
            let body = truncate_chars(checkpoint, cap.min(avail));
            out.push_str(header);
            out.push_str(&body);
            out.push('\n');
        }
    }

    // 使用者需求（依時間）
    let user_msgs: Vec<String> = detail
        .messages
        .iter()
        .filter(|m| m.role == "user")
        .map(|m| compact_single_line(&m.content, MAX_HANDOFF_USER_CHARS))
        .filter(|s| !s.is_empty())
        .collect();

    if !user_msgs.is_empty() {
        let mut section = String::from("\n## 使用者需求（依時間）\n\n");
        if user_msgs.len() > MAX_HANDOFF_USER_ITEMS {
            for (i, text) in user_msgs.iter().take(3).enumerate() {
                section.push_str(&format!("{}. {}\n", i + 1, text));
            }
            let omitted = user_msgs.len() - MAX_HANDOFF_USER_ITEMS;
            section.push_str(&format!("…（省略 {} 則）…\n", omitted));
            let tail_start = user_msgs.len() - 27;
            for (i, text) in user_msgs.iter().skip(tail_start).enumerate() {
                section.push_str(&format!("{}. {}\n", tail_start + i + 1, text));
            }
        } else {
            for (i, text) in user_msgs.iter().enumerate() {
                section.push_str(&format!("{}. {}\n", i + 1, text));
            }
        }
        let remaining = budget.saturating_sub(out.chars().count());
        if remaining > 40 {
            if section.chars().count() <= remaining {
                out.push_str(&section);
            } else {
                out.push_str(&truncate_chars(&section, remaining));
            }
        }
    }

    // 最近的進度（從最新往回取 assistant content，直到用完預算，再排回時間順序）
    let progress_header = "\n## 最近的進度\n\n";
    let remaining_for_progress = budget.saturating_sub(out.chars().count() + progress_header.chars().count());
    if remaining_for_progress > 64 {
        let mut picked: Vec<String> = Vec::new();
        let mut used = 0usize;
        for msg in detail.messages.iter().rev() {
            if msg.role != "assistant" {
                continue;
            }
            let text = msg.content.trim();
            if text.is_empty() {
                continue;
            }
            let snippet = truncate_chars(text, MAX_HANDOFF_ASSISTANT_CHARS);
            let block = format!("- {}\n", snippet.replace('\n', "\n  "));
            let block_len = block.chars().count();
            if used + block_len > remaining_for_progress {
                if picked.is_empty() && remaining_for_progress > 16 {
                    picked.push(truncate_chars(&block, remaining_for_progress));
                }
                break;
            }
            used += block_len;
            picked.push(block);
        }
        if !picked.is_empty() {
            picked.reverse();
            out.push_str(progress_header);
            for block in picked {
                out.push_str(&block);
            }
        }
    }

    truncate_chars(&out, budget)
}

// ── 檔案系統掃描（只讀） ──

pub fn default_agent_source_dir() -> String {
    default_agent_source_dir_for(SOURCE_ANTIGRAVITY)
}

pub fn default_agent_source_dir_for(source: &str) -> String {
    let profile = std::env::var("USERPROFILE").unwrap_or_default();
    let appdata = std::env::var("APPDATA").unwrap_or_default();
    match source {
        SOURCE_OPENCODE => {
            if profile.is_empty() {
                String::new()
            } else {
                PathBuf::from(profile)
                    .join(".local")
                    .join("share")
                    .join("opencode")
                    .to_string_lossy()
                    .into_owned()
            }
        }
        SOURCE_CLAUDE_CODE => {
            if profile.is_empty() {
                String::new()
            } else {
                PathBuf::from(profile)
                    .join(".claude")
                    .to_string_lossy()
                    .into_owned()
            }
        }
        SOURCE_COPILOT_VSCODE => {
            if appdata.is_empty() {
                String::new()
            } else {
                PathBuf::from(appdata)
                    .join("Code")
                    .join("User")
                    .to_string_lossy()
                    .into_owned()
            }
        }
        SOURCE_COPILOT_CLI => {
            if profile.is_empty() {
                String::new()
            } else {
                PathBuf::from(profile)
                    .join(".copilot")
                    .to_string_lossy()
                    .into_owned()
            }
        }
        _ => {
            if profile.is_empty() {
                String::new()
            } else {
                PathBuf::from(profile)
                    .join(".gemini")
                    .join("antigravity")
                    .to_string_lossy()
                    .into_owned()
            }
        }
    }
}

fn find_transcript_file(brain_dir: &Path, source_id: &str) -> Option<(PathBuf, u64, u64)> {
    let logs_dir = brain_dir
        .join(source_id)
        .join(".system_generated")
        .join("logs");
    let full = logs_dir.join("transcript_full.jsonl");
    let compact = logs_dir.join("transcript.jsonl");
    let chosen = if full.is_file() {
        full
    } else if compact.is_file() {
        compact
    } else {
        return None;
    };
    let meta = std::fs::metadata(&chosen).ok()?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Some((chosen, meta.len(), mtime_ms))
}

fn read_first_user_title(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    for _ in 0..50 {
        line.clear();
        let n = reader.read_line(&mut line).ok()?;
        if n == 0 {
            break;
        }
        let Ok(entry) = serde_json::from_str::<RawTranscriptLine>(line.trim()) else {
            continue;
        };
        if entry.step_type == "USER_INPUT" {
            let text = extract_user_request(entry.content.as_deref().unwrap_or(""));
            let title = compact_single_line(&text, MAX_TITLE_FALLBACK_CHARS);
            if !title.is_empty() {
                return Some(title);
            }
        }
    }
    None
}

fn parse_workspace_uris(raw: &str) -> Vec<String> {
    let Ok(uris) = serde_json::from_str::<Vec<String>>(raw) else {
        return Vec::new();
    };
    uris.into_iter()
        .filter_map(|u| file_uri_to_path(&u))
        .collect()
}

/// 複製 `conversation_summaries.db`（與其 `-wal`、`-shm`）到暫存目錄查詢後立即刪除。
fn read_summaries(root: &Path) -> (HashMap<String, SummaryRow>, Option<String>) {
    let mut map: HashMap<String, SummaryRow> = HashMap::new();
    let src_db = root.join("conversation_summaries.db");
    if !src_db.is_file() {
        return (map, None);
    }

    let tmp_guard = match TempDirGuard::new("gufo-agent-import") {
        Ok(g) => g,
        Err(e) => return (map, Some(format!("建立暫存目錄失敗，略過摘要資料庫：{}", e))),
    };

    let dst_db = match copy_sqlite_to_temp(&src_db, tmp_guard.path(), "conversation_summaries.db") {
        Ok(p) => p,
        Err(msg) => return (map, Some(msg)),
    };

    let warning = match Connection::open(&dst_db) {
        Err(e) => Some(format!("開啟摘要資料庫複本失敗：{}", e)),
        Ok(conn) => {
            let warn = match conn.prepare(
                "SELECT conversation_id, title, preview, workspace_uris,
                        parent_conversation_id, nesting_depth, last_modified_time, step_count
                 FROM conversation_summaries",
            ) {
                Err(e) => Some(format!("讀取摘要資料庫欄位失敗：{}", e)),
                Ok(mut stmt) => {
                    let rows = stmt.query_map([], |r| {
                        let id: String = r.get(0)?;
                        let title: String = r.get::<_, String>(1).unwrap_or_default();
                        let preview: String = r.get::<_, String>(2).unwrap_or_default();
                        let ws_raw: String = r.get::<_, String>(3).unwrap_or_default();
                        let parent_id: String = r.get::<_, String>(4).unwrap_or_default();
                        let nesting_depth: i64 = r.get::<_, i64>(5).unwrap_or(0);
                        let last_mod_raw: String = r.get::<_, String>(6).unwrap_or_default();
                        let step_count: i64 = r.get::<_, i64>(7).unwrap_or(0);
                        Ok((
                            id,
                            SummaryRow {
                                title,
                                preview,
                                workspace_paths: parse_workspace_uris(&ws_raw),
                                parent_conversation_id: parent_id,
                                nesting_depth,
                                last_modified_ms: parse_rfc3339_millis(&last_mod_raw).unwrap_or(0),
                                step_count: step_count.max(0) as usize,
                                fts_size: 0,
                            },
                        ))
                    });
                    match rows {
                        Err(e) => Some(format!("查詢摘要資料失敗：{}", e)),
                        Ok(iter) => {
                            for item in iter.flatten() {
                                map.insert(item.0, item.1);
                            }
                            None
                        }
                    }
                }
            };

            // 額外讀取 conversations_fts 的內容大小，以便復原舊版加密 .pb 的純文字對話
            if let Ok(mut fts_stmt) = conn.prepare(
                "SELECT conversation_id,
                        SUM(LENGTH(CAST(user_body AS BLOB)) + LENGTH(CAST(agent_body AS BLOB)))
                 FROM conversations_fts
                 WHERE chunk_index >= 0
                 GROUP BY conversation_id",
            ) && let Ok(fts_rows) = fts_stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1).unwrap_or(0).max(0) as u64,
                ))
            }) {
                for (cid, fts_bytes) in fts_rows.flatten() {
                    if fts_bytes > 0 {
                        map.entry(cid).or_default().fts_size = fts_bytes;
                    }
                }
            }

            warn
        }
    };

    (map, warning)
}

fn resolve_candidate_title(summary: Option<&SummaryRow>, source: &SourceKind, source_id: &str) -> String {
    if let Some(s) = summary {
        let t = s.title.trim();
        if !t.is_empty() {
            return t.to_string();
        }
        let p = s.preview.trim();
        if !p.is_empty() {
            return p.to_string();
        }
    }
    match source {
        SourceKind::Transcript(path) => read_first_user_title(path),
        SourceKind::ConvDb(path) => read_first_user_title_from_conv_db(path, source_id),
        SourceKind::FtsFallback => None,
    }
    .unwrap_or_else(|| "（未命名對話）".to_string())
}

fn collect_candidate_ids(root: &Path, summaries: &HashMap<String, SummaryRow>) -> HashSet<String> {
    let mut ids = HashSet::new();
    let brain_dir = root.join("brain");
    if let Ok(entries) = std::fs::read_dir(&brain_dir) {
        for entry in entries.flatten() {
            if entry.file_type().is_ok_and(|ft| ft.is_dir()) {
                let name = entry.file_name().to_string_lossy().into_owned();
                if is_valid_uuid(&name) {
                    ids.insert(name);
                }
            }
        }
    }
    let conv_dir = root.join("conversations");
    if let Ok(entries) = std::fs::read_dir(&conv_dir) {
        for entry in entries.flatten() {
            if entry.file_type().is_ok_and(|ft| ft.is_file()) {
                let name = entry.file_name().to_string_lossy().into_owned();
                if let Some(stem) = name.strip_suffix(".db")
                    && is_valid_uuid(stem)
                {
                    ids.insert(stem.to_string());
                }
            }
        }
    }
    for (cid, row) in summaries {
        if row.fts_size > 0 && is_valid_uuid(cid) {
            ids.insert(cid.clone());
        }
    }
    ids
}

fn escape_like_pattern(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('%');
    for ch in input.chars() {
        match ch {
            '%' | '_' | '\\' => {
                out.push('\\');
                out.push(ch);
            }
            c => out.push(c),
        }
    }
    out.push('%');
    out
}

fn map_folder_row(r: &Row<'_>) -> rusqlite::Result<AgentFolder> {
    Ok(AgentFolder {
        id: r.get(0)?,
        parent_id: r.get(1)?,
        name: r.get(2)?,
        sort_order: r.get(3)?,
        created_at: r.get::<_, i64>(4)?.max(0) as u64,
        updated_at: r.get::<_, i64>(5)?.max(0) as u64,
    })
}

fn map_summary_row(r: &Row<'_>) -> rusqlite::Result<AgentConversationSummary> {
    let ws_raw: String = r.get(5)?;
    let workspace_paths: Vec<String> = serde_json::from_str(&ws_raw).unwrap_or_default();
    let has_handoff: i64 = r.get(16)?;
    Ok(AgentConversationSummary {
        id: r.get(0)?,
        source: r.get(1)?,
        source_id: r.get(2)?,
        title: r.get(3)?,
        preview: r.get(4)?,
        workspace_paths,
        parent_source_id: r.get(6)?,
        message_count: r.get::<_, i64>(7)?.max(0) as usize,
        started_at: r.get::<_, i64>(8)?.max(0) as u64,
        last_activity_at: r.get::<_, i64>(9)?.max(0) as u64,
        imported_at: r.get::<_, i64>(10)?.max(0) as u64,
        repo_id: r.get(11)?,
        repo_name: r.get(12)?,
        project_id: r.get(13)?,
        project_name: r.get(14)?,
        continued_session_id: r.get(15)?,
        has_handoff_summary: has_handoff != 0,
        folder_id: r.get(17)?,
    })
}

fn mask_cross_env_link_fields(summary: &mut AgentConversationSummary) {
    summary.repo_id = None;
    summary.repo_name = None;
    summary.project_id = None;
    summary.project_name = None;
}

const SUMMARY_SELECT: &str = "
    SELECT
      a.id,
      a.source,
      a.source_id,
      a.title,
      a.preview,
      a.workspace_paths_json,
      a.parent_source_id,
      a.message_count,
      a.started_at,
      a.last_activity_at,
      a.imported_at,
      a.repo_id,
      r.display_name,
      r.project_id,
      p.name,
      a.continued_session_id,
      CASE WHEN TRIM(a.handoff_summary) != '' THEN 1 ELSE 0 END,
      a.folder_id,
      r.environment_id,
      s.environment_id
    FROM agent_conversations a
    LEFT JOIN project_repos r ON r.id = a.repo_id
    LEFT JOIN projects p ON p.id = r.project_id
    LEFT JOIN chat_session_index s ON s.session_id = a.continued_session_id
";

fn get_detail_sync_for_env(
    conn: &Connection,
    id: &str,
    active_env_id: Option<&str>,
) -> Result<AgentConversationDetail, String> {
    let sql = "SELECT
           a.id, a.source, a.source_id, a.title, a.preview,
           a.workspace_paths_json, a.parent_source_id, a.message_count,
           a.started_at, a.last_activity_at, a.imported_at,
           a.repo_id, r.display_name, r.project_id, p.name,
           a.continued_session_id,
           CASE WHEN TRIM(a.handoff_summary) != '' THEN 1 ELSE 0 END,
           a.folder_id,
           r.environment_id,
           s.environment_id,
           a.messages_json, a.handoff_summary
         FROM agent_conversations a
         LEFT JOIN project_repos r ON r.id = a.repo_id
         LEFT JOIN projects p ON p.id = r.project_id
         LEFT JOIN chat_session_index s ON s.session_id = a.continued_session_id
         WHERE a.id = ?1";
    conn.query_row(sql, params![id], |r| {
        let mut summary = map_summary_row(r)?;
        let repo_env: Option<String> = r.get(18)?;
        let session_env: Option<String> = r.get(19)?;
        if let Some(env_id) = active_env_id {
            if let Some(re) = repo_env.as_deref()
                && re != env_id
            {
                mask_cross_env_link_fields(&mut summary);
            }
            if let Some(se) = session_env.as_deref()
                && se != env_id
            {
                summary.continued_session_id = None;
            }
        }
        let messages_raw: String = r.get(20)?;
        let handoff_summary: String = r.get(21)?;
        let messages: Vec<AgentMessage> = serde_json::from_str(&messages_raw).unwrap_or_default();
        Ok(AgentConversationDetail {
            summary,
            messages,
            handoff_summary,
        })
    })
    .optional()
    .map_err(|e| format!("查詢外部對話詳情失敗：{}", e))?
    .ok_or_else(|| format!("找不到外部對話：{}", id))
}

fn get_detail_sync(conn: &Connection, id: &str) -> Result<AgentConversationDetail, String> {
    get_detail_sync_for_env(conn, id, None)
}

fn load_repo_sync(
    conn: &Connection,
    repo_id: &str,
) -> Result<(ProjectRepo, Option<String>, String), String> {
    conn.query_row(
        "SELECT r.id, r.project_id, r.display_name, r.storage_mode, r.local_path,
                r.remote_name, r.remote_url, r.remote_history_json, r.default_branch,
                r.created_at, r.updated_at, p.name, r.environment_id
         FROM project_repos r
         LEFT JOIN projects p ON p.id = r.project_id
         WHERE r.id = ?1",
        params![repo_id],
        |r| {
            let mode_raw: String = r.get(3)?;
            let history_raw: String = r.get(7)?;
            let storage_mode = if mode_raw.eq_ignore_ascii_case("managed") {
                RepoStorageMode::Managed
            } else {
                RepoStorageMode::Linked
            };
            Ok((
                ProjectRepo {
                    id: r.get(0)?,
                    project_id: r.get(1)?,
                    display_name: r.get(2)?,
                    storage_mode,
                    local_path: r.get(4)?,
                    remote_name: r.get(5)?,
                    remote_url: r.get(6)?,
                    remote_history: serde_json::from_str(&history_raw).unwrap_or_default(),
                    default_branch: r.get(8)?,
                    created_at: r.get::<_, i64>(9)?.max(0) as u64,
                    updated_at: r.get::<_, i64>(10)?.max(0) as u64,
                },
                r.get(11)?,
                r.get(12)?,
            ))
        },
    )
    .optional()
    .map_err(|e| format!("查詢儲存庫失敗：{}", e))?
    .ok_or_else(|| format!("找不到儲存庫：{}", repo_id))
}

fn link_targets_for_paths(
    conn: &Connection,
    workspace_paths: &[String],
    active_env_id: Option<&str>,
) -> Result<Vec<AgentLinkTarget>, String> {
    let sql = if active_env_id.is_some() {
        "SELECT r.id, r.project_id, r.display_name, r.storage_mode, r.local_path,
                r.remote_name, r.remote_url, r.remote_history_json, r.default_branch,
                r.created_at, r.updated_at, p.name
         FROM project_repos r
         LEFT JOIN projects p ON p.id = r.project_id
         WHERE r.environment_id = ?1
         ORDER BY r.updated_at DESC"
    } else {
        "SELECT r.id, r.project_id, r.display_name, r.storage_mode, r.local_path,
                r.remote_name, r.remote_url, r.remote_history_json, r.default_branch,
                r.created_at, r.updated_at, p.name
         FROM project_repos r
         LEFT JOIN projects p ON p.id = r.project_id
         ORDER BY r.updated_at DESC"
    };
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("查詢儲存庫清單失敗：{}", e))?;

    let map_row = |r: &Row<'_>| {
        let mode_raw: String = r.get(3)?;
        let history_raw: String = r.get(7)?;
        let storage_mode = if mode_raw.eq_ignore_ascii_case("managed") {
            RepoStorageMode::Managed
        } else {
            RepoStorageMode::Linked
        };
        Ok((
            ProjectRepo {
                id: r.get(0)?,
                project_id: r.get(1)?,
                display_name: r.get(2)?,
                storage_mode,
                local_path: r.get(4)?,
                remote_name: r.get(5)?,
                remote_url: r.get(6)?,
                remote_history: serde_json::from_str(&history_raw).unwrap_or_default(),
                default_branch: r.get(8)?,
                created_at: r.get::<_, i64>(9)?.max(0) as u64,
                updated_at: r.get::<_, i64>(10)?.max(0) as u64,
            },
            r.get::<_, Option<String>>(11)?,
        ))
    };

    let rows = match active_env_id {
        Some(env_id) => stmt.query_map(params![env_id], map_row),
        None => stmt.query_map([], map_row),
    }
    .and_then(|iter| iter.collect::<Result<Vec<_>, _>>())
    .map_err(|e| format!("讀取儲存庫清單失敗：{}", e))?;

    let mut targets = Vec::new();
    for (repo, project_name) in rows {
        let match_kind =
            path_match_kind(workspace_paths, &repo.local_path).map(ToString::to_string);
        targets.push(AgentLinkTarget {
            repo,
            project_name,
            match_kind,
        });
    }

    targets.sort_by(|a, b| {
        match_rank(a.match_kind.as_deref())
            .cmp(&match_rank(b.match_kind.as_deref()))
            .then_with(|| b.repo.updated_at.cmp(&a.repo.updated_at))
    });
    Ok(targets)
}

impl ChatStore {
    /// 掃描指定來源目錄中的外部對話候選項（只讀）。
    pub async fn scan_agent_source(
        &self,
        source: Option<String>,
        source_dir: String,
    ) -> Result<AgentImportScan, String> {
        let source_key = normalize_agent_source(source.as_deref())?;
        let existing_sizes: HashMap<String, u64> = self
            .run_db(move |conn| {
                let mut stmt = conn
                    .prepare(
                        "SELECT source_id, source_size FROM agent_conversations WHERE source = ?1",
                    )
                    .map_err(|e| format!("查詢已匯入對話大小失敗：{}", e))?;
                let rows = stmt
                    .query_map(params![source_key], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?.max(0) as u64))
                    })
                    .map_err(|e| format!("讀取已匯入對話失敗：{}", e))?;
                let mut out = HashMap::new();
                for item in rows.flatten() {
                    out.insert(item.0, item.1);
                }
                Ok(out)
            })
            .await?;

        tokio::task::spawn_blocking(move || {
            let trimmed = source_dir.trim().to_string();
            if trimmed.is_empty() {
                return Err(format!(
                    "請先指定 {} 資料夾路徑",
                    agent_source_label(source_key)
                ));
            }
            let root = PathBuf::from(&trimmed);
            let mut candidates = Vec::new();
            let warning: Option<String>;

            if source_key == SOURCE_ANTIGRAVITY {
                let brain_dir = root.join("brain");
                let conv_dir = root.join("conversations");
                let summaries_db = root.join("conversation_summaries.db");
                if !brain_dir.is_dir() && !conv_dir.is_dir() && !summaries_db.is_file() {
                    return Err(format!("找不到對話目錄：{}", root.display()));
                }

                let (summaries, warn) = read_summaries(&root);
                warning = warn;
                let all_ids = collect_candidate_ids(&root, &summaries);

                for source_id in all_ids {
                    let summary = summaries.get(&source_id);
                    let Some((source_kind, size, mtime_ms)) =
                        resolve_source_kind(&root, &source_id, summary)
                    else {
                        continue;
                    };
                    let title = resolve_candidate_title(summary, &source_kind, &source_id);
                    let workspace_paths = summary
                        .map(|s| s.workspace_paths.clone())
                        .unwrap_or_default();
                    let is_subagent = summary.is_some_and(|s| {
                        !s.parent_conversation_id.trim().is_empty() || s.nesting_depth > 0
                    });
                    let last_activity_at = summary
                        .map(|s| s.last_modified_ms)
                        .filter(|&ms| ms > 0)
                        .unwrap_or(mtime_ms);
                    let (already_imported, needs_update) = match existing_sizes.get(&source_id) {
                        Some(&prev_size) => (true, prev_size != size),
                        None => (false, false),
                    };

                    candidates.push(AgentImportCandidate {
                        source_id,
                        title,
                        workspace_paths,
                        last_activity_at,
                        size,
                        is_subagent,
                        already_imported,
                        needs_update,
                        source_kind: source_kind.as_str().to_string(),
                    });
                }
            } else {
                let (items, warn) = match source_key {
                    SOURCE_OPENCODE => crate::agent_sources::scan_opencode(&root)?,
                    SOURCE_CLAUDE_CODE => crate::agent_sources::scan_claude_code(&root)?,
                    SOURCE_COPILOT_VSCODE => crate::agent_sources::scan_copilot_vscode(&root)?,
                    SOURCE_COPILOT_CLI => crate::agent_sources::scan_copilot_cli(&root)?,
                    _ => unreachable!(),
                };
                warning = warn;
                for item in items {
                    let (already_imported, needs_update) = match existing_sizes.get(&item.source_id)
                    {
                        Some(&prev_size) => (true, prev_size != item.size),
                        None => (false, false),
                    };
                    candidates.push(AgentImportCandidate {
                        source_id: item.source_id,
                        title: item.title,
                        workspace_paths: item.workspace_paths,
                        last_activity_at: item.last_activity_at,
                        size: item.size,
                        is_subagent: item.is_subagent,
                        already_imported,
                        needs_update,
                        source_kind: item.source_kind,
                    });
                }
            }

            candidates.sort_by_key(|a| std::cmp::Reverse(a.last_activity_at));
            Ok(AgentImportScan {
                source: source_key.to_string(),
                source_dir: trimmed,
                candidates,
                warning,
            })
        })
        .await
        .map_err(|e| format!("掃描外部對話工作執行緒異常：{}", e))?
    }

    /// 匯入或更新指定的外部對話（可選指定歸入的資料夾 `folder_id`；`force` 為 true 時略過大小比對強制重新解析）。
    pub async fn import_agent_conversations(
        &self,
        source: Option<String>,
        source_dir: String,
        source_ids: Vec<String>,
        folder_id: Option<String>,
        force: bool,
    ) -> Result<AgentImportResult, String> {
        let source_key = normalize_agent_source(source.as_deref())?;
        let clean_folder = folder_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let folder_check = clean_folder.clone();
        let existing_sizes: HashMap<String, u64> = self
            .run_db(move |conn| {
                if let Some(ref fid) = folder_check {
                    let exists: i64 = conn
                        .query_row(
                            "SELECT COUNT(*) FROM agent_folders WHERE id = ?1",
                            params![fid],
                            |r| r.get(0),
                        )
                        .map_err(|e| format!("檢查目標資料夾失敗：{}", e))?;
                    if exists == 0 {
                        return Err(format!("找不到目標資料夾：{}", fid));
                    }
                }
                let mut stmt = conn
                    .prepare(
                        "SELECT source_id, source_size FROM agent_conversations WHERE source = ?1",
                    )
                    .map_err(|e| format!("查詢已匯入對話大小失敗：{}", e))?;
                let rows = stmt
                    .query_map(params![source_key], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?.max(0) as u64))
                    })
                    .map_err(|e| format!("讀取已匯入對話失敗：{}", e))?;
                let mut out = HashMap::new();
                for item in rows.flatten() {
                    out.insert(item.0, item.1);
                }
                Ok(out)
            })
            .await?;

        struct PreparedImport {
            source_id: String,
            title: String,
            preview: String,
            workspace_paths_json: String,
            parent_source_id: String,
            message_count: usize,
            source_step_count: usize,
            source_size: u64,
            started_at: u64,
            last_activity_at: u64,
            messages_json: String,
            handoff_summary: String,
            is_update: bool,
        }

        let media_root = self.agent_media_dir();
        let (prepared, unchanged, failed) = tokio::task::spawn_blocking(move || {
            let root = PathBuf::from(source_dir.trim());
            let mut prepared = Vec::new();
            let mut unchanged = 0usize;
            let mut failed = Vec::new();
            let empty_sizes: HashMap<String, u64> = HashMap::new();
            let check_sizes = if force { &empty_sizes } else { &existing_sizes };

            if source_key == SOURCE_ANTIGRAVITY {
                let (summaries, _) = read_summaries(&root);
                for raw_id in source_ids {
                    let source_id = raw_id.trim().to_string();
                    if !is_valid_uuid(&source_id) {
                        failed.push(format!("{}: 無效的對話識別碼格式", source_id));
                        continue;
                    }
                    let summary = summaries.get(&source_id);
                    let Some((source_kind, size, mtime_ms)) =
                        resolve_source_kind(&root, &source_id, summary)
                    else {
                        failed.push(format!("{}: 找不到對話紀錄檔", source_id));
                        continue;
                    };
                    let is_update = match existing_sizes.get(&source_id) {
                        Some(&prev_size) if !force && prev_size == size => {
                            unchanged += 1;
                            continue;
                        }
                        Some(_) => true,
                        None => false,
                    };

                    let parsed = match &source_kind {
                        SourceKind::Transcript(path) => match File::open(path) {
                            Ok(f) => parse_transcript(BufReader::new(f), &source_id),
                            Err(e) => {
                                failed.push(format!("{}: 無法開啟對話檔（{}）", source_id, e));
                                continue;
                            }
                        },
                        SourceKind::ConvDb(db_path) => match parse_conv_db_file(db_path, &source_id)
                        {
                            Ok(p) => p,
                            Err(e) => {
                                failed.push(format!("{}: {}", source_id, e));
                                continue;
                            }
                        },
                        SourceKind::FtsFallback => {
                            let fallback_ts =
                                summary.map(|s| s.last_modified_ms).unwrap_or(mtime_ms);
                            match read_fts_messages(&root, &source_id, fallback_ts) {
                                Ok(p) => p,
                                Err(e) => {
                                    failed.push(format!("{}: {}", source_id, e));
                                    continue;
                                }
                            }
                        }
                    };
                    let title = resolve_candidate_title(summary, &source_kind, &source_id);
                    let preview_source = parsed
                        .messages
                        .iter()
                        .rev()
                        .find(|m| !m.content.trim().is_empty())
                        .map(|m| m.content.as_str())
                        .unwrap_or("");
                    let preview = compact_preview(preview_source);
                    let workspace_paths = summary
                        .map(|s| s.workspace_paths.clone())
                        .unwrap_or_default();
                    let workspace_paths_json =
                        serde_json::to_string(&workspace_paths).unwrap_or_else(|_| "[]".to_string());
                    let parent_source_id = summary
                        .map(|s| s.parent_conversation_id.clone())
                        .unwrap_or_default();
                    let last_activity_at = if parsed.last_activity_at > 0 {
                        parsed.last_activity_at
                    } else {
                        summary
                            .map(|s| s.last_modified_ms)
                            .filter(|&ms| ms > 0)
                            .unwrap_or(mtime_ms)
                    };
                    let started_at = if parsed.started_at > 0 {
                        parsed.started_at
                    } else {
                        last_activity_at
                    };
                    let source_step_count = parsed
                        .step_count
                        .max(summary.map(|s| s.step_count).unwrap_or(0));
                    let messages_json = match serde_json::to_string(&parsed.messages) {
                        Ok(j) => j,
                        Err(e) => {
                            failed.push(format!("{}: 序列化訊息失敗（{}）", source_id, e));
                            continue;
                        }
                    };

                    prepared.push(PreparedImport {
                        source_id,
                        title,
                        preview,
                        workspace_paths_json,
                        parent_source_id,
                        message_count: parsed.messages.len(),
                        source_step_count,
                        source_size: size,
                        started_at,
                        last_activity_at,
                        messages_json,
                        handoff_summary: parsed.handoff_summary,
                        is_update,
                    });
                }
            } else {
                let (items, unch, fails) = match source_key {
                    SOURCE_OPENCODE => {
                        crate::agent_sources::import_opencode_batch(&root, &source_ids, check_sizes)
                    }
                    SOURCE_CLAUDE_CODE => {
                        crate::agent_sources::import_claude_code_batch(
                            &root,
                            &source_ids,
                            check_sizes,
                            &media_root,
                        )
                    }
                    SOURCE_COPILOT_VSCODE => {
                        crate::agent_sources::import_copilot_vscode_batch(
                            &root,
                            &source_ids,
                            check_sizes,
                        )
                    }
                    SOURCE_COPILOT_CLI => {
                        crate::agent_sources::import_copilot_cli_batch(
                            &root,
                            &source_ids,
                            check_sizes,
                        )
                    }
                    _ => unreachable!(),
                };
                unchanged = unch;
                failed = fails;
                for item in items {
                    let is_update = existing_sizes.contains_key(&item.source_id);
                    let preview_source = item
                        .parsed
                        .messages
                        .iter()
                        .rev()
                        .find(|m| !m.content.trim().is_empty())
                        .map(|m| m.content.as_str())
                        .unwrap_or("");
                    let preview = compact_preview(preview_source);
                    let workspace_paths_json = serde_json::to_string(&item.workspace_paths)
                        .unwrap_or_else(|_| "[]".to_string());
                    let last_activity_at = if item.parsed.last_activity_at > 0 {
                        item.parsed.last_activity_at
                    } else {
                        item.fallback_last_activity_at
                    };
                    let started_at = if item.parsed.started_at > 0 {
                        item.parsed.started_at
                    } else {
                        last_activity_at
                    };
                    let messages_json = match serde_json::to_string(&item.parsed.messages) {
                        Ok(j) => j,
                        Err(e) => {
                            failed.push(format!("{}: 序列化訊息失敗（{}）", item.source_id, e));
                            continue;
                        }
                    };
                    prepared.push(PreparedImport {
                        source_id: item.source_id,
                        title: item.title,
                        preview,
                        workspace_paths_json,
                        parent_source_id: item.parent_source_id,
                        message_count: item.parsed.messages.len(),
                        source_step_count: item.parsed.step_count,
                        source_size: item.size,
                        started_at,
                        last_activity_at,
                        messages_json,
                        handoff_summary: item.parsed.handoff_summary,
                        is_update,
                    });
                }
            }

            (prepared, unchanged, failed)
        })
        .await
        .map_err(|e| format!("匯入外部對話工作執行緒異常：{}", e))?;

        let (imported, updated) = self
            .run_db(move |conn| {
                let now = now_unix_millis() as i64;
                let tx = conn
                    .transaction()
                    .map_err(|e| format!("開啟匯入交易失敗：{}", e))?;
                let mut imported = 0usize;
                let mut updated = 0usize;

                for item in prepared {
                    let id = next_id("agconv");
                    tx.execute(
                        "INSERT INTO agent_conversations (
                           id, source, source_id, title, preview, workspace_paths_json,
                           parent_source_id, message_count, source_step_count, source_size,
                           started_at, last_activity_at, imported_at, messages_json, handoff_summary,
                           folder_id
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
                         ON CONFLICT(source, source_id) DO UPDATE SET
                           title = excluded.title,
                           preview = excluded.preview,
                           workspace_paths_json = excluded.workspace_paths_json,
                           parent_source_id = excluded.parent_source_id,
                           message_count = excluded.message_count,
                           source_step_count = excluded.source_step_count,
                           source_size = excluded.source_size,
                           started_at = excluded.started_at,
                           last_activity_at = excluded.last_activity_at,
                           imported_at = excluded.imported_at,
                           messages_json = excluded.messages_json,
                           handoff_summary = excluded.handoff_summary,
                           folder_id = COALESCE(agent_conversations.folder_id, excluded.folder_id)",
                        params![
                            id,
                            source_key,
                            item.source_id,
                            item.title,
                            item.preview,
                            item.workspace_paths_json,
                            item.parent_source_id,
                            item.message_count as i64,
                            item.source_step_count as i64,
                            item.source_size as i64,
                            item.started_at as i64,
                            item.last_activity_at as i64,
                            now,
                            item.messages_json,
                            item.handoff_summary,
                            clean_folder,
                        ],
                    )
                    .map_err(|e| format!("寫入外部對話失敗：{}", e))?;
                    if item.is_update {
                        updated += 1;
                    } else {
                        imported += 1;
                    }
                }

                tx.commit()
                    .map_err(|e| format!("提交匯入交易失敗：{}", e))?;
                Ok((imported, updated))
            })
            .await?;

        Ok(AgentImportResult {
            imported,
            updated,
            unchanged,
            failed,
        })
    }

    // ── 外部對話樹狀分類資料夾 CRUD ──

    pub async fn list_agent_folders(&self) -> Result<Vec<AgentFolder>, String> {
        self.run_db(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, parent_id, name, sort_order, created_at, updated_at
                     FROM agent_folders
                     ORDER BY sort_order ASC, LOWER(name) ASC, created_at ASC",
                )
                .map_err(|e| format!("查詢資料夾清單失敗：{}", e))?;
            let rows = stmt
                .query_map([], map_folder_row)
                .map_err(|e| format!("讀取資料夾清單失敗：{}", e))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| format!("解析資料夾資料失敗：{}", e))?);
            }
            Ok(out)
        })
        .await
    }

    pub async fn create_agent_folder(
        &self,
        name: String,
        parent_id: Option<String>,
    ) -> Result<AgentFolder, String> {
        self.run_db(move |conn| {
            let clean_name = name.trim().to_string();
            if clean_name.is_empty() {
                return Err("資料夾名稱不可為空白".to_string());
            }
            let clean_parent = parent_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            if let Some(ref pid) = clean_parent {
                let exists: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM agent_folders WHERE id = ?1",
                        params![pid],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("檢查上層資料夾失敗：{}", e))?;
                if exists == 0 {
                    return Err(format!("找不到上層資料夾：{}", pid));
                }
            }
            let next_order: i64 = conn
                .query_row(
                    "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM agent_folders WHERE parent_id IS ?1",
                    params![clean_parent],
                    |r| r.get(0),
                )
                .map_err(|e| format!("計算資料夾排序失敗：{}", e))?;
            let id = next_id("agfld");
            let now = now_unix_millis();
            conn.execute(
                "INSERT INTO agent_folders (id, parent_id, name, sort_order, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
                params![id, clean_parent, clean_name, next_order, now as i64],
            )
            .map_err(|e| format!("建立資料夾失敗：{}", e))?;
            Ok(AgentFolder {
                id,
                parent_id: clean_parent,
                name: clean_name,
                sort_order: next_order,
                created_at: now,
                updated_at: now,
            })
        })
        .await
    }

    pub async fn rename_agent_folder(&self, id: String, name: String) -> Result<AgentFolder, String> {
        self.run_db(move |conn| {
            let clean_name = name.trim().to_string();
            if clean_name.is_empty() {
                return Err("資料夾名稱不可為空白".to_string());
            }
            let now = now_unix_millis() as i64;
            let affected = conn
                .execute(
                    "UPDATE agent_folders SET name = ?1, updated_at = ?2 WHERE id = ?3",
                    params![clean_name, now, &id],
                )
                .map_err(|e| format!("重新命名資料夾失敗：{}", e))?;
            if affected == 0 {
                return Err(format!("找不到資料夾：{}", id));
            }
            conn.query_row(
                "SELECT id, parent_id, name, sort_order, created_at, updated_at
                 FROM agent_folders WHERE id = ?1",
                params![&id],
                map_folder_row,
            )
            .map_err(|e| format!("讀取更新後的資料夾失敗：{}", e))
        })
        .await
    }

    pub async fn move_agent_folder(
        &self,
        id: String,
        parent_id: Option<String>,
    ) -> Result<AgentFolder, String> {
        self.run_db(move |conn| {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM agent_folders WHERE id = ?1",
                    params![&id],
                    |r| r.get(0),
                )
                .map_err(|e| format!("檢查資料夾失敗：{}", e))?;
            if exists == 0 {
                return Err(format!("找不到資料夾：{}", id));
            }
            let clean_parent = parent_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            if let Some(ref pid) = clean_parent {
                if pid == &id {
                    return Err("無法將資料夾移動到自身或子資料夾下".to_string());
                }
                let mut cursor = Some(pid.clone());
                let mut depth = 0usize;
                while let Some(curr) = cursor {
                    depth += 1;
                    if depth > 256 {
                        return Err("偵測到異常的資料夾層級循環".to_string());
                    }
                    if curr == id {
                        return Err("無法將資料夾移動到自身或子資料夾下".to_string());
                    }
                    let next_parent: Option<Option<String>> = conn
                        .query_row(
                            "SELECT parent_id FROM agent_folders WHERE id = ?1",
                            params![&curr],
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(|e| format!("檢查目標資料夾層級失敗：{}", e))?;
                    match next_parent {
                        None => return Err(format!("找不到目標上層資料夾：{}", pid)),
                        Some(p) => cursor = p,
                    }
                }
            }
            let next_order: i64 = conn
                .query_row(
                    "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM agent_folders WHERE parent_id IS ?1",
                    params![clean_parent],
                    |r| r.get(0),
                )
                .map_err(|e| format!("計算資料夾排序失敗：{}", e))?;
            let now = now_unix_millis() as i64;
            conn.execute(
                "UPDATE agent_folders SET parent_id = ?1, sort_order = ?2, updated_at = ?3 WHERE id = ?4",
                params![clean_parent, next_order, now, &id],
            )
            .map_err(|e| format!("移動資料夾失敗：{}", e))?;
            conn.query_row(
                "SELECT id, parent_id, name, sort_order, created_at, updated_at
                 FROM agent_folders WHERE id = ?1",
                params![&id],
                map_folder_row,
            )
            .map_err(|e| format!("讀取移動後的資料夾失敗：{}", e))
        })
        .await
    }

    pub async fn delete_agent_folder(&self, id: String) -> Result<(), String> {
        self.run_db(move |conn| {
            conn.execute("DELETE FROM agent_folders WHERE id = ?1", params![&id])
                .map_err(|e| format!("刪除資料夾失敗：{}", e))?;
            Ok(())
        })
        .await
    }

    pub async fn move_agent_conversations(
        &self,
        ids: Vec<String>,
        folder_id: Option<String>,
    ) -> Result<usize, String> {
        self.run_db(move |conn| {
            let clean_folder = folder_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            if let Some(ref fid) = clean_folder {
                let exists: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM agent_folders WHERE id = ?1",
                        params![fid],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("檢查目標資料夾失敗：{}", e))?;
                if exists == 0 {
                    return Err(format!("找不到目標資料夾：{}", fid));
                }
            }
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟移動對話交易失敗：{}", e))?;
            let mut moved = 0usize;
            for cid in ids {
                let affected = tx
                    .execute(
                        "UPDATE agent_conversations SET folder_id = ?1 WHERE id = ?2",
                        params![clean_folder, &cid],
                    )
                    .map_err(|e| format!("移動外部對話失敗：{}", e))?;
                moved += affected;
            }
            tx.commit()
                .map_err(|e| format!("提交移動對話交易失敗：{}", e))?;
            Ok(moved)
        })
        .await
    }

    pub async fn list_agent_conversations(
        &self,
        query: Option<String>,
        linked: Option<bool>,
        include_subagents: bool,
    ) -> Result<Vec<AgentConversationSummary>, String> {
        self.list_agent_conversations_for_env(query, linked, include_subagents, None, None)
            .await
    }

    pub async fn list_agent_conversations_for_env(
        &self,
        query: Option<String>,
        linked: Option<bool>,
        include_subagents: bool,
        active_env_id: Option<String>,
        source: Option<String>,
    ) -> Result<Vec<AgentConversationSummary>, String> {
        let source_filter = match source.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(s) => Some(normalize_agent_source(Some(s))?.to_string()),
            None => None,
        };
        self.run_db(move |conn| {
            let pattern = query
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|q| escape_like_pattern(&q.to_lowercase()));
            let linked_filter: Option<i64> = linked.map(i64::from);

            let sql = format!(
                "{}
                 WHERE (?1 IS NULL
                        OR LOWER(a.title) LIKE ?1 ESCAPE '\\'
                        OR LOWER(a.preview) LIKE ?1 ESCAPE '\\'
                        OR LOWER(a.workspace_paths_json) LIKE ?1 ESCAPE '\\'
                        OR LOWER(a.messages_json) LIKE ?1 ESCAPE '\\')
                   AND (?2 IS NULL
                        OR (?2 = 1 AND a.repo_id IS NOT NULL AND (?4 IS NULL OR r.environment_id = ?4))
                        OR (?2 = 0 AND (a.repo_id IS NULL OR (?4 IS NOT NULL AND COALESCE(r.environment_id, '') != ?4))))
                   AND (?3 = 1 OR TRIM(a.parent_source_id) = '')
                   AND (?5 IS NULL OR a.source = ?5)
                 ORDER BY a.last_activity_at DESC",
                SUMMARY_SELECT
            );
            let mut stmt = conn
                .prepare(&sql)
                .map_err(|e| format!("查詢外部對話清單失敗：{}", e))?;
            let rows = stmt
                .query_map(
                    params![
                        pattern,
                        linked_filter,
                        i64::from(include_subagents),
                        active_env_id.as_deref(),
                        source_filter
                    ],
                    |r| {
                        let mut summary = map_summary_row(r)?;
                        let repo_env: Option<String> = r.get(18)?;
                        let session_env: Option<String> = r.get(19)?;
                        if let Some(env_id) = active_env_id.as_deref() {
                            if let Some(re) = repo_env.as_deref()
                                && re != env_id
                            {
                                mask_cross_env_link_fields(&mut summary);
                            }
                            if let Some(se) = session_env.as_deref()
                                && se != env_id
                            {
                                summary.continued_session_id = None;
                            }
                        }
                        Ok(summary)
                    },
                )
                .map_err(|e| format!("讀取外部對話清單失敗：{}", e))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| format!("解析外部對話摘要失敗：{}", e))?);
            }
            Ok(out)
        })
        .await
    }

    pub async fn get_agent_conversation(
        &self,
        id: String,
    ) -> Result<AgentConversationDetail, String> {
        self.get_agent_conversation_for_env(id, None).await
    }

    pub async fn get_agent_conversation_for_env(
        &self,
        id: String,
        active_env_id: Option<String>,
    ) -> Result<AgentConversationDetail, String> {
        self.run_db(move |conn| get_detail_sync_for_env(conn, &id, active_env_id.as_deref()))
            .await
    }

    /// 讀取外部對話匯入的內嵌圖片位元組。
    pub async fn read_agent_media(&self, media_id: String) -> Result<Vec<u8>, String> {
        let (folder, filename) = validate_agent_media_id(&media_id)?;
        let path = self.agent_media_dir().join(folder).join(filename);
        tokio::task::spawn_blocking(move || {
            std::fs::read(&path).map_err(|e| format!("讀取外部對話圖片失敗：{}", e))
        })
        .await
        .map_err(|e| format!("讀取外部對話圖片工作執行緒異常：{}", e))?
    }

    pub async fn delete_agent_conversation(&self, id: String) -> Result<(), String> {
        let media_root = self.agent_media_dir();
        let removed_key: Option<(String, String)> = self
            .run_db(move |conn| {
                let key: Option<(String, String)> = conn
                    .query_row(
                        "SELECT source, source_id FROM agent_conversations WHERE id = ?1",
                        params![&id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()
                    .map_err(|e| format!("查詢外部對話失敗：{}", e))?;
                conn.execute("DELETE FROM agent_conversations WHERE id = ?1", params![&id])
                    .map_err(|e| format!("刪除外部對話失敗：{}", e))?;
                Ok(key)
            })
            .await?;
        if let Some((source, source_id)) = removed_key {
            let dir = media_root.join(agent_media_folder_name(&source, &source_id));
            let _ = tokio::task::spawn_blocking(move || {
                if dir.is_dir() {
                    let _ = std::fs::remove_dir_all(&dir);
                }
            })
            .await;
        }
        Ok(())
    }

    /// 批次刪除多筆已匯入的外部對話（不影響原始工具檔案，並一併清理內嵌圖片快取）。
    pub async fn delete_agent_conversations(&self, ids: Vec<String>) -> Result<usize, String> {
        let media_root = self.agent_media_dir();
        let (deleted, removed_keys): (usize, Vec<(String, String)>) = self
            .run_db(move |conn| {
                let tx = conn
                    .transaction()
                    .map_err(|e| format!("開啟批次刪除交易失敗：{}", e))?;
                let mut deleted = 0usize;
                let mut keys = Vec::new();
                for id in ids {
                    if let Ok(Some(key)) = tx
                        .query_row(
                            "SELECT source, source_id FROM agent_conversations WHERE id = ?1",
                            params![&id],
                            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                        )
                        .optional()
                    {
                        keys.push(key);
                    }
                    deleted += tx
                        .execute("DELETE FROM agent_conversations WHERE id = ?1", params![&id])
                        .map_err(|e| format!("刪除外部對話失敗：{}", e))?;
                }
                tx.commit()
                    .map_err(|e| format!("提交批次刪除交易失敗：{}", e))?;
                Ok((deleted, keys))
            })
            .await?;
        if !removed_keys.is_empty() {
            let _ = tokio::task::spawn_blocking(move || {
                for (source, source_id) in removed_keys {
                    let dir = media_root.join(agent_media_folder_name(&source, &source_id));
                    if dir.is_dir() {
                        let _ = std::fs::remove_dir_all(&dir);
                    }
                }
            })
            .await;
        }
        Ok(deleted)
    }

    pub async fn link_agent_conversation(
        &self,
        id: String,
        repo_id: Option<String>,
    ) -> Result<AgentConversationSummary, String> {
        self.run_db(move |conn| {
            let clean_repo = repo_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            if let Some(ref rid) = clean_repo {
                let exists: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM project_repos WHERE id = ?1",
                        params![rid],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("檢查儲存庫失敗：{}", e))?;
                if exists == 0 {
                    return Err(format!("找不到儲存庫：{}", rid));
                }
            }
            let linked_at = clean_repo.as_ref().map(|_| now_unix_millis() as i64);
            let affected = conn
                .execute(
                    "UPDATE agent_conversations SET repo_id = ?1, linked_at = ?2 WHERE id = ?3",
                    params![clean_repo, linked_at, &id],
                )
                .map_err(|e| format!("更新配對狀態失敗：{}", e))?;
            if affected == 0 {
                return Err(format!("找不到外部對話：{}", id));
            }
            Ok(get_detail_sync(conn, &id)?.summary)
        })
        .await
    }

    /// 批次配對或取消配對多筆外部對話至指定儲存庫。
    pub async fn link_agent_conversations(
        &self,
        ids: Vec<String>,
        repo_id: Option<String>,
    ) -> Result<usize, String> {
        self.run_db(move |conn| {
            let clean_repo = repo_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            if let Some(ref rid) = clean_repo {
                let exists: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM project_repos WHERE id = ?1",
                        params![rid],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("檢查儲存庫失敗：{}", e))?;
                if exists == 0 {
                    return Err(format!("找不到儲存庫：{}", rid));
                }
            }
            let linked_at = clean_repo.as_ref().map(|_| now_unix_millis() as i64);
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟批次配對交易失敗：{}", e))?;
            let mut updated = 0usize;
            for id in ids {
                updated += tx
                    .execute(
                        "UPDATE agent_conversations SET repo_id = ?1, linked_at = ?2 WHERE id = ?3",
                        params![clean_repo, linked_at, &id],
                    )
                    .map_err(|e| format!("批次更新配對狀態失敗：{}", e))?;
            }
            tx.commit()
                .map_err(|e| format!("提交批次配對交易失敗：{}", e))?;
            Ok(updated)
        })
        .await
    }

    pub async fn agent_link_targets(&self, id: String) -> Result<Vec<AgentLinkTarget>, String> {
        self.agent_link_targets_for_env(id, None).await
    }

    pub async fn agent_link_targets_for_env(
        &self,
        id: String,
        active_env_id: Option<String>,
    ) -> Result<Vec<AgentLinkTarget>, String> {
        self.run_db(move |conn| {
            let detail = get_detail_sync_for_env(conn, &id, active_env_id.as_deref())?;
            link_targets_for_paths(conn, &detail.summary.workspace_paths, active_env_id.as_deref())
        })
        .await
    }

    /// 彙整多筆對話的工作區路徑，提供批次配對時的儲存庫建議清單。
    pub async fn agent_batch_link_targets(
        &self,
        ids: Vec<String>,
    ) -> Result<Vec<AgentLinkTarget>, String> {
        self.agent_batch_link_targets_for_env(ids, None).await
    }

    pub async fn agent_batch_link_targets_for_env(
        &self,
        ids: Vec<String>,
        active_env_id: Option<String>,
    ) -> Result<Vec<AgentLinkTarget>, String> {
        self.run_db(move |conn| {
            let mut seen = HashSet::new();
            let mut merged_paths = Vec::new();
            for id in ids {
                let ws_raw: Option<String> = conn
                    .query_row(
                        "SELECT workspace_paths_json FROM agent_conversations WHERE id = ?1",
                        params![&id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("查詢外部對話工作區失敗：{}", e))?;
                if let Some(raw) = ws_raw {
                    let paths: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
                    for p in paths {
                        if seen.insert(p.to_lowercase()) {
                            merged_paths.push(p);
                        }
                    }
                }
            }
            link_targets_for_paths(conn, &merged_paths, active_env_id.as_deref())
        })
        .await
    }

    pub async fn agent_handoff(
        &self,
        id: String,
        budget_chars: Option<usize>,
    ) -> Result<String, String> {
        let budget = budget_chars.unwrap_or(DEFAULT_HANDOFF_BUDGET_CHARS);
        self.run_db(move |conn| {
            let detail = get_detail_sync(conn, &id)?;
            let (repo_name, repo_path) = if let Some(ref rid) = detail.summary.repo_id {
                match load_repo_sync(conn, rid) {
                    Ok((repo, _, _)) => (repo.display_name, repo.local_path),
                    Err(_) => ("尚未配對".to_string(), "尚未配對".to_string()),
                }
            } else {
                ("尚未配對".to_string(), "尚未配對".to_string())
            };
            Ok(build_handoff(&detail, &repo_name, &repo_path, budget))
        })
        .await
    }

    pub async fn continue_agent_conversation(
        &self,
        id: String,
        budget_chars: Option<usize>,
    ) -> Result<AgentContinueResult, String> {
        let budget = budget_chars.unwrap_or(DEFAULT_HANDOFF_BUDGET_CHARS);
        self.run_ctx(move |ctx| {
            let detail = get_detail_sync(&ctx.index, &id)?;
            let repo_id = detail
                .summary
                .repo_id
                .clone()
                .ok_or_else(|| "請先配對儲存庫".to_string())?;
            let (repo, _, repo_env_id) = load_repo_sync(&ctx.index, &repo_id)?;
            let handoff = build_handoff(&detail, &repo.display_name, &repo.local_path, budget);

            let now = now_unix_millis();
            let session_id = next_id("sess");
            let session_title = format!("接續：{}", detail.summary.title);
            let owner_shard = shard_key(&repo_env_id, repo.project_id.as_deref());
            let media_dir = ctx.session_media_dir(&owner_shard, &session_id);

            let (index, shard) = ctx.index_and_shard(&owner_shard)?;
            shard
                .execute(
                    "INSERT INTO chat_sessions (id, environment_id, project_id, title, system_prompt, model_name, pinned, session_kind, repo_id, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, '', '', 0, 'code', ?5, ?6, ?6)",
                    params![session_id, repo_env_id, repo.project_id, session_title, &repo.id, now as i64],
                )
                .map_err(|e| format!("建立接續對話失敗：{}", e))?;

            let messages = vec![
                StoredChatMessage {
                    id: next_id("msg"),
                    role: "user".to_string(),
                    content: format!(
                        "以下是先前在 {} 的開發對話交接內容，請先閱讀並掌握目前進度，接下來我會給你新的指示。\n\n{}",
                        agent_source_label(&detail.summary.source),
                        handoff
                    ),
                    reasoning: None,
                    reasoning_duration_ms: None,
                    images: None,
                    attachments: None,
                    timestamp: now,
                    compaction: None,
                    exclude_from_context: None,
                    is_error: None,
                    metrics: None,
                    rag_hits: None,
                    rag_warning: None,
                    rag_elapsed_ms: None,
                    web_hits: None,
                    web_provider_used: None,
                    web_warning: None,
                    web_elapsed_ms: None,
                    tool_traces: None,
                },
                StoredChatMessage {
                    id: next_id("msg"),
                    role: "assistant".to_string(),
                    content: format!(
                        "已閱讀交接內容，會在「{}」（{}）接續開發。請告訴我下一步要做什麼。",
                        repo.display_name, repo.local_path
                    ),
                    reasoning: None,
                    reasoning_duration_ms: None,
                    images: None,
                    attachments: None,
                    timestamp: now + 1,
                    compaction: None,
                    exclude_from_context: None,
                    is_error: None,
                    metrics: None,
                    rag_hits: None,
                    rag_warning: None,
                    rag_elapsed_ms: None,
                    web_hits: None,
                    web_provider_used: None,
                    web_warning: None,
                    web_elapsed_ms: None,
                    tool_traces: None,
                },
            ];
            save_messages_in_shard(shard, &media_dir, &session_id, &messages, Some(&session_title), None)?;

            let tx = index
                .transaction()
                .map_err(|e| format!("開啟接續對話索引交易失敗：{}", e))?;
            tx.execute(
                "INSERT INTO chat_session_index (session_id, owner_shard, environment_id)
                 VALUES (?1, ?2, ?3)",
                params![&session_id, &owner_shard, &repo_env_id],
            )
            .map_err(|e| format!("寫入接續對話索引失敗：{}", e))?;
            crate::chat_store::insert_project_link(
                &tx,
                "chat_session_projects",
                "session_id",
                &session_id,
                repo.project_id.as_deref(),
                now as i64,
            )?;
            tx.execute(
                "UPDATE agent_conversations SET continued_session_id = ?1 WHERE id = ?2",
                params![&session_id, &id],
            )
            .map_err(|e| format!("更新接續對話關聯失敗：{}", e))?;
            tx.commit()
                .map_err(|e| format!("提交接續對話索引交易失敗：{}", e))?;

            Ok(AgentContinueResult {
                session_id,
                project_id: repo.project_id,
                repo_id: repo.id,
            })
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::ProjectInput;
    use std::io::Cursor;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gufo_agent_import_test_{}_{}_{}",
            name,
            std::process::id(),
            now_unix_millis()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn temp_store(name: &str) -> (ChatStore, PathBuf) {
        let dir = temp_dir(name);
        (ChatStore::with_db_path(dir.join("chat.db")), dir)
    }

    fn insert_linked_repo(
        conn: &Connection,
        repo_id: &str,
        project_id: Option<&str>,
        name: &str,
        local_path: &str,
    ) {
        conn.execute(
            "INSERT INTO project_repos (
               id, project_id, display_name, storage_mode, local_path,
               remote_name, remote_url, remote_history_json, default_branch,
               created_at, updated_at
             ) VALUES (?1, ?2, ?3, 'linked', ?4, 'origin', '', '[]', 'main', 100, 100)",
            params![repo_id, project_id, name, local_path],
        )
        .unwrap();
    }

    #[test]
    fn test_parse_rfc3339_millis() {
        assert_eq!(parse_rfc3339_millis("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_rfc3339_millis("2026-12-25T08:47:18Z"),
            Some(parse_rfc3339_millis("2026-12-25T16:47:18+08:00").unwrap())
        );
        assert_eq!(
            parse_rfc3339_millis("2026-02-19 14:03:56.8625606+00:00"),
            Some(parse_rfc3339_millis("2026-02-19T14:03:56.862Z").unwrap())
        );
        assert_eq!(parse_rfc3339_millis("not-a-date"), None);
    }

    #[test]
    fn test_file_uri_to_path() {
        assert_eq!(
            file_uri_to_path("file:///d%3A/Users/minus/Code/aio-mono/hybrid-mono-1").as_deref(),
            Some(r"d:\Users\minus\Code\aio-mono\hybrid-mono-1")
        );
        assert_eq!(
            file_uri_to_path("file:///d:/Code/my%20repo/中文").as_deref(),
            Some(r"d:\Code\my repo\中文")
        );
        assert_eq!(file_uri_to_path("https://example.com"), None);
    }

    #[test]
    fn test_extract_user_request() {
        let wrapped = "<USER_REQUEST>\n請幫我修這個 bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nmodel\n</USER_SETTINGS_CHANGE>";
        assert_eq!(extract_user_request(wrapped), "請幫我修這個 bug");

        let unwrapped = "純文字需求\n<ADDITIONAL_METADATA>\nfoo\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nbar\n</USER_SETTINGS_CHANGE>";
        assert_eq!(extract_user_request(unwrapped), "純文字需求");
    }

    #[test]
    fn test_summarize_tool_args() {
        let mut map = serde_json::Map::new();
        map.insert(
            "Path".to_string(),
            serde_json::Value::String("\"d:\\\\Code\\\\a.rs\"".to_string()),
        );
        map.insert("Other".to_string(), serde_json::Value::String("ignored".to_string()));
        assert_eq!(summarize_tool_args("read_file", &map), r"d:\Code\a.rs");

        let mut fallback = serde_json::Map::new();
        fallback.insert("foo".to_string(), serde_json::Value::String("bar".to_string()));
        assert_eq!(summarize_tool_args("custom", &fallback), "foo=bar");

        let mut long_map = serde_json::Map::new();
        long_map.insert(
            "CommandLine".to_string(),
            serde_json::Value::String("繁".repeat(400)),
        );
        let summarized = summarize_tool_args("run_command", &long_map);
        assert!(summarized.chars().count() <= 201);
        assert!(summarized.ends_with('…'));
    }

    #[test]
    fn test_path_match_kind() {
        let ws = vec![r"D:\Code\Minus-Wu\gufo-studio".to_string()];
        assert_eq!(
            path_match_kind(&ws, r"\\?\d:\code\minus-wu\gufo-studio\"),
            Some("exact")
        );
        assert_eq!(
            path_match_kind(&ws, r"d:\code\minus-wu\gufo-studio\src-tauri"),
            Some("contains")
        );
        assert_eq!(
            path_match_kind(&ws, r"d:\code\minus-wu\gufo-studio-other"),
            None
        );
        assert_eq!(
            path_match_kind(&ws, r"e:\backup\gufo-studio"),
            Some("name")
        );
    }

    #[test]
    fn test_parse_transcript_multi_turn_and_errors() {
        let fixture = [
            r#"{"step_index":0,"type":"USER_INPUT","status":"DONE","created_at":"2026-12-25T08:00:00Z","content":"<USER_REQUEST>\n分析專案\n</USER_REQUEST>","media":[{"mime_type":"image/png","uri":"C:/tmp/a.png"}]}"#,
            r#"not valid json line"#,
            r#"{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-25T08:00:05Z","model":"gemini-test","thinking":"先讀檔","tool_calls":[{"name":"read_file","args":{"Path":"\"d:\\\\Code\\\\README.md\""}}]}"#,
            r#"{"step_index":2,"type":"GENERIC","status":"DONE","created_at":"2026-12-25T08:00:06Z","exit_code":0,"content":"Created At: 2026-12-25\nCompleted At: 2026-12-25\n# Hello"}"#,
            r#"{"step_index":3,"type":"SYSTEM_MESSAGE","status":"DONE","created_at":"2026-12-25T08:00:07Z","content":"internal"}"#,
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-25T08:00:10Z","content":"已完成分析"}"#,
            r#"{"step_index":5,"type":"PLANNER_RESPONSE","status":"ERROR","created_at":"2026-12-25T08:00:12Z","error":"stream timeout"}"#,
            r##"{"step_index":6,"type":"CHECKPOINT","status":"DONE","created_at":"2026-12-25T08:01:00Z","content":"# Resuming from a compaction\nprogress summary"}"##,
            r#"{"step_index":7,"type":"USER_INPUT","status":"DONE","created_at":"2026-12-25T08:02:00Z","content":"<USER_REQUEST>\n繼續下一步\n</USER_REQUEST>"}"#,
        ]
        .join("\n");

        let parsed = parse_transcript(Cursor::new(fixture.as_bytes()), "11111111-1111-1111-1111-111111111111");
        assert_eq!(parsed.skipped_lines, 1);
        assert_eq!(parsed.messages.len(), 4);
        assert_eq!(parsed.messages[0].role, "user");
        assert_eq!(parsed.messages[0].content, "分析專案");
        assert_eq!(parsed.messages[0].attachments, vec!["a.png"]);
        assert_eq!(parsed.messages[1].role, "assistant");
        assert_eq!(parsed.messages[1].model.as_deref(), Some("gemini-test"));
        assert_eq!(parsed.messages[1].tool_calls.len(), 1);
        assert_eq!(parsed.messages[1].tool_calls[0].output.as_deref(), Some("# Hello"));
        assert!(parsed.messages[1].is_error);
        assert!(parsed.messages[1].content.contains("已完成分析"));
        assert!(parsed.messages[1].content.contains("⚠️ stream timeout"));
        assert_eq!(parsed.messages[2].role, "checkpoint");
        assert_eq!(
            parsed.handoff_summary,
            "# Resuming from a compaction\nprogress summary"
        );
        assert_eq!(parsed.messages[3].role, "user");
        assert!(parsed.started_at > 0 && parsed.last_activity_at > parsed.started_at);
    }

    #[test]
    fn test_build_handoff_respects_budget() {
        let mut msgs = Vec::new();
        for i in 0..40 {
            msgs.push(AgentMessage {
                id: format!("u{}", i),
                role: "user".to_string(),
                content: format!("需求 {} {}", i, "測試".repeat(120)),
                reasoning: None,
                tool_calls: Vec::new(),
                attachments: Vec::new(),
                images: Vec::new(),
                timestamp: 1000 + i,
                model: None,
                is_error: false,
            });
            msgs.push(AgentMessage {
                id: format!("a{}", i),
                role: "assistant".to_string(),
                content: format!("回覆 {} {}", i, "進度".repeat(500)),
                reasoning: None,
                tool_calls: Vec::new(),
                attachments: Vec::new(),
                images: Vec::new(),
                timestamp: 2000 + i,
                model: None,
                is_error: false,
            });
        }
        let detail = AgentConversationDetail {
            summary: AgentConversationSummary {
                id: "ag1".into(),
                source: SOURCE_ANTIGRAVITY.into(),
                source_id: "11111111-1111-1111-1111-111111111111".into(),
                title: "長對話".into(),
                preview: "".into(),
                workspace_paths: vec![r"d:\Code\demo".into()],
                parent_source_id: "".into(),
                message_count: msgs.len(),
                started_at: 1000,
                last_activity_at: 5000,
                imported_at: 6000,
                repo_id: Some("r1".into()),
                repo_name: Some("demo".into()),
                project_id: None,
                project_name: None,
                continued_session_id: None,
                has_handoff_summary: true,
                folder_id: None,
            },
            messages: msgs,
            handoff_summary: "摘要內容".repeat(1500),
        };
        let handoff = build_handoff(&detail, "demo", r"d:\Code\demo", 4000);
        assert!(handoff.chars().count() <= 4000);
        assert!(handoff.contains("…（省略 10 則）…"));
        assert!(handoff.contains("## 先前的壓縮摘要"));
    }

    #[tokio::test]
    async fn test_scan_import_link_and_continue() {
        let (store, dir) = temp_store("flow");
        let src_root = dir.join("antigravity");
        let uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let log_dir = src_root
            .join("brain")
            .join(uuid)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&log_dir).unwrap();
        // 非 UUID 目錄應被忽略
        std::fs::create_dir_all(src_root.join("brain").join("tempmediaStorage")).unwrap();

        let transcript = log_dir.join("transcript.jsonl");
        std::fs::write(
            &transcript,
            concat!(
                r#"{"step_index":0,"type":"USER_INPUT","status":"DONE","created_at":"2026-12-25T08:00:00Z","content":"<USER_REQUEST>\n實作匯入功能\n</USER_REQUEST>"}"#,
                "\n",
                r#"{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-25T08:00:10Z","content":"好的，開始處理"}"#,
                "\n"
            ),
        )
        .unwrap();

        let scan = store
            .scan_agent_source(None, src_root.to_string_lossy().into_owned())
            .await
            .unwrap();
        assert_eq!(scan.candidates.len(), 1);
        assert_eq!(scan.candidates[0].title, "實作匯入功能");
        assert!(!scan.candidates[0].already_imported);

        let res1 = store
            .import_agent_conversations(
                None,
                src_root.to_string_lossy().into_owned(),
                vec![uuid.to_string()],
                None,
                false,
            )
            .await
            .unwrap();
        assert_eq!(res1.imported, 1);
        assert_eq!(res1.unchanged, 0);

        let res2 = store
            .import_agent_conversations(
                None,
                src_root.to_string_lossy().into_owned(),
                vec![uuid.to_string()],
                None,
                false,
            )
            .await
            .unwrap();
        assert_eq!(res2.imported, 0);
        assert_eq!(res2.unchanged, 1);

        let list = store
            .list_agent_conversations(Some("實作".into()), None, false)
            .await
            .unwrap();
        assert_eq!(list.len(), 1);
        let conv_id = list[0].id.clone();

        // 未配對時不可繼續開發
        assert!(
            store
                .continue_agent_conversation(conv_id.clone(), Some(6000))
                .await
                .is_err()
        );
        // 配對不存在的 repo 應失敗
        assert!(
            store
                .link_agent_conversation(conv_id.clone(), Some("missing".into()))
                .await
                .is_err()
        );

        let proj = store
            .create_project(
                "public".into(),
                ProjectInput {
                    name: "測試專案".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap();
        let proj_id = proj.id.clone();
        store
            .run_db(move |conn| {
                insert_linked_repo(conn, "repo1", Some(&proj_id), "demo-repo", r"d:\Code\demo-repo");
                Ok(())
            })
            .await
            .unwrap();

        let linked = store
            .link_agent_conversation(conv_id.clone(), Some("repo1".into()))
            .await
            .unwrap();
        assert_eq!(linked.repo_id.as_deref(), Some("repo1"));
        assert_eq!(linked.project_name.as_deref(), Some("測試專案"));

        // 更新檔案後重新匯入應保留 repo_id
        let mut content = std::fs::read_to_string(&transcript).unwrap();
        content.push_str(
            "{\"step_index\":2,\"type\":\"USER_INPUT\",\"status\":\"DONE\",\"created_at\":\"2026-12-25T08:01:00Z\",\"content\":\"<USER_REQUEST>\\n補測試\\n</USER_REQUEST>\"}\n",
        );
        std::fs::write(&transcript, content).unwrap();
        let res3 = store
            .import_agent_conversations(
                None,
                src_root.to_string_lossy().into_owned(),
                vec![uuid.to_string()],
                None,
                false,
            )
            .await
            .unwrap();
        assert_eq!(res3.updated, 1);

        let after_update = store.get_agent_conversation(conv_id.clone()).await.unwrap();
        assert_eq!(after_update.summary.repo_id.as_deref(), Some("repo1"));
        assert_eq!(after_update.messages.len(), 3);

        // 繼續開發應建立含 2 則訊息的對話並記錄 continued_session_id
        let cont = store
            .continue_agent_conversation(conv_id.clone(), Some(6000))
            .await
            .unwrap();
        assert_eq!(cont.project_id.as_deref(), Some(proj.id.as_str()));
        let sess = store.get_session(cont.session_id.clone()).await.unwrap();
        assert_eq!(sess.messages.len(), 2);
        let after_cont = store.get_agent_conversation(conv_id.clone()).await.unwrap();
        assert_eq!(
            after_cont.summary.continued_session_id.as_deref(),
            Some(cont.session_id.as_str())
        );

        // 若目標專案移至其他環境，於公開環境查詢時應遮蔽關聯資訊且排除 link targets
        let moved_proj_id = proj.id.clone();
        store
            .run_db(move |conn| {
                conn.execute(
                    "INSERT OR IGNORE INTO environments (id, name, sort_order, created_at, updated_at)
                     VALUES ('env_other', '其他', 1, 0, 0)",
                    [],
                )
                .unwrap();
                conn.execute(
                    "UPDATE projects SET environment_id = 'env_other' WHERE id = ?1",
                    params![&moved_proj_id],
                )
                .unwrap();
                conn.execute(
                    "UPDATE project_repos SET environment_id = 'env_other' WHERE project_id = ?1",
                    params![&moved_proj_id],
                )
                .unwrap();
                conn.execute(
                    "UPDATE chat_session_index SET environment_id = 'env_other' WHERE owner_shard = ?1",
                    params![&moved_proj_id],
                )
                .unwrap();
                Ok(())
            })
            .await
            .unwrap();
        let masked_list = store
            .list_agent_conversations_for_env(None, None, true, Some("public".into()), None)
            .await
            .unwrap();
        let masked_item = masked_list.iter().find(|c| c.id == conv_id).unwrap();
        assert_eq!(masked_item.repo_id, None);
        assert_eq!(masked_item.project_id, None);
        assert_eq!(masked_item.project_name, None);
        assert_eq!(masked_item.continued_session_id, None);
        assert!(
            store
                .agent_link_targets_for_env(conv_id.clone(), Some("public".into()))
                .await
                .unwrap()
                .is_empty()
        );
        let unmasked = store
            .get_agent_conversation_for_env(conv_id.clone(), Some("env_other".into()))
            .await
            .unwrap();
        assert_eq!(unmasked.summary.repo_id.as_deref(), Some("repo1"));
        assert_eq!(unmasked.summary.project_id.as_deref(), Some(proj.id.as_str()));

        // 刪除 repo 後，外鍵應自動將 repo_id 設為 NULL
        store
            .run_db(|conn| {
                conn.execute("DELETE FROM project_repos WHERE id = 'repo1'", [])
                    .unwrap();
                Ok(())
            })
            .await
            .unwrap();
        let after_del = store.get_agent_conversation(conv_id).await.unwrap();
        assert!(after_del.summary.repo_id.is_none());

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_migrate_v7_to_v8_preserves_data() {
        let dir = temp_dir("migrate_v7_v8");
        let db_path = dir.join("chat.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE projects (
                   id TEXT PRIMARY KEY,
                   name TEXT NOT NULL,
                   instructions TEXT NOT NULL DEFAULT '',
                   incognito_default INTEGER NOT NULL DEFAULT 0,
                   workspace_path TEXT NOT NULL DEFAULT '',
                   tab_prefs_json TEXT NOT NULL DEFAULT '',
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE chat_sessions (
                   id TEXT PRIMARY KEY,
                   project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
                   title TEXT NOT NULL,
                   system_prompt TEXT NOT NULL DEFAULT '',
                   model_name TEXT NOT NULL DEFAULT '',
                   pinned INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE project_repos (
                   id TEXT PRIMARY KEY,
                   project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
                   display_name TEXT NOT NULL,
                   storage_mode TEXT NOT NULL,
                   local_path TEXT NOT NULL,
                   remote_name TEXT NOT NULL DEFAULT 'origin',
                   remote_url TEXT NOT NULL DEFAULT '',
                   remote_history_json TEXT NOT NULL DEFAULT '[]',
                   default_branch TEXT NOT NULL DEFAULT '',
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 INSERT INTO projects VALUES ('p1', '既有專案', '', 0, '', '', 100, 100);
                 INSERT INTO chat_sessions VALUES ('s1', 'p1', '既有對話', '', '', 0, 100, 100);
                 INSERT INTO project_repos VALUES ('r1', 'p1', '既有Repo', 'linked', 'd:\\repo', 'origin', '', '[]', 'main', 100, 100);
                 PRAGMA user_version = 7;",
            )
            .unwrap();
        }

        let store = ChatStore::with_db_path(db_path);
        let list = store.list_agent_conversations(None, None, true).await.unwrap();
        assert!(list.is_empty());
        let (ver, sessions, repos) = store
            .run_db(|conn| {
                let ver: i64 = conn
                    .query_row("PRAGMA user_version", [], |r| r.get(0))
                    .unwrap();
                let sessions: i64 = conn
                    .query_row("SELECT COUNT(*) FROM chat_session_index", [], |r| r.get(0))
                    .unwrap();
                let repos: i64 = conn
                    .query_row("SELECT COUNT(*) FROM project_repos", [], |r| r.get(0))
                    .unwrap();
                Ok((ver, sessions, repos))
            })
            .await
            .unwrap();
        assert_eq!(ver, crate::chat_store::SCHEMA_VERSION);
        assert_eq!(sessions, 1);
        assert_eq!(repos, 1);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    fn pb_varint(out: &mut Vec<u8>, mut val: u64) {
        loop {
            let mut b = (val & 0x7f) as u8;
            val >>= 7;
            if val != 0 {
                b |= 0x80;
            }
            out.push(b);
            if val == 0 {
                break;
            }
        }
    }

    fn pb_bytes(out: &mut Vec<u8>, field_num: u32, data: &[u8]) {
        pb_varint(out, u64::from(field_num) << 3 | 2);
        pb_varint(out, data.len() as u64);
        out.extend_from_slice(data);
    }

    fn pb_str(out: &mut Vec<u8>, field_num: u32, s: &str) {
        pb_bytes(out, field_num, s.as_bytes());
    }

    fn pb_varint_field(out: &mut Vec<u8>, field_num: u32, val: u64) {
        pb_varint(out, u64::from(field_num) << 3);
        pb_varint(out, val);
    }

    fn make_meta(secs: u64, call_id: Option<&str>, summary: Option<&str>) -> Vec<u8> {
        let mut ts = Vec::new();
        pb_varint_field(&mut ts, 1, secs);
        let mut meta = Vec::new();
        pb_bytes(&mut meta, 1, &ts);
        if let Some(cid) = call_id {
            let mut f4 = Vec::new();
            pb_str(&mut f4, 1, cid);
            pb_bytes(&mut meta, 4, &f4);
        }
        if let Some(s) = summary {
            pb_str(&mut meta, 30, s);
        }
        meta
    }

    #[tokio::test]
    async fn test_proto_decoder_and_conv_db_parsing() {
        let (store, dir) = temp_store("conv_db");
        let src_root = dir.join("antigravity");
        let uuid = "12345678-1234-1234-1234-123456789abc";
        let conv_dir = src_root.join("conversations");
        std::fs::create_dir_all(&conv_dir).unwrap();
        let db_path = conv_dir.join(format!("{}.db", uuid));

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE steps (
                   idx INTEGER PRIMARY KEY,
                   step_type INTEGER NOT NULL,
                   status INTEGER NOT NULL,
                   step_payload BLOB,
                   error_details BLOB
                 );",
            )
            .unwrap();

            // 0: USER_INPUT (14)
            let mut u = Vec::new();
            pb_bytes(&mut u, 5, &make_meta(1_700_000_001, None, None));
            let mut f19 = Vec::new();
            pb_str(&mut f19, 2, "幫我重構查詢模組");
            pb_bytes(&mut u, 19, &f19);
            conn.execute("INSERT INTO steps VALUES (0, 14, 3, ?1, NULL)", params![u])
                .unwrap();

            // 1: PLANNER_RESPONSE (15) with thinking, tool_call, and visible text
            let mut p = Vec::new();
            pb_bytes(&mut p, 5, &make_meta(1_700_000_002, None, None));
            let mut f20 = Vec::new();
            pb_str(&mut f20, 1, "已開始搜尋相關檔案");
            pb_str(&mut f20, 3, "先搜尋 query");
            let mut tc = Vec::new();
            pb_str(&mut tc, 1, "call_1");
            pb_str(&mut tc, 2, "search_web");
            pb_str(&mut tc, 3, r#"{"query":"sqlite wal"}"#);
            pb_bytes(&mut f20, 7, &tc);
            pb_bytes(&mut p, 20, &f20);
            // status == 5 不應標記為錯誤
            conn.execute("INSERT INTO steps VALUES (1, 15, 5, ?1, NULL)", params![p])
                .unwrap();

            // 2: tool result step (33)
            let mut t = Vec::new();
            pb_bytes(&mut t, 5, &make_meta(1_700_000_003, Some("call_1"), Some("搜尋 sqlite wal")));
            let mut f42 = Vec::new();
            pb_str(&mut f42, 5, "WAL mode allows concurrent readers.");
            pb_bytes(&mut t, 42, &f42);
            conn.execute("INSERT INTO steps VALUES (2, 33, 3, ?1, NULL)", params![t])
                .unwrap();

            // 3: CHECKPOINT (23)
            let mut c = Vec::new();
            pb_bytes(&mut c, 5, &make_meta(1_700_000_004, None, None));
            let mut f30 = Vec::new();
            pb_str(&mut f30, 5, "<summary>\n已完成初步重構\n</summary>");
            pb_bytes(&mut c, 30, &f30);
            conn.execute("INSERT INTO steps VALUES (3, 23, 3, ?1, NULL)", params![c])
                .unwrap();

            // 4: ERROR_MESSAGE (17)
            let mut e = Vec::new();
            pb_bytes(&mut e, 5, &make_meta(1_700_000_005, None, None));
            let mut f3 = Vec::new();
            pb_str(&mut f3, 2, "network reset");
            let mut f24 = Vec::new();
            pb_bytes(&mut f24, 3, &f3);
            pb_bytes(&mut e, 24, &f24);
            conn.execute("INSERT INTO steps VALUES (4, 17, 3, ?1, NULL)", params![e])
                .unwrap();
        }

        let scan = store
            .scan_agent_source(None, src_root.to_string_lossy().into_owned())
            .await
            .unwrap();
        assert_eq!(scan.candidates.len(), 1);
        assert_eq!(scan.candidates[0].source_kind, "db");
        assert_eq!(scan.candidates[0].title, "幫我重構查詢模組");

        let res = store
            .import_agent_conversations(
                None,
                src_root.to_string_lossy().into_owned(),
                vec![uuid.to_string()],
                None,
                false,
            )
            .await
            .unwrap();
        assert_eq!(res.imported, 1);
        assert!(res.failed.is_empty());

        let list = store
            .list_agent_conversations(None, None, true)
            .await
            .unwrap();
        assert_eq!(list.len(), 1);
        let detail = store.get_agent_conversation(list[0].id.clone()).await.unwrap();
        assert_eq!(detail.handoff_summary, "已完成初步重構");
        assert_eq!(detail.messages.len(), 4);
        assert_eq!(detail.messages[0].role, "user");
        assert_eq!(detail.messages[1].role, "assistant");
        assert!(!detail.messages[1].is_error);
        assert_eq!(detail.messages[1].reasoning.as_deref(), Some("先搜尋 query"));
        assert_eq!(detail.messages[1].tool_calls.len(), 1);
        assert_eq!(
            detail.messages[1].tool_calls[0].output.as_deref(),
            Some("WAL mode allows concurrent readers.")
        );
        assert_eq!(detail.messages[2].role, "checkpoint");
        assert_eq!(detail.messages[2].content, "已完成初步重構");
        assert!(detail.messages[3].is_error);
        assert!(detail.messages[3].content.contains("network reset"));

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_fts_fallback_scan_and_import() {
        let (store, dir) = temp_store("fts_fallback");
        let src_root = dir.join("antigravity");
        std::fs::create_dir_all(&src_root).unwrap();
        let uuid = "22222222-3333-4444-5555-666666666666";
        let sum_db = src_root.join("conversation_summaries.db");
        {
            let conn = Connection::open(&sum_db).unwrap();
            conn.execute_batch(
                "CREATE TABLE conversation_summaries (
                   conversation_id TEXT PRIMARY KEY,
                   title TEXT NOT NULL DEFAULT '',
                   preview TEXT NOT NULL DEFAULT '',
                   workspace_uris TEXT NOT NULL DEFAULT '[]',
                   parent_conversation_id TEXT NOT NULL DEFAULT '',
                   nesting_depth INTEGER NOT NULL DEFAULT 0,
                   last_modified_time TEXT NOT NULL DEFAULT '',
                   step_count INTEGER NOT NULL DEFAULT 0
                 );
                 CREATE TABLE conversations_fts (
                   conversation_id TEXT,
                   chunk_index INTEGER,
                   user_body TEXT,
                   agent_body TEXT
                 );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, '', '舊版加密對話', '[]', '', 0, '2026-03-01T10:00:00Z', 10)",
                params![uuid],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversations_fts VALUES (?1, 0, '建立交易機器人', '已完成 FastAPI 骨架')",
                params![uuid],
            )
            .unwrap();
        }

        let scan = store
            .scan_agent_source(None, src_root.to_string_lossy().into_owned())
            .await
            .unwrap();
        assert_eq!(scan.candidates.len(), 1);
        assert_eq!(scan.candidates[0].source_kind, "fts");
        assert_eq!(scan.candidates[0].title, "舊版加密對話");

        let res = store
            .import_agent_conversations(
                None,
                src_root.to_string_lossy().into_owned(),
                vec![uuid.to_string()],
                None,
                false,
            )
            .await
            .unwrap();
        assert_eq!(res.imported, 1);
        let list = store.list_agent_conversations(None, None, true).await.unwrap();
        let detail = store.get_agent_conversation(list[0].id.clone()).await.unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.messages[0].content, "建立交易機器人");
        assert_eq!(detail.messages[1].content, "已完成 FastAPI 骨架");

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_folder_tree_crud_cycle_guard_and_delete_keeps_conversations() {
        let (store, dir) = temp_store("folder_tree");
        let src_root = dir.join("antigravity");
        let uuid = "33333333-4444-5555-6666-777777777777";
        let log_dir = src_root
            .join("brain")
            .join(uuid)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&log_dir).unwrap();
        let transcript = log_dir.join("transcript.jsonl");
        std::fs::write(
            &transcript,
            "{\"step_index\":0,\"type\":\"USER_INPUT\",\"status\":\"DONE\",\"created_at\":\"2026-12-25T08:00:00Z\",\"content\":\"<USER_REQUEST>\\n分類測試\\n</USER_REQUEST>\"}\n",
        )
        .unwrap();

        let folder_a = store.create_agent_folder("工作專案".into(), None).await.unwrap();
        let folder_b = store
            .create_agent_folder("Gufo".into(), Some(folder_a.id.clone()))
            .await
            .unwrap();
        let renamed_b = store
            .rename_agent_folder(folder_b.id.clone(), "Gufo Studio".into())
            .await
            .unwrap();
        assert_eq!(renamed_b.name, "Gufo Studio");

        // 不可將父資料夾移至自身或子資料夾下
        assert!(
            store
                .move_agent_folder(folder_a.id.clone(), Some(folder_b.id.clone()))
                .await
                .is_err()
        );
        assert!(
            store
                .move_agent_folder(folder_a.id.clone(), Some(folder_a.id.clone()))
                .await
                .is_err()
        );

        let res = store
            .import_agent_conversations(
                None,
                src_root.to_string_lossy().into_owned(),
                vec![uuid.to_string()],
                Some(folder_b.id.clone()),
                false,
            )
            .await
            .unwrap();
        assert_eq!(res.imported, 1);

        let list = store.list_agent_conversations(None, None, true).await.unwrap();
        let conv_id = list[0].id.clone();
        assert_eq!(list[0].folder_id.as_deref(), Some(folder_b.id.as_str()));

        // 更新檔案並指定移入 folder_a 重新匯入：既有分類 folder_b 應被保留
        let mut updated_txt = std::fs::read_to_string(&transcript).unwrap();
        updated_txt.push_str(
            "{\"step_index\":1,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"created_at\":\"2026-12-25T08:01:00Z\",\"content\":\"已更新\"}\n",
        );
        std::fs::write(&transcript, updated_txt).unwrap();
        let res2 = store
            .import_agent_conversations(
                None,
                src_root.to_string_lossy().into_owned(),
                vec![uuid.to_string()],
                Some(folder_a.id.clone()),
                false,
            )
            .await
            .unwrap();
        assert_eq!(res2.updated, 1);
        let after_reimport = store.get_agent_conversation(conv_id.clone()).await.unwrap();
        assert_eq!(
            after_reimport.summary.folder_id.as_deref(),
            Some(folder_b.id.as_str())
        );

        // 刪除父資料夾 A：子資料夾 B 會級聯刪除，但對話保留且回到未分類
        store.delete_agent_folder(folder_a.id).await.unwrap();
        assert!(store.list_agent_folders().await.unwrap().is_empty());
        let after_del = store.get_agent_conversation(conv_id).await.unwrap();
        assert!(after_del.summary.folder_id.is_none());

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_migrate_v8_to_v9_preserves_agent_conversations() {
        let dir = temp_dir("migrate_v8_v9");
        let db_path = dir.join("chat.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE projects (
                   id TEXT PRIMARY KEY,
                   name TEXT NOT NULL,
                   instructions TEXT NOT NULL DEFAULT '',
                   incognito_default INTEGER NOT NULL DEFAULT 0,
                   workspace_path TEXT NOT NULL DEFAULT '',
                   tab_prefs_json TEXT NOT NULL DEFAULT '',
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE chat_sessions (
                   id TEXT PRIMARY KEY,
                   project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
                   title TEXT NOT NULL,
                   system_prompt TEXT NOT NULL DEFAULT '',
                   model_name TEXT NOT NULL DEFAULT '',
                   pinned INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE project_repos (
                   id TEXT PRIMARY KEY,
                   project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
                   display_name TEXT NOT NULL,
                   storage_mode TEXT NOT NULL,
                   local_path TEXT NOT NULL,
                   remote_name TEXT NOT NULL DEFAULT 'origin',
                   remote_url TEXT NOT NULL DEFAULT '',
                   remote_history_json TEXT NOT NULL DEFAULT '[]',
                   default_branch TEXT NOT NULL DEFAULT '',
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE agent_conversations (
                   id TEXT PRIMARY KEY,
                   source TEXT NOT NULL,
                   source_id TEXT NOT NULL,
                   title TEXT NOT NULL,
                   preview TEXT NOT NULL DEFAULT '',
                   workspace_paths_json TEXT NOT NULL DEFAULT '[]',
                   parent_source_id TEXT NOT NULL DEFAULT '',
                   message_count INTEGER NOT NULL DEFAULT 0,
                   source_step_count INTEGER NOT NULL DEFAULT 0,
                   source_size INTEGER NOT NULL DEFAULT 0,
                   started_at INTEGER NOT NULL,
                   last_activity_at INTEGER NOT NULL,
                   imported_at INTEGER NOT NULL,
                   messages_json TEXT NOT NULL DEFAULT '[]',
                   handoff_summary TEXT NOT NULL DEFAULT '',
                   repo_id TEXT REFERENCES project_repos(id) ON DELETE SET NULL,
                   linked_at INTEGER,
                   continued_session_id TEXT REFERENCES chat_sessions(id) ON DELETE SET NULL,
                   UNIQUE(source, source_id)
                 );
                 INSERT INTO agent_conversations VALUES (
                   'ag-old', 'antigravity', '44444444-5555-6666-7777-888888888888',
                   '舊版對話', '預覽', '[]', '', 1, 1, 100, 1000, 2000, 3000, '[]', '', NULL, NULL, NULL
                 );
                 PRAGMA user_version = 8;",
            )
            .unwrap();
        }

        let store = ChatStore::with_db_path(db_path);
        let list = store.list_agent_conversations(None, None, true).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].title, "舊版對話");
        assert!(list[0].folder_id.is_none());

        let ver: i64 = store
            .run_db(|conn| {
                conn.query_row("PRAGMA user_version", [], |r| r.get(0))
                    .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        assert_eq!(ver, crate::chat_store::SCHEMA_VERSION);
        let f = store.create_agent_folder("新分類".into(), None).await.unwrap();
        store
            .move_agent_conversations(vec!["ag-old".into()], Some(f.id.clone()))
            .await
            .unwrap();
        let moved = store.get_agent_conversation("ag-old".into()).await.unwrap();
        assert_eq!(moved.summary.folder_id.as_deref(), Some(f.id.as_str()));

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_batch_delete_link_and_workspace_search() {
        let (store, dir) = temp_store("batch_ops");
        store
            .run_db(|conn| {
                insert_linked_repo(conn, "r1", None, "gufo-studio", r"d:\Code\gufo-studio");
                conn.execute(
                    "INSERT INTO agent_conversations (
                       id, source, source_id, title, preview, workspace_paths_json,
                       parent_source_id, message_count, source_step_count, source_size,
                       started_at, last_activity_at, imported_at, messages_json, handoff_summary
                     ) VALUES
                       ('c1', 'antigravity', '11111111-1111-1111-1111-111111111111', '對話一', '', '[\"d:\\\\Code\\\\gufo-studio\"]', '', 1, 1, 10, 100, 200, 300, '[]', ''),
                       ('c2', 'antigravity', '22222222-2222-2222-2222-222222222222', '對話二', '', '[\"d:\\\\Code\\\\other-repo\"]', '', 1, 1, 10, 100, 250, 300, '[]', '')",
                    [],
                )
                .unwrap();
                Ok(())
            })
            .await
            .unwrap();

        // 搜尋支援工作區路徑
        let matched = store
            .list_agent_conversations(Some("gufo-studio".into()), None, true)
            .await
            .unwrap();
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].id, "c1");

        // 批次建議配對目標應彙整多筆工作區路徑
        let targets = store
            .agent_batch_link_targets(vec!["c1".into(), "c2".into()])
            .await
            .unwrap();
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].match_kind.as_deref(), Some("exact"));

        // 配對不存在的 repo 應回傳錯誤
        assert!(
            store
                .link_agent_conversations(vec!["c1".into(), "c2".into()], Some("missing".into()))
                .await
                .is_err()
        );

        // 批次配對與取消配對
        let linked_cnt = store
            .link_agent_conversations(vec!["c1".into(), "c2".into()], Some("r1".into()))
            .await
            .unwrap();
        assert_eq!(linked_cnt, 2);
        let linked_list = store
            .list_agent_conversations(None, Some(true), true)
            .await
            .unwrap();
        assert_eq!(linked_list.len(), 2);

        let unlinked_cnt = store
            .link_agent_conversations(vec!["c1".into(), "c2".into()], None)
            .await
            .unwrap();
        assert_eq!(unlinked_cnt, 2);
        assert!(
            store
                .list_agent_conversations(None, Some(true), true)
                .await
                .unwrap()
                .is_empty()
        );

        // 批次刪除
        let deleted = store
            .delete_agent_conversations(vec!["c1".into(), "c2".into()])
            .await
            .unwrap();
        assert_eq!(deleted, 2);
        assert!(
            store
                .list_agent_conversations(None, None, true)
                .await
                .unwrap()
                .is_empty()
        );

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    #[ignore]
    async fn test_real_antigravity_source_parse_all() {
        let src = std::env::var("GUFO_AGENT_SOURCE")
            .unwrap_or_else(|_| default_agent_source_dir());
        let root = PathBuf::from(&src);
        let (store, dir) = temp_store("real_parse");
        let scan = store.scan_agent_source(None, src.clone()).await.unwrap();
        println!("scanned {} candidates (warning: {:?})", scan.candidates.len(), scan.warning);
        let (summaries, _) = read_summaries(&root);
        let mut by_kind: HashMap<String, usize> = HashMap::new();
        let mut parsed_count = 0usize;
        let mut total_msgs = 0usize;
        let mut total_skipped = 0usize;
        let mut empty_msgs = Vec::new();
        for c in &scan.candidates {
            let summary = summaries.get(&c.source_id);
            let Some((kind, _, mtime_ms)) = resolve_source_kind(&root, &c.source_id, summary) else {
                continue;
            };
            let parsed = match &kind {
                SourceKind::Transcript(path) => {
                    let file = File::open(path).unwrap();
                    parse_transcript(BufReader::new(file), &c.source_id)
                }
                SourceKind::ConvDb(path) => parse_conv_db_file(path, &c.source_id).unwrap(),
                SourceKind::FtsFallback => {
                    let ts = summary.map(|s| s.last_modified_ms).unwrap_or(mtime_ms);
                    read_fts_messages(&root, &c.source_id, ts).unwrap()
                }
            };
            *by_kind.entry(kind.as_str().to_string()).or_insert(0) += 1;
            parsed_count += 1;
            total_msgs += parsed.messages.len();
            total_skipped += parsed.skipped_lines;
            if parsed.messages.is_empty() {
                empty_msgs.push(format!("{} ({}): {}", c.source_id, kind.as_str(), c.title));
            }
        }
        println!(
            "parsed {}/{} candidates, by_kind={:?}, total_msgs={}, total_skipped={}, empty={}",
            parsed_count,
            scan.candidates.len(),
            by_kind,
            total_msgs,
            total_skipped,
            empty_msgs.len()
        );
        for e in empty_msgs.iter().take(10) {
            println!("  EMPTY: {}", e);
        }
        assert!(parsed_count >= 120);
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }
}
