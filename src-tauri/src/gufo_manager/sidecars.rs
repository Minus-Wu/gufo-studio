use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::AppHandle;

use super::GufoManager;
use super::binary_info::{is_image_model_family, is_managed_model_id, version_at_least};
use super::cli_args::{
    build_asr_sidecar_args, build_embedding_sidecar_args, build_image_sidecar_args,
    build_music_sidecar_args, build_rerank_sidecar_args, build_tts_sidecar_args,
    engine_http_bind_host, security_bind_notice,
};
use super::config::{EngineStatus, GufoBinaryInfo, GufoServerConfig};
use super::runtime::{find_sidecar_port_conflict, http_client, port_open, probe_ready};
use crate::engine_role::EngineRole;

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

/// 各引擎啟動前準備好的內容。
#[derive(Debug, Default)]
pub(super) struct SidecarLaunch {
    pub(super) args: Vec<String>,
    /// 改用本機模型目錄時的說明。
    pub(super) model_notice: Option<String>,
    /// 該引擎專屬的提醒，含日誌標籤。
    pub(super) notes: Vec<String>,
}

fn version_label(info: &GufoBinaryInfo) -> String {
    info.version
        .as_deref()
        .map(|v| format!("v{}", v))
        .unwrap_or_else(|| "目前版本".to_string())
}

/// 引擎主程式確定不支援時回傳錯誤；無法取得版本資訊時不阻擋啟動。
fn require_support(
    info: Option<&GufoBinaryInfo>,
    supported: impl Fn(&GufoBinaryInfo) -> bool,
    reason: &str,
) -> Result<(), String> {
    match info {
        Some(info) if !supported(info) => Err(format!(
            "目前偵測到的 Gufo ({}) {}",
            version_label(info),
            reason
        )),
        _ => Ok(()),
    }
}

fn existing_path(raw: &str, missing: &str) -> Result<PathBuf, String> {
    let path = GufoManager::resolve_path(raw);
    if path.exists() {
        Ok(path)
    } else {
        Err(format!("找不到{}：{}", missing, raw))
    }
}

/// 選填路徑：留空回傳 `None`，填了但不存在則回傳錯誤。
fn optional_path(raw: &str, missing: &str) -> Result<Option<PathBuf>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let path = GufoManager::resolve_path(trimmed);
    if path.exists() {
        Ok(Some(path))
    } else {
        Err(format!("找不到 {}：{}", missing, raw))
    }
}

/// 解析模型路徑。託管模型尚未安裝時，改用 `local_dirs` 中含有 `marker_file` 的目錄。
fn resolve_model(
    raw: &str,
    local_dirs: &[&str],
    marker_file: &str,
    missing: &str,
) -> Result<(PathBuf, Option<String>), String> {
    if !is_managed_model_id(raw) {
        return existing_path(raw, missing).map(|path| (path, None));
    }
    let candidates: Vec<PathBuf> = local_dirs
        .iter()
        .map(|dir| GufoManager::resolve_path(dir))
        .collect();
    Ok(resolve_managed_or_local_dir_with_root(
        raw,
        gufo_managed_models_root().as_deref(),
        &candidates,
        marker_file,
    ))
}

