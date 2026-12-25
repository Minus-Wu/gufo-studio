import { invoke } from '@tauri-apps/api/core';
import { useStudioStore } from '../store/useStudioStore';
import {
  CodeCommandResult,
  CodeDiagnosticsReport,
  CodeEditPreview,
  CodeGitInfo,
  CodeListFilesResult,
  CodeReadFileResult,
  CodeSearchResult,
  CodeWriteResult,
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
  /** 專案綁定的程式碼工作區目錄（完整路徑）。 */
  workspacePath?: string;
  /** 寫入或編輯工作區檔案前觸發，用於自動建立／追加變更快照。 */
  onBeforeCodeWrite?: (path: string) => Promise<void>;
  /** 工作區檔案或指令執行完畢後觸發，通知程式工作台重新整理。 */
  onWorkspaceMutated?: () => void;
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

export type ToolApprovalPreview =
  | {
      kind: 'diff';
      path: string;
      diff: string;
      addedLines: number;
      removedLines: number;
      created: boolean;
      replacements: number;
    }
  | {
      kind: 'command';
      command: string;
      cwd: string;
      timeoutSecs: number;
    };

function requireWorkspaceRoot(ctx: ToolContext): string {
  const root = (ctx.workspacePath ?? '').trim();
  if (!root) {
    throw new Error('目前專案尚未綁定程式碼工作區目錄。');
  }
  return root;
}

function asString(args: ToolArgs, key: string): string {
  return typeof args[key] === 'string' ? args[key] : '';
}

function asOptionalNumber(args: ToolArgs, key: string): number | null {
  const val = Number(args[key]);
  return args[key] !== undefined && Number.isFinite(val) ? Math.trunc(val) : null;
}

/**
 * 在要求使用者核准寫入／執行工具前執行 dry-run 預覽。
 * 若參數或目標內容不合法，直接回傳 error 讓模型自行修正，避免打擾使用者。
 */
export async function prepareToolApproval(
  entry: RegisteredToolEntry,
  args: ToolArgs,
  ctx: ToolContext,
): Promise<{ preview?: ToolApprovalPreview; error?: string }> {
  if (entry.kind !== 'builtin') return {};
  try {
    if (entry.builtinId === 'code_edit_file') {
      const workspaceRoot = requireWorkspaceRoot(ctx);
      const path = asString(args, 'path').trim();
      const oldText = asString(args, 'old_text');
      const newText = asString(args, 'new_text');
      if (!path) return { error: 'path must be a non-empty string.' };
      if (!oldText) return { error: 'old_text must be a non-empty string.' };
      const preview = await raceAbort(
        invoke<CodeEditPreview>('code_preview_edit', {
          workspaceRoot,
          path,
          oldText,
          newText,
          replaceAll: args.replace_all === true,
        }),
        ctx.signal,
      );
      return { preview: { kind: 'diff', ...preview } };
    }
    if (entry.builtinId === 'code_write_file') {
      const workspaceRoot = requireWorkspaceRoot(ctx);
      const path = asString(args, 'path').trim();
      const content = asString(args, 'content');
      if (!path) return { error: 'path must be a non-empty string.' };
      const preview = await raceAbort(
        invoke<CodeEditPreview>('code_preview_write', {
          workspaceRoot,
          path,
          content,
        }),
        ctx.signal,
      );
      return { preview: { kind: 'diff', ...preview } };
    }
    if (entry.builtinId === 'code_run_command') {
      const workspaceRoot = requireWorkspaceRoot(ctx);
      const command = asString(args, 'command').trim();
      if (!command) return { error: 'command must be a non-empty string.' };
      const rawTimeout = asOptionalNumber(args, 'timeout_secs');
      const timeoutSecs = rawTimeout ? Math.min(120, Math.max(1, rawTimeout)) : 30;
      return { preview: { kind: 'command', command, cwd: workspaceRoot, timeoutSecs } };
    }
    if (entry.builtinId === 'code_run_diagnostics') {
      const workspaceRoot = requireWorkspaceRoot(ctx);
      const checker = asString(args, 'checker').trim();
      const customCmd = asString(args, 'command').trim();
      const rawTimeout = asOptionalNumber(args, 'timeout_secs');
      const timeoutSecs = rawTimeout ? Math.min(120, Math.max(1, rawTimeout)) : 60;
      const command = customCmd || (checker ? `[diagnostics] ${checker}` : '[diagnostics] auto-detect');
      return { preview: { kind: 'command', command, cwd: workspaceRoot, timeoutSecs } };
    }
  } catch (err: unknown) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  return {};
}

async function runCodeListFiles(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const res = await raceAbort(
    invoke<CodeListFilesResult>('code_list_files', {
      workspaceRoot: requireWorkspaceRoot(ctx),
      subdir: asString(args, 'subdir').trim() || null,
      maxDepth: asOptionalNumber(args, 'max_depth'),
      maxEntries: null,
      query: asString(args, 'query').trim() || null,
    }),
    ctx.signal,
  );
  const lines = res.entries.map((e) => (e.isDir ? `${e.path}/` : e.path));
  const suffix = res.truncated ? '\n... (truncated, narrow with subdir or query)' : '';
  return { output: lines.length ? `${lines.join('\n')}${suffix}` : '(no matching files)' };
}

async function runCodeReadFile(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const path = asString(args, 'path').trim();
  if (!path) return { output: JSON.stringify({ error: 'path must be a non-empty string.' }), isError: true };
  const res = await raceAbort(
    invoke<CodeReadFileResult>('code_read_file', {
      workspaceRoot: requireWorkspaceRoot(ctx),
      path,
      startLine: asOptionalNumber(args, 'start_line'),
      endLine: asOptionalNumber(args, 'end_line'),
    }),
    ctx.signal,
  );
  const numbered = res.content
    ? res.content
        .split('\n')
        .map((line, i) => `${res.startLine + i}: ${line}`)
        .join('\n')
    : '(empty file)';
  const header = `[${res.path}] lines ${res.startLine}-${res.endLine} of ${res.totalLines}${res.truncated ? ' (partial)' : ''}`;
  return { output: `${header}\n${numbered}` };
}

async function runCodeSearch(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const query = asString(args, 'query').trim();
  if (!query) return { output: JSON.stringify({ error: 'query must be a non-empty string.' }), isError: true };
  const res = await raceAbort(
    invoke<CodeSearchResult>('code_search', {
      workspaceRoot: requireWorkspaceRoot(ctx),
      query,
      subdir: asString(args, 'subdir').trim() || null,
      caseSensitive: args.case_sensitive === true,
      fileExt: asString(args, 'file_ext').trim() || null,
      maxResults: null,
    }),
    ctx.signal,
  );
  if (res.matches.length === 0) {
    return { output: `No matches for "${res.query}" (searched ${res.filesSearched} files).` };
  }
  const lines = res.matches.map((m) => `${m.path}:${m.line}: ${m.preview}`);
  const footer = res.truncated ? `\n... (truncated at ${res.matches.length} matches)` : '';
  return { output: `${lines.join('\n')}${footer}` };
}

async function runCodeGitInfo(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const res = await raceAbort(
    invoke<CodeGitInfo>('code_git_info', {
      workspaceRoot: requireWorkspaceRoot(ctx),
      includeDiff: args.include_diff === true,
      diffPath: asString(args, 'diff_path').trim() || null,
    }),
    ctx.signal,
  );
  if (!res.isGitRepo) return { output: 'Not a git repository.' };
  return { output: JSON.stringify(res, null, 2) };
}

async function runCodeSemanticSearch(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const query = asString(args, 'query').trim();
  if (!query) return { output: JSON.stringify({ error: 'query must be a non-empty string.' }), isError: true };
  const rawTopK = asOptionalNumber(args, 'top_k');
  const topK = rawTopK ? Math.min(30, Math.max(1, rawTopK)) : 6;
  try {
    const res = await raceAbort(
      invoke<RagSearchResponse>('code_search_index', {
        workspaceRoot: requireWorkspaceRoot(ctx),
        query,
        topK,
      }),
      ctx.signal,
    );
    if (!res.hits?.length) {
      return { output: JSON.stringify({ hits: [], note: res.warning || 'No matching semantic code chunks.' }) };
    }
    const formatted = res.hits
      .map(
        (h, idx) =>
          `[${idx + 1}] ${h.doc_name.replace(/\\/g, '/')} (chunk #${h.chunk_index + 1}, score=${h.score.toFixed(3)}, mode=${h.match_mode})\n${h.content}`,
      )
      .join('\n\n---\n\n');
    return { output: res.warning ? `${res.warning}\n\n${formatted}` : formatted, elapsedMs: res.elapsed_ms };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      output: JSON.stringify({
        error: msg,
        hint: 'Use code_search for exact keyword search or build the semantic index in Code -> Search -> Semantic.',
      }),
      isError: true,
    };
  }
}

