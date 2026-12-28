import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import { layoutInstructions } from "../src/engine/layoutInstructions.js";

export function layoutAi(env: Record<string,string | undefined>): Plugin {
  const cloudModel=env.DIRECTOR_AI_MODEL, cloudBase=env.DIRECTOR_AI_BASE_URL?.replace(/\/$/,"");
  const local="http://127.0.0.1:11434/api";
  async function handle(req: IncomingMessage,res: ServerResponse,next:()=>void) {
    if(req.url!=="/api/layout-ai") return next();
    res.setHeader("Content-Type","application/json; charset=utf-8");
    res.setHeader("Cache-Control","no-store");
    function send(code:number,data:unknown){res.statusCode=code;res.end(JSON.stringify(data));}
    try {
      if(!["127.0.0.1","::1","::ffff:127.0.0.1"].includes(req.socket.remoteAddress||"")) return send(403,{error:"模型服务仅供本机访问"});
      if(req.headers.origin && new URL(req.headers.origin).host!==req.headers.host) return send(403,{error:"请求来源不匹配"});
      if(req.method==="GET"){
        let models:string[]=[];
        try {
          const r=await fetch(local+"/tags",{signal:AbortSignal.timeout(2000)});
          if(r.ok) models=(await r.json()).models.map((m:{name:string})=>m.name);
        }catch{ /* Ollama is optional. */ }
        return send(200,{local:models,cloud:cloudBase && cloudModel ? cloudModel : null});
      }
      if(req.method!=="POST" || !req.headers["content-type"]?.startsWith("application/json"))return send(400,{error:"需要 JSON 请求"});
      let body="";
      for await(const chunk of req){body+=chunk;if(Buffer.byteLength(body)>24000)return send(413,{error:"描述过长"});}
      const {text,variant,provider,model}=JSON.parse(body);
      if(typeof text!=="string" || !text.trim() || !["cloud","local"].includes(provider))return send(400,{error:"请输入场景描述并选择模型"});
      const cloud=provider==="cloud";
      if(cloud && (!cloudModel || !cloudBase))return send(400,{error:"服务端尚未配置兼容接口"});
      if(!cloud && (typeof model!=="string" || !model.trim())) return send(400,{error:"请选择 Ollama 模型"});
      const abort=new AbortController();
      res.on("close",()=>abort.abort());
      const timer=setTimeout(()=>abort.abort(),180000);
      try {
        const messages=[{role:"system",content:layoutInstructions},{role:"user",content:"场景描述："+text+"\n布局版本："+String(variant??1)}];
        const r=await fetch(cloud ? cloudBase+"/chat/completions" : local+"/chat",{
          method:"POST",signal:abort.signal,headers:{"Content-Type":"application/json",...(cloud && env.DIRECTOR_AI_API_KEY ? {Authorization:"Bearer "+env.DIRECTOR_AI_API_KEY}:{})},
          body:JSON.stringify(cloud ? {model:cloudModel,messages,stream:false} : {model,messages,stream:false,format:"json",options:{temperature:.4,num_predict:12000}}),
        });
        if(!r.ok)return send(502,{error:"模型服务返回 HTTP "+r.status+"，请检查模型、凭证和服务地址"});
        const data=await r.json();
        const content=cloud ? data.choices?.[0]?.message?.content : data.message?.content;
        if(typeof content!=="string")return send(502,{error:"模型未返回布局数据"});
        const plan=JSON.parse(content.trim().replace(/^\x60\x60\x60(?:json)?\s*/i,"").replace(/\s*\x60\x60\x60$/,""));
        return send(200,{plan});
      }finally{clearTimeout(timer);}
    }catch(err){if(!res.destroyed)send(502,{error:err instanceof SyntaxError ? "模型或请求返回了不完整的 JSON，请重试" : "无法完成模型请求，请检查服务连接或重试"});}
  }
  return {name:"director-layout-ai",configureServer(server){server.middlewares.use(handle);},configurePreviewServer(server){server.middlewares.use(handle);}};
}
