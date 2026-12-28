/**
 * 生成 scene_examples/慢动作环绕.json —— 最小可验证场景。
 *
 * 跑法：npm run -s gen:slow
 *
 * ## 规格
 *
 *   1. 一个人往前跑
 *   2. 前 2s 正常速度，镜头跟随
 *   3. 2s 后进入子弹时间，人物动作变慢
 *   4. 同一台镜头此时做环绕
 *
 * 场景里**只有**：一个人 + 一台相机。没有子弹、没有墙、没有第二台相机。
 *
 * ## 两条时间轴，这是理解本场景的全部
 *
 *   导演时间  0 ─── 2 ────────────── 8.5 ──── 10s
 *             正常   │  慢动作（0.15x） │ 恢复
 *                     ↘               ↙
 *   层内时间  0 ─── 2 ────────────── 3.1 ──── 3.3s
 *
 * 人物段写在**层内轴**上。前 2 秒（流速 1x）他按正常跑速前进，进入慢动作后
 * 层内时间推进变慢，人物**保持奔跑状态**但位移变成 1/6.7 —— 这就是"动作变慢"。
 *
 * ## 为什么是 0.15x 而不是 0.05x
 *
 * 0.05x 下人物 6.5 秒只挪 0.8m，视觉上就是**定格**。电影里的子弹时间是
 * "时间被拖慢，人还在动"——0.15x 让位移仍然可辨（≈1.0m/s），
 * 观众能看出"他在慢跑"，而不是"他被冻住了"。
 *
 * ## 人物姿态为什么不会在慢动作里丢失
 *
 * 动作片段（`run`）与段住在**同一条层内时间轴**上。`actionPoseAt` 内部
 * 会先把导演时间换算成层内时间再查片段，所以慢动作里 `run` 片段仍然生效 ——
 * 人物保持奔跑姿态，只是慢。之前用导演时间查片段导致片段整条失效、
 * 人物在慢动作里变成站立，这是一个已修的真实 bug（见 actionPose.ts）。
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ActionClip,
  CameraMove,
  CameraObject,
  DirectorObject,
  DirectorState,
  MoveSegment,
} from "../src/domain/schema.ts";
import { buildBulletTimeStratum, DEFAULT_BULLET_PRESET } from "../src/engine/bulletTime.ts";
import { stratumLocalTime, stratumRateAt } from "../src/engine/timeMap.ts";
import { objectPosition } from "../src/engine/solver.ts";
import { solveCamera } from "../src/engine/cameraSolver.ts";
import { contentEndTime } from "../src/engine/timeline.ts";
import { actionPoseAt } from "../src/engine/actionPose.ts";

const SCENE_ID = "SCN_SLOW_ORBIT";

const NORMAL_END = 2; // 规格：2s 后进入子弹时间
const FREEZE_SECONDS = 6.5; // 慢动作窗口长度（导演时间）
const END = 10; // 全片时长（留一点恢复期）
const RUN_SPEED = 3.2; // 现实跑速
/**
 * 慢动作流速。
 *
 * 0.15x 时人物 6.5 秒挪 2.3m —— 能看出在动，但不够"慢"。调到 **0.08x**：
 * 世界速度 0.26 m/s，6.5 秒挪 1.7m，明显是"极慢地跑"而不是"定格"。
 *
 * 下界是 0.05x（更慢就真的读成定格了，人在画面上完全不动）。
 * 注意 `run` 姿态由**层内速度**决定，所以再慢也仍然保持跑步姿态 ——
 * 慢动作里姿态被换掉是另一个 bug（见actionPose.ts），与倍率无关。
 */
const SLOW_SCALE = 0.08;

const AT = NORMAL_END;
const PRESET = {
  ...DEFAULT_BULLET_PRESET,
  scale: SLOW_SCALE,
  label: "慢动作环绕",
};

