import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { X } from 'lucide-react';
import type { AgentConversationSummary, AgentLinkTarget } from '../../types';
import { matchKindLabelKey } from '../../utils/agentHistory';
import { useT } from '../../utils/useI18n';
import { useToast } from '../ToastProvider';

interface AgentLinkModalProps {
  conversation: AgentConversationSummary;
  onClose: () => void;
  onLinked: (updated: AgentConversationSummary) => void;
}

export const AgentLinkModal: React.FC<AgentLinkModalProps> = ({
  conversation,
  onClose,
  onLinked,
}) => {
  const { t } = useT();
  const toast = useToast();
  const [targets, setTargets] = useState<AgentLinkTarget[] | null>(null);
  const [selectedRepoId, setSelectedRepoId] = useState<string>(conversation.repoId ?? '');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    invoke<AgentLinkTarget[]>('agent_conversation_link_targets', { id: conversation.id })
      .then((list) => {
        if (!active) return;
        setTargets(list);
        if (conversation.repoId) {
          setSelectedRepoId(conversation.repoId);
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
  }, [conversation.id, conversation.repoId, t, toast]);

  const handleConfirm = async () => {
    if (!selectedRepoId || saving) return;
    setSaving(true);
    try {
      const updated = await invoke<AgentConversationSummary>('agent_conversation_link', {
        id: conversation.id,
        repoId: selectedRepoId,
      });
      toast.success(
        t('agentHistory.linkSuccess', { repo: updated.repoName ?? selectedRepoId }),
      );
      onLinked(updated);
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
      const updated = await invoke<AgentConversationSummary>('agent_conversation_link', {
        id: conversation.id,
        repoId: null,
      });
      toast.success(t('agentHistory.unlinkSuccess'));
      onLinked(updated);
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
            {t('agentHistory.linkModalDesc', { title: conversation.title })}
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
          {conversation.repoId && (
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
