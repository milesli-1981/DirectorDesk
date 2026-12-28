import { useEffect, useState } from "react";
import type { Shot } from "../engine/shotList";
import { shotStill } from "../engine/videoExport";
import { useDirectorStore } from "../state/directorStore";

const service = "http://127.0.0.1:8188";
type Node = { class_type: string; inputs: Record<string, unknown>; _meta?: { title?: string } };
type Graph = Record<string, Node>;
type Media = { filename: string; subfolder?: string; type?: string };

async function request(path: string, init?: RequestInit) {
  const response = await fetch(service + path, { ...init, signal: AbortSignal.timeout(30000) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error?.message || value.error || "ComfyUI 返回 " + response.status);
  return value;
}

export function SamplePanel({ shot, lock }: { shot: Shot; lock: (value: boolean) => void }) {
  const job = useDirectorStore(s => s.state.cameraMoves.find(m => m.id === shot.id)?.sampleJob);
  const [graph, setGraph] = useState<Graph>({});
  const [imageId, setImageId] = useState("");
  const [textId, setTextId] = useState("");
  const [status, setStatus] = useState("");
  const [media, setMedia] = useState<Media[]>([]);
  const [watch, setWatch] = useState(false);
  const [open, setOpen] = useState(false);
  const images = Object.entries(graph).filter(([,n]) => n.class_type === "LoadImage");
  const texts = Object.entries(graph).filter(([,n]) => typeof n.inputs.text === "string");
  useEffect(() => {
    setMedia([]); setStatus(""); setWatch(!!job);
  }, [shot.id, job]);
  useEffect(() => {
    if (!watch || !job || !open) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const record = (await request("/history/" + encodeURIComponent(job!)))[job!];
        if (!alive) return;
        if (!record) { setStatus("等待本机队列 · " + job); timer = setTimeout(poll, 3000); return; }
        if (record.status?.status_str === "error") throw new Error("执行失败，请在 ComfyUI 查看节点错误");
        const files: Media[] = [];
        for (const output of Object.values(record.outputs ?? {}) as Record<string, Media[]>[]) {
          for (const key of ["images", "videos", "gifs"]) {
            for (const item of output[key] ?? []) if (item.filename) files.push(item);
          }
        }
        setMedia(files); setStatus(files.length ? "样片已生成" : "任务结束，工作流未返回媒体文件"); setWatch(false);
      } catch (e) { if (alive) { setStatus((e as Error).message); setWatch(false); } }
    }
    void poll();
    return () => { alive = false; clearTimeout(timer); };
  }, [job, open, watch]);
  async function load(file: File) {
    try {
      const parsed: Graph = JSON.parse(await file.text());
      if (!parsed || !Object.values(parsed).every(n => n?.class_type && n.inputs && typeof n.inputs === "object")) throw new Error("请选择导出为 API 格式的工作流 JSON");
      const image = Object.entries(parsed).find(([,n]) => n.class_type === "LoadImage");
      const text = Object.entries(parsed).find(([,n]) => typeof n.inputs.text === "string");
      if (!image || !text) throw new Error("工作流需包含 LoadImage 和带 text 字段的提示词节点");
      setGraph(parsed); setImageId(image[0]); setTextId(text[0]); setStatus("");
    } catch (e) { setGraph({}); setImageId(""); setTextId(""); setStatus((e as Error).message); }
  }
  async function submit() {
    lock(true); setStatus("读取选中镜头首帧…"); setWatch(false);
    try {
      await request("/system_stats");
      const png = await shotStill(shot.cameraId, shot.start);
      const form = new FormData();
      form.append("image", png, "director-" + crypto.randomUUID() + ".png");
      const file = await request("/upload/image", { method: "POST", body: form });
      if (!file.name) throw new Error("ComfyUI 未返回上传文件名");
      const prompt = structuredClone(graph);
      prompt[imageId].inputs.image = [file.subfolder, file.name].filter(Boolean).join("/");
      prompt[textId].inputs.text = shot.prompt;
      const queued = await request("/prompt", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt }) });
      if (!queued.prompt_id) throw new Error("ComfyUI 未返回任务编号");
      useDirectorStore.getState().patchCameraMove(shot.id, { sampleJob: queued.prompt_id });
    } catch (e) { setStatus("提交失败 · " + ((e as Error).message === "Failed to fetch" ? "请检查本机 ComfyUI 服务和浏览器来源权限" : (e as Error).message)); }
    finally { lock(false); }
  }
  return <details onToggle={e => setOpen(e.currentTarget.open)}><summary>用本机 ComfyUI 生成样片</summary>
    <label>图生视频或图生图工作流（API JSON）<input type="file" accept=".json" onChange={e => { if (e.target.files?.[0]) void load(e.target.files[0]); }} /></label>
    {images.length > 0 && <div className="studio-row">
      <label>首帧节点<select value={imageId} onChange={e => setImageId(e.target.value)}>{images.map(([id,n]) => <option key={id} value={id}>{id} · {n._meta?.title ?? n.class_type}</option>)}</select></label>
      <label>正向提示词节点<select value={textId} onChange={e => setTextId(e.target.value)}>{texts.map(([id,n]) => <option key={id} value={id}>{id} · {n._meta?.title ?? n.class_type}</option>)}</select></label>
      <button onClick={submit}>提交当前镜头</button>
    </div>}
    {job && !watch && <button onClick={() => setWatch(true)}>查询样片</button>}
    <output>{status}</output>
    {media.map((m, i) => {
      const url = service + "/view?" + new URLSearchParams({ filename: m.filename, subfolder: m.subfolder || "", type: m.type || "output" });
      return /\.(mp4|webm|mov)$/i.test(m.filename) ? <video key={i} controls src={url} /> : <img key={i} src={url} alt={shot.name + " 样片"} />;
    })}
  </details>;
}
