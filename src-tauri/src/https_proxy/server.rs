use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio_rustls::TlsAcceptor;

use super::http_codec::{
    AUTH_HEADER_READ_TIMEOUT, HeadReadResult,
    MAX_CHAT_REQUEST_REWRITE_BYTES, MAX_CHAT_RESPONSE_REWRITE_BYTES, MAX_CONCURRENT_PROXY_CONNS,
    TLS_HANDSHAKE_TIMEOUT, TrackedApiKind, detect_tracked_inference_post, enrich_chat_completion_usage,
    enrich_sse_line, find_header_value, has_expect_100_continue, is_authorized_request,
    is_chunked_encoding, is_options_request, maybe_inject_include_usage, parse_request_line,
    read_chunked_body, read_http_head, read_next_http_chunk, read_to_end_bounded,
    response_status_code, response_status_is_200, rewrite_http_headers, write_http_chunk,
};
use super::router::{
    ProxyRouteRole, ProxyUpstreamRoutes, classify_request_role, fetch_models_from_upstream,
    merge_models_responses, select_upstream_with_role,
};
use super::tls_cert::{effective_bind_host, strip_ipv6_brackets};
use super::tracker::{ProxyEvent, ProxyObserver, RequestTracker};

pub type ProxyWakeFuture = std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<Option<(String, u16)>, String>> + Send>,
>;

/// 反向代理生命週期勾點：用於按需喚醒閒置卸載的副引擎與追蹤進行中請求。
pub trait ProxyLifecycleHook: Send + Sync {
    fn wake_role(&self, role: ProxyRouteRole) -> ProxyWakeFuture;
    fn track_request(&self, role: ProxyRouteRole) -> Box<dyn Send + Sync>;
}

pub struct HttpsProxyHandle {
    local_addr: SocketAddr,
    shutdown_tx: watch::Sender<bool>,
    api_key_state: Arc<std::sync::RwLock<Option<String>>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl HttpsProxyHandle {
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn set_api_key(&self, api_key: Option<String>) {
        let normalized = api_key
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty());
        if let Ok(mut guard) = self.api_key_state.write() {
            *guard = normalized;
        }
    }

