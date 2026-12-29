// Migrate the account pool from the standalone WorkBuddy gateway on 127.0.0.1:7863
// into this plugin's own store. Read-only against the old gateway; tokens are
// written only into ~/.dsh/wb-gateway/accounts.json (mode 0600).
import { Store } from '../lib/store.js'

const base = process.argv[2] ?? 'http://127.0.0.1:7863'
const store = new Store({ port: 7864 })
const key = store.config.apiKey

async function main() {
  const overviewResp = await fetch(`${base}/panel/api/overview`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(5000),
  })
  if (!overviewResp.ok) throw new Error(`overview HTTP ${overviewResp.status}`)
  const overview = await overviewResp.json()
  const uids = (overview.accounts ?? []).map((a) => a.uid).filter(Boolean)
  console.log(`legacy accounts: ${uids.length}`)
  if (uids.length === 0) return
  const exportResp = await fetch(`${base}/panel/api/accounts/export`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ uids }),
    signal: AbortSignal.timeout(15000),
  })
  if (!exportResp.ok) throw new Error(`export HTTP ${exportResp.status}`)
  const exported = await exportResp.json()
  const result = store.importPayload(exported.accounts ?? [])
  console.log(`imported=${result.imported} updated=${result.updated} total=${result.total}`)
  for (const a of store.accounts) {
    console.log(`- ${a.nickname} [${a.realm}] ${a.domain} expires=${new Date(a.expiresAtMs).toISOString()} uid=${a.uid.slice(0, 8)}`)
  }
}

main().catch((error) => {
  console.error('migrate failed:', error?.message ?? error)
  process.exitCode = 1
})
