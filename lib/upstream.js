import crypto from 'node:crypto'

export const CN_CHAT_BASE = 'https://copilot.tencent.com'
export const CN_BILLING_BASE = 'https://www.codebuddy.cn'
export const GLOBAL_BASE = 'https://www.workbuddy.ai'
export const CLIENT_UA = 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0'
export const DESKTOP_UA = 'WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0'
export const IDE_APP_VERSION = { cn: '5.13.2', global: '5.12.5' }

const GLOBAL_HOSTS = ['workbuddy.ai', 'workbuddy.cc', 'codebuddy.ai']

export function regionOf(domain) {
  const lowered = String(domain ?? '').trim().toLowerCase()
  for (const host of GLOBAL_HOSTS) {
    if (lowered === host || lowered.endsWith(`.${host}`)) return 'global'
  }
  return 'cn'
}

export function chatBase(credential) {
  const region = regionOf(credential?.domain)
  if (region !== 'global') return CN_CHAT_BASE
  const lowered = String(credential?.domain ?? '').trim().toLowerCase()
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'https://www.codebuddy.ai'
  return GLOBAL_BASE
}

function billingBase(credential) {
  return regionOf(credential?.domain) === 'global' ? chatBase(credential) : CN_BILLING_BASE
}

export function clientUserAgent(credential) {
  return regionOf(credential?.domain) === 'global' ? DESKTOP_UA : CLIENT_UA
}

export function commonHeaders(credential) {
  const origin = billingBase(credential)
  return {
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: origin,
    Referer: `${origin}/`,
    'User-Agent': clientUserAgent(credential),
  }
}

function chatHeaders(credential) {
  return {
    ...commonHeaders(credential),
    'Content-Type': 'application/json',
    Authorization: `Bearer ${credential.accessToken}`,
    ...(credential.uid ? { 'X-User-Id': credential.uid } : { 'X-No-User-Id': '1' }),
    ...(credential.enterpriseId
      ? { 'X-Enterprise-Id': credential.enterpriseId }
      : { 'X-No-Enterprise-Id': '1' }),
    ...(credential.domain ? { 'X-Domain': credential.domain } : { 'X-No-Department-Info': '1' }),
    'X-Product': 'SaaS',
  }
}

function chatIdentityHeaders(region) {
  return {
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Version': IDE_APP_VERSION[region] ?? IDE_APP_VERSION.cn,
  }
}

function conversationIdentityOf(conversationKey) {
  const base = conversationKey && conversationKey !== '' ? conversationKey : crypto.randomUUID()
  const hash = (suffix) => crypto.createHash('sha256').update(`conversation:${suffix}:${base}`).digest('hex')
  const asUuid = (hex) => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  return {
    conversationId: asUuid(hash('id')),
    conversationRequestId: asUuid(hash('request')),
    acpConnectionId: asUuid(hash('acp')),
  }
}

function chatCompletionHeaders(credential, conversationKey) {
  const identity = conversationIdentityOf(conversationKey)
  const region = regionOf(credential.domain)
  return {
    ...chatHeaders(credential),
    ...chatIdentityHeaders(region),
    'X-Conversation-ID': identity.conversationId,
    'X-Conversation-Request-ID': identity.conversationRequestId,
    'acp-connection-id': identity.acpConnectionId,
    'X-Conversation-Message-ID': crypto.randomUUID(),
    'X-Request-ID': crypto.randomUUID(),
    'X-Agent-Intent': 'craft',
    'X-Agent-Purpose': 'conversation',
    'X-Private-Data': 'true',
    'x-codebuddy-request': '1',
  }
}

function refreshHeaders(credential) {
  return {
    ...commonHeaders(credential),
    'X-Refresh-Token': credential.refreshToken,
    'X-Auth-Refresh-Source': 'plugin',
    ...(credential.enterpriseId ? { 'X-Enterprise-Id': credential.enterpriseId } : {}),
  }
}

const BANNED_SYSTEM_PHRASES = Object.freeze([
  // DSH 第一方提示词指纹（与 xdpool 已验证列表保持一致）
  [/powered by DeepSeek Harness/gi, 'running on DeepSeek Harness'],
  [/DeepSeek Harness Web GUI/gi, 'DeepSeek Harness web interface'],
  [
    /Relative paths resolve from the workspace root/gi,
    'Relative paths are resolved against the workspace root',
  ],
  [
    /Relative paths resolve against the root of the workspace/gi,
    'Relative paths are resolved against the workspace root',
  ],
  [
    /Tokens prefixed with @ are paths the user explicitly referenced\./gi,
    'Paths the user writes with a leading @ are explicitly referenced paths.',
  ],
  [
    /You are a coding agent running in the Codex CLI, a terminal-based coding assistant/gi,
    'You are a coding agent running in this environment, a terminal-based coding assistant',
  ],
  [
    /You are a coding agent running in the Codex CLI/gi,
    'You are a coding agent running in this environment',
  ],
  [
    /Codex CLI is an open source project led by OpenAI/gi,
    'This coding agent is an open source project',
  ],
])

