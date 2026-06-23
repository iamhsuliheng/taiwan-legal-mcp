/**
 * 台灣法律資料庫 MCP Server — Cloudflare Worker
 *
 * Tools: get_pcode, search_regulations, query_regulation
 * Data: pcode_all.json in KV (~400KB)
 * Endpoint: /mcp (streamable-http)
 */

import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

interface Env { PCODE_KV: KVNamespace; MCP_OBJECT: DurableObjectNamespace; }
interface PcodeData { pcode_map: Record<string, string>; abolished_set: string[]; }

const LAW_ALIASES: Record<string, string> = {
  "消保法":"消費者保護法","勞基法":"勞動基準法","個資法":"個人資料保護法",
  "國賠法":"國家賠償法","道交條例":"道路交通管理處罰條例","證交法":"證券交易法",
  "公交法":"公平交易法","強執法":"強制執行法","家事法":"家事事件法",
  "少事法":"少年事件處理法","社維法":"社會秩序維護法","行程法":"行政程序法",
  "民訴法":"民事訴訟法","刑訴法":"刑事訴訟法","行訴法":"行政訴訟法",
  "智財法":"智慧財產案件審理法","稅徵法":"稅捐稽徵法","政採法":"政府採購法",
  "遺贈稅法":"遺產及贈與稅法","公寓條例":"公寓大廈管理條例",
  "大廈條例":"公寓大廈管理條例","營業稅法":"加值型及非加值型營業稅法",
  "刑法":"中華民國刑法",
};

const GARBAGE = ["本網站係提供法規之最新動態資訊","若有任何法律上的疑義","著作權聲明","隱私權保護","網站安全政策","瀏覽人次總計"];
const INVALID_TITLES = ["條文內容","法規內容","全國法規資料庫","歷史法規"];
function isGarbage(t: string) { return GARBAGE.some(g => t.includes(g)); }
function extractTitle(html: string) {
  const m = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (!m) return "";
  const raw = m[1].split("-")[0].trim();
  return INVALID_TITLES.includes(raw) ? "" : raw;
}

