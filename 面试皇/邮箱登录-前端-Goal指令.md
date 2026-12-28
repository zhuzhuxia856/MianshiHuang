# 面试皇：邮箱注册登录与账户展示——前端 Goal 指令

编写日期：2026-11-09  
适用工程：F:\天才程序员\面试皇  
配套文件：F:\天才程序员\面试皇\面试皇后端\邮箱登录-后端-Goal指令.md

## 如何使用这份指令

将本文件完整提供给负责桌面前端的开发任务，并要求“按这份 Goal 实施”。本文件保留任务说明与验收标准；当前实现及验证结果见[完成与使用说明](邮箱登录-完成与使用说明.md)。

建议先执行后端 Goal 的数据库、认证和接口阶段，再做前端真实联调。前端界面和模拟接口测试可以提前做，但模拟结果不能代替真实后端验收。若实际工程已发生变化，先核实最新状态，再按兼容原则调整。

## 可直接采用的总 Goal

在现有 Electron + React + TypeScript 的面试皇桌面客户端中，完成邮箱验证码注册、邮箱密码登录、退出登录、邮箱验证码找回密码，以及账户信息和后端时长的展示。通过 Electron 主进程接入 email-auth-v1，登录凭证继续安全存储，渲染进程不获得 Token；正确处理旧微信登录、本地测试账号、同机不同账号的资料隔离和历史资料保留。用户成功注册后能在后端管理员列表中被找到，余额、订单和面试扣费与服务端一致。完成类型检查、针对性测试、构建和真实本地后端的双账号联调，提交可运行结果、验证证据和启动说明。

完成范围限定为桌面软件；后端 API、数据库迁移、SMTP 和 /admin 网页由配套后端 Goal 负责。不要把“尚未具备真实 SMTP、支付或公网部署条件”写成验证通过。

## 编写时工程基线与文件职责

| 位置 | 现状与本任务职责 |
| --- | --- |
| src/views/AccountView.tsx | 当前账户、微信/开发登录、套餐和订单入口；扩展邮箱认证及账户展示 |
| src/App.tsx | 导航、启动状态及页面状态；加入统一账户状态处理 |
| src/views/SettingsView.tsx | 展示在线服务能力；登录文案和状态联动，不扩大模型配置改动 |
| shared/contracts.ts | AccountStatus、BillingCatalog、CoachAPI；补充类型和 IPC 契约 |
| electron/billingClient.ts | 主进程请求后端并保存 Token；新增邮箱方法、结构化错误及能力兼容 |
| electron/main.ts | IPC 处理、面试/采集与计时生命周期；接入邮箱方法和账号切换清理 |
| electron/preload/index.ts | 白名单 IPC 桥；只暴露需要的功能 |
| electron/storage.ts | 本地 SQLite、安全存储、资料绑定；完成账号隔离及保留旧资料 |
| electron/billingClient.test.ts、electron/storage.integration.test.ts | 扩充认证边界与资料迁移测试，尤其运行真正的 Electron 存储测试 |
| electron.vite.config.ts、scripts/、start-coach-local-test.cmd | 核实服务地址、开发启动及打包配置，按需最小修改 |

现有 AccountStatus 只有 id、openid、balanceSeconds。请求中的“请先使用微信登录”需要改为通用的“请先登录”。现有 bindLocalDataToAccount 只记录一个 boundAccountId，切换账号会被拒绝；不能简单删除校验，否则第二个账号会读到第一个账号的资料。

前端任务不直接修改面试皇后端目录。后端需保持可独立部署，不通过导入桌面源码解决共享类型。确需变更接口时同步双方文档，由对应任务修改其负责的代码。

## 双方统一接口约定：email-auth-v1

本节在前端、后端两份 Goal 中必须保持一致。先按本约定实现；如确需改动，先同步两份文档和接口测试，再继续依赖该约定的工作。所有路径相对于已配置的后端根地址；普通用户使用 Bearer Token，管理员继续使用现有管理员 Cookie 会话。

### 1. 单位、身份与数据类型

