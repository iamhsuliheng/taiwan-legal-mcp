/**
 * 上傳 pcode_all.json 到 KV
 *
 * 用法：
 *   1. 先從 mcp-taiwan-legal-db repo 取得 pcode_all.json
 *   2. node scripts/upload-pcode.mjs <path-to-pcode_all.json>
 *
 * 或用 wrangler CLI 直接寫：
 *   wrangler kv key put --namespace-id <KV_ID> "pcode_all" --path pcode_all.json
 */

import { readFileSync } from "fs";

const filePath = process.argv[2];
if (!filePath) {
  console.error("Usage: node scripts/upload-pcode.mjs <path-to-pcode_all.json>");
  console.error("");
  console.error("Or use wrangler directly:");
  console.error('  wrangler kv key put --namespace-id <KV_ID> "pcode_all" --path <path-to-pcode_all.json>');
  process.exit(1);
}

// Validate JSON
const raw = readFileSync(filePath, "utf-8");
const data = JSON.parse(raw);
const count = Object.keys(data.pcode_map || {}).length;
const abolished = (data.abolished_set || []).length;
console.log(`✓ Loaded ${count} laws (${abolished} abolished)`);
console.log(`  File size: ${Math.round(raw.length / 1024)} KB`);

console.log("");
console.log("Run this command to upload:");
console.log(`  npx wrangler kv key put --binding PCODE_KV "pcode_all" --path ${filePath}`);
