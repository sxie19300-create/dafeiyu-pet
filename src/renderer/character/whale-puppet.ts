import type { CharacterAction, CharacterHitResult, ICharacterPuppet, PuppetPose, RectDip } from '../../shared/contracts.js'
import type { PuppetFrame } from './puppet.js'
import { HitHysteresis, sampleSolidAt, type AlphaMask } from './alphamask.js'
import { atlasColumns, atlasRows, buildVolume, frameCount, frames, grid } from './whale-mesh.js'
import { selectPose } from './whale-motion.js'

const atlasURL = new URL('../../../assets/whale/motion.webp', import.meta.url).href
const tile = 400
const size = 176
/** 这些动作使用新接入的关键帧美术（姿态已画进图里），WebGL 体积层不再叠加旧的耳尾/手脚关节形变。 */
function isKeyframeAction(action: CharacterAction): boolean {
  return action === 'tumble' || action === 'tumble-stagger' ||
    action === 'cuddle' || action === 'cuddle-reach' ||
    action === 'peek' || action === 'peek-out' || action === 'peek-wake'
}
const vertex = `#version 300 es
layout(location=0) in vec3 position;
layout(location=1) in vec3 tex;
out vec2 uv;
out float shade;
uniform vec4 motion; // time, head yaw, breathing, swing
uniform vec4 joints; // ear, tail, wrist, foot
uniform vec2 cell;
mat2 rot(float angle) { float c=cos(angle),s=sin(angle);return mat2(c,s,-s,c); }
void main() {
  vec3 p = position;
  float x = abs(position.x);
  float side = sign(position.x);
  float head = smoothstep(-.055,.11,p.y);
  float lock = smoothstep(.12,.26,x)*(1.-smoothstep(.03,.18,p.y));
  float ear = smoothstep(.19,.28,x)*(1.-smoothstep(.03,.077,abs(p.y-.12)));
  float tail = smoothstep(.13,.25,x)*(1.-smoothstep(-.29,-.16,p.y));
  float hand = (1.-smoothstep(.03,.135,distance(vec2(x,p.y),vec2(.132,-.048))));
  float foot = 1.-smoothstep(-.37,-.29,p.y);
  // Articulate the limbs in local space. Hair follows head motion with a phase delay.
  vec2 hinge = vec2(side*.18,.126);
  p.xy = hinge + rot(ear*side*joints.x)*(p.xy-hinge);
  hinge = vec2(side*.1,-.213);
  p.xy = hinge + rot(side*tail*joints.y)*(p.xy-hinge);
  vec2 hip = vec2(-.28,0.);
  p.yz = hip + rot(foot*side*joints.w)*(p.yz-hip);
  p.y += hand*joints.z + motion.z*(head+.4*hand);
  p.xz = rot((head+.25*lock)*motion.y)*p.xz;
  p.z += lock*.025*sin(motion.x*2.-1.);
  p.x += motion.w*lock*sin(motion.x*2.-.7);
  p.xy = rot(.018*sin(motion.x*1.8)) * p.xy;
  gl_Position = vec4(p.xy*2., -p.z*2., 1.);
  // Project both sides onto this pose. Rear UVs belong to the separate GLB back image.
  vec2 poseUV = mix(tex.xy, vec2(position.x+.5,.5-position.y), tex.z);
  uv = (cell + clamp(poseUV,.0015,.9985)) / vec2(${atlasColumns}.0,${atlasRows}.0);
  shade = .985 + p.z*.125;
}`
const fragment = `#version 300 es
precision highp float;
in vec2 uv;
in float shade;
uniform sampler2D atlas;
out vec4 color;
void main(){
  vec4 texel=texture(atlas,uv);
  if(texel.a<.24) discard;
  float a=smoothstep(.24,.84,texel.a);
  color=vec4(texel.rgb*shade*a,a);
}`

