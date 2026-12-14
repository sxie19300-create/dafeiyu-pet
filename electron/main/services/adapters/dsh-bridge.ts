// DSHBridge：隔离的本地模型桥接层（SPEC 14.1 / 16 章）。
//
// 安全边界：
//   - 默认关闭，不假设外部服务存在；
//   - 默认仅允许访问本机环回地址（127.0.0.1 / localhost / [::1]），阻止未经授权的外联；
//   - 密钥绝不写入代码或日志，仅按需从本地环境变量 DSH_API_KEY 读取；
//   - 所有网络超时/取消通过 AbortSignal 透传，单次请求严格有界。

export type DshChatMessage = Readonly<{
  role: 'system' | 'user'
  content: string
}>

export type DshBridgeRequest = Readonly<{
  endpoint: string
  model: string
  messages: readonly DshChatMessage[]
  timeoutMs: number
  signal?: AbortSignal
  /** 若提供回调，则尝试 SSE 流式解析增量文本；不支持流式的端点自动回退一次性 JSON。 */
  onDelta?: (delta: string) => void
}>

export type EndpointTestResult = Readonly<{
  ok: boolean
  status: number
  latencyMs: number
  error: string | null
}>

export type DshBridgeResponse = Readonly<{
  ok: boolean
  rawText: string
  error: string | null
}>

export interface IDshTransport {
  complete(request: DshBridgeRequest): Promise<DshBridgeResponse>
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/** 校验端点是否合法且属于允许的本地环回接口（SPEC 16 章）。 */
export function isAllowedLocalEndpoint(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

export class LoopbackHttpDshTransport implements IDshTransport {
  private readonly allowNonLoopback: boolean
  private readonly apiKeyProvider: () => string | undefined

  constructor(options?: Readonly<{ allowNonLoopback?: boolean; apiKeyProvider?: () => string | undefined }>) {
    this.allowNonLoopback = options?.allowNonLoopback ?? false
    this.apiKeyProvider = options?.apiKeyProvider ?? (() => process.env['DSH_API_KEY'])
  }

  async complete(request: DshBridgeRequest): Promise<DshBridgeResponse> {
    if (!this.allowNonLoopback && !isAllowedLocalEndpoint(request.endpoint)) {
      return Object.freeze({ ok: false, rawText: '', error: 'endpoint-not-loopback' })
    }
    const controller = new AbortController()
    const onExternalAbort = (): void => controller.abort()
    if (request.signal) {
      if (request.signal.aborted) {
        return Object.freeze({ ok: false, rawText: '', error: 'aborted' })
      }
      request.signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const timer = setTimeout(() => controller.abort(), Math.max(500, request.timeoutMs))
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      const key = this.apiKeyProvider()?.trim()
      if (key && key.length > 0) headers['Authorization'] = `Bearer ${key}`
      const wantStream = typeof request.onDelta === 'function'
      const response = await fetch(request.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: request.model,
          temperature: 0.6,
          max_tokens: 200,
          ...(wantStream ? { stream: true } : {}),
          messages: request.messages,
        }),
        signal: controller.signal,
      })
      if (!response.ok) {
        return Object.freeze({ ok: false, rawText: '', error: `http-${response.status}` })
      }
      const contentType = response.headers.get('content-type') ?? ''
      if (wantStream && contentType.includes('text/event-stream') && response.body) {
        const full = await readSseStream(response.body, request.onDelta!)
        if (full.length === 0) return Object.freeze({ ok: false, rawText: '', error: 'empty-response' })
        return Object.freeze({ ok: true, rawText: full, error: null })
      }
      const json: unknown = await response.json()
      const text = extractCompletionText(json)
      if (text === null) return Object.freeze({ ok: false, rawText: '', error: 'empty-response' })
      return Object.freeze({ ok: true, rawText: text, error: null })
    } catch (error) {
      const aborted = controller.signal.aborted
      return Object.freeze({
        ok: false,
        rawText: '',
        error: aborted ? 'timeout-or-aborted' : (error instanceof Error ? error.message : 'network-error'),
      })
    } finally {
      clearTimeout(timer)
      request.signal?.removeEventListener('abort', onExternalAbort)
    }
  }
}

function extractCompletionText(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null
  const record = payload as Record<string, unknown>
  // 支持 OpenAI Chat Completions 响应或 DSH 精简响应（{ text }）。
  if (typeof record['text'] === 'string') return record['text']
  const choices = record['choices']
  if (!Array.isArray(choices) || choices.length === 0) return null
  const first = choices[0] as Record<string, unknown> | undefined
  const message = first?.['message'] as Record<string, unknown> | undefined
  return typeof message?.['content'] === 'string' ? message['content'] : null
}

/** 解析单行 OpenAI SSE `data: {...}` 增量片段。 */
export function parseSseDelta(line: string): string {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return ''
  const payload = trimmed.slice(5).trim()
  if (payload === '' || payload === '[DONE]') return ''
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>
    if (typeof parsed['delta'] === 'string') return parsed['delta']
    const choices = parsed['choices']
    if (!Array.isArray(choices) || choices.length === 0) return ''
    const first = choices[0] as Record<string, unknown> | undefined
    const delta = first?.['delta'] as Record<string, unknown> | undefined
    return typeof delta?.['content'] === 'string' ? delta['content'] : ''
  } catch {
    return ''
  }
}

async function readSseStream(
  body: ReadableStream<Uint8Array>,
  onDelta: (delta: string) => void,
): Promise<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let acc = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let nl = buf.indexOf('\n')
    while (nl >= 0) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      const piece = parseSseDelta(line)
      if (piece.length > 0) { acc += piece; onDelta(piece) }
      nl = buf.indexOf('\n')
    }
  }
  return acc
}

/** 本地环回端点一键连通性探活（设置页专用）。 */
export async function testLocalEndpoint(
  endpoint: string,
  model: string,
  timeoutMs = 5_000,
): Promise<EndpointTestResult> {
  if (!isAllowedLocalEndpoint(endpoint)) {
    return Object.freeze({ ok: false, status: 0, latencyMs: 0, error: 'endpoint-not-loopback' })
  }
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(500, timeoutMs))
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] }),
      signal: controller.signal,
    })
    const latencyMs = Date.now() - started
    return Object.freeze({ ok: res.ok, status: res.status, latencyMs, error: res.ok ? null : `http-${res.status}` })
  } catch (error) {
    return Object.freeze({
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      error: controller.signal.aborted ? 'timeout' : (error instanceof Error ? error.message : 'network-error'),
    })
  } finally {
    clearTimeout(timer)
  }
}
