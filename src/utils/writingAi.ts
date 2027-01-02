import {
  ChatReasoningEffort,
  LoreCategory,
  PendingCodeToChat,
  ServerReasoningEffort,
  ServerStatus,
  WritingChapter,
  WritingLoreCard,
  WritingWorkDetail,
  WritingWorkFormat,
} from '../types';
import { estimateTextTokens } from './chatHelpers';
import { ApiChatMessage } from './chatRequest';
import { streamRound } from './chatRound';
import { isImageModelFamily } from './imageModels';
import {
  AggregatedToolCall,
  OpenAiToolDefinition,
  safeParseToolArgs,
} from './toolCalling';
import { getWritingFormat } from './writingFormats';
import { LORE_CATEGORY_KEYS } from './writingHelpers';

export type WritingAiAction =
  | 'continue'
  | 'draft_from_synopsis'
  | 'outline'
  | 'extract_lore'
  | 'critique'
  | 'polish'
  | 'expand'
  | 'shorten'
  | 'rewrite'
  | 'convert_format'
  | 'director_world'
  | 'director_plot'
  | 'director_review'
  | 'director_consistency'
  | 'custom';

export interface WritingAiContextOptions {
  includeProjectInstructions: boolean;
  includeWorkMeta: boolean;
  includeLore: boolean;
  includeSharedLore: boolean;
  includePrevChapter: boolean;
  includeCurrentChapter: boolean;
  /** 不帶入的設定卡（作品與共用設定集）。記錄排除而非選取，切換作品或新增卡片後才不會漏送。 */
  excludedLoreIds: string[];
}

export const DEFAULT_WRITING_AI_CONTEXT: WritingAiContextOptions = {
  includeProjectInstructions: true,
  includeWorkMeta: true,
  includeLore: true,
  includeSharedLore: true,
  includePrevChapter: true,
  includeCurrentChapter: true,
  excludedLoreIds: [],
};

export interface WritingLlmSettings {
  status: ServerStatus;
  incognito: boolean;
  modelFamily: string;
  thinkMode: boolean;
  reasoningEffort: ChatReasoningEffort;
  temperature: number;
  loopGuard?: boolean;
  maxThinkingTokens?: number;
  reasoningBudget?: number;
}

export function resolveWritingLlmSettings(params: {
  status: ServerStatus;
  incognito: boolean;
  modelFamily?: string;
  defaultThink?: 'off' | 'on' | 'auto';
  defaultReasoningEffort?: ServerReasoningEffort;
  defaultTemperature?: number;
  thinkOverride?: boolean | null;
  tempOverride?: number | null;
}): WritingLlmSettings {
  const effectiveFamily = params.status.model_family || params.modelFamily || 'qwen3.8-flash-next';
  const thinkMode = params.thinkOverride ?? params.defaultThink === 'on';
  const reasoningEffort: ChatReasoningEffort = thinkMode
    ? params.defaultReasoningEffort && params.defaultReasoningEffort !== 'auto'
      ? params.defaultReasoningEffort
      : 'auto'
    : 'none';
  const temperature =
    params.tempOverride ?? (params.defaultTemperature && params.defaultTemperature > 0 ? params.defaultTemperature : 0.7);
  return {
    status: params.status,
    incognito: params.incognito,
    modelFamily: effectiveFamily,
    thinkMode,
    reasoningEffort,
    temperature,
  };
}

export function isWritingEngineReady(status: ServerStatus, modelFamily?: string): boolean {
  const effectiveFamily = status.model_family || modelFamily || 'qwen3.8-flash-next';
  return status.state === 'running' && !isImageModelFamily(effectiveFamily);
}

export interface WritingLlmStreamResult {
  content: string;
  reasoning: string;
  toolCalls: AggregatedToolCall[];
}

/**
 * 文本創作各處共用的串流 LLM 呼叫器。
 * 無痕模式強制帶入 `cache_prompt: false`，並完整支援原生 `tool_calls` 聚合。
 * 模型陷入重複迴圈時與對話相同：中止、丟棄該次內容並重試。
 */
export async function streamWritingLlm(params: {
  llm: WritingLlmSettings;
  messages: ApiChatMessage[];
  tools?: OpenAiToolDefinition[];
  signal: AbortSignal;
  temperatureOverride?: number;
  onDelta?: (snapshot: { content: string; reasoning: string }) => void;
}): Promise<WritingLlmStreamResult> {
  const { llm, messages, tools, signal, temperatureOverride, onDelta } = params;
  let content = '';
  let reasoning = '';
  const emit = () => onDelta?.({ content, reasoning });

  const result = await streamRound({
    settings: {
      endpoint: llm.status.endpoint,
      apiKey: llm.status.api_key,
      model: llm.status.served_model_name || 'default',
      modelFamily: llm.modelFamily,
      temperature: temperatureOverride ?? llm.temperature,
      thinkMode: llm.thinkMode,
      reasoningEffort: llm.reasoningEffort,
      incognito: llm.incognito,
      loopGuard: llm.loopGuard,
      maxThinkingTokens: llm.maxThinkingTokens,
      reasoningBudget: llm.reasoningBudget,
    },
    signal,
    messages,
    tools,
    onDelta: (delta) => {
      content += delta.content;
      reasoning += delta.reasoning;
      emit();
    },
    checkpoint: () => {
      const saved = { content, reasoning };
      return () => {
        ({ content, reasoning } = saved);
        emit();
      };
    },
    onRetry: () => {},
  });

  if (result.looped) {
    if (!result.content) {
      throw new Error('模型陷入重複迴圈，重試後仍未完成。請調整指示或思考設定後再試。');
    }
    content = result.content;
    emit();
  }

  return {
    content: result.content,
    reasoning: result.reasoning,
    toolCalls: result.toolCalls,
  };
}

