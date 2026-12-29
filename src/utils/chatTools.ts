import { invoke } from '@tauri-apps/api/core';
import { useStudioStore } from '../store/useStudioStore';
import {
  CodeCommandResult,
  CodeDiagnosticsReport,
  CodeEditPreview,
  CodeGitInfo,
  CodeListFilesResult,
  CodeReadFileResult,
  CodeReadImageResult,
  CodeSearchResult,
  CodeWriteImageResult,
  CodeWriteResult,
  KnowledgeBaseSummary,
  McpToolCallResult,
  MessageImage,
  ProjectRepo,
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
  /** 專案綁定的程式碼工作區目錄（完整路徑，單 Repo 或 fallback 使用）。 */
  workspacePath?: string;
  /** 專案底下的多 Git Repo 清單（支援 AI 跨 Repo 操作）。 */
  workspaceRepos?: ProjectRepo[];
  /** 目前活躍的 Repo ID。 */
  activeRepoId?: string | null;
  /** 寫入或編輯工作區檔案前觸發，用於自動建立／追加變更快照。 */
  onBeforeCodeWrite?: (path: string, workspaceRoot?: string) => Promise<void>;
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
  /** 寫入／編輯工具產生的 Unified Diff（僅供前端顯示，不送回模型）。 */
  diff?: string;
  /** 相關的工作區相對檔案路徑（供工具卡片點擊開啟）。 */
  filePath?: string;
  /** 指令或診斷是否逾時。 */
  timedOut?: boolean;
}

