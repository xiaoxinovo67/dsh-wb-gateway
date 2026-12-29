// Live smoke test: starts the gateway on its real store and sends one tiny
// completion through a real WorkBuddy account. Run manually:
//   node test/live.mjs [model]
import { createGateway } from '../lib/gateway.js'

if (process.env.WB_GATEWAY_LIVE !== '1') {
  console.error('live test disabled; run with WB_GATEWAY_LIVE=1 node test/live.mjs <model>')
  process.exit(0)
}

const model = process.argv[2] ?? 'cn:hy4flash-free'
const gateway = createGateway({})
await gateway.start()
const base = `http://127.0.0.1:${gateway.port}`
const key = gateway.store.config.apiKey
console.log('listening', base, 'accounts', gateway.store.accounts.length)

const payload = {
  model,
  stream: false,
  max_tokens: 16,
  messages: [{ role: 'user', content: 'Say OK only.' }],
}
const started = Date.now()
const r = await fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
  body: JSON.stringify(payload),
})
const text = await r.text()
console.log('status', r.status, 'ms', Date.now() - started)
console.log(text.slice(0, 1200))
gateway.store.flush()
await gateway.stop()
