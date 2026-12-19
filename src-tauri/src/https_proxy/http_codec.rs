use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

pub(super) const MAX_AUTH_HEADER_BYTES: usize = 64 * 1024;
pub(super) const AUTH_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);
pub(super) const TLS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
pub(super) const MAX_CONCURRENT_PROXY_CONNS: usize = 256;
pub(super) const MAX_HTTP_CHUNK_BYTES: usize = 16 * 1024 * 1024;
pub(super) const MAX_CHAT_REQUEST_REWRITE_BYTES: usize = 64 * 1024 * 1024;
pub(super) const MAX_CHAT_RESPONSE_REWRITE_BYTES: usize = 32 * 1024 * 1024;

pub(super) fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|pos| pos + 4)
}

pub(super) fn parse_request_line(header_bytes: &[u8]) -> Option<(String, String)> {
    let text = String::from_utf8_lossy(header_bytes);
    let first = text.split("\r\n").next()?;
    let mut parts = first.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?;
    let path = target.split('?').next().unwrap_or(target).to_string();
    Some((method, path))
}

pub(super) fn is_options_request(header_bytes: &[u8]) -> bool {
    parse_request_line(header_bytes)
        .map(|(method, _)| method.eq_ignore_ascii_case("OPTIONS"))
        .unwrap_or(false)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum TrackedApiKind {
    ChatCompletions,
    AnthropicMessages,
    OpenAiResponses,
}

pub(super) fn detect_tracked_inference_post(header_bytes: &[u8]) -> Option<TrackedApiKind> {
    let (method, path) = parse_request_line(header_bytes)?;
    if !method.eq_ignore_ascii_case("POST") {
        return None;
    }
    match path.as_str() {
        "/v1/chat/completions" => Some(TrackedApiKind::ChatCompletions),
        "/v1/messages" => Some(TrackedApiKind::AnthropicMessages),
        "/v1/responses" => Some(TrackedApiKind::OpenAiResponses),
        _ => None,
    }
}

pub(super) fn find_header_value(header_bytes: &[u8], target_name: &str) -> Option<String> {
    let text = String::from_utf8_lossy(header_bytes);
    for line in text.split("\r\n").skip(1) {
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if name.trim().eq_ignore_ascii_case(target_name) {
            return Some(value.trim().to_string());
        }
    }
    None
}

pub(super) fn is_chunked_encoding(header_bytes: &[u8]) -> bool {
    find_header_value(header_bytes, "transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false)
}

pub(super) fn has_expect_100_continue(header_bytes: &[u8]) -> bool {
    find_header_value(header_bytes, "expect")
        .map(|v| v.to_ascii_lowercase().contains("100-continue"))
        .unwrap_or(false)
}

pub(super) fn response_status_code(header_bytes: &[u8]) -> Option<u16> {
    let text = String::from_utf8_lossy(header_bytes);
    text.split("\r\n").next()?.split_whitespace().nth(1)?.parse().ok()
}

pub(super) fn response_status_is_200(header_bytes: &[u8]) -> bool {
    let text = String::from_utf8_lossy(header_bytes);
    let Some(first) = text.split("\r\n").next() else {
        return false;
    };
    first
        .split_whitespace()
        .nth(1)
        .map(|code| code == "200")
        .unwrap_or(false)
}

pub(super) fn rewrite_http_headers(
    header_bytes: &[u8],
    new_content_length: Option<usize>,
    strip_chunked: bool,
    strip_expect: bool,
    force_connection_close: bool,
) -> Vec<u8> {
    let text = String::from_utf8_lossy(header_bytes);
    let mut lines = text.split("\r\n");
    let mut out = String::with_capacity(header_bytes.len() + 48);
    if let Some(first) = lines.next() {
        out.push_str(first);
        out.push_str("\r\n");
    }
    let mut wrote_content_length = false;
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((name, _)) = line.split_once(':') {
            let trimmed = name.trim();
            if strip_chunked && trimmed.eq_ignore_ascii_case("transfer-encoding") {
                continue;
            }
            if strip_expect && trimmed.eq_ignore_ascii_case("expect") {
                continue;
            }
            if force_connection_close
                && (trimmed.eq_ignore_ascii_case("connection")
                    || trimmed.eq_ignore_ascii_case("keep-alive")
                    || trimmed.eq_ignore_ascii_case("proxy-connection"))
            {
                continue;
            }
            if let Some(len) = new_content_length
                && trimmed.eq_ignore_ascii_case("content-length")
            {
                if !wrote_content_length {
                    out.push_str(&format!("Content-Length: {}\r\n", len));
                    wrote_content_length = true;
                }
                continue;
            }
        }
        out.push_str(line);
        out.push_str("\r\n");
    }
    if let Some(len) = new_content_length
        && !wrote_content_length
    {
        out.push_str(&format!("Content-Length: {}\r\n", len));
    }
    if force_connection_close {
        out.push_str("Connection: close\r\n");
    }
    out.push_str("\r\n");
    out.into_bytes()
}

/// 針對 `POST /v1/chat/completions` 的串流請求，若未指定 `stream_options.include_usage`，
/// 自動補上 `{"include_usage": true}`，確保底層 Gufo 必回傳含 `usage` 與 `prompt_tokens_details` 的終端 chunk。
pub fn maybe_inject_include_usage(body: &[u8]) -> Option<Vec<u8>> {
    let mut val: serde_json::Value = serde_json::from_slice(body).ok()?;
    let obj = val.as_object_mut()?;
    if obj.get("stream").and_then(|v| v.as_bool()) != Some(true) {
        return None;
    }

    match obj.get_mut("stream_options") {
        Some(serde_json::Value::Object(opts)) => {
            if matches!(opts.get("include_usage"), Some(serde_json::Value::Bool(_))) {
                return None;
            }
            opts.insert("include_usage".to_string(), serde_json::Value::Bool(true));
        }
        None | Some(serde_json::Value::Null) => {
            let mut opts = serde_json::Map::new();
            opts.insert("include_usage".to_string(), serde_json::Value::Bool(true));
            obj.insert("stream_options".to_string(), serde_json::Value::Object(opts));
        }
        _ => return None,
    }

    serde_json::to_vec(&val).ok()
}

/// 補齊 OpenAI `/v1/chat/completions` 回應中的 `usage` 快取寫入與細節欄位：
/// - `usage.prompt_tokens_details.cache_write_tokens`
/// - `usage.cache_write_tokens` / `usage.cache_creation_input_tokens`
///
/// 數值來源優先取 `usage.gufo.prefill_tokens`，其次 `timings.prompt_n`，最後以 `prompt_tokens - cached_tokens` 推算。
pub fn enrich_chat_completion_usage(val: &mut serde_json::Value) -> bool {
    let timings_prompt_n = val
        .get("timings")
        .and_then(|t| t.get("prompt_n"))
        .and_then(|v| v.as_u64());

    let Some(usage) = val.get_mut("usage").and_then(|v| v.as_object_mut()) else {
        return false;
    };

    let prompt_tokens = usage.get("prompt_tokens").and_then(|v| v.as_u64());
    let cached_tokens = usage
        .get("prompt_tokens_details")
        .and_then(|d| d.get("cached_tokens"))
        .and_then(|v| v.as_u64())
        .or_else(|| usage.get("cached_tokens").and_then(|v| v.as_u64()))
        .unwrap_or(0);

    let write_tokens = usage
        .get("gufo")
        .and_then(|g| g.get("prefill_tokens"))
        .and_then(|v| v.as_u64())
        .or(timings_prompt_n)
        .or_else(|| prompt_tokens.map(|p| p.saturating_sub(cached_tokens)));

    let Some(write_tokens) = write_tokens else {
        return false;
    };

    let mut changed = false;

    if !matches!(usage.get("prompt_tokens_details"), Some(serde_json::Value::Object(_))) {
        let mut details = serde_json::Map::new();
        details.insert("cached_tokens".to_string(), serde_json::Value::from(cached_tokens));
        usage.insert("prompt_tokens_details".to_string(), serde_json::Value::Object(details));
        changed = true;
    }

    if let Some(details) = usage
        .get_mut("prompt_tokens_details")
        .and_then(|d| d.as_object_mut())
    {
        if !details.contains_key("cached_tokens") {
            details.insert("cached_tokens".to_string(), serde_json::Value::from(cached_tokens));
            changed = true;
        }
        let need_write = match details.get("cache_write_tokens").and_then(|v| v.as_u64()) {
            None => true,
            Some(0) if write_tokens > 0 => true,
            _ => false,
        };
        if need_write {
            details.insert("cache_write_tokens".to_string(), serde_json::Value::from(write_tokens));
            changed = true;
        }
    }

    for key in ["cache_write_tokens", "cache_creation_input_tokens"] {
        let need_key = match usage.get(key).and_then(|v| v.as_u64()) {
            None => true,
            Some(0) if write_tokens > 0 => true,
            _ => false,
        };
        if need_key {
            usage.insert(key.to_string(), serde_json::Value::from(write_tokens));
            changed = true;
        }
    }

    changed
}

pub(super) fn enrich_sse_line(line: &[u8]) -> Option<Vec<u8>> {
    if !line.starts_with(b"data:") {
        return None;
    }
    let has_crlf = line.ends_with(b"\r\n");
    let has_lf = line.ends_with(b"\n");
    let stripped = if has_crlf {
        &line[..line.len() - 2]
    } else if has_lf {
        &line[..line.len() - 1]
    } else {
        line
    };
    let payload = std::str::from_utf8(&stripped[5..]).ok()?.trim();
    if payload.is_empty() || payload == "[DONE]" || !payload.contains("\"usage\"") {
        return None;
    }
    let mut val: serde_json::Value = serde_json::from_str(payload).ok()?;
    if !enrich_chat_completion_usage(&mut val) {
        return None;
    }
    let serialized = serde_json::to_string(&val).ok()?;
    let ending = if has_crlf {
        "\r\n"
    } else if has_lf {
        "\n"
    } else {
        ""
    };
    Some(format!("data: {}{}", serialized, ending).into_bytes())
}

/// 常數時間比較兩個位元組切片是否相等，避免 API Key 時序側信道洩漏。
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let max_len = a.len().max(b.len());
    let mut diff: u8 = if a.len() == b.len() { 0 } else { 1 };
    for i in 0..max_len {
        let ba = *a.get(i).unwrap_or(&0);
        let bb = *b.get(i).unwrap_or(&0);
        diff |= ba ^ bb;
    }
    diff == 0
}