- 时长统一使用非负整数秒；金额沿用整数分；时间戳为 UTC Unix 毫秒，界面按本地时区显示。
- user.id 是服务端生成的稳定用户 ID。邮箱用于登录，不能用邮箱或微信 OpenID 充当业务外键。
- 邮箱首尾去空白并统一小写后作为唯一登录标识；本版本明确按邮箱大小写不敏感处理。不去掉点号、不去掉 + 后缀，不把不同邮箱服务商的地址猜测为同一用户。
- 微信、开发测试、邮箱用户不自动合并。旧用户保留原 ID 和资产；邮箱账号的 openid 为 null，不构造假的微信标识。
- 下列类型为新增服务端契约，不表示现有代码已经具备这些字段。

~~~ts
type AccountDto = {
  id: string;
  openid: string | null;           // 兼容旧微信账号；界面无需展示原值
  email: string | null;            // 仅本人及获授权管理员可见
  emailVerified: boolean;
  nickname: string;
  status: 'active' | 'disabled';
  balanceSeconds: number;
  createdAt: number;
  lastLoginAt: number | null;
};

type AccountUsage = {
  purchasedSeconds: number;       // 已支付并实际入账的累计购买时长，包含后来退款的原购买
  usedSeconds: number;            // 服务端已结算的面试扣费，不把退款当作使用
  refundedSeconds: number;        // 已成功退款对应的时长
  refundPendingSeconds: number;   // 已冻结/扣除、尚待退款结果的时长
  interviewCount: number;         // 可确认已激活的面试次数，不统计仅预留未激活
  interviewCountComplete: boolean;// 旧记录不足以判定完整次数时为 false
};

type ProviderCapabilities = { asr: boolean; llm: boolean };

type AuthCapabilities = {
  emailLogin: boolean;            // 可使用已有邮箱账号登录
  emailRegister: boolean;         // 注册开关开启且可发送/本地捕获验证码
  emailPasswordReset: boolean;    // 可处理找回密码
  wechatLogin: boolean;
  devLogin: boolean;
  emailDeliveryMode: 'disabled' | 'development' | 'smtp';
};

type EmailAuthSuccess = {
  token: string;
  expiresAt: number;
  account: AccountDto;
  capabilities: ProviderCapabilities;
  usage: AccountUsage;
};

type MeResponse = {
  account: AccountDto;
  capabilities: ProviderCapabilities;
  usage: AccountUsage;
};

type ApiFailure = {
  error: string;                  // 保留现有字符串错误格式的兼容性
  code: string;                   // 新增稳定机器错误码
  retryAfterSeconds?: number;
};
~~~

### 2. 能力发现及邮箱认证接口

| 方法与路径 | 输入 | 成功输出与行为 |
| --- | --- | --- |
| GET /v1/plans | 无 | 保留原套餐、购买条款和可售状态字段；新增 auth: AuthCapabilities |
| POST /v1/auth/email/code | { email, purpose: 'register' 或 'reset_password' } | 202，{ challengeId, expiresInSeconds: 600, retryAfterSeconds: 60, message } |
| POST /v1/auth/email/register | { email, challengeId, code, password, nickname? } | 201，EmailAuthSuccess；原子完成邮箱验证、开户、验证码消费及签发会话，注册后自动登录 |
| POST /v1/auth/email/login | { email, password } | 200，EmailAuthSuccess；更新 lastLoginAt |
| POST /v1/auth/email/reset-password | { email, challengeId, code, newPassword } | 200，{ ok: true }；重置后需重新登录，撤销该账号全部旧用户 Token |
| GET /v1/me | 用户 Bearer Token | 200，MeResponse；服务端提供当前账户、已结算余额及统计 |
| POST /v1/auth/logout | 用户 Bearer Token | 200，{ ok: true }；撤销当前 Token；客户端清除本地凭证 |

