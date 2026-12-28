import { useEffect, useRef, useState } from "react";
import { generateStreet, streetExample } from "../engine/streetScene";
import { useDirectorStore } from "../state/directorStore";
import playground from "../domain/playground-plan.json";
import { buildLayout } from "../engine/layoutPlan";
import { streetFocus } from "./StreetSet";

export function SceneBuilder({ close }: { close:()=>void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  const [text,setText]=useState("我想创建一个游乐场");
  const [error,setError]=useState("");
  const [variant,setVariant]=useState(1);
  const [mode,setMode]=useState<"ai"|"street">("ai");
  const [source,setSource]=useState("");
  const [models,setModels]=useState<string[]>([]);
  const [checking,setChecking]=useState(true);
  const [busy,setBusy]=useState(false);
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{dialog.current?.showModal();return ()=>request.current?.abort();},[]);
  useEffect(()=>{
    const abort=new AbortController();
    setChecking(true);setError("");
    fetch("/api/layout-ai",{signal:abort.signal}).then(async r=>{
      if(!r.ok)throw new Error("模型连接服务未启动");
      const info=await r.json();
      const options=[...(info.cloud ? ["cloud:"+info.cloud] : []),...info.local.map((n:string)=>"local:"+n)];
      setModels(options);setSource(options[0] || "");
    }).catch(()=>{if(!abort.signal.aborted){setModels([]);setSource("");setError("无法读取模型连接，请使用项目的 dev 或 preview 服务打开导演台。");}})
      .finally(()=>{if(!abort.signal.aborted)setChecking(false);});
    return ()=>abort.abort();
  },[refresh]);
  function openScene(result:ReturnType<typeof buildLayout>) {
    const store=useDirectorStore.getState();
    store.addScene(result.scene,result.name);store.setViewMode("camera");close();
  }
  async function create() {
    setError("");
    try {
      if(mode==="street") {
        const scene=generateStreet(text,variant);
        openScene({name:scene.street?.ruined ? "废墟城市街道" : "城市街景",scene});return;
      }
      if(!source)return;
      const abort=new AbortController();request.current=abort;setBusy(true);
      const response=await fetch("/api/layout-ai",{method:"POST",signal:abort.signal,headers:{"Content-Type":"application/json"},
        body:JSON.stringify({text,variant,provider:source.startsWith("cloud:")?"cloud":"local",model:source.slice(source.indexOf(":")+1)})});
      const data=await response.json();
      if(!response.ok)throw new Error(data.error || "生成失败");
      const result=buildLayout(data.plan,text);
      result.scene.layout!.source=source;
      openScene(result);
    }catch(e){if((e as Error).name!=="AbortError")setError((e as Error).message);}
    finally{setBusy(false);}
  }
  return <dialog className="director-studio" ref={dialog} aria-label="一句话搭景" onCancel={close} onKeyDown={e=>e.stopPropagation()}>
    <div className="studio-heading"><h2>一句话搭景</h2><button onClick={close}>关闭</button></div>
    <fieldset disabled={busy}><div className="studio-row">
      <button aria-pressed={mode==="ai"} onClick={()=>{setMode("ai");setError("");if(text===streetExample)setText("我想创建一个游乐场");}}>AI 自由搭景</button>
      <button aria-pressed={mode==="street"} onClick={()=>{setMode("street");setText(streetExample);setError("");}}>街区规则工具</button>
    </div>
    <label>场景描述<textarea rows={4} value={text} onChange={e=>setText(e.target.value)} /></label>
    {mode==="ai" && <>
      <div className="studio-row"><label>生成模型<select value={source} onChange={e=>setSource(e.target.value)}>
        {!models.length && <option value="">{checking?"正在检测…":"尚未连接模型"}</option>}
        {models.map(m=><option key={m} value={m}>{m.startsWith("cloud:")?"兼容接口 · ":"本机 · "}{m.slice(m.indexOf(":")+1)}</option>)}</select></label>
        <button disabled={checking} onClick={()=>setRefresh(n=>n+1)}>重新检测</button>
      </div>
      {!checking && !models.length && <details><summary>连接生成模型</summary><p>可启动装有对话模型的本机 Ollama，或在项目的 .env.local 中配置兼容接口并重启服务。</p>
        <pre>{"DIRECTOR_AI_BASE_URL=你的接口地址（含 /v1）\nDIRECTOR_AI_MODEL=模型名\nDIRECTOR_AI_API_KEY=你的密钥"}</pre></details>}
    </>}
    <div className="studio-row"><label>布局版本<input type="number" min={1} max={9999} value={variant} onChange={e=>setVariant(Math.max(1,Math.min(9999,Math.floor(Number(e.target.value)) || 1)))}/></label>
    <button className="studio-primary" onClick={create} disabled={!text.trim() || (mode==="ai" && !source)}>{busy?"模型正在设计场景…":mode==="ai"?"AI 生成场景":"生成街景"}</button></div>
    {mode==="ai" && <button onClick={()=>{const r=buildLayout(playground,"我想创建一个游乐场");r.scene.layout!.source="内置示例";openScene(r);}}>打开游乐场示例</button>}
    </fieldset>{error && <output role="alert">{error}</output>}
  </dialog>;
}

export function BuildingControls() {
  const objects=useDirectorStore(s=>s.state.objects);
  const selected=useDirectorStore(s=>s.selectedId);
  const [choice,setChoice]=useState("");
  const buildings=Array.from(new Set(objects.flatMap(o=>o.streetPart ? [o.streetPart.building] : [])));
  const selectedPart=objects.find(o=>o.id===selected);
  const selectedBuilding=selectedPart?.streetPart?.building ?? (buildings.includes(selectedPart?.model?.zone ?? "") ? selectedPart?.model?.zone : undefined);
  const building=selectedBuilding || (buildings.includes(choice) ? choice : buildings[0]);
  if (!building) return null;
  const parts=objects.filter(o=>o.streetPart?.building===building);
  const shell=parts.filter(o=>o.streetPart?.kind==="roof" || o.streetPart?.kind==="front");
  const open=shell.length>0 && shell.every(o=>o.hidden);
  function select(id:string) {
    const store=useDirectorStore.getState();
    const target=objects.find(o=>o.streetPart?.building===id && o.streetPart.kind==="room")
      ?? objects.find(o=>o.model?.zone===id && !o.streetPart)
      ?? objects.find(o=>o.streetPart?.building===id);
    setChoice(id);
    if(target) {
      store.selectObject(target.id); store.setPlaying(false); store.setViewMode("director");
      streetFocus.pending={x:target.x,z:target.z};
    }
  }
  return <div className="field"><label className="lab" htmlFor="building-picker">建筑剖视</label>
    <select id="building-picker" value={building} onChange={e=>select(e.target.value)}>{buildings.map(b=><option key={b}>{b}</option>)}</select>
    <button type="button" disabled={!shell.length} onClick={()=>{select(building);useDirectorStore.getState().setBuildingOpen(building,!open);}}>{open ? "合上建筑" : "打开建筑内部"}</button>
  </div>;
}
