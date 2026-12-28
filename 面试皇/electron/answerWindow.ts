import { randomBytes } from 'node:crypto';
import { BrowserWindow, screen } from 'electron';
import type { PracticeAnswerEvent, PracticeAnswerMode } from '../shared/contracts';
import { selectAnswerWindowPlacement, type AnswerWindowDisplayMode } from './answerWindowLayout';
import {
  emptyAnswerWindowState,
  reduceAnswerWindowEvent,
  setAnswerWindowQuestion,
  type AnswerWindowState,
} from './answerWindowState';

export interface AnswerWindowProtectionStatus {
  enabled: boolean;
  error: string | null;
}

export interface AnswerWindowController {
  open(input: { sessionId: string; question: string }): Promise<void>;
  setQuestion(sessionId: string, question: string): void;
  handleAnswerEvent(event: PracticeAnswerEvent, mode?: PracticeAnswerMode): void;
  updateSettings(): AnswerWindowProtectionStatus;
  close(): void;
  getWindow(): BrowserWindow | null;
  getProtectionStatus(): AnswerWindowProtectionStatus;
  dispose(): void;
}

export interface AnswerWindowOptions {
  getDisplayMode: () => AnswerWindowDisplayMode;
  getContentProtection: () => boolean;
  onProtectionChanged?: (status: AnswerWindowProtectionStatus) => void;
}

interface ViewSnapshot {
  question: string;
  answer: string;
  phase: AnswerWindowState['phase'];
  error: string | null;
  protectedFromCapture: boolean;
}

