import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  BookOpen,
  Plus,
  Trash2,
  FileUp,
  FolderUp,
  FileText,
  Search,
  Settings,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  Layers,
  X,
  Loader2,
  Eye,
  EyeOff,
  FolderSync,
  Unlink,
} from 'lucide-react';
import { formatRagImportFeedback, RAG_SUPPORTED_FORMATS_HINT } from '../utils/ragHelpers';
import {
  EmbeddingServerStatus,
  EmbeddingTestResult,
  KnowledgeBaseDetail,
  KnowledgeBaseSummary,
  RagChunkPreview,
  RagConfig,
  RagImportResult,
  RagReindexResult,
  RagSearchResponse,
  RerankServerStatus,
  RerankTestResult,
} from '../types';
import { RagSearchTab } from './rag/RagSearchTab';
import { RagSettingsTab } from './rag/RagSettingsTab';
import { useConfirm, useToast } from './ToastProvider';

interface RagViewProps {
  kbList: KnowledgeBaseSummary[];
  ragConfig: RagConfig;
  onKbsChanged: () => Promise<void>;
  onSaveConfig: (cfg: RagConfig) => Promise<void>;
  rerankStatus?: RerankServerStatus;
  rerankConfigPort?: number;
  rerankServedModel?: string;
  onOpenRerankConfig?: () => void;
  embeddingStatus?: EmbeddingServerStatus;
  embeddingConfigPort?: number;
  embeddingServedModel?: string;
  onOpenEmbeddingConfig?: () => void;
}

