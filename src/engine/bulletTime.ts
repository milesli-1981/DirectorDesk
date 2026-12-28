import {
  DirectorState,
  EaseCurve,
  MoveSegment,
  TimeRamp,
  TimeStratum,
  VerticalArc,
} from "../domain/schema";
import { findStratum, normalizeStratum, strataOf, stratumDirectorTime } from "./timeMap";

/**
 * 子弹时间（Bullet Time）预设 —— **B 方案**：一组命名预设，一键把场景推进到可看的状态。
 *
 * ## A / B 的分工
 *
 * - **A（工具内一等公民）**：`DirectorState.strata` + `DirectorObject.stratumId` + Inspector
 *   面板。导演可以手动建层、拖斜坡、逐个对象改归属 —— 全部数据都在场景 JSON 里。
 * - **B（本文件）**：把「电影里那套子弹时间」写成一组**命名预设**。它只调用 A 的能力，
 *   不引入第二套机制，所以 B 做出的场景 A 可以继续手调，反之亦然。
 *
 * 这条分界对应 `docs/3d/00-总纲.md` 的立场：「题材属于内容层：一组命名预设」——
 * 特效作为**预设**交付，而不是把每个特效都做成工具面板。
 *
 * ## 预设描述的东西
 *
 * ```text
 * 层流速  1x ──缓入 0.12s──▶ 0.05x ──（子弹飞完，层内 0.4s ≈ 导演 4.3s）──▶ 0.05x ──缓出 0.45s──▶ 1x
 * 子弹    挂 slow 层，段窗口写在**层内轴**上：层内 0.4s 飞完 ⇒ 实际占约 4.3s 导演时间
 * 相机    留在导演时间（1x）—— 摄影机是「现实侧」，子弹时间里照样实时推进
 * ```
 */
export type BulletTimePresetId = "classic" | "deep_freeze" | "soft" | "snap_back";

export interface BulletTimePreset {
  id: BulletTimePresetId;
  label: string;
  hint: string;
  /** 慢动作期间的流速（斜坡的 `toScale` / `fromScale`）。 */
  scale: number;
  /** 缓入（1 → scale），导演时间。 */
  inRamp: { duration: number; ease: EaseCurve };
  /** 缓出（scale → 1）。省略 = 慢到场景结束都不恢复。 */
  outRamp?: { duration: number; ease: EaseCurve };
  /** 子弹层内飞行时长（秒）。0.4s 是一颗手枪弹的量级。 */
  flightSeconds: number;
  /** 缓出时过冲到几倍再回 1x（仅 snap_back 用，强调「时间被拉扯」）。 */
  overshoot?: number;
  color: string;
}

export const BULLET_TIME_PRESETS: BulletTimePreset[] = [
  {
    id: "classic",
    label: "标准子弹时间",
    hint: "0.05x · 0.12s 缓入 / 0.45s 缓出。最接近电影观感。",
    scale: 0.05,
    inRamp: { duration: 0.12, ease: [0.42, 0, 1, 1] },
    outRamp: { duration: 0.45, ease: [0, 0, 0.58, 1] },
    flightSeconds: 0.4,
    color: "#8ad1ff",
  },
  {
    id: "deep_freeze",
    label: "深度定格",
    hint: "0.02x · 0.06s 缓入。子弹几乎悬停在空气里。",
    scale: 0.02,
    inRamp: { duration: 0.06, ease: [0.42, 0, 1, 1] },
    outRamp: { duration: 0.6, ease: [0, 0, 0.58, 1] },
    flightSeconds: 0.5,
    color: "#c792ea",
  },
  {
    id: "soft",
    label: "柔和慢动作",
    hint: "0.25x · 缓入缓出都长。这是慢动作，不是定格。",
    scale: 0.25,
    inRamp: { duration: 0.3, ease: [0.42, 0, 0.58, 1] },
    outRamp: { duration: 0.6, ease: [0, 0, 0.58, 1] },
    flightSeconds: 0.8,
    color: "#63d39b",
  },
  {
    id: "snap_back",
    label: "甩尾回弹",
    hint: "0.08x 之后过冲到 1.4x 再回 1x —— 强调时间被拉伸再弹回。",
    scale: 0.08,
    inRamp: { duration: 0.1, ease: [0.42, 0, 1, 1] },
    outRamp: { duration: 0.25, ease: [0.42, 0, 0.58, 1] },
    flightSeconds: 0.35,
    overshoot: 1.4,
    color: "#ff7b91",
  },
];