/// 同時支援 `Authorization: Bearer <KEY>`（OpenAI）與 `x-api-key: <KEY>`（Anthropic/Claude Code）。
pub(super) fn is_authorized_request(header_bytes: &[u8], expected_key: &str) -> bool {
    let text = String::from_utf8_lossy(header_bytes);
    for line in text.split("\r\n").skip(1) {
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let header_name = name.trim();
        if header_name.eq_ignore_ascii_case("x-api-key") {
            if constant_time_eq(value.trim().as_bytes(), expected_key.as_bytes()) {
                return true;
            }
            continue;
        }
        if !header_name.eq_ignore_ascii_case("authorization") {
            continue;
        }
        let trimmed = value.trim();
        let Some((scheme, token)) = trimmed.split_once(char::is_whitespace) else {
            continue;
        };
        if scheme.eq_ignore_ascii_case("bearer")
            && constant_time_eq(token.trim().as_bytes(), expected_key.as_bytes())
        {
            return true;
        }
    }
    false
}

#[cfg(test)]
pub(super) fn is_authorized_bearer(header_bytes: &[u8], expected_key: &str) -> bool {
    is_authorized_request(header_bytes, expected_key)
}

pub(super) enum HeadReadResult {
    Complete { buf: Vec<u8>, header_end: usize },
    TooLarge,
    ClosedOrInvalid,
}

