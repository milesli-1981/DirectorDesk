import { DirectorObject, DirectorState, MoveSegment, Vec2 } from "../domain/schema";
import { arcAtU, arcIsFlat } from "./arc";
import { objectBottom, standingHeightFor, supportUnder } from "./ground";
import { locomotionOf } from "./locomotion";
import { curveVal, normalizeEase } from "./ease";
import { worldModeOf } from "./worldMode";
import { samplePath, segmentRoutePoints } from "./path";
import { objectPosition, routeObstaclesFor } from "./solver";
import { objectLocalTime } from "./timeMap";

/**
 * 「这个对象此刻该被画在多高」的**唯一权威**。
 *
 * 在 Phase 4 之前，高度 = `standingHeightFor(state, object, x, z)` —— 由脚下几何派生
 * （站到够得着的最高的面上），落差是**瞬时垂直对齐**：走出平台边缘会直接落到地面。
 *
 * Phase 4 引入垂直弧线后，高度多了一个来源：**段上的弧线**。本模块负责把两者合并，
 * 并且是合并规则的**唯一定义处** —— 渲染 / 相机 / 路径标记 / 遮挡都只能走这里，
 * 否则又会出现"屏幕上看在那里、却怎么都点不中"（见 ground.ts `pathGroundAt` 的教训）。
 *
 * ## 优先级（从高到低）
 *
 * 1. **弧线**（仅当该段有 `arc` 且（terrain 世界 或 段上标了 `arcAlways`））。
 *    弧线高度是 `u`（归一化里程）的纯函数，与脚下几何无关 —— 这才是"跳起来"。
 * 2. **瞬时对齐**（`standingHeightFor`）：没有弧线时的老路径，与扩展前逐像素一致。
 *
 * ## planar 不变性
 *
 * planar 下段默认没有 `arc`（UI 也不会生成），于是永远走第 2 条，
 * 而 planar 的 `maxStep = 0` 使 `standingHeightFor` 恒等于 `object.baseY ?? 0`
 * —— 与 Phase 0 之前逐像素一致。§22 是这条的回归守卫。
 */

/**
 * 某时刻该对象在段上的**归一化里程** `u` ∈ [0,1]（按缓动后的实际进度，非时间线性）。
 * 段外夹到端点。
 */
export function segmentProgressAt(seg: MoveSegment, time: number): number {
  if (time <= seg.timeStart) return 0;
  if (time >= seg.timeEnd) return 1;
  const span = seg.timeEnd - seg.timeStart || 1;
  const u = (time - seg.timeStart) / span;
  // 与求解器同一套：已走里程 = curveVal(ease, u) × 总里程。
  return curveVal(normalizeEase(seg.ease), seg.speedKeys, u);
}

/** 该对象在某时刻正在跑的段（含端点）。无则 null。
 *
 * **必须与求解器同一套规则**：按 `timeStart` **排序**后取第一个落在时间窗里的段。
 * 不能按 `state.segments` 的**数组顺序**取第一个 —— 一个演员有两段重叠（时间轴上叠着，
 * 或者数组顺序 ≠ 时间顺序：先建了晚的、又插入早的）时，两条规则会挑到不同的段。
 * 位置由此歪掉是小事（求解器自己算位置，不看这里），**弧线**却是拿它当输入：
 * 位置走 A 段的路线，弧线却按 B 段那条**旧跳跃**算 ⇒ 人被凭空抬到半空。
 * 作者现场的值：位置还在梯子起点、脚下那张面 5.67m，渲染高度却是 **11.25m**
 * （= B 段弧线的起跳面），"差 5.58" —— 差的就是这个。
 */
export function activeSegmentAt(
  state: DirectorState,
  objectId: string,
  time: number,
): MoveSegment | null {
  let best: MoveSegment | null = null;
  for (const seg of state.segments) {
    if (seg.object !== objectId) continue;
    if (time < seg.timeStart || time > seg.timeEnd) continue;
    if (!best || seg.timeStart < best.timeStart) best = seg;
  }
  return best;
}

/** 该段的弧线是否此刻生效（terrain 或显式 `arcAlways`）。 */
export function arcActive(state: DirectorState, seg: MoveSegment): boolean {
  if (!seg.arc) return false;
  return worldModeOf(state) === "terrain" || seg.arcAlways === true;
}

