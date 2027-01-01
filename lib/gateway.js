import crypto from 'node:crypto'
import http from 'node:http'
import { OAuthManager } from './oauth.js'
import { renderPanel } from './panel.js'
import { Store } from './store.js'
import { chatStream, prepareChatBody, refreshCredential, fetchModelCatalog } from './upstream.js'

const DEFAULT_MODELS = [
  ['cn:hy4std', 'Hy4', 960000, 64000, true],
  ['cn:hy4flash-free', 'Hy4 flash', 960000, 64000, true],
  ['cn:glm-5.3', 'GLM-5.3', 1000000, 131072, true],
  ['cn:deepseek-v4-flash', 'Deepseek-V4-Flash', 1000000, 50000, true],
  ['cn:hy4flash', 'Hy4 flash', 960000, 64000, true],
  ['cn:glm-5.4', 'GLM-5.4', 1000000, 32768, true],
  ['cn:glm-5.3-flash', 'GLM-5.3-Flash', 1000000, 131072, true],
  ['cn:deepseek-v4-pro', 'Deepseek-V4-Pro', 1000000, 393216, true],
  ['cn:minimax-m4', 'MiniMax-M4', 1000000, 128000, true],
  ['cn:kimi-k3.1-pro', 'Kimi-K3.1-Pro', 1000000, 32000, true],
  ['cn:deepseek-v4.1-flash', 'Deepseek-V4.1-Flash', 1000000, 50000, true],
  ['global:gemini-4-hydrogen', 'Gemini-4-Hydrogen', 1000000, 64000, true],
  ['global:hy4flash', 'Hy4 flash', 960000, 64000, true],
  ['global:gpt-6.3-astra', 'GPT-6.3-Astra', 1000000, 64000, true],
  ['global:deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', 1000000, 64000, true],
  ['global:gpt-6.2-astra', 'GPT-6.2-Astra', 1000000, 64000, true],
  ['global:grok-4.7', 'Grok-4.7', 1000000, 64000, true],
  ['global:kimi-k3.1-pro', 'Kimi-K3.1-Pro', 1000000, 64000, true],
  ['global:minimax-m3.1-flash', 'MiniMax-M3.1-Flash', 1000000, 64000, true],
  ['global:hy4flash-free', 'Hy4 flash', 960000, 64000, true],
  ['global:gpt-6.2-sol', 'GPT-6.2-Sol', 1000000, 64000, true],
  ['global:glm-5.4', 'GLM-5.4', 1000000, 32768, true],
  ['global:gpt-6-astra', 'GPT-6-Astra', 1000000, 64000, true],
  ['global:hy4std', 'Hy4', 960000, 64000, true],
  ['global:deepseek-v4.1-flash-sg', 'DeepSeek-V4.1-Flash', 1000000, 64000, true],
  ['global:qwen4-max', 'Qwen4-Max', 1000000, 64000, true],
  ['global:kimi-k3.1-pro-highspeed', 'Kimi-K3.1-Pro-Highspeed', 1000000, 64000, true],
  ['global:hy4-preview', 'Hy4 Preview', 1000000, 64000, true],
].map(([id, name, contextWindow, maxTokens, vision]) => ({
  id,
  name,
  contextWindow,
  maxTokens,
  inputModalities: vision ? ['text', 'image'] : ['text'],
}))

function json(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    ...extraHeaders,
  })
  res.end(text)
}

function errorBody(message, type = 'invalid_request_error', code = null) {
  return { error: { message, type, ...(code ? { code } : {}) } }
}

function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false
    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > limit) {
        done = true
        const error = Object.assign(new Error('request body too large'), { status: 413 })
        reject(error)
        // 不立刻 destroy：让上层先回 413，再排空连接
        req.pause()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', reject)
  })
}

