mod http_codec;
mod router;
mod server;
mod tls_cert;
mod tracker;

pub use http_codec::{
    constant_time_eq, enrich_chat_completion_usage, maybe_inject_include_usage,
};
pub use router::{
    ProxyRouteRole, ProxyUpstreamRoutes, classify_request_role, is_asr_api_path,
    is_embedding_api_path, is_image_api_path, is_music_api_path, is_rerank_api_path,
    is_tts_api_path, merge_models_responses, select_upstream, select_upstream_with_role,
};
pub use server::{
    HttpsProxyHandle, ProxyLifecycleHook, ProxyWakeFuture, start_https_proxy,
    start_https_proxy_routed, start_https_proxy_routed_dynamic,
    start_https_proxy_routed_dynamic_with_hook,
};
pub use tls_cert::{
    DEFAULT_CERT_FILENAME, DEFAULT_KEY_FILENAME, PreparedTls, cert_contains_all_sans,
    cert_is_valid_with_margin, connect_host, default_cert_paths, detect_all_local_ips,
    detect_local_ipv4, effective_bind_host, format_url_host, generate_self_signed_cert_files,
    is_wildcard_host, load_rustls_server_config, parse_san_list, prepare_tls_server_config,
    strip_ipv6_brackets,
};
pub use tracker::{ProxyCompletion, ProxyEvent, ProxyObserver, ProxyRequestInfo};

#[cfg(test)]
mod tests;
