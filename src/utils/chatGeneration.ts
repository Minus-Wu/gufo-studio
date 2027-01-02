import { invoke } from '@tauri-apps/api/core';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import {
  ChatMessage,
  ChatReasoningEffort,
  CodeCheckpointSummary,
  ContextCompaction,
  KnowledgeBaseSummary,
  MessageImage,
  ProjectRepo,
  ToolCallTrace,
} from '../types';
import { raceAbort } from './abort';
import { buildServerMetrics, joinSystemPrompts, round1 } from './chatHelpers';
import {
  ApiChatMessage,
  buildApiMessages,
  buildUserApiMessage,
} from './chatRequest';
import { addRagCitations, addWebCitations, Citations, retrieveContext } from './chatRetrieval';
import { ChatHttpError, ChatStreamDelta, ChatStreamStats } from './chatStream';
import { compactHistory, compactTurn, fetchContextWindow } from './chatCompaction';
import { RoundResult, RoundSettings, streamRound } from './chatRound';
import {
  COMPACT_MIN_TOKENS,
  compactionTrigger,
  estimateApiTokens,
  parseContextLimit,
} from './contextCompaction';
import { LoopKind } from './loopDetector';
import { executeTool, prepareToolApproval, ToolApprovalPreview, ToolContext } from './chatTools';
import {
  AggregatedToolCall,
  BuiltToolsRegistry,
  formatToolResultForModel,
  safeParseToolArgs,
  ToolRiskLevel,
} from './toolCalling';
import { ToolLoopGuard } from './toolLoopGuard';

export const MAX_TOOL_ROUNDS_CEILING = 200;

const LOOP_FAILED_TEXT =
  '⚠️ 模型陷入重複迴圈，重試後仍未能完成回覆。可以重新生成，或調整提問與思考設定。';

function totalTokens(usage: unknown): number | undefined {
  const u = usage as { prompt_tokens?: unknown; completion_tokens?: unknown } | undefined;
  return typeof u?.prompt_tokens === 'number' && typeof u.completion_tokens === 'number'
    ? u.prompt_tokens + u.completion_tokens
    : undefined;
}

/** 送出當下的設定。生成途中即使使用者改了設定，後續輪次仍沿用這一份。 */
export interface GenerationSettings extends RoundSettings {
  endpoint: string;
  apiKey?: string | null;
  model: string;
  modelFamily: string;
  temperature: number;
  thinkMode: boolean;
  reasoningEffort: ChatReasoningEffort;
  /**
   * 自動壓縮 Context；未設定表示停用。
   * `contextWindow` 只在引擎沒有回報上限時使用，0 表示未知。
   */
  autoCompact?: { thresholdPercent: number; contextWindow: number } | null;
  /** 未啟用工具時為 null。 */
  tools: BuiltToolsRegistry | null;
  maxToolRounds: number;
  /** 程式開發代理專用：遇到長度截斷或僅思考未輸出時自動接續。 */
  autoContinueOnIncomplete?: boolean;
  kbList: KnowledgeBaseSummary[];
  selectedKbIds: string[];
  ragEnabled: boolean;
  ragPromptTemplate?: string;
  webSearchEnabled: boolean;
  webPromptTemplate?: string;
  sidecarOnDemandWake: boolean;
  /** 對話所屬的專案；工具產生的圖片也歸到這裡。null 代表不屬於任何專案。 */
  projectId: string | null;
  projectInstructions: string;
  /** 專案綁定的程式碼工作區目錄（完整路徑）。 */
  workspacePath?: string;
  /** 專案底下的多 Git Repo 清單。 */
  workspaceRepos?: ProjectRepo[];
  /** 目前活躍的 Repo ID。 */
  activeRepoId?: string | null;
  /** 程式開發工作台已自行在 systemPrompt 提供完整工作區脈絡時，略過預設簡短 workspaceHint。 */
  disableDefaultWorkspaceHint?: boolean;
  /** 本次對話已自動允許的風險權限（write / exec）。 */
  sessionAutoApprove?: { write?: boolean; exec?: boolean };
  /** 不留下紀錄：停用引擎的提示快取，工具產生的圖片也不存入圖庫。 */
  incognito: boolean;
}

export type ToolApprovalDecision = 'allow_once' | 'allow_session' | 'deny';

export interface ToolApprovalRequest {
  toolName: string;
  sourceLabel: string;
  argumentsJson: string;
  risk?: ToolRiskLevel;
  preview?: ToolApprovalPreview;
}

