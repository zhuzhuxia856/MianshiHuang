import { useEffect, useRef, useState } from 'react';
import { CircleAlert, Mic2, Square } from 'lucide-react';
import type { RealtimeAsrEvent } from '../../shared/contracts';
import { useWorkspaceApi } from '../useWorkspace';
import { useCoachStore } from '../state';
import { createCapture, type CaptureStatus } from '../audio/capture';

export interface MockVoiceProps {
  onText: (text: string) => void;
  onRecording: (recording: boolean) => void;
  disabled: boolean;
}

function newVoiceSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'mock-voice-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}

function localAsrReady(): boolean {
  const bootstrap = useCoachStore.getState().bootstrap;
  return Boolean(bootstrap?.settings.xfyunAppId.trim() && bootstrap.settings.xfyunAccessKeyId.trim() && bootstrap.keyStatus.xfyunSecret);
}

export function MockVoice({ onText, onRecording, disabled }: MockVoiceProps) {
  const coach = useWorkspaceApi();
  const bootstrap = useCoachStore((state) => state.bootstrap);
  const account = useCoachStore((state) => state.account);
  const [starting, setStarting] = useState(false);
  const [recording, setRecording] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [partial, setPartial] = useState('');
  const [error, setError] = useState<string | null>(null);
  const captureRef = useRef<ReturnType<typeof createCapture> | null>(null);
  const voiceIdRef = useRef<string | null>(null);
  const beganRef = useRef(false);
  const stoppingRef = useRef(false);
  const stopRequestedRef = useRef(false);
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const removeAsrRef = useRef<(() => void) | null>(null);
  const removeEntitlementRef = useRef<(() => void) | null>(null);
  const seenFinalsRef = useRef(new Set<string>());
  const partialRef = useRef('');
  const stopAsrErrorRef = useRef<string | null>(null);

  const online = Boolean(account?.configured);
  const asrReady = online ? Boolean(account?.capabilities?.asr) : localAsrReady();
  const balanceReady = !online || Boolean(account?.account && account.account.balanceSeconds > 0);
  const canStart = asrReady && balanceReady && !disabled && !starting && !recording && !stopping;

  function unavailableReason(): string {
    if (!asrReady) return online ? '平台语音识别尚未配置。' : '本机尚未配置讯飞语音识别。';
    if (!balanceReady) return '账户没有可用面试时长。';
    if (disabled) return '当前练习暂不可录音。';
    return '';
  }

  function updateRecording(value: boolean) {
    if (mountedRef.current) setRecording(value);
    onRecording(value);
  }

  function updatePartial(value: string) {
    partialRef.current = value;
    if (mountedRef.current) setPartial(value);
  }

  async function stopVoice(reason?: string): Promise<void> {
    if (stoppingRef.current) return;
    stopRequestedRef.current = true;
    const capture = captureRef.current;
    const id = voiceIdRef.current;
    if (!capture && !beganRef.current) {
      stopRequestedRef.current = true;
      if (reason && mountedRef.current) setError(reason);
      return;
    }
    stoppingRef.current = true;
    if (mountedRef.current) setStopping(true);
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    let stopError: Error | null = null;
    let billingConfirmed = true;
    let transcriptionConfirmed = true;
    try {
      if (capture) await capture.stop();
    } catch (cause) {
      stopError = cause instanceof Error ? cause : new Error(String(cause));
    }
    if (id && beganRef.current) {
      try {
        const result = await coach.endMockVoice(id);
        billingConfirmed = result.billingConfirmed;
        transcriptionConfirmed = result.transcriptionConfirmed;
      } catch (cause) {
        stopError = cause instanceof Error ? cause : new Error(String(cause));
        transcriptionConfirmed = false;
      }
    }
    if (stopAsrErrorRef.current) transcriptionConfirmed = false;
    removeAsrRef.current?.();
    removeAsrRef.current = null;
    removeEntitlementRef.current?.();
    removeEntitlementRef.current = null;
    captureRef.current = null;
    voiceIdRef.current = null;
    beganRef.current = false;
    stopRequestedRef.current = false;
    seenFinalsRef.current.clear();
    const partialToReview = !transcriptionConfirmed || stopError ? partialRef.current : '';
    stopAsrErrorRef.current = null;
    updateRecording(false);
    updatePartial(partialToReview);
    if (mountedRef.current) {
      setStarting(false);
      setStopping(false);
      setError(stopError?.message || (!transcriptionConfirmed ? '实时识别未确认收尾，末段文字已保留供你核对。' : !billingConfirmed ? '语音计费尚未确认停止，请检查账户状态。' : (reason ?? null)));
    }
    stoppingRef.current = false;
  }

  function handleStatus(status: CaptureStatus, id: string) {
    if (voiceIdRef.current !== id) return;
    if (status.state === 'error' || status.state === 'device-ended' || status.state === 'realtime-error' || status.state === 'realtime-overflow') {
      void stopVoice(status.message || '麦克风语音输入已停止');
    }
  }

  function handleAsrEvent(event: RealtimeAsrEvent, id: string) {
    if (event.sessionId !== id || 'role' in event && event.role !== 'self') return;
    if (event.type === 'error' || event.type === 'backpressure' || event.type === 'status' && event.status === 'closed') {
      const message = event.type === 'error' ? event.message : event.type === 'backpressure' ? '实时识别缓冲已满，末段可能不完整。' : '实时语音识别连接已关闭';
      if (event.type === 'status' && stoppingRef.current) return;
      stopAsrErrorRef.current = message;
      if (stoppingRef.current) return;
      void stopVoice(message);
      return;
    }
    if (event.type !== 'result') return;
    if (!event.final) {
      updatePartial(event.content);
      return;
    }
    if (event.utteranceId) {
      if (seenFinalsRef.current.has(event.utteranceId)) return;
      seenFinalsRef.current.add(event.utteranceId);
    }
    updatePartial('');
    const text = event.content.trim();
    if (text) onText(text);
  }

  async function startVoice() {
    if (!canStart) return;
    const id = newVoiceSessionId();
    voiceIdRef.current = id;
    beganRef.current = false;
    stopRequestedRef.current = false;
    seenFinalsRef.current.clear();
    partialRef.current = '';
    stopAsrErrorRef.current = null;
    setStarting(true);
    setError(null);
    setPartial('');
    onRecording(true);
    try {
      await coach.beginMockVoice(id);
      beganRef.current = true;
      if (!mountedRef.current || stopRequestedRef.current) {
        await stopVoice('页面已关闭，语音输入已停止');
        return;
      }
      const capture = createCapture(
        () => undefined,
        (status) => handleStatus(status, id),
        undefined,
        async (packet) => {
          if (voiceIdRef.current !== id) return;
          const accepted = await coach.sendRealtimeAsrPacket({ sessionId: id, packet });
          if (!accepted) throw new Error('实时语音服务处理较慢');
        },
      );
      captureRef.current = capture;
      removeAsrRef.current = coach.onRealtimeAsrEvent((event) => handleAsrEvent(event, id));
      removeEntitlementRef.current = coach.onEntitlementExpired((message) => { void stopVoice(message || '面试时长已用尽'); });
      await capture.start({ mic: true, system: false, microphoneDeviceId: bootstrap?.settings.microphoneDeviceId });
      if (!mountedRef.current || stopRequestedRef.current || stoppingRef.current || voiceIdRef.current !== id) {
        await stopVoice('页面已关闭，语音输入已停止');
        return;
      }
      await coach.activatePaidInterview(id);
      if (!mountedRef.current || stopRequestedRef.current || stoppingRef.current || voiceIdRef.current !== id) {
        await stopVoice('页面已关闭，语音输入已停止');
        return;
      }
      updateRecording(true);
      setStarting(false);
      timerRef.current = setTimeout(() => { void stopVoice('本次麦克风输入已达到 120 秒上限'); }, 120_000);
    } catch (cause) {
      if (!beganRef.current && !captureRef.current) {
        voiceIdRef.current = null;
        stopRequestedRef.current = false;
        if (mountedRef.current) {
          setStarting(false);
          setError(cause instanceof Error ? cause.message : String(cause));
        }
        updateRecording(false);
      } else {
        await stopVoice(cause instanceof Error ? cause.message : String(cause));
        if (mountedRef.current) setStarting(false);
      }
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopRequestedRef.current = true;
      void stopVoice('页面已关闭，语音输入已停止');
    };
  }, []);

  const reason = unavailableReason();
  return <div className="mock-voice-control">
    <button type="button" className={`button ${recording ? 'danger' : 'secondary'}`} disabled={starting || (!recording && !canStart)} onClick={() => void (recording ? stopVoice() : startVoice())} title={reason || undefined}>
      {recording ? <><Square size={14} fill="currentColor" />停止录音</> : starting ? <><Mic2 size={14} />正在连接</> : <><Mic2 size={14} />麦克风输入</>}
    </button>
    {recording && <span className="mock-voice-status"><span className="status-dot live" />录音中</span>}
    {partial && <div className="mock-voice-recovery"><span className="mock-voice-partial">{partial}</span>{!recording && !starting && <button type="button" className="button ghost small" onClick={() => { onText(partial.trim()); updatePartial(''); setError(null); }}>插入末段文字</button>}</div>}
    {!asrReady || !balanceReady ? <span className="field-hint"><CircleAlert size={12} />{reason}</span> : <span className="field-hint">{online ? '在线语音按使用秒数计费，从开始录音时计时；文字回答占准备额度。' : '点击后才会请求麦克风权限。'}最长 120 秒，语音只用于填入回答，不会自动提交。</span>}
    {error && <span className="field-hint mock-voice-error"><CircleAlert size={12} />{error}</span>}
  </div>;
}