const LORE_LABELS: Record<LoreCategory, string> = {
  character: '角色',
  location: '地點',
  world: '世界觀',
  outline: '大綱',
  note: '筆記',
};

const VALID_LORE_CATEGORIES = new Set<LoreCategory>([
  'character',
  'location',
  'world',
  'outline',
  'note',
]);

function normalizeLoreCategory(raw: unknown): LoreCategory {
  if (typeof raw !== 'string') return 'note';
  const v = raw.trim().toLowerCase();
  if (VALID_LORE_CATEGORIES.has(v as LoreCategory)) return v as LoreCategory;
  const zhMap: Record<string, LoreCategory> = {
    角色: 'character',
    人物: 'character',
    地點: 'location',
    場景: 'location',
    世界觀: 'world',
    設定: 'world',
    大綱: 'outline',
    筆記: 'note',
  };
  return zhMap[raw.trim()] ?? 'note';
}

// ── 結構化提案型別與 Function Calling 工具定義 ──

export interface WritingChoiceOption {
  id: string;
  title: string;
  description: string;
  prompt?: string;
}

export interface WritingLoreProposalItem {
  category: LoreCategory;
  title: string;
  aliases: string;
  content: string;
}

export interface WritingChapterProposalItem {
  title: string;
  synopsis: string;
  content?: string;
}

export interface WritingWorkMetaProposal {
  title?: string;
  summary?: string;
  tags?: string[];
  stylePrompt?: string;
}

export type WritingChapterEditMode =
  | 'replace_selection'
  | 'replace_passage'
  | 'append'
  | 'replace_all'
  | 'update_synopsis';

export interface WritingChapterEditProposal {
  mode: WritingChapterEditMode;
  reason?: string;
  originalText?: string;
  newText: string;
}

export type WritingProposal =
  | { id: string; kind: 'choices'; prompt?: string; options: WritingChoiceOption[] }
  | { id: string; kind: 'lore'; entries: WritingLoreProposalItem[] }
  | { id: string; kind: 'chapters'; chapters: WritingChapterProposalItem[] }
  | { id: string; kind: 'work_meta'; meta: WritingWorkMetaProposal }
  | { id: string; kind: 'chapter_edit'; edit: WritingChapterEditProposal };

export const WRITING_TOOL_OFFER_CHOICES: OpenAiToolDefinition = {
  type: 'function',
  function: {
    name: 'offer_choices',
    description:
      'Present 2 to 5 clickable creative direction choices (e.g. Option A/B/C) so the author can click one directly to continue.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Optional short question above the choices.' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              description: { type: 'string' },
              prompt: { type: 'string' },
            },
            required: ['title', 'description'],
          },
        },
      },
      required: ['options'],
    },
  },
};

export const WRITING_TOOL_PROPOSE_LORE: OpenAiToolDefinition = {
  type: 'function',
  function: {
    name: 'propose_lore_entries',
    description:
      'Propose individual lorebook cards (characters, locations, world rules, outlines, notes) so the author can add or update each card with one click.',
    parameters: {
      type: 'object',
      properties: {
        entries: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              category: {
                type: 'string',
                enum: ['character', 'location', 'world', 'outline', 'note'],
              },
              title: { type: 'string' },
              aliases: { type: 'string' },
              content: { type: 'string' },
            },
            required: ['category', 'title', 'content'],
          },
        },
      },
      required: ['entries'],
    },
  },
};

export const WRITING_TOOL_PROPOSE_CHAPTERS: OpenAiToolDefinition = {
  type: 'function',
  function: {
    name: 'propose_chapters',
    description:
      'Propose structured chapters (title and synopsis, optional content) so the author can create them individually or in batch.',
    parameters: {
      type: 'object',
      properties: {
        chapters: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              synopsis: { type: 'string' },
              content: { type: 'string' },
            },
            required: ['title', 'synopsis'],
          },
        },
      },
      required: ['chapters'],
    },
  },
};

export const WRITING_TOOL_PROPOSE_WORK_META: OpenAiToolDefinition = {
  type: 'function',
  function: {
    name: 'propose_work_meta',
    description:
      'Propose updates to work metadata (title, summary, tags, style_prompt) so the author can apply them with one click.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        summary: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        style_prompt: { type: 'string' },
      },
    },
  },
};

export const WRITING_TOOL_PROPOSE_CHAPTER_EDIT: OpenAiToolDefinition = {
  type: 'function',
  function: {
    name: 'propose_chapter_edit',
    description:
      'Propose a targeted edit to the current chapter or outline with a diff preview. For replace_passage, copy original_text verbatim from the current chapter.',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['replace_selection', 'replace_passage', 'append', 'replace_all', 'update_synopsis'],
        },
        reason: { type: 'string' },
        original_text: { type: 'string' },
        new_text: { type: 'string' },
      },
      required: ['mode', 'new_text'],
    },
  },
};

export const WRITING_DIRECTOR_TOOLS: OpenAiToolDefinition[] = [
  WRITING_TOOL_OFFER_CHOICES,
  WRITING_TOOL_PROPOSE_LORE,
  WRITING_TOOL_PROPOSE_CHAPTERS,
  WRITING_TOOL_PROPOSE_WORK_META,
  WRITING_TOOL_PROPOSE_CHAPTER_EDIT,
];

