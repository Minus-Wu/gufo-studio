import { ChatMessage, ToolCallTrace } from '../types';

export type CodeToolKind =
  | 'list_repos'
  | 'list_files'
  | 'read_file'
  | 'show_image'
  | 'generate_image'
  | 'search'
  | 'git'
  | 'edit_file'
  | 'write_file'
  | 'run_command'
  | 'run_diagnostics';

export interface ParsedCodeToolTrace {
  kind: CodeToolKind;
  actionLabel: string;
  target: string;
  /** 可點擊在右側 IDE 工作區開啟的檔案路徑。 */
  filePath?: string;
  line?: number;
  addedLines?: number;
  removedLines?: number;
  created?: boolean;
  exitCode?: number | null;
  timedOut?: boolean;
  matchCount?: number;
  errorCount?: number;
  warningCount?: number;
  diff?: string;
  stdout?: string;
  stderr?: string;
}

export interface ModifiedFileSummary {
  path: string;
  addedLines: number;
  removedLines: number;
  created: boolean;
  lastStatus: ToolCallTrace['status'];
}

function safeJsonObject(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function strField(obj: Record<string, unknown> | null, key: string): string {
  const val = obj?.[key];
  return typeof val === 'string' ? val : '';
}

function numField(obj: Record<string, unknown> | null, key: string): number | undefined {
  const val = obj?.[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

/** 將程式類 `ToolCallTrace` 解析為 OpenCode 風格摘要卡片資料；非程式工具回傳 null。 */
export function parseCodeToolTrace(trace: ToolCallTrace): ParsedCodeToolTrace | null {
  const args = safeJsonObject(trace.argumentsJson);
  const res = safeJsonObject(trace.result);

  switch (trace.name) {
    case 'code_list_repos':
      return {
        kind: 'list_repos',
        actionLabel: '檢視儲存庫',
        target: strField(args, 'repo') || '專案 Repo 清單',
      };
    case 'code_list_files': {
      const subdir = strField(args, 'subdir');
      const query = strField(args, 'query');
      const target = [subdir || '.', query ? `(${query})` : ''].filter(Boolean).join(' ');
      const lineCount =
        trace.result && !res && !trace.result.startsWith('(no matching')
          ? trace.result.split('\n').filter((l) => l.trim() && !l.startsWith('...')).length
          : undefined;
      return {
        kind: 'list_files',
        actionLabel: '瀏覽目錄',
        target,
        matchCount: lineCount,
      };
    }
    case 'code_read_file': {
      const path = trace.filePath || strField(args, 'path');
      const start = numField(args, 'start_line');
      const end = numField(args, 'end_line');
      const range =
        start !== undefined ? (end !== undefined ? `L${start}-${end}` : `L${start}+`) : '';
      return {
        kind: 'read_file',
        actionLabel: '讀取檔案',
        target: [path || '(unknown)', range].filter(Boolean).join(' '),
        filePath: path || undefined,
        line: start,
      };
    }
    case 'code_show_image': {
      const path = strField(res, 'path') || strField(args, 'path');
      return {
        kind: 'show_image',
        actionLabel: '貼出圖片',
        target: path || '(unknown)',
      };
    }
    case 'generate_image': {
      const savePath = strField(res, 'saved_to_workspace') || strField(args, 'save_path');
      const size = strField(res, 'size') || strField(args, 'size');
      const prompt = strField(args, 'prompt').trim();
      const shortPrompt = prompt.length > 48 ? `${prompt.slice(0, 48)}…` : prompt;
      const target = [savePath || shortPrompt, size ? `(${size})` : '']
        .filter(Boolean)
        .join(' ');
      return {
        kind: 'generate_image',
        actionLabel: '生成圖片',
        target: target || '(image)',
      };
    }
    case 'code_search':
    case 'code_semantic_search': {
      const query = strField(args, 'query');
      const matchCount =
        trace.result && !res && !trace.result.startsWith('No matches')
          ? trace.name === 'code_search'
            ? trace.result.split('\n').filter((l) => l.trim() && !l.startsWith('...')).length
            : (trace.result.match(/^\[\d+\]/gm) ?? []).length
          : undefined;
      return {
        kind: 'search',
        actionLabel: trace.name === 'code_semantic_search' ? '語意搜尋' : '搜尋程式碼',
        target: query ? `"${query}"` : strField(args, 'subdir') || '',
        matchCount,
      };
    }
    case 'code_git_info': {
      const includeDiff = args?.include_diff === true;
      const diffPath = strField(args, 'diff_path');
      return {
        kind: 'git',
        actionLabel: includeDiff ? '檢視 Git Diff' : '檢視 Git 狀態',
        target: diffPath || strField(res, 'branch') || 'working tree',
        filePath: diffPath || undefined,
        diff: trace.diff || (typeof res?.diff === 'string' && res.diff.trim() ? res.diff : undefined),
      };
    }
    case 'code_edit_file': {
      const path = trace.filePath || strField(res, 'path') || strField(args, 'path');
      return {
        kind: 'edit_file',
        actionLabel: '修改檔案',
        target: path || '(unknown)',
        filePath: path || undefined,
        addedLines: numField(res, 'added_lines'),
        removedLines: numField(res, 'removed_lines'),
        diff: trace.diff,
      };
    }
    case 'code_write_file': {
      const path = trace.filePath || strField(res, 'path') || strField(args, 'path');
      const created = res?.created === true;
      return {
        kind: 'write_file',
        actionLabel: created ? '建立檔案' : '寫入檔案',
        target: path || '(unknown)',
        filePath: path || undefined,
        created,
        addedLines: numField(res, 'added_lines'),
        removedLines: numField(res, 'removed_lines'),
        diff: trace.diff,
      };
    }
    case 'code_run_command': {
      const command = strField(res, 'command') || strField(args, 'command');
      return {
        kind: 'run_command',
        actionLabel: '執行指令',
        target: command,
        exitCode:
          res && 'exit_code' in res
            ? (res.exit_code as number | null)
            : undefined,
        timedOut: res?.timed_out === true,
        stdout: strField(res, 'stdout'),
        stderr: strField(res, 'stderr'),
      };
    }
    case 'code_run_diagnostics': {
      const checker = strField(res, 'checker') || strField(args, 'checker') || 'auto';
      const command = strField(res, 'command') || strField(args, 'command');
      return {
        kind: 'run_diagnostics',
        actionLabel: '執行診斷',
        target: command ? `${checker} (${command})` : checker,
        exitCode:
          res && 'exit_code' in res
            ? (res.exit_code as number | null)
            : undefined,
        timedOut: res?.timed_out === true,
        errorCount: numField(res, 'error_count'),
        warningCount: numField(res, 'warning_count'),
        stdout: strField(res, 'raw_output_preview'),
      };
    }
    default:
      return null;
  }
}

/** 彙整對話中已透過 AI 修改／建立的不重複檔案與行數變化統計。 */
export function collectModifiedFilesFromMessages(messages: ChatMessage[]): ModifiedFileSummary[] {
  const map = new Map<string, ModifiedFileSummary>();
  for (const msg of messages) {
    if (!msg.toolTraces) continue;
    for (const trace of msg.toolTraces) {
      if (trace.name !== 'code_edit_file' && trace.name !== 'code_write_file') continue;
      if (trace.status !== 'completed') continue;
      const parsed = parseCodeToolTrace(trace);
      if (!parsed?.filePath) continue;
      const existing = map.get(parsed.filePath);
      if (existing) {
        existing.addedLines += parsed.addedLines ?? 0;
        existing.removedLines += parsed.removedLines ?? 0;
        existing.lastStatus = trace.status;
      } else {
        map.set(parsed.filePath, {
          path: parsed.filePath,
          addedLines: parsed.addedLines ?? 0,
          removedLines: parsed.removedLines ?? 0,
          created: Boolean(parsed.created),
          lastStatus: trace.status,
        });
      }
    }
  }
  return Array.from(map.values());
}
