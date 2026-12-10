const rawBasePath = (process.env.NEXT_PUBLIC_BASE_PATH ?? process.env.PI_WEB_BASE_PATH ?? "").trim();
export const PI_WEB_BASE_PATH =
  rawBasePath && rawBasePath !== "/" ? rawBasePath.replace(/\/+$/, "") : "";

export function withBasePath(path: string): string {
  if (!PI_WEB_BASE_PATH || !path.startsWith("/")) return path;
  if (path === PI_WEB_BASE_PATH || path.startsWith(`${PI_WEB_BASE_PATH}/`)) return path;
  return `${PI_WEB_BASE_PATH}${path}`;
}

/**
 * Synchronous pre-hydration script that prefixes root-relative `/api/...`,
 * `/sw.js`, and `/manifest.webmanifest` requests with Next.js `basePath` so
 * vendored client components keep working under `/web/extensions/agent`
 * without patching every individual `fetch()` call.
 */
export function buildBasePathShimScript(basePath = PI_WEB_BASE_PATH): string {
  if (!basePath) return "";
  const bp = JSON.stringify(basePath);
  return `(function(){
  var bp=${bp};
  if(!bp||window.__piWebBasePathPatched)return;
  window.__piWebBasePathPatched=true;
  function rewrite(u){
    if(typeof u!=="string")return u;
    if(u===bp||u.indexOf(bp+"/")===0)return u;
    if(u.indexOf("/api/")===0||u==="/api"||u==="/sw.js"||u==="/manifest.webmanifest"||u.indexOf("/icons/")===0||u==="/provider-icons.svg"||u.indexOf("/provider-icons.svg#")===0){
      return bp+u;
    }
    return u;
  }
  var origFetch=window.fetch.bind(window);
  window.fetch=function(input,init){
    if(typeof input==="string")return origFetch(rewrite(input),init);
    if(input instanceof URL){
      var s=input.toString();
      if(input.origin===window.location.origin){
        var np=rewrite(input.pathname);
        if(np!==input.pathname)return origFetch(new URL(np+input.search+input.hash,input.origin),init);
      }
      return origFetch(input,init);
    }
    if(typeof Request!=="undefined"&&input instanceof Request){
      try{
        var reqUrl=new URL(input.url);
        if(reqUrl.origin===window.location.origin){
          var rp=rewrite(reqUrl.pathname);
          if(rp!==reqUrl.pathname){
            return origFetch(new Request(new URL(rp+reqUrl.search+reqUrl.hash,reqUrl.origin),input),init);
          }
        }
      }catch(e){}
    }
    return origFetch(input,init);
  };
  if(typeof window.EventSource==="function"){
    var OrigES=window.EventSource;
    window.EventSource=function(url,cfg){
      var next=typeof url==="string"?rewrite(url):(url instanceof URL&&url.origin===window.location.origin?new URL(rewrite(url.pathname)+url.search+url.hash,url.origin):url);
      return cfg!==undefined?new OrigES(next,cfg):new OrigES(next);
    };
    window.EventSource.prototype=OrigES.prototype;
    window.EventSource.CONNECTING=OrigES.CONNECTING;
    window.EventSource.OPEN=OrigES.OPEN;
    window.EventSource.CLOSED=OrigES.CLOSED;
  }
  var origOpen=window.open.bind(window);
  window.open=function(url,target,features){
    return origOpen(typeof url==="string"?rewrite(url):url,target,features);
  };
  if(typeof window.XMLHttpRequest==="function"){
    var origXhrOpen=window.XMLHttpRequest.prototype.open;
    window.XMLHttpRequest.prototype.open=function(method,url){
      var args=Array.prototype.slice.call(arguments);
      if(typeof url==="string")args[1]=rewrite(url);
      return origXhrOpen.apply(this,args);
    };
  }
})();`;
}
