import { win32 as path } from 'node:path'

const paths = {
  SYSTEMROOT: 'C:\\Windows', WINDIR: 'C:\\Windows', SYSTEMDRIVE: 'C:',
  COMSPEC: 'C:\\Windows\\System32\\cmd.exe', PROGRAMDATA: 'C:\\ProgramData', PROCESSOR_ARCHITECTURE: 'AMD64'
} as const
const profile = ['APPDATA','LOCALAPPDATA','USERPROFILE','TEMP','TMP'] as const
const main = 'dist/probe/electron/main/index.js'
const required = [main, 'dist/probe/electron/preload/index.cjs','dist/probe/renderer/index.html',
  'local-data/runtime/electron.exe'] as const

// Synthetic launch contract only. There is no child_process import and no
// production escape hatch. The caller supplies test doubles for all IO.
export type Inputs = Readonly<{
  root: string
  run: string
  args: readonly string[]
  manifest: { name: string; main: string }
  environment: readonly (readonly [string,string])[]
  verified: (absoluteFile: string) => boolean
}>

export type Launch = Readonly<{
  file: string
  cwd: string
  args: readonly [string,string]
  env: Readonly<Record<string,string>>
  shell: false
}>

export function planLaunch(input: Inputs, capture: (launch: Launch) => number): number {
  const { root, run, args, manifest } = input
  const unsafeSegment = (name: string) => !name || /[. ]$|[<>:"|?*\x00-\x1f]/.test(name) ||
    /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/i.test(name)
  if (root.slice(3).split('\\').some(unsafeSegment)) throw Error('root-segment')
  if (!/^[a-z]:\\/i.test(root) || root !== path.normalize(root) ||
      /[;"\0]/.test(root) || !/^[a-f0-9]{32}$/.test(run)) throw Error('root')
  if (args.length !== 1 || (args[0] !== '--strategy=A' && args[0] !== '--strategy=B')) throw Error('strategy')
  if (manifest.name !== 'dafeiyu-pet' || manifest.main !== main) throw Error('manifest')
  const env = new Map<string,string>()
  for (const [name,value] of input.environment) {
    const key = name.toUpperCase()
    if (env.has(key) || ['NODE_OPTIONS','NODE_PATH','ELECTRON_RUN_AS_NODE'].includes(key)) throw Error('environment')
    env.set(key,value)
  }
  for (const [key,value] of Object.entries(paths)) {
    if (env.get(key)?.toLowerCase() !== value.toLowerCase()) throw Error('system')
  }
  const clean: Record<string,string> = { ...paths, PATH: 'C:\\Windows\\System32;C:\\Windows' }
  for (const key of profile) clean[key] = path.join(root,'local-data','runs',run,key)
  for (const file of required) {
    if (input.verified(path.join(root,file)) !== true) throw Error('unverified')
  }
  const status = capture({
    file:path.join(root,'local-data/runtime/electron.exe'), cwd:root,
    args:[root,args[0]], env:clean, shell:false
  })
  if (!Number.isSafeInteger(status) || status < 0) throw Error('exit')
  return status
}
