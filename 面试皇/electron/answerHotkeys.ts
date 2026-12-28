import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import type { PracticeAnswerMode } from '../shared/contracts';

export type HotkeyAction = PracticeAnswerMode | 'vision-standard' | 'vision-deep';

export function startAnswerHotkeys(
  onShortcut: (mode: HotkeyAction) => void,
  onError: (message: string) => void = () => undefined,
): () => void {
  if (process.platform !== 'win32') {
    onError('全局快捷键仅支持 Windows。');
    return () => undefined;
  }

  const script = app.isPackaged
    ? join(process.resourcesPath, 'answer-hotkeys.ps1')
    : join(app.getAppPath(), 'scripts', 'answer-hotkeys.ps1');
  if (!existsSync(script)) {
    onError('找不到全局快捷键监听脚本，请重新安装软件。');
    return () => undefined;
  }

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
      '-File', script, '-ParentPid', String(process.pid),
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    onError(`无法启动全局快捷键监听：${error instanceof Error ? error.message : String(error)}`);
    return () => undefined;
  }

  let stopped = false;
  let ready = false;
  let reported = false;
  let stdout = '';
  let stderr = '';
  const report = (message: string) => {
    if (stopped || reported) return;
    reported = true;
    onError(message);
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(startupTimer);
    app.removeListener('will-quit', stop);
    try { if (!child.killed) child.kill(); }
    catch { /* The helper also monitors its parent process. */ }
  };
  const protocolError = () => {
    report('全局快捷键监听返回了无效数据，监听已停止。');
    stop();
  };
  const startupTimer = setTimeout(() => {
    report('全局快捷键监听启动超时。');
    stop();
  }, 10000);
  startupTimer.unref();

  app.on('will-quit', stop);
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    if (stopped) return;
    stdout += chunk;
    let end = stdout.indexOf('\n');
    while (end !== -1) {
      const raw = stdout.slice(0, end);
      if (raw.length > 64) { protocolError(); return; }
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      stdout = stdout.slice(end + 1);
      if (line === 'ready' && !ready) {
        ready = true;
        clearTimeout(startupTimer);
      } else if (ready && (line === 'standard' || line === 'resume' || line === 'vision-standard' || line === 'vision-deep')) {
        try { onShortcut(line); }
        catch (error) {
          report(`全局快捷键处理失败：${error instanceof Error ? error.message : String(error)}`);
          stop();
          return;
        }
      } else {
        protocolError();
        return;
      }
      end = stdout.indexOf('\n');
    }
    if (stdout.length > 64) protocolError();
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-512);
  });
  child.on('error', (error) => {
    report(`无法启动全局快捷键监听：${error.message}`);
    stop();
  });
  child.on('close', (code) => {
    if (stopped) return;
    const detail = stderr.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 200);
    report(`全局快捷键监听已退出（代码 ${code ?? '未知'}）${detail ? `：${detail}` : '。'}`);
    stop();
  });

  return stop;
}
