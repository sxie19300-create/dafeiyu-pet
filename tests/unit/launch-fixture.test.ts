import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { planLaunch, type Inputs, type Launch } from './launch-fixture.js'

const base: Inputs = {
  root:'D:\\Phase 0\\大肥鱼', run:'a'.repeat(32), args:['--strategy=A'],
  manifest:{ name:'dafeiyu-pet', main:'dist/probe/electron/main/index.js' },
  environment:[['SystemRoot','C:\\Windows'],['WINDIR','C:\\Windows'],['systemdrive','C:'],
    ['ComSpec','C:\\Windows\\System32\\cmd.exe'],['ProgramData','C:\\ProgramData'],
    ['PROCESSOR_ARCHITECTURE','AMD64'],['Path','.;sentinel'],['HTTPS_PROXY','sentinel'],
    ['npm_config_node_options','sentinel'],['MY_KEY','sentinel'],['UserProfile','sentinel']],
  verified:()=>true
}

test('U0: dry launch with spaces preserves argv, rebuilds environment and propagates status', () => {
  const calls: Launch[] = []
  for (const option of ['--strategy=A','--strategy=B']) {
    const status = planLaunch({...base,args:[option]}, call => {calls.push(call);return 17})
    assert.equal(status,17)
    const value = calls.at(-1)!
    assert.equal(value.file,base.root+'\\local-data\\runtime\\electron.exe')
    assert.equal(value.cwd,base.root)
    assert.deepEqual(value.args,[base.root,option])
    assert.equal(value.shell,false)
    assert.ok(!JSON.stringify(value.env).includes('sentinel'))
    assert.equal(value.env.PATH,'C:\\Windows\\System32;C:\\Windows')
    for (const name of ['TEMP','TMP','LOCALAPPDATA','APPDATA','USERPROFILE']) {
      assert.equal(value.env[name],base.root+'\\local-data\\runs\\'+base.run+'\\'+name)
    }
  }
  assert.deepEqual(calls[0].env,calls[1].env)
})

test('U0: no launch on wrong manifest, unverified output, path or environment overrides', () => {
  let calls = 0
  const reject = (edit: Partial<Inputs>) => assert.throws(() => planLaunch({...base,...edit},() => ++calls))
  for (const args of [[],['--strategy=A','--strategy=B'],['--strategy','A'],['--strategy=a']]) reject({args})
  reject({root:'D:\\root\\..\\other'})
  for (const segment of ['x:y','.. \\test','trailing.','CON','COM1.log','LPT²','aux .txt','test?','name ']) {
    reject({root:'D:\\repo\\'+segment})
  }
  reject({run:'..'})
  reject({manifest:{...base.manifest,main:'index.js'}})
  for (const file of ['index.js','index.cjs','index.html','electron.exe']) reject({verified:path=>!path.endsWith(file)})
  for (const key of ['Node_Options','node_path','Electron_Run_As_Node','sYstemROOt']) {
    for (const value of ['','0','sentinel']) reject({environment:[...base.environment,[key,value]]})
  }
  reject({environment:base.environment.slice(1)})
  assert.equal(calls,0)
})
