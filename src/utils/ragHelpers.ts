import { RagImportResult } from '../types';

export const RAG_SUPPORTED_FORMATS_HINT =
  '支援 PDF、DOCX、XLSX、PPTX、HTML、Markdown、CSV/JSON 與各類程式碼檔案；採用 SQLite + FTS5 混合檢索並支援 SHA-256 增量同步。';

export interface RagFeedbackMessage {
  type: 'success' | 'error';
  message: string;
  details: string[];
}

/** 將後端 RagImportResult 整理為友善的繁體中文操作回饋 */
export function formatRagImportFeedback(
  res: RagImportResult,
  label: string
): RagFeedbackMessage {
  const details: string[] = [];
  if (res.replaced_docs > 0) {
    details.push(`已更新取代 ${res.replaced_docs} 份異動檔案`);
  }
  if ((res.unchanged_docs ?? 0) > 0) {
    details.push(`略過 ${res.unchanged_docs} 份內容未變動檔案（mtime/SHA-256 增量比對）`);
  }
  if ((res.removed_docs ?? 0) > 0) {
    details.push(`清理 ${res.removed_docs} 份磁碟已刪除檔案`);
  }
  if (res.skipped_files > 0) {
    details.push(`略過 ${res.skipped_files} 個非支援格式或超出上限檔案`);
  }
  if (res.embedding_warning) {
    details.push(res.embedding_warning);
  }
  for (const err of res.errors.slice(0, 8)) {
    details.push(`❌ ${err.file}：${err.reason}`);
  }
  if (res.errors.length > 8) {
    details.push(`...另有 ${res.errors.length - 8} 個檔案錯誤`);
  }

  const unchanged = res.unchanged_docs ?? 0;
  const removed = res.removed_docs ?? 0;
  const noChanges =
    res.imported_docs === 0 && unchanged > 0 && removed === 0 && res.errors.length === 0;

  if (noChanges) {
    return {
      type: 'success',
      message: `${label}：所有 ${unchanged} 份檔案皆為最新，無需重新索引`,
      details,
    };
  }

  const parts: string[] = [];
  if (res.imported_docs > 0) {
    parts.push(
      `匯入 ${res.imported_docs} 份文件，產生 ${res.added_chunks} 個切片${
        res.embedded_chunks > 0 ? `（已完成 ${res.embedded_chunks} 個向量化）` : ''
      }`
    );
  }
  if (removed > 0) {
    parts.push(`移除 ${removed} 份已刪除文件`);
  }
  if (parts.length === 0) {
    parts.push(`匯入 0 份文件（${res.errors.length} 筆錯誤）`);
  }

  const ok = res.imported_docs > 0 || removed > 0;
  return {
    type: ok ? 'success' : 'error',
    message: `${label}：${parts.join('，')}`,
    details,
  };
}