- 保留原 loginConfigured 字段表达原有微信登录配置状态，避免旧桌面版本误开微信入口。新桌面版本以 auth 内的分项字段决定入口；后端购买准入改为识别可用的正式登录方式。
- 老后端未返回 auth 时，新客户端仅按老字段显示旧有登录方式，并说明邮箱登录需要更新后端，不默认尝试新接口。
- 已有邮箱账号登录不依赖 SMTP 当前可用；邮件服务未配置时关闭注册/找回入口，不能让已有用户全部无法登录。
- 全局邮件服务关闭时验证码请求返回 503。服务已启用时，验证码请求对邮箱存在、不存在或已注册均采用相同的 202 结构和文案，不能用 challengeId、响应体、状态或明显的处理差异查询邮箱是否存在；challengeId 必须不可预测。
- 202 表示申请已受理，不保证邮件进入收件箱。单次投递失败记录脱敏诊断，界面允许冷却后重试；不得将服务商返回的账号、密码或内部地址回显给用户。
- 验证码 6 位数字，保留前导零，10 分钟有效；同邮箱、同用途每 60 秒最多申请一次，新申请使前一有效验证码失效；单个 challenge 最多 5 次错误尝试。
- 后端同时限制邮箱/IP/全局请求速率，计数不能仅依赖客户端倒计时。开发模式也要执行过期、次数和单次消费规则。
- 密码为 10～128 个 Unicode 字符，不自动 trim 或改变大小写，不能全为空白；输入长度与请求体大小均有后端上限。昵称可选，去首尾空白后最多 40 个字符，未填由后端提供普通默认昵称。
- 注册和重置验证码按用途隔离。注册竞争只能创建一个用户，成功后的验证码不能重放；找回密码必须实际验证邮箱持有权。
- 错误约定：400 VALIDATION_ERROR / CODE_INVALID_OR_EXPIRED / REGISTRATION_FAILED；401 AUTH_INVALID / SESSION_EXPIRED；403 ACCOUNT_DISABLED；429 RATE_LIMITED；503 EMAIL_UNAVAILABLE / SERVICE_UNAVAILABLE。
- 邮箱不存在与密码错误均返回同一 AUTH_INVALID 文案；注册失败不直接公开账号是否存在。ACCOUNT_DISABLED 仅在已经验证凭证或持有有效会话时返回。
- 429 同时提供 Retry-After 响应头与 retryAfterSeconds。业务拒绝、请求超时和网络不可达在客户端分别处理；不能把网络故障统一说成密码错误。

### 3. 管理后台数据与权限

管理员继续登录 /admin，使用现有独立管理员账号；普通邮箱注册不会获得管理员权限。以下接口由后端任务及其内置管理网页负责：

| 方法与路径 | 内容 |
| --- | --- |
| GET /admin/api/users?q=&limit=&cursor= | 返回 { items, nextCursor }；支持用户 ID、邮箱、昵称和原有微信检索；默认 20 条，最多 100 条 |
| GET /admin/api/users/:id | 返回 { user }；含下述用户概要字段 |
| GET /admin/api/users/:id/orders | 沿用订单分页；可查看购买、付款、退款状态 |
| GET /admin/api/users/:id/ledger | 沿用流水分页；展示带正负号的 seconds、reference、createdAt，区分购买、面试扣费、退款冻结/返还、测试入账 |
| GET /admin/api/users/:id/interviews | 新增 { items, nextCursor }；每条含 id、status、createdAt、activatedAt、endedAt、consumedSeconds、closeReason、historicalIncomplete |
| GET /admin/api/email-config | 返回脱敏邮件配置状态，绝不返回密码或验证码 |
| PUT /admin/api/email-config | 保存邮件配置，返回与 GET 相同的脱敏结果 |
| POST /admin/api/email-config/test | { recipient, draft? }；测试指定收件人及草稿或已保存配置，不自动保存草稿 |

用户概要：id、email、emailVerified、nickname、status、createdAt、lastLoginAt、openidMasked、balanceSeconds、usage: AccountUsage，以及保留现有的 leaseStatus、lastMeteredAt、deadlineAt。

