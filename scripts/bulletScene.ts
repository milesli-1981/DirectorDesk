import {
  ActionClip,
  CameraMove,
  CameraObject,
  DirectorObject,
  DirectorState,
  MoveSegment,
} from "../src/domain/schema.ts";
import {
  BULLET_STRATUM_ID,
  DEFAULT_BULLET_PRESET,
  buildBulletSegment,
  buildBulletTimeStratum,
} from "../src/engine/bulletTime.ts";
import { stratumLocalTime } from "../src/engine/timeMap.ts";
import type { TimeStratum } from "../src/domain/schema.ts";
import { contentEndTime } from "../src/engine/timeline.ts";

/**
 * 「子弹时间」示例场景 —— 按一句定义重建：
 *
 * > **世界的时间被冻住，但相机还在自由移动。**
 *
 * ## 上一版错在哪
 *
 * 上一版用 `timeScale = 0.12`（全局总闸）压慢整帧，于是**摄影机也跟着慢了 12 倍**，
 * 整段读成"一个慢镜头"。更糟的是，为了让人物与子弹的速度差看得见，我把两台相机
 * 都设成了 `STATIC` —— **等于亲手把"相机自由移动"这半边删掉了**。
 * 电影里那记标志性的镜头，恰恰是"相机在动、子弹不动"造成的。
 *
 * ## 这一版的结构
 *
 * ```text
 *   世界（人物 / 子弹 / 场景）  →  挂在 BULLET_TIME 层（0.05x）⇒ 冻住
 *   相机 + 运镜                  →  不挂层，走导演时间（1x）  ⇒ 自由运动
 * ```
 *
 * 只需要**一件**事：把世界挂进慢层。相机天然在层外 —— 这是数据模型给的好处，
 * `CameraObject` 根本没有 `stratumId` 字段，"相机不会被冻住"是结构保证而非约定。
 *
 * 冻住这件事**不需要任何后期**：直接看就成立 —— 人几乎不动、镜头在绕着他跑。
 * 后期（边缘拖影）只负责给相机运动补一层快门感。
 */

/** 缓入斜坡起点（导演时间）：先让观众看清现实，再被打断。 */
const AT = 0.15;
const END = 9;

/**
 * 冻结窗口的**导演时间**长度：8 秒里世界几乎不动，相机照常绕 175°。
 *
 * 这是与「段窗口」**分开**的量 —— 之前两者被绑在一起，导致人物段被填成
 * 层内 14.5 m/s（正常跑速的 4.5 倍），于是一切都退化成慢镜头。详见
 * `buildBulletTimeStratum` 的 `freezeSeconds` 参数注释。
 */
const FREEZE_SECONDS = 8;

/** 人物的现实跑速。层内速度按它填，世界速度 = 3.2 × 冻结期流速。 */
const RUN_SPEED = 3.2;

/**
 * 子弹横穿的层内速度：21 m/s。
 *
 * 远低于真实弹速（300~900 m/s），这是**艺术化**的：它让子弹在整个冻结窗口里
 * **匀速**缓缓横穿，而不是 0.4 秒内飞完然后凝在终点一动不动。
 * Matrix 里观众看到的正是"子弹悬在半空慢慢挪"。
 */
const BULLET_LOCAL_SPEED = 21;

/**
 * 冻结期在**层内轴**上实际占多长 —— 段窗口必须等于它，子弹与人物才会正好在冻结
 * 结束时走完。
 *
 * **不能**用 `FREEZE_SECONDS × 0.05` 去估（会得到 0.4）：缓入斜坡期间流速从 1x
 * 往下掉，层内时间推进得飞快，0.15s→0.27s 这一小段就吃掉 0.197 层内秒。
 * 真实值是 **0.25 层内秒**（= 8s 导演时间，其中前 0.27s 以高速推进）。
 *
 * 用错这个值的后果很具体：按 0.4 填，子弹在导演 4.3s 就飞完了，
 * 后面 3.7 秒的冻结期画面里一颗子弹都没有（实测过）。
 */
function localSpanOfFreeze(stratum: TimeStratum): number {
  return stratumLocalTime(stratum, AT + FREEZE_SECONDS) - stratumLocalTime(stratum, AT);
}

/**
 * 预设 = 默认配方。`flightSeconds` 在这里只影响"若不显式给 freezeSeconds 时
 * 反推冻结窗口"那条老路径；冻结窗口由 `freezeSeconds` 直接指定。
 */
const PRESET = {
  ...DEFAULT_BULLET_PRESET,
  label: "子弹时间（世界冻结 · 相机自由）",
};

