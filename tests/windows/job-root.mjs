import { connect } from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import { finished } from 'node:stream/promises'
import { Lines, Exchange } from '../../dist/probe/tests/unit/pipe-fixture.js'
import { decode } from '../../dist/probe/tests/unit/coverage-fixture.js'

const scenario = process.argv[2]
const pipe = process.argv[3]
const peer = ['wire','invalid','stderr','silence','slow','order','delay','stale','banner','warning'].includes(scenario)
if ((!peer && !['normal','timeout','controller','button'].includes(scenario)) || !/^[0-9a-f]{32}$/.test(pipe)) process.exit(2)
const socket = connect('\\\\.\\pipe\\' + pipe)
const hold = setTimeout(() => process.exit(3), scenario==='button'?23000:15000)
await once(socket,'connect')
const env = {}
const shell = process.env.PROBE_PEER
for (const key of ['SystemRoot','WINDIR','SystemDrive','ComSpec','Path','ProgramData','PROCESSOR_ARCHITECTURE',
  'TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA']) {
  assert.ok(process.env[key])
  env[key] = process.env[key]
}
const child = spawn(peer ? shell : process.execPath, peer ?
  ['-NoLogo','-NoProfile','-NonInteractive','-File',resolve('tests/windows/pipe-peer.ps1'),'-Scenario',scenario] :
  ['tests/windows/job-leaf.mjs'], {
  env, stdio:['pipe','pipe','pipe'], windowsHide:true, shell:false
})
const childExit = once(child,'exit')
const sid = '0123456789abcdef0123456789abcdef'
const encode = (type, seq, extra = {}) => JSON.stringify({ v:3,type,sid,seq,...extra }) + '\n'
const hello = encode('hello',0,{mainPid:101,hwnd:'0000000000000010'})
const poll = encode('poll',1)
const lines = new Lines()
const received = []
const chunks = []
let size = 0
let stderr = Buffer.alloc(0)
let readyAt
let startedAt
let alarm
let rejected = false
const partial = []
const arrivals = []
const exchange = new Exchange(sid, child)
function timedReceive(data) {
  const elapsed = performance.now() - startedAt
  if (scenario === 'delay') {
    assert.ok(rejected && elapsed >= 5000)
    lines.push(data,line => received.push(line))
    assert.throws(() => exchange.receive(elapsed,child,data))
    return
  }
  if (readyAt === undefined) {
    lines.push(data, line => {
      assert.deepEqual(decode(line),{type:'ready',sid,seq:0})
      exchange.receive(elapsed,child,Buffer.from(line))
      readyAt = performance.now()
      exchange.poll(elapsed)
      child.stdin.end(poll)
      if (scenario === 'slow') alarm = setTimeout(() => {
        assert.ok(arrivals.some(at => at < 1000))
        assert.throws(() => exchange.tick(performance.now()-startedAt), /invalid-session/)
        rejected = true
      },1050)
    })
  } else if (['order','stale','banner','warning'].includes(scenario)) {
    lines.push(data,line => {
      assert.equal(rejected,false)
      assert.ok(performance.now()-readyAt < 1000)
      if (scenario==='order' || scenario==='stale') {
        assert.deepEqual(decode(line),{type:'sample',sid:scenario==='order'?sid:'a'.repeat(32),
          seq:scenario==='order'?2:1,layout:1,changed:true,complete:false,cross:false,
          unclassified:false,screens:[],global:'unknown',reason:2})
      } else assert.equal(line,scenario+'\n')
      assert.throws(() => exchange.receive(elapsed,child,Buffer.from(line)), /invalid-session/)
      rejected = true
    })
  } else {
    const sincePoll = performance.now()-readyAt
    if (sincePoll < 1000) exchange.receive(elapsed,child,data)
    arrivals.push(sincePoll)
    partial.push(data)
  }
}
child.stderr.on('data', data => {
  assert.equal(scenario,'stderr')
  assert.throws(() => exchange.receive(0, child, data, 'stderr'), /invalid-session/)
  assert.ok(stderr.length+data.length <= 32)
  stderr = Buffer.concat([stderr,data])
})
if (!peer) {
  const [ready] = await once(child.stdout,'data')
  assert.equal(ready.toString(),'ready')
} else {
  const [signal] = await once(child.stdout,'data')
  assert.deepEqual(signal,Buffer.from([1]))
  child.stdout.on('data', data => {
    size += data.length
    assert.ok(size<=16384)
    if (scenario === 'invalid') chunks.push(data)
    else if (['slow','order','delay','stale','banner','warning'].includes(scenario)) timedReceive(data)
    else lines.push(data, line => {
      if (scenario === 'silence') readyAt = performance.now()
      received.push(line)
    })
  })
}
socket.write(String(child.pid) + '\n')
const [reply] = await once(socket,'data')
if (reply.toString() !== 'go' || scenario === 'timeout') process.exit(5)
let vectors
startedAt = performance.now()
if (['slow','order','delay','stale','banner','warning'].includes(scenario)) {
  if (scenario === 'delay') alarm = setTimeout(() => {
    assert.throws(() => exchange.tick(performance.now()-startedAt), /invalid-session/)
    rejected = true
  },5050)
  child.stdin.write(hello)
} else if (scenario === 'wire') {
  for (const byte of Buffer.from('全屏测试\n')) child.stdin.write(Buffer.from([byte]))
  child.stdin.end(hello + poll + encode('stop',2))
} else if (scenario === 'invalid') {
  vectors = [poll,poll.padStart(511),poll.padStart(512),poll.padStart(513),' '.repeat(512),
    '\ufeff'+poll,poll.replace('\n','\r\n'),'\r','\n',poll.trimEnd(),Buffer.from([0xc0,0xaf,10]),
    poll.replace('{','{"sid":"x",'),poll.replace('"sid"','"\\u0073id"'),poll.replace('"sid"','"Sid"'),
    poll.replace('"seq":1','"seq":{}'),poll.trimEnd()+'{}\n',poll.replace('"seq":1','"seq":1.0')]
    .map(v => Buffer.from(v))
  child.stdin.write(Buffer.from([vectors.length]))
  for (const vector of vectors) {
    const n = Buffer.alloc(2)
    n.writeUInt16LE(vector.length)
    child.stdin.write(n)
    child.stdin.write(vector)
  }
  child.stdin.end()
} else if (scenario === 'silence') child.stdin.write(hello)
else if (scenario === 'stderr') child.stdin.end(hello)
else child.stdin.end()
const [code] = await childExit
const exitedAt = performance.now()
await Promise.all([finished(child.stdout),finished(child.stderr)])
assert.equal(code,0)
assert.ok(stderr.equals(Buffer.from(scenario==='stderr' ? 'synthetic-fault\n' : '')))
lines.end()
if (scenario==='wire') {
  assert.equal(received.length,3)
  assert.equal(received[0],'全屏测试\n')
  assert.deepEqual(decode(received[1]),{type:'ready',sid,seq:0})
  const s = decode(received[2])
  assert.deepEqual(s,{type:'sample',sid,seq:1,layout:1,changed:true,complete:false,cross:false,
    unclassified:false,screens:[{x:0,y:0,w:2560,h:1600,c:0,u:2}],global:'unknown',reason:2})
} else if (scenario==='invalid') {
  const data = Buffer.concat(chunks)
  let offset = 0
  for (const [i,vector] of vectors.entries()) {
    assert.equal(data[offset++],i<3?1:0)
    const bytes = data.subarray(offset,offset+vector.length)
    assert.deepEqual(bytes,vector)
    const parse = () => {
      const stream = new Lines()
      stream.push(bytes, line => assert.equal(decode(line).type,'poll'))
      stream.end()
    }
    if (i<3) parse()
    else assert.throws(parse)
    offset += vector.length
  }
  assert.equal(data.length,offset)
} else if (['slow','order','delay','stale','banner','warning'].includes(scenario)) {
  clearTimeout(alarm)
  assert.ok(rejected && size>0)
  if (scenario==='slow') {
    assert.ok(Buffer.concat(partial).equals(Buffer.from('{      ')))
    assert.ok(arrivals.length >= 2 && arrivals.at(-1) - arrivals[0] >= 800)
    assert.ok(arrivals[0] < 500 && arrivals.at(-1) >= 1000)
  }
  if (scenario==='delay') assert.deepEqual(received,[encode('ready',0)])
} else if (scenario==='silence') {
  assert.equal(received.length,1)
  assert.deepEqual(decode(received[0]),{type:'ready',sid,seq:0})
  assert.ok(exitedAt-readyAt>=2900 && exitedAt-readyAt<4500)
} else assert.equal(size,0)
socket.end()
clearTimeout(hold)
