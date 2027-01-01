# dsh-wb-gateway

在 DeepSeek Harness（DSH）宿主进程内运行的 WorkBuddy 网关插件：随 DSH 启动自动拉起
本地 OpenAI 兼容服务，支持 WorkBuddy 国内版 / 国际版网页 OAuth 登录、token 导入、
多账号轮换、token 实时统计，以及 DSH 内直接使用 WorkBuddy 模型。

## 功能

- **随 DSH 自动启动**：Cordis Host 插件，`ctx.effect` 注册，DSH 启动即监听
  `127.0.0.1:7864`，停止时自动释放端口。
- **WorkBuddy 网页登录**：`POST /panel/api/login/start` 申请授权链接（国内版
  `www.workbuddy.cn` / 国际版 `www.workbuddy.ai`），浏览器完成授权后
  `GET /panel/api/login/poll?state=` 自动收号。
- **token / JSON 导入**：支持单个账号对象、账号数组、旧网关导出格式
  `{account, auth}`、`access_token=...` Cookie 或裸 accessToken。
- **OpenAI 兼容接口**：`GET /v1/models`、`POST /v1/chat/completions`，支持 SSE
  流式与非流式，`stream:false` 由网关聚合为完整 `chat.completion`。
- **区域前缀**：模型 ID 用 `cn:` / `global:` 前缀选择国内版或国际版账号池；
  上游收到的是去掉前缀的裸模型名。
- **账号治理**：429 冷却并换号、401 自动 refresh token、11140 风控冷却、
  多账号轮询。
- **请求规范化**：统一 system 提示格式与角色映射（`developer` 角色转 `system`），
  国际版自动补首条 system，保证上游协议兼容。
- **token 实时账本**：每个请求解析上游 `usage`，按账号、按模型累计到
  `/panel/api/usage`，同时写入 `~/.dsh/wb-gateway/stats.json`。
- **内置面板**：`http://127.0.0.1:7864/panel`，手机浏览器可用。

## dsh-go 手机 App 支持

这是给 **dsh-go 手机 App** 做的插件，装上后原生界面直接出现两处：

- **输入框上方状态条**：`WB 5/5 号 · 1.70M token`，按 `/healthz` 同源数据每 5 秒刷新；点一下打开「WorkBuddy 网关」面板。
- **原生面板「WorkBuddy 网关」**：在对话详情页的「插件」页签或「全部功能」里，显示可用账号、请求数、token 总量、账号明细表和两个按钮（刷新、复制网页面板地址）。

`package.json` 里已声明 `dshGo` 清单（`contributes.panels` 与 `contributes.composer.strip`），面板代码在 `lib/dshgo.js`，通过 `ctx.inject(['dshGo'])` 挂载；没有 dsh-go 桥接的宿主（远程主机、桌面端）自动跳过，不影响网关本体。

面板入口：**对话详情页 → 插件页签 → WorkBuddy 网关**，或 **全部功能 → WorkBuddy 网关**。网页面板仍在 `http://127.0.0.1:7864/panel`。

## 目录

```text
index.js              Cordis 插件入口
lib/gateway.js        HTTP 网关、/v1 反代、SSE 聚合、面板 API
lib/oauth.js          WorkBuddy 网页 OAuth（auth/state → auth/token → login/account）
lib/upstream.js       WorkBuddy 上游协议：请求头、请求体规范化、刷新 token
lib/store.js          账号池、配置、用量账本
lib/panel.js          内嵌 Web 面板
scripts/install.sh        一键安装到 DSH profile（幂等）
scripts/migrate-7863.mjs  从旧 workbuddy2api 网关 7863 导入账号
test/gateway.test.mjs     离线单元测试（mock 上游）
test/live.mjs             真实账号冒烟测试（手动运行）
```

## 安装到 DSH profile

### 一键安装（推荐）

```bash
git clone https://github.com/xiaoxinovo67/dsh-wb-gateway.git
cd dsh-wb-gateway
sh scripts/install.sh
```

脚本会自动把插件软链进 DSH profile（默认 `~/.dsh/profiles/web`），并幂等地
修改 profile 的 `package.json`（`dsh.profile.bundles` 与 `dependencies`，
改前自动备份 `package.json.bak`）。重复运行不会重复添加条目。
profile 不在默认位置时可用参数或环境变量指定：

```bash
sh scripts/install.sh /path/to/profile
DSH_PROFILE_DIR=/path/to/profile sh scripts/install.sh
```

装完重启 DSH 宿主（dsh-go 里重启引擎，或桌面端重启 DSH）。

### 手动安装（备选）

```bash
# 1. 把本目录放到任意位置，例如 /root/workspace/dsh-wb-gateway
# 2. 软链到 web profile
ln -sfn /path/to/dsh-wb-gateway /root/.dsh/profiles/web/node_modules/dsh-wb-gateway

# 3. 在 ~/.dsh/profiles/web/package.json 的 dsh.profile.bundles 里加：
#    "dsh-wb-gateway"
#    在 dependencies 里加：
#    "dsh-wb-gateway": "link:/path/to/dsh-wb-gateway"

# 4. 重启 DSH 宿主
```

安装后 `plugin_manager list_plugins` 中应出现
`include:llm-wb-gateway`，`enabled: true, fiberPhase: active`。
再打开 `http://127.0.0.1:7864/panel` 登录 WorkBuddy 账号即可使用。

## 配置

`cordis.patch.yml`：

```yaml
- insert:
    - id: llm-wb-gateway
      name: dsh-wb-gateway
      config:
        port: 7864
        host: 127.0.0.1
        apiKeyEnv: CUSTOM_127_0_0_1_API_KEY
```

运行期配置与数据都在 `~/.dsh/wb-gateway/`：

