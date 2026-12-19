use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use super::http_codec::parse_request_line;

/// 代理觀察到的請求開始資訊。
#[derive(Debug, Clone)]
pub struct ProxyRequestInfo {
    pub request_id: String,
    pub method: String,
    pub path: String,
    pub body_bytes: u64,
}

/// 代理觀察到的推論請求完成資訊 (由 `usage` / `timings` 與實測時間推算)。
#[derive(Debug, Clone, Default)]
pub struct ProxyCompletion {
    pub request_id: String,
    pub method: String,
    pub path: String,
    pub status: u16,
    pub duration_ms: f64,
    pub ttft_ms: f64,
    pub prompt_tokens: u64,
    pub cached_tokens: u64,
    pub prefill_tokens: u64,
    pub generated_tokens: u64,
    pub prefill_tps: f64,
    pub decode_tps: f64,
    pub draft_accepted: u64,
    pub draft_proposed: u64,
    pub finish: String,
    pub outcome: String,
}

#[derive(Debug, Clone)]
pub enum ProxyEvent {
    /// 收到 `POST /v1/chat/completions` 推論請求。
    Received(ProxyRequestInfo),
    /// 推論請求結束 (完成、錯誤或中途中斷)。
    Completed(ProxyCompletion),
    /// 其他經代理轉發的請求 (例如 `/v1/models`、`/v1/responses`)，僅供診斷。
    Other { method: String, path: String },
}

/// 代理事件觀察者。接管外部 Gufo 時無法讀取其 stdout，改由代理回報請求與效能數據。
pub type ProxyObserver = Arc<dyn Fn(ProxyEvent) + Send + Sync>;

static PROXY_REQUEST_SEQ: AtomicU64 = AtomicU64::new(1);

/// 追蹤單一推論請求的生命週期；若未明確 `finish` 就被丟棄 (連線中斷)，會以 `aborted` 結案，
/// 確保 UI 上的「推論進行中」狀態一定會被清除。
pub(super) struct RequestTracker {
    observer: Option<ProxyObserver>,
    request_id: String,
    method: String,
    path: String,
    started: Instant,
    first_token: Option<Instant>,
    pub(super) status: u16,
    prompt_tokens: Option<u64>,
    cached_tokens: u64,
    prefill_tokens: Option<u64>,
    generated_tokens: Option<u64>,
    timing_prefill_tps: Option<f64>,
    timing_decode_tps: Option<f64>,
    draft_accepted: u64,
    draft_proposed: u64,
    finish_reason: Option<String>,
    done: bool,
}

impl RequestTracker {
    pub(super) fn new(observer: Option<ProxyObserver>, req_head: &[u8], body_bytes: u64) -> Self {
        let (method, path) = parse_request_line(req_head).unwrap_or_default();
        let request_id = format!("p{}", PROXY_REQUEST_SEQ.fetch_add(1, Ordering::Relaxed));
        if let Some(obs) = observer.as_ref() {
            obs(ProxyEvent::Received(ProxyRequestInfo {
                request_id: request_id.clone(),
                method: method.clone(),
                path: path.clone(),
                body_bytes,
            }));
        }
        Self {
            observer,
            request_id,
            method,
            path,
            started: Instant::now(),
            first_token: None,
            status: 200,
            prompt_tokens: None,
            cached_tokens: 0,
            prefill_tokens: None,
            generated_tokens: None,
            timing_prefill_tps: None,
            timing_decode_tps: None,
            draft_accepted: 0,
            draft_proposed: 0,
            finish_reason: None,
            done: false,
        }
    }

