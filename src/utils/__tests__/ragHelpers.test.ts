import { describe, expect, it } from 'vitest';
import { formatRagImportFeedback } from '../ragHelpers';
import { RagImportResult } from '../../types';

describe('ragHelpers', () => {
  it('formats incremental no-change sync cleanly', () => {
    const res: RagImportResult = {
      imported_docs: 0,
      replaced_docs: 0,
      added_chunks: 0,
      embedded_chunks: 0,
      skipped_files: 0,
      errors: [],
      embedding_warning: null,
      unchanged_docs: 12,
      removed_docs: 0,
    };
    const fb = formatRagImportFeedback(res, '增量同步');
    expect(fb.type).toBe('success');
    expect(fb.message).toContain('所有 12 份檔案皆為最新');
    expect(fb.details[0]).toContain('mtime/SHA-256');
  });

  it('formats import with replacements, removals, and capped errors', () => {
    const res: RagImportResult = {
      imported_docs: 3,
      replaced_docs: 1,
      added_chunks: 18,
      embedded_chunks: 18,
      skipped_files: 2,
      errors: Array.from({ length: 10 }, (_, i) => ({
        file: `bad-${i}.pdf`,
        reason: 'encrypted',
      })),
      embedding_warning: null,
      unchanged_docs: 4,
      removed_docs: 2,
    };
    const fb = formatRagImportFeedback(res, '資料夾同步');
    expect(fb.type).toBe('success');
    expect(fb.message).toContain('匯入 3 份文件');
    expect(fb.message).toContain('移除 2 份已刪除文件');
    expect(fb.details).toContain('...另有 2 個檔案錯誤');
  });
});
