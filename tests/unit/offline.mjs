import { registerHooks } from 'node:module'
import { readdirSync } from 'node:fs'

// Node 24 offline runner for this folder only. Preserve NodeNext .js imports
// in source and map only local fixture modules to erasable TypeScript.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '../../src/shared/motion.js' && context.parentURL === new URL('../../electron/main/single-display.ts', import.meta.url).href) return nextResolve('../../src/shared/motion.ts', context)
    if (context.parentURL?.startsWith(import.meta.url.slice(0, import.meta.url.lastIndexOf('/') + 1)) &&
        (/^\.\/[a-z-]+-fixture\.js$/.test(specifier) ||
          ['../../electron/main/state.js', '../../electron/main/single-display.js', '../../electron/main/ipc.js', '../../src/shared/motion.js'].includes(specifier))) {
      return nextResolve(specifier.slice(0, -3) + '.ts', context)
    }
    return nextResolve(specifier, context)
  }
})
const tests = readdirSync(new URL('.', import.meta.url)).filter(name => name.endsWith('.test.ts')).sort()
if (!tests.length) throw Error('No offline tests found')
for (const name of tests) await import('./' + name)
