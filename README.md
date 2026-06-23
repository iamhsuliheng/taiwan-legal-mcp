# taiwan-legal-mcp

台灣法律資料庫 MCP Server — Cloudflare Worker

查法規名稱、查法條內容。資料來源：[全國法規資料庫](https://law.moj.gov.tw/)。

基於 [lawchat-oss/mcp-taiwan-legal-db](https://github.com/lawchat-oss/mcp-taiwan-legal-db) 的 Cloudflare Worker 精簡版。

## 工具

| 工具 | 說明 |
|------|------|
| `get_pcode` | 法規名稱 → pcode 代碼（支援縮寫、模糊比對） |
| `search_regulations` | 關鍵字搜法規名稱（11,700+ 部） |
| `query_regulation` | 查法條內容（打 law.moj.gov.tw 即時查詢） |

## 部署

```bash
# 1. 安裝依賴
npm install

# 2. 建立 KV namespace
npx wrangler kv namespace create PCODE_KV
# 把輸出的 id 填入 wrangler.toml

# 3. 上傳 pcode 資料到 KV
# 先從 lawchat-oss/mcp-taiwan-legal-db 取得 pcode_all.json
npx wrangler kv key put --binding PCODE_KV "pcode_all" --path /path/to/pcode_all.json

# 4. 部署
npx wrangler deploy
```

## 連接 claude.ai

Settings → MCP Servers → Add：

```
https://taiwan-legal-mcp.<your-account>.workers.dev/mcp
```

## 授權

程式碼：MIT。法規資料來源：法務部（政府公開資料）。
