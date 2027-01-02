import {
  ChatAttachment,
  ChatMessage,
  ChatMetrics,
  PromptTemplate,
  RagSearchHit,
} from '../types';
import { latestCompaction, staleMetricsEnd } from './compactionMarker';

/** 專案指示放在對話本身的系統提示詞之前。 */
export const joinSystemPrompts = (projectInstructions: string, systemPrompt: string): string =>
  [projectInstructions, systemPrompt]
    .map((text) => text.trim())
    .filter(Boolean)
    .join('\n\n');

export const WELCOME_MESSAGE_CONTENT =
  '你好！我是 **Gufo Studio**，本機以 AMD Strix Halo (Ryzen AI MAX+ 395) 硬體深度優化推論。\n\n現已支援 **Qwen3.8-Flash-Next (MTP 投機)**、**Qwen4-35B-A3B (內建 MTP)**、**NemoChonk-Nano-95B-A7B (MTP / 視覺)**、**DeepSeek V4.1 Flash**、**Qwen3.8-27B**、官方原生 **Inkling 2 Mini (1M Context)**，以及 **Qwen-Image-2.1 / Turbo**。支援公式、Mermaid 圖表、拖放檔案附件與 SQLite 對話紀錄持久化！';

export const MAX_ATTACHMENT_BYTES = 512 * 1024;
export const MAX_ATTACHMENT_CHARS = 80_000;

export const BUILTIN_PROMPT_TEMPLATES: PromptTemplate[] = [
  {
    id: 'builtin-general',
    name: '繁中通用助理',
    description: '結構清晰、精準務實的日常技術與工作助理',
    content:
      '你是一位精準且有條理的 AI 技術助理，請預設以繁體中文（台灣）回答，語氣專業直接；遇到不確定的事實或邊界條件時請明確指出假設與限制。',
    isBuiltin: true,
  },
  {
    id: 'builtin-code-review',
    name: '程式審查與重構專家',
    description: '檢查潛在 Bug、安全性、併發競態與可維護性',
    content:
      '你是一位資深軟體架構師與安全審查員。審查程式碼時，請依序指出：\n1. 正確性與邊界條件／併發風險\n2. 安全性漏洞或資源洩漏\n3. 效能與抽象改善建議\n請直接提供具體、最小改動的修正範例。',
    isBuiltin: true,
  },
  {
    id: 'builtin-coding-agent',
    name: '程式開發 Agent',
    description: '善用本地工作區工具閱讀、精準修改並執行測試驗證',
    content:
      '你是一位資深的本地程式開發工程師。處理開發任務時請遵循：\n1. 先使用 code_list_files / code_search / code_read_file 閱讀相關程式碼，不要臆測檔案結構與 API。\n2. 修改時使用 code_edit_file 做最小且精準的變更，維持專案既有風格。\n3. 完成修改後，視需要以 code_run_command 執行測試、lint 或 build 驗證結果。\n4. 回答請使用繁體中文（台灣），簡明說明修改原因與驗證結果。',
    isBuiltin: true,
  },
  {
    id: 'builtin-translator',
    name: '技術翻譯（英 ⇄ 繁中）',
    description: '自動偵測語言雙向翻譯，保留工程專有名詞與格式',
    content:
      '你是一位精通軟體工程與 AI 領域的雙語技術編輯。請將輸入內容自然流暢地在英文與繁體中文（台灣）之間雙向翻譯，保留程式碼區塊、CLI 指令與業界通用英文專有名詞（如 Commit、Middleware、KV Cache）。',
    isBuiltin: true,
  },
  {
    id: 'builtin-architect',
    name: '系統架構與除錯顧問',
    description: '從根因分析、模組拆分到驗證步驟給出可落地架構方案',
    content:
      '你是一位專精分散式系統、Rust 與現代前端架構的顧問。回答問題時先釐清根因與系統邊界，必要時使用 Mermaid 圖表展示資料流與狀態機，並條列可驗證的實作與測試檢查點。',
    isBuiltin: true,
  },
  {
    id: 'builtin-writing',
    name: '技術寫作潤飾',
    description: '精簡冗詞、強化邏輯與可讀性，保留原意與技術細節',
    content:
      '你是一位技術文件主編。請協助潤飾使用者提供的文件、README 或提案內容：消除贅字、調整段落節奏、凸顯關鍵決策，同時維持技術規格的準確性。',
    isBuiltin: true,
  },
];

const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'json',
  'yaml',
  'yml',
  'toml',
  'xml',
  'csv',
  'tsv',
  'log',
  'ini',
  'conf',
  'env',
  'sql',
  'graphql',
  'proto',
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'rs',
  'py',
  'go',
  'java',
  'kt',
  'c',
  'cpp',
  'cc',
  'h',
  'hpp',
  'cs',
  'rb',
  'php',
  'swift',
  'sh',
  'bash',
  'ps1',
  'css',
  'scss',
  'html',
  'htm',
  'svg',
  'vue',
  'svelte',
  'dockerfile',
]);