export function findBulletTimePreset(id: string | undefined): BulletTimePreset | undefined {
  if (!id) return undefined;
  return BULLET_TIME_PRESETS.find((p) => p.id === id);
}

export const DEFAULT_BULLET_PRESET: BulletTimePreset = BULLET_TIME_PRESETS[0];

/** 子弹时间层的约定 id —— 场景 JSON 可直接引用它，`findBulletStratum` 也按它找。 */
export const BULLET_STRATUM_ID = "BULLET_TIME";

/* ------------------------------------------------------------------ 层构造 */

/**
 * 由预设造一条时间层（不含对象归属）。`at` = 缓入斜坡起点的导演时间.
 *
 * ## 层基准是 1x，不是 scale
 *
 * 慢速只存在于两条斜坡**之间**：层基准保持 1x（常态），于是
 * `1x -> 缓入 -> scale ->（子弹飞完）-> scale -> 缓出 -> 1x` 四段都能表达.
 * 若把层基准设成 `scale`，恢复期无处安放：时间慢下来之后就再也回不去了。
 */
export function buildBulletTimeStratum(
  preset: BulletTimePreset,
  at: number,
  /**
   * 冻结窗口的**导演时间**长度（秒）。省略 = 用 `preset.flightSeconds` 反推。
   *
   * ## 为什么要有这个参数
   *
   * 原来只能从「子弹层内飞行时长」反推冻结窗口，于是两者被绑死在一个量上 ——
   * 而它们**本来就是两件事**：
   * - `flightSeconds` 是**段窗口**（子弹在层内飞多久），它决定子弹的世界速度；
   * - 冻结窗口是**时间层的斜坡位置**，它决定"世界停多久"。
   *
   * 绑死的后果很具体：人物那段若照抄子弹的 0.62s 层内窗口跑 9m，层内速度就成了
   * 14.5 m/s —— **是正常跑速 3.2 m/s 的 4.5 倍**，于是世界里人物以 0.72 m/s 走完全程。
   * 那不是冻结，是个慢镜头。
   *
   * 正确做法：**段窗口按「现实速度」算，冻结窗口单独指定**。
   * 人物 9m ÷ 3.2 m/s = 2.8 层内秒（正常跑速）；冻结 8s 导演时间下只走 14% ≈ 1.28m，
   * 剩下 7 秒里相机绕 175° —— 那才是"世界冻住、相机自由"。
   */
  freezeSeconds?: number,
): TimeStratum {
  const inEnd = at + preset.inRamp.duration;
  const inRamp: TimeRamp = {
    id: `${BULLET_STRATUM_ID}_IN`,
    timeStart: at,
    timeEnd: inEnd,
    fromScale: 1,
    toScale: preset.scale,
    ease: preset.inRamp.ease,
  };

  // 缓出的起点 = 冻结窗口的结束时刻（导演时间）。
  //
  // 反解只需含缓入的层：缓出斜坡在 `outStart` 之后，对 `t < outStart` 的积分没有贡献
  // （`stratumLocalTime` 的累加循环遇到后面的斜坡会 `break`）。
  const freezeEndDirector =
    freezeSeconds !== undefined
      ? at + freezeSeconds
      : stratumDirectorTime(
          normalizeStratum({ id: BULLET_STRATUM_ID, scale: 1, ramps: [inRamp] }),
          preset.flightSeconds,
        );

  const ramps: TimeRamp[] = [inRamp];
  if (preset.outRamp) {
    ramps.push({
      id: `${BULLET_STRATUM_ID}_OUT`,
      timeStart: freezeEndDirector,
      timeEnd: freezeEndDirector + preset.outRamp.duration,
      fromScale: preset.scale,
      toScale: preset.overshoot ?? 1,
      ease: preset.overshoot ? [0.34, 1.56, 0.64, 1] : preset.outRamp.ease,
    });
  }
  return normalizeStratum({
    id: BULLET_STRATUM_ID,
    name: preset.label,
    scale: 1,
    ramps,
    color: preset.color,
  });
}