    /// 解析單一 JSON 回應 / SSE chunk，擷取首 token 時間、結束原因與 usage / timings。
    /// 同時支援 OpenAI Chat Completions (`/v1/chat/completions`)、Anthropic Messages (`/v1/messages`) 與 OpenAI Responses (`/v1/responses`)。
    pub(super) fn observe_json(&mut self, val: &serde_json::Value) {
        if self.observer.is_none() {
            return;
        }
        let event_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");

        // 1. OpenAI Chat Completions choices[]
        if let Some(choice) = val.get("choices").and_then(|c| c.get(0)) {
            if self.first_token.is_none() {
                let has_content = |node: Option<&serde_json::Value>| {
                    node.map(|d| {
                        ["content", "reasoning_content", "reasoning", "tool_calls"].iter().any(|k| {
                            match d.get(*k) {
                                Some(serde_json::Value::String(s)) => !s.is_empty(),
                                Some(serde_json::Value::Array(a)) => !a.is_empty(),
                                _ => false,
                            }
                        })
                    })
                    .unwrap_or(false)
                };
                if has_content(choice.get("delta")) || has_content(choice.get("message")) {
                    self.first_token = Some(Instant::now());
                }
            }
            if let Some(reason) = choice.get("finish_reason").and_then(|v| v.as_str()) {
                self.finish_reason = Some(reason.to_string());
            }
        }

        // 2. Anthropic Messages API (/v1/messages) & OpenAI Responses API (/v1/responses) 首字與結束信號
        if self.first_token.is_none() {
            let has_stream_delta = matches!(
                event_type,
                "content_block_delta"
                    | "response.output_text.delta"
                    | "response.reasoning_summary_text.delta"
                    | "response.function_call_arguments.delta"
            ) || (event_type == "message"
                && val
                    .get("content")
                    .and_then(|c| c.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false))
                || (val.get("object").and_then(|v| v.as_str()) == Some("response")
                    && val
                        .get("output")
                        .and_then(|o| o.as_array())
                        .map(|a| !a.is_empty())
                        .unwrap_or(false));
            if has_stream_delta {
                self.first_token = Some(Instant::now());
            }
        }

        if event_type == "message_delta" {
            if let Some(reason) = val
                .get("delta")
                .and_then(|d| d.get("stop_reason"))
                .and_then(|v| v.as_str())
            {
                self.finish_reason = Some(reason.to_string());
            }
        } else if let Some(reason) = val.get("stop_reason").and_then(|v| v.as_str()) {
            self.finish_reason = Some(reason.to_string());
        } else if event_type == "response.completed" {
            self.finish_reason = Some(
                val.get("response")
                    .and_then(|r| r.get("status"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("completed")
                    .to_string(),
            );
        }

        let timings = val.get("timings");
        if let Some(t) = timings {
            self.timing_prefill_tps = t.get("prompt_per_second").and_then(|v| v.as_f64());
            self.timing_decode_tps = t.get("predicted_per_second").and_then(|v| v.as_f64());
        }

        // 3. 解析 usage（頂層 / Anthropic message_start.message.usage / Responses response.completed.response.usage）
        let usage = val
            .get("usage")
            .filter(|u| u.is_object())
            .or_else(|| {
                val.get("message")
                    .and_then(|m| m.get("usage"))
                    .filter(|u| u.is_object())
            })
            .or_else(|| {
                val.get("response")
                    .and_then(|r| r.get("usage"))
                    .filter(|u| u.is_object())
            });
        let Some(usage) = usage else {
            return;
        };

        if let Some(prompt) = usage.get("prompt_tokens").and_then(|v| v.as_u64()) {
            let cached = usage
                .get("prompt_tokens_details")
                .and_then(|d| d.get("cached_tokens"))
                .and_then(|v| v.as_u64())
                .or_else(|| usage.get("cached_tokens").and_then(|v| v.as_u64()))
                .unwrap_or(0);
            let gufo = usage.get("gufo");
            let prefill = gufo
                .and_then(|g| g.get("prefill_tokens"))
                .and_then(|v| v.as_u64())
                .or_else(|| timings.and_then(|t| t.get("prompt_n")).and_then(|v| v.as_u64()))
                .or_else(|| Some(prompt.saturating_sub(cached)));
            self.prompt_tokens = Some(prompt);
            self.cached_tokens = cached;
            self.prefill_tokens = prefill;
            if let Some(generated) = usage.get("completion_tokens").and_then(|v| v.as_u64()) {
                self.generated_tokens = Some(generated);
            }
            if let Some(g) = gufo {
                self.draft_accepted = g.get("draft_accepted").and_then(|v| v.as_u64()).unwrap_or(0);
                self.draft_proposed = g.get("draft_proposed").and_then(|v| v.as_u64()).unwrap_or(0);
            }
            return;
        }

        // Anthropic Messages / OpenAI Responses usage（使用 input_tokens / output_tokens）
        if let Some(input_toks) = usage.get("input_tokens").and_then(|v| v.as_u64()) {
            if usage.get("input_tokens_details").is_some()
                || val.get("object").and_then(|v| v.as_str()) == Some("response")
                || event_type.starts_with("response.")
            {
                let cached = usage
                    .get("input_tokens_details")
                    .and_then(|d| d.get("cached_tokens"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                self.prompt_tokens = Some(input_toks);
                self.cached_tokens = cached;
                self.prefill_tokens = Some(input_toks.saturating_sub(cached));
            } else {
                // Anthropic `/v1/messages`: input_tokens 不含 cache_read_input_tokens / cache_creation_input_tokens
                let cache_read = usage
                    .get("cache_read_input_tokens")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let cache_create = usage
                    .get("cache_creation_input_tokens")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let total_prompt = input_toks + cache_read + cache_create;
                self.prompt_tokens = Some(total_prompt);
                self.cached_tokens = cache_read;
                self.prefill_tokens = Some(input_toks + cache_create);
            }
        }
        if let Some(output_toks) = usage.get("output_tokens").and_then(|v| v.as_u64()) {
            self.generated_tokens = Some(output_toks);
        }
    }

    pub(super) fn observe_sse_line(&mut self, line: &[u8]) {
        if self.observer.is_none() || !line.starts_with(b"data:") {
            return;
        }
        let Ok(text) = std::str::from_utf8(&line[5..]) else {
            return;
        };
        let payload = text.trim();
        if payload.is_empty() || payload == "[DONE]" {
            return;
        }
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(payload) {
            self.observe_json(&val);
        }
    }

    pub(super) fn finish(&mut self, outcome: &str) {
        if self.done {
            return;
        }
        self.done = true;
        let Some(obs) = self.observer.clone() else {
            return;
        };
        let duration_ms = self.started.elapsed().as_secs_f64() * 1000.0;
        let ttft_ms = self
            .first_token
            .map(|t| t.duration_since(self.started).as_secs_f64() * 1000.0)
            .unwrap_or(duration_ms);
        let generated = self.generated_tokens.unwrap_or(0);
        let prompt = self.prompt_tokens.unwrap_or(0);
        let prefill = self.prefill_tokens.unwrap_or(0);

        let prefill_tps = self.timing_prefill_tps.unwrap_or_else(|| {
            if prefill > 0 && ttft_ms > 0.0 {
                prefill as f64 / (ttft_ms / 1000.0)
            } else {
                0.0
            }
        });
        let decode_tps = self.timing_decode_tps.unwrap_or_else(|| {
            let window_ms = if self.first_token.is_some() {
                duration_ms - ttft_ms
            } else {
                duration_ms
            };
            if generated > 0 && window_ms > 0.0 {
                generated as f64 / (window_ms / 1000.0)
            } else {
                0.0
            }
        });

        obs(ProxyEvent::Completed(ProxyCompletion {
            request_id: self.request_id.clone(),
            method: self.method.clone(),
            path: self.path.clone(),
            status: if outcome == "aborted" { 499 } else { self.status },
            duration_ms,
            ttft_ms,
            prompt_tokens: prompt,
            cached_tokens: self.cached_tokens,
            prefill_tokens: prefill,
            generated_tokens: generated,
            prefill_tps,
            decode_tps,
            draft_accepted: self.draft_accepted,
            draft_proposed: self.draft_proposed,
            finish: self.finish_reason.clone().unwrap_or_else(|| "stop".to_string()),
            outcome: outcome.to_string(),
        }));
    }
}

impl Drop for RequestTracker {
    fn drop(&mut self) {
        self.finish("aborted");
    }
}