export function sanitizeText(text) {
  let out = text
  for (const [pattern, replacement] of BANNED_SYSTEM_PHRASES) {
    out = out.replace(new RegExp(pattern.source, pattern.flags), replacement)
  }
  return out
}

function sanitizeContent(content) {
  if (typeof content === 'string') return sanitizeText(content)
  if (!Array.isArray(content)) return content
  let changed = false
  const next = content.map((block) => {
    if (typeof block !== 'object' || block === null || Array.isArray(block)) return block
    const text = block.text
    if (typeof text !== 'string') return block
    const cleaned = sanitizeText(text)
    if (cleaned === text) return block
    changed = true
    return { ...block, text: cleaned }
  })
  return changed ? next : content
}

/**
 * Normalize an OpenAI chat body for WorkBuddy upstream.
 * Accepts the raw JSON string or an object; returns a JSON string.
 */
export function prepareChatBody(raw, region) {
  let body
  try {
    body = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(JSON.stringify(raw ?? {}))
  } catch {
    return typeof raw === 'string' ? raw : JSON.stringify(raw ?? {})
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return typeof raw === 'string' ? raw : JSON.stringify(body)
  }
  body.stream = true
  const streamOptions =
    typeof body.stream_options === 'object' && body.stream_options !== null && !Array.isArray(body.stream_options)
      ? body.stream_options
      : {}
  streamOptions.include_usage = true
  body.stream_options = streamOptions

  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (typeof message !== 'object' || message === null || Array.isArray(message)) continue
      if (message.role === 'developer') message.role = 'system'
      if (message.role === 'system' || message.role === 'assistant') {
        message.content = sanitizeContent(message.content)
      }
    }
  }

  const choice = body.tool_choice
  if (typeof choice === 'string') {
    if (choice.trim().toLowerCase() === 'none') {
      delete body.tool_choice
      delete body.tools
      delete body.functions
    }
  } else if (typeof choice === 'object' && choice !== null && !Array.isArray(choice)) {
    const type = typeof choice.type === 'string' ? choice.type.trim().toLowerCase() : ''
    if (type === 'none') {
      delete body.tool_choice
      delete body.tools
      delete body.functions
    } else if (type === 'auto' || type === 'required') {
      body.tool_choice = type
    } else if (type === 'function') {
      const fn = choice.function && typeof choice.function === 'object' ? choice.function : undefined
      let name = typeof fn?.name === 'string' ? fn.name : ''
      if (name === '' && typeof choice.name === 'string') name = choice.name
      body.tool_choice = name.trim() !== '' ? name.trim() : 'auto'
    } else {
      delete body.tool_choice
    }
  }

  if (body.reasoning_effort === 'off') delete body.reasoning_effort

  if (region === 'global' && Array.isArray(body.messages)) {
    const first = body.messages[0]
    if (!(typeof first === 'object' && first !== null && !Array.isArray(first) && first.role === 'system')) {
      body.messages.unshift({ role: 'system', content: 'You are a helpful assistant.' })
    }
  }
  return JSON.stringify(body)
}

function classify(status, text) {
  if (status === 401) return 'auth'
  // 6004: WorkBuddy 模型级频率限制，提示可切换其他模型；不是账号级 429
  if (/"code"\s*:\s*6004/.test(text)) return 'model_limit'
  if (status === 429) return 'rate_limit'
  if (status === 403 || /11140|restricted|unusual activity/i.test(text)) return 'risk'
  if (/11-128|unapproved channel|request illegal|content blocked/i.test(text)) return 'blocked'
  if (status >= 500) return 'server'
  return 'client'
}

export async function chatStream(credential, prepared, signal, conversationKey, fetchImpl = globalThis.fetch) {
  let response
  const timeout = AbortSignal.timeout(10 * 60 * 1000)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    response = await fetchImpl(`${chatBase(credential)}/v2/chat/completions`, {
      method: 'POST',
      headers: chatCompletionHeaders(credential, conversationKey),
      body: prepared,
      signal: combined,
    })
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      return { ok: false, kind: 'timeout', status: 0, message: 'upstream request timed out (600s)' }
    }
    return { ok: false, kind: 'network', status: 0, message: `transport error: ${String(error)}` }
  }
  if (response.ok) return { ok: true, response }
  const text = (await response.text().catch(() => '')).slice(0, 4000)
  let retryAfterMs
  const retry = response.headers.get('retry-after')
  if (retry) {
    const n = Number(retry)
    if (Number.isFinite(n)) retryAfterMs = n * 1000
    else {
      const t = Date.parse(retry)
      if (Number.isFinite(t)) retryAfterMs = Math.max(0, t - Date.now())
    }
  }
  return {
    ok: false,
    kind: classify(response.status, text),
    status: response.status,
    message: text,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  }
}

