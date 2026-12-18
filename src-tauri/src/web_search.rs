use reqwest::header::{ACCEPT, ACCEPT_ENCODING, ACCEPT_LANGUAGE, USER_AGENT};
use reqwest::{Client, redirect};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::RwLock;
use tokio::task::JoinSet;

use crate::gufo_manager::GufoManager;

const DEFAULT_MAX_RESULTS: u32 = 5;
const DEFAULT_FETCH_TOP_N: u32 = 3;
const DEFAULT_MAX_PAGE_CHARS: u32 = 1500;
const DEFAULT_TIMEOUT_SECS: u32 = 10;
const DEFAULT_CACHE_TTL_SECS: u32 = 300;
const DEFAULT_QUERY_REWRITE_MIN_CHARS: u32 = 24;
const MAX_SEARCH_CACHE_ENTRIES: usize = 64;
const MAX_PAGE_CACHE_ENTRIES: usize = 128;
const MAX_FETCH_BYTES: usize = 512 * 1024;
const BROWSER_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

pub const DEFAULT_WEB_PROMPT_TEMPLATE: &str = "目前日期為 {{date}}。請優先依據以下「網路搜尋結果」中的最新資訊回答使用者的問題。回答時請盡量附上引用來源編號（例如 [W1]、[W2]）與重點事實；若搜尋結果無法涵蓋問題或彼此矛盾，請誠實說明，不要編造事實。\n\n【網路搜尋結果】\n{{results}}";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct WebSearchConfig {
    /// "auto" | "duckduckgo" | "bing_rss" | "searxng" | "tavily" | "brave" | "serper"
    pub provider: String,
    pub api_key: String,
    pub searxng_url: String,
    pub max_results: u32,
    pub fetch_page_content: bool,
    pub fetch_top_n: u32,
    pub max_page_chars: u32,
    pub timeout_secs: u32,
    pub region: String,
    pub prompt_template: String,
    pub cache_ttl_secs: u32,
    pub domain_allowlist: Vec<String>,
    pub domain_blocklist: Vec<String>,
    pub query_rewrite_enabled: bool,
    pub query_rewrite_min_chars: u32,
}

impl Default for WebSearchConfig {
    fn default() -> Self {
        Self {
            provider: "auto".to_string(),
            api_key: String::new(),
            searxng_url: "http://127.0.0.1:8080".to_string(),
            max_results: DEFAULT_MAX_RESULTS,
            fetch_page_content: true,
            fetch_top_n: DEFAULT_FETCH_TOP_N,
            max_page_chars: DEFAULT_MAX_PAGE_CHARS,
            timeout_secs: DEFAULT_TIMEOUT_SECS,
            region: String::new(),
            prompt_template: DEFAULT_WEB_PROMPT_TEMPLATE.to_string(),
            cache_ttl_secs: DEFAULT_CACHE_TTL_SECS,
            domain_allowlist: Vec::new(),
            domain_blocklist: Vec::new(),
            query_rewrite_enabled: false,
            query_rewrite_min_chars: DEFAULT_QUERY_REWRITE_MIN_CHARS,
        }
    }
}

impl WebSearchConfig {
    pub fn sanitized(mut self) -> Self {
        let p = self.provider.trim().to_ascii_lowercase();
        self.provider = match p.as_str() {
            "auto" | "duckduckgo" | "bing_rss" | "searxng" | "tavily" | "brave" | "serper" => p,
            _ => "auto".to_string(),
        };
        self.api_key = self.api_key.trim().to_string();
        self.searxng_url = self.searxng_url.trim().trim_end_matches('/').to_string();
        if self.searxng_url.is_empty() {
            self.searxng_url = "http://127.0.0.1:8080".to_string();
        }
        self.max_results = self.max_results.clamp(1, 10);
        self.fetch_top_n = self.fetch_top_n.clamp(1, 5);
        self.max_page_chars = self.max_page_chars.clamp(300, 6000);
        self.timeout_secs = self.timeout_secs.clamp(3, 30);
        self.region = self.region.trim().to_string();
        if self.prompt_template.trim().is_empty() {
            self.prompt_template = DEFAULT_WEB_PROMPT_TEMPLATE.to_string();
        }
        self.cache_ttl_secs = self.cache_ttl_secs.min(3600);
        self.domain_allowlist = normalize_domain_list(self.domain_allowlist);
        self.domain_blocklist = normalize_domain_list(self.domain_blocklist);
        self.query_rewrite_min_chars = self.query_rewrite_min_chars.clamp(10, 200);
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WebSearchHit {
    pub title: String,
    pub url: String,
    pub domain: String,
    pub snippet: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetched_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_date: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebSearchResponse {
    pub query: String,
    pub provider_used: String,
    pub hits: Vec<WebSearchHit>,
    pub warning: Option<String>,
    pub elapsed_ms: u64,
    #[serde(default)]
    pub from_cache: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewritten_query: Option<String>,
}

#[derive(Debug, Clone)]
pub struct LlmRewriteContext {
    pub endpoint: String,
    pub api_key: Option<String>,
    pub model: String,
}

pub fn normalize_domain_rule(raw: &str) -> Option<String> {
    let mut s = raw.trim().to_ascii_lowercase();
    if let Some(rest) = s.strip_prefix("https://") {
        s = rest.to_string();
    } else if let Some(rest) = s.strip_prefix("http://") {
        s = rest.to_string();
    }
    if let Some(slash) = s.find('/') {
        s.truncate(slash);
    }
    if let Some(colon) = s.find(':') {
        s.truncate(colon);
    }
    let s = s
        .trim_start_matches("*.")
        .trim_start_matches("www.")
        .trim_matches('.');
    if s.is_empty() || !s.contains('.') {
        return None;
    }
    if !s
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
    {
        return None;
    }
    Some(s.to_string())
}

fn normalize_domain_list(raw_list: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in raw_list {
        if let Some(norm) = normalize_domain_rule(&item)
            && seen.insert(norm.clone())
        {
            out.push(norm);
        }
    }
    out
}

pub fn domain_matches_rule(domain: &str, rule: &str) -> bool {
    let d = domain
        .trim()
        .to_ascii_lowercase()
        .trim_start_matches("www.")
        .to_string();
    let r = rule
        .trim()
        .to_ascii_lowercase()
        .trim_start_matches("www.")
        .to_string();
    if d.is_empty() || r.is_empty() {
        return false;
    }
    d == r || d.ends_with(&format!(".{}", r))
}

pub fn filter_hits_by_domains(
    hits: Vec<WebSearchHit>,
    allowlist: &[String],
    blocklist: &[String],
) -> (Vec<WebSearchHit>, usize) {
    if allowlist.is_empty() && blocklist.is_empty() {
        return (hits, 0);
    }
    let before = hits.len();
    let filtered: Vec<WebSearchHit> = hits
        .into_iter()
        .filter(|h| {
            let domain = if h.domain.trim().is_empty() {
                extract_domain(&h.url)
            } else {
                h.domain.clone()
            };
            let allowed = allowlist.is_empty()
                || allowlist.iter().any(|r| domain_matches_rule(&domain, r));
            let blocked = blocklist.iter().any(|r| domain_matches_rule(&domain, r));
            allowed && !blocked
        })
        .collect();
    let removed = before.saturating_sub(filtered.len());
    (filtered, removed)
}

pub fn sanitize_rewritten_query(raw: &str) -> Option<String> {
    // 剝除思考標籤內容
    let mut text = raw.to_string();
    while let Some(start) = text.find("<think>") {
        if let Some(end_rel) = text[start..].find("</think>") {
            text.replace_range(start..start + end_rel + "</think>".len(), " ");
        } else {
            text.truncate(start);
            break;
        }
    }

    let first_line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    let cleaned = first_line
        .trim_start_matches(|c: char| "-*•".contains(c) || c.is_whitespace())
        .trim_start_matches("查詢：")
        .trim_start_matches("關鍵字：")
        .trim_start_matches("Query:")
        .trim()
        .trim_matches(|c| c == '"' || c == '\'' || c == '`' || c == '「' || c == '」');
    let collapsed = collapse_whitespace(cleaned);
    let len = collapsed.chars().count();
    if !(2..=120).contains(&len) {
        return None;
    }
    Some(collapsed)
}

async fn rewrite_query_with_llm(
    client: &Client,
    ctx: &LlmRewriteContext,
    raw_query: &str,
) -> Option<String> {
    let ep = ctx.endpoint.trim().trim_end_matches('/');
    if !ep.starts_with("http://") && !ep.starts_with("https://") {
        return None;
    }
    let url = if ep.ends_with("/chat/completions") {
        ep.to_string()
    } else if ep.ends_with("/v1") {
        format!("{}/chat/completions", ep)
    } else {
        format!("{}/v1/chat/completions", ep)
    };

    let model = if ctx.model.trim().is_empty() {
        "flash-next"
    } else {
        ctx.model.trim()
    };

    let mut req = client
        .post(&url)
        .timeout(Duration::from_secs(4))
        .json(&serde_json::json!({
            "model": model,
            "stream": false,
            "temperature": 0.0,
            "max_tokens": 64,
            "reasoning_effort": "none",
            "chat_template_kwargs": { "enable_thinking": false },
            "messages": [
                {
                    "role": "system",
                    "content": "You rewrite long user questions into 1 concise web search query (keywords only, preserve language, no quotes, no explanation)."
                },
                {
                    "role": "user",
                    "content": raw_query
                }
            ]
        }));
    if let Some(key) = &ctx.api_key
        && !key.trim().is_empty()
    {
        req = req.bearer_auth(key.trim());
    }

    let resp = req.send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let json: serde_json::Value = resp.json().await.ok()?;
    let raw_out = json["choices"][0]["message"]["content"].as_str()?;
    sanitize_rewritten_query(raw_out)
}

pub fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for byte in input.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char);
            }
            b' ' => out.push('+'),
            b => {
                out.push('%');
                out.push(char::from_digit((b >> 4) as u32, 16).unwrap_or('0').to_ascii_uppercase());
                out.push(char::from_digit((b & 0x0F) as u32, 16).unwrap_or('0').to_ascii_uppercase());
            }
        }
    }
    out
}

