/**
 * 子弹时间的**接线压力测试**：不截图，只 hammering 状态切换并收集所有报错。
 *
 * 跑法：node scripts/stress-bullet.mjs [url]
 *
 * ## 为什么单独一个脚本，而不是把断言塞进 shot-bullet
 *
 * `shot-bullet` 走的是"顺利路径"（加载 → 切场景 → 切视图 → 拖播放头），
 * 它撞不到真正的风险点。这一轮用户报的是
 * `Uncaught TypeError: Cannot read properties of null (reading 'addEventListener')`
 * 抛在 r3f 的 `connect` / `onCreated` 里 —— 那是 **Canvas 生命周期**出问题：
 * `<canvas>` 元素已经不在了，r3f 却还在往上挂事件监听。
 *
 * 什么情况下会这样？本轮改动里恰好有三个候选触发面：
 * 1. `viewMode` 切换 ⇒ `CameraLook`（`EffectComposer`）整棵挂载 / 卸载；
 * 2. 切场景页 ⇒ `strata` 整个换掉；
 * 3. React StrictMode（本项目开着）下 effect 挂载→卸载→再挂载。
 *
 * 顺利路径一次都碰不到，所以必须反复切、反复刷新地锤。
 */
import { chromium } from "playwright";

const url = process.argv[2] ?? "http://localhost:4173/";

const browser = await chromium.launch({
  args: ["--enable-unsafe-swiftshader", "--use-gl=swiftshader"],
});

const problems = [];

/** 每次都开一个全新页面 —— 刷新路径和页面内切换路径是两种不同的风险。 */
async function newPage() {
  const page = await browser.newPage({ viewport: { width: 1680, height: 1000 } });
  page.on("pageerror", (e) => problems.push(`[pageerror] ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`[console] ${m.text()}`);
  });
  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForTimeout(2000);
  return page;
}

const store = (page, body) =>
  page.evaluate((src) => {
    const st = window.__directorStore?.getState?.();
    if (!st) return { error: "no-store" };
    // eslint-disable-next-line no-new-func
    return { value: new Function("st", src)(st) };
  }, body);

async function toBulletScene(page) {
  page.on("dialog", (d) => d.accept());
  const reset = page.locator(".scene-tabs .tab-reset");
  if (await reset.count()) {
    await reset.click();
    await page.waitForTimeout(1800);
  }
  const tab = page.locator(".scene-tabs >> text=子弹时间").first();
  if (await tab.count()) {
    await tab.click();
    await page.waitForTimeout(1200);
  }
}

// ──────────────────────────────────────────────────────── 1. 反复刷新
console.log("1) 连续刷新 3 次（Canvas 反复重建）");
for (let i = 0; i < 3; i += 1) {
  const page = await newPage();
  await page.waitForTimeout(800);
  await page.close();
}
console.log(`   完成，报错 ${problems.length} 条`);

// ──────────────────────────────────────────────────────── 2. 锤视图切换
console.log("2) Director ↔ Camera 来回切 12 次（挂载/卸载 EffectComposer）");
{
  const page = await newPage();
  await toBulletScene(page);
  const before = problems.length;
  for (let i = 0; i < 12; i += 1) {
    await store(page, `st.setViewMode("camera"); return 1;`);
    await page.waitForTimeout(260);
    await store(page, `st.setViewMode("director"); return 1;`);
    await page.waitForTimeout(260);
  }
  // 切完之后必须还能正常渲染一张（确认 composer 重建后没把画面搞坏）
  await store(page, `st.setViewMode("camera"); return 1;`);
  await page.waitForTimeout(600);
  const ok = await page.evaluate(() => {
    const c = document.querySelector("canvas");
    return Boolean(c && c.width > 0 && c.height > 0);
  });
  console.log(`   canvas 存活: ${ok}；本阶段新增报错 ${problems.length - before} 条`);
  await page.close();
}

// ──────────────────────────────────────────────────────── 3. 锤场景切换
console.log("3) 场景页来回切 10 次（strata 整层换掉）");
{
  const page = await newPage();
  await toBulletScene(page);
  const tabs = page.locator(".scene-tabs .tab-item, .scene-tabs [data-scene]");
  const n = Math.min(10, (await tabs.count()) * 3 || 1);
  const before = problems.length;
  for (let i = 0; i < n; i += 1) {
    const t = tabs.nth(i % Math.max(1, await tabs.count()));
    if (await t.count()) {
      await t.click();
      await page.waitForTimeout(320);
    }
  }
  console.log(`   本阶段新增报错 ${problems.length - before} 条`);
  await page.close();
}

// ──────────────────────────────────────────────────────── 4. 反复增删时间层
console.log("4) 反复加 / 删时间层与斜坡（走 store 的 undo 之外的裸改路径）");
{
  const page = await newPage();
  await toBulletScene(page);
  const before = problems.length;
  for (let i = 0; i < 6; i += 1) {
    // 注意：这里必须用普通字符串拼接，不能写成模板字符串 ——
    // `${...}` 会在 **Node 侧**先被求值，浏览器里的 `arg0` 根本不存在。
    const id = "TMP_" + i;
    await store(page, 'st.addStratum ? (st.addStratum({ id: "' + id + '" }), 1) : 0;');
    await page.waitForTimeout(180);
    await store(page, 'st.removeStratum ? (st.removeStratum("' + id + '"), 1) : 0;');
    await page.waitForTimeout(180);
  }
  // 时间层被删光后再来一遍：后期参数必须回到 1x（不能因为 rate 读不到而卡在糊）
  await store(page, `st.setTime(2.0); return 1;`);
  await page.waitForTimeout(500);
  const layerGone = await store(page, `return (st.state.strata ?? []).length;`);
  console.log(`   结束时层数: ${JSON.stringify(layerGone.value ?? layerGone.error)}；新增报错 ${problems.length - before} 条`);
  await page.close();
}

// ──────────────────────────────────────────────────────── 5. 时间轴乱拖
console.log("5) 播放状态下狂拖播放头（每帧重算位置 + 后期参数）");
{
  const page = await newPage();
  await toBulletScene(page);
  const before = problems.length;
  await store(page, `st.setViewMode("camera"); st.setPlaying(true); return 1;`);
  for (let t = 0; t < 6; t += 0.1) {
    await store(page, "st.setTime(" + t.toFixed(2) + "); return 1;");
    await page.waitForTimeout(45);
  }
  await store(page, `st.setPlaying(false); return 1;`);
  console.log(`   本阶段新增报错 ${problems.length - before} 条`);
  await page.close();
}

await browser.close();

const uniq = [...new Set(problems)];
console.log(`\n报错合计 ${problems.length} 条（去重 ${uniq.length} 条）`);
for (const p of uniq.slice(0, 12)) console.log("   ", p.slice(0, 220));
process.exit(uniq.length ? 1 : 0);
