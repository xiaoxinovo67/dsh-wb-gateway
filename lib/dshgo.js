/**
 * dsh-go 手机 App 原生界面：状态条 + 面板。
 * 只依赖 ctx.dshGo，没有桥接的宿主不会走到这里。
 */

const fmt = (n) => {
  const v = Number(n ?? 0)
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`
  return String(v)
}

const accountStatus = (a) => {
  if (a.disabled) return { text: '停用', tone: 'muted' }
  if (a.needsRelogin) return { text: '需重登', tone: 'bad' }
  if (a.cooling) return { text: '冷却中', tone: 'warn' }
  return { text: '可用', tone: 'good' }
}

export function mountDshGo(ctx, gateway) {
  const zh = (caps) => !String(caps?.locale ?? 'zh').startsWith('en')

  const snapshot = () => {
    const accounts = gateway.store.publicAccounts()
    const usage = gateway.store.usageSummary()
    const healthy = accounts.filter((a) => !a.disabled && !a.needsRelogin && !a.cooling).length
    return {
      accounts,
      totals: usage.totals,
      healthy,
      total: accounts.length,
      port: gateway.port,
    }
  }

  // 输入框上方状态条：健康账号 / token 总量
  try {
    ctx.dshGo.strip('wb-gateway', (scope, emit, caps) => {
      let alive = true
      const tick = () => {
        if (!alive) return
        try {
          const s = snapshot()
          const en = !zh(caps)
          emit({
            text: en
              ? `WB ${s.healthy}/${s.total} · ${fmt(s.totals.totalTokens)} tok`
              : `WB ${s.healthy}/${s.total} 号 · ${fmt(s.totals.totalTokens)} token`,
            icon: s.healthy > 0 ? 'cloud' : 'warning',
            tone: s.healthy > 0 ? 'good' : 'warn',
          })
        } catch {
          if (alive) emit({ text: 'WB 网关', icon: 'warning', tone: 'bad' })
        }
      }
      tick()
      const timer = setInterval(tick, 5000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => {
        alive = false
        clearInterval(timer)
      }
    })
  } catch {}

  // 对话详情页「插件」页签 / 全部功能里的面板
  try {
    ctx.dshGo.panel('status', {
      view: (scope, caps) => {
        const en = !zh(caps)
        return {
          type: 'stack',
          title: en ? 'WorkBuddy gateway' : 'WorkBuddy 网关',
          children: [
            {
              type: 'row',
              children: [
                { type: 'metric', label: en ? 'Healthy' : '可用账号', value: { $: 'data.healthyText' } },
                { type: 'metric', label: en ? 'Requests' : '请求数', value: { $: 'data.requestsText' } },
                { type: 'metric', label: 'Token', value: { $: 'data.tokensText' } },
              ],
            },
            {
              type: 'callout',
              tone: { $: 'data.tone' },
              text: { $: 'data.summary' },
            },
            {
              type: 'table',
              columns: [
                en ? 'Account' : '账号',
                en ? 'Region' : '区域',
                en ? 'Status' : '状态',
                'Token',
              ],
              rows: { $: 'data.rows' },
            },
            {
              type: 'actions',
              items: [
                { label: en ? 'Refresh' : '刷新', action: 'refresh', style: 'primary' },
                { label: en ? 'Open panel' : '打开网页面板', action: 'openPanel' },
              ],
            },
          ],
        }
      },
      data: (scope, emit, caps) => {
        let alive = true
        const tick = () => {
          if (!alive) return
          try {
            const s = snapshot()
            const en = !zh(caps)
            const rows = s.accounts.map((a) => {
              const st = accountStatus(a)
              return [a.nickname, a.realm === 'global' ? '国际' : '国内', st.text, fmt(a.usage?.totalTokens)]
            })
            emit({
              healthyText: `${s.healthy}/${s.total}`,
              requestsText: String(s.totals.requests ?? 0),
              tokensText: fmt(s.totals.totalTokens),
              tone: s.healthy > 0 ? 'good' : 'warn',
              summary:
                s.total === 0
                  ? en
                    ? `No account yet. Open http://127.0.0.1:${s.port}/panel to sign in.`
                    : `还没有账号。打开 http://127.0.0.1:${s.port}/panel 登录或导入 token。`
                  : en
                    ? `Gateway on 127.0.0.1:${s.port} · ${s.total} account(s)`
                    : `网关 127.0.0.1:${s.port} · ${s.total} 个账号`,
              rows: rows.length > 0 ? rows : [[en ? '—' : '暂无', '—', '—', '—']],
            })
          } catch {}
        }
        tick()
        const timer = setInterval(tick, 3000)
        if (typeof timer.unref === 'function') timer.unref()
        return () => {
          alive = false
          clearInterval(timer)
        }
      },
      actions: {
        refresh: () => ({ toast: '已刷新', refresh: true }),
        openPanel: () => ({
          toast: `http://127.0.0.1:${gateway.port}/panel`,
          copy: `http://127.0.0.1:${gateway.port}/panel`,
        }),
      },
    })
  } catch {}
}
