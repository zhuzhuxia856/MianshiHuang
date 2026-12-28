# AI 面试陪练（合规版）· Windows 客户端技术架构与实施方案

> 目标：一套 Windows 优先的 Electron 桌面应用，能力是「模拟面试录制 + 双路实时转写 + 面试后复盘 + 简历驱动题库 + 可见式要点提词器」。
>
> **本文档的范围边界（重要）**
> 明确**不包含**以下模块，也不要后加：
> 1. 让窗口在屏幕共享/录屏中不可见（`setContentProtection` / `WDA_EXCLUDEFROMCAPTURE`）；
> 2. 隐藏任务栏/托盘图标、伪装应用名与应用图标、伪装进程名；
> 3. 常驻的原生低级键盘钩子（`WH_KEYBOARD_LL`）来做"窗口隐藏时也能触发的多键组合"；
> 4. 任何"在对方不知情的情况下实时给出答案"的流程。
>
> 原因不是技术，而是这四类功能唯一的作用是让第三方（面试官、监考系统）无法察觉。做陪练工具不需要它们，去掉之后技术工作量只减少很小一部分。
> 补充：真实招聘场景中，面试平台普遍有反作弊与行为分析（屏幕共享异常、异常音频流、进程特征），这类工具一旦被识别，代价是取消资格乃至黑名单。产品定位放在"练习 + 复盘"上，既合规又能长期做。

---

## 1. 产品定位与功能范围

### 1.1 一句话定位
面试前的练习场 + 面试后的复盘室。不介入真实面试的作答过程。

### 1.2 功能清单（MVP → V1）

| 模块 | 功能 | 优先级 |
|---|---|---|
| 模拟面试 | 双路录音（你 + 陪练/朋友在腾讯会议里的声音）、实时字幕、可选要点卡片 | P0 |
| 转写 | 流式 ASR，面试官/自己分声道标注说话人 | P0 |
| 复盘报告 | 语速、停顿、口头禅统计、问题清单、回答结构评分、改进建议 | P0 |
| 简历解析 | 上传 PDF 简历，解析成结构化档案（项目、技能、经历） | P0 |
| 题库 | 按岗位大类/子类 + 你的简历生成练习题，含追问链 | P1 |
| 提词器模式 | 独立可见窗口，显示你自己预先准备的要点卡片/关键词 | P1 |
| 记录管理 | 历史会话、本地导出 HTML/PDF | P1 |
| 账号/计费 | 微信扫码登录、按使用时长计费、套餐、兑换码 | P1 |
| 自动更新 | 强制/可选更新、差量下载 | P1 |

### 1.3 与"那款软件"的能力差异表

| 能力 | 面试帝 | 本方案 | 说明 |
|---|---|---|---|
| 双路音频采集 | ✅ | ✅ | 完全相同 |
| 流式 ASR + 说话人区分 | ✅ | ✅ | 完全相同 |
| 实时字幕 | ✅ | ✅ | 完全相同 |
| 简历解析 + 结合简历 | ✅ | ✅ | 用在自己复盘与出题 |
| 截图识题 | ✅ | ⚠️ 改为"手动导入题目图片" | 去掉全屏自动截图 |
| 跨设备副屏 | ✅ | ⚠️ 改为"复盘报告分享页" | 面试结束后的只读链接 |
| 窗口隐身/应用伪装 | ✅ | ❌ 不做 | 唯一目的是欺骗 |
| 全局键盘钩子 | ✅ | ❌ 不做 | Electron `globalShortcut` 足够 |
| 定时计费 | ✅ | ✅ | 完全相同 |

---

## 2. 总体架构

```
┌───────────────────────── Windows 桌面客户端（Electron）─────────────────────────┐
│                                                                                │
│  主进程 (Node, ESM)                        渲染进程 (Chromium, React)          │
│  ├─ 窗口/生命周期管理                       ├─ 页面路由 / 状态管理             │
│  ├─ IPC 网关（校验发送方+参数）              ├─ 音频管线                         │
│  ├─ 音频采集协调                            │   ├─ AudioWorklet 取 PCM          │
│  │   ├─ 麦克风 getUserMedia                 │   ├─ WebCodecs/Opus 编码          │
│  │   └─ 系统声音 loopback                   │   └─ 帧复用 + 背压控制            │
│  ├─ 全局快捷键（Electron 原生 API）          ├─ WS 客户端（信令+二进制）          │
│  ├─ 托盘 / 通知 / 电源锁                     ├─ 流式 Markdown 渲染（已消毒）      │
│  ├─ 本地存储 (SQLite + settings.json)       └─ ElectronAPI 调用（preload 白名单）│
│  └─ 自动更新 (electron-updater)                                                │
│                                                                                │
└───────────────┬────────────────────────────────────────────┬───────────────────┘
                │ HTTPS (REST)                               │ WSS (二进制音频 + JSON 信令)
                ▼                                            ▼
┌─────────────────────────── 服务端 ────────────────────────────────────────────┐
│  API 网关 (Go / Spring Boot)     实时网关 (Go, WebSocket Hub)                   │
│  ├─ 鉴权 JWT / 微信登录            ├─ 会话管理、心跳、背压                        │
│  ├─ 订单 / 套餐 / 兑换码           ├─ 音频分片转发（gRPC streaming）             │
│  ├─ 简历解析调度                   └─ LLM 编排 + SSE 式流式下发                  │
│  ├─ 时长账本（Redis + MySQL）                                                  │
│  └─ 更新清单 / 强制更新策略                                                     │
│                                                                                │
│  推理层：ASR 服务（Python/AI 平台）  +  LLM 服务（DeepSeek/通义/GLM 或自建）      │
│  存储层：MySQL（业务）+ Redis（会话/限流）+ 对象存储（简历/截图/报告）             │
└───────────────────────────────────────────────────────────────────────────────┘
```

