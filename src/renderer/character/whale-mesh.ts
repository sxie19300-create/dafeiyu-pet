// Orthographic doll in metres. Build one closed, two-sided volume per key pose.
// UVs are in tile space. The exported neutral mesh uses the back view on the rear shell.
export type WhaleMesh = { vertices: Float32Array; indices: Uint16Array }
export const frames = {
  smile: 0, blink: 1, surprised: 2, cheer: 3, look: 4, jump: 5, stretch: 6, sleep: 7,
  dragged: 8, wave: 9, stride: 10, lift: 11, step: 12, stand: 13, profile: 14, back: 15,
  // 2026-12-15 新接入动作素材（与 outputs/action-images-20261215 的 01–10 一一对应）。
  tumbleStagger: 16, tumbleFallen: 17, tumbleDazed: 18, tumbleGetup: 19,
  cuddleReach: 20, cuddleHug: 21, cuddleNuzzle: 22,
  peekIn: 23, peekOut: 24, peekWake: 25,
} as const
export const atlasColumns = 4
export const frameCount = Object.keys(frames).length
export const atlasRows = Math.ceil(frameCount / atlasColumns)
export const grid = 64
const clamp = (v: number) => Math.max(0, Math.min(1, v))

export function buildVolume(alpha: Uint8Array, side: Uint8Array, rear: Uint8Array): WhaleMesh {
  const n = grid
  if ([alpha, side, rear].some(a => a.length !== n*n)) throw Error('invalid silhouette')
  const vertices: number[] = []
  const indices: number[] = []
  const ids = new Map<number, number>()
  const valid = (x: number, y: number) => x >= 0 && x < n && y >= 0 && y < n
  const filled = (x: number, y: number) => valid(x,y) && alpha[y*n+x] > 14
  // A one-cell apron preserves the subpixel edges of the texture.
  const solid = (x: number,y: number) => valid(x,y) && (filled(x,y) || filled(x-1,y) ||
    filled(x+1,y) || filled(x,y-1) || filled(x,y+1))
  function span(a: Uint8Array, y: number) {
    let l = n, r = 0
    for (let x=0;x<n;x++) if (a[Math.min(n-1,y)*n+x] > 100) { l=Math.min(l,x); r=x+1 }
    return r > l ? [l/n,r/n] : [0.45,0.55]
  }
  const widths = (a: Uint8Array) => Array.from({length:n+1}, (_,i) => span(a,i))
  const profile = widths(side), back = widths(rear), front = widths(alpha)
  function vertex(x: number,y: number) {
    const key = y*(n+1)+x
    const known = ids.get(key)
    if (known !== undefined) return known
    const id = vertices.length / 6
    ids.set(key,id)
    const u=x/n,v=y/n
    const [lo,hi] = front[y]
    const [bl,br] = back[y]
    const [sl,sr] = profile[y]
    const a = clamp((u-lo)/(hi-lo))
    // Round cross sections independently for the head, flared skirt, hair, and boots.
    const bell = (cx:number,cy:number,rx:number,ry:number) =>
      Math.sqrt(Math.max(0,1-((u-cx)/rx)**2-((v-cy)/ry)**2))
    const cranial = bell(.5,.31,.226,.21)
    const dress = bell(.5,.648,.205,.167)
    const feet = Math.max(bell(.451,.885,.046,.13), bell(.549,.885,.046,.13))
    const width = Math.min(.48, sr-sl)
    const depth = Math.max(.012, width*Math.sqrt(a*(1-a))*.49, cranial*.195, dress*.145, feet*.054)
    const center = -.045 * clamp((Math.abs(u-.5)-.16)*10) - .028 * clamp((v-.72)*6)
    vertices.push(u-.5,.5-v,center+depth,u,v,0, u-.5,.5-v,center-depth,br-(br-bl)*a,v,1)
    return id
  }
  const seam = (a:number,b:number) => indices.push(a,a+1,b,b,a+1,b+1)
  for (let y=0;y<n;y++) for(let x=0;x<n;x++) {
    if (!solid(x,y)) continue
    const a=vertex(x,y), b=vertex(x+1,y), c=vertex(x+1,y+1), d=vertex(x,y+1)
    indices.push(a,d,b,b,d,c, a+1,b+1,d+1,b+1,c+1,d+1)
    if (!solid(x,y-1)) seam(b,a)
    if (!solid(x+1,y)) seam(c,b)
    if (!solid(x,y+1)) seam(d,c)
    if (!solid(x-1,y)) seam(a,d)
  }
  return {vertices: new Float32Array(vertices), indices: new Uint16Array(indices)}
}
