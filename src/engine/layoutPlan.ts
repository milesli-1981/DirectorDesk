import { Box3, Euler, Matrix4, Quaternion, Vector3 } from "three";
import { createBlankState } from "./demoShot";
import type { Vec3, ModelPart } from "../domain/schema";

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("场景数据应为 JSON 对象");
  return value as Record<string, unknown>;
}
function list(value: unknown, max: number, name: string) {
  if (!Array.isArray(value) || !value.length || value.length > max) throw new Error(name + " 数量须为 1–" + max);
  return value as unknown[];
}
function triple(value: unknown, label: string, positive=false): Vec3 {
  if (!Array.isArray(value) || value.length!==3 || !value.every(v=>typeof v==="number" && Number.isFinite(v) && Math.abs(v)<=1000 && (!positive || v>0))) throw new Error(label+" 需要三个有效数字");
  return [value[0],value[1],value[2]];
}
function label(v: unknown, fallback: string) {
  return typeof v==="string" && v.trim() ? v.trim().slice(0,100) : fallback;
}
function color(v: unknown, fallback: string) {
  return typeof v==="string" && /^#[0-9a-f]{6}$/i.test(v) ? v : fallback;
}

export function buildLayout(input: unknown, description: string) {
  const data=record(input), scene=createBlankState();
  const zones=new Set<string>();
  scene.showNames="off"; scene.worldMode="terrain"; scene.duration=0;
  const objects=list(data.objects,100,"对象");
  let count=0;
  for (const [i,raw] of objects.entries()) {
    const obj=record(raw), at=triple(obj.at,"对象坐标"), zone=label(obj.zone,"主场景");
    const parts:ModelPart[]=[];
    const bounds=new Box3();
    for (const part of list(obj.parts,100,"零件")) {
      if (++count>640) throw new Error("场景零件超过 640 个");
      const p=record(part);
      if (!["box","sphere","cylinder","cone","torus"].includes(String(p.shape))) throw new Error("未知几何体 "+String(p.shape));
      const size=triple(p.size,"零件尺寸",true), pos=triple(p.at,"零件坐标"), rotate=triple(p.rotate??[0,0,0],"角度");
      parts.push({shape:p.shape as ModelPart["shape"],at:pos,size,rotate,color:color(p.color,"#a5a29c")});
      const quat=new Quaternion().setFromEuler(new Euler(...rotate.map(v=>v*Math.PI/180) as Vec3));
      bounds.union(new Box3(new Vector3(-.5,-.5,-.5),new Vector3(.5,.5,.5)).applyMatrix4(new Matrix4().compose(new Vector3(...pos),quat,new Vector3(...size))));
    }
    const center=bounds.getCenter(new Vector3()), dim=bounds.getSize(new Vector3());
    for (const p of parts) p.at=[p.at[0]-center.x,p.at[1]-bounds.min.y,p.at[2]-center.z];
    const original={w:dim.x,h:dim.y,d:dim.z};
    scene.objects.push({id:"SET_"+(i+1), name:label(obj.name,"布景 "+(i+1)),type:"prop",role:"set",category:"structure",rotation:0,
      x:at[0]+center.x,z:at[2]+center.z,baseY:at[1]+bounds.min.y,footprint:{...original},color:parts[0].color,
      model:{parts,original,zone},...(obj.shell===true ? {streetPart:{building:zone,kind:"roof" as const,seed:i}} : {})});
    zones.add(zone);
  }
  for(const [i,raw] of list(data.shots,24,"镜头").entries()){
    const s=record(raw),from=triple(s.from,"起始机位"),to=triple(s.to,"结束机位"),look=triple(s.look,"注视点");
    const dx=look[0]-from[0],dy=look[1]-from[1],dz=look[2]-from[2];
    if(Math.hypot(dx,dy,dz)<.001) throw new Error("镜头注视点与机位重合");
    const duration=s.seconds??4;
    if(typeof duration!=="number"||!Number.isFinite(duration)||duration<.1||duration>120) throw new Error("镜头时长应在 0.1–120 秒之间");
    const id="CAM_"+(i+1);
    scene.cameras.push({id,name:label(s.name,"镜头 "+(i+1)),targetId:"",color:"#ae88df",framing:"wide",view:"eye_level",side:"front",motion:"PATH",lensMm:24,focusMark:look});
    scene.cameraMoves.push({id:id+"_MOVE",camera:id,type:"PATH",orbitDeg:0,dollyScale:1,craneHeight:0,ease:[.25,.25,.75,.75],
      timeStart:scene.duration,timeEnd:scene.duration+duration,fixedYawDeg:Math.atan2(dx,dz)*180/Math.PI,fixedPitchDeg:Math.atan2(dy,Math.hypot(dx,dz))*180/Math.PI,
      pathPoints:[from,to].map(([x,y,z],j)=>({id:id+"_"+j,x,y,z,shape:"LINE"}))});
    scene.duration+=duration;
  }
  scene.layout={description,zones:[...zones],sky:color(data.sky,"#b7c4ca")};
  return {name:label(data.name,"生成场景"),scene};
}