### 数据流（一次模拟面试，端到端）

```
用户点"开始模拟面试"
  → 客户端 POST /v1/sessions                 （校验余额，创建会话，返回 sessionId + 配对码）
  → 客户端建立 WSS .../ws/session/desktop    （token + sessionId + audioCapabilities）
  → 服务端下发 session.ready + asr.config
  → 客户端打开声道：麦克风(自己) / loopback(对方)
  → AudioWorklet 切 20ms PCM 帧 → Opus 编码 → 二进制帧上行
  → ASR 服务流式返回 asr.result（partial/final）
  → 客户端渲染字幕 + 本地写 SQLite
  → 用户点"结束" → POST /v1/sessions/{id}/end → 服务端按秒结算
  → 客户端基于本地转写 + 服务端返回的模型输出生成复盘报告
```

---

## 3. 技术选型

| 层 | 选型 | 理由 / 注意点 |
|---|---|---|
| 桌面框架 | Electron 30+ | 系统声音 loopback、托盘、通知、自动更新生态最全；Chromium 版本新，WebCodecs/Opus 可用 |
| 构建 | electron-vite | 主进程/预加载/渲染三份构建配置开箱即用，HMR 体验好 |
| 语言 | TypeScript（全栈） | 主进程与渲染共享协议类型定义 |
| 渲染层 | React 18 + Vite + Zustand + Tailwind | 状态量不大，Zustand 比 Redux 轻 |
| Markdown | marked + DOMPurify + highlight.js | **LLM 输出必须消毒后再渲染** |
| 音频编码 | 优先 WebCodecs `AudioEncoder`（codec:'opus'），回退 libopus-wasm | WebCodecs 免 WASM、免 worker 管理；老机器/异常时回退 |
| 本地存储 | better-sqlite3（同步 API）+ settings.json | 需要 `electron-rebuild` 对齐 ABI，并 `asarUnpack` |
| 密钥存储 | Electron `safeStorage`（Windows 走 DPAPI） | 绝不把第三方 Key 明文落盘 |
| 打包 | electron-builder + NSIS | 自定义安装目录、组件选择、静默升级 |
| 自动更新 | electron-updater，generic provider | 需要 `latest.yml` + `.blockmap` 做差量 |
| 代码签名 | OV/EV 证书 + signtool | 不签名会全程被 SmartScreen 拦 |
| 服务端 | Go（网关/WS）+ Python（ASR/解析） | Go 处理长连接性价比最高 |
| 数据库 | MySQL 8 + Redis 7 | 账本必须强一致，会话态放 Redis |
| 对象存储 | 阿里云 OSS / 腾讯 COS | 简历、报告、可选音频留存 |
| 可观测 | Sentry（客户端）+ OpenTelemetry（服务端） | 主进程崩溃 + 渲染崩溃都要接 |
| CI/CD | GitHub Actions → 内网 Runner 签名 → OSS 分发 | Windows 签名必须在 Windows Runner |

---

## 4. 工程目录结构

```
interview-coach/
├─ electron/                      # 主进程
│  ├─ main.ts                     # 入口：单实例、协议注册、生命周期
│  ├─ windows/
│  │   ├─ mainWindow.ts           # 主窗口
│  │   ├─ teleprompterWindow.ts   # 提词器（可见的第二窗口）
│  │   └─ shared.ts               # 通用窗口选项
│  ├─ ipc/
│  │   ├─ register.ts             # 集中注册 + 统一守卫
│  │   ├─ guard.ts                # 发送方校验、schema 校验
│  │   └─ handlers/               # 按域拆分 handler
│  ├─ audio/
│  │   ├─ systemAudio.ts          # loopback 采集协调
│  │   └─ loopbackPermission.ts
│  ├─ storage/
│  │   ├─ db.ts                   # SQLite 连接、迁移
│  │   ├─ settings.ts             # 原子写 JSON
│  │   └─ secrets.ts              # safeStorage 封装
│  ├─ services/
│  │   ├─ updater.ts
│  │   ├─ tray.ts
│  │   ├─ shortcuts.ts
│  │   └─ logger.ts               # 轮转日志
│  └─ preload/
│      └─ index.ts                # contextBridge 白名单
├─ src/                           # 渲染层
│  ├─ audio/
│  │   ├─ capture.ts              # 设备枚举、流管理
│  │   ├─ pcm-worklet.ts          # AudioWorklet 处理器
│  │   ├─ opusEncoder.ts          # WebCodecs / WASM 双实现
│  │   └─ frameMuxer.ts           # 复用 + 背压
│  ├─ net/
│  │   ├─ http.ts                 # fetch 封装（超时、401、统一错误）
│  │   ├─ wsClient.ts             # 重连、序号、心跳
│  │   └─ protocol.ts             # 与服务端共享的消息类型
│  ├─ features/                   # 按业务域划分页面与 store
│  └─ components/                 # 通用 UI
├─ shared/                        # 主进程/渲染/服务端共享类型（可发布为私有包）
├─ build/
│  ├─ installer.nsh
│  └─ icon.ico
├─ resources/
└─ electron-builder.yml
```

---

## 5. 主进程设计

### 5.1 窗口

```ts
// electron/windows/mainWindow.ts
import { BrowserWindow, screen } from 'electron';

export function createMainWindow() {
  const bounds = restoreBounds();          // 见 5.4
  const win = new BrowserWindow({
    ...bounds,
    minWidth: 1080, minHeight: 720,
    show: false,
    backgroundColor: '#f3efe6',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#6f726a', height: 44 }, // 仅 Windows
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      devTools: !app.isPackaged,           // 生产关闭
      backgroundThrottling: false,         // 后台仍要跑音频/字幕
    },
  });
  win.once('ready-to-show', () => win.show());
  return win;
}
```

