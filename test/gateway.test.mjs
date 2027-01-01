import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createGateway } from '../lib/gateway.js'
import { Store } from '../lib/store.js'

function sseResponse(parts) {
  const encoder = new TextEncoder()
  const body = new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-gateway-test-'))
const calls = []
const mockFetch = async (url, init = {}) => {
  const u = String(url)
  calls.push({ url: u, headers: init.headers, body: init.body })
  if (u.includes('127.0.0.1:7863')) {
    const err = new Error('connect ECONNREFUSED')
    throw err
  }
  if (u.endsWith('/v2/chat/completions')) {
    const body = JSON.parse(init.body)
    assert.ok(body.stream === true, 'upstream body must force stream true')
    assert.ok(body.stream_options?.include_usage === true, 'include_usage must be forced')
    assert.ok(!body.model.includes(':'), 'upstream model must be bare')
    return sseResponse([
      'data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant","content":"你"}}]}\n\n',
      'data: {"id":"x","choices":[{"index":0,"delta":{"content":"好"}}]}\n\n',
      'data: {"id":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":4,"total_tokens":15}}\n\n',
      'data: [DONE]\n\n',
    ])
  }
  throw new Error(`unexpected fetch ${u}`)
}

const gateway = createGateway({
  dataDir: tmp,
  port: 0,
  apiKey: 'sk-test-key',
  fetchImpl: mockFetch,
  logger: { info() {}, warn() {}, error() {}, log() {} },
})
await gateway.start()
const base = `http://127.0.0.1:${gateway.port}`

// 1. health
{
  const r = await fetch(`${base}/healthz`)
  assert.equal(r.status, 200)
  const j = await r.json()
  assert.equal(j.service, 'wb-gateway')
  assert.equal(j.total, 0)
}

// 1b. panel API requires bearer too
{
  const r = await fetch(`${base}/panel/api/accounts`)
  assert.equal(r.status, 401)
  const ok = await fetch(`${base}/panel/api/accounts`, { headers: { Authorization: 'Bearer sk-test-key' } })
  assert.equal(ok.status, 200)
}

// 2. auth required on /v1/models
{
  const r = await fetch(`${base}/v1/models`)
  assert.equal(r.status, 401)
  const ok = await fetch(`${base}/v1/models`, { headers: { Authorization: 'Bearer sk-test-key' } })
  assert.equal(ok.status, 200)
  const j = await ok.json()
  assert.equal(j.data.length, 28)
  assert.ok(j.data.some((m) => m.id === 'cn:hy4std'))
  assert.ok(j.data.some((m) => m.id === 'global:hy4std'))
}

// 3. import account
{
  const r = await fetch(`${base}/panel/api/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: 'Bearer sk-test-key' },
    body: JSON.stringify({
      payload: {
        accessToken: 'fake-access-token',
        refreshToken: 'fake-refresh-token',
        uid: 'user-1',
        nickname: 'tester',
        domain: 'www.workbuddy.ai',
        realm: 'global',
      },
    }),
  })
  assert.equal(r.status, 200)
  const j = await r.json()
  assert.equal(j.imported, 1)
  assert.equal(j.total, 1)
}

// 4. non-streaming chat completion
{
  const body = {
    model: 'global:hy4std',
    stream: false,
    messages: [
      { role: 'developer', content: 'You are an AI agent powered by DeepSeek Harness.' },
      { role: 'user', content: 'hi' },
    ],
  }
  const r = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: 'Bearer sk-test-key', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  assert.equal(r.status, 200)
  const j = await r.json()
  assert.equal(j.choices[0].message.content, '你好')
  assert.equal(j.usage.total_tokens, 15)
  const upstream = calls.find((c) => c.url.endsWith('/v2/chat/completions'))
  const sent = JSON.parse(upstream.body)
  assert.equal(sent.model, 'hy4std')
  assert.equal(sent.messages[0].role, 'system')
  assert.ok(sent.messages[0].content.includes('running on DeepSeek Harness'))
  assert.ok(!sent.messages[0].content.includes('powered by DeepSeek Harness'))
  assert.ok(sent.messages[1] && sent.messages[1].role !== 'developer')
}

// 5. streaming chat completion
{
  const r = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: 'Bearer sk-test-key', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'global:hy4std', stream: true, messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }] }),
  })
  assert.equal(r.status, 200)
  assert.ok(r.headers.get('content-type').includes('text/event-stream'))
  const text = await r.text()
  assert.ok(text.includes('data: [DONE]'))
  assert.ok(text.includes('"content":"你"'))
}

// 6. usage accounting
{
  const r = await fetch(`${base}/panel/api/usage`, { headers: { Authorization: 'Bearer sk-test-key' } })
  const j = await r.json()
  assert.equal(j.totals.requests, 2)
  assert.equal(j.totals.successes, 2)
  assert.equal(j.totals.totalTokens, 30)
  assert.equal(j.totals.promptTokens, 22)
  assert.equal(j.totals.completionTokens, 8)
  assert.equal(j.byModel['global:hy4std'].requests, 2)
}

// 7. missing account realm -> 503 with guidance
{
  const r = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: 'Bearer sk-test-key', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'cn:hy4std', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(r.status, 503)
  const j = await r.json()
  assert.match(j.error.message, /panel/)
}

// 8. host header guard: non-loopback Host rejected
{
  const http = await import('node:http')
  const status = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: gateway.port, path: '/healthz', method: 'GET', headers: { Host: 'evil.example.com' } }, (res) => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(status, 403)
}

// 9. sticky account: same conversation key stays on same account across requests
{
  // import a second global account
  const imp = await fetch(`${base}/panel/api/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: 'Bearer sk-test-key' },
    body: JSON.stringify({ payload: { accessToken: 'second-token', refreshToken: 'r2', uid: 'user-2', nickname: 'tester2', domain: 'www.workbuddy.ai', realm: 'global' } }),
  })
  assert.equal(imp.status, 200)
  const before = calls.filter((c) => c.url.endsWith('/v2/chat/completions')).length
  const send = () =>
    fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer sk-test-key', 'content-type': 'application/json', 'x-conversation-id': 'sticky-conv-1' },
      body: JSON.stringify({ model: 'global:hy4std', stream: false, messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }] }),
    }).then((r) => r.text())
  await send()
  await send()
  await send()
  const newCalls = calls.filter((c) => c.url.endsWith('/v2/chat/completions')).slice(before)
  const auths = newCalls.map((c) => c.headers.Authorization)
  assert.equal(new Set(auths).size, 1, 'same conversation must stick to one account: ' + JSON.stringify(auths))
}

// 10. different conversation keys can rotate accounts
{
  const before = calls.filter((c) => c.url.endsWith('/v2/chat/completions')).length
  for (let i = 0; i < 4; i += 1) {
    await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer sk-test-key', 'content-type': 'application/json', 'x-conversation-id': 'conv-rotate-' + i },
      body: JSON.stringify({ model: 'global:hy4std', stream: false, messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }] }),
    }).then((r) => r.text())
  }
  const newCalls = calls.filter((c) => c.url.endsWith('/v2/chat/completions')).slice(before)
  const auths = new Set(newCalls.map((c) => c.headers.Authorization))
  assert.equal(auths.size, 2, 'different conversations should be able to use both accounts: ' + JSON.stringify([...auths]))
}

// 11. oversized body returns 413 JSON
{
  const big = 'x'.repeat(33 * 1024 * 1024)
  const r = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: 'Bearer sk-test-key', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'global:hy4std', stream: false, messages: [{ role: 'user', content: big }] }),
  })
  assert.equal(r.status, 413)
  const j = await r.json()
  assert.match(j.error.message, /too large/)
}

gateway.store.flush()
await gateway.stop()
fs.rmSync(tmp, { recursive: true, force: true })
console.log('gateway.test: OK')
