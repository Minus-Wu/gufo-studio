use super::tls_cert::format_url_host;
use crate::engine_role::EngineRole;

/// 各引擎目前可用的上游位址，未發布的引擎沒有位址。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProxyUpstreamRoutes([Option<(String, u16)>; EngineRole::ALL.len()]);

impl ProxyUpstreamRoutes {
    pub fn get(&self, role: EngineRole) -> Option<(String, u16)> {
        self.0[role as usize].clone()
    }

    pub fn set(&mut self, role: EngineRole, upstream: Option<(String, u16)>) {
        self.0[role as usize] = upstream;
    }

    /// 依 `EngineRole::ALL` 的順序列出已發布的上游。
    pub fn published(&self) -> impl Iterator<Item = &(String, u16)> {
        self.0.iter().flatten()
    }
}

/// 判斷 HTTP 請求路徑是否屬於影像生成／編輯／Automatic1111 API。
pub fn is_image_api_path(path: &str) -> bool {
    path.starts_with("/v1/images/") || path.starts_with("/sdapi/")
}

/// 判斷 HTTP 請求路徑是否屬於語意重排 (Rerank) API。
pub fn is_rerank_api_path(path: &str) -> bool {
    matches!(
        path,
        "/v1/rerank" | "/v1/reranking" | "/rerank" | "/reranking" | "/v2/rerank"
    )
}

/// 判斷 HTTP 請求路徑是否屬於向量嵌入 (Embedding) API。
pub fn is_embedding_api_path(path: &str) -> bool {
    matches!(path, "/v1/embeddings" | "/embeddings")
}

/// 判斷 HTTP 請求路徑是否屬於語音辨識 (ASR) API。
pub fn is_asr_api_path(path: &str) -> bool {
    matches!(
        path,
        "/v1/audio/transcriptions"
            | "/v1/audio/translations"
            | "/audio/transcriptions"
            | "/audio/translations"
    ) || path.starts_with("/v1/audio/transcriptions/")
        || path.starts_with("/v1/audio/translations/")
}

/// 判斷 HTTP 請求路徑是否屬於語音合成 (TTS / Voices) API。
pub fn is_tts_api_path(path: &str) -> bool {
    matches!(
        path,
        "/v1/audio/speech" | "/v1/audio/voices" | "/audio/speech" | "/audio/voices"
    ) || path.starts_with("/v1/audio/speech/")
        || path.starts_with("/v1/audio/voices/")
}

/// 判斷 HTTP 請求路徑是否屬於音樂／音效生成 (`gufo serve audio-generation`, YuE2) API。
pub fn is_music_api_path(path: &str) -> bool {
    let clean = path.split('?').next().unwrap_or(path);
    matches!(
        clean,
        "/v1/audio/music" | "/v1/audio/sound-effects" | "/audio/music"
    ) || clean.starts_with("/v1/audio/music/")
        || clean.starts_with("/v1/audio/sound-effects/")
}

/// 依據請求路徑判斷優先對應的引擎角色。
pub fn classify_request_role(path: &str) -> EngineRole {
    if is_image_api_path(path) {
        EngineRole::Image
    } else if is_rerank_api_path(path) {
        EngineRole::Rerank
    } else if is_embedding_api_path(path) {
        EngineRole::Embedding
    } else if is_asr_api_path(path) {
        EngineRole::Asr
    } else if is_tts_api_path(path) {
        EngineRole::Tts
    } else if is_music_api_path(path) {
        EngineRole::Music
    } else {
        EngineRole::Primary
    }
}

/// 依據請求路徑挑選上游與實際命中的角色：優先使用該路徑對應的引擎，其次是主引擎，再來是其他引擎。
pub fn select_upstream_with_role(
    routes: &ProxyUpstreamRoutes,
    path: &str,
) -> Option<(EngineRole, String, u16)> {
    let preferred = classify_request_role(path);
    // 語音辨識與語音合成互為對方在主引擎之後的第一順位
    let companion = match preferred {
        EngineRole::Asr => Some(EngineRole::Tts),
        EngineRole::Tts => Some(EngineRole::Asr),
        _ => None,
    };
    [preferred, EngineRole::Primary]
        .into_iter()
        .chain(companion)
        .chain(EngineRole::ALL)
        .find_map(|role| routes.get(role).map(|(host, port)| (role, host, port)))
}

/// 與 `select_upstream_with_role` 相同，但只回傳位址。
pub fn select_upstream(routes: &ProxyUpstreamRoutes, path: &str) -> Option<(String, u16)> {
    select_upstream_with_role(routes, path).map(|(_, host, port)| (host, port))
}

/// 合併多個 `/v1/models` JSON 回應的 `data` 陣列，依 `id` 保留首次出現順序去重。
pub fn merge_models_responses(bodies: &[serde_json::Value]) -> serde_json::Value {
    let mut seen = std::collections::HashSet::<String>::new();
    let mut merged: Vec<serde_json::Value> = Vec::new();
    for body in bodies {
        let Some(items) = body.get("data").and_then(|d| d.as_array()) else {
            continue;
        };
        for item in items {
            let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if !id.is_empty() && !seen.insert(id.to_string()) {
                continue;
            }
            merged.push(item.clone());
        }
    }
    serde_json::json!({
        "object": "list",
        "data": merged,
    })
}

pub(super) async fn fetch_models_from_upstream(
    client: &reqwest::Client,
    host: &str,
    port: u16,
) -> Option<serde_json::Value> {
    let url = format!("http://{}:{}/v1/models", format_url_host(host), port);
    let resp = client.get(&url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    resp.json::<serde_json::Value>().await.ok()
}