邮件配置约定：
- 非秘密字段：enabled、mode（development 或 smtp）、registrationEnabled、host、port、security（tls 或 starttls）、username、fromAddress、fromName。
- GET 另返回 passwordConfigured、updatedAt、ready、unavailableReason。对外 /v1/plans 只返回能力，不能带出管理员配置。
- PUT / test.draft 可带 password 或 clearPassword: true；省略 password 表示保留已保存值，不能把空输入、星号占位误保存为密码；清除必须显式表达。
- 测试返回 { ok: true, delivery: 'captured' 或 'accepted', message }。captured 表示被本地测试邮箱捕获；accepted 只表示 SMTP 接受投递，不等于实际收到。
- 开发验证码只能在显式开发模式、回环监听且管理员鉴权通过的本地测试收件箱查看。拟新增 GET /admin/api/email-dev-inbox?limit=20；返回 { items: [{ id, recipient, purpose, code, createdAt, expiresAt }] }，仅保留短时、有限条目的内存数据，退出开发模式后接口不可用。普通认证响应、/health、浏览器公共页面和日志均不得输出验证码。
- 开发收件箱明确标注“仅本地测试，不会发送真实邮件”；正式环境不允许 development 模式。用户自己在界面申请的真实验证码按其操作发送；自动化测试默认使用本地捕获，不向任意真实邮箱发送。

### 4. 账户与计费共同约束

- balanceSeconds 仅来自后端。客户端不上传“我的余额”、不通过本地时钟决定结算金额。
- 使用秒数取服务端实际面试扣费；累计购买、已退款、退款处理中分别统计。测试赠送、退款返还不能计作购买，退款冻结不能计作面试使用。
- 余额未必等于累计购买减使用：还可能涉及测试入账及退款等流水。后台以余额和明细为准，不能为让公式相等而改账。
- 活跃面试的统计截至服务端最近结算时点；界面可以显示本地计时，但不能冒充实时财务结算。
- 当前预留不扣费、采集开始才激活、心跳扣费、过期结算、单账户单场有效面试及结束后的短暂 ASR 收尾规则全部保持。
- 新会话准确记录预留、激活、结束时间与原因；旧记录缺少的时间以 null 显示“历史未记录”，不得用迁移时间冒充发生时间。可确认的历史激活记录可计入次数；无法确认时 interviewCountComplete=false 并提示次数为可确认记录。
- 邮箱登录与微信 OAuth 分开配置；邮箱用户可按现有条件购买微信 Native 支付套餐，但仍需真实微信支付商户、支付 AppID、HTTPS 回调及所有既有可售条件。
- 未配置真实支付时，只在隔离开发环境通过现有测试入口或测试夹具验证计费，不新增公开充值接口、不伪造真实支付成功。
- 账户和计费数据存后端；简历、录音、对话、面试答案、个性化设置保持本地存储。本要求不增加这些内容的云端历史同步；使用平台模型时请求所需内容仍按已有处理流程传输。

## 分步执行要求

### 第 1 步：确认基线和真实接口状态

1. 阅读现有账户页、主进程计费客户端、preload、storage、应用状态管理与面试窗口生命周期；检查工程实际使用的用户数据目录。
2. 确认当前后端地址来自 COACH_BACKEND_URL 或构建注入的 COACH_RELEASE_BACKEND_URL，而不是散落的固定地址。
3. 记录当前可用启动方式、已有类型/测试错误以及后端是否已返回 auth 能力。前端开发不得自行重置当前管理员或业务数据库。
4. 定义本次登录状态：未配置服务、检查中、未登录、登录中、已登录、服务暂不可达、会话失效。避免启动时短暂展示上一个账号的私人页面。
5. 只有收到后端明确的无效会话才清除凭证；网络错误保留凭证并提供重试。

本步验收：知道将修改哪些文件、已有资料属于哪个范围，以及哪些后端接口可以真实调用；不把未配置服务当成用户密码错误。

### 第 2 步：完善类型、主进程请求和 IPC

1. 根据共同契约扩展 AccountStatus、BillingCatalog；AccountStatus 的 account 使用 AccountDto，并增加 usage。兼容旧后端缺少新字段，不给未知统计编造 0。
2. 新增最少必要的 CoachAPI 方法，例如：
   - requestEmailCode({ email, purpose })
   - registerEmailAccount({ email, challengeId, code, password, nickname? })
   - loginEmailAccount({ email, password })
   - resetEmailPassword({ email, challengeId, code, newPassword })
   - logoutAccount()
