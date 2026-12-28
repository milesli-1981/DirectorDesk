/**
 * 「子弹时间」示例的可视化冒烟：拍主镜在冻结期内的几个时刻 + 三机位对照。
 *
 * 跑法：node scripts/shot-bullet.mjs [url]
 *
 * ## 它证明什么
 *
 * > 世界的时间被冻住，但相机还在自由移动。
 *
 * check:3d 的 [40] 组已经用 objectPosition / solveCamera 的解算结果证明了
 * 人物 8 秒只走 0.80m、而相机走 24.51m。但那是数字 —— 数字对不等于画面对：
 * 相机解算出的位置能不能真的绕着人转、子弹有没有落在取景框里、拖影有没有出现在
 * 该出现的地方，只有真跑浏览器才看得见。
 *
 * 产出（写到 .shots/）：
 * - freeze-orbit-*.png  主镜在冻结期内的 5 帧（应能看出：视角在变、人物几乎没挪）
 * - compare-*.png      三台相机在同一时刻的对照
 */
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const url = process.argv[2] ?? "http://localhost:4173/";
const outDir = resolve(process.cwd(), ".shots");
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader", "--use-gl=swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
page.on("console", (m) => {
  if (m.type() === "error") errors.push("console: " + m.text());
});

async function shot(name) {
  try {
    await page.screenshot({ path: resolve(outDir, name), timeout: 60000, animations: "disabled" });
  } catch (e) {
    console.log("  (截图 " + name + " 跳过: " + (e instanceof Error ? e.message.split("\n")[0] : e) + ")");
  }
}

const api = (body) =>
  page.evaluate((src) => {
    const st = window.__directorStore?.getState?.();
    if (!st) return { error: "no-store" };
    return { value: new Function("st", src)(st) };
  }, body);

await page.goto(url, { waitUntil: "networkidle" });
await page.waitForTimeout(2500);

// 不点 ↺：那会把用户改过的示例页一起冲掉。
// 新场景页由 syncExamples 自动补建（缺失的 tab 会补建）。
page.on("dialog", (d) => d.accept());
const TAB = ".scene-tabs .tabs .tab";
const n = await page.locator(TAB).count();
let landed = null;
for (let i = 0; i < Math.max(1, n); i += 1) {
  const tab = page.locator(TAB).nth(i);
  if (!(await tab.count())) continue;
  await tab.click();
  await page.waitForTimeout(800);
  const has = await api("return (st.state.cameras ?? []).some(c => c.id === 'CAM_ORBIT');");
  if (has.value === true) {
    landed = true;
    break;
  }
}
if (!landed) {
  console.log("!! 没找到「子弹时间」场景 —— 先跑 npm run gen:bullet");
  await browser.close();
  process.exit(1);
}

const span = await api(`
  const s = st.state.strata[0];
  const ramps = s.ramps ?? [];
  return { start: ramps[0].timeStart, end: ramps[ramps.length - 1].timeStart, base: s.scale };
`);
const T0 = span.value.start;
const T1 = span.value.end;
console.log("冻结窗口 " + T0.toFixed(2) + "s → " + T1.toFixed(2) + "s（" + (T1 - T0).toFixed(2) + "s），流速 " + span.value.base + "x");
const world = await api("return st.state.objects.filter(o => o.stratumId).map(o => o.id);");
console.log("世界对象（挂慢层）: " + JSON.stringify(world.value ?? world.error));
console.log("全局 timeScale: " + (await api("return st.state.timeScale ?? 1;")).value + "（必须 1，摄影机不参与慢放）");

// 全部落在冻结窗口**内部**，避开缓入/缓出，这样看到的才是纯冻结态。
const times = [T0 + 0.4, T0 + 1.8, T0 + 3.4, T0 + 5.2, T1 - 0.3];
console.log("\n主镜 CAM_ORBIT 冻结期内采样 " + times.map((t) => t.toFixed(1) + "s").join(" / "));
for (const t of times) {
  await api("st.setViewMode('camera'); st.setActiveCamera('CAM_ORBIT'); st.setTime(" + t + "); return 1;");
  await page.waitForTimeout(650);
  await shot("freeze-orbit-" + t.toFixed(2) + ".png");
  console.log("  ok " + t.toFixed(2) + "s");
}

const tMid = (T0 + T1) / 2;
console.log("\n三机位对照 @ " + tMid.toFixed(2) + "s:");
for (const cam of ["CAM_ORBIT", "CAM_LOCK", "CAM_CRANE"]) {
  await api("st.setViewMode('camera'); st.setActiveCamera('" + cam + "'); st.setTime(" + tMid + "); return 1;");
  await page.waitForTimeout(700);
  await shot("compare-" + cam + ".png");
  console.log("  ok " + cam);
}

const lane = await api("return document.querySelector('.stratum-lane .rate-now span')?.textContent ?? '(无轨道)';");
console.log("\n时间层轨道实时读数: " + (lane.value ?? lane.error));

await browser.close();
const uniq = [...new Set(errors)];
console.log("\n报错合计 " + errors.length + " 条（去重 " + uniq.length + "）");
for (const e of uniq.slice(0, 6)) console.log("   " + e.slice(0, 180));
console.log("\n输出目录: " + outDir);
process.exit(uniq.length ? 1 : 0);
