use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::AppHandle;

use super::GufoManager;
use super::binary_info::{is_image_model_family, is_managed_model_id};
use super::cli_args::{
    build_asr_sidecar_args, build_embedding_sidecar_args, build_image_sidecar_args,
    build_music_sidecar_args, build_rerank_sidecar_args, build_tts_sidecar_args,
    engine_http_bind_host, security_bind_notice,
};
use super::config::{
    AsrServerConfig, AsrServerStatus, EmbeddingServerConfig, EmbeddingServerStatus,
    GufoServerConfig,
    ImageServerConfig, ImageServerStatus, MusicServerConfig, MusicServerStatus,
    RerankServerConfig, RerankServerStatus, TtsServerConfig, TtsServerStatus,
};
use super::runtime::{
    EngineRole, find_sidecar_port_conflict, http_client, port_open, probe_ready,
};

fn gufo_managed_models_root() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var("LOCALAPPDATA")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(|v| PathBuf::from(v).join("gufo").join("models"))
    }
    #[cfg(not(windows))]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME")
            && !xdg.trim().is_empty()
        {
            return Some(PathBuf::from(xdg).join("gufo").join("models"));
        }
        std::env::var("HOME")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(|v| PathBuf::from(v).join(".local").join("share").join("gufo").join("models"))
    }
}

/// 若託管模型 ID 尚未安裝於 `managed_root`，依序檢查已知本機目錄並於找到 `marker_file` 時自動回退。
pub(super) fn resolve_managed_or_local_dir_with_root(
    model_id: &str,
    managed_root: Option<&Path>,
    local_candidates: &[PathBuf],
    marker_file: &str,
) -> (PathBuf, Option<String>) {
    let trimmed = model_id.trim();
    let is_managed_installed = managed_root
        .map(|root| root.join(trimmed))
        .is_some_and(|dir| {
            dir.is_dir()
                && std::fs::read_dir(&dir)
                    .map(|mut it| it.next().is_some())
                    .unwrap_or(false)
        });
    if is_managed_installed {
        return (PathBuf::from(trimmed), None);
    }
    for cand in local_candidates {
        if cand.is_dir() && cand.join(marker_file).exists() {
            let notice = format!(
                "託管模型 `{}` 尚未安裝，已自動改用本機目錄：{}",
                trimmed,
                cand.display()
            );
            return (cand.clone(), Some(notice));
        }
    }
    (PathBuf::from(trimmed), None)
}

impl GufoManager {
    /// 主引擎是否正在執行影像模型。回傳前就釋放主引擎的鎖，因為失敗處理會再次鎖定主引擎。
    pub(in crate::gufo_manager) async fn primary_serves_image_model(
        &self,
        cfg: &GufoServerConfig,
    ) -> bool {
        is_image_model_family(&cfg.model_family)
            && self.shared.primary.runtime.lock().await.is_active()
    }

