import type { DirectorObject, Vec3 } from "../domain/schema";

export function LayoutModel({object}:{object:DirectorObject}){
  const model=object.model!;
  const {w,h,d}=object.footprint;
  return <group scale={[w/model.original.w,h/model.original.h,d/model.original.d]}>
    {model.parts.map((p,i)=><mesh key={i} position={p.at} rotation={p.rotate.map(n=>n*Math.PI/180) as Vec3}
      scale={[p.size[0],p.size[1],p.shape==="torus" ? p.size[2]*10 : p.size[2]]}>
      {p.shape==="sphere" ? <sphereGeometry args={[.5,18,12]}/> : p.shape==="cylinder" ? <cylinderGeometry args={[.5,.5,1,24]}/> :
        p.shape==="cone" ? <coneGeometry args={[.5,1,24]}/> : p.shape==="torus" ? <torusGeometry args={[.45,.05,10,48]}/> : <boxGeometry/>}
      <meshStandardMaterial color={p.color} roughness={.76}/>
    </mesh>)}
  </group>;
}
