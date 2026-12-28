import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createRequire } from "node:module";
const { chromium } = createRequire(new URL("../mcp-server/package.json",import.meta.url))("playwright");
const browser = await chromium.launch({executablePath:process.env.PREVIS_BROWSER || undefined,args:["--enable-unsafe-swiftshader","--use-gl=angle","--use-angle=swiftshader"]});
try {
  const page=await browser.newPage({viewport:{width:1500,height:930}});
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("http://localhost/**",route=>{
    const p=new URL(route.request().url()).pathname;
    return route.fulfill({path:resolve("dist",p.slice(1)||"index.html"),contentType:p.endsWith(".js")?"text/javascript":p.endsWith(".css")?"text/css":"text/html"});
  });
  await page.goto("http://localhost/");
  const button=name=>page.getByRole("button",{name,exact:true});
  await button("一句话搭景").click();
  await button("街区规则工具").click();
  await button("生成街景").click();
  async function project(){
    const [file]=await Promise.all([page.waitForEvent("download"),button("Export").click()]);
    const data=JSON.parse(await readFile(await file.path(),"utf8"));
    return data.scenes[data.manifest.activeSceneId];
  }
  const scene=await project();
  const s=scene.street;
  assert(s.ruined && s.width===12);
  const buildings=new Set(scene.objects.map(o=>o.streetPart.building));
  assert.equal(buildings.size,6);
  assert(scene.objects.every(o=>Math.abs(o.x)-o.footprint.w/2>=s.width/2));
  const path=scene.cameraMoves[1].pathPoints;
  for(let i=0;i<=60;i++){
    const x=path[0].x+(path[1].x-path[0].x)*i/60, z=path[0].z;
    assert(!scene.objects.some(o=>Math.abs(o.x-x)<o.footprint.w/2+.2 && Math.abs(o.z-z)<o.footprint.d/2+.2 && o.baseY<1.6 && o.baseY+o.footprint.h>.1),"entry blocked");
  }
  async function frame(name) {
    if(!process.env.STREET_PREVIEWS)return;
    await page.waitForTimeout(900);
    const url=await page.locator("canvas").first().evaluate(canvas=>{
      const out=document.createElement("canvas");
      out.width=canvas.width;out.height=Math.floor(canvas.width*9/16);
      if(out.height>canvas.height){out.height=canvas.height;out.width=Math.floor(out.height*16/9);}
      out.getContext("2d").drawImage(canvas,(canvas.width-out.width)/2,(canvas.height-out.height)/2,out.width,out.height,0,0,out.width,out.height);
      return out.toDataURL();
    });
    await writeFile(resolve(process.env.STREET_PREVIEWS,name+".png"),Buffer.from(url.split(",")[1],"base64"));
  }
  await frame("废墟街景");
  await page.locator("#building-picker").selectOption("东2号楼");
  await button("打开建筑内部").click();
  const opened=await project();
  assert(opened.objects.filter(o=>o.hidden).every(o=>o.streetPart.building==="东2号楼"));
  assert.equal(opened.objects.filter(o=>o.hidden).length,4);
  await frame("建筑剖视");
  await page.reload();
  await page.locator("#building-picker").selectOption("东2号楼");
  await button("合上建筑").click();
  assert(!(await project()).objects.some(o=>o.hidden));
  await button("一句话搭景").click();
  await button("街区规则工具").click();
  await page.getByLabel("场景描述").fill("一条完整的窄巷，两侧各2栋，路宽4米");
  await button("生成街景").click();
  const other=await project();
  assert(!other.street.ruined && other.street.width===4);
  assert.equal(new Set(other.objects.map(o=>o.streetPart.building)).size,4);
  assert.deepEqual(errors,[]);
  console.log("Passed: street prompt, road clearance, interior camera path, building opening, persistence, restoration and alternate layout.");
}finally{await browser.close();}