const VALID_EDIT_MODES = new Set<WritingChapterEditMode>([
  'replace_selection',
  'replace_passage',
  'append',
  'replace_all',
  'update_synopsis',
]);

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function buildProposalFromAction(
  name: string,
  args: Record<string, unknown>,
  fallbackId: string,
): WritingProposal | null {
  if (name === 'offer_choices' && Array.isArray(args.options)) {
    const options: WritingChoiceOption[] = args.options
      .map((item, idx) => {
        if (!item || typeof item !== 'object') return null;
        const o = item as Record<string, unknown>;
        const title = str(o.title);
        const description = str(o.description);
        if (!title) return null;
        return {
          id: str(o.id) || `opt-${idx + 1}`,
          title,
          description,
          ...(str(o.prompt) ? { prompt: str(o.prompt) } : {}),
        };
      })
      .filter((x): x is WritingChoiceOption => x !== null);
    if (options.length === 0) return null;
    return {
      id: fallbackId,
      kind: 'choices',
      ...(str(args.prompt) ? { prompt: str(args.prompt) } : {}),
      options,
    };
  }

  if (name === 'propose_lore_entries' && Array.isArray(args.entries)) {
    const entries: WritingLoreProposalItem[] = args.entries
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const o = item as Record<string, unknown>;
        const title = str(o.title);
        const content = str(o.content);
        if (!title) return null;
        return {
          category: normalizeLoreCategory(o.category),
          title: title.slice(0, 80),
          aliases: str(o.aliases).slice(0, 120),
          content,
        };
      })
      .filter((x): x is WritingLoreProposalItem => x !== null);
    if (entries.length === 0) return null;
    return { id: fallbackId, kind: 'lore', entries };
  }

  if (name === 'propose_chapters' && Array.isArray(args.chapters)) {
    const chapters: WritingChapterProposalItem[] = args.chapters
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const o = item as Record<string, unknown>;
        const title = str(o.title);
        if (!title) return null;
        const content = str(o.content);
        return {
          title: title.slice(0, 100),
          synopsis: str(o.synopsis),
          ...(content ? { content } : {}),
        };
      })
      .filter((x): x is WritingChapterProposalItem => x !== null);
    if (chapters.length === 0) return null;
    return { id: fallbackId, kind: 'chapters', chapters };
  }

  if (name === 'propose_work_meta') {
    const meta: WritingWorkMetaProposal = {};
    if (str(args.title)) meta.title = str(args.title).slice(0, 120);
    if (typeof args.summary === 'string' && args.summary.trim()) meta.summary = args.summary.trim();
    if (Array.isArray(args.tags)) {
      const tags = args.tags.map((t) => str(t)).filter(Boolean);
      if (tags.length > 0) meta.tags = tags;
    }
    const stylePrompt = str(args.style_prompt ?? args.stylePrompt);
    if (stylePrompt) meta.stylePrompt = stylePrompt;
    if (Object.keys(meta).length === 0) return null;
    return { id: fallbackId, kind: 'work_meta', meta };
  }

  if (name === 'propose_chapter_edit') {
    const rawMode = str(args.mode) as WritingChapterEditMode;
    const mode = VALID_EDIT_MODES.has(rawMode) ? rawMode : 'append';
    const newText = typeof args.new_text === 'string' ? args.new_text : typeof args.newText === 'string' ? args.newText : '';
    if (!newText.trim()) return null;
    const originalText =
      typeof args.original_text === 'string'
        ? args.original_text
        : typeof args.originalText === 'string'
          ? args.originalText
          : undefined;
    return {
      id: fallbackId,
      kind: 'chapter_edit',
      edit: {
        mode,
        ...(str(args.reason) ? { reason: str(args.reason) } : {}),
        ...(originalText ? { originalText } : {}),
        newText: newText.trim(),
      },
    };
  }

  return null;
}

const KNOWN_ACTION_NAMES = new Set([
  'offer_choices',
  'propose_lore_entries',
  'propose_chapters',
  'propose_work_meta',
  'propose_chapter_edit',
]);

function parseJsonFallbackProposals(
  rawContent: string,
  startIdx: number,
): { cleanContent: string; proposals: WritingProposal[] } {
  const proposals: WritingProposal[] = [];
  let seq = startIdx;

  const blockRegex = /```(?:writing-actions|json)\s*\r?\n([\s\S]*?)```/gi;
  const cleanContent = rawContent
    .replace(blockRegex, (fullMatch, jsonBody: string) => {
      try {
        const parsed: unknown = JSON.parse(jsonBody.trim());
        const added: WritingProposal[] = [];

        const pushObj = (obj: Record<string, unknown>) => {
          const actionName = str(obj.tool ?? obj.action ?? obj.name);
          if (KNOWN_ACTION_NAMES.has(actionName)) {
            const payload =
              obj.arguments && typeof obj.arguments === 'object'
                ? (obj.arguments as Record<string, unknown>)
                : obj.args && typeof obj.args === 'object'
                  ? (obj.args as Record<string, unknown>)
                  : obj;
            const prop = buildProposalFromAction(actionName, payload, `prop-fb-${seq++}`);
            if (prop) added.push(prop);
            return;
          }
          // 支援簡寫：{ choices: [...] } / { options: [...] } / { entries: [...] } / { chapters: [...] }
          if (Array.isArray(obj.options)) {
            const p = buildProposalFromAction('offer_choices', obj, `prop-fb-${seq++}`);
            if (p) added.push(p);
          }
          if (Array.isArray(obj.entries)) {
            const p = buildProposalFromAction('propose_lore_entries', obj, `prop-fb-${seq++}`);
            if (p) added.push(p);
          }
          if (Array.isArray(obj.chapters)) {
            const p = buildProposalFromAction('propose_chapters', obj, `prop-fb-${seq++}`);
            if (p) added.push(p);
          }
          if (obj.mode && (obj.new_text || obj.newText)) {
            const p = buildProposalFromAction('propose_chapter_edit', obj, `prop-fb-${seq++}`);
            if (p) added.push(p);
          }
        };

        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item && typeof item === 'object') pushObj(item as Record<string, unknown>);
          }
        } else if (parsed && typeof parsed === 'object') {
          pushObj(parsed as Record<string, unknown>);
        }

        if (added.length > 0) {
          proposals.push(...added);
          return '';
        }
      } catch {
        // 不是合法的提案 JSON，保留原始區塊顯示
      }
      return fullMatch;
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { cleanContent, proposals };
}