function human(id: string, x: number, z: number, name: string, color: string): DirectorObject {
  return {
    id,
    type: "actor",
    category: "human",
    role: "agent",
    x,
    z,
    rotation: 0,
    footprint: { w: 0.6, d: 0.6, h: 1.8 },
    color,
    name,
    // **关键**：人物在慢层上。他在层内跑（3.2 m/s），世界里只走 0.16 m/s ——
    // "几乎冻住但确实在动"，而不是一尊完全静止的雕像。
    stratumId: BULLET_STRATUM_ID,
  };
}

function bullet(id: string, x: number, z: number): DirectorObject {
  return {
    id,
    type: "actor",
    category: "projectile",
    role: "agent",
    x,
    z,
    rotation: 0,
    footprint: { w: 0.08, d: 0.5, h: 0.08 },
    color: "#ffd166",
    name: id === "BUL_01" ? "子弹 A" : id === "BUL_02" ? "子弹 B" : "子弹 C",
    stratumId: BULLET_STRATUM_ID,
    // 齐胸高度**不在这里** —— 它是段的属性（`cruiseY`），见下面 buildBulletSegment 的最后一个参数。
    // 写在对象的 `baseY` 上会被忽略：有段时高度由路径决定，子弹会一路贴着地皮走。
  };
}

function wall(
  id: string,
  x: number,
  z: number,
  w: number,
  d: number,
  h: number,
  name: string,
): DirectorObject {
  return {
    id,
    type: "landmark",
    category: "building",
    role: "set",
    x,
    z,
    rotation: 0,
    footprint: { w, d, h },
    color: "#9aa7b5",
    name,
    // 场景也在慢层上。**数值上是空操作** —— set 的渲染位置与时间无关 ——
    // 但写上是为了把"这个世界整体冻住"说清楚，而不是靠"反正 set 不动"。
    stratumId: BULLET_STRATUM_ID,
  };
}

function leg(
  id: string,
  object: string,
  from: { x: number; z: number },
  to: { x: number; z: number },
  timeStart: number,
  timeEnd: number,
): MoveSegment {
  return {
    id,
    object,
    type: "MOVE",
    startX: from.x,
    startZ: from.z,
    endX: to.x,
    endZ: to.z,
    points: [],
    timeStart,
    timeEnd,
    ease: [0.42, 0, 0.58, 1],
  };
}

/**
 * 相机。**不挂任何层** —— `CameraObject` 没有 `stratumId` 字段，所以相机永远走导演时间。
 * "相机不会被冻住"是结构上的保证，不靠谁记得别写错。
 */
function cam(
  id: string,
  name: string,
  targetId: string,
  framing: CameraObject["framing"],
  lensMm: number,
  motion: CameraObject["motion"],
): CameraObject {
  return { id, name, color: "#c792ea", targetId, framing, view: "chest", side: "side", lensMm, motion };
}

