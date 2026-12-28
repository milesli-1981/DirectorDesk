import { DirectorObject, DirectorState, EaseCurve, TimeRamp, TimeStratum } from "../domain/schema";
import { easeVal, normalizeEase } from "./ease";

/**
 * 时间层映射：`g(t) = ∫₀ᵗ rate(u) du`。
 *
 * ## 为什么是这个式子
 *
 * 对象在层内按 1x 走自己的段，而层内时间相对导演时间的变化率正是流速，
 * 所以层内时间 = 流速对导演时间的**积分**。这是定义，不是近似。
 *
 * ## 流速曲线怎么来的
 *
 * 一层的流速由 `TimeStratum.ramps` 串成一条「恒定段 + 缓动过渡段」的折线。
 * **每条斜坡有自己的起点与终点流速**（`fromScale` / `toScale`），层基准 `scale` 只在
 * 没有斜坡时生效：
 *
 * ```text
 *  1x ──╲ ease ╱── 0.05x ────────── 0.05x ──╱ ease ╲── 1x ──── 1x
 *       t0        t1                t2      t3        t4
 * ```
 *
 * 读法：`t0` 之前是首条斜坡的 `fromScale`；`t0..t1` 缓动过渡；`t1..t2` 保持 `toScale`；
 * `t2..t3` 再过渡；`t3` 之后保持末条的 `toScale`。
 *
 * **为什么两端都要显式给**：`1x → 0.05x → 1x` 是子弹时间的形状，而"层基准"只有一个值，
 * 表达不了三段。若把目标固定成层基准（0.05x），恢复期就无处安放 —— 时间慢下来之后
 * 再也回不去（这正是本文件第一版踩的坑）。
 *
 * ## 积分为什么查表而不是闭式
 *
 * cubic-bezier 的 `easeVal(u)` **不是 u 的三次多项式**：它是 y 向贝塞尔多项式
 * 在「x 的反解参数 q(u)」上的取值，q 本身是 u 的非线性函数。写成
 * `easeVal(u) = a·q(u)³ + b·q(u)² + c·q(u)`，只有把 q 展开才是 u 的高次多项式 ——
 * 闭式原函数的系数会随 x1/x2 变化，容易推错（实测 u=0.5 处偏差达 3%）。
 *
 * 所以这里走**预计算累积表**（`curveIntegral`）：每条曲线按 4096 格复合梯形积一次，
 * 之后查询是 O(1) 线性插值，误差 ~1e-9 s。曲线是数据（可被用户拖出来），
 * 按量化后的系数做键缓存，命中后零成本。
 *
 * ## 时间语义（时间层只管运动积分）
 *
 * - **段（Segment）的 `timeStart/timeEnd` 属于层内时间**；
 * - **约束 / 动作 / 相机属于导演时间**（摄影机是「现实侧」，子弹时间里照样实时推进）。
 *
 * 没有时间层的对象 `g(t) = t`，与扩展前逐值一致。
 */

/** 流速下限：0 会让层内时间恒定（对象永远不动）。 */
const MIN_SCALE = 1e-3;
/** 流速上限：防手滑拖出荒诞值。 */
const MAX_SCALE = 100;

export function clampScale(value: number | undefined | null, fallback = 1): number {
  const v = Number(value);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, v));
}

export function strataOf(state: DirectorState): TimeStratum[] {
  return state.strata ?? [];
}

export function findStratum(state: DirectorState, id: string | undefined | null): TimeStratum | undefined {
  if (!id) return undefined;
  return strataOf(state).find((s) => s.id === id);
}

/* -----------------------------------------------缓动的累积积分（预计算查表） */

/**
 * 积分表格数（**必须是偶数**，复合 Simpson 每 2 格一组）。
 *
 * 为什么 Simpson 而不是梯形：overshoot 类陡曲线（如 `[1,0,1,1.25]`，y2 > 1）的
 * 二阶导可达 ~2e4，4096 格梯形的截断误差实测 1e-4 —— 局部时间能偏 4e-5 s，
 * 子弹这种 0.3s 层的段会看出偏早。Simpson 是 O(h⁴)，同样格数下误差 ~1e-11。
 */