3. 继续兼容现有 logoutWechat 调用，迁移内部调用到通用名称后再考虑删除别名；不要同时留下两套退出状态。
4. 主进程调用后端，将 EmailAuthSuccess.token 安全保存，只向渲染进程返回账户、能力、usage 等可显示数据。密码和验证码只为当前请求短暂使用，不保存。
5. 不依赖 Electron 远程异常保留自定义字段。新的认证 IPC 使用可序列化成功/失败联合类型，例如 { ok: true, data } 或 { ok: false, error: { code, message, retryAfterSeconds? } }；保持原 IPC 行为兼容。
6. 后端结构化错误保留 code 和 retryAfterSeconds；处理非 JSON 响应、超时、取消、401、403、429、503，不直接显示堆栈。
7. 保留现有只允许 HTTPS 或本地回环 HTTP 的服务地址规则；认证 Token 只发往配置的服务地址，禁止通过重定向带到其他来源。
8. IPC 校验 sender、参数类型、长度及允许的方法；渲染页面不拥有任意网络调用、任意文件读写或获取秘密值的能力。
9. 登录成功、账号切换和退出请求用操作序号或取消机制防止乱序：过期的登录/状态响应不能覆盖最新账号。
10. Windows 安全存储不可用时明确提示无法安全保存登录，不降级为明文文件或 localStorage；若服务器已签发 Token 而本地初始化失败，尽力撤销它。

本步验收：渲染进程及 IPC 可返回值不含 Token，错误状态可准确驱动界面；重复点击或慢响应不会造成账号错位。

### 第 3 步：完成注册、登录、找回密码界面

在现有账户页面提供清晰的“邮箱登录 / 注册账号”入口，并在登录表单提供“忘记密码”。沿用当前整体配色、卡片与按钮风格，突出主按钮，减少同时出现的重复说明。

1. 登录：邮箱、密码、显示/隐藏密码、登录按钮；Enter 提交；成功进入账户页。
2. 注册：邮箱、验证码、获取验证码按钮、密码、确认密码、可选昵称。确认密码仅前端校验，不发送后端。
3. 获取验证码：
   - 采用后端返回的冷却时间倒计时，429 时按后端值恢复。
   - 邮箱变更或用途变更清空旧 challengeId/code，不能拿旧邮箱的验证码提交新邮箱。
   - 显示“申请已受理，请检查邮箱或稍后重试”；开发模式显示“本地测试验证码请在管理员测试收件箱查看”。
   - 不设置固定万能验证码；不在普通用户界面直接获取管理员测试收件箱。
4. 注册成功自动登录；重复邮箱或验证码失败使用后端通用提示，不反向推断账户是否存在。
5. 找回密码：邮箱、验证码、新密码、确认新密码；成功清空敏感输入并返回登录页。
6. 请求中禁用重复提交，保留必要输入方便重试；切页、成功、退出或销毁表单时清除密码和验证码。
7. 所有按钮具有清晰文字、焦点状态与键盘操作；错误提示靠近对应字段，不能只用颜色表示错误。
8. 根据 auth 能力展示入口：邮件未配置时说明注册/找回暂不可用；已有账号仍可登录。微信只在配置时可选，开发登录只在开发模式显示。
9. 普通用户页面不显示 SMTP 密码、平台模型 API Key、内部数据库路径或管理员配置入口。

本步验收：在正常窗口、缩小窗口及 Windows 125% 缩放下，登录/注册/找回表单没有遮挡或横向溢出；键盘可以完整操作。

### 第 4 步：处理本地账号资料隔离与旧数据

这是本次邮箱登录的必要组成部分，不能仅通过放开 boundAccountId 检查解决。

