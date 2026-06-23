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
  "\u6d88\u4fdd\u6cd5":"\u6d88\u8cbb\u8005\u4fdd\u8b77\u6cd5","\u52de\u57fa\u6cd5":"\u52de\u52d5\u57fa\u6e96\u6cd5","\u500b\u8cc7\u6cd5":"\u500b\u4eba\u8cc7\u6599\u4fdd\u8b77\u6cd5",
  "\u570b\u8ce0\u6cd5":"\u570b\u5bb6\u8ce0\u511f\u6cd5","\u9053\u4ea4\u689d\u4f8b":"\u9053\u8def\u4ea4\u901a\u7ba1\u7406\u8655\u7f70\u689d\u4f8b","\u8b49\u4ea4\u6cd5":"\u8b49\u5238\u4ea4\u6613\u6cd5",
  "\u516c\u4ea4\u6cd5":"\u516c\u5e73\u4ea4\u6613\u6cd5","\u5f37\u57f7\u6cd5":"\u5f37\u5236\u57f7\u884c\u6cd5","\u5bb6\u4e8b\u6cd5":"\u5bb6\u4e8b\u4e8b\u4ef6\u6cd5",
  "\u5c11\u4e8b\u6cd5":"\u5c11\u5e74\u4e8b\u4ef6\u8655\u7406\u6cd5","\u793e\u7dad\u6cd5":"\u793e\u6703\u79e9\u5e8f\u7dad\u8b77\u6cd5","\u884c\u7a0b\u6cd5":"\u884c\u653f\u7a0b\u5e8f\u6cd5",
  "\u6c11\u8a34\u6cd5":"\u6c11\u4e8b\u8a34\u8a1f\u6cd5","\u5211\u8a34\u6cd5":"\u5211\u4e8b\u8a34\u8a1f\u6cd5","\u884c\u8a34\u6cd5":"\u884c\u653f\u8a34\u8a1f\u6cd5",
  "\u667a\u8ca1\u6cd5":"\u667a\u6167\u8ca1\u7522\u6848\u4ef6\u5be9\u7406\u6cd5","\u7a05\u5fb5\u6cd5":"\u7a05\u6350\u7a3d\u5fb5\u6cd5","\u653f\u63a1\u6cd5":"\u653f\u5e9c\u63a1\u8cfc\u6cd5",
  "\u907a\u8d08\u7a05\u6cd5":"\u907a\u7522\u53ca\u8d08\u8207\u7a05\u6cd5","\u516c\u5bd3\u689d\u4f8b":"\u516c\u5bd3\u5927\u5ec8\u7ba1\u7406\u689d\u4f8b",
  "\u5927\u5ec8\u689d\u4f8b":"\u516c\u5bd3\u5927\u5ec8\u7ba1\u7406\u689d\u4f8b","\u71df\u696d\u7a05\u6cd5":"\u52a0\u503c\u578b\u53ca\u975e\u52a0\u503c\u578b\u71df\u696d\u7a05\u6cd5",
  "\u5211\u6cd5":"\u4e2d\u83ef\u6c11\u570b\u5211\u6cd5",
};

const GARBAGE = ["\u672c\u7db2\u7ad9\u4fc2\u63d0\u4f9b\u6cd5\u898f\u4e4b\u6700\u65b0\u52d5\u614b\u8cc7\u8a0a","\u82e5\u6709\u4efb\u4f55\u6cd5\u5f8b\u4e0a\u7684\u7591\u7fa9","\u8457\u4f5c\u6b0a\u8072\u660e","\u96b1\u79c1\u6b0a\u4fdd\u8b77","\u7db2\u7ad9\u5b89\u5168\u653f\u7b56","\u700f\u89bd\u4eba\u6b21\u7e3d\u8a08"];
const INVALID_TITLES = ["\u689d\u6587\u5167\u5bb9","\u6cd5\u898f\u5167\u5bb9","\u5168\u570b\u6cd5\u898f\u8cc7\u6599\u5eab","\u6b77\u53f2\u6cd5\u898f"];
function isGarbage(t: string) { return GARBAGE.some(g => t.includes(g)); }
function extractTitle(html: string) {
  const m = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (!m) return "";
  const raw = m[1].split("-")[0].trim();
  return INVALID_TITLES.includes(raw) ? "" : raw;
}