export interface SteeringTurnInput {
  userMsg: ChatMessage;
  /** 附加在使用者訊息前的額外脈絡（例如排程訊息內引用的 `@檔案` 內容）。 */
  apiExtraPrefix?: string;
}

export interface ChatGenerationParams {
  settings: GenerationSettings;
  signal: AbortSignal;
  /** 截至本次提問為止的訊息。 */
  history: ChatMessage[];
  targetUserMsg: ChatMessage;
  /** 檢索完成後才讀取，因此以函式提供。 */
  getSystemPrompt: () => string;
  /** 更新助理回覆。 */
  patch: (patch: Partial<ChatMessage>) => void;
  onReasoningProgress: (elapsedMs: number) => void;
  confirmTool: (request: ToolApprovalRequest) => Promise<boolean | ToolApprovalDecision>;
  /** 使用者在核准視窗選擇「本次對話自動允許」時通知呼叫端記住。 */
  onSessionApproveRisk?: (risk: 'write' | 'exec') => void;
  /** 工具階段結束時詢問是否有待插入的排程新指示。 */
  consumeSteeringMessage?: () => Promise<SteeringTurnInput | null> | SteeringTurnInput | null;
  /** 收到排程新指示並切換至下一則助理氣泡時通知呼叫端。 */
  onSteeringTurn?: (userMsg: ChatMessage, nextAssistantMsgId: string) => void;
  /** 較早的對話已摘要，呼叫端要把標記寫到該則訊息上。 */
  onCompaction?: (messageId: string, compaction: ContextCompaction) => void;
  /** 偵測到重複輸出，已中止本次嘗試。 */
  onLoopDetected?: (kind: LoopKind) => void;
  /** 生成途中可以略過思考時傳入函式，否則傳 null。 */
  onSkipThinkingAvailable?: (skip: (() => void) | null) => void;
}

/** 累積中的助理回覆。 */
class ReplyDraft {
  content = '';
  reasoning = '';
  images: MessageImage[] = [];
  toolTraces: ToolCallTrace[] = [];
  chunkCount = 0;
  private readonly startTime = performance.now();
  private firstTokenTime: number | null = null;
  private reasoningStart: number | null = null;
  private reasoningDurationMs: number | undefined;

  append(delta: ChatStreamDelta) {
    const now = performance.now();
    this.firstTokenTime ??= now;
    if (delta.reasoning) {
      this.reasoningStart ??= now;
      this.reasoning += delta.reasoning;
    }
    if (delta.content) {
      this.endReasoning(now);
      this.content += delta.content;
    }
    this.chunkCount++;
  }

  endReasoning(now = performance.now()) {
    if (this.reasoningStart !== null && this.reasoningDurationMs === undefined) {
      this.reasoningDurationMs = Math.round(now - this.reasoningStart);
    }
  }

  /** 尚未開始回答時，目前已思考的時間。 */
  get liveReasoningMs(): number | undefined {
    return this.reasoningStart !== null && !this.content
      ? Math.round(performance.now() - this.reasoningStart)
      : undefined;
  }

  get ttftMs(): number | undefined {
    return this.firstTokenTime ? Math.round(this.firstTokenTime - this.startTime) : undefined;
  }

  get tokensPerSec(): number | undefined {
    const elapsedSec = this.firstTokenTime ? (performance.now() - this.firstTokenTime) / 1000 : 0;
    return elapsedSec > 0.2 ? round1(this.chunkCount / elapsedSec) : undefined;
  }

  /** 記下目前的回覆內容，回傳的函式用來丟棄之後收到的部分。 */
  checkpoint(): () => void {
    const { content, reasoning, chunkCount, firstTokenTime, reasoningStart } = this;
    const { reasoningDurationMs } = this;
    return () => {
      this.content = content;
      this.reasoning = reasoning;
      this.chunkCount = chunkCount;
      this.firstTokenTime = firstTokenTime;
      this.reasoningStart = reasoningStart;
      this.reasoningDurationMs = reasoningDurationMs;
    };
  }

  toMessage(): Partial<ChatMessage> {
    return {
      content: this.content,
      reasoning: this.reasoning || undefined,
      reasoningDurationMs: this.reasoningDurationMs,
      images: this.images.length > 0 ? this.images : undefined,
      toolTraces: this.toolTraces.length > 0 ? this.toolTraces : undefined,
    };
  }
}

/** 將更新合併到下一個畫面影格。 */
function createFrameScheduler(callback: () => void) {
  let handle: number | null = null;
  return {
    schedule: () => {
      handle ??= requestAnimationFrame(() => {
        handle = null;
        callback();
      });
    },
    cancel: () => {
      if (handle !== null) cancelAnimationFrame(handle);
      handle = null;
    },
  };
}

