import React, { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { X } from 'lucide-react';
import type { AgentConversationSummary, AgentLinkTarget } from '../../types';
import { matchKindLabelKey } from '../../utils/agentHistory';
import { useT } from '../../utils/useI18n';
import { useToast } from '../ToastProvider';

interface AgentLinkModalProps {
  conversation?: AgentConversationSummary | null;
  batchConversations?: AgentConversationSummary[];
  onClose: () => void;
  onLinked: (updated?: AgentConversationSummary) => void;
}

export const AgentLinkModal: React.FC<AgentLinkModalProps> = ({
  conversation = null,
  batchConversations,
  onClose,
  onLinked,
}) => {
  const { t } = useT();
  const toast = useToast();
  const isBatch = Boolean(batchConversations && batchConversations.length > 0);
  const batchIds = useMemo(
    () => (batchConversations ? batchConversations.map((c) => c.id) : []),
    [batchConversations],
  );
  const hasAnyLinked = isBatch
    ? Boolean(batchConversations?.some((c) => c.repoId))
    : Boolean(conversation?.repoId);

  const [targets, setTargets] = useState<AgentLinkTarget[] | null>(null);
  const [selectedRepoId, setSelectedRepoId] = useState<string>(
    isBatch ? '' : conversation?.repoId ?? '',
  );
  const [saving, setSaving] = useState(false);

  const singleId = conversation?.id ?? null;
  const singleRepoId = conversation?.repoId ?? null;
  const batchKey = batchIds.join('\0');

  useEffect(() => {
    let active = true;
    const req = isBatch
      ? invoke<AgentLinkTarget[]>('agent_conversation_batch_link_targets', { ids: batchIds })
      : singleId
      ? invoke<AgentLinkTarget[]>('agent_conversation_link_targets', { id: singleId })
      : Promise.resolve([] as AgentLinkTarget[]);

    req
      .then((list) => {
        if (!active) return;
        setTargets(list);
        if (!isBatch && singleRepoId) {
          setSelectedRepoId(singleRepoId);
        } else {
          const suggested = list.find((item) => item.matchKind !== null);
          setSelectedRepoId(suggested?.repo.id ?? '');
        }
      })
      .catch((err) => {
        if (!active) return;
        setTargets([]);
        toast.error(t('agentHistory.loadTargetsFailed', { error: String(err) }));
      });
    return () => {
      active = false;
    };
  }, [batchIds, batchKey, isBatch, singleId, singleRepoId, t, toast]);

  const handleConfirm = async () => {
    if (!selectedRepoId || saving) return;
    setSaving(true);
    try {
      const repoLabel =
        targets?.find((item) => item.repo.id === selectedRepoId)?.repo.displayName ??
        selectedRepoId;
      if (isBatch) {
        const count = await invoke<number>('agent_conversation_link_many', {
          ids: batchIds,
          repoId: selectedRepoId,
        });
        toast.success(t('agentHistory.batchLinkSuccess', { count, repo: repoLabel }));
        onLinked();
      } else if (singleId) {
        const updated = await invoke<AgentConversationSummary>('agent_conversation_link', {
          id: singleId,
          repoId: selectedRepoId,
        });
        toast.success(
          t('agentHistory.linkSuccess', { repo: updated.repoName ?? selectedRepoId }),
        );
        onLinked(updated);
      }
      onClose();
    } catch (err) {
      toast.error(t('agentHistory.linkFailed', { error: String(err) }));
    } finally {
      setSaving(false);
    }
  };

  const handleUnlink = async () => {
    if (saving) return;
    setSaving(true);
    try {
      if (isBatch) {
        const count = await invoke<number>('agent_conversation_link_many', {
          ids: batchIds,
          repoId: null,
        });
        toast.success(t('agentHistory.batchUnlinkSuccess', { count }));
        onLinked();
      } else if (singleId) {
        const updated = await invoke<AgentConversationSummary>('agent_conversation_link', {
          id: singleId,
          repoId: null,
        });
        toast.success(t('agentHistory.unlinkSuccess'));
        onLinked(updated);
      }
      onClose();
    } catch (err) {
      toast.error(t('agentHistory.linkFailed', { error: String(err) }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="modal-overlay agent-history-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('agentHistory.linkModalTitle')}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="modal-card agent-history-modal">
        <div className="agent-history-modal-header">
          <h3>{t('agentHistory.linkModalTitle')}</h3>
          <button
            type="button"
            className="btn-icon"
            aria-label={t('common.close')}
            disabled={saving}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="agent-history-modal-body">
          <p className="agent-history-modal-desc">
            {isBatch
              ? t('agentHistory.batchLinkDesc', { count: batchIds.length })
              : t('agentHistory.linkModalDesc', { title: conversation?.title ?? '' })}
          </p>

          {targets === null ? (
            <div className="agent-history-empty-inline">{t('header.loading')}</div>
          ) : targets.length === 0 ? (
            <div className="agent-history-empty-inline">{t('agentHistory.noReposHint')}</div>
          ) : (
            <div className="agent-history-candidate-list">
              {targets.map((item) => {
                const matchKey = matchKindLabelKey(item.matchKind);
                return (
                  <label key={item.repo.id} className="agent-history-candidate-item">
                    <input
                      type="radio"
                      name="agent-link-repo"
                      checked={selectedRepoId === item.repo.id}
                      onChange={() => setSelectedRepoId(item.repo.id)}
                      disabled={saving}
                    />
                    <div className="agent-history-candidate-info">
                      <div className="agent-history-candidate-top">
                        <span className="agent-history-candidate-title">
                          {item.repo.displayName}
                        </span>
                        <div className="agent-history-badges">
                          <span className="agent-history-badge">
                            {item.projectName ?? t('agentHistory.generalProject')}
                          </span>
                          {matchKey && (
                            <span className={`agent-history-badge match-${item.matchKind}`}>
                              {t(matchKey)}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="agent-history-candidate-meta">{item.repo.localPath}</div>
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        <div className="agent-history-modal-footer">
          {hasAnyLinked && (
            <button
              type="button"
              className="btn btn-secondary agent-history-unlink-btn"
              onClick={handleUnlink}
              disabled={saving}
            >
              {t('agentHistory.unlinkBtn')}
            </button>
          )}
          <div className="agent-history-modal-footer-right">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onClose}
              disabled={saving}
            >
              {t('agentHistory.cancelBtn')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleConfirm}
              disabled={!selectedRepoId || saving || (targets?.length ?? 0) === 0}
            >
              {t('agentHistory.linkConfirm')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
