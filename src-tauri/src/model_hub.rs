use crate::gufo_manager::{GufoManager, GufoServerConfig, now_unix_millis};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncReadExt;
use tokio::sync::{Mutex, oneshot};

const LIST_TIMEOUT: Duration = Duration::from_secs(30);
const DIAGNOSE_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_TARGET_LEN: usize = 256;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all(deserialize = "camelCase"))]
pub struct HubComponent {
    pub role: String,
    pub option: String,
    pub install: String,
    pub source: String,
    pub bytes: u64,
    pub installed: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all(deserialize = "camelCase"))]
pub struct HubModel {
    pub id: String,
    pub extension: String,
    pub description: String,
    pub status: String,
    pub downloadable: bool,
    pub extension_status: String,
    pub extension_version: String,
    pub provider: String,
    pub license: String,
    pub default_bytes: u64,
    pub components: Vec<HubComponent>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all(deserialize = "camelCase"))]
pub struct ModelListResult {
    pub store: String,
    pub problems: Vec<serde_json::Value>,
    pub models: Vec<HubModel>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all(deserialize = "camelCase"))]
pub struct HubExtension {
    pub name: String,
    pub version: String,
    pub description: String,
    pub builtin: bool,
    pub installed: bool,
    pub status: String,
    pub newest: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all(deserialize = "camelCase"))]
pub struct ExtensionListResult {
    pub build_id: String,
    pub store: String,
    pub registry: String,
    pub registry_error: String,
    pub extensions: Vec<HubExtension>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HubAction {
    ModelInstall,
    ModelRemove,
    ModelUpdate,
    ModelVerify,
    ExtensionInstall,
    ExtensionUpdate,
    ExtensionRemove,
}

#[derive(Debug, Clone, Serialize)]
pub struct HubLogEvent {
    pub task_id: String,
    pub line: String,
    pub stream: &'static str,
}

#[derive(Debug, Clone, Serialize)]
pub struct HubDoneEvent {
    pub task_id: String,
    pub success: bool,
    pub exit_code: Option<i32>,
    pub cancelled: bool,
}

struct RunningTask {
    #[allow(dead_code)]
    task_id: String,
    cancel_tx: Option<oneshot::Sender<()>>,
    cancelled: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct ModelHub {
    running: Arc<Mutex<Option<RunningTask>>>,
}

fn slice_from_first_json_object(raw: &str) -> Option<&str> {
    raw.find('{').map(|idx| &raw[idx..])
}

pub fn parse_model_list_json(raw: &str) -> Result<ModelListResult, String> {
    let json_slice = slice_from_first_json_object(raw)
        .ok_or_else(|| format!("無法在 gufo model list --json 輸出中找到 JSON 物件：{}", raw.trim()))?;
    serde_json::from_str::<ModelListResult>(json_slice)
        .map_err(|e| format!("解析 gufo model list JSON 失敗：{}", e))
}

pub fn parse_extension_list_json(raw: &str) -> Result<ExtensionListResult, String> {
    let json_slice = slice_from_first_json_object(raw).ok_or_else(|| {
        format!(
            "無法在 gufo extension list --json 輸出中找到 JSON 物件：{}",
            raw.trim()
        )
    })?;
    serde_json::from_str::<ExtensionListResult>(json_slice)
        .map_err(|e| format!("解析 gufo extension list JSON 失敗：{}", e))
}

pub fn validate_hub_target(s: &str) -> Result<(), String> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Err("目標識別名稱不可為空白".to_string());
    }
    if trimmed.len() > MAX_TARGET_LEN {
        return Err(format!("目標識別名稱長度不可超過 {} 字元", MAX_TARGET_LEN));
    }
    if trimmed.starts_with('-') {
        return Err("目標識別名稱不可由 `-` 開頭".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '@' | ':' | '+' | '-'))
    {
        return Err("目標識別名稱包含不允許的字元（僅允許英數字與 . _ / @ : + -）".to_string());
    }
    Ok(())
}

