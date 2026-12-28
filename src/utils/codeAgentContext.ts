import { CodeFileEntry, CodeGitInfo, ProjectRepo } from '../types';

export type CodeAgentMode = 'build' | 'plan';

export interface SessionToolPermissions {
  write: boolean;
  exec: boolean;
}

export interface AttachedCodeFile {
  path: string;
  content: string;
  totalLines: number;
  truncated: boolean;
}

export interface ActiveAtMention {
  start: number;
  end: number;
  query: string;
}

export interface CodeStarterPrompt {
  id: 'overview' | 'review' | 'verify' | 'entry';
  labelKey:
    | 'codeAgent.starterOverviewTitle'
    | 'codeAgent.starterReviewTitle'
    | 'codeAgent.starterVerifyTitle'
    | 'codeAgent.starterEntryTitle';
  descKey:
    | 'codeAgent.starterOverviewDesc'
    | 'codeAgent.starterReviewDesc'
    | 'codeAgent.starterVerifyDesc'
    | 'codeAgent.starterEntryDesc';
  prompt: string;
  recommendedMode: CodeAgentMode;
}

export const CODE_STARTER_PROMPTS: CodeStarterPrompt[] = [
  {
    id: 'overview',
    labelKey: 'codeAgent.starterOverviewTitle',
    descKey: 'codeAgent.starterOverviewDesc',
    prompt: '請先讀取 README、主要設定檔與目錄結構，再彙整這個專案的用途、架構模組與技術棧。',
    recommendedMode: 'plan',
  },
  {
    id: 'review',
    labelKey: 'codeAgent.starterReviewTitle',
    descKey: 'codeAgent.starterReviewDesc',
    prompt: '請檢視目前的 Git 變更與 diff，檢查潛在錯誤、邊界條件與可改進之處並列出具體建議。',
    recommendedMode: 'plan',
  },
  {
    id: 'verify',
    labelKey: 'codeAgent.starterVerifyTitle',
    descKey: 'codeAgent.starterVerifyDesc',
    prompt: '請偵測並執行這個專案的型別檢查、Linter 或測試指令，若有任何錯誤請分析原因並提出修復方案。',
    recommendedMode: 'build',
  },
  {
    id: 'entry',
    labelKey: 'codeAgent.starterEntryTitle',
    descKey: 'codeAgent.starterEntryDesc',
    prompt: '請找出這個專案的核心進入點與主要資料流，簡要說明關鍵檔案各自的職責。',
    recommendedMode: 'plan',
  },
];

const MAX_TREE_PREVIEW_ENTRIES = 60;
const MAX_GUIDELINE_CHARS = 4000;
const MAX_ATTACHED_FILE_CHARS = 6000;

