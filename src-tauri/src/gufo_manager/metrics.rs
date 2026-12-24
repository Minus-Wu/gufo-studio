use serde::{Deserialize, Serialize};

use super::binary_info::now_unix_millis;
use crate::https_proxy;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ActiveInferenceRequest {
    pub request_id: String,
    pub method: String,
    pub path: String,
    pub body_bytes: u64,
    pub timestamp: u64,
}

impl ActiveInferenceRequest {
    pub fn parse_received_line(line: &str) -> Option<Self> {
        if !line.contains("[http]") || !line.contains("event=received") {
            return None;
        }
        let mut req = Self {
            request_id: String::new(),
            method: String::new(),
            path: String::new(),
            body_bytes: 0,
            timestamp: now_unix_millis(),
        };
        for part in line.split_whitespace() {
            if let Some((k, v)) = part.split_once('=') {
                match k {
                    "request" => req.request_id = v.to_string(),
                    "method" => req.method = v.to_string(),
                    "path" => req.path = v.to_string(),
                    "body_bytes" => req.body_bytes = v.parse().unwrap_or(0),
                    _ => {}
                }
            }
        }
        let is_llm_endpoint = matches!(
            req.path.as_str(),
            "/v1/chat/completions"
                | "/v1/completions"
                | "/v1/responses"
                | "/v1/messages"
                | "/completion"
                | "/v1/images/generations"
                | "/v1/images/edits"
                | "/sdapi/v1/txt2img"
                | "/sdapi/v1/img2img"
                | "/v1/rerank"
                | "/v1/reranking"
                | "/rerank"
                | "/reranking"
                | "/v2/rerank"
        );
        if req.request_id.is_empty() || req.method != "POST" || !is_llm_endpoint {
            return None;
        }
        Some(req)
    }
}

/// 引擎收到的請求編號，不分端點。
pub(super) fn parse_received_request_id(line: &str) -> Option<String> {
    request_id_for_event(line, "event=received")
}

pub fn parse_completed_request_id(line: &str) -> Option<String> {
    request_id_for_event(line, "event=completed")
}

