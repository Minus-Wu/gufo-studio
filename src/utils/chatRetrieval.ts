import { invoke } from '@tauri-apps/api/core';
import { ChatMessage, RagSearchResponse, WebSearchResponse } from '../types';
import { raceAbort } from './abort';
import { buildRagPromptBlock } from './chatHelpers';
import { buildWebSearchPromptBlock } from './webSearchHelpers';

/** 顯示在回覆下方的引用資料。 */
export type Citations = Pick<
  ChatMessage,
  | 'ragHits'
  | 'ragWarning'
  | 'ragElapsedMs'
  | 'webHits'
  | 'webProviderUsed'
  | 'webWarning'
  | 'webElapsedMs'
>;

export const searchWeb = (query: string) =>
  invoke<WebSearchResponse>('web_search_query', { query, configOverride: null });

export const searchKnowledgeBases = (kbIds: string[], query: string) =>
  invoke<RagSearchResponse>('rag_search', { kbIds, query });

const nonEmpty = <T>(list: T[]): T[] | undefined => (list.length > 0 ? list : undefined);

/** 同一則回覆可能搜尋多次，引用與耗時會累加。 */
export function addWebCitations(prev: Citations, res: WebSearchResponse): Citations {
  return {
    ...prev,
    webHits: nonEmpty([...(prev.webHits ?? []), ...(res.hits || [])]),
    webProviderUsed: res.provider_used || prev.webProviderUsed,
    webWarning: res.warning || prev.webWarning,
    webElapsedMs: (prev.webElapsedMs ?? 0) + res.elapsed_ms,
  };
}

export function addRagCitations(prev: Citations, res: RagSearchResponse): Citations {
  return {
    ...prev,
    ragHits: nonEmpty([...(prev.ragHits ?? []), ...(res.hits || [])]),
    ragWarning: res.warning || prev.ragWarning,
    ragElapsedMs: (prev.ragElapsedMs ?? 0) + res.elapsed_ms,
  };
}

const settle = <T>(promise: Promise<T>) =>
  promise
    .then((res) => ({ ok: true as const, res }))
    .catch((err: unknown) => ({ ok: false as const, err: String(err) }));

/**
 * 送出前先檢索知識庫與網路，結果供加在提問之前。
 * 檢索失敗只會留下警告；使用者停止時回傳 null。
 */
export async function retrieveContext(params: {
  query: string;
  signal: AbortSignal;
  rag?: { kbIds: string[]; promptTemplate?: string };
  web?: { promptTemplate?: string };
}): Promise<{ citations: Citations; context: string } | null> {
  const { query, signal, rag, web } = params;
  // 兩個任務都不會 reject，因此只有使用者停止時才會得到 null
  const outcomes = await raceAbort(
    Promise.all([
      rag ? settle(searchKnowledgeBases(rag.kbIds, query)) : null,
      web ? settle(searchWeb(query)) : null,
    ]),
    signal,
  ).catch(() => null);
  if (!outcomes || signal.aborted) return null;

  const [ragOutcome, webOutcome] = outcomes;
  const blocks: string[] = [];
  let citations: Citations = {};

  if (ragOutcome?.ok) {
    citations = addRagCitations(citations, ragOutcome.res);
    blocks.push(buildRagPromptBlock(citations.ragHits ?? [], rag?.promptTemplate));
  } else if (ragOutcome) {
    citations.ragWarning = `知識庫檢索失敗：${ragOutcome.err}`;
  }

  if (webOutcome?.ok) {
    citations = addWebCitations(citations, webOutcome.res);
    if (citations.webHits) {
      blocks.push(buildWebSearchPromptBlock(citations.webHits, web?.promptTemplate));
    } else {
      citations.webWarning ||= '本次網路搜尋未找到相關結果，已改由模型直接回答。';
    }
  } else if (webOutcome) {
    citations.webWarning = `網路搜尋失敗，本次改以原始問題送出：${webOutcome.err}`;
  }

  return { citations, context: blocks.filter(Boolean).join('\n\n') };
}
