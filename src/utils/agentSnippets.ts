export interface AgentSnippetOptions {
  baseUrlV1: string;
  baseRootUrl: string;
  modelName: string;
  embeddingModelName?: string;
  rerankModelName?: string;
  apiKey?: string;
  certPath?: string | null;
  useCustomCert?: boolean;
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  const decimals = idx >= 3 ? 1 : idx === 0 ? 0 : 1;
  return `${val.toFixed(decimals)} ${units[idx]}`;
}

export function buildClaudeCodeSnippet(opts: AgentSnippetOptions): string {
  const apiKey = opts.apiKey?.trim() || 'sk-gufo-local';
  const certLine =
    opts.baseRootUrl.startsWith('https://') && opts.certPath && !opts.useCustomCert
      ? `$env:NODE_EXTRA_CA_CERTS = "${opts.certPath}"\n`
      : '';
  return `# PowerShell 設定 Claude Code 連線至本地 Gufo 閘道 (/v1/messages)
${certLine}$env:ANTHROPIC_BASE_URL = "${opts.baseRootUrl}"
$env:ANTHROPIC_API_KEY = "${apiKey}"
$env:ANTHROPIC_MODEL = "${opts.modelName}"
$env:ANTHROPIC_SMALL_FAST_MODEL = "${opts.modelName}"
claude`;
}

export function buildContinueConfigSnippet(opts: AgentSnippetOptions): string {
  const apiKey = opts.apiKey?.trim() || 'gufo-local';
  const embModel = opts.embeddingModelName?.trim() || 'EmbeddingGemma-2';
  const rrModel = opts.rerankModelName?.trim() || 'Qwen3-Reranker-0.6B';
  return `# ~/.continue/config.yaml
name: Gufo Local AI
version: 1.0.0
schema: v1
models:
  - name: ${opts.modelName}
    provider: openai
    model: ${opts.modelName}
    apiBase: ${opts.baseUrlV1}
    apiKey: ${apiKey}
  - name: ${embModel}
    provider: openai
    model: ${embModel}
    apiBase: ${opts.baseUrlV1}
    apiKey: ${apiKey}
    roles:
      - embed
  - name: ${rrModel}
    provider: openai
    model: ${rrModel}
    apiBase: ${opts.baseUrlV1}
    apiKey: ${apiKey}
    roles:
      - rerank`;
}

export function buildOpenWebUiSnippet(opts: AgentSnippetOptions): string {
  const apiKey = opts.apiKey?.trim() || 'sk-gufo-local';
  return `# Open WebUI Docker / 環境變數設定（單一閘道分流 LLM / Image / Audio / Embeddings）
OPENAI_API_BASE_URL="${opts.baseUrlV1}"
OPENAI_API_KEY="${apiKey}"
# 若在「Admin -> Audio / Images」亦指向同一統一端點，HTTPS 代理將依路徑自動分流至對應引擎：
# - 對話：${opts.baseUrlV1}/chat/completions
# - 嵌入：${opts.baseUrlV1}/embeddings
# - 生圖：${opts.baseUrlV1}/images/generations
# - 語音：${opts.baseUrlV1}/audio/transcriptions & /audio/speech`;
}

export function buildOpenAiTsSdkSnippet(opts: AgentSnippetOptions): string {
  const apiKey = opts.apiKey?.trim() || 'gufo-local';
  return `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "${opts.baseUrlV1}",
  apiKey: "${apiKey}",
});

const resp = await client.responses.create({
  model: "${opts.modelName}",
  input: "請用繁體中文簡述 AMD Strix Halo 統一記憶體架構的優勢。",
});
console.log(resp.output_text);`;
}

export function buildOpenAiResponsesCurlSnippet(opts: AgentSnippetOptions): string {
  const authHeader = opts.apiKey?.trim()
    ? ` \\\n  -H "Authorization: Bearer ${opts.apiKey.trim()}"`
    : '';
  const tlsFlag = opts.baseUrlV1.startsWith('https://') ? ' -k' : '';
  return `curl --fail-with-body${tlsFlag} ${opts.baseUrlV1}/responses \\
  -H "Content-Type: application/json"${authHeader} \\
  -d '{"model":"${opts.modelName}","input":"Hello from Responses API!"}'`;
}
