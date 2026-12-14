import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const home = process.env.PROBE_HOST_HOME
if (!home || process.version !== 'v24.20.0' || process.arch !== 'x64' || process.platform !== 'win32' ||
    realpathSync(process.execPath).toLowerCase() !== join(home, 'AppData/Local/Programs/nodejs/node.exe').toLowerCase() ||
    Object.keys(process.env).some(key => /^(NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE)$/i.test(key))) {
  throw Error('Unexpected tool environment')
}
const shell = join(home, '.cache/codex-runtimes/codex-primary-runtime/dependencies/native/powershell/pwsh.exe')
execFileSync(shell, ['-NoLogo','-NoProfile','-NonInteractive','-File','tests/windows/verify-parent.ps1',
  String(process.pid),String(process.ppid)], { windowsHide:true, stdio:'inherit', timeout:10000 })
