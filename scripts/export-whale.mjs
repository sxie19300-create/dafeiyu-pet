// Optional artist export. Node 24 + sharp (offline tooling only, never loaded by the app).
import { createRequire } from 'node:module'
import { writeFileSync } from 'node:fs'
import { buildVolume, grid, frames } from '../src/renderer/character/whale-mesh.ts'
const sharp = createRequire(import.meta.url)('sharp')
const sprite = i => sharp('assets/whale/motion.webp').extract({left:i%4*400,top:Math.floor(i/4)*400,width:400,height:400})
const silhouette = i => sprite(i).resize(grid,grid).extractChannel(3).raw().toBuffer()
const [front, side, back] = await Promise.all([frames.cheer,frames.profile,frames.back].map(silhouette))
const {vertices,indices}=buildVolume(front,side,back)
const positions=[],uv=[]
for (let i=0;i<vertices.length;i+=6) {
  const [x,y,z,u,v,rear]=vertices.subarray(i,i+6)
  positions.push(x,y,z)
  uv.push((u+rear)*.5,v)
}
// A triangle spanning both atlas halves would smear the entire texture along its edge.
// Share positions but split UVs at the rim, projecting the same pose as the runtime.
const rim = new Map()
for (let i=0;i<indices.length;i+=3) {
  const triangle=indices.subarray(i,i+3)
  if (triangle.every(id=>(id&1)===(triangle[0]&1))) continue
  for (let j=0;j<3;j++) {
    const id=triangle[j]
    if (!(id&1)) continue
    if (!rim.has(id)) {
      rim.set(id,positions.length/3)
      positions.push(...positions.slice(id*3,id*3+3))
      uv.push(uv[id*2-2],uv[id*2-1])
    }
    triangle[j]=rim.get(id)
  }
}
const image = await sharp({create:{width:800,height:400,channels:4,background:'#00000000'}}).composite([
  {input:await sprite(frames.cheer).png().toBuffer(),left:0,top:0},
  {input:await sprite(frames.back).png().toBuffer(),left:400,top:0},
]).png().toBuffer()
const parts = [Buffer.from(new Float32Array(positions).buffer),Buffer.from(new Float32Array(uv).buffer),Buffer.from(indices.buffer),image]
const views=[],bytes=[]
let offset=0
for (const part of parts) {
  views.push({buffer:0,byteOffset:offset,byteLength:part.length})
  const pad=Buffer.alloc((4-part.length%4)%4)
  bytes.push(part,pad)
  offset+=part.length+pad.length
}
const bounds=op=>[0,1,2].map(axis=>op(...positions.filter((_,i)=>i%3===axis)))
const gltf={
  asset:{version:'2.0',generator:'Dafeiyu orthographic volume'},scene:0,scenes:[{nodes:[0]}],
  nodes:[{mesh:0,name:'Dafeiyu'}], meshes:[{primitives:[{attributes:{POSITION:0,TEXCOORD_0:1},indices:2,material:0}]}],
  buffers:[{byteLength:offset}],bufferViews:views,accessors:[
    {bufferView:0,componentType:5126,type:'VEC3',count:positions.length/3,min:bounds(Math.min),max:bounds(Math.max)},
    {bufferView:1,componentType:5126,type:'VEC2',count:uv.length/2},
    {bufferView:2,componentType:5123,type:'SCALAR',count:indices.length}
  ],
  images:[{bufferView:3,mimeType:'image/png'}],textures:[{source:0}],
  extensionsUsed:['KHR_materials_unlit'],
  materials:[{alphaMode:'MASK',alphaCutoff:.36,extensions:{KHR_materials_unlit:{}},
    pbrMetallicRoughness:{baseColorTexture:{index:0},metallicFactor:0,roughnessFactor:1}}]
}
const json=JSON.stringify(gltf)
const text=Buffer.from(json.padEnd(Math.ceil(json.length/4)*4))
const words=(...values)=>Buffer.from(new Uint32Array(values).buffer)
const data=Buffer.concat([words(0x46546c67,2,28+text.length+offset,text.length,0x4e4f534a),text,words(offset,0x004e4942),...bytes])
writeFileSync(process.argv[2]??'dist/dafeiyu.glb',data)
console.log('GLB',positions.length/3,'vertices',indices.length/3,'triangles',data.length,'bytes')
