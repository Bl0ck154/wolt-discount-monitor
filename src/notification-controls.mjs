import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const key = (value) => createHash("sha256").update(String(value)).digest("base64url").slice(0,22);
const mac = (secret,chat,city,action) => createHmac("sha256",secret).update([chat,city,action].join(":")).digest("base64url").slice(0,16);
const numericChat = value => /^-?\d+$/.test(String(value??""));
const numericUser = value => /^\d+$/.test(String(value??""));
const validRef = value => numericChat(value) || /^@[A-Za-z0-9_]{5,64}$/.test(String(value??""));
const empty = () => ({preferences:{},controlChatId:null,available:true});
function equal(a,b) {
  const x=Buffer.from(String(a??"")), y=Buffer.from(String(b??""));
  return x.length===y.length && timingSafeEqual(x,y);
}

export function enabledFor(city, defaults, preferences) {
  return preferences?.[key(city)] ?? defaults;
}

export function cityButtons(city,chat,secret) {
  if(!city?.id || !numericChat(chat) || !secret)return undefined;
  const id=key(city.id);
  const button=(action,text)=>({text,callback_data:["wc",id,action,mac(secret,chat,id,action)].join(":")});
  return {inline_keyboard:[[button("0","🔕 Mute city"),button("1","🔔 Unmute city")]]};
}

async function settingsRequest(base,secret,route,body,fetchImpl) {
  const res=await fetchImpl(new URL("/api/telegram/"+route,base),{
    method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+secret},
    body:JSON.stringify(body),signal:AbortSignal.timeout(10000)
  });
  if(!res.ok)throw new Error("Notification settings: HTTP "+res.status);
  const data=await res.json();
  if(!data.preferences || typeof data.preferences!=="object" || Array.isArray(data.preferences))throw new Error("Invalid notification settings");
  return {...data,available:true};
}

export async function telegramApi(token,method,body,fetchImpl=fetch) {
  const res=await fetchImpl("https://api.telegram.org/bot"+token+"/"+method,{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body??{}),signal:AbortSignal.timeout(10000)
  });
  const result=await res.json();
  if(!res.ok || !result.ok)throw new Error("Telegram "+method+": HTTP "+res.status);
  return result.result;
}

export async function syncNotificationChat({base,secret,chat,token,fetchImpl=fetch}){
  if(!validRef(chat) || !token || !base || !secret)throw new Error("Missing notification settings configuration");
  const target=await telegramApi(token,"getChat",{chat_id:chat},fetchImpl);
  if(!numericChat(target.id))throw new Error("Invalid Telegram chat");
  const admins=target.type==="private"?[String(target.id)]:
    (await telegramApi(token,"getChatAdministrators",{chat_id:target.id},fetchImpl))
      .filter(x=>["creator","administrator"].includes(x.status) && !x.user?.is_bot)
      .map(x=>String(x.user.id));
  if(!admins.length)throw new Error("No authorized chat administrators");
  return settingsRequest(base,secret,"configure",{ref:String(chat),chatId:String(target.id),admins},fetchImpl);
}

export async function notificationPreferences({base=process.env.WOLT_API_BASE_URL,secret=process.env.WOLT_NOTIFICATION_SECRET,chat=process.env.TELEGRAM_CHAT_ID,token=process.env.TELEGRAM_BOT_TOKEN,fetchImpl=fetch}={}){
  if(!secret)return empty();
  try{
    // Refresh authorized administrators on every scheduled scan.
    return await syncNotificationChat({base,secret,chat,token,fetchImpl});
  }catch{
    try{return await settingsRequest(base,secret,"preferences",{chat:String(chat)},fetchImpl);}
    catch{console.warn("Notification preferences unavailable; collecting data without sending alerts");return {...empty(),available:false};}
  }
}

export function createNotificationHandler({secret,statePath}={}){
  let queue=Promise.resolve();
  async function load(){
    try{return JSON.parse(await readFile(statePath,"utf8"));}
    catch(e){if(e.code==="ENOENT")return {};throw e;}
  }
  async function mutate(fn){
    const next=queue.then(async()=>{
      const state=await load();
      const result=fn(state);
      await mkdir(dirname(statePath),{recursive:true,mode:0o700});
      await writeFile(statePath+".tmp",JSON.stringify(state),{mode:0o600});
      await rename(statePath+".tmp",statePath);
      return result;
    });
    queue=next.catch(()=>{});
    return next;
  }
  function settings(state,ref){
    const chatId=state.refs?.[key(ref)];
    return {preferences:chatId?state[key(chatId)]??{}:{},controlChatId:chatId??null};
  }
  return async function handle(req,res,path){
    if(!["/api/telegram/webhook","/api/telegram/preferences","/api/telegram/configure"].includes(path))return false;
    const respond=(status,body)=>{res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify(body));return true;};
    if(!secret || !statePath || req.method!=="POST")return respond(404,{});
    const webhook=path.endsWith("/webhook");
    if(!equal(webhook?req.headers["x-telegram-bot-api-secret-token"]:req.headers.authorization,webhook?secret:"Bearer "+secret))return respond(403,{});
    let body;
    try{
      let size=0;const chunks=[];
      for await(const chunk of req){size+=chunk.length;if(size>65536)return respond(413,{});chunks.push(chunk);}
      body=JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }catch{return respond(400,{});}
    if(path.endsWith("/configure")){
      if(!validRef(body.ref) || !numericChat(body.chatId) || !Array.isArray(body.admins) || !body.admins.length || body.admins.length>1000 || !body.admins.every(numericUser))return respond(400,{});
      const result=await mutate(state=>{
        state.refs={...state.refs,[key(body.ref)]:String(body.chatId)};
        state.admins={...state.admins,[key(body.chatId)]:{users:body.admins.map(String),until:Date.now()+48*3600*1000}};
        return settings(state,body.ref);
      });
      return respond(200,result);
    }
    if(!webhook){
      if(!validRef(body.chat))return respond(400,{});
      await queue;
      return respond(200,settings(await load(),body.chat));
    }
    const q=body.callback_query;
    if(!q?.id)return respond(200,{});
    const chat=q.message?.chat;
    const match=/^wc:([\w-]{22}):([01]):([\w-]{16})$/.exec(q.data??"");
    const answer=text=>respond(200,{method:"answerCallbackQuery",callback_query_id:q.id,text});
    if(!chat || !match || !equal(match[3],mac(secret,chat.id,match[1],match[2])))return answer("This button is unavailable.");
    const allowed=await mutate(state=>{
      const admin=state.admins?.[key(chat.id)];
      if(!admin || admin.until<Date.now() || !admin.users.includes(String(q.from?.id)))return false;
      state[key(chat.id)]={...state[key(chat.id)],[match[1]]:match[2]==="1"};
      return true;
    });
    if(!allowed)return answer("Only administrators can change notifications.");
    return answer(match[2]==="1"?"🔔 Notifications enabled.":"🔕 Notifications muted.");
  };
}
