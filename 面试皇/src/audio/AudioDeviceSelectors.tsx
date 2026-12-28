import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { errorMessage } from '../state';

interface AudioDeviceSelectorsProps {
  idPrefix: string;
  microphoneDeviceId: string;
  interviewerDeviceId: string;
  onMicrophoneChange: (id: string) => void;
  onInterviewerChange: (id: string) => void;
  disabled?: boolean;
}

export function AudioDeviceSelectors({ idPrefix, microphoneDeviceId, interviewerDeviceId, onMicrophoneChange, onInterviewerChange, disabled = false }: AudioDeviceSelectorsProps) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [detecting, setDetecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (requestPermission: boolean) => {
    if (!navigator.mediaDevices?.enumerateDevices) {
      setError('当前环境无法检测音频设备');
      return;
    }
    setDetecting(true);
    let stream: MediaStream | null = null;
    try {
      if (requestPermission) {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      }
      const found = await navigator.mediaDevices.enumerateDevices();
      setDevices(found.filter((device) => device.kind === 'audioinput' && device.deviceId && device.deviceId !== 'default' && device.deviceId !== 'communications'));
      setError(null);
    } catch (cause) {
      setError(`检测失败：${errorMessage(cause)}`);
    } finally {
      stream?.getTracks().forEach((track) => track.stop());
      setDetecting(false);
    }
  }, []);

  useEffect(() => {
    void refresh(false);
    const onChange = () => { void refresh(false); };
    navigator.mediaDevices?.addEventListener?.('devicechange', onChange);
    return () => navigator.mediaDevices?.removeEventListener?.('devicechange', onChange);
  }, [refresh]);

  const microphoneMissing = Boolean(microphoneDeviceId && !devices.some((device) => device.deviceId === microphoneDeviceId));
  const interviewerMissing = Boolean(interviewerDeviceId && !devices.some((device) => device.deviceId === interviewerDeviceId));
  return <div className="audio-device-picker">
    <div className="space-between"><strong>音频设备</strong><button type="button" className="button secondary small" disabled={disabled || detecting} onClick={() => void refresh(true)}><RefreshCw size={14} />{detecting ? '检测中' : '检测设备'}</button></div>
    <div className="field"><label htmlFor={`${idPrefix}-microphone-device`}>我的麦克风</label><select id={`${idPrefix}-microphone-device`} value={microphoneDeviceId} disabled={disabled} onChange={(event) => onMicrophoneChange(event.target.value)}><option value="">系统默认麦克风</option>{microphoneMissing && <option value={microphoneDeviceId}>已选设备未连接，请重新检测</option>}{devices.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `输入设备 ${index + 1}`}</option>)}</select></div>
    <div className="field"><label htmlFor={`${idPrefix}-interviewer-device`}>对方声音来源</label><select id={`${idPrefix}-interviewer-device`} value={interviewerDeviceId} disabled={disabled} onChange={(event) => onInterviewerChange(event.target.value)}><option value="">系统默认播放设备（回环）</option>{interviewerMissing && <option value={interviewerDeviceId}>已选设备未连接，请重新检测</option>}{devices.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `输入设备 ${index + 1}`}</option>)}</select><span className="field-hint">采集卡或虚拟声卡可从输入设备中选择；普通扬声器由 Windows 默认播放设备决定。</span></div>
    {error && <span className="field-hint audio-device-error" role="alert">{error}</span>}
  </div>;
}