要点：
- `backgroundThrottling: false` 很关键，否则窗口最小化后 `setInterval` 与音频回调会被降频。
- Windows 上隐藏标题栏必须配 `titleBarOverlay`，否则用户没有最小化/关闭按钮。
- 用 `ready-to-show` 再 `show()`，避免白屏闪烁。

### 5.2 IPC 安全（核心）

三层防护，缺一不可。

```ts
// electron/ipc/guard.ts
import { z } from 'zod';
import type { IpcMainInvokeEvent } from 'electron';

const allowedOrigins = new Set(['file://', 'http://127.0.0.1:5173']);

export function guard<T extends z.ZodTypeAny>(schema: T, fn: (arg: z.infer<T>) => unknown) {
  return async (event: IpcMainInvokeEvent, raw: unknown) => {
    // 1) 发送方必须是本应用的窗口
    const frame = event.senderFrame;
    if (!frame || !isOwnedFrame(frame)) throw new Error('REJECT: untrusted sender');
    // 2) 来源协议白名单
    if (![...allowedOrigins].some(o => frame.url.startsWith(o))) throw new Error('REJECT: origin');
    // 3) 参数 schema 校验（必须做，别信渲染层）
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new Error('REJECT: invalid payload');
    return await fn(parsed.data);
  };
}
```

```ts
// electron/preload/index.ts
import { contextBridge, ipcRenderer } from 'electron';

const api = {
  platform: () => ipcRenderer.invoke('app:platform'),
  startCapture: (opts: { withSystemAudio: boolean; micDeviceId?: string }) =>
    ipcRenderer.invoke('capture:start', opts),
  stopCapture: () => ipcRenderer.invoke('capture:stop'),
  openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url),
  onUpdateStatus: (cb: (s: UpdateStatus) => void) => {
    const h = (_: unknown, s: UpdateStatus) => cb(s);
    ipcRenderer.on('update:status', h);
    return () => ipcRenderer.removeListener('update:status', h);
  },
} as const;

contextBridge.exposeInMainWorld('coach', api);
export type CoachApi = typeof api;
```

原则：**只暴露白名单函数，不暴露 `ipcRenderer` 本身，不暴露任意 channel 字符串**。

### 5.3 音频采集（Windows 关键点）

两路音频来源不同：

| 声道 | 来源 | API |
|---|---|---|
| 1 对方（陪练/会议对面） | 系统回放端点（WASAPI loopback） | `session.setDisplayMediaRequestHandler` + `audio: 'loopback'` |
| 2 自己 | 麦克风 | 渲染层 `getUserMedia` |

```ts
// electron/audio/systemAudio.ts
import { session, desktopCapturer } from 'electron';

export function installLoopbackHandler() {
  session.defaultSession.setDisplayMediaRequestHandler(async (_req, cb) => {
    const [screen] = await desktopCapturer.getSources({ types: ['screen'] });
    if (!screen) return cb({});
    // 关键：audio: 'loopback' 让 Chromium 用 WASAPI loopback 抓系统回放
    cb({ video: screen, audio: 'loopback' });
  }, { useSystemPicker: false });
}
```

```ts
// 渲染层取系统声音（不需要用户选屏，handler 已决定）
const sysStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
sysStream.getVideoTracks().forEach(t => t.stop());   // 只要音频，立刻停视频轨省资源
const sysAudio = sysStream.getAudioTracks()[0];
```

Windows 特有的坑：
1. **必须停掉视频轨**。loopback 依赖 `getDisplayMedia`，但持续采屏会吃 GPU、也可能被用户误解。
2. **回声**：如果对方用外放，麦克风会二次拾音，ASR 出重复文本。缓解手段：优先引导用户戴耳机；或在提示层做去重（见 7.5）。
3. **独占模式设备**：某些声卡（ASIO 独占）下 loopback 抓不到声音，需要检测并提示用户切换为"共享模式"。
4. **设备热插拔**：监听 `navigator.mediaDevices.ondevicechange`，当前设备消失时自动回落到系统默认并重开会话。
5. **采样率**：loopback 端点可能是 44.1k，也可能是 48k。统一在 AudioWorklet 里重采样到 **48kHz** 再编码，不要假设。

### 5.4 窗口位置记忆与多显示器

```ts
function restoreBounds() {
  const saved = settings.windowBounds;
  if (!saved) return {};
  const visible = screen.getAllDisplays().some(d => {
    const a = d.workArea;
    return saved.x < a.x + a.width && saved.x + saved.width > a.x &&
           saved.y < a.y + a.height && saved.y + saved.height > a.y;
  });
  return visible ? saved : {};    // 拔掉外接屏后不要让窗口跑到屏幕外
}
```

- 保存 `getNormalBounds()`（不是 `getBounds()`），否则最大化状态存下去会出错。
- Electron 的窗口坐标是 **DIP 逻辑像素**，混合 DPI 多屏时不要自己乘 `scaleFactor`。
- 需要知道缩放的场景（例如截图）用 `screen.getDisplayNearestPoint()` 取 `scaleFactor`。

### 5.5 单实例、协议注册、开机自启

```ts
if (!app.requestSingleInstanceLock()) app.quit();

app.on('second-instance', (_e, argv) => {
  const deepLink = argv.find(a => a.startsWith('coach://'));
  if (deepLink) handleDeepLink(deepLink);   // 微信登录回跳 / 分享链接
  mainWindow?.show();
  mainWindow?.focus();
});

// 开发态必须带 execPath + 脚本路径，否则注册的是 electron.exe
if (process.defaultApp) {
  app.setAsDefaultProtocolClient('coach', process.execPath, [resolve(process.argv[1])]);
} else {
  app.setAsDefaultProtocolClient('coach');
}

app.setLoginItemSettings({ openAtLogin: enabled, openAsHidden: true });
app.setAppUserModelId('com.yourco.interview-coach');  // Windows 通知必须
```

