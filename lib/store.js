import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const GLOBAL_HOSTS = ['workbuddy.ai', 'workbuddy.cc', 'codebuddy.ai']

export function regionOfDomain(domain) {
  const lowered = String(domain ?? '').trim().toLowerCase()
  for (const host of GLOBAL_HOSTS) {
    if (lowered === host || lowered.endsWith(`.${host}`)) return 'global'
  }
  return 'cn'
}

export function decodeJwt(token) {
  try {
    const part = String(token).split('.')[1]
    if (!part) return null
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

function hashId(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16)
}

function toMs(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000
    const t = Date.parse(value)
    if (Number.isFinite(t)) return t
  }
  return fallback
}

function readCredentialSeed(dshHome) {
  try {
    const file = path.join(dshHome, '.credentials.yaml')
    const text = fs.readFileSync(file, 'utf8')
    const m = text.match(/^\s*CUSTOM_127_0_0_1_API_KEY:\s*['"]?([^\s'"]+)['"]?/m)
    if (m) return m[1]
    const any = text.match(/^\s*[A-Z0-9_]*API_KEY:\s*['"]?(sk-[^\s'"]+)['"]?/m)
    if (any) return any[1]
  } catch {}
  return undefined
}

function pickString(obj, keys) {
  for (const key of keys) {
    const v = obj?.[key]
    if (typeof v === 'string' && v.trim() !== '') return v.trim()
  }
  return undefined
}

function parseCookieToken(text) {
  for (const part of text.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    const key = part.slice(0, eq).trim().toLowerCase()
    const val = decodeURIComponent(part.slice(eq + 1).trim())
    if (['access_token', 'accesstoken', 'token', 'authorization', 'x-access-token'].includes(key)) {
      return val.replace(/^Bearer\s+/i, '')
    }
  }
  return undefined
}

export function normalizeAccount(input, fallbackRealm) {
  if (input === null || input === undefined) return null
  let value = input

  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') return null
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        value = JSON.parse(text)
      } catch {
        return null
      }
    } else if (text.includes('=') && text.includes(';')) {
      const token = parseCookieToken(text)
      if (!token) return null
      value = { accessToken: token }
    } else {
      value = { accessToken: text.replace(/^Bearer\s+/i, '') }
    }
  }

  if (Array.isArray(value)) return value.map((item) => normalizeAccount(item, fallbackRealm)).filter(Boolean)
  if (typeof value !== 'object') return null

  // Export shape: { account: {...}, auth: {...} }
  if (value.account && value.auth && typeof value.account === 'object' && typeof value.auth === 'object') {
    const nested = { ...value.account, ...value.auth }
    if (nested.uid === undefined && value.account.uid !== undefined) nested.uid = value.account.uid
    return normalizeAccount(nested, fallbackRealm)
  }

  const auth = value.auth && typeof value.auth === 'object' ? value.auth : {}
  const account = value.account && typeof value.account === 'object' ? value.account : {}
  const flat = { ...value, ...auth, ...account }

  const accessToken = pickString(flat, ['accessToken', 'access_token', 'token', 'access'])
  if (!accessToken) return null
  const refreshToken = pickString(flat, ['refreshToken', 'refresh_token', 'refresh']) ?? ''
  const jwt = decodeJwt(accessToken) ?? {}

  const rawDomain = pickString(flat, ['domain', 'apiDomain', 'host']) ?? ''
  const explicitRealm = pickString(flat, ['realm', 'region'])
  let realm = explicitRealm === 'global' || explicitRealm === 'cn' ? explicitRealm : undefined
  if (!realm) realm = rawDomain ? regionOfDomain(rawDomain) : (fallbackRealm ?? 'cn')
  if (!rawDomain && realm === 'global') {
    // keep empty domain -> upstream treats empty as CN, so set a global default
  }
  const domain =
    rawDomain || (realm === 'global' ? 'www.workbuddy.ai' : 'www.workbuddy.cn')

  const uid =
    pickString(flat, ['uid', 'userId', 'user_id', 'id']) ??
    (typeof jwt.sub === 'string' && jwt.sub !== '' ? jwt.sub : undefined) ??
    `${realm}:${hashId(accessToken)}`
  const nickname =
    pickString(flat, ['nickname', 'nickName', 'name', 'preferred_username']) ??
    (typeof jwt.nickname === 'string' ? jwt.nickname : undefined) ??
    (typeof jwt.preferred_username === 'string' ? jwt.preferred_username : undefined) ??
    String(uid).slice(0, 12)

  const jwtExp = typeof jwt.exp === 'number' ? jwt.exp * 1000 : undefined
  const expiresAtMs =
    toMs(flat.expiresAtMs ?? flat.expiresAt ?? flat.expireAt ?? flat.exp, jwtExp) ??
    Date.now() + 24 * 3600 * 1000
  const refreshExpiresAtMs = toMs(
    flat.refreshExpiresAtMs ?? flat.refreshExpiresAt ?? flat.refreshExpireAt,
    Date.now() + 30 * 24 * 3600 * 1000,
  )

  return {
    uid: String(uid),
    nickname: String(nickname),
    realm,
    domain,
    accessToken,
    refreshToken,
    enterpriseId: pickString(flat, ['enterpriseId', 'enterprise_id']) ?? '',
    expiresAtMs,
    refreshExpiresAtMs,
    disabled: flat.disabled === true,
    needsRelogin: false,
    cooldownUntil: 0,
    lastError: '',
    createdAt: Date.now(),
    source: pickString(flat, ['source']) ?? 'import',
    usage: {
      requests: 0,
      successes: 0,
      failures: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      lastUsedAt: 0,
      lastLatencyMs: 0,
    },
  }
}

