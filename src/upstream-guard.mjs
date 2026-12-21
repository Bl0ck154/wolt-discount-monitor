// One admission gate for all public Wolt hosts and all city refreshes.
export function isWoltUpstream(url) {
  try {
    const host=new URL(url).hostname;
    return ["consumer-api.wolt.com","restaurant-api.wolt.com","wolt.com"].includes(host);
  } catch { return false; }
}

export function isUpstreamRestriction(error) {
  return error?.statusCode === 429 || error?.statusCode === 403;
}

export function createUpstreamGuard({
  minIntervalMs=1000, minRateLimitMs=60000, forbiddenMs=900000,
  now=Date.now, sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),
}={}) {
  let nextStart=0, blockedUntil=0, tail=Promise.resolve();
  function assertAvailable(){
    if(now()>=blockedUntil)return;
    const error=new Error("Wolt upstream cooldown is active");
    error.statusCode=429;
    error.retryAfter=Math.ceil((blockedUntil-now())/1000);
    error.retryable=false;
    throw error;
  }
  function block(error){
    if(!isUpstreamRestriction(error))return;
    const raw=error.retryAfter;
    const seconds=raw==null||raw===""?NaN:Number(raw);
    const date=Date.parse(raw??"");
    const retryMs=Number.isFinite(seconds)&&seconds>=0?seconds*1000:Number.isFinite(date)?Math.max(0,date-now()):0;
    blockedUntil=Math.max(blockedUntil,now()+Math.max(error.statusCode===403?forbiddenMs:minRateLimitMs,retryMs));
  }
  return {
    assertAvailable,
    async run(work){
      const admission=tail.then(async()=>{
        assertAvailable();
        const delay=Math.max(0,nextStart-now());
        if(delay)await sleep(delay);
        assertAvailable();
        nextStart=now()+minIntervalMs;
      });
      tail=admission.catch(()=>{});
      await admission;
      try{return await work();}
      catch(error){block(error);throw error;}
    },
    status(){return {minIntervalMs,cooldownRemainingMs:Math.max(0,blockedUntil-now())};}
  };
}