const MAX_TRACE_DIFF_CHARS = 16_000;
const trimTraceDiff = (diff: string | undefined): string | undefined => {
  if (!diff) return undefined;
  return diff.length > MAX_TRACE_DIFF_CHARS
    ? `${diff.slice(0, MAX_TRACE_DIFF_CHARS)}\n... [diff truncated]`
    : diff;
};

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

  const savePath = request.savePath ?? '';
  let target: { root: string; repo?: ProjectRepo } | undefined;
  if (savePath) {
    target = resolveTargetWorkspace(args, ctx);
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
    let savedWorkspace: CodeWriteImageResult | undefined;
    if (savePath && target) {
      savedWorkspace = await raceAbort(
        invoke<CodeWriteImageResult>('code_write_image', {
          workspaceRoot: target.root,
          path: savePath,
          base64Data: base64,
        }),
        ctx.signal,
      );
      ctx.onWorkspaceMutated?.();
      ctx.onImage({
        url: `data:image/png;base64,${base64}`,
        name: savedWorkspace.name,
        sourcePath: savedWorkspace.path,
      });
    } else {
      ctx.onImage({ url: `data:image/png;base64,${base64}`, name: `generated-${seed}.png` });
    }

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
        ...(savedWorkspace
          ? { saved_to_workspace: savedWorkspace.path, repo: target?.repo?.displayName }
          : {}),
        note: savedWorkspace
          ? `Image has been saved to workspace (${savedWorkspace.path}) and rendered directly in the chat message.`
          : 'Image has been rendered directly in the chat message.',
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

function resolveTargetWorkspace(
  args: ToolArgs,
  ctx: ToolContext,
): { root: string; repo?: ProjectRepo } {
  const repos = ctx.workspaceRepos ?? [];
  const requested = asString(args, 'repo').trim();
  if (requested) {
    const byId = repos.find((r) => r.id === requested);
    const byName =
      byId ?? repos.find((r) => r.displayName.toLowerCase() === requested.toLowerCase());
    if (!byName) {
      const names = repos.map((r) => r.displayName).join(', ');
      throw new Error(
        names
          ? `找不到名為「${requested}」的儲存庫；目前專案可用儲存庫：${names}`
          : `找不到名為「${requested}」的儲存庫，且此專案未登錄多 Repo 清單。`,
      );
    }
    return { root: byName.localPath, repo: byName };
  }
  const active = ctx.activeRepoId ? repos.find((r) => r.id === ctx.activeRepoId) : undefined;
  const fallbackRepo = active ?? repos[0];
  if (fallbackRepo?.localPath?.trim()) {
    return { root: fallbackRepo.localPath.trim(), repo: fallbackRepo };
  }
  const root = (ctx.workspacePath ?? '').trim();
  if (!root) {
    throw new Error('目前專案尚未綁定任何程式碼儲存庫。');
  }
  return { root };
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
      const target = resolveTargetWorkspace(args, ctx);
      const path = asString(args, 'path').trim();
      const oldText = asString(args, 'old_text');
      const newText = asString(args, 'new_text');
      if (!path) return { error: 'path must be a non-empty string.' };
      if (!oldText) return { error: 'old_text must be a non-empty string.' };
      const preview = await raceAbort(
        invoke<CodeEditPreview>('code_preview_edit', {
          workspaceRoot: target.root,
          path,
          oldText,
          newText,
          replaceAll: args.replace_all === true,
        }),
        ctx.signal,
      );
      const displayPath =
        target.repo && target.repo.id !== ctx.activeRepoId && (ctx.workspaceRepos?.length ?? 0) > 1
          ? `[${target.repo.displayName}] ${preview.path}`
          : preview.path;
      return { preview: { kind: 'diff', ...preview, path: displayPath } };
    }
    if (entry.builtinId === 'code_write_file') {
      const target = resolveTargetWorkspace(args, ctx);
      const path = asString(args, 'path').trim();
      const content = asString(args, 'content');
      if (!path) return { error: 'path must be a non-empty string.' };
      const preview = await raceAbort(
        invoke<CodeEditPreview>('code_preview_write', {
          workspaceRoot: target.root,
          path,
          content,
        }),
        ctx.signal,
      );
      const displayPath =
        target.repo && target.repo.id !== ctx.activeRepoId && (ctx.workspaceRepos?.length ?? 0) > 1
          ? `[${target.repo.displayName}] ${preview.path}`
          : preview.path;
      return { preview: { kind: 'diff', ...preview, path: displayPath } };
    }
    if (entry.builtinId === 'code_run_command') {
      const target = resolveTargetWorkspace(args, ctx);
      const command = asString(args, 'command').trim();
      if (!command) return { error: 'command must be a non-empty string.' };
      const rawTimeout = asOptionalNumber(args, 'timeout_secs');
      const timeoutSecs = rawTimeout ? Math.min(300, Math.max(1, rawTimeout)) : 30;
      return { preview: { kind: 'command', command, cwd: target.root, timeoutSecs } };
    }
    if (entry.builtinId === 'code_run_diagnostics') {
      const target = resolveTargetWorkspace(args, ctx);
      const checker = asString(args, 'checker').trim();
      const customCmd = asString(args, 'command').trim();
      const rawTimeout = asOptionalNumber(args, 'timeout_secs');
      const timeoutSecs = rawTimeout ? Math.min(300, Math.max(1, rawTimeout)) : 90;
      const command = customCmd || (checker ? `[diagnostics] ${checker}` : '[diagnostics] auto-detect');
      return { preview: { kind: 'command', command, cwd: target.root, timeoutSecs } };
    }
  } catch (err: unknown) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  return {};
}

async function runCodeListRepos(_args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const repos = ctx.workspaceRepos ?? [];
  if (repos.length === 0) {
    const fallback = (ctx.workspacePath ?? '').trim();
    return {
      output: JSON.stringify(
        fallback
          ? [{ id: 'active', display_name: fallback.split(/[\\/]/).filter(Boolean).pop() || fallback, active: true, storage_mode: 'linked', remote_url: '', default_branch: '' }]
          : [],
        null,
        2,
      ),
    };
  }
  const activeId = ctx.activeRepoId ?? repos[0]?.id;
  return {
    output: JSON.stringify(
      repos.map((r) => ({
        id: r.id,
        display_name: r.displayName,
        active: r.id === activeId,
        storage_mode: r.storageMode,
        remote_name: r.remoteName,
        remote_url: r.remoteUrl,
        default_branch: r.defaultBranch,
      })),
      null,
      2,
    ),
  };
}

