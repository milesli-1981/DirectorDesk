import { createBlankState } from "./demoShot";
import type { DirectorObject, Vec3 } from "../domain/schema";

export const streetExample = "一座废墟城市的街道，两边都是残破的建筑，中间留一条可以通过坦克的大路，建筑内部可以打开。";

export function streetRandom(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

export function generateStreet(description: string, variant = 0) {
  if (!/街|道路|大道|巷|大路|马路/.test(description)) throw new Error("本地搭景支持街道、大路和巷道。请写明街道类型。");
  const ruined = /废墟|残破|断壁|破败|毁坏|废弃/.test(description);
  const widthMatch = description.match(/(?:路宽|道路宽|宽度|宽为?|宽约)\s*(\d+(?:\.\d+)?)\s*米/) ?? description.match(/(\d+(?:\.\d+)?)\s*米宽/);
  const width = widthMatch ? Number(widthMatch[1]) : /坦克|重型车辆|大路|大道|宽阔/.test(description) ? 12 : /小巷|窄巷|窄街/.test(description) ? 4 : 8;
  if (width < 3 || width > 30) throw new Error("可生成的街道宽度为 3–30 米");
  const countMatch = description.match(/(?:每侧|每边|两边各|两侧各)\s*([一二两三四五六七八九十\d]+)\s*[栋幢座]/);
  const numerals: Record<string, number> = { 一:1, 二:2, 两:2, 三:3, 四:4, 五:5, 六:6 };
  const count = countMatch ? numerals[countMatch[1]] ?? Number(countMatch[1]) : 3;
  if (!Number.isInteger(count) || count < 1 || count > 6) throw new Error("每侧支持 1–6 栋建筑");
  const seed = Array.from(description).reduce((hash, c) => (Math.imul(hash, 31) + c.charCodeAt(0)) >>> 0, variant);
  const random = streetRandom(seed);
  const scene = createBlankState();
  const length = count * 13 + 7;
  scene.duration = 9; scene.worldMode = "terrain"; scene.showNames = "off";
  scene.street = { width, length, ruined, seed, description };
  const shades = ruined ? ["#92857b","#ac9784","#8c9290","#9f9086"] : ["#cbac8f","#b8b9a8","#b0bfc2"];
  let entryX = 0, entryZ = 0;
  for (const side of [-1, 1]) {
    for (let i = 0; i < count; i++) {
      const z = (i - (count - 1) / 2) * 13 + (random() - 0.5) * 1.4;
      const depth = 5.4 + random() * 2, span = 8.4 + random() * 2.1;
      const edge = side * (width / 2 + 1.8 + random() * .6);
      const x = edge + side * depth / 2;
      const height = 5.5 + Math.floor(random() * 3) * 2.8;
      const building = (side < 0 ? "西" : "东") + (i + 1) + "号楼";
      const color = shades[Math.floor(random() * shades.length)];
      const part = (label: string, kind: NonNullable<DirectorObject["streetPart"]>["kind"], px: number, pz: number, w: number, d: number, h: number, y = 0, tint = color) => {
        scene.objects.push({ id: building + "_" + label, name: building + " · " + label, category: kind === "furniture" ? "furniture" : "structure", role:"set", type:"prop", x:px, z:pz, baseY:y, rotation:0, footprint:{w,d,h}, color:tint,
          streetPart:{building, kind, seed:Math.floor(random() * 0xffffffff)} });
      };
      const wing = (span - 2.2) / 2;
      for (const end of [-1,1]) {
        part(end < 0 ? "门左墙" : "门右墙", "front", edge, z + end * (span - wing) / 2, .32, wing, height);
        part(end < 0 ? "南侧墙" : "北侧墙", "wall", x, z + end * span / 2, depth + .32, .32, height);
      }
      part("后墙","wall",edge + side*depth,z,.34,span,height);
      part("门楣","front",edge,z,.34,2.2,.46,2.65);
      part("屋顶","roof",ruined ? x + side*depth*.17 : x,z,ruined ? depth*.66 : depth,span,.22,height-.4,"#776e65");
      part("地板","room",x,z,depth-.34,span-.34,.09,0,"#918575");
      part("隔墙","room",x + side*.65,z + span*.28,.18,span*.34,2.45,0,"#b9ac96");
      part("长凳","furniture",x + side*1.1,z-span*.32,1.9,.58,.55,.09,"#87694e");
      part("矮柜","furniture",edge+side*(depth-.8),z+span*.2,.92,1.34,1.12,.09,"#605c52");
      if (ruined) {
        for (let n=0;n<3;n++) {
          const a = random();
          part("碎块"+(n+1),"rubble",edge-side*(.35+random()*.55),z + (n%2 ? 1:-1)*(1.7+a*2),.3+a*.55,.4+random()*.5,.16+random()*.48,0,"#817970");
        }
      }
      if (side === 1 && i === Math.floor(count/2)) { entryX = edge; entryZ = z; }
    }
  }
  function shot(id: string, name: string, start: number, end: number, a: Vec3, b: Vec3, yaw: number, pitch: number, lens: number) {
    scene.cameras.push({ id, name, targetId:"", color:"#a48aca", framing:"wide",view:"eye_level",side:"front",motion:"PATH",lensMm:lens });
    scene.cameraMoves.push({ id:id+"_MOVE",camera:id,type:"PATH",timeStart:start,timeEnd:end,orbitDeg:0,dollyScale:1,craneHeight:0,ease:[.25,.25,.75,.75],
      fixedYawDeg:yaw,fixedPitchDeg:pitch,pathPoints:[a,b].map(([x,y,z],i)=>({id:id+"_"+i,x,y,z,shape:"LINE"})) });
  }
  shot("STREET","街道全景",0,5,[width*.14,3.6,-length/2+1],[width*.08,2.9,-length*.14],0,-3,24);
  shot("ROOM","穿过门洞",5,9,[entryX-3.3,1.6,entryZ],[entryX+3.2,1.6,entryZ],90,0,24);
  return scene;
}