async function runCodeEditFile(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const path = asString(args, 'path').trim();
  await ctx.onBeforeCodeWrite?.(path);
  const res = await raceAbort(
    invoke<CodeWriteResult>('code_edit_file', {
      workspaceRoot: requireWorkspaceRoot(ctx),
      path,
      oldText: asString(args, 'old_text'),
      newText: asString(args, 'new_text'),
      replaceAll: args.replace_all === true,
    }),
    ctx.signal,
  );
  ctx.onWorkspaceMutated?.();
  return {
    output: JSON.stringify({
      ok: true,
      path: res.path,
      replacements: res.replacements,
      added_lines: res.addedLines,
      removed_lines: res.removedLines,
    }),
  };
}

async function runCodeWriteFile(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const path = asString(args, 'path').trim();
  await ctx.onBeforeCodeWrite?.(path);
  const res = await raceAbort(
    invoke<CodeWriteResult>('code_write_file', {
      workspaceRoot: requireWorkspaceRoot(ctx),
      path,
      content: asString(args, 'content'),
    }),
    ctx.signal,
  );
  ctx.onWorkspaceMutated?.();
  return {
    output: JSON.stringify({
      ok: true,
      path: res.path,
      created: res.created,
      bytes_written: res.bytesWritten,
      added_lines: res.addedLines,
      removed_lines: res.removedLines,
    }),
  };
}

