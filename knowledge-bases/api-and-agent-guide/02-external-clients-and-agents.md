# 外部用戶端與 AI Agent 整合設定範例

> 以下範例以 HTTPS 閘道 `https://127.0.0.1:12443` 與本機憑證 `gufo-studio.cert.pem` 為例；實際模型名稱、金鑰與憑證路徑可直接從「配置 → API 指南」一鍵複製。

## Claude Code 串接（Anthropic Messages API）

在 PowerShell 設定環境變數，將 Claude Code 指向本地 Gufo Studio HTTPS 代理的 `/v1/messages`：

```powershell
$env:NODE_EXTRA_CA_CERTS = "C:\path\to\gufo-studio.cert.pem"
$env:ANTHROPIC_BASE_URL = "https://127.0.0.1:12443"
$env:ANTHROPIC_API_KEY = "sk-gufo-your-key"
$env:ANTHROPIC_MODEL = "Qwen3.8-Flash-Next"
$env:ANTHROPIC_SMALL_FAST_MODEL = "Qwen3.8-Flash-Next"
claude
```

若使用受信任的企業或自訂 CA 憑證，可省略 `NODE_EXTRA_CA_CERTS`。

## Continue.dev 串接（對話 + 嵌入 + 重排三合一）

編輯 `~/.continue/config.yaml`，利用單一統一閘道同時串接三個角色：

```yaml
name: Gufo Local AI
version: 1.0.0
schema: v1
models:
  - name: Qwen3.8-Flash-Next
    provider: openai
    model: Qwen3.8-Flash-Next
    apiBase: https://127.0.0.1:12443/v1
    apiKey: sk-gufo-your-key
  - name: EmbeddingGemma-2
    provider: openai
    model: EmbeddingGemma-2
    apiBase: https://127.0.0.1:12443/v1
    apiKey: sk-gufo-your-key
    roles:
      - embed
  - name: Qwen3-Reranker-0.6B
    provider: openai
    model: Qwen3-Reranker-0.6B
    apiBase: https://127.0.0.1:12443/v1
    apiKey: sk-gufo-your-key
    roles:
      - rerank
```

## Open WebUI 串接

Open WebUI 只要指向同一個統一端點，對話、生圖、嵌入與語音請求都會自動分流：

```text
OPENAI_API_BASE_URL="https://127.0.0.1:12443/v1"
OPENAI_API_KEY="sk-gufo-your-key"
```

若使用 Automatic1111 介面整合生圖，端點為 `https://127.0.0.1:12443/sdapi/v1/*`（例如 `/sdapi/v1/loras`、`/sdapi/v1/txt2img`、`/sdapi/v1/img2img`）。

## OpenAI TypeScript / Python SDK 與 `curl` 範例

### TypeScript SDK（Responses API）

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://127.0.0.1:12443/v1",
  apiKey: "sk-gufo-your-key",
});

const resp = await client.responses.create({
  model: "Qwen3.8-Flash-Next",
  input: "請用繁體中文簡述本地推論的優點。",
});
console.log(resp.output_text);
```

### Python `requests`（生圖與自簽憑證驗證）

```python
import base64, requests

resp = requests.post(
    "https://127.0.0.1:12443/v1/images/generations",
    headers={"Authorization": "Bearer sk-gufo-your-key"},
    json={"model": "Qwen-Image-2.1-Turbo", "prompt": "A wooden owl on a desk", "size": "1024x1024"},
    verify="gufo-studio.cert.pem",
).json()
with open("owl.png", "wb") as f:
    f.write(base64.b64decode(resp["data"][0]["b64_json"]))
```

### `curl` 快速測試各引擎

```bash
# Responses API（測試時若尚未信任自簽憑證可加 -k，正式環境建議使用 --cacert）
curl --fail-with-body --cacert gufo-studio.cert.pem https://127.0.0.1:12443/v1/responses \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-gufo-your-key" \
  -d '{"model":"Qwen3.8-Flash-Next","input":"Hello!"}'

# 直連本機重排引擎（免金鑰）
curl --fail-with-body http://127.0.0.1:12226/v1/rerank \
  -H "Content-Type: application/json" \
  -d '{"model":"Qwen3-Reranker-0.6B","query":"local LLM","documents":["Gufo runs locally","Today is sunny"],"top_n":2}'
```