function buildScene(): DirectorState {
  const stratum = buildBulletTimeStratum(PRESET, AT, FREEZE_SECONDS);
  const totalLocal = stratumLocalTime(stratum, END);
  const span = totalLocal * RUN_SPEED;

  const objects: DirectorObject[] = [
    {
      id: "RUNNER",
      type: "actor",
      category: "human",
      role: "agent",
      x: -span / 2,
      z: 0,
      rotation: 0,
      footprint: { w: 0.6, d: 0.6, h: 1.8 },
      color: "#67a7ff",
      name: "跑的人",
      stratumId: stratum.id,
    },
  ];

  const segments: MoveSegment[] = [
    {
      id: "SEG_RUN",
      object: "RUNNER",
      type: "MOVE",
      startX: -span / 2,
      startZ: 0,
      endX: span / 2,
      endZ: 0,
      points: [],
      timeStart: 0,
      timeEnd: totalLocal, // 层内秒
      ease: [0, 0, 1, 1],
    },
  ];

  const actions: ActionClip[] = [
    { id: "ACT_RUN", object: "RUNNER", timeStart: 0, timeEnd: totalLocal, kind: "run" },
  ];

  const camera: CameraObject = {
    id: "CAM_MAIN",
    name: "CAM 主镜",
    color: "#c792ea",
    targetId: "RUNNER",
    framing: "medium",
    view: "chest",
    side: "side",
    lensMm: 50,
    motion: "FOLLOW",
  };

  const cameraMoves: CameraMove[] = [
    {
      id: "MOV_FOLLOW",
      camera: "CAM_MAIN",
      type: "FOLLOW",
      targetId: "RUNNER",
      timeStart: 0,
      timeEnd: AT,
      orbitDeg: 0,
      dollyScale: 1,
      craneHeight: 0,
      ease: [0, 0, 1, 1],
    },
    {
      id: "MOV_ORBIT",
      camera: "CAM_MAIN",
      type: "ORBIT",
      targetId: "RUNNER",
      timeStart: AT,
      timeEnd: END,
      orbitDeg: 180,
      dollyScale: 1,
      craneHeight: 0,
      ease: [0, 0, 1, 1],
    },
  ];

  const state: DirectorState = {
    revision: 1,
    duration: END,
    aspectRatio: "16:9",
    timeScale: 1,
    strata: [stratum],
    objects,
    segments,
    handoffs: [],
    constraints: [],
    cameras: [camera],
    cameraMoves,
    cameraJunctions: [],
    actions,
    groups: [],
    worldMode: "terrain",
  };
  state.duration = Math.max(state.duration, contentEndTime(state));
  return state;
}

// ════════════════════════════════════════════════════════════════
// 自检：逐条验证规格（含"慢动作里人物仍在动、且保持奔跑姿态"）。
// ════════════════════════════════════════════════════════════════
const scene = buildScene();
const stratum = scene.strata![0];
const problems: string[] = [];

/** 人物在 [a,b] 区间的平均速度（m/s，导演时间口径）。 */
const speed = (a: number, b: number) => {
  const p = objectPosition(scene, "RUNNER", a);
  const q = objectPosition(scene, "RUNNER", b);
  return Math.hypot(q.x - p.x, q.z - p.z) / (b - a);
};
/** 相机在 [a,b] 区间走过的路径长度（m）。 */
const camPath = (a: number, b: number) => {
  let sum = 0;
  let prev = solveCamera(scene, "CAM_MAIN", a);
  for (let t = a + 0.05; t <= b; t += 0.05) {
    const cur = solveCamera(scene, "CAM_MAIN", t);
    if (prev && cur) {
      sum += Math.hypot(
        cur.position[0] - prev.position[0],
        cur.position[1] - prev.position[1],
        cur.position[2] - prev.position[2],
      );
    }
    prev = cur;
  }
  return sum;
};
/** 某时刻的步态（run / walk / …）—— 用来验证"慢动作里保持奔跑"。 */
const gaitAt = (t: number) => actionPoseAt(scene, "RUNNER", t).gait;