function initialStatusNote(useRag: boolean, useWeb: boolean, useTools: boolean) {
  if (useRag && useWeb) return '正在檢索知識庫與搜尋網路...';
  if (useWeb) return '正在搜尋網路並擷取參考內容...';
  if (useRag) return '正在檢索本地知識庫...';
  return useTools ? '正在思考並評估是否呼叫工具...' : undefined;
}

/** 核准並執行一次工具呼叫，過程記錄在 `draft.toolTraces`；回傳要送回模型的內容與是否成功。 */
async function handleToolCall(
  call: AggregatedToolCall,
  round: number,
  tools: BuiltToolsRegistry,
  draft: ReplyDraft,
  toolContext: ToolContext,
  sessionApproved: { write: boolean; exec: boolean },
  loopGuard: ToolLoopGuard,
  { patch, confirmTool, onSessionApproveRisk }: ChatGenerationParams,
): Promise<{ output: string; succeeded: boolean; madeProgress: boolean }> {
  const { signal } = toolContext;
  const { name } = call.function;
  const argumentsJson = call.function.arguments || '{}';
  const entry = tools.lookup.get(name);
  const traceId = `${call.id}-${round}-${draft.toolTraces.length}`;
  const autoApprovedBySession =
    entry?.risk === 'write'
      ? sessionApproved.write
      : entry?.risk === 'exec'
      ? sessionApproved.exec
      : false;
  const needsApproval = Boolean(entry?.requireApproval && !autoApprovedBySession);

  draft.toolTraces = [
    ...draft.toolTraces,
    {
      id: traceId,
      name,
      source: entry?.sourceLabel || 'unknown',
      argumentsJson,
      status: needsApproval ? 'pending_approval' : 'running',
    },
  ];
  patch({
    statusNote: needsApproval ? `等待使用者核准工具：${name}` : `正在執行工具：${name}...`,
    toolTraces: draft.toolTraces,
  });

  const updateTrace = (change: Partial<ToolCallTrace>) => {
    draft.toolTraces = draft.toolTraces.map((trace) =>
      trace.id === traceId ? { ...trace, ...change } : trace,
    );
    patch({ toolTraces: draft.toolTraces });
  };
  const finish = (
    status: ToolCallTrace['status'],
    result: string,
    elapsedMs: number,
    extra?: { diff?: string; filePath?: string; madeProgress?: boolean },
  ) => {
    const { madeProgress, ...traceExtra } = extra ?? {};
    updateTrace({ status, result, elapsedMs, ...traceExtra });
    return {
      output: result,
      succeeded: status === 'completed',
      madeProgress: madeProgress ?? status === 'completed',
    };
  };
  const fail = (error: string, elapsedMs = 0) =>
    finish('error', JSON.stringify({ error }), elapsedMs);

  if (!entry) return fail(`Unknown tool: ${name}`);
  const { args, error } = safeParseToolArgs(call.function.arguments);
  if (error) return fail(error);

  const isImageWorkspaceWrite =
    entry.kind === 'builtin' &&
    entry.builtinId === 'generate_image' &&
    typeof args.save_path === 'string' &&
    args.save_path.trim().length > 0;
  if (isImageWorkspaceWrite && !tools.lookup.has('code_write_file')) {
    return fail('Cannot save generated image to workspace in Plan mode or without write tools.');
  }

  const effectiveRisk: ToolRiskLevel | undefined = isImageWorkspaceWrite ? 'write' : entry.risk;
  const effectiveNeedsApproval =
    needsApproval ||
    Boolean(
      isImageWorkspaceWrite &&
        entry.kind === 'builtin' &&
        entry.saveRequiresApproval &&
        !sessionApproved.write,
    );

  if (effectiveNeedsApproval && !needsApproval) {
    updateTrace({ status: 'pending_approval' });
    patch({ statusNote: `等待使用者核准工具：${entry.name}` });
  }

  const loopCheck = loopGuard.checkBeforeExecute(entry.name, args);
  if (loopCheck.blocked) {
    return finish(
      'error',
      JSON.stringify({
        error: loopCheck.reason,
        blocked_duplicate_failure: true,
        previous_attempts: loopCheck.previousAttempts,
      }),
      0,
    );
  }

  let preview: ToolApprovalPreview | undefined;
  if (effectiveNeedsApproval) {
    const prep = await prepareToolApproval(entry, args, toolContext);
    if (prep.error) {
      loopGuard.recordOutcome(entry.name, args, { status: 'error' });
      return fail(prep.error);
    }
    preview = prep.preview;
  }

  let decision: ToolApprovalDecision = 'allow_once';
  if (effectiveNeedsApproval) {
    const raw = await raceAbort(
      confirmTool({
        toolName: entry.name,
        sourceLabel: entry.sourceLabel,
        argumentsJson,
        risk: effectiveRisk,
        preview,
      }),
      signal,
    ).catch((): ToolApprovalDecision => 'deny');
    decision = raw === true ? 'allow_once' : raw === false ? 'deny' : raw;
    if (decision === 'allow_session' && (effectiveRisk === 'write' || effectiveRisk === 'exec')) {
      sessionApproved[effectiveRisk] = true;
      onSessionApproveRisk?.(effectiveRisk);
    }
  }
  if (decision === 'deny' || signal.aborted) {
    if (!signal.aborted) {
      loopGuard.recordOutcome(entry.name, args, { status: 'denied' });
    }
    return finish('denied', JSON.stringify({ error: 'User denied tool execution.' }), 0);
  }

  updateTrace({ status: 'running' });
  patch({ statusNote: `正在執行工具：${entry.name}...` });
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  try {
    const result = await executeTool(entry, args, toolContext);
    const status = result.isError ? 'error' : 'completed';
    loopGuard.recordOutcome(entry.name, args, { status, timedOut: result.timedOut });
    // 診斷工具成功完成並回傳結構化錯誤報告，仍屬於有效除錯進展，不累計連續失敗輪數
    const diagnosticMadeProgress =
      entry.kind === 'builtin' &&
      entry.builtinId === 'code_run_diagnostics' &&
      !result.timedOut;
    return finish(
      status,
      result.output,
      result.elapsedMs ?? elapsed(),
      result.diff || result.filePath || diagnosticMadeProgress
        ? {
            diff: result.diff,
            filePath: result.filePath,
            madeProgress: status === 'completed' || diagnosticMadeProgress,
          }
        : undefined,
    );
  } catch (err: unknown) {
    if (signal.aborted) {
      return fail('Stopped by user. The tool may still be running in the background.', elapsed());
    }
    loopGuard.recordOutcome(entry.name, args, { status: 'error' });
    return fail(err instanceof Error ? err.message : String(err), elapsed());
  }
}