/**
 * 解析右側 AI 協作的回覆：優先擷取原生 `tool_calls`，
 * 並相容以 ```` ```writing-actions ```` 或 ```` ```json ```` 區塊回傳提案的本機模型。
 */
export function extractWritingProposals(
  rawContent: string,
  toolCalls: AggregatedToolCall[] = [],
): { cleanContent: string; proposals: WritingProposal[] } {
  const proposals: WritingProposal[] = [];
  let seq = 1;

  for (const tc of toolCalls) {
    const { args, error } = safeParseToolArgs(tc.function.arguments);
    if (error) continue;
    const prop = buildProposalFromAction(tc.function.name, args, tc.id || `prop-${seq++}`);
    if (prop) proposals.push(prop);
  }

  const fb = parseJsonFallbackProposals(rawContent, seq);
  proposals.push(...fb.proposals);
  return { cleanContent: fb.cleanContent, proposals };
}

/** 解析側欄「章節 AI 規劃」回覆（tool_calls → JSON 區塊 → Markdown 條列退回）。 */
export function parseChapterPlanResponse(
  rawContent: string,
  toolCalls: AggregatedToolCall[] = [],
): WritingChapterProposalItem[] {
  const { proposals } = extractWritingProposals(rawContent, toolCalls);
  const fromStructured = proposals
    .filter((p): p is Extract<WritingProposal, { kind: 'chapters' }> => p.kind === 'chapters')
    .flatMap((p) => p.chapters);
  if (fromStructured.length > 0) return fromStructured;

  // 若模型直接輸出純 JSON 陣列或物件
  try {
    const trimmed = rawContent.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      const parsed: unknown = JSON.parse(trimmed);
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).chapters)
          ? ((parsed as Record<string, unknown>).chapters as unknown[])
          : [];
      const fromJson = list
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const o = item as Record<string, unknown>;
          const title = str(o.title);
          return title ? { title, synopsis: str(o.synopsis || o.summary || o.description) } : null;
        })
        .filter((x): x is WritingChapterProposalItem => x !== null);
      if (fromJson.length > 0) return fromJson;
    }
  } catch {
    // 退回 Markdown 條列解析
  }

  const lines = rawContent.replace(/\r\n/g, '\n').split('\n');
  const results: WritingChapterProposalItem[] = [];
  let current: WritingChapterProposalItem | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const itemMatch = /^(?:[-*•]|\d+[.)、])\s*\*{0,2}(.+?)\*{0,2}(?:[：:]\s*(.*))?$/.exec(line);
    const headingMatch = /^#{1,4}\s+(.+)$/.exec(line);
    if (headingMatch) {
      if (current) results.push(current);
      current = { title: headingMatch[1].replace(/\*\*/g, '').trim(), synopsis: '' };
    } else if (itemMatch && (itemMatch[2] !== undefined || /^第.+章/.test(itemMatch[1]))) {
      if (current) results.push(current);
      current = {
        title: itemMatch[1].replace(/\*\*/g, '').trim(),
        synopsis: (itemMatch[2] ?? '').trim(),
      };
    } else if (current) {
      current.synopsis = current.synopsis ? `${current.synopsis}\n${line}` : line;
    }
  }
  if (current) results.push(current);
  return results.filter((c) => c.title.length > 0).slice(0, 12);
}

/** 解析側欄「設定集 AI 抽取／發想」回覆（tool_calls → JSON 區塊 → Markdown 退回）。 */
export function parseLoreProposalResponse(
  rawContent: string,
  toolCalls: AggregatedToolCall[] = [],
): WritingLoreProposalItem[] {
  const { proposals } = extractWritingProposals(rawContent, toolCalls);
  const fromStructured = proposals
    .filter((p): p is Extract<WritingProposal, { kind: 'lore' }> => p.kind === 'lore')
    .flatMap((p) => p.entries);
  if (fromStructured.length > 0) return fromStructured;

  try {
    const trimmed = rawContent.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      const parsed: unknown = JSON.parse(trimmed);
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).entries)
          ? ((parsed as Record<string, unknown>).entries as unknown[])
          : [];
      const fromJson = list
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const o = item as Record<string, unknown>;
          const title = str(o.title);
          if (!title) return null;
          return {
            category: normalizeLoreCategory(o.category),
            title,
            aliases: str(o.aliases),
            content: str(o.content || o.description),
          };
        })
        .filter((x): x is WritingLoreProposalItem => x !== null);
      if (fromJson.length > 0) return fromJson;
    }
  } catch {
    // 退回 Markdown 條列解析
  }

  const lines = rawContent.replace(/\r\n/g, '\n').split('\n');
  const results: WritingLoreProposalItem[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(?:[-*•]|\d+[.)、])\s*(?:\[([^\]]+)\]\s*)?\*{0,2}([^：:*]+?)\*{0,2}[：:]\s*(.+)$/.exec(line);
    if (match) {
      results.push({
        category: normalizeLoreCategory(match[1] ?? 'note'),
        title: match[2].trim().slice(0, 60),
        aliases: '',
        content: match[3].trim(),
      });
    }
  }
  return results.slice(0, 12);
}