fn prepare_image(
    cfg: &GufoServerConfig,
    info: Option<&GufoBinaryInfo>,
    primary_active: bool,
) -> Result<SidecarLaunch, String> {
    let img = &cfg.image_server;
    match img.model_family.trim() {
        "flux-klein" => require_support(
            info,
            |i| i.supports_flux_klein,
            "尚未安裝 `flux_klein` 影像擴充，無法啟動 FLUX Klein 模型。請前往「模型與擴充庫」或執行 `gufo extension install flux_klein`（須確認目前平台與 Extension API 相容）。",
        )?,
        "krea2" => require_support(
            info,
            |i| i.supports_krea2,
            "尚未安裝 `krea2` 影像擴充，無法啟動 Krea 2 模型。請前往「模型與擴充庫」或執行 `gufo extension install krea2`（須確認目前平台與 Extension API 相容）。",
        )?,
        "qwen-image-2.1" | "qwen-image-2.1-turbo" => require_support(
            info,
            |i| i.supports_qwen_image,
            "尚未內建官方 `qwen_image_21` 引擎，無法啟動生圖副引擎。請將 `gufo.exe` 更新為官方 v0.40.0+。",
        )?,
        _ => require_support(
            info,
            |i| {
                i.supports_qwen_image
                    || i.supports_flux_klein
                    || i.supports_krea2
                    || version_at_least(i.version.as_deref(), 0, 40)
            },
            "尚未支援 `gufo serve image`。請將 `gufo.exe` 更新為官方 v0.40.0+。",
        )?,
    }

    let local_dirs: &[&str] = match img.model_path.trim().to_ascii_lowercase().as_str() {
        "qwen-image-2.1-turbo" => &[
            r"D:\Models\Diffusers\Qwen-Image-2.1-Turbo",
            r"D:\Models\Qwen-Image-2.1-Turbo",
            r"models\Qwen-Image-2.1-Turbo",
        ],
        "qwen-image-2.1" => &[
            r"D:\Models\Diffusers\Qwen-Image-2.1",
            r"D:\Models\Qwen-Image-2.1",
            r"models\Qwen-Image-2.1",
        ],
        _ => &[],
    };
    let (model, model_notice) = resolve_model(
        &img.model_path,
        local_dirs,
        "model_index.json",
        "影像模型路徑（目錄或 .safetensors 檔案）",
    )?;

    let mut notes = Vec::new();
    if primary_active && cfg.model_family == "qwen3.8-flash-next" {
        notes.push(
            "[警告] 主引擎目前運行 Qwen3.8-Flash-Next（約 112 GB），與生圖副引擎並存可能會超過系統可用記憶體，建議改搭配 Qwen4-35B-A3B 或 Inkling-2-Mini。".to_string(),
        );
    }
    Ok(SidecarLaunch {
        args: build_image_sidecar_args(&engine_http_bind_host(cfg), img, &model),
        model_notice,
        notes,
    })
}

fn prepare_rerank(
    cfg: &GufoServerConfig,
    info: Option<&GufoBinaryInfo>,
) -> Result<SidecarLaunch, String> {
    let rr = &cfg.rerank_server;
    require_support(
        info,
        |i| i.supports_qwen3_reranker,
        "尚未內建官方 `qwen3_reranker` 引擎，無法啟動重排副引擎。請將 `gufo.exe` 更新為官方 `gufo-org/gufo` v0.39.0 以上版本。",
    )?;
    let local_dirs: &[&str] = match rr.model_path.trim().to_ascii_lowercase().as_str() {
        "qwen3-reranker-0.6b" => &[
            r"D:\Models\Safetensors\Qwen3-Reranker-0.6B",
            r"D:\Models\Qwen3-Reranker-0.6B",
            r"models\Qwen3-Reranker-0.6B",
        ],
        _ => &[],
    };
    let (model, model_notice) =
        resolve_model(&rr.model_path, local_dirs, "config.json", "重排模型目錄")?;
    Ok(SidecarLaunch {
        args: build_rerank_sidecar_args(&engine_http_bind_host(cfg), rr, &model),
        model_notice,
        ..Default::default()
    })
}

fn prepare_embedding(
    cfg: &GufoServerConfig,
    info: Option<&GufoBinaryInfo>,
) -> Result<SidecarLaunch, String> {
    let emb = &cfg.embedding_server;
    require_support(
        info,
        |i| i.supports_embedding_gemma2,
        "尚未內建官方 `embedding_gemma2` 引擎，無法啟動嵌入副引擎。請將 `gufo.exe` 更新為官方 `gufo-org/gufo` v0.40.0 以上版本。",
    )?;
    let (model, model_notice) =
        resolve_model(&emb.model_path, &[], "config.json", "嵌入模型目錄")?;
    Ok(SidecarLaunch {
        args: build_embedding_sidecar_args(&engine_http_bind_host(cfg), emb, &model),
        model_notice,
        ..Default::default()
    })
}

