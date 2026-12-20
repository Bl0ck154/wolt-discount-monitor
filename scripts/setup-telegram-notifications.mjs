import {sendTelegramMessage} from "../src/telegram.mjs";
const {TELEGRAM_BOT_TOKEN:token,TELEGRAM_CHAT_ID:chat,WOLT_NOTIFICATION_SECRET:secret,WOLT_API_BASE_URL:base}=process.env;
if(!token || !secret || !base || !/^\d+$/.test(chat??""))throw new Error("Private chat and notification configuration required");
const url=new URL("/api/telegram/webhook",base).href;
async function api(method,body){
  const res=await fetch("https://api.telegram.org/bot"+token+"/"+method,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body??{}),signal:AbortSignal.timeout(10000)});
  const data=await res.json();if(!res.ok||!data.ok)throw new Error("Telegram "+method+" failed: HTTP "+res.status);return data.result;
}
const current=await api("getWebhookInfo");
if(current.url && current.url!==url)throw new Error("Existing unrelated webhook; no changes made");
await api("setWebhook",{url,secret_token:secret,allowed_updates:["callback_query"],drop_pending_updates:false});
await sendTelegramMessage("📍 <b>Frankfurt</b> — сповіщення",{id:"deu/frankfurt"});
await sendTelegramMessage("📍 <b>Vilnius</b> — сповіщення",{id:"ltu/vilnius"});