const MAX_PREV_CHAPTER_TAIL = 900;
const MAX_CURRENT_CHAPTER_CHARS = 8000;
/** 共用設定集會隨專案累積，超過此字數時只完整帶入最相關的卡片，其餘僅列名稱。 */
export const MAX_SHARED_LORE_CHARS = 6000;

/** 偵測本章文字或大綱中提及的設定卡 ID（比對標題與逗號分隔別名）。 */
export function findMentionedLoreIds(lore: WritingLoreCard[], text: string): Set<string> {
  const result = new Set<string>();
  const hay = text.toLowerCase();
  if (!hay.trim()) return result;

  for (const entry of lore) {
    const terms = [
      entry.title.trim(),
      ...entry.aliases
        .split(/[,，、]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ].filter((t) => t.length >= 1);

    if (terms.some((term) => hay.includes(term.toLowerCase()))) {
      result.add(entry.id);
    }
  }
  return result;
}

/** 長章節保留開頭與結尾，避免無上限撐爆語言引擎的 context。 */
function trimChapterText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const headLen = Math.floor(maxChars * 0.25);
  const tailLen = maxChars - headLen;
  return `${trimmed.slice(0, headLen)}\n\n…（中段已節錄省略）…\n\n${trimmed.slice(-tailLen)}`;
}

export function normalizeLoreTitle(title: string): string {
  return title.trim().toLowerCase();
}

/** 作品已有同名設定卡時以作品為準，不再使用共用設定集的那一張。 */
export function filterOverriddenSharedLore<T extends WritingLoreCard>(
  sharedLore: T[],
  workLore: WritingLoreCard[],
): T[] {
  const own = new Set(workLore.map((l) => normalizeLoreTitle(l.title)));
  return sharedLore.filter((l) => !own.has(normalizeLoreTitle(l.title)));
}

function formatLoreLine(entry: WritingLoreCard, maxChars = Infinity): string {
  const aliasPart = entry.aliases.trim() ? `（別名：${entry.aliases.trim()}）` : '';
  const body = trimChapterText(entry.content, maxChars) || '（尚未填寫細節）';
  return `- [${LORE_LABELS[entry.category]}] ${entry.title}${aliasPart}：${body}`;
}

/**
 * 決定哪些共用設定卡完整送給 AI。總字數在上限內時全部送出；
 * 超過時依「文字提及 → 世界觀 → 其他」的順序選取，其餘只送名稱。兩份清單都維持原本順序。
 */
export function planSharedLore<T extends WritingLoreCard>(
  cards: T[],
  contextText: string,
  maxChars = MAX_SHARED_LORE_CHARS,
): { full: T[]; namesOnly: T[] } {
  const mentioned = findMentionedLoreIds(cards, contextText);
  const rank = (card: T) => (mentioned.has(card.id) ? 0 : card.category === 'world' ? 1 : 2);
  const chosen = new Set<string>();
  let used = 0;
  for (const card of [...cards].sort((a, b) => rank(a) - rank(b))) {
    const length = card.title.length + card.aliases.length + card.content.trim().length;
    // 最相關的一張一定完整列入，過長時由 formatLoreLine 節錄
    if (chosen.size > 0 && used + length > maxChars) continue;
    chosen.add(card.id);
    used += length;
  }
  return {
    full: cards.filter((c) => chosen.has(c.id)),
    namesOnly: cards.filter((c) => !chosen.has(c.id)),
  };
}