function bearer(req) {
  const h = req.headers.authorization
  if (typeof h === 'string' && /^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim()
  const x = req.headers['x-api-key']
  return typeof x === 'string' ? x.trim() : ''
}

function timingSafeEqual(a, b) {
  const ab = Buffer.from(String(a))
  const bb = Buffer.from(String(b))
  if (ab.length !== bb.length) return false
  return crypto.timingSafeEqual(ab, bb)
}

function pickUsage(u) {
  if (!u || typeof u !== 'object') return null
  const prompt = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0
  const completion = Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0
  const total = Number(u.total_tokens ?? prompt + completion) || 0
  if (prompt === 0 && completion === 0 && total === 0) return null
  return { promptTokens: prompt, completionTokens: completion, totalTokens: total }
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text
        return ''
      })
      .join('')
  }
  return ''
}

function conversationKeyOf(req, body) {
  const header = req.headers['x-conversation-id']
  if (typeof header === 'string' && header.trim() !== '') return header.trim()
  if (typeof body.user === 'string' && body.user.trim() !== '') return body.user.trim()
  const firstUser = Array.isArray(body.messages) ? body.messages.find((m) => m?.role === 'user') : null
  if (firstUser) {
    const text = textOfContent(firstUser.content)
    if (text) return crypto.createHash('sha256').update(text.slice(0, 2000)).digest('hex').slice(0, 32)
  }
  return crypto.randomUUID()
}

