// Offline J2e reference. Never opens process handles or infers missing events.
// One row represents the evidence between two successful accounting queries.
type Creation = Readonly<{
  kind: 'created'
  record: string
  pid: number
  createdAt: string
  handleMatched: boolean
  inThisJob: boolean
  independentlyListed: boolean
}>
type FailedAttempt = Readonly<{
  kind: 'attempt'
  record: string
  failureCode: number
  contribution: 'limit-counted' | 'not-counted'
  corroborated: boolean
}>
export type Reading = Readonly<{
  at: number
  total: number
  evidence: readonly (Creation | FailedAttempt)[]
}>
const array = (value: unknown): boolean => Array.isArray(value)
const dword = (n: number) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff

// Verdict is only about attribution. Even explained association failures block
// isolation acceptance. J2a–d are independent gates, never implied by this result.
export function reconcile(rows: readonly Reading[]) {
  const seen = new Set<string>()
  const instances = new Set<string>()
  let failedAttempt = false
  const reject = (reason: string, index: number) =>
    ({ explained: false, failedAttempt, reason, index } as const)
  if (!array(rows)) return reject('baseline', 0)
  const first: Reading = rows[0]
  if (!first || first.total !== 0 || !array(first.evidence) || first.evidence.length !== 0 ||
      !Number.isFinite(first.at) || first.at < 0 || rows.length < 2) return reject('baseline', 0)
  for (let i = 1; i < rows.length; i++) {
    const before = rows[i - 1]
    const row: Reading = rows[i]
    if (!row || !array(row.evidence)) return reject('missing-evidence', i)
    if (!Number.isFinite(row.at) || row.at < before.at || row.at - before.at > 500 ||
        !dword(row.total) || row.total < before.total) return reject('query-gap-or-rollback', i)
    let attributed = 0
    for (const e of row.evidence) {
      if (!e || typeof e.record !== 'string' || !e.record || e.record !== e.record.trim() || seen.has(e.record)) {
        return reject('invalid-or-duplicate-record', i)
      }
      seen.add(e.record)
      if (e.kind === 'attempt') {
        failedAttempt = true
        if (!dword(e.failureCode) || !e.failureCode || e.corroborated !== true) {
          return reject('attempt-unverified', i)
        }
        if (e.contribution === 'limit-counted') attributed++
        else if (e.contribution !== 'not-counted') return reject('unknown-outcome', i)
      } else if (e.kind === 'created') {
        // FILETIME stays decimal text to avoid rounding a 64-bit identity (ES2020+).
        if (!dword(e.pid) || !e.pid || typeof e.createdAt !== 'string') return reject('instance-unverified', i)
        const id = e.pid + '/' + e.createdAt
        if (!/^[1-9][0-9]{0,19}$/.test(e.createdAt) ||
            BigInt(e.createdAt) > 0xffffffffffffffffn || instances.has(id) ||
            e.handleMatched !== true || e.inThisJob !== true || e.independentlyListed !== true) {
          return reject('instance-unverified', i)
        }
        instances.add(id)
        attributed++
      } else return reject('unknown-record', i)
    }
    if (row.total - before.total !== attributed) return reject('unexplained-delta', i)
  }
  return { explained: true, failedAttempt, reason: 'matched', index: rows.length - 1 } as const
}

// Synthetic J2a–c. Each stop/cleanup query is also a J2e reading.
// A final pair cannot straddle a late arrival or outstanding reference.
export type Checkpoint = Reading & Readonly<{
  controlAlive: boolean
  jobHeld: boolean
  active: number
  assigned: number
  listed: number
  query: 'ok' | 'more-data' | 'failed'
  settled: readonly string[] // cumulative creation record IDs with signalled handles AND all references released
}>

export function cleanup(history: readonly Reading[], checks: readonly Checkpoint[]) {
  if (!array(history) || !array(checks)) return false
  const accounting = reconcile([...history, ...checks])
  if (!accounting.explained || accounting.failedAttempt || !history.length || checks.length < 2) return false
  const pending = new Set<string>()
  const settled = new Set<string>()
  for (const row of history) {
    for (const e of row.evidence) if (e.kind === 'created') pending.add(e.record)
  }
  let zeroSince: number | undefined
  for (const row of checks) {
    if (row.at - checks[0].at > 5000 || row.active > row.total ||
        row.controlAlive !== true || row.jobHeld !== true ||
        !dword(row.active) || !dword(row.assigned) || !dword(row.listed) ||
        row.listed > row.assigned || (row.query !== 'ok' && row.query !== 'more-data') ||
        !array(row.settled)) return false
    for (const e of row.evidence) {
      pending.add(e.record)
      zeroSince = undefined
    }
    const reported = new Set(row.settled)
    if (reported.size !== row.settled.length || [...settled].some(id => !reported.has(id))) return false
    for (const id of reported) {
      if (!pending.delete(id) && !settled.has(id)) return false
      settled.add(id)
    }
    if (row.query !== 'ok' || row.active || row.assigned || row.listed || pending.size) {
      zeroSince = undefined
    } else {
      zeroSince ??= row.at
    }
  }
  return zeroSince !== undefined && checks[checks.length - 1].at - zeroSince >= 100
}