### 5.6 日志

```ts
// 轮转：1MB × 3 份，写在 userData/logs/main.log
function writeLog(level: 'INFO' | 'ERROR', msg: string) { /* appendFileSync + rotate */ }
process.on('uncaughtException', e => writeLog('ERROR', e.stack ?? String(e)));
process.on('unhandledRejection', r => writeLog('ERROR', String(r)));
```

- **脱敏**：任何进日志的值都过一遍 `sanitize()`（去掉换行、截断 200 字），尤其是从渲染层传来的字段。
- 崩溃后给用户一个"重新加载 / 退出"对话框。

---

## 6. 渲染层设计

### 6.1 音频管线

```
MediaStreamTrack
  → AudioContext({ sampleRate: 48000 })
  → AudioWorkletNode('pcm-slicer')     // 输出固定 20ms / 960 样本 / Float32
  → OpusEncoder (WebCodecs 或 WASM)     // 输出 Opus packet
  → FrameMuxer                          // [channelId(1B)][packet]
  → WebSocket.send(binary)
```

```ts
// src/audio/pcm-worklet.ts —— 必须是独立文件，通过 addModule 加载
class PcmSlicer extends AudioWorkletProcessor {
  static get parameterDescriptors() { return []; }
  private buf: Float32Array = new Float32Array(960);
  private off = 0;
  process(inputs: Float32Array[][]) {
    const ch = inputs[0]?.[0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.off++] = ch[i];
      if (this.off === 960) {
        // transfer 避免拷贝
        this.port.postMessage(this.buf.slice(0), [this.buf.buffer]);
        this.buf = new Float32Array(960);
        this.off = 0;
      }
    }
    return true;
  }
}
registerProcessor('pcm-slicer', PcmSlicer);
```

编码器双实现：

```ts
// 首选：WebCodecs（Chromium 94+，Electron 30 一定有）
const enc = new AudioEncoder({
  output: (chunk) => {
    const buf = new Uint8Array(chunk.byteLength);
    chunk.copyTo(buf);
    muxer.push(channelId, buf);
  },
  error: (e) => fallbackToWasm(e),
});
enc.configure({
  codec: 'opus',
  sampleRate: 48000,
  numberOfChannels: 1,
  bitrate: 32000,
  opus: { frameDuration: 20000 },   // 微秒，20ms
});
```

回退实现（`libopus-wasm`）：在 Worker 里手动 `encode()`，注意**每次编码后必须把 PCM 缓冲清零**，否则连续帧会出现爆音。

### 6.2 帧复用与背压

服务器靠**第一个字节**区分声道，所以二进制帧格式定为：

```
byte 0      : channelId (1 = 对方, 2 = 自己)
byte 1..N   : Opus packet（不可再分）
```

```ts
class FrameMuxer {
  private queue: { channel: number; data: Uint8Array }[] = [];
  private readonly MAX_BUFFERED = 512 * 1024;

  push(channel: number, packet: Uint8Array) {
    const frame = new Uint8Array(packet.length + 1);
    frame[0] = channel;
    frame.set(packet, 1);
    const ws = this.ws;
    if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < this.MAX_BUFFERED) {
      ws.send(frame);
    } else {
      // 网络抖动：缓存，但要有上限，超了丢最早的非头帧（音频可以丢，不能无限涨）
      this.queue.push({ channel, data: frame });
      if (this.queue.length > 100) this.queue.shift();
    }
  }
  flush() { /* 由 onmessage 的 asr.ready / 定时器驱动 */ }
}
```

**为什么必须有背压**：`ws.bufferedAmount` 无限增长会 OOM。音频是非关键数据，宁可丢帧也不要卡死主线程。

### 6.3 会话状态机

```
idle → connecting → ready → running ⇄ paused → ending → ended
                        ↘ error → (retry ≤ 3) → connecting
```

用 Zustand 存一份，所有 UI 从状态机派生，禁止用零散 `useState` 拼状态。

### 6.4 流式 Markdown 渲染

```ts
const html = DOMPurify.sanitize(marked.parse(partialText), {
  ALLOWED_TAGS: ['p','ul','ol','li','strong','em','code','pre','h3','h4','table','thead','tbody','tr','th','td','br'],
  ALLOWED_ATTR: [],
});
```

- LLM 输出是**不可信输入**，必须消毒；不要开 `ALLOWED_ATTR` 里的 `href`/`style`。
- 流式渲染时每个 delta 都重新 sanitize 会有性能问题：按 16ms 节流一次，或用增量渲染。

---

## 7. 传输层协议

### 7.1 连接

```
wss://ws.yourdomain.com/ws/session/desktop
  ?token=<accessToken>
  &sessionId=<uuid>
  &audioCapabilities=opus/48000/20ms/mono
```

鉴权：`token` 放 query（浏览器 WS 不能自定义 Header）。服务端必须：
- 校验 JWT 签名与过期；
- 校验 `sessionId` 属于该用户；
- 校验音视频能力协商结果，不认识的格式直接返回 `asr.config` 拒绝。

### 7.2 信令消息表

客户端 → 服务端：

| type | 载荷 | 时机 |
|---|---|---|
| `session.hello` | `protocolVersion`, `clientVersion`, `audioCapabilities` | 连接后立即 |
| `asr.encoder.ready` | `role`, `streamGeneration` | 编码器重置完成后 |
| `answer.request` | `questionText`, `language`, `detail` | 用户主动请求提示 |
| `session.end` | `reason` | 用户结束 |

服务端 → 客户端：