/** 偵測游標前是否正在輸入 `@檔案路徑` 補全。 */
export function findActiveAtMention(text: string, cursorPos: number): ActiveAtMention | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safeCursor);
  const atIndex = before.lastIndexOf('@');
  if (atIndex < 0) return null;
  if (atIndex > 0) {
    const prev = before[atIndex - 1];
    // 避免將 email 或識別字中的 @ 誤判為檔案提及
    if (!/[\s([{"'`]/.test(prev)) return null;
  }
  const query = before.slice(atIndex + 1);
  if (/\s/.test(query)) return null;
  return { start: atIndex, end: safeCursor, query };
}

/** 依查詢字串模糊篩選工作區非目錄檔案（優先檔名命中與路徑較短者）。 */
export function filterMentionFiles(
  files: CodeFileEntry[],
  query: string,
  limit = 12,
): CodeFileEntry[] {
  const q = query.trim().toLowerCase().replace(/\\/g, '/');
  const onlyFiles = files.filter((f) => !f.isDir);
  if (!q) {
    return onlyFiles.slice(0, limit);
  }
  const scored: Array<{ entry: CodeFileEntry; score: number }> = [];
  for (const entry of onlyFiles) {
    const normPath = entry.path.toLowerCase().replace(/\\/g, '/');
    const normName = entry.name.toLowerCase();
    let score = -1;
    if (normName === q) {
      score = 1000;
    } else if (normName.startsWith(q)) {
      score = 800;
    } else if (normName.includes(q)) {
      score = 600;
    } else if (normPath.includes(q)) {
      score = 400;
    } else {
      // 簡易子序列比對，支援如 "cview" 匹配 "CodeView.tsx"
      let qi = 0;
      for (let i = 0; i < normPath.length && qi < q.length; i++) {
        if (normPath[i] === q[qi]) qi++;
      }
      if (qi === q.length) {
        score = 200;
      }
    }
    if (score >= 0) {
      scored.push({ entry, score: score - entry.path.length * 0.1 });
    }
  }
  return scored
    .sort((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path))
    .slice(0, limit)
    .map((item) => item.entry);
}

/** 建立工作區前 N 筆目錄結構快照，讓模型第一輪即掌握專案樣貌。 */
export function buildCompactTreeSnapshot(
  files: CodeFileEntry[],
  maxEntries = MAX_TREE_PREVIEW_ENTRIES,
): string {
  if (files.length === 0) return '(尚未載入或目錄為空)';
  const sorted = [...files].sort((a, b) => {
    if (a.depth !== b.depth) return a.depth - b.depth;
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.path.localeCompare(b.path);
  });
  const selected = sorted.slice(0, maxEntries);
  const lines = selected.map((f) => `${f.path}${f.isDir ? '/' : ''}`);
  if (files.length > maxEntries) {
    lines.push(`... (共 ${files.length} 個項目，請使用 code_list_files / code_search 深入探索)`);
  }
  return lines.join('\n');
}

export function buildCodeAgentSystemPrompt(params: {
  mode: CodeAgentMode;
  workspacePath: string;
  activeRepo?: ProjectRepo | null;
  repos?: ProjectRepo[];
  files: CodeFileEntry[];
  gitInfo?: CodeGitInfo | null;
  guideline?: { path: string; content: string } | null;
  attachedFiles?: AttachedCodeFile[];
  isWindows?: boolean;
}): string {
  const {
    mode,
    workspacePath,
    activeRepo,
    repos = [],
    files,
    gitInfo,
    guideline,
    attachedFiles = [],
    isWindows = true,
  } = params;

  const sections: string[] = [];

  sections.push(
    [
      '你是 Gufo Studio 內建的程式開發代理（Coding Agent），工作方式類似 OpenCode。',
      '你已經直接連接到使用者目前的本機程式碼儲存庫，並擁有檔案、搜尋、Git 等工作區工具。',
      '重要原則：',
      '- 絕對不要在還沒呼叫工具查閱前，就宣稱「我看不到專案內容」或要求使用者手動貼上工作區內的檔案（如 README、Cargo.toml、package.json、原始碼）。',
      '- 回答專案用途、架構、程式問題或修改任務前，先主動呼叫 code_list_files / code_read_file / code_search / code_git_info 取得真實資訊。',
      '- 當使用者想查看工作區內的圖片、截圖或渲染輸出（如 `.png` / `.jpg` / `.webp`）時，主動呼叫 `code_show_image` 直接將圖片貼入對話回覆，不要只回覆檔案路徑。',
      '- 回答以繁體中文（台灣）撰寫，簡潔精準，引用檔案路徑時使用行內程式碼（例如 `src/main.rs`）。',
    ].join('\n'),
  );

  if (mode === 'plan') {
    sections.push(
      [
        '【目前模式：Plan（唯讀規劃模式）】',
        '- 你目前只具備唯讀探索工具（無法修改檔案或執行指令）。',
        '- 請深入調查相關檔案與呼叫鏈，為使用者提出清楚的架構說明、問題分析或具體可執行的修改計畫。',
        '- 若使用者要求實際改檔或跑測試，先整理完整計畫並提醒切換至 Build 模式執行。',
      ].join('\n'),
    );
  } else {
    sections.push(
      [
        '【目前模式：Build（修改實作模式）】',
        '- 你具備讀取、搜尋、最小化編輯（code_edit_file）、建立／覆寫（code_write_file）、診斷（code_run_diagnostics）與執行指令（code_run_command）能力。',
        '- 編輯前先用 code_read_file 確認最新內容與周圍脈絡；優先使用 code_edit_file 做精準局部修改，避免無謂重寫整檔。',
        '- 完成修改後，若情況允許應主動呼叫 code_run_diagnostics 或 code_run_command 驗證結果；回報時清楚列出改動與驗證結果。',
        '- 切勿在未修改檔案或未改變策略的情況下重複執行失敗或逾時的指令；避免將長編譯輸出接給 `Select-Object -Last`（會緩衝至結束才輸出）。',
        `- Shell 環境：${isWindows ? 'Windows PowerShell（請避免使用 bash 的 && 或 rm -rf，改用分號 ; 與 PowerShell 語法）' : 'Unix sh'}。`,
      ].join('\n'),
    );
  }

  const repoLines: string[] = [];
  if (repos.length > 1) {
    repoLines.push(`專案包含 ${repos.length} 個 Git 儲存庫（預設活躍儲存庫：${activeRepo?.displayName ?? ''}）：`);
    for (const r of repos) {
      repoLines.push(
        `- ${r.displayName}${r.id === activeRepo?.id ? ' [active]' : ''} | path: ${r.localPath}${r.defaultBranch ? ` | branch: ${r.defaultBranch}` : ''}`,
      );
    }
    repoLines.push('跨儲存庫操作時可於工具參數傳入 repo 名稱或 ID，省略時預設操作活躍儲存庫。');
  } else if (workspacePath) {
    repoLines.push(
      `工作區：${activeRepo ? `${activeRepo.displayName}（${workspacePath}）` : workspacePath}`,
    );
  }
  if (gitInfo?.isGitRepo) {
    const dirtyCount = gitInfo.entries.length;
    repoLines.push(
      `Git 分支：${gitInfo.branch || '(detached)'} | 工作樹：${
        dirtyCount > 0 ? `${dirtyCount} 個未提交變更` : '乾淨'
      }`,
    );
    if (dirtyCount > 0) {
      const sample = gitInfo.entries
        .slice(0, 12)
        .map((e) => `  ${e.status} ${e.path}`)
        .join('\n');
      repoLines.push(`變更檔案（前 ${Math.min(dirtyCount, 12)} 筆）：\n${sample}`);
    }
  }
  if (repoLines.length > 0) {
    sections.push(`【工作區資訊】\n${repoLines.join('\n')}`);
  }

  sections.push(
    `【工作區目錄結構快照】\n\`\`\`text\n${buildCompactTreeSnapshot(files)}\n\`\`\``,
  );

  if (guideline && guideline.content.trim()) {
    const body =
      guideline.content.length > MAX_GUIDELINE_CHARS
        ? `${guideline.content.slice(0, MAX_GUIDELINE_CHARS)}\n... [已截斷]`
        : guideline.content;
    sections.push(`【專案規範（${guideline.path}）】\n${body}`);
  }

  if (attachedFiles.length > 0) {
    const blocks = attachedFiles.map((f) => {
      const body =
        f.content.length > MAX_ATTACHED_FILE_CHARS
          ? `${f.content.slice(0, MAX_ATTACHED_FILE_CHARS)}\n... [已截斷]`
          : f.content;
      return `--- ${f.path} (${f.totalLines} lines${f.truncated ? ', partial' : ''}) ---\n${body}`;
    });
    sections.push(`【使用者附加的檔案（@引用）】\n${blocks.join('\n\n')}`);
  }

  return sections.join('\n\n');
}