pub(super) async fn read_http_head<S>(stream: &mut S, timeout: Option<Duration>) -> HeadReadResult
where
    S: AsyncRead + Unpin,
{
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    let deadline = timeout.map(|t| tokio::time::Instant::now() + t);

    loop {
        let read_res = if let Some(dl) = deadline {
            let now = tokio::time::Instant::now();
            if now >= dl {
                return HeadReadResult::ClosedOrInvalid;
            }
            match tokio::time::timeout(dl - now, stream.read(&mut chunk)).await {
                Ok(r) => r,
                Err(_) => return HeadReadResult::ClosedOrInvalid,
            }
        } else {
            stream.read(&mut chunk).await
        };

        match read_res {
            Ok(0) | Err(_) => return HeadReadResult::ClosedOrInvalid,
            Ok(n) => {
                if buf.len() + n > MAX_AUTH_HEADER_BYTES {
                    return HeadReadResult::TooLarge;
                }
                buf.extend_from_slice(&chunk[..n]);
                if let Some(header_end) = find_header_end(&buf) {
                    return HeadReadResult::Complete { buf, header_end };
                }
            }
        }
    }
}

pub(super) async fn read_crlf_line<R>(reader: &mut R) -> std::io::Result<Option<Vec<u8>>>
where
    R: AsyncRead + Unpin,
{
    let mut line = Vec::with_capacity(64);
    let mut byte = [0u8; 1];
    loop {
        match reader.read(&mut byte).await? {
            0 => {
                return Ok(if line.is_empty() { None } else { Some(line) });
            }
            _ => {
                line.push(byte[0]);
                if line.len() > 8192 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "chunk header line too long",
                    ));
                }
                if line.ends_with(b"\r\n") {
                    line.truncate(line.len() - 2);
                    return Ok(Some(line));
                }
            }
        }
    }
}