async function runCodeCommand(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const command = asString(args, 'command').trim();
  if (!command) return { output: JSON.stringify({ error: 'command must be a non-empty string.' }), isError: true };
  const rawTimeout = asOptionalNumber(args, 'timeout_secs');
  const res = await raceAbort(
    invoke<CodeCommandResult>('code_run_command', {
      workspaceRoot: requireWorkspaceRoot(ctx),
      command,
      timeoutSecs: rawTimeout ? Math.min(120, Math.max(1, rawTimeout)) : 30,
    }),
    ctx.signal,
  );
  ctx.onWorkspaceMutated?.();
  return {
    output: JSON.stringify(
      {
        command: res.command,
        exit_code: res.exitCode,
        timed_out: res.timedOut,
        truncated: res.truncated,
        elapsed_ms: res.elapsedMs,
        stdout: res.stdout,
        stderr: res.stderr,
      },
      null,
      2,
    ),
    isError: res.timedOut || (res.exitCode !== null && res.exitCode !== 0),
    elapsedMs: res.elapsedMs,
  };
}

async function runCodeDiagnostics(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const checker = asString(args, 'checker').trim() || null;
  const command = asString(args, 'command').trim() || null;
  const rawTimeout = asOptionalNumber(args, 'timeout_secs');
  const timeoutSecs = rawTimeout ? Math.min(120, Math.max(1, rawTimeout)) : 60;
  const res = await raceAbort(
    invoke<CodeDiagnosticsReport>('code_run_diagnostics', {
      workspaceRoot: requireWorkspaceRoot(ctx),
      checker,
      command,
      timeoutSecs,
    }),
    ctx.signal,
  );
  ctx.onWorkspaceMutated?.();
  return {
    output: JSON.stringify(
      {
        checker: res.checker,
        command: res.command,
        exit_code: res.exitCode,
        timed_out: res.timedOut,
        elapsed_ms: res.elapsedMs,
        error_count: res.errorCount,
        warning_count: res.warningCount,
        diagnostics: res.diagnostics,
        raw_output_preview: res.diagnostics.length === 0 ? res.rawOutputPreview : undefined,
      },
      null,
      2,
    ),
    isError:
      res.timedOut || res.errorCount > 0 || (res.exitCode !== null && res.exitCode !== 0),
    elapsedMs: res.elapsedMs,
  };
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
    case 'code_list_files':
      return runCodeListFiles(args, ctx);
    case 'code_read_file':
      return runCodeReadFile(args, ctx);
    case 'code_search':
      return runCodeSearch(args, ctx);
    case 'code_semantic_search':
      return runCodeSemanticSearch(args, ctx);
    case 'code_git_info':
      return runCodeGitInfo(args, ctx);
    case 'code_edit_file':
      return runCodeEditFile(args, ctx);
    case 'code_write_file':
      return runCodeWriteFile(args, ctx);
    case 'code_run_command':
      return runCodeCommand(args, ctx);
    case 'code_run_diagnostics':
      return runCodeDiagnostics(args, ctx);
  }
}
