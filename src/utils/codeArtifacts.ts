const PREVIEWABLE_LANGS = new Set(['html', 'htm', 'svg']);

const LANG_TO_EXT: Record<string, string> = {
  html: 'index.html',
  htm: 'index.html',
  svg: 'graphic.svg',
  ts: 'snippet.ts',
  typescript: 'snippet.ts',
  tsx: 'component.tsx',
  js: 'snippet.js',
  javascript: 'snippet.js',
  jsx: 'component.jsx',
  mjs: 'snippet.mjs',
  cjs: 'snippet.cjs',
  css: 'styles.css',
  scss: 'styles.scss',
  json: 'data.json',
  yaml: 'config.yaml',
  yml: 'config.yml',
  toml: 'config.toml',
  xml: 'data.xml',
  md: 'notes.md',
  markdown: 'notes.md',
  py: 'script.py',
  python: 'script.py',
  rs: 'main.rs',
  rust: 'main.rs',
  go: 'main.go',
  java: 'Main.java',
  kt: 'Main.kt',
  c: 'main.c',
  cpp: 'main.cpp',
  cc: 'main.cpp',
  h: 'header.h',
  hpp: 'header.hpp',
  cs: 'Program.cs',
  sql: 'query.sql',
  sh: 'script.sh',
  bash: 'script.sh',
  ps1: 'script.ps1',
  powershell: 'script.ps1',
  dockerfile: 'Dockerfile',
};

const EXT_TO_HLJS: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  rs: 'rust',
  py: 'python',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
  sql: 'sql',
  sh: 'bash',
  bash: 'bash',
  ps1: 'powershell',
  css: 'css',
  scss: 'scss',
  html: 'xml',
  htm: 'xml',
  svg: 'xml',
  xml: 'xml',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  md: 'markdown',
  markdown: 'markdown',
  diff: 'diff',
};

export function isPreviewableLanguage(language: string): boolean {
  return PREVIEWABLE_LANGS.has((language || '').trim().toLowerCase());
}

/**
 * 建構用於 `<iframe sandbox="allow-scripts" srcDoc={...}>` 的隔離文件。
 * 不可在 iframe 加上 `allow-same-origin`，避免預覽內容存取主程式狀態。
 */
export function buildSandboxSrcDoc(language: string, code: string): string {
  const norm = (language || '').trim().toLowerCase();
  if (norm === 'svg') {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  html, body {
    margin: 0;
    padding: 16px;
    min-height: 100%;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #ffffff;
  }
  svg {
    max-width: 100%;
    height: auto;
  }
</style>
</head>
<body>
${code}
</body>
</html>`;
  }
  return code;
}

export function suggestCodeFilename(language: string): string {
  const norm = (language || '').trim().toLowerCase();
  return LANG_TO_EXT[norm] ?? 'snippet.txt';
}

export function detectLanguageFromPath(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? path;
  const lower = base.toLowerCase();
  if (lower === 'dockerfile') return 'dockerfile';
  if (lower === 'makefile') return 'makefile';
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return '';
  const ext = lower.slice(dot + 1);
  return EXT_TO_HLJS[ext] ?? '';
}

export function isPreviewablePath(path: string): boolean {
  const dot = path.lastIndexOf('.');
  if (dot < 0) return false;
  return isPreviewableLanguage(path.slice(dot + 1));
}
