import React, { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {
  Eraser,
  Loader2,
  MessageSquarePlus,
  Plus,
  RotateCw,
  Terminal as TerminalIcon,
  X,
} from 'lucide-react';
import type {
  PtyExitEvent,
  PtyOutputEvent,
  PtySessionSummary,
  TerminalShellProfile,
} from '../../types';
import type { CommandPreset } from '../../utils/codeTree';
import {
  XTERM_DARK_THEME,
  formatTerminalExcerptForChat,
  loadPreferredShellId,
  pickInitialShellId,
  savePreferredShellId,
} from '../../utils/terminalHelpers';
import { useToast } from '../ToastProvider';
import { useT } from '../../utils/useI18n';

interface CodePtyTerminalProps {
  workspacePath: string;
  workspaceName: string;
  presets: CommandPreset[];
  incognito: boolean;
  visible: boolean;
  focusSignal: number;
  onAskAiWithOutput: (prompt: string) => void;
}

const FALLBACK_MONO_FONT = "'Cascadia Code', 'JetBrains Mono', Consolas, 'Courier New', monospace";

/** 工作區真實互動式 PTY 終端機（xterm.js + ConPTY/PTY），支援多 Shell 切換與多分頁。 */
export const CodePtyTerminal: React.FC<CodePtyTerminalProps> = ({
  workspacePath,
  workspaceName,
  presets,
  incognito,
  visible,
  focusSignal,
  onAskAiWithOutput,
}) => {
  const { t } = useT();
  const toast = useToast();

  const [profiles, setProfiles] = useState<TerminalShellProfile[]>([]);
  const [selectedShellId, setSelectedShellId] = useState<string>('');
  const [sessions, setSessions] = useState<PtySessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [isSpawning, setIsSpawning] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const sessionsRef = useRef<PtySessionSummary[]>([]);
  const createdInIncognitoRef = useRef<Set<string>>(new Set());
  const replayTicketRef = useRef(0);
  const autoSpawnedKeyRef = useRef<string | null>(null);
  const visibleRef = useRef(visible);
  const lastSizeRef = useRef<{ cols: number; rows: number }>({ cols: 80, rows: 24 });

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  useEffect(() => {
    visibleRef.current = visible;
  }, [visible]);

  const syncTerminalSize = useCallback((sessionId: string | null) => {
    const fit = fitRef.current;
    const term = termRef.current;
    const stage = stageRef.current;
    if (!fit || !term || !stage || !visibleRef.current) return;
    if (stage.clientWidth < 40 || stage.clientHeight < 40) return;
    try {
      fit.fit();
      const cols = Math.max(20, term.cols);
      const rows = Math.max(5, term.rows);
      lastSizeRef.current = { cols, rows };
      if (sessionId) {
        void invoke('code_pty_resize', { sessionId, cols, rows }).catch(() => {});
      }
    } catch {
      // 忽略隱藏或過小容器造成的 fit 錯誤
    }
  }, []);

  const createSession = useCallback(
    async (shellId?: string | null): Promise<PtySessionSummary | null> => {
      const root = workspacePath.trim();
      if (!root) return null;
      setIsSpawning(true);
      try {
        const { cols, rows } = lastSizeRef.current;
        const summary = await invoke<PtySessionSummary>('code_pty_create', {
          workspaceRoot: root,
          shellId: shellId || null,
          cols,
          rows,
        });
        if (incognito) {
          createdInIncognitoRef.current.add(summary.sessionId);
        }
        setSessions((prev) => [...prev.filter((s) => s.sessionId !== summary.sessionId), summary]);
        setActiveSessionId(summary.sessionId);
        return summary;
      } catch (err: unknown) {
        toast.error(String(err));
        return null;
      } finally {
        setIsSpawning(false);
      }
    },
    [incognito, toast, workspacePath],
  );

  // 初始化 xterm.js 實例與 ResizeObserver
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: FALLBACK_MONO_FONT,
      fontSize: 12.5,
      lineHeight: 1.25,
      scrollback: 5000,
      convertEol: false,
      theme: XTERM_DARK_THEME,
      allowProposedApi: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(stage);
    termRef.current = term;
    fitRef.current = fit;

    const dataDispose = term.onData((data) => {
      const sid = activeSessionIdRef.current;
      if (!sid) return;
      void invoke('code_pty_write', { sessionId: sid, data }).catch(() => {});
    });

    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      const key = ev.key.toLowerCase();
      if (ev.ctrlKey && !ev.altKey && !ev.metaKey) {
        // Ctrl+Shift+C 或有選取文字時的 Ctrl+C → 複製
        if (key === 'c' && (ev.shiftKey || term.hasSelection())) {
          const selected = term.getSelection();
          if (selected && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(selected).catch(() => {});
          }
          return false;
        }
        // Ctrl+V 或 Ctrl+Shift+V → 貼上並寫入 PTY
        if (key === 'v' && navigator.clipboard?.readText) {
          ev.preventDefault();
          void navigator.clipboard
            .readText()
            .then((text) => {
              const sid = activeSessionIdRef.current;
              if (text && sid) {
                void invoke('code_pty_write', { sessionId: sid, data: text }).catch(() => {});
              }
            })
            .catch(() => {});
          return false;
        }
      }
      return true;
    });

    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            syncTerminalSize(activeSessionIdRef.current);
          })
        : null;
    observer?.observe(stage);

    return () => {
      observer?.disconnect();
      dataDispose.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [syncTerminalSize]);

  // 訂閱後端 PTY 串流輸出與程序結束事件
  useEffect(() => {
    let cancelled = false;
    let unlistenOut: (() => void) | null = null;
    let unlistenExit: (() => void) | null = null;

    const safeListen = <T,>(eventName: string, handler: (event: { payload: T }) => void) => {
      try {
        Promise.resolve(listen<T>(eventName, handler))
          .then((fn) => {
            if (cancelled) fn();
            else if (eventName === 'code-pty-output') unlistenOut = fn;
            else unlistenExit = fn;
          })
          .catch(() => {});
      } catch {
        // 非 Tauri / jsdom 測試環境安全略過
      }
    };

    safeListen<PtyOutputEvent>('code-pty-output', (event) => {
      if (cancelled || !event?.payload) return;
      if (event.payload.sessionId === activeSessionIdRef.current) {
        termRef.current?.write(event.payload.data);
      }
    });

    safeListen<PtyExitEvent>('code-pty-exit', (event) => {
      if (cancelled || !event?.payload) return;
      const { sessionId, exitCode } = event.payload;
      setSessions((prev) =>
        prev.map((s) =>
          s.sessionId === sessionId ? { ...s, running: false, exitCode } : s,
        ),
      );
      if (sessionId === activeSessionIdRef.current) {
        termRef.current?.write(
          `\r\n\x1b[90m[${t('code.ptyExited', { code: exitCode ?? 'null' })}]\x1b[0m\r\n`,
        );
      }
    });

    return () => {
      cancelled = true;
      unlistenOut?.();
      unlistenExit?.();
    };
  }, [t]);

  // 載入可用 Shell 類型並還原當前工作區已開啟的終端機
  useEffect(() => {
    let cancelled = false;
    const root = workspacePath.trim();
    if (!root) return;

    void (async () => {
      try {
        const [shellList, existing] = await Promise.all([
          invoke<TerminalShellProfile[]>('code_pty_shells'),
          invoke<PtySessionSummary[]>('code_pty_list', { workspaceRoot: root }),
        ]);
        if (cancelled) return;
        const safeShells = Array.isArray(shellList) ? shellList : [];
        const safeExisting = Array.isArray(existing) ? existing : [];
        setProfiles(safeShells);
        const preferred = pickInitialShellId(safeShells, loadPreferredShellId());
        if (preferred) setSelectedShellId(preferred);

        setSessions(safeExisting);
        if (safeExisting.length > 0) {
          setActiveSessionId((prev) =>
            prev && safeExisting.some((s) => s.sessionId === prev)
              ? prev
              : safeExisting[safeExisting.length - 1].sessionId,
          );
          autoSpawnedKeyRef.current = root;
        } else {
          setActiveSessionId(null);
          if (visibleRef.current && autoSpawnedKeyRef.current !== root && preferred) {
            autoSpawnedKeyRef.current = root;
            await createSession(preferred);
          }
        }
      } catch (err: unknown) {
        if (!cancelled) toast.error(String(err));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [createSession, toast, workspacePath]);

  // 若切換成可見且尚未啟動任何終端機，自動啟動一個預設 Shell
  useEffect(() => {
    if (!visible) return;
    const root = workspacePath.trim();
    if (!root) return;
    if (sessions.length === 0 && profiles.length > 0 && autoSpawnedKeyRef.current !== root) {
      autoSpawnedKeyRef.current = root;
      const shellId = selectedShellId || pickInitialShellId(profiles, loadPreferredShellId());
      void createSession(shellId);
    }
    const timer = window.setTimeout(() => {
      syncTerminalSize(activeSessionIdRef.current);
      if (focusSignal > 0) termRef.current?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [createSession, focusSignal, profiles, selectedShellId, sessions.length, syncTerminalSize, visible, workspacePath]);

  // 切換分頁時清空畫面並重播該工作階段的歷史輸出緩衝
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const ticket = ++replayTicketRef.current;
    term.reset();
    if (!activeSessionId) return;

    void invoke<string>('code_pty_read_replay', { sessionId: activeSessionId })
      .then((replay) => {
        if (replayTicketRef.current !== ticket) return;
        if (replay) {
          term.write(replay);
        }
        syncTerminalSize(activeSessionId);
        if (visibleRef.current) term.focus();
      })
      .catch(() => {});
  }, [activeSessionId, syncTerminalSize]);

  // 明確觸發聚焦訊號（例如點擊頂欄「終端機」按鈕）
  useEffect(() => {
    if (focusSignal <= 0 || !visible) return;
    syncTerminalSize(activeSessionIdRef.current);
    termRef.current?.focus();
  }, [focusSignal, syncTerminalSize, visible]);

  // 無痕工作台卸載時關閉其建立的終端機工作階段
  useEffect(() => {
    const createdSet = createdInIncognitoRef.current;
    return () => {
      if (!incognito) return;
      for (const sid of createdSet) {
        void invoke('code_pty_close', { sessionId: sid }).catch(() => {});
      }
      createdSet.clear();
    };
  }, [incognito]);

  const handleShellSelectChange = (nextShellId: string) => {
    setSelectedShellId(nextShellId);
    savePreferredShellId(nextShellId);
    void createSession(nextShellId);
  };

  const handleCloseSession = async (sessionId: string) => {
    try {
      await invoke('code_pty_close', { sessionId });
    } catch (err: unknown) {
      toast.error(String(err));
      return;
    }
    createdInIncognitoRef.current.delete(sessionId);
    setSessions((prev) => {
      const remaining = prev.filter((s) => s.sessionId !== sessionId);
      if (activeSessionIdRef.current === sessionId) {
        setActiveSessionId(remaining.length > 0 ? remaining[remaining.length - 1].sessionId : null);
      }
      return remaining;
    });
  };

  const handleRestartActive = async () => {
    const current = sessionsRef.current.find((s) => s.sessionId === activeSessionId);
    const shellToUse = current?.shellId || selectedShellId || null;
    if (current) {
      try {
        await invoke('code_pty_close', { sessionId: current.sessionId });
      } catch {
        // 忽略已結束的錯誤
      }
      createdInIncognitoRef.current.delete(current.sessionId);
      setSessions((prev) => prev.filter((s) => s.sessionId !== current.sessionId));
    }
    await createSession(shellToUse);
  };

  const handleClear = () => {
    termRef.current?.clear();
    termRef.current?.focus();
  };

  const handleRunPreset = async (command: string) => {
    let targetId = activeSessionIdRef.current;
    const current = sessionsRef.current.find((s) => s.sessionId === targetId);
    if (!targetId || !current?.running) {
      const created = await createSession(
        selectedShellId || pickInitialShellId(profiles, loadPreferredShellId()),
      );
      if (!created) return;
      targetId = created.sessionId;
    }
    try {
      await invoke('code_pty_write', { sessionId: targetId, data: `${command}\r` });
      termRef.current?.focus();
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const handleAskAi = async () => {
    const current = sessionsRef.current.find((s) => s.sessionId === activeSessionId);
    if (!current) return;
    try {
      const replay = await invoke<string>('code_pty_read_replay', {
        sessionId: current.sessionId,
      });
      onAskAiWithOutput(formatTerminalExcerptForChat(current.shellLabel, workspaceName, replay));
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const activeSession = sessions.find((s) => s.sessionId === activeSessionId) ?? null;

  return (
    <div className="code-pty-root">
      <div className="code-pty-toolbar">
        <div className="code-pty-tabs" role="tablist" aria-label={t('code.workbenchTerminal')}>
          {sessions.map((session) => (
            <div
              key={session.sessionId}
              className={`code-pty-tab ${activeSessionId === session.sessionId ? 'active' : ''}`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeSessionId === session.sessionId}
                className="code-pty-tab-select"
                title={session.shellLabel}
                onClick={() => setActiveSessionId(session.sessionId)}
              >
                <span className={`code-task-dot ${session.running ? 'running' : 'fail'}`} />
                <TerminalIcon size={11} />
                <span className="code-pty-tab-label">{session.shellLabel}</span>
              </button>
              <button
                type="button"
                className="code-task-tab-action"
                aria-label={t('code.ptyCloseTab')}
                title={t('code.ptyCloseTab')}
                onClick={() => void handleCloseSession(session.sessionId)}
              >
                <X size={10} />
              </button>
            </div>
          ))}
        </div>

        <div className="code-pty-controls">
          {profiles.length > 0 && (
            <select
              className="form-input code-pty-shell-select"
              aria-label={t('code.ptyShellAria')}
              value={selectedShellId}
              disabled={isSpawning}
              onChange={(e) => handleShellSelectChange(e.target.value)}
            >
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="btn-secondary-sm"
            aria-label={t('code.ptyNewTab')}
            title={t('code.ptyNewTab')}
            disabled={isSpawning || profiles.length === 0}
            onClick={() => void createSession(selectedShellId || null)}
          >
            {isSpawning ? <Loader2 size={12} className="spin-icon" /> : <Plus size={12} />}
          </button>
          <button
            type="button"
            className="btn-secondary-sm"
            aria-label={t('code.ptyClear')}
            title={t('code.ptyClear')}
            disabled={!activeSession}
            onClick={handleClear}
          >
            <Eraser size={12} />
          </button>
          <button
            type="button"
            className="btn-secondary-sm"
            aria-label={t('code.ptyRestart')}
            title={t('code.ptyRestart')}
            disabled={isSpawning || profiles.length === 0}
            onClick={() => void handleRestartActive()}
          >
            <RotateCw size={12} />
          </button>
          <button
            type="button"
            className="btn-secondary-sm"
            disabled={!activeSession}
            onClick={() => void handleAskAi()}
          >
            <MessageSquarePlus size={12} />
            <span>{t('code.ptyAskAi')}</span>
          </button>
        </div>
      </div>

      {presets.length > 0 && (
        <div className="code-pty-presets">
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="code-preset-chip"
              onClick={() => void handleRunPreset(preset.command)}
            >
              {preset.label}
            </button>
          ))}
        </div>
      )}

      <div
        ref={stageRef}
        className="code-pty-stage"
        onClick={() => termRef.current?.focus()}
      >
        {!activeSession && (
          <div className="code-pty-empty">
            {isSpawning ? (
              <>
                <Loader2 size={14} className="spin-icon" />
                <span>{t('code.ptyStarting')}</span>
              </>
            ) : (
              <span>{t('code.ptyEmpty')}</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
