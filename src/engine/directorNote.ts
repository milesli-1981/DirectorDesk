import type { DirectorState } from "../domain/schema";
import type { CameraMove } from "../domain/schema";
import type { Shot } from "./shotList";

export type NoteEdit =
  | { kind: "camera"; id: string; patch: Partial<CameraMove> }
  | { kind: "look"; id: string; start: number; end: number };

export function interpretNote(text: string, shot: Shot, scene: DirectorState): NoteEdit {
  const value = text.trim().replace(/[。！!]+$/, "").replace(/\s+/g, "");
  const lens = value.match(/^(?:当前镜头|这镜|焦距)?(?:焦距)?(?:改成|改为|换成|用)?(\d+(?:\.\d+)?)(?:mm|毫米)$/i);
  if (lens) {
    const mm = Number(lens[1]);
    if (mm < 8 || mm > 300) throw new Error("焦距范围为 8–300 mm");
    return { kind: "camera", id: shot.id, patch: { lensMm: mm } };
  }
  const frame = value.match(/^(?:当前镜头|这镜)?(?:改成|改为|换成)?(远景|中景|近景|特写)$/);
  if (frame) {
    const frames = { 远景: "wide", 中景: "medium", 近景: "close_up", 特写: "extreme_close_up" } as const;
    return { kind: "camera", id: shot.id, patch: { framing: frames[frame[1] as keyof typeof frames] } };
  }
  const timing = value.match(/^(.+?)(?:的)?(?:回头|注视)(提前|推迟|晚|早)(半|\d+(?:\.\d+)?)秒$/);
  if (timing) {
    const actors = scene.objects.filter(o => o.name === timing[1] || o.id === timing[1]);
    const looks = scene.constraints.filter(c => c.type === "LOOK_AT" && actors.some(a => a.id === c.subject));
    if (looks.length !== 1) throw new Error("请在「微调表演时点」选择具体的注视片段");
    const c = looks[0];
    const amount = timing[3] === "半" ? 0.5 : Number(timing[3]);
    const start = c.timeStart + (/早|提前/.test(timing[2]) ? -amount : amount);
    if (start < 0 || start >= c.timeEnd) throw new Error("改后的开始时点超出了片段范围");
    return { kind: "look", id: c.id, start, end: c.timeEnd };
  }
  throw new Error("支持修改当前镜头的焦距、景别，以及指定演员的注视开始时间");
}
