# 面试皇后端

本目录是可独立构建和部署的 Node.js 24 服务，包含邮箱注册登录、微信扫码授权、微信 Native 支付、面试时长计费、模型与语音代理，以及浏览器管理后台。服务器只需要部署这个目录，不需要 Electron 客户端源码。`legacy-gateway` 是未被当前产品调用的旧本机组件及其测试，不是生产服务入口。

## 本机运行与查看

在项目根目录运行 `start-coach-local-test.cmd`，会启动本地 8791 测试后端和桌面端。访问 `http://127.0.0.1:8791/admin`，登录后在“服务配置”填写讯飞和模型 API、模型名及密钥。首次升级时会沿用桌面端已有服务设置；管理员保存后以后台配置为准。单独启动后端可运行根目录的 `scripts/ensure-local-test-backend.ps1`。

在 `面试皇后端` 目录打开 PowerShell。首次运行先安装依赖并构建：

```powershell
npm.cmd ci
npm.cmd run build
```

设置独立的本地数据库和管理员。密码为 12 至 200 位；哈希生成脚本从环境变量读取密码，不会把明文放在命令行历史里：

```powershell
$env:COACH_SERVER_DB = "$env:LOCALAPPDATA\InterviewCoachDev\billing.sqlite"
$env:COACH_ADMIN_USER = 'owner'
$env:COACH_ADMIN_PASSWORD = Read-Host '设置管理员密码'
$env:COACH_ADMIN_PASSWORD_HASH = node scripts/hash-password.mjs
Remove-Item Env:COACH_ADMIN_PASSWORD
$env:COACH_DEV_AUTH = '1'
$env:COACH_PROVIDER_CONFIG_KEY = '<固定的 32 字节 base64url 密钥>'
npm.cmd start
```

保持服务窗口打开。在浏览器打开 `http://127.0.0.1:8787/admin`，用刚设置的账号密码登录。`http://127.0.0.1:8787/health` 返回 `{"ok":true}` 表示服务和数据库基本读取正常；数据库不可读时返回 503 和 `{"ok":false}`。`COACH_DEV_AUTH=1` 仅限本机测试：启用后可以创建测试用户、模拟购买时长；服务只允许监听回环地址，且不能同时配置真实微信服务。测试账户和余额写入上面的独立数据库，不会进入正式环境。

测试桌面端时，在**另一个 PowerShell 窗口**从项目根目录启动：

```powershell
$env:COACH_BACKEND_URL = 'http://127.0.0.1:8787'
& '.\node_modules\electron\dist\electron.exe' .
```

桌面端“账户与时长”页优先显示邮箱登录/注册，开发模式另提供测试登录和模拟入账。先在软件申请验证码，再到管理员“服务配置 → 本地测试收件箱”刷新并查看验证码。同一桌面可以退出后登录另一个邮箱，个人资料按后端来源和用户 ID 分开保存；旧资料需符合归属条件并由用户确认后导入，不会自动分给第一个新邮箱账号。

## 服务器部署

在本机的 `面试皇后端` 目录运行 `npm.cmd run package:deploy`，会在上一级目录生成带时间戳的 `面试皇后端-部署包-*.tar.gz`。部署包只包含源码、构建配置、部署示例和脚本；不包含 `data`、`secrets`、真实 `.env`、`node_modules` 或 `dist`。服务器上可先创建目录，再执行 `tar -xzf 面试皇后端-部署包-*.tar.gz -C /opt/面试皇后端` 解压。`data`、`secrets` 和正式 `.env` 应在服务器上分别新建，不要从本地测试环境复制。也可以直接同步本目录中的上述部署文件，但须排除本地数据与密钥。

