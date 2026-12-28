import { Component, Suspense, useEffect, useMemo, useRef, type ReactNode } from "react";
import { useFrame } from "@react-three/fiber";
import { useAnimations, useGLTF } from "@react-three/drei";
import * as THREE from "three";
import { clone as cloneSkeleton } from "three/examples/jsm/utils/SkeletonUtils.js";
import { useDirectorStore } from "../state/directorStore";
import {
  actionPoseAt,
  airborneJointAngles,
  authorPoseActive,
  clipJointAngles,
  staticPoseWeight,
} from "../engine/actionPose";
import { findClip, NOMINAL_SPEED, type ModelConfig } from "../engine/modelConfig";
import { RUN_SPEED } from "../engine/locomotion";
import { torsoCompensation } from "../engine/stance";
import { objectLocalTime, stratumRateAt } from "../engine/timeMap";
import { JointName, Pose } from "../domain/schema";

/** 动作切换的交叉淡入时长（秒）。 */
const FADE = 0.25;
/**
 * 角色色的着色强度：向目标色插值，而不是直接相乘。
 * 相乘会把整体压暗（灰色模型尤其明显），插值则能保持亮度、只改变色相。
 */
const CHARACTER_TINT = 0.65;

/**
 * 关节名 → GLB 骨骼名候选（大小写无关、忽略 mixamorig 前缀）。
 * 仅用于在用户自定义关节时按名找到对应骨骼并叠加角度；
 * 找不到则跳过（不影响动画 clip 本身）。
 */
const JOINT_BONE_CANDIDATES: Record<JointName, string[]> = {
  root: ["hips", "pelvis", "hip"],
  spine: ["spine"],
  neck: ["neck"],
  shoulderL: ["leftshoulder", "leftarm", "leftupperarm"],
  elbowL: ["leftforearm", "leftelbow", "leftlowerarm"],
  shoulderR: ["rightshoulder", "rightarm", "rightupperarm"],
  elbowR: ["rightforearm", "rightelbow", "rightlowerarm"],
  hipL: ["leftupleg", "lefthip", "leftupperleg"],
  kneeL: ["leftleg", "leftknee", "leftlowerleg"],
  hipR: ["rightupleg", "righthip", "rightupperleg"],
  kneeR: ["rightleg", "rightknee", "rightlowerleg"],
};

function resolveBones(model: THREE.Object3D): Partial<Record<JointName, THREE.Bone>> {
  const found: Partial<Record<JointName, THREE.Bone>> = {};
  model.traverse((obj) => {
    const bone = obj as THREE.Bone;
    if (!(bone as unknown as { isBone?: boolean }).isBone) return;
    const name = bone.name.toLowerCase().replace(/^mixamorig/i, "");
    for (const joint of Object.keys(JOINT_BONE_CANDIDATES) as JointName[]) {
      if (found[joint]) continue;
      if (JOINT_BONE_CANDIDATES[joint].some((candidate) => name.includes(candidate))) {
        found[joint] = bone;
      }
    }
  });
  return found;
}

/**
 * GLB 骨骼人物：位置 / 朝向仍由 solver 驱动（单一数据源不变），
 * 这里只负责「身体怎么动」——按速度在 Idle / Walk / Run 之间混合，
 * 并在有姿态类动作片段（sit / wave …）时覆盖播放对应 clip。
 */