pub(super) async fn read_next_http_chunk<R>(reader: &mut R) -> std::io::Result<Option<Vec<u8>>>
where
    R: AsyncRead + Unpin,
{
    let Some(size_line) = read_crlf_line(reader).await? else {
        return Ok(None);
    };
    let size_str = String::from_utf8_lossy(&size_line);
    let hex_part = size_str.split(';').next().unwrap_or("").trim();
    let chunk_size = usize::from_str_radix(hex_part, 16)
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "invalid chunk size"))?;

    if chunk_size == 0 {
        // 消耗可選的 trailer headers 直到空白行
        loop {
            match read_crlf_line(reader).await? {
                None => break,
                Some(line) if line.is_empty() => break,
                Some(_) => continue,
            }
        }
        return Ok(None);
    }

    if chunk_size > MAX_HTTP_CHUNK_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "http chunk exceeds limit",
        ));
    }

    let mut data = vec![0u8; chunk_size];
    reader.read_exact(&mut data).await?;
    let mut crlf = [0u8; 2];
    reader.read_exact(&mut crlf).await?;
    if crlf != *b"\r\n" {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "missing chunk CRLF terminator",
        ));
    }
    Ok(Some(data))
}

pub(super) async fn read_chunked_body<R>(reader: &mut R, max_bytes: usize) -> std::io::Result<Option<Vec<u8>>>
where
    R: AsyncRead + Unpin,
{
    let mut out = Vec::new();
    while let Some(chunk) = read_next_http_chunk(reader).await? {
        if out.len() + chunk.len() > max_bytes {
            return Ok(None);
        }
        out.extend_from_slice(&chunk);
    }
    Ok(Some(out))
}

pub(super) async fn read_to_end_bounded<R>(reader: &mut R, max_bytes: usize) -> std::io::Result<Option<Vec<u8>>>
where
    R: AsyncRead + Unpin,
{
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = reader.read(&mut buf).await?;
        if n == 0 {
            return Ok(Some(out));
        }
        if out.len() + n > max_bytes {
            return Ok(None);
        }
        out.extend_from_slice(&buf[..n]);
    }
}

pub(super) async fn write_http_chunk<W>(writer: &mut W, data: &[u8]) -> std::io::Result<()>
where
    W: AsyncWriteExt + Unpin,
{
    if data.is_empty() {
        return Ok(());
    }
    let prefix = format!("{:x}\r\n", data.len());
    writer.write_all(prefix.as_bytes()).await?;
    writer.write_all(data).await?;
    writer.write_all(b"\r\n").await
}
