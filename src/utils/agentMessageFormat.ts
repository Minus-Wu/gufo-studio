import type { AgentImageRef, AgentMessage, AgentToolCall } from '../types';
import type { TranslationKey } from './i18n';

export type TranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

export interface ParsedUserMessage {
  kind: 'task' | 'plain';
  body: string;
  context: string | null;
  systemReminders: string[];
  copyText: string;
}

const REMINDER_TAG_RE = /<system-reminder>([\s\S]*?)<\/system-reminder>/gi;
const CAVEAT_TAG_RE = /<local-command-caveat>([\s\S]*?)<\/local-command-caveat>/gi;
const BACKGROUND_PREFIX_RE = /^Background\s*(?:\([^)]*\))?\s*:\s*/i;
const TASK_SEPARATOR_RE = /\n{1,3}Task:\s*\n/i;
const TASK_PREFIX_RE = /^Task:\s*\n/i;

/**
 * 解析使用者訊息中的系統提示與 Claude Code 委派任務結構（Background / Task）。
 */
export function parseUserMessageContent(raw: string): ParsedUserMessage {
  const normalized = (raw ?? '').replace(/\r\n/g, '\n');
  const systemReminders: string[] = [];

  let stripped = normalized.replace(REMINDER_TAG_RE, (_m, inner: string) => {
    const clean = inner.trim();
    if (clean) systemReminders.push(clean);
    return '\n';
  });
  stripped = stripped.replace(CAVEAT_TAG_RE, (_m, inner: string) => {
    const clean = inner.trim();
    if (clean) systemReminders.push(clean);
    return '\n';
  });
  stripped = stripped.trim();

  if (BACKGROUND_PREFIX_RE.test(stripped)) {
    const sepMatch = TASK_SEPARATOR_RE.exec(stripped);
    if (sepMatch && sepMatch.index !== undefined) {
      const bgRaw = stripped
        .slice(0, sepMatch.index)
        .replace(BACKGROUND_PREFIX_RE, '')
        .trim();
      const taskBody = stripped.slice(sepMatch.index + sepMatch[0].length).trim();
      if (taskBody) {
        return {
          kind: 'task',
          body: taskBody,
          context: bgRaw || null,
          systemReminders,
          copyText: taskBody,
        };
      }
    }
  }

  if (TASK_PREFIX_RE.test(stripped)) {
    const taskBody = stripped.replace(TASK_PREFIX_RE, '').trim();
    if (taskBody) {
      return {
        kind: 'task',
        body: taskBody,
        context: null,
        systemReminders,
        copyText: taskBody,
      };
    }
  }

  return {
    kind: 'plain',
    body: stripped,
    context: null,
    systemReminders,
    copyText: stripped,
  };
}

/**
 * 判斷長文字區塊是否應預設折疊（超過指定行數或字元數）。
 */
export function shouldCollapseText(text: string, maxLines = 6, maxChars = 360): boolean {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return false;
  if (trimmed.length > maxChars) return true;
  let lines = 1;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > maxLines) return true;
    }
  }
  return false;
}

type ToolCategory = 'command' | 'read' | 'edit' | 'search' | 'browser' | 'meta' | 'other';

function classifyTool(name: string): ToolCategory {
  const lower = name.trim().toLowerCase();
  if (
    lower === 'bash' ||
    lower === 'powershell' ||
    lower === 'shell' ||
    lower === 'run_command' ||
    lower === 'terminal'
  ) {
    return 'command';
  }
  if (lower === 'read' || lower === 'read_file' || lower === 'view_file') {
    return 'read';
  }
  if (
    lower === 'edit' ||
    lower === 'write' ||
    lower === 'multiedit' ||
    lower === 'edit_file' ||
    lower === 'write_file' ||
    lower === 'notebookedit'
  ) {
    return 'edit';
  }
  if (
    lower === 'grep' ||
    lower === 'glob' ||
    lower === 'websearch' ||
    lower === 'webfetch' ||
    lower === 'toolsearch' ||
    lower === 'search_web' ||
    lower === 'grep_search' ||
    lower === 'find_by_name'
  ) {
    return 'search';
  }
  if (lower.startsWith('mcp__claude_browser__') || lower.includes('browser_')) {
    return 'browser';
  }
  if (
    lower === 'mcp__ccd_turn__update_plan' ||
    lower === 'mcp__ccd_turn__wrap_up' ||
    lower === 'mcp__ccd_session__mark_chapter' ||
    lower === 'todowrite'
  ) {
    return 'meta';
  }
  return 'other';
}