1. 采用可证明隔离的账号资料空间，建议按“后端 origin + 服务端 account.id”生成稳定安全的目录/命名空间；不以邮箱拼路径，不因昵称或邮箱变化丢失历史。
2. 将认证凭证存储与个人资料数据库的选择解耦：先在主进程验证会话，再打开对应资料空间。认证凭证按服务来源隔离，不能跨后端复用。
3. 个人简历、会话、录音文件、对话、报告、个人模型 Key/配置都归当前资料空间。设备音频选择、窗口尺寸等设备偏好可共用，但不得夹带个人内容。
4. 旧 boundAccountId 可以确定归属时，只向对应的已验证账户提供原有资料；无法确认服务来源或资料归属时保留为旧本地资料，提供明确说明和受控的用户认领/导入操作，不自动交给第一个注册邮箱。
5. 修改本地数据结构或移动文件前制作可恢复备份，迁移必须能识别已完成阶段、重复启动不重复导入，失败可恢复。旧资料没有可靠归属时保留原处，不删除、不覆盖。
6. 退出或切换账号时，清理 renderer 状态、缓存查询、账户统计、订单、简历、对话、辅助答案与附加面试窗口；取消异步生成、录音、ASR、心跳、旧账号请求。
7. 仅切换当前资料空间，不删除该账号的本地历史。重新登录 A 应恢复 A 的资料，B 始终看不到 A 的简历、录音或密钥。
8. 主进程按当前资料空间校验读写，包括通过猜测会话 ID、录音路径或滞后的 IPC 请求访问旧资料的情况。异步回调绑定其发起时的账户，过期结果不得写入新账号。
9. 未登录时不展示之前账户的私密内容；保留既有纯本地模式的合理使用路径，不把旧离线资料强制上传。

本步验收：同机 A→退出→B→退出→A 全流程无资料混用，A 原有资料仍在；旧本地资料可恢复，切换后旧窗口和异步请求不泄露内容。

### 第 5 步：展示账户信息与计费状态

1. 已登录账户页展示昵称、邮箱、用户 ID、验证状态和剩余时长；补充累计购买、已使用、已退款、退款处理中、已记录面试次数。
2. 不把“历史统计不完整”显示成“0 次”；必要时显示“可确认 N 次，部分历史未记录”。
3. 时间展示为用户易读的分钟/秒，保留精确秒数；禁止通过取整显示负余额、增加免费分钟或影响后端结算。
4. 使用现有订单列表和购买流程；登录成功、订单查单确认、面试结束、回到账户页及手动刷新时更新后端账户状态，避免无限轮询。
5. 面试中继续使用现有余额事件/心跳更新；余额为后端最近已结算值，界面本地计时单独说明用途。
6. 未登录时引导登录，余额不足时引导查看套餐；邮件功能不可用、平台服务未配置和支付暂不可售应有不同说明。
7. 邮箱用户接入现有平台语音识别、平台回答及自有模型授权，不改原来的计费规则，也不新增“自有模型测试”入口。
8. 账户被禁用或会话失效时停止继续授权的操作，结束本地采集，清理登录状态；网络短时异常按现有租约策略重试和停止，不无限离线使用。
9. 有正在进行的面试时退出，先提示“结束面试并退出”；确认后结束/结算并清理资源。断网时仍允许安全退出，本地立刻停止，服务端按已有租约超时结算；不谎报立即完成服务端结算。

本步验收：同一个用户 ID 的桌面余额、管理员余额及订单归属一致；退出不会继续偷偷采集，账号切换不复用上一账户的面试租约。

### 第 6 步：实施针对性测试与本地联调

先做以下有实际风险的自动化验证，不为静态文案或 CSS 生成大量重复测试：

| 场景 | 必须验证的结果 |
| --- | --- |
| 邮箱认证 IPC | 输入校验、只返回公开账户信息、错误码/冷却值可传递 |
| 会话持久化 | 重启保留有效登录；401 清理；网络失败不误清凭证 |
| 登录竞争 | 连点、退出后迟到响应、A/B 请求交错均不能覆盖当前账号 |
| 注册/重置 | 邮箱改动使旧 challenge 失效；确认密码不一致不能提交；成功清空敏感输入 |
| 资料迁移 | 老 boundAccountId、旧录音/简历及 Key 保留；故障恢复不丢资料 |
| 账户隔离 | A/B 资料、缓存、文件读写和异步结果隔离；切回 A 可恢复 |
| 面试退出 | 已激活/仅预留/断网等情形能清理采集、窗口、心跳及租约状态 |
| 兼容 | 旧后端不误显示邮箱可用；既有微信和开发登录可正常使用 |

在 F:\天才程序员\面试皇 运行：

~~~powershell
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
~~~

