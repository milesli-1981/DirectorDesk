import { useEffect, useMemo, useRef, useState } from "react";
import { compileDraft, draftGrammar, drafts } from "../engine/sceneDraft";
import { sequenceFrame, shotList } from "../engine/shotList";
import { exportMultiCamVideos } from "../engine/videoExport";
import { useDirectorStore } from "../state/directorStore";
import { SamplePanel } from "./SamplePanel";
import { interpretNote } from "../engine/directorNote";

type Page = "镜头台" | "新建场景";
const ratioOptions = ["16:9", "9:16", "2.39:1", "1.85:1", "4:3"] as const;
type Ratio = typeof ratioOptions[number];

function DraftEditor({ created }: { created: () => void }) {
  const [saved] = useState(() => {
    try { return JSON.parse(localStorage.getItem("director-desk:draft") || "{}") ?? {}; }
    catch { return {}; }
  });
  const [name, setName] = useState<string>(typeof saved.name === "string" ? saved.name : "走廊错身");
  const [source, setSource] = useState<string>(typeof saved.source === "string" ? saved.source : drafts.走廊错身);
  const [ratio, setRatio] = useState<Ratio>(ratioOptions.includes(saved.ratio) ? saved.ratio : "16:9");
  const [brief, setBrief] = useState<string>(typeof saved.brief === "string" ? saved.brief : "");
  useEffect(() => {
    try { localStorage.setItem("director-desk:draft", JSON.stringify({ name, source, ratio, brief })); }
    catch { /* 浏览器存储不可用时仍可在本次会话内编辑。 */ }
  }, [name, source, ratio, brief]);
  const [model, setModel] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const result = useMemo(() => {
    try { return { scene: compileDraft(source) }; }
    catch (e) { return { message: (e as Error).message }; }
  }, [source]);
  async function ollama(generate: boolean) {
    setError(""); setBusy(true);
    const abort = new AbortController();
    controller.current = abort;
    const timeout = setTimeout(() => abort.abort(), 120000);
    try {
      const base = "http://127.0.0.1:11434/api/";
      const response = await fetch(base + (generate ? "chat" : "tags"), {
        signal: abort.signal,
        ...(generate ? { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, stream: false, format: "json", options: { temperature: 0.2 },
            messages: [{ role: "system", content: "将导演描述写成下面格式的可编辑预演。输出 JSON，含 title 和 script 两个字符串。局部修改时保留草稿中其余行。\n" + draftGrammar + "\n示例\n" + drafts.双人对白 },
              { role: "user", content: "当前草稿\n" + source + "\n导演要求\n" + brief }] }) } : {}),
      });
      if (!response.ok) throw new Error("本地模型服务返回 " + response.status);
      const data = await response.json();
      if (generate) {
        const draft = JSON.parse(data.message.content);
        if (typeof draft.script !== "string") throw new Error("模型未返回可编辑脚本");
        compileDraft(draft.script);
        setSource(draft.script);
        if (typeof draft.title === "string" && draft.title.trim()) setName(draft.title.trim());
      } else {
        const names: string[] = data.models.map((m: { name: string }) => m.name);
        if (!names.length) throw new Error("Ollama 中还没有可用模型");
        setModels(names); setModel(names[0]);
      }
    } catch (e) { setError("Ollama · " + ((e as Error).message === "Failed to fetch" ? "无法连接，请检查本机服务和浏览器来源权限。" : (e as Error).message)); }
    finally { clearTimeout(timeout); setBusy(false); }
  }
  return <div className="draft-editor">
    <div className="studio-row">{Object.entries(drafts).map(([title, text]) => <button key={title} disabled={busy} onClick={() => { setSource(text); setName(title); setError(""); }}>{title}</button>)}</div>
    <div className="studio-row"><label>场景名<input value={name} onChange={e => setName(e.target.value)} /></label>
    <label>画幅<select aria-label="画幅" value={ratio} onChange={e => setRatio(e.target.value as Ratio)}>{ratioOptions.map(r => <option key={r}>{r}</option>)}</select></label></div>
    <label>调度脚本<textarea aria-label="调度脚本" disabled={busy} rows={11} spellCheck={false} value={source} onChange={e => setSource(e.target.value)} /></label>
    <details><summary>查看脚本写法</summary><pre>{draftGrammar}</pre></details>
    <details><summary>用本机 Ollama 从描述起草或修改</summary>
      <div className="studio-row"><button disabled={busy} onClick={() => ollama(false)}>连接本机模型</button>
      {models.length > 0 && <select aria-label="本机模型" value={model} onChange={e => setModel(e.target.value)}>{models.map(m => <option key={m}>{m}</option>)}</select>}</div>
      <textarea aria-label="导演描述" placeholder="例如：把第二镜改成缓慢推近，人物走位保持原样" value={brief} onChange={e => setBrief(e.target.value)} />
      <button disabled={busy || !model || !brief.trim()} onClick={() => ollama(true)}>{busy ? "处理中…" : "生成调度草稿"}</button>
      {error && <p role="alert">{error}</p>}
    </details>
    <div className="studio-row"><button className="studio-primary" disabled={!result.scene || !name.trim() || busy} onClick={() => {
      if (result.scene) { useDirectorStore.getState().addScene({ ...result.scene, aspectRatio: ratio }, name.trim()); created(); }
    }}>创建为新场景</button><span role="status">{result.scene ? result.scene.cameraMoves.length + " 镜 · " + result.scene.duration + " 秒" : result.message}</span></div>
  </div>;
}