fn prepare_asr(
    cfg: &GufoServerConfig,
    info: Option<&GufoBinaryInfo>,
) -> Result<SidecarLaunch, String> {
    let asr = &cfg.asr_server;
    require_support(
        info,
        |i| i.supports_qwen3_asr,
        "尚未內建官方 `qwen3_asr` 引擎，無法啟動語音辨識副引擎。",
    )?;
    let (model, model_notice) =
        resolve_model(&asr.model_path, &[], "config.json", "語音辨識模型目錄")?;
    let mmproj = optional_path(&asr.mmproj_path, "ASR mmproj 檔案")?;
    Ok(SidecarLaunch {
        args: build_asr_sidecar_args(
            &engine_http_bind_host(cfg),
            asr,
            &model,
            mmproj.as_deref(),
        ),
        model_notice,
        ..Default::default()
    })
}

fn prepare_tts(
    cfg: &GufoServerConfig,
    info: Option<&GufoBinaryInfo>,
) -> Result<SidecarLaunch, String> {
    let tts = &cfg.tts_server;
    require_support(
        info,
        |i| i.supports_qwen3_tts,
        "尚未內建官方 `qwen3_tts` 引擎，無法啟動語音合成副引擎。",
    )?;
    let (model, model_notice) =
        resolve_model(&tts.model_path, &[], "config.json", "語音合成模型目錄")?;
    let mmproj = optional_path(&tts.mmproj_path, "TTS mmproj 檔案")?;
    Ok(SidecarLaunch {
        args: build_tts_sidecar_args(
            &engine_http_bind_host(cfg),
            tts,
            &model,
            mmproj.as_deref(),
            GufoManager::resolve_path,
        ),
        model_notice,
        ..Default::default()
    })
}

fn prepare_music(
    cfg: &GufoServerConfig,
    info: Option<&GufoBinaryInfo>,
) -> Result<SidecarLaunch, String> {
    let music = &cfg.music_server;
    require_support(
        info,
        |i| i.supports_yue2,
        "尚未內建官方 `yue2` 引擎，無法啟動音樂生成副引擎。請將 `gufo.exe` 更新為內建 YuE2 (`serve audio-generation`) 的官方 `gufo-org/gufo` 版本。",
    )?;
    let local_dirs: &[&str] = match music.model_path.trim().to_ascii_lowercase().as_str() {
        "yue2-3b" | "yue2-3b-legacy" => &[
            r"D:\Models\Safetensors\YuE2-3B",
            r"D:\Models\YuE2-3B",
            r"models\YuE2-3B",
        ],
        _ => &[],
    };
    let (model, model_notice) = resolve_model(
        &music.model_path,
        local_dirs,
        "config.json",
        "音樂生成模型目錄",
    )?;
    let vae = optional_path(&music.vae_path, "YuE2 VAE 解碼器目錄")?;

    let job_root = GufoManager::resolve_path(match music.job_root.trim() {
        "" => "gufo-media-jobs",
        custom => custom,
    });
    std::fs::create_dir_all(&job_root)
        .map_err(|e| format!("無法建立音樂生成工作目錄 ({}): {}", job_root.display(), e))?;

    Ok(SidecarLaunch {
        args: build_music_sidecar_args(
            &engine_http_bind_host(cfg),
            music,
            &model,
            vae.as_deref(),
            &job_root,
        ),
        model_notice,
        notes: vec![
            "[音樂] YuE2 權重採 CC BY-NC 4.0，個人創作者可商用其生成歌曲，企業商用需另取得 HKUST / M-A-P 授權。".to_string(),
        ],
    })
}

