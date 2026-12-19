use std::path::PathBuf;
use std::time::Duration;
use tauri::AppHandle;

use super::GufoManager;
use super::binary_info::{is_image_model_family, is_managed_model_id};
use super::cli_args::{
    build_asr_sidecar_args, build_embedding_sidecar_args, build_image_sidecar_args,
    build_rerank_sidecar_args, build_tts_sidecar_args, engine_http_bind_host, security_bind_notice,
};
use super::config::{
    AsrServerConfig, AsrServerStatus, EmbeddingServerConfig, EmbeddingServerStatus,
    ImageServerConfig, ImageServerStatus, RerankServerConfig, RerankServerStatus,
    TtsServerConfig, TtsServerStatus,
};
use super::runtime::{
    EngineRole, find_sidecar_port_conflict, http_client, port_open, probe_ready,
};

impl GufoManager {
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

        {
            let primary_rt = self.shared.primary.runtime.lock().await;
            if primary_rt.is_active() && is_image_model_family(&cfg.model_family) {
                return self
                    .fail_image(
                        &app,
                        "主引擎目前已在運行影像模型，請先停止主引擎並改為 LLM（如 Qwen4-35B-A3B），再啟動獨立生圖副引擎。".to_string(),
                    )
                    .await;
            }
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

        if let Ok(info) = Self::inspect_binary(&cfg.gufo_path).await
            && !info.supports_qwen_image
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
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

        let resolved_model = if is_managed_model_id(&img.model_path) {
            PathBuf::from(img.model_path.trim())
        } else {
            let p = Self::resolve_path(&img.model_path);
            if !p.exists() {
                return self
                    .fail_image(&app, format!("找不到影像模型目錄：{}", img.model_path))
                    .await;
            }
            p
        };

        let mut warnings = Vec::new();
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

        let resolved_model = if is_managed_model_id(&rr.model_path) {
            PathBuf::from(rr.model_path.trim())
        } else {
            let p = Self::resolve_path(&rr.model_path);
            if !p.exists() {
                return self
                    .fail_rerank(&app, format!("找不到重排模型目錄：{}", rr.model_path))
                    .await;
            }
            p
        };

        let mut warnings = Vec::new();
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
}
