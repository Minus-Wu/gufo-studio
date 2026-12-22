import React, { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Activity,
  ArrowUpDown,
  Binary,
  CheckCircle2,
  Code,
  Loader2,
  Mic,
  Music,
  Sparkles,
  Terminal,
  XCircle,
  Zap,
} from 'lucide-react';
import { EndpointTestResult, GufoServerConfig, ServerStatus } from '../types';
import { CopyButton } from './CopyButton';
import { isImageModelFamily } from '../utils/imageModels';
import {
  buildClaudeCodeSnippet,
  buildContinueConfigSnippet,
  buildOpenAiResponsesCurlSnippet,
  buildOpenAiTsSdkSnippet,
  buildOpenWebUiSnippet,
} from '../utils/agentSnippets';

interface ApiGuideViewProps {
  form: GufoServerConfig;
  status: ServerStatus;
}

const hintStyle: React.CSSProperties = { fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 };

export const ApiGuideView: React.FC<ApiGuideViewProps> = ({ form, status }) => {
  const [agentTab, setAgentTab] = useState<
    'claude_code' | 'continue' | 'open_webui' | 'openai_ts' | 'responses_curl'
  >('claude_code');
  const [testingTarget, setTestingTarget] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, EndpointTestResult>>({});

  const cleanHost = (form.host || '').trim().replace(/^\[|\]$/g, '');
  const isWildcard = cleanHost === '' || cleanHost === '0.0.0.0' || cleanHost === '::';
  const clientHost =
    cleanHost === '' || cleanHost === '0.0.0.0'
      ? '127.0.0.1'
      : cleanHost === '::'
      ? '[::1]'
      : cleanHost.includes(':')
      ? `[${cleanHost}]`
      : cleanHost;
  const firstCustomSan = (form.https_sans || '')
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .find((s) => s && s !== '0.0.0.0' && s !== '::');
  const effectiveLan = firstCustomSan || status.lan_ip;
  const localHttpUrl = `http://${clientHost}:${form.port}/v1`;
  const localHttpsUrl = form.https_enabled ? `https://${clientHost}:${form.https_port}/v1` : null;
  const lanHttpUrl = isWildcard && effectiveLan ? `http://${effectiveLan}:${form.port}/v1` : null;
  const lanHttpsUrl =
    isWildcard && form.https_enabled && effectiveLan
      ? `https://${effectiveLan}:${form.https_port}/v1`
      : null;

  const codeSample1 = `import requests

url = "${localHttpUrl}/chat/completions"
${localHttpsUrl ? `# 或使用 HTTPS 端點: "${localHttpsUrl}/chat/completions"\n` : ''}headers = {"Content-Type": "application/json"}
${form.api_key ? `headers["Authorization"] = "Bearer ${form.api_key}"\n` : ''}payload = {
    "model": "${form.served_model_name}",
    "messages": [{"role": "user", "content": "請分析這份數據"}],
    "temperature": 0.0
}

data = requests.post(url, json=payload, headers=headers).json()

# 直接讀取底層 Gufo 原生計算的吞吐度量：
prefill_tps = data["timings"]["prompt_per_second"]       # Prefill 處理速度 (tok/s)
decode_tps  = data["timings"]["predicted_per_second"]    # 生成解碼速度 (tok/s)
prompt_ms   = data["timings"]["prompt_ms"]               # Prefill 耗時 (ms)
decode_ms   = data["timings"]["predicted_ms"]            # 生成耗時 (ms)

print(f"🚀 Prefill: {prefill_tps:.1f} tok/s | ⚡ Decode: {decode_tps:.1f} tok/s")`;

  const codeSample2 = `payload = {
    "model": "${form.served_model_name}",
    "messages": [{"role": "user", "content": "寫一篇短文"}],
    "stream": True,
    "stream_options": {"include_usage": True} # 開啟使用量與計時 Chunk
}

with requests.post(url, json=payload, headers=headers, stream=True) as resp:
    for line in resp.iter_lines():
        if line.startswith(b"data: ") and not line.endswith(b"[DONE]"):
            chunk = json.loads(line[6:])
            # 串流結束時的終端 Chunk 必定自帶 timings 物件：
            if "timings" in chunk:
                timings = chunk["timings"]
                print(f"\\nPrefill: {timings['prompt_per_second']:.1f} tok/s")
                print(f"Decode:  {timings['predicted_per_second']:.1f} tok/s")`;

  const isImageConfigured = isImageModelFamily(form.model_family);
  const sidecarImageUrl = `http://${clientHost}:${form.image_server?.port || 12225}/v1`;
  const effectiveImageHttpUrl = isImageConfigured ? localHttpUrl : sidecarImageUrl;
  const imageModelId = isImageConfigured
    ? form.served_model_name
    : form.image_server?.served_model_name || 'Qwen-Image-2.1-Turbo';
  const isTurboConfigured = isImageConfigured
    ? form.model_family === 'qwen-image-2.1-turbo'
    : form.image_server?.model_family === 'qwen-image-2.1-turbo';
  const configuredImageSteps =
    !isImageConfigured && (form.image_server?.steps_default ?? 0) >= 2
      ? Math.min(100, Math.max(2, form.image_server!.steps_default!))
      : 40;

  const imageGenSample = `import base64, requests

url = "${localHttpsUrl ? `${localHttpsUrl}/images/generations` : `${effectiveImageHttpUrl}/images/generations`}"
${localHttpsUrl ? `# 或直連生圖引擎 HTTP: "${effectiveImageHttpUrl}/images/generations"\n` : ''}headers = {"Content-Type": "application/json"}
${form.api_key ? `headers["Authorization"] = "Bearer ${form.api_key}"\n` : ''}payload = {
    "model": "${imageModelId}",
    "prompt": "A red ceramic teapot on a wooden table, warm morning light",
    "size": "1024x1024",
    ${isTurboConfigured ? '"steps": 8,  # Turbo 固定 8 步（可省略，不可傳其他步數）' : `"steps": ${configuredImageSteps},`}
    "seed": 42
}

resp = requests.post(url, json=payload, headers=headers${localHttpsUrl && !form.https_cert_path.trim() ? `, verify="${status.https_cert_path || 'gufo-studio.cert.pem'}"` : ''}).json()
with open("output.png", "wb") as f:
    f.write(base64.b64decode(resp["data"][0]["b64_json"]))`;

  const imageEditSample = `curl --fail-with-body ${effectiveImageHttpUrl}/images/edits \\${form.api_key && !localHttpsUrl ? `\n  -H "Authorization: Bearer ${form.api_key}" \\` : ''}
  -F model=${imageModelId} \\
  -F "image[]=@object.png" \\
  -F "image[]=@room.png" \\
  -F "prompt=Place the object from the first image in the room from the second image" \\
  -F size=1024x1024 \\
  -F seed=42 > response.json`;

  const a1111Origin = (localHttpsUrl || effectiveImageHttpUrl).replace(/\/v1$/, '');
  const a1111Sample = `# Automatic1111 相容 API（可供 Open WebUI / SillyTavern 直接對接）：
# 查詢已註冊 LoRA：GET ${a1111Origin}/sdapi/v1/loras
# 文生圖：POST ${a1111Origin}/sdapi/v1/txt2img
# 圖生圖：POST ${a1111Origin}/sdapi/v1/img2img`;

  const sidecarRerankUrl = `http://${clientHost}:${form.rerank_server?.port || 12226}/v1`;
  const rerankModelId = form.rerank_server?.served_model_name || 'Qwen3-Reranker-0.6B';

  const rerankPythonSample = `import requests

url = "${localHttpsUrl ? `${localHttpsUrl}/rerank` : `${sidecarRerankUrl}/rerank`}"
${localHttpsUrl ? `# 或直連重排引擎 HTTP: "${sidecarRerankUrl}/rerank"\n` : ''}headers = {"Content-Type": "application/json"}
${form.api_key && localHttpsUrl ? `headers["Authorization"] = "Bearer ${form.api_key}"\n` : ''}payload = {
    "model": "${rerankModelId}",
    "query": "AMD Strix Halo 的記憶體特性是什麼？",
    "documents": [
        "AMD Strix Halo 支援最高 96GB UMA 統一記憶體，適合本地大語言模型推論。",
        "今天台北天氣晴時多雲。"
    ],
    "top_n": 2,
    "return_documents": True
}

resp = requests.post(url, json=payload, headers=headers${localHttpsUrl && !form.https_cert_path.trim() ? `, verify="${status.https_cert_path || 'gufo-studio.cert.pem'}"` : ''}).json()
for item in resp["results"]:
    print(f"[{item['index']}] score={item['relevance_score']:.4f} | {item['document']['text']}")`;

  const rerankCurlSample = `curl --fail-with-body ${sidecarRerankUrl}/rerank \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${rerankModelId}","query":"local LLM inference","documents":["Gufo runs on AMD Strix Halo","Weather forecast today"],"top_n":2}'`;

  const sidecarEmbeddingUrl = `http://${clientHost}:${form.embedding_server?.port || 12224}/v1`;
  const embeddingModelId = form.embedding_server?.served_model_name || 'EmbeddingGemma-2';

  const embeddingPythonSample = `import requests

url = "${localHttpsUrl ? `${localHttpsUrl}/embeddings` : `${sidecarEmbeddingUrl}/embeddings`}"
${localHttpsUrl ? `# 或直連嵌入引擎 HTTP: "${sidecarEmbeddingUrl}/embeddings"\n` : ''}headers = {"Content-Type": "application/json"}
${form.api_key && localHttpsUrl ? `headers["Authorization"] = "Bearer ${form.api_key}"\n` : ''}payload = {
    "model": "${embeddingModelId}",
    "input": ["AMD Strix Halo UMA 統一記憶體架構", "本地向量知識庫混合檢索"]
}

resp = requests.post(url, json=payload, headers=headers${localHttpsUrl && !form.https_cert_path.trim() ? `, verify="${status.https_cert_path || 'gufo-studio.cert.pem'}"` : ''}).json()
print("embeddings count:", len(resp["data"]), "dim:", len(resp["data"][0]["embedding"]))`;

  const embeddingCurlSample = `curl --fail-with-body ${sidecarEmbeddingUrl}/embeddings \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${embeddingModelId}","input":["Gufo runs on AMD Strix Halo"]}'`;

  const sidecarAsrUrl = `http://${clientHost}:${form.asr_server?.port || 12227}/v1`;
  const asrModelId = form.asr_server?.served_model_name || 'Qwen3-ASR-1.7B';
  const sidecarTtsUrl = `http://${clientHost}:${form.tts_server?.port || 12228}/v1`;
  const ttsModelId = form.tts_server?.served_model_name || 'Qwen3-TTS-1.7B';

  const audioAsrCurlSample = `curl --fail-with-body ${localHttpsUrl ? `${localHttpsUrl}/audio/transcriptions` : `${sidecarAsrUrl}/audio/transcriptions`} \\
${form.api_key && localHttpsUrl ? `  -H "Authorization: Bearer ${form.api_key}" \\\n` : ''}  -F file=@speech.wav \\
  -F model=${asrModelId} \\
  -F response_format=json`;

  const audioTtsCurlSample = `curl --fail-with-body ${localHttpsUrl ? `${localHttpsUrl}/audio/speech` : `${sidecarTtsUrl}/audio/speech`} \\
  -H "Content-Type: application/json" \\
${form.api_key && localHttpsUrl ? `  -H "Authorization: Bearer ${form.api_key}" \\\n` : ''}  -d '{"model":"${ttsModelId}","input":"你好，這是 Gufo 本機語音合成測試。","response_format":"wav"}' \\
  --output speech.wav`;

  const sidecarMusicUrl = `http://${clientHost}:${form.music_server?.port || 12229}/v1`;
  const musicModelId = form.music_server?.served_model_name || 'yue2-3b';
  const musicBaseUrl = localHttpsUrl || sidecarMusicUrl;
  const musicAuthHeader = form.api_key && localHttpsUrl ? `  -H "Authorization: Bearer ${form.api_key}" \\\n` : '';
  const musicCreateCurlSample = `curl --fail-with-body -X POST ${musicBaseUrl}/audio/music \\
  -H "Content-Type: application/json" \\
${musicAuthHeader}  -d '{"model":"${musicModelId}","prompt":"English, warm piano pop, expressive female voice, 88 BPM","lyrics":"[Verse]\\nNeon fades along the lane\\n\\n[Chorus]\\nLet the day come into view"}'`;
  const musicPollCurlSample = `curl --fail-with-body ${musicBaseUrl}/audio/music/<JOB_ID>${form.api_key && localHttpsUrl ? ` \\\n  -H "Authorization: Bearer ${form.api_key}"` : ''}`;
  const musicContentCurlSample = `curl --fail-with-body ${musicBaseUrl}/audio/music/<JOB_ID>/content${form.api_key && localHttpsUrl ? ` \\\n  -H "Authorization: Bearer ${form.api_key}"` : ''} \\\n  --output song.wav`;

  const gatewayBaseUrl = localHttpsUrl || localHttpUrl;
  const gatewayRootUrl = gatewayBaseUrl.replace(/\/v1\/?$/, '');
  const snippetOpts = {
    baseUrlV1: gatewayBaseUrl,
    baseRootUrl: gatewayRootUrl,
    modelName: form.served_model_name,
    embeddingModelName: embeddingModelId,
    rerankModelName: rerankModelId,
    apiKey: form.api_key || undefined,
    certPath: status.https_cert_path,
    useCustomCert: Boolean(form.https_cert_path.trim()),
  };
  const agentSnippet =
    agentTab === 'claude_code'
      ? buildClaudeCodeSnippet(snippetOpts)
      : agentTab === 'continue'
      ? buildContinueConfigSnippet(snippetOpts)
      : agentTab === 'open_webui'
      ? buildOpenWebUiSnippet(snippetOpts)
      : agentTab === 'openai_ts'
      ? buildOpenAiTsSdkSnippet(snippetOpts)
      : buildOpenAiResponsesCurlSnippet(snippetOpts);

  const runEndpointTest = async (
    key: string,
    url: string,
    useXApiKey = false,
  ) => {
    setTestingTarget(key);
    try {
      const res = await invoke<EndpointTestResult>('test_api_endpoint', {
        url,
        apiKey: form.api_key || null,
        useXApiKey,
      });
      setTestResults((prev) => ({ ...prev, [key]: res }));
    } catch (err: unknown) {
      setTestResults((prev) => ({
        ...prev,
        [key]: {
          ok: false,
          status: null,
          latency_ms: 0,
          models_count: null,
          message: err instanceof Error ? err.message : String(err),
        },
      }));
    } finally {
      setTestingTarget(null);
    }
  };

  return (
    <>
      <div className="config-card">
        <div className="card-title">
          <Code size={18} color="var(--text-sky)" />
          <span>OpenAI 相容端點資訊 (API Endpoints)</span>
        </div>
        <div className="card-subtitle">
          Gufo 提供 100% 相容 OpenAI Chat Completions 標準規格的推論 API，目前綁定於 <code>{cleanHost || '0.0.0.0'}</code>。
        </div>

        <div className="selectable" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 12, marginTop: 8 }}>
          <div style={{ background: 'var(--bg-primary)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>本機 HTTP Base URL</div>
            <div className="copy-row">
              <div className="copy-value" style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--text-cyan)' }}>
                {localHttpUrl}
              </div>
              <CopyButton text={localHttpUrl} title="複製本機 HTTP Base URL" />
            </div>
            {lanHttpUrl && (
              <div className="copy-row">
                <div className="copy-value" style={{ fontSize: 11.5, color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>
                  LAN: {lanHttpUrl}
                </div>
                <CopyButton text={lanHttpUrl} title="複製 LAN HTTP Base URL" />
              </div>
            )}
          </div>

          {localHttpsUrl && (
            <div style={{ background: 'var(--bg-primary)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border-color)' }}>
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>統一 HTTPS Base URL (自動分流 LLM + 生圖 + 重排 + 嵌入)</div>
              <div className="copy-row">
                <div className="copy-value" style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--text-sky)' }}>
                  {localHttpsUrl}
                </div>
                <CopyButton text={localHttpsUrl} title="複製本機 HTTPS Base URL" />
              </div>
              {lanHttpsUrl && (
                <div className="copy-row">
                  <div className="copy-value" style={{ fontSize: 11.5, color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>
                    LAN: {lanHttpsUrl}
                  </div>
                  <CopyButton text={lanHttpsUrl} title="複製 LAN HTTPS Base URL" />
                </div>
              )}
            </div>
          )}

          <div style={{ background: 'var(--bg-primary)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>生圖引擎 HTTP Base URL</div>
            <div className="copy-row">
              <div className="copy-value" style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--text-amber)' }}>
                {sidecarImageUrl}
              </div>
              <CopyButton text={sidecarImageUrl} title="複製生圖引擎 HTTP Base URL" />
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>重排引擎 HTTP Base URL</div>
            <div className="copy-row">
              <div className="copy-value" style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--text-green)' }}>
                {sidecarRerankUrl}
              </div>
              <CopyButton text={sidecarRerankUrl} title="複製重排引擎 HTTP Base URL" />
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>嵌入引擎 HTTP Base URL</div>
            <div className="copy-row">
              <div className="copy-value" style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--text-purple)' }}>
                {sidecarEmbeddingUrl}
              </div>
              <CopyButton text={sidecarEmbeddingUrl} title="複製嵌入引擎 HTTP Base URL" />
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>語音辨識 / 合成 HTTP Base URL (ASR / TTS)</div>
            <div className="copy-row">
              <div className="copy-value" style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--text-amber)' }}>
                {sidecarAsrUrl} / {sidecarTtsUrl}
              </div>
              <CopyButton text={sidecarAsrUrl} title="複製 ASR HTTP Base URL" />
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>音樂生成 HTTP Base URL (YuE2 3B)</div>
            <div className="copy-row">
              <div className="copy-value" style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--text-purple)' }}>
                {sidecarMusicUrl}
              </div>
              <CopyButton text={sidecarMusicUrl} title="複製音樂生成 HTTP Base URL" />
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>模型名稱 (Model Identifier)</div>
            <div className="copy-row">
              <div className="copy-value" style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--text-green)' }}>
                {form.served_model_name}
              </div>
              <CopyButton text={form.served_model_name} title="複製模型名稱" />
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>API Key 驗證</div>
            <div className="copy-row">
              <div className="copy-value" style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: form.api_key ? 'var(--accent-amber)' : 'var(--text-muted)' }}>
                {form.api_key ? 'Bearer ' + form.api_key.substring(0, 10) + '...' : '未啟用 (免金鑰開放連線)'}
              </div>
              {form.api_key && (
                <div style={{ display: 'flex', gap: 4 }}>
                  <CopyButton text={form.api_key} label="Key" title="複製完整 API Key" />
                  <CopyButton text={'Bearer ' + form.api_key} label="Bearer" title="複製完整 Authorization 標頭值 (Bearer ...)" />
                </div>
              )}
            </div>
          </div>
        </div>
        {form.https_enabled && !form.https_cert_path.trim() && (
          <div className="selectable" style={{ ...hintStyle, marginTop: 10 }}>
            使用自動產生的自簽憑證時，於 <code>curl</code> 可加上 <code>--cacert gufo-studio.cert.pem</code>（或測試用 <code>-k</code>），Python <code>requests</code> 可傳入 <code>verify=&quot;{status.https_cert_path || 'gufo-studio.cert.pem'}&quot;</code>。
          </div>
        )}
      </div>

      <div className="config-card">
        <div className="card-title">
          <Zap size={18} color="var(--text-amber)" />
          <span>如何在程式與 API 回應中讀取 token/s 與 Prefill 速度 (方案 A)</span>
        </div>
        <div className="card-subtitle">
          底層 Gufo 引擎在每次推論完成時，已於 JSON 回應中原生附帶了完整的時間與吞吐量指標。
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 8 }}>
          <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
              1. 非串流呼叫 (Non-streaming JSON)
            </div>
            <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 8 }}>
              直接從回傳 JSON 的 <code>response[&quot;timings&quot;]</code> 與 <code>response[&quot;usage&quot;]</code> 取得精準的吞吐量數據：
            </p>
            <div className="code-block-wrap">
              <CopyButton text={codeSample1} label="複製" title="複製程式碼" />
              <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-sky)', overflowX: 'auto' }}>{codeSample1}</pre>
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
              2. 串流呼叫 (Streaming SSE)
            </div>
            <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 8 }}>
              在請求體加入 <code>{'stream_options: {"include_usage": true}'}</code>，或直接讀取最後一個 choice chunk 的 <code>timings</code>：
            </p>
            <div className="code-block-wrap">
              <CopyButton text={codeSample2} label="複製" title="複製程式碼" />
              <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-green)', overflowX: 'auto' }}>{codeSample2}</pre>
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
              3. HTTP 回應標頭首字延遲 (Server-Timing Header)
            </div>
            <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
              Gufo 每次回應時均附帶標準 <code>Server-Timing</code> 標頭：
              <code className="selectable" style={{ display: 'block', background: 'var(--bg-secondary)', padding: '6px 10px', borderRadius: 4, marginTop: 6, color: 'var(--text-amber)' }}>
                Server-Timing: ttft;dur=10.500, inter_token;dur=31.250, max_inter_token;dur=45.100
              </code>
              可以直接讀取 <code>ttft</code>（Time To First Token 首字延遲，單位為毫秒）。
            </p>
          </div>
        </div>
      </div>

      <div className="config-card">
        <div className="card-title">
          <Sparkles size={18} color="var(--text-green)" />
          <span>Qwen-Image-2.1 / Turbo 生圖與編輯 API 指南</span>
        </div>
        <div className="card-subtitle">
          可啟用「生圖引擎」在獨立 Port (<code>{form.image_server?.port || 12225}</code>) 同時運行 <code>{imageModelId}</code>；若使用統一 HTTPS 代理（Port <code>{form.https_port}</code>），代理會自動將 <code>/v1/images/*</code> 與 <code>/sdapi/*</code> 分流至生圖引擎，並於 <code>/v1/models</code> 合併回傳所有運行中模型。
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 8 }}>
          <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
              1. 文生圖 (POST /v1/images/generations)
            </div>
            <div className="code-block-wrap">
              <CopyButton text={imageGenSample} label="複製" title="複製文生圖範例" />
              <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-sky)', overflowX: 'auto' }}>{imageGenSample}</pre>
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
              2. 多參考圖編輯 (POST /v1/images/edits，Multipart 上傳最多 10 張圖)
            </div>
            <div className="code-block-wrap">
              <CopyButton text={imageEditSample} label="複製" title="複製編輯圖片 curl 範例" />
              <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-green)', overflowX: 'auto' }}>{imageEditSample}</pre>
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
              3. Automatic1111 相容端點 (/sdapi/v1/*)
            </div>
            <div className="code-block-wrap">
              <CopyButton text={a1111Sample} label="複製" title="複製 A1111 端點說明" />
              <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-amber)', overflowX: 'auto' }}>{a1111Sample}</pre>
            </div>
          </div>
        </div>
      </div>

      <div className="config-card">
        <div className="card-title">
          <ArrowUpDown size={18} color="var(--text-green)" />
          <span>Qwen3-Reranker-0.6B 語意重排 API 指南</span>
        </div>
        <div className="card-subtitle">
          可啟用「重排引擎」在獨立 Port (<code>{form.rerank_server?.port || 12226}</code>) 運行 <code>{rerankModelId}</code>，相容 Cohere / Jina Rerank 規格（<code>POST /v1/rerank</code>、<code>/v1/reranking</code>、<code>/rerank</code>、<code>/v2/rerank</code>）。透過統一 HTTPS 代理（Port <code>{form.https_port}</code>）呼叫時會自動分流至重排引擎並整合進 <code>/v1/models</code>。
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 8 }}>
          <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
              1. Python 語意重排範例 (POST /v1/rerank)
            </div>
            <div className="code-block-wrap">
              <CopyButton text={rerankPythonSample} label="複製" title="複製 Python Rerank 範例" />
              <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-sky)', overflowX: 'auto' }}>{rerankPythonSample}</pre>
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
              2. cURL 快速測試範例
            </div>
            <div className="code-block-wrap">
              <CopyButton text={rerankCurlSample} label="複製" title="複製 cURL 測試指令" />
              <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-green)', overflowX: 'auto' }}>{rerankCurlSample}</pre>
            </div>
          </div>
        </div>
      </div>

      <div className="config-card">
        <div className="card-title">
          <Binary size={18} color="var(--text-purple)" />
          <span>EmbeddingGemma 2 向量嵌入 API 指南</span>
        </div>
        <div className="card-subtitle">
          可啟用「嵌入引擎」在獨立 Port (<code>{form.embedding_server?.port || 12224}</code>) 運行 <code>{embeddingModelId}</code>，相容 OpenAI Embeddings 規格（<code>POST /v1/embeddings</code>）。透過統一 HTTPS 代理（Port <code>{form.https_port}</code>）呼叫時會自動分流至嵌入引擎並整合進 <code>/v1/models</code>。
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 8 }}>
          <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
              1. Python 向量嵌入範例 (POST /v1/embeddings)
            </div>
            <div className="code-block-wrap">
              <CopyButton text={embeddingPythonSample} label="複製" title="複製 Python Embedding 範例" />
              <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-sky)', overflowX: 'auto' }}>{embeddingPythonSample}</pre>
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
              2. cURL 快速測試範例
            </div>
            <div className="code-block-wrap">
              <CopyButton text={embeddingCurlSample} label="複製" title="複製 cURL 測試指令" />
              <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-green)', overflowX: 'auto' }}>{embeddingCurlSample}</pre>
            </div>
          </div>
        </div>
      </div>

      <div className="config-card">
        <div className="card-title">
          <Activity size={18} color="var(--text-green)" />
          <span>端點連通與驗證測試 (Connectivity Test)</span>
        </div>
        <div className="card-subtitle">
          一鍵檢測本機 HTTP、統一 HTTPS 代理，以及外部 Agent 所需的 <code>Bearer</code> / <code>x-api-key</code> 認證是否通暢。
        </div>

        <div className="api-test-list">
          {[
            {
              key: 'http_models',
              label: '對話引擎 HTTP GET /v1/models',
              url: `${localHttpUrl}/models`,
              useXApiKey: false,
            },
            ...(localHttpsUrl
              ? [
                  {
                    key: 'https_bearer',
                    label: '統一 HTTPS 代理 (Authorization: Bearer)',
                    url: `${localHttpsUrl}/models`,
                    useXApiKey: false,
                  },
                  {
                    key: 'https_xapikey',
                    label: '統一 HTTPS 代理 (x-api-key / Anthropic 相容)',
                    url: `${localHttpsUrl}/models`,
                    useXApiKey: true,
                  },
                ]
              : []),
          ].map((item) => {
            const result = testResults[item.key];
            const isTesting = testingTarget === item.key;
            return (
              <div key={item.key} className="api-test-row">
                <div className="api-test-info">
                  <strong>{item.label}</strong>
                  <code>{item.url}</code>
                  {result && (
                    <span className={`api-test-result ${result.ok ? 'ok' : 'err'}`}>
                      {result.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                      <span>{result.message}</span>
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ fontSize: 12, padding: '5px 12px', flexShrink: 0 }}
                  disabled={Boolean(testingTarget)}
                  onClick={() => void runEndpointTest(item.key, item.url, item.useXApiKey)}
                >
                  {isTesting ? <Loader2 size={13} className="spin-icon" /> : <Activity size={13} />}
                  <span>{isTesting ? '測試中...' : '測試連線'}</span>
                </button>
              </div>
            );
          })}
        </div>
      </div>

      <div className="config-card">
        <div className="card-title">
          <Terminal size={18} color="var(--text-sky)" />
          <span>外部 Agent 與 IDE 一鍵設定產生器 (Claude Code / Continue / Open WebUI / Responses)</span>
        </div>
        <div className="card-subtitle">
          統一 HTTPS 代理已支援 <code>x-api-key</code>、Anthropic <code>POST /v1/messages</code> 與 OpenAI <code>POST /v1/responses</code>，所有外部請求會同步於頂欄與即時日誌顯示速度與快取指標。
        </div>

        <div className="api-agent-tabs">
          {[
            { id: 'claude_code', label: 'Claude Code (/v1/messages)' },
            { id: 'continue', label: 'Continue.dev (config.yaml)' },
            { id: 'open_webui', label: 'Open WebUI' },
            { id: 'openai_ts', label: 'OpenAI TS SDK' },
            { id: 'responses_curl', label: 'Responses API (cURL)' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`toggle-btn ${agentTab === tab.id ? 'active' : ''}`}
              onClick={() =>
                setAgentTab(
                  tab.id as
                    | 'claude_code'
                    | 'continue'
                    | 'open_webui'
                    | 'openai_ts'
                    | 'responses_curl',
                )
              }
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="code-block-wrap" style={{ marginTop: 10 }}>
          <CopyButton text={agentSnippet} label="複製設定" title="複製外部工具設定片段" />
          <pre
            className="selectable"
            style={{
              background: 'var(--bg-primary)',
              padding: '12px 14px',
              borderRadius: 8,
              border: '1px solid var(--border-color)',
              fontSize: 12,
              fontFamily: 'var(--font-mono)',
              color: 'var(--text-green)',
              overflowX: 'auto',
            }}
          >
            {agentSnippet}
          </pre>
        </div>
      </div>

      <div className="config-card">
        <div className="card-title">
          <Mic size={18} color="var(--text-amber)" />
          <span>Qwen3-ASR / Qwen3-TTS 語音 API 指南</span>
        </div>
        <div className="card-subtitle">
          語音辨識 (ASR Port <code>{form.asr_server?.port || 12227}</code>) 與語音合成 (TTS Port <code>{form.tts_server?.port || 12228}</code>) 支援統一 HTTPS 代理分流 <code>/v1/audio/transcriptions</code> 與 <code>/v1/audio/speech</code>。
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 8 }}>
          <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
              1. 語音轉文字 (POST /v1/audio/transcriptions)
            </div>
            <div className="code-block-wrap">
              <CopyButton text={audioAsrCurlSample} label="複製" title="複製 ASR cURL 範例" />
              <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-sky)', overflowX: 'auto' }}>{audioAsrCurlSample}</pre>
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
              2. 文字轉語音 (POST /v1/audio/speech)
            </div>
            <div className="code-block-wrap">
              <CopyButton text={audioTtsCurlSample} label="複製" title="複製 TTS cURL 範例" />
              <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-green)', overflowX: 'auto' }}>{audioTtsCurlSample}</pre>
            </div>
          </div>
        </div>
      </div>

      <div className="config-card">
        <div className="card-title">
          <Music size={18} color="var(--text-purple)" />
          <span>YuE2 3B 音樂生成 API 指南 (Experimental Job API)</span>
        </div>
        <div className="card-subtitle">
          音樂生成引擎 (Port <code>{form.music_server?.port || 12229}</code>) 支援統一 HTTPS 代理分流 <code>/v1/audio/music*</code> 與 <code>/v1/audio/sound-effects*</code>。非同步工作佇列上限 4，滿額時回傳 HTTP 429。
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 8 }}>
          <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
              1. 建立音樂生成工作 (POST /v1/audio/music)
            </div>
            <div className="code-block-wrap">
              <CopyButton text={musicCreateCurlSample} label="複製" title="複製建立音樂工作 cURL 範例" />
              <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-purple)', overflowX: 'auto' }}>{musicCreateCurlSample}</pre>
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
              2. 查詢工作進度 (GET /v1/audio/music/&#123;id&#125;)
            </div>
            <div className="code-block-wrap">
              <CopyButton text={musicPollCurlSample} label="複製" title="複製查詢進度 cURL 範例" />
              <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-sky)', overflowX: 'auto' }}>{musicPollCurlSample}</pre>
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
              3. 下載音訊檔 (GET /v1/audio/music/&#123;id&#125;/content，另有 /score 取得 ABC 樂譜)
            </div>
            <div className="code-block-wrap">
              <CopyButton text={musicContentCurlSample} label="複製" title="複製下載音訊 cURL 範例" />
              <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-green)', overflowX: 'auto' }}>{musicContentCurlSample}</pre>
            </div>
          </div>
        </div>
      </div>
    </>
  );
};