export function buildWritingSystemPrompt(params: {
  projectInstructions?: string;
  detail: WritingWorkDetail;
  sharedLore?: WritingLoreCard[];
  activeChapter: WritingChapter | null;
  prevChapter: WritingChapter | null;
  contextOptions: WritingAiContextOptions;
}): { systemPrompt: string; estimatedTokens: number; namesOnlyLoreIds: string[] } {
  const {
    projectInstructions = '',
    detail,
    sharedLore = [],
    activeChapter,
    prevChapter,
    contextOptions,
  } = params;
  const format = getWritingFormat(detail.work.format);
  const excluded = new Set(contextOptions.excludedLoreIds);
  let namesOnlyLoreIds: string[] = [];
  const blocks: string[] = [
    '你是「Gufo Studio 文本創作工作台」中的專業寫作協作夥伴，協助作者構思、續寫、潤飾、審稿與維護設定集。',
    '除非作者另有指示，一律使用繁體中文（台灣）回覆。',
  ];

  if (contextOptions.includeProjectInstructions && projectInstructions.trim()) {
    blocks.push(`【專案指示】\n${projectInstructions.trim()}`);
  }

  if (contextOptions.includeWorkMeta) {
    const metaLines: string[] = [
      `標題：${detail.work.title}`,
      `類型：${detail.work.kind === 'book' ? '多章節作品' : '單篇文稿'}`,
    ];
    if (format.bodySpec) {
      metaLines.push(`格式：${format.promptName}`);
    }
    if (detail.work.tags.length > 0) {
      metaLines.push(`標籤：${detail.work.tags.join('、')}`);
    }
    if (detail.work.summary.trim()) {
      metaLines.push(`簡介：${detail.work.summary.trim()}`);
    }
    if (detail.work.stylePrompt?.trim()) {
      metaLines.push(`寫作風格與創作要求：\n${detail.work.stylePrompt.trim()}`);
    }
    blocks.push(`【作品資訊】\n${metaLines.join('\n')}`);
  }

  if (contextOptions.includeSharedLore) {
    const { full, namesOnly } = planSharedLore(
      filterOverriddenSharedLore(sharedLore, detail.lore).filter((l) => !excluded.has(l.id)),
      [
        detail.work.title,
        detail.work.summary,
        activeChapter?.title,
        activeChapter?.synopsis,
        activeChapter?.content,
      ].join('\n'),
    );
    namesOnlyLoreIds = namesOnly.map((l) => l.id);
    if (full.length > 0) {
      const lines = full.map((entry) => formatLoreLine(entry, MAX_SHARED_LORE_CHARS));
      if (namesOnly.length > 0) {
        lines.push(
          `其他共用設定（僅列名稱，內容未提供，不可自行編造細節）：${namesOnly.map((l) => l.title).join('、')}`,
        );
      }
      blocks.push(
        `【共用設定集】\n以下設定由同專案的所有作品共用；與本作品的設定不同時，以本作品為準。\n${lines.join('\n')}`,
      );
    }
  }

  if (contextOptions.includeLore) {
    const chosen = detail.lore.filter((l) => !excluded.has(l.id));
    if (chosen.length > 0) {
      blocks.push(`【相關設定集】\n${chosen.map((entry) => formatLoreLine(entry)).join('\n')}`);
    }
  }

  if (contextOptions.includePrevChapter && prevChapter && detail.work.kind === 'book') {
    const parts: string[] = [`標題：${prevChapter.title}`];
    if (prevChapter.synopsis.trim()) {
      parts.push(`大綱：${prevChapter.synopsis.trim()}`);
    }
    if (prevChapter.content.trim()) {
      const tail =
        prevChapter.content.trim().length > MAX_PREV_CHAPTER_TAIL
          ? `…${prevChapter.content.trim().slice(-MAX_PREV_CHAPTER_TAIL)}`
          : prevChapter.content.trim();
      parts.push(`結尾銜接：\n${tail}`);
    }
    blocks.push(`【前一章銜接】\n${parts.join('\n')}`);
  }

  if (contextOptions.includeCurrentChapter && activeChapter) {
    const parts: string[] = [];
    if (detail.work.kind === 'book') {
      parts.push(`章節標題：${activeChapter.title}`);
    }
    if (activeChapter.synopsis.trim()) {
      parts.push(`本章大綱 / 備註：\n${activeChapter.synopsis.trim()}`);
    }
    if (activeChapter.content.trim()) {
      parts.push(`目前正文：\n${trimChapterText(activeChapter.content, MAX_CURRENT_CHAPTER_CHARS)}`);
    } else {
      parts.push('目前正文：（空白）');
    }
    blocks.push(`【目前編輯內容】\n${parts.join('\n\n')}`);
  }

  // 格式不受脈絡勾選影響；放在最後，避免被前面的小說體正文帶偏
  if (format.bodySpec) {
    blocks.push(format.bodySpec);
  }

  const systemPrompt = blocks.join('\n\n');
  return { systemPrompt, estimatedTokens: estimateTextTokens(systemPrompt), namesOnlyLoreIds };
}

/** 為右側 AI 協作夥伴加上結構化互動提案規範。 */
export function buildWritingDirectorSystemPrompt(baseSystemPrompt: string, isBook: boolean): string {
  const rules = [
    '【互動輸出規則】',
    '回覆文字請保持簡潔好讀，不要把設定卡、章節清單、方案表格與正文混成一大段貼文。',
    '當你要提出以下內容時，請優先呼叫對應工具，讓介面顯示成可逐項點擊的互動卡片：',
    '1. 給作者挑選方向（如方案 A/B/C）→ 呼叫 `offer_choices`。',
    '2. 建議新增或更新角色／地點／世界觀／大綱／筆記設定卡 → 呼叫 `propose_lore_entries`。',
    isBook
      ? '3. 建議新增章節或規劃多章大綱 → 呼叫 `propose_chapters`。'
      : '3. 建議調整這篇文章的大綱 → 呼叫 `propose_chapter_edit`（mode: "update_synopsis"）。',
    '4. 建議修改作品標題、簡介、標籤或寫作風格 → 呼叫 `propose_work_meta`。',
    '5. 建議修改目前正文中的某個段落、續寫或更新大綱 → 呼叫 `propose_chapter_edit`（replace_passage 務必完整複製 original_text 原文）。',
    '如果環境不支援工具呼叫，可在回覆最後附一個 ```writing-actions JSON 區塊（欄位 tool 與 arguments）達成相同效果。',
  ];
  return `${baseSystemPrompt}\n\n${rules.join('\n')}`;
}