pub fn build_hub_args(action: HubAction, target: Option<&str>) -> Result<Vec<String>, String> {
    let trimmed_target = target.map(str::trim).filter(|s| !s.is_empty());

    match action {
        HubAction::ModelInstall => {
            let t = trimmed_target.ok_or_else(|| "安裝模型必須指定模型 ID 或儲存庫".to_string())?;
            validate_hub_target(t)?;
            Ok(vec!["model".into(), "install".into(), t.into()])
        }
        HubAction::ModelRemove => {
            let t = trimmed_target.ok_or_else(|| "移除模型必須指定模型 ID".to_string())?;
            validate_hub_target(t)?;
            Ok(vec!["model".into(), "remove".into(), t.into()])
        }
        HubAction::ModelUpdate => {
            let mut args = vec!["model".into(), "update".into()];
            if let Some(t) = trimmed_target {
                validate_hub_target(t)?;
                args.push(t.into());
            }
            Ok(args)
        }
        HubAction::ModelVerify => {
            let mut args = vec!["model".into(), "verify".into()];
            if let Some(t) = trimmed_target {
                validate_hub_target(t)?;
                args.push(t.into());
            }
            Ok(args)
        }
        HubAction::ExtensionInstall => {
            let t = trimmed_target.ok_or_else(|| "安裝擴充必須指定來源或名稱".to_string())?;
            validate_hub_target(t)?;
            Ok(vec!["extension".into(), "install".into(), t.into()])
        }
        HubAction::ExtensionUpdate => {
            if trimmed_target.is_some() {
                return Err("更新全部擴充 (extension update) 不接受個別目標參數".to_string());
            }
            Ok(vec!["extension".into(), "update".into()])
        }
        HubAction::ExtensionRemove => {
            let t = trimmed_target.ok_or_else(|| "移除擴充必須指定擴充名稱".to_string())?;
            validate_hub_target(t)?;
            Ok(vec!["extension".into(), "remove".into(), t.into()])
        }
    }
}

fn validate_diagnose_section(section: &str) -> Result<&str, String> {
    let trimmed = section.trim();
    match trimmed {
        "all" | "inventory" | "platform" | "gpu" | "npu" | "extensions" => Ok(trimmed),
        _ => Err(format!(
            "不支援的診斷區段 `{}`（僅支援 all, inventory, platform, gpu, npu, extensions）",
            trimmed
        )),
    }
}

/// 下載前先建立自訂的模型庫目錄，磁碟不存在或無法寫入時才能說明原因。
async fn ensure_model_store(cfg: &GufoServerConfig) -> Result<(), String> {
    let Some(dir) = GufoManager::model_store_dir(cfg) else {
        return Ok(());
    };
    tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("無法建立模型庫目錄 {}：{}", dir.display(), e))
    })
    .await
    .map_err(|e| e.to_string())?
}

async fn run_json_command(
    gufo: &Path,
    cfg: &GufoServerConfig,
    args: &[&str],
    timeout: Duration,
    label: &str,
) -> Result<(String, String, bool), String> {
    let output = tokio::time::timeout(timeout, GufoManager::gufo_command(gufo, cfg).args(args).output())
        .await
        .map_err(|_| format!("執行 {} 逾時", label))?
        .map_err(|e| format!("無法執行 {}：{}", label, e))?;

    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    Ok((stdout, stderr, output.status.success()))
}

fn spawn_stream_reader<R>(
    app: AppHandle,
    task_id: String,
    stream_name: &'static str,
    mut reader: R,
) -> tokio::task::JoinHandle<()>
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        let mut buf = [0u8; 2048];
        let mut line_buf: Vec<u8> = Vec::with_capacity(256);

        let emit_line = |raw_bytes: &[u8]| {
            let decoded = String::from_utf8_lossy(raw_bytes);
            let trimmed = decoded.trim();
            if !trimmed.is_empty() {
                let _ = app.emit(
                    "gufo-hub-log",
                    HubLogEvent {
                        task_id: task_id.clone(),
                        line: trimmed.to_string(),
                        stream: stream_name,
                    },
                );
            }
        };

        loop {
            match reader.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    for &byte in &buf[..n] {
                        if byte == b'\r' || byte == b'\n' {
                            if !line_buf.is_empty() {
                                emit_line(&line_buf);
                                line_buf.clear();
                            }
                        } else {
                            line_buf.push(byte);
                        }
                    }
                }
            }
        }
        if !line_buf.is_empty() {
            emit_line(&line_buf);
        }
    })
}