| type | 载荷 | 说明 |
|---|---|---|
| `session.ready` | `asrProtocolVersion` | 可开始推音频 |
| `asr.config` | `channels:[{role,channel,format,sampleRate,frameDurationMillis,bitrate}]` | 服务端决定编码参数 |
| `asr.ready` | `role` | 该声道可以推流 |
| `asr.result` | `role`, `content`, `final` | 转写结果，`final=false` 为中间态 |
| `asr.encoder.reset` | `role`, `streamGeneration` | 服务端要求重置编码器（长连接状态漂移） |
| `assistant.start/delta/done/error` | `content` | 模型输出流 |
| `session.balance_updated` | `remainingSeconds` | 余额同步 |
| `session.forced_end` | `reason` | 余额耗尽/管理员结束 |
| `session.notice` | `content` | 系统提示（如"对方停止说话"） |

### 7.3 编码器重置（容易踩的坑）

长时间流式 Opus 会有状态漂移和丢包累积。服务端每隔 N 分钟（或检测到异常）下发 `asr.encoder.reset`：

```
服务端 asr.encoder.reset(role=interviewer, streamGeneration=3)
  → 客户端 suspendEncoder(channel)           // 丢弃该声道待发帧
  → await encoder.reset() / new AudioEncoder()
  → 丢弃 channel 队列中的残留帧
  → 回 asr.encoder.ready(role, streamGeneration=3)
  → 服务端恢复
```

必须用 `streamGeneration` 单调递增做幂等，晚到的旧 generation 一律忽略。

### 7.4 REST 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/auth/wechat/exchange-ticket/desktop` | 用 ticket 换 accessToken |
| GET | `/v1/auth/user` | 当前用户 |
| POST | `/v1/auth/logout` | 登出 |
| GET | `/v1/balance` | 可用时长（秒） |
| GET | `/v1/packages` | 套餐列表 |
| POST | `/v1/sessions` | 创建会话（校验余额） |
| POST | `/v1/sessions/{id}/end` | 结束并结算 |
| GET | `/v1/sessions` | 历史会话列表 |
| GET | `/v1/sessions/{id}/report` | 复盘报告 |
| POST | `/v1/resume` | 上传简历（multipart，PDF ≤ 4MB） |
| GET | `/v1/resume` | 取回解析结果 |
| POST | `/v1/questions/generate` | 按岗位+简历出题 |
| GET | `/v1/orders` / `POST /v1/orders` | 订单与下单 |
| POST | `/v1/redeem-codes/redeem` | 兑换码 |
| GET | `/v1/ledger` | 时长流水 |
| GET | `/v1/releases/latest/{platform}/{arch}` | 更新清单 |

统一约定：业务错误返回 HTTP 200 + `{code, message}`（或统一 4xx + `{message}`，但**只选一种**）；401 时客户端清 token 并跳登录。

```ts
async function request<T>(path: string, init: RequestInit = {}, timeoutMs = 15000): Promise<T> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(BASE + path, {
      ...init, signal: ac.signal,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init.headers },
    });
    if (res.status === 401) { clearToken(); throw new Error('登录已过期'); }
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message ?? `请求失败：${res.status}`);
    if (res.status === 204) return undefined as T;
    const body = await res.json();
    if (body?.code !== undefined && body.code !== 200) throw new Error(body.message || '请求失败');
    return body?.result ?? body;
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw new Error('请求超时，请检查网络');
    if (e instanceof TypeError) throw new Error('无法连接服务器，请检查网络');
    throw e;
  } finally { clearTimeout(timer); }
}
```

### 7.5 转写去重（外放场景）

麦克风会收到对方的回声，导致同一句话出现两次（一次来自声道 1，一次来自声道 2）。处理策略：

1. 声道 2（自己）的识别结果先做**静音/能量门限**，低于阈值直接丢；
2. 与声道 1 最近 3 秒的文本做归一化相似度比较，> 0.85 判为回声丢弃；
3. 提示用户"建议佩戴耳机"（在 UI 上做成气泡，不要弹窗）。

### 7.6 断线重连

```
close/error → 指数退避 (1s, 2s, 4s, 8s, 上限 15s) → 重连
重连成功后：携带上次 lastSeq，服务端决定是续用还是新建 ASR 会话
余额耗尽 / 被踢 → 不重连
```

---

## 8. 服务端架构

### 8.1 实时网关（Go）

```
Conn(用户) ──► SessionHub ──► gRPC stream ──► ASR 服务
                   │
                   └──► LLM 编排器（HTTP/SSE 转发）
```

- **一连接一 goroutine 读 + 一 goroutine 写**，写侧用带缓冲 channel，满了就丢音频（绝不在写侧阻塞读侧）。
- 心跳：服务端每 20s 发 `ping`，客户端回 `pong`；连续两次超时断开。
- 每个用户限制并发会话数（如 1 个），Redis SETNX 占坑。
- 音视频分片用 gRPC client-streaming，不要用 HTTP 每帧一次调用。

### 8.2 ASR 服务

两条路线：

| 路线 | 优点 | 缺点 |
|---|---|---|
| 云厂商实时 ASR（腾讯/阿里/讯飞） | 上线快、中文效果好、按量付费 | 成本随用量线性增长，双路 = 双份费用 |
| 自建（FunASR / Paraformer streaming / Whisper-Streaming） | 边际成本低，可定制热词 | 需要 GPU 与工程投入，首字延迟要调 |

无论哪条，接口都抽象成：

```proto
service Asr {
  rpc StreamSpeech(stream AudioChunk) returns (stream AsrEvent);
}
message AudioChunk { string session_id = 1; int32 channel = 2; bytes payload = 3; }
message AsrEvent   { string session_id = 1; int32 channel = 2; string text = 3; bool final = 4; }
```

**热词/偏置**：把岗位名、技术栈、简历里的项目名作为热词下发，能显著降低专业名词错识。

### 8.3 LLM 编排

```
System  : 你是面试复盘教练。基于转写内容给结构化反馈，不编造。
Context : 岗位、简历摘要（结构化）、本场转写（滑动窗口最近 N 轮）
User    : 用户显式请求（生成复盘 / 出题 / 解释某个问题）
```