/**
 * 段起点 / 终点处的**地面高度**（弧线的基准）。
 *
 * 起跳点地面 = 起始里程处脚下可站立的最高面（用起点 `(x,z)`，**不受 maxStep 限制** ——
 * 跳跃本来就是"够不着才要跳"，所以这里用与摆放一致的最高面语义）。
 */
function groundAtStart(state: DirectorState, object: DirectorObject, seg: MoveSegment): number {
  return standingTopUnbounded(state, object, seg.startX, seg.startZ);
}

/** 落点面高度：终点 `(x,z)` 处够得着的最高面。 */
function groundAtEnd(state: DirectorState, object: DirectorObject, seg: MoveSegment): number {
  return standingTopUnbounded(state, object, seg.endX, seg.endZ);
}

/**
 * (x,z) 处最高的可站立顶面（**不考虑 maxStep**）。
 *
 * 与 `ground.ts` 的 `restingHeightAt` 同义，但排除自身，且不短路 planar ——
 * 因为弧线的起跳 / 落点面本来就是"它要去的那一层"，与它现在站哪无关。
 */
function standingTopUnbounded(state: DirectorState, object: DirectorObject, x: number, z: number): number {
  const loco = locomotionOf(state, object);
  // 用 +∞ 起点、maxStep=0：取所有覆盖此处的面里最高的那个（排除自身）。
  return supportUnder(state, x, z, Number.POSITIVE_INFINITY, 0, object.id).y;
}

/**
 * 对象此刻的渲染 / 相机高度。**这是唯一入口。**
 *
 * @param time 当前时刻（弧线需要它来求 `u`；无弧线时被忽略）
 */
export function pathHeightAt(
  state: DirectorState,
  object: DirectorObject,
  x: number,
  z: number,
  time: number,
): number {
  if (object.role === "set") return objectBottom(object);

  // **先把导演时间换算成层内时间**再查段。
  //
  // 段的 `timeStart/timeEnd` 住在各自的**层内时间轴**上（见 `engine/timeMap`）：一颗 0.05x
  // 层的子弹，段窗口是层内 `[0, 0.4]`，而它在导演时间上要飞 4.2s。若直接拿导演时间
  // 去 `activeSegmentAt`，导演 2.6s 时会**找不到段**（2.6 ∉ [0, 0.4]）→ 回落到贴地，
  // 表现为「子弹齐胸飞来，却一路贴着地皮走」（实测过）。
  //
  // 换算放在这里而不是各调用方，因为本函数**所有**调用方（`bodyHeightAt` / `stanceOf`
  // 的 walkY / `cameraSolver` / `pick`）传进来的都是导演时间；`solver.ts` 不走这里，
  // 所以不存在"转两次"的风险。
  const t = objectLocalTime(state, object, time);

  const seg = activeSegmentAt(state, object.id, t);
  if (seg && arcActive(state, seg)) {
    const u = segmentProgressAt(seg, t);
    const y0 = groundAtStart(state, object, seg);
    const y1 = groundAtEnd(state, object, seg);
    if (!arcIsFlat(seg.arc!, y0, y1)) {
      return arcAtU(seg.arc!, u, y0, y1);
    }
  }
  // 恒定离地高度（`MoveSegment.cruiseY`）：子弹 / 悬浮物的平飞弹道。
  // 必须排在弧线之后、贴地之前 —— 弧线是作者显式的"起伏"，优先级高于恒定高度。
  if (seg && typeof seg.cruiseY === "number" && Number.isFinite(seg.cruiseY)) {
    return seg.cruiseY;
  }

  // 老路径：瞬时垂直对齐（无弧线 / planar / 弧线为空）—— 但**台阶的落差要做 y 低通**，
  // 否则目标每上一级台阶身体会瞬跳一级（0.3m），跟镜也一起弹。
  return steppedGroundAt(state, object, x, z, t);
}

/**
 * 台阶 y 低通的时间窗（秒）与采样步长。
 *
 * 0.15s ≈ 人上一级台阶所用时间的 1/4：短到读起来仍是"迈上去"而不是"飘上去"，
 * 又长到足以把整级落差摊成一段连续短坡（实测单帧高度跳变 0.30m → 0.055m）。
 * 步长 0.015 是精度/开销的折中：窗内 ≈11 点，单点跨过台阶只贡献 0.3/11 ≈ 0.027m。
 */
const STEP_Y_WINDOW = 0.15;
const STEP_Y_STEP = 0.015;