impl ModelHub {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn list_models(&self, gufo: &Path, cfg: &GufoServerConfig) -> Result<ModelListResult, String> {
        let (stdout, stderr, ok) =
            run_json_command(gufo, cfg, &["model", "list", "--json"], LIST_TIMEOUT, "gufo model list").await?;
        if !ok && stdout.trim().is_empty() {
            return Err(format!("gufo model list 失敗：{}", stderr.trim()));
        }
        parse_model_list_json(&stdout).map_err(|e| {
            if stderr.trim().is_empty() {
                e
            } else {
                format!("{} ({})", e, stderr.trim())
            }
        })
    }

    pub async fn list_extensions(
        &self,
        gufo: &Path,
        cfg: &GufoServerConfig,
    ) -> Result<ExtensionListResult, String> {
        let (stdout, stderr, ok) = run_json_command(
            gufo,
            cfg,
            &["extension", "list", "--json"],
            LIST_TIMEOUT,
            "gufo extension list",
        )
        .await?;
        if !ok && stdout.trim().is_empty() {
            return Err(format!("gufo extension list 失敗：{}", stderr.trim()));
        }
        parse_extension_list_json(&stdout).map_err(|e| {
            if stderr.trim().is_empty() {
                e
            } else {
                format!("{} ({})", e, stderr.trim())
            }
        })
    }

    pub async fn diagnose(
        &self,
        gufo: &Path,
        cfg: &GufoServerConfig,
        section: &str,
    ) -> Result<serde_json::Value, String> {
        let clean_section = validate_diagnose_section(section)?;
        let (stdout, stderr, _ok) = run_json_command(
            gufo,
            cfg,
            &["diagnose", "--json", "--section", clean_section],
            DIAGNOSE_TIMEOUT,
            "gufo diagnose",
        )
        .await?;

        if let Some(json_slice) = slice_from_first_json_object(&stdout)
            && let Ok(val) = serde_json::from_str::<serde_json::Value>(json_slice)
        {
            return Ok(val);
        }

        let combined = if stderr.trim().is_empty() {
            stdout.trim().to_string()
        } else if stdout.trim().is_empty() {
            stderr.trim().to_string()
        } else {
            format!("{}\n{}", stdout.trim_end(), stderr.trim_end())
        };
        Ok(serde_json::json!({ "raw": combined }))
    }

    pub async fn is_running(&self) -> bool {
        self.running.lock().await.is_some()
    }

    pub async fn start_task(
        &self,
        app: AppHandle,
        gufo: &Path,
        cfg: &GufoServerConfig,
        action: HubAction,
        target: Option<String>,
    ) -> Result<String, String> {
        let args = build_hub_args(action, target.as_deref())?;
        let mut guard = self.running.lock().await;
        if guard.is_some() {
            return Err("已有模型庫任務執行中".to_string());
        }
        if action == HubAction::ModelInstall {
            ensure_model_store(cfg).await?;
        }

        let task_id = format!("hub-{}", now_unix_millis());
        let mut child = GufoManager::gufo_command(gufo, cfg)
            .args(&args)
            .spawn()
            .map_err(|e| format!("無法啟動 Gufo 模型庫任務：{}", e))?;

        let stdout_handle = child
            .stdout
            .take()
            .map(|r| spawn_stream_reader(app.clone(), task_id.clone(), "stdout", r));
        let stderr_handle = child
            .stderr
            .take()
            .map(|r| spawn_stream_reader(app.clone(), task_id.clone(), "stderr", r));

        let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
        let cancelled = Arc::new(AtomicBool::new(false));

        *guard = Some(RunningTask {
            task_id: task_id.clone(),
            cancel_tx: Some(cancel_tx),
            cancelled: cancelled.clone(),
        });
        drop(guard);

        let running_ref = self.running.clone();
        let watcher_task_id = task_id.clone();
        tokio::spawn(async move {
            let status = tokio::select! {
                res = child.wait() => res.ok(),
                _ = &mut cancel_rx => {
                    cancelled.store(true, Ordering::SeqCst);
                    let _ = child.kill().await;
                    child.wait().await.ok()
                }
            };

            if let Some(h) = stdout_handle {
                let _ = h.await;
            }
            if let Some(h) = stderr_handle {
                let _ = h.await;
            }

            {
                let mut g = running_ref.lock().await;
                *g = None;
            }

            let was_cancelled = cancelled.load(Ordering::SeqCst);
            let exit_code = status.and_then(|s| s.code());
            let success = !was_cancelled && status.map(|s| s.success()).unwrap_or(false);

            let _ = app.emit(
                "gufo-hub-done",
                HubDoneEvent {
                    task_id: watcher_task_id,
                    success,
                    exit_code,
                    cancelled: was_cancelled,
                },
            );
        });

        Ok(task_id)
    }