const TABLE_N = 4096;
/** 缓存条目上限：系数按 1/1000 量化后条目有限，兜底清空防止长会话堆积。 */
const TABLE_CACHE_MAX = 32;

const tableCache = new Map<string, Float64Array>();

/** 系数量化到 1e-3 作为缓存键：用户拖出来的曲线四舍五入后共用一张表。 */
function tableKey(curve: EaseCurve | undefined): string {
  const c = normalizeEase(curve ?? [0, 0, 1, 1]);
  return c.map((v) => Math.round(v * 1000)).join(",");
}

/** `E[i] = ∫₀^{i/N} easeVal`，i = 0..N。复合 Simpson，每格都有值（查询直接线性插值）。 */
function curveIntegral(curve: EaseCurve | undefined): Float64Array {
  const key = tableKey(curve);
  const hit = tableCache.get(key);
  if (hit) return hit;

  const c = normalizeEase(curve ?? [0, 0, 1, 1]);
  const h = 1 / TABLE_N;
  const out = new Float64Array(TABLE_N + 1);
  for (let i = 0; i < TABLE_N; i += 2) {
    const a = i * h;
    const m = a + h;
    const b = m + h;
    out[i + 2] = out[i] + ((easeVal(c, a) + 4 * easeVal(c, m) + easeVal(c, b)) * h) / 3;
  }

  if (tableCache.size >= TABLE_CACHE_MAX) tableCache.clear();
  tableCache.set(key, out);
  return out;
}

/**
 * `∫₀^u easeVal(v) dv`（easeVal(0)=0，故原函数无常数项）。LINEAR 时 = u²/2。
 *
 * **插值必须落在偶数索引上**：上面 Simpson 每 2 格写一个值（`out[i+2]`），
 * 所以只有偶数索引有数据，奇数索引恒为 0。若按 `floor(u·N)` 直接取，
 * 约一半的查询会读到 0，表现为"某些时刻的层内时间突然偏早"和**映射非单调**
 * （拖时间轴时物体位置抖动）。这里先把索引向下取到偶数，再在 `[i, i+2]` 上插值。
 */
function easeIntegral(curve: EaseCurve | undefined, u: number): number {
  if (!(u > 0)) return 0;
  if (u >= 1) return easeIntegralFull(curve);
  const t = curveIntegral(curve);
  const x = u * TABLE_N;
  if (x >= TABLE_N) return t[TABLE_N];
  // 插值落在偶数索引上（Simpson 每 2 格写一个值，奇数索引恒 0）。
  const i = Math.min(TABLE_N - 2, Math.floor(x / 2) * 2);
  return t[i] + ((t[i + 2] - t[i]) * (x - i)) / 2;
}

/** `∫₀¹ easeVal`。LINEAR 时 = 0.5，正是均速。 */
function easeIntegralFull(curve: EaseCurve | undefined): number {
  return curveIntegral(curve)[TABLE_N];
}

/* ------------------------------------------------------------ 斜坡规范化 + 缓存 */

/** 斜坡规范化：夹紧时长、保证 `timeStart < timeEnd`。 */
export function normalizeRamp(ramp: TimeRamp): TimeRamp {
  const start = Number.isFinite(ramp.timeStart) ? ramp.timeStart : 0;
  const end = Number.isFinite(ramp.timeEnd) ? ramp.timeEnd : start;
  return {
    id: ramp.id,
    timeStart: start,
    timeEnd: Math.max(start + 1e-3, end),
    fromScale: clampScale(ramp.fromScale, 1),
    toScale: clampScale(ramp.toScale, 1),
    ease: normalizeEase(ramp.ease),
  };
}