if (scene.timeScale !== 1) problems.push(`timeScale=${scene.timeScale}，必须 1`);
if (scene.objects.length !== 1) problems.push(`应只有 1 个人，实有 ${scene.objects.length}`);
if (!scene.objects[0].stratumId) problems.push("人没挂时间层");
if (scene.cameraMoves.length !== 2) problems.push(`应有 2 段运镜，实有 ${scene.cameraMoves.length}`);

// 规格 ②：前 2s 正常跑速
const vNormal = speed(0.3, 1.9);
if (Math.abs(vNormal - RUN_SPEED) > 0.25) {
  problems.push(`前 2s 速度 ${vNormal.toFixed(2)} m/s，应≈${RUN_SPEED}`);
}
// 规格 ③：慢动作里速度明显下降但不静止
const vSlow = speed(AT + 0.4, AT + FREEZE_SECONDS - 0.3);
if (vSlow >= vNormal * 0.5) problems.push(`慢动作期速度 ${vSlow.toFixed(2)} m/s，没有明显变慢`);
if (vSlow < 0.15) problems.push(`慢动作期速度 ${vSlow.toFixed(3)} m/s 太慢，会读成"定格"而不是"慢动作"`);
const slowRatio = vNormal / Math.max(vSlow, 1e-9);
if (Math.abs(slowRatio - 1 / SLOW_SCALE) > 1.5) {
  problems.push(`速度比 ${slowRatio.toFixed(1)}，应≈${(1 / SLOW_SCALE).toFixed(1)}（= 1/流速）`);
}

// 规格 ③ 关键：慢动作里**保持奔跑姿态**（run 片段不能失效）。
// 这是最关键的判据 —— 倍率再低也只是"更慢"，不该影响姿态。
// （0.05x 之所以读成定格，根因是姿态被换掉+ 位移太小两件事叠加，不是倍率本身。）
const gaitNormal = gaitAt(1.0);
const gaitSlow = gaitAt(AT + 2.0);
if (gaitNormal !== "run") problems.push(`正常期步态是 ${gaitNormal}，应为 run`);
if (gaitSlow !== "run") {
  problems.push(`慢动作期步态变成 ${gaitSlow}，应保持 run —— 姿态被换掉就不是子弹时间了`);
}

// 规格 ②④：两段运镜都真的动了
if (camPath(0.3, 1.9) < 1) problems.push("前 2s 相机没动（跟随失效）");
if (camPath(AT + 0.4, END - 0.5) < 4) problems.push("环绕段相机位移太小");
if (contentEndTime(scene) > scene.duration + 1e-6) problems.push("片长装不下内容");

if (problems.length) {
  console.error("✗ 自检未通过，不写盘：");
  for (const p of problems) console.error("   · " + p);
  process.exit(1);
}

const out = resolve(process.cwd(), "scene_examples/慢动作环绕.json");
writeFileSync(
  out,
  JSON.stringify(
    {
      manifest: { name: "最小示例", order: [{ id: SCENE_ID, name: "慢动作环绕" }], activeSceneId: SCENE_ID },
      scenes: { [SCENE_ID]: scene },
    },
    null,
    2,
  ) + "\n",
  "utf8",
);

const f2 = (v: number) => v.toFixed(2);
console.log("✓ 已写出 " + out);
console.log(`  片长      ${scene.duration}s`);
console.log(`  0~${AT}s      人物 ${f2(vNormal)} m/s  步态 ${gaitNormal}  相机跟随 ${f2(camPath(0.3, 1.9))}m`);
console.log(`  ${AT}~${f2(AT + FREEZE_SECONDS)}s  人物 ${f2(vSlow)} m/s  步态 ${gaitSlow}  相机环绕 ${f2(camPath(AT + 0.4, END - 0.5))}m`);
console.log(`  速度差    ${f2(slowRatio)} 倍   步态保持 run ✓`);
console.log(`  流速      前 ${stratumRateAt(stratum, 0.5)}x → 慢动作 ${stratumRateAt(stratum, AT + 0.5)}x → 末 ${stratumRateAt(stratum, END - 0.1)}x`);