pub fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            )
        {
            out.push(((h << 4) | l) as u8);
            i += 3;
            continue;
        }
        if bytes[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn decode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp_idx) = rest.find('&') {
        out.push_str(&rest[..amp_idx]);
        let after_amp = &rest[amp_idx + 1..];
        if let Some(semi_idx) = after_amp.find(';')
            && semi_idx <= 12
        {
            let entity = &after_amp[..semi_idx];
            let decoded: Option<char> = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "nbsp" => Some(' '),
                "ndash" => Some('–'),
                "mdash" => Some('—'),
                "hellip" => Some('…'),
                "lsquo" => Some('‘'),
                "rsquo" => Some('’'),
                "ldquo" => Some('“'),
                "rdquo" => Some('”'),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16).ok().and_then(char::from_u32)
                }
                _ if entity.starts_with('#') => {
                    entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                }
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                rest = &after_amp[semi_idx + 1..];
                continue;
            }
        }
        out.push('&');
        rest = after_amp;
    }
    out.push_str(rest);
    out
}

pub fn extract_domain(url: &str) -> String {
    if let Ok(parsed) = reqwest::Url::parse(url)
        && let Some(host) = parsed.host_str()
    {
        return host.trim_start_matches("www.").to_string();
    }
    String::new()
}

pub fn unwrap_ddg_redirect(href: &str) -> String {
    let decoded_href = decode_html_entities(href.trim());
    let normalized = if decoded_href.starts_with("//") {
        format!("https:{}", decoded_href)
    } else if decoded_href.starts_with('/') {
        format!("https://duckduckgo.com{}", decoded_href)
    } else {
        decoded_href
    };

    if let Some(query_start) = normalized.find('?') {
        let query = &normalized[query_start + 1..];
        for pair in query.split('&') {
            if let Some(val) = pair.strip_prefix("uddg=") {
                let target = percent_decode(val);
                if target.starts_with("http://") || target.starts_with("https://") {
                    return target;
                }
            }
        }
    }
    normalized
}

pub fn is_ddg_challenge_page(html: &str) -> bool {
    let lower = html.to_ascii_lowercase();
    lower.contains("anomaly-modal")
        || lower.contains("bots use duckduckgo")
        || lower.contains("cc=botnet")
        || (lower.contains("captcha") && lower.contains("duckduckgo"))
}

fn strip_all_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out
}

