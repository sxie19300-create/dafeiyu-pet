import { run } from 'node:test'
import { readdirSync } from 'node:fs'
import { resolve, relative } from 'node:path'
const list = (root, suffix) => readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(f => f.isFile() && f.name.endsWith(suffix))
  .map(f => relative(root, resolve(f.parentPath, f.name)).slice(0, -suffix.length)).sort()
const source = list('tests/unit', '.test.ts')
const root = 'dist/probe/tests/unit'
const built = list(root, '.test.js')
if (!source.length || JSON.stringify(source) !== JSON.stringify(built)) throw Error('Missing or stale tests')
const files = built.map(file => resolve(root, file + '.test.js'))
const missing = new Set(files)
let complete = false
for await (const { type, data } of run({ files })) {
  if (type === 'test:fail') {
    console.error('Failed:', data.name)
    process.exitCode = 1
  }
  if (type !== 'test:summary') continue
  const c = data.counts
  if (!data.success || !c.tests || c.failed || c.skipped || c.todo || c.cancelled || c.passed !== c.tests) {
    process.exitCode = 1
  }
  if (data.file) {
    missing.delete(resolve(data.file))
    console.log(relative(root, data.file), c.passed, '/', c.tests)
  } else {
    complete = true
    console.log('Total:', c.passed, '/', c.tests)
  }
}
if (!complete || missing.size) throw Error('Incomplete test evidence')