如果修改了本地 SQLite / 资料隔离，必须额外在 Electron 对应运行时执行存储集成测试。当前测试依赖 ELECTRON_RUN_AS_NODE=1；普通 npm test 可能跳过该测试。可使用以下方式，并根据实际新增测试文件补充参数：

~~~powershell
$env:ELECTRON_RUN_AS_NODE = '1'
try {
    & '.\node_modules\electron\dist\electron.exe' '.\node_modules\vitest\vitest.mjs' run 'electron/storage.integration.test.ts' 2>&1 | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'Electron 存储集成测试失败' }
} finally {
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
}
~~~

不得把 skipped 算通过；原生模块 ABI 不匹配时应使用项目匹配的 Electron 运行时修复测试环境，不能据此省略核心资料迁移验证。

后端就绪后，以隔离测试数据库和本地测试邮箱至少完成以下 8 组联调：

1. 新邮箱 A 注册并自动登录；管理员用户列表可查到同一 ID 和邮箱，初始余额按后端规则生成，不自行赠送时长。
2. 退出、邮箱密码登录、关闭并重新打开软件，账户保持正确且不显示敏感字段。
3. 错误密码、错误验证码、过期验证码、重放验证码和冷却限制显示正确反馈。
4. A 使用重置密码验证码改密码后，旧密码与旧 Token 失效，新密码可登录。
5. 邮箱 B 注册，验证 A/B 资料、订单、余额均独立，切回 A 资料还在。
6. 通过仅限开发环境的现有测试入账方式给 A 添加测试时长，完成一场面试；管理员显示对应会话和扣费，B 不受影响。
7. 仅预留后取消不扣费；账户退出、后端断网、会话过期均不会留下无界计费或后台采集。
8. 未配置 SMTP/真实支付、旧后端缺少能力、平台服务未配置等状态有真实说明，不出现虚假的“已发送”“已支付”“全部配置成功”。

真实 LLM/ASR 缺少可用配置时仍完成认证、隔离、计费层的测试，并明确标记实际语音与模型链路尚未联调，不把模拟请求算成真实推理成功。

### 第 7 步：交付、启动和部署说明

1. 提交实际改动文件及关键行为说明，列出测试命令结果；界面验收覆盖登录、注册、找回、账户页各状态。
2. 写明本地启动步骤和测试验证码位置，区分桌面客户端入口与管理员网页。当前本地脚本通常连接 http://127.0.0.1:8791；以实际启动配置为准，不能把另一端口的后台误认为本次测试。
3. 本地启动默认使用已有脚本；修改脚本前说明服务配置来源，不覆盖原管理员凭证或供应商密钥。
4. 说明正式安装包需要在构建时设置 COACH_RELEASE_BACKEND_URL；部署后端不会自动更新旧安装包。
5. 本任务交付代码与构建产物；如执行 Windows 安装包验证，明确实际产物路径和构建时间，不拿历史 release 目录的旧文件当本次新包。
6. 不发布 GitHub Release、不上传公网、不发送批量邮件；这些不是本次 Goal 的完成条件。

## 完成判定及阻塞处理

仅当以下条件全部有证据时，声明“前端本地集成完成”：

- 注册、登录、退出、找回密码四条链路通过真实本地后端联调。
- 管理员可以查到新邮箱账号，同一 ID 的余额/扣费与桌面一致。
- 双账号隔离和旧资料保留已验证，存储集成测试真实运行。
- Token、密码、验证码、平台密钥不出现在 renderer 持久化、日志或打包资源中。
- 类型检查、相关测试和构建通过；原有微信/开发登录、面试及购买流程没有本次改动造成的回归。
- 交付说明区分本地捕获邮件、真实 SMTP 收件、真实微信支付和公网部署的验证状态。

后端接口未就绪时，继续完成可独立的界面、IPC 和模拟测试，列出缺失接口，不擅自改后台。缺少真实 SMTP、支付或服务器条件时，不阻塞本地代码工作，但将对应外部验证列为未验证。遇到无法判断旧资料归属或必须破坏现有数据的选择时，保留原数据，给出具体问题和可选方案，再询问用户。

不得把“页面能打开”“构建成功”或“所有接口均使用 mock”单独作为本 Goal 完成的依据。