function answerWindowHtml(): string {
  const nonce = randomBytes(16).toString('base64');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; frame-src 'none'; connect-src 'none'; img-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>练习回答</title>
  <style nonce="${nonce}">
    * { box-sizing: border-box; }
    html, body { width: 100%; height: 100%; margin: 0; }
    body { display: grid; grid-template-rows: auto minmax(0, 1fr) auto; background: #f8f6f7; color: #2e252a; font: 15px/1.65 "Microsoft YaHei UI", "Microsoft YaHei", sans-serif; }
    header { min-width: 0; padding: 17px 22px 16px; background: #ffffff; border-top: 3px solid #be0f2d; border-bottom: 1px solid #e8dfe3; }
    .topline { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .title { color: #be0f2d; font-size: 13px; font-weight: 700; }
    .status { flex: 0 0 auto; padding: 2px 9px; border: 1px solid #e8dfe3; border-radius: 4px; color: #746b70; font-size: 12px; line-height: 1.6; }
    .status[data-phase="streaming"] { border-color: #e9b6bf; background: #fff0f3; color: #be0f2d; }
    .status[data-phase="done"] { border-color: #bbdfc9; background: #eaf6ef; color: #236a50; }
    .status[data-phase="error"] { border-color: #efc8c6; background: #fff0ed; color: #9f2d2a; }
    .question-label { margin-top: 14px; color: #746b70; font-size: 12px; }
    .question { max-height: min(150px, 20vh); margin-top: 4px; overflow: auto; overflow-wrap: anywhere; font-size: 18px; font-weight: 600; line-height: 1.5; white-space: pre-wrap; }
    .question.empty { color: #746b70; font-weight: 400; }
    .body { min-height: 0; overflow: auto; padding: 19px 22px 28px; }
    .answer { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 16px; line-height: 1.85; }
    .answer.empty { color: #746b70; }
    .error { margin-top: 16px; padding: 10px 12px; border-left: 3px solid #eb4035; background: #fff0ed; color: #9f2d2a; white-space: pre-wrap; overflow-wrap: anywhere; }
    .error[hidden] { display: none; }
    footer { padding: 8px 18px 7px; border-top: 1px solid #e8dfe3; background: #fff8f9; color: #51484d; font-size: 11px; line-height: 1.5; }
    .shortcuts { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 4px 8px; }
    .shortcut { display: flex; min-width: 0; align-items: center; gap: 5px; white-space: nowrap; }
    .shortcut kbd { flex: 0 0 auto; padding: 1px 4px; border: 1px solid #e9b6bf; border-radius: 3px; background: #ffffff; color: #be0f2d; font: 600 10px/1.5 "Microsoft YaHei UI", "Microsoft YaHei", sans-serif; }
    .protection { margin-top: 5px; padding-top: 4px; border-top: 1px solid #e8dfe3; }
    @media (max-width: 620px) { .shortcuts { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  </style>
</head>
<body>
  <header>
    <div class="topline"><span class="title">练习回答</span><span class="status" id="status" data-phase="idle">等待回答</span></div>
    <div class="question-label">当前问题</div>
    <div class="question empty" id="question">等待问题</div>
  </header>
  <main class="body" id="scroller">
    <div class="answer empty" id="answer">答案将在这里显示</div>
    <div class="error" id="error" hidden></div>
  </main>
  <footer>
    <div class="shortcuts" role="group" aria-label="作答快捷键">
      <span class="shortcut"><kbd>A+S</kbd><span>普通作答</span></span>
      <span class="shortcut"><kbd>A+S+D</kbd><span>结合简历作答</span></span>
      <span class="shortcut"><kbd>Q+W+E</kbd><span>截图作答</span></span>
      <span class="shortcut"><kbd>Q+W</kbd><span>深度截图</span></span>
    </div>
    <div class="protection" id="protection">采集保护已关闭</div>
  </footer>
  <script nonce="${nonce}">
    (() => {
      const question = document.getElementById('question');
      const answer = document.getElementById('answer');
      const status = document.getElementById('status');
      const error = document.getElementById('error');
      const scroller = document.getElementById('scroller');
      const protection = document.getElementById('protection');
      const labels = { idle: '等待回答', streaming: '生成中', done: '已完成', cancelled: '已停止', error: '生成失败' };
      window.__answerWindowRender = (state) => {
        const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
        question.textContent = state.question || '等待问题';
        question.classList.toggle('empty', !state.question);
        answer.textContent = state.answer || (state.phase === 'streaming' ? '正在生成回答…' : '答案将在这里显示');
        answer.classList.toggle('empty', !state.answer);
        status.textContent = labels[state.phase] || labels.idle;
        status.dataset.phase = state.phase;
        error.textContent = state.error || '';
        error.hidden = !state.error;
        protection.textContent = state.protectedFromCapture ? 'Windows 屏幕采集保护已开启' : '采集保护已关闭';
        if (nearBottom) scroller.scrollTop = scroller.scrollHeight;
        return true;
      };
    })();
  </script>
</body>
</html>`;
}

function snapshotExpression(snapshot: ViewSnapshot): string {
  const json = JSON.stringify(snapshot).replace(/[<>&\u2028\u2029]/g, (char) => {
    const code = char.codePointAt(0)!;
    return `\\u${code.toString(16).padStart(4, '0')}`;
  });
  return `window.__answerWindowRender(${json})`;
}

class AnswerWindowControllerImpl implements AnswerWindowController {
  private window: BrowserWindow | null = null;
  private state = emptyAnswerWindowState();
  private protection: AnswerWindowProtectionStatus = { enabled: false, error: null };
  private ready = false;
  private revision = 0;
  private renderedRevision = -1;
  private renderTask: Promise<void> | null = null;
  private opening: Promise<void> | null = null;
  private hiddenForProtection = false;
  private recoveryAttempted = false;
  private disposed = false;

  constructor(private readonly options: AnswerWindowOptions) {}

  private readonly reposition = (): void => {
    const window = this.getWindow();
    if (!window) return;
    const placement = selectAnswerWindowPlacement(screen.getAllDisplays(), screen.getPrimaryDisplay().id, this.options.getDisplayMode());
    window.setBounds(placement.bounds);
  };

  private listenForDisplayChanges(): void {
    screen.on('display-added', this.reposition);
    screen.on('display-removed', this.reposition);
    screen.on('display-metrics-changed', this.reposition);
  }

  private stopListeningForDisplayChanges(): void {
    screen.removeListener('display-added', this.reposition);
    screen.removeListener('display-removed', this.reposition);
    screen.removeListener('display-metrics-changed', this.reposition);
  }

  private publishProtection(status: AnswerWindowProtectionStatus): void {
    if (this.protection.enabled === status.enabled && this.protection.error === status.error) return;
    this.protection = status;
    this.options.onProtectionChanged?.({ ...status });
    this.revision += 1;
    void this.queueRender().catch((error: unknown) => console.warn('Unable to render answer protection status:', error));
  }

  private applyProtection(): AnswerWindowProtectionStatus {
    const window = this.getWindow();
    if (!window) return this.protection;
    const requested = this.options.getContentProtection();
    if (process.platform !== 'win32') {
      const status = { enabled: false, error: requested ? '当前系统不支持 Windows 窗口采集保护' : null };
      this.publishProtection(status);
      return status;
    }
    try {
      window.setContentProtection(requested);
      const enabled = window.isContentProtected();
      const status = { enabled, error: enabled === requested ? null : 'Windows 未确认答案窗口的采集保护状态' };
      this.publishProtection(status);
      return status;
    } catch (error) {
      const status = { enabled: false, error: error instanceof Error ? error.message : String(error) };
      this.publishProtection(status);
      return status;
    }
  }

  private ensureProtection(): void {
    const status = this.applyProtection();
    if (this.options.getContentProtection() && !status.enabled) {
      this.hiddenForProtection = true;
      this.getWindow()?.hide();
      throw new Error(status.error ?? '答案窗口未能启用采集保护，已阻止显示');
    }
  }

  private snapshot(): ViewSnapshot {
    return {
      question: this.state.question,
      answer: this.state.answer,
      phase: this.state.phase,
      error: this.state.error,
      protectedFromCapture: this.protection.enabled,
    };
  }

  private async renderLatest(window: BrowserWindow): Promise<void> {
    try {
      while (this.ready && this.window === window && !window.isDestroyed() && this.renderedRevision < this.revision) {
        const revision = this.revision;
        const rendered = await window.webContents.executeJavaScript(snapshotExpression(this.snapshot()), true);
        if (rendered !== true) throw new Error('答案窗口尚未准备好');
        if (this.window === window) this.renderedRevision = revision;
      }
    } catch (error) {
      if (this.window === window && !window.isDestroyed()) {
        this.ready = false;
        if (!this.recoveryAttempted) {
          this.recoveryAttempted = true;
          setTimeout(() => {
            if (this.window === window && !window.isDestroyed()) window.webContents.reload();
          }, 100);
        }
      }
      throw error;
    }
  }

  private queueRender(): Promise<void> {
    const window = this.getWindow();
    if (!window || !this.ready) return Promise.resolve();
    if (this.renderTask) return this.renderTask;
    const task = this.renderLatest(window);
    this.renderTask = task;
    void task.finally(() => {
      if (this.renderTask !== task) return;
      this.renderTask = null;
      if (this.ready && this.renderedRevision < this.revision) {
        void this.queueRender().catch((error: unknown) => console.warn('Unable to render answer window:', error));
      }
    }).catch(() => undefined);
    return task;
  }

  private changed(): void {
    this.revision += 1;
    void this.queueRender().catch((error: unknown) => console.warn('Unable to render answer window:', error));
  }

  setQuestion(sessionId: string, question: string): void {
    const next = setAnswerWindowQuestion(this.state, sessionId, question);
    if (next === this.state) return;
    this.state = next;
    this.changed();
  }

  handleAnswerEvent(event: PracticeAnswerEvent, mode?: PracticeAnswerMode): void {
    const next = reduceAnswerWindowEvent(this.state, event, mode);
    if (next === this.state) return;
    this.state = next;
    this.changed();
  }

  async open(input: { sessionId: string; question: string }): Promise<void> {
    if (this.disposed) throw new Error('答案窗口已销毁');
    if (this.state.sessionId !== input.sessionId || this.state.phase === 'idle') {
      this.setQuestion(input.sessionId, input.question);
    }
    if (this.opening) return this.opening;
    const opening = this.openWindow();
    this.opening = opening;
    try {
      await opening;
    } finally {
      if (this.opening === opening) this.opening = null;
    }
  }

  private async openWindow(): Promise<void> {
    const existing = this.getWindow();
    if (existing) {
      this.reposition();
      this.ensureProtection();
      this.hiddenForProtection = false;
      if (!existing.isVisible()) existing.show();
      existing.focus();
      return;
    }

    const placement = selectAnswerWindowPlacement(screen.getAllDisplays(), screen.getPrimaryDisplay().id, this.options.getDisplayMode());
    const window = new BrowserWindow({
      ...placement.bounds,
      minWidth: Math.min(320, placement.bounds.width),
      minHeight: Math.min(280, placement.bounds.height),
      show: false,
      title: '练习回答',
      backgroundColor: '#f8f6f7',
      alwaysOnTop: true,
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        javascript: true,
        webSecurity: true,
        backgroundThrottling: false,
      },
    });
    this.window = window;
    this.ready = false;
    this.renderedRevision = -1;
    this.recoveryAttempted = false;
    this.listenForDisplayChanges();
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.webContents.on('will-attach-webview', (event) => event.preventDefault());
    window.webContents.on('did-finish-load', () => {
      if (this.window !== window) return;
      this.ready = true;
      this.renderedRevision = -1;
      void this.queueRender().catch((error: unknown) => console.warn('Unable to initialize answer window:', error));
    });
    window.on('show', () => {
      if (this.window !== window) return;
      try { this.ensureProtection(); } catch { /* The window has been hidden. */ }
    });
    window.on('restore', () => {
      if (this.window !== window) return;
      try { this.ensureProtection(); } catch { /* The window has been hidden. */ }
    });
    window.on('closed', () => {
      if (this.window !== window) return;
      this.stopListeningForDisplayChanges();
      this.window = null;
      this.ready = false;
      this.renderTask = null;
      this.renderedRevision = -1;
      this.hiddenForProtection = false;
      this.publishProtection({ enabled: false, error: null });
    });

    try {
      this.ensureProtection();
      await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(answerWindowHtml())}`);
      if (this.window !== window || window.isDestroyed()) return;
      this.ready = true;
      await this.queueRender();
      this.ensureProtection();
      window.show();
      if (!window.isVisible()) throw new Error('答案窗口未能显示');
      this.hiddenForProtection = false;
      window.focus();
    } catch (error) {
      if (!window.isDestroyed()) window.destroy();
      throw error;
    }
  }

  updateSettings(): AnswerWindowProtectionStatus {
    const window = this.getWindow();
    if (!window) return this.protection;
    this.reposition();
    const status = this.applyProtection();
    if (this.options.getContentProtection() && !status.enabled) {
      this.hiddenForProtection = true;
      window.hide();
    } else if (this.hiddenForProtection) {
      this.hiddenForProtection = false;
      window.showInactive();
    }
    return status;
  }

  close(): void {
    this.getWindow()?.close();
  }

  getWindow(): BrowserWindow | null {
    return this.window && !this.window.isDestroyed() ? this.window : null;
  }

  getProtectionStatus(): AnswerWindowProtectionStatus {
    return { ...this.protection };
  }

  dispose(): void {
    this.disposed = true;
    this.close();
    this.stopListeningForDisplayChanges();
  }
}

export function createAnswerWindowController(options: AnswerWindowOptions): AnswerWindowController {
  return new AnswerWindowControllerImpl(options);
}
