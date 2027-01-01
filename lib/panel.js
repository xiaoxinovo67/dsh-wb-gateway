export function renderPanel() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WorkBuddy 网关</title>
<style>
  :root{color-scheme:dark}
  body{margin:0;padding:18px;background:#111418;color:#e7ecf2;font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
  h1{font-size:19px;margin:0 0 14px}
  h2{font-size:15px;margin:20px 0 8px}
  .card{background:#191e25;border:1px solid #2a323d;border-radius:10px;padding:14px;margin-bottom:12px}
  .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
  button{background:#2f6fed;color:#fff;border:0;border-radius:8px;padding:9px 13px;font-size:14px}
  button.ghost{background:#2a323d}
  button:disabled{opacity:.55}
  a{color:#7ab3ff}
  textarea{width:100%;box-sizing:border-box;min-height:92px;background:#0e1115;color:#dbe5f1;border:1px solid #303a46;border-radius:8px;padding:9px}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{text-align:left;padding:6px 5px;border-bottom:1px solid #26303a;vertical-align:top}
  .muted{color:#8b98a8}
  .ok{color:#56d38a}.bad{color:#ff7b7b}
  .loginBox{margin-top:10px;padding:10px;background:#0e1115;border-radius:8px;display:none}
  code{word-break:break-all}
</style>
</head>
<body>
<h1>WorkBuddy 网关（DSH 内置）</h1>
<div class="card" id="summary">加载中…</div>
<div class="card"><button class="ghost" id="btnKey">设置 API Key</button> <span class="muted">面板 API 已启用 Bearer 鉴权，首次打开需填入 config.json 里的 apiKey</span></div>

<h2>添加账号</h2>
<div class="card">
  <div class="row">
    <button id="btnCn">国内版网页登录</button>
    <button id="btnGlobal">国际版网页登录</button>
    <button class="ghost" id="btnRefresh">刷新状态</button>
  </div>
  <div class="loginBox" id="loginBox"></div>
  <div style="margin-top:12px">
    <div class="muted">导入 token / 导出的账号 JSON / 网页 Cookie（access_token=...）：</div>
    <textarea id="importText" placeholder='{"accessToken":"...","refreshToken":"...","uid":"...","domain":"www.workbuddy.ai"}'></textarea>
    <div class="row" style="margin-top:8px">
      <button id="btnImport">导入</button>
      <span id="importMsg" class="muted"></span>
    </div>
  </div>
</div>

<h2>账号池</h2>
<div class="card"><div id="accounts" class="muted">加载中…</div></div>

<h2>用量</h2>
<div class="card"><div id="usage" class="muted">加载中…</div></div>

<script>
const $ = (id) => document.getElementById(id)
const apiKey = () => localStorage.getItem('wbGatewayKey') || ''
const api = (path, opts = {}) => {
  const headers = Object.assign({}, opts.headers || {})
  const key = apiKey()
  if (key) headers['authorization'] = 'Bearer ' + key
  return fetch(path, Object.assign({}, opts, { headers })).then(async (r) => {
    if (r.status === 401) return { error: '需要 API Key：点上面的「设置 API Key」填入' }
    const text = await r.text()
    try { return JSON.parse(text) } catch { return { error: text || ('HTTP ' + r.status) } }
  })
}
function promptKey() {
  const cur = apiKey()
  const next = window.prompt('输入网关 API Key（~/.dsh/wb-gateway/config.json 里的 apiKey）', cur)
  if (next !== null) {
    localStorage.setItem('wbGatewayKey', next.trim())
    refreshAll()
  }
}

function fmtTokens(n) {
  n = Number(n || 0)
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M'
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K'
  return String(n)
}

async function refreshAll() {
  const data = await api('/panel/api/accounts')
  const accs = data.accounts || []
  $('summary').innerHTML = '<b>账号：' + accs.length + '</b>　健康：' + accs.filter(a => !a.disabled && !a.needsRelogin).length +
    '<br><span class="muted">网关地址 127.0.0.1:7864 · 状态接口 /healthz · 模型数 ' + (data.models || 0) + '</span>'
  const rows = accs.map(a => '<tr><td>' + esc(a.nickname) + '</td><td>' + esc(a.realm) + '</td><td>' +
    (a.cooling ? '冷却中' : a.needsRelogin ? '需重登' : a.disabled ? '停用' : '<span class="ok">可用</span>') +
    '</td><td>' + fmtTokens(a.usage && a.usage.totalTokens) + '</td><td>' + esc(a.uid.slice(0, 8)) + '</td></tr>').join('')
  $('accounts').innerHTML = rows
    ? '<table><tr><th>账号</th><th>区</th><th>状态</th><th>token</th><th>UID</th></tr>' + rows + '</table>'
    : '<span class="muted">还没有账号。先登录或导入 token。</span>'
  const usage = await api('/panel/api/usage')
  if (usage && usage.totals) {
    const t = usage.totals
    $('usage').innerHTML = '<div>请求 <b>' + (t.requests||0) + '</b> · 成功 <b>' + (t.successes||0) +
      '</b> · 输入 <b>' + fmtTokens(t.promptTokens) + '</b> · 输出 <b>' + fmtTokens(t.completionTokens) +
      '</b> · 合计 <b>' + fmtTokens(t.totalTokens) + '</b></div>'
  } else {
    $('usage').textContent = '暂无统计'
  }
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))
}

async function startLogin(realm) {
  const box = $('loginBox')
  box.style.display = 'block'
  box.innerHTML = '<span class="muted">正在获取授权链接…</span>'
  const res = await api('/panel/api/login/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ realm })
  })
  if (!res.url) {
    box.innerHTML = '<span class="bad">' + esc(res.error || '获取授权链接失败') + '</span>'
    return
  }
  box.innerHTML = '<div>用浏览器打开下面的链接并完成 ' + (realm === 'global' ? '国际版' : '国内版') +
    ' WorkBuddy 登录：</div><div style="margin:8px 0"><a href="' + esc(res.url) + '" target="_blank" rel="noopener">' +
    esc(res.url) + '</a></div><div class="muted">等待授权…（5 分钟内有效）</div>'
  const started = Date.now()
  const timer = setInterval(async () => {
    if (Date.now() - started > 300000) {
      clearInterval(timer)
      box.innerHTML = '<span class="bad">授权超时，请重新开始</span>'
      return
    }
    const poll = await api('/panel/api/login/poll?state=' + encodeURIComponent(res.state))
    if (poll.done) {
      clearInterval(timer)
      box.innerHTML = '<span class="ok">登录成功：' + esc(poll.nickname || poll.uid) + '</span>'
      refreshAll()
    } else if (poll.error) {
      clearInterval(timer)
      box.innerHTML = '<span class="bad">' + esc(poll.error) + '</span>'
    }
  }, 1500)
}

$('btnCn').onclick = () => startLogin('cn')
$('btnGlobal').onclick = () => startLogin('global')
$('btnRefresh').onclick = refreshAll
$('btnImport').onclick = async () => {
  const text = $('importText').value.trim()
  if (!text) return
  const res = await api('/panel/api/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ payload: text })
  })
  $('importMsg').textContent = res.error ? ('失败：' + res.error) : ('导入 ' + (res.imported||0) + '，更新 ' + (res.updated||0))
  if (!res.error) $('importText').value = ''
  refreshAll()
}

$('btnKey').onclick = promptKey
refreshAll()
setInterval(refreshAll, 5000)
</script>
</body>
</html>`
}
