import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const key = (value) => createHash("sha256").update(String(value)).digest("base64url").slice(0, 22);
const mac = (secret, chat, city, action) => createHmac("sha256", secret).update([chat,city,action].join(":")).digest("base64url").slice(0,16);
function equal(a,b) {
  const x = Buffer.from(String(a ?? "")), y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x,y);
}

export function enabledFor(city, defaults, preferences) {
  return preferences?.[key(city)] ?? defaults;
}

export function cityButtons(city, chat, secret) {
  if (!city?.id || !chat || !secret || !/^\d+$/.test(String(chat))) return undefined;
  const id = key(city.id);
  const button = (action,text) => ({ text, callback_data: ["wc",id,action,mac(secret,chat,id,action)].join(":") });
  return { inline_keyboard: [[button("0","🔕 Вимкнути місто"),button("1","🔔 Увімкнути")]] };
}

export async function notificationPreferences({base=process.env.WOLT_API_BASE_URL,secret=process.env.WOLT_NOTIFICATION_SECRET,chat=process.env.TELEGRAM_CHAT_ID,fetchImpl=fetch}={}) {
  if (!secret) return {};
  if (!base || !chat) throw new Error("Missing notification settings configuration");
  const res = await fetchImpl(new URL("/api/telegram/preferences",base),{
    method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+secret},
    body:JSON.stringify({chat:String(chat)}),signal:AbortSignal.timeout(10000)
  });
  if (!res.ok) throw new Error("Notification preferences unavailable: HTTP "+res.status);
  const data=await res.json();
  if (!data.preferences || typeof data.preferences!=="object" || Array.isArray(data.preferences)) throw new Error("Invalid notification preferences");
  return data.preferences;
}

export function createNotificationHandler({secret,statePath}={}) {
  let queue=Promise.resolve();
  async function load() {
    try { return JSON.parse(await readFile(statePath,"utf8")); }
    catch (e) { if(e.code==="ENOENT") return {}; throw e; }
  }
  async function change(chat,city,value) {
    const next=queue.then(async()=>{
      const state=await load();
      state[key(chat)]={...state[key(chat)],[city]:value};
      await mkdir(dirname(statePath),{recursive:true,mode:0o700});
      await writeFile(statePath+".tmp",JSON.stringify(state),{mode:0o600});
      await rename(statePath+".tmp",statePath);
    });
    queue=next.catch(()=>{});
    await next;
  }
  return async function handle(req,res,path) {
    if (!["/api/telegram/webhook","/api/telegram/preferences"].includes(path)) return false;
    const respond=(status,body)=>{res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify(body));return true;};
    if (!secret || !statePath || req.method!=="POST") return respond(404,{});
    const webhook=path.endsWith("/webhook");
    if (!equal(webhook?req.headers["x-telegram-bot-api-secret-token"]:req.headers.authorization,webhook?secret:"Bearer "+secret)) return respond(403,{});
    let body;
    try {
      let size=0; const chunks=[];
      for await(const chunk of req){ size+=chunk.length;if(size>65536)return respond(413,{});chunks.push(chunk); }
      body=JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {return respond(400,{});}
    if(!webhook){
      if(!/^\d+$/.test(String(body.chat??"")))return respond(400,{});
      await queue;
      return respond(200,{preferences:(await load())[key(body.chat)]??{}});
    }
    const q=body.callback_query;
    if(!q?.id)return respond(200,{});
    const chat=q.message?.chat;
    const match=/^wc:([\w-]{22}):([01]):([\w-]{16})$/.exec(q.data??"");
    const answer=(text)=>respond(200,{method:"answerCallbackQuery",callback_query_id:q.id,text});
    if(!chat || chat.type!=="private" || String(q.from?.id)!==String(chat.id) || !match || !equal(match[3],mac(secret,chat.id,match[1],match[2])))return answer("Кнопка недоступна.");
    await change(chat.id,match[1],match[2]==="1");
    return answer(match[2]==="1"?"🔔 Сповіщення увімкнено.":"🔕 Сповіщення вимкнено.");
  };
}
