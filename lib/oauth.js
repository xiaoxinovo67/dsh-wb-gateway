import crypto from 'node:crypto'
import { CLIENT_UA, DESKTOP_UA } from './upstream.js'
import { decodeJwt } from './store.js'

const SITE = {
  cn: {
    bases: ['https://www.workbuddy.cn', 'https://copilot.tencent.com'],
    platform: 'workbuddy',
    domain: 'www.workbuddy.cn',
    userAgent: CLIENT_UA,
    version: '5.13.2',
  },
  global: {
    bases: ['https://www.workbuddy.ai'],
    platform: 'workbuddy-ai',
    domain: 'www.workbuddy.ai',
    userAgent: DESKTOP_UA,
    version: '5.12.5',
  },
}

function anonymousHeaders(site, base) {
  return {
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    'User-Agent': site.userAgent,
    Origin: base,
    Referer: `${base}/`,
    'X-Domain': site.domain,
    'X-No-Authorization': 'true',
    'X-No-User-Id': 'true',
    'X-No-Enterprise-Id': 'true',
    'X-No-Department-Info': 'true',
    'X-Product-Code': 'workbuddy',
  }
}

async function readJson(response) {
  const text = await response.text().catch(() => '')
  try {
    return { json: JSON.parse(text), text }
  } catch {
    return { json: null, text }
  }
}

export class OAuthManager {
  constructor(store, options = {}) {
    this.store = store
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.sessions = new Map()
    this.timeoutMs = options.timeoutMs ?? 5 * 60 * 1000
  }

  async start(realmInput) {
    const realm = realmInput === 'global' ? 'global' : 'cn'
    const site = SITE[realm]
    let lastError
    for (const base of site.bases) {
      try {
        const response = await this.fetchImpl(
          `${base}/v2/plugin/auth/state?platform=${encodeURIComponent(site.platform)}`,
          {
            method: 'POST',
            headers: anonymousHeaders(site, base),
            body: '{}',
            signal: AbortSignal.timeout(20_000),
          },
        )
        const { json, text } = await readJson(response)
        const data = json?.data && typeof json.data === 'object' ? json.data : json
        const state = typeof data?.state === 'string' ? data.state : ''
        const rawUrl = typeof data?.authUrl === 'string' ? data.authUrl : typeof data?.url === 'string' ? data.url : ''
        if (!response.ok || !state || !rawUrl) {
          lastError = new Error(
            `auth/state failed at ${base}: HTTP ${response.status} ${json?.msg ?? text.slice(0, 200)}`,
          )
          continue
        }
        let authUrl = rawUrl
        try {
          const u = new URL(rawUrl)
          if (!u.searchParams.has('version')) u.searchParams.set('version', site.version)
          if (!u.searchParams.has('loginSessionId')) u.searchParams.set('loginSessionId', crypto.randomUUID())
          authUrl = u.toString()
        } catch {}
        const session = {
          state,
          realm,
          base,
          domain: site.domain,
          platform: site.platform,
          createdAt: Date.now(),
          tokenData: null,
          saved: false,
          uid: '',
          nickname: '',
        }
        this.sessions.set(state, session)
        return { url: authUrl, state, realm }
      } catch (error) {
        lastError = error
      }
    }
    throw new Error(`无法获取 WorkBuddy ${realm} 授权链接：${lastError?.message ?? lastError}`)
  }

  async poll(stateInput) {
    const state = String(stateInput ?? '')
    const session = this.sessions.get(state)
    if (!session) return { done: false, error: '授权会话不存在或已过期，请重新开始' }
    if (Date.now() - session.createdAt > this.timeoutMs) {
      this.sessions.delete(state)
      return { done: false, error: '授权超时（5 分钟），请重新开始' }
    }
    if (session.saved) {
      return { done: true, uid: session.uid, nickname: session.nickname, realm: session.realm }
    }
    const site = SITE[session.realm]
    const headers = anonymousHeaders(site, session.base)

    try {
      if (!session.tokenData) {
        const response = await this.fetchImpl(
          `${session.base}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`,
          { method: 'GET', headers, signal: AbortSignal.timeout(20_000) },
        )
        const { json, text } = await readJson(response)
        if (response.status === 404 || response.status === 410) {
          this.sessions.delete(state)
          return { done: false, error: '授权已过期，请重新开始' }
        }
        if (response.status === 401 || response.status === 403) {
          return { done: false, error: `授权状态异常（HTTP ${response.status}）` }
        }
        const data = json?.data && typeof json.data === 'object' ? json.data : null
        if (data && typeof data.accessToken === 'string' && data.accessToken !== '') {
          session.tokenData = data
        } else {
          // 11217 = token not ready; any other non-token envelope stays pending
          return {
            done: false,
            pending: true,
            ...(json?.code !== undefined && json.code !== 0 && json.code !== 11217
              ? { status: json?.code, message: json?.msg ?? text.slice(0, 120) }
              : {}),
          }
        }
      }

      const token = session.tokenData
      let profile = {}
      try {
        const infoResp = await this.fetchImpl(
          `${session.base}/v2/plugin/login/account?state=${encodeURIComponent(state)}`,
          {
            method: 'GET',
            headers: {
              ...headers,
              Authorization: `Bearer ${token.accessToken}`,
            },
            signal: AbortSignal.timeout(15_000),
          },
        )
        const { json } = await readJson(infoResp)
        if (infoResp.ok && json?.data && typeof json.data === 'object') profile = json.data
      } catch {
        // profile is optional; fall back to JWT claims
      }

      const jwt = decodeJwt(token.accessToken) ?? {}
      const uid =
        (typeof profile.uid === 'string' && profile.uid) ||
        (typeof jwt.sub === 'string' && jwt.sub) ||
        (typeof jwt.userId === 'string' && jwt.userId) ||
        `${session.realm}:${crypto.createHash('sha256').update(token.accessToken).digest('hex').slice(0, 16)}`
      const nickname =
        (typeof profile.nickname === 'string' && profile.nickname) ||
        (typeof jwt.nickname === 'string' && jwt.nickname) ||
        (typeof jwt.preferred_username === 'string' && jwt.preferred_username) ||
        String(uid).slice(0, 12)
      const domain =
        (typeof token.domain === 'string' && token.domain) ||
        (typeof profile.domain === 'string' && profile.domain) ||
        session.domain
      const now = Date.now()
      const expiresIn = Number(token.expiresIn)
      const refreshExpiresIn = Number(token.refreshExpiresIn)
      session.uid = uid
      session.nickname = nickname
      session.tokenData = { ...token, domain }

      const account = {
        uid,
        nickname,
        realm: session.realm,
        domain,
        accessToken: token.accessToken,
        refreshToken: typeof token.refreshToken === 'string' ? token.refreshToken : '',
        enterpriseId:
          (typeof profile.enterpriseId === 'string' && profile.enterpriseId) ||
          (typeof jwt.enterprise_id === 'string' ? jwt.enterprise_id : ''),
        expiresAtMs: Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : now + 24 * 3600 * 1000,
        refreshExpiresAtMs:
          Number.isFinite(refreshExpiresIn) && refreshExpiresIn > 0
            ? now + refreshExpiresIn * 1000
            : now + 30 * 24 * 3600 * 1000,
        source: 'oauth',
      }
      this.store.importPayload(account, session.realm)
      session.saved = true
      return { done: true, uid, nickname, realm: session.realm }
    } catch (error) {
      return { done: false, error: `授权轮询失败：${error?.message ?? error}` }
    }
  }
}