export function buildWorkFieldPrompt(
  field: 'summary' | 'stylePrompt',
  info: {
    title: string;
    kind: 'book' | 'article';
    format: WritingWorkFormat;
    tags: string[];
    summary: string;
    stylePrompt: string;
  },
): string {
  const format = getWritingFormat(info.format);
  const lines = [
    `作品標題：${info.title || '（未命名）'}`,
    `類型：${info.kind === 'book' ? '多章節作品' : '單篇文稿'}`,
    format.bodySpec ? `格式：${format.promptName}` : '',
    info.tags.length > 0 ? `標籤：${info.tags.join('、')}` : '',
    field === 'stylePrompt' && info.summary.trim() ? `簡介：${info.summary.trim()}` : '',
    field === 'summary' && info.stylePrompt.trim() ? `風格：${info.stylePrompt.trim()}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  if (field === 'summary') {
    return `${lines}\n\n請為這部作品撰寫一段吸引人且精簡的作品簡介（約 60～150 字）。只輸出簡介正文，不要加標題、引號或任何說明文字。`;
  }
  return `${lines}\n\n請為這部作品建議一段具體的「AI 寫作風格與創作指示」（約 50～120 字，涵蓋${format.styleAspects}）。只輸出該段指示文字，不要加標題、引號或說明。`;
}

export function buildSynopsisInlinePrompt(
  mode: 'generate' | 'enhance',
  existingSynopsis: string,
  instruction?: string,
  workFormat: WritingWorkFormat = 'prose',
): string {
  const { actions } = getWritingFormat(workFormat);
  const extra = instruction?.trim() ?? '';
  if (mode === 'enhance' && existingSynopsis.trim()) {
    return [
      actions.enhanceOutline,
      '只輸出優化後的大綱內容，不要加前言或結語。',
      extra && `補充要求：${extra}`,
      `【目前大綱】\n${existingSynopsis.trim()}`,
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  return [
    actions.outline,
    '只輸出大綱內容，不要加開場白或詢問句。',
    extra && `方向指示：${extra}`,
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildLoreExpandPrompt(
  lore: { category: LoreCategory; title: string; aliases: string; content: string },
  instruction?: string,
  workFormat: WritingWorkFormat = 'prose',
): string {
  const extra = instruction?.trim() ?? '';
  return [
    `請補全設定卡「[${LORE_LABELS[lore.category]}] ${lore.title || '未命名'}」的具體細節（外觀／特徵、核心動機或功能、與其他設定的關聯與可用於寫作的鉤子）。`,
    lore.aliases.trim() ? `別名：${lore.aliases.trim()}` : '',
    lore.content.trim() ? `目前內容：\n${lore.content.trim()}` : '目前內容：（空白）',
    getWritingFormat(workFormat).loreHint,
    extra ? `補充方向：${extra}` : '',
    '請只輸出可直接存入設定卡的精簡結構化內容，不要加開場白或結語。',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function buildPlanChaptersPrompt(
  existingTitles: string[],
  instruction?: string,
  workFormat: WritingWorkFormat = 'prose',
): string {
  const extra = instruction?.trim() || '請規劃接下來 3 章的標題與精簡大綱';
  const listText = existingTitles.length > 0 ? existingTitles.map((t, i) => `${i + 1}. ${t}`).join('\n') : '（目前無章節）';
  return [
    `現有章節：\n${listText}`,
    `任務：${extra}`,
    getWritingFormat(workFormat).chapterSynopsisHint,
    '請呼叫 `propose_chapters` 工具回傳各章的 `title` 與 `synopsis`。不要輸出寒暄或表格。',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function buildLoreBrainstormPrompt(
  mode: 'extract' | 'brainstorm',
  existingTitles: string[],
  instruction?: string,
  workFormat: WritingWorkFormat = 'prose',
): string {
  const { loreHint } = getWritingFormat(workFormat);
  const existing = existingTitles.length > 0 ? existingTitles.join('、') : '（尚無）';
  if (mode === 'extract') {
    return [
      `既有設定卡：${existing}`,
      '請從【目前編輯內容】與大綱中抽取值得記錄或需要更新的角色、地點、世界觀名詞與關鍵規則。',
      loreHint,
      '請呼叫 `propose_lore_entries` 工具逐張回傳（category、title、aliases、content）。',
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  const extra = instruction?.trim() || '請發想 3 張有助於推動劇情的關鍵角色或地點設定卡';
  return [
    `既有設定卡：${existing}`,
    `任務：${extra}`,
    loreHint,
    '請呼叫 `propose_lore_entries` 工具逐張回傳（category、title、aliases、content）。',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** 編輯器輸入框：依創作指示直接撰寫正文。 */
export function buildComposePrompt(
  instruction: string,
  workFormat: WritingWorkFormat = 'prose',
): string {
  const format = getWritingFormat(workFormat);
  return [...format.actions.compose, format.bodyReminder, `創作指示：${instruction.trim()}`]
    .filter(Boolean)
    .join('\n\n');
}

export function buildWritingActionPrompt(
  action: WritingAiAction,
  selectionText: string,
  customInstruction?: string,
  workFormat: WritingWorkFormat = 'prose',
): string {
  const format = getWritingFormat(workFormat);
  const { actions, bodyReminder } = format;
  const selected = selectionText.trim();
  const extra = customInstruction?.trim() ?? '';

  switch (action) {
    case 'continue':
      return [
        ...actions.continue,
        bodyReminder,
        extra && `補充要求：${extra}`,
      ]
        .filter(Boolean)
        .join('\n');
    case 'draft_from_synopsis':
      return [
        ...actions.draft,
        bodyReminder,
        extra && `補充要求：${extra}`,
      ]
        .filter(Boolean)
        .join('\n');
    case 'outline':
      return buildSynopsisInlinePrompt('generate', '', extra, workFormat);
    case 'extract_lore':
      return buildLoreBrainstormPrompt('extract', [], extra, workFormat);
    case 'critique':
      return [
        actions.critique,
        '若有明確段落可改善，請直接用 `propose_chapter_edit` 提出具體修改建議（提供 original_text 與 new_text）。',
        extra && `特別關注：${extra}`,
      ]
        .filter(Boolean)
        .join('\n');
    case 'polish':
      return [
        actions.polish,
        '請只輸出潤飾後的段落文字，不要加說明或引號。',
        bodyReminder,
        extra && `補充要求：${extra}`,
        `【選取段落】\n${selected}`,
      ]
        .filter(Boolean)
        .join('\n\n');
    case 'expand':
      return [
        actions.expand,
        '請只輸出擴寫後的段落文字，不要加說明。',
        bodyReminder,
        extra && `補充要求：${extra}`,
        `【選取段落】\n${selected}`,
      ]
        .filter(Boolean)
        .join('\n\n');
    case 'shorten':
      return [
        actions.shorten,
        '請只輸出精簡後的段落文字，不要加說明。',
        bodyReminder,
        extra && `補充要求：${extra}`,
        `【選取段落】\n${selected}`,
      ]
        .filter(Boolean)
        .join('\n\n');
    case 'rewrite':
      return [
        extra
          ? `請依以下指示改寫選取段落：${extra}`
          : actions.rewrite,
        '請只輸出改寫後的段落文字，不要加說明。',
        bodyReminder,
        `【選取段落】\n${selected}`,
      ]
        .filter(Boolean)
        .join('\n\n');
    case 'convert_format':
      return [
        `請將以下選取段落完整轉換為${format.promptName}，保留全部劇情事實、角色與事件順序，不要新增或刪減情節。`,
        '敘述改以台詞與動作呈現，無法呈現的背景資訊可改為簡短旁白。',
        '請只輸出轉換後的內容，不要加說明。',
        bodyReminder,
        extra && `補充要求：${extra}`,
        `【選取段落】\n${selected}`,
      ]
        .filter(Boolean)
        .join('\n\n');
    case 'director_world':
      return [
        '請根據目前作品的題材與簡介，發想核心世界觀與關鍵角色／地點。',
        format.loreHint,
        '請用 `propose_lore_entries` 輸出各張設定卡，並用 `offer_choices` 提供 3 個後續展開方向讓作者點擊選擇。',
      ]
        .filter(Boolean)
        .join('\n');
    case 'director_plot':
      return actions.directorPlot.join('\n');
    case 'director_review':
      return [
        '請簡短審閱目前內容的優點與可改善之處，並挑出 1～2 個最值得潤飾或補強的段落呼叫 `propose_chapter_edit`（附上精確 original_text 與改寫後 new_text）。',
        actions.directorReview,
      ]
        .filter(Boolean)
        .join('\n');
    case 'director_consistency':
      return [
        '請對照【相關設定集】與【目前編輯內容】，檢查是否有角色設定、地點、時間線或稱呼不一致的地方。',
        actions.directorConsistency,
        '若有問題，請簡潔指出並用 `propose_chapter_edit` 或 `propose_lore_entries` 提出修正卡片。',
      ]
        .filter(Boolean)
        .join('\n');
    case 'custom':
    default:
      if (selected) {
        return `${extra}\n\n【目前選取段落】\n${selected}`;
      }
      return extra;
  }
}

/** 打包作品設定與目前章節／選段，送到主「對話」頁繼續深度討論或使用工具。 */
export function formatWritingForChat(
  detail: WritingWorkDetail,
  chapter: WritingChapter | null,
  selectionText: string,
): Omit<PendingCodeToChat, 'id'> {
  const isBook = detail.work.kind === 'book';
  const { bodySpec } = getWritingFormat(detail.work.format);
  const fileBase = isBook && chapter ? `${detail.work.title}-${chapter.title}` : detail.work.title;
  const contentLines: string[] = [`# ${detail.work.title}`];
  if (detail.work.summary.trim()) contentLines.push(`簡介：${detail.work.summary.trim()}`);
  if (detail.work.stylePrompt?.trim()) {
    contentLines.push(`寫作風格：${detail.work.stylePrompt.trim()}`);
  }
  if (bodySpec) contentLines.push(`\n${bodySpec}`);
  if (chapter) {
    contentLines.push(isBook ? `\n## ${chapter.title}` : '\n## 正文');
    if (chapter.synopsis.trim()) contentLines.push(`> 大綱：${chapter.synopsis.trim()}\n`);
    contentLines.push(chapter.content.trim() || '（空白）');
  }

  const rawText = contentLines.join('\n');
  const trimmedSel = selectionText.trim();
  const prompt = trimmedSel
    ? `我正在創作「${detail.work.title}」${isBook && chapter ? `的《${chapter.title}》` : ''}，請協助討論並改進以下段落：\n\n> ${trimmedSel.replace(/\n/g, '\n> ')}`
    : `我正在創作「${detail.work.title}」${isBook && chapter ? `的《${chapter.title}》` : ''}，請先閱讀附件內容並與我討論後續方向。`;

  return {
    prompt,
    attachments: [
      {
        id: `writing-${Date.now()}`,
        name: `${fileBase}.md`,
        mimeType: 'text/markdown',
        size: rawText.length,
        content: rawText,
      },
    ],
  };
}

/** 從 AI 回覆萃取簡單的設定卡草稿（保留相容既有呼叫）。 */
export function parseExtractedLoreDraft(
  aiText: string,
  fallbackTitle: string,
): { category: LoreCategory; title: string; aliases: string; content: string } {
  const text = aiText.trim();
  let category: LoreCategory = 'note';
  let title = fallbackTitle.trim() || 'AI 整理設定';
  let aliases = '';

  const catMatch = /(?:分類|類別)[：:]\s*(角色|地點|世界觀|大綱|筆記)/.exec(text);
  if (catMatch) {
    category = normalizeLoreCategory(catMatch[1]);
  } else if (text.includes('角色')) {
    category = 'character';
  }

  const titleMatch = /^(?:#{1,4}\s*|\*\*|-\s*)?(?:標題|名稱)[：:]\s*(.+?)(?:\*\*)?$/m.exec(text);
  const headingMatch = /^#{1,3}\s+(.+)$/m.exec(text);
  if (titleMatch?.[1]?.trim()) {
    title = titleMatch[1].trim().slice(0, 60);
  } else if (headingMatch?.[1]?.trim()) {
    title = headingMatch[1].trim().slice(0, 60);
  }

  const aliasMatch = /(?:別名|關鍵字)[：:]\s*(.+)$/m.exec(text);
  if (aliasMatch?.[1]?.trim()) {
    aliases = aliasMatch[1].trim().slice(0, 80);
  }

  return { category, title, aliases, content: text };
}

export { LORE_CATEGORY_KEYS };
