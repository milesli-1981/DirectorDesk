import { useEffect, useMemo } from "react";
import * as THREE from "three";
import { useThree, useFrame } from "@react-three/fiber";
import type { DirectorObject } from "../domain/schema";
import { streetRandom } from "../engine/streetScene";
import { useDirectorStore } from "../state/directorStore";

function masonryTexture() {
  const size = 128, data = new Uint8Array(size*size*4);
  const random = streetRandom(211);
  for (let y=0;y<size;y++) for (let x=0;x<size;x++) {
    const at=(y*size+x)*4, row=Math.floor(y/12);
    const joint = y%12 === 0 || (x+(row%2)*12)%24 === 0;
    const value = 202 + 35*random() - (joint ? 48 : 0) - 12*Math.sin(x*.07 + y*.035);
    data.set([value,value*.98,value*.94,255],at);
  }
  const texture = new THREE.DataTexture(data,size,size);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(.46,.46);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}
let masonry: THREE.DataTexture | undefined;

function asphaltTexture(seed: number, ruined: boolean) {
  const canvas = document.createElement("canvas");
  canvas.width=canvas.height=512;
  const ctx=canvas.getContext("2d")!;
  const rng=streetRandom(seed), pixels=ctx.createImageData(512,512);
  for (let y=0;y<512;y++) for (let x=0;x<512;x++) {
    const v=110+32*rng()+5*Math.cos(x*Math.PI/128)*Math.sin(y*Math.PI/64);
    pixels.data.set([v,v*.985,v*.96,255],(y*512+x)*4);
  }
  ctx.putImageData(pixels,0,0);
  for(let i=0;i<(ruined?27:4);i++){
    let x=rng()*512,y=rng()*512;
    ctx.beginPath();ctx.moveTo(x,y);
    const angle=rng()*Math.PI*2;
    for(let n=0;n<8;n++){
      x+=Math.cos(angle)*9+(rng()-.5)*14;
      y+=Math.sin(angle)*9+(rng()-.5)*14;
      ctx.lineTo(x,y);
    }
    ctx.strokeStyle="rgba(45,41,38,.55)";ctx.lineWidth=.6+rng()*1.1;ctx.stroke();
  }
  const texture=new THREE.CanvasTexture(canvas);
  texture.wrapS=texture.wrapT=THREE.RepeatWrapping;
  texture.colorSpace=THREE.SRGBColorSpace;
  return texture;
}

