import { CodeCommandResult, CodeDiagnosticsReport, CodeFileEntry, CodeGitInfo } from '../types';

export interface CodeTreeNode {
  entry: CodeFileEntry;
  children: CodeTreeNode[];
}

export interface CommandPreset {
  id: string;
  label: string;
  command: string;
}

/** 將扁平的 `CodeFileEntry[]` 轉為資料夾優先、字母排序的樹狀結構。 */
export function buildFileTree(entries: CodeFileEntry[]): CodeTreeNode[] {
  const nodeMap = new Map<string, CodeTreeNode>();
  const roots: CodeTreeNode[] = [];

  for (const entry of entries) {
    nodeMap.set(entry.path, { entry, children: [] });
  }

  for (const entry of entries) {
    const node = nodeMap.get(entry.path)!;
    const slash = entry.path.lastIndexOf('/');
    const parentPath = slash > 0 ? entry.path.slice(0, slash) : '';
    const parent = parentPath ? nodeMap.get(parentPath) : undefined;
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const sortNodes = (list: CodeTreeNode[]) => {
    list.sort((a, b) => {
      if (a.entry.isDir !== b.entry.isDir) return a.entry.isDir ? -1 : 1;
      return a.entry.name.toLowerCase().localeCompare(b.entry.name.toLowerCase());
    });
    for (const item of list) {
      if (item.children.length > 0) sortNodes(item.children);
    }
  };

  sortNodes(roots);
  return roots;
}

/** 依據工作區根目錄檔案自動推薦常用驗證指令。 */
export function detectWorkspacePresets(entries: CodeFileEntry[]): CommandPreset[] {
  const rootFiles = new Set(
    entries
      .filter((e) => !e.isDir && !e.path.includes('/'))
      .map((e) => e.name.toLowerCase()),
  );
  const presets: CommandPreset[] = [];

  if (rootFiles.has('package.json')) {
    presets.push({ id: 'npm-test', label: 'npm test', command: 'npm test' });
    presets.push({ id: 'npm-build', label: 'npm run build', command: 'npm run build' });
  }
  if (rootFiles.has('cargo.toml')) {
    presets.push({ id: 'cargo-test', label: 'cargo test', command: 'cargo test' });
    presets.push({
      id: 'cargo-clippy',
      label: 'cargo clippy',
      command: 'cargo clippy --all-targets',
    });
  }
  if (rootFiles.has('pyproject.toml') || rootFiles.has('pytest.ini')) {
    presets.push({ id: 'pytest', label: 'pytest', command: 'pytest' });
  }
  if (rootFiles.has('go.mod')) {
    presets.push({ id: 'go-test', label: 'go test', command: 'go test ./...' });
  }
  presets.push({ id: 'git-status', label: 'git status', command: 'git status -sb' });

  return presets;
}

/** 格式化指令輸出以帶入對話請 AI 協助分析或除錯。 */
export function formatCommandErrorForChat(command: string, result: CodeCommandResult): string {
  const parts = [
    `我在工作區執行了指令 \`${command}\`，結果如下（exit code: ${result.timedOut ? 'TIMEOUT' : result.exitCode ?? 'null'}，耗時 ${result.elapsedMs}ms）：`,
  ];
  if (result.stdout.trim()) {
    parts.push(`stdout:\n\`\`\`text\n${result.stdout.trim().slice(0, 6000)}\n\`\`\``);
  }
  if (result.stderr.trim()) {
    parts.push(`stderr:\n\`\`\`text\n${result.stderr.trim().slice(0, 6000)}\n\`\`\``);
  }
  parts.push('請幫我分析原因並建議修正方式。');
  return parts.join('\n\n');
}

/** 格式化 Git diff 以帶入對話請 AI 進行 Code Review。 */
export function formatGitReviewForChat(gitInfo: CodeGitInfo): string {
  const changed = gitInfo.entries.map((e) => `- [${e.status}] ${e.path}`).join('\n');
  const diffBlock = gitInfo.diff?.trim()
    ? `\`\`\`diff\n${gitInfo.diff.trim()}\n\`\`\``
    : '（目前沒有未暫存的文字 diff）';
  return [
    `請幫我審查目前分支 \`${gitInfo.branch}\` 的變更，重點檢查正確性、邊界條件與潛在風險：`,
    changed ? `變更檔案：\n${changed}` : '',
    diffBlock,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** 格式化結構化診斷報告以帶入對話，請 AI 透過工具自動修正。 */
export function formatDiagnosticsForChat(report: CodeDiagnosticsReport): string {
  const header = `我在工作區執行了診斷檢查 \`${report.checker}\`（\`${report.command}\`），發現 ${report.errorCount} 個錯誤、${report.warningCount} 個警告（exit code: ${report.timedOut ? 'TIMEOUT' : report.exitCode ?? 'null'}，耗時 ${report.elapsedMs}ms）。`;
  if (report.diagnostics.length === 0) {
    const raw = report.rawOutputPreview.trim().slice(0, 6000);
    return [
      header,
      raw ? `原始輸出：\n\`\`\`text\n${raw}\n\`\`\`` : '（未解析出結構化項目）',
      '請協助分析原因並修正問題，修正後再執行 code_run_diagnostics 驗證。',
    ].join('\n\n');
  }

  const lines = report.diagnostics.slice(0, 40).map((d, idx) => {
    const loc = d.column ? `${d.file}:${d.line}:${d.column}` : `${d.file}:${d.line}`;
    const code = d.code ? ` [${d.code}]` : '';
    return `${idx + 1}. (${d.severity.toUpperCase()}) ${loc}${code}: ${d.message}`;
  });
  const suffix =
    report.diagnostics.length > 40
      ? `\n...（另有 ${report.diagnostics.length - 40} 筆診斷已省略）`
      : '';

  return [
    header,
    `結構化診斷清單：\n${lines.join('\n')}${suffix}`,
    '請先用 code_read_file 閱讀對應檔案，再使用 code_edit_file 做最小精準修正，最後執行 code_run_diagnostics 確認錯誤已歸零。',
  ].join('\n\n');
}