fn collapse_whitespace(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn extract_attr(attrs: &str, attr_name: &str) -> Option<String> {
    let lower = attrs.to_ascii_lowercase();
    let target = format!("{}=", attr_name.to_ascii_lowercase());
    let mut search_from = 0;
    while let Some(rel_idx) = lower[search_from..].find(&target) {
        let idx = search_from + rel_idx;
        if idx > 0 {
            let prev = lower.as_bytes()[idx - 1];
            if !prev.is_ascii_whitespace() {
                search_from = idx + target.len();
                continue;
            }
        }
        let val_start = idx + target.len();
        let rest = &attrs[val_start..];
        let trimmed = rest.trim_start();
        if let Some(after_quote) = trimmed.strip_prefix('"')
            && let Some(end) = after_quote.find('"')
        {
            return Some(after_quote[..end].to_string());
        }
        if let Some(after_quote) = trimmed.strip_prefix('\'')
            && let Some(end) = after_quote.find('\'')
        {
            return Some(after_quote[..end].to_string());
        }
        let end = trimmed
            .find(|c: char| c.is_whitespace() || c == '>')
            .unwrap_or(trimmed.len());
        return Some(trimmed[..end].to_string());
    }
    None
}

fn has_class(attrs: &str, target_class: &str) -> bool {
    extract_attr(attrs, "class")
        .map(|cls| cls.split_whitespace().any(|c| c == target_class))
        .unwrap_or(false)
}

pub fn parse_ddg_html(html: &str, max_results: usize) -> Result<Vec<WebSearchHit>, String> {
    if is_ddg_challenge_page(html) {
        return Err("DuckDuckGo 要求進行反機器人驗證 (Challenge/CAPTCHA)，無法直接擷取結果".to_string());
    }

    let lower = html.to_ascii_lowercase();
    let mut hits = Vec::new();
    let mut seen_urls = HashSet::new();
    let mut pos = 0usize;

    while hits.len() < max_results {
        let Some(rel_a) = lower[pos..].find("<a ") else {
            break;
        };
        let a_start = pos + rel_a;
        let Some(rel_gt) = html[a_start..].find('>') else {
            break;
        };
        let tag_end = a_start + rel_gt;
        let attrs = &html[a_start + 3..tag_end];
        let Some(rel_close) = lower[tag_end + 1..].find("</a>") else {
            pos = tag_end + 1;
            continue;
        };
        let inner_end = tag_end + 1 + rel_close;
        pos = inner_end + 4;

        if !has_class(attrs, "result__a") {
            continue;
        }
        let Some(href) = extract_attr(attrs, "href") else {
            continue;
        };
        let target_url = unwrap_ddg_redirect(&href);
        if (!target_url.starts_with("http://") && !target_url.starts_with("https://"))
            || target_url.contains("duckduckgo.com/y.js")
        {
            continue;
        }

        let title = collapse_whitespace(&decode_html_entities(&strip_all_tags(
            &html[tag_end + 1..inner_end],
        )));
        if title.is_empty() || !seen_urls.insert(target_url.clone()) {
            continue;
        }

        // 在接下來的區塊中尋找對應的 result__snippet（截斷至下一個 result__a 之前）
        let lookahead_end = lower[pos..]
            .find("result__a")
            .map(|off| pos + off)
            .unwrap_or_else(|| (pos + 4000).min(html.len()));
        let window = &html[pos..lookahead_end];
        let window_lower = &lower[pos..lookahead_end];
        let mut snippet = String::new();

        if let Some(snip_idx) = window_lower.find("result__snippet")
            && let Some(gt_rel) = window[snip_idx..].find('>')
        {
            let content_start = snip_idx + gt_rel + 1;
            let close_rel = window_lower[content_start..]
                .find("</a>")
                .or_else(|| window_lower[content_start..].find("</div"))
                .or_else(|| window_lower[content_start..].find("</span"));
            if let Some(end_rel) = close_rel {
                snippet = collapse_whitespace(&decode_html_entities(&strip_all_tags(
                    &window[content_start..content_start + end_rel],
                )));
            }
        }

        hits.push(WebSearchHit {
            domain: extract_domain(&target_url),
            title,
            url: target_url,
            snippet,
            fetched_content: None,
            published_date: None,
        });
    }

    Ok(hits)
}

fn extract_xml_tag(block: &str, tag: &str) -> Option<String> {
    let lower = block.to_ascii_lowercase();
    let open_pat = format!("<{}", tag.to_ascii_lowercase());
    let close_pat = format!("</{}>", tag.to_ascii_lowercase());

    let open_start = lower.find(&open_pat)?;
    let after_open = &block[open_start + open_pat.len()..];
    let gt_idx = after_open.find('>')?;
    let content_start = open_start + open_pat.len() + gt_idx + 1;
    let close_rel = lower[content_start..].find(&close_pat)?;
    let raw = block[content_start..content_start + close_rel].trim();
    let unwrapped = raw
        .strip_prefix("<![CDATA[")
        .and_then(|s| s.strip_suffix("]]>"))
        .unwrap_or(raw)
        .trim();
    Some(decode_html_entities(unwrapped))
}

pub fn parse_bing_rss(xml: &str, max_results: usize) -> Vec<WebSearchHit> {
    let lower = xml.to_ascii_lowercase();
    let mut hits = Vec::new();
    let mut seen_urls = HashSet::new();
    let mut pos = 0usize;

    while hits.len() < max_results {
        let Some(item_rel) = lower[pos..].find("<item>") else {
            break;
        };
        let item_start = pos + item_rel + 6;
        let Some(end_rel) = lower[item_start..].find("</item>") else {
            break;
        };
        let item_body = &xml[item_start..item_start + end_rel];
        pos = item_start + end_rel + 7;

        let Some(title_raw) = extract_xml_tag(item_body, "title") else {
            continue;
        };
        let Some(url_raw) = extract_xml_tag(item_body, "link") else {
            continue;
        };
        let url = unwrap_bing_news_redirect(url_raw.trim());
        if !url.starts_with("http://") && !url.starts_with("https://") {
            continue;
        }
        let title = collapse_whitespace(&strip_all_tags(&title_raw));
        if title.is_empty() || !seen_urls.insert(url.clone()) {
            continue;
        }

        let snippet = extract_xml_tag(item_body, "description")
            .map(|d| collapse_whitespace(&strip_all_tags(&d)))
            .unwrap_or_default();
        let published_date = extract_xml_tag(item_body, "pubDate")
            .map(|d| d.trim().to_string())
            .filter(|d| !d.is_empty());

        hits.push(WebSearchHit {
            domain: extract_domain(&url),
            title,
            url,
            snippet,
            fetched_content: None,
            published_date,
        });
    }

    hits
}

/// Bing 新聞 RSS 的連結會包一層 `bing.com/news/apiclick.aspx?...&url=<真實網址>`，
/// 這裡將其還原成原始新聞網址，以便正確顯示網域與擷取正文。
pub fn unwrap_bing_news_redirect(link: &str) -> String {
    let trimmed = link.trim();
    let Ok(parsed) = reqwest::Url::parse(trimmed) else {
        return trimmed.to_string();
    };
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if !(host == "bing.com" || host.ends_with(".bing.com"))
        || !parsed.path().to_ascii_lowercase().contains("apiclick")
    {
        return trimmed.to_string();
    }
    for (key, value) in parsed.query_pairs() {
        if key.eq_ignore_ascii_case("url")
            && (value.starts_with("http://") || value.starts_with("https://"))
        {
            return value.into_owned();
        }
    }
    trimmed.to_string()
}

// ── 查詢前處理、語系偵測與相關度排序 ──

fn is_han(ch: char) -> bool {
    matches!(ch as u32,
        0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x2FA1F)
}

fn is_kana(ch: char) -> bool {
    matches!(ch as u32, 0x3040..=0x30FF | 0x31F0..=0x31FF)
}

fn is_hangul(ch: char) -> bool {
    matches!(ch as u32, 0xAC00..=0xD7AF | 0x1100..=0x11FF | 0x3130..=0x318F)
}

fn is_cjk_char(ch: char) -> bool {
    is_han(ch) || is_kana(ch) || is_hangul(ch)
}

/// 去除常見的口語化前後綴（例如「請幫我查一下 … 嗎？」），讓搜尋引擎拿到乾淨的關鍵字。
pub fn normalize_search_query(raw: &str) -> String {
    const LEADING_FILLERS: &[&str] = &[
        "請問一下", "想請問", "請問", "請幫我查詢", "請幫我查", "請幫我", "請你", "可以幫我",
        "能不能幫我", "能否幫我", "幫我查詢", "幫我查", "幫我", "幫忙", "麻煩你", "麻煩",
        "我想知道", "我想問", "告訴我", "上網查一下", "上網查", "上網搜尋", "上網找", "查一下",
        "查詢一下", "搜尋一下", "搜一下", "找一下", "一下", "查 ", "search for ", "look up ", "google ",
    ];
    const TRAILING_CHARS: &[char] = &[
        '?', '？', '。', '.', '!', '！', '，', ',', '~', '～', '嗎', '吗', '呢', '吧', '啊', ' ',
    ];
    const MAX_QUERY_CHARS: usize = 150;

    let original = collapse_whitespace(raw);
    let mut q = original.clone();
    loop {
        let before = q.len();
        q = q
            .trim_start_matches(|c: char| c.is_whitespace() || "，,：:、".contains(c))
            .to_string();
        let lower = q.to_lowercase();
        for filler in LEADING_FILLERS {
            if lower.starts_with(filler)
                && lower.len() == q.len()
                && let Some(rest) = q.get(filler.len()..)
            {
                q = rest.to_string();
                break;
            }
        }
        if q.len() == before {
            break;
        }
    }
    let q = q.trim_end_matches(TRAILING_CHARS).trim().to_string();
    let q = if q.is_empty() { original } else { q };
    if q.chars().count() > MAX_QUERY_CHARS {
        q.chars().take(MAX_QUERY_CHARS).collect::<String>().trim().to_string()
    } else {
        q
    }
}

/// 依設定的地區或查詢文字推斷 Bing 市場代碼（mkt）。
/// 未指定地區時，含中文的查詢預設使用 zh-TW，避免 Bing 以英文市場處理而只匹配到數字等片段。
pub fn resolve_bing_market(region: &str, query: &str) -> Option<String> {
    let lower = region.trim().to_ascii_lowercase();
    if !lower.is_empty() {
        let mapped = match lower.as_str() {
            "wt-wt" => return None,
            "tw" | "tw-tzh" | "zh-hant" | "zh-tw" => "zh-TW",
            "hk" | "hk-tzh" | "zh-hk" => "zh-HK",
            "cn" | "cn-zh" | "zh-hans" | "zh-cn" => "zh-CN",
            "jp" | "jp-jp" | "ja-jp" => "ja-JP",
            "kr" | "kr-kr" | "ko-kr" => "ko-KR",
            "us" | "us-en" | "en-us" => "en-US",
            "uk" | "uk-en" | "en-gb" => "en-GB",
            _ => {
                let parts: Vec<&str> = lower.split('-').collect();
                if parts.len() == 2
                    && parts[0].len() == 2
                    && parts[1].len() == 2
                    && parts.iter().all(|p| p.chars().all(|c| c.is_ascii_alphabetic()))
                {
                    return Some(format!("{}-{}", parts[0], parts[1].to_ascii_uppercase()));
                }
                return None;
            }
        };
        return Some(mapped.to_string());
    }
    if query.chars().any(is_kana) {
        Some("ja-JP".to_string())
    } else if query.chars().any(is_hangul) {
        Some("ko-KR".to_string())
    } else if query.chars().any(is_han) {
        Some("zh-TW".to_string())
    } else {
        None
    }
}

/// 依設定的地區或查詢文字推斷 DuckDuckGo 地區代碼（kl）。
pub fn resolve_ddg_region(region: &str, query: &str) -> Option<String> {
    let trimmed = region.trim();
    if trimmed.is_empty() {
        return resolve_bing_market("", query).and_then(|mkt| match mkt.as_str() {
            "zh-TW" => Some("tw-tzh".to_string()),
            "ja-JP" => Some("jp-jp".to_string()),
            "ko-KR" => Some("kr-kr".to_string()),
            _ => None,
        });
    }
    let mapped = match trimmed.to_ascii_lowercase().as_str() {
        "zh-tw" | "tw" | "zh-hant" => "tw-tzh".to_string(),
        "zh-hk" | "hk" => "hk-tzh".to_string(),
        "zh-cn" | "cn" | "zh-hans" => "cn-zh".to_string(),
        "ja-jp" | "jp" => "jp-jp".to_string(),
        "ko-kr" | "kr" => "kr-kr".to_string(),
        "en-us" | "us" => "us-en".to_string(),
        "en-gb" | "uk" => "uk-en".to_string(),
        _ => trimmed.to_string(),
    };
    Some(mapped)
}

fn accept_language_for_market(market: Option<&str>) -> String {
    match market {
        Some(m) if m.starts_with("zh") => format!("{},zh;q=0.9,en;q=0.7", m),
        Some(m) => {
            let lang = m.split('-').next().unwrap_or("en");
            format!("{},{};q=0.9,en;q=0.7", m, lang)
        }
        None => "zh-TW,zh;q=0.9,en;q=0.8".to_string(),
    }
}

/// 將查詢拆成比對用的詞彙：英數字詞（長度 ≥ 2）與 CJK 連續字串的二元組（bigram）。
pub fn query_terms(query: &str) -> Vec<String> {
    const STOPWORDS: &[&str] = &[
        "the", "and", "for", "what", "how", "who", "why", "when", "where", "which", "is", "are",
        "of", "to", "in", "on", "a", "an", "do", "does", "with", "about", "please",
    ];
    fn push_unique(terms: &mut Vec<String>, t: String) {
        if !terms.contains(&t) {
            terms.push(t);
        }
    }
    fn flush_word(word: &mut String, terms: &mut Vec<String>) {
        if word.chars().count() >= 2 && !STOPWORDS.contains(&word.as_str()) {
            push_unique(terms, word.clone());
        }
        word.clear();
    }
    fn flush_cjk(run: &mut Vec<char>, terms: &mut Vec<String>) {
        if run.len() == 1 {
            push_unique(terms, run[0].to_string());
        } else {
            for pair in run.windows(2) {
                push_unique(terms, pair.iter().collect());
            }
        }
        run.clear();
    }

    let lower = query.to_lowercase();
    let mut terms: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut cjk_run: Vec<char> = Vec::new();

    for ch in lower.chars() {
        if is_cjk_char(ch) {
            flush_word(&mut word, &mut terms);
            cjk_run.push(ch);
        } else if ch.is_alphanumeric() {
            flush_cjk(&mut cjk_run, &mut terms);
            word.push(ch);
        } else {
            flush_word(&mut word, &mut terms);
            flush_cjk(&mut cjk_run, &mut terms);
        }
    }
    flush_word(&mut word, &mut terms);
    flush_cjk(&mut cjk_run, &mut terms);
    terms
}

/// 計算單筆搜尋結果與查詢詞彙的相關度（0.0 ~ 1.0）。標題命中權重 1.0，摘要命中 0.7。
pub fn relevance_score(terms: &[String], title: &str, snippet: &str) -> f32 {
    if terms.is_empty() {
        return 1.0;
    }
    let title_l = title.to_lowercase();
    let snippet_l = snippet.to_lowercase();
    let total: f32 = terms
        .iter()
        .map(|t| {
            if title_l.contains(t.as_str()) {
                1.0
            } else if snippet_l.contains(t.as_str()) {
                0.7
            } else {
                0.0
            }
        })
        .sum();
    total / terms.len() as f32
}

/// 判斷查詢是否偏向時效性（新聞、開票、最新消息等），用於提高新聞來源的排序權重。
pub fn is_time_sensitive_query(query: &str) -> bool {
    const KEYWORDS: &[&str] = &[
        "最新", "今天", "今日", "昨天", "昨日", "本週", "這週", "本月", "近期", "目前", "現在",
        "結果", "新聞", "消息", "即時", "開票", "選舉", "當選", "比分", "賽況", "股價", "颱風",
        "地震", "天氣", "發布", "公布", "宣布", "latest", "today", "news", "breaking", "result",
        "election", "score",
    ];
    let lower = query.to_lowercase();
    if KEYWORDS.iter().any(|k| lower.contains(k)) {
        return true;
    }
    // 含有 2020 年以後的年份，通常代表在問近期事件
    let digits: Vec<char> = lower.chars().collect();
    digits.windows(4).enumerate().any(|(i, w)| {
        let is_boundary_before = i == 0 || !digits[i - 1].is_ascii_digit();
        let is_boundary_after = digits.get(i + 4).is_none_or(|c| !c.is_ascii_digit());
        is_boundary_before
            && is_boundary_after
            && w.iter().all(|c| c.is_ascii_digit())
            && w.iter().collect::<String>().parse::<u32>().is_ok_and(|y| (2020..2100).contains(&y))
    })
}

const MIN_RELEVANCE: f32 = 0.3;
const NEWS_BONUS: f32 = 0.05;
const NEWS_TIME_SENSITIVE_BONUS: f32 = 0.15;

pub struct SourceBatch {
    pub provider: &'static str,
    pub is_news: bool,
    pub hits: Vec<WebSearchHit>,
}

pub struct RankOutcome {
    pub hits: Vec<WebSearchHit>,
    pub providers: Vec<&'static str>,
    pub raw_count: usize,
    pub dropped_irrelevant: usize,
}

fn normalize_url_key(url: &str) -> String {
    let no_frag = url.split('#').next().unwrap_or(url);
    let no_scheme = no_frag
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_start_matches("www.");
    no_scheme.trim_end_matches('/').to_ascii_lowercase()
}

/// 合併多個來源的結果：去除重複網址、依相關度排序，並濾除與查詢幾乎無關的結果。
pub fn merge_and_rank(query: &str, batches: Vec<SourceBatch>, max_results: usize) -> RankOutcome {
    let terms = query_terms(query);
    let time_sensitive = is_time_sensitive_query(query);
    let mut raw_count = 0usize;
    let mut dropped_irrelevant = 0usize;
    // (score, provider, hit)
    let mut candidates: Vec<(f32, &'static str, WebSearchHit)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for batch in batches {
        for (rank, hit) in batch.hits.into_iter().enumerate() {
            raw_count += 1;
            let key = normalize_url_key(&hit.url);
            if !seen.insert(key) {
                continue;
            }
            let base = relevance_score(&terms, &hit.title, &hit.snippet);
            if base < MIN_RELEVANCE {
                dropped_irrelevant += 1;
                continue;
            }
            let bonus = if batch.is_news {
                if time_sensitive { NEWS_TIME_SENSITIVE_BONUS } else { NEWS_BONUS }
            } else {
                0.0
            };
            // 保留各來源原始排序的微弱先驗
            let score = base + bonus - (rank as f32) * 0.01;
            candidates.push((score, batch.provider, hit));
        }
    }

    candidates.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    candidates.truncate(max_results);

    let mut providers: Vec<&'static str> = Vec::new();
    let mut hits = Vec::with_capacity(candidates.len());
    for (_, provider, hit) in candidates {
        if !providers.contains(&provider) {
            providers.push(provider);
        }
        hits.push(hit);
    }

    RankOutcome {
        hits,
        providers,
        raw_count,
        dropped_irrelevant,
    }
}

fn strip_ignored_blocks(html: &str, tag: &str) -> String {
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

pub fn extract_readable_text(html: &str, max_chars: usize) -> String {
    let mut cleaned = html.to_string();
    for tag in [
        "script", "style", "noscript", "svg", "iframe", "nav", "footer", "header",
    ] {
        cleaned = strip_ignored_blocks(&cleaned, tag);
    }

    let mut text = String::with_capacity(cleaned.len() / 2);
    let mut pos = 0usize;
    let bytes = cleaned.as_bytes();

    while pos < bytes.len() {
        if bytes[pos] == b'<'
            && let Some(gt_rel) = cleaned[pos..].find('>')
        {
            let tag_inner = cleaned[pos + 1..pos + gt_rel].trim();
            let tag_name = tag_inner
                .trim_start_matches('/')
                .split(|c: char| c.is_whitespace() || c == '/')
                .next()
                .unwrap_or("")
                .to_ascii_lowercase();
            let is_closing = tag_inner.starts_with('/');
            if tag_name == "br"
                || tag_name == "hr"
                || (is_closing
                    && matches!(
                        tag_name.as_str(),
                        "p" | "div"
                            | "li"
                            | "tr"
                            | "h1"
                            | "h2"
                            | "h3"
                            | "h4"
                            | "h5"
                            | "h6"
                            | "article"
                            | "section"
                            | "blockquote"
                            | "pre"
                    ))
            {
                text.push('\n');
            } else {
                text.push(' ');
            }
            pos += gt_rel + 1;
            continue;
        }

        let Some(next_lt) = cleaned[pos..].find('<') else {
            text.push_str(&cleaned[pos..]);
            break;
        };
        text.push_str(&cleaned[pos..pos + next_lt]);
        pos += next_lt;
    }

    let decoded = decode_html_entities(&text);
    let mut lines = Vec::new();
    for raw_line in decoded.lines() {
        let collapsed = collapse_whitespace(raw_line);
        if !collapsed.is_empty() {
            lines.push(collapsed);
        }
    }

    let joined = lines.join("\n");
    let total_chars = joined.chars().count();
    if total_chars <= max_chars {
        return joined;
    }
    let truncated: String = joined.chars().take(max_chars).collect();
    format!("{}...", truncated.trim_end())
}

fn is_public_ipv4(v4: Ipv4Addr) -> bool {
    if v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_broadcast()
        || v4.is_documentation()
        || v4.is_unspecified()
        || v4.is_multicast()
    {
        return false;
    }
    let oct = v4.octets();
    // CGNAT 100.64.0.0/10
    if oct[0] == 100 && (oct[1] & 0b1100_0000) == 64 {
        return false;
    }
    // 192.0.0.0/24 (IETF protocol assignments)
    if oct[0] == 192 && oct[1] == 0 && oct[2] == 0 {
        return false;
    }
    // 198.18.0.0/15 (benchmarking)
    if oct[0] == 198 && (oct[1] == 18 || oct[1] == 19) {
        return false;
    }
    // 240.0.0.0/4 (reserved)
    if oct[0] >= 240 {
        return false;
    }
    true
}

fn is_public_ipv6(v6: Ipv6Addr) -> bool {
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return is_public_ipv4(mapped);
    }
    if v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() {
        return false;
    }
    let seg = v6.segments();
    // Unique Local fc00::/7
    if (seg[0] & 0xfe00) == 0xfc00 {
        return false;
    }
    // Link-Local fe80::/10
    if (seg[0] & 0xffc0) == 0xfe80 {
        return false;
    }
    // Documentation 2001:db8::/32
    if seg[0] == 0x2001 && seg[1] == 0x0db8 {
        return false;
    }
    true
}

pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => is_public_ipv6(v6),
    }
}

