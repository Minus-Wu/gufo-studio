import React, { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  ListPlus,
  Loader2,
  Play,
  Plus,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { ImageQueueJob } from '../../utils/imageEncoding';
import { parseBatchQueuePrompts } from '../../utils/imageProHelpers';

interface ImageQueuePanelProps {
  jobs: ImageQueueJob[];
  isQueueRunning: boolean;
  serverReady: boolean;
  canAddCurrent: boolean;
  onAddCurrentJob: () => void;
  onAddBatchPrompts: (prompts: string[]) => void;
  onRemoveJob: (id: string) => void;
  onStartQueue: () => void;
  onStopQueue: () => void;
  onClearFinished: () => void;
}

export const ImageQueuePanel: React.FC<ImageQueuePanelProps> = ({
  jobs,
  isQueueRunning,
  serverReady,
  canAddCurrent,
  onAddCurrentJob,
  onAddBatchPrompts,
  onRemoveJob,
  onStartQueue,
  onStopQueue,
  onClearFinished,
}) => {
  const [showBatchInput, setShowBatchInput] = useState(false);
  const [batchText, setBatchText] = useState('');

  const pendingCount = jobs.filter((j) => j.status === 'pending').length;
  const doneCount = jobs.filter((j) => j.status === 'done' || j.status === 'error').length;

  const handleBatchSubmit = () => {
    const prompts = parseBatchQueuePrompts(batchText);
    if (prompts.length === 0) return;
    onAddBatchPrompts(prompts);
    setBatchText('');
    setShowBatchInput(false);
  };

  return (
    <div className="image-queue-box">
      <div className="form-label" style={{ marginBottom: 6 }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <ListPlus size={14} color="var(--text-sky)" />
          <span>
            背景生圖任務佇列 ({jobs.length})
            {pendingCount > 0 ? ` · 待執行 ${pendingCount}` : ''}
          </span>
        </span>
        <div style={{ display: 'flex', gap: 6 }}>
          <button
            type="button"
            className="chat-rag-link"
            disabled={!canAddCurrent}
            onClick={onAddCurrentJob}
            title="將上方設定的 Prompt 與參數加入生圖佇列"
          >
            + 加入目前任務
          </button>
          <button
            type="button"
            className="chat-rag-link"
            onClick={() => setShowBatchInput((v) => !v)}
          >
            批次貼上
          </button>
        </div>
      </div>

      {showBatchInput && (
        <div className="image-queue-batch-form">
          <textarea
            className="form-input"
            rows={3}
            placeholder="每行一個 Prompt，將沿用目前尺寸、步數與張數設定依序排入佇列..."
            value={batchText}
            onChange={(e) => setBatchText(e.target.value)}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ padding: '4px 9px', fontSize: 11.5 }}
              onClick={() => setShowBatchInput(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary"
              style={{ padding: '4px 9px', fontSize: 11.5 }}
              disabled={parseBatchQueuePrompts(batchText).length === 0}
              onClick={handleBatchSubmit}
            >
              <Plus size={12} />
              <span>加入 {parseBatchQueuePrompts(batchText).length} 筆任務</span>
            </button>
          </div>
        </div>
      )}

      {jobs.length === 0 ? (
        <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.5 }}>
          可排入多組 Prompt 依序生圖，每完成一張即自動存入磁碟畫廊。
        </div>
      ) : (
        <>
          <div className="image-queue-list">
            {jobs.map((job, idx) => (
              <div key={job.id} className={`image-queue-item ${job.status}`}>
                <span className="image-queue-status-icon">
                  {job.status === 'running' ? (
                    <Loader2 size={13} className="spin-icon" color="var(--text-sky)" />
                  ) : job.status === 'done' ? (
                    <CheckCircle2 size={13} color="var(--text-green)" />
                  ) : job.status === 'error' ? (
                    <AlertCircle size={13} color="var(--text-rose)" />
                  ) : (
                    <Clock size={13} color="var(--text-secondary)" />
                  )}
                </span>
                <div className="image-queue-item-body">
                  <div className="image-queue-prompt" title={job.prompt}>
                    #{idx + 1} {job.prompt}
                  </div>
                  <div className="image-queue-meta">
                    {job.size} · {job.steps} 步 · n={job.batchN}
                    {job.error ? ` · ${job.error}` : ''}
                  </div>
                </div>
                {job.status !== 'running' && (
                  <button
                    type="button"
                    className="chat-session-action-btn danger"
                    onClick={() => onRemoveJob(job.id)}
                    title="從佇列移除"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            ))}
          </div>

          <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
            {isQueueRunning ? (
              <button
                type="button"
                className="btn btn-danger"
                style={{ flex: 1, fontSize: 12, padding: '5px 10px' }}
                onClick={onStopQueue}
              >
                <Square size={12} />
                <span>停止佇列</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-emerald"
                style={{ flex: 1, fontSize: 12, padding: '5px 10px' }}
                disabled={!serverReady || pendingCount === 0}
                onClick={onStartQueue}
              >
                <Play size={12} />
                <span>開始執行 ({pendingCount})</span>
              </button>
            )}
            {doneCount > 0 && !isQueueRunning && (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ fontSize: 12, padding: '5px 9px' }}
                onClick={onClearFinished}
                title="清除已完成／失敗項目"
              >
                <Trash2 size={12} />
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
};