export const RagView: React.FC<RagViewProps> = ({
  kbList,
  ragConfig,
  onKbsChanged,
  onSaveConfig,
  rerankStatus,
  rerankConfigPort = 12226,
  rerankServedModel = 'Qwen3-Reranker-0.6B',
  onOpenRerankConfig,
  embeddingStatus,
  embeddingConfigPort = 12224,
  embeddingServedModel = 'EmbeddingGemma-2',
  onOpenEmbeddingConfig,
}) => {
  const toast = useToast();
  const confirm = useConfirm();
  const [subTab, setSubTab] = useState<'kbs' | 'search' | 'settings'>('kbs');
  const [selectedKbId, setSelectedKbId] = useState<string | null>(null);
  const [kbDetail, setKbDetail] = useState<KnowledgeBaseDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // 建立知識庫表單
  const [showCreateKb, setShowCreateKb] = useState(false);
  const [newKbName, setNewKbName] = useState('');
  const [newKbDesc, setNewKbDesc] = useState('');
  const [creatingKb, setCreatingKb] = useState(false);

  // 匯入 / 操作狀態
  const [importing, setImporting] = useState(false);
  const [syncingWatch, setSyncingWatch] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const [importFeedback, setImportFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
    details?: string[];
  } | null>(null);

  // 手動貼上文字表單
  const [showTextForm, setShowTextForm] = useState(false);
  const [noteTitle, setNoteTitle] = useState('');
  const [noteContent, setNoteContent] = useState('');

  // 切片預覽
  const [previewDocName, setPreviewDocName] = useState<string | null>(null);
  const [previewChunks, setPreviewChunks] = useState<RagChunkPreview[]>([]);

  // 檢索測試
  const [testKbIds, setTestKbIds] = useState<string[]>([]);
  const [testQuery, setTestQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchResult, setSearchResult] = useState<RagSearchResponse | null>(null);

  // 設定表單
  const [cfgForm, setCfgForm] = useState<RagConfig>(ragConfig);
  const [showEmbedKey, setShowEmbedKey] = useState(false);
  const [showRerankKey, setShowRerankKey] = useState(false);
  const [savingCfg, setSavingCfg] = useState(false);
  const [savedCfgOk, setSavedCfgOk] = useState(false);
  const [testingEmbed, setTestingEmbed] = useState(false);
  const [embedTestResult, setEmbedTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [testingRerank, setTestingRerank] = useState(false);
  const [rerankTestResult, setRerankTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  useEffect(() => {
    setCfgForm(ragConfig);
  }, [ragConfig]);

  // 自動選中第一個知識庫，或同步刪除後的選取狀態
  useEffect(() => {
    if (kbList.length === 0) {
      setSelectedKbId(null);
      setKbDetail(null);
      setTestKbIds([]);
      return;
    }
    if (!selectedKbId || !kbList.some((k) => k.id === selectedKbId)) {
      setSelectedKbId(kbList[0].id);
    }
    setTestKbIds((prev) => {
      const valid = prev.filter((id) => kbList.some((k) => k.id === id));
      return valid.length > 0 ? valid : kbList.map((k) => k.id);
    });
  }, [kbList, selectedKbId]);

  const loadKbDetail = async (id: string) => {
    setLoadingDetail(true);
    try {
      const detail = await invoke<KnowledgeBaseDetail>('rag_get_kb', { kbId: id });
      setKbDetail(detail);
    } catch (err) {
      console.error('載入知識庫明細失敗:', err);
      setKbDetail(null);
    } finally {
      setLoadingDetail(false);
    }
  };

  useEffect(() => {
    if (selectedKbId) {
      loadKbDetail(selectedKbId);
    }
  }, [selectedKbId, kbList]);

  const handleCreateKb = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newKbName.trim() || creatingKb) return;
    setCreatingKb(true);
    try {
      const created = await invoke<KnowledgeBaseSummary>('rag_create_kb', {
        name: newKbName.trim(),
        description: newKbDesc.trim(),
      });
      setNewKbName('');
      setNewKbDesc('');
      setShowCreateKb(false);
      await onKbsChanged();
      setSelectedKbId(created.id);
    } catch (err: any) {
      toast.error(`建立知識庫失敗：${err}`);
    } finally {
      setCreatingKb(false);
    }
  };

  const handleDeleteKb = async (kb: KnowledgeBaseSummary) => {
    if (
      !(await confirm({
        title: '刪除知識庫',
        message: `確定要刪除知識庫「${kb.name}」及其中所有文件嗎？此動作無法復原。`,
        confirmText: '刪除',
        danger: true,
      }))
    ) {
      return;
    }
    try {
      await invoke('rag_delete_kb', { kbId: kb.id });
      setImportFeedback(null);
      await onKbsChanged();
    } catch (err: any) {
      toast.error(`刪除知識庫失敗：${err}`);
    }
  };

  const applyImportFeedback = (res: RagImportResult, label: string) => {
    setImportFeedback(formatRagImportFeedback(res, label));
  };

  const handlePickFiles = async () => {
    if (!selectedKbId || importing) return;
    try {
      const paths = await invoke<string[]>('rag_pick_files');
      if (!paths || paths.length === 0) return;
      setImporting(true);
      setImportFeedback(null);
      const res = await invoke<RagImportResult>('rag_add_files', {
        kbId: selectedKbId,
        filePaths: paths,
      });
      applyImportFeedback(res, '檔案匯入完成');
      await onKbsChanged();
      await loadKbDetail(selectedKbId);
    } catch (err: any) {
      setImportFeedback({ type: 'error', message: `匯入檔案失敗：${err}` });
    } finally {
      setImporting(false);
    }
  };

  const handlePickFolder = async () => {
    if (!selectedKbId || importing) return;
    try {
      const folder = await invoke<string | null>('rag_pick_folder');
      if (!folder) return;
      setImporting(true);
      setImportFeedback(null);
      const res = await invoke<RagImportResult>('rag_add_folder', {
        kbId: selectedKbId,
        folderPath: folder,
      });
      applyImportFeedback(res, '資料夾批次匯入完成');
      await onKbsChanged();
      await loadKbDetail(selectedKbId);
    } catch (err: unknown) {
      setImportFeedback({ type: 'error', message: `匯入資料夾失敗：${err}` });
    } finally {
      setImporting(false);
    }
  };

  const handlePickWatchFolder = async () => {
    if (!selectedKbId || syncingWatch) return;
    try {
      const folder = await invoke<string | null>('rag_pick_folder');
      if (!folder) return;
      setSyncingWatch(true);
      await invoke<KnowledgeBaseSummary>('rag_set_watch_folder', {
        kbId: selectedKbId,
        folderPath: folder,
        enabled: true,
      });
      const syncRes = await invoke<RagImportResult>('rag_sync_watched_folder', {
        kbId: selectedKbId,
      });
      applyImportFeedback(syncRes, '已綁定監看並完成首次增量同步');
      await onKbsChanged();
      await loadKbDetail(selectedKbId);
    } catch (err: unknown) {
      toast.error(`設定監看資料夾失敗：${err}`);
    } finally {
      setSyncingWatch(false);
    }
  };

  const handleToggleWatch = async () => {
    if (!selectedKbId || !kbDetail?.summary.watch_folder || syncingWatch) return;
    setSyncingWatch(true);
    try {
      const nextEnabled = !kbDetail.summary.watch_enabled;
      await invoke<KnowledgeBaseSummary>('rag_set_watch_folder', {
        kbId: selectedKbId,
        folderPath: kbDetail.summary.watch_folder,
        enabled: nextEnabled,
      });
      await onKbsChanged();
      await loadKbDetail(selectedKbId);
      toast.success(nextEnabled ? '已啟用資料夾自動監看' : '已暫停資料夾自動監看');
    } catch (err: unknown) {
      toast.error(`切換監看狀態失敗：${err}`);
    } finally {
      setSyncingWatch(false);
    }
  };

  const handleSyncWatchedNow = async () => {
    if (!selectedKbId || !kbDetail?.summary.watch_folder || syncingWatch) return;
    setSyncingWatch(true);
    setImportFeedback(null);
    try {
      const res = await invoke<RagImportResult>('rag_sync_watched_folder', {
        kbId: selectedKbId,
      });
      applyImportFeedback(res, '增量同步完成');
      await onKbsChanged();
      await loadKbDetail(selectedKbId);
    } catch (err: unknown) {
      setImportFeedback({ type: 'error', message: `增量同步失敗：${err}` });
    } finally {
      setSyncingWatch(false);
    }
  };

  const handleClearWatchFolder = async () => {
    if (!selectedKbId || syncingWatch) return;
    setSyncingWatch(true);
    try {
      await invoke<KnowledgeBaseSummary>('rag_set_watch_folder', {
        kbId: selectedKbId,
        folderPath: null,
        enabled: false,
      });
      await onKbsChanged();
      await loadKbDetail(selectedKbId);
      toast.info('已解除資料夾監看綁定（既有已匯入文件保留）');
    } catch (err: unknown) {
      toast.error(`解除監看失敗：${err}`);
    } finally {
      setSyncingWatch(false);
    }
  };

  const handleAddTextNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedKbId || !noteTitle.trim() || !noteContent.trim() || importing) return;
    setImporting(true);
    setImportFeedback(null);
    try {
      const res = await invoke<RagImportResult>('rag_add_text', {
        kbId: selectedKbId,
        title: noteTitle.trim(),
        content: noteContent,
      });
      applyImportFeedback(res, '筆記匯入完成');
      setNoteTitle('');
      setNoteContent('');
      setShowTextForm(false);
      await onKbsChanged();
      await loadKbDetail(selectedKbId);
    } catch (err: any) {
      setImportFeedback({ type: 'error', message: `匯入筆記失敗：${err}` });
    } finally {
      setImporting(false);
    }
  };

  const handleDeleteDoc = async (docId: string, docName: string) => {
    if (!selectedKbId) return;
    if (
      !(await confirm({
        title: '移除文件',
        message: `確定要從知識庫移除「${docName}」嗎？`,
        confirmText: '移除',
        danger: true,
      }))
    ) {
      return;
    }
    try {
      await invoke('rag_delete_document', { kbId: selectedKbId, docId });
      await onKbsChanged();
      await loadKbDetail(selectedKbId);
    } catch (err: any) {
      toast.error(`刪除文件失敗：${err}`);
    }
  };

  const handlePreviewChunks = async (docId: string, docName: string) => {
    if (!selectedKbId) return;
    try {
      const chunks = await invoke<RagChunkPreview[]>('rag_get_doc_chunks', {
        kbId: selectedKbId,
        docId,
      });
      setPreviewDocName(docName);
      setPreviewChunks(chunks);
    } catch (err: any) {
      toast.error(`讀取切片失敗：${err}`);
    }
  };

  const handleReindexKb = async () => {
    if (!selectedKbId || reindexing) return;
    setReindexing(true);
    setImportFeedback(null);
    try {
      const res = await invoke<RagReindexResult>('rag_reindex_kb', { kbId: selectedKbId });
      setImportFeedback({
        type: 'success',
        message: `向量索引重建完成：共 ${res.embedded_chunks}/${res.total_chunks} 個切片已向量化${
          res.embedding_model_tag ? `（模型：${res.embedding_model_tag}）` : ''
        }`,
      });
      await onKbsChanged();
      await loadKbDetail(selectedKbId);
    } catch (err: any) {
      setImportFeedback({ type: 'error', message: `重建向量索引失敗：${err}` });
    } finally {
      setReindexing(false);
    }
  };

  const handleRunSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!testQuery.trim() || testKbIds.length === 0 || searching) return;
    setSearching(true);
    try {
      const res = await invoke<RagSearchResponse>('rag_search', {
        kbIds: testKbIds,
        query: testQuery.trim(),
      });
      setSearchResult(res);
    } catch (err: any) {
      toast.error(`檢索失敗：${err}`);
    } finally {
      setSearching(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingCfg(true);
    try {
      await onSaveConfig(cfgForm);
      setSavedCfgOk(true);
      setTimeout(() => setSavedCfgOk(false), 3000);
    } catch (err: any) {
      toast.error(`儲存 RAG 設定失敗：${err}`);
    } finally {
      setSavingCfg(false);
    }
  };

  const handleTestEmbedding = async () => {
    setTestingEmbed(true);
    setEmbedTestResult(null);
    try {
      const res = await invoke<EmbeddingTestResult>('rag_test_embedding', { config: cfgForm });
      setEmbedTestResult({
        ok: true,
        message: `連線成功！端點 ${res.endpoint_url}，向量維度 ${res.dimension}，耗時 ${res.latency_ms}ms`,
      });
    } catch (err: any) {
      setEmbedTestResult({
        ok: false,
        message: `${err}`,
      });
    } finally {
      setTestingEmbed(false);
    }
  };

  const handleTestRerank = async () => {
    setTestingRerank(true);
    setRerankTestResult(null);
    try {
      const res = await invoke<RerankTestResult>('rag_test_rerank', { config: cfgForm });
      setRerankTestResult({
        ok: true,
        message: `連線成功！端點 ${res.endpoint_url}，最高相關度 ${(res.top_score * 100).toFixed(1)}%，耗時 ${res.latency_ms}ms`,
      });
    } catch (err: any) {
      setRerankTestResult({
        ok: false,
        message: `${err}`,
      });
    } finally {
      setTestingRerank(false);
    }
  };

  const handleApplyLocalRerank = () => {
    const port = rerankStatus?.port || rerankConfigPort || 12226;
    const model = rerankStatus?.served_model_name || rerankServedModel || 'Qwen3-Reranker-0.6B';
    setCfgForm((p) => ({
      ...p,
      rerank_enabled: true,
      rerank_endpoint: `http://127.0.0.1:${port}/v1`,
      rerank_model: model,
    }));
  };

  const handleApplyLocalEmbedding = () => {
    const port = embeddingStatus?.port || embeddingConfigPort || 12224;
    const model =
      embeddingStatus?.served_model_name || embeddingServedModel || 'EmbeddingGemma-2';
    setCfgForm((p) => ({
      ...p,
      embedding_enabled: true,
      embedding_endpoint: `http://127.0.0.1:${port}/v1`,
      embedding_model: model,
    }));
    toast.info('已套用本機 Embedding，請記得儲存設定；既有知識庫需執行全庫向量重建才會生效');
  };

  const toggleTestKb = (id: string) => {
    setTestKbIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const modelMismatch =
    ragConfig.embedding_enabled &&
    !!ragConfig.embedding_model &&
    !!kbDetail?.summary.embedding_model_tag &&
    kbDetail.summary.embedding_model_tag !== ragConfig.embedding_model;

  return (
    <div className="config-container">
      {/* 子導覽頁籤 */}
      <div className="config-nav">
        <button
          type="button"
          className={`config-nav-btn ${subTab === 'kbs' ? 'active' : ''}`}
          onClick={() => setSubTab('kbs')}
        >
          <BookOpen size={15} />
          <span>知識庫管理</span>
        </button>
        <button
          type="button"
          className={`config-nav-btn ${subTab === 'search' ? 'active' : ''}`}
          onClick={() => setSubTab('search')}
        >
          <Search size={15} />
          <span>檢索測試</span>
        </button>
        <button
          type="button"
          className={`config-nav-btn ${subTab === 'settings' ? 'active' : ''}`}
          onClick={() => setSubTab('settings')}
        >
          <Settings size={15} />
          <span>檢索、向量與重排設定</span>
        </button>
      </div>

      {/* 1. 知識庫管理 */}
      {subTab === 'kbs' && (
        <div className="rag-workspace">
          {/* 左側：知識庫清單 */}
          <div className="rag-sidebar">
            <div className="rag-sidebar-header">
              <span className="rag-sidebar-title">知識庫清單 ({kbList.length})</span>
              <button
                type="button"
                className="btn btn-primary"
                style={{ padding: '4px 10px', fontSize: 12 }}
                onClick={() => setShowCreateKb((v) => !v)}
              >
                <Plus size={13} />
                <span>新增</span>
              </button>
            </div>

            {showCreateKb && (
              <form className="rag-create-form" onSubmit={handleCreateKb}>
                <input
                  type="text"
                  className="form-input"
                  placeholder="知識庫名稱 (例如：專案文件)"
                  value={newKbName}
                  onChange={(e) => setNewKbName(e.target.value)}
                  autoFocus
                  required
                />
                <input
                  type="text"
                  className="form-input"
                  placeholder="說明 (選填)"
                  value={newKbDesc}
                  onChange={(e) => setNewKbDesc(e.target.value)}
                />
                <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ padding: '4px 10px', fontSize: 12 }}
                    onClick={() => setShowCreateKb(false)}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className="btn btn-emerald"
                    style={{ padding: '4px 10px', fontSize: 12 }}
                    disabled={creatingKb || !newKbName.trim()}
                  >
                    {creatingKb ? '建立中...' : '建立'}
                  </button>
                </div>
              </form>
            )}

            <div className="rag-kb-list">
              {kbList.length === 0 ? (
                <div className="rag-empty-hint">
                  尚未建立任何知識庫。點擊上方「新增」建立第一個本地知識庫。
                </div>
              ) : (
                kbList.map((kb) => (
                  <div
                    key={kb.id}
                    className={`rag-kb-item ${selectedKbId === kb.id ? 'active' : ''}`}
                    onClick={() => setSelectedKbId(kb.id)}
                  >
                    <div className="rag-kb-item-top">
                      <span className="rag-kb-name">{kb.name}</span>
                      <button
                        type="button"
                        className="rag-icon-danger"
                        title="刪除知識庫"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDeleteKb(kb);
                        }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                    {kb.description && <div className="rag-kb-desc">{kb.description}</div>}
                    <div className="rag-kb-meta">
                      <span>{kb.doc_count} 文件</span>
                      <span>·</span>
                      <span>{kb.chunk_count} 切片</span>
                      {kb.embedded_chunk_count > 0 && (
                        <>
                          <span>·</span>
                          <span className="rag-embed-pill">
                            向量 {kb.embedded_chunk_count}/{kb.chunk_count}
                          </span>
                        </>
                      )}
                      {kb.watch_enabled && (
                        <>
                          <span>·</span>
                          <span className="rag-watch-pill" title={kb.watch_folder || ''}>
                            監看中
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* 右側：知識庫內容與文件管理 */}
          <div className="rag-main">
            {!selectedKbId ? (
              <div className="config-card" style={{ margin: 0, textAlign: 'center', padding: 48 }}>
                <BookOpen size={36} color="#64748b" style={{ marginBottom: 12 }} />
                <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 6 }}>
                  開始使用本地 RAG 知識庫
                </div>
                <div style={{ fontSize: 13, color: '#94a3b8', marginBottom: 16 }}>
                  {RAG_SUPPORTED_FORMATS_HINT}
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setShowCreateKb(true)}
                >
                  <Plus size={14} />
                  <span>建立第一個知識庫</span>
                </button>
              </div>
            ) : (
              <div className="config-card" style={{ margin: 0, maxWidth: 'none' }}>
                <div className="rag-detail-header">
                  <div>
                    <div className="card-title" style={{ marginBottom: 2 }}>
                      <BookOpen size={17} color="#38bdf8" />
                      <span>{kbDetail?.summary.name || '載入中...'}</span>
                    </div>
                    {kbDetail?.summary.description && (
                      <div style={{ fontSize: 12.5, color: '#94a3b8' }}>
                        {kbDetail.summary.description}
                      </div>
                    )}
                  </div>

                  <div className="rag-toolbar-actions">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={importing}
                      onClick={handlePickFiles}
                    >
                      {importing ? <Loader2 size={14} className="spin-icon" /> : <FileUp size={14} />}
                      <span>匯入檔案</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={importing}
                      onClick={handlePickFolder}
                    >
                      <FolderUp size={14} />
                      <span>匯入資料夾</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={importing}
                      onClick={() => setShowTextForm((v) => !v)}
                    >
                      <FileText size={14} />
                      <span>貼上文字</span>
                    </button>
                    {ragConfig.embedding_enabled && (kbDetail?.summary.chunk_count ?? 0) > 0 && (
                      <button
                        type="button"
                        className="btn btn-emerald"
                        disabled={reindexing}
                        onClick={handleReindexKb}
                        title="使用目前的 Embedding 設定重新計算此知識庫全部切片的向量"
                      >
                        <RefreshCw size={14} className={reindexing ? 'spin-icon' : ''} />
                        <span>{reindexing ? '向量化中...' : '重建向量索引'}</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* 狀態統計條 */}
                {kbDetail && (
                  <div className="rag-stats-bar">
                    <span>文件數：{kbDetail.summary.doc_count}</span>
                    <span>切片總數：{kbDetail.summary.chunk_count}</span>
                    <span>
                      檢索模式：
                      {ragConfig.embedding_enabled
                        ? `混合模式 (向量 ${kbDetail.summary.embedded_chunk_count}/${kbDetail.summary.chunk_count} + FTS5)`
                        : 'SQLite FTS5 BM25 檢索'}
                      {ragConfig.rerank_enabled ? ' + 重排 (Rerank)' : ''}
                    </span>
                    {kbDetail.summary.embedding_model_tag && (
                      <span>向量模型：{kbDetail.summary.embedding_model_tag}</span>
                    )}
                  </div>
                )}

                {/* 資料夾自動監看與增量同步列 */}
                {kbDetail && (
                  <div className="rag-watch-bar">
                    <div className="rag-watch-info">
                      <FolderSync size={15} color={kbDetail.summary.watch_enabled ? '#10b981' : '#94a3b8'} />
                      {kbDetail.summary.watch_folder ? (
                        <span className="rag-watch-path" title={kbDetail.summary.watch_folder}>
                          監看目錄：<code>{kbDetail.summary.watch_folder}</code>
                          <span className={`rag-watch-status ${kbDetail.summary.watch_enabled ? 'on' : ''}`}>
                            {kbDetail.summary.watch_enabled ? '自動監看中' : '已暫停'}
                          </span>
                        </span>
                      ) : (
                        <span className="rag-watch-placeholder">
                          尚未綁定同步資料夾（支援依 mtime / SHA-256 增量同步 PDF / Office / 程式碼）
                        </span>
                      )}
                    </div>
                    <div className="rag-watch-actions">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ padding: '4px 10px', fontSize: 12 }}
                        disabled={syncingWatch || importing}
                        onClick={() => void handlePickWatchFolder()}
                      >
                        {kbDetail.summary.watch_folder ? '更換目錄' : '綁定並監看資料夾'}
                      </button>
                      {kbDetail.summary.watch_folder && (
                        <>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: '4px 10px', fontSize: 12 }}
                            disabled={syncingWatch || importing}
                            onClick={() => void handleToggleWatch()}
                            title={kbDetail.summary.watch_enabled ? '暫停背景監看' : '恢復背景監看'}
                          >
                            {kbDetail.summary.watch_enabled ? <EyeOff size={13} /> : <Eye size={13} />}
                            <span>{kbDetail.summary.watch_enabled ? '暫停' : '啟用'}</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-emerald"
                            style={{ padding: '4px 10px', fontSize: 12 }}
                            disabled={syncingWatch || importing}
                            onClick={() => void handleSyncWatchedNow()}
                            title="依檔案時間與 SHA-256 立即執行增量同步"
                          >
                            <RefreshCw size={13} className={syncingWatch ? 'spin-icon' : ''} />
                            <span>立即同步</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: '4px 8px', fontSize: 12 }}
                            disabled={syncingWatch || importing}
                            onClick={() => void handleClearWatchFolder()}
                            title="解除監看綁定"
                          >
                            <Unlink size={13} />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                )}

                {modelMismatch && (
                  <div className="rag-banner warning">
                    <AlertCircle size={15} />
                    <span>
                      此知識庫先前使用「{kbDetail?.summary.embedding_model_tag}」建立向量，與目前設定「
                      {ragConfig.embedding_model}」不同，建議點擊右上方「重建向量索引」。
                    </span>
                  </div>
                )}

                {importFeedback && (
                  <div className={`rag-banner ${importFeedback.type}`}>
                    <div style={{ flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                        {importFeedback.type === 'success' ? (
                          <CheckCircle2 size={15} />
                        ) : (
                          <AlertCircle size={15} />
                        )}
                        <span>{importFeedback.message}</span>
                      </div>
                      {importFeedback.details && importFeedback.details.length > 0 && (
                        <ul className="rag-feedback-list">
                          {importFeedback.details.map((d, idx) => (
                            <li key={idx}>{d}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                    <button
                      type="button"
                      className="btn-icon"
                      style={{ background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer' }}
                      onClick={() => setImportFeedback(null)}
                    >
                      <X size={14} />
                    </button>
                  </div>
                )}

                {/* 貼上文字表單 */}
                {showTextForm && (
                  <form className="rag-text-form" onSubmit={handleAddTextNote}>
                    <div className="form-group">
                      <label className="form-label">文件標題</label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="例如：部署注意事項 / API 規格筆記"
                        value={noteTitle}
                        onChange={(e) => setNoteTitle(e.target.value)}
                        required
                      />
                    </div>
                    <div className="form-group">
                      <label className="form-label">文字內容</label>
                      <textarea
                        className="form-input"
                        rows={6}
                        style={{ resize: 'vertical', fontFamily: 'var(--font-sans)' }}
                        placeholder="貼上筆記、Markdown 或程式碼內容..."
                        value={noteContent}
                        onChange={(e) => setNoteContent(e.target.value)}
                        required
                      />
                    </div>
                    <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => setShowTextForm(false)}
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        className="btn btn-emerald"
                        disabled={importing || !noteTitle.trim() || !noteContent.trim()}
                      >
                        {importing ? '處理中...' : '加入知識庫'}
                      </button>
                    </div>
                  </form>
                )}

                {/* 文件列表 */}
                {loadingDetail ? (
                  <div style={{ padding: 24, color: '#94a3b8', fontSize: 13 }}>正在載入文件...</div>
                ) : !kbDetail || kbDetail.documents.length === 0 ? (
                  <div className="rag-empty-docs">
                    此知識庫目前沒有文件。可點擊上方「匯入檔案」、「匯入資料夾」或「貼上文字」新增資料。
                  </div>
                ) : (
                  <div className="rag-doc-table-wrap">
                    <table className="metrics-table">
                      <thead>
                        <tr>
                          <th>文件名稱</th>
                          <th>格式</th>
                          <th>字元數</th>
                          <th>切片數</th>
                          <th>向量狀態</th>
                          <th style={{ textAlign: 'right' }}>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {kbDetail.documents.map((doc) => (
                          <tr key={doc.id}>
                            <td title={doc.source_path || doc.name} style={{ maxWidth: 320 }}>
                              <div style={{ fontWeight: 500, wordBreak: 'break-all' }}>{doc.name}</div>
                            </td>
                            <td>
                              <span className="rag-type-badge">.{doc.file_type}</span>
                            </td>
                            <td className="mono-cell">{doc.char_count.toLocaleString()}</td>
                            <td className="mono-cell">{doc.chunk_count}</td>
                            <td>
                              {doc.embedded_chunk_count === doc.chunk_count && doc.chunk_count > 0 ? (
                                <span className="cache-badge ram">已向量化</span>
                              ) : doc.embedded_chunk_count > 0 ? (
                                <span className="cache-badge disk">
                                  部分 ({doc.embedded_chunk_count}/{doc.chunk_count})
                                </span>
                              ) : (
                                <span className="cache-badge miss">僅 BM25</span>
                              )}
                            </td>
                            <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                              <button
                                type="button"
                                className="btn btn-secondary"
                                style={{ padding: '3px 8px', fontSize: 11.5, marginRight: 6 }}
                                onClick={() => handlePreviewChunks(doc.id, doc.name)}
                              >
                                <Layers size={12} />
                                <span>檢視切片</span>
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary"
                                style={{ padding: '3px 8px', fontSize: 11.5, color: '#fb7185' }}
                                onClick={() => handleDeleteDoc(doc.id, doc.name)}
                              >
                                <Trash2 size={12} />
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 2. 檢索測試 */}
      {subTab === 'search' && (
        <RagSearchTab
          kbList={kbList}
          testKbIds={testKbIds}
          onToggleTestKb={toggleTestKb}
          testQuery={testQuery}
          onChangeTestQuery={setTestQuery}
          searching={searching}
          searchResult={searchResult}
          onRunSearch={handleRunSearch}
        />
      )}

      {/* 3. 切片與 Embedding 設定 */}
      {subTab === 'settings' && (
        <RagSettingsTab
          cfgForm={cfgForm}
          setCfgForm={setCfgForm}
          showEmbedKey={showEmbedKey}
          onToggleShowEmbedKey={() => setShowEmbedKey((v) => !v)}
          testingEmbed={testingEmbed}
          embedTestResult={embedTestResult}
          onTestEmbedding={handleTestEmbedding}
          showRerankKey={showRerankKey}
          onToggleShowRerankKey={() => setShowRerankKey((v) => !v)}
          testingRerank={testingRerank}
          rerankTestResult={rerankTestResult}
          onTestRerank={handleTestRerank}
          rerankStatus={rerankStatus}
          onApplyLocalRerank={handleApplyLocalRerank}
          onOpenRerankConfig={onOpenRerankConfig}
          embeddingStatus={embeddingStatus}
          onApplyLocalEmbedding={handleApplyLocalEmbedding}
          onOpenEmbeddingConfig={onOpenEmbeddingConfig}
          savingCfg={savingCfg}
          savedCfgOk={savedCfgOk}
          onSubmit={handleSaveSettings}
        />
      )}

      {/* 切片預覽 Modal */}
      {previewDocName && (
        <div className="rag-modal-backdrop" onClick={() => setPreviewDocName(null)}>
          <div className="rag-modal" onClick={(e) => e.stopPropagation()}>
            <div className="rag-modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Layers size={16} color="#38bdf8" />
                <span>切片預覽：{previewDocName} ({previewChunks.length} 個切片)</span>
              </div>
              <button
                type="button"
                className="btn-icon"
                style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer' }}
                onClick={() => setPreviewDocName(null)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="rag-modal-body">
              {previewChunks.map((c) => (
                <div key={c.id} className="rag-hit-card">
                  <div className="rag-hit-header">
                    <span className="rag-hit-title">切片 #{c.chunk_index + 1}</span>
                    <div className="rag-hit-scores">
                      <span className="rag-type-badge">{c.char_count} 字元</span>
                      {c.has_embedding ? (
                        <span className="cache-badge ram">已向量化</span>
                      ) : (
                        <span className="cache-badge miss">僅 BM25</span>
                      )}
                    </div>
                  </div>
                  <pre className="rag-hit-content">{c.content}</pre>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
