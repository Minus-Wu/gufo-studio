import { invoke } from '@tauri-apps/api/core';
import { useStudioStore } from '../store/useStudioStore';
import {
  KnowledgeBaseSummary,
  McpToolCallResult,
  MessageImage,
  RagSearchResponse,
  WebSearchResponse,
} from '../types';
import { raceAbort } from './abort';
import { buildRagPromptBlock } from './chatHelpers';
import { buildJsonHeaders } from './chatRequest';
import { searchKnowledgeBases, searchWeb } from './chatRetrieval';
import {
  createJpegThumbnailBase64,
  ImageGallerySettings,
  ImageMetadataPayload,
} from './imageEncoding';
import { isTurboImageFamily } from './imageModels';
import { translate } from './i18n';
import { checkImageMemory, sizeToPixels } from './imageMemory';
import { pendingImageRecovery, sendImageRequest, waitForImageRecovery } from './imageRequest';
import {
  formatCurrentDateTimeToolResult,
  normalizeGenerateImageArgs,
  RegisteredToolEntry,
} from './toolCalling';
import { buildWebSearchPromptBlock } from './webSearchHelpers';

export interface ToolContext {
  signal: AbortSignal;
  /** 使用者的提問；模型沒有提供查詢字串時使用。 */
  queryText: string;
  apiKey?: string | null;
  kbList: KnowledgeBaseSummary[];
  selectedKbIds: string[];
  ragPromptTemplate?: string;
  webPromptTemplate?: string;
  sidecarOnDemandWake: boolean;
  /** 產生的圖片所屬的專案。 */
  projectId: string | null;
  /** 無痕模式的圖片只留在對話中，不存入圖庫。 */
  incognito: boolean;
  onStatusNote: (note: string) => void;
  onWebResult: (res: WebSearchResponse) => void;
  onRagResult: (res: RagSearchResponse) => void;
  /** 圖片產生後立即呼叫，不等工具結束，否則使用者停止時會遺失圖片。 */
  onImage: (image: MessageImage) => void;
}

export interface ToolResult {
  /** 送回模型的內容。 */
  output: string;
  isError?: boolean;
  /** 未提供時由呼叫端計算。 */
  elapsedMs?: number;
}

type ToolArgs = Record<string, unknown>;

const queryFrom = (args: ToolArgs, fallback: string): string =>
  (typeof args.query === 'string' && args.query.trim()) || fallback;

async function runWebSearch(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const res = await raceAbort(searchWeb(queryFrom(args, ctx.queryText)), ctx.signal);
  ctx.onWebResult(res);
  return {
    output: res.hits?.length
      ? buildWebSearchPromptBlock(res.hits, ctx.webPromptTemplate)
      : JSON.stringify({ hits: [], note: res.warning || 'No web results found.' }),
  };
}

async function runRagSearch(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const requestedIds = Array.isArray(args.kb_ids)
    ? args.kb_ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];
  const kbIds =
    requestedIds.length > 0
      ? requestedIds
      : ctx.selectedKbIds.length > 0
      ? ctx.selectedKbIds
      : ctx.kbList.map((k) => k.id);
  const res = await raceAbort(
    searchKnowledgeBases(kbIds, queryFrom(args, ctx.queryText)),
    ctx.signal,
  );
  ctx.onRagResult(res);
  return {
    output: res.hits?.length
      ? buildRagPromptBlock(res.hits, ctx.ragPromptTemplate)
      : JSON.stringify({ hits: [], note: res.warning || 'No matching RAG chunks.' }),
  };
}

/** 依使用者設定存入圖庫；失敗不影響對話內的圖片。 */
async function saveToGallery(
  base64Data: string,
  elapsedMs: number,
  metadata: ImageMetadataPayload,
  { projectId, incognito }: ToolContext,
): Promise<boolean> {
  if (incognito) return false;
  try {
    const settings = await invoke<ImageGallerySettings>('image_gallery_get_settings');
    if (!settings?.autoSave) return false;
    const thumbnailBase64 = await createJpegThumbnailBase64(base64Data, 360, 0.82).catch(() => null);
    await invoke('image_gallery_save_item', {
      req: { base64Data, thumbnailBase64, sourceRefThumb: null, metadata, elapsedMs, projectId },
    });
    return true;
  } catch {
    return false;
  }
}