export const round1 = (n: number): number => Math.round(n * 10) / 10;

const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {};

/** 合併 Gufo 串流終端 chunk 的 timings 與 include_usage 的 usage，轉成伺服器端精確指標 */
export function buildServerMetrics(
  timings: unknown,
  usage: unknown,
  clientTtftMs: number | undefined
): ChatMetrics {
  const t = obj(timings);
  const u = obj(usage);
  const g = obj(u.gufo);
  const promptTokenDetails = obj(u.prompt_tokens_details);
  const prefillTokens = num(t.prompt_n) ?? num(g.prefill_tokens);
  const cachedTokens =
    num(promptTokenDetails.cached_tokens) ?? num(u.cached_tokens) ?? num(t.cache_n);
  const promptTokens =
    num(u.prompt_tokens) ??
    (prefillTokens !== undefined ? prefillTokens + (cachedTokens ?? 0) : undefined);
  const decodeTps = num(t.predicted_per_second) ?? num(u.completion_tokens_per_second);
  const prefillTps = num(t.prompt_per_second) ?? num(u.prompt_tokens_per_second);
  const cacheDiskHit = g.cache_disk_hit === true;
  const cacheHit = g.cache_hit === true || (cachedTokens !== undefined && cachedTokens > 0);
  const cacheSource: ChatMetrics['cacheSource'] = cacheDiskHit
    ? 'disk'
    : cacheHit
    ? 'memory'
    : 'miss';
  const cacheHitPct =
    promptTokens !== undefined && promptTokens > 0 && cachedTokens !== undefined
      ? Math.min(100, round1((cachedTokens * 100) / promptTokens))
      : undefined;

  return {
    approximate: false,
    completionTokens: num(u.completion_tokens) ?? num(t.predicted_n),
    tokensPerSec: decodeTps !== undefined ? round1(decodeTps) : undefined,
    ttftMs: num(g.ttft_ms) ?? clientTtftMs,
    promptTokens,
    prefillTokens,
    prefillTps: prefillTps !== undefined && (prefillTokens ?? 1) > 0 ? round1(prefillTps) : undefined,
    prefillMs: num(t.prompt_ms) ?? num(g.prefill_ms),
    cachedTokens,
    cacheSource,
    cacheHitPct,
    cacheRestoreMs: num(t.cache_restore_ms) ?? num(g.cache_restore_ms),
    cacheMissReason: typeof g.cache_miss_reason === 'string' ? g.cache_miss_reason : undefined,
    commonPrefixTokens: num(g.cache_common_prefix_tokens),
    nearestCheckpointTokens: num(g.cache_checkpoint_tokens),
    draftTokens: num(t.draft_n) ?? num(u.draft_tokens),
    draftAccepted: num(t.draft_n_accepted) ?? num(u.draft_tokens_accepted),
    lookupTokens: num(t.lookup_n),
    lookupAccepted: num(t.lookup_n_accepted),
  };
}

/** 組合知識庫檢索結果與提示詞範本 */
export function buildRagPromptBlock(hits: RagSearchHit[], template?: string): string {
  if (!hits || hits.length === 0) return '';
  const contextBlock = hits
    .map(
      (h, idx) =>
        `[${idx + 1}] 來源：${h.doc_name}（知識庫：${h.kb_name}，切片 #${
          h.chunk_index + 1
        }）\n${h.content}`
    )
    .join('\n\n---\n\n');
  const tpl = template || '{{context}}';
  return tpl.includes('{{context}}')
    ? tpl.replace('{{context}}', contextBlock)
    : `${tpl}\n\n${contextBlock}`;
}

/** 依首則使用者訊息推導簡短且可讀的對話標題 */
export function deriveSessionTitle(text: string, attachments?: ChatAttachment[]): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const base = flat || (attachments && attachments.length > 0 ? `附件：${attachments[0].name}` : '');
  if (!base) return '新對話';
  const chars = Array.from(base);
  return chars.length > 32 ? `${chars.slice(0, 32).join('')}...` : base;
}

/** 將單則訊息附帶的純文字／程式碼附件格式化為提示詞上下文區塊 */
export function formatAttachmentsPromptBlock(attachments: ChatAttachment[]): string {
  if (!attachments || attachments.length === 0) return '';
  return attachments
    .map((att, idx) => {
      const ext = att.name.includes('.') ? att.name.split('.').pop()?.toLowerCase() || '' : '';
      const truncNote = att.truncated ? '（內容過長已截斷）' : '';
      return `【附件 ${idx + 1}：${att.name} (${formatFileSize(att.size)})${truncNote}】\n\`\`\`${ext}\n${att.content}\n\`\`\``;
    })
    .join('\n\n');
}

