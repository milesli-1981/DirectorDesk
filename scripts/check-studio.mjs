import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { unzipSync, strFromU8 } from "fflate";

// Production bundle and local-service fixtures; no model or GPU service required.
const { chromium } = createRequire(new URL("../mcp-server/package.json", import.meta.url))("playwright");
const browser = await chromium.launch({
  executablePath: process.env.PREVIS_BROWSER || undefined,
  args: ["--enable-unsafe-swiftshader", "--use-gl=angle", "--use-angle=swiftshader"],
});
try {
  const page = await browser.newPage({ viewport: { width: 1150, height: 780 } });
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("http://localhost/**", route => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ path: resolve("dist", path.slice(1) || "index.html"),
      contentType: path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html" });
  });
  const script = "演员 甲 0 0\n演员 乙 2 0\n注视 甲 乙 0.2 2\n镜头 正拍 甲 0 1 固定 中景 35\n镜头 反打 乙 1 2 过肩 近景 50 甲";
  let submitted;
  const json = value => ({ json: value, headers: { "Access-Control-Allow-Origin": "*" } });
  await page.route("http://127.0.0.1:11434/api/**", route => route.fulfill(json(
    route.request().url().endsWith("/tags") ? { models: [{ name: "fixture" }] } :
      { message: { content: JSON.stringify({ title: "验收场景", script }) } })));
  await page.route("http://127.0.0.1:8188/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/prompt") submitted = route.request().postDataJSON().prompt;
    const response = path === "/upload/image" ? { name: "frame.png" } : path === "/prompt" ? { prompt_id: "sample-id" } :
      path.startsWith("/history/") ? { "sample-id": { outputs: { "4": { images: [{ filename: "result.png" }] } } } } : {};
    return route.fulfill(json(response));
  });
  await page.goto("http://localhost/");
  const button = name => page.getByRole("button", { name, exact: true });
  await button("导演工作台").click();
  await button("新建场景").click();
  await page.getByLabel("调度脚本").fill("坏指令");
  assert(await button("创建为新场景").isDisabled());
  await button("双人对白").click();
  await page.getByText("用本机 Ollama 从描述起草或修改").click();
  await button("连接本机模型").click();
  await page.getByLabel("导演描述").fill("甲和乙对视，切一个反打");
  await button("生成调度草稿").click();
  await page.waitForFunction(() => document.querySelector('[aria-label="调度脚本"]').value.includes("演员 甲"));
  await page.getByLabel("画幅", { exact: true }).selectOption("9:16");
  await button("创建为新场景").click();
  const cards = page.locator(".shot-cards button");
  assert.equal(await cards.count(), 2);
  await cards.nth(1).click();
  await button("前移一镜").click();
  assert.match(await cards.first().innerText(), /反打/);
  await page.getByLabel("局部修改").fill("当前镜头改成70mm");
  await button("应用修改").click();
  assert.match(await cards.first().innerText(), /70mm/);
  await page.getByLabel("局部修改").fill("甲回头晚半秒");
  await button("应用修改").click();
  await page.getByLabel("逐镜生成说明").fill("窗边柔光");
  await page.getByLabel("逐镜生成说明").blur();
  await button("按顺序连播").click();
  await page.locator(".studio-playing").waitFor({state:"visible"});
  await page.locator(".studio-playing").waitFor({state:"detached"});
  await page.reload();
  await button("导演工作台").click();
  assert.match(await cards.first().innerText(), /反打/);
  assert.equal(await page.getByLabel("逐镜生成说明").inputValue(), "窗边柔光");
  await page.getByText("用本机 ComfyUI 生成样片").click();
  await page.locator('dialog input[type="file"]').setInputFiles({name:"workflow.json", mimeType:"application/json", buffer:Buffer.from(JSON.stringify({
    "1": {class_type:"LoadImage", inputs:{image:"seed.png"}}, "2":{class_type:"CLIPTextEncode",inputs:{text:"prompt"}},
  }))});
  await button("提交当前镜头").click();
  await page.getByText("样片已生成", {exact:true}).waitFor();
  assert.equal(submitted["1"].inputs.image, "frame.png");
  assert.match(submitted["2"].inputs.text, /窗边柔光/);
  const download = async label => {
    const [d] = await Promise.all([page.waitForEvent("download", {timeout:120000}), button(label).click()]);
    assert.equal(await d.failure(), null);
    return d;
  };
  const sequence = await download("导出连剪视频");
  const clip = await readFile(await sequence.path());
  assert(clip.length > 1000);
  const metadata = await page.evaluate(async ({ data, filename }) => {
    const video = document.createElement("video");
    const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], {
      type: filename.endsWith(".mp4") ? "video/mp4" : "video/webm",
    }));
    try {
      await new Promise((ok, fail) => { video.onloadedmetadata = ok; video.onerror = fail; video.src = url; });
      return { duration: video.duration, width: video.videoWidth, height: video.videoHeight };
    } finally { URL.revokeObjectURL(url); }
  }, { data: clip.toString("base64"), filename: sequence.suggestedFilename() });
  assert(Math.abs(metadata.width / metadata.height - 9 / 16) < 0.02);
  if (sequence.suggestedFilename().endsWith(".mp4")) assert(Math.abs(metadata.duration - 2) < 0.06);
  const bundle = await download("导出镜头包 ZIP");
  const files = unzipSync(new Uint8Array(await readFile(await bundle.path())));
  const manifest = JSON.parse(strFromU8(files["shots.json"]));
  assert.deepEqual(manifest.shots.map(s => s.name), ["反打", "正拍"]);
  assert.equal(JSON.parse(strFromU8(files["scene.json"])).constraints[0].timeStart, 0.7);
  assert(manifest.shots.every(s => files[s.file]?.length > 1000));
  assert(manifest.shots.every(s => files[s.firstFrame]?.[0] === 0x89));
  const png = Buffer.from(files[manifest.shots[0].firstFrame]);
  assert(Math.abs(png.readUInt32BE(16) / png.readUInt32BE(20) - 9 / 16) < 0.02);
  assert.equal(errors.length, 0, errors.join("\n"));
  console.log("Passed: create, validate, local edits, ordering, persistence, playback, sequence export, ZIP and model service contracts.");
} finally {
  await browser.close();
}