pub fn is_safe_public_url(url_str: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url_str) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    let Some(raw_host) = parsed.host_str() else {
        return false;
    };
    let host = raw_host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();

    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host.ends_with(".localdomain")
    {
        return false;
    }

    if let Ok(ip) = host.parse::<IpAddr>() {
        return is_public_ip(ip);
    }

    // 拒絕無網域後綴的單標籤內網主機名稱 (如 http://metadata/)
    host.contains('.')
}

async fn host_resolves_to_public_ips(url_str: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url_str) else {
        return false;
    };
    let Some(raw_host) = parsed.host_str() else {
        return false;
    };
    let host = raw_host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = host.parse::<IpAddr>() {
        return is_public_ip(ip);
    }
    let port = parsed.port_or_known_default().unwrap_or(443);
    let Ok(addrs) = tokio::net::lookup_host((host, port)).await else {
        return false;
    };
    let mut count = 0usize;
    for addr in addrs {
        count += 1;
        if !is_public_ip(addr.ip()) {
            return false;
        }
    }
    count > 0
}

async fn validate_redirect_target(current_url: &str, location: &str) -> Option<String> {
    let base = reqwest::Url::parse(current_url).ok()?;
    let next = base.join(location).ok()?;
    let next_str = next.to_string();
    if !is_safe_public_url(&next_str) || !host_resolves_to_public_ips(&next_str).await {
        return None;
    }
    Some(next_str)
}

fn build_shared_search_client() -> Client {
    Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap_or_default()
}

fn build_shared_page_client() -> Client {
    Client::builder()
        .redirect(redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .build()
        .unwrap_or_default()
}

async fn search_duckduckgo(
    client: &Client,
    query: &str,
    cfg: &WebSearchConfig,
    limit: usize,
) -> Result<Vec<WebSearchHit>, String> {
    let mut url = format!("https://html.duckduckgo.com/html/?q={}", percent_encode(query));
    if let Some(kl) = resolve_ddg_region(&cfg.region, query) {
        url.push_str(&format!("&kl={}", percent_encode(&kl)));
    }
    let market = resolve_bing_market(&cfg.region, query);

    let resp = client
        .get(&url)
        .header(USER_AGENT, BROWSER_USER_AGENT)
        .header(ACCEPT_ENCODING, "identity")
        .header(ACCEPT, "text/html,application/xhtml+xml")
        .header(ACCEPT_LANGUAGE, accept_language_for_market(market.as_deref()))
        .send()
        .await
        .map_err(|e| format!("連線 DuckDuckGo 失敗：{}", e))?;

    let status = resp.status();
    if status.as_u16() == 403 || status.as_u16() == 429 {
        return Err(format!(
            "DuckDuckGo 回應 HTTP {}（觸發頻率限制或驗證要求）",
            status
        ));
    }
    if !status.is_success() {
        return Err(format!("DuckDuckGo 回應 HTTP {}", status));
    }

    let html = resp
        .text()
        .await
        .map_err(|e| format!("讀取 DuckDuckGo 回應失敗：{}", e))?;
    parse_ddg_html(&html, limit)
}

async fn fetch_bing_feed(
    client: &Client,
    url: &str,
    market: Option<&str>,
    label: &str,
    limit: usize,
) -> Result<Vec<WebSearchHit>, String> {
    let resp = client
        .get(url)
        .header(USER_AGENT, BROWSER_USER_AGENT)
        .header(ACCEPT_ENCODING, "identity")
        .header(ACCEPT, "application/rss+xml,application/xml,text/xml")
        .header(ACCEPT_LANGUAGE, accept_language_for_market(market))
        .send()
        .await
        .map_err(|e| format!("連線 {} 失敗：{}", label, e))?;

    let status = resp.status();
    if !status.is_success() {
        return Err(format!("{} 回應 HTTP {}", label, status));
    }

    let xml = resp
        .text()
        .await
        .map_err(|e| format!("讀取 {} 回應失敗：{}", label, e))?;
    Ok(parse_bing_rss(&xml, limit))
}

fn append_bing_market_params(url: &mut String, market: Option<&str>) {
    if let Some(mkt) = market {
        url.push_str(&format!("&mkt={}", percent_encode(mkt)));
        if let Some(cc) = mkt.split('-').nth(1) {
            url.push_str(&format!("&cc={}", percent_encode(cc)));
        }
    }
}

async fn search_bing_rss(
    client: &Client,
    query: &str,
    cfg: &WebSearchConfig,
    limit: usize,
) -> Result<Vec<WebSearchHit>, String> {
    let market = resolve_bing_market(&cfg.region, query);
    let mut url = format!(
        "https://www.bing.com/search?q={}&format=rss&count={}",
        percent_encode(query),
        limit
    );
    append_bing_market_params(&mut url, market.as_deref());
    fetch_bing_feed(client, &url, market.as_deref(), "Bing RSS", limit).await
}

/// Bing 新聞 RSS：對中文與時事類查詢的相關度遠高於 Bing 網頁 RSS。
async fn search_bing_news_rss(
    client: &Client,
    query: &str,
    cfg: &WebSearchConfig,
    limit: usize,
) -> Result<Vec<WebSearchHit>, String> {
    let market = resolve_bing_market(&cfg.region, query);
    let mut url = format!(
        "https://www.bing.com/news/search?q={}&format=rss",
        percent_encode(query)
    );
    append_bing_market_params(&mut url, market.as_deref());
    fetch_bing_feed(client, &url, market.as_deref(), "Bing 新聞 RSS", limit).await
}

#[derive(Deserialize)]
struct SearxngResponse {
    #[serde(default)]
    results: Vec<SearxngItem>,
}

#[derive(Deserialize)]
struct SearxngItem {
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    content: String,
    #[serde(default, rename = "publishedDate")]
    published_date: Option<String>,
}

async fn search_searxng(
    client: &Client,
    query: &str,
    cfg: &WebSearchConfig,
) -> Result<Vec<WebSearchHit>, String> {
    let base = cfg.searxng_url.trim().trim_end_matches('/');
    if !base.starts_with("http://") && !base.starts_with("https://") {
        return Err("SearXNG 網址必須以 http:// 或 https:// 開頭".to_string());
    }
    let mut url = format!("{}/search?q={}&format=json&pageno=1", base, percent_encode(query));
    if !cfg.region.is_empty() {
        url.push_str(&format!("&language={}", percent_encode(&cfg.region)));
    }

    let resp = client
        .get(&url)
        .header(USER_AGENT, BROWSER_USER_AGENT)
        .header(ACCEPT_ENCODING, "identity")
        .header(ACCEPT, "application/json")
        .send()
        .await
        .map_err(|e| format!("連線 SearXNG 失敗 ({}): {}", base, e))?;

    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|e| format!("讀取 SearXNG 回應失敗：{}", e))?;
    if !status.is_success() {
        let preview: String = body.chars().take(240).collect();
        return Err(format!("SearXNG 回應 HTTP {}：{}", status, preview));
    }

    let parsed: SearxngResponse = serde_json::from_str(&body)
        .map_err(|e| format!("解析 SearXNG JSON 失敗：{}", e))?;

    let mut hits = Vec::new();
    for item in parsed.results.into_iter().take(cfg.max_results as usize) {
        if item.url.trim().is_empty() || item.title.trim().is_empty() {
            continue;
        }
        hits.push(WebSearchHit {
            domain: extract_domain(&item.url),
            title: collapse_whitespace(&item.title),
            url: item.url,
            snippet: collapse_whitespace(&strip_all_tags(&item.content)),
            fetched_content: None,
            published_date: item.published_date.filter(|d| !d.trim().is_empty()),
        });
    }
    Ok(hits)
}