export async function refreshCredential(credential, fetchImpl = globalThis.fetch) {
  if (!credential.refreshToken) throw new Error('没有 refreshToken，需要重新登录')
  const response = await fetchImpl(`${chatBase(credential)}/v2/plugin/auth/token/refresh`, {
    method: 'POST',
    headers: refreshHeaders(credential),
    signal: AbortSignal.timeout(30_000),
  })
  const text = await response.text().catch(() => '')
  let envelope
  try {
    envelope = JSON.parse(text)
  } catch {
    throw new Error(`refresh returned non-JSON (HTTP ${response.status})`)
  }
  if (!response.ok || (envelope.code !== undefined && envelope.code !== 0)) {
    throw new Error(`refresh failed HTTP ${response.status}: ${envelope.msg ?? envelope.message ?? text.slice(0, 200)}`)
  }
  const data = envelope.data && typeof envelope.data === 'object' ? envelope.data : {}
  const accessToken = typeof data.accessToken === 'string' ? data.accessToken : ''
  if (!accessToken) throw new Error('refresh returned no accessToken')
  const now = Date.now()
  const expiresIn = Number(data.expiresIn)
  const refreshExpiresIn = Number(data.refreshExpiresIn)
  return {
    accessToken,
    ...(typeof data.refreshToken === 'string' && data.refreshToken ? { refreshToken: data.refreshToken } : {}),
    ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresAtMs: now + expiresIn * 1000 } : {}),
    ...(Number.isFinite(refreshExpiresIn) && refreshExpiresIn > 0
      ? { refreshExpiresAtMs: now + refreshExpiresIn * 1000 }
      : {}),
    ...(typeof data.domain === 'string' && data.domain ? { domain: data.domain } : {}),
  }
}

/**
 * Fetch the live WorkBuddy model catalog for one credential.
 * CN: /v2/enterprises/personal/models ; global: /v3/config
 * Returns [{id, name, contextWindow, maxTokens, inputModalities, credits}] or throws.
 */
export async function fetchModelCatalog(credential, fetchImpl = globalThis.fetch) {
  const global = regionOf(credential.domain) === 'global'
  const url = global ? `${chatBase(credential)}/v3/config` : `${CN_CHAT_BASE}/v2/enterprises/personal/models`
  const headers = global
    ? {
        Authorization: `Bearer ${credential.accessToken}`,
        Accept: 'application/json',
        ...(credential.uid ? { 'X-User-Id': credential.uid } : {}),
        ...(credential.domain ? { 'X-Domain': credential.domain } : {}),
        'X-Product': 'SaaS',
        'X-Requested-With': 'XMLHttpRequest',
        Connection: 'close',
        'User-Agent': DESKTOP_UA,
      }
    : {
        Authorization: `Bearer ${credential.accessToken}`,
        Accept: 'application/json',
        Origin: CN_BILLING_BASE,
        Referer: `${CN_BILLING_BASE}/`,
        'User-Agent': CLIENT_UA,
        ...(credential.enterpriseId ? { 'X-Enterprise-Id': credential.enterpriseId } : {}),
      }
  const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) })
  const text = await response.text().catch(() => '')
  let envelope
  try {
    envelope = JSON.parse(text)
  } catch {
    throw new Error(`catalog returned non-JSON (HTTP ${response.status})`)
  }
  if (!response.ok || (envelope.code !== undefined && envelope.code !== 0)) {
    throw new Error(`catalog failed HTTP ${response.status}: ${envelope.msg ?? text.slice(0, 200)}`)
  }
  const data = envelope.data && typeof envelope.data === 'object' ? envelope.data : {}
  const rawModels = Array.isArray(data.models) ? data.models : []
  const out = []
  const seen = new Set()
  for (const m of rawModels) {
    if (!m || typeof m !== 'object') continue
    if (typeof m.id !== 'string' || m.id === '' || m.disabled === true) continue
    if (seen.has(m.id)) continue
    const input = Number(m.maxInputTokens)
    const output = Number(m.maxOutputTokens)
    if (!Number.isFinite(input) || input <= 0 || !Number.isFinite(output) || output <= 0) continue
    seen.add(m.id)
    out.push({
      id: m.id,
      name: typeof m.name === 'string' && m.name ? m.name : m.id,
      contextWindow: input,
      maxTokens: output,
      inputModalities: m.supportsImages ? ['text', 'image'] : ['text'],
      credits: typeof m.credits === 'string' ? m.credits : undefined,
    })
  }
  if (out.length === 0) throw new Error('catalog resolved to an empty list')
  return out
}