export function DirectorStudio({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const scene = useDirectorStore(s => s.state);
  const title = useDirectorStore(s => s.manifest.order.find(t => t.id === s.manifest.activeSceneId)?.name);
  const shots = useMemo(() => shotList(scene), [scene]);
  const [page, setPage] = useState<Page>(shots.length ? "镜头台" : "新建场景");
  const [selectedId, setSelectedId] = useState("");
  const selected = shots.find(s => s.id === selectedId) ?? shots[0];
  const [preview, setPreview] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [status, setStatus] = useState("");
  const [playingName, setPlayingName] = useState("");
  const [beat, setBeat] = useState("");
  const [instruction, setInstruction] = useState("");
  const canUndo = useDirectorStore(s => s.past.length > 0);
  useEffect(() => {
    dialog.current?.showModal();
    useDirectorStore.getState().setPlaying(false);
  }, []);
  useEffect(() => {
    if (!preview || !shots.length) return;
    const { currentTime, activeCameraId, viewMode } = useDirectorStore.getState();
    let raf = 0;
    const start = performance.now();
    function tick(now: number) {
      const frame = sequenceFrame(shots, (now - start) / 1000);
      if (!frame) { setPreview(false); return; }
      setPlayingName(frame.shot.name);
      useDirectorStore.setState({ viewMode: "camera", activeCameraId: frame.shot.cameraId, currentTime: frame.time });
      raf = requestAnimationFrame(tick);
    }
    tick(start);
    return () => { cancelAnimationFrame(raf); useDirectorStore.setState({ currentTime, activeCameraId, viewMode }); };
  }, [preview, shots]);

  const beats = [
    ...scene.constraints.map(c => ({ ...c, label: c.subject + (c.type === "LOOK_AT" ? " 注视 " : " 跟随 ") + c.target, apply: useDirectorStore.getState().setConstraintTime })),
    ...scene.actions.map(a => ({ ...a, label: a.object + " · " + a.kind, apply: useDirectorStore.getState().setActionTime })),
  ];
  const selectedBeat = beats.find(b => b.id === beat) ?? beats[0];
  function reorder(direction: number) {
    const order = shots.map(s => s.id);
    const i = order.indexOf(selected.id), j = i + direction;
    if (j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    setSelectedId(selected.id);
    useDirectorStore.getState().setShotOrder(order);
  }
  async function deliver(sequence: boolean) {
    setRendering(true); setStatus("准备导出…");
    try {
      await exportMultiCamVideos({ packageShots: !sequence, sequence, onProgress: setStatus });
      setStatus(sequence ? "连剪预演已导出" : "镜头包已导出");
    } catch (e) { setStatus((e as Error).message); }
    finally { setRendering(false); }
  }
  return <dialog aria-label="导演工作台" ref={dialog} className={"director-studio" + (preview ? " studio-playing" : "")}
    onCancel={e => { e.preventDefault(); if (preview) setPreview(false); else if (!rendering) close(); }}
    onKeyDown={e => e.stopPropagation()}>
    {preview ? <div className="studio-row"><strong>{playingName}</strong><button onClick={() => setPreview(false)}>结束连播</button></div> : <>
      <div className="studio-heading"><h2>{title || "场景"}</h2><button onClick={close} disabled={rendering} aria-label="关闭导演工作台">关闭</button></div>
      <fieldset disabled={rendering}><nav className="studio-row">{(["镜头台", "新建场景"] as const).map(p => <button key={p} aria-pressed={page === p} onClick={() => setPage(p)}>{p}</button>)}</nav>
      {page === "新建场景" ? <DraftEditor created={() => { setPage("镜头台"); setSelectedId(""); setStatus(""); }} /> :
        <>{shots.length ? <>
          <div className="shot-cards">{shots.map((s, i) => <button key={s.id} aria-pressed={s.id === selected.id} onClick={() => setSelectedId(s.id)}>
            <b>{String(i + 1).padStart(2, "0")}　{s.name}</b><span>{s.start}–{s.end} s</span><small>{s.description}</small></button>)}</div>
          <div className="studio-row"><button disabled={selected.id === shots[0].id} onClick={() => reorder(-1)}>前移一镜</button>
          <button disabled={selected.id === shots.at(-1)?.id} onClick={() => reorder(1)}>后移一镜</button>
          <button onClick={() => { const st = useDirectorStore.getState(); st.selectCamera(selected.cameraId); st.selectItem(selected.id); st.setTime(selected.start); st.setActiveCamera(selected.cameraId); st.setViewMode("camera"); close(); }}>在时间轴编辑</button></div>
          <label>逐镜生成说明<textarea key={selected.id + "|" + selected.note} defaultValue={selected.note} placeholder={selected.description} onBlur={e => {
            if (e.target.value !== selected.note) useDirectorStore.getState().patchCameraMove(selected.id, { note: e.target.value });
          }} /></label>
          <form className="studio-row" onSubmit={e => {
            e.preventDefault();
            try {
              const edit = interpretNote(instruction, selected, scene);
              const store = useDirectorStore.getState();
              if (edit.kind === "camera") store.patchCameraMove(edit.id, edit.patch);
              else store.setConstraintTime(edit.id, edit.start, edit.end);
              setStatus("已应用 · " + instruction); setInstruction("");
            } catch (err) { setStatus((err as Error).message); }
          }}>
            <label>局部修改<input aria-label="局部修改" placeholder="改成近景 / 50mm / 阿宁回头晚半秒" value={instruction} onChange={e => setInstruction(e.target.value)} /></label>
            <button type="submit" disabled={!instruction.trim()}>应用修改</button>
            <button type="button" disabled={!canUndo} onClick={() => { useDirectorStore.getState().undo(); setStatus("已撤销"); }}>撤销</button>
          </form>
          {selectedBeat && <details><summary>微调表演时点</summary><div className="studio-row"><select aria-label="表演片段" value={selectedBeat.id} onChange={e => setBeat(e.target.value)}>
            {beats.map(b => <option key={b.id} value={b.id}>{b.label} · {b.timeStart}–{b.timeEnd}s</option>)}</select>
            {[-0.5, 0.5].map(delta => <button key={delta} disabled={selectedBeat.timeStart + delta < 0 || selectedBeat.timeStart + delta >= selectedBeat.timeEnd} onClick={() => selectedBeat.apply(selectedBeat.id, selectedBeat.timeStart + delta, selectedBeat.timeEnd)}>{delta > 0 ? "晚半秒开始" : "早半秒开始"}</button>)}</div></details>}
          <SamplePanel shot={selected} lock={setRendering} />
          <div className="studio-row"><button className="studio-primary" onClick={() => setPreview(true)}>按顺序连播</button><button onClick={() => deliver(true)}>导出连剪视频</button><button onClick={() => deliver(false)}>导出镜头包 ZIP</button>
          <span>{shots.length} 镜 · 合计 {Number(shots.reduce((n,s) => n + s.end - s.start, 0).toFixed(2))} 秒</span></div>
        </> : <p>在时间轴添加相机片段，或从「新建场景」选择模板起戏。</p>}</>}
      </fieldset><output aria-live="polite">{status}</output>
    </>}
  </dialog>;
}