/* ------------------------------------------------------------------ 累进剖面 */

/**
 * 累进采样的步长（米）。
 *
 * 必须 ≤ `maxStep / tan(maxSlopeDeg)`，否则"上一点的高度 + 一步"够不到下一个采样点的面、
 * 链条会在半途断掉（人卡在坡中间）。最陡 45° 时该值是 `0.35 / 1 = 0.35`，取 0.3 留余量。
 */
const PROFILE_STEP = 0.3;

/**
 * 每对象缓存一份累进高度表。失效判据 = **`objects` 数组的引用**（+ 剖面采样点数）。
 * `lens` = 各采样点沿路线的累计里程（给"按里程插值"用，见 `routeVertexHeights`）。
 *
 * 为什么 key 里要有 `objects` 引用、不能只用 `revision`：这正是 `ground.ts` 桶索引注释里
 * 记过的那个坑 —— `revision` 只在**单个场景内**单调，跨场景不唯一（切场景页 / 撤销重做 /
 * 导入一份 revision 相同的存档），而 `object.id|seg.id` 这套 id 在各场景里**大量重名**
 * （`AST_HUMAN_02|SEG_01` 就是好几个场景都有）。两处一撞，另一份几何的剖面就会命中这份缓存，
 * 高度静默算错 —— 而且**只有跑过那个场景的进程里才复现**（新进程量同一份存档永远是干净的）。
 */
const profileMemo = new Map<
  string,
  { objects: readonly DirectorObject[]; pts: Vec2[]; ys: number[]; lens: number[] }
>();

/** 一条路线的**稠密行走剖面**：沿线每个采样点的水平位置 + 脚下行走高度 + 累计里程。 */
interface GroundProfile {
  pts: Vec2[];
  ys: number[];
  lens: number[];
}

/**
 * 该段沿线的稠密行走剖面（步长 `PROFILE_STEP`，首点取作者摆放的层高 `baseY`）。
 *
 * **这是"这条路线有多高"的唯一来源**：演员的身体（走 `pathHeightAt`）、画布上的路径线
 * （`routePolyline`）、路径点 / 端点的球（`segmentVertexY`）以及它们的屏幕拾取，全部吃它。
 *
 * 曾经只把**身体**那一侧改成了累进剖面，线 / 球仍走"每点独立 + 以 `baseY` 封顶"的老规则 ——
 * 于是上楼梯时**人在升、蓝线却一头扎回地面**（作者报的"显示的 path 很奇怪，像是要掉下去"：
 * 演员的 `baseY` 是路线起点那一层，一旦楼梯面高出 `baseY + maxStep`，逐点查询就再也找不到
 * 楼梯、直接取到地面 0）。
 *
 * planar / 无段 → `null`，调用方退回 `standingHeightFor`（与扩展前逐像素一致）。
 */
