use super::tls_cert::format_url_host;

/// 多引擎反向代理的路由角色。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyRouteRole {
    Primary,
    Image,
    Rerank,
    Embedding,
    Asr,
    Tts,
    Music,
}

/// 多引擎反向代理的動態上游位址：`primary` 為主引擎 (LLM)，`image` 為獨立生圖副引擎，`rerank` 為獨立重排副引擎，`embedding` 為獨立嵌入副引擎，`asr` 為語音辨識副引擎，`tts` 為語音合成副引擎，`music` 為音樂生成副引擎。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProxyUpstreamRoutes {
    pub primary: Option<(String, u16)>,
    pub image: Option<(String, u16)>,
    pub rerank: Option<(String, u16)>,
    pub embedding: Option<(String, u16)>,
    pub asr: Option<(String, u16)>,
    pub tts: Option<(String, u16)>,
    pub music: Option<(String, u16)>,
}

impl ProxyUpstreamRoutes {
    pub fn get(&self, role: ProxyRouteRole) -> Option<(String, u16)> {
        match role {
            ProxyRouteRole::Primary => self.primary.clone(),
            ProxyRouteRole::Image => self.image.clone(),
            ProxyRouteRole::Rerank => self.rerank.clone(),
            ProxyRouteRole::Embedding => self.embedding.clone(),
            ProxyRouteRole::Asr => self.asr.clone(),
            ProxyRouteRole::Tts => self.tts.clone(),
            ProxyRouteRole::Music => self.music.clone(),
        }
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
pub fn classify_request_role(path: &str) -> ProxyRouteRole {
    if is_image_api_path(path) {
        ProxyRouteRole::Image
    } else if is_rerank_api_path(path) {
        ProxyRouteRole::Rerank
    } else if is_embedding_api_path(path) {
        ProxyRouteRole::Embedding
    } else if is_asr_api_path(path) {
        ProxyRouteRole::Asr
    } else if is_tts_api_path(path) {
        ProxyRouteRole::Tts
    } else if is_music_api_path(path) {
        ProxyRouteRole::Music
    } else {
        ProxyRouteRole::Primary
    }
}

/// 依據請求路徑挑選對應上游與實際命中的角色：影像 API 優先導向 `image`，重排 API 優先導向 `rerank`，嵌入 API 優先導向 `embedding`，ASR API 優先導向 `asr`，TTS API 優先導向 `tts`，音樂生成 API 優先導向 `music`，其餘優先導向 `primary`。
pub fn select_upstream_with_role(
    routes: &ProxyUpstreamRoutes,
    path: &str,
) -> Option<(ProxyRouteRole, String, u16)> {
    let order: &[ProxyRouteRole] = match classify_request_role(path) {
        ProxyRouteRole::Image => &[
            ProxyRouteRole::Image,
            ProxyRouteRole::Primary,
            ProxyRouteRole::Rerank,
            ProxyRouteRole::Embedding,
            ProxyRouteRole::Asr,
            ProxyRouteRole::Tts,
            ProxyRouteRole::Music,
        ],
        ProxyRouteRole::Rerank => &[
            ProxyRouteRole::Rerank,
            ProxyRouteRole::Primary,
            ProxyRouteRole::Image,
            ProxyRouteRole::Embedding,
            ProxyRouteRole::Asr,
            ProxyRouteRole::Tts,
            ProxyRouteRole::Music,
        ],
        ProxyRouteRole::Embedding => &[
            ProxyRouteRole::Embedding,
            ProxyRouteRole::Primary,
            ProxyRouteRole::Image,
            ProxyRouteRole::Rerank,
            ProxyRouteRole::Asr,
            ProxyRouteRole::Tts,
            ProxyRouteRole::Music,
        ],
        ProxyRouteRole::Asr => &[
            ProxyRouteRole::Asr,
            ProxyRouteRole::Primary,
            ProxyRouteRole::Tts,
            ProxyRouteRole::Image,
            ProxyRouteRole::Rerank,
            ProxyRouteRole::Embedding,
            ProxyRouteRole::Music,
        ],
        ProxyRouteRole::Tts => &[
            ProxyRouteRole::Tts,
            ProxyRouteRole::Primary,
            ProxyRouteRole::Asr,
            ProxyRouteRole::Image,
            ProxyRouteRole::Rerank,
            ProxyRouteRole::Embedding,
            ProxyRouteRole::Music,
        ],
        ProxyRouteRole::Music => &[
            ProxyRouteRole::Music,
            ProxyRouteRole::Primary,
            ProxyRouteRole::Image,
            ProxyRouteRole::Rerank,
            ProxyRouteRole::Embedding,
            ProxyRouteRole::Asr,
            ProxyRouteRole::Tts,
        ],
        ProxyRouteRole::Primary => &[
            ProxyRouteRole::Primary,
            ProxyRouteRole::Image,
            ProxyRouteRole::Rerank,
            ProxyRouteRole::Embedding,
            ProxyRouteRole::Asr,
            ProxyRouteRole::Tts,
            ProxyRouteRole::Music,
        ],
    };
    for &role in order {
        if let Some((host, port)) = routes.get(role) {
            return Some((role, host, port));
        }
    }
    None
}

/// 依據請求路徑挑選對應上游：影像 API 優先導向 `image`，重排 API 優先導向 `rerank`，嵌入 API 優先導向 `embedding`，ASR API 優先導向 `asr`，TTS API 優先導向 `tts`，其餘優先導向 `primary`。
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
