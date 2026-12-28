import {
  MutableRefObject,
  Profiler,
  Suspense,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Canvas, ThreeEvent, useFrame, useThree } from "@react-three/fiber";
import { setCaptureCanvas } from "../engine/videoExport";
import { Html, Line, OrbitControls, PerspectiveCamera } from "@react-three/drei";
import * as THREE from "three";
import { MarkerHover, useDirectorStore } from "../state/directorStore";
import { AssetCategory, DirectorObject, DirectorState, Handoff, HandoffMode, JointName, MoveSegment, NameVisibility, PathPoint, Pose, Vec2 } from "../domain/schema";
import { buildArcLut, pathChain, pointAtArcLength, samplePath } from "../engine/path";
import { nameVisible, sceneTakesOverNames } from "../engine/nameVisibility";
import {
  hitCameraRay,
  hitCameraPathPointScreen,
  hitEndpointScreen,
  hitObjectRay,
  hitPath,
  hitPathPointScreen,
  hitStairPathPointScreen,
} from "../engine/pick";
import { nearestOnCamPath } from "../engine/cameraPath";
import { baseHeading, formationForwardShift, formationSlotOf, objectFacing, objectPosition, routeObstaclesFor } from "../engine/solver";
import {
  ENDPOINT_MARKER_LIFT,
  FOLLOW_LINK_LIFT,
  HANDOFF_BADGE_LIFT,
  POINT_MARKER_LIFT,
  objectBottom,
  objectTop,
  pathGroundAt,
  snapElevation,
  standingHeightFor,
  supportUnder,
} from "../engine/ground";
import { raycastGround } from "../engine/raycast";
import {
  pathHeightAt,
  arcPolyline,
  arcEndHeights,
  arcActive,
  heightProbe,
  routePolyline,
  segmentVertexY,
} from "../engine/pathHeight";
import {
  STAIR_HANDLE_LIFT,
  STAIR_TREAD_THICKNESS,
  stairBounds,
  stairFillBottom,
  stairHandleY,
  stairTreads,
} from "../engine/stair";
import { bodyHeightAt, heightOwnerOf, stanceOf } from "../engine/stance";
import { arcAtU, arcHeightAt, arcIsFlat } from "../engine/arc";
import { sampleArcHits } from "../engine/jump";
import {
  dragReachHint,
  isRouteAnchor,
  REACH_STYLES,
  segmentSpans,
  ReachSpan,
  ReachStyle,
} from "../engine/reach";
import { actionPoseAt, staticPoseWeight } from "../engine/actionPose";
import { RUN_SPEED } from "../engine/locomotion";
import { MODEL_CONFIG } from "../engine/modelConfig";
import { HumanoidGLB, ModelBoundary } from "./HumanoidModel";
import { animalModelOf } from "../engine/animalModels";
import {
  activeCameraMove,
  computeFrame,
  lensFovDeg,
  sampleCameraPath,
  solveCamera,
} from "../engine/cameraSolver";
import { cameraAxis } from "../engine/axis";
import { EffectComposer, DepthOfField, ChromaticAberration, Bloom, Vignette } from "@react-three/postprocessing";
import type {
  DepthOfFieldEffect,
  BloomEffect,
  ChromaticAberrationEffect,
  VignetteEffect,
} from "postprocessing";
import { bokehScaleForLens, focusRangeForLens, liveShot } from "../engine/shotFocus";
import { objectRate, stratumRateAt } from "../engine/timeMap";
import { blockingAssets } from "../engine/occlusion";
import { segmentRoutePoints } from "../engine/path";
import { screenToGround, viewRef } from "../engine/viewBridge";
import { StreetPartMesh, StreetGround } from "./StreetSet";
import { LayoutModel } from "./LayoutModel";
import { ASSET_ORDER, ASSET_PRESETS } from "../engine/assetPresets";
import { groupTemplatesByCategory } from "../domain/templates";
import {
  aspectValue,
  FORMATION_LABELS,
  FormationKind,
  FORMATION_MORPH_SECONDS,
  FRAMING_LABELS,
  MOTION_LABELS,
  objectDisplayName,
  SIDE_LABELS,
  VIEW_LABELS,
} from "../domain/schema";
import { ArrayPanel } from "./ArrayPanel";
import { RadialRing, PointRadialRing, CameraPointRadialRing } from "./RadialRing";
import { LockBadge } from "./LockBadge";
import { hasObjectActions, markerOwnerRing } from "../engine/objectActions";
import { planStairLink } from "../engine/stairLink";

const GROUND_PLANE = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const TARGET = new THREE.Vector3(0, 0, 0);
const BASE_DISTANCE = 26;
const DIRECTOR_FOV = 40;

/** 路径标记（转折点 / 起终点把手）的屏幕命中半径：比图形本身大一圈，鼠标不必精确压在标记上。
 *  按像素而非世界单位给，缩放与移机都不会改变手感；端点是公认最难点的那个，故单独放大。 */
const POINT_PICK_PX = 24;
const ENDPOINT_PICK_PX = 26;
/** 相机 PATH 路径点（含首尾端点）的屏幕命中半径（px）。 */
const CAM_POINT_PICK_PX = 26;
/** 相机 PATH 路径线（拖动加点）的屏幕命中带宽（px）。 */
const CAM_LINE_PICK_PX = 12;

/** 高度手柄的标高吸附半径（世界米）：拖到另一个盒子的顶面附近就自动对齐。
 *  没有它就只能靠落点自动吸附去堆叠，手工微调差几厘米就是穿模或悬空。 */
const HEIGHT_SNAP = 0.35;

/** 悬停标记是否已经是同一个：省掉每次 pointermove 都写一遍 store。 */
function sameMarker(a: MarkerHover | null, b: MarkerHover | null): boolean {
  if (!a || !b) return a === b;
  // 相机 / 楼梯的把手没有 segmentId（挂在相机 / 对象上），只比 kind + id。
  if (a.kind === "cameraPoint" || a.kind === "stairPoint") {
    return b.kind === a.kind && b.id === a.id;
  }
  if (b.kind === "cameraPoint" || b.kind === "stairPoint") return false;
  return a.kind === b.kind && a.segmentId === b.segmentId && a.id === b.id;
}

type DragState =
  // start = 按下瞬间「真正会被移动的那个对象」的位置快照（团队成员时是锚点）。
  // 拖动一律按 start + 累计位移计算，绝不能拿上一帧的位置再叠加（那会指数级漂移）。
  // prev / layer 供「跨层重锚」用：射线命中的面在棱边处水平坐标会跳，见 dragTarget。
  | {
      kind: "object";
      id: string;
      moved: boolean;
      origin: Vec2;
      start: Vec2;
      prev: Vec2;
      layer: string;
      /** 本次手势**真正会移动**的对象集合（团队成员时是整队）。
       *  拾取时必须全部排除：它们正跟着指针走，若参与拾取就会命中"自己的顶面"，
       *  每帧把自己再抬高一个身高 —— 表现为疯狂抖动、永远放不下来。见 `engine/raycast`。 */
      movers: ReadonlySet<string>;
    }
  // moved / origin 用于区分「轻点」与「拖动」：轻点唤起环形菜单，拖动则正常搬点。
  | { kind: "point"; segmentId: string; pointId: string; moved: boolean; origin: Vec2 }
  | { kind: "endpoint"; segmentId: string; which: "start" | "end"; moved: boolean }
  | { kind: "new"; segmentId: string; origin: Vec2; current: Vec2 }
  | { kind: "draw"; objectId: string }
  | { kind: "camerapoint"; moveId: string; pointId: string; moved: boolean; origin: Vec2 }
  // 拖抽象楼梯的路径点：只改这一个点的 x/z，坡度 / 平台 / 踏步全部自动重算。
  | { kind: "stairpoint"; objectId: string; pointId: string; moved: boolean; origin: Vec2 }
  // 按住相机路径线拖动加点：insertAt = 插入位置，y = 落点高度（取被按线段中点高度）。
  | {
      kind: "cameraNew";
      moveId: string;
      insertAt: number;
      y: number;
      moved: boolean;
      origin: Vec2;
      current: Vec2;
    }
  // 拖高度手柄改 baseY。按屏幕纵向位移折算世界高度，起点与折算率都在按下时锁定 ——
  // 拖拽中途相机若被转走，手感会变但不会跳。
  | {
      kind: "height";
      id: string;
      startBaseY: number;
      startClientY: number;
      /** 该深度下 1 像素对应多少世界米。 */
      worldPerPixel: number;
    }
  // 拖弧顶把手改 `arc.apex`。与 height 同构：屏幕纵向位移 → 世界高度，
  // 起点与折算率按下时锁定，于是拖拽途中转相机手感会变但不会跳。
  | {
      kind: "apex";
      segmentId: string;
      startApex: number;
      startClientY: number;
      worldPerPixel: number;
    };

function groundPoint(event: ThreeEvent<PointerEvent>): Vec2 | null {
  if (event.ray) {
    const hit = new THREE.Vector3();
    if (event.ray.intersectPlane(GROUND_PLANE, hit)) return { x: hit.x, z: hit.z };
  }
  // event.point 同样是射线与地面平面的交点，只有射线几乎平行于地面时两者才都取不到。
  const onPlane = event.point as { x: number; z: number } | undefined;
  return onPlane ? { x: onPlane.x, z: onPlane.z } : null;
}

/** 射线与「高度 y = h 的水平面」的交点：用于拖拽悬在空中的把手（相机路径点）。
 *  投到地面（y=0）会让把手整体偏出光标，看着像漂移 / 不跟手。 */
function planePointAtHeight(event: ThreeEvent<PointerEvent>, h: number): Vec2 | null {
  if (!event.ray) return null;
  const hit = new THREE.Vector3();
  if (!event.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -h), hit)) return null;
  return { x: hit.x, z: hit.z };
}

/** 地面网格的格子边长（米）。与旧 `gridHelper` 一致：1m 一格，作者用步子就能估距离。 */
const GROUND_GRID_CELL = 1;
/** 网格开始淡出 / 完全消失的半径（米）。**必须明显小于地面平面**，否则又会在别处露出边。 */
const GROUND_GRID_FADE_FROM = 18;
const GROUND_GRID_FADE_TO = 55;
/**
 * 地面平面半径（米）。取的比网格大一个量级 —— 网格是**淡出**的（没有边），
 * 地面却是实心的：它一断就又是一条边，所以让它远到正常取景里根本看不到。
 */
const GROUND_HALF = 300;

/**
 * 地面网格：程序化的 1m 格线 + 距离淡出。
 *
 * ## 为什么不用 `gridHelper`（原来就是它）
 *
 * `gridHelper` 是**有限**的：`args = [40, 40]` 意味着网格在 ±20m 整齐断掉 —— 地面上
 * 于是出现一条人造的"世界边界"，作者一缩小就看见。而"把它放大到盖住整块地面"并不能解决：
 * 远处的格线挤到亚像素，整片会糊成摩尔纹（比一条直边更难看）。
 *
 * 所以这里自己画：格线按屏幕导数（`fwidth`）抗锯齿，不透明度随距离衰减，
 * **在到达地面边缘之前就已经淡没** —— 边界不是被藏起来，而是根本不成立。
 *
 * 轴心的两条线（x=0 / z=0）保留更亮的颜色：那是有用的定位参照，不是装饰。
 */