async function ensureImageEngineRunning(ctx: ToolContext): Promise<void> {
  if (pendingImageRecovery()) {
    ctx.onStatusNote('等待生圖引擎重新載入...');
    await waitForImageRecovery(ctx.signal);
  }
  if (useStudioStore.getState().engines.image.state === 'running') return;
  if (!ctx.sidecarOnDemandWake) {
    throw new Error(
      '生圖引擎尚未啟動且未啟用按需喚醒，請先啟動生圖引擎或於偏好設定開啟按需喚醒。',
    );
  }
  ctx.onStatusNote('正在按需喚醒生圖引擎...');
  await raceAbort(useStudioStore.getState().wakeEngine('image'), ctx.signal);
}

/** 重設生圖引擎的閒置計時，避免生成途中被自動卸載。 */
const touchImageEngine = () => {
  invoke('touch_sidecar_activity', { role: 'image' }).catch(() => {});
};

async function runGenerateImage(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const startedAt = performance.now();
  const { value: request, error } = normalizeGenerateImageArgs(
    args,
    isTurboImageFamily(useStudioStore.getState().engines.image.model_family),
  );
  if (error || !request) {
    return {
      output: JSON.stringify({ error: error || 'Invalid image arguments.' }),
      isError: true,
    };
  }

  try {
    await ensureImageEngineRunning(ctx);
    // 喚醒後模型可能不同，須重新讀取狀態
    const engine = useStudioStore.getState().engines.image;
    const steps = isTurboImageFamily(engine.model_family) ? 8 : request.steps;
    const model = engine.served_model_name || 'Qwen-Image-2.1-Turbo';
    const seed = Math.floor(Math.random() * 2_147_483_647);

    // 停止對話引擎會中斷這則回覆，所以記憶體不足時只提醒
    const memoryShort = await raceAbort(
      checkImageMemory(sizeToPixels(request.size)),
      ctx.signal,
    );
    ctx.onStatusNote(
      memoryShort
        ? translate(useStudioStore.getState().locale, 'image.memoryChatNote')
        : '正在生成圖片...',
    );
    touchImageEngine();
    const response = await sendImageRequest('image', `${engine.endpoint}/images/generations`, {
      method: 'POST',
      headers: buildJsonHeaders(ctx.apiKey),
      body: JSON.stringify({
        model,
        prompt: request.prompt,
        size: request.size,
        steps,
        n: 1,
        seed,
        ...(request.negativePrompt ? { negative_prompt: request.negativePrompt } : {}),
      }),
      signal: ctx.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    }
    const json = (await response.json()) as { data?: Array<{ b64_json?: unknown }> };
    const base64 = json?.data?.[0]?.b64_json;
    if (typeof base64 !== 'string' || !base64) {
      throw new Error('生圖伺服器未回傳 b64_json 圖片資料');
    }
    const elapsedMs = Math.round(performance.now() - startedAt);
    ctx.onImage({ url: `data:image/png;base64,${base64}`, name: `generated-${seed}.png` });

    const savedToGallery = await saveToGallery(
      base64,
      elapsedMs,
      {
        prompt: request.prompt,
        negativePrompt: request.negativePrompt,
        modelName: model,
        mode: 'generate',
        size: request.size,
        steps,
        seed,
        guidanceScale: 1,
        strength: 1,
        background: 'auto',
        loras: [],
        createdAt: Date.now(),
      },
      ctx,
    );

    return {
      output: JSON.stringify({
        ok: true,
        model,
        size: request.size,
        steps,
        seed,
        elapsed_ms: elapsedMs,
        saved_to_gallery: savedToGallery,
        note: 'Image has been rendered directly in the chat message.',
      }),
      elapsedMs,
    };
  } finally {
    touchImageEngine();
  }
}

/** 執行已通過核准的工具。失敗或使用者停止時拋出例外。 */
export async function executeTool(
  entry: RegisteredToolEntry,
  args: ToolArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (entry.kind === 'mcp') {
    const res = await raceAbort(
      invoke<McpToolCallResult>('mcp_call_tool', {
        serverId: entry.serverId,
        toolName: entry.toolName,
        arguments: args,
      }),
      ctx.signal,
    );
    return {
      output: res.content || '(empty result)',
      isError: res.is_error,
      elapsedMs: res.elapsed_ms,
    };
  }
  switch (entry.builtinId) {
    case 'get_current_time':
      return { output: formatCurrentDateTimeToolResult() };
    case 'web_search':
      return runWebSearch(args, ctx);
    case 'rag_search':
      return runRagSearch(args, ctx);
    case 'generate_image':
      return runGenerateImage(args, ctx);
  }
}