1. 准备 Node.js 24、持久化磁盘和 HTTPS 域名。将本目录部署到服务器，运行 `npm ci && npm run build`。也可使用本目录的 `Dockerfile` 构建镜像，容器内将 `/data` 挂载到持久化磁盘。
2. 用环境变量配置服务。可参考 `.env.example`；不要把真实密钥放进代码、镜像或 Git。`COACH_SERVER_DB` 必须指向持久化磁盘上的数据库文件；`COACH_DEV_AUTH` 必须为 `0` 或不设置。设置固定的 `COACH_PROVIDER_CONFIG_KEY` 后，可在 `/admin` 的“服务配置”中填写或更换讯飞与模型凭证，保存后新请求立即生效。密钥必须是 32 字节随机值的 base64url 编码；可在可信终端用 `node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"` 生成一次，安全保存，不要每次重启重新生成。
3. 在[微信开放平台](https://open.weixin.qq.com/)申请并审核网站应用，设置授权回调域名，取得 AppID 和 AppSecret；将 `COACH_PUBLIC_URL` 设置为公网 HTTPS 域名。回调路径是 `/auth/wechat/callback`。本机 HTTP 可用于开发调试，但回调地址为本机地址或 IP 时服务会暂停新购买；正式域名仍须实际检查公网可达。
4. 在[微信支付商户平台](https://pay.weixin.qq.com/)开通 Native 支付，配置已绑定商户号的支付 AppID、商户号、商户私钥和平台验签证书或平台公钥。支付通知路径是 `/pay/wechat/notify`，退款通知路径是 `/pay/wechat/refund-notify`。套餐价格使用 `COACH_PRICE_30_FEN`、`COACH_PRICE_60_FEN`、`COACH_PRICE_120_FEN`，单位为人民币分。
   正式开放购买前，由运营主体在公网 HTTPS 域名发布用户协议、隐私政策与退款说明三个页面，并设置 `COACH_POLICY_VERSION`、`COACH_TERMS_URL`、`COACH_PRIVACY_URL`、`COACH_REFUND_URL`。本机、私网 IP 或 `.local` 地址不能用于政策链接。政策内容变化时更换版本并保留旧版本页面供历史订单核对；同一个 URL 的网页内容若被覆盖，程序无法还原用户当时看到的正文。缺少任一项会暂停新订单和待支付二维码。
5. 配置管理员账号和由 `scripts/hash-password.mjs` 生成的哈希。反向代理将公网 HTTPS 转发到本服务的本地监听端口；服务器进程端口不要直接暴露公网。若容器使用 `COACH_SERVER_HOST=0.0.0.0`，只向内部反向代理网络开放容器端口。
6. 构建桌面安装包时，在客户端项目根目录将 `COACH_RELEASE_BACKEND_URL` 设置为同一个 HTTPS 域名，再运行 `npm run build:win`。构建时会把地址写入主进程；仅设置本机启动用的 `COACH_BACKEND_URL` 不会改变已经分发的安装包。例如在 PowerShell 中运行 `$env:COACH_RELEASE_BACKEND_URL = 'https://api.example.com'`，再执行 `npm.cmd run build:win`。该地址只能是没有路径或参数的 HTTPS 域名。

启用微信登录时，服务启动前会检查管理员用户名和密码哈希是否完整、格式有效；用户名不能超过 80 字符，也不能包含首尾空格。已填写的套餐价格必须是正整数人民币分，填错时会明确报错，而不会静默隐藏套餐。哈希格式检查不能替代管理员实际登录验收，部署后仍需亲自打开 `/admin` 登录一次。

计划停卖或轮换服务时，先保持微信支付凭证有效，将 `COACH_SALES_PAUSED=1` 并重新创建服务；新订单和二维码恢复会停止，后台继续查单并尝试关闭尚未支付的旧订单。Docker Compose 修改 `.env` 后须执行 `up -d --force-recreate`，仅执行 `restart` 不会更新环境变量；使用生产配置时每条 Compose 命令都应带上同样的 `-f compose.yaml -f compose.production.yaml`。检查 `/admin` 的待支付、待退款和对账异常，确认所有旧订单已支付或关闭、退款已完成，再更换或撤销支付凭证。服务恢复后完成模型和语音测试，再设回 `COACH_SALES_PAUSED=0` 并重新创建容器。若支付凭证已经失效，后端无法主动核对或关闭微信侧旧订单，应先恢复凭证并处理存量订单。

若服务器使用 Docker Compose，可在本目录复制 `.env.example` 为 `.env` 并填写实际值，然后运行 `docker compose up -d --build`。`compose.yaml` 将数据库持久化在 `./data`，把证书和私钥目录 `./secrets` 只读挂载到容器内 `/run/secrets`，宿主机端口默认仅绑定 `127.0.0.1:8787`。若该端口被占用，可在 `.env` 中修改 `COACH_COMPOSE_HOST_PORT`；容器内端口仍为 8787，同时要把 Caddy 的转发端口改成新值。在宿主机按 `deploy/Caddyfile.example` 配置 Caddy，把公网 HTTPS 转发给该端口并覆盖设置 `X-Real-IP`。Compose 已设置 `COACH_TRUST_PROXY_HEADERS=1`，后端据此按真实访问 IP 限制管理员登录失败次数；直接用 Node 部署且通过可信反向代理访问时，也要设置此变量。只有代理覆盖该请求头、后端端口不对公网开放时才可启用；否则保持默认的 `0`。把示例域名替换为自己的域名并设置 DNS。容器里的密钥路径应填写 `/run/secrets/文件名`。部署后用 `docker compose logs -f coach-backend` 查看服务日志，用 `docker compose ps` 查看健康状态。不要把真实 `.env`、`data` 或 `secrets` 提交到仓库。

需要在同一台服务器由容器提供公网 HTTPS 时，可使用同目录的生产叠加配置。先把域名 DNS 指向服务器，让公网 80/TCP、443/TCP 和 443/UDP 可达，并在 `.env` 中将 `COACH_PUBLIC_URL` 填为对应的 `https://` 域名。Caddy 自动申请证书；其证书与配置分别保存在独立 Docker 卷中。下面的命令要始终在后端目录执行，生产更新和查看状态时也使用相同的两个 `-f` 参数：

```sh
docker compose -f compose.yaml -f compose.production.yaml config --quiet
docker compose -f compose.yaml -f compose.production.yaml up -d --build
docker compose -f compose.yaml -f compose.production.yaml ps
docker compose -f compose.yaml -f compose.production.yaml logs -f caddy coach-backend
```

`deploy/Caddyfile.compose` 将公网请求转发到内部的 `coach-backend:8787`，并覆盖 `X-Real-IP`；后端在宿主机仍只绑定回环地址。`COACH_COMPOSE_HOST_PORT` 只改变这个宿主机回环端口，不影响容器内的 Caddy 转发。若主机已有反向代理，可继续仅用 `compose.yaml` 和 `deploy/Caddyfile.example`。无论哪种方式，容器里的密钥路径均填写 `/run/secrets/文件名`，并定期备份 `./data` 与 Caddy 的证书卷。生产启用后从公网检查 `/health`、`/admin` 和实际证书，再进行微信回调联调。不要把真实 `.env`、`data` 或 `secrets` 提交到仓库。

本机隔离容器已验证 Caddy 经 HTTPS 将 `/health` 和 `/v1/plans` 转发给后端。该检查使用 localhost 测试证书，不代表正式域名已获得受信任证书；上线时仍须从公网检查证书及微信回调。

如果服务器访问 Docker Hub 超时，可在 `.env` 中设置 `COACH_NODE_IMAGE` 和 `COACH_CADDY_IMAGE` 为自己信任的镜像仓库地址，分别对应 Node.js 24 和 Caddy 2.10.2。两项留空时使用 Docker Hub 官方镜像；修改后仍按上面的双 `-f` 命令重新构建。只更改镜像来源，不要将带密钥的 `.env` 上传到镜像仓库。

服务收到 SIGTERM 或 SIGINT 时会终止进行中的模型流及实时语音上下游连接，同时停止接收新 HTTP 请求、取消后台微信查单；待现有 HTTP 处理函数（包括客户端已断开的请求）和巡检结束后再关闭 SQLite 数据库。HTTP 请求头须在 10 秒内发送完成，请求体须在 20 秒内发送完成，避免慢速上传拖住停服；Compose 配置了 30 秒停服宽限时间。被取消的待处理订单及退款仍留在数据库中，重启后由巡检继续核对；重启后仍应检查后台异常记录。

最低配置项：

| 环境变量 | 用途 |
| --- | --- |
| `COACH_PUBLIC_URL` | 公网 HTTPS 域名与可选端口，不带路径、查询参数或账号信息；供微信回调、支付通知和管理员同源校验使用 |
| `COACH_SERVER_DB` | 持久化 SQLite 数据库路径 |
| `COACH_ADMIN_USER`、`COACH_ADMIN_PASSWORD_HASH` | 管理员账号及 scrypt 密码哈希 |
| `COACH_SALES_PAUSED` | 可选，`0` 为正常售卖，`1` 暂停新购买并尝试关闭微信侧待支付订单；停卖期间继续保留支付凭证、查单和退款 |
| `COACH_POLICY_VERSION`、`COACH_TERMS_URL`、`COACH_PRIVACY_URL`、`COACH_REFUND_URL` | 正式售卖必填；法律文本版本与三个可公开访问的 HTTPS 地址，购买前在桌面端展示并要求确认 |
| `COACH_LOGIN_REQUESTS_PER_MINUTE` | 可选；每个后端进程每分钟最多创建的微信扫码任务数，默认 300，超限返回 429 |
| `COACH_TRUST_PROXY_HEADERS` | 可选；仅后端位于可信反向代理之后、代理覆盖 `X-Real-IP` 时设为 `1`，用于按访问 IP 限制管理员登录失败次数 |
| `WECHAT_OPEN_APP_ID`、`WECHAT_OPEN_APP_SECRET` | 微信网站应用凭证 |
| `WECHAT_PAY_APP_ID`、`WECHAT_MCH_ID` | 微信支付绑定的应用及商户号 |
| `WECHAT_MCH_SERIAL`、`WECHAT_MCH_PRIVATE_KEY_PATH` | 商户证书序列号及私钥文件 |
| `WECHAT_PLATFORM_VERIFIER_PATH`、`WECHAT_PLATFORM_VERIFIER_SERIAL` | 微信支付平台验签文件及证书序列号/公钥 ID |
| `WECHAT_PLATFORM_VERIFIERS_JSON` | 可选的多个平台验签文件映射，例如 `{"旧序列号":"/keys/old.pem","新序列号":"/keys/new.pem"}`；证书轮换期间并存 |
| `COACH_LLM_BASE_URL`、`COACH_LLM_MODEL`、`COACH_LLM_KEY` | 服务端语言模型地址、模型和密钥 |
| `COACH_VISION_MODEL` | 可选的图片模型；留空沿用语言模型 |
| `COACH_PROVIDER_CONFIG_KEY` | 管理后台加密保存供应商凭证的固定 32 字节 base64url 密钥 |
| `COACH_XFYUN_APP_ID`、`COACH_XFYUN_ACCESS_KEY_ID`、`COACH_XFYUN_ACCESS_KEY_SECRET` | 服务端讯飞语音凭证 |

默认监听 `127.0.0.1:8787`，可用 `COACH_SERVER_HOST` 和 `COACH_SERVER_PORT` 调整。服务启动时自动迁移数据库到当前版本。正式数据库不要与本地测试数据库共用。

正式微信配置首次启用时，服务会把网站应用 AppID、支付 AppID 和商户号绑定到数据库。之后如果配置与绑定值不同，服务拒绝启动，避免旧用户失联或旧订单查错商户；商户证书和密钥正常轮换不受影响。数据库同时持久记录 development/production 环境；开发邮箱账号、模拟时长及含 `dev:` 测试账户的数据库均不能投入正式运行。已有真实用户的旧库首次升级时，先核对原 AppID 和商户号并备份数据库，因为旧版本没有保存这些绑定值；确需更换平台身份时，应制定账户及未结订单迁移方案，不要直接修改数据库绑定。

## 数据库备份与恢复

设置与服务相同的 `COACH_SERVER_DB`，然后执行 `npm run backup -- <备份目录>`。脚本通过 SQLite 在线备份 API 生成独立数据库文件，并运行完整性检查；服务运行期间也可使用。将备份目录放在持久化磁盘上，并定期复制到异地位置。Docker 镜像中可执行 `node scripts/backup.mjs /data/backups`；`/data` 应挂载为持久化目录。

恢复演练时先停止服务，保留原数据库及同名 `-wal`、`-shm` 文件，再将已验证的备份复制到 `COACH_SERVER_DB` 指定位置。启动服务后检查 `/health`、管理员列表、订单和余额。不要在服务仍运行时直接覆盖数据库文件；后台保存的服务凭证虽在数据库备份中，但还必须保管原 `COACH_PROVIDER_CONFIG_KEY` 才能解密。支付密钥和管理员配置不在数据库备份中，也需另行保管。

## 管理后台

“服务配置”页管理平台语言模型和讯飞语音识别。保存的密钥使用 AES-256-GCM 加密写入后端数据库，网页只显示是否已配置；密钥输入留空会保留原值，主动移除需确认。修改后的新请求立即使用新配置。环境变量中的供应商配置可作为首次启动的初始值，后台保存后以数据库配置为准；运行中的请求不会因修改被强制切换。

以后部署服务器可以复用这套后端程序和管理页面，但本地 `COACH_DEV_AUTH=1` 的测试数据库包含模拟用户，不能直接作为正式微信用户数据库。正式服务器应创建新数据库、配置 HTTPS、微信开放平台与支付参数，再从管理员页面填写供应商凭证。若迁移的是已经投入正式使用的数据库，需同时迁移数据库备份和原 `COACH_PROVIDER_CONFIG_KEY`；本地测试密钥文件不要放入安装包或 Git。

浏览器访问 `/admin`。管理员能按用户 ID、邮箱、昵称或 OpenID 搜索，分页查看注册/登录时间、购买/使用/剩余秒数及面试状态；点开用户可查看购买订单、政策确认版本与时间、退款状态和时长增减流水。只有已支付、用户当前未在面试且剩余时长足以覆盖整笔套餐的订单，才显示退款入口。提交退款会先预留该套餐时长，并保存退款原因和发起管理员；微信确认失败后恢复余额并写入流水，确认成功后订单显示“已退款”。旧数据库升级前的退款记录可能没有发起管理员。管理员不能直接修改余额。普通用户凭证不能访问管理接口。管理员会话使用有过期时间的 `HttpOnly`、`SameSite=Strict` Cookie，HTTPS 环境增加 `Secure` 属性；会话过期时管理页面返回登录页。

福利设置中的每人累计上限、邀请奖励和兑换码时长按分钟填写。后端会换算为秒保存，账户余额和计费精度保持不变。

管理页面还会显示待支付、待退款、查单失败数和最近巡检时间。后端每分钟分批查询未完成的支付和退款；对已结束订单完成一轮后，每 24 小时重新对账。发现本地状态、微信状态或金额不一致时，记录告警供人工核查，不自动更改余额。巡检遇到网络错误时一小时后重试。请将服务日志接入主机告警，并定期检查后台的对账异常。

## 计费与上线限制

- 首次微信扫码按 OpenID 自动创建账户，余额为 0；再次扫码进入同一账户。登录凭证的哈希保存在服务端，桌面端用 Windows `safeStorage` 保存原始凭证。
- 创建微信扫码任务有单进程请求上限；已创建任务的轮询不受此上限影响。后续若部署多个后端实例，需要改用共享限流存储并重新评估容量。
- 订单只在服务端查单成功、金额和商户信息匹配且微信响应签名有效后入账。每笔订单只入账一次。订单通知本身只触发查单，不直接增加余额。同一订单的并发查单会合并，5 秒内重复查询先返回最新本地状态，以限制对微信支付接口的请求量。微信下单请求超时可能发生在微信已创建订单之后，因此这类本地订单会保留为待支付供后台继续查单；客户端错误提示会包含订单号。没有拿到二维码的订单在创建超过 5 分钟且微信明确查无订单后关闭；已拿到二维码的订单即使超过 2 小时也不凭查无结果自动关单，而是在管理后台标记异常供核查。
- 桌面端可分页查看本人的购买记录。成功创建的 Native 支付二维码地址保存在订单中；待支付且创建未超过 2 小时的订单可在重启后重新打开二维码。没有二维码或二维码过期的待支付订单仍可主动查单；支付状态只依据服务端验签后的微信查单结果更新。普通用户不能查看别人的订单。
- 新订单与待支付二维码只在用户登录方式（邮箱或微信）、微信支付、套餐价格、模型和语音配置齐全时开放。模型地址还须符合 HTTPS 或本机回环地址规则。`/v1/plans` 返回 `salesAvailable` 与 `salesUnavailableReason`，桌面端会显示暂停购买的原因，管理员后台也会提示。暂停新购买时，服务端对已发出的待支付订单先查单；确认未支付后请求微信关单，并再次查单确认关闭。关单期间若已付款，仍按验签后的查单结果入账；关单失败或无法确认时保留待支付状态，管理后台记录 `CLOSE_FAILED` 或 `CLOSE_UNCONFIRMED` 对账异常供重试和人工核查。已有订单查询、通知、退款和后台对账继续运行。该状态只检查配置是否齐全且地址格式有效；正式收费前仍须实际测试第三方密钥、额度和服务连通性。
- 三份购买政策及版本也属于开放新订单的必要配置。`/v1/plans` 提供政策版本、链接及快照摘要；桌面端在创建订单前显示政策并要求勾选确认。`POST /v1/orders` 必须提交 `planId`、`expectedMinutes`、`expectedAmountFen`、`acceptedPolicyVersion` 和 `acceptedPolicyDigest`；服务端拒绝缺少确认、政策链接或套餐价格与用户所见不一致的请求，并将政策版本、三个链接和确认时间与订单一起保存。政策正文和退款联络方式由运营主体提供，应保留历史版本。代码检查只验证 HTTPS 地址与版本格式，正式收费前仍须实际核对页面可达和内容准确。
- 微信查单显示用户正在支付或状态不明确时，停卖流程暂不关单，后台记录 `CLOSE_DEFERRED` 异常并继续巡检。
- 面试准备阶段预留 2 分钟，不扣时；录音启动后激活计时。客户端约每 15 秒续时一次，录音停止后先结算计时，再等待尾部转写。主动结束、余额耗尽或租约超时后，仅在实际计时截止起 90 秒内允许有限的语音收尾音频，字节额度随本场已计费时长增加且最高为 2 MB；模型请求立即失效。断网最多计到最后租约的 45 秒截止时间。同一账户同时只能有一场面试。
- 付费会话中，若用户选择采集对方声音而该设备启动失败，客户端会中止启动并释放未激活的租约；录音中麦克风或对方声道断开时，会自动停止录音并发起结算。网络断开时仍受服务端 45 秒租约截止时间约束。本地未连接后端的练习允许对方声道失败后继续仅录麦克风。
- 付费模式下模型请求与实时/分段语音经后端代理，面试请求需要有效租约；面试模型流在租约或登录令牌失效后会中止上游请求，准备和测试模型流还会持续检查余额，退款预留使余额归零后会中止上游连接。语音连接在登录令牌失效后会关闭上下游。同一账户同一时间只允许一条模型请求，取消旧回答后短暂等待上游关闭再接受新回答，避免短时并发造成模型费用失控。准备和测试请求设有每日次数限制。设置页的语音测试使用独立的受限代理。正式收费前仍需完成完整端到端验证，确认每一种回答和转写路径都经过后端。
- 支付和退款通知先验证平台签名，再触发服务端查单；订单只依据已验签的查单结果入账。可通过 `WECHAT_PLATFORM_VERIFIERS_JSON` 在轮换期间同时保留新旧平台验签文件。退款仅支持整笔且账户仍有足额时长的订单；网络异常时会保持“处理中”并继续查单，不会擅自恢复预留时长。只有微信明确返回退款单不存在时，后台才使用原退款单号重试提交，不生成第二笔退款；其他 404 错误留待排查。
- 每日主动对账和管理员告警已具备基础实现。隔离的本地数据库已验证在线备份与复制恢复；正式服务器仍需恢复演练。真实微信和商户联调、支付/退款异常订单的人工处理以及主机级告警也需完成。不要只凭本地模拟入账开放收费。

本地测试可以先完成，无需先购买服务器；真实微信扫码、真实支付及正式收费验收需要平台资质、HTTPS 域名和相应密钥。


## 邮箱账户配置与升级

邮箱认证默认开启，开关为 `COACH_EMAIL_AUTH_ENABLED`。管理员在“服务配置”填写 SMTP，或在回环开发环境使用本地测试收件箱。完整操作、接口与限额、schema 11 迁移和恢复见[邮箱登录部署与测试](邮箱登录-部署与测试.md)。
