//! 文本創作管理儲存模組：支援多章節作品、單篇文稿、章節排序與設定集（Lorebook）。
//! 資料與專案同存於 `gufo-studio-chat.db`，讓專案刪除與搬移可在單筆交易內完成。

use crate::chat_store::{
    ChatStore, compact_preview, first_project_id, insert_project_link, list_link_project_ids,
    lookup_owner_shard, next_id, project_key, resolve_project_memberships,
};
use crate::gufo_manager::now_unix_millis;
use crate::project_shards::{ChatDbContext, shard_key};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum WritingWorkKind {
    #[default]
    Book,
    Article,
}

impl WritingWorkKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Book => "book",
            Self::Article => "article",
        }
    }

    fn from_db(raw: &str) -> Self {
        if raw.eq_ignore_ascii_case("article") {
            Self::Article
        } else {
            Self::Book
        }
    }

    fn default_first_chapter_title(self) -> &'static str {
        match self {
            Self::Book => "第一章",
            Self::Article => "正文",
        }
    }
}

/// 作品格式：決定正文的寫法與 AI 使用的指令，與章節結構（`WritingWorkKind`）無關。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum WritingWorkFormat {
    #[default]
    Prose,
    GameScript,
    Screenplay,
}

impl WritingWorkFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Prose => "prose",
            Self::GameScript => "game_script",
            Self::Screenplay => "screenplay",
        }
    }

    fn from_db(raw: &str) -> Self {
        match raw.to_ascii_lowercase().as_str() {
            "game_script" => Self::GameScript,
            "screenplay" => Self::Screenplay,
            _ => Self::Prose,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum WritingStatus {
    #[default]
    Draft,
    Revising,
    Completed,
}

impl WritingStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Revising => "revising",
            Self::Completed => "completed",
        }
    }

    fn from_db(raw: &str) -> Self {
        match raw.to_ascii_lowercase().as_str() {
            "revising" => Self::Revising,
            "completed" => Self::Completed,
            _ => Self::Draft,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum LoreCategory {
    #[default]
    Character,
    Location,
    World,
    Outline,
    Note,
}

impl LoreCategory {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Character => "character",
            Self::Location => "location",
            Self::World => "world",
            Self::Outline => "outline",
            Self::Note => "note",
        }
    }

    pub(crate) fn from_db(raw: &str) -> Self {
        match raw.to_ascii_lowercase().as_str() {
            "location" => Self::Location,
            "world" => Self::World,
            "outline" => Self::Outline,
            "note" => Self::Note,
            _ => Self::Character,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WritingWorkSummary {
    pub id: String,
    pub project_id: Option<String>,
    #[serde(default)]
    pub project_ids: Vec<Option<String>>,
    pub title: String,
    pub kind: WritingWorkKind,
    #[serde(default)]
    pub format: WritingWorkFormat,
    pub summary: String,
    #[serde(default)]
    pub style_prompt: String,
    pub tags: Vec<String>,
    pub status: WritingStatus,
    pub pinned: bool,
    pub chapter_count: usize,
    pub lore_count: usize,
    pub total_words: usize,
    pub total_chars: usize,
    pub preview: String,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WritingChapter {
    pub id: String,
    pub work_id: String,
    pub title: String,
    pub content: String,
    pub synopsis: String,
    pub status: WritingStatus,
    pub seq: i64,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WritingLoreEntry {
    pub id: String,
    pub work_id: String,
    pub category: LoreCategory,
    pub title: String,
    pub aliases: String,
    pub content: String,
    pub seq: i64,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WritingWorkDetail {
    pub work: WritingWorkSummary,
    pub chapters: Vec<WritingChapter>,
    pub lore: Vec<WritingLoreEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WritingSearchHit {
    /// 共用設定卡不屬於任何作品，為 `None`。
    pub work_id: Option<String>,
    pub work_title: String,
    pub work_kind: Option<WritingWorkKind>,
    /// `"work"` | `"chapter"` | `"lore"` | `"shared_lore"`
    pub target_kind: String,
    pub target_id: String,
    pub target_title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lore_category: Option<LoreCategory>,
    pub snippet: String,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WritingImportedFile {
    pub filename: String,
    pub stem: String,
    pub content: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WritingWorkInput {
    #[serde(default)]
    pub project_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub kind: WritingWorkKind,
    #[serde(default)]
    pub format: WritingWorkFormat,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub style_prompt: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub status: WritingStatus,
    #[serde(default)]
    pub initial_content: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WritingFullChapterInput {
    pub title: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub synopsis: String,
    #[serde(default)]
    pub status: WritingStatus,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WritingFullLoreInput {
    #[serde(default)]
    pub category: LoreCategory,
    pub title: String,
    #[serde(default)]
    pub aliases: String,
    #[serde(default)]
    pub content: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WritingFullWorkInput {
    #[serde(default)]
    pub project_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub kind: WritingWorkKind,
    #[serde(default)]
    pub format: WritingWorkFormat,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub style_prompt: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub status: WritingStatus,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub chapters: Vec<WritingFullChapterInput>,
    #[serde(default)]
    pub lore: Vec<WritingFullLoreInput>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WritingWorkUpdateInput {
    pub title: Option<String>,
    pub kind: Option<WritingWorkKind>,
    pub format: Option<WritingWorkFormat>,
    pub summary: Option<String>,
    pub style_prompt: Option<String>,
    pub tags: Option<Vec<String>>,
    pub status: Option<WritingStatus>,
    pub pinned: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WritingChapterInput {
    pub work_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub synopsis: String,
    #[serde(default)]
    pub status: WritingStatus,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WritingChapterUpdateInput {
    pub title: Option<String>,
    pub content: Option<String>,
    pub synopsis: Option<String>,
    pub status: Option<WritingStatus>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WritingLoreInput {
    pub work_id: String,
    #[serde(default)]
    pub category: LoreCategory,
    pub title: String,
    #[serde(default)]
    pub aliases: String,
    #[serde(default)]
    pub content: String,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WritingLoreUpdateInput {
    pub category: Option<LoreCategory>,
    pub title: Option<String>,
    pub aliases: Option<String>,
    pub content: Option<String>,
}

fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3040..=0x309F // Hiragana
        | 0x30A0..=0x30FF // Katakana
        | 0x3400..=0x4DBF // CJK Extension A
        | 0x4E00..=0x9FFF // CJK Unified Ideographs
        | 0xAC00..=0xD7AF // Hangul Syllables
        | 0xF900..=0xFAFF // CJK Compatibility Ideographs
        | 0x20000..=0x2CEAF // CJK Extensions B-E
    )
}

/// 計算中英混排的字數（CJK 單字各計 1、拉丁/數字詞計 1）與非空白字元數。
pub fn count_text_words_and_chars(text: &str) -> (usize, usize) {
    let mut words = 0usize;
    let mut chars_no_spaces = 0usize;
    let mut in_latin_word = false;
    let mut pending_joiner = false;

    for ch in text.chars() {
        if !ch.is_whitespace() {
            chars_no_spaces += 1;
        }
        if is_cjk_char(ch) {
            words += 1;
            in_latin_word = false;
            pending_joiner = false;
        } else if ch.is_alphanumeric() {
            if !in_latin_word {
                words += 1;
                in_latin_word = true;
            }
            pending_joiner = false;
        } else if (ch == '\'' || ch == '-' || ch == '’') && in_latin_word && !pending_joiner {
            // 僅允許詞內單一連接符號，不讓開頭／結尾連字號獨立成詞
            pending_joiner = true;
        } else {
            in_latin_word = false;
            pending_joiner = false;
        }
    }

    (words, chars_no_spaces)
}

/// 正規化標籤：去除前後空白與開頭 `#`，並以不分大小寫方式去重保留原始大小寫。
pub fn normalize_tags(tags: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in tags {
        let clean = raw.trim().trim_start_matches('#').trim();
        if clean.is_empty() {
            continue;
        }
        let key = clean.to_lowercase();
        if seen.insert(key) {
            out.push(clean.to_string());
        }
    }
    out
}

pub fn sanitize_writing_filename(title: &str, ext: &str) -> String {
    let invalid = ['<', '>', ':', '"', '/', '\\', '|', '?', '*'];
    let cleaned: String = title
        .trim()
        .chars()
        .filter(|c| !c.is_control() && !invalid.contains(c))
        .take(80)
        .collect();
    let stem = cleaned.trim().trim_matches('.');
    let final_stem = if stem.is_empty() {
        "writing-export"
    } else {
        stem
    };
    format!("{}.{}", final_stem, ext.trim_start_matches('.'))
}

fn parse_tags_json(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

fn serialize_tags(tags: &[String]) -> String {
    serde_json::to_string(tags).unwrap_or_else(|_| "[]".to_string())
}

fn map_chapter(r: &Row<'_>) -> rusqlite::Result<WritingChapter> {
    Ok(WritingChapter {
        id: r.get(0)?,
        work_id: r.get(1)?,
        title: r.get(2)?,
        content: r.get(3)?,
        synopsis: r.get(4)?,
        status: WritingStatus::from_db(&r.get::<_, String>(5)?),
        seq: r.get(6)?,
        created_at: r.get::<_, i64>(7)?.max(0) as u64,
        updated_at: r.get::<_, i64>(8)?.max(0) as u64,
    })
}

fn map_lore(r: &Row<'_>) -> rusqlite::Result<WritingLoreEntry> {
    Ok(WritingLoreEntry {
        id: r.get(0)?,
        work_id: r.get(1)?,
        category: LoreCategory::from_db(&r.get::<_, String>(2)?),
        title: r.get(3)?,
        aliases: r.get(4)?,
        content: r.get(5)?,
        seq: r.get(6)?,
        created_at: r.get::<_, i64>(7)?.max(0) as u64,
        updated_at: r.get::<_, i64>(8)?.max(0) as u64,
    })
}

/// 複製作品時讀取的欄位：環境、標題、類型、簡介、風格、標籤、狀態、格式。
type CopySourceRow = (
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    String,
);

struct WorkRow {
    id: String,
    project_id: Option<String>,
    title: String,
    kind: WritingWorkKind,
    format: WritingWorkFormat,
    summary: String,
    style_prompt: String,
    tags: Vec<String>,
    status: WritingStatus,
    pinned: bool,
    created_at: u64,
    updated_at: u64,
}

fn map_work_row(r: &Row<'_>) -> rusqlite::Result<WorkRow> {
    let tags_raw: String = r.get(6)?;
    Ok(WorkRow {
        id: r.get(0)?,
        project_id: r.get(1)?,
        title: r.get(2)?,
        kind: WritingWorkKind::from_db(&r.get::<_, String>(3)?),
        summary: r.get(4)?,
        style_prompt: r.get(5)?,
        tags: parse_tags_json(&tags_raw),
        status: WritingStatus::from_db(&r.get::<_, String>(7)?),
        pinned: r.get::<_, i64>(8)? != 0,
        created_at: r.get::<_, i64>(9)?.max(0) as u64,
        updated_at: r.get::<_, i64>(10)?.max(0) as u64,
        format: WritingWorkFormat::from_db(&r.get::<_, String>(11)?),
    })
}

fn build_work_summary(
    index: &Connection,
    shard: &Connection,
    row: WorkRow,
) -> Result<WritingWorkSummary, String> {
    let mut chapter_count = 0usize;
    let mut total_words = 0usize;
    let mut total_chars = 0usize;
    let mut first_content = String::new();

    {
        let mut stmt = shard
            .prepare(
                "SELECT content FROM writing_chapters WHERE work_id = ?1 ORDER BY seq ASC, created_at ASC",
            )
            .map_err(|e| format!("統計章節字數失敗：{}", e))?;
        let contents = stmt
            .query_map(params![&row.id], |r| r.get::<_, String>(0))
            .map_err(|e| format!("查詢章節內容失敗：{}", e))?;
        for item in contents {
            let content = item.map_err(|e| format!("讀取章節內容失敗：{}", e))?;
            if chapter_count == 0 {
                first_content = content.clone();
            }
            let (w, c) = count_text_words_and_chars(&content);
            total_words += w;
            total_chars += c;
            chapter_count += 1;
        }
    }

    let lore_count: i64 = shard
        .query_row(
            "SELECT COUNT(*) FROM writing_lore_entries WHERE work_id = ?1",
            params![&row.id],
            |r| r.get(0),
        )
        .map_err(|e| format!("統計設定集數量失敗：{}", e))?;

    let preview = if !row.summary.trim().is_empty() {
        compact_preview(&row.summary)
    } else {
        compact_preview(&first_content)
    };

    let project_ids = list_link_project_ids(index, "writing_work_projects", "work_id", &row.id)?;

    Ok(WritingWorkSummary {
        id: row.id,
        project_id: row.project_id,
        project_ids,
        title: row.title,
        kind: row.kind,
        format: row.format,
        summary: row.summary,
        style_prompt: row.style_prompt,
        tags: row.tags,
        status: row.status,
        pinned: row.pinned,
        chapter_count,
        lore_count: lore_count.max(0) as usize,
        total_words,
        total_chars,
        preview,
        created_at: row.created_at,
        updated_at: row.updated_at,
    })
}

fn get_work_summary_sync(
    index: &Connection,
    shard: &Connection,
    work_id: &str,
) -> Result<WritingWorkSummary, String> {
    let row = shard
        .query_row(
            "SELECT id, project_id, title, kind, summary, style_prompt, tags_json, status, pinned, created_at, updated_at, format
             FROM writing_works WHERE id = ?1",
            params![work_id],
            map_work_row,
        )
        .optional()
        .map_err(|e| format!("查詢作品失敗：{}", e))?
        .ok_or_else(|| format!("找不到文本作品：{}", work_id))?;
    build_work_summary(index, shard, row)
}

fn list_chapters_sync(conn: &Connection, work_id: &str) -> Result<Vec<WritingChapter>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, work_id, title, content, synopsis, status, seq, created_at, updated_at
             FROM writing_chapters
             WHERE work_id = ?1
             ORDER BY seq ASC, created_at ASC, id ASC",
        )
        .map_err(|e| format!("查詢章節列表失敗：{}", e))?;
    stmt.query_map(params![work_id], map_chapter)
        .and_then(|rows| rows.collect())
        .map_err(|e| format!("讀取章節列表失敗：{}", e))
}

fn list_lore_sync(conn: &Connection, work_id: &str) -> Result<Vec<WritingLoreEntry>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, work_id, category, title, aliases, content, seq, created_at, updated_at
             FROM writing_lore_entries
             WHERE work_id = ?1
             ORDER BY category ASC, seq ASC, updated_at DESC, id ASC",
        )
        .map_err(|e| format!("查詢設定集失敗：{}", e))?;
    stmt.query_map(params![work_id], map_lore)
        .and_then(|rows| rows.collect())
        .map_err(|e| format!("讀取設定集失敗：{}", e))
}

fn get_work_detail_sync(
    index: &Connection,
    shard: &Connection,
    work_id: &str,
) -> Result<WritingWorkDetail, String> {
    let work = get_work_summary_sync(index, shard, work_id)?;
    let chapters = list_chapters_sync(shard, work_id)?;
    let lore = list_lore_sync(shard, work_id)?;
    Ok(WritingWorkDetail {
        work,
        chapters,
        lore,
    })
}

fn touch_work(conn: &Connection, work_id: &str, now: u64) -> Result<(), String> {
    conn.execute(
        "UPDATE writing_works SET updated_at = ?1 WHERE id = ?2",
        params![now as i64, work_id],
    )
    .map_err(|e| format!("更新作品時間失敗：{}", e))?;
    Ok(())
}

/// 在 UTF-8 字串中尋找 `needle_lower`（不分大小寫）並萃取前後約 30 字元的片段。
pub(crate) fn extract_snippet_ci(text: &str, needle_lower: &str) -> Option<String> {
    if needle_lower.is_empty() || text.is_empty() {
        return None;
    }
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = flat.chars().collect();
    let needle_chars: Vec<char> = needle_lower.chars().collect();
    if needle_chars.is_empty() {
        return None;
    }

    // 以字元為單位進行大小寫不敏感搜尋，避免 to_lowercase() 改變位元組長度導致索引偏移
    let flat_lower = flat.to_lowercase();
    let lower_byte_idx = flat_lower.find(needle_lower)?;
    let match_char_start = flat_lower[..lower_byte_idx].chars().count();
    let match_char_end = (match_char_start + needle_chars.len()).min(chars.len());

    let context = 30usize;
    let start = match_char_start.saturating_sub(context);
    let end = (match_char_end + context).min(chars.len());

    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    for &ch in &chars[start..end] {
        out.push(ch);
    }
    if end < chars.len() {
        out.push('…');
    }
    Some(out)
}

fn work_matches_query(conn: &Connection, work: &WorkRow, needle_lower: &str) -> Result<bool, String> {
    if work.title.to_lowercase().contains(needle_lower)
        || work.summary.to_lowercase().contains(needle_lower)
        || work.style_prompt.to_lowercase().contains(needle_lower)
        || work.tags.iter().any(|t| t.to_lowercase().contains(needle_lower))
    {
        return Ok(true);
    }

    let pattern = format!("%{}%", needle_lower.replace('%', "\\%").replace('_', "\\_"));
    let chapter_hit: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM writing_chapters
             WHERE work_id = ?1
               AND (LOWER(title) LIKE ?2 ESCAPE '\\'
                 OR LOWER(synopsis) LIKE ?2 ESCAPE '\\'
                 OR LOWER(content) LIKE ?2 ESCAPE '\\')",
            params![&work.id, &pattern],
            |r| r.get(0),
        )
        .map_err(|e| format!("篩選章節失敗：{}", e))?;
    if chapter_hit > 0 {
        return Ok(true);
    }

    let lore_hit: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM writing_lore_entries
             WHERE work_id = ?1
               AND (LOWER(title) LIKE ?2 ESCAPE '\\'
                 OR LOWER(aliases) LIKE ?2 ESCAPE '\\'
                 OR LOWER(content) LIKE ?2 ESCAPE '\\')",
            params![&work.id, &pattern],
            |r| r.get(0),
        )
        .map_err(|e| format!("篩選設定集失敗：{}", e))?;
    Ok(lore_hit > 0)
}

/// 跨分片搬移整部文本作品（含章節與設定卡）；先寫目標分片、再改索引、最後刪除來源分片。
pub(crate) fn relocate_writing_work_sync(
    ctx: &mut ChatDbContext,
    work_id: &str,
    from_shard: &str,
    to_shard: &str,
    new_primary_pid: Option<&str>,
    new_env_id: &str,
) -> Result<(), String> {
    if from_shard == to_shard {
        let (index, shard) = ctx.index_and_shard(from_shard)?;
        shard
            .execute(
                "UPDATE writing_works SET project_id = ?1, environment_id = ?2 WHERE id = ?3",
                params![new_primary_pid, new_env_id, work_id],
            )
            .map_err(|e| format!("同步作品主要專案失敗：{}", e))?;
        index
            .execute(
                "UPDATE writing_work_index SET environment_id = ?1 WHERE work_id = ?2",
                params![new_env_id, work_id],
            )
            .map_err(|e| format!("更新作品索引環境失敗：{}", e))?;
        return Ok(());
    }

    let (index, src_conn, dst_conn) = ctx.index_and_two_shards(from_shard, to_shard)?;
    let source: Option<CopySourceRow> = src_conn
        .query_row(
            "SELECT environment_id, title, kind, summary, style_prompt, tags_json, status, format
             FROM writing_works WHERE id = ?1",
            params![work_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("讀取要搬移的作品失敗：{}", e))?;
    let Some((_, title, kind, summary, style_prompt, tags_json, status, work_format)) = source
    else {
        return Err(format!("找不到要搬移的作品：{}", work_id));
    };
    let (pinned, created_at, updated_at): (i64, i64, i64) = src_conn
        .query_row(
            "SELECT pinned, created_at, updated_at FROM writing_works WHERE id = ?1",
            params![work_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|e| format!("讀取作品時間失敗：{}", e))?;
    let chapters = list_chapters_sync(src_conn, work_id)?;
    let lores = list_lore_sync(src_conn, work_id)?;

    let tx = dst_conn
        .transaction()
        .map_err(|e| format!("開啟目標分片作品搬移交易失敗：{}", e))?;
    tx.execute("DELETE FROM writing_works WHERE id = ?1", params![work_id])
        .map_err(|e| format!("清理目標分片舊作品失敗：{}", e))?;
    tx.execute(
        "INSERT INTO writing_works (id, environment_id, project_id, title, kind, summary, style_prompt, tags_json, status, pinned, created_at, updated_at, format)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            work_id,
            new_env_id,
            new_primary_pid,
            title,
            kind,
            summary,
            style_prompt,
            tags_json,
            status,
            pinned,
            created_at,
            updated_at,
            work_format,
        ],
    )
    .map_err(|e| format!("搬移作品至目標分片失敗：{}", e))?;
    for c in chapters {
        tx.execute(
            "INSERT INTO writing_chapters (id, work_id, title, content, synopsis, status, seq, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                c.id,
                work_id,
                c.title,
                c.content,
                c.synopsis,
                c.status.as_str(),
                c.seq,
                c.created_at as i64,
                c.updated_at as i64,
            ],
        )
        .map_err(|e| format!("搬移章節至目標分片失敗：{}", e))?;
    }
    for l in lores {
        tx.execute(
            "INSERT INTO writing_lore_entries (id, work_id, category, title, aliases, content, seq, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                l.id,
                work_id,
                l.category.as_str(),
                l.title,
                l.aliases,
                l.content,
                l.seq,
                l.created_at as i64,
                l.updated_at as i64,
            ],
        )
        .map_err(|e| format!("搬移設定卡至目標分片失敗：{}", e))?;
    }
    tx.commit()
        .map_err(|e| format!("提交目標分片作品搬移失敗：{}", e))?;

    index
        .execute(
            "UPDATE writing_work_index SET owner_shard = ?1, environment_id = ?2 WHERE work_id = ?3",
            params![to_shard, new_env_id, work_id],
        )
        .map_err(|e| format!("更新作品分片索引失敗：{}", e))?;
    src_conn
        .execute("DELETE FROM writing_works WHERE id = ?1", params![work_id])
        .map_err(|e| format!("刪除來源分片舊作品失敗：{}", e))?;
    Ok(())
}

fn sync_work_primary_or_relocate(ctx: &mut ChatDbContext, work_id: &str) -> Result<(), String> {
    let Some((owner_shard, env_id)) =
        lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", work_id)?
    else {
        return Ok(());
    };
    let next_pid = first_project_id(&ctx.index, "writing_work_projects", "work_id", work_id)?;
    let target_shard = shard_key(&env_id, next_pid.as_deref());
    relocate_writing_work_sync(
        ctx,
        work_id,
        &owner_shard,
        &target_shard,
        next_pid.as_deref(),
        &env_id,
    )
}

fn lookup_work_by_chapter(
    index: &Connection,
    chapter_id: &str,
) -> Result<Option<(String, String)>, String> {
    let work_id: Option<String> = index
        .query_row(
            "SELECT work_id FROM writing_chapter_index WHERE chapter_id = ?1",
            params![chapter_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("查詢章節索引失敗：{}", e))?;
    let Some(work_id) = work_id else {
        return Ok(None);
    };
    let Some((shard, _)) = lookup_owner_shard(index, "writing_work_index", "work_id", &work_id)?
    else {
        return Ok(None);
    };
    Ok(Some((work_id, shard)))
}

fn lookup_work_by_lore(
    index: &Connection,
    lore_id: &str,
) -> Result<Option<(String, String)>, String> {
    let work_id: Option<String> = index
        .query_row(
            "SELECT work_id FROM writing_lore_index WHERE lore_id = ?1",
            params![lore_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("查詢設定卡索引失敗：{}", e))?;
    let Some(work_id) = work_id else {
        return Ok(None);
    };
    let Some((shard, _)) = lookup_owner_shard(index, "writing_work_index", "work_id", &work_id)?
    else {
        return Ok(None);
    };
    Ok(Some((work_id, shard)))
}

impl ChatStore {
    pub async fn list_writing_works(
        &self,
        environment_id: String,
        project_id: Option<String>,
        query: Option<String>,
    ) -> Result<Vec<WritingWorkSummary>, String> {
        self.run_ctx(move |ctx| {
            let key = project_key(project_id.as_deref());
            let entries: Vec<(String, String)> = {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT i.work_id, i.owner_shard
                         FROM writing_work_projects p
                         INNER JOIN writing_work_index i ON i.work_id = p.work_id
                         WHERE i.environment_id = ?1 AND p.project_key = ?2",
                    )
                    .map_err(|e| format!("查詢文本作品索引失敗：{}", e))?;
                stmt.query_map(params![&environment_id, key], |r| Ok((r.get(0)?, r.get(1)?)))
                    .and_then(|r| r.collect())
                    .map_err(|e| format!("讀取文本作品索引失敗：{}", e))?
            };
            let mut by_shard: HashMap<String, Vec<String>> = HashMap::new();
            for (wid, shard) in entries {
                by_shard.entry(shard).or_default().push(wid);
            }
            let needle = query
                .as_deref()
                .map(|s| s.trim().to_lowercase())
                .filter(|s| !s.is_empty());

            let mut out = Vec::new();
            for (shard_name, ids) in by_shard {
                let placeholders = std::iter::repeat_n("?", ids.len())
                    .collect::<Vec<_>>()
                    .join(",");
                let sql = format!(
                    "SELECT id, project_id, title, kind, summary, style_prompt, tags_json, status, pinned, created_at, updated_at, format
                     FROM writing_works WHERE id IN ({placeholders})"
                );
                let (index, shard) = ctx.index_and_shard(&shard_name)?;
                let mut stmt = shard
                    .prepare(&sql)
                    .map_err(|e| format!("查詢分片文本作品失敗：{}", e))?;
                let params_vec: Vec<&dyn rusqlite::ToSql> =
                    ids.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
                let rows: Vec<WorkRow> = stmt
                    .query_map(params_vec.as_slice(), map_work_row)
                    .and_then(|r| r.collect())
                    .map_err(|e| format!("讀取分片文本作品失敗：{}", e))?;
                drop(stmt);
                for row in rows {
                    if let Some(ref q) = needle
                        && !work_matches_query(shard, &row, q)?
                    {
                        continue;
                    }
                    out.push(build_work_summary(index, shard, row)?);
                }
            }
            out.sort_by(|a, b| {
                b.pinned
                    .cmp(&a.pinned)
                    .then_with(|| b.updated_at.cmp(&a.updated_at))
                    .then_with(|| a.id.cmp(&b.id))
            });
            Ok(out)
        })
        .await
    }

    pub async fn get_writing_work(&self, work_id: String) -> Result<WritingWorkDetail, String> {
        self.run_ctx(move |ctx| {
            let Some((owner_shard, _)) =
                lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", &work_id)?
            else {
                return Err(format!("找不到文本作品：{}", work_id));
            };
            let (index, shard) = ctx.index_and_shard(&owner_shard)?;
            get_work_detail_sync(index, shard, &work_id)
        })
        .await
    }

    pub async fn create_writing_work(
        &self,
        environment_id: String,
        input: WritingWorkInput,
    ) -> Result<WritingWorkDetail, String> {
        let title = input.title.trim().to_string();
        if title.is_empty() {
            return Err("作品標題不可為空白".to_string());
        }
        let summary = input.summary.trim().to_string();
        let style_prompt = input.style_prompt.trim().to_string();
        let tags = normalize_tags(input.tags);
        let initial_content = input.initial_content.unwrap_or_default();

        self.run_ctx(move |ctx| {
            let now = now_unix_millis();
            let work_id = next_id("work");
            let chapter_id = next_id("chap");
            let tags_json = serialize_tags(&tags);
            let owner_shard = shard_key(&environment_id, input.project_id.as_deref());
            let (index, shard) = ctx.index_and_shard(&owner_shard)?;

            let tx = shard
                .transaction()
                .map_err(|e| format!("開啟交易失敗：{}", e))?;
            tx.execute(
                "INSERT INTO writing_works (id, environment_id, project_id, title, kind, summary, style_prompt, tags_json, status, pinned, created_at, updated_at, format)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, ?10, ?10, ?11)",
                params![
                    &work_id,
                    &environment_id,
                    &input.project_id,
                    &title,
                    input.kind.as_str(),
                    &summary,
                    &style_prompt,
                    &tags_json,
                    input.status.as_str(),
                    now as i64,
                    input.format.as_str(),
                ],
            )
            .map_err(|e| format!("建立文本作品失敗：{}", e))?;
            tx.execute(
                "INSERT INTO writing_chapters (id, work_id, title, content, synopsis, status, seq, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, '', ?5, 0, ?6, ?6)",
                params![
                    &chapter_id,
                    &work_id,
                    input.kind.default_first_chapter_title(),
                    &initial_content,
                    input.status.as_str(),
                    now as i64,
                ],
            )
            .map_err(|e| format!("建立預設章節失敗：{}", e))?;
            tx.commit()
                .map_err(|e| format!("提交建立作品失敗：{}", e))?;

            let idx_tx = index
                .transaction()
                .map_err(|e| format!("開啟建立作品索引交易失敗：{}", e))?;
            idx_tx
                .execute(
                    "INSERT INTO writing_work_index (work_id, owner_shard, environment_id)
                     VALUES (?1, ?2, ?3)",
                    params![&work_id, &owner_shard, &environment_id],
                )
                .map_err(|e| format!("寫入作品索引失敗：{}", e))?;
            idx_tx
                .execute(
                    "INSERT INTO writing_chapter_index (chapter_id, work_id) VALUES (?1, ?2)",
                    params![&chapter_id, &work_id],
                )
                .map_err(|e| format!("寫入章節索引失敗：{}", e))?;
            insert_project_link(
                &idx_tx,
                "writing_work_projects",
                "work_id",
                &work_id,
                input.project_id.as_deref(),
                now as i64,
            )?;
            if let Err(err) = idx_tx.commit() {
                let _ = shard.execute("DELETE FROM writing_works WHERE id = ?1", params![&work_id]);
                return Err(format!("提交建立作品索引失敗：{}", err));
            }
            get_work_detail_sync(index, shard, &work_id)
        })
        .await
    }

    /// 單筆交易內完整寫入作品、所有章節與設定集卡片（用於無痕保存與多章節匯入）。
    pub async fn save_full_writing_work(
        &self,
        environment_id: String,
        input: WritingFullWorkInput,
    ) -> Result<WritingWorkDetail, String> {
        let title = input.title.trim().to_string();
        if title.is_empty() {
            return Err("作品標題不可為空白".to_string());
        }
        let summary = input.summary.trim().to_string();
        let style_prompt = input.style_prompt.trim().to_string();
        let tags = normalize_tags(input.tags);

        self.run_ctx(move |ctx| {
            let now = now_unix_millis();
            let work_id = next_id("work");
            let tags_json = serialize_tags(&tags);
            let owner_shard = shard_key(&environment_id, input.project_id.as_deref());
            let (index, shard) = ctx.index_and_shard(&owner_shard)?;

            let mut chapter_ids = Vec::new();
            let mut lore_ids = Vec::new();

            let tx = shard
                .transaction()
                .map_err(|e| format!("開啟交易失敗：{}", e))?;
            tx.execute(
                "INSERT INTO writing_works (id, environment_id, project_id, title, kind, summary, style_prompt, tags_json, status, pinned, created_at, updated_at, format)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12)",
                params![
                    &work_id,
                    &environment_id,
                    &input.project_id,
                    &title,
                    input.kind.as_str(),
                    &summary,
                    &style_prompt,
                    &tags_json,
                    input.status.as_str(),
                    i64::from(input.pinned),
                    now as i64,
                    input.format.as_str(),
                ],
            )
            .map_err(|e| format!("儲存文本作品失敗：{}", e))?;

            if input.chapters.is_empty() {
                let cid = next_id("chap");
                tx.execute(
                    "INSERT INTO writing_chapters (id, work_id, title, content, synopsis, status, seq, created_at, updated_at)
                     VALUES (?1, ?2, ?3, '', '', ?4, 0, ?5, ?5)",
                    params![
                        &cid,
                        &work_id,
                        input.kind.default_first_chapter_title(),
                        input.status.as_str(),
                        now as i64,
                    ],
                )
                .map_err(|e| format!("建立預設章節失敗：{}", e))?;
                chapter_ids.push(cid);
            } else {
                for (idx, chap) in input.chapters.into_iter().enumerate() {
                    let chap_title = {
                        let t = chap.title.trim();
                        if t.is_empty() {
                            format!("第 {} 章", idx + 1)
                        } else {
                            t.to_string()
                        }
                    };
                    let cid = next_id("chap");
                    tx.execute(
                        "INSERT INTO writing_chapters (id, work_id, title, content, synopsis, status, seq, created_at, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
                        params![
                            &cid,
                            &work_id,
                            &chap_title,
                            &chap.content,
                            chap.synopsis.trim(),
                            chap.status.as_str(),
                            idx as i64,
                            now as i64,
                        ],
                    )
                    .map_err(|e| format!("儲存章節失敗：{}", e))?;
                    chapter_ids.push(cid);
                }
            }

            for (idx, lore) in input.lore.into_iter().enumerate() {
                let lore_title = lore.title.trim();
                if lore_title.is_empty() {
                    continue;
                }
                let lid = next_id("lore");
                tx.execute(
                    "INSERT INTO writing_lore_entries (id, work_id, category, title, aliases, content, seq, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
                    params![
                        &lid,
                        &work_id,
                        lore.category.as_str(),
                        lore_title,
                        lore.aliases.trim(),
                        &lore.content,
                        idx as i64,
                        now as i64,
                    ],
                )
                .map_err(|e| format!("儲存設定集失敗：{}", e))?;
                lore_ids.push(lid);
            }
            tx.commit()
                .map_err(|e| format!("提交儲存作品失敗：{}", e))?;

            let idx_tx = index
                .transaction()
                .map_err(|e| format!("開啟儲存作品索引交易失敗：{}", e))?;
            idx_tx
                .execute(
                    "INSERT INTO writing_work_index (work_id, owner_shard, environment_id)
                     VALUES (?1, ?2, ?3)",
                    params![&work_id, &owner_shard, &environment_id],
                )
                .map_err(|e| format!("寫入作品索引失敗：{}", e))?;
            insert_project_link(
                &idx_tx,
                "writing_work_projects",
                "work_id",
                &work_id,
                input.project_id.as_deref(),
                now as i64,
            )?;
            for cid in chapter_ids {
                idx_tx
                    .execute(
                        "INSERT INTO writing_chapter_index (chapter_id, work_id) VALUES (?1, ?2)",
                        params![cid, &work_id],
                    )
                    .map_err(|e| format!("寫入章節索引失敗：{}", e))?;
            }
            for lid in lore_ids {
                idx_tx
                    .execute(
                        "INSERT INTO writing_lore_index (lore_id, work_id) VALUES (?1, ?2)",
                        params![lid, &work_id],
                    )
                    .map_err(|e| format!("寫入設定卡索引失敗：{}", e))?;
            }
            if let Err(err) = idx_tx.commit() {
                let _ = shard.execute("DELETE FROM writing_works WHERE id = ?1", params![&work_id]);
                return Err(format!("提交儲存作品索引失敗：{}", err));
            }
            get_work_detail_sync(index, shard, &work_id)
        })
        .await
    }

    pub async fn update_writing_work(
        &self,
        work_id: String,
        input: WritingWorkUpdateInput,
    ) -> Result<WritingWorkSummary, String> {
        self.run_ctx(move |ctx| {
            let Some((owner_shard, _)) =
                lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", &work_id)?
            else {
                return Err(format!("找不到文本作品：{}", work_id));
            };
            let (index, shard) = ctx.index_and_shard(&owner_shard)?;
            let cur = shard
                .query_row(
                    "SELECT id, project_id, title, kind, summary, style_prompt, tags_json, status, pinned, created_at, updated_at, format
                     FROM writing_works WHERE id = ?1",
                    params![&work_id],
                    map_work_row,
                )
                .optional()
                .map_err(|e| format!("查詢文本作品失敗：{}", e))?
                .ok_or_else(|| format!("找不到文本作品：{}", work_id))?;

            let next_title = match input.title {
                Some(t) => {
                    let clean = t.trim().to_string();
                    if clean.is_empty() {
                        return Err("作品標題不可為空白".to_string());
                    }
                    clean
                }
                None => cur.title,
            };
            let next_kind = input.kind.unwrap_or(cur.kind);
            let next_format = input.format.unwrap_or(cur.format);
            let next_summary = input
                .summary
                .map(|s| s.trim().to_string())
                .unwrap_or(cur.summary);
            let next_style_prompt = input
                .style_prompt
                .map(|s| s.trim().to_string())
                .unwrap_or(cur.style_prompt);
            let next_tags = input.tags.map(normalize_tags).unwrap_or(cur.tags);
            let next_status = input.status.unwrap_or(cur.status);
            let next_pinned = input.pinned.unwrap_or(cur.pinned);
            let now = now_unix_millis();

            shard
                .execute(
                    "UPDATE writing_works
                     SET title = ?1, kind = ?2, summary = ?3, style_prompt = ?4, tags_json = ?5, status = ?6, pinned = ?7, updated_at = ?8, format = ?9
                     WHERE id = ?10",
                    params![
                        &next_title,
                        next_kind.as_str(),
                        &next_summary,
                        &next_style_prompt,
                        serialize_tags(&next_tags),
                        next_status.as_str(),
                        i64::from(next_pinned),
                        now as i64,
                        next_format.as_str(),
                        &work_id,
                    ],
                )
                .map_err(|e| format!("更新文本作品失敗：{}", e))?;

            get_work_summary_sync(index, shard, &work_id)
        })
        .await
    }

    /// 跨專案搬移；不變更 `updated_at` 以免打亂作品列表排序。
    pub async fn move_writing_work(
        &self,
        work_id: String,
        project_id: Option<String>,
    ) -> Result<(), String> {
        self.move_writing_work_from(work_id, None, project_id).await
    }

    /// 若指定 `from_project_key`（`""` 代表一般），僅移除該專案關聯並加入目標專案，保留其他專案關聯。
    pub async fn move_writing_work_from(
        &self,
        work_id: String,
        from_project_key: Option<String>,
        project_id: Option<String>,
    ) -> Result<(), String> {
        self.run_ctx(move |ctx| {
            let Some((_, env_id)) =
                lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", &work_id)?
            else {
                return Err(format!("找不到文本作品：{}", work_id));
            };
            let tx = ctx
                .index
                .transaction()
                .map_err(|e| format!("開啟移動文本作品交易失敗：{}", e))?;
            let resolved = resolve_project_memberships(&tx, &env_id, vec![project_id])?;
            let target_pid = resolved.into_iter().next().flatten();
            let now = now_unix_millis() as i64;

            if let Some(from_key) = from_project_key {
                tx.execute(
                    "DELETE FROM writing_work_projects WHERE work_id = ?1 AND project_key = ?2",
                    params![&work_id, &from_key],
                )
                .map_err(|e| format!("移除原專案關聯失敗：{}", e))?;
            } else {
                tx.execute(
                    "DELETE FROM writing_work_projects WHERE work_id = ?1",
                    params![&work_id],
                )
                .map_err(|e| format!("清除原專案關聯失敗：{}", e))?;
            }
            insert_project_link(
                &tx,
                "writing_work_projects",
                "work_id",
                &work_id,
                target_pid.as_deref(),
                now,
            )?;
            tx.commit()
                .map_err(|e| format!("提交移動文本作品交易失敗：{}", e))?;
            sync_work_primary_or_relocate(ctx, &work_id)?;
            Ok(())
        })
        .await
    }

    /// 更新文本作品所屬的多個專案（不複製作品、章節或設定卡，也不變更 `updated_at`）。
    pub async fn set_writing_work_projects(
        &self,
        work_id: String,
        project_ids: Vec<Option<String>>,
    ) -> Result<Vec<Option<String>>, String> {
        self.run_ctx(move |ctx| {
            let Some((_, env_id)) =
                lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", &work_id)?
            else {
                return Err(format!("找不到文本作品：{}", work_id));
            };
            let tx = ctx
                .index
                .transaction()
                .map_err(|e| format!("開啟更新作品專案交易失敗：{}", e))?;
            let resolved = resolve_project_memberships(&tx, &env_id, project_ids)?;
            let keep_keys: HashSet<String> = resolved
                .iter()
                .map(|p| project_key(p.as_deref()).to_string())
                .collect();

            let existing = list_link_project_ids(&tx, "writing_work_projects", "work_id", &work_id)?;
            for pid in existing {
                let key = project_key(pid.as_deref());
                if !keep_keys.contains(key) {
                    tx.execute(
                        "DELETE FROM writing_work_projects WHERE work_id = ?1 AND project_key = ?2",
                        params![&work_id, key],
                    )
                    .map_err(|e| format!("移除作品專案關聯失敗：{}", e))?;
                }
            }
            let now = now_unix_millis() as i64;
            for pid in &resolved {
                insert_project_link(
                    &tx,
                    "writing_work_projects",
                    "work_id",
                    &work_id,
                    pid.as_deref(),
                    now,
                )?;
            }
            let final_ids =
                list_link_project_ids(&tx, "writing_work_projects", "work_id", &work_id)?;
            tx.commit()
                .map_err(|e| format!("提交更新作品專案交易失敗：{}", e))?;
            sync_work_primary_or_relocate(ctx, &work_id)?;
            Ok(final_ids)
        })
        .await
    }

    /// 僅從指定專案移除作品關聯，保留作品與章節實體；若只剩下這一個專案則拒絕操作。
    pub async fn remove_writing_work_from_project(
        &self,
        work_id: String,
        project_id: Option<String>,
    ) -> Result<(), String> {
        self.run_ctx(move |ctx| {
            let tx = ctx
                .index
                .transaction()
                .map_err(|e| format!("開啟移除作品關聯交易失敗：{}", e))?;
            let key = project_key(project_id.as_deref());
            let other_count: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM writing_work_projects WHERE work_id = ?1 AND project_key != ?2",
                    params![&work_id, key],
                    |r| r.get(0),
                )
                .map_err(|e| format!("檢查作品所屬專案失敗：{}", e))?;
            if other_count == 0 {
                return Err("此項目僅屬於目前專案，無法只移除關聯".to_string());
            }
            tx.execute(
                "DELETE FROM writing_work_projects WHERE work_id = ?1 AND project_key = ?2",
                params![&work_id, key],
            )
            .map_err(|e| format!("移除作品專案關聯失敗：{}", e))?;
            tx.commit()
                .map_err(|e| format!("提交移除作品關聯交易失敗：{}", e))?;
            sync_work_primary_or_relocate(ctx, &work_id)?;
            Ok(())
        })
        .await
    }

    /// 完整深複製文本作品（含所有章節與設定集條目）到指定專案，`None` 代表「一般」。
    pub async fn copy_writing_work(
        &self,
        work_id: String,
        project_id: Option<String>,
    ) -> Result<WritingWorkSummary, String> {
        self.run_ctx(move |ctx| {
            let Some((src_shard, environment_id)) =
                lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", &work_id)?
            else {
                return Err(format!("找不到文本作品：{}", work_id));
            };
            let dst_shard = shard_key(&environment_id, project_id.as_deref());
            let new_work_id = next_id("work");
            let now = now_unix_millis() as i64;

            let mut new_chap_ids = Vec::new();
            let mut new_lore_ids = Vec::new();

            let (source, chapters, lores) = {
                let src_conn = ctx.open_shard(&src_shard)?;
                let source: CopySourceRow = src_conn
                    .query_row(
                        "SELECT environment_id, title, kind, summary, style_prompt, tags_json, status, format
                         FROM writing_works WHERE id = ?1",
                        params![&work_id],
                        |r| {
                            Ok((
                                r.get(0)?,
                                r.get(1)?,
                                r.get(2)?,
                                r.get(3)?,
                                r.get(4)?,
                                r.get(5)?,
                                r.get(6)?,
                                r.get(7)?,
                            ))
                        },
                    )
                    .optional()
                    .map_err(|e| format!("查詢原文本作品失敗：{}", e))?
                    .ok_or_else(|| format!("找不到文本作品：{}", work_id))?;
                let chapters = list_chapters_sync(src_conn, &work_id)?;
                let lores = list_lore_sync(src_conn, &work_id)?;
                (source, chapters, lores)
            };

            let (index, dst_conn) = ctx.index_and_shard(&dst_shard)?;
            let tx = dst_conn
                .transaction()
                .map_err(|e| format!("開啟複製文本作品交易失敗：{}", e))?;
            tx.execute(
                "INSERT INTO writing_works (id, environment_id, project_id, title, kind, summary, style_prompt, tags_json, status, pinned, created_at, updated_at, format)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, ?10, ?10, ?11)",
                params![
                    &new_work_id,
                    &environment_id,
                    &project_id,
                    source.1,
                    source.2,
                    source.3,
                    source.4,
                    source.5,
                    source.6,
                    now,
                    source.7,
                ],
            )
            .map_err(|e| format!("建立文本作品副本失敗：{}", e))?;
            for c in chapters {
                let new_ch_id = next_id("chap");
                tx.execute(
                    "INSERT INTO writing_chapters (id, work_id, title, content, synopsis, status, seq, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
                    params![
                        &new_ch_id,
                        &new_work_id,
                        c.title,
                        c.content,
                        c.synopsis,
                        c.status.as_str(),
                        c.seq,
                        now,
                    ],
                )
                .map_err(|e| format!("複製章節失敗：{}", e))?;
                new_chap_ids.push(new_ch_id);
            }
            for l in lores {
                let new_lore_id = next_id("lore");
                tx.execute(
                    "INSERT INTO writing_lore_entries (id, work_id, category, title, aliases, content, seq, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
                    params![
                        &new_lore_id,
                        &new_work_id,
                        l.category.as_str(),
                        l.title,
                        l.aliases,
                        l.content,
                        l.seq,
                        now,
                    ],
                )
                .map_err(|e| format!("複製設定條目失敗：{}", e))?;
                new_lore_ids.push(new_lore_id);
            }
            tx.commit()
                .map_err(|e| format!("提交複製文本作品交易失敗：{}", e))?;

            let idx_tx = index
                .transaction()
                .map_err(|e| format!("開啟複製作品索引交易失敗：{}", e))?;
            idx_tx
                .execute(
                    "INSERT INTO writing_work_index (work_id, owner_shard, environment_id)
                     VALUES (?1, ?2, ?3)",
                    params![&new_work_id, &dst_shard, &environment_id],
                )
                .map_err(|e| format!("寫入作品副本索引失敗：{}", e))?;
            insert_project_link(
                &idx_tx,
                "writing_work_projects",
                "work_id",
                &new_work_id,
                project_id.as_deref(),
                now,
            )?;
            for cid in new_chap_ids {
                idx_tx
                    .execute(
                        "INSERT INTO writing_chapter_index (chapter_id, work_id) VALUES (?1, ?2)",
                        params![cid, &new_work_id],
                    )
                    .map_err(|e| format!("寫入章節副本索引失敗：{}", e))?;
            }
            for lid in new_lore_ids {
                idx_tx
                    .execute(
                        "INSERT INTO writing_lore_index (lore_id, work_id) VALUES (?1, ?2)",
                        params![lid, &new_work_id],
                    )
                    .map_err(|e| format!("寫入設定卡副本索引失敗：{}", e))?;
            }
            idx_tx
                .commit()
                .map_err(|e| format!("提交複製作品索引交易失敗：{}", e))?;
            get_work_summary_sync(index, dst_conn, &new_work_id)
        })
        .await
    }

    pub async fn delete_writing_work(&self, work_id: String) -> Result<(), String> {
        self.run_ctx(move |ctx| {
            let Some((owner_shard, _)) =
                lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", &work_id)?
            else {
                return Err(format!("找不到文本作品：{}", work_id));
            };
            let (index, shard) = ctx.index_and_shard(&owner_shard)?;
            let affected = shard
                .execute("DELETE FROM writing_works WHERE id = ?1", params![&work_id])
                .map_err(|e| format!("刪除文本作品失敗：{}", e))?;
            index
                .execute(
                    "DELETE FROM writing_work_index WHERE work_id = ?1",
                    params![&work_id],
                )
                .map_err(|e| format!("刪除文本作品索引失敗：{}", e))?;
            if affected == 0 {
                return Err(format!("找不到文本作品：{}", work_id));
            }
            Ok(())
        })
        .await
    }

    pub async fn create_writing_chapter(
        &self,
        input: WritingChapterInput,
    ) -> Result<WritingChapter, String> {
        self.run_ctx(move |ctx| {
            let Some((owner_shard, _)) =
                lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", &input.work_id)?
            else {
                return Err(format!("找不到文本作品：{}", input.work_id));
            };
            let (index, shard) = ctx.index_and_shard(&owner_shard)?;
            let tx = shard
                .transaction()
                .map_err(|e| format!("開啟交易失敗：{}", e))?;
            let (max_seq, count): (i64, i64) = tx
                .query_row(
                    "SELECT COALESCE(MAX(seq), -1), COUNT(*) FROM writing_chapters WHERE work_id = ?1",
                    params![&input.work_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .map_err(|e| format!("讀取章節順序失敗：{}", e))?;
            let next_seq = max_seq + 1;
            let title = {
                let clean = input.title.trim();
                if clean.is_empty() {
                    format!("第 {} 章", count + 1)
                } else {
                    clean.to_string()
                }
            };
            let now = now_unix_millis();
            let id = next_id("chap");
            let synopsis = input.synopsis.trim().to_string();

            tx.execute(
                "INSERT INTO writing_chapters (id, work_id, title, content, synopsis, status, seq, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
                params![
                    &id,
                    &input.work_id,
                    &title,
                    &input.content,
                    &synopsis,
                    input.status.as_str(),
                    next_seq,
                    now as i64,
                ],
            )
            .map_err(|e| format!("建立章節失敗：{}", e))?;
            touch_work(&tx, &input.work_id, now)?;
            tx.commit()
                .map_err(|e| format!("提交建立章節失敗：{}", e))?;
            index
                .execute(
                    "INSERT INTO writing_chapter_index (chapter_id, work_id) VALUES (?1, ?2)",
                    params![&id, &input.work_id],
                )
                .map_err(|e| format!("寫入章節索引失敗：{}", e))?;

            Ok(WritingChapter {
                id,
                work_id: input.work_id,
                title,
                content: input.content,
                synopsis,
                status: input.status,
                seq: next_seq,
                created_at: now,
                updated_at: now,
            })
        })
        .await
    }

    pub async fn update_writing_chapter(
        &self,
        chapter_id: String,
        input: WritingChapterUpdateInput,
    ) -> Result<WritingChapter, String> {
        self.run_ctx(move |ctx| {
            let Some((_, owner_shard)) = lookup_work_by_chapter(&ctx.index, &chapter_id)? else {
                return Err(format!("找不到章節：{}", chapter_id));
            };
            let shard = ctx.open_shard(&owner_shard)?;
            let cur = shard
                .query_row(
                    "SELECT id, work_id, title, content, synopsis, status, seq, created_at, updated_at
                     FROM writing_chapters WHERE id = ?1",
                    params![&chapter_id],
                    map_chapter,
                )
                .optional()
                .map_err(|e| format!("查詢章節失敗：{}", e))?
                .ok_or_else(|| format!("找不到章節：{}", chapter_id))?;

            let next_title = match input.title {
                Some(t) => {
                    let clean = t.trim().to_string();
                    if clean.is_empty() {
                        return Err("章節標題不可為空白".to_string());
                    }
                    clean
                }
                None => cur.title,
            };
            let next_content = input.content.unwrap_or(cur.content);
            let next_synopsis = input
                .synopsis
                .map(|s| s.trim().to_string())
                .unwrap_or(cur.synopsis);
            let next_status = input.status.unwrap_or(cur.status);
            let now = now_unix_millis();

            let tx = shard
                .transaction()
                .map_err(|e| format!("開啟交易失敗：{}", e))?;
            tx.execute(
                "UPDATE writing_chapters
                 SET title = ?1, content = ?2, synopsis = ?3, status = ?4, updated_at = ?5
                 WHERE id = ?6",
                params![
                    &next_title,
                    &next_content,
                    &next_synopsis,
                    next_status.as_str(),
                    now as i64,
                    &chapter_id,
                ],
            )
            .map_err(|e| format!("更新章節失敗：{}", e))?;
            touch_work(&tx, &cur.work_id, now)?;
            tx.commit()
                .map_err(|e| format!("提交更新章節失敗：{}", e))?;

            Ok(WritingChapter {
                id: cur.id,
                work_id: cur.work_id,
                title: next_title,
                content: next_content,
                synopsis: next_synopsis,
                status: next_status,
                seq: cur.seq,
                created_at: cur.created_at,
                updated_at: now,
            })
        })
        .await
    }

    pub async fn reorder_writing_chapters(
        &self,
        work_id: String,
        chapter_ids: Vec<String>,
    ) -> Result<Vec<WritingChapter>, String> {
        self.run_ctx(move |ctx| {
            let Some((owner_shard, _)) =
                lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", &work_id)?
            else {
                return Err(format!("找不到文本作品：{}", work_id));
            };
            let shard = ctx.open_shard(&owner_shard)?;
            let tx = shard
                .transaction()
                .map_err(|e| format!("開啟交易失敗：{}", e))?;
            let existing: Vec<String> = {
                let mut stmt = tx
                    .prepare(
                        "SELECT id FROM writing_chapters WHERE work_id = ?1 ORDER BY seq ASC, created_at ASC, id ASC",
                    )
                    .map_err(|e| format!("查詢章節順序失敗：{}", e))?;
                stmt.query_map(params![&work_id], |r| r.get(0))
                    .and_then(|rows| rows.collect())
                    .map_err(|e| format!("讀取章節順序失敗：{}", e))?
            };
            let existing_set: HashSet<&str> = existing.iter().map(String::as_str).collect();
            let mut seen = HashSet::new();
            let mut final_order: Vec<String> = Vec::with_capacity(existing.len());

            for cid in chapter_ids {
                if existing_set.contains(cid.as_str()) && seen.insert(cid.clone()) {
                    final_order.push(cid);
                }
            }
            for cid in existing {
                if seen.insert(cid.clone()) {
                    final_order.push(cid);
                }
            }

            let now = now_unix_millis();
            for (idx, cid) in final_order.iter().enumerate() {
                tx.execute(
                    "UPDATE writing_chapters SET seq = ?1 WHERE id = ?2 AND work_id = ?3",
                    params![idx as i64, cid, &work_id],
                )
                .map_err(|e| format!("更新章節順序失敗：{}", e))?;
            }
            touch_work(&tx, &work_id, now)?;
            tx.commit()
                .map_err(|e| format!("提交章節排序失敗：{}", e))?;

            list_chapters_sync(shard, &work_id)
        })
        .await
    }

    pub async fn delete_writing_chapter(&self, chapter_id: String) -> Result<(), String> {
        self.run_ctx(move |ctx| {
            let Some((work_id, owner_shard)) = lookup_work_by_chapter(&ctx.index, &chapter_id)?
            else {
                return Err(format!("找不到章節：{}", chapter_id));
            };
            let (index, shard) = ctx.index_and_shard(&owner_shard)?;
            let now = now_unix_millis();
            let tx = shard
                .transaction()
                .map_err(|e| format!("開啟交易失敗：{}", e))?;
            tx.execute(
                "DELETE FROM writing_chapters WHERE id = ?1",
                params![&chapter_id],
            )
            .map_err(|e| format!("刪除章節失敗：{}", e))?;
            touch_work(&tx, &work_id, now)?;
            tx.commit()
                .map_err(|e| format!("提交刪除章節失敗：{}", e))?;
            index
                .execute(
                    "DELETE FROM writing_chapter_index WHERE chapter_id = ?1",
                    params![&chapter_id],
                )
                .map_err(|e| format!("刪除章節索引失敗：{}", e))?;
            Ok(())
        })
        .await
    }

    pub async fn create_writing_lore(
        &self,
        input: WritingLoreInput,
    ) -> Result<WritingLoreEntry, String> {
        let title = input.title.trim().to_string();
        if title.is_empty() {
            return Err("設定卡標題不可為空白".to_string());
        }
        let aliases = input.aliases.trim().to_string();

        self.run_ctx(move |ctx| {
            let Some((owner_shard, _)) =
                lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", &input.work_id)?
            else {
                return Err(format!("找不到文本作品：{}", input.work_id));
            };
            let (index, shard) = ctx.index_and_shard(&owner_shard)?;
            let tx = shard
                .transaction()
                .map_err(|e| format!("開啟交易失敗：{}", e))?;
            let max_seq: i64 = tx
                .query_row(
                    "SELECT COALESCE(MAX(seq), -1) FROM writing_lore_entries WHERE work_id = ?1",
                    params![&input.work_id],
                    |r| r.get(0),
                )
                .map_err(|e| format!("讀取設定集順序失敗：{}", e))?;
            let seq = max_seq + 1;
            let now = now_unix_millis();
            let id = next_id("lore");

            tx.execute(
                "INSERT INTO writing_lore_entries (id, work_id, category, title, aliases, content, seq, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
                params![
                    &id,
                    &input.work_id,
                    input.category.as_str(),
                    &title,
                    &aliases,
                    &input.content,
                    seq,
                    now as i64,
                ],
            )
            .map_err(|e| format!("建立設定卡失敗：{}", e))?;
            touch_work(&tx, &input.work_id, now)?;
            tx.commit()
                .map_err(|e| format!("提交建立設定卡失敗：{}", e))?;
            index
                .execute(
                    "INSERT INTO writing_lore_index (lore_id, work_id) VALUES (?1, ?2)",
                    params![&id, &input.work_id],
                )
                .map_err(|e| format!("寫入設定卡索引失敗：{}", e))?;

            Ok(WritingLoreEntry {
                id,
                work_id: input.work_id,
                category: input.category,
                title,
                aliases,
                content: input.content,
                seq,
                created_at: now,
                updated_at: now,
            })
        })
        .await
    }

    pub async fn update_writing_lore(
        &self,
        lore_id: String,
        input: WritingLoreUpdateInput,
    ) -> Result<WritingLoreEntry, String> {
        self.run_ctx(move |ctx| {
            let Some((_, owner_shard)) = lookup_work_by_lore(&ctx.index, &lore_id)? else {
                return Err(format!("找不到設定卡：{}", lore_id));
            };
            let shard = ctx.open_shard(&owner_shard)?;
            let cur = shard
                .query_row(
                    "SELECT id, work_id, category, title, aliases, content, seq, created_at, updated_at
                     FROM writing_lore_entries WHERE id = ?1",
                    params![&lore_id],
                    map_lore,
                )
                .optional()
                .map_err(|e| format!("查詢設定卡失敗：{}", e))?
                .ok_or_else(|| format!("找不到設定卡：{}", lore_id))?;

            let next_title = match input.title {
                Some(t) => {
                    let clean = t.trim().to_string();
                    if clean.is_empty() {
                        return Err("設定卡標題不可為空白".to_string());
                    }
                    clean
                }
                None => cur.title,
            };
            let next_category = input.category.unwrap_or(cur.category);
            let next_aliases = input
                .aliases
                .map(|s| s.trim().to_string())
                .unwrap_or(cur.aliases);
            let next_content = input.content.unwrap_or(cur.content);
            let now = now_unix_millis();

            let tx = shard
                .transaction()
                .map_err(|e| format!("開啟交易失敗：{}", e))?;
            tx.execute(
                "UPDATE writing_lore_entries
                 SET category = ?1, title = ?2, aliases = ?3, content = ?4, updated_at = ?5
                 WHERE id = ?6",
                params![
                    next_category.as_str(),
                    &next_title,
                    &next_aliases,
                    &next_content,
                    now as i64,
                    &lore_id,
                ],
            )
            .map_err(|e| format!("更新設定卡失敗：{}", e))?;
            touch_work(&tx, &cur.work_id, now)?;
            tx.commit()
                .map_err(|e| format!("提交更新設定卡失敗：{}", e))?;

            Ok(WritingLoreEntry {
                id: cur.id,
                work_id: cur.work_id,
                category: next_category,
                title: next_title,
                aliases: next_aliases,
                content: next_content,
                seq: cur.seq,
                created_at: cur.created_at,
                updated_at: now,
            })
        })
        .await
    }

    pub async fn delete_writing_lore(&self, lore_id: String) -> Result<(), String> {
        self.run_ctx(move |ctx| {
            let Some((work_id, owner_shard)) = lookup_work_by_lore(&ctx.index, &lore_id)? else {
                return Err(format!("找不到設定卡：{}", lore_id));
            };
            let (index, shard) = ctx.index_and_shard(&owner_shard)?;
            let now = now_unix_millis();
            let tx = shard
                .transaction()
                .map_err(|e| format!("開啟交易失敗：{}", e))?;
            tx.execute(
                "DELETE FROM writing_lore_entries WHERE id = ?1",
                params![&lore_id],
            )
            .map_err(|e| format!("刪除設定卡失敗：{}", e))?;
            touch_work(&tx, &work_id, now)?;
            tx.commit()
                .map_err(|e| format!("提交刪除設定卡失敗：{}", e))?;
            index
                .execute(
                    "DELETE FROM writing_lore_index WHERE lore_id = ?1",
                    params![&lore_id],
                )
                .map_err(|e| format!("刪除設定卡索引失敗：{}", e))?;
            Ok(())
        })
        .await
    }

    /// 指定環境與專案內跨作品、章節與設定集全文搜尋；`project_id` 為 `None` 代表該環境的「一般」。
    pub async fn search_writing(
        &self,
        environment_id: String,
        project_id: Option<String>,
        query: String,
    ) -> Result<Vec<WritingSearchHit>, String> {
        let needle = query.trim().to_lowercase();
        if needle.is_empty() {
            return Ok(Vec::new());
        }
        self.run_ctx(move |ctx| {
            let key = project_key(project_id.as_deref());
            let entries: Vec<(String, String)> = {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT i.work_id, i.owner_shard
                         FROM writing_work_projects p
                         INNER JOIN writing_work_index i ON i.work_id = p.work_id
                         WHERE i.environment_id = ?1 AND p.project_key = ?2",
                    )
                    .map_err(|e| format!("搜尋作品索引失敗：{}", e))?;
                stmt.query_map(params![&environment_id, key], |r| Ok((r.get(0)?, r.get(1)?)))
                    .and_then(|rows| rows.collect())
                    .map_err(|e| format!("讀取作品索引失敗：{}", e))?
            };
            let mut by_shard: HashMap<String, Vec<String>> = HashMap::new();
            for (wid, shard) in entries {
                by_shard.entry(shard).or_default().push(wid);
            }

            let mut hits = Vec::new();
            for (shard_name, ids) in by_shard {
                let placeholders = std::iter::repeat_n("?", ids.len())
                    .collect::<Vec<_>>()
                    .join(",");
                let sql = format!(
                    "SELECT id, project_id, title, kind, summary, style_prompt, tags_json, status, pinned, created_at, updated_at, format
                     FROM writing_works WHERE id IN ({placeholders})"
                );
                let shard = ctx.open_shard(&shard_name)?;
                let mut stmt = shard
                    .prepare(&sql)
                    .map_err(|e| format!("搜尋分片作品失敗：{}", e))?;
                let params_vec: Vec<&dyn rusqlite::ToSql> =
                    ids.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
                let works: Vec<WorkRow> = stmt
                    .query_map(params_vec.as_slice(), map_work_row)
                    .and_then(|rows| rows.collect())
                    .map_err(|e| format!("讀取分片作品失敗：{}", e))?;
                drop(stmt);

                for work in works {
                    let tags_joined = work.tags.join(" ");
                    if let Some(snippet) = extract_snippet_ci(&work.summary, &needle)
                        .or_else(|| extract_snippet_ci(&tags_joined, &needle))
                        .or_else(|| extract_snippet_ci(&work.title, &needle))
                    {
                        hits.push(WritingSearchHit {
                            work_id: Some(work.id.clone()),
                            work_title: work.title.clone(),
                            work_kind: Some(work.kind),
                            target_kind: "work".to_string(),
                            target_id: work.id.clone(),
                            target_title: work.title.clone(),
                            lore_category: None,
                            snippet,
                            updated_at: work.updated_at,
                        });
                    }

                    for chap in list_chapters_sync(shard, &work.id)? {
                        if let Some(snippet) = extract_snippet_ci(&chap.content, &needle)
                            .or_else(|| extract_snippet_ci(&chap.synopsis, &needle))
                            .or_else(|| extract_snippet_ci(&chap.title, &needle))
                        {
                            hits.push(WritingSearchHit {
                                work_id: Some(work.id.clone()),
                                work_title: work.title.clone(),
                                work_kind: Some(work.kind),
                                target_kind: "chapter".to_string(),
                                target_id: chap.id,
                                target_title: chap.title,
                                lore_category: None,
                                snippet,
                                updated_at: chap.updated_at,
                            });
                        }
                    }

                    for lore in list_lore_sync(shard, &work.id)? {
                        if let Some(snippet) = extract_snippet_ci(&lore.content, &needle)
                            .or_else(|| extract_snippet_ci(&lore.aliases, &needle))
                            .or_else(|| extract_snippet_ci(&lore.title, &needle))
                        {
                            hits.push(WritingSearchHit {
                                work_id: Some(work.id.clone()),
                                work_title: work.title.clone(),
                                work_kind: Some(work.kind),
                                target_kind: "lore".to_string(),
                                target_id: lore.id,
                                target_title: lore.title,
                                lore_category: Some(lore.category),
                                snippet,
                                updated_at: lore.updated_at,
                            });
                        }
                    }
                }
            }

            let own_shard = shard_key(&environment_id, project_id.as_deref());
            let own_conn = ctx.open_shard(&own_shard)?;
            crate::writing_shared_lore::push_shared_lore_hits(
                own_conn,
                &environment_id,
                project_id.as_deref(),
                &needle,
                &mut hits,
            )?;

            hits.sort_by_key(|a| std::cmp::Reverse(a.updated_at));
            hits.truncate(80);
            Ok(hits)
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::ProjectInput;

    fn temp_store(name: &str) -> (ChatStore, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("gufo_writing_{}_{}", name, now_unix_millis()));
        (ChatStore::with_db_path(dir.join("chat.db")), dir)
    }

    #[test]
    fn test_count_text_words_and_chars() {
        assert_eq!(count_text_words_and_chars(""), (0, 0));
        assert_eq!(count_text_words_and_chars("   \n\t "), (0, 0));
        assert_eq!(count_text_words_and_chars("繁體中文測試"), (6, 6));
        assert_eq!(
            count_text_words_and_chars("Hello, don't stop-motion world!"),
            (4, 28)
        );
        assert_eq!(count_text_words_and_chars("第1章 Hello 世界 2026"), (7, 14));
        assert_eq!(count_text_words_and_chars("日本語テスト"), (6, 6));
    }

    #[test]
    fn test_normalize_tags_and_filename_sanitization() {
        assert_eq!(
            normalize_tags(vec![
                " #奇幻 ".into(),
                "Sci-Fi".into(),
                "sci-fi".into(),
                "".into(),
                "#".into(),
                "長篇".into()
            ]),
            vec!["奇幻", "Sci-Fi", "長篇"]
        );
        assert_eq!(
            sanitize_writing_filename("星際:迷航/第一章?", "md"),
            "星際迷航第一章.md"
        );
        assert_eq!(sanitize_writing_filename("///", "txt"), "writing-export.txt");
    }

    #[test]
    fn test_extract_snippet_ci_utf8_safe() {
        let text = "這是一段包含繁體中文關鍵字「星空列車」的長文本內容，測試前後文擷取是否安全不崩潰。";
        let snippet = extract_snippet_ci(text, "星空列車").unwrap();
        assert!(snippet.contains("星空列車"));
        assert!(extract_snippet_ci("No Match", "abc").is_none());
    }

    #[tokio::test]
    async fn test_writing_crud_reorder_search_and_move() {
        let (store, dir) = temp_store("crud");
        let p1 = store
            .create_project(
                "public".into(),
                ProjectInput {
                    name: "長篇計畫".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap()
            .id;
        let p2 = store
            .create_project(
                "public".into(),
                ProjectInput {
                    name: "短篇合集".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap()
            .id;

        // 建立作品與預設第一章
        assert!(
            store
                .create_writing_work(
                    "public".into(),
                    WritingWorkInput {
                        project_id: Some(p1.clone()),
                        title: "   ".into(),
                        kind: WritingWorkKind::Book,
                        format: WritingWorkFormat::Prose,
                        summary: String::new(),
                        style_prompt: String::new(),
                        tags: vec![],
                        status: WritingStatus::Draft,
                        initial_content: None,
                    }
                )
                .await
                .is_err()
        );

        let detail = store
            .create_writing_work(
                "public".into(),
                WritingWorkInput {
                    project_id: Some(p1.clone()),
                    title: "霧都手札".into(),
                    kind: WritingWorkKind::Book,
                    format: WritingWorkFormat::GameScript,
                    summary: "蒸氣龐克懸疑故事".into(),
                    style_prompt: "冷冽懸疑筆觸".into(),
                    tags: vec!["#懸疑".into(), "長篇".into()],
                    status: WritingStatus::Draft,
                    initial_content: Some("霧氣籠罩了整座港口。".into()),
                },
            )
            .await
            .unwrap();
        assert_eq!(detail.chapters.len(), 1);
        assert_eq!(detail.chapters[0].title, "第一章");
        assert_eq!(detail.work.total_words, 9);
        assert_eq!(detail.work.style_prompt, "冷冽懸疑筆觸");
        assert_eq!(detail.work.format, WritingWorkFormat::GameScript);

        let renamed = store
            .update_writing_work(
                detail.work.id.clone(),
                WritingWorkUpdateInput {
                    title: Some("霧都手札・修訂版".into()),
                    style_prompt: Some("保留冷冽氛圍，強化對話張力".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(renamed.title, "霧都手札・修訂版");
        assert_eq!(renamed.style_prompt, "保留冷冽氛圍，強化對話張力");
        // 未指定格式的更新（例如只改標題）不可重設格式
        assert_eq!(renamed.format, WritingWorkFormat::GameScript);

        let reformatted = store
            .update_writing_work(
                detail.work.id.clone(),
                WritingWorkUpdateInput {
                    format: Some(WritingWorkFormat::Screenplay),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(reformatted.format, WritingWorkFormat::Screenplay);
        assert_eq!(
            store
                .list_writing_works("public".into(), Some(p1.clone()), Some("霧都".into()))
                .await
                .unwrap()[0]
                .format,
            WritingWorkFormat::Screenplay
        );

        let c1 = detail.chapters[0].id.clone();
        let c2 = store
            .create_writing_chapter(WritingChapterInput {
                work_id: detail.work.id.clone(),
                title: "第二章".into(),
                content: "Detecive 林在鐘塔發現線索。".into(),
                synopsis: "鐘塔對峙".into(),
                status: WritingStatus::Revising,
            })
            .await
            .unwrap();
        let c3 = store
            .create_writing_chapter(WritingChapterInput {
                work_id: detail.work.id.clone(),
                title: String::new(), // 自動命名
                content: "尾聲。".into(),
                synopsis: String::new(),
                status: WritingStatus::Completed,
            })
            .await
            .unwrap();
        assert_eq!(c3.title, "第 3 章");

        // 重排章節順序：c3, c1, c2
        let reordered = store
            .reorder_writing_chapters(
                detail.work.id.clone(),
                vec![c3.id.clone(), c1.clone()],
            )
            .await
            .unwrap();
        assert_eq!(
            reordered.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            vec![c3.id.as_str(), c1.as_str(), c2.id.as_str()]
        );

        // 新增與更新設定集
        let lore = store
            .create_writing_lore(WritingLoreInput {
                work_id: detail.work.id.clone(),
                category: LoreCategory::Character,
                title: "林硯".into(),
                aliases: "鐘塔偵探".into(),
                content: "精通機械鐘錶與密碼學。".into(),
            })
            .await
            .unwrap();
        let updated_lore = store
            .update_writing_lore(
                lore.id.clone(),
                WritingLoreUpdateInput {
                    category: Some(LoreCategory::World),
                    aliases: Some("首席鐘錶師".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(updated_lore.category, LoreCategory::World);
        assert_eq!(updated_lore.aliases, "首席鐘錶師");

        // 專案內全文搜尋（嚴格隔離專案）
        let hits_p1 = store.search_writing("public".into(), Some(p1.clone()), "鐘塔".into()).await.unwrap();
        assert_eq!(hits_p1.len(), 1);
        assert_eq!(hits_p1[0].target_kind, "chapter");
        assert!(store.search_writing("public".into(), Some(p2.clone()), "鐘塔".into()).await.unwrap().is_empty());
        assert!(store.search_writing("public".into(), None, "鐘塔".into()).await.unwrap().is_empty());

        let lore_hits = store.search_writing("public".into(), Some(p1.clone()), "密碼學".into()).await.unwrap();
        assert_eq!(lore_hits.len(), 1);
        assert_eq!(lore_hits[0].target_kind, "lore");
        assert_eq!(lore_hits[0].lore_category, Some(LoreCategory::World));

        // 跨專案搬移
        store
            .move_writing_work(detail.work.id.clone(), Some(p2.clone()))
            .await
            .unwrap();
        assert!(store.list_writing_works("public".into(), Some(p1.clone()), None).await.unwrap().is_empty());
        assert_eq!(store.list_writing_works("public".into(), Some(p2.clone()), None).await.unwrap().len(), 1);

        // 刪除專案：保留內容時轉為一般
        store.delete_project(p2, false).await.unwrap();
        assert_eq!(store.list_writing_works("public".into(), None, None).await.unwrap().len(), 1);

        // 完整儲存另一作品到 p1，再測試連同內容刪除
        let full = store
            .save_full_writing_work(
                "public".into(),
                WritingFullWorkInput {
                    project_id: Some(p1.clone()),
                    title: "無痕草稿".into(),
                    kind: WritingWorkKind::Article,
                    format: WritingWorkFormat::Prose,
                    summary: "從無痕保存".into(),
                    style_prompt: "散文風格".into(),
                    tags: vec!["散文".into()],
                    status: WritingStatus::Draft,
                    pinned: true,
                    chapters: vec![WritingFullChapterInput {
                        title: "正文".into(),
                        content: "月光灑落書桌。".into(),
                        synopsis: String::new(),
                        status: WritingStatus::Draft,
                    }],
                    lore: vec![WritingFullLoreInput {
                        category: LoreCategory::Note,
                        title: "靈感來源".into(),
                        aliases: String::new(),
                        content: "雨夜咖啡館".into(),
                    }],
                },
            )
            .await
            .unwrap();
        assert_eq!(full.chapters.len(), 1);
        assert_eq!(full.lore.len(), 1);
        assert!(full.work.pinned);

        store.delete_project(p1, true).await.unwrap();
        assert!(store.get_writing_work(full.work.id).await.is_err());
        // 一般區域的作品不受影響
        assert_eq!(store.list_writing_works("public".into(), None, None).await.unwrap().len(), 1);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn test_work_format_text_matches_between_database_and_frontend() {
        for format in [
            WritingWorkFormat::Prose,
            WritingWorkFormat::GameScript,
            WritingWorkFormat::Screenplay,
        ] {
            assert_eq!(
                serde_json::to_value(format).unwrap(),
                serde_json::json!(format.as_str())
            );
            assert_eq!(WritingWorkFormat::from_db(format.as_str()), format);
        }
        assert_eq!(
            WritingWorkFormat::from_db("unknown"),
            WritingWorkFormat::Prose
        );
    }

    #[tokio::test]
    async fn test_copy_writing_work_duplicates_chapters_and_lore() {
        let (store, dir) = temp_store("copy_work");
        let p1 = store
            .create_project(
                "public".into(),
                ProjectInput {
                    name: "P1".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap()
            .id;
        let p2 = store
            .create_project(
                "public".into(),
                ProjectInput {
                    name: "P2".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap()
            .id;

        let orig = store
            .save_full_writing_work(
                "public".into(),
                WritingFullWorkInput {
                    project_id: Some(p1.clone()),
                    title: "長篇草稿".into(),
                    kind: WritingWorkKind::Book,
                    format: WritingWorkFormat::GameScript,
                    summary: "簡介".into(),
                    style_prompt: "第三人稱".into(),
                    tags: vec!["奇幻".into()],
                    status: WritingStatus::Revising,
                    pinned: true,
                    chapters: vec![
                        WritingFullChapterInput {
                            title: "序章".into(),
                            content: "風起。".into(),
                            synopsis: String::new(),
                            status: WritingStatus::Completed,
                        },
                        WritingFullChapterInput {
                            title: "第一章".into(),
                            content: "雲湧。".into(),
                            synopsis: "相遇".into(),
                            status: WritingStatus::Draft,
                        },
                    ],
                    lore: vec![WritingFullLoreInput {
                        category: LoreCategory::Character,
                        title: "主角".into(),
                        aliases: "阿明".into(),
                        content: "旅人".into(),
                    }],
                },
            )
            .await
            .unwrap();

        let copied = store
            .copy_writing_work(orig.work.id.clone(), Some(p2.clone()))
            .await
            .unwrap();
        assert_ne!(copied.id, orig.work.id);
        assert_eq!(copied.project_id.as_deref(), Some(p2.as_str()));
        assert_eq!(copied.title, "長篇草稿");
        assert_eq!(copied.style_prompt, "第三人稱");
        assert_eq!(orig.work.format, WritingWorkFormat::GameScript);
        assert_eq!(copied.format, WritingWorkFormat::GameScript);
        assert!(!copied.pinned);
        assert_eq!(copied.chapter_count, 2);
        assert_eq!(copied.lore_count, 1);

        // 刪除原作品後，副本所有章節與設定集皆獨立保留
        store.delete_writing_work(orig.work.id).await.unwrap();
        assert!(store.list_writing_works("public".into(), Some(p1), None).await.unwrap().is_empty());
        let detail = store.get_writing_work(copied.id).await.unwrap();
        assert_eq!(detail.chapters.len(), 2);
        assert_eq!(detail.chapters[0].title, "序章");
        assert_eq!(detail.chapters[1].content, "雲湧。");
        assert_eq!(detail.lore.len(), 1);
        assert_eq!(detail.lore[0].title, "主角");

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_shared_writing_work_searchable_across_projects() {
        let (store, dir) = temp_store("shared");
        let p1 = store
            .create_project(
                "public".into(),
                ProjectInput {
                    name: "P1".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap()
            .id;
        let p2 = store
            .create_project(
                "public".into(),
                ProjectInput {
                    name: "P2".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap()
            .id;

        let created = store
            .create_writing_work(
                "public".into(),
                WritingWorkInput {
                    project_id: Some(p1.clone()),
                    title: "跨專案共享劇本".into(),
                    kind: WritingWorkKind::Book,
                    format: WritingWorkFormat::Screenplay,
                    summary: "獨家關鍵字銀河列車".into(),
                    style_prompt: String::new(),
                    tags: vec![],
                    status: WritingStatus::Draft,
                    initial_content: Some("第一幕".into()),
                },
            )
            .await
            .unwrap();

        store
            .set_writing_work_projects(created.work.id.clone(), vec![Some(p1.clone()), Some(p2.clone())])
            .await
            .unwrap();
        let count: i64 = store
            .run_db(|conn| {
                conn.query_row("SELECT COUNT(*) FROM writing_work_index", [], |r| r.get(0))
                    .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        assert_eq!(count, 1);

        assert_eq!(
            store.search_writing("public".into(), Some(p1.clone()), "銀河列車".into()).await.unwrap().len(),
            1
        );
        assert_eq!(
            store.search_writing("public".into(), Some(p2.clone()), "銀河列車".into()).await.unwrap().len(),
            1
        );

        store.remove_writing_work_from_project(created.work.id.clone(), Some(p1.clone())).await.unwrap();
        assert!(store.list_writing_works("public".into(), Some(p1), None).await.unwrap().is_empty());
        assert_eq!(store.list_writing_works("public".into(), Some(p2.clone()), None).await.unwrap().len(), 1);
        assert_eq!(store.get_writing_work(created.work.id.clone()).await.unwrap().chapters[0].content, "第一幕");
        assert!(store.remove_writing_work_from_project(created.work.id, Some(p2)).await.is_err());

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }
}
