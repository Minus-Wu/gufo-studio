use super::*;
use super::http_codec::*;
use super::server::{AccessDenied, check_access, is_same_machine};
use super::tracker::*;
use crate::engine_role::EngineRole;
use rcgen::{CertificateParams, KeyPair};
use rustls_pki_types::CertificateDer;
use std::fs;
use std::io::BufReader;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

fn local_routes(upstreams: &[(EngineRole, u16)]) -> ProxyUpstreamRoutes {
    let mut routes = ProxyUpstreamRoutes::default();
    for &(role, port) in upstreams {
        routes.set(role, Some(("127.0.0.1".to_string(), port)));
    }
    routes
}

#[test]
fn test_host_helpers() {
    assert_eq!(effective_bind_host(""), "0.0.0.0");
    assert_eq!(effective_bind_host("  0.0.0.0 "), "0.0.0.0");
    assert_eq!(effective_bind_host("[::]"), "::");
    assert!(is_wildcard_host(""));
    assert!(is_wildcard_host("0.0.0.0"));
    assert!(is_wildcard_host("::"));
    assert!(is_wildcard_host("[::]"));
    assert!(!is_wildcard_host("127.0.0.1"));

    assert_eq!(connect_host("0.0.0.0"), "127.0.0.1");
    assert_eq!(connect_host(""), "127.0.0.1");
    assert_eq!(connect_host("::"), "::1");
    assert_eq!(connect_host("[::]"), "::1");
    assert_eq!(connect_host("192.168.1.10"), "192.168.1.10");

    assert_eq!(format_url_host("127.0.0.1"), "127.0.0.1");
    assert_eq!(format_url_host("::1"), "[::1]");
    assert_eq!(format_url_host("[::1]"), "[::1]");
}

#[test]
fn test_prepare_tls_rejects_partial_custom_paths() {
    let dir = std::env::temp_dir().join("gufo_test_partial_tls");
    let err = prepare_tls_server_config("cert.pem", "", &dir, &[], |s| PathBuf::from(s))
        .err()
        .expect("should reject cert without key");
    assert!(err.contains("同時指定"));
}