    pub fn shutdown(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

impl Drop for HttpsProxyHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

async fn proxy_tracked_inference<S>(
    tls_stream: &mut S,
    upstream: &mut TcpStream,
    req_head: Vec<u8>,
    initial_req_body: Vec<u8>,
    conn_shutdown: &mut watch::Receiver<bool>,
    observer: Option<ProxyObserver>,
    kind: TrackedApiKind,
) where
    S: AsyncRead + AsyncWriteExt + Unpin,
{
    let rewrite_chat = kind == TrackedApiKind::ChatCompletions;
    let announced_bytes = find_header_value(&req_head, "content-length")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(initial_req_body.len() as u64);
    let mut tracker = RequestTracker::new(observer, &req_head, announced_bytes);
    let had_expect = has_expect_100_continue(&req_head);
    if had_expect {
        if tls_stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await.is_err() {
            return;
        }
        let _ = tls_stream.flush().await;
    }

    let req_chunked = is_chunked_encoding(&req_head);
    let content_length = find_header_value(&req_head, "content-length")
        .and_then(|v| v.parse::<usize>().ok());

    let mut fallback_raw = false;
    if req_chunked {
        let body_res = {
            let mut reader = std::io::Cursor::new(&initial_req_body).chain(&mut *tls_stream);
            read_chunked_body(&mut reader, MAX_CHAT_REQUEST_REWRITE_BYTES).await
        };
        match body_res {
            Ok(Some(req_body)) => {
                let final_body = if rewrite_chat {
                    maybe_inject_include_usage(&req_body).unwrap_or(req_body)
                } else {
                    req_body
                };
                let new_head = rewrite_http_headers(&req_head, Some(final_body.len()), true, true, true);
                if upstream.write_all(&new_head).await.is_err()
                    || upstream.write_all(&final_body).await.is_err()
                {
                    return;
                }
            }
            _ => return,
        }
    } else if let Some(len) = content_length {
        if len <= MAX_CHAT_REQUEST_REWRITE_BYTES {
            let mut req_body = vec![0u8; len];
            let read_ok = {
                let mut reader = std::io::Cursor::new(&initial_req_body).chain(&mut *tls_stream);
                reader.read_exact(&mut req_body).await.is_ok()
            };
            if !read_ok {
                return;
            }
            if rewrite_chat && let Some(modified) = maybe_inject_include_usage(&req_body) {
                let new_head = rewrite_http_headers(&req_head, Some(modified.len()), false, true, true);
                if upstream.write_all(&new_head).await.is_err()
                    || upstream.write_all(&modified).await.is_err()
                {
                    return;
                }
            } else {
                let head_to_send = rewrite_http_headers(&req_head, None, false, had_expect, true);
                if upstream.write_all(&head_to_send).await.is_err()
                    || upstream.write_all(&req_body).await.is_err()
                {
                    return;
                }
            }
        } else {
            let head_to_send = rewrite_http_headers(&req_head, None, false, had_expect, true);
            let initial_take = len.min(initial_req_body.len());
            if upstream.write_all(&head_to_send).await.is_err()
                || (initial_take > 0
                    && upstream.write_all(&initial_req_body[..initial_take]).await.is_err())
            {
                return;
            }
            let remaining = (len - initial_take) as u64;
            if remaining > 0 {
                let mut limited = (&mut *tls_stream).take(remaining);
                match tokio::io::copy(&mut limited, upstream).await {
                    Ok(copied) if copied == remaining => {}
                    _ => return,
                }
            }
            fallback_raw = true;
        }
    } else {
        let head_to_send = rewrite_http_headers(&req_head, None, false, had_expect, true);
        if upstream.write_all(&head_to_send).await.is_err()
            || upstream.write_all(&initial_req_body).await.is_err()
        {
            return;
        }
    }

    if fallback_raw {
        tracker.finish("passthrough");
        let _ = upstream.flush().await;
        tokio::select! {
            _ = tokio::io::copy(upstream, tls_stream) => {}
            _ = conn_shutdown.changed() => {}
        }
        let _ = tls_stream.flush().await;
        let _ = tls_stream.shutdown().await;
        return;
    }

    let _ = upstream.flush().await;

    // 讀取上游回應標頭（不設固定逾時，避免超長 Prompt Prefill 階段被誤中斷）
    let resp_head_res = tokio::select! {
        res = read_http_head(upstream, None) => res,
        _ = conn_shutdown.changed() => return,
    };

    let (resp_buf, resp_header_end) = match resp_head_res {
        HeadReadResult::Complete { buf, header_end } => (buf, header_end),
        _ => return,
    };
    let resp_head = resp_buf[..resp_header_end].to_vec();
    let initial_resp_body = resp_buf[resp_header_end..].to_vec();

    let is_200 = response_status_is_200(&resp_head);
    tracker.status = response_status_code(&resp_head).unwrap_or(200);
    let content_type = find_header_value(&resp_head, "content-type")
        .unwrap_or_default()
        .to_ascii_lowercase();

    if is_200 && content_type.starts_with("text/event-stream") {
        let new_resp_head = rewrite_http_headers(&resp_head, None, false, false, true);
        if tls_stream.write_all(&new_resp_head).await.is_err() {
            return;
        }
        let _ = tls_stream.flush().await;

        let resp_chunked = is_chunked_encoding(&resp_head);
        let mut resp_reader = std::io::Cursor::new(initial_resp_body).chain(&mut *upstream);
        let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
        let mut raw_buf = [0u8; 4096];

        loop {
            let piece_opt = if resp_chunked {
                tokio::select! {
                    r = read_next_http_chunk(&mut resp_reader) => match r {
                        Ok(p) => p,
                        Err(_) => return,
                    },
                    _ = conn_shutdown.changed() => return,
                }
            } else {
                tokio::select! {
                    r = resp_reader.read(&mut raw_buf) => match r {
                        Ok(0) => None,
                        Ok(n) => Some(raw_buf[..n].to_vec()),
                        Err(_) => return,
                    },
                    _ = conn_shutdown.changed() => return,
                }
            };

            let Some(piece) = piece_opt else {
                break;
            };
            line_buf.extend_from_slice(&piece);

            let mut out_batch = Vec::with_capacity(piece.len() + 128);
            while let Some(nl_pos) = line_buf.iter().position(|&b| b == b'\n') {
                let line: Vec<u8> = line_buf.drain(..=nl_pos).collect();
                tracker.observe_sse_line(&line);
                if rewrite_chat && let Some(enriched) = enrich_sse_line(&line) {
                    out_batch.extend_from_slice(&enriched);
                } else {
                    out_batch.extend_from_slice(&line);
                }
            }

            if !out_batch.is_empty() {
                let write_res = if resp_chunked {
                    write_http_chunk(tls_stream, &out_batch).await
                } else {
                    tls_stream.write_all(&out_batch).await
                };
                if write_res.is_err() {
                    return;
                }
                let _ = tls_stream.flush().await;
            }
        }

        tracker.observe_sse_line(&line_buf);
        tracker.finish("completed");
        if !line_buf.is_empty() {
            let final_line = if rewrite_chat {
                enrich_sse_line(&line_buf).unwrap_or(line_buf)
            } else {
                line_buf
            };
            let write_res = if resp_chunked {
                write_http_chunk(tls_stream, &final_line).await
            } else {
                tls_stream.write_all(&final_line).await
            };
            if write_res.is_err() {
                return;
            }
        }
        if resp_chunked {
            let _ = tls_stream.write_all(b"0\r\n\r\n").await;
        }
        let _ = tls_stream.flush().await;
        let _ = tls_stream.shutdown().await;
        return;
    }

    if is_200 && content_type.starts_with("application/json") {
        let resp_chunked = is_chunked_encoding(&resp_head);
        let resp_len = find_header_value(&resp_head, "content-length")
            .and_then(|v| v.parse::<usize>().ok());

        if resp_len.map(|l| l <= MAX_CHAT_RESPONSE_REWRITE_BYTES).unwrap_or(true) {
            let body_opt = {
                let mut resp_reader = std::io::Cursor::new(&initial_resp_body).chain(&mut *upstream);
                if resp_chunked {
                    read_chunked_body(&mut resp_reader, MAX_CHAT_RESPONSE_REWRITE_BYTES)
                        .await
                        .ok()
                        .flatten()
                } else if let Some(len) = resp_len {
                    let mut body = vec![0u8; len];
                    if resp_reader.read_exact(&mut body).await.is_ok() {
                        Some(body)
                    } else {
                        None
                    }
                } else {
                    read_to_end_bounded(&mut resp_reader, MAX_CHAT_RESPONSE_REWRITE_BYTES)
                        .await
                        .ok()
                        .flatten()
                }
            };

            if let Some(resp_body) = body_opt {
                let final_body = match serde_json::from_slice::<serde_json::Value>(&resp_body) {
                    Ok(mut val) => {
                        tracker.observe_json(&val);
                        if rewrite_chat && enrich_chat_completion_usage(&mut val) {
                            serde_json::to_vec(&val).unwrap_or(resp_body)
                        } else {
                            resp_body
                        }
                    }
                    Err(_) => resp_body,
                };
                let new_head = rewrite_http_headers(&resp_head, Some(final_body.len()), true, false, true);
                tracker.finish("completed");
                let _ = tls_stream.write_all(&new_head).await;
                let _ = tls_stream.write_all(&final_body).await;
                let _ = tls_stream.flush().await;
                let _ = tls_stream.shutdown().await;
            }
            return;
        }
    }

    // 非 200 或其他 Content-Type：強制關閉 Keep-Alive 並單向串流回傳
    tracker.finish(if tracker.status >= 400 { "error" } else { "completed" });
    let new_resp_head = rewrite_http_headers(&resp_head, None, false, false, true);
    if tls_stream.write_all(&new_resp_head).await.is_err()
        || tls_stream.write_all(&initial_resp_body).await.is_err()
    {
        return;
    }
    tokio::select! {
        _ = tokio::io::copy(upstream, tls_stream) => {}
        _ = conn_shutdown.changed() => {}
    }
    let _ = tls_stream.flush().await;
    let _ = tls_stream.shutdown().await;
}

async fn forward_single_request_body<S>(
    tls_stream: &mut S,
    upstream: &mut TcpStream,
    req_head: &[u8],
    initial_req_body: &[u8],
) -> bool
where
    S: AsyncRead + AsyncWriteExt + Unpin,
{
    if is_chunked_encoding(req_head) {
        let mut reader = std::io::Cursor::new(initial_req_body).chain(&mut *tls_stream);
        loop {
            match read_next_http_chunk(&mut reader).await {
                Ok(Some(chunk)) => {
                    if write_http_chunk(upstream, &chunk).await.is_err() {
                        return false;
                    }
                }
                Ok(None) => {
                    return upstream.write_all(b"0\r\n\r\n").await.is_ok();
                }
                Err(_) => return false,
            }
        }
    } else if let Some(total_len) = find_header_value(req_head, "content-length")
        .and_then(|v| v.parse::<u64>().ok())
    {
        let initial_take = (total_len as usize).min(initial_req_body.len());
        if initial_take > 0 && upstream.write_all(&initial_req_body[..initial_take]).await.is_err() {
            return false;
        }
        let remaining = total_len.saturating_sub(initial_take as u64);
        if remaining > 0 {
            let mut limited = (&mut *tls_stream).take(remaining);
            match tokio::io::copy(&mut limited, upstream).await {
                Ok(copied) if copied == remaining => {}
                _ => return false,
            }
        }
        true
    } else {
        true
    }
}

/// 僅轉發單筆非 Chat HTTP 請求並強制 `Connection: close`，
/// 防止同一 TLS Keep-Alive / Pipelining 連線上的後續請求繞過驗證與分流。
async fn proxy_single_http_request<S>(
    tls_stream: &mut S,
    upstream: &mut TcpStream,
    req_head: Vec<u8>,
    initial_req_body: Vec<u8>,
    conn_shutdown: &mut watch::Receiver<bool>,
) where
    S: AsyncRead + AsyncWriteExt + Unpin,
{
    let had_expect = has_expect_100_continue(&req_head);
    if had_expect {
        if tls_stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await.is_err() {
            return;
        }
        let _ = tls_stream.flush().await;
    }

    let rewritten_req_head = rewrite_http_headers(&req_head, None, false, had_expect, true);
    if upstream.write_all(&rewritten_req_head).await.is_err() {
        return;
    }
    if !forward_single_request_body(tls_stream, upstream, &req_head, &initial_req_body).await {
        return;
    }
    let _ = upstream.flush().await;

    let resp_head_res = tokio::select! {
        res = read_http_head(upstream, None) => res,
        _ = conn_shutdown.changed() => return,
    };
    let (resp_buf, resp_header_end) = match resp_head_res {
        HeadReadResult::Complete { buf, header_end } => (buf, header_end),
        _ => return,
    };
    let resp_head = &resp_buf[..resp_header_end];
    let initial_resp_body = &resp_buf[resp_header_end..];

    let rewritten_resp_head = rewrite_http_headers(resp_head, None, false, false, true);
    if tls_stream.write_all(&rewritten_resp_head).await.is_err() {
        return;
    }

    let resp_chunked = is_chunked_encoding(resp_head);
    let resp_len = find_header_value(resp_head, "content-length")
        .and_then(|v| v.parse::<u64>().ok());

    if !resp_chunked && let Some(total_len) = resp_len {
        let initial_take = (total_len as usize).min(initial_resp_body.len());
        if initial_take > 0 && tls_stream.write_all(&initial_resp_body[..initial_take]).await.is_err() {
            return;
        }
        let remaining = total_len.saturating_sub(initial_take as u64);
        if remaining > 0 {
            let mut limited = upstream.take(remaining);
            tokio::select! {
                _ = tokio::io::copy(&mut limited, tls_stream) => {}
                _ = conn_shutdown.changed() => {}
            }
        }
    } else {
        if !initial_resp_body.is_empty() && tls_stream.write_all(initial_resp_body).await.is_err() {
            return;
        }
        tokio::select! {
            _ = tokio::io::copy(upstream, tls_stream) => {}
            _ = conn_shutdown.changed() => {}
        }
    }

    let _ = tls_stream.flush().await;
    let _ = tls_stream.shutdown().await;
}

async fn send_http_response<S>(stream: &mut S, raw_response: &[u8])
where
    S: AsyncWriteExt + Unpin,
{
    let _ = stream.write_all(raw_response).await;
    let _ = stream.shutdown().await;
}

async fn send_upstream_unavailable_with_message<S>(stream: &mut S, msg: &str)
where
    S: AsyncWriteExt + Unpin,
{
    let body = serde_json::json!({ "error": { "message": msg } }).to_string();
    let resp = format!(
        "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    send_http_response(stream, resp.as_bytes()).await;
}

async fn send_upstream_unavailable<S>(stream: &mut S)
where
    S: AsyncWriteExt + Unpin,
{
    send_upstream_unavailable_with_message(
        stream,
        "Gufo inference server is loading or unavailable",
    )
    .await;
}

/// 啟動內嵌 HTTPS (TLS) 反向代理，將入站 TLS 連線轉發至本機 Gufo HTTP 伺服器。
/// - 若提供非空的 `api_key`，於轉發前驗證 `Authorization: Bearer <KEY>` 標頭。
/// - 針對 `POST /v1/chat/completions` 自動補齊 `stream_options.include_usage: true`（若串流未帶）
///   並於回應補齊 OpenAI 相容的 `usage.prompt_tokens_details.cache_write_tokens` / `cache_creation_input_tokens`。
#[allow(clippy::too_many_arguments)]
pub async fn start_https_proxy(
    bind_host: &str,
    https_port: u16,
    upstream_host: &str,
    upstream_port: u16,
    server_config: Arc<rustls::ServerConfig>,
    api_key: Option<String>,
    observer: Option<ProxyObserver>,
) -> Result<HttpsProxyHandle, String> {
    let routes = Arc::new(std::sync::RwLock::new(ProxyUpstreamRoutes {
        primary: Some((strip_ipv6_brackets(upstream_host).to_string(), upstream_port)),
        ..Default::default()
    }));
    start_https_proxy_routed(bind_host, https_port, routes, server_config, api_key, observer).await
}

/// 啟動支援多上游動態分流 (`primary` / `image` / `rerank`) 與 `/v1/models` 合併的內嵌 HTTPS 反向代理。
#[allow(clippy::too_many_arguments)]
pub async fn start_https_proxy_routed(
    bind_host: &str,
    https_port: u16,
    routes: Arc<std::sync::RwLock<ProxyUpstreamRoutes>>,
    server_config: Arc<rustls::ServerConfig>,
    api_key: Option<String>,
    observer: Option<ProxyObserver>,
) -> Result<HttpsProxyHandle, String> {
    let normalized = api_key
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty());
    let api_key_state = Arc::new(std::sync::RwLock::new(normalized));
    start_https_proxy_routed_dynamic(
        bind_host,
        https_port,
        routes,
        server_config,
        api_key_state,
        observer,
    )
    .await
}

/// 啟動支援動態 API Key 熱更新的內嵌 HTTPS 反向代理。
#[allow(clippy::too_many_arguments)]
pub async fn start_https_proxy_routed_dynamic(
    bind_host: &str,
    https_port: u16,
    routes: Arc<std::sync::RwLock<ProxyUpstreamRoutes>>,
    server_config: Arc<rustls::ServerConfig>,
    api_key_state: Arc<std::sync::RwLock<Option<String>>>,
    observer: Option<ProxyObserver>,
) -> Result<HttpsProxyHandle, String> {
    start_https_proxy_routed_dynamic_with_hook(
        bind_host,
        https_port,
        routes,
        server_config,
        api_key_state,
        observer,
        None,
    )
    .await
}

/// 啟動支援動態 API Key 熱更新與按需喚醒/活動追蹤 Hook 的內嵌 HTTPS 反向代理。
#[allow(clippy::too_many_arguments)]
pub async fn start_https_proxy_routed_dynamic_with_hook(
    bind_host: &str,
    https_port: u16,
    routes: Arc<std::sync::RwLock<ProxyUpstreamRoutes>>,
    server_config: Arc<rustls::ServerConfig>,
    api_key_state: Arc<std::sync::RwLock<Option<String>>>,
    observer: Option<ProxyObserver>,
    lifecycle_hook: Option<Arc<dyn ProxyLifecycleHook>>,
) -> Result<HttpsProxyHandle, String> {
    let bind_ip = effective_bind_host(bind_host);
    let listener = TcpListener::bind((bind_ip.as_str(), https_port))
        .await
        .map_err(|e| format!("無法在 {}:{} 啟動 HTTPS 代理監聽: {}", bind_ip, https_port, e))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| format!("無法取得 HTTPS 監聽位址: {}", e))?;

    let acceptor = TlsAcceptor::from(server_config);
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let conn_semaphore = Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_PROXY_CONNS));
    let models_client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .unwrap_or_default();
    let api_key_handle_ref = api_key_state.clone();

    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                accepted = listener.accept() => {
                    match accepted {
                        Ok((tcp_stream, _peer)) => {
                            let Ok(permit) = conn_semaphore.clone().try_acquire_owned() else {
                                drop(tcp_stream);
                                continue;
                            };
                            let acceptor = acceptor.clone();
                            let routes = routes.clone();
                            let api_key_state = api_key_state.clone();
                            let observer = observer.clone();
                            let lifecycle_hook = lifecycle_hook.clone();
                            let models_client = models_client.clone();
                            let mut conn_shutdown = shutdown_rx.clone();
                            tokio::spawn(async move {
                                let _permit = permit;
                                let _ = tcp_stream.set_nodelay(true);
                                let mut tls_stream = match tokio::time::timeout(
                                    TLS_HANDSHAKE_TIMEOUT,
                                    acceptor.accept(tcp_stream),
                                )
                                .await
                                {
                                    Ok(Ok(s)) => s,
                                    _ => return,
                                };

                                let (buf, header_end) = match read_http_head(
                                    &mut tls_stream,
                                    Some(AUTH_HEADER_READ_TIMEOUT),
                                )
                                .await
                                {
                                    HeadReadResult::Complete { buf, header_end } => (buf, header_end),
                                    HeadReadResult::TooLarge => {
                                        let body = r#"{"error":{"message":"Request header too large","type":"invalid_request_error","code":"header_too_large"}}"#;
                                        let resp = format!(
                                            "HTTP/1.1 431 Request Header Fields Too Large\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                            body.len(),
                                            body
                                        );
                                        send_http_response(&mut tls_stream, resp.as_bytes()).await;
                                        return;
                                    }
                                    HeadReadResult::ClosedOrInvalid => return,
                                };

                                let header_slice = &buf[..header_end];
                                let expected_key = api_key_state
                                    .read()
                                    .ok()
                                    .and_then(|g| g.clone());
                                if let Some(ref key) = expected_key
                                    && !is_authorized_request(header_slice, key)
                                {
                                    if is_options_request(header_slice) {
                                        let resp = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS, DELETE\r\nAccess-Control-Allow-Headers: Authorization, x-api-key, anthropic-version, Content-Type\r\nConnection: close\r\n\r\n";
                                        send_http_response(&mut tls_stream, resp.as_bytes()).await;
                                    } else {
                                        let body = r#"{"error":{"message":"Invalid or missing API key (Bearer or x-api-key)","type":"invalid_request_error","code":"invalid_api_key"}}"#;
                                        let resp = format!(
                                            "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nWWW-Authenticate: Bearer\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                            body.len(),
                                            body
                                        );
                                        send_http_response(&mut tls_stream, resp.as_bytes()).await;
                                    }
                                    return;
                                }

                                let req_line = parse_request_line(header_slice);
                                let routes_snapshot = routes
                                    .read()
                                    .map(|r| r.clone())
                                    .unwrap_or_default();

                                // 多引擎同時在線時，合併各端的 /v1/models 回傳
                                let active_upstream_count = [
                                    routes_snapshot.primary.is_some(),
                                    routes_snapshot.image.is_some(),
                                    routes_snapshot.rerank.is_some(),
                                    routes_snapshot.embedding.is_some(),
                                    routes_snapshot.asr.is_some(),
                                    routes_snapshot.tts.is_some(),
                                    routes_snapshot.music.is_some(),
                                ]
                                .into_iter()
                                .filter(|&b| b)
                                .count();
                                if let Some((method, path)) = req_line.as_ref()
                                    && active_upstream_count >= 2
                                    && method.eq_ignore_ascii_case("GET")
                                    && path == "/v1/models"
                                {
                                    let fetch_opt = |opt: Option<(String, u16)>| {
                                        let client = models_client.clone();
                                        async move {
                                            match opt {
                                                Some((host, port)) => {
                                                    fetch_models_from_upstream(&client, &host, port).await
                                                }
                                                None => None,
                                            }
                                        }
                                    };
                                    let (p_res, i_res, r_res, e_res, a_res, t_res, m_res) = tokio::join!(
                                        fetch_opt(routes_snapshot.primary.clone()),
                                        fetch_opt(routes_snapshot.image.clone()),
                                        fetch_opt(routes_snapshot.rerank.clone()),
                                        fetch_opt(routes_snapshot.embedding.clone()),
                                        fetch_opt(routes_snapshot.asr.clone()),
                                        fetch_opt(routes_snapshot.tts.clone()),
                                        fetch_opt(routes_snapshot.music.clone()),
                                    );
                                    let collected: Vec<serde_json::Value> =
                                        [p_res, i_res, r_res, e_res, a_res, t_res, m_res]
                                            .into_iter()
                                            .flatten()
                                            .collect();
                                    if collected.is_empty() {
                                        send_upstream_unavailable(&mut tls_stream).await;
                                        return;
                                    }
                                    let merged = merge_models_responses(&collected);
                                    let body = serde_json::to_vec(&merged).unwrap_or_else(|_| b"{}".to_vec());
                                    let head = format!(
                                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                        body.len()
                                    );
                                    let _ = tls_stream.write_all(head.as_bytes()).await;
                                    let _ = tls_stream.write_all(&body).await;
                                    let _ = tls_stream.shutdown().await;
                                    return;
                                }

                                let req_path = req_line.as_ref().map(|(_, p)| p.as_str()).unwrap_or("");
                                let preferred_role = classify_request_role(req_path);
                                let resolved = if preferred_role != ProxyRouteRole::Primary
                                    && routes_snapshot.get(preferred_role).is_none()
                                    && let Some(hook) = lifecycle_hook.as_ref()
                                {
                                    let wake_res = tokio::select! {
                                        res = hook.wake_role(preferred_role) => res,
                                        _ = conn_shutdown.changed() => return,
                                    };
                                    match wake_res {
                                        Ok(Some((host, port))) => Some((preferred_role, host, port)),
                                        Ok(None) => select_upstream_with_role(&routes_snapshot, req_path),
                                        Err(err_msg) => {
                                            send_upstream_unavailable_with_message(&mut tls_stream, &err_msg).await;
                                            return;
                                        }
                                    }
                                } else {
                                    select_upstream_with_role(&routes_snapshot, req_path)
                                };
                                let Some((resolved_role, target_host, target_port)) = resolved else {
                                    send_upstream_unavailable(&mut tls_stream).await;
                                    return;
                                };

                                let _activity_guard = lifecycle_hook
                                    .as_ref()
                                    .map(|hook| hook.track_request(resolved_role));

                                let tracked_kind = detect_tracked_inference_post(header_slice);

                                match TcpStream::connect((target_host.as_str(), target_port)).await {
                                    Ok(mut upstream) => {
                                        let _ = upstream.set_nodelay(true);
                                        let req_head = buf[..header_end].to_vec();
                                        let initial_body = buf[header_end..].to_vec();
                                        if let Some(kind) = tracked_kind {
                                            proxy_tracked_inference(
                                                &mut tls_stream,
                                                &mut upstream,
                                                req_head,
                                                initial_body,
                                                &mut conn_shutdown,
                                                observer,
                                                kind,
                                            )
                                            .await;
                                        } else {
                                            if let (Some(obs), Some((method, path))) =
                                                (observer.as_ref(), req_line)
                                            {
                                                obs(ProxyEvent::Other { method, path });
                                            }
                                            proxy_single_http_request(
                                                &mut tls_stream,
                                                &mut upstream,
                                                req_head,
                                                initial_body,
                                                &mut conn_shutdown,
                                            )
                                            .await;
                                        }
                                    }
                                    Err(_) => {
                                        send_upstream_unavailable(&mut tls_stream).await;
                                    }
                                }
                            });
                        }
                        Err(_) => {
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    }
                }
            }
        }
    });

    Ok(HttpsProxyHandle {
        local_addr,
        shutdown_tx,
        api_key_state: api_key_handle_ref,
        task: Some(task),
    })
}