- 上下文体量控制：转写只送最近 12 轮 + 一份抽取式摘要，避免 token 爆炸。
- 多模型抽象：统一 `provider + baseUrl + model + supportsImages`，做一层 adapter（OpenAI 兼容协议能覆盖大多数）。
- 思考强度映射：不同厂商参数名不同（`reasoning_effort` / `thinking.type` / `enable_thinking`），在 adapter 里集中配置，不要散落在业务代码。
- **流式**：上游 SSE → 网关转 `assistant.delta`。要处理"上游断流但已发一半"的补偿，落到 `assistant.error` 并保留已生成内容。

### 8.4 时长账本（按秒）

```
会话开始：MySQL 写 session(started_at, balance_at_start)
运行中  ：Redis 存 remaining = balance_at_start - (now - started_at)
          每 10s 通过 WS 下发 session.balance_updated
会话结束：MySQL 事务写 ledger(-consumed_seconds) + UPDATE user.balance
```

必须处理的边界：
- **服务端时钟为准**，客户端计时只用于展示；
- 崩溃/断网：以最后一次心跳时间为结束时间，允许 30s 宽限并记录 `ended_reason=disconnect`；
- 幂等：`sessionId` 作为唯一键，重复 `end` 不重复扣费；
- 余额耗尽时服务端主动 `session.forced_end`，客户端停止采集。

---

## 9. 数据模型

### 9.1 本地 SQLite

```sql
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, title TEXT, position TEXT,
  session_type TEXT NOT NULL,          -- MOCK / PRACTICE
  started_at INTEGER NOT NULL, ended_at INTEGER,
  remaining_seconds INTEGER, config_json TEXT
);

CREATE TABLE utterances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL, role TEXT NOT NULL,   -- interviewer / self
  content TEXT NOT NULL, is_final INTEGER NOT NULL,
  start_ms INTEGER, end_ms INTEGER,
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE INDEX idx_utt_session ON utterances(session_id, start_ms);

CREATE TABLE answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL, kind TEXT NOT NULL,   -- review / hints / question
  question TEXT, content TEXT, model TEXT, created_at INTEGER
);

CREATE TABLE reports (
  session_id TEXT PRIMARY KEY, metrics_json TEXT NOT NULL, summary TEXT,
  created_at INTEGER
);

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE schema_version (version INTEGER NOT NULL);
```

启动时跑迁移：`PRAGMA user_version` 递增，迁移脚本幂等。

### 9.2 服务端 MySQL（核心表）

```sql
users(id, openid, nickname, avatar, created_at)
user_balances(user_id PK, available_seconds, updated_at)
ledger(id, user_id, delta_seconds, type, ref_id, created_at)   -- type: RECHARGE/CONSUME/GIFT/REDEEM
sessions(id PK, user_id, session_type, title, config_json, started_at, ended_at, consumed_seconds, end_reason)
resumes(id, user_id, file_key, extracted_text, structured_json, status, created_at)
orders(id, user_id, package_id, amount_cents, status, wx_trade_no, created_at, paid_at)
packages(id, name, minutes, price_cents, original_price_cents, sort, active)
redeem_codes(code PK, minutes, batch, used_by, used_at, expires_at)
llm_profiles(id, user_id, name, provider, base_url, model, encrypted_api_key, supports_images, updated_at)
releases(id, platform, arch, version, download_url, sha512, mandatory, release_notes, created_at)
```

---

## 10. Windows 适配清单

### 10.1 打包（electron-builder.yml）

```yaml
appId: com.yourco.interview-coach
productName: 面试陪练
directories:
  output: release
  buildResources: build
files:
  - dist/**
  - dist-electron/**
  - "!**/*.map"
asar: true
asarUnpack:
  - "**/node_modules/better-sqlite3/**"     # 原生模块必须解包
npmRebuild: true
win:
  target:
    - target: nsis
      arch: [x64]                            # 先只做 x64，arm64 后置
  icon: build/icon.ico
  certificateFile: ${env.WIN_CERT_FILE}       # 或用 signTool
  certificatePassword: ${env.WIN_CERT_PASSWORD}
  rfc3161TimeStampServer: http://timestamp.digicert.com
nsis:
  oneClick: false                             # 允许用户选目录
  perMachine: false                           # 装到用户目录，不需要 UAC
  allowToChangeInstallationDirectory: true
  allowElevation: true
  createDesktopShortcut: true
  createStartMenuShortcut: true               # Windows 通知需要它
  shortcutName: 面试陪练
  deleteAppDataOnUninstall: false
  include: build/installer.nsh
publish:
  provider: generic
  url: https://download.yourdomain.com/windows/x64/
```

关键点：
- `perMachine: false` → 装到 `%LOCALAPPDATA%\Programs`，**全程不需要管理员权限**，用户流失率低。
  （面试帝那套是装到自定义盘符 + 没有卸载登记项，等于用户连"从控制面板卸载"都做不到，别学。）
- `createStartMenuShortcut: true` 是 Windows Toast 通知能正常显示的前提。
- 原生模块（better-sqlite3）必须既 `asarUnpack` 又 `npmRebuild`，否则运行时报 `invalid ELF/PE`。
- 未签名 exe 会触发 SmartScreen 全屏警告，**签名是必做项**，不是可选项。

### 10.2 自动更新

```ts
autoUpdater.autoDownload = false;          // 让用户确认后再下
autoUpdater.autoInstallOnAppQuit = true;
autoUpdater.on('update-downloaded', () => notifyUserReadyToRestart());
```