#[test]
fn test_auto_generate_and_reuse_self_signed_cert() {
    let dir = std::env::temp_dir().join(format!(
        "gufo_tls_test_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = fs::remove_dir_all(&dir);

    let first = prepare_tls_server_config("", "", &dir, &["192.168.10.20".to_string()], |s| PathBuf::from(s))
        .expect("should auto-generate cert");
    assert!(first.auto_generated);
    assert!(first.newly_created);
    assert!(first.cert_path.exists());
    assert!(first.key_path.exists());

    let second = prepare_tls_server_config("", "", &dir, &[], |s| PathBuf::from(s))
        .expect("should reuse existing cert");
    assert!(second.auto_generated);
    assert!(!second.newly_created);
    assert!(cert_contains_all_sans(&second.cert_path, &["192.168.10.20".to_string()]));

    // 若之後新增明確要求的 SAN (如更換服務 IP)，應自動重新簽發包含新 SAN 的憑證
    let third = prepare_tls_server_config(
        "",
        "",
        &dir,
        &["203.0.113.42".to_string()],
        |s| PathBuf::from(s),
    )
    .expect("should regenerate cert when new required SAN is added");
    assert!(third.auto_generated);
    assert!(third.newly_created);
    assert!(cert_contains_all_sans(&third.cert_path, &["203.0.113.42".to_string()]));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_parse_san_list() {
    assert_eq!(
        parse_san_list("192.168.122.122, gufo.local; [::1] 0.0.0.0"),
        vec![
            "192.168.122.122".to_string(),
            "::1".to_string(),
            "gufo.local".to_string()
        ]
    );
}

#[tokio::test]
async fn test_https_proxy_forwards_to_http_upstream() {
    let dir = std::env::temp_dir().join(format!(
        "gufo_proxy_test_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = fs::remove_dir_all(&dir);

    let prepared = prepare_tls_server_config("", "", &dir, &[], |s| PathBuf::from(s))
        .expect("generate cert");

    // 啟動模擬的上游 Gufo HTTP 伺服器
    let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = upstream.local_addr().unwrap().port();
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = upstream.accept().await {
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf).await;
            let body = r#"{"status":"ok"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let mut handle = start_https_proxy(
        "127.0.0.1",
        0,
        "127.0.0.1",
        upstream_port,
        prepared.server_config,
        None,
        None,
    )
    .await
    .expect("start https proxy");
    let https_port = handle.local_addr().port();

    let cert_pem = fs::read(&prepared.cert_path).unwrap();
    let root_cert = reqwest::Certificate::from_pem(&cert_pem).unwrap();
    let client = reqwest::Client::builder()
        .add_root_certificate(root_cert)
        .build()
        .unwrap();

    let resp = client
        .get(format!("https://127.0.0.1:{}/ready", https_port))
        .send()
        .await
        .expect("https request should succeed");
    assert_eq!(resp.status(), reqwest::StatusCode::OK);
    assert_eq!(resp.text().await.unwrap(), r#"{"status":"ok"}"#);

    handle.shutdown();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_https_proxy_enforces_api_key_when_configured() {
    let dir = std::env::temp_dir().join(format!(
        "gufo_proxy_auth_test_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = fs::remove_dir_all(&dir);

    let prepared = prepare_tls_server_config("", "", &dir, &[], |s| PathBuf::from(s))
        .expect("generate cert");

    let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = upstream.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = upstream.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let body = r#"{"status":"authorized"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let mut handle = start_https_proxy(
        "127.0.0.1",
        0,
        "127.0.0.1",
        upstream_port,
        prepared.server_config,
        Some("sk-test-123".to_string()),
        None,
    )
    .await
    .expect("start https proxy with auth");
    let https_port = handle.local_addr().port();

    let cert_pem = fs::read(&prepared.cert_path).unwrap();
    let root_cert = reqwest::Certificate::from_pem(&cert_pem).unwrap();
    let client = reqwest::Client::builder()
        .add_root_certificate(root_cert)
        .build()
        .unwrap();

    let url = format!("https://127.0.0.1:{}/v1/models", https_port);

    // 未帶金鑰 -> 401
    let unauth_resp = client.get(&url).send().await.expect("unauth request");
    assert_eq!(unauth_resp.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 帶錯誤金鑰 -> 401
    let wrong_resp = client
        .get(&url)
        .bearer_auth("sk-wrong")
        .send()
        .await
        .expect("wrong token request");
    assert_eq!(wrong_resp.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 帶正確金鑰 -> 200
    let ok_resp = client
        .get(&url)
        .bearer_auth("sk-test-123")
        .send()
        .await
        .expect("authorized request");
    assert_eq!(ok_resp.status(), reqwest::StatusCode::OK);
    assert_eq!(ok_resp.text().await.unwrap(), r#"{"status":"authorized"}"#);

    handle.shutdown();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_maybe_inject_include_usage() {
    // stream=true 且未帶 stream_options -> 自動注入
    let req = br#"{"model":"flash-next","stream":true,"messages":[{"role":"user","content":"hi"}]}"#;
    let injected = maybe_inject_include_usage(req).expect("should inject include_usage");
    let parsed: serde_json::Value = serde_json::from_slice(&injected).unwrap();
    assert_eq!(parsed["stream_options"]["include_usage"], serde_json::json!(true));

    // stream=true 且帶空 stream_options -> 補入 include_usage: true
    let req_empty_opts = br#"{"model":"flash-next","stream":true,"stream_options":{}}"#;
    let injected2 = maybe_inject_include_usage(req_empty_opts).expect("should inject into empty object");
    let parsed2: serde_json::Value = serde_json::from_slice(&injected2).unwrap();
    assert_eq!(parsed2["stream_options"]["include_usage"], serde_json::json!(true));

    // 明確指定 false -> 尊重客戶端設定不覆寫
    let req_false = br#"{"model":"flash-next","stream":true,"stream_options":{"include_usage":false}}"#;
    assert!(maybe_inject_include_usage(req_false).is_none());

    // 非串流 -> 不修改
    let req_non_stream = br#"{"model":"flash-next","stream":false}"#;
    assert!(maybe_inject_include_usage(req_non_stream).is_none());
}

#[test]
fn test_enrich_chat_completion_usage() {
    let mut resp = serde_json::json!({
        "id": "chatcmpl-1",
        "usage": {
            "prompt_tokens": 20000,
            "completion_tokens": 120,
            "total_tokens": 20120,
            "prompt_tokens_details": { "cached_tokens": 19200 },
            "completion_tokens_details": { "reasoning_tokens": 15 },
            "cached_tokens": 19200,
            "gufo": { "prefill_tokens": 800, "cache_hit": true }
        },
        "timings": { "prompt_n": 800, "cache_n": 19200 }
    });

    assert!(enrich_chat_completion_usage(&mut resp));
    assert_eq!(resp["usage"]["prompt_tokens_details"]["cached_tokens"], 19200);
    assert_eq!(resp["usage"]["prompt_tokens_details"]["cache_write_tokens"], 800);
    assert_eq!(resp["usage"]["completion_tokens_details"]["reasoning_tokens"], 15);
    assert_eq!(resp["usage"]["cache_write_tokens"], 800);
    assert_eq!(resp["usage"]["cache_creation_input_tokens"], 800);

    // 100% cache hit -> cache_write_tokens 為 0
    let mut hit_resp = serde_json::json!({
        "usage": {
            "prompt_tokens": 5000,
            "completion_tokens": 20,
            "prompt_tokens_details": { "cached_tokens": 5000 },
            "gufo": { "prefill_tokens": 0 }
        }
    });
    assert!(enrich_chat_completion_usage(&mut hit_resp));
    assert_eq!(hit_resp["usage"]["prompt_tokens_details"]["cache_write_tokens"], 0);
    assert_eq!(hit_resp["usage"]["cache_creation_input_tokens"], 0);
}

#[tokio::test]
async fn test_https_proxy_enriches_non_streaming_chat_completions() {
    let dir = std::env::temp_dir().join(format!(
        "gufo_proxy_chat_json_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = fs::remove_dir_all(&dir);

    let prepared = prepare_tls_server_config("", "", &dir, &[], |s| PathBuf::from(s))
        .expect("generate cert");

    let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = upstream.local_addr().unwrap().port();
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = upstream.accept().await {
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let body = r#"{"id":"chatcmpl-1","choices":[{"message":{"role":"assistant","content":"ok"}}],"usage":{"prompt_tokens":1000,"completion_tokens":10,"total_tokens":1010,"prompt_tokens_details":{"cached_tokens":200},"completion_tokens_details":{"reasoning_tokens":0},"cached_tokens":200,"gufo":{"prefill_tokens":800}},"timings":{"prompt_n":800,"cache_n":200}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let mut handle = start_https_proxy(
        "127.0.0.1",
        0,
        "127.0.0.1",
        upstream_port,
        prepared.server_config,
        Some("sk-chat-key".to_string()),
        None,
    )
    .await
    .expect("start proxy");
    let https_port = handle.local_addr().port();

    let cert_pem = fs::read(&prepared.cert_path).unwrap();
    let root_cert = reqwest::Certificate::from_pem(&cert_pem).unwrap();
    let client = reqwest::Client::builder()
        .add_root_certificate(root_cert)
        .build()
        .unwrap();

    let resp = client
        .post(format!("https://127.0.0.1:{}/v1/chat/completions", https_port))
        .bearer_auth("sk-chat-key")
        .json(&serde_json::json!({
            "model": "flash-next",
            "messages": [{"role": "user", "content": "hi"}],
            "stream": false
        }))
        .send()
        .await
        .expect("chat completion request");

    assert_eq!(resp.status(), reqwest::StatusCode::OK);
    let json: serde_json::Value = resp.json().await.expect("parse json");
    assert_eq!(json["usage"]["prompt_tokens_details"]["cached_tokens"], 200);
    assert_eq!(json["usage"]["prompt_tokens_details"]["cache_write_tokens"], 800);
    assert_eq!(json["usage"]["cache_write_tokens"], 800);
    assert_eq!(json["usage"]["cache_creation_input_tokens"], 800);
    assert_eq!(json["usage"]["completion_tokens_details"]["reasoning_tokens"], 0);

    handle.shutdown();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_https_proxy_injects_include_usage_and_enriches_sse_stream() {
    let dir = std::env::temp_dir().join(format!(
        "gufo_proxy_chat_sse_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = fs::remove_dir_all(&dir);

    let prepared = prepare_tls_server_config("", "", &dir, &[], |s| PathBuf::from(s))
        .expect("generate cert");

    let (seen_tx, seen_rx) = tokio::sync::oneshot::channel::<serde_json::Value>();
    let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = upstream.local_addr().unwrap().port();
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = upstream.accept().await {
            let (buf, head_end) = match read_http_head(&mut sock, Some(Duration::from_secs(5))).await {
                HeadReadResult::Complete { buf, header_end } => (buf, header_end),
                _ => return,
            };
            let cl = find_header_value(&buf[..head_end], "content-length")
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(0);
            let mut body = vec![0u8; cl];
            let mut reader = std::io::Cursor::new(&buf[head_end..]).chain(&mut sock);
            let _ = reader.read_exact(&mut body).await;
            if let Ok(req_json) = serde_json::from_slice::<serde_json::Value>(&body) {
                let _ = seen_tx.send(req_json);
            }

            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            let _ = sock.write_all(head.as_bytes()).await;

            let sse1 = "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hello\"}}]}\n\n";
            let sse2 = "data: {\"id\":\"c1\",\"choices\":[],\"usage\":{\"prompt_tokens\":1500,\"completion_tokens\":25,\"total_tokens\":1525,\"prompt_tokens_details\":{\"cached_tokens\":300},\"completion_tokens_details\":{\"reasoning_tokens\":5},\"cached_tokens\":300,\"gufo\":{\"prefill_tokens\":1200}},\"timings\":{\"prompt_n\":1200,\"cache_n\":300}}\n\n";
            let sse3 = "data: [DONE]\n\n";

            for ev in [sse1, sse2, sse3] {
                let _ = write_http_chunk(&mut sock, ev.as_bytes()).await;
            }
            let _ = sock.write_all(b"0\r\n\r\n").await;
        }
    });

    let events: Arc<std::sync::Mutex<Vec<ProxyEvent>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = events.clone();
    let observer: ProxyObserver = Arc::new(move |ev| sink.lock().unwrap().push(ev));
    let mut handle = start_https_proxy(
        "127.0.0.1",
        0,
        "127.0.0.1",
        upstream_port,
        prepared.server_config,
        None,
        Some(observer),
    )
    .await
    .expect("start proxy");
    let https_port = handle.local_addr().port();

    let cert_pem = fs::read(&prepared.cert_path).unwrap();
    let root_cert = reqwest::Certificate::from_pem(&cert_pem).unwrap();
    let client = reqwest::Client::builder()
        .add_root_certificate(root_cert)
        .build()
        .unwrap();

    // 客戶端未帶 stream_options
    let resp = client
        .post(format!("https://127.0.0.1:{}/v1/chat/completions", https_port))
        .json(&serde_json::json!({
            "model": "flash-next",
            "messages": [{"role": "user", "content": "hi"}],
            "stream": true
        }))
        .send()
        .await
        .expect("sse request");

    assert_eq!(resp.status(), reqwest::StatusCode::OK);
    let text = resp.text().await.expect("read sse stream");

    // 驗證上游確實收到自動注入的 stream_options.include_usage: true
    let upstream_req = seen_rx.await.expect("upstream received request");
    assert_eq!(upstream_req["stream_options"]["include_usage"], serde_json::json!(true));

    // 驗證客戶端收到的 SSE usage chunk 已補齊 cache_write_tokens 與 cache_creation_input_tokens
    let usage_chunk: serde_json::Value = text
        .lines()
        .filter_map(|l| l.strip_prefix("data: "))
        .filter(|p| *p != "[DONE]")
        .filter_map(|p| serde_json::from_str::<serde_json::Value>(p).ok())
        .find(|v| v.get("usage").is_some())
        .expect("should contain usage chunk");

    assert_eq!(usage_chunk["usage"]["prompt_tokens_details"]["cached_tokens"], 300);
    assert_eq!(usage_chunk["usage"]["prompt_tokens_details"]["cache_write_tokens"], 1200);
    assert_eq!(usage_chunk["usage"]["completion_tokens_details"]["reasoning_tokens"], 5);
    assert_eq!(usage_chunk["usage"]["cache_write_tokens"], 1200);
    assert_eq!(usage_chunk["usage"]["cache_creation_input_tokens"], 1200);

    // 觀察者必須收到 Received 與 Completed 事件，且帶有 usage 推算出的數據
    let mut completed = None;
    for _ in 0..50 {
        completed = events.lock().unwrap().iter().find_map(|e| match e {
            ProxyEvent::Completed(c) => Some(c.clone()),
            _ => None,
        });
        if completed.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let completed = completed.expect("observer should receive Completed event");
    assert_eq!(completed.method, "POST");
    assert_eq!(completed.path, "/v1/chat/completions");
    assert_eq!(completed.status, 200);
    assert_eq!(completed.outcome, "completed");
    assert_eq!(completed.prompt_tokens, 1500);
    assert_eq!(completed.cached_tokens, 300);
    assert_eq!(completed.prefill_tokens, 1200);
    assert_eq!(completed.generated_tokens, 25);
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, ProxyEvent::Received(r) if r.request_id == completed.request_id)));

    handle.shutdown();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_request_tracker_emits_aborted_when_dropped() {
    let events: Arc<std::sync::Mutex<Vec<ProxyEvent>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = events.clone();
    let observer: ProxyObserver = Arc::new(move |ev| sink.lock().unwrap().push(ev));
    {
        let _tracker = RequestTracker::new(
            Some(observer),
            b"POST /v1/chat/completions HTTP/1.1\r\n\r\n",
            128,
        );
    }
    let evs = events.lock().unwrap();
    assert!(matches!(evs.first(), Some(ProxyEvent::Received(r)) if r.body_bytes == 128));
    assert!(matches!(evs.last(), Some(ProxyEvent::Completed(c)) if c.outcome == "aborted" && c.status == 499));
}

#[test]
fn test_upstream_fallback_order() {
    // 上游埠號依序代表：1 主引擎、2 生圖、3 重排、4 嵌入、5 語音辨識、6 語音合成、7 音樂
    let cases: [(&str, [u16; 7]); 7] = [
        ("/v1/chat/completions", [1, 2, 3, 4, 5, 6, 7]),
        ("/v1/images/generations", [2, 1, 3, 4, 5, 6, 7]),
        ("/v1/rerank", [3, 1, 2, 4, 5, 6, 7]),
        ("/v1/embeddings", [4, 1, 2, 3, 5, 6, 7]),
        ("/v1/audio/transcriptions", [5, 1, 6, 2, 3, 4, 7]),
        ("/v1/audio/speech", [6, 1, 5, 2, 3, 4, 7]),
        ("/v1/audio/music", [7, 1, 2, 3, 4, 5, 6]),
    ];
    for (path, expected) in cases {
        let mut routes = ProxyUpstreamRoutes::default();
        for (role, port) in EngineRole::ALL.into_iter().zip(1..) {
            routes.set(role, Some(("127.0.0.1".to_string(), port)));
        }
        let mut order = Vec::new();
        while let Some((role, _, port)) = select_upstream_with_role(&routes, path) {
            order.push(port);
            routes.set(role, None);
        }
        assert_eq!(order, expected, "{path}");
    }
}

#[test]
fn test_select_upstream_and_merge_models() {
    let all_seven = local_routes(&[
        (EngineRole::Primary, 12223),
        (EngineRole::Image, 12225),
        (EngineRole::Rerank, 12226),
        (EngineRole::Embedding, 12224),
        (EngineRole::Asr, 12227),
        (EngineRole::Tts, 12228),
        (EngineRole::Music, 12229),
    ]);
    assert_eq!(
        select_upstream(&all_seven, "/v1/chat/completions"),
        Some(("127.0.0.1".to_string(), 12223))
    );
    assert_eq!(
        select_upstream(&all_seven, "/v1/images/generations"),
        Some(("127.0.0.1".to_string(), 12225))
    );
    assert_eq!(
        select_upstream(&all_seven, "/v1/images/edits"),
        Some(("127.0.0.1".to_string(), 12225))
    );
    assert_eq!(
        select_upstream(&all_seven, "/sdapi/v1/loras"),
        Some(("127.0.0.1".to_string(), 12225))
    );
    for rerank_path in [
        "/v1/rerank",
        "/v1/reranking",
        "/rerank",
        "/reranking",
        "/v2/rerank",
    ] {
        assert!(is_rerank_api_path(rerank_path));
        assert_eq!(
            select_upstream(&all_seven, rerank_path),
            Some(("127.0.0.1".to_string(), 12226))
        );
    }
    for emb_path in ["/v1/embeddings", "/embeddings"] {
        assert!(is_embedding_api_path(emb_path));
        assert_eq!(
            select_upstream(&all_seven, emb_path),
            Some(("127.0.0.1".to_string(), 12224))
        );
    }
    for asr_path in ["/v1/audio/transcriptions", "/v1/audio/translations", "/audio/transcriptions"] {
        assert!(is_asr_api_path(asr_path));
        assert!(!is_tts_api_path(asr_path));
        assert_eq!(
            select_upstream(&all_seven, asr_path),
            Some(("127.0.0.1".to_string(), 12227))
        );
    }
    for tts_path in ["/v1/audio/speech", "/v1/audio/speech/stream", "/v1/audio/voices", "/audio/speech"] {
        assert!(is_tts_api_path(tts_path));
        assert!(!is_asr_api_path(tts_path));
        assert_eq!(
            select_upstream(&all_seven, tts_path),
            Some(("127.0.0.1".to_string(), 12228))
        );
    }
    for music_path in [
        "/v1/audio/music",
        "/v1/audio/music/audio_0123/content",
        "/v1/audio/music/audio_0123/score",
        "/v1/audio/music?x=1",
        "/v1/audio/sound-effects",
        "/audio/music",
    ] {
        assert!(is_music_api_path(music_path));
        assert!(!is_tts_api_path(music_path));
        assert!(!is_asr_api_path(music_path));
        assert_eq!(
            select_upstream(&all_seven, music_path),
            Some(("127.0.0.1".to_string(), 12229))
        );
    }
    assert!(!is_rerank_api_path("/v1/chat/completions"));
    assert!(!is_embedding_api_path("/v1/chat/completions"));
    assert!(!is_asr_api_path("/v1/chat/completions"));
    assert!(!is_tts_api_path("/v1/chat/completions"));
    assert!(!is_music_api_path("/v1/chat/completions"));
    assert!(!is_music_api_path("/v1/audio/speech"));

    let image_only = local_routes(&[
        (EngineRole::Image, 12225),
    ]);
    assert_eq!(
        select_upstream(&image_only, "/ready"),
        Some(("127.0.0.1".to_string(), 12225))
    );

    let primary_only = local_routes(&[
        (EngineRole::Primary, 12223),
    ]);
    assert_eq!(
        select_upstream(&primary_only, "/v1/images/generations"),
        Some(("127.0.0.1".to_string(), 12223))
    );
    assert_eq!(
        select_upstream(&primary_only, "/v1/rerank"),
        Some(("127.0.0.1".to_string(), 12223))
    );
    assert_eq!(
        select_upstream(&primary_only, "/v1/embeddings"),
        Some(("127.0.0.1".to_string(), 12223))
    );
    assert_eq!(
        select_upstream(&primary_only, "/v1/audio/transcriptions"),
        Some(("127.0.0.1".to_string(), 12223))
    );
    assert_eq!(
        select_upstream(&primary_only, "/v1/audio/speech"),
        Some(("127.0.0.1".to_string(), 12223))
    );
    assert_eq!(
        select_upstream(&primary_only, "/v1/audio/music"),
        Some(("127.0.0.1".to_string(), 12223))
    );

    let merged = merge_models_responses(&[
        serde_json::json!({
            "object": "list",
            "data": [
                {"id": "qwen4-35b-a3b", "object": "model"},
                {"id": "shared", "object": "model"}
            ]
        }),
        serde_json::json!({
            "object": "list",
            "data": [
                {"id": "shared", "object": "model"},
                {"id": "Qwen-Image-2.1-Turbo", "object": "model"}
            ]
        }),
    ]);
    let ids: Vec<&str> = merged["data"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["id"].as_str())
        .collect();
    assert_eq!(ids, vec!["qwen4-35b-a3b", "shared", "Qwen-Image-2.1-Turbo"]);
}

#[tokio::test]
async fn test_https_proxy_routed_dual_upstreams_and_merged_models() {
    let dir = std::env::temp_dir().join(format!(
        "gufo_proxy_dual_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = fs::remove_dir_all(&dir);
    let prepared = prepare_tls_server_config("", "", &dir, &[], |s| PathBuf::from(s))
        .expect("generate cert");

    // 啟動模擬 LLM 上游
    let llm_upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let llm_port = llm_upstream.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = llm_upstream.accept().await {
            tokio::spawn(async move {
                let (buf, _) = match read_http_head(&mut sock, Some(Duration::from_secs(5))).await {
                    HeadReadResult::Complete { buf, header_end } => (buf, header_end),
                    _ => return,
                };
                let (_, path) = parse_request_line(&buf).unwrap_or_default();
                let body = if path == "/v1/models" {
                    r#"{"object":"list","data":[{"id":"qwen4-35b-a3b","object":"model"}]}"#
                } else {
                    r#"{"id":"llm-ok","choices":[{"message":{"role":"assistant","content":"from-llm"}}]}"#
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    // 啟動模擬 Image 上游
    let img_upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let img_port = img_upstream.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = img_upstream.accept().await {
            tokio::spawn(async move {
                let (buf, _) = match read_http_head(&mut sock, Some(Duration::from_secs(5))).await {
                    HeadReadResult::Complete { buf, header_end } => (buf, header_end),
                    _ => return,
                };
                let (_, path) = parse_request_line(&buf).unwrap_or_default();
                let body = if path == "/v1/models" {
                    r#"{"object":"list","data":[{"id":"Qwen-Image-2.1-Turbo","object":"model"}]}"#
                } else if path == "/sdapi/v1/loras" {
                    r#"[{"name":"voxel"}]"#
                } else {
                    r#"{"data":[{"b64_json":"from-image"}]}"#
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let routes = Arc::new(std::sync::RwLock::new(local_routes(&[
        (EngineRole::Primary, llm_port),
        (EngineRole::Image, img_port),
    ])));
    let mut handle = start_https_proxy_routed(
        "127.0.0.1",
        0,
        routes,
        prepared.server_config,
        Some("sk-dual-key".to_string()),
        None,
    )
    .await
    .expect("start dual proxy");
    let https_port = handle.local_addr().port();

    let cert_pem = fs::read(&prepared.cert_path).unwrap();
    let root_cert = reqwest::Certificate::from_pem(&cert_pem).unwrap();
    let client = reqwest::Client::builder()
        .add_root_certificate(root_cert)
        .build()
        .unwrap();

    // /v1/models 合併兩端
    let models_json: serde_json::Value = client
        .get(format!("https://127.0.0.1:{}/v1/models", https_port))
        .bearer_auth("sk-dual-key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ids: Vec<&str> = models_json["data"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["id"].as_str())
        .collect();
    assert_eq!(ids, vec!["qwen4-35b-a3b", "Qwen-Image-2.1-Turbo"]);

    // /v1/chat/completions 路由至 LLM
    let chat_json: serde_json::Value = client
        .post(format!("https://127.0.0.1:{}/v1/chat/completions", https_port))
        .bearer_auth("sk-dual-key")
        .json(&serde_json::json!({"model": "qwen4-35b-a3b", "messages": []}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(chat_json["id"], "llm-ok");

    // /v1/images/generations 路由至 Image
    let img_json: serde_json::Value = client
        .post(format!("https://127.0.0.1:{}/v1/images/generations", https_port))
        .bearer_auth("sk-dual-key")
        .json(&serde_json::json!({"model": "Qwen-Image-2.1-Turbo", "prompt": "cat"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(img_json["data"][0]["b64_json"], "from-image");

    // /sdapi/v1/loras 路由至 Image
    let loras_json: serde_json::Value = client
        .get(format!("https://127.0.0.1:{}/sdapi/v1/loras", https_port))
        .bearer_auth("sk-dual-key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(loras_json[0]["name"], "voxel");

    handle.shutdown();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_https_proxy_routed_triple_upstreams_and_merged_models() {
    let dir = std::env::temp_dir().join(format!(
        "gufo_proxy_triple_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = fs::remove_dir_all(&dir);
    let prepared = prepare_tls_server_config("", "", &dir, &[], |s| PathBuf::from(s))
        .expect("generate cert");

    async fn spawn_mock_upstream(
        models_id: &'static str,
        default_body: &'static str,
    ) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let (buf, _) = match read_http_head(&mut sock, Some(Duration::from_secs(5))).await {
                        HeadReadResult::Complete { buf, header_end } => (buf, header_end),
                        _ => return,
                    };
                    let (_, path) = parse_request_line(&buf).unwrap_or_default();
                    let body = if path == "/v1/models" {
                        format!(r#"{{"object":"list","data":[{{"id":"{}","object":"model"}}]}}"#, models_id)
                    } else {
                        default_body.to_string()
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });
        port
    }

    let llm_port = spawn_mock_upstream(
        "qwen4-35b-a3b",
        r#"{"id":"llm-ok","choices":[{"message":{"role":"assistant","content":"from-llm"}}]}"#,
    )
    .await;
    let img_port = spawn_mock_upstream(
        "Qwen-Image-2.1-Turbo",
        r#"{"data":[{"b64_json":"from-image"}]}"#,
    )
    .await;
    let rerank_port = spawn_mock_upstream(
        "Qwen3-Reranker-0.6B",
        r#"{"id":"rerank-ok","results":[{"index":0,"relevance_score":0.95}]}"#,
    )
    .await;
    let emb_port = spawn_mock_upstream(
        "EmbeddingGemma-2",
        r#"{"object":"list","data":[{"object":"embedding","index":0,"embedding":[0.1,0.2,0.3]}]}"#,
    )
    .await;

    let routes = Arc::new(std::sync::RwLock::new(local_routes(&[
        (EngineRole::Primary, llm_port),
        (EngineRole::Image, img_port),
        (EngineRole::Rerank, rerank_port),
        (EngineRole::Embedding, emb_port),
    ])));
    let mut handle = start_https_proxy_routed(
        "127.0.0.1",
        0,
        routes,
        prepared.server_config,
        Some("sk-triple-key".to_string()),
        None,
    )
    .await
    .expect("start triple proxy");
    let https_port = handle.local_addr().port();

    let cert_pem = fs::read(&prepared.cert_path).unwrap();
    let root_cert = reqwest::Certificate::from_pem(&cert_pem).unwrap();
    let client = reqwest::Client::builder()
        .add_root_certificate(root_cert)
        .build()
        .unwrap();

    let models_json: serde_json::Value = client
        .get(format!("https://127.0.0.1:{}/v1/models", https_port))
        .bearer_auth("sk-triple-key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ids: Vec<&str> = models_json["data"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["id"].as_str())
        .collect();
    assert_eq!(
        ids,
        vec![
            "qwen4-35b-a3b",
            "Qwen-Image-2.1-Turbo",
            "Qwen3-Reranker-0.6B",
            "EmbeddingGemma-2"
        ]
    );

    let chat_json: serde_json::Value = client
        .post(format!("https://127.0.0.1:{}/v1/chat/completions", https_port))
        .bearer_auth("sk-triple-key")
        .json(&serde_json::json!({"model": "qwen4-35b-a3b", "messages": []}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(chat_json["id"], "llm-ok");

    let img_json: serde_json::Value = client
        .post(format!("https://127.0.0.1:{}/v1/images/generations", https_port))
        .bearer_auth("sk-triple-key")
        .json(&serde_json::json!({"model": "Qwen-Image-2.1-Turbo", "prompt": "cat"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(img_json["data"][0]["b64_json"], "from-image");

    for ep in ["/v1/rerank", "/rerank"] {
        let rerank_json: serde_json::Value = client
            .post(format!("https://127.0.0.1:{}{}", https_port, ep))
            .bearer_auth("sk-triple-key")
            .json(&serde_json::json!({"model": "Qwen3-Reranker-0.6B", "query": "q", "documents": ["a"]}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(rerank_json["id"], "rerank-ok");
        assert_eq!(rerank_json["results"][0]["relevance_score"], 0.95);
    }

    for ep in ["/v1/embeddings", "/embeddings"] {
        let emb_json: serde_json::Value = client
            .post(format!("https://127.0.0.1:{}{}", https_port, ep))
            .bearer_auth("sk-triple-key")
            .json(&serde_json::json!({"model": "EmbeddingGemma-2", "input": ["hello"]}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(emb_json["object"], "list");
        assert_eq!(emb_json["data"][0]["embedding"], serde_json::json!([0.1, 0.2, 0.3]));
    }

    handle.shutdown();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_constant_time_eq() {
    assert!(constant_time_eq(b"sk-gufo-1234", b"sk-gufo-1234"));
    assert!(!constant_time_eq(b"sk-gufo-1234", b"sk-gufo-1235"));
    assert!(!constant_time_eq(b"sk-gufo-123", b"sk-gufo-1234"));
    assert!(!constant_time_eq(b"", b"a"));
    assert!(constant_time_eq(b"", b""));
}

#[tokio::test]
async fn test_read_next_http_chunk_rejects_oversized_chunk_and_bad_crlf() {
    let oversized = b"1000001\r\nabcd\r\n";
    let mut cursor = std::io::Cursor::new(&oversized[..]);
    let err = read_next_http_chunk(&mut cursor).await.unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);

    let bad_crlf = b"4\r\nabcdXX";
    let mut cursor2 = std::io::Cursor::new(&bad_crlf[..]);
    let err2 = read_next_http_chunk(&mut cursor2).await.unwrap_err();
    assert_eq!(err2.kind(), std::io::ErrorKind::InvalidData);
}

#[test]
fn test_expired_self_signed_cert_is_regenerated() {
    let dir = std::env::temp_dir().join(format!(
        "gufo_tls_expired_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (cert_path, key_path) = default_cert_paths(&dir);

    let mut params = CertificateParams::new(vec!["localhost".to_string(), "127.0.0.1".to_string()]).unwrap();
    params.not_before = rcgen::date_time_ymd(2020, 1, 1);
    params.not_after = rcgen::date_time_ymd(2020, 2, 1);
    let key = KeyPair::generate().unwrap();
    let cert = params.self_signed(&key).unwrap();
    fs::write(&cert_path, cert.pem()).unwrap();
    fs::write(&key_path, key.serialize_pem()).unwrap();

    assert!(!cert_is_valid_with_margin(&cert_path, 7 * 86400));

    let regenerated = prepare_tls_server_config("", "", &dir, &[], |s| PathBuf::from(s))
        .expect("should regenerate expired cert");
    assert!(regenerated.auto_generated);
    assert!(regenerated.newly_created);
    assert!(cert_is_valid_with_margin(&regenerated.cert_path, 7 * 86400));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_lan_requires_api_key() {
    let ip = |s: &str| s.parse::<std::net::IpAddr>().unwrap();
    for (peer, local, same) in [
        ("127.0.0.1", "127.0.0.1", true),
        ("::1", "::1", true),
        ("::ffff:127.0.0.1", "::ffff:127.0.0.1", true),
        // 在本機以自己的區網位址連入
        ("192.168.1.20", "192.168.1.20", true),
        ("::ffff:192.168.1.20", "192.168.1.20", true),
        ("192.168.1.30", "192.168.1.20", false),
        ("::ffff:192.168.1.30", "::ffff:192.168.1.20", false),
        ("fe80::2", "fe80::1", false),
    ] {
        assert_eq!(is_same_machine(ip(peer), ip(local)), same, "{peer} -> {local}");
    }

    let anonymous = b"GET /v1/models HTTP/1.1\r\nHost: x\r\n\r\n";
    let preflight = b"OPTIONS /v1/models HTTP/1.1\r\nHost: x\r\n\r\n";
    let bearer = b"GET /v1/models HTTP/1.1\r\nAuthorization: Bearer sk-lan\r\n\r\n";
    // 沒有設定金鑰：只有本機可以連線，附上任何金鑰也一樣
    assert_eq!(check_access(anonymous, None, true), Ok(()));
    for request in [&anonymous[..], preflight, bearer] {
        assert_eq!(check_access(request, None, false), Err(AccessDenied::LanWithoutKey));
    }
    // 設定金鑰後，本機與區域網路都要驗證
    for same_machine in [true, false] {
        assert_eq!(check_access(bearer, Some("sk-lan"), same_machine), Ok(()));
        assert_eq!(
            check_access(anonymous, Some("sk-lan"), same_machine),
            Err(AccessDenied::InvalidKey)
        );
    }
}

#[tokio::test]
async fn test_https_proxy_hot_reload_api_key() {
    let dir = std::env::temp_dir().join(format!(
        "gufo_proxy_hot_key_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = fs::remove_dir_all(&dir);
    let prepared = prepare_tls_server_config("", "", &dir, &[], |s| PathBuf::from(s))
        .expect("generate cert");

    let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = upstream.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = upstream.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let resp = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let mut handle = start_https_proxy(
        "127.0.0.1",
        0,
        "127.0.0.1",
        upstream_port,
        prepared.server_config,
        Some("sk-initial".to_string()),
        None,
    )
    .await
    .expect("start proxy");
    let https_port = handle.local_addr().port();

    let cert_pem = fs::read(&prepared.cert_path).unwrap();
    let root_cert = reqwest::Certificate::from_pem(&cert_pem).unwrap();
    let client = reqwest::Client::builder()
        .add_root_certificate(root_cert)
        .build()
        .unwrap();
    let url = format!("https://127.0.0.1:{}/ready", https_port);

    assert_eq!(client.get(&url).bearer_auth("sk-initial").send().await.unwrap().status(), 200);
    assert_eq!(client.get(&url).bearer_auth("sk-rotated").send().await.unwrap().status(), 401);

    handle.set_api_key(Some("sk-rotated".to_string()));
    assert_eq!(client.get(&url).bearer_auth("sk-initial").send().await.unwrap().status(), 401);
    assert_eq!(client.get(&url).bearer_auth("sk-rotated").send().await.unwrap().status(), 200);

    handle.set_api_key(None);
    assert_eq!(client.get(&url).send().await.unwrap().status(), 200);

    handle.shutdown();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_https_proxy_keep_alive_and_pipelined_second_request_enforces_auth() {
    let dir = std::env::temp_dir().join(format!(
        "gufo_proxy_pipeline_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = fs::remove_dir_all(&dir);
    let prepared = prepare_tls_server_config("", "", &dir, &[], |s| PathBuf::from(s))
        .expect("generate cert");

    let seen_paths: Arc<std::sync::Mutex<Vec<String>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen_clone = seen_paths.clone();
    let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = upstream.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = upstream.accept().await {
            let seen = seen_clone.clone();
            tokio::spawn(async move {
                let (buf, _) = match read_http_head(&mut sock, Some(Duration::from_secs(2))).await {
                    HeadReadResult::Complete { buf, header_end } => (buf, header_end),
                    _ => return,
                };
                if let Some((_, path)) = parse_request_line(&buf) {
                    seen.lock().unwrap().push(path);
                }
                let resp = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let mut handle = start_https_proxy(
        "127.0.0.1",
        0,
        "127.0.0.1",
        upstream_port,
        prepared.server_config,
        Some("sk-secret".to_string()),
        None,
    )
    .await
    .expect("start proxy");
    let https_port = handle.local_addr().port();

    let mut cert_reader = BufReader::new(fs::read(&prepared.cert_path).unwrap().leak() as &[u8]);
    let certs: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut cert_reader)
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let mut root_store = rustls::RootCertStore::empty();
    for c in certs {
        root_store.add(c).unwrap();
    }
    let client_cfg = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_root_certificates(root_store)
    .with_no_client_auth();
    let connector = tokio_rustls::TlsConnector::from(Arc::new(client_cfg));
    let tcp = TcpStream::connect(("127.0.0.1", https_port)).await.unwrap();
    let server_name = rustls_pki_types::ServerName::try_from("localhost").unwrap();
    let mut tls = connector.connect(server_name, tcp).await.unwrap();

    // 在同一條 TLS 連線上連續塞入：1) 合法請求 + 2) 未授權的 pipelined 第二筆請求
    let pipelined = concat!(
        "GET /ping HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer sk-secret\r\nConnection: keep-alive\r\n\r\n",
        "GET /secret-bypass HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n"
    );
    tls.write_all(pipelined.as_bytes()).await.unwrap();
    tls.flush().await.unwrap();

    let mut raw_resp = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(3), tls.read_to_end(&mut raw_resp)).await;
    let resp_str = String::from_utf8_lossy(&raw_resp);
    assert!(resp_str.contains("200 OK"), "first request should succeed: {}", resp_str);
    assert!(
        resp_str.to_ascii_lowercase().contains("connection: close"),
        "response must force Connection: close: {}",
        resp_str
    );
    assert_eq!(seen_paths.lock().unwrap().as_slice(), &["/ping"]);

    handle.shutdown();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_x_api_key_and_bearer_auth() {
    let bearer = b"POST /v1/messages HTTP/1.1\r\nAuthorization: Bearer sk-claude\r\n\r\n";
    let xkey = b"POST /v1/messages HTTP/1.1\r\nx-api-key: sk-claude\r\n\r\n";
    let bad = b"POST /v1/messages HTTP/1.1\r\nx-api-key: sk-wrong\r\n\r\n";
    assert!(is_authorized_request(bearer, "sk-claude"));
    assert!(is_authorized_request(xkey, "sk-claude"));
    assert!(!is_authorized_request(bad, "sk-claude"));
    assert!(is_authorized_bearer(xkey, "sk-claude"));
    assert_eq!(
        detect_tracked_inference_post(xkey).map(|_| "messages"),
        Some("messages")
    );
    assert!(detect_tracked_inference_post(
        b"POST /v1/responses HTTP/1.1\r\n\r\n"
    ) == Some(TrackedApiKind::OpenAiResponses));
}

#[test]
fn test_request_tracker_anthropic_messages_and_openai_responses() {
    // Anthropic /v1/messages SSE
    let events_a: Arc<std::sync::Mutex<Vec<ProxyEvent>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink_a = events_a.clone();
    let mut tracker_a = RequestTracker::new(
        Some(Arc::new(move |ev| sink_a.lock().unwrap().push(ev))),
        b"POST /v1/messages HTTP/1.1\r\n\r\n",
        512,
    );
    tracker_a.observe_sse_line(
        br#"data: {"type":"message_start","message":{"usage":{"input_tokens":120,"cache_read_input_tokens":800,"cache_creation_input_tokens":80}}}"#,
    );
    tracker_a.observe_sse_line(
        br#"data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}"#,
    );
    tracker_a.observe_sse_line(
        br#"data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}"#,
    );
    tracker_a.finish("completed");
    let done_a = events_a
        .lock()
        .unwrap()
        .iter()
        .find_map(|e| match e {
            ProxyEvent::Completed(c) => Some(c.clone()),
            _ => None,
        })
        .expect("anthropic completed event");
    assert_eq!(done_a.path, "/v1/messages");
    assert_eq!(done_a.prompt_tokens, 1000);
    assert_eq!(done_a.cached_tokens, 800);
    assert_eq!(done_a.prefill_tokens, 200);
    assert_eq!(done_a.generated_tokens, 42);
    assert_eq!(done_a.finish, "end_turn");

    // OpenAI /v1/responses SSE
    let events_r: Arc<std::sync::Mutex<Vec<ProxyEvent>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink_r = events_r.clone();
    let mut tracker_r = RequestTracker::new(
        Some(Arc::new(move |ev| sink_r.lock().unwrap().push(ev))),
        b"POST /v1/responses HTTP/1.1\r\n\r\n",
        256,
    );
    tracker_r.observe_sse_line(
        br#"data: {"type":"response.output_text.delta","delta":"Hello"}"#,
    );
    tracker_r.observe_sse_line(
        br#"data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":500,"output_tokens":33,"input_tokens_details":{"cached_tokens":300}}}}"#,
    );
    tracker_r.finish("completed");
    let done_r = events_r
        .lock()
        .unwrap()
        .iter()
        .find_map(|e| match e {
            ProxyEvent::Completed(c) => Some(c.clone()),
            _ => None,
        })
        .expect("responses completed event");
    assert_eq!(done_r.path, "/v1/responses");
    assert_eq!(done_r.prompt_tokens, 500);
    assert_eq!(done_r.cached_tokens, 300);
    assert_eq!(done_r.prefill_tokens, 200);
    assert_eq!(done_r.generated_tokens, 33);
    assert_eq!(done_r.finish, "completed");
}

#[tokio::test]
async fn test_https_proxy_messages_with_x_api_key_emits_metrics() {
    let _ = fs::remove_file("dummy");
    let dir = std::env::temp_dir().join(format!("gufo_proxy_anthropic_{}", std::process::id()));
    let _ = fs::create_dir_all(&dir);
    let prepared = prepare_tls_server_config("", "", &dir, &[], |p| PathBuf::from(p)).unwrap();

    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = upstream_listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = upstream_listener.accept().await {
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let json = r#"{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"text","text":"OK"}],"stop_reason":"end_turn","usage":{"input_tokens":50,"cache_read_input_tokens":150,"output_tokens":18}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                json.len(),
                json
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let events: Arc<std::sync::Mutex<Vec<ProxyEvent>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = events.clone();
    let mut handle = start_https_proxy(
        "127.0.0.1",
        0,
        "127.0.0.1",
        upstream_port,
        prepared.server_config,
        Some("sk-agent-key".to_string()),
        Some(Arc::new(move |ev| sink.lock().unwrap().push(ev))),
    )
    .await
    .expect("start proxy");

    let root_cert = reqwest::Certificate::from_pem(&fs::read(&prepared.cert_path).unwrap()).unwrap();
    let client = reqwest::Client::builder()
        .add_root_certificate(root_cert)
        .build()
        .unwrap();
    let url = format!("https://127.0.0.1:{}/v1/messages", handle.local_addr().port());
    let res = client
        .post(&url)
        .header("x-api-key", "sk-agent-key")
        .header("anthropic-version", "2023-06-01")
        .json(&serde_json::json!({"model": "flash-next", "max_tokens": 64, "messages": [{"role": "user", "content": "hi"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);

    tokio::time::sleep(Duration::from_millis(50)).await;
    let completed = events
        .lock()
        .unwrap()
        .iter()
        .find_map(|e| match e {
            ProxyEvent::Completed(c) => Some(c.clone()),
            _ => None,
        })
        .expect("should emit Completed for /v1/messages");
    assert_eq!(completed.prompt_tokens, 200);
    assert_eq!(completed.cached_tokens, 150);
    assert_eq!(completed.generated_tokens, 18);

    handle.shutdown();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_classify_request_role_and_select_upstream_with_role() {
    assert_eq!(classify_request_role("/v1/chat/completions"), EngineRole::Primary);
    assert_eq!(classify_request_role("/v1/models"), EngineRole::Primary);
    assert_eq!(classify_request_role("/v1/images/generations"), EngineRole::Image);
    assert_eq!(classify_request_role("/sdapi/v1/loras"), EngineRole::Image);
    assert_eq!(classify_request_role("/v1/rerank"), EngineRole::Rerank);
    assert_eq!(classify_request_role("/v2/rerank"), EngineRole::Rerank);
    assert_eq!(classify_request_role("/v1/embeddings"), EngineRole::Embedding);
    assert_eq!(classify_request_role("/v1/audio/transcriptions"), EngineRole::Asr);
    assert_eq!(classify_request_role("/v1/audio/speech"), EngineRole::Tts);
    assert_eq!(classify_request_role("/v1/audio/music"), EngineRole::Music);
    assert_eq!(classify_request_role("/v1/audio/music/audio_x/content"), EngineRole::Music);
    assert_eq!(classify_request_role("/v1/audio/music?x=1"), EngineRole::Music);
    assert_eq!(classify_request_role("/v1/audio/sound-effects"), EngineRole::Music);

    let routes = local_routes(&[
        (EngineRole::Primary, 12223),
        (EngineRole::Embedding, 12224),
    ]);
    assert_eq!(routes.get(EngineRole::Embedding), Some(("127.0.0.1".to_string(), 12224)));
    assert_eq!(routes.get(EngineRole::Image), None);
    assert_eq!(
        select_upstream_with_role(&routes, "/v1/embeddings"),
        Some((EngineRole::Embedding, "127.0.0.1".to_string(), 12224))
    );
    assert_eq!(
        select_upstream_with_role(&routes, "/v1/images/generations"),
        Some((EngineRole::Primary, "127.0.0.1".to_string(), 12223))
    );
}

#[tokio::test]
async fn test_https_proxy_on_demand_wake_and_in_flight_tracking() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct TrackGuard {
        in_flight: Arc<AtomicUsize>,
    }

    impl Drop for TrackGuard {
        fn drop(&mut self) {
            self.in_flight.fetch_sub(1, Ordering::AcqRel);
        }
    }

    struct CoalescingWakeHook {
        routes: Arc<std::sync::RwLock<ProxyUpstreamRoutes>>,
        target_port: u16,
        wake_calls: Arc<AtomicUsize>,
        wake_lock: Arc<tokio::sync::Mutex<()>>,
        in_flight: Arc<AtomicUsize>,
        max_in_flight: Arc<AtomicUsize>,
    }

    impl ProxyLifecycleHook for CoalescingWakeHook {
        fn wake_role(&self, role: EngineRole) -> ProxyWakeFuture {
            let routes = self.routes.clone();
            let port = self.target_port;
            let wake_calls = self.wake_calls.clone();
            let wake_lock = self.wake_lock.clone();
            Box::pin(async move {
                let _g = wake_lock.lock().await;
                if let Ok(r) = routes.read()
                    && let Some(addr) = r.get(role)
                {
                    return Ok(Some(addr));
                }
                wake_calls.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(80)).await;
                if let Ok(mut r) = routes.write() {
                    r.set(role, Some(("127.0.0.1".to_string(), port)));
                }
                Ok(Some(("127.0.0.1".to_string(), port)))
            })
        }

        fn track_request(&self, _role: EngineRole) -> Box<dyn Send + Sync> {
            let cur = self.in_flight.fetch_add(1, Ordering::AcqRel) + 1;
            self.max_in_flight.fetch_max(cur, Ordering::Relaxed);
            Box::new(TrackGuard {
                in_flight: self.in_flight.clone(),
            })
        }
    }

    let dir = std::env::temp_dir().join(format!(
        "gufo_proxy_wake_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = fs::remove_dir_all(&dir);
    let prepared = prepare_tls_server_config("", "", &dir, &[], |s| PathBuf::from(s))
        .expect("generate cert");

    let emb_upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let emb_port = emb_upstream.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = emb_upstream.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                tokio::time::sleep(Duration::from_millis(40)).await;
                let body = r#"{"data":[{"embedding":[0.1,0.2]}]}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let routes = Arc::new(std::sync::RwLock::new(ProxyUpstreamRoutes::default()));
    let wake_calls = Arc::new(AtomicUsize::new(0));
    let in_flight = Arc::new(AtomicUsize::new(0));
    let max_in_flight = Arc::new(AtomicUsize::new(0));
    let hook: Arc<dyn ProxyLifecycleHook> = Arc::new(CoalescingWakeHook {
        routes: routes.clone(),
        target_port: emb_port,
        wake_calls: wake_calls.clone(),
        wake_lock: Arc::new(tokio::sync::Mutex::new(())),
        in_flight: in_flight.clone(),
        max_in_flight: max_in_flight.clone(),
    });
    let api_key_state = Arc::new(std::sync::RwLock::new(None));
    let mut handle = start_https_proxy_routed_dynamic_with_hook(
        "127.0.0.1",
        0,
        routes,
        prepared.server_config,
        api_key_state,
        None,
        Some(hook),
    )
    .await
    .expect("start proxy with wake hook");

    let root_cert = reqwest::Certificate::from_pem(&fs::read(&prepared.cert_path).unwrap()).unwrap();
    let client = reqwest::Client::builder()
        .add_root_certificate(root_cert)
        .build()
        .unwrap();
    let url = format!("https://127.0.0.1:{}/v1/embeddings", handle.local_addr().port());
    let (r1, r2) = tokio::join!(
        client.post(&url).json(&serde_json::json!({"input": "a"})).send(),
        client.post(&url).json(&serde_json::json!({"input": "b"})).send(),
    );
    assert_eq!(r1.unwrap().status(), 200);
    assert_eq!(r2.unwrap().status(), 200);
    assert_eq!(wake_calls.load(Ordering::SeqCst), 1);
    assert!(max_in_flight.load(Ordering::Relaxed) >= 1);

    for _ in 0..20 {
        if in_flight.load(Ordering::Acquire) == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert_eq!(in_flight.load(Ordering::Acquire), 0);

    handle.shutdown();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_https_proxy_wake_hook_none_fallback_and_error_503() {
    struct FallbackOrErrorHook {
        mode_error: bool,
    }

    impl ProxyLifecycleHook for FallbackOrErrorHook {
        fn wake_role(&self, _role: EngineRole) -> ProxyWakeFuture {
            let mode_error = self.mode_error;
            Box::pin(async move {
                if mode_error {
                    Err("wake failed \"quote\"".to_string())
                } else {
                    Ok(None)
                }
            })
        }

        fn track_request(&self, _role: EngineRole) -> Box<dyn Send + Sync> {
            Box::new(())
        }
    }

    let dir = std::env::temp_dir().join(format!(
        "gufo_proxy_wake_err_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = fs::remove_dir_all(&dir);
    let prepared = prepare_tls_server_config("", "", &dir, &[], |s| PathBuf::from(s))
        .expect("generate cert");

    let primary_upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let primary_port = primary_upstream.local_addr().unwrap().port();
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = primary_upstream.accept().await {
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            let body = r#"{"source":"primary-fallback"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let root_cert = reqwest::Certificate::from_pem(&fs::read(&prepared.cert_path).unwrap()).unwrap();
    let client = reqwest::Client::builder()
        .add_root_certificate(root_cert)
        .build()
        .unwrap();

    // Case 1: Ok(None) falls back to primary route
    let routes_fallback = Arc::new(std::sync::RwLock::new(local_routes(&[
        (EngineRole::Primary, primary_port),
    ])));
    let mut handle1 = start_https_proxy_routed_dynamic_with_hook(
        "127.0.0.1",
        0,
        routes_fallback,
        prepared.server_config.clone(),
        Arc::new(std::sync::RwLock::new(None)),
        None,
        Some(Arc::new(FallbackOrErrorHook { mode_error: false })),
    )
    .await
    .expect("start fallback proxy");
    let res1 = client
        .post(format!("https://127.0.0.1:{}/v1/rerank", handle1.local_addr().port()))
        .json(&serde_json::json!({"query": "q", "documents": ["d"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(res1.status(), 200);
    let body1: serde_json::Value = res1.json().await.unwrap();
    assert_eq!(body1["source"], "primary-fallback");
    handle1.shutdown();

    // Case 2: Err returns 503 with properly JSON-escaped message
    let mut handle2 = start_https_proxy_routed_dynamic_with_hook(
        "127.0.0.1",
        0,
        Arc::new(std::sync::RwLock::new(ProxyUpstreamRoutes::default())),
        prepared.server_config,
        Arc::new(std::sync::RwLock::new(None)),
        None,
        Some(Arc::new(FallbackOrErrorHook { mode_error: true })),
    )
    .await
    .expect("start error proxy");
    let res2 = client
        .post(format!("https://127.0.0.1:{}/v1/rerank", handle2.local_addr().port()))
        .json(&serde_json::json!({"query": "q", "documents": ["d"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(res2.status(), 503);
    let body2: serde_json::Value = res2.json().await.unwrap();
    assert_eq!(body2["error"]["message"], "wake failed \"quote\"");
    handle2.shutdown();

    let _ = fs::remove_dir_all(&dir);
}