function emptyStats() {
  return {
    since: new Date().toISOString(),
    totals: { requests: 0, successes: 0, failures: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    byAccount: {},
    byModel: {},
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
  try {
    fs.chmodSync(file, 0o600)
  } catch {}
}

export class Store {
  constructor(options = {}) {
    this.dshHome = options.dshHome || process.env.DSH_HOME || path.join(process.env.HOME || '/root', '.dsh')
    this.dataDir = options.dataDir || path.join(this.dshHome, 'wb-gateway')
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 })
    this.configFile = path.join(this.dataDir, 'config.json')
    this.accountsFile = path.join(this.dataDir, 'accounts.json')
    this.statsFile = path.join(this.dataDir, 'stats.json')
    this.loadConfig(options)
    this.accounts = this.loadAccounts()
    this.stats = this.loadStats()
    this.roundRobin = 0
    this.usageDirty = false
    this.accountsDirty = false
    this.flushTimer = null
  }

  loadConfig(options) {
    let saved = {}
    try {
      saved = JSON.parse(fs.readFileSync(this.configFile, 'utf8'))
    } catch {}
    const seeded = readCredentialSeed(this.dshHome)
    const apiKey =
      options.apiKey ||
      saved.apiKey ||
      (options.apiKeyEnv ? readEnvKey(options.apiKeyEnv) : undefined) ||
      seeded ||
      `sk-${crypto.randomBytes(24).toString('hex')}`
    this.config = {
      port: Number(options.port ?? saved.port ?? 7864),
      host: options.host || saved.host || '127.0.0.1',
      apiKey,
      modelCatalog: Array.isArray(saved.modelCatalog) ? saved.modelCatalog : undefined,
    }
    writeJsonAtomic(this.configFile, this.config)
  }

  saveConfig() {
    writeJsonAtomic(this.configFile, this.config)
  }

  loadAccounts() {
    try {
      const doc = JSON.parse(fs.readFileSync(this.accountsFile, 'utf8'))
      const list = Array.isArray(doc) ? doc : Array.isArray(doc.accounts) ? doc.accounts : []
      return list.map((item) => normalizeAccount(item)).filter(Boolean)
    } catch {
      return []
    }
  }

  saveAccounts() {
    writeJsonAtomic(this.accountsFile, { version: 1, updatedAt: new Date().toISOString(), accounts: this.accounts })
  }

  loadStats() {
    try {
      const stats = JSON.parse(fs.readFileSync(this.statsFile, 'utf8'))
      if (stats && typeof stats === 'object') {
        stats.totals ??= emptyStats().totals
        stats.byAccount ??= {}
        stats.byModel ??= {}
        return stats
      }
    } catch {}
    return emptyStats()
  }

  saveStats() {
    writeJsonAtomic(this.statsFile, this.stats)
  }

  importPayload(payload, fallbackRealm) {
    const parts = Array.isArray(payload) ? payload : payload?.accounts && Array.isArray(payload.accounts) ? payload.accounts : [payload]
    let imported = 0
    let updated = 0
    const errors = []
    for (const part of parts) {
      const normalized = normalizeAccount(part, fallbackRealm)
      if (!normalized) {
        errors.push('无法识别的账号数据')
        continue
      }
      const list = Array.isArray(normalized) ? normalized : [normalized]
      for (const acc of list) {
        const idx = this.accounts.findIndex(
          (a) => a.uid === acc.uid || (a.realm === acc.realm && a.accessToken === acc.accessToken),
        )
        if (idx >= 0) {
          const prev = this.accounts[idx]
          this.accounts[idx] = {
            ...acc,
            createdAt: prev.createdAt,
            usage: prev.usage ?? acc.usage,
            disabled: prev.disabled,
          }
          updated += 1
        } else {
          this.accounts.push(acc)
          imported += 1
        }
      }
    }
    if (imported + updated > 0) this.saveAccounts()
    return { imported, updated, errors, total: this.accounts.length }
  }

  publicAccounts() {
    const now = Date.now()
    return this.accounts.map((a) => ({
      uid: a.uid,
      nickname: a.nickname,
      realm: a.realm,
      domain: a.domain,
      expiresAt: new Date(a.expiresAtMs).toISOString(),
      expired: a.expiresAtMs <= now,
      disabled: a.disabled,
      needsRelogin: a.needsRelogin,
      cooling: a.cooldownUntil > now,
      cooldownUntil: a.cooldownUntil > now ? new Date(a.cooldownUntil).toISOString() : null,
      usage: a.usage,
      lastError: a.lastError,
    }))
  }

  credentialOf(account) {
    return {
      accessToken: account.accessToken,
      refreshToken: account.refreshToken,
      expiresAtMs: account.expiresAtMs,
      refreshExpiresAtMs: account.refreshExpiresAtMs,
      uid: account.uid,
      enterpriseId: account.enterpriseId,
      domain: account.domain,
      nickname: account.nickname,
      sourcePath: 'wb-gateway',
    }
  }

  pickAccount(realm, preferredUid, isExcluded) {
    const now = Date.now()
    const eligible = this.accounts.filter(
      (a) =>
        a.realm === realm &&
        !a.disabled &&
        !a.needsRelogin &&
        (a.cooldownUntil ?? 0) <= now &&
        typeof a.accessToken === 'string' &&
        a.accessToken !== '' &&
        (typeof isExcluded !== 'function' || !isExcluded(a)),
    )
    if (eligible.length === 0) return null
    if (preferredUid) {
      const preferred = eligible.find((a) => a.uid === preferredUid)
      if (preferred) return preferred
    }
    const index = this.roundRobin % eligible.length
    this.roundRobin = (this.roundRobin + 1) % 1_000_000
    return eligible[index]
  }

  findAccount(uid) {
    return this.accounts.find((a) => a.uid === uid) ?? null
  }

  patchAccount(uid, patch) {
    const acc = this.findAccount(uid)
    if (!acc) return null
    Object.assign(acc, patch)
    this.saveAccounts()
    return acc
  }

  removeAccount(uid) {
    const before = this.accounts.length
    this.accounts = this.accounts.filter((a) => a.uid !== uid)
    if (this.accounts.length !== before) this.saveAccounts()
    return before - this.accounts.length
  }

  markCooldown(uid, ms, error) {
    const acc = this.findAccount(uid)
    if (!acc) return
    acc.cooldownUntil = Date.now() + Math.max(1000, ms || 60_000)
    if (error) acc.lastError = String(error).slice(0, 500)
    this.saveAccounts()
  }

  // 模型级限流：只冷却 (账号, 模型) 组合，不影响同账号的其他模型
  modelCooldowns = new Map()

  modelCooldownKey(uid, model) {
    return `${uid}::${model}`
  }

  markModelCooldown(uid, model, ms, error) {
    const key = this.modelCooldownKey(uid, model)
    this.modelCooldowns.set(key, { until: Date.now() + Math.max(1000, ms || 60_000), error: error ? String(error).slice(0, 500) : '' })
  }

  isModelCooling(uid, model) {
    const hit = this.modelCooldowns.get(this.modelCooldownKey(uid, model))
    if (!hit) return false
    if (hit.until <= Date.now()) {
      this.modelCooldowns.delete(this.modelCooldownKey(uid, model))
      return false
    }
    return true
  }

  clearModelCooldown(uid, model) {
    this.modelCooldowns.delete(this.modelCooldownKey(uid, model))
  }

  recordUsage(uid, modelId, usage, ok, latencyMs, error) {
    const now = Date.now()
    const prompt = Number(usage?.promptTokens ?? usage?.prompt_tokens ?? usage?.input_tokens ?? 0) || 0
    const completion =
      Number(usage?.completionTokens ?? usage?.completion_tokens ?? usage?.output_tokens ?? 0) || 0
    const total = Number(usage?.totalTokens ?? usage?.total_tokens ?? prompt + completion) || 0

    const bump = (bucket) => {
      bucket.requests = (bucket.requests ?? 0) + 1
      if (ok) bucket.successes = (bucket.successes ?? 0) + 1
      else bucket.failures = (bucket.failures ?? 0) + 1
      bucket.promptTokens = (bucket.promptTokens ?? 0) + prompt
      bucket.completionTokens = (bucket.completionTokens ?? 0) + completion
      bucket.totalTokens = (bucket.totalTokens ?? 0) + total
      if (latencyMs !== undefined) bucket.lastLatencyMs = latencyMs
      if (ok) bucket.lastUsedAt = now
    }
    bump(this.stats.totals)
    this.stats.byAccount[uid] ??= { requests: 0, successes: 0, failures: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    bump(this.stats.byAccount[uid])
    this.stats.byModel[modelId] ??= { requests: 0, successes: 0, failures: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    bump(this.stats.byModel[modelId])

    const acc = this.findAccount(uid)
    if (acc) {
      acc.usage ??= { requests: 0, successes: 0, failures: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 }
      bump(acc.usage)
      if (!ok && error) acc.lastError = String(error).slice(0, 500)
      this.accountsDirty = true
    }
    // 合并写盘：账号用量与统计一起每 500ms 落一次，避免每个请求写两次文件
    this.usageDirty = true
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null
        try {
          if (this.usageDirty) {
            this.usageDirty = false
            this.saveStats()
          }
          if (this.accountsDirty) {
            this.accountsDirty = false
            this.saveAccounts()
          }
        } catch {}
      }, 500)
      this.flushTimer.unref?.()
    }
  }

  flush() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    try {
      if (this.usageDirty || this.flushTimer === null) {
        this.usageDirty = false
        this.saveStats()
      }
      if (this.accountsDirty) {
        this.accountsDirty = false
        this.saveAccounts()
      }
    } catch {}
  }

  usageSummary() {
    return {
      since: this.stats.since,
      totals: this.stats.totals,
      byModel: this.stats.byModel,
      accounts: this.publicAccounts(),
      statsByAccount: this.stats.byAccount,
    }
  }
}

function readEnvKey(name) {
  if (!name) return undefined
  const v = process.env[name]
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}
