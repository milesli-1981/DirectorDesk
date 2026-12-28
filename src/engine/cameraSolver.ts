import {
  aspectValue,
  CameraFraming,
  CameraKey,
  CameraMove,
  CameraObject,
  CameraSide,
  CameraView,
  DirectorObject,
  DirectorState,
  CameraStyle,
  OtsSide,
  CameraTargetType,
  STYLE_PRESETS,
  StyleParams,
  Vec3,
} from "../domain/schema";
import {
  CAMERA_CHANNELS,
  CameraChannel,
  ChannelPoint,
  channelVal,
  curveVal,
  normalizeEase,
} from "./ease";
import { baseHeading, objectFacing, objectPosition, travelHeading } from "./solver";
import { sampleCamPath } from "./cameraPath";
import { objectBottom, objectTop, standingHeightFor, supportUnder } from "./ground";
import { locomotionOf } from "./locomotion";
import { airborneLiftAt, arcActive, activeSegmentAt, pathHeightAt } from "./pathHeight";

export interface ResolvedCamera {
  position: Vec3;
  target: Vec3;
  lensMm: number;
  /** 基于 24mm 片门高度的垂直 FOV（画幅内）。 */
  fovDeg: number;
  /** 荷兰角：画面滚转角度（度），正值顺时针。 */
  roll: number;
  /** 命中该时刻的运镜片段。 */
  move?: CameraMove;
}

const FRAMING_DISTANCE: Record<CameraFraming, number> = {
  extreme_wide: 18,
  wide: 10,
  medium: 6,
  two_shot: 8.5,
  close_up: 3.2,
  extreme_close_up: 1.4,
};

// 取景距离只由「景别」决定，与镜头焦距无关：换镜头即真实变焦——长焦主体变大、背景压缩，
// 广角主体变小、容纳更多环境，符合摄影直觉。只有 DOLLY_ZOOM 段会用 distanceScale 同步补偿
// 距离（镜头拉长 + 距离拉远），从而「主体大小不变、只变透视」，实现希区柯克式变焦。
function framingDistance(framing: CameraFraming, distanceScale = 1): number {
  return FRAMING_DISTANCE[framing] * distanceScale;
}

/**
 * 各「视角 View」的**名义俯仰角**（度，负 = 仰拍 / 机位低于注视点）。
 *
 * ## 为什么是角度，而不是绝对高度
 *
 * 这里原本是一张**高度**表（`VIEW_HEIGHT`：ground 0.35 / low 0.9 / chest 1.35 /
 * eye_level 1.7 / high 4.5，单位米）。高度是个"半成品"：人看画面时判断的是**俯仰角**，
 * 而 `角度 = atan((机位高 − 注视点高) / 水平距离)` —— 于是同一档随景别剧烈漂移：
 *
 * | | extCU（1.4m） | extWide（18m） |
 * |---|---|---|
 * | `high` | **+65°**（近乎俯拍） | +9°（略高） |
 * | `ground` / `low` / `chest` / `eye_level` | −41° / −25° / −8° / +6° | −4° / −2° / −1° / +1° |
 *
 * 也就是说：**远景下那四档只差 1~5°，看着一模一样；而 `high` 在特写里根本不是"高机位"
 * 而是俯拍。** 选项名与画面因此对不上 —— 这是把 View 换成角度的直接原因。
 *
 * 角度取值的依据：支点取 `锚线 + CAMERA_EYE_REF(1.7)`，在**最常用的 `medium`（6m）**上，
 * 这一组角度换算出的机位高度**几乎逐值复现旧设计**（ground 0.45 / low 0.87 / chest 1.39 /
 * eye_level 1.70 / high 4.70，旧值 0.35 / 0.9 / 1.35 / 1.7 / 4.5）—— 于是"换语义"的冲击
 * 集中在**远景与特写**，而那正是旧语义出错的地方（旧 `high` 在特写里陡到 +65°，
 * 名义 +30° 才是"高机位"该有的角度）。
 *
 * `overhead` 是唯一无法复现旧值的：旧式子 `高 = 景别距离 + 4` 意味着机位比"景别距离"还远，
 * 而本模型里**机位到注视点的距离恒等于景别距离**，所以最高只能到 `支点 + 距离`
 * （6m 处 7.6m，旧值 10m）。它两边都是近似正俯视，观感差别很小。
 */
export const VIEW_PITCH_DEG: Record<CameraView, number> = {
  ground: -12,
  low: -8,
  chest: -3,
  eye_level: 0,
  high: 30,
  // 近似正俯视：水平距离只剩 cos80° ≈ 0.17 倍，机位几乎在正上方。
  overhead: 80,
};

/** 低机位不得低于目标脚下地面（米）：`ground` 在长焦远景下按角度推算会钻到地下。 */
const VIEW_GROUND_FLOOR = 0.05;

/**
 * 由「视角 + 景别」算机位的**水平距离与高度**（高度相对注视点）。
 *
 * 两条式子合起来保证两件事同时成立：
 * - **水平 = d·cosθ、高度 = 注视点 + d·sinθ** ⇒ 俯仰角恰为 θ，**与景别无关**；
 * - 机位到注视点的**距离恒等于景别距离 d** ⇒ 选 High 不会顺带把主体缩小
 *   （旧做法只给高度、水平距离固定，实际机位到主体的距离会变大、构图跟着变）。
 *
 * **唯一的破例：地面下限。** 长焦远景 + 强仰角在物理上做不到（`ground` 在 18m 外按 −12°
 * 推算要站到地下 2m 去）。因此机位不得低于目标脚下地面 + `VIEW_GROUND_FLOOR`；被抬平时
 * 实际角度比名义值平缓 —— 这是物理约束，不是 bug（远景本来就不可能有强仰角）。
 *
 * @param distance 景别距离（米，含 dolly 补偿）
 * @param pivotY   眼平参照高度（世界米）= 锚线 + `CAMERA_EYE_REF` —— 角度以它为支点
 * @param floorY   目标脚下地面（世界米），低机位的地面下限
 */
function viewPlacement(
  view: CameraView,
  distance: number,
  pivotY: number,
  floorY: number,
): { horizontal: number; height: number } {
  const rad = (VIEW_PITCH_DEG[view] * Math.PI) / 180;
  return {
    horizontal: distance * Math.cos(rad),
    height: Math.max(floorY + VIEW_GROUND_FLOOR, pivotY + distance * Math.sin(rad)),
  };
}

/* ------------------------------------------------- 相机体系相对化（Phase 6） */

/**
 * 演员的**视线高度**（相对脚下，米）。这是"人"这个参照系里唯一一个需要对齐的绝对量：
 * POV 的主观视线、OTS 的前景肩高，都用它。
 */
export const ACTOR_EYE_HEIGHT = 1.55;

/**
 * 机位仰角的**眼平参照高度**（米）：机位挂在这个高度上就算"平视"（`eye_level = 0°`）。
 *
 * 与 `ACTOR_EYE_HEIGHT`（1.55，主体的**视线** —— "看哪儿"）是两件事：这里是**机位**的参照
 * —— "多高算与眼平"。取 1.7 是为了与既有设计对齐（旧 `VIEW_HEIGHT.eye_level` 就是 1.7），
 * 于是换成角度语义之后：**`eye_level` 的机位高度与旧设计逐值相同**，`chest` / `low` / `high`
 * 也在最常用的 `medium` 上几乎复现旧值（对照见 `VIEW_PITCH_DEG`）。
 *
 * **必须叠加在"锚线"上**（`锚线 + CAMERA_EYE_REF`）：锚线含跳跃弧线，跟拍跳起来的人时
 * 支点才会跟着抬。若改用 `focusPoint`（"地面 + 视高"、**不含**弧线），跟拍会当场断掉 ——
 * §29 钉的正是这条，本次改动的第一版就是这么挂的。
 */
export const CAMERA_EYE_REF = 1.7;