    pub async fn cancel_task(&self) -> Result<bool, String> {
        let mut guard = self.running.lock().await;
        if let Some(task) = guard.as_mut() {
            task.cancelled.store(true, Ordering::SeqCst);
            if let Some(tx) = task.cancel_tx.take() {
                let _ = tx.send(());
            }
            Ok(true)
        } else {
            Ok(false)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_MODELS_JSON: &str = r#"{"store":"C:\\Users\\test\\AppData\\Local\\gufo\\models","problems":[],"models":[{"id":"embeddinggemma-2","extension":"embedding_gemma2","description":"EmbeddingGemma 2, BF16 safetensors","status":"available","downloadable":true,"extensionStatus":"built-in","extensionVersion":"0.1.0","provider":"embeddinggemma-2","license":"apache-2.0","defaultBytes":1525810123,"components":[{"role":"weights","option":"--model","install":"required","source":"google/embeddinggemma-2@914f7f89142e33e77833254d9c9b90c3cef7303b","bytes":1525810123,"installed":false}]},{"id":"flash-next-q4","extension":"qwen38_flash_next","description":"Qwen3.8 Flash-Next, UD-Q4_K_XL GGUF","status":"installed","downloadable":true,"extensionStatus":"built-in","extensionVersion":"0.1.0","provider":"flash-next-q4","license":"qwen-community-1.0","defaultBytes":112604322426,"components":[{"role":"weights","option":"--model","install":"required","source":"unsloth/Qwen3.8-Flash-Next-GGUF@d96201","bytes":111334654778,"installed":true},{"role":"mtp","option":"--mtp-model","install":"optional","source":"unsloth/Qwen3.8-Flash-Next-GGUF@d96201","bytes":2786568256,"installed":false}]}]}"#;

    const SAMPLE_EXTENSIONS_JSON: &str = r#"{"buildId":"34663078721e005a","store":"C:\\Users\\test\\AppData\\Local\\gufo\\extensions","registry":"https://raw.githubusercontent.com/gufo-org/gufo-extension/main/index.json","registryError":"","extensions":[{"name":"ace_step","version":"","description":"ACE-Step 1.5 XL music generation","builtin":false,"installed":false,"status":"","newest":"0.1.0","reason":""},{"name":"clef2","version":"","description":"Cloudflare's Clef-2 decision model","builtin":false,"installed":false,"status":"","newest":"","reason":"no reviewed clef2 release supports windows and extension API 0.3.67"},{"name":"embedding_gemma2","version":"0.1.0","description":"","builtin":true,"installed":false,"status":"","newest":"","reason":""}]}"#;

    #[test]
    fn test_parse_model_list_json_and_noise_prefix() {
        let parsed = parse_model_list_json(SAMPLE_MODELS_JSON).unwrap();
        assert_eq!(parsed.store, r"C:\Users\test\AppData\Local\gufo\models");
        assert_eq!(parsed.models.len(), 2);
        assert_eq!(parsed.models[0].id, "embeddinggemma-2");
        assert_eq!(parsed.models[0].default_bytes, 1_525_810_123);
        assert_eq!(parsed.models[0].extension_status, "built-in");
        assert_eq!(parsed.models[0].components.len(), 1);
        assert!(!parsed.models[0].components[0].installed);
        assert_eq!(parsed.models[1].status, "installed");
        assert!(parsed.models[1].components[0].installed);

        let noisy = format!("[INFO] loading model store...\nwarning: something\n{}", SAMPLE_MODELS_JSON);
        let parsed_noisy = parse_model_list_json(&noisy).unwrap();
        assert_eq!(parsed_noisy.models.len(), 2);

        assert!(parse_model_list_json("no json here").is_err());
    }

    #[test]
    fn test_parse_extension_list_json_and_noise_prefix() {
        let parsed = parse_extension_list_json(SAMPLE_EXTENSIONS_JSON).unwrap();
        assert_eq!(parsed.build_id, "34663078721e005a");
        assert_eq!(parsed.extensions.len(), 3);
        assert_eq!(parsed.extensions[0].name, "ace_step");
        assert_eq!(parsed.extensions[0].newest, "0.1.0");
        assert_eq!(parsed.extensions[1].reason, "no reviewed clef2 release supports windows and extension API 0.3.67");
        assert!(parsed.extensions[2].builtin);

        let noisy = format!("fetching registry index...\n{}", SAMPLE_EXTENSIONS_JSON);
        let parsed_noisy = parse_extension_list_json(&noisy).unwrap();
        assert_eq!(parsed_noisy.extensions.len(), 3);
    }

    #[test]
    fn test_validate_hub_target() {
        for valid in [
            "embeddinggemma-2",
            "loom-fun/x",
            "name@0.1.0",
            "https://github.com/org/repo.git@abc+123",
            "qwen3-reranker-0.6b",
        ] {
            assert!(validate_hub_target(valid).is_ok(), "expected valid: {}", valid);
        }

        let too_long = "a".repeat(257);
        for invalid in ["", "   ", "--evil", "-flag", "bad target", "a;rm", "x&y", &too_long] {
            assert!(validate_hub_target(invalid).is_err(), "expected invalid: {}", invalid);
        }
    }

    #[test]
    fn test_build_hub_args_all_actions() {
        assert_eq!(
            build_hub_args(HubAction::ModelInstall, Some("embeddinggemma-2")).unwrap(),
            vec!["model", "install", "embeddinggemma-2"]
        );
        assert!(build_hub_args(HubAction::ModelInstall, None).is_err());
        assert!(build_hub_args(HubAction::ModelInstall, Some("  ")).is_err());

        assert_eq!(
            build_hub_args(HubAction::ModelRemove, Some("qwen3-reranker-0.6b")).unwrap(),
            vec!["model", "remove", "qwen3-reranker-0.6b"]
        );
        assert!(build_hub_args(HubAction::ModelRemove, None).is_err());

        assert_eq!(
            build_hub_args(HubAction::ModelUpdate, None).unwrap(),
            vec!["model", "update"]
        );
        assert_eq!(
            build_hub_args(HubAction::ModelUpdate, Some("embeddinggemma-2")).unwrap(),
            vec!["model", "update", "embeddinggemma-2"]
        );

        assert_eq!(
            build_hub_args(HubAction::ModelVerify, None).unwrap(),
            vec!["model", "verify"]
        );
        assert_eq!(
            build_hub_args(HubAction::ModelVerify, Some("flash-next-q4")).unwrap(),
            vec!["model", "verify", "flash-next-q4"]
        );

        assert_eq!(
            build_hub_args(HubAction::ExtensionInstall, Some("ace_step@0.1.0")).unwrap(),
            vec!["extension", "install", "ace_step@0.1.0"]
        );
        assert!(build_hub_args(HubAction::ExtensionInstall, None).is_err());

        assert_eq!(
            build_hub_args(HubAction::ExtensionUpdate, None).unwrap(),
            vec!["extension", "update"]
        );
        assert!(build_hub_args(HubAction::ExtensionUpdate, Some("ace_step")).is_err());

        assert_eq!(
            build_hub_args(HubAction::ExtensionRemove, Some("ace_step")).unwrap(),
            vec!["extension", "remove", "ace_step"]
        );
        assert!(build_hub_args(HubAction::ExtensionRemove, None).is_err());
    }

    #[tokio::test]
    #[ignore]
    async fn smoke_live_gufo_model_and_extension_list() {
        let bin = std::env::var("GUFO_BIN")
            .unwrap_or_else(|_| r"D:\Agents\gufo-v0.40.0\gufo.exe".to_string());
        let path = Path::new(&bin);
        assert!(path.exists(), "gufo binary not found at {}", bin);

        let hub = ModelHub::new();
        let store = std::env::temp_dir().join("gufo studio smoke store");
        let cfg = GufoServerConfig {
            model_store_dir: store.to_string_lossy().to_string(),
            ..Default::default()
        };
        let models = hub.list_models(path, &cfg).await.expect("list_models");
        assert!(!models.models.is_empty(), "models should not be empty");
        assert_eq!(Path::new(&models.store), store);
        let exts = hub.list_extensions(path, &cfg).await.expect("list_extensions");
        assert!(!exts.extensions.is_empty(), "extensions should not be empty");
    }
}
