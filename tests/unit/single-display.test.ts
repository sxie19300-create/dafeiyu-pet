import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { SingleDisplay, type LayoutSample } from '../../electron/main/single-display.js'

const screen: LayoutSample = {
  paths:1, monitors:1, displays:1, primary:true, identity:'fixture-A', mappingVerified:true,
  physical:{x:0,y:0,width:2560,height:1600}, bounds:{x:0,y:0,width:1280,height:800},
  workArea:{x:0,y:0,width:1280,height:752}, scaleFactor:2, rotation:0
}

test('L0: require two complete readings and keep A/B on the same work-area path', () => {
  for (const strategy of ['A','B'] as const) {
    const m = new SingleDisplay(strategy, () => {})
    assert.equal(m.observe(screen,1),false)
    assert.throws(() => m.frame(1,0,120,10))
    assert.equal(m.observe(screen,1),true)
    for (const hz of [10,20] as const) for (const speed of [120,240] as const) {
      for (let at=0; at<=8000; at+=25) {
        const f = m.frame(1,at,speed,hz)
        assert.deepEqual(f.center,{x:640,y:376})
        if (at === 75 && speed === 240) assert.equal(f.anchor.x,418)
        if (strategy === 'A') assert.deepEqual(f.bounds,screen.bounds)
        else {
          if (at === 75 && speed === 240) assert.equal(f.windowAnchor.x, hz === 10 ? 400 : 412)
          assert.equal(f.bounds.x+160, Math.round(f.windowAnchor.x))
          assert.equal(f.bounds.y+208, Math.round(f.anchor.y))
          assert.ok(f.bounds.x >= 0 && f.bounds.x+320 <= 1280 && f.bounds.y >= 0 && f.bounds.y+336 <= 752)
        }
      }
    }
  }
})

test('L0: reject missing, multiple, mirrored, uncalibrated or undersized layouts', () => {
  for (const edit of [{paths:0},{paths:2},{monitors:2},{displays:2},{primary:false},{identity:''},
    {mappingVerified:false},{scaleFactor:1.5},{scaleFactor:NaN},{rotation:15},
    {physical:{...screen.physical,x:8000}},{bounds:{...screen.bounds,y:-1}},
    {workArea:{...screen.workArea,width:799}},{workArea:{...screen.workArea,x:-1}}]) {
    let revoked=0
    const m = new SingleDisplay('A', () => {revoked++})
    m.observe(screen,1)
    m.observe(screen,1)
    assert.equal(m.observe({...screen,...edit},1),false)
    assert.equal(revoked,1)
    assert.throws(() => m.frame(m.generation,0,120,10))
    assert.equal(m.observe(screen,1),false)
    assert.equal(m.observe(screen,2),false)
    assert.equal(m.observe(screen,2),true)
  }
})

test('L0: work-area, identity and explicit topology changes invalidate in-flight data', () => {
  const m = new SingleDisplay('B',()=>{})
  m.observe(screen,1)
  m.observe(screen,1)
  const next = {...screen,identity:'fixture-B'}
  assert.equal(m.observe(next,1),false)
  assert.equal(m.generation,2)
  assert.throws(() => m.frame(1,0,120,10))
  assert.equal(m.observe(next,2),true)
  assert.equal(m.observe({...next,workArea:{...next.workArea,height:750}},2),false)
  m.invalidate()
  assert.equal(m.observe(next,3),false)
  assert.equal(m.observe(next,4),false)
  assert.equal(m.observe(next,4),true)
  assert.equal(m.observe(null,4),false)
})