#[derive(Deserialize)]
struct TavilyResponse {
    #[serde(default)]
    results: Vec<TavilyItem>,
}

#[derive(Deserialize)]
struct TavilyItem {
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    content: String,
    #[serde(default)]
    published_date: Option<String>,
}

async fn search_tavily(
    client: &Client,
    query: &str,
    cfg: &WebSearchConfig,
) -> Result<Vec<WebSearchHit>, String> {
    if cfg.api_key.trim().is_empty() {
        return Err("尚未設定 Tavily API Key".to_string());
    }

    let resp = client
        .post("https://api.tavily.com/search")
        .header(ACCEPT_ENCODING, "identity")
        .json(&serde_json::json!({
            "api_key": cfg.api_key,
            "query": query,
            "max_results": cfg.max_results,
            "search_depth": "basic",
            "include_answer": false
        }))
        .send()
        .await
        .map_err(|e| format!("連線 Tavily 失敗：{}", e))?;

    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|e| format!("讀取 Tavily 回應失敗：{}", e))?;
    if !status.is_success() {
        let preview: String = body.chars().take(240).collect();
        return Err(format!("Tavily API 回傳 HTTP {}：{}", status, preview));
    }

    let parsed: TavilyResponse = serde_json::from_str(&body)
        .map_err(|e| format!("解析 Tavily JSON 失敗：{}", e))?;

    Ok(parsed
        .results
        .into_iter()
        .take(cfg.max_results as usize)
        .filter(|item| !item.url.trim().is_empty())
        .map(|item| WebSearchHit {
            domain: extract_domain(&item.url),
            title: collapse_whitespace(&item.title),
            url: item.url,
            snippet: collapse_whitespace(&item.content),
            fetched_content: None,
            published_date: item.published_date.filter(|d| !d.trim().is_empty()),
        })
        .collect())
}

#[derive(Deserialize)]
struct BraveResponse {
    web: Option<BraveWebBlock>,
}

#[derive(Deserialize)]
struct BraveWebBlock {
    #[serde(default)]
    results: Vec<BraveItem>,
}

#[derive(Deserialize)]
struct BraveItem {
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    page_age: Option<String>,
}

async fn search_brave(
    client: &Client,
    query: &str,
    cfg: &WebSearchConfig,
) -> Result<Vec<WebSearchHit>, String> {
    if cfg.api_key.trim().is_empty() {
        return Err("尚未設定 Brave Search API Key".to_string());
    }
    let url = format!(
        "https://api.search.brave.com/res/v1/web/search?q={}&count={}",
        percent_encode(query),
        cfg.max_results
    );

    let resp = client
        .get(&url)
        .header("X-Subscription-Token", &cfg.api_key)
        .header(ACCEPT, "application/json")
        .header(ACCEPT_ENCODING, "identity")
        .send()
        .await
        .map_err(|e| format!("連線 Brave Search 失敗：{}", e))?;

    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|e| format!("讀取 Brave Search 回應失敗：{}", e))?;
    if !status.is_success() {
        let preview: String = body.chars().take(240).collect();
        return Err(format!("Brave API 回傳 HTTP {}：{}", status, preview));
    }

    let parsed: BraveResponse = serde_json::from_str(&body)
        .map_err(|e| format!("解析 Brave JSON 失敗：{}", e))?;

    Ok(parsed
        .web
        .map(|w| w.results)
        .unwrap_or_default()
        .into_iter()
        .take(cfg.max_results as usize)
        .filter(|item| !item.url.trim().is_empty())
        .map(|item| WebSearchHit {
            domain: extract_domain(&item.url),
            title: collapse_whitespace(&item.title),
            url: item.url,
            snippet: collapse_whitespace(&strip_all_tags(&item.description)),
            fetched_content: None,
            published_date: item.page_age.filter(|d| !d.trim().is_empty()),
        })
        .collect())
}

#[derive(Deserialize)]
struct SerperResponse {
    #[serde(default)]
    organic: Vec<SerperItem>,
}

#[derive(Deserialize)]
struct SerperItem {
    #[serde(default)]
    title: String,
    #[serde(default)]
    link: String,
    #[serde(default)]
    snippet: String,
    #[serde(default)]
    date: Option<String>,
}

async fn search_serper(
    client: &Client,
    query: &str,
    cfg: &WebSearchConfig,
) -> Result<Vec<WebSearchHit>, String> {
    if cfg.api_key.trim().is_empty() {
        return Err("尚未設定 Serper API Key".to_string());
    }

    let mut payload = serde_json::json!({
        "q": query,
        "num": cfg.max_results
    });
    if !cfg.region.is_empty() {
        payload["gl"] = serde_json::Value::String(cfg.region.clone());
    }

    let resp = client
        .post("https://google.serper.dev/search")
        .header("X-API-KEY", &cfg.api_key)
        .header(ACCEPT_ENCODING, "identity")
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("連線 Serper 失敗：{}", e))?;

    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|e| format!("讀取 Serper 回應失敗：{}", e))?;
    if !status.is_success() {
        let preview: String = body.chars().take(240).collect();
        return Err(format!("Serper API 回傳 HTTP {}：{}", status, preview));
    }

    let parsed: SerperResponse = serde_json::from_str(&body)
        .map_err(|e| format!("解析 Serper JSON 失敗：{}", e))?;

    Ok(parsed
        .organic
        .into_iter()
        .take(cfg.max_results as usize)
        .filter(|item| !item.link.trim().is_empty())
        .map(|item| WebSearchHit {
            domain: extract_domain(&item.link),
            title: collapse_whitespace(&item.title),
            url: item.link,
            snippet: collapse_whitespace(&item.snippet),
            fetched_content: None,
            published_date: item.date.filter(|d| !d.trim().is_empty()),
        })
        .collect())
}

async fn fetch_single_page(
    client: &Client,
    url: &str,
    max_chars: usize,
    timeout_secs: u64,
) -> Option<String> {
    if !is_safe_public_url(url) || !host_resolves_to_public_ips(url).await {
        return None;
    }

    let mut current_url = url.to_string();
    let mut resp = None;
    for hop in 0..=5 {
        let r = client
            .get(&current_url)
            .timeout(Duration::from_secs(timeout_secs))
            .header(USER_AGENT, BROWSER_USER_AGENT)
            .header(ACCEPT_ENCODING, "identity")
            .header(ACCEPT, "text/html,text/plain;q=0.9,*/*;q=0.5")
            .header(ACCEPT_LANGUAGE, "zh-TW,zh;q=0.9,en;q=0.8")
            .send()
            .await
            .ok()?;

        if r.status().is_redirection() {
            if hop == 5 {
                return None;
            }
            let loc = r
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())?;
            current_url = validate_redirect_target(&current_url, loc).await?;
            continue;
        }
        resp = Some(r);
        break;
    }

    let mut resp = resp?;
    if !resp.status().is_success() || !is_safe_public_url(resp.url().as_str()) {
        return None;
    }

    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    let is_plain = content_type.contains("text/plain");
    let is_html = content_type.is_empty()
        || content_type.contains("text/html")
        || content_type.contains("application/xhtml+xml");
    if !is_plain && !is_html {
        return None;
    }

    let mut buf = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        let remaining = MAX_FETCH_BYTES.saturating_sub(buf.len());
        if remaining == 0 {
            break;
        }
        let take = chunk.len().min(remaining);
        buf.extend_from_slice(&chunk[..take]);
        if buf.len() >= MAX_FETCH_BYTES {
            break;
        }
    }

    if buf.is_empty() {
        return None;
    }
    let body = String::from_utf8_lossy(&buf);
    let extracted = if is_plain {
        let trimmed = body.trim();
        if trimmed.chars().count() <= max_chars {
            trimmed.to_string()
        } else {
            let cut: String = trimmed.chars().take(max_chars).collect();
            format!("{}...", cut.trim_end())
        }
    } else {
        extract_readable_text(&body, max_chars)
    };

    if extracted.trim().chars().count() < 40 {
        None
    } else {
        Some(extracted)
    }
}

async fn enrich_hits_with_pages(
    page_client: &Client,
    page_cache: &std::sync::Mutex<HashMap<String, (Instant, String)>>,
    hits: &mut [WebSearchHit],
    cfg: &WebSearchConfig,
) {
    let limit = (cfg.fetch_top_n as usize).min(hits.len());
    if limit == 0 {
        return;
    }

    let timeout_secs = cfg.timeout_secs.clamp(1, 8) as u64;
    let max_chars = cfg.max_page_chars as usize;
    let ttl_secs = cfg.cache_ttl_secs;
    let now = Instant::now();
    let mut join_set = JoinSet::new();

    for (idx, hit) in hits.iter_mut().take(limit).enumerate() {
        let cache_key = format!("{}|{}", max_chars, hit.url);
        if ttl_secs > 0
            && let Ok(mut guard) = page_cache.lock()
            && let Some((cached_at, cached_body)) = guard.get(&cache_key)
        {
            if now.duration_since(*cached_at).as_secs() < ttl_secs as u64 {
                hit.fetched_content = Some(cached_body.clone());
                continue;
            }
            guard.remove(&cache_key);
        }

        let client = page_client.clone();
        let url = hit.url.clone();
        join_set.spawn(async move {
            let text = fetch_single_page(&client, &url, max_chars, timeout_secs).await;
            (idx, cache_key, text)
        });
    }

    while let Some(res) = join_set.join_next().await {
        if let Ok((idx, cache_key, Some(content))) = res {
            if ttl_secs > 0
                && let Ok(mut guard) = page_cache.lock()
            {
                if guard.len() >= MAX_PAGE_CACHE_ENTRIES
                    && let Some(oldest_key) = guard
                        .iter()
                        .min_by_key(|(_, (ts, _))| *ts)
                        .map(|(k, _)| k.clone())
                {
                    guard.remove(&oldest_key);
                }
                guard.insert(cache_key, (Instant::now(), content.clone()));
            }
            if let Some(hit) = hits.get_mut(idx) {
                hit.fetched_content = Some(content);
            }
        }
    }
}