/**
 * 斜坡去重叠。
 *
 * ## 为什么必须裁
 *
 * `stratumRateAt` 命中一条斜坡就 `return`，**不会重入**已经开始的斜坡。所以当两条斜坡
 * 在时间上重叠时，后一条在重叠区间内**完全不生效**。而层内时间若按"每条斜坡各累加一段"
 * 来算，就会把重叠区间**重复积分** —— 表现为物体在重叠区里莫名提前或滞后
 * （实测偏差可达 0.16s）。
 *
 * 所以这里把重叠部分裁掉，让"流速曲线"与"层内时间积分"严格对应同一张折线。
 *
 * ## 裁剪时顺带把 `from` 对齐
 *
 * 被裁后新斜坡的起点流速若还保留原来的 `from`，就会与前一段的末值产生**跳变**：
 * 流速折线出现竖直段。层内时间虽然仍连续（位置不跳），但速度在那一瞬突变，且任何数值积分
 * 参照都会在跳变点与解析累加分叉。所以裁剪时把 `from` 设为前一段的末值，让折线**处处连续**。
 *
 * 裁剪只发生在求解器用的规范化副本上，**不改作者数据** —— 作者写下的重叠斜坡会被保留，
 * 只是求解时按上面的规则裁开。所以「斜坡重叠」在 UI 上是合法状态，不是错误。
 */
function deconflictRamps(ramps: TimeRamp[], base: number): TimeRamp[] {
  const out: TimeRamp[] = [];
  let prevTo = base;
  for (const ramp of ramps) {
    let t0 = ramp.timeStart;
    if (out.length > 0) t0 = Math.max(t0, out[out.length - 1].timeEnd);
    // 被前一条完全吃掉 → 丢弃（它对流速没有任何影响）。
    if (t0 >= ramp.timeEnd - 1e-9) continue;
    if (t0 === ramp.timeStart) out.push(ramp);
    else out.push({ ...ramp, timeStart: t0, fromScale: prevTo });
    prevTo = rampTo(ramp, base);
  }
  return out;
}

export function normalizeStratum(stratum: TimeStratum): TimeStratum {
  const base = clampScale(stratum.scale, 1);
  const sorted = (stratum.ramps ?? []).map(normalizeRamp).sort((a, b) => a.timeStart - b.timeStart);
  return {
    id: stratum.id,
    name: stratum.name,
    scale: base,
    ramps: deconflictRamps(sorted, base),
    color: stratum.color,
    locked: stratum.locked,
  };
}

/**
 * 规范化结果按 stratum 对象引用缓存。
 *
 * 求解器每帧对每个对象问好几次（`objectPosition` 内部还要递归），每次重新
 * map+sort 会白烧掉一大截预算。key 用对象引用：store 每次改状态都产出新对象，
 * 引用变了缓存自然失效，不会读到陈旧值。
 */
const normCache = new WeakMap<TimeStratum, TimeStratum>();

function normalized(stratum: TimeStratum): TimeStratum {
  const hit = normCache.get(stratum);
  if (hit) return hit;
  const out = normalizeStratum(stratum);
  normCache.set(stratum, out);
  return out;
}

/* ------------------------------------------------------------------ 流速求值 */

/** 一条斜坡的起点流速（缺省 = 层基准）。 */
function rampFrom(ramp: TimeRamp, base: number): number {
  return clampScale(ramp.fromScale, base);
}

/**
 * 一条斜坡的终点流速（缺省 = 层基准）。
 *
 * 这一项是**子弹时间能被"恢复"**的关键：层基准可以设成 1x（常态），而慢速只存在于
 * 斜坡端点之间。若终点恒等于层基准，`1x → 0.05x → 1x` 这个三段形状就表达不出来。
 */
function rampTo(ramp: TimeRamp, base: number): number {
  return clampScale(ramp.toScale, base);
}