function GroundGrid() {
  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        uniforms: {
          uLine: { value: new THREE.Color("#182132") },
          uAxis: { value: new THREE.Color("#2f3d57") },
          uCell: { value: GROUND_GRID_CELL },
          uFadeFrom: { value: GROUND_GRID_FADE_FROM },
          uFadeTo: { value: GROUND_GRID_FADE_TO },
        },
        vertexShader: /* glsl */ `
          varying vec2 vXZ;
          void main() {
            // 平面几何在本地是 XY；绕 X 转 -90° 后即世界 XZ（本地 +y → 世界 −z，取反补偿）。
            vXZ = vec2(position.x, -position.y);
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: /* glsl */ `
          uniform vec3 uLine;
          uniform vec3 uAxis;
          uniform float uCell;
          uniform float uFadeFrom;
          uniform float uFadeTo;
          varying vec2 vXZ;

          void main() {
            vec2 g = vXZ / uCell;
            // 到最近格线的距离，单位是"像素"：除以屏幕导数 ⇒ 线宽恒定、永不摩尔纹。
            vec2 w = max(fwidth(g), vec2(1e-5));
            vec2 d = abs(fract(g - 0.5) - 0.5) / w;
            float line = 1.0 - clamp(min(d.x, d.y), 0.0, 1.0);

            // 轴心两条：宽度按屏幕给（缩放时不会跟着变粗），亮度更高。
            vec2 onAxis = step(abs(g), max(w * 1.5, vec2(0.02)));
            float axisLine = max(onAxis.x, onAxis.y);

            // 距离淡出：到 FADE_TO 处彻底消失 —— 于是"网格的边"这件事不存在。
            float fade = 1.0 - smoothstep(uFadeFrom, uFadeTo, length(vXZ));
            float alpha = max(line, axisLine) * fade;
            if (alpha < 0.003) discard;

            gl_FragColor = vec4(mix(uLine, uAxis, axisLine), alpha);
            #include <colorspace_fragment>
          }
        `,
      }),
    [],
  );
  return (
    <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.01, 0]} material={material}>
      {/* 网格几何只需盖住淡出半径；更远的地方它已经透明了。 */}
      <planeGeometry args={[GROUND_GRID_FADE_TO * 2 + 10, GROUND_GRID_FADE_TO * 2 + 10]} />
    </mesh>
  );
}

/** 地面交点的最大可信距离（世界单位）。
 *  相机压到接近水平时，视线与地面的交点在极远处（上千甚至上万单位），
 *  拿它当拖拽目标就会把物体瞬间甩到画布外沿。超过此距离的点一律丢弃，
 *  让物体留在上一次有效位置 —— 宁可「这一帧拖不动」，也不要「飞出去」。 */
const GROUND_HIT_MAX = 300;

/**
 * 拖拽目标点：光标射线命中的**那个面**（含高度与身份）。
 *
 * 为什么不能像扩展前那样只投到 y=0 平面：低机位下指着 3m 平台的顶面时，
 * 平面投影落在平台**后面**的地上，落点反查得到 0 ——「明明指着平台，东西却掉到地上」。
 *
 * 面拾取自己也有代价：**水平坐标在棱边处会跳** `h / tan(俯角)`（30° 俯角下 h=3 就是 5.2m）。
 * 所以调用方在**层发生变化的那一帧**把拖拽起点重锚一次（见 handleMove），
 * 把跳变量吸收进 origin，物体就不会瞬移。
 *
 * planar 模式下 `raycastGround` 只返回 y=0 基准面，layer 恒为同一个值 ⇒
 * 重锚分支永不触发，拖拽行为与扩展前逐帧一致。
 *
 * @param forceTerrain 本次拖拽强制按 3D 语义拾取（按住 Shift）。
 *   注意它同时会影响 `layer` —— 所以在拖拽途中按下 / 松开 Shift 会走一次重锚，
 *   把层切换带来的水平跳变吸收掉，盒子不会因为按了个键就飞出去。
 * @param excludeIds 本次手势正在移动的对象集合（团队成员要全给）。
 *   必须排掉，否则盒子会拾取到自己的顶面、每帧再抬高一次 —— 就是那个"疯狂抖动"。
 */
interface DragTarget {
  x: number;
  z: number;
  layerY: number;
  /** 层的身份（面所属对象 id；基准面用哨兵）。层变化 = 需要重锚。 */
  layer: string;
  /** 交点是否可信：近水平射线会给出极远的交点，那一帧不能用来拖动。 */
  usable: boolean;
}

const GROUND_LAYER = "__ground__";

function dragTarget(
  event: ThreeEvent<PointerEvent>,
  forceTerrain?: boolean,
  excludeIds?: ReadonlySet<string>,
): DragTarget | null {
  const ray = event.ray;
  if (ray) {
    const hit = raycastGround(
      useDirectorStore.getState().state,
      ray,
      forceTerrain,
      excludeIds,
    );
    if (hit) {
      const reach = Math.hypot(hit.x - ray.origin.x, hit.z - ray.origin.z);
      return {
        x: hit.x,
        z: hit.z,
        layerY: hit.y,
        layer: hit.objectId ?? GROUND_LAYER,
        usable: reach <= GROUND_HIT_MAX,
      };
    }
    return null;
  }
  const fallback = groundPoint(event);
  return fallback
    ? { x: fallback.x, z: fallback.z, layerY: 0, layer: GROUND_LAYER, usable: true }
    : null;
}

/** 地面交点是否可信：按到相机的距离判定，挡掉近水平射线产生的极远交点。 */
function groundHitUsable(event: ThreeEvent<PointerEvent>, point: Vec2): boolean {
  const ray = event.ray;
  if (!ray) return true;
  return Math.hypot(point.x - ray.origin.x, point.z - ray.origin.z) <= GROUND_HIT_MAX;
}

/**
 * 光标射线是否正压在某相机的 PATH 路径点上。
 * 播放头在第一帧时，相机解算位置正好等于路径起点，相机代理（机身 / 无人机）会盖住蓝点并抢走点击；
 * 这里让代理让路（不 stopPropagation），把事件继续交给地面把手去拾取路径点。
 */
function cameraPathPointUnder(event: ThreeEvent<PointerEvent>, cameraId: string): boolean {
  const ray = event.ray;
  if (!ray) return false;
  const v = new THREE.Vector3();
  for (const m of useDirectorStore.getState().state.cameraMoves) {
    if (m.camera !== cameraId || m.type !== "PATH") continue;
    for (const p of m.pathPoints ?? []) {
      if (ray.distanceToPoint(v.set(p.x, p.y, p.z)) < 0.8) return true;
    }
  }
  return false;
}

function capturePointer(event: ThreeEvent<PointerEvent>) {
  const native = event.nativeEvent;
  const element = native.target as (Element & { setPointerCapture?: (id: number) => void }) | null;
  element?.setPointerCapture?.(native.pointerId);
}

/* --------------------------------------------------------- Height handle */

/**
 * 高度手柄：选中 set 资产时，出现在它顶面上方的一条竖直杆 + 可拖把手。
 *
 * 为什么需要它：落点自动吸附只解决"把东西放到平台上"，解决不了"把它抬到某个精确标高"。
 * 没有手柄时，人为抬高一个盒子只能去 Inspector 里敲数字 —— 在一个 3D 编辑器里，
 * 这是最该用手拖的那一类操作。
 *
 * 只在 terrain 模式下渲染：planar 世界里没有"高度"这回事，多一个把手只会让人困惑。
 * 读数用 DOM（`<Html>`）而不是画进场景 —— 它是编辑辅助，不该被录进导出视频
 * （与 `NameTag` 特意用 WebGL sprite 的理由正好相反，见其注释）。
 *
 * **水平锚点跟着 `decorAnchor` 走**：楼梯的原点在坡脚，杆子立在那儿会离楼梯本体好几米
 * （架在两栋楼之间时更是飘在半空），作者会说"这抓手在我没想到的地方"。与选中环 / 名字 /
 * 锁标同一个口径 —— 挂在对象原点上的装饰对楼梯一律改挂**几何中心**。
 */
/* ---------------------------------------------- 瞬时坐标读数（调试） */

/**
 * **瞬时坐标读数**：把"求解器说他在哪 / 画在多高 / 脚下面是什么"直接写在画布上。
 *
 * ## 为什么要有它
 *
 * 三维里"看起来浮空"至少有三个来源，光看画面分不出来：
 * 1. **位置不对** —— 求解器给的 `xz` 本身就不在楼梯上（人站在梯子旁边）；
 * 2. **高度不对** —— 渲染高度比脚下那片地高（`y − 面` 就是悬空量）；
 * 3. **脚下确实没面 / 面在别处** —— `y ≈ 面` 但那个面是你看不见的薄板或别的对象。
 *
 * 所以把三个数并列写出来，并**给出脚下那张面的主人**：
 * - `xz` = `objectPosition`（与求解器 / 渲染同一份）；
 * - `y`  = **渲染真正用的那个高度**（`pathHeightAt` + 骨盆抬升 + `pose.rootY`，即
 *   `ActorView` 的 `groupRef.position.y`）；
 * - `面` = **脚底正下方那张面**（`supportUnder(…, 上限 = 脚底)` 的最高面，附对象 id；
 *   空 = 基准面 `y=0`）。上限刻意取脚底、不取 `baseY + maxStep` —— 后者在楼梯上会一直
 *   卡在底层，读数会假报警（见那里的注释）；
 * - `差` = `y − 面`。**明显不为 0 ⇒ ②；≈0 却看着悬空 ⇒ ③（看 `面@谁`）。**
 *
 * 只列**有段可动**的对象 —— 纯摆放的对象读数恒等于它的摆放层高，没有信息量。
 * 读数是 DOM 覆盖层：只出现在导演视图，也不会被录进导出视频（与高度手柄同一取舍）。
 */
function ActorCoordReadout() {
  const state = useDirectorStore((s) => s.state);
  const time = useDirectorStore((s) => s.currentTime);
  const show = useDirectorStore((s) => s.viewMode === "director");
  // **默认折叠**：它是调试用的读数，不该长期占着画面；展开状态在本次会话里记住。
  const [open, setOpen] = useState(false);
  const rows = useMemo(() => {
    if (!show) return [];
    return state.objects
      .filter((o) => o.role !== "set" && state.segments.some((g) => g.object === o.id))
      .map((o) => {
        const p = objectPosition(state, o.id, time);
        const owner = heightOwnerOf(state, o);
        const st = stanceOf(state, o.id, time, p.x, p.z);
        // 渲染高度与"画布上真正那段 group.position.y"同源（`bodyHeightAt`）—— 读数与画面
        // 不许有两个出处，否则"读数说贴地、画面在飘"就又成了一场空。
        const render = bodyHeightAt(state, o, p.x, p.z, time);
        // 三条候选路径同时算出来：`y` 一定等于其中之一，于是"哪条在给它高度"一眼可见。
        const hp = heightProbe(state, owner, o.id, p.x, p.z, time);
        // 脚下那张面 = **不高于脚底**的最高可站立面。上限必须拿**脚底**当起点，不能借
        // `stanceOf().surface` —— 那是"他一步迈得上去的面"（`baseY + maxStep` 封顶），
        // 在楼梯上会一直卡在 baseY 那一层，读数会假报警。
        const under = supportUnder(state, p.x, p.z, render + 0.05, 0.5, o.id);
        const segs = state.segments
          .filter((g) => g.object === o.id)
          .sort((a, b) => a.timeStart - b.timeStart);
        const active = segs.find((g) => time >= g.timeStart && time <= g.timeEnd);
        return {
          id: o.id,
          x: p.x,
          z: p.z,
          render,
          face: under.y,
          faceId: under.supportId,
          gap: render - under.y,
          seg: active ? active.id : segs.length > 0 ? "段外" : "-",
          baseY: o.baseY ?? 0,
          h: o.footprint.h,
          airborne: st.airborne,
          // 三条候选高度 + 进度：`y` 必等于其一，读出来就知道是哪条路径在给高度。
          pProfile: hp.profile,
          pArc: hp.arc,
          pPlain: hp.plain,
          // `裸` = `pathHeightAt` 的原始返回值（`y` 里还加了骨盆抬升 / 姿势根偏移），
          // `归属` = 高度取自哪个对象（编队时是队首）—— 这两者被偷换时现象同样是"浮空"。
          raw: hp.value,
          ownerId: owner.id,
          plift: st.pelvisLift,
          rootY: o.pose?.rootY ?? 0,
          progress: hp.progress,
          range: `${hp.timeStart}..${hp.timeEnd}`,
          // 段上挂了弧线（跳跃）时，高度**不再**由脚下的面决定，而是由弧线 —— 浮空十有八九是它。
          arc: active?.arc
            ? `${active.arc.mode}${active.arc.apex !== undefined ? ` apex ${active.arc.apex}` : ""}` +
              `${active.arc.from !== undefined || active.arc.to !== undefined ? ` ${active.arc.from ?? 0}..${active.arc.to ?? 1}` : ""}`
            : null,
        };
      });
  }, [state, time, show]);
  if (!show || rows.length === 0) return null;
  // **折叠时也报异常数**：收起状态照样一眼看得出"这会儿该不该展开"，而不必靠记忆去盯。
  const offCount = rows.filter((r) => Math.abs(r.gap) > 0.25 || r.airborne || r.arc).length;
  return (
    <div className={`actor-readout${open ? "" : " is-collapsed"}`}>
      {/*
        标题即开关：**默认折叠**（它是调试用的，不该长期占画面），需要时点开。
        版本戳 `探 v3` 留在标题上 —— 它是"页面跑的是不是这份代码"的判据，收起时也要看得见。
      */}
      <button
        type="button"
        className="actor-readout-title"
        onClick={() => setOpen((value) => !value)}
        title={open ? "收起调试读数" : "展开调试读数（位置 / 渲染高度 / 脚下那张面 / 三条候选路径 / 进度）"}
      >
        <span className="actor-readout-caret">{open ? "▾" : "▸"}</span>
        瞬时坐标 · t {time.toFixed(2)}s · 探 v3 · {rows.length} 人
        {offCount > 0 ? <span className="bad"> · ⚠ {offCount}</span> : null}
      </button>
      {open && rows.map((r) => {
        const off = Math.abs(r.gap) > 0.25;
        return (
          <div className="actor-readout-row" key={r.id}>
            {/* `离地` / `弧` 放最前面：它们是"高度不由脚下那张面决定"的两个原因，不能被裁掉。 */}
            {r.airborne ? <span className="bad">离地 </span> : null}
            {r.arc ? <span className="bad">弧 {r.arc} </span> : null}
            <b>{r.id}</b> xz <i>{r.x.toFixed(2)},{r.z.toFixed(2)}</i>
            {" · "}y <i className={off ? "bad" : ""}>{r.render.toFixed(2)}</i>
            {" · "}面 <i>{r.face.toFixed(2)}@{r.faceId ?? "地面"}</i>
            {" · "}差 <i className={off ? "bad" : ""}>{r.gap.toFixed(2)}</i>
            {" · "}段 {r.seg} · baseY {r.baseY.toFixed(2)} · h {r.h.toFixed(2)}
            {/* 决策行：`y` 必等于三者之一 —— 这一行直接说清是哪条路径在给高度。 */}
            <div className="actor-readout-cands">
              {"      "}
              {r.ownerId !== r.id ? <span className="bad">归属 {r.ownerId} </span> : null}
              裸 <i>{r.raw.toFixed(2)}</i>
              {" · "}抬 <i>{r.plift.toFixed(2)}</i>
              {" · "}根 <i>{r.rootY.toFixed(2)}</i>
              {" · "}剖 <i>{r.pProfile.toFixed(2)}</i>
              {" · "}弧 <i>{r.pArc === null ? "—" : r.pArc.toFixed(2)}</i>
              {" · "}静 <i>{r.pPlain.toFixed(2)}</i>
              {" · "}进度 <i>{r.progress.toFixed(2)}</i> ({r.range}s)
            </div>
          </div>
        );
      })}
    </div>
  );
}

function HeightHandle({
  object,
  onGrab,
}: {
  object: DirectorObject;
  onGrab: (event: ThreeEvent<PointerEvent>, object: DirectorObject) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const top = objectTop(object);
  const poleBottom = top + 0.3;
  const grip = top + 1.5;
  const accent = hovered ? "#ffffff" : "#f0a35a";
  const anchor = stairCenterWorld(object);
  return (
    <group position={[anchor?.x ?? object.x, 0, anchor?.z ?? object.z]}>
      <mesh position={[0, (poleBottom + grip) / 2, 0]}>
        <cylinderGeometry args={[0.025, 0.025, grip - poleBottom, 8]} />
        <meshBasicMaterial color={accent} transparent opacity={0.85} />
      </mesh>
      <mesh
        position={[0, grip, 0]}
        scale={hovered ? 1.25 : 1}
        onPointerDown={(event) => {
          event.stopPropagation();
          onGrab(event, object);
        }}
        onPointerOver={() => setHovered(true)}
        onPointerOut={() => setHovered(false)}
      >
        {/* 双箭头形状暗示"可上下拖"：上下两个锥体对接。 */}
        <coneGeometry args={[0.16, 0.3, 12]} />
        <meshBasicMaterial color={accent} />
      </mesh>
      <mesh position={[0, grip + 0.3, 0]} rotation={[Math.PI, 0, 0]}>
        <coneGeometry args={[0.16, 0.3, 12]} />
        <meshBasicMaterial color={accent} />
      </mesh>
      <Html
        position={[0, grip + 0.85, 0]}
        center
        style={{ pointerEvents: "none" }}
        zIndexRange={[28, 0]}
      >
        <span className="node-label height-readout">Y {top.toFixed(2)}</span>
      </Html>
    </group>
  );
}

/* ------------------------------------------------- 弧线预览（docs/3d/03 §3） */

type ApexGrab = (
  event: ThreeEvent<PointerEvent>,
  segment: MoveSegment,
  at: [number, number, number],
  startApex: number,
) => void;

/** 弧顶在**世界**里的位置：路径上 `arc` 区间的中点，高度取该里程处的弧线值。 */
function arcApexInfo(segment: MoveSegment, state: DirectorState) {
  const arc = segment.arc;
  if (!arc || !arcActive(state, segment)) return null;
  const ends = arcEndHeights(state, segment);
  if (!ends || arcIsFlat(arc, ends.y0, ends.y1)) return null;
  const lut = buildArcLut(samplePath(segment));
  if (lut.total < 1e-6) return null;
  const u = ((arc.from ?? 0) + (arc.to ?? 1)) / 2;
  const p = pointAtArcLength(lut, u * lut.total);
  const y = arcAtU(arc, u, ends.y0, ends.y1);
  return {
    at: [p.x, y, p.z] as [number, number, number],
    /** 起跳面高度 —— 顶点高度的定义基准（`arc.apex` 就是相对它）。 */
    groundY: ends.y0,
    apex: arc.apex ?? 0,
    isParabola: arc.mode === "parabola",
  };
}

/**
 * 顶点把手 + 高度标尺。
 *
 * 只给**选中的对象**画：把手是可交互元素，几十条段各挂一个球会把画布糊住，
 * 而"我想调的通常是正在编辑的那条"—— 与 `PathHandles` 只在选中时出现同理。
 */
function ArcHandles({ segment, onGrabApex }: { segment: MoveSegment; onGrabApex: ApexGrab }) {
  const state = useDirectorStore((s) => s.state);
  const [hovered, setHovered] = useState(false);
  const info = useMemo(() => arcApexInfo(segment, state), [segment, state]);
  if (!info) return null;
  const [x, y, z] = info.at;
  const accent = hovered ? "#ffffff" : "#ff9f0a";
  return (
    <group>
      {/* 高度标尺：顶点垂到起跳面。读数就是 `apex` 本身（它的定义基准）。 */}
      <Line
        points={[
          [x, info.groundY + 0.02, z],
          [x, y, z],
        ]}
        color="#ff9f0a"
        dashed
        dashSize={0.18}
        gapSize={0.14}
        lineWidth={1}
      />
      <Html
        position={[x, y + 0.42, z]}
        center
        style={{ pointerEvents: "none" }}
        zIndexRange={[28, 0]}
      >
        <span className="node-label height-readout">顶点 {(y - info.groundY).toFixed(2)}m</span>
      </Html>
      {info.isParabola ? (
        <mesh
          position={[x, y, z]}
          scale={hovered ? 1.3 : 1}
          onPointerDown={(event) => {
            event.stopPropagation();
            onGrabApex(event, segment, info.at, info.apex);
          }}
          onPointerOver={() => setHovered(true)}
          onPointerOut={() => setHovered(false)}
        >
          <sphereGeometry args={[0.16, 20, 14]} />
          <meshStandardMaterial
            color={accent}
            emissive="#ff9f0a"
            emissiveIntensity={hovered ? 1.1 : 0.45}
          />
        </mesh>
      ) : null}
    </group>
  );
}

function ArcPreviewLayer({ onGrabApex }: { onGrabApex: ApexGrab }) {
  const state = useDirectorStore((s) => s.state);
  const selectedId = useDirectorStore((s) => (s.selectedKind === "object" ? s.selectedId : null));
  const showHelpers = useDirectorStore((s) => s.viewMode === "director");
  if (!showHelpers || !selectedId) return null;
  return (
    <>
      {state.segments
        .filter((seg) => seg.object === selectedId && seg.arc && arcActive(state, seg))
        .map((seg) => (
          <ArcHandles key={seg.id} segment={seg} onGrabApex={onGrabApex} />
        ))}
    </>
  );
}

/* ------------------------------------------------------------------ Actors */

/**
 * 头顶名牌：把名字**画进 WebGL 场景**（sprite + CanvasTexture），而不是 DOM 覆盖层。
 * 视频导出用的是 canvas.captureStream，只会录到画布内容、DOM 覆盖层录不进去，
 * 所以只有渲染进场景的名牌才会出现在导出的成片里。
 */
/** 圆角矩形路径（兼容不支持 ctx.roundRect 的环境）。 */
function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * 头顶名牌：把名字**画进 WebGL 场景**（sprite + CanvasTexture），而不是 DOM 覆盖层。
 * 视频导出用的是 canvas.captureStream，只会录到画布内容、DOM 覆盖层录不进去，
 * 所以只有渲染进场景的名牌才会出现在导出的成片里。
 *
 * 「绝对清晰」要点：① 贴图分辨率拉到 512×128，远高于显示尺寸，避免放大发虚；
 * ② 关 mipmap + Linear 过滤，近处保持锐利；③ anisotropy 让斜看也不糊；
 * ④ 半透明深色圆角背板 + 黑描边白字，亮 / 杂背景上都读得清。
 */
/**
 * 对象名字（头顶名牌 / 标签）的**唯一出口**，两个开关在这里合成：
 *   - 场景级：`DirectorState.showNames`（缺省开）
 *   - 个体级：`DirectorObject.showName`（三态覆盖，缺省跟随场景）
 *
 * 必须是组件而不是渲染点里的一行表达式 —— 它要读 store，写在条件分支里会变成"条件调用 hook"。
 * 动机：示例场景的名字很长（是讲解手段），对象一多就盖住画面：编辑时看不清全貌、播放时干扰。
 */
/**
 * 场景级名字开关：**三选一**（不是二态切换），所以用下拉框而不是循环按钮。
 *   开（全部显示）/ 关（全部隐藏）/ 默认（把控制权交回每个对象的个体开关）。
 * 个体级覆盖在它后面的眼睛图标里（ObjectNameToggle）。
 */
function NameModeSelect() {
  const scene = useDirectorStore((s) => s.state.showNames ?? "default");
  const setShowNames = useDirectorStore((s) => s.setShowNames);
  return (
    <select
      className="vf-camera"
      value={scene}
      onChange={(event) => setShowNames(event.target.value as NameVisibility)}
      title={
        "对象名字（场景级）：开 = 全部显示；关 = 全部隐藏；默认 = 交给每个对象自己的开关。\n" +
        "选「开 / 关」时场景会压过每个对象的眼睛图标开关；选「默认」才由个体决定。"
      }
    >
      <option value="on">名字 · 开</option>
      <option value="off">名字 · 关</option>
      <option value="default">名字 · 默认</option>
    </select>
  );
}

/** 眼睛图标：睁眼 = 显示名字，斜杠眼 = 隐藏名字。 */
function EyeGlyph({ hidden }: { hidden: boolean }) {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7Z" />
      <circle cx="12" cy="12" r="3" />
      {hidden ? <line x1="2" y1="2" x2="22" y2="22" /> : null}
    </svg>
  );
}

/**
 * 个体级名字开关，**紧跟在场景级「名字」按钮后面**（同一个画布工具条）。
 * 点一下切换当前选中项（资产对象 / 相机）的 `showName`：睁眼 = 显示，斜杠眼 = 隐藏；用图标而非文字。
 * 场景处于「开 / 关」接管态时置灰（此时个体被压过，见 engine/nameVisibility）。
 * 仅当选中一个对象或相机时可用；选中组 / 段等时无意义，禁用。
 */
function ObjectNameToggle() {
  const kind = useDirectorStore((s) => s.selectedKind);
  const selId = useDirectorStore((s) => s.selectedId);
  const target = useDirectorStore((s) => {
    if (!s.selectedId) return undefined;
    if (s.selectedKind === "object") return s.state.objects.find((o) => o.id === s.selectedId);
    if (s.selectedKind === "camera") return s.state.cameras.find((c) => c.id === s.selectedId);
    return undefined;
  });
  const scene = useDirectorStore((s) => s.state.showNames ?? "default");
  const toggleShowName = useDirectorStore((s) => s.toggleShowName);
  const toggleCameraShowName = useDirectorStore((s) => s.toggleCameraShowName);

  const takesOver = sceneTakesOverNames(scene);
  const disabled = !target || takesOver;
  const hidden = !(target?.showName ?? true); // 个体缺省 = 显示

  const noun = kind === "camera" ? "相机" : "对象";
  const title = !target
    ? "选中一个对象或相机后，可单独开关它的名字"
    : takesOver
      ? "场景已接管名字（场景为 开 / 关），个体开关暂不可用；把场景的「名字」按钮点回「默认」即可单独控制"
      : hidden
        ? `当前${noun}：名字已隐藏。点击显示这个名字`
        : `当前${noun}：名字已显示。点击隐藏这个名字`;

  const active = !hidden && !takesOver;
  const onToggle = () => {
    if (!selId) return;
    if (kind === "camera") toggleCameraShowName(selId);
    else toggleShowName(selId);
  };
  return (
    <button
      type="button"
      className={`vf-tool vf-eye ${active ? "on" : ""}${hidden && !takesOver ? " is-off" : ""}`}
      onClick={onToggle}
      disabled={disabled}
      title={title}
      aria-pressed={!hidden}
    >
      <EyeGlyph hidden={hidden} />
    </button>
  );
}

function ObjectName({
  object,
  height,
  selected,
}: {
  object: DirectorObject;
  height: number;
  selected: boolean;
}) {
  const scene = useDirectorStore((s) => s.state.showNames);
  if (!nameVisible(scene, object)) return null;
  // 人物：画进场景（导演视图与成片里都可见）；其它资产沿用 DOM 标签（仅导演视图）。
  if (object.category === "human") {
    return <NameTag text={objectDisplayName(object)} height={height} />;
  }
  return (
    <Html position={[0, height + 0.4, 0]} center style={{ pointerEvents: "none" }} zIndexRange={[20, 0]}>
      <span className="obj-label" style={{ color: selected ? "#ffffff" : "#cdd8e2" }}>
        {objectDisplayName(object)}
      </span>
    </Html>
  );
}

function NameTag({ text, height }: { text: string; height: number }) {
  const texture = useMemo(() => {
    const w = 512;
    const h = 128;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, w, h);
      ctx.font = "bold 72px system-ui, -apple-system, 'Segoe UI', sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      // 背板：按文字宽度自适应，留出边距，深底保证对比度。
      const tw = ctx.measureText(text).width;
      const padX = 30;
      const padY = 20;
      const bw = Math.min(w - 8, tw + padX * 2);
      const bh = h - padY * 2;
      const bx = (w - bw) / 2;
      const by = padY;
      ctx.fillStyle = "rgba(8, 12, 18, 0.62)";
      roundRectPath(ctx, bx, by, bw, bh, 20);
      ctx.fill();
      // 黑描边白字：任何背景都看得清。
      ctx.lineJoin = "round";
      ctx.lineWidth = 10;
      ctx.strokeStyle = "rgba(0, 0, 0, 0.9)";
      ctx.strokeText(text, w / 2, h / 2);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(text, w / 2, h / 2);
    }
    const map = new THREE.CanvasTexture(canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    // 关掉 mipmap：名牌在画面里通常很小，mipmap 会让文字发虚。
    map.generateMipmaps = false;
    map.minFilter = THREE.LinearFilter;
    map.magFilter = THREE.LinearFilter;
    // 各向异性过滤：相机斜看名牌时也不糊。
    map.anisotropy = 8;
    return map;
  }, [text]);

  // 文字变化会重建贴图，旧贴图需要手动释放，避免显存泄漏。
  useEffect(() => () => texture.dispose(), [texture]);

  // sprite 天然朝向相机（billboard），从任何机位看都是正的。
  return (
    <sprite position={[0, height + 0.35, 0]} scale={[1.3, 0.325, 1]}>
      {/*
        depthWrite 必须打开：景深（DOF）按深度缓冲算模糊量，若名牌不写深度，
        它会取身后背景的深度，导致人物明明在对焦上、文字却依旧被糊掉。
        alphaTest 让全透明像素被丢弃，避免整块 sprite 矩形写出深度挡住后面的物体。
        toneMapped=false 保证白字不被色调映射压灰。
      */}
      <spriteMaterial
        map={texture}
        transparent
        alphaTest={0.1}
        depthWrite
        toneMapped={false}
      />
    </sprite>
  );
}

/**
 * 抽象楼梯的**视觉**网格。
 *
 * 物理是连续折线坡面（`engine/stair.ts`），这里只把每一段画成踏步 ——
 * 与 `ramp` 一样是"视觉近似、物理精确"，只是这次的近似更贴近实物。
 * 踏步级高只是渲染细分（`STAIR_VISUAL_STEP`），**不参与任何判定**。
 *
 * 局部坐标：父 group 已经把对象摆到「底面中心 + rotation」上，所以这里把楼梯按
 * `x=0 / z=0 / rotation=0 / bottom=0` 求一遍，得到的恰好就是局部坐标（y 从底面起算）。
 */
const StairMesh = memo(function StairMesh({ object }: { object: DirectorObject }) {
  // 踏步的**展开**由 `engine/stair.stairTreads` 统一算（中心 + 朝向，世界坐标）——
  // 渲染层只做「世界 → 局部」的换算。方向不能再在这里算：曾经这里把步子沿垂直于
  // 梯跑的轴排开（盒子长边在 Z、位置却沿 X 递增），楼梯就画成了一堆错位的方块。
  // 父 group 已经把对象摆到「底面中心 + rotation」上（世界→局部的逆旋转与 coversXZ 同源）。
  const bottom = objectBottom(object);
  // **共享一份几何 + 一份材质**：`StairMesh` 是"一个踏步一棵 mesh"（巨型楼梯实测 106 棵），
  // 每棵各建 `boxGeometry` + `meshStandardMaterial` 会让 GPU 反复上传 / 编译同一份东西，
  // 这是"场景卡"的主要来源。统一用 1×1×1 盒子 + `mesh.scale` 表达尺寸 ⇒ 几何与材质各只 1 份。
  const sharedBox = useMemo(() => new THREE.BoxGeometry(1, 1, 1), []);
  const sharedMaterial = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: new THREE.Color(object.color ?? "#8b9bb0"),
        roughness: 0.7,
        metalness: 0.05,
        transparent: true,
        opacity: 0.82,
      }),
    [object.color],
  );
  // 对象换色 / 卸载时把上一份释放掉（作为 props 传进去的对象 R3F 不会自动 dispose）。
  useEffect(() => () => {
    sharedBox.dispose();
    sharedMaterial.dispose();
  }, [sharedBox, sharedMaterial]);

  // **`memo` + `useMemo` 都是必需的**：场景树里任何一次 store 更新都会让整棵子树重渲染
  // （时间轴播放、滚轮缩放都会），而圆角之后一座楼梯的踏步有几十块 —— 每次重渲染都重算
  // 一遍就是明显的掉帧。这里只用 `object`，它在不可变更新下引用不变 ⇒ 可以安全跳过。
  const treads = useMemo(() => {
    const rot = (object.rotation * Math.PI) / 180;
    const cos = Math.cos(rot);
    const sin = Math.sin(rot);
    // **缺省 = 悬空板**（见 `StairSpec.solid`）：作者要的是"楼梯"这个**构件**，不是一坨砌体。
    // `solid: true` 才填充 —— 而且从**地面**砌起（`stairFillBottom`），不是从对象底面：
    // 楼梯架在两栋楼之间时坡脚在高台顶面上，只填到坡脚就成了一条悬空的楔子
    // （作者报的"实心楼梯没有落地"）。
    // 板 / 填充**只对真的有路径的楼梯生效**：没有路径的"楼梯"只是一段退化的直跑盒子，
    // 把它抽成纸片没有意义 —— 也免得上游某个对象只是挂着 `topShape: "stair"` 就被误伤。
    const plate = object.stair?.solid !== true && (object.stair?.path?.length ?? 0) >= 2;
    const fillBottom = stairFillBottom(object);
    // 实心体的下沿在父 group 的**局部**高度（group 原点在 `bottom`）。
    const localFillBottom = fillBottom - bottom;
    return stairTreads(object).map((tread) => {
      const dx = tread.x - object.x;
      const dz = tread.z - object.z;
      const top = tread.top - bottom; // 该级顶面（父 group 的局部高度）
      const solidH = Math.max(tread.top - fillBottom, 0.02);
      return {
        x: dx * cos - dz * sin,
        z: dx * sin + dz * cos,
        heading: tread.heading - rot,
        width: tread.halfWidth * 2,
        depth: tread.length,
        height: plate ? STAIR_TREAD_THICKNESS : solidH,
        // 盒心：实心从**地面**砌起（盒心 = 下沿 + 半高）；悬空板贴着顶面往下挂。
        y: plate
          ? Math.max(top - STAIR_TREAD_THICKNESS / 2, STAIR_TREAD_THICKNESS / 2)
          : localFillBottom + solidH / 2,
      };
    });
  }, [object, bottom]);
  return (
    <group>
      {treads.map((tread, index) => (
        <mesh
          key={index}
          position={[tread.x, tread.y, tread.z]}
          rotation={[0, tread.heading, 0]}
          geometry={sharedBox}
          material={sharedMaterial}
          // 尺寸走 scale：这样所有踏步共用同一份 1×1×1 几何，不必各建一份。
          scale={[tread.width, tread.height, tread.depth]}
        />
      ))}
    </group>
  );
});

/**
 * 楼梯几何在**世界坐标**下的中心（不是 `object.x/z`）；非楼梯返回 `null`。
 *
 * 为什么需要：楼梯的几何由**世界坐标的路径**（`stair.path`）定义，`object.x/z` 只是父 group
 * 的锚点 —— 拖动路径点把整座楼梯搬走时 `object.x/z` 并不跟着变。于是任何挂在"对象原点"上的
 * 装饰（选中环、名字、锁标、footprint 方框）都会留在原地，看起来"标识定位错了"。
 */
function stairCenterWorld(object: DirectorObject): { x: number; z: number } | null {
  if (object.topShape !== "stair") return null;
  const b = stairBounds(object);
  if (!Number.isFinite(b.minX) || !Number.isFinite(b.maxX)) return null;
  return { x: (b.minX + b.maxX) / 2, z: (b.minZ + b.maxZ) / 2 };
}

/** 世界 (x, z) → 该对象父 group 的局部 (x, z)：与 `StairMesh` 是同一套换算。 */
function worldToLocalXZ(object: DirectorObject, x: number, z: number): { x: number; z: number } {
  const rot = (object.rotation * Math.PI) / 180;
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const dx = x - object.x;
  const dz = z - object.z;
  return { x: dx * cos - dz * sin, z: dx * sin + dz * cos };
}

/** 对象装饰的锚点：楼梯锚到**几何中心**，其余对象就是原点（行为不变）。 */
function decorAnchor(object: DirectorObject): { x: number; z: number } {
  const center = stairCenterWorld(object);
  return center ? worldToLocalXZ(object, center.x, center.z) : { x: 0, z: 0 };
}

/**
 * 团队队员（自己没有 MOVE 段）该用**谁**去问高度 —— 已挪进 `engine/stance.ts`
 * （拾取盒也要用同一份，见那里的 `heightOwnerOf` / `bodyHeightAt`）。
 */

/**
 * 一个对象的 3D 表示。
 *
 * **必须 `memo`**：它只吃 `objectId`（字符串，引用天然稳定），自身该看的数据都在下面的
 * selectors 里订阅 —— 于是"选中别的对象 / 改别处"不会再让**每一个**对象的网格元素树重走
 * 一遍 render（选中一次卡 2 秒里，这一份是主要成分之一）。
 */
const ActorView = memo(function ActorView({ objectId }: { objectId: string }) {
  const object = useDirectorStore((s) => s.state.objects.find((o) => o.id === objectId));
  const isSelected = useDirectorStore((s) => {
    if (s.selectedKind !== "object" || !s.selectedId) return false;
    if (s.selectedId === objectId) return true;
    // 团队作为一个 unit：选中其中任一成员（通常是锚点）时整队一起高亮。
    // 否则点队伍里任何一个人都只有那一个人亮，看着仍像"选中个体"。
    const team = (s.state.groups ?? []).find(
      (g) => g.dynamics && g.members.length >= 2 && g.members.includes(objectId),
    );
    return !!team && team.members.includes(s.selectedId);
  });
  const showHelpers = useDirectorStore((s) => s.viewMode === "director");
  const groupRef = useRef<THREE.Group>(null);
  const bodyRef = useRef<THREE.Group>(null);
  const phaseRef = useRef(0);
  const facingRef = useRef(0);
  // 把当前速度共享给骨骼组件，由其按速度摆腿摆臂（Body Motion 与位移分离）。
  const speedRef = useRef(0);
  // 把坡面姿态也共享给它：骨骼组件据此把**上半身**反向转回竖直（见 `torsoCompensation`）。
  // 整个 group 的 pitch/roll 是为了让脚贴住坡面（没有逐脚 IK），躯干不该跟着歪。
  const stanceRef = useRef<{ pitch: number; roll: number } | null>(null);
  /**
   * 欧拉序必须是 **YXZ**（= `R = Ry·Rx·Rz`，yaw 先作用）：
   *
   * `tiltFor` 算出的 pitch / roll 是**角色自己的轴**上的角度（pitch 绕角色的右手、roll 绕角色
   * 的正前方）。three.js 默认序 `XYZ` 把 `rotation.x` 施加在**世界轴**上 —— 于是只有 yaw = 0
   * 的角色才恰好对；朝 +X 的角色（楼梯第二段就是这样）会被绕世界 X 转，实际效果是**侧倾**，
   * 画面上就是"人歪了"。
   */
  useEffect(() => {
    if (groupRef.current) groupRef.current.rotation.order = "YXZ";
  }, []);

  useFrame((_, delta) => {
    if (!object) return;
    const { state, currentTime } = useDirectorStore.getState();

    // 静态环境资产：固定在摆放位置与朝向上，无运动。
    if (object.role === "set") {
      if (groupRef.current) {
        groupRef.current.position.set(object.x, objectBottom(object), object.z);
        groupRef.current.rotation.y = (object.rotation * Math.PI) / 180;
      }
      return;
    }

    // 可运动资产：位置由 segment 求解，朝向跟随速度方向。
    const position = objectPosition(state, objectId, currentTime);
    const previous = objectPosition(
      state,
      objectId,
      Math.max(0, currentTime - Math.max(delta, 0.001)),
    );
    const dx = position.x - previous.x;
    const dz = position.z - previous.z;
    const distance = Math.hypot(dx, dz);
    const speed = distance / Math.max(delta, 0.001);
    speedRef.current = speed;

    if (groupRef.current) {
      // y 由几何派生 —— 有弧线的段走弧线（跳跃 / 落差 / 攀爬），否则站到脚下够得着的最高的面上。
      // planar 且无弧线时这就是恒 0 —— 与扩展前的表现逐像素一致。
      // 队员（自己没有段）按**队首**求高度：他走的是队首那条路线（见 `heightOwnerOf`）。
      const groundY = bodyHeightAt(state, object, position.x, position.z, currentTime);
      groupRef.current.position.set(position.x, groundY, position.z);
      const target =
        distance > 1e-4 ? Math.atan2(dx, dz) : objectFacing(state, objectId, currentTime);
      let diff = target - facingRef.current;
      diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      facingRef.current += diff * Math.min(1, delta * 12);
      groupRef.current.rotation.y = facingRef.current;

      // ---- 姿态（Phase 7）：坡面 pitch / roll + 骨盆高度自适应 ----
      // 法线取自立足面（`topPlaneOf` 同源），planar / 平地时 pitch = roll = 0、
      // pelvisLift = 0 ⇒ 下面全是恒等变换，与扩展前逐像素一致。
      const stance = stanceOf(state, objectId, currentTime, position.x, position.z);
      groupRef.current.rotation.x = stance.pitch;
      groupRef.current.rotation.z = stance.roll;
      // `groundY` 已经是"画在多高"（`bodyHeightAt` = 走动高度 + 骨盆抬升 + `Pose.rootY`），
      // 这里**不能再加一次** —— 那正是"人被画到两倍高"的形状（5.62 → 11.24）。
      groupRef.current.position.y = groundY;
    }

    // Body Motion 与整体位移分离：方块简模自己做起伏；
    // GLB 骨骼动画自带起伏，不再叠加，避免双重弹跳。
    phaseRef.current += delta * speed * 2.6;
    const intensity = Math.min(1, speed / 2.6);
    const useGlb =
      (object.category === "human" && !!MODEL_CONFIG.human) ||
      (object.category === "animal" && !!animalModelOf(object.species));
    if (bodyRef.current) {
      bodyRef.current.position.y = useGlb
        ? 0
        : Math.abs(Math.sin(phaseRef.current)) * 0.05 * intensity;
    }
  });

  if (!object) return null;
  const color = object.color;
  const { w, d, h } = object.footprint;
  const ringR = Math.max(w, d) * 0.7 + 0.16;

  // 方块简模（human 用 HumanoidRig，projectile 用曳光弹体，其余用体块）。
  const blockBody =
    object.model ? <LayoutModel object={object} /> : object.streetPart ? <StreetPartMesh object={object} /> : object.category === "human" ? (
      <HumanoidRig w={w} d={d} h={h} color={color} speedRef={speedRef} pose={object.pose} objectId={objectId} />
    ) : object.category === "projectile" ? (
      <ProjectileRig color={color} speedRef={speedRef} length={d} />
    ) : object.topShape === "stair" ? (
      <StairMesh object={object} />
    ) : (
      <mesh position={[0, h / 2, 0]}>
        <boxGeometry args={[w, h, d]} />
        <meshStandardMaterial
          color={color}
          roughness={0.7}
          metalness={0.05}
          transparent={object.role === "set"}
          opacity={object.role === "set" ? 0.82 : 1}
        />
      </mesh>
    );

  // 配置了 GLB 模型的类别（human / 带物种的动物）→ 骨骼动画；
  // 加载中 / 失败都回退到方块简模。动物无物种或未配置模型时仍是方块。
  const modelConfig =
    object.category === "human"
      ? MODEL_CONFIG.human
      : object.category === "animal"
        ? animalModelOf(object.species)?.config
        : undefined;
  const body =
    modelConfig ? (
      <ModelBoundary fallback={blockBody}>
        <Suspense fallback={blockBody}>
          <HumanoidGLB
            objectId={objectId}
            height={h}
            speedRef={speedRef}
            stanceRef={stanceRef}
            config={modelConfig}
            color={color}
          />
        </Suspense>
      </ModelBoundary>
    ) : (
      blockBody
    );

  // 装饰（footprint 框 / 选中环 / 名字 / 锁标）挂哪儿：楼梯的几何可能离 `object.x/z` 很远
  // （路径是世界坐标、路径点可拖），所以锚到**几何中心**；其余对象就是原点，行为不变。
  const anchor = decorAnchor(object);

  return (
    <group ref={groupRef}>
      <group ref={bodyRef}>{body}</group>

      {showHelpers ? (
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[anchor.x, 0.02, anchor.z]}>
          <planeGeometry args={[w, d]} />
          <meshBasicMaterial
            color={isSelected ? "#ffffff" : object.role === "set" ? "#f0a35a" : "#55d88a"}
            wireframe
            transparent
            opacity={0.5}
          />
        </mesh>
      ) : null}

      {isSelected && showHelpers ? (
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[anchor.x, 0.03, anchor.z]}>
          <ringGeometry args={[ringR - 0.16, ringR, 44]} />
          <meshBasicMaterial color="#ffffff" side={THREE.DoubleSide} transparent opacity={0.9} />
        </mesh>
      ) : null}

      {/* 名字：人物画进场景（导演视图 + 成片都可见），其它资产用 DOM 标签（仅导演视图）。
          两条路都走 `ObjectName` —— 场景级 / 个体级两个开关在那儿合成。 */}
      {object.category === "human" || showHelpers ? (
        <group position={[anchor.x, 0, anchor.z]}>
          <ObjectName object={object} height={h} selected={isSelected} />
        </group>
      ) : null}

      {object.locked && showHelpers ? (
        <Html
          position={[anchor.x, h + 0.95, anchor.z]}
          center
          style={{ pointerEvents: "none" }}
          zIndexRange={[20, 0]}
        >
          <span className="lock-badge" title="已锁定初始位置：编辑时不可拖拽，播放时仍按轨迹移动">
            LOCKED
          </span>
        </Html>
      ) : null}
    </group>
  );
});

/**
 * 人形骨骼：human 类资产用「头 + 躯干 + 双臂 + 双腿」的关节化组合体表示。
 * 关节按 JointName 树嵌套（髋→膝、肩→肘、脊柱→肩/颈），每个关节是一个 group，
 * mesh 作为子节点挂在关节下方。渲染层把 actor.pose 的静态基线角度与按速度
 * 驱动的走/跑摆动叠加（Body Motion 与整体位移分离，位置仍由 solver 求解）。
 * 尺寸全部由 footprint 推导；无 pose 时与旧版方盒人外观一致。
 */
function HumanoidRig({
  w,
  d,
  h,
  color,
  speedRef,
  pose,
  objectId,
}: {
  w: number;
  d: number;
  h: number;
  color: string;
  speedRef: MutableRefObject<number>;
  pose?: Pose;
  objectId: string;
}) {
  const legH = h * 0.44;
  const torsoH = h * 0.34;
  const headR = h * 0.096;
  const legW = w * 0.3;
  const legD = d * 0.3;
  const legX = w * 0.22;
  const torsoW = w * 0.85;
  const torsoD = d * 0.5;
  const armW = w * 0.16;
  const armD = d * 0.16;
  const armH = torsoH * 0.9;
  const armX = torsoW / 2 + armW / 2;
  const shoulderY = legH + torsoH; // 肩关节 = 躯干顶端
  const thighLen = legH * 0.5;
  const shinLen = legH * 0.5;
  const upperArmLen = armH * 0.5;
  const foreArmLen = armH * 0.5;

  const hipL = useRef<THREE.Group>(null);
  const hipR = useRef<THREE.Group>(null);
  const kneeL = useRef<THREE.Group>(null);
  const kneeR = useRef<THREE.Group>(null);
  const spine = useRef<THREE.Group>(null);
  const shoulderL = useRef<THREE.Group>(null);
  const shoulderR = useRef<THREE.Group>(null);
  const elbowL = useRef<THREE.Group>(null);
  const elbowR = useRef<THREE.Group>(null);
  const neck = useRef<THREE.Group>(null);
  const phaseRef = useRef(0);

  useFrame((_, delta) => {
    const speed = speedRef.current;
    const intensity = Math.min(1, speed / 2.6); // 0=静止，1=全速

    // 静态姿势基线（pose）+ 时间轴动作片段（action）叠加；未列出的关节为 0。
    const { state, currentTime } = useDirectorStore.getState();
    const actionSample = actionPoseAt(state, objectId, currentTime);
    const aJ = actionSample.pose.joints;
    const j = pose?.joints ?? {};
    // 静态基线只对站定的角色生效：起步后随速度衰减到 0，让位给步态（见 staticPoseWeight）。
    // 用层内速度：慢动作里人在跑，不该被判成"站定"而把静态基线姿势叠回来。
    const localRate = stratumRateAt(
      state.strata?.find((s) => s.id === state.objects.find((o) => o.id === objectId)?.stratumId),
      currentTime,
    );
    const sw = staticPoseWeight(speed / Math.max(localRate, 1e-3));
    const combinedX = (n: JointName) => (j[n]?.[0] ?? 0) * sw + (aJ[n]?.[0] ?? 0);
    const loco = actionSample.locomotionScale;

    // 步态：显式 walk/run 片段优先；否则按 MOVE 的速度自动判定（低速走、高速跑）。
    // 注意 MOVE 决定"去哪里"，步态只决定身体怎么动，二者互不覆盖。
    const isRun =
      actionSample.gait === "run" || (actionSample.gait === "auto" && speed >= RUN_SPEED);
    const cadence = isRun ? 1.5 + speed * 1.9 : 1.5 + speed * 1.2;
    const legAmp = (isRun ? 0.85 : 0.6) * intensity;
    const armAmp = (isRun ? 0.7 : 0.5) * intensity;
    const lean = (isRun ? 0.25 : 0.06) * intensity * loco;
    phaseRef.current += delta * cadence;
    const legSwing = Math.sin(phaseRef.current) * legAmp;
    const armSwing = Math.sin(phaseRef.current + Math.PI) * armAmp;

    const setRot = (ref: { current: THREE.Group | null }, n: JointName) => {
      if (ref.current) {
        const v = j[n] ?? [0, 0, 0];
        const av = aJ[n] ?? [0, 0, 0];
        ref.current.rotation.set(v[0] * sw + av[0], v[1] * sw + av[1], v[2] * sw + av[2]);
      }
    };

    // 髋/肩：基线 + 动作 + 走/跑摆动（locomotionScale 在坐/蹲时为 0）。
    if (hipL.current) hipL.current.rotation.x = combinedX("hipL") + legSwing * loco;
    if (hipR.current) hipR.current.rotation.x = combinedX("hipR") - legSwing * loco;
    if (shoulderL.current) shoulderL.current.rotation.x = combinedX("shoulderL") + armSwing * loco;
    if (shoulderR.current) shoulderR.current.rotation.x = combinedX("shoulderR") - armSwing * loco;
    // 膝/肘/脊柱/颈：基线 + 动作（无摆动）。
    setRot(kneeL, "kneeL");
    setRot(kneeR, "kneeR");
    setRot(elbowL, "elbowL");
    setRot(elbowR, "elbowR");
    setRot(spine, "spine");
    // 步态前倾：跑动时明显前倾（乘 locomotionScale，坐/蹲时不前倾）。
    if (spine.current) spine.current.rotation.x += lean;
    setRot(neck, "neck");
  });

  return (
    <group>
      {/* 腿：髋 → 膝（关节嵌套），全局从髋/膝本地旋转 */}
      <group ref={hipL} position={[-legX, legH, 0]}>
        <mesh position={[0, -thighLen / 2, 0]}>
          <boxGeometry args={[legW, thighLen, legD]} />
          <meshStandardMaterial color={color} roughness={0.7} metalness={0.05} />
        </mesh>
        <group ref={kneeL} position={[0, -thighLen, 0]}>
          <mesh position={[0, -shinLen / 2, 0]}>
            <boxGeometry args={[legW, shinLen, legD]} />
            <meshStandardMaterial color={color} roughness={0.7} metalness={0.05} />
          </mesh>
        </group>
      </group>
      <group ref={hipR} position={[legX, legH, 0]}>
        <mesh position={[0, -thighLen / 2, 0]}>
          <boxGeometry args={[legW, thighLen, legD]} />
          <meshStandardMaterial color={color} roughness={0.7} metalness={0.05} />
        </mesh>
        <group ref={kneeR} position={[0, -thighLen, 0]}>
          <mesh position={[0, -shinLen / 2, 0]}>
            <boxGeometry args={[legW, shinLen, legD]} />
            <meshStandardMaterial color={color} roughness={0.7} metalness={0.05} />
          </mesh>
        </group>
      </group>
      {/* 脊柱（上半身）含躯干、双臂、颈/头，整体可前倾 */}
      <group ref={spine}>
        <mesh position={[0, legH + torsoH / 2, 0]}>
          <boxGeometry args={[torsoW, torsoH, torsoD]} />
          <meshStandardMaterial color={color} roughness={0.7} metalness={0.05} />
        </mesh>
        <group ref={shoulderL} position={[-armX, shoulderY, 0]}>
          <mesh position={[0, -upperArmLen / 2, 0]}>
            <boxGeometry args={[armW, upperArmLen, armD]} />
            <meshStandardMaterial color={color} roughness={0.62} metalness={0.05} />
          </mesh>
          <group ref={elbowL} position={[0, -upperArmLen, 0]}>
            <mesh position={[0, -foreArmLen / 2, 0]}>
              <boxGeometry args={[armW, foreArmLen, armD]} />
              <meshStandardMaterial color={color} roughness={0.62} metalness={0.05} />
            </mesh>
          </group>
        </group>
        <group ref={shoulderR} position={[armX, shoulderY, 0]}>
          <mesh position={[0, -upperArmLen / 2, 0]}>
            <boxGeometry args={[armW, upperArmLen, armD]} />
            <meshStandardMaterial color={color} roughness={0.62} metalness={0.05} />
          </mesh>
          <group ref={elbowR} position={[0, -upperArmLen, 0]}>
            <mesh position={[0, -foreArmLen / 2, 0]}>
              <boxGeometry args={[armW, foreArmLen, armD]} />
              <meshStandardMaterial color={color} roughness={0.62} metalness={0.05} />
            </mesh>
          </group>
        </group>
        <group ref={neck} position={[0, legH + torsoH, 0]}>
          <mesh position={[0, headR, 0]}>
            <sphereGeometry args={[headR, 18, 14]} />
            <meshStandardMaterial color={color} roughness={0.6} metalness={0.05} />
          </mesh>
        </group>
      </group>
    </group>
  );
}

/**
 * 曳光弹体（`category: "projectile"`）。
 *
 * ## 为什么不是一个方块
 *
 * 子弹的全部视觉信息就是**速度**。所以这里不用体块，而是：
 * - **弹头**：沿本地 +Z（= 行进方向，`ActorView` 已把 group 的 yaw 对到速度方向）的小锥体；
 * - **曳光**：沿 −Z 反向拖一条**加色混合、末端渐隐**的尾迹。
 *
 * ## 尾迹长度 = 层流速（这是"看见子弹时间"的关键）
 *
 * 尾迹按**世界速度**算长度，但亮度按**层流速**给：流速越低 ⇒ 画面相对静止 ⇒ 尾迹越长越亮。
 * 于是导演在 0.05x 层上看到的是一条几乎凝住的光带，而同一条子弹回到 1x 后尾迹缩成一点 ——
 * **"时间被拉丝"这件事变成了可见的物理量**，而不是靠后期糊出来的。
 * 慢层里 `speed` 本身也小（0.05x），所以直接用速度算长度会得到一条短尾 —— 必须除以流速。
 */
function ProjectileRig({
  color,
  speedRef,
  length,
}: {
  color: string;
  speedRef: React.MutableRefObject<number>;
  length: number;
}) {
  const trailRef = useRef<THREE.Mesh>(null);
  const glowRef = useRef<THREE.MeshBasicMaterial>(null);

  useFrame(() => {
    const { state, currentTime } = useDirectorStore.getState();
    const obj = state.objects.find((o) => o.category === "projectile");
    const rate = objectRate(state, obj, currentTime);
    const speed = speedRef.current;
    // 相对速度 = 世界速度 / 层流速。层内 1x 时它就是真实弹速（几百 m/s），
    // 慢层里被除成"看起来的速度"。用它决定尾迹长度，物理上与"时间被拉长"一致。
    const apparent = speed / Math.max(rate, 1e-3);
    const trail = Math.min(6, Math.max(0.06, apparent * 0.06));
    if (trailRef.current) {
      trailRef.current.scale.z = trail;
      // 尾迹从弹体尾部（z=0）向 −Z 延伸：把它挪到中点并让 −Z 端收口。
      trailRef.current.position.z = -trail / 2;
    }
    if (glowRef.current) {
      // 流速越低越亮：这是"慢世界"的视觉签名。
      const k = 1 - Math.min(1, Math.max(0, rate) / 1);
      glowRef.current.opacity = 0.25 + 0.6 * k;
    }
    void length;
  });

  return (
    <group>
      {/* 弹头：沿 +Z 的细锥体。emissive 让它在暗场景里也读得出"这是发光的弹头"。 */}
      <mesh rotation={[Math.PI / 2, 0, 0]} position={[0, 0, 0.02]}>
        <coneGeometry args={[0.035, 0.16, 10]} />
        <meshStandardMaterial
          color={color}
          emissive={color}
          emissiveIntensity={2.4}
          roughness={0.35}
          metalness={0.2}
        />
      </mesh>
      {/* 曳光：单位长度的 cone 沿 −Z 拉伸，末端（z=−1）半径收敛 = 渐隐。
          加色混合让它在亮背景上也能读出来，不依赖 Bloom 也能看见。 */}
      <mesh ref={trailRef} position={[0, 0, -0.5]} rotation={[-Math.PI / 2, 0, 0]}>
        <coneGeometry args={[0.05, 1, 10, 1, true]} />
        <meshBasicMaterial
          ref={glowRef}
          color={color}
          transparent
          opacity={0.7}
          blending={THREE.AdditiveBlending}
          depthWrite={false}
          side={THREE.DoubleSide}
        />
      </mesh>
    </group>
  );
}

function Actors() {
  const objects = useDirectorStore((s) => s.state.objects);
  return (
    <>
      {objects.map((object) =>
        object.hidden ? null : <ActorView key={object.id} objectId={object.id} />,
      )}
    </>
  );
}

/* ------------------------------------------------------------------- Paths */

/**
 * 可达性徽标（docs/3d/03 §4）。
 *
 * **用 DOM（`Html`）而不是 WebGL sprite 是刻意的** —— 可达性提示只给导演看，
 * 不该出现在导出的成片里。这与 `NameTag` 用 sprite 的理由正好相反（名牌要进成片），
 * 两者合起来就是那条隐含约定：**DOM = 导演视图，WebGL sprite = 成片**。
 * 外层 `showHelpers = viewMode === "director"` 让导出的视频天然干净。
 *
 * 点击 → 选中该段。修复动作集中在 Inspector 的可达性面板里 ——
 * 四种一键修复放在一个地方，比在画布上开四级菜单好找得多。
 */
function ReachBadge({
  segment,
  span,
  style,
  message,
}: {
  segment: MoveSegment;
  span: ReachSpan;
  style: ReachStyle;
  message: string;
}) {
  const selectItem = useDirectorStore((s) => s.selectItem);
  return (
    <Html
      position={[span.mid[0], span.mid[1] + HANDOFF_BADGE_LIFT, span.mid[2]]}
      center
      style={{ pointerEvents: "auto" }}
      zIndexRange={[45, 0]}
    >
      <button
        type="button"
        className="reach-badge"
        title={`${style.label} · ${message} — 点击查看修复`}
        style={{ borderColor: style.color, color: style.color }}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={() => selectItem(segment.id)}
      >
        {style.glyph} {style.label}
      </button>
    </Html>
  );
}

/**
 * 拖拽途中的可达性 tooltip（docs/3d/03 §6）。
 *
 * 挂在**出问题的那一处**上方，而不是跟着光标跑：跟着跑会挡住正在摆的物体，
 * 而问题本身有位置（"这一跨跳不过去"），指在那里才说得清。
 *
 * 文案由 `engine/reach.ts` 统一生成（说人话、带数字），这里不再拼一遍。
 * 不可达时补一句「仍可放下」—— 系统只是报告，不硬阻止，要让人知道这一点。
 */
function DragReachTip() {
  const hint = useDirectorStore((s) => s.dragReach);
  if (!hint || hint.tier === 0) return null;
  const style = REACH_STYLES[hint.tier];
  return (
    <Html
      position={[hint.at[0], hint.at[1] + 0.62, hint.at[2]]}
      center
      style={{ pointerEvents: "none" }}
      zIndexRange={[55, 0]}
    >
      <span className="reach-tip" style={{ borderColor: style.color, color: style.color }}>
        {style.glyph ? `${style.glyph} ` : ""}
        {hint.message}
        {hint.tier === 3 ? " · 仍可放下" : ""}
      </span>
    </Html>
  );
}

/**
 * 「选目标」流程的提示（连台阶 / 走楼梯共用）：一句话挂在那一处上方 —— 点哪儿、怎么退。
 * 被拒时改挂在**被拒的那一处**上方（与 `DragReachTip` 同一手法：问题本身有位置，
 * 指在那里才说得清）。文案全部由 store 生成（说人话、带数字），这里只负责画。
 *
 * 只要 `pickHint` 有值就画 —— 两个流程的进入 / 退出都会设置或清空它，所以不必再判模式。
 */
function PickHint() {
  const note = useDirectorStore((s) => s.pickHint);
  if (!note) return null;
  const refuse = note.tone === "refuse";
  return (
    <Html
      position={[note.at[0], note.at[1] + 0.8, note.at[2]]}
      center
      style={{ pointerEvents: "none" }}
      zIndexRange={[55, 0]}
    >
      <span
        className="reach-tip"
        style={{
          borderColor: refuse ? "#ff453a" : "#0a84ff",
          color: refuse ? "#ff453a" : "#8ad1ff",
        }}
      >
        {refuse ? "✕ " : ""}
        {note.text}
      </span>
    </Html>
  );
}

/**
 * 「台阶」预览层：虚线折线 + 转折点 + 生成 / 取消 + **实时坡度读数**。
 *
 * 线就是 `planStairLink` 算出来的折线 —— 与最终写进 `stair.path` 的**是同一份**，
 * 所以"看到的"就是"会生成的"，不存在预览与结果分叉。
 *
 * 坡度超限时线变红、生成按钮禁用，并把"折线要拉多长"写在徽标里；作者在画布上往旁边点
 * 两下（加点拉长折线）就能看着读数变绿 —— 这是"太陡"唯一的修法，也是这一层存在的理由。
 */
function StairDraftLayer() {
  const draft = useDirectorStore((s) => s.stairDraft);
  const stairLinkFrom = useDirectorStore((s) => s.stairLinkFrom);
  const state = useDirectorStore((s) => s.state);
  const commitStair = useDirectorStore((s) => s.commitStair);
  const cancelStairLink = useDirectorStore((s) => s.cancelStairLink);
  const setStairWidth = useDirectorStore((s) => s.setStairWidth);

  const source = state.objects.find((o) => o.id === stairLinkFrom);
  const target = draft?.targetId
    ? state.objects.find((o) => o.id === draft.targetId)
    : undefined;
  const result = useMemo(
    () =>
      draft && source
        ? planStairLink(state, source, target, draft.point.x, draft.point.z, draft.bends)
        : null,
    [draft, source, target, state],
  );
  if (!draft || !result || !result.plan) return null;

  const bad = !result.ok;
  const color = bad ? "#ff453a" : "#5ad1c4";
  const plan = result.plan;
  const line = plan.points.map((p) => [p.x, p.y + 0.12, p.z] as [number, number, number]);
  // 转折点（不含两端锚点）：直接取折线的中间点，位置与线严格同源。
  const bends = plan.points.slice(1, -1);
  const middle = line[Math.floor(line.length / 2)];

  return (
    <group>
      {line.length >= 2 ? (
        <Line
          points={line}
          color={color}
          lineWidth={2.5}
          dashed
          dashSize={0.4}
          gapSize={0.28}
        />
      ) : null}
      {/* 走廊的两条边界：宽度是"人能不能通过"的基本条件，得看得见（仅预览，不参与判定）。 */}
      {plan.edges.map((edge, index) => (
        <Line
          key={`stairEdge_${index}`}
          points={edge.map((p) => [p.x, p.y + 0.1, p.z] as [number, number, number])}
          color={color}
          lineWidth={1}
          dashed
          dashSize={0.22}
          gapSize={0.22}
          transparent
          opacity={0.5}
        />
      ))}
      {bends.map((bend, index) => (
        <mesh
          key={index}
          position={[bend.x, bend.y + 0.14, bend.z]}
          rotation={[-Math.PI / 2, 0, 0]}
        >
          <circleGeometry args={[0.2, 20]} />
          <meshBasicMaterial color={color} side={THREE.DoubleSide} />
        </mesh>
      ))}
      <Html
        position={[middle[0], middle[1] + 0.8, middle[2]]}
        center
        style={{ pointerEvents: "auto" }}
        zIndexRange={[46, 0]}
      >
        <div
          onPointerDown={(event) => event.stopPropagation()}
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 2,
            padding: "4px 8px",
            borderRadius: 7,
            background: "rgba(10, 16, 22, 0.88)",
            border: `1px solid ${color}`,
            color,
            fontSize: 11,
            whiteSpace: "nowrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span>
              {bad ? "✕" : "▲"} 折线 {plan.run.toFixed(1)} m · 坡度 {Math.round(plan.slopeDeg)}°
            </span>
            {/* 宽度 = 人能不能通过的基本条件：创建时就能定（之后 Inspector 里也能改）。 */}
            <label style={{ display: "flex", alignItems: "center", gap: 4 }}>
              宽
              <input
                type="range"
                min={0.4}
                max={4}
                step={0.1}
                value={draft.width}
                onChange={(event) => setStairWidth(Number(event.target.value))}
                style={{ width: 72 }}
              />
              <span style={{ minWidth: 34 }}>{draft.width.toFixed(1)} m</span>
            </label>
            <button
              type="button"
              disabled={bad}
              onClick={commitStair}
              style={{ cursor: bad ? "not-allowed" : "pointer" }}
            >
              生成
            </button>
            <button type="button" onClick={cancelStairLink}>
              取消
            </button>
          </div>
          {/* 为什么不能生成 —— 直接在读数旁边说，不必去别处找。 */}
          {bad ? <span style={{ fontSize: 10 }}>{result.problem.text}</span> : null}
        </div>
      </Html>
    </group>
  );
}

/**
 * 跳跃轨迹撞到几何 → 撞点处一个红叉（docs/3d/03 §3）。
 *
 * 只画叉、不弹窗：导演看见形状被挡住了，自己会去 Inspector 里改弧顶或落点。
 * 红叉对**所有**带弧线的段都画（不要求选中）—— 撞上了是错误，错误不该藏着。
 */
function ArcHitCross({ segment, state }: { segment: MoveSegment; state: DirectorState }) {
  const hit = useMemo(() => {
    if (!segment.arc || !arcActive(state, segment)) return null;
    const ends = arcEndHeights(state, segment);
    if (!ends) return null;
    const lut = buildArcLut(samplePath(segment));
    if (lut.total < 1e-6) return null;
    return sampleArcHits(
      state,
      segment.object,
      (s) => pointAtArcLength(lut, s * lut.total),
      (s) => arcAtU(segment.arc!, s, ends.y0, ends.y1),
    );
  }, [segment, state]);
  if (!hit) return null;
  const r = 0.22;
  const { x, y, z } = hit.at;
  return (
    <group>
      <Line
        points={[
          [x - r, y - r, z],
          [x + r, y + r, z],
        ]}
        color="#ff453a"
        lineWidth={2.5}
      />
      <Line
        points={[
          [x - r, y + r, z],
          [x + r, y - r, z],
        ]}
        color="#ff453a"
        lineWidth={2.5}
      />
      <Html position={[x, y + 0.45, z]} center style={{ pointerEvents: "none" }} zIndexRange={[30, 0]}>
        <span className="node-label" style={{ color: "#ff7b91" }}>
          撞到「{objectDisplayName(hit.object)}」
        </span>
      </Html>
    </group>
  );
}

function SegmentPaths() {
  const segments = useDirectorStore((s) => s.state.segments);
  const selectedObjectId = useDirectorStore((s) =>
    s.selectedKind === "object" ? s.selectedId : null,
  );
  const showHelpers = useDirectorStore((s) => s.viewMode === "director");
  const state = useDirectorStore((s) => s.state);

  // **几何部分与"选中谁"无关，必须缓存**：下面每一步都不便宜 ——
  //   · `pathPolyline` / `arcPolyline` 逐采样点贴地（O(采样点 × 物体)）；
  //   · `routeObstaclesFor` → `chordCanReach` 按 `dist/0.3` 累进，每步一次 `supportUnder`；
  //   · `segmentSpans` → `reach.profileAlong` 又是 O(采样点 × 全体物体)。
  // 选中只是换个线的颜色，原先却把这三样对**每条段**全部重算一遍 —— 实测点一下要等 2 秒。
  // 缓存键用 `state` 引用即可：`selectObject` 只写 `selectedId`、**不碰 `state`**，
  // 所以选中前后 `state` 是同一个对象 ⇒ memo 直接命中（与 `pathHeight` 的剖面缓存同一手法）。
  /** 每条段的上一份结果（见 `layers`）：键 = 段引用 + 对象表 + worldMode。 */
  const layersRef = useRef(
    new Map<
      string,
      {
        seg: MoveSegment;
        objects: DirectorObject[];
        worldMode: string;
        points: Array<[number, number, number]>;
        rects: ReturnType<typeof routeObstaclesFor>;
        spans: ReturnType<typeof segmentSpans>;
      }
    >(),
  );
  const layers = useMemo(() => {
    // **按段分别缓存**（而不是"state 一变就全部重算"）：拖一条段改长度时，`state` 会变，
    // 但**只有被拖的那条**段的几何变了 —— 其余段一条都不该重算。原先一次性全量重算，
    // 拖拽（每次 pointermove 都写 store）就会一直卡在重算全场景上。
    const cache = layersRef.current;
    const objects = state.objects;
    const worldMode = state.worldMode ?? "planar";
    for (const segment of segments) {
      const hit = cache.get(segment.id);
      if (hit && hit.seg === segment && hit.objects === objects && hit.worldMode === worldMode) {
        continue;
      }
      // 行走高度折线：非弧线段走**沿路径从段首累进**的剖面（`routePolyline`，与演员身体的
      // `pathHeightAt` 同源）；有弧线时由 `arcPolyline` 画成弓形（它内部同样回落到这条剖面）。
      // 曾经这里用 `pathPolyline(segment, pathGroundAt)` —— 那是"每点独立 + 以 baseY 封顶"的
      // 老规则：演员的 baseY 是路线起点那一层，一上楼梯就再也够不着梯面 ⇒ **线一头扎回地面**
      // （作者报的"path 像是要掉下去"，而人其实走得上去）。
      const points = segment.arc
        ? arcPolyline(state, segment, segment.object)
        : routePolyline(state, segment, segment.object, POINT_MARKER_LIFT);
      cache.set(segment.id, {
        seg: segment,
        objects,
        worldMode,
        points,
        rects: routeObstaclesFor(state, segment),
        spans: segmentSpans(state, segment),
      });
    }
    return cache;
  }, [segments, state]);
  // 段被删掉后缓存里会留下死条目：顺手清一次（代价 O(段数)，且只在段表变化时走）。
  if (layersRef.current.size !== segments.length) {
    for (const id of layersRef.current.keys()) {
      if (!segments.some((s) => s.id === id)) layersRef.current.delete(id);
    }
  }

  if (!showHelpers) return null;

  return (
    <>
      {segments.map((segment) => {
        // 隐藏对象连同其行动路径一起隐藏，便于在画布上聚焦当前编辑内容。
        if (state.objects.find((o) => o.id === segment.object)?.hidden) return null;
        const active = segment.object === selectedObjectId;
        // 停留腿（stub 拖回起点）：退化为零长度，用 HOLD 环表示，不画线（文档 §7.2）。
        const degenerate =
          (segment.points ?? []).length === 0 &&
          Math.hypot(segment.endX - segment.startX, segment.endZ - segment.startZ) < 0.05;
        if (degenerate) {
          const x = segment.startX;
          const z = segment.startZ;
          return (
            <group key={segment.id}>
              <mesh rotation={[-Math.PI / 2, 0, 0]} position={[x, 0.06, z]}>
                <ringGeometry args={[0.32, 0.5, 32]} />
                <meshBasicMaterial color={active ? "#67a7ff" : "#35505f"} side={THREE.DoubleSide} />
              </mesh>
              <Html
                position={[x, 0.72, z]}
                center
                style={{ pointerEvents: "none" }}
                zIndexRange={[25, 0]}
              >
                <span className="node-label" style={{ color: active ? "#67a7ff" : "#35505f" }}>
                  HOLD
                </span>
              </Html>
            </group>
          );
        }
        // 路径线贴地走：与演员的渲染高度、标记的拾取高度**共用 pathGroundAt**，
        // 否则会出现"人站在平台上、蓝线还留在地面"的割裂（以及看着在那里却点不中）。
        // 有弧线时改用 arcPolyline —— 线跟着弓形轨迹鼓起来，"跳过去"这件事一眼可见。
        const cached = layers.get(segment.id);
        if (!cached) return null;
        // 贴地折线 / 障碍集合 / 可达性档位都来自上面那份缓存（只跟场景数据有关）。
        const { points, rects, spans } = cached;
        if (points.length < 2) return null;
        // 只有"退化为无地形判定"的那条兜底路线还要现算高度（便宜、且只在有绕行时走）。
        const groundAt = (x: number, z: number) => pathGroundAt(state, segment.object, x, z);
        const hasIssue = spans.some((span) => span.tier !== 0);
        // 全平的路线继续保持现状（不画）—— 只有在有绕行或有问题时才出现导航层。
        const showRoute = rects.length > 0 || hasIssue;
        const decorate = isRouteAnchor(state, segment.object);

        return (
          <group key={segment.id}>
            <Line points={points} color={active ? "#67a7ff" : "#35505f"} lineWidth={active ? 3 : 1.5} />
            {showRoute
              ? spans.length > 0
                ? spans.map((span, index) => {
                    const style = REACH_STYLES[span.tier];
                    if (span.points.length < 2) return null;
                    return (
                      <group key={`${segment.id}_r${index}`}>
                        <Line
                          points={span.points}
                          color={style.color}
                          lineWidth={style.width}
                          dashed={style.dashed}
                          dashSize={style.dashSize}
                          gapSize={style.gapSize}
                        />
                        {span.tier !== 0 && decorate ? (
                          <ReachBadge
                            segment={segment}
                            span={span}
                            style={style}
                            message={span.message}
                          />
                        ) : null}
                      </group>
                    );
                  })
                : // 退化为「没有地形判定」的情形（planar / 非 actor）：保持既有画法不变。
                  (() => {
                    const route = segmentRoutePoints(segment, rects);
                    return (
                      <Line
                        points={route.map(
                          (p) => [p.x, groundAt(p.x, p.z) + 0.13, p.z] as [number, number, number],
                        )}
                        color="#f0a35a"
                        dashed
                        dashSize={0.35}
                        gapSize={0.25}
                        lineWidth={1.5}
                      />
                    );
                  })()
              : null}
            <ArcHitCross segment={segment} state={state} />
          </group>
        );
      })}
    </>
  );
}

function OcclusionHighlights() {
  const state = useDirectorStore((s) => s.state);
  const currentTime = useDirectorStore((s) => s.currentTime);
  const activeCameraId = useDirectorStore((s) => s.activeCameraId);
  const showHelpers = useDirectorStore((s) => s.viewMode === "director");
  if (!activeCameraId || !showHelpers) return null;
  const camera = state.cameras.find((c) => c.id === activeCameraId);
  if (!camera) return null;
  const resolved = solveCamera(state, activeCameraId, currentTime);
  if (!resolved) return null;
  const targetId = resolved.move?.targetId ?? camera.targetId;
  if (!targetId) return null;
  const tgt = objectPosition(state, targetId, currentTime);
  // 遮挡判定走 3D：用机位与目标的**真实高度**（resolved 已经给了 target 的 y）。
  // 高机位从矮墙上方掠过、桥下的视线穿过桥体下方，都不再误报。
  const camPos = { x: resolved.position[0], y: resolved.position[1], z: resolved.position[2] };
  const targetPos = { x: tgt.x, y: resolved.target[1], z: tgt.z };
  const blockers = blockingAssets(state, camPos, targetPos).filter((b) => !b.hidden);
  const occluded = blockers.length > 0;
  const sightColor = occluded ? "#ff5a6a" : "#5fd0c0";
  return (
    <>
      {/* 相机 → 目标 视线：被挡变红，通畅为淡青 */}
      <Line
        points={[
          [resolved.position[0], resolved.position[1], resolved.position[2]],
          [resolved.target[0], resolved.target[1], resolved.target[2]],
        ]}
        color={sightColor}
        lineWidth={2}
        dashed={occluded}
        dashSize={0.4}
        gapSize={0.25}
      />
      {blockers.map((b) => {
        // 线框盒与标签都要跟着对象的**实体区间**走，不能写死在地面 ——
        // 否则挡住二楼机位的道具会在脚下的地面位置画一个红框，指错了东西。
        const bottom = objectBottom(b);
        return (
          <group key={`occ_${b.id}`} position={[b.x, bottom, b.z]}>
            <mesh position={[0, b.footprint.h / 2, 0]}>
              <boxGeometry args={[b.footprint.w, b.footprint.h, b.footprint.d]} />
              <meshBasicMaterial color="#ff5a6a" wireframe />
            </mesh>
            <Html position={[0, b.footprint.h + 0.4, 0]} center style={{ pointerEvents: "none" }} zIndexRange={[30, 0]}>
              <span className="node-label" style={{ color: "#ff7b91" }}>BLOCKED</span>
            </Html>
          </group>
        );
      })}
    </>
  );
}

function EndpointMarker({ segment, which }: { segment: MoveSegment; which: "start" | "end" }) {
  const hovered = useDirectorStore(
    (s) =>
      s.hoverMarker?.kind === "endpoint" &&
      s.hoverMarker.segmentId === segment.id &&
      s.hoverMarker.id === which,
  );
  const x = which === "start" ? segment.startX : segment.endX;
  const z = which === "start" ? segment.startZ : segment.endZ;
  // 只订阅"这一个点的行走高度"这个数字：地形变化时才重渲染，不是每次 state 变动都重渲染。
  // 高度走 `segmentVertexY`（沿路线从段首累进的剖面）—— 与路径线、`hitEndpointScreen` 同源。
  const groundY = useDirectorStore((s) =>
    segmentVertexY(s.state, segment, which === "start" ? 0 : -1),
  );
  // 拖拽即时反馈（docs/3d/03 §6）：正在被拖的**这一个**端点，按可达性档位染色。
  // 选择器返回数字而不是对象，引用比较天然稳定。
  const tier = useDirectorStore((s) =>
    s.dragReach && s.dragReach.segmentId === segment.id && s.dragReach.marker === which
      ? s.dragReach.tier
      : 0,
  );
  // 与 hitEndpointScreen 用的是同一个 pathGroundAt + 同一个 LIFT，所以"亮起来的一定点得中"。
  const y = groundY + ENDPOINT_MARKER_LIFT;
  const base = which === "start" ? "#67a7ff" : "#f0a35a";
  // 悬停色保持原有色相（端点没有「选中」态的白色语义，变白反而会和路径点混淆），只提亮、放大。
  const hoverColor = which === "start" ? "#a9cdff" : "#ffc79a";
  // 档位色盖过悬停色：拖拽途中"这一次落位有问题"比"对准了"更值得看。
  const tint = tier !== 0 ? REACH_STYLES[tier].color : null;
  const color = tint ?? (hovered ? hoverColor : base);

  return (
    <group>
      <mesh position={[x, y, z]} scale={hovered || tier !== 0 ? 1.35 : 1}>
        <sphereGeometry args={[0.24, 20, 14]} />
        <meshStandardMaterial
          color={color}
          emissive={tint ?? base}
          emissiveIntensity={tier !== 0 ? 1.3 : hovered ? 1.1 : 0.4}
        />
      </mesh>
      <Html position={[x, y + 0.52, z]} center style={{ pointerEvents: "none" }} zIndexRange={[25, 0]}>
        <span className="node-label" style={{ color }}>
          {which === "start" ? "START" : "END"}
          {tier !== 0
            ? ` · ${REACH_STYLES[tier].label}`
            : hovered
              ? " · 拖动移动"
              : ""}
        </span>
      </Html>
    </group>
  );
}

function PointMarker({
  segment,
  point,
  index,
}: {
  segment: MoveSegment;
  point: PathPoint;
  index: number;
}) {
  const isSelected = useDirectorStore((s) => s.selectedPoint === point.id);
  const hovered = useDirectorStore(
    (s) =>
      s.hoverMarker?.kind === "point" &&
      s.hoverMarker.segmentId === segment.id &&
      s.hoverMarker.id === point.id,
  );
  const isArc = point.shape === "ARC";
  const chain = pathChain(segment);
  const previous = chain[index];
  const next = chain[index + 2];
  // 圆盘 / 球心必须浮在**脚下那层地面**上；高度由 `segmentVertexY`（行走剖面）给，
  // 与路径线、`hitPathPointScreen` 同源。折线顶点序 = [段首, 各路径点, 段尾]，
  // 所以第 i 个路径点 = 顶点 `i + 1`。
  const groundY = useDirectorStore((s) => segmentVertexY(s.state, segment, index + 1));
  const prevY = useDirectorStore((s) => (previous ? segmentVertexY(s.state, segment, index) : 0));
  const nextY = useDirectorStore((s) => (next ? segmentVertexY(s.state, segment, index + 2) : 0));
  const y = groundY + POINT_MARKER_LIFT;
  // 拖拽即时反馈（docs/3d/03 §6）：正在被拖的**这一个**路径点按档位染色。
  const tier = useDirectorStore((s) =>
    s.dragReach && s.dragReach.segmentId === segment.id && s.dragReach.marker === point.id
      ? s.dragReach.tier
      : 0,
  );
  const tint = tier !== 0 ? REACH_STYLES[tier].color : null;
  // 档位色盖过选中 / 悬停色，理由同 EndpointMarker。
  const shape = tint ?? (isSelected ? "#ffffff" : hovered ? "#b9ffd6" : "#55d88a");

  return (
    <group>
      {isArc && previous && next ? (
        <>
          <Line
            points={[
              [previous.x, prevY + POINT_MARKER_LIFT, previous.z],
              [point.x, y, point.z],
            ]}
            color="#63d39b"
            dashed
            dashSize={0.4}
            gapSize={0.3}
            lineWidth={1}
          />
          <Line
            points={[
              [point.x, y, point.z],
              [next.x, nextY + POINT_MARKER_LIFT, next.z],
            ]}
            color="#63d39b"
            dashed
            dashSize={0.4}
            gapSize={0.3}
            lineWidth={1}
          />
        </>
      ) : null}

      {/* 悬停放大 + 变亮：命中半径比图形本身大一圈（见 POINT_PICK_PX），
          这里让「已经对准，松手就能选中 / 拖动」这件事看得见。 */}
      <mesh
        rotation={[-Math.PI / 2, 0, 0]}
        position={[point.x, y, point.z]}
        scale={hovered || tier !== 0 ? 1.35 : 1}
      >
        {isArc ? <ringGeometry args={[0.2, 0.34, 28]} /> : <circleGeometry args={[0.24, 26]} />}
        <meshBasicMaterial color={shape} side={THREE.DoubleSide} />
      </mesh>

      {isSelected || hovered || tier !== 0 ? (
        <Html position={[point.x, y + 0.33, point.z]} center style={{ pointerEvents: "none" }} zIndexRange={[25, 0]}>
          <span className="node-label" style={tint ? { color: tint } : undefined}>
            #{index + 1}
            {tier !== 0
              ? ` · ${REACH_STYLES[tier].label}`
              : hovered
                ? " · 拖动移动 · 点按出菜单"
                : ""}
          </span>
        </Html>
      ) : null}
    </group>
  );
}

function PathHandles() {
  const segments = useDirectorStore((s) => s.state.segments);
  const selectedObjectId = useDirectorStore((s) =>
    s.selectedKind === "object" ? s.selectedId : null,
  );
  const showHelpers = useDirectorStore((s) => s.viewMode === "director");

  if (!showHelpers || !selectedObjectId) return null;
  const visible = segments.filter((segment) => segment.object === selectedObjectId);

  return (
    <>
      {visible.map((segment) => (
        <group key={segment.id}>
          <EndpointMarker segment={segment} which="start" />
          <EndpointMarker segment={segment} which="end" />
          {segment.points.map((point, index) => (
            <PointMarker key={point.id} segment={segment} point={point} index={index} />
          ))}
        </group>
      ))}
    </>
  );
}

/**
 * 抽象楼梯的**路径点把手**（Director View）。
 *
 * 与资产路径 / 相机路径同一套交互：把手画在**楼梯表面**上（高度 = `stairHandleY` + 抬升），
 * 拖它即改这一点的 x/z —— 坡度、转角平台、踏步网格全部随后重算。
 * 命中判定在 `Interaction` 里用 `hitStairPathPointScreen` 做（屏幕像素，远近手感一致）。
 */
function StairPathHandles() {
  const objectId = useDirectorStore((s) => (s.selectedKind === "object" ? s.selectedId : null));
  const showHelpers = useDirectorStore((s) => s.viewMode === "director");
  const hoverId = useDirectorStore((s) =>
    s.hoverMarker?.kind === "stairPoint" ? s.hoverMarker.id : null,
  );
  const object = useDirectorStore((s) =>
    objectId ? s.state.objects.find((o) => o.id === objectId) : undefined,
  );

  if (!showHelpers || !object || object.topShape !== "stair") return null;
  const path = object.stair?.path ?? [];
  if (path.length < 2) return null;

  const pts = path.map(
    (p) =>
      [p.x, stairHandleY(object, p.x, p.z) + STAIR_HANDLE_LIFT, p.z] as [number, number, number],
  );

  return (
    <group>
      <Line points={pts} color="#7ad7ff" lineWidth={2} dashed dashSize={0.35} gapSize={0.25} />
      {pts.map((p, i) => (
        <mesh key={path[i].id} position={p}>
          <sphereGeometry args={[hoverId === path[i].id ? 0.2 : 0.16, 14, 10]} />
          <meshBasicMaterial color={hoverId === path[i].id ? "#ffffff" : "#7ad7ff"} />
        </mesh>
      ))}
    </group>
  );
}

/**
 * 交接徽标。拆成独立组件只为一件事：让每个徽标**只订阅自己那一个贴地高度数字**，
 * 而不是让整组徽标跟着整个 state 重渲染（那会在播放时每帧重渲染一遍 DOM 按钮）。
 */
function HandoffBadge({ handoff, prev }: { handoff: Handoff; prev: MoveSegment }) {
  const setHandoffMode = useDirectorStore((s) => s.setHandoffMode);
  // 与前一段的**段尾把手**同源：它在哪一层，徽标就在哪一层（`segmentVertexY` 的 -1 = 段尾）。
  const groundY = useDirectorStore((s) => segmentVertexY(s.state, prev, -1));
  const color =
    handoff.mode === "cut" ? "#ff7b91" : handoff.mode === "smooth" ? "#67a7ff" : "#f0a35a";
  const glyph = handoff.mode === "cut" ? "✕" : handoff.mode === "smooth" ? "◉" : "■";
  return (
    <Html
      position={[prev.endX, groundY + HANDOFF_BADGE_LIFT, prev.endZ]}
      center
      style={{ pointerEvents: "auto" }}
      zIndexRange={[45, 0]}
    >
      <button
        type="button"
        className="handoff-badge"
        title={`Handoff: ${handoff.mode} — click to cycle stop/smooth/cut`}
        style={{ borderColor: color, color }}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={() => {
          const order: HandoffMode[] = ["stop", "smooth", "cut"];
          const nextMode = order[(order.indexOf(handoff.mode) + 1) % order.length];
          setHandoffMode(handoff.id, nextMode);
        }}
      >
        {glyph}
      </button>
    </Html>
  );
}

function HandoffMarkers() {
  const handoffs = useDirectorStore((s) => s.state.handoffs);
  const segments = useDirectorStore((s) => s.state.segments);
  const showHelpers = useDirectorStore((s) => s.viewMode === "director");
  if (!showHelpers) return null;
  return (
    <>
      {handoffs.map((handoff) => {
        const prev = segments.find((segment) => segment.id === handoff.prevSeg);
        if (!prev) return null;
        return <HandoffBadge key={handoff.id} handoff={handoff} prev={prev} />;
      })}
    </>
  );
}

function FollowLinks() {
  const constraints = useDirectorStore((s) => s.state.constraints);
  const showHelpers = useDirectorStore((s) => s.viewMode === "director");
  const refs = useRef<Record<string, any>>({});

  useFrame(() => {
    if (!showHelpers) return;
    const { state, currentTime } = useDirectorStore.getState();
    state.constraints.forEach((constraint) => {
      const line = refs.current[constraint.id];
      if (!line) return;
      const inside = currentTime >= constraint.timeStart && currentTime <= constraint.timeEnd;
      // 任一端对象被隐藏时，跟随连线一并隐藏（与对象显隐一致，避免指向看不见的对象）。
      const hidden =
        !!state.objects.find((o) => o.id === constraint.subject)?.hidden ||
        !!state.objects.find((o) => o.id === constraint.target)?.hidden;
      line.visible = inside && !hidden;
      if (!inside || hidden) return;
      const a = objectPosition(state, constraint.subject, currentTime);
      const b = objectPosition(state, constraint.target, currentTime);
      // 连线贴地：否则队伍走上台阶后，跟随线还留在地面下。
      const groundY = (id: string, x: number, z: number) => {
        const owner = state.objects.find((o) => o.id === id);
        return owner ? standingHeightFor(state, owner, x, z) : 0;
      };
      line.geometry.setPositions([
        a.x,
        groundY(constraint.subject, a.x, a.z) + FOLLOW_LINK_LIFT,
        a.z,
        b.x,
        groundY(constraint.target, b.x, b.z) + FOLLOW_LINK_LIFT,
        b.z,
      ]);
    });
  });

  if (!showHelpers) return null;

  return (
    <>
      {constraints.map((constraint) => (
        <Line
          key={constraint.id}
          ref={(instance) => {
            refs.current[constraint.id] = instance;
          }}
          points={[
            [0, 0.1, 0],
            [0, 0.1, 0],
          ]}
          color={constraint.type === "FOLLOW" ? "#63d39b" : "#f0a35a"}
          dashed
          dashSize={0.42}
          gapSize={0.3}
          lineWidth={2}
        />
      ))}
    </>
  );
}

/* ----------------------------------------------------------------- Cameras */

/**
 * 视锥：从相机本体出发，按 Lens 的垂直 FOV 与画幅比生成金字塔。
 *
 * 注意朝向约定：Object3D.lookAt() 对普通对象（非 Camera / Light）把本地
 * **+Z** 指向目标，而 THREE.Camera 是 **-Z** 指向目标。相机代理是普通
 * <group>，所以这里视锥沿 +Z 展开。
 */
function CameraFrustum({ cameraId }: { cameraId: string }) {
  const cameras = useDirectorStore((s) => s.state.cameras);
  const aspectRatio = useDirectorStore((s) => s.state.aspectRatio);
  const camera = cameras.find((item) => item.id === cameraId);
  if (!camera) return null;

  const distance = 4.5;
  const halfHeight = Math.tan((lensFovDeg(camera.lensMm) * Math.PI) / 360) * distance;
  const halfWidth = halfHeight * aspectValue(aspectRatio);

  const origin: [number, number, number] = [0, 0, 0];
  const topLeft: [number, number, number] = [-halfWidth, halfHeight, distance];
  const topRight: [number, number, number] = [halfWidth, halfHeight, distance];
  const bottomRight: [number, number, number] = [halfWidth, -halfHeight, distance];
  const bottomLeft: [number, number, number] = [-halfWidth, -halfHeight, distance];

  return (
    <Line
      segments
      points={[
        origin,
        topLeft,
        origin,
        topRight,
        origin,
        bottomRight,
        origin,
        bottomLeft,
        topLeft,
        topRight,
        topRight,
        bottomRight,
        bottomRight,
        bottomLeft,
        bottomLeft,
        topLeft,
      ]}
      color={camera.color}
      lineWidth={1.2}
      transparent
      opacity={0.7}
    />
  );
}

function DroneRig({
  color,
  selected,
  active,
  cameraId,
  onSelect,
}: {
  color: string;
  selected: boolean;
  active: boolean;
  cameraId: string;
  onSelect: () => void;
}) {
  const rotors: Array<[number, number, number]> = [
    [0.34, 0.12, 0.34],
    [0.34, 0.12, -0.34],
    [-0.34, 0.12, 0.34],
    [-0.34, 0.12, -0.34],
  ];
  return (
    <group>
      <mesh
        onPointerDown={(event) => {
          if (cameraPathPointUnder(event, cameraId)) return;
          event.stopPropagation();
          onSelect();
        }}
      >
        <boxGeometry args={[0.3, 0.16, 0.3]} />
        <meshStandardMaterial
          color={selected ? "#ffffff" : color}
          emissive={color}
          emissiveIntensity={active ? 0.35 : 0.12}
        />
      </mesh>
      {rotors.map((pos, index) => (
        <group key={index} position={pos}>
          <mesh rotation={[0, 0, Math.PI / 2]}>
            <cylinderGeometry args={[0.02, 0.02, 0.5, 8]} />
            <meshStandardMaterial color="#3a4654" />
          </mesh>
          <mesh position={[0, 0.08, 0]}>
            <cylinderGeometry args={[0.13, 0.13, 0.04, 12]} />
            <meshStandardMaterial color="#cfd8e3" />
          </mesh>
        </group>
      ))}
      {/* 飞行高度指示环 */}
      <mesh position={[0, -0.35, 0]} rotation={[Math.PI / 2, 0, 0]}>
        <ringGeometry args={[0.34, 0.46, 24]} />
        <meshBasicMaterial color={color} transparent opacity={0.3} />
      </mesh>
    </group>
  );
}

function CameraProxy({ cameraId }: { cameraId: string }) {
  const camera = useDirectorStore((s) => s.state.cameras.find((c) => c.id === cameraId));
  const isSelected = useDirectorStore(
    (s) => s.selectedKind === "camera" && s.selectedId === cameraId,
  );
  const isActive = useDirectorStore((s) => s.activeCameraId === cameraId);
  const selectCamera = useDirectorStore((s) => s.selectCamera);
  const showName = useDirectorStore((s) => nameVisible(s.state.showNames ?? "default", camera));
  const groupRef = useRef<THREE.Group>(null);

  useFrame(() => {
    const { state, currentTime } = useDirectorStore.getState();
    const resolved = solveCamera(state, cameraId, currentTime);
    if (!resolved || !groupRef.current) return;
    groupRef.current.position.set(
      resolved.position[0],
      resolved.position[1],
      resolved.position[2],
    );
    groupRef.current.lookAt(resolved.target[0], resolved.target[1], resolved.target[2]);
    // 荷兰角：代理是普通 group，lookAt 后本地 +Z 即视线方向，绕 Z 滚转即画面倾斜。
    if (resolved.roll) groupRef.current.rotateZ((resolved.roll * Math.PI) / 180);
  });

  if (!camera) return null;

  return (
    <group ref={groupRef}>
      {camera.kind === "drone" ? (
        <DroneRig
          color={camera.color}
          selected={isSelected}
          active={isActive}
          cameraId={cameraId}
          onSelect={() => selectCamera(cameraId)}
        />
      ) : (
        <>
          <mesh
            onPointerDown={(event) => {
              // 机位与 PATH 路径点重合时（首帧相机 = 起点）让路，交给地面把手拾取路径点。
              if (cameraPathPointUnder(event, cameraId)) return;
              event.stopPropagation();
              selectCamera(cameraId);
            }}
          >
            <boxGeometry args={[0.55, 0.38, 0.72]} />
            <meshStandardMaterial
              color={isSelected ? "#ffffff" : camera.color}
              emissive={camera.color}
              emissiveIntensity={isActive ? 0.35 : 0.12}
            />
          </mesh>
          {/* 镜头朝向本地 +Z（普通对象的 lookAt 约定） */}
          <mesh position={[0, 0, 0.52]} rotation={[Math.PI / 2, 0, 0]}>
            <cylinderGeometry args={[0.17, 0.21, 0.34, 16]} />
            <meshStandardMaterial color="#1b2531" roughness={0.4} metalness={0.4} />
          </mesh>
        </>
      )}
      <CameraFrustum cameraId={cameraId} />
      {/* 名字标签走场景级 + 个体级两级开关（与资产对象同语义，见 engine/nameVisibility）。 */}
      {showName ? (
        <Html position={[0, 0.62, 0]} center style={{ pointerEvents: "none" }} zIndexRange={[22, 0]}>
          <span className="obj-label" style={{ color: camera.color }}>
            {camera.name}
            {isActive ? " ●" : ""}
          </span>
        </Html>
      ) : null}
    </group>
  );
}

function CameraProxies() {
  const cameras = useDirectorStore((s) => s.state.cameras);
  const viewMode = useDirectorStore((s) => s.viewMode);

  // 相机视图＝透过当前机位看画面。任何机位代理都不该入画——
  // 既包括当前机位自身，也包括其它相机（对这台相机来说它们不可见）。
  if (viewMode === "camera") return null;

  return (
    <>
      {cameras.map((camera) => (
        <CameraProxy key={camera.id} cameraId={camera.id} />
      ))}
    </>
  );
}

function CameraPaths() {
  const state = useDirectorStore((s) => s.state);
  const viewMode = useDirectorStore((s) => s.viewMode);

  if (viewMode === "camera") return null;

  return (
    <>
      {state.cameras.map((camera) => {
        const points = sampleCameraPath(state, camera.id, 0.3);
        if (points.length < 2) return null;
        return (
          <Line
            key={`path_${camera.id}`}
            points={points}
            color={camera.color}
            lineWidth={1.2}
            dashed
            dashSize={0.35}
            gapSize={0.28}
            transparent
            opacity={0.55}
          />
        );
      })}
    </>
  );
}

/** 相机 PATH 把手：首尾标 START/END（球 + 标签），中间是控制点（折线圆盘 / 曲线圆环），全部可拖拽。 */
function CameraPathHandles() {
  const selCamId = useDirectorStore((s) =>
    s.selectedKind === "camera" ? s.selectedId : s.activeCameraId,
  );
  const hoveredId = useDirectorStore((s) =>
    s.hoverMarker?.kind === "cameraPoint" ? s.hoverMarker.id : null,
  );
  const viewMode = useDirectorStore((s) => s.viewMode);
  const moves = useDirectorStore((s) => s.state.cameraMoves);
  if (viewMode !== "director" || !selCamId) return null;
  const pathMoves = moves.filter(
    (m) => m.camera === selCamId && m.type === "PATH" && (m.pathPoints?.length ?? 0) >= 2,
  );
  return (
    <>
      {pathMoves.map((m) =>
        (m.pathPoints ?? []).map((p, i, arr) => {
          const isStart = i === 0;
          const isEnd = i === arr.length - 1;
          const hovered = p.id === hoveredId;
          if (isStart || isEnd) {
            const color = isStart ? "#67a7ff" : "#f0a35a";
            const hoverColor = isStart ? "#a9cdff" : "#ffc79a";
            return (
              <group key={p.id} position={[p.x, p.y, p.z]}>
                <mesh scale={hovered ? 1.35 : 1}>
                  <sphereGeometry args={[0.22, 20, 14]} />
                  <meshBasicMaterial color={hovered ? hoverColor : color} />
                </mesh>
                <Html
                  center
                  position={[0, 0.5, 0]}
                  style={{ pointerEvents: "none" }}
                  zIndexRange={[25, 0]}
                >
                  <span className="node-label" style={{ color: hovered ? hoverColor : color }}>
                    {isStart ? "START" : "END"}
                    {hovered ? " · 拖动移动" : ""}
                  </span>
                </Html>
              </group>
            );
          }
          const isArc = p.shape === "ARC";
          return (
            <mesh
              key={p.id}
              position={[p.x, p.y, p.z]}
              rotation={[-Math.PI / 2, 0, 0]}
              scale={hovered ? 1.35 : 1}
            >
              {isArc ? (
                <ringGeometry args={[0.18, 0.3, 26]} />
              ) : (
                <circleGeometry args={[0.24, 26]} />
              )}
              <meshBasicMaterial color={hovered ? "#b9e6ff" : "#7ad7ff"} side={THREE.DoubleSide} />
            </mesh>
          );
        }),
      )}
    </>
  );
}

/** 相机视图：把渲染相机驱动到导演相机的解算结果上。 */
/** 把渲染画布暴露给视频导出模块（供 canvas.captureStream 录制）。 */
function CaptureBridge() {
  const gl = useThree((state) => state.gl);
  const camera = useThree((state) => state.camera);
  useEffect(() => {
    // 画布已在 Canvas.onCreated 注册；此处仅同步可能更新的相机 / 画布引用。
    // 注意：不要在此清空 captureCanvas——本组件可能因子树下 Suspense 暂时卸载，
    // 一旦清空就会导致「渲染画布尚未就绪」的报错。
    viewRef.camera = camera;
    viewRef.canvas = gl.domElement as HTMLCanvasElement;
  }, [gl, camera]);
  return null;
}

function CameraRig() {
  const { camera, size } = useThree();

  useFrame(() => {
    const { state, currentTime, viewMode, activeCameraId } = useDirectorStore.getState();
    const perspective = camera as THREE.PerspectiveCamera;
    if (typeof perspective.fov !== "number") return;

    if (viewMode !== "camera" || !activeCameraId) {
      if (Math.abs(perspective.fov - DIRECTOR_FOV) > 0.01) {
        perspective.fov = DIRECTOR_FOV;
        perspective.aspect = size.width / size.height;
        perspective.updateProjectionMatrix();
      }
      return;
    }

    const resolved = solveCamera(state, activeCameraId, currentTime);
    if (!resolved) return;

    camera.position.set(resolved.position[0], resolved.position[1], resolved.position[2]);
    camera.lookAt(resolved.target[0], resolved.target[1], resolved.target[2]);
    // 荷兰角：lookAt 之后再绕视线轴滚转画面（正值顺时针）。
    if (resolved.roll) camera.rotateZ((resolved.roll * Math.PI) / 180);

    liveShot.lensMm = resolved.lensMm;

    // ---- 自动对焦（供景深后处理）----
    // ① 有意图主体（targetId）时沿用镜头 target：过肩时那是远处主体，前景肩膀因此自然虚化。
    // ② 无意图主体时（自由 PATH 的「固定方向 / 沿轨迹」、LOCATION 等），镜头 target 只是机位前方
    //    1m 的虚拟点，拿它对焦会让整画面虚掉 —— 改为自动对焦到画面内最靠近构图中心的演员；
    //    画面里一个演员都没有时退到较深的对焦距离，避免糊成一片。
    const camObj = state.cameras.find((c) => c.id === activeCameraId);
    const activeMove = activeCameraMove(state, activeCameraId, currentTime);
    const intendedTargetId = activeMove?.targetId ?? camObj?.targetId;
    const camX = resolved.position[0];
    const camY = resolved.position[1];
    const camZ = resolved.position[2];
    let focusPoint: [number, number, number] = [resolved.target[0], resolved.target[1], resolved.target[2]];
    let focusDistance = Math.hypot(
      resolved.target[0] - camX,
      resolved.target[1] - camY,
      resolved.target[2] - camZ,
    );
    if (!intendedTargetId && camObj?.autoFocus !== false) {
      const tanV = Math.tan((resolved.fovDeg * Math.PI) / 360);
      const tanH = tanV * aspectValue(state.aspectRatio);
      const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
      const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
      let best: { point: [number, number, number]; dist: number; center: number } | null = null;
      for (const obj of state.objects) {
        if (obj.type !== "actor") continue;
        const op = objectPosition(state, obj.id, currentTime);
        const rx = op.x - camX;
        const ry = 1.5 - camY; // 对焦到演员胸口 / 面部高度
        const rz = op.z - camZ;
        const depth = rx * fwd.x + ry * fwd.y + rz * fwd.z;
        if (depth <= 0.5) continue;
        const cx = rx * right.x + ry * right.y + rz * right.z;
        const cy = rx * up.x + ry * up.y + rz * up.z;
        // 容许略微出框（1.15 倍）：人物刚进画就对上焦，避免虚焦后再切。
        if (Math.abs(cy) > depth * tanV * 1.15 || Math.abs(cx) > depth * tanH * 1.15) continue;
        const center = Math.hypot(cx / (depth * tanH || 1e-6), cy / (depth * tanV || 1e-6));
        const dist = Math.hypot(rx, ry, rz);
        if (!best || center < best.center) best = { point: [op.x, 1.5, op.z], dist, center };
      }
      if (best) {
        focusPoint = best.point;
        focusDistance = best.dist;
      } else if (camObj?.focusMark) {
        focusPoint = camObj.focusMark;
        focusDistance = Math.hypot(focusPoint[0] - camX, focusPoint[1] - camY, focusPoint[2] - camZ);
      } else {
        // 画面内没有演员：退到较深对焦距离，保证整场景不糊。
        focusDistance = Math.max(8, focusDistance);
        focusPoint = [camX + fwd.x * focusDistance, camY + fwd.y * focusDistance, camZ + fwd.z * focusDistance];
      }
    }
    liveShot.focusPoint[0] = focusPoint[0];
    liveShot.focusPoint[1] = focusPoint[1];
    liveShot.focusPoint[2] = focusPoint[2];
    liveShot.focusDistance = focusDistance;

    const frame = computeFrame(aspectValue(state.aspectRatio), size.width, size.height);
    if (frame.height <= 0 || frame.width <= 0) return;
    const ratio = size.height / frame.height;
    const fov =
      (2 * Math.atan(Math.tan((resolved.fovDeg * Math.PI) / 360) * ratio) * 180) / Math.PI;

    if (
      Math.abs(perspective.fov - fov) > 0.01 ||
      perspective.aspect !== size.width / size.height
    ) {
      perspective.fov = fov;
      perspective.aspect = size.width / size.height;
      perspective.updateProjectionMatrix();
    }
  });

  return null;
}

/**
 * 镜头质感（镜头视角专用）：景深 + 子弹时间时才出现的辉光、色散与暗角。
 *
 * ## 为什么没有 MotionBlur
 *
 * `@react-three/postprocessing` v3 / `postprocessing` 6.39 **不提供**运动模糊 pass
 * （它们的 effect 列表里没有；`MotionBlurEffect` 也不存在）。要真运动模糊得上
 * `realism-effects` 或自己写 velocity-buffer pass —— 那是另一个量级的工作。
 *
 * ## 用什么替代，以及为什么它对子弹时间是对的
 *
 * 子弹时间的视觉签名其实是三件事：**世界边缘在拉开**、**曳光在发亮**、**注意力被压向中心**。
 * 这里的组合正好一对一：
 * - `ChromaticAberration`（offset 随慢层流速增大）→ 边缘拉开。真实运动模糊沿速度方向拉丝，
 *   屏幕空间拿不到逐物体速度，但**径向色散**能给出"世界在往外撑"的读感，且强度可以
 *   直接由慢层流速驱动 —— 这是**可量化的**：offset ∝ 1/rate，1x 时恒为 0。
 * - `Bloom`（intensity 随流速抬）→ 曳光弹体在慢世界里发亮。
 * - `Vignette`（darkness 随流速抬）→ 视觉注意力收到中心，是电影调色而非物理。
 *
 * 1x 时三者全部回到扩展前的数值，**逐像素一致**。
 */
/* ------------------------------------------------------------ Interaction */
/**
 * 镜头后期的三个 pass，全部由**慢层流速**驱动。
 *
 * ## 为什么没有 MotionBlur
 *
 * `postprocessing` 6.39 **不提供**任何形式的运动模糊（`MotionBlurEffect` 不存在，
 * 也没给出 velocity buffer 接口），而本项目的运动全部来自 `solver` 的解析求解
 * （位置是 `f(state, t)` 的闭式），GPU 端没有运动历史 —— 写真运动模糊需要另建
 * 一整套累积缓冲。所以这里用屏幕空间的近似组合：
 * - `ChromaticAberration`（offset ∝ 1/rate）→ 画面边缘在拉开，读作"刚才镜头动过"
 * - `Bloom`（intensity ∝ 1/rate）→ 慢世界里的高光发亮
 * - `Vignette`（darkness ∝ 1/rate）→ 注意力收到中心，是调色而非物理
 *
 * 用 `1/rate` 而不是 `1-rate`：越慢越糊是反比关系，线性映射会让 0.5x 和 0.08x
 * 看起来几乎一样。
 *
 * 1x 时三者全部回到扩展前的数值，**逐像素一致**。
 */
function CameraLook() {
  const dof = useRef<DepthOfFieldEffect>(null);
  const bloom = useRef<BloomEffect>(null);
  const ca = useRef<ChromaticAberrationEffect>(null);
  const vignette = useRef<VignetteEffect>(null);
  // 注意：这里**不**用 `useDirectorStore((s) => slowStrata(s.state).length > 0)` 之类的 selector。
  // 它每次都返回新信息（而且 `slowStrata` 内部要过滤 + 规范化），在 React 19 的
  // `useSyncExternalStore` 下会触发 "The result of getSnapshot should be cached"
  // 并进而无限重渲染。逐帧更新直接读 `getState()` 就够了。

  // 每帧直接改写 effect，而不是走 props —— 否则更新对焦点会触发 React 重渲染。
  useFrame(() => {
    const { state, currentTime } = useDirectorStore.getState();
    const d = dof.current;
    if (d) {
      if (!d.target) d.target = new THREE.Vector3();
      d.target.set(liveShot.focusPoint[0], liveShot.focusPoint[1], liveShot.focusPoint[2]);
      // focusRange 是世界单位（米）：对焦点前后完全清晰的区间，越小景深越浅。
      d.cocMaterial.focusRange = focusRangeForLens(liveShot.lensMm, liveShot.focusDistance);
      d.bokehScale = bokehScaleForLens(liveShot.lensMm);
    }
    // 当前时刻画面里**最慢**的那一层的流速（导演时间上的此刻）。多速率取 min ——
    // 观感由最慢的那层主导。
    let rate = 1;
    for (const raw of state.strata ?? []) {
      rate = Math.min(rate, stratumRateAt(raw, currentTime));
    }
    const k = Math.min(1, Math.max(0, 1 / Math.max(rate, 1e-3) - 1)) / 11.5;
    if (ca.current) {
      // offset 是 UV 单位；0.006 ≈ 1080p 下 6px，肉眼可辨又不至于糊成一片。
      const o = ca.current.offset;
      o.set(0.006 * k, 0.0035 * k);
    }
    if (bloom.current) bloom.current.intensity = 0.18 * k;
    if (vignette.current) vignette.current.darkness = 0.5 * k;
  });

  return (
    <EffectComposer>
      <DepthOfField
        ref={dof}
        target={liveShot.focusPoint}
        focusRange={focusRangeForLens(liveShot.lensMm, liveShot.focusDistance)}
        bokehScale={bokehScaleForLens(liveShot.lensMm)}
      />
      {/* 这三个 pass **恒定挂载**，不按「有没有慢层」条件增删。
          条件挂载会让 EffectComposer 的 children 变化 → 整个 composer 被重建 →
          重建期间触发 store 读取 → `Maximum update depth exceeded`（切场景时必崩，实测过）。
          恒挂 + 参数归零时在画面上等同于不存在。 */}
      <ChromaticAberration ref={ca} offset={[0, 0]} radialModulation modulationOffset={0.15} />
      <Bloom ref={bloom} intensity={0} luminanceThreshold={0.6} mipmapBlur />
      <Vignette ref={vignette} eskil={false} offset={0.28} darkness={0} />
    </EffectComposer>
  );
}


function Interaction() {
  const hasStreet = useDirectorStore(s => !!s.state.street || !!s.state.layout);
  const dragRef = useRef<DragState | null>(null);
  const [ghost, setGhost] = useState<Vec2 | null>(null);
  const drawingRef = useRef(false);
  const livePtsRef = useRef<Vec2[]>([]);
  const [livePts, setLivePts] = useState<Vec2[]>([]);
  const controls = useThree((state) => state.controls) as { enabled: boolean } | null;
  const camera = useThree((state) => state.camera);
  const size = useThree((state) => state.size);

  // 高度手柄的目标：director 视图 + 选中一个可动的 set 资产 + 这个资产确实有高低可调。
  // 选择器返回对象引用本身（objects 不变则引用稳定），不会引起多余重渲染。
  const heightTarget = useDirectorStore((state) => {
    if (state.viewMode !== "director") return null;
    if (state.selectedKind !== "object" || !state.selectedId) return null;
    const object = state.state.objects.find((o) => o.id === state.selectedId);
    if (!object || object.role !== "set" || object.hidden || object.locked) return null;
    // 什么时候出现手柄：世界开着 3D，**或**这个对象本身已经有标高。
    // 后半句是必需的 —— 在平面模式里用 Shift 垫高了东西之后，
    // 如果手柄仍然不出现，作者就再没有地方能微调那个高度了。
    const terrain = (state.state.worldMode ?? "planar") === "terrain";
    if (!terrain && !(object.baseY ?? 0)) return null;
    return object;
  });

  // 绘制路径时的预览（ghost 环 / 手绘线）也要贴地。
  // 这两种拖拽都只作用于「当前选中的对象」（`new` 从选中对象的路径上加点、`draw` 直接写它），
  // 所以用选中 id 就够了，不必把 objectId 塞进每一处拖拽状态。
  // （名字带 preview 前缀：`handleDown` 里另有一个同名的局部变量，别混淆。）
  const previewOwnerId = useDirectorStore((state) =>
    state.selectedKind === "object" ? state.selectedId : null,
  );
  const ghostY = useDirectorStore((state) =>
    ghost && previewOwnerId ? pathGroundAt(state.state, previewOwnerId, ghost.x, ghost.z) : 0,
  );
  const liveY = useDirectorStore((state) =>
    previewOwnerId && livePts.length > 0
      ? pathGroundAt(state.state, previewOwnerId, livePts[0].x, livePts[0].z)
      : 0,
  );

  // 拖拽对象 / 路径点时临时接管 OrbitControls，避免编辑路径同时把视角转走。
  const beginDrag = (drag: DragState) => {
    dragRef.current = drag;
    useDirectorStore.getState().setDragging(true);
    if (controls) controls.enabled = false;
  };

  const endDrag = () => {
    const store = useDirectorStore.getState();
    // 手势结束就熄灭「Shift 3D」提示。提前到 return 之前：没有拖拽时它本来就该是灭的，
    // 而 setTerrainGesture 在值没变时不写 store，所以这里的多余调用是零成本。
    store.setTerrainGesture(false);
    // 可达性提示属于"拖拽途中"，手势一结束就该消失；
    // 放下之后改由路径着色 / 徽标 / Inspector **持续**标红（docs/3d/03 §6）。
    store.setDragReach(null);
    if (!dragRef.current) return;
    dragRef.current = null;
    store.setDragging(false);
    if (controls) controls.enabled = store.viewMode === "director" && !store.viewLocked;
  };

  /**
   * 拖拽途中刷新可达性提示（docs/3d/03 §6）。
   *
   * **必须重新取一次 state**：参数里的 `store` 是这一帧开始时的快照，
   * 拿它判定的话提示永远慢一帧 —— 已经拖进坑里了，字还写着"可走"。
   *
   * 只报告、不干预：这里不写任何几何、也不阻止落位。
   */
  const refreshReachHint = (drag: DragState) => {
    const next = useDirectorStore.getState();
    // 拖路径点 / 端点：只看那一条段（代价恒定）。
    // 拖对象 / 高度手柄：那块 set 一动，所有 agent 的路都可能被改，只能全扫。
    // planar 下 `segmentSpans` 会在算路线之前就返回空，扫描是零成本的。
    next.setDragReach(
      drag.kind === "point"
        ? dragReachHint(next.state, drag.segmentId, drag.pointId)
        : drag.kind === "endpoint"
          ? dragReachHint(next.state, drag.segmentId, drag.which)
          : drag.kind === "object" || drag.kind === "height"
            ? dragReachHint(next.state, null, null)
            : null,
    );
  };

  /**
   * 抓住高度手柄：锁定起始标高与「该深度的世界米 / 像素」。
   *
   * 折算率用相机到把手的距离与该视口的焦距算 `depth / focalPx`，
   * 于是手柄在屏幕上的移动量与鼠标位移一致 —— 不论相机远近、缩放多少。
   * 在按下时锁死而不每帧重算：拖拽途中万一相机被动过，手感会变但不会跳。
   */
  const grabHeight = (event: ThreeEvent<PointerEvent>, object: DirectorObject) => {
    const perspective = camera as THREE.PerspectiveCamera;
    const fov = perspective.fov || DIRECTOR_FOV;
    const focalPx = size.height / (2 * Math.tan((fov * Math.PI) / 360));
    const depth = perspective.position.distanceTo(
      new THREE.Vector3(object.x, objectTop(object), object.z),
    );
    beginDrag({
      kind: "height",
      id: object.id,
      startBaseY: objectBottom(object),
      startClientY: event.nativeEvent.clientY,
      worldPerPixel: depth / Math.max(focalPx, 1),
    });
    capturePointer(event);
  };

  /**
   * 抓住弧顶把手：与 `grabHeight` 完全同构，只是改写的是 `arc.apex` 而不是 `baseY`。
   *
   * 顶点高度是**作者旋钮**（`schema.ts` 的 `VerticalArc` 注释），不是从物理反推的，
   * 所以直接把它挂到手柄上是顺理成章的 —— 拖多少就是多少，系统只负责事后校验。
   */
  const grabApex = (
    event: ThreeEvent<PointerEvent>,
    segment: MoveSegment,
    at: [number, number, number],
    startApex: number,
  ) => {
    const perspective = camera as THREE.PerspectiveCamera;
    const fov = perspective.fov || DIRECTOR_FOV;
    const focalPx = size.height / (2 * Math.tan((fov * Math.PI) / 360));
    const depth = perspective.position.distanceTo(
      new THREE.Vector3(at[0], at[1], at[2]),
    );
    beginDrag({
      kind: "apex",
      segmentId: segment.id,
      startApex,
      startClientY: event.nativeEvent.clientY,
      worldPerPixel: depth / Math.max(focalPx, 1),
    });
    capturePointer(event);
  };

  /**
   * 光标下的路径标记：转折点与起终点把手共用同一套屏幕命中（见 engine/pick 的 markerScore）。
   * 取更准的那个；两者重合时（手绘路径的首尾正好压在起终点上）优先起终点——
   * 转折点还能从环形菜单另找入口，端点没有别的地方可以抓。
   */
  const markerUnder = (
    event: ThreeEvent<PointerEvent>,
    state: DirectorState,
    objectId: string,
  ):
    | { kind: "point"; segmentId: string; id: string }
    | { kind: "endpoint"; segmentId: string; id: "start" | "end" }
    | null => {
    const fov = (camera as THREE.PerspectiveCamera).fov || DIRECTOR_FOV;
    const focalPx = size.height / (2 * Math.tan((fov * Math.PI) / 360));
    const endpoint = hitEndpointScreen(state, objectId, event.ray, ENDPOINT_PICK_PX, focalPx);
    const point = hitPathPointScreen(state, objectId, event.ray, POINT_PICK_PX, focalPx);
    if (endpoint && (!point || endpoint.score <= point.score)) {
      return { kind: "endpoint", segmentId: endpoint.segment.id, id: endpoint.which };
    }
    if (point) return { kind: "point", segmentId: point.segment.id, id: point.point.id };
    return null;
  };

  useEffect(() => {
    const finish = () => {
      const drag = dragRef.current;
      if (!drag) return;
      const store = useDirectorStore.getState();
      if (drag.kind === "object" && !drag.moved) {
        // 轻点对象：**有可操作的内容才弹环形菜单**（内容驱动，见 engine/objectActions）。
        // 判空放在这里而不是菜单组件里：否则会留下一个看不见、却仍会吃掉下一次点击的
        // radialTarget（`handleDown` 见到它就 closeRing 并 return）。
        const object = store.state.objects.find((o) => o.id === drag.id);
        if (object && hasObjectActions(store.state, object, store.currentTime)) {
          store.openRing(drag.id);
        }
      } else if (drag.kind === "endpoint" && !drag.moved) {
        // 轻点起终点把手：**打开它的主人对象**的环（把手自己无菜单，见
        // `markerOwnerRing`）。对象身上压着自己路线起点把手时（走完第一段楼梯就是这样），
        // 否则会"点人什么菜单都不出"、第二段再也安排不了。拖动时（moved）照旧只移把手。
        const ownerId = markerOwnerRing(store.state, drag.segmentId, store.currentTime);
        if (ownerId) store.openRing(ownerId);
      } else if (drag.kind === "point" && !drag.moved) {
        // 轻点路径点（按下未拖动）：唤起环形菜单做 Line/Curve 切换或删除。
        store.openPointRing(drag.pointId);
      } else if (drag.kind === "camerapoint" && !drag.moved) {
        // 轻点相机 PATH 中间点：唤起环形菜单（CURVE / DEL）；首尾端点不弹菜单。
        const pts = store.state.cameraMoves.find((m) => m.id === drag.moveId)?.pathPoints ?? [];
        const idx = pts.findIndex((p) => p.id === drag.pointId);
        if (idx > 0 && idx < pts.length - 1) store.openCameraPointRing(drag.pointId);
      } else if (drag.kind === "cameraNew") {
        if (drag.moved) {
          store.insertCameraPathPoint(
            drag.moveId,
            drag.current.x,
            drag.y,
            drag.current.z,
            drag.insertAt,
          );
        }
      } else if (drag.kind === "new") {
        const moved =
          Math.hypot(drag.current.x - drag.origin.x, drag.current.z - drag.origin.z) > 0.12;
        if (moved) store.addPathPoint(drag.segmentId, drag.current.x, drag.current.z);
      } else if (drag.kind === "draw") {
        const pts = livePtsRef.current;
        if (pts.length >= 2) {
          // 楼梯与资产共用同一套手绘手势，落笔时才分派：楼梯画的是**它自己**的路线。
          const target = store.state.objects.find((o) => o.id === drag.objectId);
          if (target?.topShape === "stair") store.drawStairPath(drag.objectId, pts);
          else store.drawAssetPath(drag.objectId, pts);
        }
        livePtsRef.current = [];
        setLivePts([]);
      }
      endDrag();
      setGhost(null);
    };
    window.addEventListener("pointerup", finish);
    return () => window.removeEventListener("pointerup", finish);
  });

  const handleDown = (event: ThreeEvent<PointerEvent>) => {
    if (event.button !== 0) return;

    const point = groundPoint(event);
    const store = useDirectorStore.getState();
    if (store.viewMode !== "director") return;
    if (store.radialTarget) {
      store.closeRing();
      return;
    }

    // 「台阶」：选目标 → 预览（虚线 + 加点）。这一次点击属于它，不属于选择 / 拖拽。
    // 必须排在最前 —— 否则点到的高台会先被当成"选中并开始拖它"。
    if (store.stairLinkFrom) {
      if (store.stairDraft) {
        // 预览阶段：点击 = 往折线上加一个转折点（把折线拉长就变缓 —— "太陡"的唯一修法）。
        if (point) store.addStairBend(point.x, point.z);
        return;
      }
      const hitTolerance = 0.7 / store.zoom;
      const hit = hitObjectRay(store.state, store.currentTime, event.ray, hitTolerance);
      if (!hit && !point) return;
      store.pickStairTarget(hit?.object.id ?? null, point?.x ?? 0, point?.z ?? 0);
      return;
    }

    // 「走上去 / 走下来」：这一次点击是**楼梯**。同样必须走在选择 / 拖拽之前。
    if (store.walkPick) {
      const walkTolerance = 0.7 / store.zoom;
      // 这一步是"**点一条楼梯**"，所以只在楼梯里找最近的命中 —— 不要拿全场景去比。
      // 巨大楼梯旁边通常就贴着给它的平台 / 建筑，按"最近命中"会先撞上那些东西，
      // 作者于是感觉"这条楼梯怎么都选不中"（几何没问题，是命中去比错了对象）。
      const stairs = store.state.objects.filter((o) => o.topShape === "stair");
      const hitStair = stairs.length
        ? hitObjectRay({ ...store.state, objects: stairs }, store.currentTime, event.ray, walkTolerance)
        : null;
      if (hitStair) {
        store.assignStairWalk(hitStair.object.id);
        return;
      }
      // **平面兜底**：射线 vs"每一段的平面"这条路在巨型 / 弯曲楼梯上很容易整条落空
      // （段多、又短又斜，射线从缝里穿过去）。作者的意图只是"点到这条楼梯上"，
      // 所以退一步：拿点击的**平面落点**去找离它最近的楼梯（按路径点在平面上的距离），
      // 容差给一个宽松值 —— 这是纯辅助，不会抢走"点在别的对象上"的情形。
      const point = screenToGround(event.clientX, event.clientY, store.state, true);
      if (point) {
        let nearest: (typeof stairs)[number] | null = null;
        let bestDist = 3; // 米：放宽到 3m，够覆盖梯宽 + 一点手抖
        for (const stair of stairs) {
          for (const p of stair.stair?.path ?? []) {
            const d = Math.hypot(p.x - point.x, p.z - point.z);
            if (d < bestDist) {
              bestDist = d;
              nearest = stair;
            }
          }
        }
        if (nearest) store.assignStairWalk(nearest.id);
      }
      return;
    }

    const selectedObjectId = store.selectedKind === "object" ? store.selectedId : null;

    // 路径标记先于其他一切判定：它们是浮在地面之上的几何体，只有直接拿射线才判得准
    //（拿射线与地面的交点去比距离，会随俯角整体错位：低机位下端点怎么点都不中），
    // 而且不再依赖地面交点是否存在。与 handleMove 的悬停反馈共用同一套判定，
    // 于是「亮起来」的把手一定点得中。
    if (selectedObjectId && !store.pathDrawMode) {
      const marker = markerUnder(event, store.state, selectedObjectId);
      if (marker) {
        store.selectItem(marker.segmentId);
        if (marker.kind === "point") {
          store.selectPoint(marker.id);
          beginDrag({
            kind: "point",
            segmentId: marker.segmentId,
            pointId: marker.id,
            moved: false,
            origin: point ?? { x: 0, z: 0 },
          });
        } else {
          store.selectPoint(null);
          beginDrag({
            kind: "endpoint",
            segmentId: marker.segmentId,
            which: marker.id,
            moved: false,
          });
        }
        capturePointer(event);
        return;
      }
    }

    if (!point) return;

    // 抽象楼梯：选中楼梯时，**路径点把手优先于"点到楼梯本体"** ——
    // 把手就贴在楼梯面上，不先拦下来就会永远点在楼梯的盒子上。
    // 但**绘路径时不拦**：那时画布上的输入都属于"画"（与上面人物路径标记同一条规则），
    // 否则作者在楼梯上落笔，却把某个路径点拽走了。
    if (store.selectedKind === "object" && !store.pathDrawMode) {
      const fovPx = (camera as THREE.PerspectiveCamera).fov || DIRECTOR_FOV;
      const focalPx = size.height / (2 * Math.tan((fovPx * Math.PI) / 360));
      const stairPt = hitStairPathPointScreen(
        store.state,
        store.selectedId,
        event.ray,
        CAM_POINT_PICK_PX,
        focalPx,
      );
      if (stairPt) {
        beginDrag({
          kind: "stairpoint",
          objectId: stairPt.objectId,
          pointId: stairPt.pointId,
          moved: false,
          // 起点取**把手自己那一层**的水平面交点，不是 y=0 的地面投影 ——
          // 否则"按住不动"都会被判成已经位移了一大截（见 `handleMove` 同处的注释）。
          origin: planePointAtHeight(event, stairPt.center[1]) ?? point,
        });
        capturePointer(event);
        return;
      }
    }

    // 相机 PATH：选中相机时，路径点 / 端点（屏幕命中）可拖拽；按住路径线拖动可加点。
    const selCamId = store.selectedKind === "camera" ? store.selectedId : store.activeCameraId;
    if (selCamId && !store.pathDrawMode) {
      const fovPx = (camera as THREE.PerspectiveCamera).fov || DIRECTOR_FOV;
      const focalPx = size.height / (2 * Math.tan((fovPx * Math.PI) / 360));
      const ptHit = hitCameraPathPointScreen(
        store.state,
        selCamId,
        event.ray,
        CAM_POINT_PICK_PX,
        focalPx,
      );
      if (ptHit) {
        store.selectCamera(selCamId);
        store.selectItem(ptHit.moveId);
        beginDrag({
          kind: "camerapoint",
          moveId: ptHit.moveId,
          pointId: ptHit.point.id,
          moved: false,
          origin: planePointAtHeight(event, ptHit.point.y) ?? point ?? { x: 0, z: 0 },
        });
        capturePointer(event);
        return;
      }
      const camMove = store.state.cameraMoves.find(
        (m) => m.camera === selCamId && m.type === "PATH" && (m.pathPoints?.length ?? 0) >= 2,
      );
      if (camMove) {
        const near = nearestOnCamPath(camMove.pathPoints ?? [], event.ray);
        // 命中容差按屏幕像素折算成世界长度（与路径点同一手感，远近一致）。
        const lineTol = near
          ? (CAM_LINE_PICK_PX * event.ray.origin.distanceTo(new THREE.Vector3(near.x, near.y, near.z))) /
            focalPx
          : 0;
        if (near && near.distance < lineTol) {
          store.selectCamera(selCamId);
          store.selectItem(camMove.id);
          beginDrag({
            kind: "cameraNew",
            moveId: camMove.id,
            insertAt: near.insertAt,
            y: near.y,
            moved: false,
            origin: planePointAtHeight(event, near.y) ?? point ?? { x: 0, z: 0 },
            current: { x: near.x, z: near.z },
          });
          capturePointer(event);
          return;
        }
      }
    }

    // 手绘路径模式：在画布上拖拽，把轨迹写入当前选中的资产（无选中资产时不拦截，便于先点选）。
    // set 资产是静态环境 / 障碍，不参与运动，禁用对其手绘路径 —— **抽象楼梯例外**：
    // 它的"路径"就是这条楼梯自己的水平路线，正是该手绘的东西（见 docs/3d/00 §9.15）。
    if (store.pathDrawMode) {
      const targetId = store.selectedKind === "object" ? store.selectedId : null;
      const target =
        targetId && store.selectedKind === "object"
          ? store.state.objects.find((o) => o.id === targetId)
          : undefined;
      if (targetId && (target?.role !== "set" || target?.topShape === "stair")) {
        drawingRef.current = true;
        livePtsRef.current = [point];
        setLivePts([point]);
        beginDrag({ kind: "draw", objectId: targetId });
        capturePointer(event);
        return;
      }
    }

    const tolerance = 1 / store.zoom;

    const cameraHit = hitCameraRay(store.state, store.currentTime, event.ray, 0.9 * tolerance);
    const objectHit = hitObjectRay(store.state, store.currentTime, event.ray, 0.7 * tolerance);

    if (cameraHit && (!objectHit || cameraHit.distance <= objectHit.distance)) {
      store.selectCamera(cameraHit.camera.id);
      return;
    }

    if (objectHit) {
      // 团队作为一个 unit：点任一队员都选中整队（整队配置由锚点 members[0] 承载），
      // 不提供个体选择——否则选中单个队员后，路线 / 编队仍属于整队，语义会打架。
      const hitTeam = (store.state.groups ?? []).find(
        (g) => g.dynamics && g.members.length >= 2 && g.members.includes(objectHit.object.id),
      );
      store.selectObject(hitTeam ? hitTeam.members[0] : objectHit.object.id);
      // 锁定对象 / 锁定整队：可点选（便于解锁），但不接管拖拽、也不挡相机轨道。
      if (objectHit.object.locked || hitTeam?.locked) return;
      store.selectItem(null);
      store.selectPoint(null);
      // 团队成员拖任一人都移动整队，所以位移快照取「真正会被移动的对象」= 锚点。
      const movingId = hitTeam ? hitTeam.members[0] : objectHit.object.id;
      const moving = store.state.objects.find((o) => o.id === movingId);
      const start = { x: moving?.x ?? objectHit.object.x, z: moving?.z ?? objectHit.object.z };
      // 按下点若不可信（近水平射线），退回对象自身位置，免得第一帧就产生巨大位移。
      const shift = event.shiftKey;
      // 本次手势会动的全部对象：团队整队平移，所以整个 members 都要排掉。
      const movers = new Set<string>(hitTeam ? hitTeam.members : [objectHit.object.id]);
      const t0 = dragTarget(event, shift, movers);
      const anchor: Vec2 = t0 && t0.usable ? { x: t0.x, z: t0.z } : start;
      beginDrag({
        kind: "object",
        id: objectHit.object.id,
        moved: false,
        origin: anchor,
        start,
        prev: anchor,
        layer: t0 ? t0.layer : GROUND_LAYER,
        movers,
      });
      store.setTerrainGesture(shift);
      capturePointer(event);
      return;
    }

    if (!selectedObjectId) return;

    const pathHit = hitPath(store.state, selectedObjectId, point, 0.6 * tolerance);
    if (pathHit) {
      beginDrag({
        kind: "new",
        segmentId: pathHit.segment.id,
        origin: { x: pathHit.x, z: pathHit.z },
        current: { x: pathHit.x, z: pathHit.z },
      });
      setGhost({ x: pathHit.x, z: pathHit.z });
      capturePointer(event);
    }
  };

  const handleMove = (event: ThreeEvent<PointerEvent>) => {
    const drag = dragRef.current;
    const store = useDirectorStore.getState();

    if (!drag) {
      // 空闲时维持悬停反馈：把手能不能被选中，得先让用户看得见（高亮 + 放大 + 光标变抓握）。
      // 手绘路径模式下不提示——那时画布上一切都归「画路径」，标记点了也不作数。
      const objectId = store.selectedKind === "object" ? store.selectedId : null;
      let next: MarkerHover | null =
        objectId && !store.pathDrawMode ? markerUnder(event, store.state, objectId) : null;
      // 相机 PATH 路径点同款悬停：命中即设为悬停标记（驱动放大 + 抓握光标）。
      if (!next && store.selectedKind === "camera" && !store.pathDrawMode) {
        const fovPx = (camera as THREE.PerspectiveCamera).fov || DIRECTOR_FOV;
        const focalPx = size.height / (2 * Math.tan((fovPx * Math.PI) / 360));
        const pt = hitCameraPathPointScreen(
          store.state,
          store.selectedId,
          event.ray,
          CAM_POINT_PICK_PX,
          focalPx,
        );
        if (pt) next = { kind: "cameraPoint", id: pt.point.id };
      }
      if (!sameMarker(next, store.hoverMarker)) store.setHoverMarker(next);
      return;
    }

    // 高度手柄只吃屏幕纵向位移，不需要地面交点 —— 必须先于下面的「落点可信性」检查，
    // 否则相机俯角偏小时射线接近水平，拖到画布上半部分手柄就不动了。
    if (drag.kind === "height") {
      const dyPx = drag.startClientY - event.nativeEvent.clientY;
      const next = snapElevation(
        store.state,
        drag.startBaseY + dyPx * drag.worldPerPixel,
        HEIGHT_SNAP,
        drag.id,
      );
      store.updateAsset(drag.id, { baseY: Math.round(next * 1000) / 1000 });
      // 抬高 / 压低一块 set 会改写所有压在它上面的路 —— 这正是"拖出个爬不上去的台阶"的瞬间。
      refreshReachHint(drag);
      return;
    }

    if (drag.kind === "apex") {
      const dyPx = drag.startClientY - event.nativeEvent.clientY;
      // 顶点不许为负（负的顶点 = 往地里跳），保留两位小数与 baseY 的写法一致。
      const next = Math.max(0, Math.round((drag.startApex + dyPx * drag.worldPerPixel) * 100) / 100);
      const seg = store.state.segments.find((item) => item.id === drag.segmentId);
      if (seg?.arc) store.setSegmentArc(drag.segmentId, { ...seg.arc, apex: next });
      return;
    }

    const point = groundPoint(event);
    if (!point) return;
    // 近水平射线给出的极远交点不能用来拖动（会把物体甩到画布外沿），丢弃这一帧。
    if (!groundHitUsable(event, point)) return;

    if (drag.kind === "object") {
      // 团队成员：拖任何一个都是整队平移（位置由锚点承载），保持"队作为一个单位"。
      const team = (store.state.groups ?? []).find(
        (g) => g.dynamics && g.members.length >= 2 && g.members.includes(drag.id),
      );
      // 锁定对象 / 锁定整队，即使在拖拽中也绝不移动位置。
      const obj = store.state.objects.find((o) => o.id === drag.id);
      if (obj?.locked || team?.locked) return;
      // 对象拖拽走面拾取（要拿"指着哪一层"），近水平射线的极远交点丢弃这一帧。
      // Shift 在这里**实时**采样（而不是按下时锁死）：拖到一半才想起要叠上去是很自然的，
      // 用户不希望在拖动途中还得松手重按。跨层重锚会把层切换的跳变吸收掉。
      const shift = event.shiftKey;
      store.setTerrainGesture(shift);
      // 把「本次手势会动的对象」整份排掉再拾取 —— 否则指针身下那一块会命中自己的顶面，
      // 于是 baseY 每帧被自己再加一个身高（这就是用户看到的疯狂抖动）。见 engine/raycast。
      const target = dragTarget(event, shift, drag.movers);
      if (!target || !target.usable) return;
      // 跨层重锚：射线命中的面在棱边处水平坐标会跳 h/tan(俯角)，
      // 把跳变量吸收进 origin 后，物体在跨过棱边的那一帧不会瞬移，只是"换了一层继续跟手"。
      if (target.layer !== drag.layer) {
        drag.origin = {
          x: drag.origin.x + (target.x - drag.prev.x),
          z: drag.origin.z + (target.z - drag.prev.z),
        };
        drag.layer = target.layer;
      }
      if (Math.hypot(target.x - drag.origin.x, target.z - drag.origin.z) > 0.15) drag.moved = true;
      // 位移 = 按下时的快照 + 本次拖拽的累计位移（drag.start 见 beginDrag）。
      // 这里千万别读「当前 anchor 位置」再叠加位移：pointermove 每帧都会执行，
      // 那样会把之前每一帧的位移重复累加一遍，物体呈指数级加速飞出画布。
      const nx = drag.start.x + (target.x - drag.origin.x);
      const nz = drag.start.z + (target.z - drag.origin.z);
      drag.prev = { x: target.x, z: target.z };
      store.moveObject(
        team && team.members[0] !== drag.id ? team.members[0] : drag.id,
        nx,
        nz,
        target.layerY,
        shift,
      );
    } else if (drag.kind === "point") {
      // 超过阈值才算「拖动」，抬手时不区分例外就不会误弹环形菜单。
      if (Math.hypot(point.x - drag.origin.x, point.z - drag.origin.z) > 0.15) drag.moved = true;
      store.movePathPoint(drag.segmentId, drag.pointId, point.x, point.z);
    } else if (drag.kind === "endpoint") {
      // 与路径点同一条约定：超过阈值才算「拖动」—— 抬手时才分得清"轻点要菜单"还是"真的搬点"。
      const ep = store.state.segments.find((s) => s.id === drag.segmentId);
      const ex = drag.which === "start" ? ep?.startX : ep?.endX;
      const ez = drag.which === "start" ? ep?.startZ : ep?.endZ;
      if (ex !== undefined && ez !== undefined && Math.hypot(point.x - ex, point.z - ez) > 0.15) {
        drag.moved = true;
      }
      store.moveEndpoint(drag.segmentId, drag.which, point.x, point.z);
    } else if (drag.kind === "stairpoint") {
      // 拖楼梯路径点：只改这一个点的 x/z，坡度 / 转角平台 / 踏步全部自动重算。
      const stairObj = store.state.objects.find((o) => o.id === drag.objectId);
      const stairPath = stairObj?.stair?.path;
      const cur = stairPath?.find((p) => p.id === drag.pointId);
      if (stairObj && stairPath && cur) {
        // 落点投到**把手自己那一层**的水平面（与相机路径点同源，见 `planePointAtHeight`）：
        // 把手浮在楼梯面上几米高，拿它在 y=0 平面上的投影当落点会**瞬移** `h / tan(俯角)`
        // —— 3m 高、30° 俯角就是 5.2m。作者看到的就是"一碰这个抓手，点就飞到别处、
        // 整条楼梯跟着到处跑"。
        const onPlane = planePointAtHeight(
          event,
          stairHandleY(stairObj, cur.x, cur.z) + STAIR_HANDLE_LIFT,
        );
        const nx = onPlane ? onPlane.x : point.x;
        const nz = onPlane ? onPlane.z : point.z;
        if (Math.hypot(nx - drag.origin.x, nz - drag.origin.z) > 0.15) drag.moved = true;
        store.updateAsset(drag.objectId, {
          // 带上 `stair` 里其余字段（尤其 `solid`）：`updateAsset` 是**浅合并**，
          // 只给 `{ path }` 会把填充开关静默抹掉。
          stair: {
            ...stairObj.stair,
            path: stairPath.map((p) => (p.id === drag.pointId ? { ...p, x: nx, z: nz } : p)),
          },
        });
      }
    } else if (drag.kind === "camerapoint") {
      // 只改 XZ，Y 保持把手原有高度；光标投到「把手所在高度的水平面」，把手才贴住光标。
      const mv = store.state.cameraMoves.find((m) => m.id === drag.moveId);
      const py = mv?.pathPoints?.find((p) => p.id === drag.pointId)?.y ?? 1.6;
      const onPlane = planePointAtHeight(event, py);
      const nx = onPlane ? onPlane.x : point.x;
      const nz = onPlane ? onPlane.z : point.z;
      if (Math.hypot(nx - drag.origin.x, nz - drag.origin.z) > 0.15) drag.moved = true;
      store.moveCameraPathPoint(drag.moveId, drag.pointId, nx, py, nz);
    } else if (drag.kind === "cameraNew") {
      // 在落点高度平面上跟随光标；拖动超过阈值才算「加点」，避免误触。
      const onPlane = planePointAtHeight(event, drag.y);
      const nx = onPlane ? onPlane.x : point.x;
      const nz = onPlane ? onPlane.z : point.z;
      if (Math.hypot(nx - drag.origin.x, nz - drag.origin.z) > 0.15) drag.moved = true;
      drag.current = { x: nx, z: nz };
    } else if (drag.kind === "draw") {
      const last = livePtsRef.current[livePtsRef.current.length - 1];
      if (!last || Math.hypot(point.x - last.x, point.z - last.z) > 0.15) {
        const next = [...livePtsRef.current, point];
        livePtsRef.current = next;
        setLivePts(next);
      }
    } else {
      drag.current = point;
      setGhost(point);
    }
    // 可达性即时反馈：几何已经写进 store 了，这里按**新**状态重判一次。
    // 只报告，绝不阻止上面的落位（docs/3d/03 §6）。
    refreshReachHint(drag);
  };

  return (
    <>
      <mesh
        rotation={[-Math.PI / 2, 0, 0]}
        onPointerDown={handleDown}
        onPointerMove={handleMove}
        onPointerOut={() => {
          // 空闲时移出地面要清掉悬停反馈；拖拽中保留，免得把手在拖动途中忽明忽暗。
          if (!dragRef.current) useDirectorStore.getState().setHoverMarker(null);
        }}
      >
        {/* 地面：既是背板，也是**指针拾取的目标**（点选 / 拖拽都打在这块面上），所以它必须实心。
            它比网格大一个量级 —— 网格是淡出的（没有边），地面若也停在近处，就会在远处
            露出一条笔直的边界线（只是把"网格的边"换成"地面的边"，问题没解决）。 */}
        <planeGeometry args={[GROUND_HALF * 2, GROUND_HALF * 2]} />
        <meshStandardMaterial color="#101725" roughness={0.95} />
      </mesh>
      {!hasStreet && <GroundGrid />}

      {heightTarget ? <HeightHandle object={heightTarget} onGrab={grabHeight} /> : null}
      <ArcPreviewLayer onGrabApex={grabApex} />

      {ghost ? (
        <group>
          <mesh rotation={[-Math.PI / 2, 0, 0]} position={[ghost.x, ghostY + 0.02, ghost.z]}>
            <ringGeometry args={[0.3, 0.44, 32]} />
            <meshBasicMaterial color="#55d88a" side={THREE.DoubleSide} />
          </mesh>
          <Html
            position={[ghost.x, ghostY + 0.44, ghost.z]}
            center
            style={{ pointerEvents: "none" }}
            zIndexRange={[35, 0]}
          >
            <span className="node-label ghost-label">NEW POINT</span>
          </Html>
        </group>
      ) : null}

      {livePts.length > 1 ? (
        <Line
          points={livePts.map((p) => [p.x, liveY + 0.01, p.z] as [number, number, number])}
          color="#55d88a"
          lineWidth={2.5}
        />
      ) : null}
    </>
  );
}

/* ------------------------------------------------------------- Camera rig */

function CameraZoom() {
  const zoom = useDirectorStore((s) => s.zoom);
  const setZoom = useDirectorStore((s) => s.setZoom);
  const viewMode = useDirectorStore((s) => s.viewMode);
  const { camera, controls } = useThree();
  const applied = useRef(zoom);
  // 以 OrbitControls 的实时 target 为锚点（WASD 平移视角后不希望被拉回原点）。
  // 用 `useCallback` 固定它：否则每次渲染都是新函数 ⇒ 下面的 effect 每次都跑（缩放时
  // 每帧都在动相机），平白多出一堆无谓的相机写入。
  const anchor = useCallback(
    (): THREE.Vector3 =>
      (controls as unknown as { target?: THREE.Vector3 } | null)?.target ?? TARGET,
    [controls],
  );

  useEffect(() => {
    if (viewMode !== "director") return;
    const t = anchor();
    const direction = camera.position.clone().sub(t);
    if (direction.lengthSq() < 1e-6) direction.set(0, 20.5, 16);
    direction.setLength(BASE_DISTANCE / zoom);
    camera.position.copy(t).add(direction);
    camera.lookAt(t);
    applied.current = zoom;
  }, [camera, zoom, viewMode, anchor]);

  useFrame(() => {
    if (viewMode !== "director") return;
    const t = anchor();
    const distance = camera.position.distanceTo(t);
    const next = Math.min(
      2,
      Math.max(0.5, Math.round((BASE_DISTANCE / Math.max(distance, 0.001)) * 10) / 10),
    );
    if (Math.abs(next - applied.current) > 0.001) {
      applied.current = next;
      setZoom(next);
    }
  });

  return null;
}

/* ----------------------------------------------------------- WASD 视角平移 */
function ViewPanControls() {
  const { camera, controls } = useThree();
  const keys = useRef<Record<string, boolean>>({});

  useEffect(() => {
    const isTyping = () => {
      const el = document.activeElement;
      return (
        !!el &&
        (el.tagName === "INPUT" ||
          el.tagName === "TEXTAREA" ||
          (el as HTMLElement).isContentEditable)
      );
    };
    const down = (e: KeyboardEvent) => {
      if (isTyping()) return;
      // 「选目标」类模式的唯一"不生成"出口（点空白不算：那更像是点歪了，不是放弃）。
      // **两种模式都要认**：连台阶（stairLinkFrom）与走上去 / 走下来（walkPick）——
      // 提示文案里都写着"Esc 取消"，那就必须真的能取消，否则作者被卡在模式里出不来。
      if (e.key === "Escape") {
        const s = useDirectorStore.getState();
        if (s.stairLinkFrom) {
          s.cancelStairLink();
          return;
        }
        if (s.walkPick) {
          useDirectorStore.setState({ walkPick: null, pickHint: null });
          return;
        }
      }
      const k = e.key.toLowerCase();
      if (["w", "a", "s", "d", "arrowup", "arrowdown", "arrowleft", "arrowright"].includes(k)) {
        keys.current[k] = true;
        if (k.startsWith("arrow")) e.preventDefault();
      }
    };
    const up = (e: KeyboardEvent) => {
      keys.current[e.key.toLowerCase()] = false;
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, []);

  useFrame((_, delta) => {
    const { viewMode } = useDirectorStore.getState();
    if (viewMode !== "director") return;
    const k = keys.current;
    let fwd = 0;
    let side = 0;
    if (k["w"] || k["arrowup"]) fwd += 1;
    if (k["s"] || k["arrowdown"]) fwd -= 1;
    if (k["d"] || k["arrowright"]) side += 1;
    if (k["a"] || k["arrowleft"]) side -= 1;
    if (fwd === 0 && side === 0) return;

    // 地面前向（相机视线投影到 x/z 平面）+ 右向，使 WASD 始终相对当前视角。
    const dir = new THREE.Vector3();
    camera.getWorldDirection(dir);
    dir.y = 0;
    if (dir.lengthSq() < 1e-6) dir.set(0, 0, -1);
    dir.normalize();
    const right = new THREE.Vector3().crossVectors(dir, new THREE.Vector3(0, 1, 0)).normalize();

    // 速度随相机高度缩放，远近手感一致（zoom 越小、越高 → 平移越快）。
    const speed = (camera.position.y / 20.5) * 16 * delta;
    const move = new THREE.Vector3()
      .addScaledVector(dir, fwd * speed)
      .addScaledVector(right, side * speed);

    camera.position.add(move);
    const ctrl = controls as unknown as { target?: THREE.Vector3; update?: () => void } | null;
    if (ctrl?.target) {
      ctrl.target.add(move);
      ctrl.update?.();
    }
  });

  return null;
}

/* ----------------------------------------------------------- Radial layer */

function RingAnchor({ objectId }: { objectId: string }) {
  const groupRef = useRef<THREE.Group>(null);

  useFrame(() => {
    const { state, currentTime } = useDirectorStore.getState();
    // 楼梯的几何由**世界坐标的路径**定义（`object.x/z` 只是父 group 的锚点，路径点一拖就分家）
    // ⇒ 菜单要挂在**几何中心**上，否则"楼梯在那边、圈在这边"（见 `stairCenterWorld`）。
    const object = state.objects.find((o) => o.id === objectId);
    const center = object ? stairCenterWorld(object) : null;
    const position = center ?? objectPosition(state, objectId, currentTime);
    groupRef.current?.position.set(position.x, 0, position.z);
  });

  return (
    <group ref={groupRef}>
      <Html center style={{ pointerEvents: "auto" }} zIndexRange={[90, 0]}>
        <RadialRing objectId={objectId} />
      </Html>
    </group>
  );
}

function PointRingAnchor({ pointId }: { pointId: string }) {
  const groupRef = useRef<THREE.Group>(null);

  useFrame(() => {
    const { state } = useDirectorStore.getState();
    // 坐标写在所属 segment 的 points 上，每帧同步：播放或拖动后窗口不会掉在原地。
    for (const segment of state.segments) {
      const hit = (segment.points ?? []).find((p) => p.id === pointId);
      if (hit) {
        groupRef.current?.position.set(hit.x, 0, hit.z);
        return;
      }
    }
  });

  return (
    <group ref={groupRef}>
      <Html center style={{ pointerEvents: "auto" }} zIndexRange={[90, 0]}>
        <PointRadialRing pointId={pointId} />
      </Html>
    </group>
  );
}

function CameraPointRingAnchor({ pointId }: { pointId: string }) {
  const groupRef = useRef<THREE.Group>(null);

  useFrame(() => {
    const { state } = useDirectorStore.getState();
    // 相机路径点带高度（y）：窗口挂在点的 3D 位置上，而非地面。
    for (const move of state.cameraMoves) {
      const hit = (move.pathPoints ?? []).find((p) => p.id === pointId);
      if (hit) {
        groupRef.current?.position.set(hit.x, hit.y, hit.z);
        return;
      }
    }
  });

  return (
    <group ref={groupRef}>
      <Html center style={{ pointerEvents: "auto" }} zIndexRange={[90, 0]}>
        <CameraPointRadialRing pointId={pointId} />
      </Html>
    </group>
  );
}

/**
 * 「走上去 / 走下来」选目标时的**抓手**：每条楼梯上方浮一个可点的感叹号。
 *
 * 为什么必须有它：让作者去"点中楼梯本身"是靠不住的 —— 楼梯顶面是折线 + 圆角拼出来的，
 * 射线很容易**整条**从段与段的缝里穿过去（巨型 / 弯曲楼梯尤其），于是就成了"怎么点都选不中"。
 * 抓手把命中变成一个**明确、固定、DOM 级**的目标：看得见就点得中，不再依赖射线与几何求交。
 *
 * 位置取楼梯的**几何中心**（`stairCenterWorld`，不是 `object.x/z` —— 路径是世界坐标，
 * 拖点之后两者会分家），高度取"底面 + 总高 + 一点余量"，于是抓手浮在整座楼梯上方。
 */
function StairPickTargets() {
  const walkPick = useDirectorStore((s) => s.walkPick);
  const objects = useDirectorStore((s) => s.state.objects);
  const assignStairWalk = useDirectorStore((s) => s.assignStairWalk);
  if (!walkPick) return null;
  const stairs = objects.filter((o) => o.topShape === "stair");
  if (stairs.length === 0) return null;
  return (
    <group>
      {stairs.map((stair) => {
        const center = stairCenterWorld(stair) ?? { x: stair.x, z: stair.z };
        const y = (stair.baseY ?? 0) + stair.footprint.h + 0.7;
        return (
          <Html
            key={stair.id}
            position={[center.x, y, center.z]}
            center
            style={{ pointerEvents: "auto" }}
            zIndexRange={[80, 0]}
          >
            <button
              type="button"
              className="pick-target"
              title={`点这里 = 让${walkPick.direction === "up" ? "他走上去" : "他走下来"}这条楼梯`}
              onClick={(e) => {
                e.stopPropagation();
                assignStairWalk(stair.id);
              }}
            >
              !
            </button>
          </Html>
        );
      })}
    </group>
  );
}

function RadialLayer() {
  const radialTarget = useDirectorStore((s) => s.radialTarget);
  const viewMode = useDirectorStore((s) => s.viewMode);
  if (!radialTarget || viewMode !== "director") return null;
  if (radialTarget.kind === "object") return <RingAnchor objectId={radialTarget.id} />;
  if (radialTarget.kind === "point") return <PointRingAnchor pointId={radialTarget.id} />;
  return <CameraPointRingAnchor pointId={radialTarget.id} />;
}

/* ------------------------------------------------------------- World view */

function WorldScene() {
  const street = useDirectorStore(s => s.state.street);
  const layout = useDirectorStore(s => s.state.layout);
  const viewMode = useDirectorStore((s) => s.viewMode);
  const viewLocked = useDirectorStore((s) => s.viewLocked);
  const dragging = useDirectorStore((s) => s.dragging);

  return (
    <>
      <PerspectiveCamera
        makeDefault
        position={[0, 20.5, 16]}
        fov={DIRECTOR_FOV}
        near={0.1}
        far={400}
      />
      <CameraZoom />
      <ViewPanControls />
      <CameraRig />
      {street && <>
        <color attach="background" args={[street.ruined ? "#b9aea1" : "#b5c7cf"]} />
        <fog attach="fog" args={[street.ruined ? "#b9aea1" : "#b5c7cf",street.length*.65,street.length*2.4]} />
      </>}
      {layout && <color attach="background" args={[layout.sky]} />}
      {(street || layout) && <StreetGround />}
      <ambientLight intensity={0.8} />
      <directionalLight position={[14, 24, 10]} intensity={1.1} />
      <Interaction />
      <SegmentPaths />
      <PathHandles />
      <StairPathHandles />
      <DragReachTip />
      <PickHint />
      <StairPickTargets />
      <StairDraftLayer />
      <HandoffMarkers />
      <FollowLinks />
      <Actors />
      <GroupGraph />
      <OcclusionHighlights />
      <CameraPaths />
      <CameraPathHandles />
      <CameraProxies />
      <ActionAxisLine />
      <RadialLayer />
      {viewMode === "camera" ? <CameraLook /> : null}
      <OrbitControls
        makeDefault
        enablePan={false}
        enableDamping={false}
        enabled={viewMode === "director" && !viewLocked && !dragging}
      />
    </>
  );
}

/**
 * 团队标记（导演视图）：
 * - **脚下红色标记**：常驻在队首（锚点）脚下的红色圆环 + 实心点，回答"这是哪个队 / 队在哪"。
 *   取代原先立在队首的「队旗」：贴地标记不遮挡角色与机位视线，也不随编队变形。
 * - **包围大圈**：仅在整队被选中时出现，框住整队 footprint。半径来自「静止编队」槽位，
 *   不随播放 / 拖拽时的弹簧甩动而暴涨——选中圈代表队伍范围，而非瞬时形变。
 * 成员之间的连线已移除：编队形状本身一眼可见，连线只是噪音。
 */
function GroupGraph() {
  const state = useDirectorStore((s) => s.state);
  const currentTime = useDirectorStore((s) => s.currentTime);
  const selectedKind = useDirectorStore((s) => s.selectedKind);
  const selectedId = useDirectorStore((s) => s.selectedId);
  const showHelpers = useDirectorStore((s) => s.viewMode === "director");
  if (!showHelpers) return null;
  const groups = state.groups ?? [];
  return (
    <>
      {groups.map((g) => {
        if (g.members.length < 2 || !g.dynamics) return null;
        // 整队成员都被隐藏时不画队伍标记。
        if (!g.members.some((id) => !state.objects.find((o) => o.id === id)?.hidden)) return null;
        const anchor = objectPosition(state, g.members[0], currentTime);
        // 包围圆：以「静止编队」的质心为心、最远槽位 + 余量为半径。
        // 用编队槽位（不含弹簧偏移）计算，所以圈只随编队/间距/人数变化而变，
        // 不会因播放 / 拖拽时的弹簧甩动被撑大——选中圈代表队伍 footprint，而非瞬时形变。
        const heading = baseHeading(state, g.members[0], currentTime);
        const forward = { x: Math.sin(heading), z: Math.cos(heading) };
        const right = { x: Math.cos(heading), z: -Math.sin(heading) };
        // 选圈随编队过渡平滑变化：切换队形期间按 morphT 在旧/新阵型间插值，而非瞬变。
        const morphT =
          g.formationChangeAt == null
            ? 1
            : Math.max(0, Math.min(1, (currentTime - g.formationChangeAt) / FORMATION_MORPH_SECONDS));
        const prevForm = g.prevFormation ?? g.formation ?? "column";
        const curForm = g.formation ?? "column";
        // 与求解器一致：新阵型整体前移，使变阵期间没有任何队员向后倒退。
        const fwdShift =
          g.formationChangeAt == null
            ? 0
            : formationForwardShift(prevForm, curForm, g.spacing ?? 1.2, g.members.length);
        const slots = g.members.map((_, i) => {
          const a = formationSlotOf(prevForm, g.spacing ?? 1.2, i, g.members.length);
          const b = formationSlotOf(curForm, g.spacing ?? 1.2, i, g.members.length);
          const bFwd = b.fwd + fwdShift;
          return {
            fwd: a.fwd + (bFwd - a.fwd) * morphT,
            right: a.right + (b.right - a.right) * morphT,
          };
        });
        const rest = slots.map((s) => ({
          x: anchor.x + forward.x * s.fwd + right.x * s.right,
          z: anchor.z + forward.z * s.fwd + right.z * s.right,
        }));
        const cx = rest.reduce((sum, p) => sum + p.x, 0) / rest.length;
        const cz = rest.reduce((sum, p) => sum + p.z, 0) / rest.length;
        const radius =
          rest.reduce((max, p) => Math.max(max, Math.hypot(p.x - cx, p.z - cz)), 0) + 0.9;
        const selected = selectedKind === "object" && g.members.includes(selectedId);
        return (
          <group key={g.id}>
            {/* 队首脚下标记：红色地面圆环 + 实心点。取代原「队旗」——贴地不遮挡角色 /
                机位视线，俯视与侧视都一眼可见。 */}
            <group position={[anchor.x, 0, anchor.z]}>
              <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.03, 0]}>
                <ringGeometry args={[0.42, 0.55, 48]} />
                <meshBasicMaterial
                  color="#ff3b30"
                  transparent
                  opacity={0.85}
                  side={THREE.DoubleSide}
                />
              </mesh>
              <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.035, 0]}>
                <circleGeometry args={[0.2, 32]} />
                <meshBasicMaterial
                  color="#ff3b30"
                  transparent
                  opacity={0.95}
                  side={THREE.DoubleSide}
                />
              </mesh>
            </group>
            {selected ? (
              <mesh
                rotation={[-Math.PI / 2, 0, 0]}
                position={[cx, 0.04, cz]}
                scale={[radius, radius, 1]}
              >
                <ringGeometry args={[0.955, 1, 64]} />
                <meshBasicMaterial
                  color={g.color}
                  transparent
                  opacity={0.8}
                  side={THREE.DoubleSide}
                />
              </mesh>
            ) : null}
          </group>
        );
      })}
    </>
  );
}

/**
 * 180° 动作轴线：把「机位必须留在其同一侧」的分界线画出来。
 * 轴线由过肩关系（前景 ↔ 主体）或互视的 LOOK_AT 约束推导；越轴时 Inspector 会给出警告。
 */
function ActionAxisLine() {
  const state = useDirectorStore((s) => s.state);
  const currentTime = useDirectorStore((s) => s.currentTime);
  const activeCameraId = useDirectorStore((s) => s.activeCameraId);
  const showHelpers = useDirectorStore((s) => s.viewMode === "director");
  if (!showHelpers || !activeCameraId) return null;

  const axis = cameraAxis(state, activeCameraId, currentTime);
  if (!axis) return null;

  const dx = axis.pb.x - axis.pa.x;
  const dz = axis.pb.z - axis.pa.z;
  const len = Math.hypot(dx, dz) || 1;
  const ex = (dx / len) * 16;
  const ez = (dz / len) * 16;

  return (
    <Line
      points={
        [
          [axis.pa.x - ex, 0.06, axis.pa.z - ez],
          [axis.pb.x + ex, 0.06, axis.pb.z + ez],
        ] as Array<[number, number, number]>
      }
      color="#ffcf6a"
      lineWidth={1.5}
    />
  );
}

function CameraHud() {
  const state = useDirectorStore((s) => s.state);
  const currentTime = useDirectorStore((s) => s.currentTime);
  const activeCameraId = useDirectorStore((s) => s.activeCameraId);
  const camera = state.cameras.find((item) => item.id === activeCameraId);
  if (!camera) return null;

  const move = activeCameraMove(state, camera.id, currentTime);
  const moveCount = state.cameraMoves.filter((item) => item.camera === camera.id).length;
  const resolved = solveCamera(state, camera.id, currentTime);
  const blockers =
    resolved && (resolved.move?.targetId ?? camera.targetId)
      ? blockingAssets(
          state,
          // 与 OcclusionHighlights 同一套 3D 判据（带真实高度）——
          // 两处若各写各的，HUD 的警告会和画布上的红框对不上。
          { x: resolved.position[0], y: resolved.position[1], z: resolved.position[2] },
          (() => {
            const tid = resolved.move?.targetId ?? camera.targetId!;
            const p = objectPosition(state, tid, currentTime);
            return { x: p.x, y: resolved.target[1], z: p.z };
          })(),
        )
      : [];

  return (
    <div className="cam-hud">
      <strong>{camera.name}</strong>
      <span>
        {FRAMING_LABELS[camera.framing]} · {SIDE_LABELS[camera.side]} · {VIEW_LABELS[camera.view]} ·{" "}
        {camera.lensMm}mm
      </span>
      <span>TARGET {move?.targetId ?? camera.targetId}</span>
      <span>
        {move?.targetType === "OTS" ? "OTS 过肩" : MOTION_LABELS[move?.type ?? camera.motion]}
        {move ? " · move" : " · default"} · {moveCount} move{moveCount === 1 ? "" : "s"}
      </span>
      {blockers.length > 0 ? (
        <span className="occ-warn">⚠ OCCLUDED · {blockers.map((b) => b.id).join(", ")}</span>
      ) : null}
      <span>{state.aspectRatio}</span>
    </div>
  );
}

/**
 * `<WorldScene />` 的 **memo 版本**（无名 props ⇒ 父级重渲染时整棵场景子树直接跳过）。
 *
 * 为什么必须这样：`WorldView` 根组件订阅了选中态 / 悬停 / 草稿等一堆**编辑态**，
 * 每一次变化都会让它重渲染；而 `<Canvas>` 里的场景子树不是 memo 的话会跟着**整棵重走**
 * —— 场景里每个对象、每个标签、每条路径线全部重新 reconcile。实测表现就是
 * "凡是要让画布重渲染的操作都明显卡"（引擎计算本身只有 2ms，全花在这里）。
 * 场景内部真正需要编辑态的图层（`SegmentPaths`、各种 Handles、标记、提示…）各自订阅 store，
 * 所以跳过这次父级重渲染不会让任何东西失去更新。
 */
const MemoWorldScene = memo(WorldScene);

function FramingOverlay() {
  const state = useDirectorStore((s) => s.state);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const element = wrapRef.current;
    if (!element) return undefined;
    const update = () =>
      setSize({ width: element.clientWidth, height: element.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const frame = computeFrame(aspectValue(state.aspectRatio), size.width, size.height);

  return (
    <div className="framing-overlay" ref={wrapRef}>
      <div className="mask-bar mask-top" style={{ height: frame.top }} />
      <div className="mask-bar mask-bottom" style={{ height: frame.top }} />
      <div className="mask-bar mask-left" style={{ width: frame.left }} />
      <div className="mask-bar mask-right" style={{ width: frame.left }} />
      <div
        className="frame-box"
        style={{ left: frame.left, top: frame.top, width: frame.width, height: frame.height }}
      >
        <div className="ot-line ot-v-1" />
        <div className="ot-line ot-v-2" />
        <div className="ot-line ot-h-1" />
        <div className="ot-line ot-h-2" />
        <div className="center-cross v" />
        <div className="center-cross h" />
        <div className="safe-box action" />
        <div className="safe-box title" />
      </div>
      <CameraHud />
    </div>
  );
}

/**
 * 缩放读数 + ± 按钮。
 *
 * **单独做成一个组件是性能要求，不是洁癖**：`CameraZoom` 在 `useFrame` 里按相机距离
 * 每帧回写 `zoom`，而 `WorldView` 一旦订阅 `zoom`，滚轮每动一下就会重渲染**整棵 3D 场景树**
 * （每个对象的网格、每座楼梯的几十块踏步全部重算 / 重挂）。把订阅关进这个小按钮里，
 * 缩放就只动这个读数 —— 场景一动不动。
 */
function ZoomControls() {
  const zoom = useDirectorStore((s) => s.zoom);
  const setZoom = useDirectorStore((s) => s.setZoom);
  return (
    <div className="vf-zoom" title="滚轮 / ± 缩放，WASD 或方向键平移视角">
      <button type="button" title="Zoom out" onClick={() => setZoom(zoom - 0.1)}>
        −
      </button>
      <button type="button" title="Reset to 100%" onClick={() => setZoom(1)}>
        {Math.round(zoom * 100)}%
      </button>
      <button type="button" title="Zoom in" onClick={() => setZoom(zoom + 0.1)}>
        +
      </button>
    </div>
  );
}

export function WorldView() {
  const viewMode = useDirectorStore((s) => s.viewMode);
  const setViewMode = useDirectorStore((s) => s.setViewMode);
  const worldMode = useDirectorStore((s) => s.state.worldMode ?? "planar");
  const setWorldMode = useDirectorStore((s) => s.setWorldMode);
  // 手势级 3D 提示：拖拽 / 拖放途中按住 Shift 时点亮开关 + 显示徽标。
  const terrainGesture = useDirectorStore((s) => s.terrainGesture);
  const cameras = useDirectorStore((s) => s.state.cameras);
  const activeCameraId = useDirectorStore((s) => s.activeCameraId);
  const setActiveCamera = useDirectorStore((s) => s.setActiveCamera);
  const selectedId = useDirectorStore((s) => s.selectedId);
  const selectedRole = useDirectorStore((s) =>
    s.selectedKind === "object"
      ? s.state.objects.find((o) => o.id === s.selectedId)?.role
      : undefined,
  );
  // 抽象楼梯虽然 role === "set"，但它的"路径"是它自己的水平路线 —— 手绘对它同样有意义。
  const selectedDrawableStair = useDirectorStore(
    (s) =>
      s.selectedKind === "object" &&
      s.state.objects.find((o) => o.id === s.selectedId)?.topShape === "stair",
  );
  const selectedPoint = useDirectorStore((s) => s.selectedPoint);
  const viewLocked = useDirectorStore((s) => s.viewLocked);
  const toggleViewLocked = useDirectorStore((s) => s.toggleViewLocked);
  const pathDrawMode = useDirectorStore((s) => s.pathDrawMode);
  const updateAsset = useDirectorStore((s) => s.updateAsset);
  // 光标是否停在路径标记上（转折点 / 起终点把手）：命中与否由画布内的判定决定，
  // 这里只负责把它翻译成「抓握」光标与文字提示。只认当前选中对象的标记——
  // 换选中对象后旧悬停立即失效，不会留下一个抓握光标指向看不见的把手。
  const hoverMarker = useDirectorStore((s) => {
    const marker = s.hoverMarker;
    if (!marker) return null;
    // 相机 PATH 路径点：选中相机即视作可抓握（画布内已判定命中）。
    if (marker.kind === "cameraPoint") return s.selectedKind === "camera" ? marker : null;
    // 抽象楼梯路径点：选中那个楼梯即视作可抓握（画布内已判定命中）。
    if (marker.kind === "stairPoint") return s.selectedKind === "object" ? marker : null;
    if (s.selectedKind !== "object" || !s.selectedId) return null;
    const segment = s.state.segments.find((item) => item.id === marker.segmentId);
    return segment && segment.object === s.selectedId ? marker : null;
  });
  const dragging = useDirectorStore((s) => s.dragging);
  // 只有「不可达」才值得变红：需跳跃 / 需攀爬 / 有落差都是"能过，只是要处理"，
  // 不值得拿红色去喊。红色留给真正过不去的。
  const dragReachBlocked = useDirectorStore((s) => s.dragReach?.tier === 3);
  // 「选目标」流程（连台阶 / 走楼梯）：借手绘路径那套"正在绘制"的画布外观
  // （十字准星 + 蓝框）—— 三者同义：接下来的一次点击属于画布，不属于选择。
  const stairLinking = useDirectorStore(
    (s) => s.stairLinkFrom !== null || s.walkPick !== null,
  );
  const togglePathDraw = useDirectorStore((s) => s.togglePathDraw);
  const addAsset = useDirectorStore((s) => s.addAsset);
  const addCamera = useDirectorStore((s) => s.addCamera);

  const addCameraFromTemplate = useDirectorStore((s) => s.addCameraFromTemplate);
  const addGroupAt = useDirectorStore((s) => s.addGroupAt);
  const [tplOpen, setTplOpen] = useState(false);
  // 阵列参数面板的开合。与模板下拉同处一排，故互斥 —— 不会同时铺开两行。
  const [arrOpen, setArrOpen] = useState(false);
  // 阵列 / 批量复制是**通用操作**，挂在画布顶部的操作条上，不再占用右侧属性面板
  // （属性面板只回答"这个对象**是**什么"）。目标 = 当前选中的对象。
  // 团队（dynamics 组）不参与：整队的编辑单位是组本身，单独复制某个队员会立刻脱离编队。
  const arrayTarget = useDirectorStore((s) => {
    if (s.selectedKind !== "object" || !s.selectedId) return undefined;
    const object = s.state.objects.find((o) => o.id === s.selectedId);
    if (!object) return undefined;
    const inTeam = (s.state.groups ?? []).some(
      (g) => g.dynamics && g.members.length >= 2 && g.members.includes(object.id),
    );
    return inTeam ? undefined : object;
  });
  // 选中项一变就收起参数面板：里面的参数属于上一个对象，留着会让人以为改的是新对象
  // （阵列生成后选中会自动落到最后一个副本上，这一步同时把面板收掉）。
  useEffect(() => {
    setArrOpen(false);
  }, [arrayTarget?.id]);
  // 拖入「团队」时先弹面板配置人数 / 类型 / 编队，确认后一次性生成整队。
  const [groupDraft, setGroupDraft] = useState<{
    at: { x: number; z: number };
    count: number;
    category: AssetCategory;
    formation: FormationKind;
    /** 松手那一刻是否按着 Shift（手势级 3D 覆盖）—— 拖放是瞬时的，确认面板出现时
     *  Shift 早松了，所以必须在这里把它**存下来**，而不是等到"创建团队"那一刻再读。 */
    terrain: boolean;
  } | null>(null);
  const templateGroups = groupTemplatesByCategory();

  const handleDropAdd = (kind: string, point: { x: number; z: number }, terrain = false) => {
    if (kind === "camera") {
      addCamera();
    } else if (kind === "group") {
      // terrain 要一起存进草稿：面板开着的时候 Shift 早就松了（见 groupDraft 的说明）。
      setGroupDraft({ at: point, count: 4, category: "human", formation: "column", terrain });
    } else {
      // kind 即 AssetCategory。`terrain` 把「松手时按着 Shift」的意图一并带下去 ——
      // point.y 已经是那次拾取到的层高，两者合起来才能决定 baseY 写不写、写多少。
      addAsset(kind as AssetCategory, { ...point, terrain });
    }
  };

  return (
    <main>
      {viewMode === "director" ? (
        <div className="addbar">
          <span
            className="addbar-hint"
            title="拖拽到画布添加。拖拽时按住 Shift = 这一次按 3D 落位，可以叠到已有台阶 / 平台上（不用先开 3D 开关）。"
          >
            拖拽到画布添加 →　Shift 叠高
          </span>
          {ASSET_ORDER.map((category) => (
            <button
              key={category}
              type="button"
              className="add-icon"
              draggable
              title={`拖拽到画布添加 ${ASSET_PRESETS[category].label}`}
              onDragStart={(event) => {
                event.dataTransfer.setData("application/director-add", category);
                event.dataTransfer.effectAllowed = "copy";
              }}
            >
              {ASSET_PRESETS[category].label}
            </button>
          ))}
          <button
            type="button"
            className="add-icon"
            draggable
            title="拖拽到画布添加 Camera（自动取景目标）"
            onDragStart={(event) => {
              event.dataTransfer.setData("application/director-add", "camera");
              event.dataTransfer.effectAllowed = "copy";
            }}
          >
            Camera
          </button>

          <button
            type="button"
            className="add-icon group-btn"
            draggable
            title="拖拽到画布添加 Group（团队：整队只画一条路线，队员按编队跟随）"
            onDragStart={(event) => {
              event.dataTransfer.setData("application/director-add", "group");
              event.dataTransfer.effectAllowed = "copy";
            }}
          >
            👥 Group
          </button>
          <button
            type="button"
            className="add-icon tpl-btn"
            title="从机位模板库新建机位"
            onClick={() => {
              setArrOpen(false);
              setTplOpen((open) => !open);
            }}
          >
            🎬 模板
          </button>
          {/* 阵列 / 批量复制：通用操作，常驻在操作条末尾；点开在下方整行弹层里设参数。 */}
          <button
            type="button"
            className={`add-icon arr-btn${arrOpen ? " on" : ""}`}
            disabled={!arrayTarget}
            title={
              arrayTarget
                ? `把「${objectDisplayName(arrayTarget)}」批量复制成一排 / 一片 / 一圈`
                : "先选中一个对象，再按排布规格批量复制（团队不参与阵列）"
            }
            onClick={() => {
              setTplOpen(false);
              setArrOpen((v) => !v);
            }}
          >
            ▦ 阵列
          </button>
          {arrOpen && arrayTarget ? <ArrayPanel object={arrayTarget} /> : null}
          {tplOpen ? (
            <div className="tpl-picker">
              {templateGroups.map((group) => (
                <div key={group.category} className="tpl-group">
                  <div className="tpl-cat">{group.label}</div>
                  {group.templates.map((template) => (
                    <button
                      key={template.id}
                      type="button"
                      className="obj tpl-item"
                      title={template.description}
                      onClick={() => {
                        addCameraFromTemplate(template.id);
                        setTplOpen(false);
                      }}
                    >
                      {template.label}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 新建团队：拖入 Group 后配置人数 / 类型 / 编队 */}
      {groupDraft ? (
        <div className="modal-mask" onClick={() => setGroupDraft(null)}>
          <div className="modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-title">新建团队 Group</div>
            <p className="hint">
              整队作为一个 unit：只给<b>组</b>设定一条路线，队员按编队跟随（匀速保持队形、变速变线弹簧回弹）。
            </p>

            <label className="modal-field">
              <span>类型 Type</span>
              <select
                value={groupDraft.category}
                onChange={(event) =>
                  setGroupDraft({ ...groupDraft, category: event.target.value as AssetCategory })
                }
              >
                {ASSET_ORDER.map((category) => (
                  <option key={category} value={category}>
                    {ASSET_PRESETS[category].label}
                  </option>
                ))}
              </select>
            </label>

            <label className="modal-field">
              <span>人数 Count：{groupDraft.count}</span>
              <input
                type="range"
                min={2}
                max={12}
                step={1}
                value={groupDraft.count}
                onChange={(event) =>
                  setGroupDraft({ ...groupDraft, count: Number(event.target.value) })
                }
              />
            </label>

            <label className="modal-field">
              <span>编队 Formation</span>
              <select
                value={groupDraft.formation}
                onChange={(event) =>
                  setGroupDraft({ ...groupDraft, formation: event.target.value as FormationKind })
                }
              >
                {(Object.keys(FORMATION_LABELS) as FormationKind[]).map((kind) => (
                  <option key={kind} value={kind}>
                    {FORMATION_LABELS[kind]}
                  </option>
                ))}
              </select>
            </label>

            <div className="modal-actions">
              <button type="button" className="obj" onClick={() => setGroupDraft(null)}>
                取消
              </button>
              <button
                type="button"
                className="obj primary"
                onClick={() => {
                  addGroupAt(
                    groupDraft.category,
                    groupDraft.count,
                    groupDraft.formation,
                    { ...groupDraft.at, terrain: groupDraft.terrain },
                  );
                  setGroupDraft(null);
                }}
              >
                创建团队
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <div
        className={`canvasWrap${pathDrawMode || stairLinking ? " is-drawing" : ""}${
          hoverMarker ? " is-handle" : ""
        }${hoverMarker && dragging ? " is-handle-drag" : ""}${
          // 拖到了不可达的位置：光标变红 + 画布压一圈红边（docs/3d/03 §6）。
          // 只是**报告**，落位本身照旧被允许 —— 所以不用 not-allowed 那类"禁止"光标。
          dragReachBlocked ? " is-blocked" : ""
        }`}
        onDragOver={(event) => {
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          // 从 addbar 拖资产进来时也支持 Shift：dragover 阶段就点亮提示，
          // 用户在松手前就能看到"这一次会叠上去"。
          useDirectorStore.getState().setTerrainGesture(event.shiftKey);
        }}
        onDragLeave={() => useDirectorStore.getState().setTerrainGesture(false)}
        onDrop={(event) => {
          event.preventDefault();
          const kind = event.dataTransfer.getData("application/director-add");
          useDirectorStore.getState().setTerrainGesture(false);
          if (!kind) return;
          const shift = event.shiftKey;
          const point = screenToGround(
            event.clientX,
            event.clientY,
            useDirectorStore.getState().state,
            shift,
          );
          if (!point) return;
          handleDropAdd(kind, point, shift);
        }}
      >
        <Canvas
          dpr={[1, 2]}
          gl={{ antialias: true, preserveDrawingBuffer: true }}
          onCreated={({ gl, camera }) => {
            // 渲染器一创建就注册画布：不依赖子树挂载，且不受子组件 Suspense 影响。
            setCaptureCanvas(gl.domElement as HTMLCanvasElement);
            viewRef.canvas = gl.domElement as HTMLCanvasElement;
            viewRef.camera = camera;
          }}
        >
          <color attach="background" args={["#0a0a0c"]} />
          {/* 临时性能探针：场景子树单独计时。定位完连同 `Profiler` 一起删掉。 */}
          <Profiler
            id="scene"
            onRender={(id, _phase, actualDuration) => {
              if (import.meta.env.DEV && actualDuration > 6) {
                console.log(`[slow-render] ${id} ${actualDuration.toFixed(1)}ms`);
              }
            }}
          >
            <MemoWorldScene />
          </Profiler>
          <CaptureBridge />
        </Canvas>

        {/* 手势级 3D 提示：只在「按了 Shift 且它真的改变了行为」时出现。
            terrain 模式下 Shift 是无操作，此时不该弹提示 —— 那会让人以为松开手会退回平面。 */}
        {terrainGesture && worldMode !== "terrain" ? (
          <div className="shift-stack-badge">
            <span className="shift-stack-key">Shift</span>
            3D 堆叠：松开恢复平面
          </div>
        ) : null}

        {/* 瞬时坐标读数（调试）：位置 / 渲染高度 / 脚下那张面 —— 见 `ActorCoordReadout`。 */}
        <ActorCoordReadout />

        {/* 画布内左侧悬浮工具条：视图切换 + 锁定 + 缩放 / 路径 / 相机选择，竖向排列。 */}
        <div className="view-floatbar">
          {/* 分段控件：Director / Camera 是同一枚开关的两档，滑块在其中滑动。 */}
          <div
            className={`vf-switch${viewMode === "camera" ? " is-camera" : ""}`}
            role="radiogroup"
            aria-label="View Mode"
          >
            <span className="vf-thumb" aria-hidden="true" />
            <button
              type="button"
              role="radio"
              aria-checked={viewMode === "director"}
              className={`vf-opt ${viewMode === "director" ? "active" : ""}`}
              onClick={() => setViewMode("director")}
              title="导演视角：自由观察全场、编辑路径"
            >
              Director
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={viewMode === "camera"}
              className={`vf-opt ${viewMode === "camera" ? "active" : ""}`}
              onClick={() => setViewMode("camera")}
              disabled={cameras.length === 0}
              title="镜头视角：预览当前机位的构图画面"
            >
              Camera
            </button>
          </div>
          {viewMode === "director" ? (
            <>
              <button
                type="button"
                className={`vf-lock ${viewLocked ? "on" : ""}`}
                onClick={toggleViewLocked}
                title={
                  viewLocked
                    ? "视角已锁定（L）：拖拽不再改变视角"
                    : "锁定视角（L）：锁定后拖拽不再改变视角，方便编辑路径"
                }
              >
                {viewLocked ? "🔒" : "🔓"}
              </button>
              <button
                type="button"
                className={`vf-tool ${worldMode === "terrain" ? "on" : ""}${
                  terrainGesture && worldMode !== "terrain" ? " is-temp" : ""
                }`}
                onClick={() => setWorldMode(worldMode === "terrain" ? "planar" : "terrain")}
                title={
                  worldMode === "terrain"
                    ? "立体空间：开 —— 对象有高度、可堆叠，人能站到台阶 / 平台上。点击退回平面模式。"
                    : "立体空间：关（平面）。开启后盒子会叠起来，人和物可以站在台阶 / 平台上。\n\n快捷键：拖拽时按住 Shift = 这一次按 3D 落位（叠到平台上），不用先开这个开关。"
                }
              >
                3D
              </button>
              <NameModeSelect />
              <ObjectNameToggle />
              <div className="vf-sep" />
              <ZoomControls />
              <button
                type="button"
                className={`vf-tool ${pathDrawMode ? "on" : ""}`}
                title={
                  selectedDrawableStair
                    ? "手绘路径：开启后在画布上拖拽 —— 画这条楼梯的水平路线（转角即拐弯，自动铺休息平台）"
                    : selectedRole === "set"
                      ? "手绘路径：把选中的 set 当成**抽象楼梯**，在画布上按住拖画出它的水平路线（转角即拐弯、自动铺休息平台）"
                      : "手绘路径：开启后在画布上拖拽绘制选中资产的移动轨迹"
                }
                onClick={() => {
                  // 对一个还是平顶的 set 开手绘 = 作者在说"这是楼梯"：顺手把顶面形状改掉。
                  // 少了这一步就会卡在"按钮是灰的 / 画了不生效"——引擎只认 topShape === "stair"，
                  // 而新拖进来的「台阶」默认是平顶（旧做法是拿阵列拼一摞盒子，已撤，见 Inspector）。
                  if (selectedRole === "set" && !selectedDrawableStair && selectedId) {
                    updateAsset(selectedId, { topShape: "stair" });
                  }
                  togglePathDraw();
                }}
              >
                {pathDrawMode ? "✏️ 绘制中" : "✏️ Path"}
              </button>
            </>
          ) : (
            <select
              className="vf-camera"
              value={activeCameraId ?? ""}
              onChange={(event) => setActiveCamera(event.target.value)}
              disabled={cameras.length === 0}
            >
              {cameras.map((camera) => (
                <option key={camera.id} value={camera.id}>
                  {camera.name}
                </option>
              ))}
            </select>
          )}
        </div>

        {viewMode === "camera" ? <FramingOverlay /> : null}
      </div>
    </main>
  );
}