/**
 * 產生一則助理回覆：檢索、串流、執行工具，並以 `patch` 持續更新內容。
 *
 * 連線失敗與使用者停止都會寫進回覆，不會拋出例外。儲存由呼叫端負責。
 */
export async function runChatGeneration(params: ChatGenerationParams): Promise<void> {
  const { settings, signal, history, targetUserMsg, patch } = params;
  const { tools, selectedKbIds } = settings;
  const queryText = targetUserMsg.content.trim();
  // 已提供搜尋工具時由模型決定是否搜尋，不在送出前檢索
  const useRag =
    settings.ragEnabled &&
    selectedKbIds.length > 0 &&
    queryText.length > 0 &&
    !tools?.hasBuiltinRagSearch;
  const useWeb =
    settings.webSearchEnabled && queryText.length > 0 && !tools?.hasBuiltinWebSearch;

  patch({ statusNote: initialStatusNote(useRag, useWeb, tools !== null) });

  let citations: Citations = {};
  let retrievedContext = '';
  if (useRag || useWeb) {
    const retrieved = await retrieveContext({
      query: queryText,
      signal,
      rag: useRag
        ? { kbIds: selectedKbIds, promptTemplate: settings.ragPromptTemplate }
        : undefined,
      web: useWeb ? { promptTemplate: settings.webPromptTemplate } : undefined,
    });
    if (!retrieved) {
      patch({ statusNote: undefined, excludeFromContext: true });
      return;
    }
    citations = retrieved.citations;
    retrievedContext = retrieved.context;
    patch({ statusNote: undefined, ...citations });
  }

  const repos = settings.workspaceRepos ?? [];
  const activeRepo =
    (settings.activeRepoId ? repos.find((r) => r.id === settings.activeRepoId) : undefined) ??
    repos[0];
  const workspaceHint = settings.disableDefaultWorkspaceHint
    ? ''
    : tools?.hasBuiltinCodeTools
    ? repos.length > 1
      ? [
          `目前專案包含 ${repos.length} 個 Git 儲存庫（預設活躍儲存庫：${activeRepo?.displayName ?? ''}）：`,
          ...repos.map(
            (r) =>
              `- ${r.displayName}${r.id === activeRepo?.id ? ' [active]' : ''} (${r.storageMode}${r.remoteUrl ? `, remote: ${r.remoteUrl}` : ''}${r.defaultBranch ? `, branch: ${r.defaultBranch}` : ''})`,
          ),
          '可使用 code_list_repos 檢視清單，並在 code_list_files / code_read_file / code_search / code_semantic_search / code_edit_file / code_write_file / code_git_info / code_run_diagnostics / code_run_command 傳入選填 repo 參數跨儲存庫操作（省略時預設操作活躍儲存庫）。',
        ].join('\n')
      : settings.workspacePath?.trim() || activeRepo?.localPath
      ? [
          `已綁定程式碼儲存庫：${activeRepo ? `${activeRepo.displayName}（${activeRepo.localPath}）` : settings.workspacePath?.trim()}`,
          '可用的程式碼工具僅限於此目錄內操作：先用 code_list_files / code_search / code_semantic_search / code_read_file 閱讀相關檔案，再以 code_edit_file 做最小精準修改（或 code_write_file 建立新檔），完成後可使用 code_run_diagnostics 取得結構化編譯／型別／Lint 診斷，或透過 code_run_command 執行測試與驗證。',
        ].join('\n')
      : ''
    : '';

  const systemPrompt = joinSystemPrompts(
    joinSystemPrompts(settings.projectInstructions, params.getSystemPrompt()),
    workspaceHint,
  );
  let compactedHistory = history;
  const buildMessages = () =>
    buildApiMessages({
      systemPrompt,
      history: compactedHistory,
      targetUserMsgId: targetUserMsg.id,
      retrievedContext,
    });
  let apiMessages = buildMessages();
  /** 由紀錄重建後的原始內容；之後有追加或改寫就不能再重建。 */
  let built = { messages: apiMessages, length: apiMessages.length };
  /** 本次提問（或最新的插入指示）在 `apiMessages` 中的位置。 */
  let turnStartIndex = apiMessages.map((msg) => msg.role).lastIndexOf('user');

  let draft = new ReplyDraft();
  let stats: ChatStreamStats = {};
  const flush = createFrameScheduler(() =>
    patch({
      ...draft.toMessage(),
      metrics: {
        approximate: true,
        completionTokens: draft.chunkCount,
        tokensPerSec: draft.tokensPerSec,
        ttftMs: draft.ttftMs,
      },
    }),
  );
  const turnCheckpoints = new Map<string, string>();
  const checkpointLabel = queryText.replace(/\s+/g, ' ').slice(0, 40) || 'AI 修改';

  const toolContext: ToolContext = {
    signal,
    queryText,
    apiKey: settings.apiKey,
    kbList: settings.kbList,
    selectedKbIds,
    ragPromptTemplate: settings.ragPromptTemplate,
    webPromptTemplate: settings.webPromptTemplate,
    sidecarOnDemandWake: settings.sidecarOnDemandWake,
    projectId: settings.projectId,
    incognito: settings.incognito,
    workspacePath: settings.workspacePath,
    workspaceRepos: settings.workspaceRepos,
    activeRepoId: settings.activeRepoId,
    onBeforeCodeWrite: async (path, targetRoot) => {
      const wsRoot = (targetRoot || settings.workspacePath || '').trim();
      if (settings.incognito || !wsRoot || !path) return;
      try {
        const existingId = turnCheckpoints.get(wsRoot);
        if (!existingId) {
          const created = await invoke<CodeCheckpointSummary | null>('code_create_checkpoint', {
            workspaceRoot: wsRoot,
            label: checkpointLabel,
            source: 'agent',
            paths: [path],
          });
          if (created?.id) turnCheckpoints.set(wsRoot, created.id);
        } else {
          await invoke('code_append_checkpoint_file', {
            workspaceRoot: wsRoot,
            checkpointId: existingId,
            path,
          });
        }
      } catch {
        // 快照失敗（例如後端未支援或測試環境未模擬）不應阻擋使用者已核准的編輯
      }
    },
    onWorkspaceMutated: () => {
      useWorkspaceStore.getState().notifyCodeWorkspaceChanged();
    },
    onStatusNote: (statusNote) => patch({ statusNote }),
    onWebResult: (res) => {
      citations = addWebCitations(citations, res);
      patch(citations);
    },
    onRagResult: (res) => {
      citations = addRagCitations(citations, res);
      patch(citations);
    },
    onImage: (image) => {
      draft.images = [...draft.images, image];
      patch({ images: draft.images });
    },
  };
  const reasoningTimer = setInterval(() => {
    const elapsedMs = draft.liveReasoningMs;
    if (elapsedMs !== undefined) params.onReasoningProgress(elapsedMs);
  }, 200);

  const sessionApproved = {
    write: Boolean(settings.sessionAutoApprove?.write),
    exec: Boolean(settings.sessionAutoApprove?.exec),
  };
  let loopGuard = new ToolLoopGuard();
  let forceTextOnly = false;
  let overflowRetried = false;
  /** 上一輪伺服器回報的用量，比前端估算準確。 */
  let usageBase: { tokens: number; length: number } | null = null;
  let lengthContinueCount = 0;
  let emptyReplyRetryCount = 0;
  let lastFinishReason: string | undefined;
  let stopReason: ChatMessage['stopReason'];

  const autoCompact = settings.autoCompact ?? null;
  let contextWindow: number | undefined;
  let windowAsked = false;
  const resolveWindow = async () => {
    if (!windowAsked) {
      windowAsked = true;
      contextWindow =
        (await fetchContextWindow(settings, signal)) ?? (autoCompact?.contextWindow || undefined);
    }
    return contextWindow;
  };
  /** 用量超過壓縮門檻時回傳 Context 上限。 */
  const overBudget = async (tokens: number) => {
    if (!autoCompact || tokens < COMPACT_MIN_TOKENS) return undefined;
    // 實際上限未知時，遠低於設定值就不必詢問引擎；引擎實際上限更小時由超出上限的錯誤得知
    const configured = autoCompact.contextWindow;
    const wellBelow =
      !windowAsked &&
      configured > 0 &&
      tokens < compactionTrigger(configured, autoCompact.thresholdPercent) / 2;
    if (wellBelow) return undefined;
    const window = await resolveWindow();
    return window && tokens > compactionTrigger(window, autoCompact.thresholdPercent)
      ? window
      : undefined;
  };
  const compactionContext = (window: number) => ({
    engine: settings,
    contextWindow: window,
    signal,
    tools: tools?.tools,
  });
  /** 摘要本次提問之前的紀錄並寫回呼叫端。 */
  const summarizeHistory = async (window: number, keepTurns: number) => {
    patch({ statusNote: '正在壓縮較早的對話內容...' });
    const result = await compactHistory({
      ...compactionContext(window),
      systemPrompt,
      history: compactedHistory,
      targetUserMsgId: targetUserMsg.id,
      keepTurns,
    });
    patch({ statusNote: undefined });
    if (!result) return false;
    compactedHistory = compactedHistory.map((msg) =>
      msg.id === result.messageId ? { ...msg, compaction: result.compaction } : msg,
    );
    params.onCompaction?.(result.messageId, result.compaction);
    apiMessages = buildMessages();
    built = { messages: apiMessages, length: apiMessages.length };
    turnStartIndex = apiMessages.map((msg) => msg.role).lastIndexOf('user');
    return true;
  };
  /** 工具輪次累積的內容過多時只在本次回覆內壓縮。 */
  const shrinkTurn = async (window: number, aggressive: boolean) => {
    if (!autoCompact) return false;
    patch({ statusNote: '工具結果過多，正在壓縮 Context...' });
    const result = await compactTurn({
      ...compactionContext(window),
      messages: apiMessages,
      turnStartIndex,
      targetTokens: compactionTrigger(window, autoCompact.thresholdPercent) * 0.6,
      aggressive,
    });
    patch({ statusNote: undefined });
    if (!result) return false;
    apiMessages = result.messages;
    turnStartIndex = result.turnStartIndex;
    usageBase = null;
    return true;
  };
  /** 已追加工具輪次或插入指示：重建紀錄會遺失這些內容。 */
  const hasAppended = () => apiMessages !== built.messages || apiMessages.length > built.length;

  try {
    // 只在回覆開始前壓縮紀錄；首輪已超過門檻時才需要詢問引擎上限
    const initialWindow = await overBudget(estimateApiTokens(apiMessages, tools?.tools));
    if (initialWindow) await summarizeHistory(initialWindow, 2);

    let effectiveMaxRounds = tools
      ? Math.min(Math.max(settings.maxToolRounds || 5, 1), MAX_TOOL_ROUNDS_CEILING)
      : 1;
    for (let round = 0; round < effectiveMaxRounds; round++) {
      if (hasAppended()) {
        const estimate = Math.max(
          estimateApiTokens(apiMessages, tools?.tools),
          usageBase ? usageBase.tokens + estimateApiTokens(apiMessages.slice(usageBase.length)) : 0,
        );
        const window = await overBudget(estimate);
        if (window) await shrinkTurn(window, false);
      }

      let result: RoundResult;
      try {
        result = await streamRound({
          settings,
          signal,
          messages: apiMessages,
          tools: forceTextOnly ? undefined : tools?.tools,
          onDelta: (delta) => {
            draft.append(delta);
            flush.schedule();
          },
          checkpoint: () => {
            const restore = draft.checkpoint();
            return () => {
              flush.cancel();
              restore();
              patch(draft.toMessage());
            };
          },
          onRetry: (reason, attempt) => {
            patch({
              statusNote:
                reason === 'skip'
                  ? '已略過思考，直接回答...'
                  : `偵測到模型重複輸出，已中止並重試（第 ${attempt} 次）...`,
            });
            if (reason !== 'skip') params.onLoopDetected?.(reason);
          },
          onSkipThinkingAvailable: params.onSkipThinkingAvailable,
        });
      } catch (err: unknown) {
        flush.cancel();
        // 超出 Context 上限：壓縮後重送一次
        const overflow =
          err instanceof ChatHttpError && err.code === 'context_length_exceeded' && !signal.aborted;
        if (!overflow || !autoCompact || overflowRetried) throw err;
        overflowRetried = true;
        const reported = parseContextLimit(err.message);
        // 引擎回報的才是實際上限，之後各輪以此判斷
        if (reported) {
          contextWindow = reported;
          windowAsked = true;
        }
        const window = reported ?? (await resolveWindow());
        if (!window) throw err;
        const shrunk = hasAppended()
          ? await shrinkTurn(window, true)
          : await summarizeHistory(window, 0);
        if (!shrunk) throw err;
        round -= 1;
        continue;
      }
      // 成功一輪之後，再超出上限可以再壓縮一次
      overflowRetried = false;
      const { content: roundContent, reasoning: roundReasoning, toolCalls } = result;
      const roundStats = result.stats;
      if (roundStats.usage) stats.usage = roundStats.usage;
      if (roundStats.timings) stats.timings = roundStats.timings;
      lastFinishReason = roundStats.finishReason;
      flush.cancel();
      const roundTokens = totalTokens(roundStats.usage);
      usageBase = roundTokens ? { tokens: roundTokens, length: apiMessages.length + 1 } : null;

      if (result.looped) {
        if (roundContent) draft.content += roundContent;
        stopReason = 'reasoning_loop';
        break;
      }
      if (signal.aborted) break;
      if (forceTextOnly || !tools || toolCalls.length === 0) {
        if (
          settings.autoContinueOnIncomplete &&
          tools &&
          !forceTextOnly &&
          toolCalls.length === 0 &&
          round + 1 < effectiveMaxRounds
        ) {
          if (roundStats.finishReason === 'length' && lengthContinueCount < 2) {
            lengthContinueCount += 1;
            if (roundContent.trim() || roundReasoning.trim()) {
              apiMessages.push({
                role: 'assistant',
                content: roundContent.trim() ? roundContent : null,
                reasoning_content: roundReasoning || undefined,
              });
            }
            apiMessages.push({
              role: 'system',
              content:
                '上一段回覆因單次輸出長度上限而中斷。請直接從中斷處接續完成剩餘步驟或呼叫必要工具，不要重複已完成內容。',
            });
            if (roundContent.trim() && !draft.content.endsWith('\n')) draft.content += '\n';
            patch({ statusNote: '單次回覆達長度上限，正在自動接續...' });
            continue;
          }
          if (!roundContent.trim() && Boolean(roundReasoning.trim()) && emptyReplyRetryCount < 1) {
            emptyReplyRetryCount += 1;
            apiMessages.push({
              role: 'assistant',
              content: null,
              reasoning_content: roundReasoning,
            });
            apiMessages.push({
              role: 'system',
              content:
                '你剛剛只完成了思考過程，尚未產生實際工具呼叫或回覆。請立即呼叫必要工具繼續完成任務，或向使用者回覆最終結果。',
            });
            patch({ statusNote: '模型僅完成思考尚未執行動作，正在自動接續...' });
            continue;
          }
        }
        break;
      }

      // 若本輪已有文字輸出且緊接著呼叫工具，加上換行分隔避免下一輪正文黏連
      if (roundContent.trim() && !draft.content.endsWith('\n\n')) draft.content += '\n\n';
      apiMessages.push({
        role: 'assistant',
        content: roundContent.trim() ? roundContent : null,
        reasoning_content: roundReasoning || undefined,
        tool_calls: toolCalls,
      });
      let roundHadProgress = false;
      for (const call of toolCalls) {
        if (signal.aborted) break;
        const { output, madeProgress } = await handleToolCall(
          call,
          round,
          tools,
          draft,
          toolContext,
          sessionApproved,
          loopGuard,
          params,
        );
        if (madeProgress) roundHadProgress = true;
        apiMessages.push({
          role: 'tool',
          tool_call_id: call.id,
          name: call.function.name,
          content: formatToolResultForModel(output),
        });
      }
      loopGuard.endRound(roundHadProgress);

      // 工具階段剛結束：若使用者在執行途中已送出新指令，立即插入並切換至下一輪回應
      if (!signal.aborted && params.consumeSteeringMessage) {
        const steered = await params.consumeSteeringMessage();
        if (steered && !signal.aborted) {
          draft.endReasoning();
          patch({
            statusNote: undefined,
            ...draft.toMessage(),
            metrics:
              stats.timings || stats.usage
                ? buildServerMetrics(stats.timings, stats.usage, draft.ttftMs)
                : { approximate: true, completionTokens: draft.chunkCount, ttftMs: draft.ttftMs },
          });
          const nextAssistantId = `asst-steer-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          params.onSteeringTurn?.(steered.userMsg, nextAssistantId);
          draft = new ReplyDraft();
          stats = {};
          loopGuard = new ToolLoopGuard();
          forceTextOnly = false;
          lengthContinueCount = 0;
          emptyReplyRetryCount = 0;
          lastFinishReason = undefined;
          stopReason = undefined;
          const steerApiMsg: ApiChatMessage = buildUserApiMessage(
            steered.userMsg,
            steered.apiExtraPrefix,
          );
          turnStartIndex = apiMessages.push(steerApiMsg) - 1;
          if (round + 1 >= effectiveMaxRounds && effectiveMaxRounds < MAX_TOOL_ROUNDS_CEILING + 20) {
            effectiveMaxRounds = Math.min(
              MAX_TOOL_ROUNDS_CEILING + 20,
              round + Math.max(settings.maxToolRounds || 5, 20),
            );
          }
          patch({ statusNote: '已插入排程中的新指示，正在回應...' });
          continue;
        }
      }

      if (loopGuard.shouldForceFinalAnswer()) {
        forceTextOnly = true;
        apiMessages.push({
          role: 'system',
          content:
            '已偵測到重複失敗／逾時的工具呼叫迴圈，本輪已停用工具。請勿再呼叫工具，直接根據目前已知資訊向使用者總結進度、失敗原因與建議下一步。',
        });
        patch({ statusNote: '偵測到重複失敗指令，改為整理目前結果並回覆...' });
      } else if (round + 1 < effectiveMaxRounds) {
        patch({ statusNote: '正在整理工具回傳結果並繼續回答...' });
      } else if (!signal.aborted) {
        stopReason = 'max_tool_rounds';
      }
    }

    if (!signal.aborted && !stopReason) {
      if (lastFinishReason === 'length') {
        stopReason = 'length';
      } else if (forceTextOnly) {
        stopReason = 'loop_guard';
      }
    }

    draft.endReasoning();
    // 重試後仍是迴圈且沒有任何可用內容時留下說明，且不再送回模型
    const emptyAfterLoop =
      stopReason === 'reasoning_loop' &&
      !draft.content.trim() &&
      draft.toolTraces.length === 0 &&
      draft.images.length === 0;
    patch({
      statusNote: undefined,
      stopReason,
      ...draft.toMessage(),
      ...(emptyAfterLoop ? { content: LOOP_FAILED_TEXT, excludeFromContext: true } : {}),
      metrics:
        stats.timings || stats.usage
          ? buildServerMetrics(stats.timings, stats.usage, draft.ttftMs)
          : { approximate: true, completionTokens: draft.chunkCount, ttftMs: draft.ttftMs },
    });
  } catch (err: unknown) {
    flush.cancel();
    draft.endReasoning();
    const partial = { statusNote: undefined, ...draft.toMessage() };
    if (signal.aborted) {
      patch({
        ...partial,
        excludeFromContext:
          !draft.content.trim() && draft.toolTraces.length === 0 && draft.images.length === 0,
      });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    const errorText = `⚠️ 連線請求失敗：${message || '請確認伺服器狀態與埠號是否正確'}`;
    patch({
      ...partial,
      content: draft.content ? `${draft.content}\n\n${errorText}` : errorText,
      isError: true,
      excludeFromContext: true,
    });
  } finally {
    clearInterval(reasoningTimer);
  }
}
