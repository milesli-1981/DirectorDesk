import type { DirectorState } from "../domain/schema";

const motionNames: Record<string, string> = { STATIC: "固定", FOLLOW: "跟拍", ORBIT: "环绕", DOLLY: "推拉", CRANE: "升降", DRONE: "航拍", PATH: "路径运镜" };
const framingNames: Record<string, string> = { extreme_wide: "大远景", wide: "远景", medium: "中景", close_up: "近景", extreme_close_up: "特写", two_shot: "双人镜头" };

export function shotList(scene: DirectorState) {
  const order = new Map((scene.shotOrder ?? []).map((id, index) => [id, index]));
  const rank = (id: string) => order.get(id) ?? Infinity;
  const cameras = new Map(scene.cameras.map(c => [c.id, c]));
  const names = new Map(scene.objects.map(o => [o.id, o.name || o.id]));
  return scene.cameraMoves.slice()
    .sort((a, b) => rank(a.id) - rank(b.id) || a.timeStart - b.timeStart)
    .flatMap(move => {
      const cam = cameras.get(move.camera);
      if (!cam || !Number.isFinite(move.timeStart) || !Number.isFinite(move.timeEnd) || move.timeStart < 0 || move.timeEnd <= move.timeStart) return [];
      const target = move.targetId || cam.targetId;
      const lens = move.lensMm ?? cam.lensMm;
      const framing = move.framing ?? cam.framing;
      const shotType = move.targetType ?? cam.targetType;
      const subject = shotType === "GROUP" ? "群体" : names.get(target) ?? target;
      const description = [subject, framingNames[framing] ?? framing, shotType === "OTS" && "过肩", motionNames[move.type] ?? move.type, lens + "mm"].filter(Boolean).join(" · ");
      return [{ id: move.id, cameraId: cam.id, name: cam.name || cam.id, start: move.timeStart, end: move.timeEnd,
        description, note: move.note ?? "", prompt: [description, move.note?.trim()].filter(Boolean).join("。") }];
    });
}
export type Shot = ReturnType<typeof shotList>[number];

/** 把成片时间换算成源场景时间。镜头采用左闭右开区间。 */
export function sequenceFrame(shots: Shot[], elapsed: number) {
  for (const shot of shots) {
    const length = shot.end - shot.start;
    if (elapsed < length) return { shot, time: shot.start + elapsed };
    elapsed -= length;
  }
  return null;
}