/**
 * 相机体系必须**相对地面高程派生**，而不是用绝对世界米数。
 *
 * ## 为什么
 *
 * 在 Phase 5 之前，世界上唯一的"地面"就是 `y = 0`，于是当时用一张**绝对米数表**
 * （旧的 `VIEW_HEIGHT`）是对的。
 * 有了地形 / 平台之后，`actor + 胸高` 这件事在平地与 3m 平台上不再等价：
 *
 * | 情形 | 绝对高度（旧） | 相对高度（新） |
 * |---|---|---|
 * | 演员站在 3m 平台上，chest 跟拍 | 机位 y = 3 + 1.35 = **4.35** | 同 |
 * | 演员站在 3m 平台**下方**的地面上，chest | 机位 y = 0 + 2.1 = **2.1** ✅ | 同 |
 * | 演员站在 3m 平台上，`locale: "local"` 场景（平台自身在 y=0） | —— | 3 + 1.35 = 4.35 |
 *
 * 真正会坏的是"地面本身不是 0"的场景 —— 例如整个场景被抬高、或目标站在高台上而
 * 相机按平地高度摆放（机位埋进平台里）。相对化之后，**机位高度 = 目标脚下地面 + 视高**，
 * 平地上 `ground === 0` ⇒ 与扩展前逐值一致。
 *
 * ## 三条硬约束
 *
 * 1. **视角是角度，不是高度**（2026-09-16 语义变更，**取代**了原来那条"planar 逐值不变"）：
 *    机位高度由 `viewPlacement(view, 景别距离, 注视点, 地面)` 按**名义俯仰角**给出，
 *    理由与取舍写在 `VIEW_PITCH_DEG` 上。**代价是明确的**：所有已有场景的机位都会重算
 *    （planar 也一样 —— 这条旧不变式是有意放弃的，不是被弄坏了）。§28 的守卫也随之从
 *    "等于旧的绝对米数"换成"实际俯仰角 = 名义角"。
 * 2. **纯函数**：只读 `state.objects` / `state.segments`（红线 10）。相机每帧可能被防抖
 *    采样十几次，这里绝不能有任何缓存外的状态。
 * 3. **与渲染同源**：站在地面上的对象用 `standingHeightFor`（渲染走的就是这条，
 *    `WorldView` 的 set / agent 落位），跳跃中的对象用 `pathHeightAt`（`pathHeight.ts` 是
 *    高度的唯一权威，红线 9）。各写各的就会出现"相机按地面跟、人却跳到了半空"。
 */

/**
 * 对象**脚下地面**的高度（不含它自己正在跳的弧线）。
 *
 * `movingOnly = true` 时对非 agent（set 资产 / 相机）直接用它的 `baseY ?? 0` ——
 * set 本来就不"站"在别的东西上，`standingHeightFor` 对它也没意义。
 */
function groundElevationOf(
  state: DirectorState,
  object: DirectorObject | undefined,
  x: number,
  z: number,
  time: number,
  movingOnly = false,
): number {
  if (!object) return 0;
  if (movingOnly && object.role === "set") return object.baseY ?? 0;
  return standingHeightFor(state, object, x, z);
}

/**
 * 对象此刻的**实际高度**（含跳跃 / 落差弧线，含台阶 y 低通）。
 *
 * 注意：它**不再**与 `groundElevationOf` 的差等于离地量 —— 台阶 y 低通把地面本身
 * 抹平了，身体贴的是"被抹平的地面"。判离地一律走 `airborneLiftAt`。
 */
function bodyHeightOf(
  state: DirectorState,
  object: DirectorObject | undefined,
  x: number,
  z: number,
  time: number,
): number {
  if (!object) return 0;
  if (object.role === "set") return object.baseY ?? 0;
  return pathHeightAt(state, object, x, z, time);
}

/**
 * 锚线 / 注视点 / 视线高度共用的「脚下地面」。
 *
 * **无弧线时必须用台阶 y 低通后的地面**（= `bodyHeightOf` = `pathHeightAt` 那条）：
 * 机位平滑了而瞄准点没平滑，两者就会错拍 —— 镜头在每级台阶处先仰后俯
 * （实测一帧 ~2.7°，比完全不平滑还难看；§32 把这条钉成了不变量）。
 *
 * 有弧线时沿用**瞬时**地面：跳跃的既有语义是「机位跟着人飞、注视点留在落地高度」。
 */
function anchoredGroundOf(
  state: DirectorState,
  object: DirectorObject | undefined,
  x: number,
  z: number,
  time: number,
): number {
  if (!object) return 0;
  if (object.role === "set") return object.baseY ?? 0;
  const seg = activeSegmentAt(state, object.id, time);
  if (seg && arcActive(state, seg)) return groundElevationOf(state, object, x, z, time);
  return bodyHeightOf(state, object, x, z, time);
}

/** 该对象站在这里时的**视线高度**（世界米）：脚下地面 + 演员眼高。 */
export function eyeHeightOf(
  state: DirectorState,
  objectId: string,
  time: number,
  x?: number,
  z?: number,
): number {
  const object = state.objects.find((o) => o.id === objectId);
  const p = x === undefined || z === undefined ? objectPosition(state, objectId, time) : null;
  const px = x ?? p!.x;
  const pz = z ?? p!.z;
  return anchoredGroundOf(state, object, px, pz, time) + ACTOR_EYE_HEIGHT;
}

/**
 * 机位高度的**基准线**：目标脚下地面 + 它的离地量（跳跃 / 落差）。
 *
 * 这是「机位挂在目标的哪个高度上」的唯一出处：站在地上时等于脚下地面，
 * 跳跃中等于弧线高度（机位跟着一起飞）。`followJumpHeight === false` 时改用
 * `cameraAnchorHeight` 把离地量抹掉 —— 见 §10 方案 b。
 */
function anchorLineOf(
  state: DirectorState,
  object: DirectorObject | undefined,
  x: number,
  z: number,
  time: number,
): number {
  if (!object) return 0;
  if (object.role === "set") return object.baseY ?? 0;
  return bodyHeightOf(state, object, x, z, time);
}

/* ------------------------------------------------- 跟跳防抖（Phase 6 / 03 §10 方案 b） */

/** 判"离地"的容差（米）：1cm 以内算站在地上，避免浮点噪声把每一帧都判成离地。 */
const AIRBORNE_EPS = 0.01;

/**
 * 在 `[lo, hi]` 内二分定位"从贴地转为离地"的**那一刻**（返回贴地侧端点）。
 *
 * 二分而不是解析求解：判据是 `pathHeightAt`（弧线 / 瞬时对齐 / 落差三种来源的合并），
 * 没有闭式反函数；而它是时间的纯函数，二分 8 步就够准（区间 0.125s → ≈0.5ms）。
 *
 * 返回**贴地侧**端点。调用方只拿它去查"那一刻脚下的地面"，但取贴地侧仍有意义：
 * 离地侧那一刻的地面查询可能已经跨到"下一层"（走出平台边缘的落差弧线尤其如此），
 * 贴地侧才稳定地落在起跳平台上。
 */
function findTakeoff(
  state: DirectorState,
  object: DirectorObject,
  x: number,
  z: number,
  lo: number,
  hi: number,
): number {
  // 端点 x/z 用「当前时刻的真实位置」近似：起跳前后水平位移通常远小于判高所需精度，
  // 而这里只用来定"哪一层是地面"，微小水平误差不会跨层。
  const air = (t: number) => airborneLiftAt(state, object, x, z, t);
  if (air(lo) > AIRBORNE_EPS) return lo;
  if (air(hi) <= AIRBORNE_EPS) return hi;
  let grounded = lo;
  let airborne = hi;
  for (let i = 0; i < 8; i += 1) {
    const m = (grounded + airborne) / 2;
    if (air(m) > AIRBORNE_EPS) airborne = m;
    else grounded = m;
  }
  return grounded;
}

/**
 * 跟拍目标的**相机高度锚线**（世界米）。
 *
 * - `followJumpHeight !== false`（默认）：返回目标此刻的**实际高度**（含跳跃弧线）→
 *   相机跟着人上下，与扩展前逐值一致。
 * - `followJumpHeight === false`：返回**起跳高度**。于是上下坡照跟（步行不离地，
 *   起跳点在每一点上都等于当时的地面），但**离地期间锁在同一水平面上** ——
 *   人跳出画框又落回来，而不是镜头跟着弹。
 *
 * 两条边界必须显式说明：
 * 1. **锁的是"起跳高度"，不是"这一段的最高点"。** 起跳高度由二分定位到离地前一帧，
 *    因此下坡起跳取的是坡上那个点，人跳得再高也不改变锚线。
 * 2. **整段跳跃都在空中时（`air(lo) > 0`），锚线 = 段首高度**，即"从那一刻的高度平飞过去"，
 *    而不是回落。这是刻意的：没有可用的起跳点，就不该凭空编一个。
 */