/* ------------------------------------------------------- 导演时间 ↔ 层内时间 */

/**
 * 子弹时间在**导演时间轴**上占的区间（时间轴上画这一段、判定"何时恢复实时"都用它）。
 *
 * 这是 B 方案最要紧的一处换算：导演在时间轴上看到的是 `[at, 导演时刻]`，而子弹的段
 * 窗口写在**层内轴**上（层内 `flightSeconds` 飞完）。两者不是同一个数 ——
 * 弄混就会出现「子弹时间只持续了 0.4 秒」或者「子弹还没飞完就恢复了」。
 *
 * @param at 缓入斜坡起点的导演时间。
 * @param localFlightEnd 子弹飞完时的**层内**时刻（通常 = `preset.flightSeconds`）。
 */
export function bulletTimeDirectorSpan(
  stratum: TimeStratum,
  at: number,
  localFlightEnd: number,
): { start: number; end: number } {
  // 注意：**不能再加 at**。`stratumDirectorTime` 返回的是从 0 开始的**绝对**导演时刻，
  // 斜坡起点 `at` 已经含在它里面了（层内 0 ↔ 导演 0，缓入前流速为 fromScale）。
  return { start: at, end: stratumDirectorTime(stratum, localFlightEnd) };
}

/** 子弹飞完时的层内时刻（= 弹道段的 `timeEnd`，层内轴上度量）。 */
export function bulletLocalFlightEnd(preset: BulletTimePreset): number {
  return preset.flightSeconds;
}

/* --------------------------------------------------------------- 弹道段 */

/**
 * 子弹的 MOVE 段。`timeStart/timeEnd` 是**层内时间**（0 → flightSeconds），
 * 所以它在导演时间上自动被拉长约 `1/scale` 倍 —— 这就是"子弹在慢世界里飞完、人和相机照常"
 * 的全部机制，不需要任何额外代码。
 */
export function buildBulletSegment(
  objectId: string,
  from: { x: number; z: number },
  to: { x: number; z: number },
  flightSeconds: number,
  /** 弹道离地高度（米）。默认齐胸 1.2m —— 电影里子弹是齐胸飞行的。 */
  cruiseY = 1.2,
): MoveSegment {
  return {
    id: `${objectId}_SHOT`,
    object: objectId,
    type: "MOVE",
    timeStart: 0,
    timeEnd: flightSeconds,
    startX: from.x,
    startZ: from.z,
    endX: to.x,
    endZ: to.z,
    points: [],
    ease: [0, 0, 1, 1],
    // 恒定离地高度。对象的 `baseY` 在**有段时会被忽略**（高度由路径决定），所以必须走段。
    cruiseY,
  };
}

/* ------------------------------------------------------------- 场景级装配 */

/** 场景里已有的子弹时间层（按约定 id 找；否则退回唯一一条被锁定的层）。 */
function findBulletStratum(state: DirectorState): TimeStratum | undefined {
  return (
    findStratum(state, BULLET_STRATUM_ID) ??
    strataOf(state).find((s) => s.id === BULLET_STRATUM_ID) ??
    undefined
  );
}

export interface BulletTimeInstall {
  stratum: TimeStratum;
  /** 复用已有层（false）还是新建（true）。 */
  added: boolean;
  /** 导演时间上的占用区间。 */
  span: { start: number; end: number };
}

/**
 * 装一套子弹时间进场景，**返回 diff 而非直接改 state**（store 负责写入 / undo）。
 *
 * 复用约定 id 的已有层并整条替换斜坡表 —— 这样导演手调过的流速不会被"再点一次预设"
 * 悄悄改成两层的叠加。
 */
export function planBulletTime(
  state: DirectorState,
  preset: BulletTimePreset = DEFAULT_BULLET_PRESET,
  at?: number,
): BulletTimeInstall {
  const from = at ?? preset.inRamp.duration;
  const existing = findBulletStratum(state);
  const stratum = buildBulletTimeStratum(preset, from);
  return {
    stratum,
    added: !existing,
    span: bulletTimeDirectorSpan(stratum, from, bulletLocalFlightEnd(preset)),
  };
}