fn request_id_for_event(line: &str, event: &str) -> Option<String> {
    if !line.contains("[http]") || !line.contains(event) {
        return None;
    }
    for part in line.split_whitespace() {
        if let Some(("request", id)) = part.split_once('=')
            && !id.is_empty()
        {
            return Some(id.to_string());
        }
    }
    None
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InferenceMetrics {
    pub request_id: String,
    pub method: String,
    pub path: String,
    pub status: u16,
    pub duration_ms: f64,
    pub prompt_tokens: u64,
    pub prefill_tokens: u64,
    pub generated_tokens: u64,
    pub ttft_ms: f64,
    pub prefill_tps: f64,
    pub decode_tps: f64,
    pub draft_accepted: u64,
    pub draft_proposed: u64,
    pub acceptance_pct: Option<f64>,
    pub outcome: String,
    pub finish: String,
    pub cache: String,
    pub cached_tokens: u64,
    pub cache_hit_pct: f64,
    pub cache_restore_ms: f64,
    pub cache_miss_reason: Option<String>,
    pub common_prefix_tokens: Option<u64>,
    pub nearest_checkpoint_tokens: Option<u64>,
    pub lookup_accepted: u64,
    pub lookup_proposed: u64,
    pub timestamp: u64,
}

impl InferenceMetrics {
    /// 由 HTTPS 代理觀察到的完成事件建立指標。接管外部 Gufo 時讀不到其 stdout，改用此路徑。
    pub fn from_proxy(c: &https_proxy::ProxyCompletion) -> Self {
        let cache_hit_pct = if c.prompt_tokens > 0 {
            ((c.cached_tokens as f64 * 100.0) / (c.prompt_tokens as f64)).min(100.0)
        } else {
            0.0
        };
        let acceptance_pct = (c.draft_proposed > 0)
            .then(|| (c.draft_accepted as f64 * 100.0) / (c.draft_proposed as f64));
        Self {
            request_id: c.request_id.clone(),
            method: c.method.clone(),
            path: c.path.clone(),
            status: c.status,
            duration_ms: c.duration_ms,
            prompt_tokens: c.prompt_tokens,
            prefill_tokens: c.prefill_tokens,
            generated_tokens: c.generated_tokens,
            ttft_ms: c.ttft_ms,
            prefill_tps: c.prefill_tps,
            decode_tps: c.decode_tps,
            draft_accepted: c.draft_accepted,
            draft_proposed: c.draft_proposed,
            acceptance_pct,
            outcome: c.outcome.clone(),
            finish: c.finish.clone(),
            cache: if c.cached_tokens > 0 { "memory" } else { "miss" }.to_string(),
            cached_tokens: c.cached_tokens,
            cache_hit_pct,
            cache_restore_ms: 0.0,
            cache_miss_reason: None,
            common_prefix_tokens: None,
            nearest_checkpoint_tokens: None,
            lookup_accepted: 0,
            lookup_proposed: 0,
            timestamp: now_unix_millis(),
        }
    }

    pub fn parse_log_line(line: &str) -> Option<Self> {
        if !line.contains("[http]") || (!line.contains("decode_tps=") && !line.contains("prefill_tps=")) {
            return None;
        }

        let mut metrics = Self {
            request_id: String::new(),
            method: String::new(),
            path: String::new(),
            status: 200,
            duration_ms: 0.0,
            prompt_tokens: 0,
            prefill_tokens: 0,
            generated_tokens: 0,
            ttft_ms: 0.0,
            prefill_tps: 0.0,
            decode_tps: 0.0,
            draft_accepted: 0,
            draft_proposed: 0,
            acceptance_pct: None,
            outcome: "completed".to_string(),
            finish: "stop".to_string(),
            cache: "miss".to_string(),
            cached_tokens: 0,
            cache_hit_pct: 0.0,
            cache_restore_ms: 0.0,
            cache_miss_reason: None,
            common_prefix_tokens: None,
            nearest_checkpoint_tokens: None,
            lookup_accepted: 0,
            lookup_proposed: 0,
            timestamp: now_unix_millis(),
        };

        for part in line.split_whitespace() {
            if let Some((k, v)) = part.split_once('=') {
                match k {
                    "request" => metrics.request_id = v.to_string(),
                    "method" => metrics.method = v.to_string(),
                    "path" => metrics.path = v.to_string(),
                    "status" => metrics.status = v.parse().unwrap_or(200),
                    "duration_ms" => metrics.duration_ms = v.parse().unwrap_or(0.0),
                    "prompt_tokens" => metrics.prompt_tokens = v.parse().unwrap_or(0),
                    "prefill_tokens" => metrics.prefill_tokens = v.parse().unwrap_or(0),
                    "generated_tokens" => metrics.generated_tokens = v.parse().unwrap_or(0),
                    "ttft_ms" => metrics.ttft_ms = v.parse().unwrap_or(0.0),
                    "prefill_tps" => metrics.prefill_tps = v.parse().unwrap_or(0.0),
                    "decode_tps" => metrics.decode_tps = v.parse().unwrap_or(0.0),
                    "draft_accepted" => metrics.draft_accepted = v.parse().unwrap_or(0),
                    "draft_proposed" => metrics.draft_proposed = v.parse().unwrap_or(0),
                    "acceptance_pct" => metrics.acceptance_pct = v.parse().ok(),
                    "outcome" => metrics.outcome = v.to_string(),
                    "finish" => metrics.finish = v.to_string(),
                    "cache" => metrics.cache = v.to_string(),
                    "cached_tokens" => metrics.cached_tokens = v.parse().unwrap_or(0),
                    "cache_restore_ms" => metrics.cache_restore_ms = v.parse().unwrap_or(0.0),
                    "cache_miss_reason" => metrics.cache_miss_reason = Some(v.to_string()),
                    "common_prefix_tokens" => metrics.common_prefix_tokens = v.parse().ok(),
                    "nearest_checkpoint_tokens" => metrics.nearest_checkpoint_tokens = v.parse().ok(),
                    "lookup_accepted" => metrics.lookup_accepted = v.parse().unwrap_or(0),
                    "lookup_proposed" => metrics.lookup_proposed = v.parse().unwrap_or(0),
                    _ => {}
                }
            }
        }

        if metrics.prompt_tokens == 0 && (metrics.prefill_tokens > 0 || metrics.cached_tokens > 0) {
            metrics.prompt_tokens = metrics.prefill_tokens + metrics.cached_tokens;
        }
        if metrics.cached_tokens > 0 && metrics.cache == "miss" {
            metrics.cache = "memory".to_string();
        }
        if metrics.prompt_tokens > 0 {
            metrics.cache_hit_pct =
                ((metrics.cached_tokens as f64 * 100.0) / (metrics.prompt_tokens as f64)).min(100.0);
        }

        if metrics.draft_proposed > 0 && metrics.acceptance_pct.is_none() {
            metrics.acceptance_pct = Some(
                (metrics.draft_accepted as f64 * 100.0) / (metrics.draft_proposed as f64),
            );
        }

        Some(metrics)
    }
}

/// 將代理觀察到的完成事件格式化成一行易讀日誌。
pub fn format_proxy_completion(c: &https_proxy::ProxyCompletion) -> String {
    if c.outcome == "aborted" {
        return format!(
            "[代理] ⚠️ 推論請求 #{} 連線中斷 (耗時 {:.1}s，已生成 {} tok)",
            c.request_id,
            c.duration_ms / 1000.0,
            c.generated_tokens
        );
    }
    if c.status >= 400 {
        return format!(
            "[代理] ✖ 推論請求 #{} 失敗 (HTTP {}，耗時 {:.1}s)",
            c.request_id,
            c.status,
            c.duration_ms / 1000.0
        );
    }
    format!(
        "[代理] ✔ #{} {} {} status={} 耗時 {:.1}s | prompt {} tok (快取 {}) | prefill {} tok @ {:.0} tok/s | TTFT {:.0} ms | 生成 {} tok @ {:.1} tok/s | finish={}",
        c.request_id,
        c.method,
        c.path,
        c.status,
        c.duration_ms / 1000.0,
        c.prompt_tokens,
        c.cached_tokens,
        c.prefill_tokens,
        c.prefill_tps,
        c.ttft_ms,
        c.generated_tokens,
        c.decode_tps,
        c.finish
    )
}

/// Gufo 在模型載入完成、HTTP 伺服器開始監聽後會輸出 `event=listening`。
/// 只比對此事件，避免 "Error starting HTTP server" 之類的錯誤訊息被誤判為就緒。
pub(super) fn is_listening_line(line: &str) -> bool {
    line.contains("event=listening")
}