export function cameraAnchorHeight(
  state: DirectorState,
  objectId: string,
  time: number,
  x: number,
  z: number,
  followJumpHeight: boolean,
): number {
  const object = state.objects.find((o) => o.id === objectId);
  if (!object) return 0;
  if (object.role === "set") return object.baseY ?? 0;
  const actual = bodyHeightOf(state, object, x, z, time);
  if (followJumpHeight) return actual;
  if (airborneLiftAt(state, object, x, z, time) <= AIRBORNE_EPS) return actual;

  // 往前找离地瞬间：先粗扫（1/8 秒）定位到最后一个贴地的采样点，再二分收紧。
  //
  // 粗扫步长是"最大跳跃窗口"的一半量级即可 —— 但**不能**用它直接当二分区间：
  // 抛物线的起飞初速很大（apex 1.5 / 半程 1s → 起步约 6 m/s），一步 0.125s 内人就升了
  // 0.75m，区间宽直接决定二分误差的上界。所以这里分两段：
  //   ① 粗扫只负责找到"某个还贴地的时刻 t"；
  //   ② 再以 [t, t + step] 为区间二分到 ~0.5ms，误差落到毫米级。
  const step = 0.125;
  for (let t = time - step; t >= -1e-6; t -= step) {
    const air = airborneLiftAt(state, object, x, z, t);
    if (air <= AIRBORNE_EPS) {
      const takeoff = findTakeoff(state, object, x, z, t, Math.min(t + step, time));
      // 返回**起跳点脚下的地面**，而不是 `bodyHeightOf(takeoff)`。
      //
      // 差别只有毫米级，但方向很重要：`findTakeoff` 二分到的是"离地量首次超过
      // `AIRBORNE_EPS (1cm)` 的那一刻"，那一刻 `bodyHeightOf` 天然比地面高约 1cm
      // （抛物线上 `apex·4s` 在起点是线性的，1cm 的离地量对应约 3ms）。
      // 拿它当锚线，等于把"人还站在地上的高度"往上抬了 1cm；而"起跳高度"在语义上
      // 就是**他起跳时站的那个面**。下坡起跳时这个面取的是坡上那一点（因为 `takeoff`
      // 在坡上），这正是「锁在起跳高度」的原义。
      return groundElevationOf(state, object, x, z, takeoff);
    }
    if (t <= 0) break;
  }
  // 整段都在空中 / 找不到起跳点：锁在**段首高度**（"从那一刻的高度平飞过去"），
  // 不凭空编一个地面高程出来 —— 那会让机位在跳跃中途莫名下坠。
  return bodyHeightOf(state, object, x, z, 0);
}

function focusPoint(state: DirectorState, targetId: string, time: number): Vec3 {
  const object = state.objects.find((item) => item.id === targetId);
  const position = objectPosition(state, targetId, time);
  const ground = anchoredGroundOf(state, object, position.x, position.z, time);
  // 演员注视点 = 脚下地面 + 视线高度；其余主体取"脚下 + 1m"（原语义 1，现在相对地面）。
  const height = object?.type === "actor" ? ground + ACTOR_EYE_HEIGHT : ground + 1;
  return [position.x, height, position.z];
}

/** 场景中心（所有对象的质心），供 LOCATION 固定环境机位作锚点。 */
function sceneCenter(state: DirectorState): Vec3 {
  if (!state.objects.length) return [0, 1.3, 0];
  const cx = state.objects.reduce((sum, object) => sum + object.x, 0) / state.objects.length;
  const cz = state.objects.reduce((sum, object) => sum + object.z, 0) / state.objects.length;
  // 注视点取质心处的**地面高程 + 1.3**：LOCATION 锚在场景重心上，而不是钉在世界原点的高度上。
  // 用 +∞ 起点 / maxStep = 0 = "此处最高的可站立面"，与 `restingHeightAt` 同义（不排除任何对象）。
  const ground = supportUnder(state, cx, cz, Number.POSITIVE_INFINITY, 0).y;
  return [cx, ground + 1.3, cz];
}

/** 队伍脚下的地面高程：取所有成员**脚下地面**的最大值（整队站上平台时镜头跟着上）。 */
function groupGroundOf(
  state: DirectorState,
  memberIds: string[],
  time: number,
  fallbackX: number,
  fallbackZ: number,
): number {
  let best = -Infinity;
  for (const id of memberIds) {
    const object = state.objects.find((o) => o.id === id);
    if (!object) continue;
    const p = objectPosition(state, id, time);
    best = Math.max(best, anchoredGroundOf(state, object, p.x, p.z, time));
  }
  if (best > -Infinity) return best;
  return supportUnder(state, fallbackX, fallbackZ, Number.POSITIVE_INFINITY, 0).y;
}

/** 无人机平台相对基准机位叠加的基础飞行高度（米）。 */
const DRONE_BASE_ALTITUDE = 6;

/** 相对目标朝向的机位方位角：0 = 正前方，180 = 正后方。 */
const SIDE_ANGLE: Record<CameraSide, number> = {
  front: 0,
  front_3_4: 45,
  side: 90,
  back_3_4: 135,
  back: 180,
};

const SENSOR_HEIGHT_MM = 24;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function lensFovDeg(lensMm: number): number {
  return (2 * Math.atan(SENSOR_HEIGHT_MM / (2 * lensMm)) * 180) / Math.PI;
}

export function activeCameraMove(
  state: DirectorState,
  cameraId: string,
  time: number,
): CameraMove | undefined {
  // 各相机运镜段相互独立、互不重叠，因此覆盖当前时间的那一条即生效。
  const covering = state.cameraMoves.find(
    move => move.camera === cameraId && time >= move.timeStart && time < move.timeEnd,
  );
  // 相邻片段共用切点时，首帧取新片段。独立片段的最后一帧仍保留末姿。
  return covering ?? state.cameraMoves.find(move => move.camera === cameraId && time === move.timeEnd);
}

/** 解析当前生效的稳定方式（风格轴）：段级覆盖 > 相机默认 > 旧场景 motion:"HANDHELD" 兼容 > 默认锁定。 */
function styleOf(camera: CameraObject, options: Placement): CameraStyle {
  return options.style ?? camera.style ?? (camera.motion === "HANDHELD" ? "handheld" : "locked");
}

/** 无人机机位自带云台增稳，稳定方式恒为「无抖动」，忽略 style 选择（避免「无人机 + 手持」矛盾组合）。 */
function shakePreset(camera: CameraObject, style: CameraStyle): StyleParams {
  return camera.kind === "drone" ? STYLE_PRESETS.locked : STYLE_PRESETS[style];
}

/** 风格轴带来的滚转漂移（度），叠加到相机 roll 上（位置抖动在 placeCamera 内处理）。 */
function styleRollDrift(sp: StyleParams, time: number): number {
  return sp.rollDrift ? Math.sin(time * (sp.rollFreq + 0.7) + 0.5) * sp.rollDrift : 0;
}

/**
 * 绕机位把注视方向按 pan（绕世界 Y）/ tilt（绕相机右轴）旋转，返回新的注视点。
 * placeCamera 的 PAN/TILT 与 PATH 段的关键帧扫视共用这套几何，避免两处各写一份。
 */
function aimWithPanTilt(position: Vec3, target: Vec3, panDeg: number, tiltDeg: number): Vec3 {
  if (!panDeg && !tiltDeg) return target;
  const ox = position[0];
  const oy = position[1];
  const oz = position[2];
  let dx = target[0] - ox;
  let dy = target[1] - oy;
  let dz = target[2] - oz;
  const dist = Math.hypot(dx, dy, dz) || 1;
  dx /= dist;
  dy /= dist;
  dz /= dist;
  if (panDeg) {
    const a = (panDeg * Math.PI) / 180;
    const c = Math.cos(a);
    const s = Math.sin(a);
    const nx = dx * c + dz * s;
    const nz = -dx * s + dz * c;
    dx = nx;
    dz = nz;
  }
  if (tiltDeg) {
    // 绕相机「右轴」做真正的俯仰：右轴 = normalize(d × up)，与 d 正交且单位化，
    // 旋转用 Rodrigues（k⊥d 时 d' = d·cos + (k×d)·sin），保证视线长度不变、只改俯仰。
    const a = (tiltDeg * Math.PI) / 180;
    const c = Math.cos(a);
    const s = Math.sin(a);
    const h = Math.hypot(dx, dz);
    if (h > 1e-4) {
      const crossX = (-dx * dy) / h;
      const crossY = h;
      const crossZ = (-dz * dy) / h;
      const nx = dx * c + crossX * s;
      const ny = dy * c + crossY * s;
      const nz = dz * c + crossZ * s;
      dx = nx;
      dy = ny;
      dz = nz;
    }
  }
  return [ox + dx * dist, oy + dy * dist, oz + dz * dist];
}

