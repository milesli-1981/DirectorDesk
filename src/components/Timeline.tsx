import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useDirectorStore } from "../state/directorStore";
import {
  AssetCategory,
  CameraKey,
  DirectorState,
  EaseCurve,
  HandoffMode,
  objectDisplayName,
  SpeedKey,
  TimeStratum,
  TimelineItem,
} from "../domain/schema";
import {
  buildTimelineItems,
  ContentEndKind,
  contentEndCause,
  itemRange,
} from "../engine/timeline";
import { CAMERA_CHANNELS, curveVal, normalizeEase } from "../engine/ease";
import {
  directorTimeToLocalFor,
  findStratum,
  normalizeStratum,
  slowStrata,
  stratumRateAt,
} from "../engine/timeMap";
import { flightProfileOf } from "../engine/stance";
import { waypointKeyframes } from "../engine/path";

/** 「内容到 Xs」提示里那一类的说法（与 `ContentEndKind` 一一对应）。 */
const CONTENT_KIND_LABEL: Record<ContentEndKind, string> = {
  segment: "路段",
  constraint: "约束",
  camera: "镜头",
  action: "动作",
};

/**
 * 拖动被"片长"这堵墙挡住时的那句话。数字带上、出路给全 —— 因为 `clamp` 本身不吭声，
 * 停在墙上的手感与"卡住 / 拖不动"完全一样。
 */
const overDurationHint = (duration: number) =>
  `片段不能超出片长 ${duration}s：往左拖，或先把片长调大（超出部分不参与播放 / 导出）`;
/** 起点撞到 0s 时的同款提示。 */
const BEFORE_ZERO_HINT = "片段起点不能早于 0s";

const MAX_PX_PER_SEC = 100;
const MIN_PX_PER_SEC = 12;
const LABEL_WIDTH = 190;
/* 右侧留给 add-leg 等行内控件的宽度，避免刻度铺满把按钮挤出可视区 */
const LANE_TAIL = 32;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** 资产类别对应的中文名词：时间轴里用「角色 / 载具 / 道具 …」而非笼统的 asset。 */
const ASSET_NOUN: Record<AssetCategory, string> = {
  human: "角色",
  animal: "动物",
  vehicle: "载具",
  building: "建筑",
  furniture: "家具",
  nature: "布景",
  structure: "台阶",
  prop: "道具",
  projectile: "子弹",
};
function assetNoun(category: AssetCategory): string {
  return ASSET_NOUN[category] ?? "对象";
}