function parseArticlesFromHtml(html: string) {
  const articles: {number:string;content:string}[] = [];
  const structure: {title:string;level:number;firstArticle?:string}[] = [];
  const lawName = extractTitle(html);
  const artNumRe = /\u7b2c\s*(\S+?)\s*\u689d/;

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
  const dataRe = /<div[^>]*class="[^"]*col-data[^"]*"[^>]*>([\s\S]*?)<\/div>/i;
  let rm; while ((rm=rowRe.exec(html))!==null) {
    const n=noRe.exec(rm[0]), d=dataRe.exec(rm[0]);
    if (n&&d) {
      const nt=n[1].replace(/<[^>]+>/g,"").trim(), ct=d[1].replace(/<[^>]+>/g,"").trim();
      const nm=artNumRe.exec(nt);
      if (nm&&ct) {
        articles.push({number:nm[1],content:ct});
        for (const c of chs) if (c.pos<rm.index&&!structure.some(s=>s.title===c.title))
          structure.push({title:c.title,level:c.level,firstArticle:nm[1]});
      }
    }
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
  const sels = [
    /class="[^"]*law-article[^"]*"[^>]*>([\s\S]*?)<\/div>/i,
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
  server = new McpServer({name:"\u53f0\u7063\u6cd5\u5f8b\u8cc7\u6599\u5eab",version:"1.0.0"});

  async init() {
    this.server.tool("get_pcode",
      "\u5c07\u6cd5\u898f\u540d\u7a31\u8f49\u63db\u70ba\u5168\u570b\u6cd5\u898f\u8cc7\u6599\u5eab\u7684 pcode \u4ee3\u78bc\u300211,700+ \u90e8\u6cd5\u898f\uff0c\u652f\u63f4\u7e2e\u5beb\u8207\u6a21\u7cca\u6bd4\u5c0d\u3002",
      {law_name:z.string().describe("\u6cd5\u898f\u540d\u7a31")},
      async ({law_name})=>{
        const d=await loadPcode(this.env.PCODE_KV), p=resolve(law_name,d.pcode_map);
        if(p){const r=rev(d.pcode_map),fn=r[p]||law_name;
          return{content:[{type:"text"as const,text:JSON.stringify({success:true,law_name:fn,pcode:p,
            matched_from:law_name!==fn?law_name:undefined,status:new Set(d.abolished_set).has(p)?"\u5df2\u5ee2\u6b62":"\u73fe\u884c\u6cd5\u898f"},null,2)}]};}
        const sug=Object.keys(d.pcode_map).filter(k=>law_name.includes(k)||k.includes(law_name)).slice(0,10);
        return{content:[{type:"text"as const,text:JSON.stringify({success:false,error:`\u627e\u4e0d\u5230\u300c${law_name}\u300d\u5c0d\u61c9\u7684 pcode`,suggestions:sug},null,2)}]};
      });

    this.server.tool("search_regulations",
      "\u4ee5\u95dc\u9375\u5b57\u641c\u5c0b\u6cd5\u898f\u540d\u7a31\uff0811,700+ \u90e8\uff09\u3002",
      {keyword:z.string().describe("\u641c\u5c0b\u95dc\u9375\u5b57"),offset:z.number().default(0),exclude_abolished:z.boolean().default(false)},
      async ({keyword,offset,exclude_abolished})=>{
        if(!keyword) return{content:[{type:"text"as const,text:'{"success":false,"error":"\u8acb\u63d0\u4f9b\u95dc\u9375\u5b57"}'}]};
        const d=await loadPcode(this.env.PCODE_KV),ab=new Set(d.abolished_set);
        const ms:{law_name:string;pcode:string;status:string}[]=[];
        for(const[n,p]of Object.entries(d.pcode_map)){if(!n.includes(keyword))continue;
          const s=ab.has(p)?"\u5df2\u5ee2\u6b62":"\u73fe\u884c\u6cd5\u898f";if(exclude_abolished&&s==="\u5df2\u5ee2\u6b62")continue;ms.push({law_name:n,pcode:p,status:s});}
        ms.sort((a,b)=>a.status===b.status?a.law_name.localeCompare(b.law_name):a.status==="\u73fe\u884c\u6cd5\u898f"?-1:1);
        return{content:[{type:"text"as const,text:JSON.stringify({success:true,keyword,total_count:ms.length,offset,
          has_more:offset+50<ms.length,results:ms.slice(offset,offset+50)},null,2)}]};
      });

    this.server.tool("query_regulation",
      "\u67e5\u8a62\u5168\u570b\u6cd5\u898f\u8cc7\u6599\u5eab\u7684\u6cd5\u898f\u689d\u6587\u3002\u53ef\u67e5\u55ae\u4e00\u689d\u6587\u3001\u689d\u865f\u7bc4\u570d\u3001\u6216\u6cd5\u898f\u5168\u6587\u3002",
      {law_name:z.string().default(""),pcode:z.string().default(""),article_no:z.string().default(""),from_no:z.string().default(""),to_no:z.string().default("")},
      async ({law_name,pcode,article_no,from_no,to_no})=>{
        const d=await loadPcode(this.env.PCODE_KV),ab=new Set(d.abolished_set);
        if(!pcode&&law_name){const r=resolve(law_name,d.pcode_map);
          if(!r)return{content:[{type:"text"as const,text:JSON.stringify({success:false,error:`\u627e\u4e0d\u5230\u300c${law_name}\u300d`})}]};pcode=r;}
        if(!pcode)return{content:[{type:"text"as const,text:'{"success":false,"error":"\u9808\u63d0\u4f9b law_name \u6216 pcode"}'}]};
        const r=rev(d.pcode_map),rn=r[pcode]||law_name,st=ab.has(pcode)?"\u5df2\u5ee2\u6b62":"\u73fe\u884c\u6cd5\u898f";
        try{
          if(article_no){
            const u=`https://law.moj.gov.tw/LawClass/LawSingle.aspx?pcode=${pcode}&flno=${article_no}`;
            const h=await(await fetch(u,{headers:{"User-Agent":"TaiwanLegalMCP/1.0"}})).text();
            const p2=parseSingleArticle(h);
            if(!p2.content)return{content:[{type:"text"as const,text:JSON.stringify({success:false,error:`${rn} \u7b2c ${article_no} \u689d\u4e0d\u5b58\u5728`,law:{pcode,name:rn,status:st}})}]};
            return{content:[{type:"text"as const,text:JSON.stringify({success:true,law:{pcode,name:rn,status:st},articles:[{number:article_no,content:p2.content}],source_url:u},null,2)}]};
          }else{
            const u=`https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=${pcode}`;
            const h=await(await fetch(u,{headers:{"User-Agent":"TaiwanLegalMCP/1.0"}})).text();
            const p2=parseArticlesFromHtml(h);
            let arts=p2.articles;
            if(from_no&&to_no){const tk=(n:string)=>{const p=n.replace("\u4e4b","-").split("-");return(parseFloat(p[0])||0)+(p[1]?parseFloat(p[1])/10:0);};
              const fk=tk(from_no),tv=tk(to_no);arts=arts.filter(a=>{const k=tk(a.number);return k>=fk&&k<=tv;});}
            return{content:[{type:"text"as const,text:JSON.stringify({success:true,law:{pcode,name:p2.lawName||rn,status:st},
              articles:arts,structure:p2.structure.length?p2.structure:undefined,source_url:u},null,2)}]};
          }
        }catch(e:any){return{content:[{type:"text"as const,text:JSON.stringify({success:false,error:`\u9023\u7dda\u5931\u6557\uff1a${e.message}`,law:{pcode,name:rn,status:st}})}]};}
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
      name:"\u53f0\u7063\u6cd5\u5f8b\u8cc7\u6599\u5eab MCP Server",version:"1.0.0",
      tools:["get_pcode","search_regulations","query_regulation"],endpoint:"/mcp",
    }),{headers:{"Content-Type":"application/json"}});
    return new Response("Not Found",{status:404});
  },
} satisfies ExportedHandler<Env>;