interface Placement {
  targetId?: string;
  /** OTS：本段所越过的前景演员。 */
  shoulderId?: string;
  /** OTS：越过前景演员的哪一侧肩膀。 */
  otsSide?: OtsSide;
  /** OTS：错位量（主体偏离画面中心的比例）。 */
  otsOffset?: number;
  /** 取景关系（为空则沿用相机级 targetType）；为 OTS 时启用过肩。 */
  targetType?: CameraTargetType;
  orbitDeg?: number;
  distanceScale?: number;
  craneHeight?: number;
  /** PAN：原地水平旋转角度（度）。 */
  panDeg?: number;
  /** TILT：原地俯仰角度（度）。 */
  tiltDeg?: number;
  /** TRUCK：横向平移距离（米，正负=左右）。 */
  truckDist?: number;
  /** 风格轴：稳定方式覆盖（为空沿用相机默认）。 */
  style?: CameraStyle;
  /** 段级覆盖（framing/view/side/lens），为空沿用 CameraObject 默认。 */
  framing?: CameraFraming;
  view?: CameraView;
  side?: CameraSide;
  lensMm?: number;
}

/** 基础机位：由「目标 + 方位 + 景别 + 绕飞/推拉/升降」反推（不含 PAN/TILT/TRUCK/HANDHELD）。 */
function placeStandard(
  state: DirectorState,
  camera: CameraObject,
  options: Placement,
  framing: CameraFraming,
  view: CameraView,
  side: CameraSide,
  target: Vec3,
  facing: number,
  droneLift: number,
  altitude: number,
  /**
   * 机位高度的**地面基准线**（世界米）= 目标此刻的**实际高度**（含跳跃弧线 / 落差）。
   *
   * 现在它只干两件事：① 低机位的**地面下限**（`viewPlacement` 的 `floorY`）；
   * ② 跳跃中 `lift > 0` ⇒ 下限随人抬升，人飞起来时机位不会留在原地。
   *
   * **机位高度本身不再由它派生** —— 视角已改为**名义俯仰角**，高度由
   * `viewPlacement(view, 景别距离, 支点, lift)` 给出（理由见 `VIEW_PITCH_DEG`）。
   */
  lift = 0,
  /**
   * 俯仰角的**支点高度**（世界米）= 锚线 + `CAMERA_EYE_REF`；不给则退回注视点高度。
   *
   * 为什么不默认用注视点：`focusPoint` 的高度是"**地面** + 视高"，**不含**跳跃弧线；
   * 支点必须锚在**锚线**上（含弧线），跟拍跳动的人时机位才会跟着抬 —— 否则跟拍当场断掉
   * （§29 钉的就是这条）。只有 LOCATION 这种没有主体的情况才直接用注视点。
   */
  pivotY?: number,
): { position: Vec3; target: Vec3 } {
  const distance = framingDistance(framing, options.distanceScale ?? 1);
  const { horizontal, height } = viewPlacement(view, distance, pivotY ?? target[1], lift);
  const yaw = facing + ((SIDE_ANGLE[side] + (options.orbitDeg ?? 0)) * Math.PI) / 180;
  const position: Vec3 = [
    target[0] + Math.sin(yaw) * horizontal,
    // 升降类（Altitude / 升 Crane / Drone 平台）在基准高度上**继续叠加**：它们是作者的
    // 显式意图，会顺带改变实际俯仰角 —— 与"View 的名义角"是两回事，不在这里做补偿。
    height + droneLift + altitude + (options.craneHeight ?? 0),
    target[2] + Math.cos(yaw) * horizontal,
  ];
  return { position, target };
}

