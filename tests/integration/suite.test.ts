import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'

const shell = join(process.env.PROBE_HOST_HOME!, '.cache/codex-runtimes/codex-primary-runtime/dependencies/native/powershell/pwsh.exe')
const required = ['J0:normal','J0:denied','J0:timeout','J2:held','T0:wire','T1:invalid','T2:stderr','T2:silence',
  'T2:slow','T2:order','T2:delay','T2:stale','T2:banner','T2:warning','J0:button','J0:controller',
  ...['B','A'].flatMap(strategy => ['J1','I1','I2a','I2b','O1','J2'].map(id => strategy + ':' + id))]
const completed = new Set<string>()

function verifyStaticOutputs() {
  const renderer = 'dist/probe/renderer'
  const html = readFileSync(join(renderer,'index.html'),'utf8')
  assert.ok(html.includes('http-equiv="Content-Security-Policy"'))
  const policy = html.match(/Content-Security-Policy" content="([^"]+)"/)?.[1]
  assert.equal(policy, "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-src 'none'")
  const assets = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(m=>m[1])
  assert.equal(assets.length,3)
  for (const asset of assets) assert.match(asset,/^\.\/assets\/[\w-]+\.(?:js|css|svg)$/)
  assert.deepEqual(assets.map(a=>a.slice(9)).sort(), readdirSync(join(renderer,'assets')).sort())
  const contents = (ext: string) => readFileSync(join(renderer,assets.find(a=>a.endsWith(ext))!))
  assert.deepEqual(contents('.svg'),readFileSync('tests/windows/target.svg'))
  assert.doesNotMatch(contents('.js').toString(),/\brequire\(|ipcRenderer|node:|https?:|\beval\(|WebSocket|\bfetch\(/)
  assert.doesNotMatch(contents('.css').toString(),/@import|url\(/)
  const bridge = readFileSync('dist/probe/electron/preload/index.cjs','utf8')
  assert.deepEqual([...bridge.matchAll(/require\("([^"]+)"\)/g)].map(m=>m[1]),['electron'])
  assert.deepEqual([...bridge.matchAll(/'probe:([a-z]+)'/g)].map(m=>m[1]).sort(),['act','read','snapshot'])
}

test('isolated Windows fixtures (no Electron)', { timeout: 100000 }, () => {
  verifyStaticOutputs()
  assert.equal(createHash('sha256').update(readFileSync(shell)).digest('hex'),
    'f2833e07a5a7d59153ffc63db83bd6b62f6c63ffd8b5b5099a2feadf6b605336')
  const cases: Record<string,string> = {normal:'J0',denied:'J0',timeout:'J0',controller:'J0',held:'J2',
    wire:'T0',invalid:'T1',stderr:'T2',silence:'T2',slow:'T2',order:'T2',delay:'T2',stale:'T2',banner:'T2',warning:'T2'}
  if (process.env.PROBE_MANUAL_STOP === '1') cases.button = 'J0'
  for (const [scenario,group] of Object.entries(cases)) {
    const script = scenario === 'controller' ? ['tests/windows/witness.ps1'] :
      ['tests/windows/job-control.ps1', '-Scenario',scenario]
    const result = spawnSync(shell, ['-NoLogo','-NoProfile','-NonInteractive','-File',
      ...script,'-Judge',String(process.pid)], {
      windowsHide:true, timeout:30000, encoding:'utf8', maxBuffer:4096
    })
    if (result.status !== 0 || result.stderr || result.error) {
      const reason = result.stdout?.match(/^BLOCKED [a-zA-Z0-9-]+(?: [0-9]+)?$/m)?.[0] ?? 'unverified'
      assert.fail(scenario + ' / ' + reason)
    }
    const evidence = JSON.parse(result.stdout)
    if (scenario === 'controller') {
      assert.deepEqual(Object.keys(evidence).sort(),['controlAlive','elapsed','knownExited','scenario'])
      assert.equal(evidence.scenario, scenario)
      assert.equal(evidence.controlAlive,true)
      assert.ok([2,3,4].includes(evidence.knownExited))
      assert.ok(Number.isSafeInteger(evidence.elapsed) && evidence.elapsed >= 0 && evidence.elapsed <= 5000)
      console.log(evidence)
      completed.add('J0:controller')
      continue
    }
    const fields = ['clean','consoles','elapsed','interval','outer','outside','resumed','scenario','total']
    if (scenario==='held') {
      fields.push('counts')
      assert.ok(Array.isArray(evidence.counts) && evidence.counts.length===4)
      for (const n of evidence.counts) assert.ok(Number.isInteger(n) && n>=0 && n<=evidence.total)
    }
    assert.deepEqual(Object.keys(evidence).sort(), fields.sort())
    assert.equal(evidence.scenario, scenario)
    assert.equal(evidence.outer, true)
    assert.equal(evidence.outside, true)
    assert.equal(evidence.resumed, scenario !== 'denied')
    assert.ok([0,1,2].includes(evidence.consoles))
    if (scenario === 'denied') assert.equal(evidence.consoles, 0)
    assert.equal(evidence.total, scenario === 'denied' ? 1 : 2 + evidence.consoles)
    assert.equal(evidence.clean, true)
    assert.ok(Number.isSafeInteger(evidence.interval) && Number.isSafeInteger(evidence.elapsed) &&
      evidence.interval >= 100 && evidence.interval <= evidence.elapsed && evidence.elapsed <= 5000)
    console.log(evidence)
    completed.add(group + ':' + scenario)
  }
})

test('required live evidence inventory', () => {
  assert.deepEqual(required.filter(id => !completed.has(id)), [], 'Unverified live cases')
})