| 文件 | 内容 |
|---|---|
| `config.json` | port / host / apiKey（首次启动从 `apiKeyEnv` 或 `~/.dsh/.credentials.yaml` 的 `CUSTOM_127_0_0_1_API_KEY` 取） |
| `accounts.json` | 账号池（accessToken / refreshToken / 区域 / 用量），权限 0600 |
| `stats.json` | 按模型、按账号累计的请求与 token 统计 |

## 在 DSH 里使用

在 `cordis.patch.yml` 的 `llm-pi-ai` 自定义渠道里把 `baseURL` 指向
`http://127.0.0.1:7864/v1`，`apiKeyEnv` 与网关 `apiKey` 一致，模型 ID 填
`cn:hy4std`、`cn:hy4flash-free`、`global:hy4flash-free` 等。

## 面板与接口

| 路径 | 方法 | 用途 |
|---|---|---|
| `/healthz` | GET | 池健康与区域可服务状态 |
| `/panel` | GET | 手机可用管理面板 |
| `/panel/api/accounts` | GET | 账号列表与状态 |
| `/panel/api/usage` | GET | token 用量汇总 |
| `/panel/api/login/start` | POST | `{"realm":"cn"｜"global"}` → `{url,state}` |
| `/panel/api/login/poll?state=` | GET | 轮询授权结果 |
| `/panel/api/import` | POST | 导入 token / JSON / Cookie |
| `/panel/api/accounts/refresh` | POST | 刷新 token（可带 `uid`） |
| `/panel/api/accounts/remove` | POST | 移除账号 |
| `/v1/models` | GET | 28 个 `cn:` / `global:` 模型 |
| `/v1/chat/completions` | POST | OpenAI 兼容对话，Bearer 鉴权 |

## 测试

```bash
node test/gateway.test.mjs   # 离线：鉴权、导入、SSE 聚合、用量统计
node test/live.mjs cn:hy4flash-free   # 真实账号冒烟（需要账号池非空）
```

## 许可

MIT

## 更新日志

### v1.1.3

- 6004 改为模型级冷却：`(账号, 模型)` 单独冷却到上游 `resetAt`，不再把整个账号标成 cooling，同账号其他模型不受影响。
- `classify()` 把 `"code":6004` 识别为 `model_limit`；`pickAccount` 支持排除对该模型冷却中的账号；`Store` 新增 `markModelCooldown/isModelCooling/clearModelCooldown`。

### v1.1.2

- 动态模型目录：启动后从 WorkBuddy 上游拉取真实模型列表（CN `/v2/enterprises/personal/models`、global `/v3/config`），每 30 分钟刷新，结果落盘到 `config.json` 的 `modelCatalog`，重启后立即恢复；实测模型数从 28 变为 81（CN 39 + global 42）。
- 并发上限：`/v1/chat/completions` 同时最多 8 个在途请求，超过返回 429 `busy`。
- 上游请求超时：`chatStream` 加 600 秒超时（`AbortSignal.any` 与客户端断开信号合并）。
- 大请求体返回 413（之前会落到 400）。
- 面板摘要显示当前模型数。
- 测试：新增模型目录解析测试与 413 测试。

### v1.1.1

- 会话粘性：同一会话固定同一账号（30 分钟 TTL，最多 500 条），保住上游 prompt 缓存。
- 刷新失败退避：同一账号 60 秒内不重复打 refresh 接口。
- 写盘合并：账号用量与统计一起每 500ms 落一次。
- DNS rebinding 防护：只接受 loopback Host；带 Origin 的写请求必须来自本机页面；CORS 收紧到 `http://127.0.0.1`。
- 11128 拦截错误附带中文提示；`/healthz` 的 healthy 排除冷却中的账号。
- 新增 `test/upstream.test.mjs`；`test/gateway.test.mjs` 增加 Host 校验与粘性会话断言。

### v1.1.0

- 新增一键安装脚本 `scripts/install.sh`：自动软链插件、幂等修改 profile
  的 `package.json` 并备份原文件，支持参数/环境变量指定 profile 目录。
- README 安装章节改为一键安装为主、手动安装为备选。

### v1.0.1

- 修复 dsh-go 状态条 id 与清单不一致（`wb-gateway-strip`），状态条现在能正常显示。
- 客户端断开时向上游传递 `AbortSignal`，取消请求不再继续消耗 token。
- 同一账号并发刷新 token 只执行一次，避免 refreshToken 被二次轮换作废。
- 用量统计统一在请求出口记录，失败请求不再重复计数或漏记。
- SSE 结尾粘包时解析全部 `data:` 行，不再只读第一条。
- 面板 API（`/panel/api/*`）加 Bearer 鉴权，面板页面新增「设置 API Key」按钮。
- 清理未使用的导入与多余转发模块 `lib/upstream-oauth.js`。
- `test/live.mjs` 增加 `WB_GATEWAY_LIVE=1` 开关，避免误跑真实账号。
- dsh-go 面板「打开网页面板」动作改为复制地址并提示。

### v1.0.2

- 会话粘性：同一会话固定同一账号（30 分钟 TTL，最多 500 条），保住上游 prompt 缓存，减少换号带来的延迟。
- 刷新失败退避：同一账号 60 秒内不重复打 refresh 接口。
- 写盘合并：账号用量与统计一起每 500ms 落一次，去掉每请求两次同步写文件。
- DNS rebinding 防护：只接受 loopback Host；带 Origin 的写请求必须来自本机页面。
- CORS 从 `*` 收紧到 `http://127.0.0.1`。
- 11128 拦截错误附带中文提示；`/healthz` 的 healthy 排除冷却中的账号。
- 新增 `test/upstream.test.mjs`（请求体规范化与指纹清洗回归）；`test/gateway.test.mjs` 增加 Host 校验与粘性会话断言。
