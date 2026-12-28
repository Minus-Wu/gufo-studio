const CODE_MUTATION_TOOLS = new Set(['code_edit_file', 'code_write_file']);
const COMMAND_TOOLS = new Set(['code_run_command', 'code_run_diagnostics']);

const MAX_COMMAND_TIMEOUTS = 2;
const MAX_BLOCKED_DUPLICATES = 2;
const MAX_CONSECUTIVE_FAILED_ROUNDS = 8;

export interface ToolLoopCheckResult {
  blocked: boolean;
  previousAttempts?: number;
  reason?: string;
}

export interface ToolLoopOutcome {
  status: 'completed' | 'error' | 'denied';
  timedOut?: boolean;
}

function normalizeValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.trim();
  }
  if (Array.isArray(value)) {
    return value.map(normalizeValue);
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = normalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

function normalizeCommandText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, ' ');
}

/** 產生穩定的工具參數識別字串（鍵值排序並修剪字串前後空白）。 */
export function canonicalizeToolArgs(
  toolName: string,
  args: Record<string, unknown>,
): string {
  const normalized = normalizeValue(args) as Record<string, unknown>;
  if (COMMAND_TOOLS.has(toolName) && typeof normalized.command === 'string') {
    normalized.command = normalizeCommandText(normalized.command);
  }
  return JSON.stringify(normalized);
}

/**
 * 單次回覆內防止模型陷入「重複執行相同失敗／逾時指令」迴圈的熔斷器。
 *
 * - 同一工作區版本（尚未有成功的 `code_edit_file` / `code_write_file` / `code_run_command`）內，
 *   重複呼叫完全相同的失敗或被拒絕工具會立即攔截。
 * - 同一指令若已逾時達 2 次（即使調整 `timeout_secs` 或改過檔案），也會攔截避免無限耗時。
 * - 累計多次被攔截或連續多輪工具全部失敗時，要求下一輪強制純文字總結。
 */
export class ToolLoopGuard {
  private workspaceEpoch = 0;
  private blockedDuplicates = 0;
  private consecutiveFailedRounds = 0;
  private readonly failedAttempts = new Map<string, number>();
  private readonly commandTimeouts = new Map<string, number>();

  private exactKey(toolName: string, args: Record<string, unknown>): string {
    return `${toolName}::${this.workspaceEpoch}::${canonicalizeToolArgs(toolName, args)}`;
  }

  private commandKey(toolName: string, args: Record<string, unknown>): string | null {
    if (!COMMAND_TOOLS.has(toolName)) return null;
    const cmd = normalizeCommandText(args.command);
    if (!cmd) return null;
    return `${toolName}::${cmd}`;
  }

  checkBeforeExecute(
    toolName: string,
    args: Record<string, unknown>,
  ): ToolLoopCheckResult {
    const cmdKey = this.commandKey(toolName, args);
    if (cmdKey) {
      const timeoutCount = this.commandTimeouts.get(cmdKey) ?? 0;
      if (timeoutCount >= MAX_COMMAND_TIMEOUTS) {
        this.blockedDuplicates += 1;
        return {
          blocked: true,
          previousAttempts: timeoutCount,
          reason:
            `已攔截重複逾時指令：此指令在本輪已連續逾時 ${timeoutCount} 次。` +
            '請勿再次重複執行同一指令；請改用更精準／較快的指令、避免把長編譯輸出接給 Select-Object -Last，或直接向使用者說明狀況並建議於終端機執行。',
        };
      }
    }

    const key = this.exactKey(toolName, args);
    const prevCount = this.failedAttempts.get(key) ?? 0;
    if (prevCount > 0) {
      this.blockedDuplicates += 1;
      return {
        blocked: true,
        previousAttempts: prevCount,
        reason:
          `已攔截重複失敗的工具呼叫（${toolName}）：相同參數在尚未修改任何檔案的情況下已失敗 ${prevCount} 次。` +
          '請勿重複執行完全相同的呼叫；請先分析錯誤原因、修改相關程式碼或改用不同的方式，若受限於環境請直接向使用者說明。',
      };
    }

    return { blocked: false };
  }

  recordOutcome(
    toolName: string,
    args: Record<string, unknown>,
    outcome: ToolLoopOutcome,
  ): void {
    if (outcome.status === 'completed') {
      if (CODE_MUTATION_TOOLS.has(toolName) || toolName === 'code_run_command') {
        this.workspaceEpoch += 1;
      }
      return;
    }

    const key = this.exactKey(toolName, args);
    this.failedAttempts.set(key, (this.failedAttempts.get(key) ?? 0) + 1);

    if (outcome.timedOut) {
      const cmdKey = this.commandKey(toolName, args);
      if (cmdKey) {
        this.commandTimeouts.set(cmdKey, (this.commandTimeouts.get(cmdKey) ?? 0) + 1);
      }
    }
  }

  endRound(hadAnySuccess: boolean): void {
    if (hadAnySuccess) {
      this.consecutiveFailedRounds = 0;
    } else {
      this.consecutiveFailedRounds += 1;
    }
  }

  shouldForceFinalAnswer(): boolean {
    return (
      this.blockedDuplicates >= MAX_BLOCKED_DUPLICATES ||
      this.consecutiveFailedRounds >= MAX_CONSECUTIVE_FAILED_ROUNDS
    );
  }
}