function placeCamera(
  state: DirectorState,
  camera: CameraObject,
  time: number,
  options: Placement,
): { position: Vec3; target: Vec3 } {
  const targetId = options.targetId ?? camera.targetId;
  const framing = options.framing ?? camera.framing;
  const view = options.view ?? camera.view;
  const side = options.side ?? camera.side;
  // 段级 targetType 覆盖必须参与分支判定，否则「某段单独设成 GROUP / POV」会被相机级类型盖掉。
  const targetType = options.targetType ?? camera.targetType ?? "OBJECT";
  const droneLift = camera.kind === "drone" ? DRONE_BASE_ALTITUDE : 0;
  const altitude = camera.altitude ?? 0;

  let position: Vec3;
  let target: Vec3;

  // ---- 多参照取景：POV / GROUP ----
  // POV：机位 = 某角色的视线（眼高），看向其朝向正前方。
  if (targetType === "POV" && targetId) {
    const p = objectPosition(state, targetId, time);
    const yaw = (objectFacing(state, targetId, time) * Math.PI) / 180;
    // 眼高走 `anchorLineOf`（脚下地面 + 离地量）+ 演员眼高：站在 3m 平台上的人，
    // 主观视线也该在 3 + 1.55；跳跃中人眼跟着飞，主观镜头才有失重感。
    const anchor = anchorLineOf(state, state.objects.find((o) => o.id === targetId), p.x, p.z, time);
    const eye = anchor + ACTOR_EYE_HEIGHT;
    const look = 6;
    position = [p.x, eye, p.z];
    target = [p.x + Math.sin(yaw) * look, eye, p.z + Math.cos(yaw) * look];
  } else if (targetType === "GROUP") {
    // GROUP：框住一组对象（双人同框 / 群像）；机位锚到群体质心，距离按群体跨度自适应放大。
    // 优先用 camera.groupId 直接引用一个组（成员实时参与取景），否则用 camera.groupIds。
    const groupMemberIds = camera.groupId
      ? (state.groups ?? []).find((g) => g.id === camera.groupId)?.members ?? []
      : (camera.groupIds ?? []);
    const members = groupMemberIds
      .map((id) => state.objects.find((object) => object.id === id))
      .filter((object): object is DirectorObject => !!object)
      .map((object) => objectPosition(state, object.id, time));
    if (members.length) {
      const cx = members.reduce((sum, point) => sum + point.x, 0) / members.length;
      const cz = members.reduce((sum, point) => sum + point.z, 0) / members.length;
      const radius = Math.max(1, ...members.map((point) => Math.hypot(point.x - cx, point.z - cz)));
      const lens = options.lensMm ?? camera.lensMm;
      const vfov = (lensFovDeg(lens) * Math.PI) / 180;
      const hfovH = 2 * Math.atan(Math.tan(vfov / 2) * aspectValue(state.aspectRatio));
      const fitDist = (radius + 2) / Math.tan(hfovH / 2);
      const baseDistance = framingDistance(framing, options.distanceScale ?? 1);
      // 群体跨度可能比景别距离更大，取大者，免得把人框出画外。
      const distance = Math.max(baseDistance, fitDist);
      // 队伍朝向用锚点（members[0]）的行进方向，而非 targetId（可能是组 id，非对象）。
      const anchorId = groupMemberIds[0];
      const facing =
        anchorId && state.objects.some((o) => o.id === anchorId)
          ? baseHeading(state, anchorId, time)
          : objectFacing(state, targetId, time);
      // facing 是弧度、SIDE_ANGLE 是角度，必须各自换算后再相加（不可整体当角度换算）。
      // orbitDeg 与 OBJECT 分支一致地叠加到 yaw 上，否则整队目标无法环绕（关键帧「环绕」/原生 ORBIT 都会失效）。
      const yaw = facing + ((SIDE_ANGLE[side] + (options.orbitDeg ?? 0)) * Math.PI) / 180;
      // 群体注视点相对化：质心处的**地面高程 + 1.3**（一队人马站在同一个平台上时，
      // 机位与注视点一起抬上去，而不是把镜头留在平台下面）。
      const groupGround = groupGroundOf(state, groupMemberIds, time, cx, cz);
      const groupTarget: Vec3 = [cx, groupGround + 1.3, cz];
      // 与 OBJECT 分支**同一套**角度语义（`viewPlacement`）；支点 = 群体注视点。
      // 原来这里给 overhead 单写了一个分支，角度化之后不再需要特例。
      const { horizontal, height } = viewPlacement(view, distance, groupTarget[1], groupGround);
      position = [
        groupTarget[0] + Math.sin(yaw) * horizontal,
        height + droneLift + altitude + (options.craneHeight ?? 0),
        groupTarget[2] + Math.cos(yaw) * horizontal,
      ];
      target = groupTarget;
    } else {
      const t = focusPoint(state, targetId, time);
      // 取景朝向用「行进方向」而非瞬时朝向：后者含编队弹簧 / 绕障让位，会带着镜头乱转。
      const facing = travelHeading(state, targetId, time);
      const obj = state.objects.find((o) => o.id === targetId);
      const anchor = anchorLineOf(state, obj, t[0], t[2], time);
      ({ position, target } = placeStandard(
        state, camera, options, framing, view, side, t, facing, droneLift, altitude,
        anchor, anchor + CAMERA_EYE_REF,
      ));
    }
  } else {
    const isLocation = targetType === "LOCATION";
    const t = isLocation ? sceneCenter(state) : focusPoint(state, targetId, time);
    // 同上：整队方向没变时，绕障的横向让位不该让机位转向。
    const facing = isLocation ? 0 : travelHeading(state, targetId, time);
    // 目标锚线（脚下地面 + 离地量）→ 低机位的**地面下限**；LOCATION 的锚点已含地面，故不重复叠加。
    const targetObject = isLocation ? undefined : state.objects.find((o) => o.id === targetId);
    const anchor = isLocation ? 0 : anchorLineOf(state, targetObject, t[0], t[2], time);
    // 俯仰角的支点 = 锚线 + 眼平参照（跟拍跳起来的人时**跟着一起抬**，§29 钉住）；
    // LOCATION 没有主体，直接用注视点。
    const pivotY = isLocation ? t[1] : anchor + CAMERA_EYE_REF;

    // 过肩镜头（OTS）：机位置于前景演员 A 的斜后方，越过其肩膀拍主体 B。
    // 两人各自移动时机位自动跟随，始终保持过肩关系（肩在前景一侧、不挡住主体）。
    const shoulderId = options.shoulderId ?? camera.shoulderId;
    const effTargetType = options.targetType ?? camera.targetType;
    const isOts =
      effTargetType === "OTS" && !!shoulderId && !!targetId && shoulderId !== targetId;
    if (isOts && shoulderId && targetId && shoulderId !== targetId) {
      const a = objectPosition(state, shoulderId, time);
      const b = objectPosition(state, targetId, time);
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const distAB = Math.hypot(dx, dz);
      if (distAB > 1e-3) {
        const fx = dx / distAB;
        const fz = dz / distAB;
        const rx = -fz;
        const rz = fx;
        const sign: number = (options.otsSide ?? camera.otsSide ?? "R") === "R" ? 1 : -1;
        const back = Math.min(2.4, Math.max(0.95, distAB * 0.38));
        // 横向偏移决定肩在画面里的左右位置；过大会把肩推出画框（50mm 水平半视场约 23°，
        // 旧值 distAB*0.4 让肩偏轴 ~46° 而完全出框）。这里压到 ~0.16 倍间距，
        // 使肩稳定落在画框边缘（约 16° 偏轴），既可见又不挡主体。
        const lateral = Math.min(0.9, Math.max(0.4, distAB * 0.16)) * sign;
        // 过肩机位与注视点都相对「前景演员 A 的锚线」派生：A 站上台阶时，
        // 肩高与镜头一起抬起来，过肩关系才保持得住。
        const shoulderAnchor = anchorLineOf(
          state, state.objects.find((o) => o.id === shoulderId), a.x, a.z, time,
        );
        const eye = shoulderAnchor + ACTOR_EYE_HEIGHT;
        const cx = a.x - fx * back + rx * lateral;
        const cz = a.z - fz * back + rz * lateral;

        const vx = b.x - cx;
        const vz = b.z - cz;
        const vLen = Math.hypot(vx, vz) || 1;
        const rgx = -vz / vLen;
        const rgz = vx / vLen;
        const lens = options.lensMm ?? camera.lensMm;
        const halfWidthTan =
          Math.tan((lensFovDeg(lens) * Math.PI) / 360) * aspectValue(state.aspectRatio);
        const offset = options.otsOffset ?? camera.otsOffset ?? 0.35;
        const shift = -sign * offset * vLen * halfWidthTan;

        position = [cx, eye, cz];
        // 注视点也抬到主体 B 的**锚线高度**（原先写死 1.55，B 在平台上或跳在空中时会看偏）。
        // 注意用 B 的锚线而不是前景 A 的：过肩关系靠机位位置维持，注视点应该盯着主体。
        const tAnchor = anchorLineOf(state, state.objects.find((o) => o.id === targetId), b.x, b.z, time);
        target = [b.x + rgx * shift, tAnchor + ACTOR_EYE_HEIGHT, b.z + rgz * shift];
      } else {
        ({ position, target } = placeStandard(
          state, camera, options, framing, view, side, t, facing, droneLift, altitude, anchor, pivotY,
        ));
      }
    } else {
      ({ position, target } = placeStandard(
        state, camera, options, framing, view, side, t, facing, droneLift, altitude, anchor, pivotY,
      ));
    }
  }

  // ---- 跟跳防抖（03 §10 方案 b）：`followJumpHeight === false` 时，离地期间锁机位高度 ----
  //
  // 做法不是"给机位加低通"（那只是让抖动小一点），而是**把高度锚线整体降回起跳高度**，
  // 于是画面里的人在框内上下飞、镜头纹丝不动 —— 这才是真实跟拍。
  //
  // 只在 OBJECT / OTS 这些"跟某个具体主体"的分支生效：GROUP 是群体构图、
  // POV 是主观视线、LOCATION 是固定环境机位，都不存在"跟跳"这回事。
  const followJump = camera.followJumpHeight !== false;
  if (!followJump && targetId && targetType !== "GROUP" && targetType !== "POV" && targetType !== "LOCATION") {
    const tracked = state.objects.find((o) => o.id === targetId);
    if (tracked) {
      const p = objectPosition(state, targetId, time);
      // 锚线 - 实际高度 = 需要往下压的量。因为相机与注视点都在同一套相对几何里，
      // 把**机位**下压这个量即可（注视点保持在实际高度，镜头于是"仰着看"跳动的人，
      // 正符合"人冲出画框又落回来"的观感）。
      // 两边都走单一出处：`anchorLineOf` 是默认（跟随）时的挂载高度，`cameraAnchorHeight`
      // 是关掉跟随后该用的高度 —— 差就是漏出去的那段离地量。
      const actual = anchorLineOf(state, tracked, p.x, p.z, time);
      const anchor = cameraAnchorHeight(state, targetId, time, p.x, p.z, false);
      const lift = actual - anchor;
      if (lift > AIRBORNE_EPS) position = [position[0], position[1] - lift, position[2]];
    }
  }

  // ---- PAN / TILT / TRUCK：原地旋转 / 横移（相对基础机位）----
  const panDeg = options.panDeg ?? camera.panDeg ?? 0;
  const tiltDeg = options.tiltDeg ?? camera.tiltDeg ?? 0;
  const truckDist = options.truckDist ?? camera.truckDist ?? 0;
  if (panDeg || tiltDeg) {
    target = aimWithPanTilt(position, target, panDeg, tiltDeg);
  }
  if (truckDist) {
    // 沿视线右向量平行横移机位与目标，保持相对几何（= 轨道横移）。
    let fdx = target[0] - position[0];
    let fdz = target[2] - position[2];
    const fl = Math.hypot(fdx, fdz) || 1;
    fdx /= fl;
    fdz /= fl;
    const rx = -fdz;
    const rz = fdx;
    position = [position[0] + rx * truckDist, position[1], position[2] + rz * truckDist];
    target = [target[0] + rx * truckDist, target[1], target[2] + rz * truckDist];
  }

  // ---- 风格轴（Style）：稳定方式 / 手持设备质感 ----
  // 与 motion 正交：motion 是「怎么动」，style 是「什么质感」。locked/drone 无抖动；
  // gimbal 极轻漂浮；handheld 有机微晃 + 滚转漂移；vlog 走拍 bob。滚转漂移在
  // solveCamera/resolveMove 里叠加到 roll，这里只处理位置抖动。
  const style = styleOf(camera, options);
  const sp = shakePreset(camera, style);
  if (sp.shakeAmp > 0 || sp.bobAmp > 0) {
    const a = sp.shakeAmp;
    const jx = Math.sin(time * (sp.shakeFreq + 1.3)) * a + Math.sin(time * (sp.shakeFreq * 0.42 + 3.1)) * a * 0.6;
    const jy = Math.sin(time * (sp.bobFreq + 1.3)) * sp.bobAmp + Math.sin(time * (sp.bobFreq * 0.4)) * sp.bobAmp * 0.4;
    const jz = Math.cos(time * (sp.shakeFreq + 1.4)) * a + Math.sin(time * (sp.shakeFreq * 0.4 + 2.7)) * a * 0.5;
    position = [position[0] + jx, position[1] + jy, position[2] + jz];
  }

  // ---- 相机避障（Phase 6）：机位不许落在遮挡体里 ----
  // 放在风格抖动**之后**：抖动是有意的质感，不该为了让位被吃掉；但也不能让抖动把机位
  // 推进墙里 —— 所以先抖再避让，避让是最后一道闸。
  position = avoidOccluders(state, position, target);

  return { position, target };
}