/**
 * 层在导演时间 `t` 上的流速。
 *
 * ```text
 * t < 斜坡1.t0            → 斜坡1.fromScale      （常态）
 * 斜坡i 内                 → from + (to − from)·ease
 * 斜坡i.t1 .. 斜坡i+1.t0  → 斜坡i.toScale        （保持 / 常态）
 * 最后一条斜坡之后          → 末条.toScale
 * 无斜坡                   → 层基准 scale
 * ```
 */
export function stratumRateAt(stratum: TimeStratum | undefined, t: number): number {
  if (!stratum) return 1;
  const s = normalized(stratum);
  const base = s.scale ?? 1;
  const ramps = s.ramps ?? [];
  if (ramps.length === 0) return base;

  let cur = rampFrom(ramps[0], base);
  for (const ramp of ramps) {
    if (t <= ramp.timeStart) return cur;
    if (t >= ramp.timeEnd) {
      cur = rampTo(ramp, base);
      continue;
    }
    const from = rampFrom(ramp, base);
    const to = rampTo(ramp, base);
    const u = (t - ramp.timeStart) / (ramp.timeEnd - ramp.timeStart);
    return from + (to - from) * easeVal(ramp.ease, u);
  }
  return cur;
}

/**
 * 层内时间：`g(t) = ∫₀ᵗ rate(u) du`。
 *
 * 沿流速折线逐段累加：恒定段 `rate·Δt`；斜坡段
 * `from·Δt + (to − from)·d·E(u′)`（`E = ∫₀^{·} easeVal`，查表）。
 *
 * 纯函数、无状态、可任意拖拽复算 —— 与 `solver` 其余部分同一套承诺。
 */
export function stratumLocalTime(stratum: TimeStratum | undefined, t: number): number {
  if (!stratum) return t;
  if (t <= 0) return 0;
  const s = normalized(stratum);
  const base = s.scale ?? 1;
  const ramps = s.ramps ?? [];
  if (ramps.length === 0) return base * t;

  let acc = 0;
  let cursor = 0;
  let cur = rampFrom(ramps[0], base);
  for (const ramp of ramps) {
    // 上一个斜坡到本斜坡之间的恒定段。
    const flatEnd = Math.min(t, ramp.timeStart);
    if (flatEnd > cursor) {
      acc += cur * (flatEnd - cursor);
      cursor = flatEnd;
    }
    if (t <= ramp.timeStart) return acc;

    const d = ramp.timeEnd - ramp.timeStart;
    const from = rampFrom(ramp, base);
    const to = rampTo(ramp, base);
    const rampEnd = Math.min(t, ramp.timeEnd);
    const u = (rampEnd - ramp.timeStart) / d;
    acc += from * (rampEnd - ramp.timeStart) + (to - from) * d * easeIntegral(ramp.ease, u);
    cursor = rampEnd;
    cur = to;
    if (t < ramp.timeEnd) return acc;
  }
  if (t > cursor) acc += cur * (t - cursor);
  return acc;
}

