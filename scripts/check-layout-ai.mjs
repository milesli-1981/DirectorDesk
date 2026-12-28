import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { readFile,writeFile } from "node:fs/promises";
const {chromium}=createRequire(new URL("../mcp-server/package.json",import.meta.url))("playwright");
const browser=await chromium.launch({executablePath:process.env.PREVIS_BROWSER||undefined,args:["--enable-unsafe-swiftshader","--use-gl=angle","--use-angle=swiftshader"]});
try {
  const page=await browser.newPage({viewport:{width:1560,height:950}});
  const errors=[];page.on("pageerror",e=>errors.push(e.message));
  let model=null, broken=false, submitted;
  const plan={name:"轨道温室",sky:"#48416a",objects:[{name:"水培舱",zone:"生态区",at:[0,0,2],parts:[
    {shape:"sphere",at:[0,1,0],size:[3,2,3],color:"#68a591"}]}],shots:[{name:"观察窗",from:[0,2,-6],to:[0,2,-4],look:[0,1,2],seconds:3}]};
  await page.route("http://localhost/**",r=>{
    const path=new URL(r.request().url()).pathname;
    if(path==="/api/layout-ai"){
      if(r.request().method()==="GET")return r.fulfill({json:{cloud:model,local:[]}});
      submitted=r.request().postDataJSON();
      return r.fulfill({json:{plan:broken?{objects:[]}:plan}});
    }
    return r.fulfill({path:resolve("dist",path.slice(1)||"index.html"),contentType:path.endsWith(".js")?"text/javascript":path.endsWith(".css")?"text/css":"text/html"});
  });
  const btn=name=>page.getByRole("button",{name,exact:true});
  async function project(){
    const [f]=await Promise.all([page.waitForEvent("download"),btn("Export").click()]);
    const data=JSON.parse(await readFile(await f.path(),"utf8"));
    return data.scenes[data.manifest.activeSceneId];
  }
  await page.goto("http://localhost/");await btn("一句话搭景").click();
  assert(await btn("AI 生成场景").isDisabled());
  await btn("打开游乐场示例").click();
  const park=await project();
  assert(park.objects.find(o=>o.name==="摩天轮").model.parts.length>40);
  assert.equal(park.cameraMoves.length,3);
  if(process.env.LAYOUT_PREVIEWS){
    await page.waitForTimeout(1200);
    const image=await page.locator("canvas").first().evaluate(c=>{
      const out=document.createElement("canvas"); const w=Math.min(c.width,c.height*16/9),h=w*9/16;
      out.width=w;out.height=h;
      out.getContext("2d").drawImage(c,(c.width-w)/2,(c.height-h)/2,w,h,0,0,w,h);
      return out.toDataURL("image/png").split(",")[1];
    });
    await writeFile(resolve(process.env.LAYOUT_PREVIEWS,"晴日游乐场.png"),Buffer.from(image,"base64"));
    await writeFile(resolve(process.env.LAYOUT_PREVIEWS,"晴日游乐场.json"),JSON.stringify(park,null,2));
  }
  model="test-layout";
  await btn("一句话搭景").click();await page.getByLabel("场景描述").fill("我想创建轨道空间站里的水培温室");
  broken=true;await btn("AI 生成场景").click();await page.getByRole("alert").waitFor();
  broken=false;await btn("AI 生成场景").click();await page.getByRole("dialog").waitFor({state:"hidden"});
  const result=await project();
  assert.equal(submitted.text,"我想创建轨道空间站里的水培温室");
  assert.equal(result.layout.source,"cloud:test-layout");assert.equal(result.objects[0].name,"水培舱");
  assert.deepEqual(errors,[]);
  console.log("Passed: offline playground, free prompt forwarding, arbitrary AI layout, invalid-plan recovery, export.");
} finally {await browser.close();}