function prepareGPU(canvas: HTMLCanvasElement, atlas: HTMLImageElement, masks: AlphaMask[]) {
  const gl = canvas.getContext('webgl2', {
    antialias: false,
    alpha: true,
    premultipliedAlpha: true,
    powerPreference: 'low-power',
  })
  if (!gl) throw Error('webgl2 unavailable')
  const program = gl.createProgram()!
  for (const [type,source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]] as const) {
    const shader=gl.createShader(type)!
    gl.shaderSource(shader,source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader) ?? 'shader')
    gl.attachShader(program,shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program,gl.LINK_STATUS)) throw Error('shader link')
  gl.useProgram(program)
  gl.enable(gl.DEPTH_TEST)
  gl.enable(gl.CULL_FACE)
  gl.bindTexture(gl.TEXTURE_2D,gl.createTexture())
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,atlas)
  gl.generateMipmap(gl.TEXTURE_2D)
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR)
  // 懒构建体积网格：首帧仅构建用到的姿势，其余姿势在空闲时间片分帧预热，消除挂载 80-150ms 卡顿。
  const parts: Array<{ vao: WebGLVertexArrayObject | null; count: number } | null> = Array.from(
    { length: masks.length },
    () => null,
  )
  const ensurePart = (i: number) => {
    const existing = parts[i]
    if (existing !== null && existing !== undefined) return existing
    const mask = masks[i]!
    const mesh = buildVolume(mask.coverage, masks[frames.profile]!.coverage, masks[frames.back]!.coverage)
    const vao = gl.createVertexArray()
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
    gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW)
    for (const index of [0, 1]) {
      gl.enableVertexAttribArray(index)
      gl.vertexAttribPointer(index, 3, gl.FLOAT, false, 24, index * 12)
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer())
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW)
    const built = { vao, count: mesh.indices.length }
    parts[i] = built
    return built
  }
  ensurePart(0)
  let warmCursor = 1
  const warmNext = (): boolean => {
    while (warmCursor < masks.length && parts[warmCursor] !== null) warmCursor += 1
    if (warmCursor >= masks.length) return false
    ensurePart(warmCursor++)
    return warmCursor < masks.length
  }
  const motion=gl.getUniformLocation(program,'motion')
  const joints=gl.getUniformLocation(program,'joints')
  const cell=gl.getUniformLocation(program,'cell')
  const draw = (i:number, t:number, action:CharacterAction, gaze:number, drag:number) => {
    const part = ensurePart(i)
    const keyframe = isKeyframeAction(action)
    const sleeping = action === 'sleep'
    const idleCalm = action === 'idle' || action === 'stretch' || action === 'look' ||
      action === 'cuddle' || action === 'cuddle-reach' || action === 'peek' || action === 'peek-out' || action === 'peek-wake'
    const swing = action === 'walk' ? Math.sin(t*Math.PI*1.92) : 0
    const wet = sleeping ? .22 : idleCalm ? .62 : 1
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.bindVertexArray(part.vao)
    gl.uniform2f(cell,i%atlasColumns,Math.floor(i/atlasColumns))
    if (keyframe) {
      // 新素材是静态关键帧：让 CSS 的轻微旋转/呼吸负责动感，避免旧关节参数把侧躺/探头图扭歪。
      gl.uniform4f(motion,0,0,0,0)
      gl.uniform4f(joints,0,0,0,0)
    } else {
      gl.uniform4f(motion,t,wet*(gaze*.075+.022*Math.sin(t*1.2)),.007*Math.sin(t*(sleeping?1.05:1.75)),.008*wet)
      gl.uniform4f(joints,.052*wet*Math.cos(t*2.1),.078*wet*Math.sin(t*1.8)+drag*.07,
        .008*wet*Math.sin(t*(action==='talk'?6.2:2.2)),swing*.22+drag*Math.sin(t*4.8)*.22)
    }
    gl.drawElements(gl.TRIANGLES,part.count,gl.UNSIGNED_SHORT,0)
  }
  return { draw, warmNext }
}

// CPU coverage is extracted once at mount. No WebGL readback or pixel reads on mousemove.
function cacheMasks(image:HTMLImageElement): AlphaMask[] {
  const tmp = document.createElement('canvas')
  tmp.width=tmp.height=grid
  const ctx=tmp.getContext('2d',{willReadFrequently:true})!
  ctx.imageSmoothingQuality='high'
  return Array.from({length:frameCount},(_,i)=>{
    ctx.clearRect(0,0,grid,grid)
    ctx.drawImage(image,(i%atlasColumns)*tile,Math.floor(i/atlasColumns)*tile,tile,tile,0,0,grid,grid)
    const bytes=ctx.getImageData(0,0,grid,grid).data
    const coverage=Uint8Array.from({length:grid*grid},(_,k)=>bytes[k*4+3])
    return {width:grid,height:grid,coverage,data:coverage.map(a=>Number(a>=128))}
  })
}