    /// 啟動獨立生圖副引擎 (與主 LLM 引擎並存)。
    pub async fn start_image(
        &self,
        app: AppHandle,
        override_cfg: Option<ImageServerConfig>,
    ) -> Result<ImageServerStatus, String> {
        let _op = self.shared.op_lock_for(EngineRole::Image).lock().await;
        self.ensure_role_not_running(EngineRole::Image, "生圖副引擎已在運行中").await?;

        if let Some(img_cfg) = override_cfg {
            let mut cfg_guard = self.shared.config.lock().await;
            cfg_guard.image_server = img_cfg;
        }
        let cfg = self.get_config().await;
        let img = &cfg.image_server;

        if let Some(conflict_msg) = find_sidecar_port_conflict(&cfg, EngineRole::Image) {
            return self.fail_image(&app, conflict_msg).await;
        }

        if self.primary_serves_image_model(&cfg).await {
            return self
                .fail_image(
                    &app,
                    "主引擎目前已在運行影像模型，請先停止主引擎並改為 LLM（如 Qwen4-35B-A3B），再啟動獨立生圖副引擎。".to_string(),
                )
                .await;
        }

        let api_key = cfg.api_key.trim().to_string();
        if probe_ready(&http_client(800), &cfg.host, img.port, &api_key).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 Gufo 生圖副引擎，已自動接管該服務。",
                img.port
            );
            self.adopt_running_server(app.clone(), &cfg, EngineRole::Image, img.port, msg)
                .await;
            return Ok(self.get_image_status(Some(&app)).await);
        }

        if port_open(&cfg.host, img.port, Duration::from_millis(500)).await {
            return self
                .fail_image(
                    &app,
                    format!(
                        "生圖 Port {} 已被佔用但尚未通過就緒檢查。請稍候再試或更換生圖 Port。",
                        img.port
                    ),
                )
                .await;
        }

        let resolved_gufo = Self::resolve_path(&cfg.gufo_path);
        if !resolved_gufo.exists() {
            return self
                .fail_image(&app, format!("找不到 Gufo 主程式檔案：{}", cfg.gufo_path))
                .await;
        }

        if let Ok(info) = Self::inspect_binary(&cfg.gufo_path).await {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            let family = img.model_family.trim();
            match family {
                "flux-klein" if !info.supports_flux_klein => {
                    return self
                        .fail_image(
                            &app,
                            format!(
                                "目前偵測到的 Gufo ({}) 尚未安裝 `flux_klein` 影像擴充，無法啟動 FLUX Klein 模型。請前往「模型與擴充庫」或執行 `gufo extension install flux_klein`（須確認目前平台與 Extension API 相容）。",
                                ver_desc
                            ),
                        )
                        .await;
                }
                "krea2" if !info.supports_krea2 => {
                    return self
                        .fail_image(
                            &app,
                            format!(
                                "目前偵測到的 Gufo ({}) 尚未安裝 `krea2` 影像擴充，無法啟動 Krea 2 模型。請前往「模型與擴充庫」或執行 `gufo extension install krea2`（須確認目前平台與 Extension API 相容）。",
                                ver_desc
                            ),
                        )
                        .await;
                }
                "qwen-image-2.1" | "qwen-image-2.1-turbo" if !info.supports_qwen_image => {
                    return self
                        .fail_image(
                            &app,
                            format!(
                                "目前偵測到的 Gufo ({}) 尚未內建官方 `qwen_image_21` 引擎，無法啟動生圖副引擎。請將 `gufo.exe` 更新為官方 v0.40.0+。",
                                ver_desc
                            ),
                        )
                        .await;
                }
                _ => {
                    let has_any_image_engine = info.supports_qwen_image
                        || info.supports_flux_klein
                        || info.supports_krea2
                        || super::binary_info::version_at_least(info.version.as_deref(), 0, 40);
                    if !has_any_image_engine {
                        return self
                            .fail_image(
                                &app,
                                format!(
                                    "目前偵測到的 Gufo ({}) 尚未支援 `gufo serve image`。請將 `gufo.exe` 更新為官方 v0.40.0+。",
                                    ver_desc
                                ),
                            )
                            .await;
                    }
                }
            }
        }

        let (resolved_model, fallback_notice) = if is_managed_model_id(&img.model_path) {
            let trimmed = img.model_path.trim();
            let candidates: Vec<PathBuf> = match trimmed.to_ascii_lowercase().as_str() {
                "qwen-image-2.1-turbo" => [
                    r"D:\Models\Diffusers\Qwen-Image-2.1-Turbo",
                    r"D:\Models\Qwen-Image-2.1-Turbo",
                    r"models\Qwen-Image-2.1-Turbo",
                ]
                .into_iter()
                .map(Self::resolve_path)
                .collect(),
                "qwen-image-2.1" => [
                    r"D:\Models\Diffusers\Qwen-Image-2.1",
                    r"D:\Models\Qwen-Image-2.1",
                    r"models\Qwen-Image-2.1",
                ]
                .into_iter()
                .map(Self::resolve_path)
                .collect(),
                _ => Vec::new(),
            };
            resolve_managed_or_local_dir_with_root(
                trimmed,
                gufo_managed_models_root().as_deref(),
                &candidates,
                "model_index.json",
            )
        } else {
            let p = Self::resolve_path(&img.model_path);
            if !p.exists() {
                return self
                    .fail_image(
                        &app,
                        format!("找不到影像模型路徑（目錄或 .safetensors 檔案）：{}", img.model_path),
                    )
                    .await;
            }
            (p, None)
        };

        let mut warnings = Vec::new();
        if let Some(msg) = fallback_notice {
            warnings.push(format!("[生圖] {}", msg));
        }
        if let Some(sec_note) = security_bind_notice(&cfg, "[生圖] ") {
            warnings.push(sec_note);
        }
        {
            let primary_rt = self.shared.primary.runtime.lock().await;
            if primary_rt.is_active() && cfg.model_family == "qwen3.8-flash-next" {
                warnings.push(
                    "[警告] 主引擎目前運行 Qwen3.8-Flash-Next（約 112 GB），與生圖副引擎並存可能會超過系統可用記憶體，建議改搭配 Qwen4-35B-A3B 或 Inkling-2-Mini。".to_string(),
                );
            }
        }

        let engine_bind_host = engine_http_bind_host(&cfg);
        let args = build_image_sidecar_args(&engine_bind_host, img, &resolved_model);
        self.spawn_managed_engine(
            &app,
            &cfg,
            EngineRole::Image,
            &resolved_gufo,
            &args,
            warnings,
            img.port,
            api_key,
        )
        .await?;

        Ok(self.get_image_status(Some(&app)).await)
    }

    pub async fn stop_image(&self, app: Option<&AppHandle>) -> Result<ImageServerStatus, String> {
        self.stop_role(EngineRole::Image, app).await?;
        Ok(self.get_image_status(app).await)
    }

    /// 啟動獨立重排副引擎 (Qwen3-Reranker-0.6B，與主 LLM / 生圖引擎並存)。
    pub async fn start_rerank(
        &self,
        app: AppHandle,
        override_cfg: Option<RerankServerConfig>,
    ) -> Result<RerankServerStatus, String> {
        let _op = self.shared.op_lock_for(EngineRole::Rerank).lock().await;
        self.ensure_role_not_running(EngineRole::Rerank, "重排副引擎已在運行中").await?;

        if let Some(rr_cfg) = override_cfg {
            let mut cfg_guard = self.shared.config.lock().await;
            cfg_guard.rerank_server = rr_cfg;
        }
        let cfg = self.get_config().await;
        let rr = &cfg.rerank_server;

        if let Some(conflict_msg) = find_sidecar_port_conflict(&cfg, EngineRole::Rerank) {
            return self.fail_rerank(&app, conflict_msg).await;
        }

        let api_key = cfg.api_key.trim().to_string();
        if probe_ready(&http_client(800), &cfg.host, rr.port, &api_key).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 Gufo 重排副引擎，已自動接管該服務。",
                rr.port
            );
            self.adopt_running_server(app.clone(), &cfg, EngineRole::Rerank, rr.port, msg)
                .await;
            return Ok(self.get_rerank_status(Some(&app)).await);
        }

        if port_open(&cfg.host, rr.port, Duration::from_millis(500)).await {
            return self
                .fail_rerank(
                    &app,
                    format!(
                        "重排 Port {} 已被佔用但尚未通過就緒檢查。請稍候再試或更換重排 Port。",
                        rr.port
                    ),
                )
                .await;
        }

        let resolved_gufo = Self::resolve_path(&cfg.gufo_path);
        if !resolved_gufo.exists() {
            return self
                .fail_rerank(&app, format!("找不到 Gufo 主程式檔案：{}", cfg.gufo_path))
                .await;
        }

        if let Ok(info) = Self::inspect_binary(&cfg.gufo_path).await
            && !info.supports_qwen3_reranker
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            return self
                .fail_rerank(
                    &app,
                    format!(
                        "目前偵測到的 Gufo ({}) 尚未內建官方 `qwen3_reranker` 引擎，無法啟動重排副引擎。請將 `gufo.exe` 更新為官方 `gufo-org/gufo` v0.39.0 以上版本。",
                        ver_desc
                    ),
                )
                .await;
        }

        let (resolved_model, fallback_notice) = if is_managed_model_id(&rr.model_path) {
            let trimmed = rr.model_path.trim();
            let candidates: Vec<PathBuf> = if trimmed.eq_ignore_ascii_case("qwen3-reranker-0.6b") {
                [
                    r"D:\Models\Safetensors\Qwen3-Reranker-0.6B",
                    r"D:\Models\Qwen3-Reranker-0.6B",
                    r"models\Qwen3-Reranker-0.6B",
                ]
                .into_iter()
                .map(Self::resolve_path)
                .collect()
            } else {
                Vec::new()
            };
            resolve_managed_or_local_dir_with_root(
                trimmed,
                gufo_managed_models_root().as_deref(),
                &candidates,
                "config.json",
            )
        } else {
            let p = Self::resolve_path(&rr.model_path);
            if !p.exists() {
                return self
                    .fail_rerank(&app, format!("找不到重排模型目錄：{}", rr.model_path))
                    .await;
            }
            (p, None)
        };

        let mut warnings = Vec::new();
        if let Some(msg) = fallback_notice {
            warnings.push(format!("[重排] {}", msg));
        }
        if let Some(sec_note) = security_bind_notice(&cfg, "[重排] ") {
            warnings.push(sec_note);
        }
        let engine_bind_host = engine_http_bind_host(&cfg);
        let args = build_rerank_sidecar_args(&engine_bind_host, rr, &resolved_model);
        self.spawn_managed_engine(
            &app,
            &cfg,
            EngineRole::Rerank,
            &resolved_gufo,
            &args,
            warnings,
            rr.port,
            api_key,
        )
        .await?;

        Ok(self.get_rerank_status(Some(&app)).await)
    }

    pub async fn stop_rerank(&self, app: Option<&AppHandle>) -> Result<RerankServerStatus, String> {
        self.stop_role(EngineRole::Rerank, app).await?;
        Ok(self.get_rerank_status(app).await)
    }

    /// 啟動獨立嵌入副引擎 (EmbeddingGemma 2，與主 LLM / 生圖 / 重排引擎並存)。
    pub async fn start_embedding(
        &self,
        app: AppHandle,
        override_cfg: Option<EmbeddingServerConfig>,
    ) -> Result<EmbeddingServerStatus, String> {
        let _op = self.shared.op_lock_for(EngineRole::Embedding).lock().await;
        self.ensure_role_not_running(EngineRole::Embedding, "嵌入副引擎已在運行中")
            .await?;

        if let Some(emb_cfg) = override_cfg {
            let mut cfg_guard = self.shared.config.lock().await;
            cfg_guard.embedding_server = emb_cfg;
        }
        let cfg = self.get_config().await;
        let emb = &cfg.embedding_server;

        if let Some(conflict_msg) = find_sidecar_port_conflict(&cfg, EngineRole::Embedding) {
            return self.fail_embedding(&app, conflict_msg).await;
        }

        let api_key = cfg.api_key.trim().to_string();
        if probe_ready(&http_client(800), &cfg.host, emb.port, &api_key).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 Gufo 嵌入副引擎，已自動接管該服務。",
                emb.port
            );
            self.adopt_running_server(app.clone(), &cfg, EngineRole::Embedding, emb.port, msg)
                .await;
            return Ok(self.get_embedding_status(Some(&app)).await);
        }

        if port_open(&cfg.host, emb.port, Duration::from_millis(500)).await {
            return self
                .fail_embedding(
                    &app,
                    format!(
                        "嵌入 Port {} 已被佔用但尚未通過就緒檢查。請稍候再試或更換嵌入 Port。",
                        emb.port
                    ),
                )
                .await;
        }

        let resolved_gufo = Self::resolve_path(&cfg.gufo_path);
        if !resolved_gufo.exists() {
            return self
                .fail_embedding(&app, format!("找不到 Gufo 主程式檔案：{}", cfg.gufo_path))
                .await;
        }

        if let Ok(info) = Self::inspect_binary(&cfg.gufo_path).await
            && !info.supports_embedding_gemma2
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            return self
                .fail_embedding(
                    &app,
                    format!(
                        "目前偵測到的 Gufo ({}) 尚未內建官方 `embedding_gemma2` 引擎，無法啟動嵌入副引擎。請將 `gufo.exe` 更新為官方 `gufo-org/gufo` v0.40.0 以上版本。",
                        ver_desc
                    ),
                )
                .await;
        }

        let resolved_model = if is_managed_model_id(&emb.model_path) {
            PathBuf::from(emb.model_path.trim())
        } else {
            let p = Self::resolve_path(&emb.model_path);
            if !p.exists() {
                return self
                    .fail_embedding(&app, format!("找不到嵌入模型目錄：{}", emb.model_path))
                    .await;
            }
            p
        };

        let mut warnings = Vec::new();
        if let Some(sec_note) = security_bind_notice(&cfg, "[嵌入] ") {
            warnings.push(sec_note);
        }
        let engine_bind_host = engine_http_bind_host(&cfg);
        let args = build_embedding_sidecar_args(&engine_bind_host, emb, &resolved_model);
        self.spawn_managed_engine(
            &app,
            &cfg,
            EngineRole::Embedding,
            &resolved_gufo,
            &args,
            warnings,
            emb.port,
            api_key,
        )
        .await?;

        Ok(self.get_embedding_status(Some(&app)).await)
    }

    pub async fn stop_embedding(&self, app: Option<&AppHandle>) -> Result<EmbeddingServerStatus, String> {
        self.stop_role(EngineRole::Embedding, app).await?;
        Ok(self.get_embedding_status(app).await)
    }

    /// 啟動獨立語音辨識副引擎 (Qwen3-ASR，與其他引擎並存)。
    pub async fn start_asr(
        &self,
        app: AppHandle,
        override_cfg: Option<AsrServerConfig>,
    ) -> Result<AsrServerStatus, String> {
        let _op = self.shared.op_lock_for(EngineRole::Asr).lock().await;
        self.ensure_role_not_running(EngineRole::Asr, "語音辨識副引擎已在運行中")
            .await?;

        if let Some(asr_cfg) = override_cfg {
            let mut cfg_guard = self.shared.config.lock().await;
            cfg_guard.asr_server = asr_cfg;
        }
        let cfg = self.get_config().await;
        let asr = &cfg.asr_server;

        if let Some(conflict_msg) = find_sidecar_port_conflict(&cfg, EngineRole::Asr) {
            return self.fail_asr(&app, conflict_msg).await;
        }

        let api_key = cfg.api_key.trim().to_string();
        if probe_ready(&http_client(800), &cfg.host, asr.port, &api_key).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 Gufo 語音辨識副引擎，已自動接管該服務。",
                asr.port
            );
            self.adopt_running_server(app.clone(), &cfg, EngineRole::Asr, asr.port, msg)
                .await;
            return Ok(self.get_asr_status(Some(&app)).await);
        }

        if port_open(&cfg.host, asr.port, Duration::from_millis(500)).await {
            return self
                .fail_asr(
                    &app,
                    format!(
                        "語音辨識 Port {} 已被佔用但尚未通過就緒檢查。請稍候再試或更換 Port。",
                        asr.port
                    ),
                )
                .await;
        }

        let resolved_gufo = Self::resolve_path(&cfg.gufo_path);
        if !resolved_gufo.exists() {
            return self
                .fail_asr(&app, format!("找不到 Gufo 主程式檔案：{}", cfg.gufo_path))
                .await;
        }

        if let Ok(info) = Self::inspect_binary(&cfg.gufo_path).await
            && !info.supports_qwen3_asr
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            return self
                .fail_asr(
                    &app,
                    format!(
                        "目前偵測到的 Gufo ({}) 尚未內建官方 `qwen3_asr` 引擎，無法啟動語音辨識副引擎。",
                        ver_desc
                    ),
                )
                .await;
        }

        let resolved_model = if is_managed_model_id(&asr.model_path) {
            PathBuf::from(asr.model_path.trim())
        } else {
            let p = Self::resolve_path(&asr.model_path);
            if !p.exists() {
                return self
                    .fail_asr(&app, format!("找不到語音辨識模型目錄：{}", asr.model_path))
                    .await;
            }
            p
        };

        let resolved_mmproj = if asr.mmproj_path.trim().is_empty() {
            None
        } else {
            let p = Self::resolve_path(asr.mmproj_path.trim());
            if !p.exists() {
                return self
                    .fail_asr(&app, format!("找不到 ASR mmproj 檔案：{}", asr.mmproj_path))
                    .await;
            }
            Some(p)
        };

        let mut warnings = Vec::new();
        if let Some(sec_note) = security_bind_notice(&cfg, "[語音辨識] ") {
            warnings.push(sec_note);
        }
        let engine_bind_host = engine_http_bind_host(&cfg);
        let args = build_asr_sidecar_args(
            &engine_bind_host,
            asr,
            &resolved_model,
            resolved_mmproj.as_deref(),
        );
        self.spawn_managed_engine(
            &app,
            &cfg,
            EngineRole::Asr,
            &resolved_gufo,
            &args,
            warnings,
            asr.port,
            api_key,
        )
        .await?;

        Ok(self.get_asr_status(Some(&app)).await)
    }

    pub async fn stop_asr(&self, app: Option<&AppHandle>) -> Result<AsrServerStatus, String> {
        self.stop_role(EngineRole::Asr, app).await?;
        Ok(self.get_asr_status(app).await)
    }

    /// 啟動獨立語音合成副引擎 (Qwen3-TTS，與其他引擎並存)。
    pub async fn start_tts(
        &self,
        app: AppHandle,
        override_cfg: Option<TtsServerConfig>,
    ) -> Result<TtsServerStatus, String> {
        let _op = self.shared.op_lock_for(EngineRole::Tts).lock().await;
        self.ensure_role_not_running(EngineRole::Tts, "語音合成副引擎已在運行中")
            .await?;

        if let Some(tts_cfg) = override_cfg {
            let mut cfg_guard = self.shared.config.lock().await;
            cfg_guard.tts_server = tts_cfg;
        }
        let cfg = self.get_config().await;
        let tts = &cfg.tts_server;

        if let Some(conflict_msg) = find_sidecar_port_conflict(&cfg, EngineRole::Tts) {
            return self.fail_tts(&app, conflict_msg).await;
        }

        let api_key = cfg.api_key.trim().to_string();
        if probe_ready(&http_client(800), &cfg.host, tts.port, &api_key).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 Gufo 語音合成副引擎，已自動接管該服務。",
                tts.port
            );
            self.adopt_running_server(app.clone(), &cfg, EngineRole::Tts, tts.port, msg)
                .await;
            return Ok(self.get_tts_status(Some(&app)).await);
        }

        if port_open(&cfg.host, tts.port, Duration::from_millis(500)).await {
            return self
                .fail_tts(
                    &app,
                    format!(
                        "語音合成 Port {} 已被佔用但尚未通過就緒檢查。請稍候再試或更換 Port。",
                        tts.port
                    ),
                )
                .await;
        }

        let resolved_gufo = Self::resolve_path(&cfg.gufo_path);
        if !resolved_gufo.exists() {
            return self
                .fail_tts(&app, format!("找不到 Gufo 主程式檔案：{}", cfg.gufo_path))
                .await;
        }

        if let Ok(info) = Self::inspect_binary(&cfg.gufo_path).await
            && !info.supports_qwen3_tts
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            return self
                .fail_tts(
                    &app,
                    format!(
                        "目前偵測到的 Gufo ({}) 尚未內建官方 `qwen3_tts` 引擎，無法啟動語音合成副引擎。",
                        ver_desc
                    ),
                )
                .await;
        }

        let resolved_model = if is_managed_model_id(&tts.model_path) {
            PathBuf::from(tts.model_path.trim())
        } else {
            let p = Self::resolve_path(&tts.model_path);
            if !p.exists() {
                return self
                    .fail_tts(&app, format!("找不到語音合成模型目錄：{}", tts.model_path))
                    .await;
            }
            p
        };

        let resolved_mmproj = if tts.mmproj_path.trim().is_empty() {
            None
        } else {
            let p = Self::resolve_path(tts.mmproj_path.trim());
            if !p.exists() {
                return self
                    .fail_tts(&app, format!("找不到 TTS mmproj 檔案：{}", tts.mmproj_path))
                    .await;
            }
            Some(p)
        };

        let mut warnings = Vec::new();
        if let Some(sec_note) = security_bind_notice(&cfg, "[語音合成] ") {
            warnings.push(sec_note);
        }
        let engine_bind_host = engine_http_bind_host(&cfg);
        let args = build_tts_sidecar_args(
            &engine_bind_host,
            tts,
            &resolved_model,
            resolved_mmproj.as_deref(),
            Self::resolve_path,
        );
        self.spawn_managed_engine(
            &app,
            &cfg,
            EngineRole::Tts,
            &resolved_gufo,
            &args,
            warnings,
            tts.port,
            api_key,
        )
        .await?;

        Ok(self.get_tts_status(Some(&app)).await)
    }

    pub async fn stop_tts(&self, app: Option<&AppHandle>) -> Result<TtsServerStatus, String> {
        self.stop_role(EngineRole::Tts, app).await?;
        Ok(self.get_tts_status(app).await)
    }

    /// 啟動獨立音樂生成副引擎 (`gufo serve audio-generation`, YuE2 3B，與其他引擎並存)。
    pub async fn start_music(
        &self,
        app: AppHandle,
        override_cfg: Option<MusicServerConfig>,
    ) -> Result<MusicServerStatus, String> {
        let _op = self.shared.op_lock_for(EngineRole::Music).lock().await;
        self.ensure_role_not_running(EngineRole::Music, "音樂生成副引擎已在運行中")
            .await?;

        if let Some(music_cfg) = override_cfg {
            let mut cfg_guard = self.shared.config.lock().await;
            cfg_guard.music_server = music_cfg;
        }
        let cfg = self.get_config().await;
        let music = &cfg.music_server;

        if let Some(conflict_msg) = find_sidecar_port_conflict(&cfg, EngineRole::Music) {
            return self.fail_music(&app, conflict_msg).await;
        }

        let api_key = cfg.api_key.trim().to_string();
        if probe_ready(&http_client(800), &cfg.host, music.port, &api_key).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 Gufo 音樂生成副引擎，已自動接管該服務。",
                music.port
            );
            self.adopt_running_server(app.clone(), &cfg, EngineRole::Music, music.port, msg)
                .await;
            return Ok(self.get_music_status(Some(&app)).await);
        }

        if port_open(&cfg.host, music.port, Duration::from_millis(500)).await {
            return self
                .fail_music(
                    &app,
                    format!(
                        "音樂生成 Port {} 已被佔用但尚未通過就緒檢查。請稍候再試或更換 Port。",
                        music.port
                    ),
                )
                .await;
        }

        let resolved_gufo = Self::resolve_path(&cfg.gufo_path);
        if !resolved_gufo.exists() {
            return self
                .fail_music(&app, format!("找不到 Gufo 主程式檔案：{}", cfg.gufo_path))
                .await;
        }

        if let Ok(info) = Self::inspect_binary(&cfg.gufo_path).await
            && !info.supports_yue2
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            return self
                .fail_music(
                    &app,
                    format!(
                        "目前偵測到的 Gufo ({}) 尚未內建官方 `yue2` 引擎，無法啟動音樂生成副引擎。請將 `gufo.exe` 更新為內建 YuE2 (`serve audio-generation`) 的官方 `gufo-org/gufo` 版本。",
                        ver_desc
                    ),
                )
                .await;
        }

        let (resolved_model, fallback_notice) = if is_managed_model_id(&music.model_path) {
            let trimmed = music.model_path.trim();
            let candidates: Vec<PathBuf> = match trimmed.to_ascii_lowercase().as_str() {
                "yue2-3b" | "yue2-3b-legacy" => [
                    r"D:\Models\Safetensors\YuE2-3B",
                    r"D:\Models\YuE2-3B",
                    r"models\YuE2-3B",
                ]
                .into_iter()
                .map(Self::resolve_path)
                .collect(),
                _ => Vec::new(),
            };
            resolve_managed_or_local_dir_with_root(
                trimmed,
                gufo_managed_models_root().as_deref(),
                &candidates,
                "config.json",
            )
        } else {
            let p = Self::resolve_path(&music.model_path);
            if !p.exists() {
                return self
                    .fail_music(&app, format!("找不到音樂生成模型目錄：{}", music.model_path))
                    .await;
            }
            (p, None)
        };

        let resolved_vae = if music.vae_path.trim().is_empty() {
            None
        } else {
            let p = Self::resolve_path(music.vae_path.trim());
            if !p.exists() {
                return self
                    .fail_music(&app, format!("找不到 YuE2 VAE 解碼器目錄：{}", music.vae_path))
                    .await;
            }
            Some(p)
        };

        let job_root_raw = if music.job_root.trim().is_empty() {
            "gufo-media-jobs"
        } else {
            music.job_root.trim()
        };
        let resolved_job_root = Self::resolve_path(job_root_raw);
        if let Err(e) = std::fs::create_dir_all(&resolved_job_root) {
            return self
                .fail_music(
                    &app,
                    format!(
                        "無法建立音樂生成工作目錄 ({}): {}",
                        resolved_job_root.display(),
                        e
                    ),
                )
                .await;
        }

        let mut warnings = Vec::new();
        if let Some(msg) = fallback_notice {
            warnings.push(format!("[音樂] {}", msg));
        }
        if let Some(sec_note) = security_bind_notice(&cfg, "[音樂] ") {
            warnings.push(sec_note);
        }
        warnings.push(
            "[音樂] YuE2 權重採 CC BY-NC 4.0，個人創作者可商用其生成歌曲，企業商用需另取得 HKUST / M-A-P 授權。".to_string(),
        );
        let engine_bind_host = engine_http_bind_host(&cfg);
        let args = build_music_sidecar_args(
            &engine_bind_host,
            music,
            &resolved_model,
            resolved_vae.as_deref(),
            &resolved_job_root,
        );
        self.spawn_managed_engine(
            &app,
            &cfg,
            EngineRole::Music,
            &resolved_gufo,
            &args,
            warnings,
            music.port,
            api_key,
        )
        .await?;

        Ok(self.get_music_status(Some(&app)).await)
    }

    pub async fn stop_music(&self, app: Option<&AppHandle>) -> Result<MusicServerStatus, String> {
        self.stop_role(EngineRole::Music, app).await?;
        Ok(self.get_music_status(app).await)
    }
}