/// 檢查引擎主程式是否支援、解析模型與附屬檔案，並組出啟動參數。
pub(super) fn prepare_sidecar(
    role: EngineRole,
    cfg: &GufoServerConfig,
    info: Option<&GufoBinaryInfo>,
    primary_active: bool,
) -> Result<SidecarLaunch, String> {
    match role {
        EngineRole::Primary => Err("主引擎不是副引擎".to_string()),
        EngineRole::Image => prepare_image(cfg, info, primary_active),
        EngineRole::Rerank => prepare_rerank(cfg, info),
        EngineRole::Embedding => prepare_embedding(cfg, info),
        EngineRole::Asr => prepare_asr(cfg, info),
        EngineRole::Tts => prepare_tts(cfg, info),
        EngineRole::Music => prepare_music(cfg, info),
    }
}

impl GufoManager {
    /// 主引擎是否正在執行影像模型。回傳前就釋放主引擎的鎖，因為失敗處理會再次鎖定主引擎。
    pub(in crate::gufo_manager) async fn primary_serves_image_model(
        &self,
        cfg: &GufoServerConfig,
    ) -> bool {
        is_image_model_family(&cfg.model_family)
            && self.role_is_active(EngineRole::Primary).await
    }

    /// 啟動主引擎以外的引擎。`apply` 可在啟動前調整設定。
    pub async fn start_sidecar(
        &self,
        app: AppHandle,
        role: EngineRole,
        apply: impl FnOnce(&mut GufoServerConfig),
    ) -> Result<EngineStatus, String> {
        if !role.is_sidecar() {
            return Err("主引擎不可作為副引擎啟動".to_string());
        }
        let _op = self.shared.op_lock_for(role).lock().await;
        self.ensure_role_not_running(role, &format!("{}已在運行中", role.name()))
            .await?;
        apply(&mut *self.shared.config.lock().await);
        let cfg = self.get_config().await;

        // 失敗處理會鎖定各引擎的狀態，所以集中在這裡呼叫，此時沒有持有其他鎖
        if let Err(msg) = self.launch_sidecar(&app, role, &cfg).await {
            return Err(self.fail_role(role, &app, msg).await);
        }
        Ok(self.get_sidecar_status(role, Some(&app)).await)
    }

    async fn launch_sidecar(
        &self,
        app: &AppHandle,
        role: EngineRole,
        cfg: &GufoServerConfig,
    ) -> Result<(), String> {
        if let Some(conflict) = find_sidecar_port_conflict(cfg, role) {
            return Err(conflict);
        }
        if role == EngineRole::Image && self.primary_serves_image_model(cfg).await {
            return Err("主引擎目前已在運行影像模型，請先停止主引擎並改為 LLM（如 Qwen4-35B-A3B），再啟動獨立生圖副引擎。".to_string());
        }

        let port = cfg.engine_port(role);
        let api_key = cfg.api_key.trim().to_string();
        if probe_ready(&http_client(800), &cfg.host, port, &api_key).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 {}，已自動接管該服務。",
                port,
                role.label()
            );
            self.adopt_running_server(app.clone(), cfg, role, port, msg).await;
            return Ok(());
        }
        if port_open(&cfg.host, port, Duration::from_millis(500)).await {
            return Err(format!(
                "{} Port {} 已被佔用但尚未通過就緒檢查。請稍候再試或更換 Port。",
                role.title(),
                port
            ));
        }

        let gufo = Self::resolve_path(&cfg.gufo_path);
        if !gufo.exists() {
            return Err(format!("找不到 Gufo 主程式檔案：{}", cfg.gufo_path));
        }
        let info = Self::inspect_binary(&cfg.gufo_path).await.ok();
        let primary_active = self.role_is_active(EngineRole::Primary).await;
        let launch = prepare_sidecar(role, cfg, info.as_ref(), primary_active)?;

        let tag = role.system_prefix();
        let mut warnings: Vec<String> = Vec::new();
        warnings.extend(launch.model_notice.map(|msg| format!("{tag}{msg}")));
        warnings.extend(security_bind_notice(cfg, &tag));
        warnings.extend(launch.notes);
        self.spawn_managed_engine(app, cfg, role, &gufo, &launch.args, warnings, port, api_key)
            .await
    }
}