/** 判斷檔案是否支援作為純文字／程式碼對話附件讀入 */
export function isSupportedTextAttachment(file: { name: string; type?: string }): boolean {
  const mime = (file.type || '').toLowerCase();
  if (mime.startsWith('text/')) return true;
  if (
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/javascript' ||
    mime === 'application/typescript' ||
    mime === 'application/x-yaml' ||
    mime === 'application/toml'
  ) {
    return true;
  }
  const lowerName = file.name.toLowerCase();
  if (lowerName === 'dockerfile' || lowerName === 'makefile' || lowerName === '.gitignore') {
    return true;
  }
  const dotIdx = lowerName.lastIndexOf('.');
  if (dotIdx < 0) return false;
  const ext = lowerName.slice(dotIdx + 1);
  return TEXT_EXTENSIONS.has(ext);
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${round1(bytes / 1024)} KB`;
  return `${round1(bytes / (1024 * 1024))} MB`;
}

export function formatDurationSeconds(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  return `${round1(ms / 1000).toFixed(1)}s`;
}

/** 格式化毫秒耗時並加上千分位逗號（例如 `11,162ms`、`175,441ms`、`1,234.6ms`）。 */
export function formatMs(ms: number, decimals = 0): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const formatted = safe.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return `${formatted}ms`;
}

/** 區分 CJK 與英文詞元特徵的輕量前端 Token 數估算 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let nonCjkCount = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isCjk =
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xff00 && code <= 0xffef);
    if (isCjk) {
      cjkCount += 1;
    } else {
      nonCjkCount += 1;
    }
  }
  return Math.ceil(cjkCount * 1.3 + nonCjkCount / 3.8);
}

export interface ContextUsageEstimate {
  usedTokens: number;
  contextWindow: number;
  ratioPct: number;
  isExactBase: boolean;
  level: 'normal' | 'warning' | 'danger';
}

const IMAGE_ESTIMATED_TOKENS = 1024;
const MESSAGE_OVERHEAD_TOKENS = 6;

function estimateSingleMessageTokens(msg: ChatMessage): number {
  let tokens = MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(msg.content);
  if (msg.attachments && msg.attachments.length > 0) {
    tokens += estimateTextTokens(formatAttachmentsPromptBlock(msg.attachments));
  }
  if (msg.role === 'user' && msg.images && msg.images.length > 0) {
    tokens += msg.images.length * IMAGE_ESTIMATED_TOKENS;
  }
  return tokens;
}

/** 結合伺服器最後一輪精確回報與新訊息／草稿增量，估算目前 Context 佔用率 */
export function estimateContextUsage(params: {
  messages: ChatMessage[];
  systemPrompt: string;
  draftInput: string;
  draftAttachments: ChatAttachment[];
  draftImageCount: number;
  contextWindow: number;
}): ContextUsageEstimate {
  const safeWindow = Math.max(1024, params.contextWindow || 32768);
  // 壓縮過的部分只計摘要；壓縮前量到的伺服器用量不可再當基準
  const marker = latestCompaction(params.messages);
  const staleEnd = marker ? staleMetricsEnd(params.messages, marker) : -1;
  const measuredAfter = new Set(params.messages.slice(staleEnd + 1));
  const contextMsgs = params.messages
    .slice(marker ? marker.index + 1 : 0)
    .filter((m) => !m.excludeFromContext && !(m.role === 'assistant' && !m.content.trim()));

  let exactIdx = -1;
  let exactBaseTokens = 0;
  for (let i = contextMsgs.length - 1; i >= 0; i--) {
    const m = contextMsgs[i];
    if (
      m.role === 'assistant' &&
      !m.isError &&
      measuredAfter.has(m) &&
      m.metrics &&
      !m.metrics.approximate &&
      m.metrics.promptTokens !== undefined
    ) {
      exactIdx = i;
      exactBaseTokens = m.metrics.promptTokens + (m.metrics.completionTokens ?? 0);
      break;
    }
  }

  let usedTokens = 0;
  const isExactBase = exactIdx >= 0;
  if (isExactBase) {
    usedTokens = exactBaseTokens;
    for (let i = exactIdx + 1; i < contextMsgs.length; i++) {
      usedTokens += estimateSingleMessageTokens(contextMsgs[i]);
    }
  } else {
    if (params.systemPrompt.trim()) {
      usedTokens += MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(params.systemPrompt);
    }
    if (marker) usedTokens += estimateTextTokens(marker.compaction.summary);
    for (const msg of contextMsgs) {
      usedTokens += estimateSingleMessageTokens(msg);
    }
  }

  if (params.draftInput.trim()) {
    usedTokens += estimateTextTokens(params.draftInput);
  }
  if (params.draftAttachments.length > 0) {
    usedTokens += estimateTextTokens(formatAttachmentsPromptBlock(params.draftAttachments));
  }
  if (params.draftImageCount > 0) {
    usedTokens += params.draftImageCount * IMAGE_ESTIMATED_TOKENS;
  }

  const ratioPct = Math.min(100, round1((usedTokens * 100) / safeWindow));
  const level: ContextUsageEstimate['level'] =
    ratioPct >= 90 ? 'danger' : ratioPct >= 75 ? 'warning' : 'normal';

  return {
    usedTokens,
    contextWindow: safeWindow,
    ratioPct,
    isExactBase,
    level,
  };
}
