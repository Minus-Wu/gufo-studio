//! 在「模型根目錄」設定與執行檔旁的 `models` 中尋找模型。

use std::path::{Path, PathBuf};

use super::GufoManager;

/// 執行檔旁的模型目錄；找到時保留相對路徑，整個資料夾搬移後仍可使用。
const PORTABLE_MODELS_DIR: &str = "models";

/// 模型根目錄下常見的分類資料夾，依序尋找，不遞迴掃描。
const MODEL_SUBDIRS: [&str; 7] = [
    "",
    "GGUF",
    "Diffusers",
    "Safetensors",
    "Embedding",
    "Reranker",
    r"GGUF\gufo-models",
];

/// `relative`（例如 `Qwen3-Reranker-0.6B`）所有可能的位置，模型根目錄優先。
pub(super) fn model_candidates(models_root: &str, relative: &str) -> Vec<PathBuf> {
    let root = models_root.trim();
    let mut paths: Vec<PathBuf> = Vec::new();
    if !root.is_empty() {
        paths.extend(MODEL_SUBDIRS.iter().map(|sub| Path::new(root).join(sub).join(relative)));
    }
    paths.push(Path::new(PORTABLE_MODELS_DIR).join(relative));
    paths
}

/// 依 `names` 的順序回傳第一個存在的模型路徑。
pub fn find_local_model(models_root: &str, names: &[String]) -> Option<String> {
    names
        .iter()
        .flat_map(|name| model_candidates(models_root, name))
        .find(|path| GufoManager::resolve_path(&path.to_string_lossy()).exists())
        .map(|path| path.to_string_lossy().into_owned())
}