async function runCodeListFiles(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const target = resolveTargetWorkspace(args, ctx);
  const res = await raceAbort(
    invoke<CodeListFilesResult>('code_list_files', {
      workspaceRoot: target.root,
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

async function runCodeShowImage(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const target = resolveTargetWorkspace(args, ctx);
  const path = asString(args, 'path').trim();
  if (!path) return { output: JSON.stringify({ error: 'path must be a non-empty string.' }), isError: true };
  const caption = asString(args, 'caption').trim() || undefined;
  const res = await raceAbort(
    invoke<CodeReadImageResult>('code_read_image', {
      workspaceRoot: target.root,
      path,
    }),
    ctx.signal,
  );
  ctx.onImage({ url: res.dataUrl, name: res.name, sourcePath: res.path });
  return {
    output: JSON.stringify({
      ok: true,
      repo: target.repo?.displayName,
      path: res.path,
      mime: res.mime,
      size_bytes: res.sizeBytes,
      caption,
      note: 'Image has been embedded directly into the chat reply for the user to view.',
    }),
  };
}

async function runCodeReadFile(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const target = resolveTargetWorkspace(args, ctx);
  const path = asString(args, 'path').trim();
  if (!path) return { output: JSON.stringify({ error: 'path must be a non-empty string.' }), isError: true };
  const res = await raceAbort(
    invoke<CodeReadFileResult>('code_read_file', {
      workspaceRoot: target.root,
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
  return { output: `${header}\n${numbered}`, filePath: res.path };
}

async function runCodeSearch(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const target = resolveTargetWorkspace(args, ctx);
  const query = asString(args, 'query').trim();
  if (!query) return { output: JSON.stringify({ error: 'query must be a non-empty string.' }), isError: true };
  const res = await raceAbort(
    invoke<CodeSearchResult>('code_search', {
      workspaceRoot: target.root,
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
  const target = resolveTargetWorkspace(args, ctx);
  const res = await raceAbort(
    invoke<CodeGitInfo>('code_git_info', {
      workspaceRoot: target.root,
      includeDiff: args.include_diff === true,
      diffPath: asString(args, 'diff_path').trim() || null,
    }),
    ctx.signal,
  );
  if (!res.isGitRepo) return { output: 'Not a git repository.' };
  return { output: JSON.stringify(res, null, 2) };
}

async function runCodeSemanticSearch(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const target = resolveTargetWorkspace(args, ctx);
  const query = asString(args, 'query').trim();
  if (!query) return { output: JSON.stringify({ error: 'query must be a non-empty string.' }), isError: true };
  const rawTopK = asOptionalNumber(args, 'top_k');
  const topK = rawTopK ? Math.min(30, Math.max(1, rawTopK)) : 6;
  try {
    const res = await raceAbort(
      invoke<RagSearchResponse>('code_search_index', {
        workspaceRoot: target.root,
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
  const target = resolveTargetWorkspace(args, ctx);
  const path = asString(args, 'path').trim();
  await ctx.onBeforeCodeWrite?.(path, target.root);
  const res = await raceAbort(
    invoke<CodeWriteResult>('code_edit_file', {
      workspaceRoot: target.root,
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
      repo: target.repo?.displayName,
      path: res.path,
      replacements: res.replacements,
      added_lines: res.addedLines,
      removed_lines: res.removedLines,
    }),
    diff: trimTraceDiff(res.diff),
    filePath: res.path,
  };
}

async function runCodeWriteFile(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const target = resolveTargetWorkspace(args, ctx);
  const path = asString(args, 'path').trim();
  await ctx.onBeforeCodeWrite?.(path, target.root);
  const res = await raceAbort(
    invoke<CodeWriteResult>('code_write_file', {
      workspaceRoot: target.root,
      path,
      content: asString(args, 'content'),
    }),
    ctx.signal,
  );
  ctx.onWorkspaceMutated?.();
  return {
    output: JSON.stringify({
      ok: true,
      repo: target.repo?.displayName,
      path: res.path,
      created: res.created,
      bytes_written: res.bytesWritten,
      added_lines: res.addedLines,
      removed_lines: res.removedLines,
    }),
    diff: trimTraceDiff(res.diff),
    filePath: res.path,
  };
}

async function runCodeCommand(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const target = resolveTargetWorkspace(args, ctx);
  const command = asString(args, 'command').trim();
  if (!command) return { output: JSON.stringify({ error: 'command must be a non-empty string.' }), isError: true };
  const rawTimeout = asOptionalNumber(args, 'timeout_secs');
  const res = await raceAbort(
    invoke<CodeCommandResult>('code_run_command', {
      workspaceRoot: target.root,
      command,
      timeoutSecs: rawTimeout ? Math.min(300, Math.max(1, rawTimeout)) : 30,
    }),
    ctx.signal,
  );
  ctx.onWorkspaceMutated?.();
  const timeoutHint = res.timedOut
    ? 'Command timed out. Do NOT repeat the exact same command. Avoid piping long builds into Select-Object -Last (it buffers until EOF). Use a narrower/faster command, or explain the situation and ask the user to run long builds in the terminal.'
    : undefined;
  return {
    output: JSON.stringify(
      {
        repo: target.repo?.displayName,
        command: res.command,
        exit_code: res.exitCode,
        timed_out: res.timedOut,
        truncated: res.truncated,
        elapsed_ms: res.elapsedMs,
        stdout: res.stdout,
        stderr: res.stderr,
        hint: timeoutHint,
      },
      null,
      2,
    ),
    isError: res.timedOut || (res.exitCode !== null && res.exitCode !== 0),
    elapsedMs: res.elapsedMs,
    timedOut: res.timedOut,
  };
}

async function runCodeDiagnostics(args: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const target = resolveTargetWorkspace(args, ctx);
  const checker = asString(args, 'checker').trim() || null;
  const command = asString(args, 'command').trim() || null;
  const rawTimeout = asOptionalNumber(args, 'timeout_secs');
  const timeoutSecs = rawTimeout ? Math.min(300, Math.max(1, rawTimeout)) : 90;
  const res = await raceAbort(
    invoke<CodeDiagnosticsReport>('code_run_diagnostics', {
      workspaceRoot: target.root,
      checker,
      command,
      timeoutSecs,
    }),
    ctx.signal,
  );
  ctx.onWorkspaceMutated?.();
  const timeoutHint = res.timedOut
    ? 'Diagnostics timed out. Do NOT repeat the exact same command. Avoid piping long builds into Select-Object -Last (it buffers until EOF). Use a narrower/faster check, or explain the situation and ask the user to run it in the terminal.'
    : undefined;
  return {
    output: JSON.stringify(
      {
        repo: target.repo?.displayName,
        checker: res.checker,
        command: res.command,
        exit_code: res.exitCode,
        timed_out: res.timedOut,
        elapsed_ms: res.elapsedMs,
        error_count: res.errorCount,
        warning_count: res.warningCount,
        diagnostics: res.diagnostics,
        raw_output_preview: res.diagnostics.length === 0 ? res.rawOutputPreview : undefined,
        hint: timeoutHint,
      },
      null,
      2,
    ),
    isError:
      res.timedOut || res.errorCount > 0 || (res.exitCode !== null && res.exitCode !== 0),
    elapsedMs: res.elapsedMs,
    timedOut: res.timedOut,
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
    case 'code_list_repos':
      return runCodeListRepos(args, ctx);
    case 'code_list_files':
      return runCodeListFiles(args, ctx);
    case 'code_read_file':
      return runCodeReadFile(args, ctx);
    case 'code_show_image':
      return runCodeShowImage(args, ctx);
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