/* ---------------------------------------------------- 运镜通道 / 关键帧求值 */

/** 机位与盒面之间保留的余量（米）：贴面会把近平面戳进墙里。 */
const CAMERA_SKIN = 0.35;
/** 单个对象最多试几次推出（每次沿一个轴），防止病态几何下死循环。 */
const CAMERA_AVOID_ITERS = 4;

/**
 * 相机避障：把落在**遮挡体内部**的机位推到盒外。
 *
 * ## 为什么是"推出"而不是"绕路"
 *
 * 绕路需要一条 3D 路径规划（还有遮挡变化的时间连续性），复杂度远超收益。
 * 而相机机位被墙挡住时的痛点其实只有一个：**镜头埋进墙里 → 画面全黑 / 花屏**。
 * 把它推到最近的一面外就解决了 90% 的问题，而且：
 *
 * - **纯函数、无状态**：只读 `state.objects` 与传进来的两点（红线 10）；
 * - **时间连续**：机位随目标连续移动 ⇒ 推出方向在盒内各点也分段连续；
 * - **planar 逐值不变**：planar 下 `maxStep = 0` ⇒ 对象都在 `y = 0` 起、身高 ≤ 3，
 *   而贴地的 `ground` 机位（离地 0.05m 起）确实可能落进一个 h=3 的盒子……
 *   —— 所以这里**必须**加 planar 短路，否则会改变现有场景的机位（§30 守卫这条）。
 *
 * 只处理"机位在盒内"，不处理"机位在盒外但视线被挡"：后者是**构图问题**，
 * 由 `OcclusionHighlights` 红框报告给导演，不该由求解器偷偷改机位（与 Phase 5
 * "只报告不干预"的原则一致）。
 */
function avoidOccluders(state: DirectorState, position: Vec3, target: Vec3): Vec3 {
  // planar 短路：此时"遮挡"是 2D 概念（见 9.8 ①），机位高度本来就该按绝对米数走。
  if ((state.worldMode ?? "planar") === "planar") return position;

  let p = position;
  for (let iter = 0; iter < CAMERA_AVOID_ITERS; iter += 1) {
    let moved = false;
    for (const o of state.objects) {
      if (o.role !== "set" || o.occluding === false) continue;
      const box = objectBox3(o);
      if (
        p[0] <= box.minX || p[0] >= box.maxX ||
        p[1] <= box.minY || p[1] >= box.maxY ||
        p[2] <= box.minZ || p[2] >= box.maxZ
      ) {
        continue;
      }
      // 六个面各算"推到面外需要走多远"，取最近的 —— 等价于沿最小穿透轴弹出，
      // 但比"按轴分类"更直接，也自然处理机位从顶面/底面进入的情形。
      // 但朝**注视点**那一侧的面要加罚：从背后穿出去会把主体也甩到镜头后面。
      const toTarget = [target[0] - p[0], target[1] - p[1], target[2] - p[2]];
      const candidates: Array<[number, number, number, number]> = [
        [box.minX - CAMERA_SKIN - p[0], -1, 0, 0],
        [box.maxX + CAMERA_SKIN - p[0], 1, 0, 0],
        [box.minY - CAMERA_SKIN - p[1], 0, -1, 0],
        [box.maxY + CAMERA_SKIN - p[1], 0, 1, 0],
        [box.minZ - CAMERA_SKIN - p[2], 0, 0, -1],
        [box.maxZ + CAMERA_SKIN - p[2], 0, 0, 1],
      ];
      let best: [number, number, number, number] | null = null;
      let bestCost = Infinity;
      for (const c of candidates) {
        const [dist, nx, ny, nz] = c;
        const cost = Math.abs(dist) * (nx * toTarget[0] + ny * toTarget[1] + nz * toTarget[2] < 0 ? 1.6 : 1);
        if (cost < bestCost) {
          bestCost = cost;
          best = c;
        }
      }
      if (!best) continue;
      p = [p[0] + best[0] * best[1], p[1] + best[0] * best[2], p[2] + best[0] * best[3]];
      moved = true;
    }
    if (!moved) break;
  }
  return p;
}

/** `occlusion.objectBox` 的同义实现（避免为一次包含引入循环依赖；两边算法一致，§30 有对拍）。 */
function objectBox3(o: DirectorObject): {
  minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number;
} {
  const hw = o.footprint.w / 2;
  const hd = o.footprint.d / 2;
  return {
    minX: o.x - hw,
    minY: objectBottom(o),
    minZ: o.z - hd,
    maxX: o.x + hw,
    maxY: objectTop(o),
    maxZ: o.z + hd,
  };
}

/** 一条运镜在某时刻的九个可定制通道（关键帧缺省的通道由运镜基元给出）。 */
export interface MoveChannels {
  orbitDeg: number;
  craneHeight: number;
  dollyScale: number;
  panDeg: number;
  tiltDeg: number;
  truckDist: number;
  lensMm: number;
  roll: number;
  otsOffset: number;
}

/** 运镜基元在归一化进度 progress 上的默认通道值（= 没有关键帧时的行为）。 */
function primitiveChannels(move: CameraMove, camera: CameraObject, progress: number): MoveChannels {
  const baseLens = move.lensMm ?? camera.lensMm;
  // 滑动变焦：机位推近的同时焦距等比变化，使主体成像大小不变、只有背景透视发生畸变。
  const isZoom = move.type === "DOLLY_ZOOM";
  const dollyNow =
    move.type === "DOLLY" || isZoom || move.type === "DRONE" ? 1 + (move.dollyScale - 1) * progress : 1;
  return {
    orbitDeg: move.type === "ORBIT" || move.type === "DRONE" ? move.orbitDeg * progress : 0,
    craneHeight: move.type === "CRANE" || move.type === "DRONE" ? move.craneHeight * progress : 0,
    dollyScale: dollyNow,
    panDeg: move.type === "PAN" ? (move.panDeg ?? 0) * progress : 0,
    tiltDeg: move.type === "TILT" ? (move.tiltDeg ?? 0) * progress : 0,
    truckDist: move.type === "TRUCK" ? (move.truckDist ?? 0) * progress : 0,
    lensMm: isZoom ? baseLens * dollyNow : baseLens,
    roll: move.roll ?? camera.roll ?? 0,
    otsOffset: move.otsOffset ?? camera.otsOffset ?? 0.35,
  };
}

/**
 * 把关键帧按通道摊平成「每通道一条曲线」。未定义该通道的帧被跳过。
 *
 * 关键：若某通道的第一个关键帧不在段首，会自动在 t=0 **锚定该通道的基元原值**。
 * 于是「只在中间加一帧」不会把整段（含帧之前）都变成新值，
 * 而是从段首的原值线性过渡到该帧的新值，之后再保持（末帧之后可再加帧打断）。
 */
