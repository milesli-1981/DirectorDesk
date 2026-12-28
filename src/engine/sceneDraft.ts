import { createBlankState } from "./demoShot";
import { ASSET_PRESETS } from "./assetPresets";
import type { AssetCategory } from "../domain/schema";
import type { ActionKind, CameraFraming, CameraMotionType, EaseCurve } from "../domain/schema";

export const drafts = {
  走廊错身: `演员 阿宁 -0.55 2.4
演员 小周 0.55 -2.4
布景 左墙 -2.5 0 0.2 10 2.6
布景 右墙 2.5 0 0.2 10 2.6
走位 阿宁 0 2.8 -0.55 -0.9
走位 小周 0 4.6 0.55 2.4
注视 阿宁 小周 3.2 6
镜头 跟拍 阿宁 0 3.2 跟随 中景 35
镜头 反打 阿宁 3.2 6 过肩 近景 50 小周`,
  双人对白: `演员 姐姐 -0.8 0
演员 弟弟 0.8 0
注视 姐姐 弟弟 0 8
注视 弟弟 姐姐 0 8
动作 姐姐 说话 0 4
动作 弟弟 说话 4 8
镜头 姐姐开口 姐姐 0 4 过肩 中景 45 弟弟
镜头 弟弟回应 弟弟 4 8 过肩 近景 65 姐姐`,
  产品展示: `布景 展品 0 0 0.8 0.6 1.2
镜头 全貌 展品 0 3 环绕 中景 35
镜头 细节 展品 3 5 推近 特写 70`,
  街口驶过: `车辆 出租车 -5 0
演员 路人 0 3
建筑 商店 1 -5
走位 出租车 0 5 6 0
注视 路人 出租车 0 5
镜头 街口全貌 出租车 0 2 固定 远景 24
镜头 随车 出租车 2 5 跟随 中景 35`,
};

const categories: Record<string, AssetCategory> = { 演员: "human", 车辆: "vehicle", 动物: "animal", 建筑: "building", 家具: "furniture", 植被: "nature", 布景: "prop" };
const motions: Record<string, CameraMotionType> = { 固定: "STATIC", 跟随: "FOLLOW", 环绕: "ORBIT", 推近: "DOLLY", 升高: "CRANE", 过肩: "STATIC" };
const framings: Record<string, CameraFraming> = { 远景: "wide", 中景: "medium", 近景: "close_up", 特写: "extreme_close_up" };
const actions: Record<string, ActionKind> = { 说话: "talk", 挥手: "wave", 指向: "point", 蹲下: "crouch", 坐下: "sit", 站立: "stand", 跑步: "run", 行走: "walk" };

export const draftGrammar = `每行一条，用空格分隔。名字不含空格，先声明对象。时间单位为秒，坐标单位为米。
演员/车辆/动物/建筑/家具/植被 名字 X Z
布景 名字 X Z 宽 深 高
走位 演员或车辆或动物 开始 结束 终点X 终点Z
注视 演员 对象 开始 结束
动作 演员 说话/挥手/指向/蹲下/坐下/站立/跑步/行走 开始 结束
镜头 镜名 对象 开始 结束 固定/跟随/环绕/推近/升高/过肩 远景/中景/近景/特写 焦距 [过肩前景演员]`;

export function compileDraft(source: string) {
  const state = createBlankState();
  state.duration = 0;
  state.showNames = "off";
  const ease: EaseCurve = [0.42, 0, 0.58, 1];
  const colors = ["#60a5fa", "#fb9d53", "#aa86d8", "#62bda5"];
  for (const [index, raw] of source.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    const [command, name, ...args] = raw.trim().split(/\s+/);
    const fail = (message: string): never => { throw new Error(`第 ${index + 1} 行 · ${message}`); };
    const arity = (n: number) => { if (!name || args.length !== n) fail("请核对字段数量和空格"); };
    const num = (i: number) => {
      const n = Number(args[i]);
      if (!Number.isFinite(n)) fail("需要有效数字");
      return n;
    };
    const times = (i: number) => {
      const start = num(i), end = num(i + 1);
      if (start < 0 || end <= start) fail("结束时间须大于开始时间，开始时间须 ≥ 0");
      state.duration = Math.max(state.duration, end);
      return { timeStart: start, timeEnd: end };
    };
    const object = (id: string) => state.objects.find(o => o.id === id) ?? fail(`请先声明对象「${id}」`);
    const actor = (id: string) => {
      const o = object(id);
      if (o.type !== "actor") fail(`「${id}」需要是演员`);
      return o;
    };
    const id = `draft_${index + 1}`;
    if (Object.hasOwn(categories, command)) {
      const preset = ASSET_PRESETS[categories[command]];
      arity(command === "布景" ? 5 : 2);
      if (state.objects.some(o => o.id === name)) fail("对象重名");
      const footprint = command === "布景" ? { w: num(2), d: num(3), h: num(4) } : { ...preset.footprint };
      if (Math.min(footprint.w, footprint.d, footprint.h) <= 0) fail("布景尺寸须大于零");
      state.objects.push({ id: name, type: preset.role === "agent" ? "actor" : "prop", category: preset.category, role: preset.role,
        x: num(0), z: num(1), rotation: 0, footprint, color: command === "演员" ? colors[state.objects.length % colors.length] : preset.color });
    } else if (command === "走位") {
      arity(4);
      const o = actor(name), time = times(0);
      const segments = state.segments.filter(s => s.object === name);
      const prev = segments[segments.length - 1];
      if (prev && prev.timeEnd > time.timeStart) fail("同一演员的走位请按时间顺序填写，避免重叠");
      state.segments.push({ id, type: "MOVE", object: name, startX: prev?.endX ?? o.x, startZ: prev?.endZ ?? o.z,
        endX: num(2), endZ: num(3), points: [], ease, ...time });
    } else if (command === "注视") {
      arity(3); actor(name); object(args[0]);
      if (name === args[0]) fail("请选择其他注视对象");
      state.constraints.push({ id, type: "LOOK_AT", subject: name, target: args[0], ...times(1) });
    } else if (command === "动作") {
      arity(3); actor(name);
      if (!Object.hasOwn(actions, args[0])) fail("未知动作");
      state.actions.push({ id, object: name, kind: actions[args[0]], ...times(1) });
    } else if (command === "镜头") {
      const [target, , , motion, framing, , shoulder] = args;
      const ots = motion === "过肩";
      arity(ots ? 7 : 6); object(target);
      if (ots) { actor(shoulder); if (shoulder === target) fail("前景和主体须为不同对象"); }
      if (!Object.hasOwn(motions, motion) || !Object.hasOwn(framings, framing)) fail("请核对运镜和景别");
      const lensMm = num(5);
      if (lensMm <= 0) fail("焦距须大于零");
      const camera = `cam_${index + 1}`;
      state.cameras.push({ id: camera, name, color: "#ae88df", targetId: target, motion: motions[motion], lensMm,
        view: "eye_level", side: motion === "跟随" ? "back" : "front_3_4", framing: framings[framing],
        ...(ots ? { targetType: "OTS", shoulderId: shoulder, otsSide: "R" } : {}) });
      state.cameraMoves.push({ id, camera, type: motions[motion], ease, ...times(1),
        orbitDeg: 90, dollyScale: 0.7, craneHeight: 2 });
    } else fail("未知指令，请参照写法");
  }
  if (!state.cameraMoves.length) throw new Error("至少需要一个镜头");
  return state;
}
