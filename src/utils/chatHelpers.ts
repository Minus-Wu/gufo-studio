import { ChatMetrics, RagSearchHit } from '../types';

export const WELCOME_MESSAGE_CONTENT =
  '你好！我是 **Gufo Studio**，本機以 AMD Strix Halo (Ryzen AI MAX+ 395) 硬體深度優化推論。\n\n現已支援 **Qwen3.8-Flash-Next (MTP 投機)**、**Qwen4-35B-A3B (內建 MTP)**、官方原生 **Inkling 2 Mini (1M Context)**，以及 **Qwen-Image-2.1 / Turbo**（請於上方切換至「生圖 (Image)」分頁）。你可以隨時傳送訊息、貼上圖片截圖，或開啟下方「知識庫 (RAG)」與「網路搜尋 (WebSearch)」！';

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