function buildChannelTracks(move: CameraMove, camera: CameraObject): Map<CameraChannel, ChannelPoint[]> {
  const tracks = new Map<CameraChannel, ChannelPoint[]>();
  const keys = move.keys;
  if (!keys || !keys.length) return tracks;
  const sorted = [...keys].sort((a, b) => a.t - b.t);
  const startPrimitive = primitiveChannels(move, camera, 0);
  for (const channel of CAMERA_CHANNELS) {
    const points: ChannelPoint[] = [];
    for (const key of sorted) {
      const value = key[channel];
      if (typeof value === "number" && Number.isFinite(value)) {
        points.push({ t: key.t, v: value, ease: normalizeEase(key.ease) });
      }
    }
    if (!points.length) continue;
    if (points[0].t > 1e-4) {
      points.unshift({ t: 0, v: startPrimitive[channel], ease: normalizeEase(move.ease) });
    }
    tracks.set(channel, points);
  }
  return tracks;
}

/** 取某通道在归一化时刻 u 的关键帧值；该通道无关键帧则返回 undefined（回落到基元）。 */
function keyedChannel(
  tracks: Map<CameraChannel, ChannelPoint[]>,
  channel: CameraChannel,
  u: number,
): number | undefined {
  const points = tracks.get(channel);
  return points ? channelVal(points, u) : undefined;
}

/**
 * 求某条运镜在某一时刻**实际生效**的通道值（关键帧 > 基元）。
 * 供「插入关键帧时快照当前轨迹」使用，保证插帧不改变画面。
 */
export function moveChannelsAt(
  state: DirectorState,
  cameraId: string,
  move: CameraMove,
  time: number,
): MoveChannels | null {
  const camera = state.cameras.find((item) => item.id === cameraId);
  if (!camera) return null;
  const span = move.timeEnd - move.timeStart || 1;
  const u = clamp((time - move.timeStart) / span, 0, 1);
  const progress = curveVal(normalizeEase(move.ease), move.speedKeys, u);
  const base = primitiveChannels(move, camera, progress);
  const tracks = buildChannelTracks(move, camera);
  const pick = (channel: CameraChannel) => keyedChannel(tracks, channel, u) ?? base[channel];
  return {
    orbitDeg: pick("orbitDeg"),
    craneHeight: pick("craneHeight"),
    dollyScale: pick("dollyScale"),
    panDeg: pick("panDeg"),
    tiltDeg: pick("tiltDeg"),
    truckDist: pick("truckDist"),
    lensMm: pick("lensMm"),
    roll: pick("roll"),
    otsOffset: pick("otsOffset"),
  };
}

/** 解析单条 CameraMove 在某时刻的机位（不含边界插值）。 */
function resolveMove(
  state: DirectorState,
  camera: CameraObject,
  move: CameraMove,
  time: number,
): ResolvedCamera {
  const style = move.style ?? camera.style ?? (camera.motion === "HANDHELD" ? "handheld" : "locked");
  const sp = shakePreset(camera, style);
  const hasKeys = !!move.keys && move.keys.length > 0;

  // PATH：相机沿可编辑 3D 折线运动（不经 placeCamera 反推）。无路径点时退回基础机位，避免崩溃。
  if (move.type === "PATH") {
    const pts = move.pathPoints;
    if (pts && pts.length >= 2) {
      const span = move.timeEnd - move.timeStart || 1;
      const u = clamp((time - move.timeStart) / span, 0, 1);
      const progress = curveVal(normalizeEase(move.ease), move.speedKeys, u);
      const position = sampleCamPath(pts, progress);
      let target: Vec3;
      const tid = move.targetId ?? camera.targetId;
      const yawDeg = move.fixedYawDeg ?? camera.fixedYawDeg;
      const pitchDeg = move.fixedPitchDeg ?? camera.fixedPitchDeg;
      if (tid) {
        target = focusPoint(state, tid, time);
      } else if (yawDeg !== undefined || pitchDeg !== undefined) {
        // 固定朝向（旋转系统）：由「平面方位角 + 立面俯仰角」换算出单位方向向量，机位平移时朝向恒定不变。
        // 约定与全站一致：yaw=0 → +Z，yaw=90 → +X；pitch=0 水平、90 正上、270 正下。
        const yaw = ((yawDeg ?? 0) * Math.PI) / 180;
        const pitch = ((pitchDeg ?? 0) * Math.PI) / 180;
        const cp = Math.cos(pitch);
        const dx = Math.sin(yaw) * cp;
        const dy = Math.sin(pitch);
        const dz = Math.cos(yaw) * cp;
        target = [position[0] + dx, position[1] + dy, position[2] + dz];
      } else {
        // 无目标：朝自身行进方向看，使「自由飞行掠过」时画面朝前、不锁定任何人/物。
        // 用一小段前后采样求切线方向（首尾钳到端点），避免端点退化成零向量导致朝向崩掉。
        const eps = 0.02;
        const pa = sampleCamPath(pts, clamp(progress - eps, 0, 1));
        const pb = sampleCamPath(pts, clamp(progress + eps, 0, 1));
        let tx = pb[0] - pa[0];
        let ty = pb[1] - pa[1];
        let tz = pb[2] - pa[2];
        const tl = Math.hypot(tx, ty, tz) || 1;
        target = [position[0] + tx / tl, position[1] + ty / tl, position[2] + tz / tl];
      }
      const style = move.style ?? camera.style ?? (camera.motion === "HANDHELD" ? "handheld" : "locked");
      const sp = shakePreset(camera, style);
      // PATH 不走 placeCamera 的通道体系；这里补上「焦距 / 荷兰角」两个与轨迹无关的关键帧通道，
      // 让关键帧面板里的它们对 PATH 也生效（orbit/crane/dolly 等与路径语义冲突，不参与）。
      const tracks = buildChannelTracks(move, camera);
      const keyedLens = keyedChannel(tracks, "lensMm", u);
      const keyedRoll = keyedChannel(tracks, "roll", u);
      const outLens = keyedLens ?? move.lensMm ?? camera.lensMm;
      // 关键帧扫视：pan/tilt 通道对 PATH 也生效（固定方向时可一边飞一边摇 / 俯仰）。
      const keyedPan = keyedChannel(tracks, "panDeg", u);
      const keyedTilt = keyedChannel(tracks, "tiltDeg", u);
      target = aimWithPanTilt(position, target, keyedPan ?? 0, keyedTilt ?? 0);
      let pos = position;
      if (sp.shakeAmp > 0 || sp.bobAmp > 0) {
        const a = sp.shakeAmp;
        const jx = Math.sin(time * (sp.shakeFreq + 1.3)) * a + Math.sin(time * (sp.shakeFreq * 0.42 + 3.1)) * a * 0.6;
        const jy = Math.sin(time * (sp.bobFreq + 1.3)) * sp.bobAmp + Math.sin(time * (sp.bobFreq * 0.4)) * sp.bobAmp * 0.4;
        const jz = Math.cos(time * (sp.shakeFreq + 1.4)) * a + Math.sin(time * (sp.shakeFreq * 0.4 + 2.7)) * a * 0.5;
        pos = [position[0] + jx, position[1] + jy, position[2] + jz];
      }
      return {
        position: pos,
        target,
        lensMm: outLens,
        fovDeg: lensFovDeg(outLens),
        roll: (keyedRoll ?? move.roll ?? camera.roll ?? 0) + styleRollDrift(sp, time),
        move,
      };
    }
  }

  if (move.type === "STATIC" && !hasKeys) {
    // 锁死机位：用片段开始时刻的构图，之后不再改变。（打了关键帧则按关键帧动。）
    const base = primitiveChannels(move, camera, 0);
    const { position, target } = placeCamera(state, camera, move.timeStart, {
      targetId: move.targetId,
      targetType: move.targetType,
      shoulderId: move.shoulderId,
      otsSide: move.otsSide,
      otsOffset: base.otsOffset,
      framing: move.framing,
      view: move.view,
      side: move.side,
      lensMm: move.lensMm,
      style,
    });
    return {
      position,
      target,
      lensMm: base.lensMm,
      fovDeg: lensFovDeg(base.lensMm),
      roll: base.roll + styleRollDrift(sp, move.timeStart),
      move,
    };
  }

  const span = move.timeEnd - move.timeStart || 1;
  const u = clamp((time - move.timeStart) / span, 0, 1);
  const progress = curveVal(normalizeEase(move.ease), move.speedKeys, u);

  // 通道 = 关键帧覆盖 ?? 运镜基元：未打帧的通道完全保持原行为，打帧的通道走关键帧曲线。
  const base = primitiveChannels(move, camera, progress);
  const tracks = buildChannelTracks(move, camera);
  const pick = (channel: CameraChannel) => keyedChannel(tracks, channel, u) ?? base[channel];
  const keyedLens = keyedChannel(tracks, "lensMm", u);
  const outLens = keyedLens ?? base.lensMm;

  const { position, target } = placeCamera(state, camera, time, {
    targetId: move.targetId,
    targetType: move.targetType,
    shoulderId: move.shoulderId,
    otsSide: move.otsSide,
    otsOffset: pick("otsOffset"),
    framing: move.framing,
    view: move.view,
    side: move.side,
    // 打帧的焦距同时作用于取景几何；未打帧时沿用原值（保持 DOLLY_ZOOM 的距离补偿不被改写）。
    lensMm: keyedLens ?? move.lensMm,
    orbitDeg: pick("orbitDeg"),
    distanceScale: pick("dollyScale"),
    craneHeight: pick("craneHeight"),
    panDeg: pick("panDeg"),
    tiltDeg: pick("tiltDeg"),
    truckDist: pick("truckDist"),
    style,
  });

  return {
    position,
    target,
    lensMm: outLens,
    fovDeg: lensFovDeg(outLens),
    roll: pick("roll") + styleRollDrift(sp, time),
    move,
  };
}