export class WhalePuppet implements ICharacterPuppet<HTMLElement> {
  private node: HTMLCanvasElement | null = null
  private masks: AlphaMask[] = []
  private mirror: AlphaMask[] = []
  private draw: ((i:number, t:number, action:CharacterAction, gaze:number, drag:number) => void) | null = null
  private atlasImg: HTMLImageElement | null = null
  private mountRoot: HTMLElement | null = null
  private renderMode: 'webgl' | '2d-lite' = 'webgl'
  private warmTimer: number | null = null
  private visualScale = 1
  private frame = 0
  private direction = 1
  private center = { x:0, y:0 }
  private action: CharacterAction | null = null
  private started = 0
  private hysteresis = new HitHysteresis()
  private pokeUntil = 0
  private expression: PuppetPose['expression'] = 'neutral'
  private mountToken = 0
  private atlasPack: Uint8Array | null = null
  async mount(root:HTMLElement) {
    this.dispose()
    const token = ++this.mountToken
    const atlas = new Image()
    atlas.src=atlasURL
    await atlas.decode()
    if (token !== this.mountToken) return
    if (atlas.naturalWidth!==atlasColumns*tile || atlas.naturalHeight!==atlasRows*tile) throw Error('motion atlas size')
    this.masks=cacheMasks(atlas)
    const packed = new Uint8Array(this.masks.length * grid * grid)
    this.masks.forEach((m, idx) => packed.set(m.coverage, idx * grid * grid))
    this.atlasPack = packed
    this.mirror=this.masks.map(m=>({
      ...m,
      coverage:m.coverage.map((_,k)=>{
        const row = Math.floor(k / grid)
        const col = grid - 1 - (k % grid)
        return m.coverage[row * grid + col] ?? 0
      }),
    }))
    this.atlasImg = atlas
    this.mountRoot = root
    this.buildSurface(token)
    console.info('whale-model='+this.node?.dataset.model)
  }
  private clearWarmTimer() {
    if (this.warmTimer !== null) { window.clearTimeout(this.warmTimer); this.warmTimer = null }
  }
  private releaseCurrentCanvas() {
    this.clearWarmTimer()
    const node = this.node
    this.node = null
    this.draw = null
    node?.remove()
    node?.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext()
  }
  private buildSurface(token: number) {
    const root = this.mountRoot
    const atlas = this.atlasImg
    if (!root || !atlas || token !== this.mountToken) return
    this.releaseCurrentCanvas()
    const create = () => {
      const canvas=document.createElement('canvas')
      canvas.width=canvas.height=352
      canvas.id='character'
      canvas.style.cssText='position:absolute;left:-88px;top:-88px;width:176px;height:176px;pointer-events:none'
      return canvas
    }
    const use2D = () => {
      if (token !== this.mountToken) return
      const canvas=create()
      const ctx=canvas.getContext('2d')!
      let lastDrawn = -1
      this.draw=i=>{
        if (i === lastDrawn) return
        lastDrawn = i
        ctx.clearRect(0,0,352,352)
        ctx.drawImage(atlas,(i%atlasColumns)*tile,Math.floor(i/atlasColumns)*tile,tile,tile,0,0,352,352)
      }
      this.node?.remove()
      this.node=canvas
      canvas.dataset.model='atlas'
      root.append(canvas)
    }
    if (this.renderMode === '2d-lite') { use2D(); return }
    const canvas=create()
    try {
      const gpu = prepareGPU(canvas,atlas,this.masks)
      this.draw = gpu.draw
      this.node=canvas
      canvas.dataset.model='volume'
      canvas.addEventListener('webglcontextlost',()=>{if(token===this.mountToken && this.node===canvas) use2D()},{once:true})
      root.append(canvas)
      const scheduleWarm = () => {
        if (token !== this.mountToken || this.node !== canvas) return
        if (gpu.warmNext()) this.warmTimer = window.setTimeout(scheduleWarm, 120)
      }
      this.warmTimer = window.setTimeout(scheduleWarm, 180)
    } catch { use2D() }
  }
  /** 支持运行期热切换立体 WebGL 与节能 2D（切至 2D 立即释放 WebGL 上下文与显存）。 */
  setRenderMode(mode: 'webgl' | '2d-lite') {
    if (this.renderMode === mode) return
    this.renderMode = mode
    if (this.atlasImg && this.mountRoot) this.buildSurface(this.mountToken)
  }
  get maskKey() { return this.frame*2+Number(this.direction<0) }
  get maskPoseIndex() { return this.frame }
  get maskFlipped() { return this.direction < 0 }
  get maskFrameCount() { return this.masks.length }
  maskAtlasBytes() { return this.atlasPack }
  maskCoverage() { return (this.direction<0 ? this.mirror : this.masks)[this.frame]?.coverage ?? null }
  maskRectWindowDip(): RectDip | null {
    if (!this.node) return null
    const scaled = size * this.visualScale
    return {x:this.center.x-scaled/2,y:this.center.y-scaled/2,width:scaled,height:scaled}
  }
  applyPose(pose: PuppetPose) { this.expression=pose.expression }
  resize(_width:number,_height:number) { /* fixed DIP size */ }
  artToWindow(x:number,y:number) {
    const scaled = size * this.visualScale
    return {x:this.center.x+(x-64)*this.direction*scaled/128,y:this.center.y+(y-64)*scaled/128}
  }
  private local(x:number,y:number) {
    const scaled = size * this.visualScale
    return {x:64+(x-this.center.x)*this.direction*128/scaled,y:64+(y-this.center.y)*128/scaled}
  }
  sampleSolid(x:number,y:number) {
    const p=this.local(x,y)
    return !!this.masks[this.frame] && sampleSolidAt(this.masks[this.frame],p.x,p.y)
  }
  hitTest(x:number,y:number):CharacterHitResult {
    const p=this.local(x,y),m=this.masks[this.frame]
    if (!m || !this.hysteresis.query(m,p.x,p.y)) return {hit:false,area:'none'}
    const area = Math.abs(p.x-64)>30 ? 'fin' : p.y<32 ? 'head' : p.y<64 ? 'face' : 'body'
    return {hit:true,area}
  }
  resetPresentation() {
    this.action=null
    this.pokeUntil=0
    this.hysteresis.reset()
  }
  poke(now:number) { this.pokeUntil=now+730 }
  /** 进入新的表演计划时调用：清掉残留的点击姿势计时，避免表演被一次更早的点击抢走。 */
  cancelPoke() { this.pokeUntil=0 }
  renderFrame(frame:PuppetFrame) {
    if (!this.node || !this.draw) return
    const now=frame.nowMs
    const requested=frame.pose.action ?? 'idle'
    const performance=isKeyframeAction(requested)
    // 进入表演姿势：清掉残留 poke 计时，避免被先前的点击覆盖（tumble 特判与既有姿势保持不变）。
    if (performance) this.pokeUntil=0
    // 姿势优先级（阶段 A 修复 F3）：拖拽 > 正在进行的表演动作 > 残留 poke > 快照动作。
    const action=frame.dragging ? 'dragged' : performance ? requested : now<this.pokeUntil ? 'poke' : requested
    if (action!==this.action) { this.action=action; this.started=now }
    const t=now-this.started
    const pose=selectPose(action,t,this.expression,frame.pose.mouthOpen)
    if (pose!==this.frame) this.hysteresis.reset()
    this.frame=pose
    // 表演姿势需要朝向语义：walk 按行走方向；新素材的 cuddle/peek/tumble 按调用方给的朝向（朝光标/朝边缘或移动方向，可镜像）。
    this.direction=action==='walk'||action==='cuddle'||action==='cuddle-reach'||action==='peek'||action==='peek-out'||
      action==='peek-wake'||action==='tumble'||action==='tumble-stagger'||pose===frames.profile ? frame.facing : 1
    const jump=pose===frames.jump && action!=='tumble' ? 10*Math.sin(Math.PI*Math.min(1,(t%7600)/760)) : 0
    const step=action==='walk' ? 2.5*Math.abs(Math.sin(t*Math.PI/520)) : 0
    this.center={x:frame.x,y:frame.y-jump-step-frame.pose.bounce*5}
    this.visualScale = Math.min(1.5, Math.max(0.75, Number.isFinite(frame.scale) ? frame.scale : 1))
    const drag=frame.dragging ? Math.max(-1,Math.min(1,(frame.pointer?.x??0)/70)) : 0
    // 表演层可叠加整体旋转（弧度）与纵向挤压；挤压时横向按面积近似守恒展开。
    const rotation = (Number.isFinite(frame.pose.rotation) ? Math.max(-1.3, Math.min(1.3, frame.pose.rotation ?? 0)) : 0) + drag*.1
    const squash = Number.isFinite(frame.pose.squash) ? Math.max(0.75, Math.min(1.15, frame.pose.squash ?? 1)) : 1
    const sx = (this.direction * this.visualScale / Math.sqrt(squash)).toFixed(3)
    const sy = (this.visualScale * squash).toFixed(3)
    this.node.style.transform='translate3d('+this.center.x.toFixed(2)+'px,'+this.center.y.toFixed(2)+'px,0) scale('+sx+','+sy+') rotate('+rotation.toFixed(4)+'rad)'
    this.node.dataset.pose=String(pose)
    this.draw(pose,now/1000,action,frame.pose.gaze.x,drag)
  }
  dispose() {
    this.mountToken += 1
    this.releaseCurrentCanvas()
    this.atlasImg = null
    this.mountRoot = null
    this.masks=[]
    this.mirror=[]
    this.atlasPack=null
    this.resetPresentation()
  }
}