- 服务端必须生成 `latest.yml`（含 `sha512`、`size`）与 `*.blockmap`，否则拿不到差量更新，每次全量 ~180MB。
- 强制更新：清单里带 `mandatory: true`，客户端弹不可取消的对话框，确认后退出应用。
- 更新包必须签名；`electron-updater` 在 Windows 上会校验发布者名与本地 exe 一致。
- 更新失败要能降级到"打开浏览器下载"，不要卡死。

### 10.3 其他

| 项 | 做法 |
|---|---|
| 麦克风权限 | Windows 设置 → 隐私 → 麦克风；被拒时给一键跳转 `ms-settings:privacy-microphone` |
| 防火墙 | 纯出站连接，无需入站规则；不要申请管理员加规则 |
| 代理 | 尊重系统代理（Chromium 默认），企业环境要能走 PAC |
| DPI | 全程用逻辑像素；截图/字距等需要物理像素时单独取 `scaleFactor` |
| 通知 | `new Notification()` + `setAppUserModelId`；Windows 专注助手可能拦截，成功与否不阻塞主流程 |
| 任务栏 | 用 `app.setAppUserModelId` 保证图标不串组 |
| 长路径 | 构建产物路径深时开 `longPathAware`（electron-builder 已处理） |
| 中文编码 | 所有文件 UTF-8，不使用 GBK；文件名做非法字符清洗 |

---

## 11. 账号与支付

### 11.1 微信扫码登录（桌面端标准做法）

```
1. 客户端 GET /v1/auth/wechat/auth-url  → 拿到 https://open.weixin.qq.com/connect/qrconnect?...
2. 主进程开一个独立 BrowserWindow 加载该 URL（设置标准 Chrome UA，
   微信 OAuth 对 Electron 默认 UA 有兼容性拦截）
3. 监听 will-navigate / will-redirect / did-navigate-in-page
   + did-fail-load（回跳可能失败但 URL 里已带 ticket）
   从 URL 的 hash 或 query 里提取 ticket
4. 关掉授权窗口，POST /v1/auth/wechat/exchange-ticket/desktop 换 accessToken
5. 同时注册 coach:// 协议，兜底处理系统浏览器回跳
```

安全点：
- 授权窗口 `contextIsolation:true` + `sandbox:true` + `nodeIntegration:false`；
- `setWindowOpenHandler` 只允许 `https://`（原地加载）与 `weixin://`（`openExternal`）；
- ticket 用完即弃，不落盘。

### 11.2 支付

- 客户端 `POST /v1/orders` → 服务端调微信 Native 支付（`yungouos`、`wechatpay-apiv3` 均可）→ 返回二维码内容/链接；
- 客户端开独立窗口渲染二维码 + 轮询 `GET /v1/orders/{id}`；
- **回调以服务端为准**：客户端轮询只是 UI 体验，绝不能凭客户端结果发放时长；
- 到账后写 `ledger` 并发系统通知。

### 11.3 密钥存储

```ts
import { safeStorage } from 'electron';
// Windows 下底层是 DPAPI，绑定当前用户账户
const blob = safeStorage.encryptString(apiKey);   // Buffer，存 SQLite BLOB 或文件
```

如果走"用户自带 Key、服务端代调"的模式，倾向让服务端加密保存、客户端不留明文；本地只缓存密文。**不要**自己在客户端拼 AES 然后把密钥硬编码进包里。

---

## 12. 复盘报告设计（产品差异化的关键）

这一块是和"那款软件"最大的不同，也是最值得做深的地方。

指标体系：

| 指标 | 计算方式 | 展示 |
|---|---|---|
| 语速 | 字数 / 有效说话秒数 | 字/分，标出过快/过慢区间 |
| 停顿 | final 转写之间的空隙 | 长停顿（>2s）标在时间轴上 |
| 口头禅 | 词表匹配（"然后""这个""其实""嗯"） | 次数 + 密度 |
| 回答结构 | 规则 + LLM 判定是否 STAR/总分总 | 命中率 |
| 覆盖度 | 问题关键词 vs 你的回答关键词 | 遗漏关键词列表 |
| 追问链 | 按语义切分问题边界 | 每个问题的完整对话回放 |
| 可改进句 | LLM 抽取的 3 条具体建议 | 可复制 |

报告导出：HTML（保留排版，浏览器可直接打印成 PDF）或走 `webContents.printToPDF` 生成 PDF。注意 `printToPDF` 用隐藏窗口 + `javascript:false` 加载本地 HTML，避免导出内容执行脚本。

---

## 13. 测试策略

| 层 | 工具 | 覆盖 |
|---|---|---|
| 单元 | Vitest | 协议编解码、帧复用、账本结算、路径/文件名清洗 |
| 组件 | Testing Library | 状态机、字幕列表、报告渲染 |
| E2E | Playwright（Electron 支持） | 登录 → 建会话 → 推流 → 结束 → 导出 |
| 音频 | 本地 wav 回放注入 AudioWorklet | 验证 20ms 切帧、Opus 往返、重采样正确性 |
| 协议 | 模糊测试（随机截断/乱序/超长） | 非法消息不崩客户端 |
| 弱网 | Chrome DevTools 限速 + 丢包代理 | 重连、背压、丢帧策略 |
| 多设备 | 真机矩阵 | 有无耳机、外放、独占声卡、多屏混合 DPI |

音频测试的实用技巧：写一个"假音频源"，把 1kHz 正弦波或录音文件通过 `OfflineAudioContext` 灌进同一管线，断言输出的 Opus 帧数与时长匹配（1 秒 → 50 帧）。

---

## 14. 构建与发布

```
dev      : electron-vite dev（主进程改动自动重启，渲染层 HMR）
build    : electron-vite build → electron-builder --win nsis
版本     : 语义化版本，package.json 是唯一事实源
产物     : 面试陪练-Setup-1.2.2.exe + latest.yml + *.blockmap
签名     : CI 内 Windows Runner 调 signtool（证书放 CI Secret，不要进仓库）
分发     : 上传 OSS/CDN → https://download.yourdomain.com/windows/x64/
灰度     : 清单支持按版本区间下发（先 10% 用户），强制更新单独放行
```