export function StreetPartMesh({ object }: { object: DirectorObject }) {
  const ruined = useDirectorStore(s => s.state.street?.ruined ?? false);
  const { w,d,h } = object.footprint;
  const part = object.streetPart!;
  const isWall = part.kind === "wall" || part.kind === "front";
  const alongZ = d>w;
  const length = Math.max(w,d), thickness = Math.min(w,d);
  const shape = useMemo(() => {
    if (!isWall) return null;
    const rng = streetRandom(part.seed);
    const profile = new THREE.Shape();
    profile.moveTo(-length/2,0); profile.lineTo(length/2,0); profile.lineTo(length/2,h);
    const steps = Math.max(3,Math.ceil(length*2));
    for (let i=1;i<=steps;i++) {
      const notch = ruined && h>3 ? (rng()>.65 ? rng()*1.4 : rng()*.35) : 0;
      profile.lineTo(length/2-length*i/steps,h-notch);
    }
    profile.closePath();
    const cols = Math.floor(length/2.15);
    for (let floor=0;floor*2.7+2.55<h-(ruined ? 1.35 : .32);floor++) {
      for (let col=0;col<cols;col++) {
        const x=-length/2+length*(col+.5)/cols, y=1+floor*2.7;
        const hole=new THREE.Path();
        hole.moveTo(x-.52,y);hole.lineTo(x-.52,y+1.4);hole.lineTo(x+.52,y+1.4);hole.lineTo(x+.52,y);hole.closePath();
        profile.holes.push(hole);
      }
    }
    return profile;
  },[isWall,part.seed,length,h,ruined]);
  if (part.kind==="furniture" && h<.8) return <group>
    <mesh position={[0,h-.07,0]}><boxGeometry args={[w,.14,d]}/><meshStandardMaterial color={object.color}/></mesh>
    {[-1,1].flatMap(a=>[-1,1].map(b=><mesh key={a+","+b} position={[a*w*.38,(h-.14)/2,b*d*.32]}><boxGeometry args={[.1,h-.14,.1]}/><meshStandardMaterial color="#454341"/></mesh>))}
  </group>;
  if (part.kind==="rubble") return <mesh position={[0,h*.45,0]} scale={[w*.62,h*.63,d*.62]} rotation={[.2,part.seed%6,.16]}>
    <dodecahedronGeometry args={[1,0]}/><meshStandardMaterial color={object.color} flatShading/>
  </mesh>;
  if (!shape) return <mesh position={[0,h/2,0]}>
    <boxGeometry args={[w,h,d]} /><meshStandardMaterial color={object.color} roughness={.96} />
  </mesh>;
  masonry ??= masonryTexture();
  return <group rotation={[0,alongZ ? Math.PI/2 : 0,0]}>
    <mesh position={[0,0,-thickness/2]}>
      <extrudeGeometry args={[shape,{depth:thickness,bevelEnabled:false,curveSegments:1}]} />
      <meshStandardMaterial color={object.color} map={masonry} roughness={.96}/>
    </mesh>
    {Array.from({length:Math.max(0,Math.floor((h-1.6)/2.7))},(_,i)=><mesh key={i} position={[0,2.65+i*2.7,0]}>
      <boxGeometry args={[length,.13,thickness+.1]}/><meshStandardMaterial color="#726c64" />
    </mesh>)}
  </group>;
}

export const streetFocus: { pending: { x:number; z:number } | null } = { pending:null };
export function StreetGround() {
  const street = useDirectorStore(s=>s.state.street);
  const road = useMemo(()=>{
    if(!street) return null;
    const texture=asphaltTexture(street.seed,street.ruined);
    texture.repeat.set(street.width/6,(street.length+100)/6);
    return texture;
  },[street]);
  useEffect(()=>()=>road?.dispose(),[road]);
  const {camera,controls} = useThree();
  useEffect(()=>()=>{streetFocus.pending=null;},[]);
  useFrame(()=>{
    const focus=streetFocus.pending;
    const orbit=controls as unknown as {target:THREE.Vector3;update:()=>void} | null;
    if (!focus || !orbit || useDirectorStore.getState().viewMode!=="director") return;
    orbit.target.set(focus.x,1,focus.z);
    camera.position.set(focus.x-Math.sign(focus.x)*6,12,focus.z+6);
    orbit.update(); streetFocus.pending=null;
  });
  if (!street) return null;
  const {width,length,ruined}=street;
  return <group>
    <mesh position={[0,.012,0]} rotation={[-Math.PI/2,0,0]}><planeGeometry args={[width+80,length+100]}/><meshStandardMaterial color={ruined ? "#968776" : "#999a88"}/></mesh>
    <mesh position={[0,.024,0]} rotation={[-Math.PI/2,0,0]}><planeGeometry args={[width,length+100]}/><meshStandardMaterial color="#b2ada5" map={road}/></mesh>
    {[-1,1].map(side=><mesh key={side} position={[side*(width/2+.7),.055,0]}><boxGeometry args={[1.4,.09,length]}/><meshStandardMaterial color="#afa698"/></mesh>)}
    {Array.from({length:Math.floor(length/4)},(_,i)=><mesh key={i} position={[0,.035,i*4-length/2+2]} rotation={[-Math.PI/2,0,0]}><planeGeometry args={[.12,ruined && i%3===0 ? .45 : 1.65]}/><meshStandardMaterial color="#afa594"/></mesh>)}
  </group>;
}
