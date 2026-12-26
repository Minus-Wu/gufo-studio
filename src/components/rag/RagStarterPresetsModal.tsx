import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { CheckCircle2, FileText, Loader2, Sparkles, X } from 'lucide-react';
import { StarterKbInstallResult, StarterKbPresetInfo } from '../../types';
import { useT } from '../../utils/useI18n';
import { useToast } from '../ToastProvider';

interface RagStarterPresetsModalProps {
  open: boolean;
  onClose: () => void;
  onInstalled: (result: StarterKbInstallResult) => Promise<void>;
}

export const RagStarterPresetsModal: React.FC<RagStarterPresetsModalProps> = ({
  open,
  onClose,
  onInstalled,
}) => {
  const { t } = useT();
  const toast = useToast();
  const [presets, setPresets] = useState<StarterKbPresetInfo[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [installing, setInstalling] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      try {
        const list = await invoke<StarterKbPresetInfo[]>('rag_list_starter_presets');
        if (cancelled) return;
        setPresets(list);
        setSelectedIds(list.filter((p) => !p.installed).map((p) => p.id));
        setLoadError(null);
      } catch (err: unknown) {
        if (!cancelled) {
          setLoadError(String(err));
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !installing) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, installing, onClose]);

  if (!open) return null;

  const togglePreset = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleSelectAll = () => {
    setSelectedIds(presets.map((p) => p.id));
  };

  const handleSelectUninstalled = () => {
    setSelectedIds(presets.filter((p) => !p.installed).map((p) => p.id));
  };

  const handleInstall = async () => {
    if (selectedIds.length === 0 || installing) return;
    setInstalling(true);
    try {
      const result = await invoke<StarterKbInstallResult>('rag_install_starter_presets', {
        presetIds: selectedIds,
      });
      await onInstalled(result);
      onClose();
    } catch (err: unknown) {
      toast.error(`匯入內建基礎知識庫失敗：${err}`);
    } finally {
      setInstalling(false);
    }
  };

  return (
    <div
      className="rag-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="rag-starter-modal-title"
      onClick={() => {
        if (!installing) onClose();
      }}
    >
      <div className="rag-modal" onClick={(e) => e.stopPropagation()}>
        <div className="rag-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Sparkles size={16} color="var(--text-green)" />
            <span id="rag-starter-modal-title">{t('ragNav.starterModalTitle')}</span>
          </div>
          <button
            type="button"
            className="btn-icon"
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--text-secondary)',
              cursor: installing ? 'not-allowed' : 'pointer',
            }}
            aria-label={t('common.cancel')}
            disabled={installing}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="rag-modal-body">
          <div className="rag-starter-toolbar">
            <p className="rag-starter-desc">{t('ragNav.starterModalDesc')}</p>
            {presets.length > 0 && (
              <div className="rag-starter-quick-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ padding: '4px 10px', fontSize: 12 }}
                  disabled={installing}
                  onClick={handleSelectUninstalled}
                >
                  {t('ragNav.starterSelectUninstalled')}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ padding: '4px 10px', fontSize: 12 }}
                  disabled={installing}
                  onClick={handleSelectAll}
                >
                  {t('ragNav.starterSelectAll')}
                </button>
              </div>
            )}
          </div>

          {loading ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '28px 0',
                justifyContent: 'center',
                color: 'var(--text-secondary)',
                fontSize: 13,
              }}
            >
              <Loader2 size={15} className="spin-icon" />
              <span>載入範本清單中...</span>
            </div>
          ) : loadError ? (
            <div className="rag-banner error">{loadError}</div>
          ) : (
            <div className="rag-starter-list">
              {presets.map((preset) => {
                const checked = selectedIds.includes(preset.id);
                return (
                  <label
                    key={preset.id}
                    className={`rag-starter-card ${checked ? 'selected' : ''}`}
                  >
                    <input
                      type="checkbox"
                      className="rag-starter-checkbox"
                      checked={checked}
                      disabled={installing}
                      onChange={() => togglePreset(preset.id)}
                    />
                    <div className="rag-starter-card-body">
                      <div className="rag-starter-card-head">
                        <span className="rag-starter-card-title">{preset.name}</span>
                        <span className="rag-starter-category">{preset.category}</span>
                        {preset.installed && (
                          <span className="rag-starter-installed">
                            <CheckCircle2 size={11} />
                            <span>{t('ragNav.starterInstalledBadge')}</span>
                          </span>
                        )}
                      </div>
                      <div className="rag-starter-card-desc">{preset.description}</div>
                      <div className="rag-starter-meta">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <FileText size={12} />
                          <span>
                            {t('ragNav.starterDocsMeta', {
                              docs: preset.doc_count,
                              chars: preset.total_chars.toLocaleString(),
                            })}
                          </span>
                        </span>
                        <span>
                          {t('ragNav.starterFolderHint', { path: preset.folder_rel_path })}
                        </span>
                      </div>
                      <div className="rag-starter-docs">
                        {preset.doc_names.map((docName) => (
                          <span key={docName} className="rag-starter-doc-tag">
                            {docName}
                          </span>
                        ))}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        <div className="rag-starter-footer">
          <span className="rag-starter-hint">{t('ragNav.starterReimportHint')}</span>
          <div className="rag-starter-footer-actions">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={installing}
              onClick={onClose}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="btn btn-emerald"
              disabled={loading || installing || selectedIds.length === 0}
              onClick={() => void handleInstall()}
            >
              {installing ? (
                <Loader2 size={14} className="spin-icon" />
              ) : (
                <Sparkles size={14} />
              )}
              <span>
                {installing
                  ? t('ragNav.starterInstalling')
                  : t('ragNav.starterInstallAction', { count: selectedIds.length })}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