function basenameFromPath(raw: string): string | null {
  const trimmed = raw.trim().replace(/^["']|["']$/g, '');
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  if (parts.length === 0) return null;
  const last = parts[parts.length - 1];
  return last.length <= 64 ? last : `${last.slice(0, 61)}…`;
}

/**
 * 從工具呼叫的 summary 或 input 擷取精簡檔名（如 `iso.png`、`hair.wgsl`）。
 */
export function extractToolTargetName(tc: AgentToolCall): string | null {
  const firstImgLabel = tc.images?.find((img) => img.label?.trim())?.label?.trim();
  if (firstImgLabel) return firstImgLabel;

  const summary = (tc.summary ?? '').trim();
  if (summary && !summary.includes('\n')) {
    const cleaned = summary.replace(/^(?:file_path|path|Path)\s*[:=]\s*/i, '').trim();
    if (cleaned.includes('/') || cleaned.includes('\\') || /\.[a-z0-9]{1,8}$/i.test(cleaned)) {
      const base = basenameFromPath(cleaned);
      if (base) return base;
    }
  }

  const input = (tc.input ?? '').trim();
  if (input && !input.startsWith('{') && !input.includes('\n')) {
    const base = basenameFromPath(input);
    if (base) return base;
  }
  return null;
}

export interface ToolGroupSummary {
  label: string;
  errorCount: number;
  images: AgentImageRef[];
}

/**
 * 依 Claude Code 檢視風格產生工具群組摘要文字與彙整縮圖清單。
 */
export function summarizeToolGroup(toolCalls: AgentToolCall[], t: TranslateFn): ToolGroupSummary {
  const counts: Record<ToolCategory, number> = {
    command: 0,
    read: 0,
    edit: 0,
    search: 0,
    browser: 0,
    meta: 0,
    other: 0,
  };
  const singleTarget: Partial<Record<ToolCategory, string | null>> = {};
  let errorCount = 0;
  const images: AgentImageRef[] = [];
  const seenImgIds = new Set<string>();

  for (const tc of toolCalls) {
    const cat = classifyTool(tc.name);
    counts[cat] += 1;
    if (counts[cat] === 1 && (cat === 'read' || cat === 'edit')) {
      singleTarget[cat] = extractToolTargetName(tc);
    }
    if (tc.isError) errorCount += 1;
    for (const img of tc.images ?? []) {
      if (!seenImgIds.has(img.id)) {
        seenImgIds.add(img.id);
        images.push(img);
      }
    }
  }

  const nonMetaTotal =
    counts.command + counts.read + counts.edit + counts.search + counts.browser + counts.other;
  const parts: string[] = [];

  if (counts.command > 0) {
    parts.push(
      counts.command === 1
        ? t('agentHistory.toolSummaryCommandOne')
        : t('agentHistory.toolSummaryCommandMany', { count: counts.command }),
    );
  }
  if (counts.read > 0) {
    const target = singleTarget.read;
    if (counts.read === 1 && target) {
      parts.push(t('agentHistory.toolSummaryReadFile', { name: target }));
    } else if (counts.read === 1) {
      parts.push(t('agentHistory.toolSummaryReadOne'));
    } else {
      parts.push(t('agentHistory.toolSummaryReadMany', { count: counts.read }));
    }
  }
  if (counts.edit > 0) {
    const target = singleTarget.edit;
    if (counts.edit === 1 && target) {
      parts.push(t('agentHistory.toolSummaryEditFile', { name: target }));
    } else if (counts.edit === 1) {
      parts.push(t('agentHistory.toolSummaryEditOne'));
    } else {
      parts.push(t('agentHistory.toolSummaryEditMany', { count: counts.edit }));
    }
  }
  if (counts.search > 0) {
    parts.push(t('agentHistory.toolSummarySearch', { count: counts.search }));
  }
  if (counts.browser > 0) {
    parts.push(t('agentHistory.toolSummaryBrowser', { count: counts.browser }));
  }
  if (counts.other > 0) {
    parts.push(t('agentHistory.toolSummaryOther', { count: counts.other }));
  }
  if (nonMetaTotal === 0 && counts.meta > 0) {
    parts.push(t('agentHistory.toolSummaryMeta', { count: counts.meta }));
  }
  if (errorCount > 0) {
    parts.push(t('agentHistory.toolSummaryFailed', { count: errorCount }));
  }

  const label =
    parts.length > 0 ? parts.join('、') : t('agentHistory.toolsTitle', { count: toolCalls.length });
  return { label, errorCount, images };
}

/**
 * 依訊息與工具出現順序蒐集整則對話內所有去重後的圖片參照，供燈箱左右切換使用。
 */
export function collectConversationImages(messages: AgentMessage[]): AgentImageRef[] {
  const out: AgentImageRef[] = [];
  const seen = new Set<string>();
  for (const msg of messages) {
    for (const img of msg.images ?? []) {
      if (!seen.has(img.id)) {
        seen.add(img.id);
        out.push(img);
      }
    }
    for (const tc of msg.toolCalls) {
      for (const img of tc.images ?? []) {
        if (!seen.has(img.id)) {
          seen.add(img.id);
          out.push(img);
        }
      }
    }
  }
  return out;
}