export function HumanoidGLB({
  objectId,
  height,
  speedRef,
  stanceRef,
  config,
  color,
}: {
  objectId: string;
  height: number;
  speedRef: { current: number };
  /** 父组件每帧写入的坡面姿态：用来把上半身反向转回竖直（见 `torsoCompensation`）。 */
  stanceRef?: { current: { pitch: number; roll: number } | null };
  config: ModelConfig;
  /** 角色颜色：用来区分不同演员（每个演员独立材质，互不串色）。 */
  color?: string;
}) {
  const rootRef = useRef<THREE.Group>(null);
  const { scene, animations } = useGLTF(config.url);
  // 每个演员需要独立骨骼，必须用 SkeletonUtils.clone（Object3D.clone 会共享骨骼）。
  // 材质同样要 clone：clone 出来的模型默认共享材质，直接改色会串色、还会污染 GLTF 缓存。
  const model = useMemo(() => {
    const cloned = cloneSkeleton(scene);
    cloned.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
      if (!material) return;
      mesh.material = Array.isArray(material)
        ? material.map((item) => item.clone())
        : material.clone();
    });
    return cloned;
  }, [scene]);

  // 记下材质原色，着色时基于原色计算——否则重复着色会不断累积、越叠越浓。
  const baseColors = useMemo(() => {
    const map = new Map<THREE.MeshStandardMaterial, THREE.Color>();
    model.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      for (const item of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        const material = item as THREE.MeshStandardMaterial;
        if (material?.color) map.set(material, material.color.clone());
      }
    });
    return map;
  }, [model]);

  useEffect(() => {
    if (!color) return;
    const tint = new THREE.Color(color);
    for (const [material, base] of baseColors) {
      material.color.copy(base).lerp(tint, CHARACTER_TINT);
    }
  }, [baseColors, color]);
  const { actions } = useAnimations(animations, rootRef);

  const names = useMemo(() => animations.map((clip) => clip.name), [animations]);
  const idleName = useMemo(() => findClip(names, config.clips.idle), [names, config]);
  const walkName = useMemo(() => findClip(names, config.clips.walk), [names, config]);
  const runName = useMemo(() => findClip(names, config.clips.run), [names, config]);
  // 解析各关节对应的骨骼（仅用于叠加用户自定义角度，找不到则该关节跳过）。
  const bones = useMemo(() => resolveBones(model), [model]);

  // 归一化到资产的 footprint 高度，并把脚底对齐到 y = 0。
  const { scale, offsetY } = useMemo(() => {
    const box = new THREE.Box3().setFromObject(scene);
    const h = box.max.y - box.min.y;
    const s = h > 0.001 ? height / h : 1;
    return { scale: s, offsetY: -box.min.y * s };
  }, [scene, height]);

  const overrideRef = useRef<string | null>(null);

  useEffect(() => {
    const base = [idleName, walkName, runName].filter((name): name is string => !!name);
    base.forEach((name) => {
      const action = actions[name];
      if (!action) return;
      action.reset().setLoop(THREE.LoopRepeat, Infinity).play();
      action.setEffectiveWeight(0);
    });
    return () => {
      base.forEach((name) => actions[name]?.stop());
    };
  }, [actions, idleName, walkName, runName]);

  useFrame(() => {
    const speed = speedRef.current;
    const { state, currentTime } = useDirectorStore.getState();
    const sample = actionPoseAt(state, objectId, currentTime);
    // 姿态类片段（手势 / 蹲 / 坐）的窗口判定也要用**层内时间**。
    // 直接拿 `currentTime` 比的话，慢层里这些片段会整条失效 —— 与 `actionPoseAt`
    // 里那处是同一个 bug 的两个出口（实测：进入慢动作后手势消失）。
    const objLocal = objectLocalTime(
      state,
      state.objects.find((o) => o.id === objectId),
      currentTime,
    );
    // 层内速度 = 世界速度 ÷ 该层的流速。慢动作里它仍是 3.2 m/s（跑），
    // 只是世界位移被压慢 —— 姿态判据要用它，不能用世界速度。
    const rate = stratumRateAt(
      state.strata?.find((s) => s.id === state.objects.find((o) => o.id === objectId)?.stratumId),
      currentTime,
    );
    const localSpeed = speed / Math.max(rate, 1e-3);

    /** kind → 本模型上**真实存在**的动画片段名。找不到 ⇒ undefined ⇒ 走关节角兜底。 */
    const clipForKind = (kind: string) => {
      const candidates = (config.clips.poses as Record<string, string[] | undefined>)[kind];
      return candidates ? findClip(names, candidates) : undefined;
    };

    // 关节叠加 = 静态基线（object.pose）+ 动作片段的关节角。
    // **与方块简模共用同一个出处**（`clipJointAngles`）—— 这里只做 GLB 特有的两件事：
    // ① 能映射到动画片段的 kind 由动画表达，不再重复叠一次关节角（会双重施加）；
    // ② 静态基线按速度衰减（见 staticPoseWeight）。
    const overrideJoints: Pose["joints"] = {};
    const addJoints = (source: Pose["joints"] | undefined | null) => {
      if (!source) return;
      for (const key of Object.keys(source) as JointName[]) {
        const v = source[key];
        if (!v) continue;
        const cur = overrideJoints[key] ?? [0, 0, 0];
        overrideJoints[key] = [cur[0] + v[0], cur[1] + v[1], cur[2] + v[2]];
      }
    };

    // 静态基线即 Inspector「Pose（静态基线姿势）」写入的 object.pose：方块简模 HumanoidRig
    // 一直有叠加，但 GLB 这边此前完全没读它 → 角色上 Pose 按钮无效。
    // 只对站定的角色生效：起步后随速度衰减到 0，让位给步态（见 staticPoseWeight）。
    // 用层内速度：慢动作里人在跑，不该被判成"站定"而把静态基线姿势叠回来。
    const sw = staticPoseWeight(localSpeed);
    if (sw > 0.001) {
      const baseline = state.objects.find((o) => o.id === objectId)?.pose?.joints;
      if (baseline) {
        const scaled: Pose["joints"] = {};
        for (const key of Object.keys(baseline) as JointName[]) {
          const v = baseline[key];
          if (v) scaled[key] = [v[0] * sw, v[1] * sw, v[2] * sw];
        }
        addJoints(scaled);
      }
    }

    // 姿态 / 手势类动作：**动画能映射就用动画**（覆盖步态，后出现的片段优先）；
    // 映射不到（sit / point / 自定义动作 / 换模型后缺项）→ **退回关节角**，
    // 保证"选了就有反应"，而且每个 kind 各不相同（不再都演同一段代理手势）。
    let override: string | null = null;
    for (const clip of state.actions ?? []) {
      if (clip.object !== objectId) continue;
      if (objLocal < clip.timeStart || objLocal > clip.timeEnd) continue;
      if (clip.kind === "walk" || clip.kind === "run") continue;
      const mapped = clipForKind(clip.kind);
      if (mapped) {
        override = mapped;
        // 这一段身体交给动画：只叠作者显式写的关节微调（clip.pose）。
        addJoints(clip.pose?.joints);
      } else {
        // 没有对应动画 → 关节角兜底（kind 预设 / 自定义动作库 + 渐入 + 振荡）。
        addJoints(clipJointAngles(state, clip, currentTime));
      }
    }

    // 离地兜底：与方块简模**同源同规则**（有作者姿态时让位）。少了它，GLB 角色跳跃时
    // 不收腿、攀爬时不举手 —— 而方块简模会，同一段动作两种身形两种姿势。
    if (!authorPoseActive(state, objectId, currentTime)) {
      addJoints(airborneJointAngles(state, objectId, currentTime));
    }

    // 覆盖切换：交叉淡入 / 淡出。
    if (override !== overrideRef.current) {
      const previous = overrideRef.current;
      overrideRef.current = override;
      const next = override ? actions[override] : undefined;
      if (next) {
        next.reset().setLoop(THREE.LoopRepeat, Infinity).play();
        next.setEffectiveWeight(1);
        const prev = previous ? actions[previous] : undefined;
        if (prev) next.crossFadeFrom(prev, FADE, false);
      } else {
        const prev = previous ? actions[previous] : undefined;
        if (prev) prev.fadeOut(FADE);
      }
    }

    // 步态权重：显式 walk / run 优先，否则按速度自动判定（低速走、高速跑）。
    //
    // **用层内速度**（`localSpeed`）而不是世界速度来判姿态。
    //
    // 「他在跑吗」是关于**运动状态**的问题，而运动状态活在层内时间里：慢动作里人的
    // 层内速度仍是 3.2 m/s（跑），只是世界位移变成 0.15x。拿世界速度去判会得到
    // "0.48 m/s ⇒ 走路/静止"，于是慢动作里人物的**姿态被降级**成 walk 或 idle ——
    // 那不是子弹时间，那是改变了运动状态。
    const isRun = sample.gait === "run" || (sample.gait === "auto" && localSpeed >= RUN_SPEED);
    let wIdle = 0;
    let wWalk = 0;
    let wRun = 0;
    if (localSpeed < 0.15) {
      wIdle = 1;
    } else if (isRun) {
      // 跑步权重随层内速度从 0 升到 1。**下界要夹到 0** —— 原来的写法
      // `Math.min(1, (speed - RUN_SPEED)/1.2 + 1)` 没有下界，慢动作下
      // `speed=0.48` 会算出 `t = -0.6` ⇒ `wRun` 为负、`wWalk = 1.6`，
      // 权重既不是 0 也不是 1，交叉淡入的结果是"跑姿被走姿压掉一部分"。
      const t = Math.max(0, Math.min(1, (localSpeed - RUN_SPEED) / 1.2 + 1));
      wRun = t;
      wWalk = 1 - t;
    } else {
      const t = Math.min(1, (localSpeed - 0.15) / (RUN_SPEED - 0.15));
      wIdle = 1 - t;
      wWalk = t;
    }

    const apply = (name: string | undefined, weight: number, nominal?: number) => {
      if (!name) return;
      const action = actions[name];
      if (!action) return;
      action.setEffectiveWeight(override ? 0 : weight);
      // 按实际速度缩放播放速率，减少脚底打滑。
      //
      // 这里用**世界速度** `speed`，而上面的步态权重用**层内速度** `localSpeed` ——
      // 两者刻意不同，别顺手"统一"：
      //
      // - 权重回答「他在跑吗」：那是关于**运动状态**的问题。运动状态活在层内时间里，
      //   慢动作里层内仍是 3.2 m/s，所以该保持 run 姿态。
      // - 播放速率回答「腿在画面里摆多快」：GLB 动画由 three.js 内部时钟驱动，而身体
      //   位置来自层内时间。要脚不打滑，腿的摆动频率必须与**世界位移**同速 ——
      //   用层内速度会让腿以 1x 摆动而身体以 0.15x 移动，反而滑得更厉害。
      if (nominal && !override) {
        action.setEffectiveTimeScale(THREE.MathUtils.clamp(speed / nominal, 0.6, 1.8));
      }
    };
    apply(idleName, wIdle);
    apply(walkName, wWalk, NOMINAL_SPEED.walk);
    apply(runName, wRun, NOMINAL_SPEED.run);

    // 坡面姿态补偿：整个 group 已按立足面法线倾了 pitch/roll —— 那是为了让**脚**贴在坡面上
    // （没有逐脚 IK，只能整体转）。这里把上半身（spine）反向转回竖直，于是「脚贴坡」与
    // 「人站直」同时成立。平地 pitch = roll = 0 ⇒ 补偿为 null，一根骨头都不动。
    const comp = torsoCompensation(stanceRef?.current);
    if (comp) {
      const cur = overrideJoints.spine ?? [0, 0, 0];
      overrideJoints.spine = [cur[0] + comp[0], cur[1] + comp[1], cur[2] + comp[2]];
    }

    // 把用户自定义关节角度叠加到动画之上（动画 mixer 每帧先复位骨骼，此处后于它执行）。
    for (const joint of Object.keys(overrideJoints) as JointName[]) {
      const bone = bones[joint];
      const v = overrideJoints[joint];
      if (!bone || !v) continue;
      bone.rotation.x += v[0];
      bone.rotation.y += v[1];
      bone.rotation.z += v[2];
    }
  });

  return (
    <group
      ref={rootRef}
      rotation={[0, ((config.facingFixDeg ?? 0) * Math.PI) / 180, 0]}
    >
      <group scale={scale} position={[0, offsetY, 0]}>
        <primitive object={model} />
      </group>
    </group>
  );
}

/** 模型缺失 / 加载失败时回退到方块简模，不影响其它功能。 */
export class ModelBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.warn("[model] GLB 加载失败，已回退到方块简模", error);
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export { Suspense as ModelSuspense };