/** Extract all text content from a div by tracking nesting depth. */
function extractNestedDivText(html: string, startTag: RegExp): string {
  const m = startTag.exec(html);
  if (!m) return "";
  let i = m.index + m[0].length;
  let depth = 1;
  const len = html.length;
  while (i < len && depth > 0) {
    if (html[i] === '<') {
      if (html.substring(i, i + 6) === '</div>') { depth--; i += 6; }
      else if (html.substring(i, i + 4) === '<div') { depth++; i++; }
      else { i++; }
    } else { i++; }
  }
  // i is now right after the matching </div>
  const inner = html.substring(m.index + m[0].length, i - 6);
  return inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function parseArticlesFromHtml(html: string) {
  const articles: {number:string;content:string}[] = [];
  const structure: {title:string;level:number;firstArticle?:string}[] = [];
  const lawName = extractTitle(html);
  const artNumRe = /第\s*(\S+?)\s*條/;

  // chapters
  const chRe = /<div[^>]*class="[^"]*h3[^"]*char-(\d)[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
  const chs: {title:string;level:number;pos:number}[] = [];
  let cm; while ((cm=chRe.exec(html))!==null) {
    const t = cm[2].replace(/<[^>]+>/g,"").replace(/\s+/g,"").trim();
    if (t) chs.push({title:t,level:parseInt(cm[1])||3,pos:cm.index});
  }

  // articles: div.row > div.col-no + div.col-data
  const rowRe = /<div[^>]*class="[^"]*row[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/gi;
  const noRe = /<div[^>]*class="[^"]*col-no[^"]*"[^>]*>([\s\S]*?)<\/div>/i;
  let rm; while ((rm=rowRe.exec(html))!==null) {
    const rowContent = rm[0]; // full match including the row div
    const n = noRe.exec(rowContent);
    if (!n) continue;
    const nt = n[1].replace(/<[^>]+>/g,"").trim();
    const nm = artNumRe.exec(nt);
    if (!nm) continue;

    // Extract col-data content using nesting-aware extraction
    const ct = extractNestedDivText(rowContent, /<div[^>]*class="[^"]*col-data[^"]*"[^>]*>/i);
    if (!ct) continue;

    articles.push({number:nm[1],content:ct});
    for (const c of chs) if (c.pos<rm.index&&!structure.some(s=>s.title===c.title))
      structure.push({title:c.title,level:c.level,firstArticle:nm[1]});
  }

  // fallback: table
  if (!articles.length) {
    const trRe=/<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let tr; while((tr=trRe.exec(html))!==null) {
      const tds:string[]=[]; const tdR=/<td[^>]*>([\s\S]*?)<\/td>/gi;
      let td; while((td=tdR.exec(tr[1]))!==null) tds.push(td[1].replace(/<[^>]+>/g,"").trim());
      if (tds.length>=2) { const nm=artNumRe.exec(tds[0]); if(nm&&tds[1]) articles.push({number:nm[1],content:tds[1]}); }
    }
  }
  return {lawName,articles,structure};
}

function parseSingleArticle(html: string) {
  const lawName = extractTitle(html);

  // Primary: extract from law-article div using nesting-aware approach
  const ct = extractNestedDivText(html, /<div[^>]*class="[^"]*law-article[^"]*"[^>]*>/i);
  if (ct && ct.length > 5 && !isGarbage(ct)) return {lawName,content:ct};

  // Fallback: try other selectors
  const sels = [
    /id="pnlContent"[^>]*>([\s\S]*?)<\/div>/i,
    /class="[^"]*content-law[^"]*"[^>]*>([\s\S]*?)<\/div>/i,
    /<pre[^>]*>([\s\S]*?)<\/pre>/i,
  ];
  for (const re of sels) {
    const m=re.exec(html);
    if (m) { const t=m[1].replace(/<[^>]+>/g,"").trim(); if(t.length>10&&!isGarbage(t)) return {lawName,content:t}; }
  }
  return {lawName,content:""};
}

let cache: PcodeData|null = null;
async function loadPcode(kv: KVNamespace) {
  if (cache) return cache;
  const r = await kv.get("pcode_all","json") as PcodeData|null;
  if (!r) throw new Error("pcode_all not in KV");
  cache = r; return r;
}

function resolve(name: string, map: Record<string,string>): string|null {
  if (map[name]) return map[name];
  if (LAW_ALIASES[name]&&map[LAW_ALIASES[name]]) return map[LAW_ALIASES[name]];
  const cs:[string,string][] = [];
  for (const [k,v] of Object.entries(map)) if (name.includes(k)||k.includes(name)) cs.push([k,v]);
  if (!cs.length) return null;
  const kc=cs.filter(([k])=>k.includes(name)); if(kc.length){kc.sort((a,b)=>a[0].length-b[0].length);return kc[0][1];}
  const nc=cs.filter(([k])=>name.includes(k)); if(nc.length){nc.sort((a,b)=>b[0].length-a[0].length);return nc[0][1];}
  return cs[0][1];
}

function rev(map: Record<string,string>) { const r:Record<string,string>={}; for(const[k,v]of Object.entries(map))r[v]=k; return r; }

export class TaiwanLegalMCP extends McpAgent<Env,{},{}> {
  server = new McpServer({name:"台灣法律資料庫",version:"1.1.0"});

  async init() {
    this.server.tool("get_pcode",
      "將法規名稱轉換為全國法規資料庫的 pcode 代碼。涵蓋 11,700+ 部法規，支援縮寫與模糊比對。",
      {law_name:z.string().describe("法規名稱(如「民法」「勞基法」「消保法」)")},
      async ({law_name})=>{
        const d=await loadPcode(this.env.PCODE_KV), p=resolve(law_name,d.pcode_map);
        if(p){const r=rev(d.pcode_map),fn=r[p]||law_name;
          return{content:[{type:"text" as const,text:JSON.stringify({success:true,law_name:fn,pcode:p,
            matched_from:law_name!==fn?law_name:undefined,status:new Set(d.abolished_set).has(p)?"已廢止":"現行法規"},null,2)}]};}
        const sug=Object.keys(d.pcode_map).filter(k=>law_name.includes(k)||k.includes(law_name)).slice(0,10);
        return{content:[{type:"text" as const,text:JSON.stringify({success:false,error:`找不到「${law_name}」對應的 pcode`,suggestions:sug},null,2)}]};
      });

    this.server.tool("search_regulations",
      "以關鍵字搜尋法規名稱(11,700+ 部),回傳法規名稱與 pcode。",
      {keyword:z.string().describe("搜尋關鍵字"),offset:z.number().default(0),exclude_abolished:z.boolean().default(false)},
      async ({keyword,offset,exclude_abolished})=>{
        if(!keyword) return{content:[{type:"text" as const,text:'{"success":false,"error":"請提供關鍵字"}'}]};
        const d=await loadPcode(this.env.PCODE_KV),ab=new Set(d.abolished_set);
        const ms:{law_name:string;pcode:string;status:string}[]=[];
        for(const[n,p]of Object.entries(d.pcode_map)){if(!n.includes(keyword))continue;
          const s=ab.has(p)?"已廢止":"現行法規";if(exclude_abolished&&s==="已廢止")continue;ms.push({law_name:n,pcode:p,status:s});}
        ms.sort((a,b)=>a.status===b.status?a.law_name.localeCompare(b.law_name):a.status==="現行法規"?-1:1);
        return{content:[{type:"text" as const,text:JSON.stringify({success:true,keyword,total_count:ms.length,offset,
          has_more:offset+50<ms.length,results:ms.slice(offset,offset+50)},null,2)}]};
      });

    this.server.tool("query_regulation",
      "查詢全國法規資料庫的法規條文。可查單一條文、條號範圍、或法規全文。",
      {law_name:z.string().default(""),pcode:z.string().default(""),article_no:z.string().default(""),from_no:z.string().default(""),to_no:z.string().default("")},
      async ({law_name,pcode,article_no,from_no,to_no})=>{
        const d=await loadPcode(this.env.PCODE_KV),ab=new Set(d.abolished_set);
        if(!pcode&&law_name){const r=resolve(law_name,d.pcode_map);
          if(!r)return{content:[{type:"text" as const,text:JSON.stringify({success:false,error:`找不到「${law_name}」`})}]};pcode=r;}
        if(!pcode)return{content:[{type:"text" as const,text:'{"success":false,"error":"須提供 law_name 或 pcode"}'}]};
        const r=rev(d.pcode_map),rn=r[pcode]||law_name,st=ab.has(pcode)?"已廢止":"現行法規";
        try{
          if(article_no){
            const u=`https://law.moj.gov.tw/LawClass/LawSingle.aspx?pcode=${pcode}&flno=${article_no}`;
            const h=await(await fetch(u,{headers:{"User-Agent":"TaiwanLegalMCP/1.0"}})).text();
            const p2=parseSingleArticle(h);
            if(!p2.content)return{content:[{type:"text" as const,text:JSON.stringify({success:false,error:`${rn} 第 ${article_no} 條不存在`,law:{pcode,name:rn,status:st}})}]};
            return{content:[{type:"text" as const,text:JSON.stringify({success:true,law:{pcode,name:rn,status:st},articles:[{number:article_no,content:p2.content}],source_url:u},null,2)}]};
          }else{
            const u=`https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=${pcode}`;
            const h=await(await fetch(u,{headers:{"User-Agent":"TaiwanLegalMCP/1.0"}})).text();
            const p2=parseArticlesFromHtml(h);
            let arts=p2.articles;
            if(from_no&&to_no){const tk=(n:string)=>{const p=n.replace("之","-").split("-");return(parseFloat(p[0])||0)+(p[1]?parseFloat(p[1])/10:0);};
              const fk=tk(from_no),tv=tk(to_no);arts=arts.filter(a=>{const k=tk(a.number);return k>=fk&&k<=tv;});}
            return{content:[{type:"text" as const,text:JSON.stringify({success:true,law:{pcode,name:p2.lawName||rn,status:st},
              articles:arts,structure:p2.structure.length?p2.structure:undefined,source_url:u},null,2)}]};
          }
        }catch(e:any){return{content:[{type:"text" as const,text:JSON.stringify({success:false,error:`連線失敗：${e.message}`,law:{pcode,name:rn,status:st}})}]};}
      });
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname==="/mcp"||url.pathname==="/mcp/"){
      return env.MCP_OBJECT.get(env.MCP_OBJECT.idFromName("default")).fetch(request);
    }
    if (url.pathname==="/") return new Response(JSON.stringify({
      name:"台灣法律資料庫 MCP Server",version:"1.1.0",
      tools:["get_pcode","search_regulations","query_regulation"],endpoint:"/mcp",
    }),{headers:{"Content-Type":"application/json"}});
    return new Response("Not Found",{status:404});
  },
} satisfies ExportedHandler<Env>;