export function createGateway(options = {}) {
  const store =
    options.store ??
    new Store({
      dshHome: options.dshHome,
      dataDir: options.dataDir,
      port: options.port,
      host: options.host,
      apiKey: options.apiKey,
      apiKeyEnv: options.apiKeyEnv,
    })
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const logger = options.logger ?? console
  const oauth = new OAuthManager(store, { fetchImpl })
  const host = store.config.host || '127.0.0.1'
  const configuredPort = Number(store.config.port || 7864)
  let models = DEFAULT_MODELS
  let catalogByRegion = { cn: [], global: [] }
  if (Array.isArray(store.config.modelCatalog) && store.config.modelCatalog.length > 0) {
    models = store.config.modelCatalog
    for (const m of models) {
      if (typeof m?.id !== 'string') continue
      const sep = m.id.indexOf(':')
      if (sep > 0 && (m.id.startsWith('cn:') || m.id.startsWith('global:'))) {
        const realm = m.id.slice(0, sep)
        catalogByRegion[realm].push({ ...m, id: m.id.slice(sep + 1) })
      }
    }
  }
  let catalogFetchedAt = 0
  let catalogInFlight = null

  function rebuildModels() {
    const live = [
      ...catalogByRegion.cn.map((m) => ({ ...m, id: `cn:${m.id}` })),
      ...catalogByRegion.global.map((m) => ({ ...m, id: `global:${m.id}` })),
    ]
    if (live.length === 0) {
      models = DEFAULT_MODELS
      return
    }
    // 保留静态表里有而 live 没有的条目（防止上游临时下架误删），live 放前面
    const seen = new Set(live.map((m) => m.id))
    const extra = DEFAULT_MODELS.filter((m) => !seen.has(m.id))
    models = [...live, ...extra]
  }

  async function refreshModelCatalog(force = false) {
    if (!force && Date.now() - catalogFetchedAt < 30 * 60 * 1000) return
    if (catalogInFlight) return catalogInFlight
    catalogInFlight = (async () => {
      for (const realm of ['cn', 'global']) {
        const acc = store.accounts.find((a) => a.realm === realm && !a.disabled && !a.needsRelogin)
        if (!acc) continue
        try {
          const list = await fetchModelCatalog(store.credentialOf(acc), fetchImpl)
          catalogByRegion[realm] = list
        } catch (error) {
          log('warn', `catalog refresh failed for ${realm}: ${error?.message ?? error}`)
        }
      }
      catalogFetchedAt = Date.now()
      rebuildModels()
      try {
        store.config.modelCatalog = models
        store.saveConfig()
      } catch {}
      catalogInFlight = null
    })()
    return catalogInFlight
  }
  let server = null
  let boundPort = configuredPort
  let starting = null
  let legacySyncDone = false
  let inflightChat = 0
  const MAX_INFLIGHT_CHAT = 8

  const log = (level, message) => {
    try {
      const fn = logger?.[level] ?? logger?.log ?? console.log
      fn.call(logger, `[wb-gateway] ${message}`)
    } catch {}
  }

  async function tryLegacySync() {
    if (legacySyncDone) return
    legacySyncDone = true
    if (store.accounts.length > 0) return
    try {
      const key = store.config.apiKey
      const overviewResp = await fetchImpl('http://127.0.0.1:7863/panel/api/overview', {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(2500),
      })
      if (!overviewResp.ok) return
      const overview = await overviewResp.json()
      const uids = (overview.accounts ?? []).map((a) => a.uid).filter(Boolean)
      if (uids.length === 0) return
      const exportResp = await fetchImpl('http://127.0.0.1:7863/panel/api/accounts/export', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ uids }),
        signal: AbortSignal.timeout(8000),
      })
      if (!exportResp.ok) return
      const exported = await exportResp.json()
      const accounts = Array.isArray(exported.accounts) ? exported.accounts : []
      if (accounts.length === 0) return
      const result = store.importPayload(accounts)
      log('info', `legacy gateway sync imported=${result.imported} updated=${result.updated}`)
    } catch (error) {
      log('info', `legacy gateway sync skipped: ${error?.message ?? error}`)
    }
  }

  async function refreshAccount(account) {
    const cred = store.credentialOf(account)
    const outcome = await refreshCredential(cred, fetchImpl)
    store.patchAccount(account.uid, {
      accessToken: outcome.accessToken,
      ...(outcome.refreshToken ? { refreshToken: outcome.refreshToken } : {}),
      ...(outcome.expiresAtMs ? { expiresAtMs: outcome.expiresAtMs } : { expiresAtMs: Date.now() + 3600 * 1000 }),
      ...(outcome.refreshExpiresAtMs ? { refreshExpiresAtMs: outcome.refreshExpiresAtMs } : {}),
      ...(outcome.domain ? { domain: outcome.domain } : {}),
      needsRelogin: false,
      lastError: '',
    })
    return store.findAccount(account.uid)
  }

  const refreshInFlight = new Map()

  // 会话粘性：同一会话固定用同一账号，避免中途换号导致上游 prompt 缓存整段失效
  const stickyByConversation = new Map()
  const STICKY_TTL_MS = 30 * 60 * 1000
  const STICKY_MAX = 500

  function stickyUidFor(conversationKey, realm) {
    const hit = stickyByConversation.get(conversationKey)
    if (!hit) return undefined
    if (hit.realm !== realm || hit.expiresAt <= Date.now()) {
      stickyByConversation.delete(conversationKey)
      return undefined
    }
    return hit.uid
  }

  function rememberSticky(conversationKey, realm, uid) {
    if (stickyByConversation.size >= STICKY_MAX) {
      const oldest = stickyByConversation.keys().next().value
      if (oldest !== undefined) stickyByConversation.delete(oldest)
    }
    stickyByConversation.set(conversationKey, { realm, uid, expiresAt: Date.now() + STICKY_TTL_MS })
  }

  // 刷新失败退避：同一个账号 60 秒内不重复打 refresh 接口
  const refreshFailureAt = new Map()

  async function ensureFresh(account) {
    const margin = 2 * 60 * 1000
    if (account.expiresAtMs > Date.now() + margin && account.accessToken) return account
    if (!account.refreshToken) return account
    // 同一账号并发刷新只跑一次，避免旧 refreshToken 被二次轮换作废
    const inflight = refreshInFlight.get(account.uid)
    if (inflight) return inflight
    if (Date.now() - (refreshFailureAt.get(account.uid) ?? 0) < 60_000) return account
    const task = (async () => {
      try {
        const refreshed = await refreshAccount(account)
        log('info', `refreshed token for ${account.nickname} (${account.uid.slice(0, 8)})`)
        return refreshed
      } catch (error) {
        refreshFailureAt.set(account.uid, Date.now())
        store.patchAccount(account.uid, { needsRelogin: true, lastError: String(error?.message ?? error).slice(0, 500) })
        log('warn', `token refresh failed for ${account.nickname}: ${error?.message ?? error}`)
        return account
      } finally {
        refreshInFlight.delete(account.uid)
      }
    })()
    refreshInFlight.set(account.uid, task)
    return task
  }

  async function relayUpstream(upstreamResponse, req, res, ctxInfo) {
    const { wantsStream, modelId, account, startedAt, conversationKey } = ctxInfo
    const ctype = (upstreamResponse.headers.get('content-type') ?? '').toLowerCase()
    const controller = ctxInfo.controller ?? new AbortController()
    const onClose = () => {
      if (!res.writableEnded) controller.abort()
    }
    req.on('close', onClose)
    res.on('close', onClose)

    if (!ctype.includes('text/event-stream')) {
      const text = await upstreamResponse.text()
      let obj = null
      try {
        obj = JSON.parse(text)
      } catch {}
      if (obj && (Array.isArray(obj.choices) || obj.choices)) {
        if (wantsStream) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          })
          res.write(`data: ${JSON.stringify({ ...obj, model: modelId })}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
        } else {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ...obj, model: modelId }))
        }
        return
      }
      const message = obj?.msg ?? obj?.message ?? text.slice(0, 500) ?? 'upstream returned a non-stream response'
      throw Object.assign(new Error(message), { status: 502 })
    }

    if (wantsStream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
    }

    let buffer = ''
    let usage = null
    let content = ''
    let reasoning = ''
    let finishReason = null
    let sawDone = false
    const decoder = new TextDecoder()
    const reader = upstreamResponse.body.getReader()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (wantsStream) res.write(Buffer.from(value))
        buffer += decoder.decode(value, { stream: true })
        let idx
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (payload === '[DONE]') {
            sawDone = true
            continue
          }
          let obj
          try {
            obj = JSON.parse(payload)
          } catch {
            continue
          }
          const u = pickUsage(obj.usage)
          if (u) usage = u
          const choice = Array.isArray(obj.choices) ? obj.choices[0] : null
          if (choice) {
            const delta = choice.delta ?? choice.message ?? {}
            const chunkText = textOfContent(delta.content)
            if (chunkText) content += chunkText
            if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
            else if (typeof delta.reasoning === 'string') reasoning += delta.reasoning
            if (choice.finish_reason) finishReason = choice.finish_reason
          }
        }
      }
      for (const rawLine of buffer.split('\n')) {
        const line = rawLine.trim()
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') {
          sawDone = true
          continue
        }
        try {
          const obj = JSON.parse(payload)
          const u = pickUsage(obj.usage)
          if (u) usage = u
          const choice = Array.isArray(obj.choices) ? obj.choices[0] : null
          if (choice) {
            const delta = choice.delta ?? choice.message ?? {}
            content += textOfContent(delta.content)
            if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
            else if (typeof delta.reasoning === 'string') reasoning += delta.reasoning
            if (choice.finish_reason) finishReason = choice.finish_reason
          }
        } catch {}
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        log('warn', `stream relay error: ${error?.message ?? error}`)
      }
    }

    const finalUsage = usage ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    ctxInfo.usage = finalUsage

    if (wantsStream) {
      if (!sawDone && !res.writableEnded) {
        try {
          res.write('data: [DONE]\n\n')
        } catch {}
      }
      if (!res.writableEnded) res.end()
    } else {
      const message = {
        role: 'assistant',
        content,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
      }
      const obj = {
        id: `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: modelId,
        choices: [{ index: 0, message, finish_reason: finishReason ?? 'stop' }],
        usage: {
          prompt_tokens: finalUsage.promptTokens,
          completion_tokens: finalUsage.completionTokens,
          total_tokens: finalUsage.totalTokens,
        },
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(obj))
    }
  }

  async function handleChat(req, res) {
    if (inflightChat >= MAX_INFLIGHT_CHAT) {
      json(res, 429, errorBody('gateway busy: too many concurrent requests', 'rate_limit_error', 'busy'))
      return
    }
    inflightChat += 1
    try {
      await handleChatInner(req, res)
    } finally {
      inflightChat -= 1
    }
  }

  async function handleChatInner(req, res) {
    let raw
    try {
      raw = await readBody(req)
    } catch (error) {
      const status = error?.status === 413 ? 413 : 400
      json(res, status, errorBody(error?.message ?? 'invalid body'))
      return
    }
    let body
    try {
      body = JSON.parse(raw)
    } catch {
      json(res, 400, errorBody('invalid JSON body'))
      return
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      json(res, 400, errorBody('body must be a JSON object'))
      return
    }
    const requestedModel = typeof body.model === 'string' ? body.model.trim() : ''
    if (!requestedModel) {
      json(res, 400, errorBody('model is required'))
      return
    }
    let region
    let bareModel = requestedModel
    const sep = requestedModel.indexOf(':')
    if (sep > 0) {
      const prefix = requestedModel.slice(0, sep)
      if (prefix === 'cn' || prefix === 'global') {
        region = prefix
        bareModel = requestedModel.slice(sep + 1)
      }
    }
    const catalogHit = models.find((m) => m.id === requestedModel)
    if (!region) {
      if (catalogHit) region = catalogHit.id.startsWith('global:') ? 'global' : 'cn'
      else region = 'cn'
    }
    const wantsStream = body.stream !== false
    const maxAttempts = 4
    let lastError = null
    let attempted = 0
    const conversationKey = conversationKeyOf(req, body)
    const preferredUid = stickyUidFor(conversationKey, region)

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let account = store.pickAccount(region, attempt === 0 ? preferredUid : undefined, (a) =>
        store.isModelCooling(a.uid, requestedModel),
      )
      if (!account) break
      attempted += 1
      account = await ensureFresh(account)
      if (account.needsRelogin) continue
      rememberSticky(conversationKey, region, account.uid)
      let prepared
      try {
        prepared = prepareChatBody({ ...body, model: bareModel }, region)
      } catch (error) {
        json(res, 400, errorBody(`failed to build request: ${error?.message ?? error}`))
        return
      }
      const startedAt = Date.now()
      const controller = new AbortController()
      const onClose = () => {
        if (!res.writableEnded) controller.abort()
      }
      req.once('close', onClose)
      let result
      try {
        result = await chatStream(store.credentialOf(account), prepared, controller.signal, conversationKey, fetchImpl)
      } catch (error) {
        result = { ok: false, kind: 'network', status: 0, message: String(error?.message ?? error) }
      }

      if (result.ok) {
        const ctxInfo = {
          wantsStream,
          modelId: requestedModel,
          account,
          startedAt,
          conversationKey,
          controller,
          usage: null,
        }
        try {
          // @ts-ignore
          await relayUpstream(result.response, req, res, ctxInfo)
        } finally {
          req.off('close', onClose)
        }
        store.recordUsage(account.uid, requestedModel, ctxInfo.usage, true, Date.now() - startedAt)
        return
      }
      req.off('close', onClose)

      lastError = result
      if (result.status === 401) {
        try {
          const refreshed = await refreshAccount(account)
          const retryController = new AbortController()
          const retryOnClose = () => {
            if (!res.writableEnded) retryController.abort()
          }
          req.once('close', retryOnClose)
          let retry
          try {
            retry = await chatStream(store.credentialOf(refreshed), prepared, retryController.signal, conversationKey, fetchImpl)
          } finally {
            req.off('close', retryOnClose)
          }
          if (retry.ok) {
            const ctxInfo = {
              wantsStream,
              modelId: requestedModel,
              account: refreshed,
              startedAt,
              conversationKey,
              controller: retryController,
              usage: null,
            }
            const retryClose = () => {
              if (!res.writableEnded) retryController.abort()
            }
            req.once('close', retryClose)
            try {
              await relayUpstream(retry.response, req, res, ctxInfo)
            } finally {
              req.off('close', retryClose)
            }
            store.recordUsage(refreshed.uid, requestedModel, ctxInfo.usage, true, Date.now() - startedAt)
            return
          }
          lastError = retry
        } catch (error) {
          store.patchAccount(account.uid, { needsRelogin: true, lastError: String(error?.message ?? error).slice(0, 500) })
        }
      }
      const msg = String(lastError?.message ?? '')
      // 6004 = 模型级频率限制（消息含「切换其他模型继续使用」），只冷却该账号的这个模型，
      // 不要把整个账号锁死导致同账号其他模型也报 no_account。
      if (lastError?.kind === 'model_limit' || /"code"\s*:\s*6004|6004/.test(msg)) {
        const resetAt = Number((msg.match(/"resetAt"\s*:\s*(\d+)/) || [])[1])
        const untilMs = Number.isFinite(resetAt) && resetAt > 0 ? Math.max(60_000, resetAt * 1000 - Date.now()) : 30 * 60_000
        store.markModelCooldown(account.uid, requestedModel, untilMs, msg)
        store.recordUsage(account.uid, requestedModel, null, false, Date.now() - startedAt, msg)
        continue
      }
      if (lastError?.status === 429 || lastError?.kind === 'rate_limit') {
        store.markCooldown(account.uid, lastError.retryAfterMs ?? 60_000, msg)
        continue
      }
      if (lastError?.kind === 'risk' || /11140/.test(msg)) {
        store.markCooldown(account.uid, 30 * 60_000, msg)
        continue
      }
      if (lastError?.kind === 'network' || (lastError?.status ?? 0) >= 500) {
        store.recordUsage(account.uid, requestedModel, null, false, Date.now() - startedAt, msg)
        continue
      }
      // content / 11-128 / other client error: account-independent, do not rotate
      store.recordUsage(account.uid, requestedModel, null, false, Date.now() - startedAt, msg)
      break
    }

    if (!res.writableEnded) {
      if (attempted === 0) {
        json(
          res,
          503,
          errorBody(
            `没有可用的 WorkBuddy ${region === 'global' ? '国际版' : '国内版'}账号。打开 http://${host}:${boundPort}/panel 登录或导入 token。`,
            'service_unavailable',
            'no_account',
          ),
        )
        return
      }
      const status = lastError?.status && lastError.status >= 400 && lastError.status < 600 ? lastError.status : 502
      let message = String(lastError?.message ?? 'upstream request failed').slice(0, 2000)
      if (/11128|11-128|unapproved channel/i.test(message)) {
        message = `WorkBuddy 渠道校验拦截（11128）：请求提示词或客户端指纹未通过。原始返回：${message}`
      }
      json(res, status, errorBody(message, 'upstream_error', lastError?.kind))
    }
  }

  async function handler(req, res) {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${host}:${boundPort}`}`)
    const pathname = url.pathname
    try {
      // DNS rebinding 防护：只接受 loopback Host（浏览器访问本机端口时 Host 必须匹配）
      const hostHeader = String(req.headers.host ?? '')
      if (hostHeader !== '' && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(hostHeader)) {
        json(res, 403, errorBody('host not allowed', 'forbidden'))
        return
      }

      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': 'http://127.0.0.1',
          'access-control-allow-headers': 'authorization,content-type,x-api-key',
          'access-control-allow-methods': 'GET,POST,OPTIONS',
        })
        res.end()
        return
      }

      if (pathname === '/healthz' || pathname === '/livez') {
        json(res, 200, {
          service: 'wb-gateway',
          healthy: store.accounts.filter((a) => !a.disabled && !a.needsRelogin && (a.cooldownUntil ?? 0) <= Date.now()).length,
          total: store.accounts.length,
          realm_servable: {
            cn: store.accounts.some((a) => a.realm === 'cn' && !a.disabled && !a.needsRelogin),
            global: store.accounts.some((a) => a.realm === 'global' && !a.disabled && !a.needsRelogin),
          },
          port: boundPort,
        })
        return
      }

      if (pathname === '/' || pathname === '/panel' || pathname === '/panel/') {
        const html = renderPanel()
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(html)
        return
      }

      // 面板 API 鉴权：本机其它进程不能直接读账号列表 / 导入 / 删号
      if (pathname.startsWith('/panel/api/') && !timingSafeEqual(bearer(req), store.config.apiKey)) {
        json(res, 401, { error: 'invalid api key' })
        return
      }

      // 浏览器跨站请求防护：带 Origin 的写请求必须来自本机页面
      const origin = String(req.headers.origin ?? '')
      if (origin !== '' && req.method !== 'GET' && !/^(http:\/\/127\.0\.0\.1|http:\/\/localhost|https?:\/\/\[::1\])(:\d+)?$/i.test(origin)) {
        json(res, 403, { error: 'origin not allowed' })
        return
      }

      if (pathname === '/panel/api/accounts' && req.method === 'GET') {
        json(res, 200, { accounts: store.publicAccounts(), total: store.accounts.length, models: models.length })
        return
      }

      if (pathname === '/panel/api/usage' && req.method === 'GET') {
        json(res, 200, store.usageSummary())
        return
      }

      if (pathname === '/panel/api/login/start' && req.method === 'POST') {
        let payload = {}
        try {
          const raw = await readBody(req, 1024 * 1024)
          payload = raw ? JSON.parse(raw) : {}
        } catch {}
        try {
          const result = await oauth.start(payload.realm)
          json(res, 200, result)
        } catch (error) {
          json(res, 502, { error: String(error?.message ?? error) })
        }
        return
      }

      if (pathname === '/panel/api/login/poll' && req.method === 'GET') {
        const result = await oauth.poll(url.searchParams.get('state') ?? '')
        json(res, 200, result)
        return
      }

      if (pathname === '/panel/api/import' && req.method === 'POST') {
        let payload
        let contentType = String(req.headers['content-type'] ?? '')
        try {
          const raw = await readBody(req)
          if (contentType.includes('application/json')) {
            payload = JSON.parse(raw)
          } else {
            payload = raw
          }
        } catch (error) {
          json(res, 400, { error: `invalid body: ${error?.message ?? error}` })
          return
        }
        if (payload && typeof payload === 'object' && !Array.isArray(payload) && 'payload' in payload) {
          payload = payload.payload
        }
        try {
          const result = store.importPayload(payload)
          json(res, 200, result)
        } catch (error) {
          json(res, 400, { error: String(error?.message ?? error) })
        }
        return
      }

      if (pathname === '/panel/api/accounts/remove' && req.method === 'POST') {
        try {
          const payload = JSON.parse((await readBody(req, 256 * 1024)) || '{}')
          const uid = String(payload.uid ?? '')
          json(res, 200, { removed: store.removeAccount(uid) })
        } catch (error) {
          json(res, 400, { error: String(error?.message ?? error) })
        }
        return
      }

      if (pathname === '/panel/api/accounts/refresh' && req.method === 'POST') {
        try {
          const payload = JSON.parse((await readBody(req, 256 * 1024)) || '{}')
          const accounts = payload.uid
            ? store.accounts.filter((a) => a.uid === String(payload.uid))
            : store.accounts.filter((a) => !a.disabled)
          let refreshed = 0
          let failed = 0
          for (const account of accounts) {
            try {
              await refreshAccount(account)
              refreshed += 1
            } catch (error) {
              store.patchAccount(account.uid, { needsRelogin: true, lastError: String(error?.message ?? error).slice(0, 500) })
              failed += 1
            }
          }
          json(res, 200, { refreshed, failed })
        } catch (error) {
          json(res, 400, { error: String(error?.message ?? error) })
        }
        return
      }

      if (pathname === '/v1/models' && req.method === 'GET') {
        if (!timingSafeEqual(bearer(req), store.config.apiKey)) {
          json(res, 401, errorBody('invalid api key'))
          return
        }
        json(res, 200, {
          object: 'list',
          data: models.map((m) => ({
            id: m.id,
            object: 'model',
            created: 1753600000,
            owned_by: 'workbuddy',
            name: m.name,
            context_length: m.contextWindow,
            max_output_tokens: m.maxTokens,
            modalities: { input: m.inputModalities },
          })),
        })
        return
      }

      if (pathname === '/v1/chat/completions' && req.method === 'POST') {
        if (!timingSafeEqual(bearer(req), store.config.apiKey)) {
          json(res, 401, errorBody('invalid api key'))
          return
        }
        await handleChat(req, res)
        return
      }

      json(res, 404, errorBody(`not found: ${pathname}`))
    } catch (error) {
      log('error', `request failed ${req.method} ${pathname}: ${error?.stack ?? error}`)
      if (!res.headersSent) json(res, 500, errorBody('internal gateway error', 'server_error'))
      else if (!res.writableEnded) res.end()
    }
  }

  async function listenOn(port) {
    return new Promise((resolve, reject) => {
      const s = http.createServer(handler)
      s.on('error', (error) => {
        s.removeAllListeners()
        reject(error)
      })
      s.listen(port, host, () => {
        s.removeAllListeners('error')
        resolve({ server: s, port: s.address()?.port ?? port })
      })
    })
  }

  async function start() {
    if (server) return { port: boundPort }
    if (starting) return starting
    starting = (async () => {
      let port = configuredPort
      let lastError
      for (let i = 0; i < 10; i += 1) {
        try {
          const bound = await listenOn(port)
          server = bound.server
          boundPort = bound.port
          break
        } catch (error) {
          lastError = error
          if (error?.code === 'EADDRINUSE') {
            log('warn', `port ${port} in use, trying ${port + 1}`)
            port += 1
            continue
          }
          throw error
        }
      }
      if (!server) throw lastError ?? new Error('failed to bind gateway port')
      try {
        server.on('error', (error) => log('error', `server error: ${error?.message ?? error}`))
      } catch {}
      log('info', `listening on http://${host}:${boundPort} (accounts=${store.accounts.length}, models=${models.length})`)
      // Pull the account pool from the old standalone gateway once, if present.
      tryLegacySync().then(() => refreshModelCatalog(true)).catch(() => {})
      // 每 30 分钟刷新一次动态模型目录
      const catalogTimer = setInterval(() => refreshModelCatalog(true).catch(() => {}), 30 * 60 * 1000)
      catalogTimer.unref?.()
      return { port: boundPort }
    })()
    try {
      return await starting
    } finally {
      starting = null
    }
  }

  async function stop() {
    store.flush()
    if (!server) return
    const s = server
    server = null
    await new Promise((resolve) => {
      s.close(() => resolve())
      s.closeAllConnections?.()
    })
  }

  return {
    get host() {
      return host
    },
    get port() {
      return boundPort
    },
    store,
    oauth,
    server: () => server,
    start,
    stop,
    handler,
    refreshModelCatalog,
    get models() {
      return models
    },
  }
}
