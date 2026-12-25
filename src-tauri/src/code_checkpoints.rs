//! 程式碼工作區變更快照與一鍵回復模組。
//!
//! 所有快照集中儲存在程式資料目錄下的 `gufo-checkpoints/<ws_hash>/`，
//! 不會在使⽤者的 Repo 目錄內建立任何檔案，也不會污染 `git status`。

use crate::code_workspace::{
    MAX_READ_BYTES, canonicalize_workspace_root, compute_unified_diff, resolve_writable_path,
};
use crate::config_file;
use crate::gufo_manager::{GufoManager, now_unix_millis};
use crate::rag_parser::compute_sha256_hex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_CHECKPOINTS_PER_WORKSPACE: usize = 30;
static CP_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_checkpoint_id() -> String {
    let seq = CP_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("cp_{}_{}", now_unix_millis(), seq)
}

fn is_valid_checkpoint_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn workspace_hash(canonical_root: &Path) -> String {
    let norm = canonical_root
        .to_string_lossy()
        .replace('\\', "/")
        .to_lowercase();
    compute_sha256_hex(norm.as_bytes())[..16].to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckpointFileEntry {
    path: String,
    existed: bool,
    original_content: Option<String>,
    original_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredCheckpoint {
    id: String,
    label: String,
    source: String,
    created_at: u64,
    files: Vec<CheckpointFileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointFileMeta {
    pub path: String,
    pub existed: bool,
    pub original_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCheckpointSummary {
    pub id: String,
    pub label: String,
    pub source: String,
    pub created_at: u64,
    pub file_count: usize,
    pub files: Vec<CheckpointFileMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCheckpointRestorePreview {
    pub path: String,
    /// `"restore"` | `"delete"` | `"unchanged"`
    pub action: String,
    pub diff: String,
    pub added_lines: usize,
    pub removed_lines: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCheckpointRestoreResult {
    pub restored_files: usize,
    pub deleted_files: usize,
    pub unchanged_files: usize,
    pub backup_checkpoint_id: Option<String>,
}

fn to_summary(cp: &StoredCheckpoint) -> CodeCheckpointSummary {
    CodeCheckpointSummary {
        id: cp.id.clone(),
        label: cp.label.clone(),
        source: cp.source.clone(),
        created_at: cp.created_at,
        file_count: cp.files.len(),
        files: cp
            .files
            .iter()
            .map(|f| CheckpointFileMeta {
                path: f.path.clone(),
                existed: f.existed,
                original_bytes: f.original_bytes,
            })
            .collect(),
    }
}

fn capture_file_entry(root: &Path, raw_path: &str) -> Result<CheckpointFileEntry, String> {
    let (abs_path, rel_path) = resolve_writable_path(root, raw_path)?;
    if !abs_path.exists() {
        return Ok(CheckpointFileEntry {
            path: rel_path,
            existed: false,
            original_content: None,
            original_bytes: 0,
        });
    }
    if !abs_path.is_file() {
        return Err(format!("無法為目錄建立快照：{}", rel_path));
    }
    let meta = fs::metadata(&abs_path).map_err(|e| format!("讀取檔案資訊失敗：{}", e))?;
    if meta.len() > MAX_READ_BYTES {
        return Err(format!(
            "檔案「{}」過大（{} bytes），超過快照單檔上限",
            rel_path,
            meta.len()
        ));
    }
    let bytes = fs::read(&abs_path).map_err(|e| format!("讀取檔案失敗：{}", e))?;
    if bytes[..bytes.len().min(8192)].contains(&0) {
        return Err(format!("檔案「{}」為二進位格式，無法建立文字快照", rel_path));
    }
    let content = String::from_utf8(bytes)
        .map_err(|_| format!("檔案「{}」不是有效 UTF-8，無法建立文字快照", rel_path))?;
    let original_bytes = content.len();
    Ok(CheckpointFileEntry {
        path: rel_path,
        existed: true,
        original_content: Some(content),
        original_bytes,
    })
}

fn compute_entry_preview(
    root: &Path,
    entry: &CheckpointFileEntry,
) -> Result<CodeCheckpointRestorePreview, String> {
    let (abs_path, rel) = resolve_writable_path(root, &entry.path)?;
    let exists_now = abs_path.exists();

    if !entry.existed {
        if !exists_now {
            return Ok(CodeCheckpointRestorePreview {
                path: rel,
                action: "unchanged".to_string(),
                diff: String::new(),
                added_lines: 0,
                removed_lines: 0,
            });
        }
        let current = fs::read_to_string(&abs_path).unwrap_or_default();
        let (diff, added_lines, removed_lines) = compute_unified_diff(&rel, &current, "");
        return Ok(CodeCheckpointRestorePreview {
            path: rel,
            action: "delete".to_string(),
            diff,
            added_lines,
            removed_lines,
        });
    }

    let target_content = entry.original_content.as_deref().unwrap_or("");
    if !exists_now {
        let (diff, added_lines, removed_lines) = compute_unified_diff(&rel, "", target_content);
        return Ok(CodeCheckpointRestorePreview {
            path: rel,
            action: "restore".to_string(),
            diff,
            added_lines,
            removed_lines,
        });
    }

    let current = fs::read_to_string(&abs_path)
        .map_err(|e| format!("讀取目前檔案「{}」失敗：{}", rel, e))?;
    if current == target_content {
        return Ok(CodeCheckpointRestorePreview {
            path: rel,
            action: "unchanged".to_string(),
            diff: String::new(),
            added_lines: 0,
            removed_lines: 0,
        });
    }
    let (diff, added_lines, removed_lines) = compute_unified_diff(&rel, &current, target_content);
    Ok(CodeCheckpointRestorePreview {
        path: rel,
        action: "restore".to_string(),
        diff,
        added_lines,
        removed_lines,
    })
}

pub struct CodeCheckpointStore {
    base_dir: PathBuf,
    lock: Mutex<()>,
}

impl Default for CodeCheckpointStore {
    fn default() -> Self {
        Self::new()
    }
}

impl CodeCheckpointStore {
    pub fn new() -> Self {
        Self::with_base_dir(GufoManager::app_base_dir().join("gufo-checkpoints"))
    }

    pub fn with_base_dir(base_dir: PathBuf) -> Self {
        Self {
            base_dir,
            lock: Mutex::new(()),
        }
    }

    fn ws_dir(&self, canonical_root: &Path) -> PathBuf {
        self.base_dir.join(workspace_hash(canonical_root))
    }

    fn checkpoint_path(&self, canonical_root: &Path, checkpoint_id: &str) -> Result<PathBuf, String> {
        if !is_valid_checkpoint_id(checkpoint_id) {
            return Err("無效的快照 ID".to_string());
        }
        Ok(self.ws_dir(canonical_root).join(format!("{}.json", checkpoint_id)))
    }

    fn read_stored(&self, canonical_root: &Path, checkpoint_id: &str) -> Result<StoredCheckpoint, String> {
        let path = self.checkpoint_path(canonical_root, checkpoint_id)?;
        if !path.exists() {
            return Err("找不到指定的快照紀錄".to_string());
        }
        let raw = fs::read_to_string(&path).map_err(|e| format!("讀取快照失敗：{}", e))?;
        serde_json::from_str::<StoredCheckpoint>(&raw)
            .map_err(|e| format!("解析快照資料失敗：{}", e))
    }

    fn list_stored_sorted(&self, canonical_root: &Path) -> Vec<(PathBuf, StoredCheckpoint)> {
        let dir = self.ws_dir(canonical_root);
        let Ok(read_dir) = fs::read_dir(&dir) else {
            return Vec::new();
        };
        let mut items = Vec::new();
        for entry in read_dir.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(cp) = serde_json::from_str::<StoredCheckpoint>(&raw) else {
                continue;
            };
            items.push((path, cp));
        }
        items.sort_by(|a, b| {
            b.1.created_at
                .cmp(&a.1.created_at)
                .then_with(|| b.1.id.cmp(&a.1.id))
        });
        items
    }

    fn prune_old(&self, canonical_root: &Path) {
        let items = self.list_stored_sorted(canonical_root);
        if items.len() <= MAX_CHECKPOINTS_PER_WORKSPACE {
            return;
        }
        for (path, _) in items.into_iter().skip(MAX_CHECKPOINTS_PER_WORKSPACE) {
            let _ = fs::remove_file(path);
        }
    }

    fn create_checkpoint_locked(
        &self,
        root: &Path,
        label: &str,
        source: &str,
        paths: &[String],
    ) -> Result<CodeCheckpointSummary, String> {
        let mut seen = HashSet::new();
        let mut files = Vec::new();
        for p in paths {
            let entry = capture_file_entry(root, p)?;
            if seen.insert(entry.path.clone()) {
                files.push(entry);
            }
        }
        if files.is_empty() {
            return Err("至少需要指定一個檔案才能建立快照".to_string());
        }

        let dir = self.ws_dir(root);
        fs::create_dir_all(&dir).map_err(|e| format!("建立快照目錄失敗：{}", e))?;

        let cp = StoredCheckpoint {
            id: next_checkpoint_id(),
            label: if label.trim().is_empty() {
                "工作區快照".to_string()
            } else {
                label.trim().to_string()
            },
            source: if source.trim().is_empty() {
                "manual".to_string()
            } else {
                source.trim().to_string()
            },
            created_at: now_unix_millis(),
            files,
        };

        let out_path = dir.join(format!("{}.json", cp.id));
        config_file::write_json_atomic(&out_path, &cp)?;
        self.prune_old(root);
        Ok(to_summary(&cp))
    }

    pub fn create_checkpoint(
        &self,
        workspace_root: &str,
        label: &str,
        source: &str,
        paths: &[String],
    ) -> Result<CodeCheckpointSummary, String> {
        let root = canonicalize_workspace_root(workspace_root)?;
        let _guard = self.lock.lock().map_err(|_| "快照儲存鎖定失敗".to_string())?;
        self.create_checkpoint_locked(&root, label, source, paths)
    }

    /// 將檔案修改前狀態追加至既有快照；若該路徑已記錄則保留最初狀態不覆蓋。
    pub fn append_file(
        &self,
        workspace_root: &str,
        checkpoint_id: &str,
        path: &str,
    ) -> Result<CodeCheckpointSummary, String> {
        let root = canonicalize_workspace_root(workspace_root)?;
        let _guard = self.lock.lock().map_err(|_| "快照儲存鎖定失敗".to_string())?;
        let cp_path = self.checkpoint_path(&root, checkpoint_id)?;
        let mut cp = self.read_stored(&root, checkpoint_id)?;
        let (_, norm_rel) = resolve_writable_path(&root, path)?;
        if !cp.files.iter().any(|f| f.path == norm_rel) {
            let entry = capture_file_entry(&root, &norm_rel)?;
            cp.files.push(entry);
            config_file::write_json_atomic(&cp_path, &cp)?;
        }
        Ok(to_summary(&cp))
    }

    pub fn list_checkpoints(
        &self,
        workspace_root: &str,
    ) -> Result<Vec<CodeCheckpointSummary>, String> {
        let root = canonicalize_workspace_root(workspace_root)?;
        let _guard = self.lock.lock().map_err(|_| "快照儲存鎖定失敗".to_string())?;
        Ok(self
            .list_stored_sorted(&root)
            .into_iter()
            .map(|(_, cp)| to_summary(&cp))
            .collect())
    }

    pub fn preview_restore(
        &self,
        workspace_root: &str,
        checkpoint_id: &str,
        path: Option<&str>,
    ) -> Result<Vec<CodeCheckpointRestorePreview>, String> {
        let root = canonicalize_workspace_root(workspace_root)?;
        let _guard = self.lock.lock().map_err(|_| "快照儲存鎖定失敗".to_string())?;
        let cp = self.read_stored(&root, checkpoint_id)?;
        let filter_rel = match path.map(str::trim).filter(|s| !s.is_empty()) {
            Some(p) => Some(resolve_writable_path(&root, p)?.1),
            None => None,
        };

        let mut previews = Vec::new();
        for entry in &cp.files {
            if filter_rel.as_deref().is_some_and(|target| target != entry.path) {
                continue;
            }
            previews.push(compute_entry_preview(&root, entry)?);
        }
        if filter_rel.is_some() && previews.is_empty() {
            return Err("此快照不包含指定的檔案".to_string());
        }
        Ok(previews)
    }

    pub fn restore_checkpoint(
        &self,
        workspace_root: &str,
        checkpoint_id: &str,
        path: Option<&str>,
        create_backup: bool,
    ) -> Result<CodeCheckpointRestoreResult, String> {
        let root = canonicalize_workspace_root(workspace_root)?;
        let _guard = self.lock.lock().map_err(|_| "快照儲存鎖定失敗".to_string())?;
        let cp = self.read_stored(&root, checkpoint_id)?;
        let filter_rel = match path.map(str::trim).filter(|s| !s.is_empty()) {
            Some(p) => Some(resolve_writable_path(&root, p)?.1),
            None => None,
        };

        let targets: Vec<&CheckpointFileEntry> = cp
            .files
            .iter()
            .filter(|entry| filter_rel.as_deref().is_none_or(|t| t == entry.path))
            .collect();
        if filter_rel.is_some() && targets.is_empty() {
            return Err("此快照不包含指定的檔案".to_string());
        }

        let mut changed_paths = Vec::new();
        let mut previews = Vec::new();
        for entry in &targets {
            let preview = compute_entry_preview(&root, entry)?;
            if preview.action != "unchanged" {
                changed_paths.push(entry.path.clone());
            }
            previews.push((entry, preview));
        }

        let backup_checkpoint_id = if create_backup && !changed_paths.is_empty() {
            let backup = self.create_checkpoint_locked(
                &root,
                &format!("回復前備份：{}", cp.label),
                "restore_backup",
                &changed_paths,
            )?;
            Some(backup.id)
        } else {
            None
        };

        let mut restored_files = 0usize;
        let mut deleted_files = 0usize;
        let mut unchanged_files = 0usize;

        for (entry, preview) in previews {
            match preview.action.as_str() {
                "restore" => {
                    let (abs_path, rel) = resolve_writable_path(&root, &entry.path)?;
                    if let Some(parent) = abs_path.parent() {
                        fs::create_dir_all(parent)
                            .map_err(|e| format!("建立目錄失敗：{}", e))?;
                    }
                    let content = entry.original_content.as_deref().unwrap_or("");
                    fs::write(&abs_path, content.as_bytes())
                        .map_err(|e| format!("回復檔案「{}」失敗：{}", rel, e))?;
                    restored_files += 1;
                }
                "delete" => {
                    let (abs_path, rel) = resolve_writable_path(&root, &entry.path)?;
                    if abs_path.exists() {
                        fs::remove_file(&abs_path)
                            .map_err(|e| format!("移除新增檔案「{}」失敗：{}", rel, e))?;
                    }
                    deleted_files += 1;
                }
                _ => unchanged_files += 1,
            }
        }

        Ok(CodeCheckpointRestoreResult {
            restored_files,
            deleted_files,
            unchanged_files,
            backup_checkpoint_id,
        })
    }

    pub fn delete_checkpoint(
        &self,
        workspace_root: &str,
        checkpoint_id: &str,
    ) -> Result<(), String> {
        let root = canonicalize_workspace_root(workspace_root)?;
        let _guard = self.lock.lock().map_err(|_| "快照儲存鎖定失敗".to_string())?;
        let cp_path = self.checkpoint_path(&root, checkpoint_id)?;
        if cp_path.exists() {
            fs::remove_file(&cp_path).map_err(|e| format!("刪除快照失敗：{}", e))?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dirs(name: &str) -> (PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!(
            "gufo_cp_test_{}_{}_{}",
            name,
            std::process::id(),
            now_unix_millis()
        ));
        let ws = base.join("ws");
        let store = base.join("store");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&store).unwrap();
        (ws, store)
    }

    #[test]
    fn creates_appends_without_overwriting_and_restores_with_backup() {
        let (ws, store_dir) = temp_dirs("full");
        let ws_str = ws.to_string_lossy().to_string();
        let store = CodeCheckpointStore::with_base_dir(store_dir.clone());

        fs::write(ws.join("a.ts"), "export const a = 1;\n").unwrap();

        let cp = store
            .create_checkpoint(&ws_str, "AI 修改", "agent", &["a.ts".into()])
            .unwrap();
        assert_eq!(cp.file_count, 1);

        // 模擬 AI 修改 a.ts 後又想追加 b.ts（不存在的新檔），且重複追加 a.ts 不可覆蓋原始內容
        fs::write(ws.join("a.ts"), "export const a = 2;\n").unwrap();
        store.append_file(&ws_str, &cp.id, "a.ts").unwrap();
        store.append_file(&ws_str, &cp.id, "b.ts").unwrap();
        fs::write(ws.join("b.ts"), "export const b = true;\n").unwrap();

        let previews = store.preview_restore(&ws_str, &cp.id, None).unwrap();
        assert_eq!(previews.len(), 2);
        assert_eq!(previews[0].action, "restore");
        assert_eq!(previews[1].action, "delete");

        // 單檔回復只還原 a.ts，不動 b.ts
        let single = store
            .restore_checkpoint(&ws_str, &cp.id, Some("a.ts"), false)
            .unwrap();
        assert_eq!(single.restored_files, 1);
        assert_eq!(
            fs::read_to_string(ws.join("a.ts")).unwrap(),
            "export const a = 1;\n"
        );
        assert!(ws.join("b.ts").exists());

        // 再次修改 a.ts 後執行整批回復並自動備份
        fs::write(ws.join("a.ts"), "export const a = 99;\n").unwrap();
        let res = store
            .restore_checkpoint(&ws_str, &cp.id, None, true)
            .unwrap();
        assert_eq!(res.restored_files, 1);
        assert_eq!(res.deleted_files, 1);
        assert!(res.backup_checkpoint_id.is_some());
        assert_eq!(
            fs::read_to_string(ws.join("a.ts")).unwrap(),
            "export const a = 1;\n"
        );
        assert!(!ws.join("b.ts").exists());

        let list = store.list_checkpoints(&ws_str).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].source, "restore_backup");

        store.delete_checkpoint(&ws_str, &cp.id).unwrap();
        assert_eq!(store.list_checkpoints(&ws_str).unwrap().len(), 1);

        let _ = fs::remove_dir_all(ws.parent().unwrap());
    }

    #[test]
    fn prunes_old_checkpoints_and_blocks_invalid_inputs() {
        let (ws, store_dir) = temp_dirs("prune");
        let ws_str = ws.to_string_lossy().to_string();
        let store = CodeCheckpointStore::with_base_dir(store_dir);
        fs::write(ws.join("file.txt"), "hello").unwrap();

        for i in 0..35 {
            store
                .create_checkpoint(&ws_str, &format!("cp {}", i), "manual", &["file.txt".into()])
                .unwrap();
        }
        assert_eq!(
            store.list_checkpoints(&ws_str).unwrap().len(),
            MAX_CHECKPOINTS_PER_WORKSPACE
        );

        assert!(store.preview_restore(&ws_str, "../evil", None).is_err());
        assert!(
            store
                .create_checkpoint(&ws_str, "bad", "manual", &["../outside.txt".into()])
                .is_err()
        );

        let _ = fs::remove_dir_all(ws.parent().unwrap());
    }
}
