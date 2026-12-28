/**
 * 生成 `scene_examples/子弹时间.json`。
 *
 * 跑法：npm run -s gen:bullet
 *
 * 这个场景要证明的是一句话：
 *
 * > **世界的时间被冻住，但相机还在自由移动。**
 *
 * 所以自检的重点不是"内容有没有落在片长内"，而是那几条**结构性**不变量：
 * ① 世界（所有 agent）都挂在慢层上；
 * ② 全局 `timeScale` 必须是 1 —— 否则摄影机也跟着慢，"相机自由运动"就不成立；
 * ③ 运镜必须与冻结窗口**重叠** —— 否则画面退化成"冻住的静帧"。
 *
 * 任何一条破了，这个 demo 就不再是子弹时间，只是一个慢镜头。
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import buildScene, { AT, PRESET } from "./bulletScene.ts";
import { BULLET_TIME_PRESETS } from "../src/engine/bulletTime.ts";
import { normalizeStratum, stratumRateAt } from "../src/engine/timeMap.ts";
import { objectPosition } from "../src/engine/solver.ts";
import type { TimeStratum } from "../src/domain/schema.ts";
import { contentEndCause, contentEndTime } from "../src/engine/timeline.ts";

const scene = buildScene();
const problems: string[] = [];

// ── 结构不变量 ①：世界必须整体挂在慢层上 ──────────────────────────────
// 人物必须在慢层，否则"世界冻住"退化成"只有子弹慢"，那不是子弹时间。
// 相机不能有 stratumId —— `CameraObject` 没这个字段，编译期就保证了。
const world = scene.objects.filter((o) => o.role !== "set");
const sets = scene.objects.filter((o) => o.role === "set");
const onLayer = world.filter((o) => o.stratumId === "BULLET_TIME");
if (onLayer.length !== world.length) {
  problems.push(
    `只有 ${onLayer.length}/${world.length} 个世界对象挂在慢层上：` +
      world
        .filter((o) => o.stratumId !== "BULLET_TIME")
        .map((o) => o.id)
        .join(", "),
  );
}
if (scene.cameras.some((c) => "stratumId" in c && c.stratumId)) {
  problems.push("相机挂上了慢层 —— 摄影机必须留在导演时间，否则「相机自由运动」不成立");
}

// ── 结构不变量 ②：全局总闸必须是 1 ────────────────────────────────────
if ((scene.timeScale ?? 1) !== 1) {
  problems.push(`timeScale = ${scene.timeScale}，应为 1：全局总闸会让摄影机一起变慢`);
}

// ── 冻结窗口要够长，相机才有时间自由运动 ────────────────────────────────
// 冻结窗口**从斜坡表里读**，不要用 `bulletTimeDirectorSpan` 反推 ——
// 反推走的是 `flightSeconds` 那条老路径，而示例场景是用 `freezeSeconds` 显式指定的，
// 两者会算出不同的数（实测反推只得到 3.57s，真实值是 8s）。
if (!scene.strata?.length) {
  problems.push("场景没有时间层 —— 世界不会被冻结");
}
const stratum = normalizeStratum(scene.strata?.[0] as TimeStratum);
const ramps = stratum.ramps ?? [];
const freezeStart = ramps[0]?.timeStart ?? 0;
const freezeEnd = ramps[ramps.length - 1]?.timeStart ?? scene.duration;
const span = { start: freezeStart, end: freezeEnd };
const freezeSeconds = span.end - span.start;
if (freezeSeconds < 6) {
  problems.push(
    `冻结期只有 ${freezeSeconds.toFixed(2)}s，太短，相机来不及运动（这一版至少要 6s）`,
  );
}

// ── 结构不变量 ⑤：段必须在冻结结束时**恰好**走完 ────────────────────
// 不加这条会漏掉一个很具体的坑：按 `FREEZE_SECONDS × 0.05` 估层内窗口会得到 0.4，
// 而真实值是 0.25（缓入斜坡期间层内时间跑得快，0.15→0.27s 就吃掉 0.197 层内秒）。
// 后果是子弹在导演 4.3s 就飞完了，后面 3.7 秒的冻结期画面里一颗子弹都没有。
for (const seg of scene.segments) {
  if (seg.timeEnd <= 1e-6) continue;
  const atFreezeEnd = objectPosition(scene, seg.object, freezeEnd);
  const from = { x: seg.startX, z: seg.startZ };
  const goal = { x: seg.endX, z: seg.endZ };
  const remainToGoal = Math.hypot(goal.x - atFreezeEnd.x, goal.z - atFreezeEnd.z);
  const total = Math.hypot(goal.x - from.x, goal.z - from.z);
  // 冻结结束时至少要走完 95% 的行程（末段有缓动，差一点是正常的）。
  if (total > 1e-6 && remainToGoal / total > 0.05) {
    problems.push(
      `${seg.id} 在冻结结束（${freezeEnd.toFixed(2)}s）时只走完 ` +
        `${(((total - remainToGoal) / total) * 100).toFixed(0)}%，还剩 ${remainToGoal.toFixed(2)}m —— ` +
        "段窗口应等于冻结期在层内轴上的实际长度",
    );
  }
}

// ── 结构不变量 ④：段窗口按「现实速度」填，而不是照抄冻结窗口 ──────────
// 人物段若照抄子弹的 0.4 层内秒跑 9m，层内速度就是 14.5 m/s（正常跑速 3.2 的 4.5 倍），
// 于是世界里人物以 0.72 m/s 走完全程 —— 那不是冻结，是个慢镜头。
// 这里反推「层内速度」并要求它落在合理区间（人 1~6 m/s、子弹 5~60 m/s）。
{
  const RUN_SPEED = 3.2;
  for (const seg of scene.segments) {
    const owner = scene.objects.find((o) => o.id === seg.object);
    if (!owner || owner.role === "set") continue;
    const spanX = Math.hypot(seg.endX - seg.startX, seg.endZ - seg.startZ);
    const localSpan = seg.timeEnd - seg.timeStart;
    if (localSpan <= 1e-6 || spanX <= 1e-6) continue;
    const localSpeed = spanX / localSpan;
    const isBullet = owner.category === "projectile";
    const lo = isBullet ? 5 : 1;
    const hi = isBullet ? 60 : 6;
    if (localSpeed < lo || localSpeed > hi) {
      problems.push(
        `${seg.id}（${owner.name}）层内速度 ${localSpeed.toFixed(1)} m/s 不在 [${lo}, ${hi}] —— ` +
          "段窗口要按现实速度算，照抄别的段的层内时长会让世界看起来只是慢放",
      );
    }
  }
}

// ── 结构不变量 ③：运镜必须与冻结窗口重叠 ───────────────────────────────
// 这是本 demo 的关键一条：运镜若只在冻结之前或之后动，画面就退化成"冻住的静帧"。
for (const move of scene.cameraMoves) {
  if (move.type === "STATIC") continue; // 对照机位故意不动
  if (move.timeStart > span.start + 0.3) {
    problems.push(
      `${move.id} 到 ${move.timeStart}s 才开始，此时世界已冻住 —— 相机运动必须与冻结窗口重叠`,
    );
  }
  if (move.timeEnd < span.end - 0.3) {
    problems.push(
      `${move.id} 在 ${move.timeEnd.toFixed(2)}s 就结束，冻结期还剩到 ${span.end.toFixed(2)}s`,
    );
  }
}

// ── 片长装得下 ─────────────────────────────────────────────────────────
const end = contentEndTime(scene);
const cause = contentEndCause(scene);
if (end > scene.duration + 1e-6) {
  problems.push(`片长 ${scene.duration}s 装不下内容末尾 ${end.toFixed(2)}s`);
}

if (problems.length) {
  console.error("✗ 自检未通过，不写盘：");
  for (const p of problems) console.error("   · " + p);
  process.exit(1);
}

const out = resolve(process.cwd(), "scene_examples/子弹时间.json");
writeFileSync(
  out,
  `${JSON.stringify(
    {
      manifest: {
        name: "子弹时间 Demo",
        order: [{ id: "SCN_BULLET", name: "子弹时间 · 世界冻结" }],
        activeSceneId: "SCN_BULLET",
      },
      scenes: { SCN_BULLET: scene },
    },
    null,
    2,
  )}\n`,
  "utf8",
);

const f2 = (v: number) => v.toFixed(2);
console.log(`✓ 已写出 ${out}`);
console.log(`  定义      世界冻结，相机自由运动`);
console.log(`  timeScale ${scene.timeScale}（必须是 1：摄影机不参与慢放）`);
console.log(`  慢层      ${stratum.id}  层基准 ${stratum.scale}x（常态），慢速只存在于斜坡之间`);
console.log(
  `  斜坡      ${stratum.ramps
    ?.map((r) => `${f2(r.timeStart)}→${f2(r.timeEnd)}s（${r.fromScale}x→${r.toScale}x）`)
    .join("  ")}`,
);
console.log(`  冻结窗口  ${f2(span.start)}s → ${f2(span.end)}s（${f2(freezeSeconds)}s）`);
console.log(`  世界流速  冻结期 ${stratumRateAt(stratum, (span.start + span.end) / 2).toFixed(3)}x`);
console.log(
  `  世界对象  ${onLayer.length}/${world.length} 个 agent 在慢层，另有 ${sets.length} 个 set 也标了层`,
);
console.log(`  相机      ${scene.cameras.length} 台，全部走导演时间：`);
for (const c of scene.cameras) {
  const m = scene.cameraMoves.find((x) => x.camera === c.id);
  const dur = m ? m.timeEnd - m.timeStart : 0;
  const detail =
    m?.type === "ORBIT"
      ? `环绕 ${m.orbitDeg}° / ${f2(dur)}s ≈ ${Math.round(m.orbitDeg / dur)}°/s`
      : m?.type === "CRANE"
        ? `升 ${m.craneHeight}m + 环绕 ${m.orbitDeg}°`
        : "静止（对照：证明拖影来自相机运动）";
  console.log(`    ${c.id.padEnd(10)} ${c.name.padEnd(20)} ${detail}`);
}
console.log(`  片长      ${scene.duration}s（内容末尾 ${f2(end)}s · ${cause.owner}）`);
console.log(
  `  段窗口    层内 0 → ${f2(PRESET.flightSeconds)}s ⇒ 导演时间上约 ${f2(
    PRESET.flightSeconds / 0.05,
  )}s`,
);
console.log(`  另可用预设 ${BULLET_TIME_PRESETS.map((p) => p.id).join(" / ")}`);