function easeSpark(ease: EaseCurve, keys?: SpeedKey[]): string {
  let d = "";
  for (let i = 0; i <= 16; i += 1) {
    const u = i / 16;
    const v = Math.max(0, Math.min(1, curveVal(ease, keys, u)));
    d += `${i ? "L" : "M"}${(1 + u * 38).toFixed(1)} ${(12.5 - v * 11).toFixed(1)}`;
  }
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' width='40' height='14' viewBox='0 0 40 14'>` +
    `<path d='M1 12.5L39 1.5' stroke='#ffffff14' fill='none'/>` +
    `<path d='${d}' stroke='#9fc5ffaa' fill='none' stroke-width='1.5'/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/**
 * mini 弓形（Phase 7，`docs/3d/03-UI可达性提示.md` §12）：
 * 把该片段里"离地量的时间曲线"画成一条小弧线，贴在 MOVE 片段的**底边**上。
 *
 * 采样点来自 `flightProfileOf`（`pathHeightAt − standingHeightFor`，与画面里飞的弧线同源）——
 * 时间轴这边**不自己算抬升量**（红线 5：渲染与显示必须同源）。
 * 高度按 `peak` 归一化，所以 timeline 上的弓形只在"形状"上与画面一致。
 */
function arcSpark(lifts: number[], peak: number): string {
  const n = lifts.length - 1 || 1;
  let d = "";
  lifts.forEach((lift, index) => {
    const x = 1 + (index / n) * 38;
    // 抬高量越大，曲线越往上（14 是画布高，留 2px 下边距）。
    const y = 12 - (lift / peak) * 10;
    d += `${index ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`;
  });
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' width='40' height='14' viewBox='0 0 40 14'>` +
    `<path d='M0 12.6H40' stroke='#ffffff1a' fill='none'/>` +
    `<path d='${d}' stroke='#55d88acc' fill='none' stroke-width='1.5'/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/** 把 `flightProfileOf` 的采样时刻拼好（17 点覆盖片段区间）。太短的片段不采样。 */
function flightProfileOfFor(
  state: DirectorState,
  objectId: string,
  range: { start: number; end: number },
): { peak: number; lifts: number[] } | null {
  const span = range.end - range.start;
  if (span < 0.2) return null;
  const samples: number[] = [];
  for (let i = 0; i <= 16; i += 1) samples.push(range.start + (span * i) / 16);
  return flightProfileOf(state, objectId, samples);
}

type DragMode = "l" | "r" | "m";

interface ClipDrag {
  /** 单条拖动时的片段；拖动「整队动作带」时为 null。 */
  item: TimelineItem | null;
  /** 整队动作带：带内每条动作的起止快照（拖动时按同一 delta 整队同步改写）。 */
  band?: { id: string; start: number; end: number }[];
  start: number;
  end: number;
  originX: number;
  mode: DragMode;
}

/**
 * 整队动作带：团队（Group Dynamics）的动作行把全体成员的动作合成一条带子。
 * 团队成员里除队首外的片段原本不参与时间轴渲染 —— 既看不到、也拖不动，
 * 却照样计入「内容末尾」，于是片长调小后警告永远消不掉。
 * 合成一条带子后即可见、可拖，拖动按整队同步写回。
 */
interface TeamActionBand {
  id: string;
  /** 锚点（队首）：选中它作为整队代表，Inspector 展示的动作也是它。 */
  anchorId: string;
  start: number;
  end: number;
  entries: { id: string; start: number; end: number }[];
}

/** 关键帧是否已接管任一通道（用于标记上色：实心 = 已定制，空心 = 空帧）。 */
function keyHasChannels(key: CameraKey): boolean {
  return CAMERA_CHANNELS.some((channel) => key[channel] !== undefined);
}

function TimelineReadout() {
  const currentTime = useDirectorStore((s) => s.currentTime);
  const seconds = currentTime.toFixed(1);

  return (
    <span className="timecode" id="tc">
      00:{seconds.padStart(4, "0")}
    </span>
  );
}

function Playhead({ pxPerSec }: { pxPerSec: number }) {
  const currentTime = useDirectorStore((s) => s.currentTime);
  const setTime = useDirectorStore((s) => s.setTime);
  const duration = useDirectorStore((s) => s.state.duration);
  const gripRef = useRef<HTMLDivElement>(null);

  // 把屏幕 x 换算成时间，并正确计入横向滚动（scrollLeft）。
  const scrubToClientX = (clientX: number) => {
    const scrollEl = gripRef.current?.closest(".scroll") as HTMLElement | null;
    if (!scrollEl) return;
    const rect = scrollEl.getBoundingClientRect();
    const x = clientX - rect.left + scrollEl.scrollLeft - LABEL_WIDTH;
    setTime(clamp(x / pxPerSec, 0, duration));
  };

  // 可拖动的抓手：按下后捕获指针，移动即定位播放头。
  const onGripDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    event.preventDefault();
    const grip = event.currentTarget;
    grip.setPointerCapture?.(event.pointerId);
    const move = (next: PointerEvent) => scrubToClientX(next.clientX);
    const up = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  };

  return (
    <div className="ph" style={{ left: LABEL_WIDTH + currentTime * pxPerSec }}>
      <div className="ph-hit" ref={gripRef} onPointerDown={onGripDown} title="拖动以定位播放头" />
      <div className="ph-grip" />
    </div>
  );
}

/**
 * 一条时间层轨道：把**流速曲线**画成折线。
 *
 * ## 为什么画流速而不是画 clip
 *
 * 层的语义只有一件事 —— "这段时间世界慢多少"。所以这一行不画任何 clip，只画一条
 * `y = rate(t)` 的折线：横轴是导演时间，纵轴是流速（对数刻度，让 0.02x~2x 挤在一起也读得出）。
 * 斜坡的位置/时长直接对应折线的拐点，**所见即所拖**。
 *
 * 折线用 SVG polyline（几十个采样点），比 N 个 div 便宜得多，也不会在拖拽时抖动。
 */
function StratumLane({
  stratum,
  pxPerSec,
  scaleEnd,
}: {
  stratum: TimeStratum;
  pxPerSec: number;
  scaleEnd: number;
}) {
  const currentTime = useDirectorStore((s) => s.currentTime);
  const updateRamp = useDirectorStore((s) => s.updateRamp);
  const setTime = useDirectorStore((s) => s.setTime);
  const dragRef = useRef<{ rampId: string; originX: number; start: number; end: number } | null>(null);
  const norm = useMemo(() => normalizeStratum(stratum), [stratum]);

  // 对数纵轴：rate ∈ [0.01, 2] → y ∈ [0, 1]。log2 保证 0.05x 与 0.5x 视觉距离相等。
  const toY = (rate: number) => {
    const lo = Math.log2(0.01);
    const hi = Math.log2(2);
    const v = Math.log2(Math.min(2, Math.max(0.01, rate)));
    return 1 - (v - lo) / (hi - lo);
  };
  const laneH = 34;
  const SAMPLES = Math.max(8, Math.min(240, Math.ceil(scaleEnd * 8)));
  const points = useMemo(() => {
    const pts: string[] = [];
    for (let i = 0; i <= SAMPLES; i += 1) {
      const t = (scaleEnd * i) / SAMPLES;
      pts.push(`${(t * pxPerSec).toFixed(1)},${(toY(stratumRateAt(norm, t)) * laneH).toFixed(1)}`);
    }
    return pts.join(" ");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [norm, pxPerSec, scaleEnd, SAMPLES]);

  const nowRate = stratumRateAt(norm, currentTime);
  const nowY = toY(nowRate) * laneH;

  const onRampMove = (event: React.PointerEvent, rampId: string, start: number, end: number) => {
    const drag = dragRef.current;
    if (!drag) return;
    const delta = (event.clientX - drag.originX) / pxPerSec;
    const len = drag.end - drag.start;
    let ns = drag.start + delta;
    ns = clamp(ns, 0, Math.max(0, scaleEnd - len));
    updateRamp(stratum.id, rampId, { timeStart: ns, timeEnd: ns + len });
    void start;
    void end;
  };

  return (
    <div className="row stratum-lane" data-track={stratum.id}>
      <div
        className="label asset-label"
        title={`时间层 ${stratum.name ?? stratum.id}：段落跑在层内时间轴上；相机与约束仍按导演时间。`}
        onClick={() => setTime(0)}
      >
        <span className="asset-dot" style={{ background: stratum.color ?? "#8ad1ff" }} />
        <span className="asset-name">{stratum.name ?? stratum.id}</span>
        <span className="mono asset-cat">{formatRateLabel(nowRate)}</span>
      </div>
      <div className="lane-body" style={{ height: laneH }}>
        <svg
          className="rate-curve"
          width={scaleEnd * pxPerSec}
          height={laneH}
          viewBox={`0 0 ${Math.max(1, scaleEnd * pxPerSec)} ${laneH}`}
          preserveAspectRatio="none"
        >
          {/* 1x 参考线：折线穿过它 = 实时。 */}
          <line x1={0} y1={toY(1)} x2={scaleEnd * pxPerSec} y2={toY(1)} className="rate-ref" />
          <polyline points={points} fill="none" className="rate-line" />
        </svg>
        {(norm.ramps ?? []).map((ramp) => (
          <div
            key={ramp.id}
            className="ramp-band"
            style={{
              left: ramp.timeStart * pxPerSec,
              width: Math.max(3, (ramp.timeEnd - ramp.timeStart) * pxPerSec),
              borderColor: stratum.color ?? "#8ad1ff",
            }}
            title={`斜坡 ${ramp.timeStart.toFixed(2)}s → ${ramp.timeEnd.toFixed(2)}s（导演时间）`}
            onPointerDown={(event) => {
              event.stopPropagation();
              dragRef.current = {
                rampId: ramp.id,
                originX: event.clientX,
                start: ramp.timeStart,
                end: ramp.timeEnd,
              };
              (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
            }}
            onPointerMove={(event) => onRampMove(event, ramp.id, ramp.timeStart, ramp.timeEnd)}
            onPointerUp={() => {
              dragRef.current = null;
            }}
          />
        ))}
        {/* 活动指针：跟随播放头，显示"此刻这一层多慢"。 */}
        <div className="rate-now" style={{ left: currentTime * pxPerSec, top: nowY - 4 }}>
          <span className="mono">{formatRateLabel(nowRate)}</span>
        </div>
      </div>
    </div>
  );
}

const formatRateLabel = (rate: number) =>
  rate >= 0.995 && rate <= 1.005 ? "1x" : `${rate < 0.1 ? rate.toFixed(3) : rate.toFixed(2)}x`;

/** 时间层轨道的时间→局部时间换算由 store 的 updateRamp 统一处理（斜坡刻度是导演时间）。 */
export function Timeline() {
  const state = useDirectorStore((s) => s.state);
  const selectedItem = useDirectorStore((s) => s.selectedItem);
  const selectItem = useDirectorStore((s) => s.selectItem);
  const selectedPoint = useDirectorStore((s) => s.selectedPoint);
  const selectPoint = useDirectorStore((s) => s.selectPoint);
  const selectObject = useDirectorStore((s) => s.selectObject);
  const selectCamera = useDirectorStore((s) => s.selectCamera);
  const setTime = useDirectorStore((s) => s.setTime);
  const setSegmentTime = useDirectorStore((s) => s.setSegmentTime);
  const setConstraintTime = useDirectorStore((s) => s.setConstraintTime);
  const setCameraMoveTime = useDirectorStore((s) => s.setCameraMoveTime);
  const addSegment = useDirectorStore((s) => s.addSegment);
  const addCameraMove = useDirectorStore((s) => s.addCameraMove);
  const addAction = useDirectorStore((s) => s.addAction);
  const setActionTime = useDirectorStore((s) => s.setActionTime);
  const setActionTimes = useDirectorStore((s) => s.setActionTimes);
  const setCameraJunctionMode = useDirectorStore((s) => s.setCameraJunctionMode);
  const updateCamera = useDirectorStore((s) => s.updateCamera);
  const setDuration = useDirectorStore((s) => s.setDuration);
  const selectedKeyId = useDirectorStore((s) => s.selectedKeyId);
  const selectCameraKey = useDirectorStore((s) => s.selectCameraKey);
  const addCameraKey = useDirectorStore((s) => s.addCameraKey);
  const updateCameraKey = useDirectorStore((s) => s.updateCameraKey);
  const deleteCameraKey = useDirectorStore((s) => s.deleteCameraKey);

  // Scene Duration 输入框：编辑期间用本地草稿接管，失焦 / 回车才写入。
  // 否则每敲一个字符都写库，且清空时 Number("") === 0 会被钳到下限，导致无法连续输入多位数。
  const [durDraft, setDurDraft] = useState<string | null>(null);

  // 时间刻度按可视宽度自适应：整段时长刚好铺满可滚动区，因此不会出现横向滚动条。
  const scrollRef = useRef<HTMLDivElement>(null);
  const [laneWidth, setLaneWidth] = useState(0);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const measure = () => setLaneWidth(element.clientWidth - LABEL_WIDTH - LANE_TAIL);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const reorderObject = useDirectorStore((s) => s.reorderObject);
  // 时间轴 mini 弓形顶点拖拽（Phase 7 §12）：只改 arc.apex，保留作者 ease 与弧线其它字段。
  const setSegmentArcApex = useDirectorStore((s) => s.setSegmentArcApex);

  const items = useMemo(() => buildTimelineItems(state), [state]);
  // 内容排到片长之外时给出提示：这些片段不参与播放 / 导出，但没有被删除。
  // 同时取回"**是谁**顶在内容末尾" —— 这四类（路段 / 约束 / 镜头 / 动作）不一定都在视野里，
  // 只报一个数字的话，作者会遇到"说内容到 12s，可画面上没有东西到 12s"而无从下手。
  const content = useMemo(() => contentEndCause(state), [state]);
  const contentEnd = content.end;
  const overflow = contentEnd > state.duration + 1e-6;
  // 点警告时把片长对齐到内容末尾：向上取到 0.1（duration 的存储精度），确保严格盖住内容。
  const alignEnd = Math.ceil((contentEnd - 1e-6) * 10) / 10;
  /**
   * 时间轴比例基准：正常按片长铺满可滚动区；内容排到片长之外时改用「内容末尾」，
   * 把刻度压一点，让超出的片段（尤其整队动作带的右把手）留在可视区内、拖得动，
   * 而不是画到右侧面板底下按不着。
   */
  const scaleEnd = Math.max(state.duration, contentEnd);
  // 时间层轨道：只为"真的不是 1x"的层开行（`slowStrata` 判定），实时场景零占用。
  const strata = state.strata ?? [];
  const pxPerSec = useMemo(
    () => clamp(laneWidth / Math.max(1, scaleEnd), MIN_PX_PER_SEC, MAX_PX_PER_SEC),
    [laneWidth, scaleEnd],
  );
  // 团队（Group）在时间轴上合并为一行：整队只共用一条路线，不再为每个队员各开一行。
  const teamGroups = useMemo(
    () => (state.groups ?? []).filter((g) => g.dynamics && g.members.length >= 2),
    [state.groups],
  );
  const teamMemberIds = useMemo(
    () => new Set(teamGroups.flatMap((g) => g.members)),
    [teamGroups],
  );
  /**
   * 整队动作带：每支团队一条，覆盖全体成员的动作片段。
   * 带子的 end 取成员动作的最大 timeEnd，于是「队员动作排到片长之外」也看得见、拖得动。
   */
  const teamActionBands = useMemo(() => {
    const bands = new Map<string, TeamActionBand>();
    teamGroups.forEach((group) => {
      const entries = items
        .filter((item) => item.kind === "action" && group.members.includes(item.track))
        .map((item) => {
          const range = itemRange(state, item);
          return range ? { id: item.source, start: range.start, end: range.end } : null;
        })
        .filter((entry): entry is { id: string; start: number; end: number } => entry !== null);
      if (entries.length === 0) return;
      bands.set(group.id, {
        id: `band_${group.id}`,
        anchorId: group.members[0],
        start: Math.min(...entries.map((entry) => entry.start)),
        end: Math.max(...entries.map((entry) => entry.end)),
        entries,
      });
    });
    return bands;
  }, [items, state, teamGroups]);
  const dragRef = useRef<ClipDrag | null>(null);
  /** 关键帧标记的拖动状态：只改 key.t（归一化时刻，段内线性）。 */
  const keyDragRef = useRef<{
    moveId: string;
    keyId: string;
    startT: number;
    originX: number;
    span: number;
  } | null>(null);
  /**
   * mini 弓形顶点拖拽状态（Phase 7 §12）：arc.apex 是作者旋钮，每次 pointermove 都触发，
   * 所以只记"起拖时的屏幕 y + 当时 apex"，拖动时按像素位移线性缩放 apex —— 不读 state，
   * 不依赖当前帧重算，避免每帧重采样离地曲线。
   * `metersPerPx` 以"弓形本身占 10px 高"为基准：拖满一个弓形高度 ≈ apex 翻倍，
   * 拖到地面（向下 10px）≈ apex 归零。这把"像素手势"和"米"对齐到同一个视觉参照。
   */
  const apexDragRef = useRef<{
    segmentId: string;
    originY: number;
    originApex: number;
  } | null>(null);
  const [dragRowId, setDragRowId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  /**
   * 拖动被「片段不能超出片长」/「不能早于 0s」夹住时的一句话。
   *
   * 夹取本身是**故意**的（片长之外的部分不参与播放 / 导出），但静默地停住会被读成
   * "拖不动 / 卡住了" —— 这是纯靠手感才能发现的失败。碰到墙就把原因和出路写在时间轴上。
   */
  const [clampHint, setClampHint] = useState<string | null>(null);
  // 相机行双击改名（name 可改、id 不变）。
  const [camEditingId, setCamEditingId] = useState<string | null>(null);
  const [camDraft, setCamDraft] = useState("");
  const startCamRename = (id: string, current: string) => {
    setCamEditingId(id);
    setCamDraft(current);
  };
  const commitCamRename = () => {
    if (camEditingId) updateCamera(camEditingId, { name: camDraft.trim() || camEditingId });
    setCamEditingId(null);
  };
  const toggleCollapse = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // 行拖拽排序：拖住左侧标签上下移动，即可调整对象在时间轴 / Scene Tree 中的行序。
  const handleRowDragStart = (id: string) => (event: React.DragEvent) => {
    setDragRowId(id);
    event.dataTransfer.effectAllowed = "move";
    try {
      event.dataTransfer.setData("text/plain", id);
    } catch {
      // 部分浏览器对自定义拖拽源限制 setData，忽略即可。
    }
  };

  const handleRowDragOver = (id: string) => (event: React.DragEvent) => {
    if (!dragRowId || dragRowId === id) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    reorderObject(dragRowId, id);
  };

  const handleRowDragEnd = () => setDragRowId(null);

  /** 由按下位置判定拖动模式：左右把手 = 改起点 / 改终点，其余 = 整条移动。 */
  const dragModeOf = (event: React.PointerEvent<HTMLDivElement>): DragMode => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return "m";
    if (target.classList.contains("l")) return "l";
    if (target.classList.contains("r")) return "r";
    return "m";
  };

  const handleScrub = (event: React.PointerEvent<HTMLDivElement>) => {
    // .clip 自行处理拖拽；.label 现在是行排序的拖拽把手，都不应触发播放头定位。
    if ((event.target as Element).closest?.(".clip, .label")) return;
    const element = event.currentTarget;
    const rect = element.getBoundingClientRect();
    setTime((event.clientX - rect.left + element.scrollLeft - LABEL_WIDTH) / pxPerSec);
  };

  /**
   * 顶在内容末尾的那一条，到底是什么、在哪儿 —— 点 ⚠ 提示就带你去。
   *
   * 只报名还不够：这类内容常常**在折叠的动作行里、在相机自己的轨道上，或干脆在可视区之外**，
   * 作者看着"内容到 12.0s"却在画面上找不到它，就只能干看着片长降不下来。
   */
  const locateContentEnd = () => {
    if (content.kind === "camera") selectCamera(content.owner);
    else selectObject(content.owner);
    selectItem(content.id);
    const target =
      document.getElementById(`clip-${content.id}`) ??
      document.querySelector(`[data-track="${content.owner}"]`);
    target?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  const handleClipMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const delta = (event.clientX - drag.originX) / pxPerSec;

    // 整队动作带：带内每条按同一个 delta 同步改写（保留成员之间已有的相对差异）。
    if (drag.band) {
      setActionTimes(
        drag.band.map((entry) => {
          if (drag.mode === "l") {
            return { id: entry.id, timeStart: entry.start + delta, timeEnd: entry.end };
          }
          if (drag.mode === "r") {
            return { id: entry.id, timeStart: entry.start, timeEnd: entry.end + delta };
          }
          return { id: entry.id, timeStart: entry.start + delta, timeEnd: entry.end + delta };
        }),
      );
      // 带子的两端同样会撞墙（store 逐条夹到 [0, duration]）—— 一并说出来。
      const lastEnd = drag.band.reduce((max, entry) => Math.max(max, entry.end), 0);
      const firstStart = drag.band.reduce((min, entry) => Math.min(min, entry.start), Infinity);
      if (drag.mode !== "l" && lastEnd + delta > state.duration + 1e-6) {
        setClampHint(overDurationHint(state.duration));
      } else if (drag.mode !== "r" && firstStart + delta < -1e-6) {
        setClampHint(BEFORE_ZERO_HINT);
      } else {
        setClampHint(null);
      }
      return;
    }
    if (!drag.item) return;

    const length = drag.end - drag.start;
    let nextStart = drag.start;
    let nextEnd = drag.end;

    if (drag.mode === "m") {
      nextStart = clamp(drag.start + delta, 0, state.duration - length);
      nextEnd = nextStart + length;
    } else if (drag.mode === "l") {
      nextStart = clamp(drag.start + delta, 0, drag.end - 0.1);
      nextEnd = drag.end;
    } else {
      nextStart = drag.start;
      nextEnd = clamp(drag.end + delta, drag.start + 0.1, state.duration);
    }

    // 撞到「片长」或「0」这两堵墙时说一句：`clamp` 是不吭声的，看起来就像拖不动。
    const hitEnd = drag.mode === "r" && drag.end + delta > state.duration + 1e-6;
    const hitPushed = drag.mode === "m" && drag.start + delta > state.duration - length + 1e-6;
    const hitStart = drag.mode !== "r" && drag.start + delta < -1e-6;
    if (hitEnd || hitPushed) setClampHint(overDurationHint(state.duration));
    else if (hitStart) setClampHint(BEFORE_ZERO_HINT);
    else setClampHint(null);

    // 分层对象的段：时间轴给的是**导演时间**，写回时要换算回**层内时间**
    //（段的窗口住在层内轴上）。不换算的话，在 0.05x 层上拖 1px 会写进 20 倍的层内时间，
    // 表现为「拖不动 / 一拖就飞出去」。
    if (drag.item.kind === "segment") {
      const owner = state.objects.find((o) => o.id === drag.item!.track);
      const layer = findStratum(state, owner?.stratumId);
      if (layer) {
        setSegmentTime(
          drag.item.source,
          directorTimeToLocalFor(state, owner, nextStart),
          directorTimeToLocalFor(state, owner, nextEnd),
        );
      } else {
        setSegmentTime(drag.item.source, nextStart, nextEnd);
      }
    } else if (drag.item.kind === "constraint") {
      setConstraintTime(drag.item.source, nextStart, nextEnd);
    } else if (drag.item.kind === "action") {
      setActionTime(drag.item.source, nextStart, nextEnd);
    } else {
      setCameraMoveTime(drag.item.source, nextStart, nextEnd);
    }
  };

  const renderClip = (item: TimelineItem) => {
    const range = itemRange(state, item);
    if (!range) return null;
    const segment =
      item.kind === "segment" ? state.segments.find((value) => value.id === item.source) : undefined;
    const spark =
      segment && range.end - range.start >= 0.9
        ? easeSpark(normalizeEase(segment.ease), segment.speedKeys)
        : undefined;
    /**
     * mini 弓形 + 离地底纹（Phase 7 §12）：只有"这一段真的离过地"才画。
     * 判据与画面同源 —— `flightProfileOf` 走 `pathHeightAt − standingHeightFor`，
     * planar / 无弧线时返回 null，于是时间轴与扩展前逐像素一致。
     *
     * 注意：这里**不能**用 useMemo —— `renderClip` 会被 map 调用，Hook 数量随片段数变。
     * 采样本身很轻（17 次纯函数求值），且只在带移动段的行上跑。
     */
    const flight = segment ? flightProfileOfFor(state, segment.object, range) : null;
    const clipWidth = Math.max(28, (range.end - range.start) * pxPerSec);
    // 路径转折点在该片段上的到达时刻：用于把关键帧画在片段条上。
    const keyframes = segment ? waypointKeyframes(segment) : [];
    // 相机片段：其 CameraMove 的通道关键帧，画成可增删拖拽的刻度。
    const move = item.kind === "camera" ? state.cameraMoves.find((value) => value.id === item.source) : undefined;
    const moveKeys = move?.keys ?? [];
    const moveSpan = range.end - range.start || 1;

    return (
      <div
        key={item.id}
        // 每条片段带一个可寻址 id：`⚠ 内容到 Xs` 的「定位」要能滚到**具体这一条** ——
        // 它常在折叠的动作行里、或相机自己的轨道上，靠肉眼翻等于没有。
        id={`clip-${item.source}`}
        className={`clip ${item.kind} ${selectedItem === item.source ? "sel" : ""}`}
        style={{
          left: range.start * pxPerSec,
          width: Math.max(28, (range.end - range.start) * pxPerSec),
          backgroundImage: spark,
          backgroundRepeat: spark ? "no-repeat" : undefined,
          backgroundPosition: spark ? "right 4px center" : undefined,
          backgroundSize: spark ? "38px 12px" : undefined,
        }}
        onPointerDown={(event) => {
          event.stopPropagation();
          // 顺序要紧：先选归属对象 / 相机，再选片段。
          // store 的「互斥选择」订阅只保留最后被设置生效的那一轴（见 directorStore 末尾），
          // 若先 selectItem 再 selectObject，刚设进去的片段选中会被随后的对象选中清掉，
          // 表现就是点 segment / action 永远选不中（无高亮、Inspector 也打不开）。
          if (item.kind === "camera") selectCamera(item.track);
          else selectObject(item.track);
          selectItem(item.source);
          const mode = dragModeOf(event);
          dragRef.current = {
            item,
            start: range.start,
            end: range.end,
            originX: event.clientX,
            mode,
          };
          (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
        }}
        onPointerMove={handleClipMove}
        onPointerUp={() => {
          dragRef.current = null;
          setClampHint(null);
        }}
        onDoubleClick={(event) => {
          // 双击相机片段空白处：在该时刻插入一个空关键帧。
          if (item.kind !== "camera" || !move) return;
          const rect = event.currentTarget.getBoundingClientRect();
          const t = clamp((event.clientX - rect.left) / pxPerSec / moveSpan, 0, 1);
          addCameraKey(item.source, t);
        }}
      >
        {/* 离地底纹（Phase 7 §12）：铺在片段底层，盖住才会遮住标签文字。 */}
        {flight && (
          <span
            className="flight-stripe"
            title={`离地弧线 · 峰值 ${flight.peak.toFixed(2)}m（起跳 / 落差，见 02-跳跃与攀爬）`}
          />
        )}
        {item.label}
        {/* mini 弓形：离地量的时间曲线，贴在片段底边。 */}
        {flight && (
          <span
            className="flight-arc"
            style={{ backgroundImage: arcSpark(flight.lifts, flight.peak) }}
          />
        )}
        {/*
          mini 弓形顶点拖拽把手（Phase 7 §12）：
          只在「这段真的离过地 + 是抛物线弧线 + 该片段被选中」时出现，避免满屏把手、也避免误拖。
          拖动 = 改 arc.apex（作者旋钮）。把手自身 pointer-events:auto 且 stopPropagation，
          不会触发片段整条拖动（clip.onPointerDown 设 dragRef）。apex 改写走专用 action，
          不动作者 ease、不读 state、不每帧重算离地曲线。
        */}
        {flight && segment?.arc?.mode === "parabola" && selectedItem === item.source && (
          <span
            className="flight-arc-handle"
            title={`拖拽改跳跃高度 · apex = ${(segment?.arc?.apex ?? 0).toFixed(2)}m`}
            onPointerDown={(event) => {
              event.stopPropagation();
              event.preventDefault();
              const originApex = segment?.arc?.apex ?? flight.peak;
              apexDragRef.current = {
                segmentId: segment?.id ?? "",
                originY: event.clientY,
                originApex,
              };
              (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
            }}
            onPointerMove={(event) => {
              const drag = apexDragRef.current;
              if (!drag || drag.segmentId !== segment.id) return;
              // 弓形本身占 clip 底边 10px：以它为基准把像素位移换算成米。
              const metersPerPx = drag.originApex / 10;
              const nextApex = Math.max(0, drag.originApex + (drag.originY - event.clientY) * metersPerPx);
              setSegmentArcApex(drag.segmentId, nextApex);
            }}
            onPointerUp={() => {
              apexDragRef.current = null;
            }}
          />
        )}
        {moveKeys.map((key, index) => (
          <span
            key={key.id}
            className={`kf-key${keyHasChannels(key) ? " has" : ""}${selectedKeyId === key.id ? " sel" : ""}`}
            style={{ left: clamp(key.t * moveSpan * pxPerSec, 0, clipWidth) }}
            title={`关键帧 #${index + 1} · ${(range.start + key.t * moveSpan).toFixed(2)}s${
              keyHasChannels(key) ? "" : "（空帧）"
            } · 拖动改时刻 · 右键删除`}
            onPointerDown={(event) => {
              event.stopPropagation();
              // 三层选中：归属相机 → 片段 → 该关键帧（顺序同 wp-key，详见 clip 注释）。
              selectCamera(item.track);
              selectItem(item.source);
              selectCameraKey(key.id);
              setTime(range.start + key.t * moveSpan);
              keyDragRef.current = {
                moveId: item.source,
                keyId: key.id,
                startT: key.t,
                originX: event.clientX,
                span: moveSpan,
              };
              (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
            }}
            onPointerMove={(event) => {
              const drag = keyDragRef.current;
              if (!drag || drag.keyId !== key.id) return;
              const nextT = clamp(
                drag.startT + (event.clientX - drag.originX) / pxPerSec / drag.span,
                0,
                1,
              );
              updateCameraKey(drag.moveId, drag.keyId, { t: nextT });
              setTime(range.start + nextT * moveSpan);
            }}
            onPointerUp={() => {
              keyDragRef.current = null;
            }}
            onDoubleClick={(event) => event.stopPropagation()}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              deleteCameraKey(item.source, key.id);
              if (selectedKeyId === key.id) selectCameraKey(null);
            }}
          />
        ))}
        {keyframes.map((keyframe) => (
          <span
            key={keyframe.id}
            className={`wp-key${keyframe.shape === "ARC" ? " is-arc" : ""}${
              selectedPoint === keyframe.id ? " sel" : ""
            }`}
            style={{ left: clamp((keyframe.time - range.start) * pxPerSec, 0, clipWidth) }}
            title={`转折点 #${keyframe.index + 1}${
              keyframe.shape === "ARC" ? "（曲线）" : ""
            } · ${keyframe.time.toFixed(2)}s（点击选中）`}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => {
              // 与画布保持一致的三层选中：归属对象 → 片段 → 该转折点。
              // 顺序不能反，详见本函数 clip 自身的 onPointerDown 注释。
              selectObject(item.track);
              selectItem(item.source);
              selectPoint(keyframe.id);
            }}
          />
        ))}
        <span className="handle l" />
        <span className="handle r" />
      </div>
    );
  };

  /**
   * 整队动作带：一条带子代表整队全体成员的动作，拖动即整队同步。
   * 这样队员的动作不会因为「不单独成行」而变成看不见、改不动的隐形内容。
   */
  const renderTeamActionBand = (band: TeamActionBand) => {
    const active = band.entries.some((entry) => entry.id === selectedItem);
    const over = band.end > state.duration + 1e-6;
    return (
      <div
        key={band.id}
        className={`clip action team-band${active ? " sel" : ""}${over ? " over" : ""}`}
        style={{
          left: band.start * pxPerSec,
          width: Math.max(28, (band.end - band.start) * pxPerSec),
        }}
        title={`整队动作 ×${band.entries.length}：整队共用一条动作时间轴，拖动即全体同步${
          over ? "；右端已越过片长，超出部分不参与播放 / 导出" : ""
        }`}
        onPointerDown={(event) => {
          event.stopPropagation();
          selectObject(band.anchorId);
          selectItem(band.entries[0].id);
          dragRef.current = {
            item: null,
            band: band.entries,
            start: band.start,
            end: band.end,
            originX: event.clientX,
            mode: dragModeOf(event),
          };
          (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
        }}
        onPointerMove={handleClipMove}
        onPointerUp={() => {
          dragRef.current = null;
          setClampHint(null);
        }}
      >
        整队动作 ×{band.entries.length}
        <span className="handle l" />
        <span className="handle r" />
      </div>
    );
  };

  return (
    <div className="timeline">
      <div className="tlbar">
        <TimelineReadout />
        {/* 场景最大时长：成片导出与时间轴刻度都以此为基准。置于时间轴顶栏右上角，便于随时调整。 */}
        <label
          className={`dur-field${overflow ? " is-overflow" : ""}`}
          title="成片长度（秒）：导出与时间轴刻度以此为准。调小不会删除片段，只是超出部分不参与播放 / 导出。"
        >
          <span className="lab">Scene Duration (s)</span>
          <input
            type="number"
            min={1}
            max={600}
            step={0.5}
            value={durDraft ?? state.duration}
            onChange={(event) => setDurDraft(event.target.value)}
            onBlur={(event) => {
              const next = Number(event.target.value);
              if (Number.isFinite(next)) setDuration(next);
              setDurDraft(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
              if (event.key === "Escape") setDurDraft(null);
            }}
          />
        </label>
        {/* 片长调得比内容短时明确告知：超出部分只是不出片，片段仍在。
            提示里必须**带上是谁**（见 `contentEndCause`）：顶在末尾的四类不一定都在视野里，
            只说一个数字的话，作者会对着"内容到 12s"找不到那 12s 在哪。
            所以主按钮是「定位」（带你去那一条），「对齐片长」另给一个 —— 它的方向是把片长
            拉回去，与"我想缩短片长"正好相反，不该占据主按钮的位置。 */}
        {overflow ? (
          <>
            <button
              type="button"
              className="dur-warn"
              title={`顶在内容末尾的是「${content.owner}」的${CONTENT_KIND_LABEL[content.kind]}「${content.label}」（到 ${contentEnd.toFixed(1)}s）。点击选中它并滚到它所在的行`}
              onClick={locateContentEnd}
            >
              ⚠ 内容到 {contentEnd.toFixed(1)}s（{content.owner} · {CONTENT_KIND_LABEL[content.kind]}）· 定位
            </button>
            <button
              type="button"
              className="dur-warn"
              title={`把片长设到 ${alignEnd}s：超出的部分不参与播放 / 导出，片段不会被删除`}
              onClick={() => setDuration(alignEnd)}
            >
              对齐片长 {alignEnd}s
            </button>
          </>
        ) : null}
        {clampHint ? (
          <span className="dur-warn as-note" title="拖到的时刻超出片长，已停在片长上">
            {clampHint}
          </span>
        ) : null}
      </div>
      <div className="scroll" id="scroll" ref={scrollRef} onPointerDown={handleScrub}>
        <div className="ruler" id="ruler">
          {/* 刻度画到「比例基准」为止：内容超出片长时，多出来的刻度让溢出时段也有参照。 */}
          {Array.from({ length: Math.floor(scaleEnd) + 1 }, (_, index) => (
            <div
              key={index}
              className={`tick${index > state.duration ? " over" : ""}`}
              style={{ left: index * pxPerSec }}
            >
              {index}s
            </div>
          ))}
        </div>
        <Playhead pxPerSec={pxPerSec} />
        <div className="tracks" id="tracks">
          {/* 时间层轨道（子弹时间 A 方案）：只在该层真的不是 1x 时出现。
              一行一条，画出**流速曲线**（斜坡折线）与"此刻"的活动指针 ——
              导演能直接看见"哪一段时间世界在慢"，而不是去 Inspector 里脑补。 */}
          {strata
            .filter((s) => slowStrata({ ...state, strata: [s] }).length > 0)
            .map((s) => (
              <StratumLane key={s.id} stratum={s} pxPerSec={pxPerSec} scaleEnd={scaleEnd} />
            ))}
          {state.objects
            .filter((object) => object.role === "agent" || items.some((item) => item.track === object.id))
            .map((object) => {
              // 团队成员不单独成行；遍历到锚点（队首）时渲染「整队」那一行。
              const team = teamGroups.find((g) => g.members[0] === object.id);
              if (teamMemberIds.has(object.id) && !team) return null;
              if (team) {
                const teamCollapsed = collapsed.has(team.id);
                const anchorId = team.members[0];
                const band = teamActionBands.get(team.id);
                return (
                  <Fragment key={team.id}>
                    <div className="row asset-node group-node" data-track={team.id}>
                      <div
                        className="label asset-label"
                        title={`团队 · ${team.name}（${team.members.length} 人，整队共用一条路线）`}
                      >
                        <button
                          type="button"
                          className="caret"
                          title={teamCollapsed ? "展开动作" : "收起动作"}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={() => toggleCollapse(team.id)}
                        >
                          {teamCollapsed ? "▸" : "▾"}
                        </button>
                        <span className="node-dot" style={{ background: team.color }} />
                        <span className="node-name">
                          👥 {team.name} ×{team.members.length}
                        </span>
                      </div>
                      {/* 整队路线 = 锚点（队首）那条路径上的片段。 */}
                      <div className="lane" data-track={anchorId}>
                        {items
                          .filter((item) => item.track === anchorId && item.kind !== "action")
                          .map(renderClip)}
                      </div>
                      <button
                        type="button"
                        className="add-leg"
                        title="为整队添加一段 MOVE（写在队首路线上）"
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={() => addSegment(anchorId)}
                      >
                        ＋
                      </button>
                    </div>
                    {!teamCollapsed ? (
                      <div className="row action-row action-node">
                        <div className="label act-label" title={`${team.name} 动作`}>
                          <span className="connector">↳</span>
                          <span>动作</span>
                        </div>
                        {/* 整队动作带：全体成员的动作合成一条（原来只渲染队首，队员片段是隐形的）。 */}
                        <div className="lane" data-track={anchorId}>
                          {band ? renderTeamActionBand(band) : null}
                        </div>
                        <button
                          type="button"
                          className="add-leg"
                          title="为队首添加动作片段"
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={() => addAction(anchorId)}
                        >
                          ＋A
                        </button>
                      </div>
                    ) : null}
                  </Fragment>
                );
              }
              const isCollapsed = collapsed.has(object.id);
              const noun = assetNoun(object.category);
              return (
                <Fragment key={object.id}>
                  {/* 资产（父节点）：运动轨道即资产自身的路径 / 约束。 */}
                  <div
                    className={`row asset-node ${dragRowId === object.id ? "row-dragging" : ""}`}
                    // 「⚠ 内容到 Xs · 定位」的落点：片段没渲染出来（行折叠 / 在可视区外）时
                    // 至少把这一行滚进视野，不让提示点下去毫无反应。
                    data-track={object.id}
                  >
                    <div
                      className="label asset-label"
                      title={`${noun} · ${objectDisplayName(object)}${
                        object.name?.trim() ? `（${object.id}）` : ""
                      }`}
                      draggable
                      onDragStart={handleRowDragStart(object.id)}
                      onDragOver={handleRowDragOver(object.id)}
                      onDragEnd={handleRowDragEnd}
                    >
                      <button
                        type="button"
                        className="caret"
                        title={isCollapsed ? "展开动作" : "收起动作"}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={() => toggleCollapse(object.id)}
                      >
                        {isCollapsed ? "▸" : "▾"}
                      </button>
                      <span className="node-dot" style={{ background: object.color }} />
                      <span className="node-name">{noun} {objectDisplayName(object)}</span>
                    </div>
                    {/* 运动轨道：只放 MOVE / Constraint，动作片段单独一行避免重叠。 */}
                    <div className="lane" data-track={object.id}>
                      {items
                        .filter((item) => item.track === object.id && item.kind !== "action")
                        .map(renderClip)}
                    </div>
                    <button
                      type="button"
                      className="add-leg"
                      title="Add leg (append a new MOVE segment anchored to the last leg's end)"
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={() => addSegment(object.id)}
                    >
                      ＋
                    </button>
                  </div>
                  {/* 动作轨道（子节点）：仅 human 类资产有，强绑定于上方资产。 */}
                  {object.category === "human" && !isCollapsed ? (
                    <div className="row action-row action-node">
                      <div className="label act-label" title={`${object.id} 动作`}>
                        <span className="connector">↳</span>
                        <span>动作</span>
                      </div>
                      <div className="lane" data-track={object.id}>
                        {items
                          .filter((item) => item.track === object.id && item.kind === "action")
                          .map(renderClip)}
                      </div>
                      <button
                        type="button"
                        className="add-leg"
                        title="Add action clip (pose / gesture / gait)"
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={() => addAction(object.id)}
                      >
                        ＋A
                      </button>
                    </div>
                  ) : null}
                </Fragment>
              );
            })}

          {state.cameras.map((camera) => (
            <div key={camera.id} className="row camera-row">
              <div className="label cam-label" title={camera.name}>
                <span className="dot" style={{ background: camera.color }} />
                {camEditingId === camera.id ? (
                  <input
                    className="cam-rename"
                    autoFocus
                    value={camDraft}
                    onChange={(event) => setCamDraft(event.target.value)}
                    onBlur={commitCamRename}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") commitCamRename();
                      else if (event.key === "Escape") setCamEditingId(null);
                    }}
                    onPointerDown={(event) => event.stopPropagation()}
                  />
                ) : (
                  <span
                    className="track-name"
                    onDoubleClick={() => startCamRename(camera.id, camera.name)}
                    title="双击改名"
                  >
                    {camera.name}
                  </span>
                )}
              </div>
              <div className="lane" data-track={camera.id}>
                {items.filter((item) => item.track === camera.id).map(renderClip)}
                {state.cameraJunctions
                  .filter((junction) => {
                    const prevMove = state.cameraMoves.find((move) => move.id === junction.prevMove);
                    const nextMove = state.cameraMoves.find((move) => move.id === junction.nextMove);
                    return (
                      prevMove &&
                      nextMove &&
                      prevMove.camera === camera.id &&
                      nextMove.camera === camera.id
                    );
                  })
                  .map((junction) => {
                    const prevMove = state.cameraMoves.find((move) => move.id === junction.prevMove)!;
                    const boundary = prevMove.timeEnd;
                    const color =
                      junction.mode === "cut" ? "#ff7b91" : junction.mode === "smooth" ? "#67a7ff" : "#f0a35a";
                    const glyph = junction.mode === "cut" ? "✕" : junction.mode === "smooth" ? "◉" : "■";
                    return (
                      <div
                        key={junction.id}
                        className="cam-junction"
                        style={{ left: boundary * pxPerSec, borderColor: color, color }}
                        title={`Camera junction: ${junction.mode} — click to cycle stop/smooth/cut`}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={() => {
                          const order: HandoffMode[] = ["stop", "smooth", "cut"];
                          setCameraJunctionMode(junction.id, order[(order.indexOf(junction.mode) + 1) % order.length]);
                        }}
                      >
                        {glyph}
                      </div>
                    );
                  })}
              </div>
              <button
                type="button"
                className="add-leg"
                title="Add move (append a new CameraMove on this camera's track)"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => addCameraMove(camera.id, camera.motion)}
              >
                ＋
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