CI 流水线（GitHub Actions 骨架）：

```yaml
jobs:
  build-win:
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 20, cache: npm }
      - run: npm ci
      - run: npm run typecheck
      - run: npm run test
      - run: npm run build:win          # 内含 electron-builder
        env:
          WIN_CERT_FILE: ${{ secrets.WIN_CERT_FILE }}
          WIN_CERT_PASSWORD: ${{ secrets.WIN_CERT_PASSWORD }}
      - uses: actions/upload-artifact@v4
        with: { name: win-release, path: release/** }
```

---

## 15. 成本与工期

### 15.1 成本（按 1 万活跃用户、人均每月 100 分钟估算）

| 项 | 量 | 单价 | 月成本 |
|---|---|---|---|
| ASR（云厂商实时） | 2 路 × 100 分钟 × 1 万 = 200 万分钟 | ~¥0.3/分钟档 | 高，需自建或打包年付 |
| LLM | 人均 30 次 × 3k token | 混合模型 | ¥3k–8k |
| 服务器 | 4C8G × 2 + 带宽 | — | ¥1.5k |
| 存储/CDN | 200GB | — | ¥300 |
| 签名证书 | OV 年度 | — | ¥1.5k/年 |

结论：**ASR 是最大成本项**，超过 5000 活跃就得考虑自建（Paraformer streaming 单卡可支撑数百路并发）。

### 15.2 工期（1 名全栈 + 0.5 名后端）

| 阶段 | 内容 | 周 |
|---|---|---|
| W1–2 | 骨架：electron-vite + 窗口 + IPC 守卫 + 日志 + 打包跑通 | 2 |
| W3–4 | 音频管线：loopback + worklet + Opus + 本地回放验证 | 2 |
| W5–6 | WS 协议 + 服务端网关 + ASR 接入（先接云厂商打通） | 2 |
| W7 | 简历解析 + 题库生成 | 1 |
| W8–9 | 复盘报告（指标 + 渲染 + 导出） | 2 |
| W10 | 账号 / 支付 / 兑换码 / 账本 | 1 |
| W11 | 自动更新 + 签名 + 埋点 | 1 |
| W12 | 真机矩阵回归 + 灰度 | 1 |

合计约 **12 周**（MVP 可压到 6 周：砍掉题库、报告只做基础指标、支付先手工发码）。

---

## 16. 上线前合规自查（逐条打勾）

- [ ] 产品定位与文案中明确"用于面试练习与复盘，不用于真实面试作答"
- [ ] 进行录音前有明确的一次性授权提示，会议对方知情（或仅采集本人声音）
- [ ] 隐私政策写明：采集什么、存多久、存哪里、如何删除（对齐《个人信息保护法》）
- [ ] 提供账号注销与数据彻底删除入口
- [ ] 音频默认不留存；如需留存，默认关闭且单独授权
- [ ] 不采集与本产品功能无关的设备信息（不搞设备指纹）
- [ ] 不内置任何隐藏窗口、伪装身份、绕过监考的能力
- [ ] 域名 ICP 备案、网站与客户端一致的经营主体信息
- [ ] 支付走合规渠道，有订单/退款流程
- [ ] 用户协议中限制"禁止用于考试、代考、身份欺诈"
- [ ] 第三方 SDK 清单与许可证合规（Electron/Chromium 的 LICENSES 要随包分发）

---

## 17. 最容易踩的 10 个坑（浓缩版）

1. `backgroundThrottling` 没关 → 最小化后音频断断续续。
2. loopback 拿到的采样率不固定 → 必须重采样到统一 48kHz。
3. 不停视频轨 → GPU 占用高、风扇起飞。
4. `ws.bufferedAmount` 不管 → 弱网 OOM。
5. Opus 编码器复用不清状态 → 出现周期性爆音/杂音（这是面试帝那段 `asr.encoder.reset` 的真正原因）。
6. 用客户端计时扣费 → 改系统时间就白嫖，必须服务端结算。
7. better-sqlite3 没 `asarUnpack` → 装完启动即崩。
8. 不签名 → SmartScreen 红屏，转化率断崖。
9. 不生成 `.blockmap` → 每次全量 180MB 更新。
10. LLM 输出直接 `dangerouslySetInnerHTML` → XSS，可被恶意模型输出利用。

---

## 附：与面试帝的组件级对照（仅作技术参考）

| 面试帝组件 | 本方案对应 | 是否保留 |
|---|---|---|
| `dist-electron/main.js`（55KB） | `electron/main.ts` + 模块化拆分 | 重构 |
| `dist-electron/keyMonitor.js` + `interview-emperor-key-monitor.exe`（Go 全局钩子） | 删除；用 Electron `globalShortcut` 单键组合（如 `Ctrl+Alt+H`） | ❌ |
| `settings.json`（含 `appName` / `appLogo` 伪装） | `settings.json`（仅偏好设置，无身份伪装字段） | ⚠️ 改 |
| `contentProtection`（屏幕共享隐身） | 删除 | ❌ |
| `hideAppIcon` / `setSkipTaskbar` | 删除（保留正常托盘最小化即可） | ❌ |
| WebSocket 双声道协议 | 对齐思路，重新定义干净协议 | ✅ |
| libopus-wasm | 优先 WebCodecs，WASM 作回退 | ✅ |
| 简历上传解析 | 保留，用于出题与复盘 | ✅ |
| 截图识题 | 改为"手动导入题目图片" | ⚠️ 改 |
| 副屏配对码 | 改为"复盘报告只读分享链接" | ⚠️ 改 |
| 按秒账本 | 保留 | ✅ |
| `electron-updater` 差量更新 | 保留 | ✅ |