function buildScene(): DirectorState {
  const stratum = buildBulletTimeStratum(PRESET, AT, FREEZE_SECONDS);

  // 冻结期在层内轴上实际占多长。段窗口取这个值 ⇒ 人物与子弹**正好在冻结结束时走完**，
  // 不会提前消失（按 `FREEZE_SECONDS × 0.05` 估会得到 0.4 而非真实的 0.25，
  // 子弹会在导演 4.3s 就飞完，后面 3.7 秒画面里一颗都没有）。
  const localSpan = localSpanOfFreeze(stratum);
  const walkSpan = localSpan * RUN_SPEED; //  ≈ 0.25 × 3.2 = 0.8m
  const bulletSpan = localSpan * BULLET_LOCAL_SPEED; // ≈ 0.25 × 21  = 5.25m

  const objects = [
    human("M17", -4.2, 0, "走过的人", "#67a7ff"),
    // 三颗子弹齐胸横穿。它们与人物**同在慢层**，所以人物与弹丸在导演时间上
    // 几乎同时凝住 —— 这才是"世界冻住"（而不是"只有子弹慢"）。
    bullet("BUL_01", 4.2, -0.45),
    bullet("BUL_02", 4.8, 0),
    bullet("BUL_03", 5.4, 0.45),
    wall("BLD_N", 0, 9, 30, 4, 9, "北墙"),
    wall("BLD_S", 0, -9, 30, 4, 9, "南墙"),
    wall("BLD_END", 11, 0, 4, 18, 9, "尽头的墙"),
  ];

  const segments: MoveSegment[] = [
    // 人物：层内速度 = 现实跑速 3.2 m/s，层内窗口 = 冻结期对应的 0.4 层内秒
    // ⇒ 8 秒的冻结期里他只走 1.28m。**几乎冻住，但确实在动** ——
    // 这是这一版与"慢镜头"的全部区别所在。
    leg("SEG_M17", "M17", { x: -4.2, z: 0 }, { x: -4.2 + walkSpan, z: 0 }, 0, localSpan),
    // 子弹：层内 21 m/s ⇒ 横穿 5.25m，正好匀速走完整个冻结窗口。
    buildBulletSegment("BUL_01", { x: 4.2, z: -0.45 }, { x: 4.2 - bulletSpan, z: -0.45 }, localSpan, 1.2),
    buildBulletSegment("BUL_02", { x: 4.8, z: 0 }, { x: 4.8 - bulletSpan + 0.6, z: 0 }, localSpan, 1.34),
    buildBulletSegment("BUL_03", { x: 5.4, z: 0.45 }, { x: 5.4 - bulletSpan + 1.2, z: 0.45 }, localSpan, 1.08),
  ];

  const cameras: CameraObject[] = [
    // 主镜：**大角度环绕**。冻结的段落里相机照常绕着人物跑 —— 这就是那一记镜头。
    cam("CAM_ORBIT", "CAM 环绕（主镜）", "M17", "medium", 50, "ORBIT"),
    // 升降镜：一边升一边绕，给出竖直方向的视差。
    cam("CAM_CRANE", "CAM 升降", "M17", "wide", 35, "CRANE"),
    // 固定镜：**对照用**。同一个冻住的世界，相机不动 ⇒ 没有拖影、没有任何相对运动。
    // 切到它再切回主镜，就知道那层拖影与角度感是**相机运动**给的，不是冻出来的。
    cam("CAM_LOCK", "CAM 固定（对照）", "M17", "medium", 50, "STATIC"),
  ];

  const cameraMoves: CameraMove[] = [
    // 一镜到底的环绕：270° / 9s = 30°/s（¾ 圈，经典环绕镜头）。
    // 取 270° 而不是更小的角度，是因为这一版的核心对比是**相机动 vs 世界不动**：
    // 环绕 12m 对人物 0.84m，比值 14 倍。角度越大，"相机在自由运动"这一半越硬。
    {
      id: "MOV_ORBIT",
      camera: "CAM_ORBIT",
      type: "ORBIT",
      targetId: "M17",
      timeStart: 0,
      timeEnd: END,
      orbitDeg: 270,
      dollyScale: 1,
      craneHeight: 0,
      // 线性：子弹时间的运镜要匀速。缓动会造出"快—慢—快"，那是在演调度，不是在演时间。
      ease: [0, 0, 1, 1],
    },
    {
      id: "MOV_CRANE",
      camera: "CAM_CRANE",
      type: "CRANE",
      targetId: "M17",
      timeStart: 0,
      timeEnd: END,
      orbitDeg: 55,
      dollyScale: 1,
      craneHeight: 7.5,
      ease: [0, 0, 1, 1],
    },
    {
      id: "MOV_LOCK",
      camera: "CAM_LOCK",
      type: "STATIC",
      targetId: "M17",
      timeStart: 0,
      timeEnd: END,
      orbitDeg: 0,
      dollyScale: 1,
      craneHeight: 0,
      ease: [0, 0, 1, 1],
    },
  ];

  const state: DirectorState = {
    revision: 1,
    duration: END,
    aspectRatio: "2.39:1",
    // **必须是 1**：全局总闸一旦不是 1，摄影机也跟着慢，"相机自由运动"就没了。
    // 「时间处理」那种"整帧压慢"是另一条路，不能用在这里。
    timeScale: 1,
    strata: [stratum],
    objects,
    segments,
    handoffs: [],
    constraints: [],
    cameras,
    cameraMoves,
    cameraJunctions: [],
    actions: [
      // 动作片段与段一样住在**层内轴**：只覆盖冻结期会用到的那 0.4 层内秒，
      // 否则 `contentEndTime` 会按层内轴把它算成导演 80 秒。
      { id: "M17_RUN", object: "M17", timeStart: 0, timeEnd: localSpan, kind: "run" } as ActionClip,
    ],
    groups: [],
    worldMode: "terrain",
  };
  state.duration = Math.max(state.duration, contentEndTime(state));
  return state;
}

export default buildScene;
export { AT, END, PRESET };

/** 具名导出，供 `check-3d` 的 [40] 组直接引用（避免测试里另写一份场景而与示例漂移）。 */
export function bulletDemoScene(): DirectorState {
  return buildScene();
}