static WS_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

pub struct WebSearchManager {
    config_path: PathBuf,
    config: RwLock<WebSearchConfig>,
    http: Client,
    page_http: Client,
    /// DuckDuckGo 觸發反機器人驗證或失敗後，在此時間點之前「自動」模式會直接略過它，
    /// 避免每次查詢都白白等待並顯示相同警告。
    ddg_blocked_until: std::sync::Mutex<Option<Instant>>,
    search_cache: std::sync::Mutex<HashMap<String, (Instant, WebSearchResponse)>>,
    page_cache: std::sync::Mutex<HashMap<String, (Instant, String)>>,
}

const DDG_COOLDOWN: Duration = Duration::from_secs(10 * 60);

impl Default for WebSearchManager {
    fn default() -> Self {
        Self::new()
    }
}

impl WebSearchManager {
    pub fn new() -> Self {
        Self::with_config_path(GufoManager::app_base_dir().join("gufo-websearch.json"))
    }

    pub fn with_config_path(config_path: PathBuf) -> Self {
        let config = Self::load_config_from_disk(&config_path)
            .unwrap_or_default()
            .sanitized();
        Self {
            config_path,
            config: RwLock::new(config),
            http: build_shared_search_client(),
            page_http: build_shared_page_client(),
            ddg_blocked_until: std::sync::Mutex::new(None),
            search_cache: std::sync::Mutex::new(HashMap::new()),
            page_cache: std::sync::Mutex::new(HashMap::new()),
        }
    }

    pub fn clear_cache(&self) {
        if let Ok(mut g) = self.search_cache.lock() {
            g.clear();
        }
        if let Ok(mut g) = self.page_cache.lock() {
            g.clear();
        }
    }

    fn load_config_from_disk(path: &Path) -> Option<WebSearchConfig> {
        let raw = fs::read_to_string(path).ok()?;
        serde_json::from_str::<WebSearchConfig>(&raw).ok()
    }