/** 层内时间 → 导演时间（反解，供 UI 读数「层内 1.5s = 实际 5.0s」）。 */
export function stratumDirectorTime(stratum: TimeStratum | undefined, local: number): number {
  if (!stratum) return local;
  if (local <= 0) return 0;
  // 层内时间对导演时间严格单调（流速恒为正），二分 40 次把区间收到 1e-11 量级。
  let lo = 0;
  let hi = Math.max(1, local / clampScale(normalized(stratum).scale, 1)) * 4 + 10;
  for (let i = 0; i < 40; i += 1) {
    const mid = (lo + hi) / 2;
    if (stratumLocalTime(stratum, mid) < local) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * 导演时间 → 层内时间（`stratumLocalTime` 的逆）。
 *
 * Timeline 拖拽写回时必需：时间轴上的鼠标位置是**导演时间**，而段的窗口住在层内轴上。
 * 少了这一步，在 0.05x 层上拖 1px 会写进 20 倍的层内时间（表现为「一拖就飞出去」）。
 */
export function directorTimeToLocal(stratum: TimeStratum | undefined, directorTime: number): number {
  return stratum ? stratumLocalTime(stratum, directorTime) : directorTime;
}

/** 对象版：把导演时间换算成它自己那层上的层内时间。 */
export function directorTimeToLocalFor(
  state: DirectorState,
  object: Pick<DirectorObject, "stratumId"> | undefined,
  directorTime: number,
): number {
  if (!object?.stratumId) return directorTime;
  return directorTimeToLocal(findStratum(state, object.stratumId), directorTime);
}

/** 层内时长 → 导演时长（UI 换算「这一段在片子里占多久」）。 */
/* ------------------------------------------------------------- 对外统一入口 */

/** 对象在导演时间 `t` 上的**层内时间**（无层 = 原值）。 */
export function objectLocalTime(
  state: DirectorState,
  object: Pick<DirectorObject, "stratumId"> | undefined,
  t: number,
): number {
  if (!object?.stratumId) return t;
  const stratum = findStratum(state, object.stratumId);
  if (!stratum) return t;
  return stratumLocalTime(stratum, t);
}

/** 全局时间倍率（`DirectorState.timeScale`，缺省 1）。 */
export function globalRate(state: DirectorState): number {
  return clampScale(state.timeScale, 1);
}

/** 对象在导演时间 `t` 上的层流速（不含全局倍率）—— 步态播放速率 / 特效强度用它。 */
export function objectRate(
  state: DirectorState,
  object: Pick<DirectorObject, "stratumId"> | undefined,
  t: number,
): number {
  return stratumRateAt(findStratum(state, object?.stratumId), t);
}

/** 层流速 × 全局倍率。播放循环推进播放头用它。 */
export function directorRate(
  state: DirectorState,
  object: Pick<DirectorObject, "stratumId"> | undefined,
  t: number,
): number {
  return objectRate(state, object, t) * globalRate(state);
}

/** 场景里是否存在任何非 1x 的时间设置（UI 据此决定是否展开时间层面板）。 */
export function hasSlowMotion(state: DirectorState): boolean {
  if (Math.abs(globalRate(state) - 1) > 1e-6) return true;
  return strataOf(state).some((raw) => {
    const s = normalized(raw);
    const base = s.scale ?? 1;
    if (Math.abs(base - 1) > 1e-6) return true;
    return (s.ramps ?? []).some(
      (r) => Math.abs(rampFrom(r, base) - 1) > 1e-6 || Math.abs(rampTo(r, base) - 1) > 1e-6,
    );
  });
}

/** 有子弹时间的层（Timeline 轨道 / 后期特效据此决定要不要挂）。 */
export function slowStrata(state: DirectorState): TimeStratum[] {
  return strataOf(state).filter((raw) => {
    const s = normalized(raw);
    const base = s.scale ?? 1;
    if (base < 0.9) return true;
    return (s.ramps ?? []).some((r) => rampFrom(r, base) < 0.9 || rampTo(r, base) < 0.9);
  });
}

/**
 * 这一层在**某处**是否流过 `rate` 这个流速（斜坡端点或层基准）。
 *
 * UI 用它把层反查回命名预设。**不能**拿层基准 `scale` 去比：子弹层的基准是 1x（常态），
 * 真正的 0.05x 藏在斜坡的 `toScale` 里 —— 按基准匹配会把每个子弹时间都识别成"无对应预设"，
 * 于是导演改了流速就再也认不出自己用的是哪个预设。
 */
export function stratumHasScale(stratum: TimeStratum | undefined, rate: number, eps = 1e-6): boolean {
  if (!stratum) return false;
  const s = normalized(stratum);
  const base = s.scale ?? 1;
  if (Math.abs(base - rate) <= eps) return true;
  return (s.ramps ?? []).some(
    (r) => Math.abs(rampFrom(r, base) - rate) <= eps || Math.abs(rampTo(r, base) - rate) <= eps,
  );
}
