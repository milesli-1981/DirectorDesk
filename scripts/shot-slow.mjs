/** 最小场景的可视化验证：正常期 vs 冻结期，各拍几帧。 */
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
page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); });

async function shot(name) {
  try {
    await page.screenshot({ path: resolve(outDir, name), timeout: 60000, animations: "disabled" });
  } catch (e) {
    console.log("  (截图跳过 " + name + ": " + (e instanceof Error ? e.message.split("\n")[0] : e) + ")");
  }
}
const api = (body) => page.evaluate((src) => {
  const st = window.__directorStore?.getState?.();
  if (!st) return { error: "no-store" };
  return { value: new Function("st", src)(st) };
}, body);

await page.goto(url, { waitUntil: "networkidle" });
await page.waitForTimeout(2500);
page.on("dialog", (d) => d.accept());

const TAB = ".scene-tabs .tabs .tab";
const n = await page.locator(TAB).count();
let ok = false;
for (let i = 0; i < Math.max(1, n); i += 1) {
  const tab = page.locator(TAB).nth(i);
  if (!(await tab.count())) continue;
  await tab.click();
  await page.waitForTimeout(800);
  const has = await api("return (st.state.objects ?? []).some(o => o.id === 'RUNNER');");
  if (has.value === true) { ok = true; break; }
}
if (!ok) { console.log("!! 没找到「慢动作环绕」场景 —— 先跑 npm run gen:slow"); await browser.close(); process.exit(1); }

const info = await api("return { obj: st.state.objects.length, cam: st.state.cameras.length, moves: st.state.cameraMoves.length, ts: st.state.timeScale };");
console.log("场景: " + JSON.stringify(info.value ?? info.error));

// 正常期（跟随）：1.0s / 1.9s
// 冻结期（环绕）：2.5s / 4.5s / 6.5s / 8.4s
const plan = [
  { t: 1.0, tag: "normal-1.0s" },
  { t: 1.9, tag: "normal-1.9s" },
  { t: 2.5, tag: "freeze-2.5s" },
  { t: 4.5, tag: "freeze-4.5s" },
  { t: 6.5, tag: "freeze-6.5s" },
  { t: 8.4, tag: "freeze-8.4s" },
];
for (const p of plan) {
  await api("st.setViewMode('camera'); st.setActiveCamera('CAM_MAIN'); st.setTime(" + p.t + "); return 1;");
  await page.waitForTimeout(600);
  await shot("slow-" + p.tag + ".png");
  const pos = await api("const q = window.__directorStore.getState(); const o = q.state.objects[0]; return { x: null };");
  console.log("  ok " + p.tag);
}
console.log("\n报错 " + errors.length + " 条");
for (const e of [...new Set(errors)].slice(0, 5)) console.log("   " + e.slice(0, 160));
console.log("输出: " + outDir);
await browser.close();