function lerp3(a: Vec3, b: Vec3, t: number): Vec3 {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/**
 * 解析某台相机在某一时刻的原始机位（不含防抖低通）。
 * 保留为纯函数、可随机访问，供 solveCamera 的防抖采样在任意历史时刻复用。
 */
function solveCameraRaw(
  state: DirectorState,
  cameraId: string,
  time: number,
): ResolvedCamera | null {
  const camera = state.cameras.find((item) => item.id === cameraId);
  if (!camera) return null;

  const move = activeCameraMove(state, cameraId, time);
  if (!move) {
    const style = camera.style ?? (camera.motion === "HANDHELD" ? "handheld" : "locked");
    const { position, target } = placeCamera(state, camera, time, { style });
    return {
      position,
      target,
      lensMm: camera.lensMm,
      fovDeg: lensFovDeg(camera.lensMm),
      roll: (camera.roll ?? 0) + styleRollDrift(shakePreset(camera, style), time),
    };
  }

  const base = resolveMove(state, camera, move, time);

  // 一镜到底：smooth 模式下，在 CameraMove 边界处把前后两段机位插值，避免硬切跳变。
  const junction = state.cameraJunctions.find(
    (j) => j.prevMove === move.id || j.nextMove === move.id,
  );
  if (junction && junction.mode === "smooth") {
    const prevMove = state.cameraMoves.find((m) => m.id === junction.prevMove);
    const nextMove = state.cameraMoves.find((m) => m.id === junction.nextMove);
    if (prevMove && nextMove) {
      const tb = prevMove.timeEnd;
      const w = Math.min(
        0.5,
        Math.max(0.15, Math.min(prevMove.timeEnd - prevMove.timeStart, nextMove.timeEnd - nextMove.timeStart) / 4),
      );
      if (time >= tb - w && time <= tb + w) {
        const f = clamp((time - (tb - w)) / (2 * w), 0, 1);
        const before = resolveMove(state, camera, prevMove, tb - w);
        const after = resolveMove(state, camera, nextMove, tb + w);
        return {
          position: lerp3(before.position, after.position, f),
          target: lerp3(before.target, after.target, f),
          lensMm: before.lensMm + (after.lensMm - before.lensMm) * f,
          fovDeg: before.fovDeg + (after.fovDeg - before.fovDeg) * f,
          roll: before.roll + (after.roll - before.roll) * f,
          move,
        };
      }
    }
  }

  return base;
}

/* -------------------------------------------------------------- 防抖 Stabilization */

/** 防抖最强档对应的滞后时间窗（秒）。0 档 = 关闭，越大越「拖」。 */
const STABILIZE_MAX_WINDOW = 0.5;
/** 时间窗内采样步长（秒）与采样数上限：步长越细越平滑，但每帧要多次求解原始机位。 */
const STABILIZE_SAMPLE_STEP = 0.05;
const STABILIZE_MAX_SAMPLES = 14;

/**
 * 解析某台相机在某一时刻的实际机位（含防抖）。
 *
 * 防抖 = 对「过去一小段时间窗」内的原始机位 / 注视点做滑动平均（按需重算、可确定性复算，无逐帧状态）：
 * - 相机响应因此滞后一点点，目标快速扭动 / 绕障让位带来的瞬变被平滑掉；
 * - 瞬变若在窗口内自行消失，其扰动会被平均抵消，相机基本不跟着动 —— 类似软件电子防抖；
 * - 窗口下界钳到当前运镜段起点，绝不把上一镜的姿态混进来，避免破坏刻意的硬切。
 *
 * 强度取「段级覆盖 > 相机默认」，两者都为 0（或未设）时等价于原始机位。
 */
export function solveCamera(
  state: DirectorState,
  cameraId: string,
  time: number,
): ResolvedCamera | null {
  const raw = solveCameraRaw(state, cameraId, time);
  if (!raw) return null;

  const camera = state.cameras.find((item) => item.id === cameraId);
  if (!camera) return raw;
  const move = activeCameraMove(state, cameraId, time);
  const strength = clamp(move?.stabilize ?? camera.stabilize ?? 0, 0, 1);

  let result = raw;
  if (strength > 0) {
    const window = strength * STABILIZE_MAX_WINDOW;
    // 不跨越运镜 / 切镜边界采样：下界钳到当前段起点（无段则为 0）。
    const lo = Math.max(move ? move.timeStart : 0, time - window);
    const span = time - lo;
    if (span >= 1e-3) {
      const samples = Math.max(
        2,
        Math.min(STABILIZE_MAX_SAMPLES, Math.round(span / STABILIZE_SAMPLE_STEP) + 1),
      );
      let px = 0;
      let py = 0;
      let pz = 0;
      let tx = 0;
      let ty = 0;
      let tz = 0;
      let count = 0;
      for (let i = 0; i < samples; i += 1) {
        const tk = lo + (span * i) / (samples - 1);
        const r = solveCameraRaw(state, cameraId, tk);
        if (!r) continue;
        px += r.position[0];
        py += r.position[1];
        pz += r.position[2];
        tx += r.target[0];
        ty += r.target[1];
        tz += r.target[2];
        count += 1;
      }
      if (count) {
        result = {
          position: [px / count, py / count, pz / count],
          target: [tx / count, ty / count, tz / count],
          // 镜头 / 滚转沿用当前时刻：变焦与荷兰角是刻意的运镜表达，不该被防抖拖慢。
          lensMm: raw.lensMm,
          fovDeg: raw.fovDeg,
          roll: raw.roll,
          move: raw.move,
        };
      }
    }
  }

  // 台阶抖**不在这里处理**：它在源头（`pathHeightAt` 的台阶 y 低通）已经抹平，
  // 机位与瞄准点都从那个被抹平的地面派生，天然同拍。这里再平滑一次只会变成纯滞后 ——
  // 实测会让主体在画框里漂移 ~5% 画面高（台阶步频下反复出现），得不偿失。
  // 所以相机侧唯一的平滑就是上面的 `stabilize`（作者可调，且它同时作用于机位与瞄准点）。
  return result;
}

/** 采样一台相机整段时间的机位轨迹，用于 Director View 可视化运镜。 */
export function sampleCameraPath(
  state: DirectorState,
  cameraId: string,
  step = 0.25,
): Array<[number, number, number]> {
  const points: Array<[number, number, number]> = [];
  for (let time = 0; time <= state.duration + 1e-6; time += step) {
    const resolved = solveCamera(state, cameraId, time);
    if (resolved) points.push(resolved.position);
  }
  return points;
}

/** 计算画幅在给定容器中的信箱/立柱区域。 */
export function computeFrame(
  aspect: number,
  width: number,
  height: number,
): { width: number; height: number; left: number; top: number } {
  let frameWidth = width;
  let frameHeight = width / aspect;
  if (frameHeight > height) {
    frameHeight = height;
    frameWidth = height * aspect;
  }
  return {
    width: frameWidth,
    height: frameHeight,
    left: (width - frameWidth) / 2,
    top: (height - frameHeight) / 2,
  };
}
