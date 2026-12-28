import type { ITheme } from '@xterm/xterm';
import type { TerminalShellProfile } from '../types';

export const PREFERRED_SHELL_STORAGE_KEY = 'gufo-code-terminal-shell';
export const DEFAULT_TERMINAL_HEIGHT = 280;
export const MIN_TERMINAL_HEIGHT = 160;

/** 讀取使用者上次選擇的終端機 Shell ID。 */
export function loadPreferredShellId(): string | null {
  try {
    const raw = localStorage.getItem(PREFERRED_SHELL_STORAGE_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

/** 儲存使用者選擇的終端機 Shell ID。 */
export function savePreferredShellId(shellId: string): void {
  try {
    localStorage.setItem(PREFERRED_SHELL_STORAGE_KEY, shellId);
  } catch {
    // 忽略儲存配額或隱私環境例外
  }
}

/** 依偏好與系統偵測結果決定預設開啟的 Shell ID。 */
export function pickInitialShellId(
  profiles: TerminalShellProfile[],
  preferredId: string | null,
): string | null {
  if (profiles.length === 0) return null;
  if (preferredId && profiles.some((p) => p.id === preferredId)) {
    return preferredId;
  }
  const fallback = profiles.find((p) => p.isDefault) ?? profiles[0];
  return fallback.id;
}

/** 限制底部終端機面板高度於安全範圍內。 */
export function clampTerminalHeight(px: number, maxPx: number): number {
  const safeMax = Math.max(240, Math.floor(maxPx));
  return Math.max(MIN_TERMINAL_HEIGHT, Math.min(safeMax, Math.round(px)));
}

/** 移除 ANSI 控制碼，供擷取終端機輸出交給 AI 分析。 */
export function stripTerminalAnsi(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[()][A-B0-2]/g, '');
}

/** 將終端機最近輸出整理成可直接帶入程式對話的提示文字。 */
export function formatTerminalExcerptForChat(
  shellLabel: string,
  workspaceName: string,
  rawExcerpt: string,
): string {
  const cleaned = stripTerminalAnsi(rawExcerpt).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const tail = cleaned.length > 6000 ? `...(已省略較早輸出)...\n${cleaned.slice(-6000)}` : cleaned;
  const header = workspaceName
    ? `以下是工作區 \`${workspaceName}\` 的 ${shellLabel} 終端機最近輸出，請協助分析原因或建議下一步：`
    : `以下是 ${shellLabel} 終端機最近輸出，請協助分析原因或建議下一步：`;
  return `${header}\n\`\`\`text\n${tail || '(無輸出)'}\n\`\`\``;
}

/** 與 Gufo Studio `#0f1218` 深色終端舞台一致的 xterm.js 配色。 */
export const XTERM_DARK_THEME: ITheme = {
  background: '#0f1218',
  foreground: '#e2e8f0',
  cursor: '#38bdf8',
  cursorAccent: '#0f1218',
  selectionBackground: 'rgba(56, 189, 248, 0.3)',
  selectionForeground: '#f8fafc',
  black: '#1e293b',
  red: '#fb7185',
  green: '#34d399',
  yellow: '#fbbf24',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#22d3ee',
  white: '#e2e8f0',
  brightBlack: '#64748b',
  brightRed: '#fda4af',
  brightGreen: '#6ee7b7',
  brightYellow: '#fde68a',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#f8fafc',
};