function groundProfile(
  state: DirectorState,
  object: DirectorObject,
  seg: MoveSegment | null,
): GroundProfile | null {
  if (!seg || worldModeOf(state) !== "terrain") return null;
  // **沿求解器实际走的那条线**（含绕障折线）—— 见 `solverRoute`：两边不同线就会"人还没走到、
  // 高度已经爬到前面去了"。
  const pts = resamplePolyline(solverRoute(state, seg), PROFILE_STEP);
  if (pts.length < 2) return null;

  const key = `${object.id}|${seg.id}`;
  const loco = locomotionOf(state, object);
  let memo = profileMemo.get(key);
  if (
    !memo ||
    memo.objects !== state.objects ||
    memo.pts.length !== pts.length
  ) {
    const ys: number[] = [standingHeightFor(state, object, pts[0].x, pts[0].z)];
    const lens: number[] = [0];
    for (let i = 1; i < pts.length; i += 1) {
      ys.push(supportUnder(state, pts[i].x, pts[i].z, ys[i - 1], loco.maxStep, object.id).y);
      lens.push(lens[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
    }
    memo = { objects: state.objects, pts, ys, lens };
    profileMemo.set(key, memo);
  }
  return memo;
}

/** MOVE 段的折线（段首 → 路径点 → 段尾），与路径标记同源。 */
function segmentPolyline(seg: MoveSegment): Vec2[] {
  const pts: Vec2[] = [{ x: seg.startX, z: seg.startZ }];
  for (const p of seg.points ?? []) pts.push({ x: p.x, z: p.z });
  pts.push({ x: seg.endX, z: seg.endZ });
  return pts;
}

/**
 * **求解器实际走的那条路线**：畅通 = 作者画的那条折线；被环境（set 资产）挡住时 = 绕障折线。
 *
 * 位置的唯一出处是 `solver.basePosition` → `segmentPosition(seg, time, routeObstaclesFor(...))`，
 * 它走的就是这条线。所以**高度剖面必须沿同一条线累进** —— 两边各用一条线时，绕行段比原折线
 * 长，"同一条弧长分数"在两条线上落在**不同地方**：
 * 位置按绕行线（偏后）、高度按原折线（偏前）⇒ 人会被画在路线**前面**的高度上。
 * 作者实测：人还在梯子起点（脚下那张面 5.66m），渲染高度却已经是 **11.18m**（差 5.52m）——
 * 这就是那份"瞬时坐标"读数里的 `差`。
 */
function solverRoute(state: DirectorState, seg: MoveSegment): Vec2[] {
  return segmentRoutePoints(seg, routeObstaclesFor(state, seg));
}

/** 按 `step` 等距重采样折线（首尾必留）。 */
function resamplePolyline(route: Vec2[], step: number): Vec2[] {
  const out: Vec2[] = [{ x: route[0].x, z: route[0].z }];
  let carry = 0;
  for (let i = 1; i < route.length; i += 1) {
    let ax = route[i - 1].x;
    let az = route[i - 1].z;
    const bx = route[i].x;
    const bz = route[i].z;
    let len = Math.hypot(bx - ax, bz - az);
    while (carry + len >= step) {
      const need = step - carry;
      const f = need / len;
      const nx = ax + (bx - ax) * f;
      const nz = az + (bz - az) * f;
      out.push({ x: nx, z: nz });
      ax = nx;
      az = nz;
      len -= need;
      carry = 0;
    }
    carry += len;
  }
  const tail = route[route.length - 1];
  const last = out[out.length - 1];
  if (Math.hypot(tail.x - last.x, tail.z - last.z) > 1e-6) out.push({ x: tail.x, z: tail.z });
  return out;
}

/**
 * 这一刻对象被**哪一段**驱动 —— 与 `solver.basePosition`（人实际站在哪）**同一套规则**。
 * 高度的唯一合法输入就是这个"驱动段"，因为**高度必须跟着位置走**。
 *
 * ```
 * ① 时间早于第一段        → null（还没被驱动：位置 = 摆放原点，高度也得按脚下那片地算）
 * ② 落在某段内            → 那一段（多段重叠时取**时间上最早**的那段 —— 与求解器一致）
 * ③ 段与段的间隙          → **刚结束的那一段**（位置停在它的终点，高度也必须是它的终点）
 * ```
 *
 * ## 为什么要写死"与求解器同源"
 *
 * 先前这里挑的是"**时间上最近**的那段"，而求解器挑的是"**时间排序后第一个活跃**的段"。
 * 只要有两段重叠（时间轴上叠在一起、或数组顺序 ≠ 时间顺序），两边就会挑到**不同的段**：
 * 人在这段的终点、高度却按那段的起点算 —— 表现就是**人浮在半空**（实测：位置在楼顶、
 * 高度取自另一段坡脚 ⇒ 凭空高出好几米）。这不是"参数没调好"，是两个出处。
 *
 * 另一个必须保留的行为：**路线终点设在楼梯中间**时，走完之后没有活跃段了 —— 若此时退回
 * "以 `baseY` 封顶"的老规则，演员会当场掉回地面（`baseY` 缺省 = 0 时上限只有 `maxStep`）。
 * 所以 ③ 沿用刚结束那段的剖面：停在哪就是哪。
 */
function drivingSegment(
  state: DirectorState,
  objectId: string,
  time: number,
): MoveSegment | null {
  const ss = state.segments
    .filter((s) => s.object === objectId)
    .sort((a, b) => a.timeStart - b.timeStart);
  if (ss.length === 0 || time < ss[0].timeStart) return null;
  const active = ss.find((s) => time >= s.timeStart && time <= s.timeEnd);
  if (active) return active;
  return [...ss].reverse().find((s) => time > s.timeEnd) ?? null;
}

/**
 * **沿活跃段从段首累进**求脚下地面高度。
 *
 * ## 为什么不能只看 `(x, z)`
 *
 * 老规则（`standingHeightFor`）每点独立：取"顶面 ≤ `baseY + maxStep` 的最高面"。
 * 对**连续坡面**（楼梯 / 斜坡）这等于给演员钉了一个天花板 —— `baseY` 缺省是 0 时上限
 * 只有 `maxStep = 0.35`，于是演员在楼梯上永远升不过 0.35：**几何在升、人不动，看起来
 * 就是"穿过台阶"**（作者得手动把 `baseY` 填成楼梯顶面才行，见 docs/3d/00 §9.15 ④）。
 *
 * 对**叠层**几何更糟：螺旋楼梯的顶层正压在底层上方，同一个 `(x, z)` 有 0.0 与 2.4 两个面，
 * 单看 `(x,z)` 根本无从选择（`topAt` 取最高 ⇒ 会直接跳到顶层）。
 *
 * 高度本质上取决于**你怎么上来**，所以从段首开始一步一步滚：
 * `h_{k+1} = supportUnder(…, fromY = h_k, maxStep)` —— 与 `reach.ts` 的 `profileAlong`
 * 同一手法（天花板随上一点滚动），只是落脚判据用 `supportUnder`（坡面按坡脚 / 坡度判，
 * 与 `avoidance.isPassable` 同源）。段首高度仍取作者摆放的层高 `baseY`。
 *
 * ## 缓存
 *
 * 逐点累进是 O(采样数 × 物体数)，而 `pathHeightAt` 每帧被调用很多次 —— 所以按
 * `(对象, 段)` 缓存整条剖面，`revision` 一变就重算（它只依赖几何与路线，与时间无关）。
 */
function progressiveGroundAt(
  state: DirectorState,
  object: DirectorObject,
  seg: MoveSegment | null,
  time: number,
  x: number,
  z: number,
): number {
  if (!seg) return standingHeightFor(state, object, x, z);
  const profile = groundProfile(state, object, seg);
  if (!profile) return standingHeightFor(state, object, x, z);

  // 取哪一段剖面**必须按段内进度**，不能按"离谁近"：螺旋楼梯的路径在 XZ 上自我重叠
  // （顶层正压在底层上方），就近查会取到顶层，人一上楼梯就跳到顶（实测轨迹 0.89 → 0.45 → …）。
  // 逐点累进本身就是"沿路径从段首走来"的语义，进度才是唯一的定位参数。
  const idx = Math.min(
    profile.ys.length - 1,
    Math.max(0, Math.round(segmentProgressAt(seg, time) * (profile.ys.length - 1))),
  );
  return profile.ys[idx];
}

/* ------------------------------------------------- 路线有多高（线 / 球 / 拾取共用） */

/**
 * 路径线的**行走高度折线**（与 `pathHeightAt` 的累进剖面同源）。
 *
 * 采样点直接用剖面的稠密采样（≤ `PROFILE_STEP`，附加的顶点高度是沿原折线等距细分的）：
 * 步长必须 ≤ `maxStep / tan(maxSlope)`，否则"上一点高度 + 一步"够不到下一个采样点的面，
 * 链条会在半途断掉 —— 线会重新掉回地面，正是要修的这个毛病。
 *
 * planar / 无段退回 `samplePath` + `standingHeightFor`（与扩展前逐像素一致）。
 *
 * @param lift 离地抬升（默认 0 = 贴着行走面；路径标记另有自己的抬升常量）
 */
export function routePolyline(
  state: DirectorState,
  segment: MoveSegment,
  objectId: string,
  lift = 0,
): Array<[number, number, number]> {
  const object = state.objects.find((o) => o.id === objectId);
  const profile = object ? groundProfile(state, object, segment) : null;
  if (!object || !profile) {
    return samplePath(segment).map((p) => [
      p.x,
      (object ? standingHeightFor(state, object, p.x, p.z) : 0) + lift,
      p.z,
    ] as [number, number, number]);
  }
  return profile.pts.map((p, i) => [p.x, profile.ys[i] + lift, p.z] as [number, number, number]);
}

/**
 * 段折线**各顶点**（段首 → 中间路径点 → 段尾）处的行走高度。
 *
 * 给路径标记（球 / 端点把手 / 交接徽标）与它们的屏幕拾取用 —— 两边吃同一份，
 * 否则又是"线画对了、球却浮在旁边点不中"。顶点在剖面里按**里程**定位（线性插值）：
 * 剖面本身是沿路线等距采样的，按序号取会在坡上偏出小半个步长。
 */
export function routeVertexHeights(
  state: DirectorState,
  object: DirectorObject,
  seg: MoveSegment,
): number[] {
  const verts = segmentPolyline(seg);
  const profile = groundProfile(state, object, seg);
  if (!profile) return verts.map((v) => standingHeightFor(state, object, v.x, v.z));

  // 顶点里程取**实际路线**上的里程：绕障只是"在两点之间插点"，原顶点仍在路线上（按坐标对上）。
  // 不能按原折线累加 —— 绕行段更长，标记会整体挪到路线前面（与高度那处同一个坑）。
  const route = solverRoute(state, seg);
  const lens = new Array<number>(route.length).fill(0);
  for (let i = 1; i < route.length; i += 1) {
    lens[i] = lens[i - 1] + Math.hypot(route[i].x - route[i - 1].x, route[i].z - route[i - 1].z);
  }
  const total = lens[lens.length - 1] || 1;
  const profileTotal = profile.lens[profile.lens.length - 1] || 0;

  return verts.map((v) => {
    let best = 0;
    let bestD = Number.POSITIVE_INFINITY;
    for (let i = 0; i < route.length; i += 1) {
      const d = Math.hypot(route[i].x - v.x, route[i].z - v.z);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    const target = (lens[best] / total) * profileTotal;
    let k = 0;
    while (k < profile.lens.length - 2 && profile.lens[k + 1] < target) k += 1;
    const l0 = profile.lens[k];
    const l1 = profile.lens[k + 1] ?? l0;
    const t = l1 > l0 ? Math.min(1, Math.max(0, (target - l0) / (l1 - l0))) : 0;
    return profile.ys[k] + ((profile.ys[k + 1] ?? profile.ys[k]) - profile.ys[k]) * t;
  });
}

/**
 * 段折线**某一个顶点**处的行走高度：`index` 0 = 段首、-1 = 段尾（负数为从尾部数）。
 * 渲染路径标记与 `pick.ts` 的屏幕命中都只能走这里 —— **同源**是"亮起来的一定点得中"的前提。
 */
export function segmentVertexY(state: DirectorState, segment: MoveSegment, index: number): number {
  const object = state.objects.find((o) => o.id === segment.object);
  if (!object) return 0;
  const ys = routeVertexHeights(state, object, segment);
  const i = index < 0 ? ys.length + index : index;
  return ys[Math.min(ys.length - 1, Math.max(0, i))] ?? 0;
}

/**
 * 脚下地面的**台阶 y 低通**：把「走过台阶边缘时地面整跳一级」抹成一小段短坡。
 *
 * ## 为什么放在这里
 *
 * `pathHeightAt` 是高度的唯一权威（渲染 / 相机 / 姿态共用）。在**源头**抹平一次，
 * 身体与镜头就自动同拍；只平滑其中一方，两者必然错拍（相机侧踩过这个坑：
 * 只平滑机位不平滑瞄准点，镜头会在每级台阶处先仰后俯，比不平滑还难看）。
 *
 * ## 采样的是"对象自己走过的位置"
 *
 * 不是"同一 (x,z) 处随时间变化的地面" —— 后者恒为常数、没有意义。所以沿它自己的
 * 路径回溯采样（`objectPosition`，与求解器同源：含绕障折线 / 编队位移 / 约束）。
 * 窗内**最新一点用调用方给的 (x,z)**，保证与当前帧连续（调用方传的就是求解器算出的位置）。
 *
 * ## 边界
 *
 * - **planar 短路**：地面恒 0，平均还是 0 ⇒ 逐像素不变（§22 / §28 同一守卫）。
 * - **不跨越段边界**：下界钳到当前段起点，与相机侧防抖同一条约定。
 * - 只作用于**无弧线**的老路径；弧线（跳跃 / 攀爬）是作者显式编排的高度，必须逐值原样。
 */
function steppedGroundAt(
  state: DirectorState,
  object: DirectorObject,
  x: number,
  z: number,
  time: number,
): number {
  // **驱动段必须和求解器挑的是同一个**（见 `drivingSegment`）：段还没开始 → 人还在自己的
  // 摆放位置上；段间隙 → 人停在上一段的终点。挑错段就会"位置在一处、高度在另一处"⇒ 浮空。
  const seg = drivingSegment(state, object.id, time);
  // 落脚高度走**沿路径从段首累进**的剖面（见 `progressiveGroundAt`）：
  // 每点独立、以 baseY 当上限的老规则会让 baseY=0 的演员在楼梯上永远升不过 maxStep。
  const raw = progressiveGroundAt(state, object, seg, time, x, z);

  if (worldModeOf(state) !== "terrain") return raw;
  const lo = Math.max(seg ? seg.timeStart : 0, time - STEP_Y_WINDOW);
  const span = time - lo;
  if (span < 1e-3) return raw;

  const samples = Math.max(2, Math.round(span / STEP_Y_STEP) + 1);
  let sum = 0;
  let count = 0;
  for (let i = 0; i < samples; i += 1) {
    const tk = lo + (span * i) / (samples - 1);
    const p = i === samples - 1 ? { x, z } : objectPosition(state, object.id, tk);
    sum += progressiveGroundAt(state, object, seg, tk, p.x, p.z);
    count += 1;
  }
  return count ? sum / count : raw;
}

/**
 * **离地量**（米）：只在「该段有生效弧线」时才可能非零。
 *
 * 无弧线时高度是"瞬时垂直对齐"——身体永远贴着脚下地面。**台阶 y 低通不改变这条**：
 * 它抹平的是地面本身，身体仍贴在那个被抹平的地面上，所以离地量恒为 0。
 * 这里必须**显式**返回 0，否则低通之后「刚下台阶」的那一瞬会被误判成离地，
 * 于是跟跳防抖会锁住机位高度、跳跃姿势与时间轴底纹也会误报。
 *
 * 判据的唯一出处：`stance.airborneOf`（跳跃姿势 / 时间轴底纹）与
 * `cameraSolver` 的跟跳防抖都调这里。
 */
export function airborneLiftAt(
  state: DirectorState,
  object: DirectorObject,
  x: number,
  z: number,
  time: number,
): number {
  if (object.role === "set") return 0;
  const seg = activeSegmentAt(state, object.id, time);
  if (!seg || !arcActive(state, seg)) return 0;
  const y0 = groundAtStart(state, object, seg);
  const y1 = groundAtEnd(state, object, seg);
  // 与 `pathHeightAt` 同一道闸：平弧线（起落面等高，比如"走上去"留在段上的残弧）不产生高度。
  if (arcIsFlat(seg.arc!, y0, y1)) return 0;
  // 离地量 = 弧线高度 − **行走高度**（累进剖面）。旧公式 `pathHeightAt − standingHeightFor`
  // 是"无弧线分支 = 瞬时对齐"时代的写法；无弧线分支改成累进剖面后，楼梯上剖面**合法地**
  // 高出被 `baseY + maxStep` 封顶的 `standingHeightFor`，差值不再是 0 —— 不能再拿它当离地量。
  const walk = steppedGroundAt(state, object, x, z, time);
  return arcAtU(seg.arc!, segmentProgressAt(seg, time), y0, y1) - walk;
}

/**
 * 段的**起跳面 / 落点面**高度（弧线的基准）。
 *
 * 对外暴露是为了让可达性分档（`engine/reach.ts`）与渲染吃同一份起落面 ——
 * 各自算一遍就会出现"线画在 1.2m、包络图按 0.9m 判"的分叉。
 * 对象不存在 → null。
 */
export function arcEndHeights(
  state: DirectorState,
  segment: MoveSegment,
): { y0: number; y1: number } | null {
  const object = state.objects.find((o) => o.id === segment.object);
  if (!object) return null;
  return { y0: groundAtStart(state, object, segment), y1: groundAtEnd(state, object, segment) };
}

/**
 * **高度诊断探针**：把 `pathHeightAt` 内部的三条候选路径**同时**算出来。
 *
 * `pathHeightAt` 返回的 `y` 一定等于其中之一 —— 所以"人浮空"时读一次就能定案：
 *
 * | 字段 | 含义 | 说明 |
 * |---|---|---|
 * | `profile` | 逐步剖面在**当前进度**处的值 | 无弧线时的正常来源（沿路线从段首累进） |
 * | `arc` | 弧线（跳跃）在该处的高度 | 只在段上有生效弧线时非 `null` |
 * | `plain` | `standingHeightFor`（以 `baseY + maxStep` 封顶） | planar / 无段时的回落 |
 *
 * `value` = `pathHeightAt` 真正返回的那个数（= 上面某个），`ownerId` = `heightOwnerOf`
 * 之后的对象（编队里是队长）。只给画布上那块读数用，冷路径。
 */
export interface HeightProbe {
  seg: string | null;
  timeStart: number;
  timeEnd: number;
  progress: number;
  profile: number;
  arc: number | null;
  plain: number;
  value: number;
}

/** 见 `HeightProbe`。`owner` 传 `heightOwnerOf` 的结果（渲染与它同源）。 */
export function heightProbe(
  state: DirectorState,
  owner: DirectorObject,
  objectId: string,
  x: number,
  z: number,
  time: number,
): HeightProbe {
  const driving = drivingSegment(state, objectId, time);
  const progress = driving ? segmentProgressAt(driving, time) : 0;
  const profile = driving
    ? progressiveGroundAt(state, owner, driving, time, x, z)
    : standingHeightFor(state, owner, x, z);
  let arc: number | null = null;
  if (driving && arcActive(state, driving)) {
    const y0 = groundAtStart(state, owner, driving);
    const y1 = groundAtEnd(state, owner, driving);
    arc = arcIsFlat(driving.arc!, y0, y1) ? null : arcAtU(driving.arc!, progress, y0, y1);
  }
  return {
    seg: driving ? driving.id : null,
    timeStart: driving ? driving.timeStart : 0,
    timeEnd: driving ? driving.timeEnd : 0,
    progress,
    profile,
    arc,
    plain: standingHeightFor(state, owner, x, z),
    value: pathHeightAt(state, owner, x, z, time),
  };
}

/**
 * 便捷：按 id 取高度（`pathGroundAt` 的弧线感知版本）。找不到对象 → 0。
 */
export function pathHeightOfId(
  state: DirectorState,
  objectId: string,
  x: number,
  z: number,
  time: number,
): number {
  const object = state.objects.find((o) => o.id === objectId);
  return object ? pathHeightAt(state, object, x, z, time) : 0;
}

/**
 * 段的**弧线感知**路径折线（用于把跳跃轨迹画成一条弓形线）。
 *
 * 与 `routePolyline` 的区别：那条按**里程**取行走高度（贴脚下那层面），画不出"跳起来"；
 * 这条有生效弧线时按**归一化里程**取弧线高度，于是轨迹线会跟着弧线鼓起来。
 * 没有生效弧线（无 `arc` / planar / 弧线为空）时两边合一 —— 都是 `routePolyline`。
 *
 * 采样点与运动求解共用 `samplePath`（同一份水平路径），y 由弧线派生 —— 与决策 4 一致：
 * **路径决定 x/z，几何（弧线）决定 y。**
 *
 * @param state    场景
 * @param segment  段
 * @param objectId 主体 id（取能力表 / 起落面用）
 * @param lift     离地抬升（默认沿用路径标记的抬升，让线贴在标记下方一点）
 */
export function arcPolyline(
  state: DirectorState,
  segment: MoveSegment,
  objectId: string,
  lift = 0,
): Array<[number, number, number]> {
  const object = state.objects.find((o) => o.id === objectId);
  const pts = samplePath(segment);
  if (!object || !arcActive(state, segment)) {
    // 没有弧线：与无弧线段**完全同一条** —— 走累进剖面的行走高度（见 `routePolyline`）。
    // 这里原先是逐点 `standingHeightFor`（以 baseY 封顶），上楼梯的段会被画成"扎回地面"。
    return routePolyline(state, segment, objectId, lift);
  }

  // 累计弧长 → 每个采样点的归一化里程 u。
  const lens = new Array<number>(pts.length).fill(0);
  for (let i = 1; i < pts.length; i += 1) {
    lens[i] = lens[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
  }
  const total = lens[lens.length - 1] || 1;
  const y0 = groundAtStart(state, object, segment);
  const y1 = groundAtEnd(state, object, segment);
  if (arcIsFlat(segment.arc!, y0, y1)) {
    // 弧线为空（起落面等高）：按行走高度画，与无弧线一致。
    return routePolyline(state, segment, objectId, lift);
  }
  return pts.map((p, i) => {
    const u = lens[i] / total;
    const y = arcAtU(segment.arc!, u, y0, y1);
    return [p.x, y + lift, p.z] as [number, number, number];
  });
}