    fn write_config_atomic_sync(config_path: &Path, cfg: &WebSearchConfig) -> Result<(), String> {
        if let Some(parent) = config_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("建立目錄失敗：{}", e))?;
        }
        let json = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
        let seq = WS_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let file_name = config_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("gufo-websearch.json");
        let tmp_path = config_path.with_file_name(format!(
            "{}.{}.{}.tmp",
            file_name,
            std::process::id(),
            seq
        ));
        fs::write(&tmp_path, json)
            .map_err(|e| format!("寫入暫存設定檔失敗 {}: {}", tmp_path.display(), e))?;
        if let Err(err) = fs::rename(&tmp_path, config_path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "儲存 WebSearch 設定檔失敗 {}: {}",
                config_path.display(),
                err
            ));
        }
        Ok(())
    }

    pub async fn get_config(&self) -> WebSearchConfig {
        self.config.read().await.clone()
    }

    pub async fn save_config(&self, cfg: WebSearchConfig) -> Result<WebSearchConfig, String> {
        let clean = cfg.sanitized();
        let config_path = self.config_path.clone();
        let mut guard = self.config.write().await;
        let to_write = clean.clone();
        tokio::task::spawn_blocking(move || Self::write_config_atomic_sync(&config_path, &to_write))
            .await
            .map_err(|e| format!("儲存設定任務失敗：{}", e))??;
        *guard = clean.clone();
        if let Ok(mut sc) = self.search_cache.lock() {
            sc.clear();
        }
        Ok(clean)
    }

    fn ddg_in_cooldown(&self) -> bool {
        self.ddg_blocked_until
            .lock()
            .ok()
            .and_then(|g| *g)
            .is_some_and(|until| Instant::now() < until)
    }

    fn mark_ddg_blocked(&self) {
        if let Ok(mut guard) = self.ddg_blocked_until.lock() {
            *guard = Some(Instant::now() + DDG_COOLDOWN);
        }
    }

    /// 免 Key 來源（DuckDuckGo / Bing 網頁 / Bing 新聞）並行查詢後合併排序。
    async fn search_free_sources(
        &self,
        client: &Client,
        query: &str,
        cfg: &WebSearchConfig,
        use_ddg: bool,
        use_bing: bool,
    ) -> Result<(Vec<WebSearchHit>, String, Vec<String>), String> {
        let per_source = (cfg.max_results as usize * 2).clamp(5, 20);
        let mut notes: Vec<String> = Vec::new();
        let skip_ddg_cooldown = use_ddg && use_bing && self.ddg_in_cooldown();
        let run_ddg = use_ddg && !skip_ddg_cooldown;

        let ddg_fut = async {
            if run_ddg {
                Some(search_duckduckgo(client, query, cfg, per_source).await)
            } else {
                None
            }
        };
        let web_fut = async {
            if use_bing {
                Some(search_bing_rss(client, query, cfg, per_source).await)
            } else {
                None
            }
        };
        let news_fut = async {
            if use_bing {
                Some(search_bing_news_rss(client, query, cfg, per_source).await)
            } else {
                None
            }
        };
        let (ddg_res, web_res, news_res) = tokio::join!(ddg_fut, web_fut, news_fut);

        let mut batches: Vec<SourceBatch> = Vec::new();
        let mut errors: Vec<String> = Vec::new();
        let mut collect = |res: Option<Result<Vec<WebSearchHit>, String>>,
                           provider: &'static str,
                           is_news: bool,
                           errors: &mut Vec<String>|
         -> bool {
            match res {
                Some(Ok(hits)) => {
                    batches.push(SourceBatch {
                        provider,
                        is_news,
                        hits,
                    });
                    true
                }
                Some(Err(e)) => {
                    errors.push(e);
                    false
                }
                None => true,
            }
        };

        let ddg_ok = collect(ddg_res, "duckduckgo", false, &mut errors);
        collect(news_res, "bing_news", true, &mut errors);
        collect(web_res, "bing_rss", false, &mut errors);

        if run_ddg && !ddg_ok && use_bing {
            self.mark_ddg_blocked();
            notes.push(format!(
                "DuckDuckGo 暫時無法使用（{}），接下來 {} 分鐘將自動略過，改用 Bing 網頁 + 新聞 RSS",
                errors.first().cloned().unwrap_or_default(),
                DDG_COOLDOWN.as_secs() / 60
            ));
        }

        if batches.is_empty() {
            return Err(if errors.is_empty() {
                "所有搜尋來源皆無回應".to_string()
            } else {
                errors.join("；")
            });
        }

        let outcome = merge_and_rank(query, batches, cfg.max_results as usize);
        if outcome.hits.is_empty() && outcome.dropped_irrelevant > 0 {
            notes.push(format!(
                "搜尋引擎回傳 {} 筆結果，但與問題的關聯度過低，已全部略過以避免誤導回答；可嘗試換個關鍵字，或改用 Tavily / Brave / Serper 等 API 引擎",
                outcome.raw_count
            ));
        }

        let provider_used = if outcome.providers.is_empty() {
            if use_ddg && !use_bing { "duckduckgo" } else { "bing_news+bing_rss" }.to_string()
        } else {
            outcome.providers.join("+")
        };
        Ok((outcome.hits, provider_used, notes))
    }

    fn build_cache_key(query: &str, cfg: &WebSearchConfig) -> String {
        format!(
            "{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
            cfg.provider,
            query.to_lowercase(),
            cfg.region,
            cfg.max_results,
            cfg.fetch_page_content,
            cfg.fetch_top_n,
            cfg.max_page_chars,
            cfg.searxng_url,
            cfg.query_rewrite_enabled,
            cfg.domain_allowlist.join(","),
            cfg.domain_blocklist.join(",")
        )
    }

    pub async fn search(
        &self,
        query: String,
        config_override: Option<WebSearchConfig>,
    ) -> Result<WebSearchResponse, String> {
        self.search_with_llm(query, config_override, None).await
    }

    pub async fn search_with_llm(
        &self,
        query: String,
        config_override: Option<WebSearchConfig>,
        llm_ctx: Option<LlmRewriteContext>,
    ) -> Result<WebSearchResponse, String> {
        let start = Instant::now();
        if query.trim().is_empty() {
            return Err("搜尋關鍵字不可為空".to_string());
        }
        let normalized_raw = normalize_search_query(&query);

        let cfg = match config_override {
            Some(c) => c.sanitized(),
            None => self.get_config().await,
        };

        let cache_key = Self::build_cache_key(&normalized_raw, &cfg);
        if cfg.cache_ttl_secs > 0
            && let Ok(mut guard) = self.search_cache.lock()
            && let Some((cached_at, cached_resp)) = guard.get(&cache_key)
        {
            if Instant::now().duration_since(*cached_at).as_secs() < cfg.cache_ttl_secs as u64 {
                let mut hit_resp = cached_resp.clone();
                hit_resp.from_cache = true;
                hit_resp.elapsed_ms = 0;
                return Ok(hit_resp);
            }
            guard.remove(&cache_key);
        }

        // 可選 LLM 查詢改寫（Query Rewriting）
        let mut effective_query = normalized_raw.clone();
        let mut rewritten_query: Option<String> = None;
        if cfg.query_rewrite_enabled
            && normalized_raw.chars().count() >= cfg.query_rewrite_min_chars as usize
            && let Some(ref ctx) = llm_ctx
            && let Some(rewritten) = rewrite_query_with_llm(&self.http, ctx, &normalized_raw).await
            && !rewritten.eq_ignore_ascii_case(&normalized_raw)
        {
            effective_query = rewritten.clone();
            rewritten_query = Some(rewritten);
        }

        let search_client = &self.http;
        let timeout_dur = Duration::from_secs(cfg.timeout_secs.clamp(1, 30) as u64);
        let mut notes: Vec<String> = Vec::new();

        let search_fut = async {
            let hits = match cfg.provider.as_str() {
                "duckduckgo" => {
                    let (h, p, n) = self
                        .search_free_sources(search_client, &effective_query, &cfg, true, false)
                        .await?;
                    notes.extend(n);
                    (h, p)
                }
                "bing_rss" => {
                    let (h, p, n) = self
                        .search_free_sources(search_client, &effective_query, &cfg, false, true)
                        .await?;
                    notes.extend(n);
                    (h, p)
                }
                "searxng" => (
                    search_searxng(search_client, &effective_query, &cfg).await?,
                    "searxng".to_string(),
                ),
                "tavily" => (
                    search_tavily(search_client, &effective_query, &cfg).await?,
                    "tavily".to_string(),
                ),
                "brave" => (
                    search_brave(search_client, &effective_query, &cfg).await?,
                    "brave".to_string(),
                ),
                "serper" => (
                    search_serper(search_client, &effective_query, &cfg).await?,
                    "serper".to_string(),
                ),
                _ => {
                    let (h, p, n) = self
                        .search_free_sources(search_client, &effective_query, &cfg, true, true)
                        .await?;
                    notes.extend(n);
                    (h, p)
                }
            };
            Ok::<_, String>(hits)
        };

        let (raw_hits, provider_used) = tokio::time::timeout(timeout_dur, search_fut)
            .await
            .map_err(|_| format!("搜尋請求逾時（超過 {} 秒）", cfg.timeout_secs))??;

        let (mut hits, filtered_count) =
            filter_hits_by_domains(raw_hits, &cfg.domain_allowlist, &cfg.domain_blocklist);
        if filtered_count > 0 {
            notes.push(format!("已依網域白/黑名單規則過濾 {} 筆結果", filtered_count));
        }

        if cfg.fetch_page_content && !hits.is_empty() {
            enrich_hits_with_pages(&self.page_http, &self.page_cache, &mut hits, &cfg).await;
        }

        let response = WebSearchResponse {
            query: effective_query,
            provider_used,
            hits,
            warning: if notes.is_empty() { None } else { Some(notes.join("；")) },
            elapsed_ms: start.elapsed().as_millis() as u64,
            from_cache: false,
            rewritten_query,
        };

        if cfg.cache_ttl_secs > 0
            && let Ok(mut guard) = self.search_cache.lock()
        {
            if guard.len() >= MAX_SEARCH_CACHE_ENTRIES
                && let Some(oldest_key) = guard
                    .iter()
                    .min_by_key(|(_, (ts, _))| *ts)
                    .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest_key);
            }
            guard.insert(cache_key, (Instant::now(), response.clone()));
        }

        Ok(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[test]
    fn test_percent_encode_and_ddg_redirect_unwrap() {
        let encoded = percent_encode("Gufo Studio 測試");
        assert_eq!(encoded, "Gufo+Studio+%E6%B8%AC%E8%A9%A6");
        assert_eq!(percent_decode(&encoded), "Gufo Studio 測試");

        let ddg_href = "//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs%3Fa%3D1%26b%3D2&rut=abc";
        assert_eq!(
            unwrap_ddg_redirect(ddg_href),
            "https://example.com/docs?a=1&b=2"
        );
    }

    #[test]
    fn test_parse_ddg_html_and_challenge_detection() {
        let sample = r#"
        <div class="result results_links">
          <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Frust-lang.org%2F">The <b>Rust</b> Programming Language</a>
          <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Frust-lang.org%2F">A language empowering everyone to build &amp; ship reliable software.</a>
        </div>
        <div class="result results_links">
          <a class="result__a" href="https://tauri.app/">Tauri 2.0</a>
          <div class="result__snippet">Build smaller, faster, and more secure desktop apps.</div>
        </div>
        "#;

        let hits = parse_ddg_html(sample, 5).unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].title, "The Rust Programming Language");
        assert_eq!(hits[0].url, "https://rust-lang.org/");
        assert_eq!(hits[0].domain, "rust-lang.org");
        assert_eq!(
            hits[0].snippet,
            "A language empowering everyone to build & ship reliable software."
        );
        assert_eq!(hits[1].title, "Tauri 2.0");

        let challenge = r#"<html><body><div class="anomaly-modal">Bots use DuckDuckGo too</div></body></html>"#;
        assert!(is_ddg_challenge_page(challenge));
        assert!(parse_ddg_html(challenge, 5).is_err());
    }

    #[test]
    fn test_parse_bing_rss_items() {
        let rss = r#"<?xml version="1.0" encoding="utf-8" ?>
        <rss version="2.0"><channel>
          <item>
            <title><![CDATA[AMD Strix Halo & ROCm Guide]]></title>
            <link>https://www.example.org/strix-halo</link>
            <description><![CDATA[Unified memory up to <b>96GB</b> for local AI.]]></description>
            <pubDate>Tue, 24 Nov 2026 10:00:00 GMT</pubDate>
          </item>
          <item>
            <title>Gufo Release Notes</title>
            <link>https://github.com/gufo-org/gufo</link>
            <description>Fast inference &amp; embeddings.</description>
          </item>
        </channel></rss>"#;

        let hits = parse_bing_rss(rss, 5);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].title, "AMD Strix Halo & ROCm Guide");
        assert_eq!(hits[0].domain, "example.org");
        assert_eq!(hits[0].snippet, "Unified memory up to 96GB for local AI.");
        assert_eq!(
            hits[0].published_date.as_deref(),
            Some("Tue, 24 Nov 2026 10:00:00 GMT")
        );
        assert_eq!(hits[1].snippet, "Fast inference & embeddings.");
    }

    #[test]
    fn test_extract_readable_text_strips_noise_and_decodes_entities() {
        let html = r#"
        <html>
          <head>
            <style>.hidden { display: none; }</style>
            <script>console.log("ignore me");</script>
          </head>
          <body>
            <header><nav>Menu Home About</nav></header>
            <main>
              <h1>Gufo Studio WebSearch</h1>
              <p>支援 <b>即時搜尋</b> &amp; 網頁摘要擷取。</p>
              <p>第二段說明文字&#x21;</p>
            </main>
            <footer>Copyright 2026</footer>
          </body>
        </html>
        "#;

        let text = extract_readable_text(html, 500);
        assert!(text.contains("Gufo Studio WebSearch"));
        assert!(text.contains("支援 即時搜尋 & 網頁摘要擷取。"));
        assert!(text.contains("第二段說明文字!"));
        assert!(!text.contains("ignore me"));
        assert!(!text.contains("Menu Home"));
        assert!(!text.contains("Copyright 2026"));

        let short = extract_readable_text(html, 12);
        assert!(short.ends_with("..."));
    }

    #[test]
    fn test_ssrf_public_url_guard() {
        assert!(is_safe_public_url("https://example.com/article?id=1"));
        assert!(is_safe_public_url("http://8.8.8.8/test"));
        assert!(!is_safe_public_url("file:///C:/Windows/win.ini"));
        assert!(!is_safe_public_url("ftp://example.com/file"));
        assert!(!is_safe_public_url("http://localhost:8080/admin"));
        assert!(!is_safe_public_url("http://127.0.0.1:12223/v1"));
        assert!(!is_safe_public_url("http://192.168.1.1/"));
        assert!(!is_safe_public_url("http://10.0.0.5/"));
        assert!(!is_safe_public_url("http://169.254.169.254/latest/meta-data/"));
        assert!(!is_safe_public_url("http://[::1]:8080/"));
        assert!(!is_safe_public_url("http://[::ffff:127.0.0.1]/"));
        assert!(!is_safe_public_url("http://intranet/secret"));
    }

    #[test]
    fn test_normalize_search_query_strips_fillers() {
        assert_eq!(
            normalize_search_query("請幫我查一下 2026 台灣縣市長選舉結果嗎？"),
            "2026 台灣縣市長選舉結果"
        );
        assert_eq!(normalize_search_query("  Rust 2024 edition\n新功能? "), "Rust 2024 edition 新功能");
        assert_eq!(normalize_search_query("請假規定"), "請假規定");
        assert_eq!(normalize_search_query("？"), "？");
        let long = "字".repeat(400);
        assert_eq!(normalize_search_query(&long).chars().count(), 150);
    }

    #[test]
    fn test_market_and_region_resolution() {
        assert_eq!(resolve_bing_market("", "2026 台灣縣市長選舉結果").as_deref(), Some("zh-TW"));
        assert_eq!(resolve_bing_market("", "rust async").as_deref(), None);
        assert_eq!(resolve_bing_market("", "東京 天気 きょう").as_deref(), Some("ja-JP"));
        assert_eq!(resolve_bing_market("tw-tzh", "x").as_deref(), Some("zh-TW"));
        assert_eq!(resolve_bing_market("en-gb", "x").as_deref(), Some("en-GB"));
        assert_eq!(resolve_bing_market("wt-wt", "台灣").as_deref(), None);
        assert_eq!(resolve_ddg_region("", "台灣").as_deref(), Some("tw-tzh"));
        assert_eq!(resolve_ddg_region("zh-TW", "x").as_deref(), Some("tw-tzh"));
        assert_eq!(resolve_ddg_region("wt-wt", "x").as_deref(), Some("wt-wt"));
    }

    #[test]
    fn test_unwrap_bing_news_redirect() {
        let link = "http://www.bing.com/news/apiclick.aspx?ref=FexRss&aid=&tid=abc&url=https%3a%2f%2fwww.nownews.com%2fnews%2f6896593&c=1&mkt=zh-tw";
        assert_eq!(unwrap_bing_news_redirect(link), "https://www.nownews.com/news/6896593");
        assert_eq!(
            unwrap_bing_news_redirect("https://example.com/a?url=https://x.com"),
            "https://example.com/a?url=https://x.com"
        );

        let rss = r#"<rss><channel><item><title>2026全台22縣市長當選名單</title>
            <link>http://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;url=https%3a%2f%2fwww.cna.com.tw%2fnews%2faipl%2f1.aspx&amp;mkt=zh-tw</link>
            <description>開票結果</description></item></channel></rss>"#;
        let hits = parse_bing_rss(rss, 5);
        assert_eq!(hits[0].url, "https://www.cna.com.tw/news/aipl/1.aspx");
        assert_eq!(hits[0].domain, "cna.com.tw");
    }

    #[test]
    fn test_query_terms_and_time_sensitivity() {
        let terms = query_terms("2026 台灣縣市長 Election");
        assert!(terms.contains(&"2026".to_string()));
        assert!(terms.contains(&"election".to_string()));
        assert!(terms.contains(&"縣市".to_string()));
        assert!(terms.contains(&"市長".to_string()));
        assert!(is_time_sensitive_query("2026 縣市長"));
        assert!(is_time_sensitive_query("今天天氣"));
        assert!(!is_time_sensitive_query("rust borrow checker 教學"));
        assert!(!is_time_sensitive_query("編號 120265 的零件"));
    }

    fn hit(title: &str, url: &str, snippet: &str) -> WebSearchHit {
        WebSearchHit {
            title: title.to_string(),
            url: url.to_string(),
            domain: extract_domain(url),
            snippet: snippet.to_string(),
            fetched_content: None,
            published_date: None,
        }
    }

    #[test]
    fn test_merge_and_rank_filters_irrelevant_and_prefers_news() {
        let query = "2026 台灣縣市長選舉結果";
        let web = SourceBatch {
            provider: "bing_rss",
            is_news: false,
            hits: vec![
                hit("2026 - Wikipedia", "https://en.wikipedia.org/wiki/2026", "2026 is a common year."),
                hit(
                    "2026年 人事行政局行事曆｜國定假日",
                    "https://www.opendata.vip/tool/holidayCalendar/2026",
                    "2026 年連假與補班一覽",
                ),
                hit("民視節目表", "https://www.ftv.com.tw/program", "民視新聞台節目資訊"),
            ],
        };
        let news = SourceBatch {
            provider: "bing_news",
            is_news: true,
            hits: vec![
                hit(
                    "2026全台22縣市長、議員當選名單查詢！台中、彰化5縣市由藍轉綠",
                    "https://www.nownews.com/news/6896593",
                    "2026九合一地方選舉昨日投開票，開票結果陸續出爐，台灣地方政治版圖出現變化。",
                ),
                hit(
                    "2026 縣市長選舉開票結果｜全台 22 縣市即時票數",
                    "https://www.nownews.com/news/6896593/",
                    "重複網址應被去除",
                ),
            ],
        };

        let outcome = merge_and_rank(query, vec![web, news], 5);
        assert_eq!(outcome.raw_count, 5);
        assert_eq!(outcome.hits.len(), 1);
        assert_eq!(outcome.hits[0].domain, "nownews.com");
        assert_eq!(outcome.providers, vec!["bing_news"]);
        assert_eq!(outcome.dropped_irrelevant, 3);
    }

    /// 實際連網驗證（手動執行：cargo test live_bing_news -- --ignored --nocapture）
    #[tokio::test]
    #[ignore]
    async fn live_bing_news_relevance() {
        let temp_dir = std::env::temp_dir().join("gufo_websearch_live_test");
        let mgr = WebSearchManager::with_config_path(temp_dir.join("cfg.json"));
        let res = mgr
            .search(
                "請幫我查 2026 台灣縣市長選舉結果".to_string(),
                Some(WebSearchConfig {
                    provider: "bing_rss".to_string(),
                    fetch_page_content: false,
                    ..Default::default()
                }),
            )
            .await
            .unwrap();
        println!("query={} provider={} warning={:?}", res.query, res.provider_used, res.warning);
        for h in &res.hits {
            println!("- {} | {}", h.title, h.url);
        }
        assert!(!res.hits.is_empty());
        assert!(res.hits.iter().any(|h| h.title.contains("縣市長") || h.title.contains("選舉")));
    }

    #[tokio::test]
    async fn test_config_persistence_and_mock_searxng_search() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                let body = serde_json::json!({
                    "results": [
                        {
                            "title": "Gufo Official Repo",
                            "url": "https://github.com/gufo-org/gufo",
                            "content": "High-performance local inference engine.",
                            "publishedDate": "2026-11-20"
                        }
                    ]
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let temp_dir = std::env::temp_dir().join(format!(
            "gufo_websearch_test_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let cfg_path = temp_dir.join("gufo-websearch.json");

        let mgr = WebSearchManager::with_config_path(cfg_path.clone());
        let saved = mgr
            .save_config(WebSearchConfig {
                provider: "searxng".to_string(),
                searxng_url: format!("http://{}", addr),
                max_results: 3,
                fetch_page_content: false,
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(saved.provider, "searxng");

        // 從磁碟重新載入驗證持久化
        let mgr_reloaded = WebSearchManager::with_config_path(cfg_path.clone());
        let loaded_cfg = mgr_reloaded.get_config().await;
        assert_eq!(loaded_cfg.provider, "searxng");
        assert_eq!(loaded_cfg.max_results, 3);

        let res = mgr_reloaded
            .search("gufo inference".to_string(), None)
            .await
            .unwrap();
        assert_eq!(res.provider_used, "searxng");
        assert_eq!(res.hits.len(), 1);
        assert_eq!(res.hits[0].title, "Gufo Official Repo");
        assert_eq!(res.hits[0].domain, "github.com");

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn test_validate_redirect_target_blocks_loopback_and_private_ips() {
        assert!(validate_redirect_target("https://example.com/start", "http://127.0.0.1/admin")
            .await
            .is_none());
        assert!(validate_redirect_target("https://example.com/start", "http://localhost:8080/x")
            .await
            .is_none());
        assert!(validate_redirect_target("https://example.com/start", "http://169.254.169.254/latest")
            .await
            .is_none());
        assert!(validate_redirect_target("https://example.com/start", "//10.0.0.1/internal")
            .await
            .is_none());
        assert_eq!(
            validate_redirect_target("https://1.1.1.1/a", "/b").await.as_deref(),
            Some("https://1.1.1.1/b")
        );

        let page_client = build_shared_page_client();
        assert!(fetch_single_page(&page_client, "http://127.0.0.1:12223/v1/models", 1000, 2)
            .await
            .is_none());
    }

    #[test]
    fn test_domain_allowlist_and_blocklist_filtering() {
        assert_eq!(
            normalize_domain_rule("https://www.docs.rs/tokio"),
            Some("docs.rs".to_string())
        );
        assert_eq!(
            normalize_domain_rule("*.github.com"),
            Some("github.com".to_string())
        );
        assert!(domain_matches_rule("api.github.com", "github.com"));
        assert!(!domain_matches_rule("notgithub.com", "github.com"));

        let sample = vec![
            hit("Rust Docs", "https://docs.rs/tokio", "async"),
            hit("Gufo Repo", "https://github.com/gufo-org/gufo", "repo"),
            hit("Spam", "https://ads.spam.example/x", "noise"),
        ];

        let (kept, removed) = filter_hits_by_domains(
            sample.clone(),
            &["docs.rs".into(), "github.com".into()],
            &["spam.example".into()],
        );
        assert_eq!(kept.len(), 2);
        assert_eq!(removed, 1);

        let (blocked_only, rm2) =
            filter_hits_by_domains(sample, &[], &["github.com".into()]);
        assert_eq!(blocked_only.len(), 2);
        assert_eq!(rm2, 1);
    }

    #[tokio::test]
    async fn test_ttl_cache_hit_and_clear_cache() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let request_count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count_clone = request_count.clone();

        std::thread::spawn(move || {
            for stream in listener.incoming().take(3) {
                let Ok(mut stream) = stream else { break };
                count_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                let body = serde_json::json!({
                    "results": [
                        { "title": "Cached Item", "url": "https://docs.rs/sqlite", "content": "ok" }
                    ]
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let temp_dir = std::env::temp_dir().join(format!(
            "gufo_ws_cache_{}",
            crate::gufo_manager::now_unix_millis()
        ));
        let mgr = WebSearchManager::with_config_path(temp_dir.join("ws.json"));
        mgr.save_config(WebSearchConfig {
            provider: "searxng".to_string(),
            searxng_url: format!("http://{}", addr),
            fetch_page_content: false,
            cache_ttl_secs: 300,
            ..Default::default()
        })
        .await
        .unwrap();

        let first = mgr.search("sqlite fts5".into(), None).await.unwrap();
        assert!(!first.from_cache);
        let second = mgr.search("sqlite fts5".into(), None).await.unwrap();
        assert!(second.from_cache);
        assert_eq!(request_count.load(std::sync::atomic::Ordering::SeqCst), 1);

        mgr.clear_cache();
        let third = mgr.search("sqlite fts5".into(), None).await.unwrap();
        assert!(!third.from_cache);
        assert_eq!(request_count.load(std::sync::atomic::Ordering::SeqCst), 2);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn test_llm_query_rewriting_and_fallback() {
        let llm_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let llm_addr = llm_listener.local_addr().unwrap();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = llm_listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let body = serde_json::json!({
                    "choices": [{
                        "message": { "content": "<think>internal</think>\nAMD Strix Halo ROCm 2026" }
                    }]
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let sx_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let sx_addr = sx_listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in sx_listener.incoming().take(2) {
                let Ok(mut stream) = stream else { break };
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                let body = serde_json::json!({
                    "results": [
                        { "title": "ROCm Support", "url": "https://rocm.docs.amd.com/", "content": "gfx1151" }
                    ]
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let temp_dir = std::env::temp_dir().join(format!(
            "gufo_ws_rewrite_{}",
            crate::gufo_manager::now_unix_millis()
        ));
        let mgr = WebSearchManager::with_config_path(temp_dir.join("ws.json"));
        let cfg = WebSearchConfig {
            provider: "searxng".into(),
            searxng_url: format!("http://{}", sx_addr),
            fetch_page_content: false,
            cache_ttl_secs: 0,
            query_rewrite_enabled: true,
            query_rewrite_min_chars: 12,
            ..Default::default()
        };

        let ctx = LlmRewriteContext {
            endpoint: format!("http://{}/v1", llm_addr),
            api_key: None,
            model: "qwen".into(),
        };
        let long_q = "我想請問一下目前 2026 年 AMD Strix Halo 對 ROCm 的官方支援狀況怎麼樣呢".to_string();
        let res = mgr.search_with_llm(long_q, Some(cfg.clone()), Some(ctx)).await.unwrap();
        assert_eq!(res.rewritten_query.as_deref(), Some("AMD Strix Halo ROCm 2026"));
        assert_eq!(res.query, "AMD Strix Halo ROCm 2026");

        // 若 LLM 服務不可用，應靜默降級回原查詢
        let closed_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_port = closed_listener.local_addr().unwrap().port();
        drop(closed_listener);
        let dead_ctx = LlmRewriteContext {
            endpoint: format!("http://127.0.0.1:{}/v1", closed_port),
            api_key: None,
            model: "qwen".into(),
        };
        let fallback_res = mgr
            .search_with_llm("Rust async runtime spawn blocking overview".into(), Some(cfg), Some(dead_ctx))
            .await
            .unwrap();
        assert!(fallback_res.rewritten_query.is_none());
        assert!(fallback_res.query.contains("Rust async runtime"));

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
