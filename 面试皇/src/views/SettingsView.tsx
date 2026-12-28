import { useWorkspaceApi, useWorkspaceAction } from '../useWorkspace';
import { useEffect, useRef, useState } from 'react';
import { KeyRound, Mic, Save, Send, ShieldCheck, Square, Trash2, X } from 'lucide-react';
import type { ApiKeyKind, Settings } from '../../shared/contracts';
import { AudioDeviceSelectors } from '../audio/AudioDeviceSelectors';
import { AudioSampleError, startAsrTestCapture, type AsrTestRecorder } from '../audio/asrTestCapture';
import { errorMessage, useCoachStore } from '../state';
import { PageHeading, Spinner } from '../ui';

function ApiKeyField({ kind, title, label, placeholder, onPendingChange }: { kind: ApiKeyKind; title: string; label?: string; placeholder?: string; onPendingChange: (pending: boolean) => void }) {
  const coach = useWorkspaceApi();
  const status = useCoachStore((state) => state.bootstrap!.keyStatus[kind]);
  const setKeyStatus = useWorkspaceAction('setKeyStatus');
  const notify = useWorkspaceAction('notify');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);

  async function saveKey(clear: boolean) {
    if (!clear && !value.trim()) return;
    if (clear && !window.confirm(`确定移除${title}密钥吗？`)) return;
    setBusy(true);
    try {
      const next = await coach.setApiKey(kind, clear ? '' : value.trim());
      setKeyStatus(next);
      setValue('');
      onPendingChange(false);
      notify(clear ? '密钥已移除' : '密钥已安全保存');
    } catch (error) {
      notify(`密钥设置失败：${errorMessage(error)}`, true);
    } finally {
      setBusy(false);
    }
  }

  return <div className="field"><label htmlFor={`${kind}-key`}>{label ?? `${title}密钥`} <span className={`pill ${status ? 'green' : 'orange'}`} style={{ marginLeft: 6 }}>{status ? '已保存' : '未设置'}</span></label><div className="secret-row"><input id={`${kind}-key`} type="password" autoComplete="off" value={value} onChange={(event) => { setValue(event.target.value); onPendingChange(Boolean(event.target.value.trim())); }} placeholder={status ? '输入新密钥以替换' : placeholder ?? '输入 API 密钥'} /><button type="button" className="button secondary" disabled={!value.trim() || busy} onClick={() => void saveKey(false)}>{busy ? <Spinner label="保存中" /> : <><KeyRound size={13} />保存</>}</button>{status && <button type="button" className="button danger icon-only" title="移除密钥" aria-label={`移除${title}密钥`} disabled={busy} onClick={() => void saveKey(true)}><Trash2 size={14} /></button>}</div><span className="field-hint">密钥不会在界面中回显。</span></div>;
}

type TestMessage = { kind: 'success' | 'info' | 'error'; text: string };

function testError(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') return '麦克风权限被拒绝，请在系统或应用设置中允许访问。';
    if (error.name === 'NotFoundError') return '没有找到可用的麦克风。';
    if (error.name === 'NotReadableError') return '麦克风无法读取，可能正被其他程序占用。';
  }
  return errorMessage(error).slice(0, 600);
}

function AsrServiceTest({ blocked, reason, microphoneDeviceId }: { blocked: boolean; reason: string; microphoneDeviceId: string }) {
  const coach = useWorkspaceApi();
  const [phase, setPhase] = useState<'idle' | 'opening' | 'recording' | 'transcribing'>('idle');
  const [secondsLeft, setSecondsLeft] = useState(5);
  const [result, setResult] = useState<TestMessage | null>(null);
  const recorderRef = useRef<AsrTestRecorder | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<number | null>(null);
  const intervalRef = useRef<number | null>(null);
  const runRef = useRef(0);
  const busyRef = useRef(false);

  function clearTimers() {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    if (intervalRef.current !== null) window.clearInterval(intervalRef.current);
    timerRef.current = null;
    intervalRef.current = null;
  }

  useEffect(() => () => {
    runRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    clearTimers();
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder) void recorder.cancel().catch(() => undefined);
  }, []);

  async function stopTest() {
    const recorder = recorderRef.current;
    if (!recorder) return;
    recorderRef.current = null;
    clearTimers();
    const run = runRef.current;
    setPhase('transcribing');
    let step: 'recording' | 'request' = 'recording';
    try {
      const wavBase64 = await recorder.stop();
      if (run !== runRef.current) return;
      step = 'request';
      const response = await coach.transcribeAudio({ wavBase64, role: 'self', purpose: 'test' });
      if (run !== runRef.current) return;
      const text = response.text.trim();
      setResult(text
        ? { kind: 'success', text: `识别结果：${text.slice(0, 1000)}` }
        : { kind: 'info', text: '接口已响应，但没有识别出文字。请靠近麦克风再试。' });
    } catch (error) {
      if (run === runRef.current) setResult(error instanceof AudioSampleError
        ? { kind: 'info', text: `麦克风检测：${error.message}` }
        : { kind: 'error', text: `${step === 'recording' ? '录音失败' : '语音识别失败'}：${testError(error)}` });
    } finally {
      if (run === runRef.current) {
        busyRef.current = false;
        setPhase('idle');
      }
    }
  }

  async function startTest() {
    if (blocked || busyRef.current) return;
    busyRef.current = true;
    const run = ++runRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    setResult(null);
    setPhase('opening');
    try {
      const recorder = await startAsrTestCapture(controller.signal, microphoneDeviceId);
      if (abortRef.current === controller) abortRef.current = null;
      if (run !== runRef.current) {
        await recorder.cancel();
        return;
      }
      recorderRef.current = recorder;
      setSecondsLeft(5);
      setPhase('recording');
      const startedAt = performance.now();
      intervalRef.current = window.setInterval(() => {
        setSecondsLeft(Math.max(0, Math.ceil((5000 - (performance.now() - startedAt)) / 1000)));
      }, 200);
      timerRef.current = window.setTimeout(() => void stopTest(), 5000);
    } catch (error) {
      if (run === runRef.current) {
        abortRef.current = null;
        setResult({ kind: 'error', text: `录音启动失败：${testError(error)}` });
        busyRef.current = false;
        setPhase('idle');
      }
    }
  }

  function cancelOpening() {
    runRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    busyRef.current = false;
    setPhase('idle');
    setResult({ kind: 'info', text: '录音测试已取消。' });
  }

  return <div className="service-test">
    <div className="service-test-head"><strong>语音识别测试</strong><button type="button" className="button secondary small" disabled={(blocked && phase === 'idle') || phase === 'transcribing'} onClick={() => phase === 'opening' ? cancelOpening() : void (phase === 'recording' ? stopTest() : startTest())}>{phase === 'opening' ? <><X size={13} />取消麦克风连接</> : phase === 'transcribing' ? <Spinner label="识别中" /> : phase === 'recording' ? <><Square size={13} />停止录音 ({secondsLeft} 秒)</> : <><Mic size={13} />录音测试</>}</button></div>
    <span className="field-hint">录一段短语音，最多 5 秒；音频仅发送给讯飞进行识别，不保存到练习记录。</span>
    {blocked && <span className="service-test-note">{reason}</span>}
    {result && <div className={`service-test-result ${result.kind}`} role={result.kind === 'error' ? 'alert' : 'status'}>{result.text}</div>}
  </div>;
}

function LlmServiceTest({ blocked, reason, hasKey, serverManaged = false }: { blocked: boolean; reason: string; hasKey: boolean; serverManaged?: boolean }) {
  const coach = useWorkspaceApi();
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<TestMessage | null>(null);
  const runRef = useRef(0);
  const busyRef = useRef(false);
  useEffect(() => () => { runRef.current += 1; }, []);

  async function test() {
    if (blocked || busyRef.current) return;
    busyRef.current = true;
    const run = ++runRef.current;
    setRunning(true);
    setResult(null);
    try {
      const response = await coach.testLlm();
      if (run !== runRef.current) return;
      const text = response.text.trim();
      setResult(text
        ? { kind: 'success', text: `模型回复：${text.slice(0, 1000)}` }
        : { kind: 'info', text: '接口已响应，但模型没有返回文字。' });
    } catch (error) {
      if (run === runRef.current) setResult({ kind: 'error', text: `模型测试失败：${testError(error)}` });
    } finally {
      if (run === runRef.current) {
        busyRef.current = false;
        setRunning(false);
      }
    }
  }

  return <div className="service-test">
    <div className="service-test-head"><strong>语言模型测试</strong><button type="button" className="button secondary small" disabled={blocked || running} onClick={() => void test()}>{running ? <Spinner label="测试中" /> : <><Send size={13} />发送测试请求</>}</button></div>
    <span className="field-hint">{serverManaged ? '使用服务端配置的模型发送一条简短请求。' : '使用已保存的服务地址、模型和密钥发送一条简短请求。'}</span>
    {blocked && <span className="service-test-note">{reason}</span>}
    {!serverManaged && !blocked && !hasKey && <span className="service-test-note">未保存密钥；需要鉴权的服务会拒绝请求。</span>}
    {result && <div className={`service-test-result ${result.kind}`} role={result.kind === 'error' ? 'alert' : 'status'}>{result.text}</div>}
  </div>;
}

import { ModelCheck } from './ModelCheck';
import { VocabularyEditor } from './VocabularyEditor';
import { ModelProfiles } from './ModelProfiles';

export function SettingsView() {
  const updateKeyStatus = useWorkspaceAction('setKeyStatus');
  const liveSessionId = useCoachStore(state => state.liveSessionId);
  const coach = useWorkspaceApi();
  const stored = useCoachStore((state) => state.bootstrap!.settings);
  const keyStatus = useCoachStore((state) => state.bootstrap!.keyStatus);
  const account = useCoachStore((state) => state.account);
  const setAccount = useWorkspaceAction('setAccount');
  const setSettings = useWorkspaceAction('setSettings');
  const notify = useWorkspaceAction('notify');
  const [form, setForm] = useState<Settings>(stored);
  const [busy, setBusy] = useState(false);
  const [keyPending, setKeyPending] = useState<Record<ApiKeyKind, boolean>>({ asr: false, realtimeAsr: false, xfyunSecret: false, llm: false });
  const serverManaged = Boolean(account?.configured);
  const ownModel = serverManaged && form.llmProviderMode === 'custom';
  const dirty = JSON.stringify(form) !== JSON.stringify(stored);
  const asrConfigDirty = form.xfyunAppId !== stored.xfyunAppId || form.xfyunAccessKeyId !== stored.xfyunAccessKeyId || form.language !== stored.language || form.microphoneDeviceId !== stored.microphoneDeviceId;
  const llmConfigDirty = form.llmProviderMode !== stored.llmProviderMode || form.llmBaseUrl !== stored.llmBaseUrl || form.llmModel !== stored.llmModel;
  const asrTestBlocked = serverManaged ? busy || !account?.capabilities?.asr || !account.account?.balanceSeconds
    : busy || asrConfigDirty || keyPending.xfyunSecret || !stored.xfyunAppId.trim() || !stored.xfyunAccessKeyId.trim() || !keyStatus.xfyunSecret;
  const llmTestBlocked = serverManaged ? busy || form.llmProviderMode !== stored.llmProviderMode || !account?.account?.balanceSeconds || !account?.capabilities?.llm
    : busy || llmConfigDirty || keyPending.llm;

  useEffect(() => { setForm(stored); }, [stored]);
  useEffect(() => {
    if (!serverManaged) return;
    let active = true;
    void coach.getAccountStatus().then((status) => { if (active) setAccount(status); }).catch(() => undefined);
    return () => { active = false; };
  }, [serverManaged, setAccount]);
  function field<K extends keyof Settings>(key: K, value: Settings[K]) { setForm((current) => ({ ...current, [key]: value })); }
  function setKeyPendingFor(kind: ApiKeyKind, pending: boolean) { setKeyPending((current) => ({ ...current, [kind]: pending })); }

  async function save() {
    setBusy(true);
    try {
      const next = await coach.updateSettings(form);
      setSettings(next);
      notify('设置已保存');
    } catch (error) {
      notify(`设置保存失败：${errorMessage(error)}`, true);
    } finally {
      setBusy(false);
    }
  }

  return <>
    <PageHeading title="设置" description={serverManaged ? '配置本机录音和回答偏好，查看线上服务状态。' : '配置本机录音偏好和所用的语音、语言模型服务。'} actions={<button type="button" className="button primary" disabled={!dirty || busy} onClick={() => void save()}>{busy ? <Spinner label="保存中" /> : <><Save size={15} />保存设置</>}</button>} />
    <div className="settings-grid">
      <div className="stack">
        <section className="panel"><div className="panel-head"><h2>练习偏好</h2></div><div className="panel-body settings-section"><div className="field"><label htmlFor="default-position">默认目标岗位</label><input id="default-position" value={form.position} onChange={(event) => field('position', event.target.value)} placeholder="例如：产品经理" /></div><div className="field"><label htmlFor="language">回答语言偏好</label><select id="language" value={form.language} onChange={(event) => field('language', event.target.value)}><option value="zh">中文</option><option value="en">英文</option>{form.language === '' && <option value="">中文（旧设置）</option>}</select><span className="field-hint">讯飞语音识别自动辨别中文和英文；此项控制生成回答的语言。</span></div><AudioDeviceSelectors idPrefix="settings" microphoneDeviceId={form.microphoneDeviceId} interviewerDeviceId={form.interviewerDeviceId} onMicrophoneChange={(id) => field('microphoneDeviceId', id)} onInterviewerChange={(id) => field('interviewerDeviceId', id)} disabled={busy} /><div className="toggle-row"><div><strong>默认采集对方声音</strong><span>可在每次开始录音前调整</span></div><button type="button" role="switch" aria-checked={form.captureSystemAudio} aria-label="默认采集对方声音" className={`toggle ${form.captureSystemAudio ? 'on' : ''}`} onClick={() => field('captureSystemAudio', !form.captureSystemAudio)} /></div><div className="toggle-row"><div><strong>防截屏窗口保护</strong><span>关闭后窗口会进入共享画面；可临时关闭以排查光标黑块</span></div><button type="button" role="switch" aria-checked={form.contentProtection} aria-label="防截屏窗口保护" className={`toggle ${form.contentProtection ? 'on' : ''}`} onClick={() => field('contentProtection', !form.contentProtection)} /></div></div></section>
        {(!serverManaged || ownModel) && <ModelCheck disabled={busy || dirty || keyPending.llm || Boolean(liveSessionId)}
          effort={form.reasoningEffort ?? 'default'} onChange={value => field('reasoningEffort',value)} />}
        <VocabularyEditor value={form.vocabulary ?? []} onChange={value => field('vocabulary', value)} />
        {(!serverManaged || ownModel) && <ModelProfiles disabled={busy || dirty || keyPending.llm || Boolean(liveSessionId)} onApplied={value => {
          setSettings(value.settings);
          setForm(value.settings);
          updateKeyStatus(value.keyStatus);
        }} />}
        <div className="callout"><ShieldCheck size={18} /><span>{serverManaged ? '练习记录和录音保存在此电脑。平台密钥由后端保管；自有模型密钥保存在本机。' : '练习记录和录音保存在此电脑。API 密钥使用 Windows 安全存储加密。'}</span></div>
      </div>
      <div className="stack">
        {serverManaged ? <section className="panel"><div className="panel-head"><h2>在线服务</h2><span className="pill">服务端配置</span></div><div className="panel-body settings-section">
          <div className="server-service-status"><strong>语音识别模块</strong><span className={`pill ${account?.capabilities?.asr ? 'green' : 'orange'}`}>{account?.capabilities?.asr ? '已配置' : '待配置'}</span></div>
          <AsrServiceTest blocked={asrTestBlocked} reason={!account?.capabilities?.asr ? '服务端尚未配置语音识别。' : !account.account?.balanceSeconds ? '账户没有可用时长。' : '正在保存设置，请稍后测试。'} microphoneDeviceId={stored.microphoneDeviceId} />
          <div className="field"><label>问题回答模型</label><div className="answer-source-switch" role="group" aria-label="问题回答模型"><button type="button" className={form.llmProviderMode !== 'custom' ? 'selected' : ''} aria-pressed={form.llmProviderMode !== 'custom'} onClick={() => field('llmProviderMode', 'platform')}>平台模型</button><button type="button" className={ownModel ? 'selected' : ''} aria-pressed={ownModel} onClick={() => field('llmProviderMode', 'custom')}>自有模型</button></div></div>
          {ownModel ? <>
            <div className="field"><label htmlFor="llm-url">服务地址</label><input id="llm-url" type="url" value={form.llmBaseUrl} onChange={(event) => field('llmBaseUrl', event.target.value)} placeholder="https://api.openai.com/v1" /></div>
            <div className="field"><label htmlFor="llm-model">模型</label><input id="llm-model" value={form.llmModel} onChange={(event) => field('llmModel', event.target.value)} placeholder="gpt-4o-mini" /></div>
            <ApiKeyField kind="llm" title="语言模型" onPendingChange={(pending) => setKeyPendingFor('llm', pending)} />
            <span className="field-hint">仅用于面试回答；面试时长正常计费。截图题可在下方指定视觉模型。</span>
          </> : <div className="server-service-status"><strong>语言模型</strong><span className={`pill ${account?.capabilities?.llm ? 'green' : 'orange'}`}>{account?.capabilities?.llm ? '已配置' : '待配置'}</span></div>}
          {!ownModel && <LlmServiceTest blocked={llmTestBlocked} reason={busy ? '正在保存设置，请稍后测试。' : form.llmProviderMode !== stored.llmProviderMode ? '请先保存模型选择，再测试。' : !account?.account?.balanceSeconds ? '账户没有可用时长。' : !account?.capabilities?.llm ? '服务端尚未配置语言模型。' : ''} hasKey serverManaged />}
        </div></section> : <><section className="panel">
          <div className="panel-head"><h2>讯飞语音识别</h2><span className="pill">实时转写</span></div>
          <div className="panel-body settings-section">
            <div className="field"><label htmlFor="xfyun-app-id">AppID</label><input id="xfyun-app-id" value={form.xfyunAppId} maxLength={100} autoComplete="off" onChange={(event) => field('xfyunAppId', event.target.value)} placeholder="讯飞控制台中的 AppID" /></div>
            <div className="field"><label htmlFor="xfyun-access-key-id">AccessKeyId</label><input id="xfyun-access-key-id" value={form.xfyunAccessKeyId} maxLength={200} autoComplete="off" onChange={(event) => field('xfyunAccessKeyId', event.target.value)} placeholder="讯飞控制台中的 AccessKeyId" /></div>
            <ApiKeyField kind="xfyunSecret" title="讯飞语音识别" label="AccessKeySecret" placeholder="输入 AccessKeySecret" onPendingChange={(pending) => setKeyPendingFor('xfyunSecret', pending)} />
            <span className="field-hint">实时字幕和分段补转写共用这组讯飞凭证。麦克风声音标为“我”，系统声音标为“对方”。</span>
            <AsrServiceTest blocked={asrTestBlocked} reason={busy ? '正在保存设置，请稍后测试。' : keyPending.xfyunSecret ? '请先保存 AccessKeySecret，再测试。' : asrConfigDirty ? '请先保存语音配置和麦克风选择，再测试。' : '请先填写并保存 AppID、AccessKeyId 和 AccessKeySecret。'} microphoneDeviceId={stored.microphoneDeviceId} />
          </div>
        </section>
        <section className="panel"><div className="panel-head"><h2>练习回答、题目与复盘</h2><span className="pill">兼容 OpenAI 格式</span></div><div className="panel-body settings-section"><div className="field"><label htmlFor="llm-url">服务地址</label><input id="llm-url" type="url" value={form.llmBaseUrl} onChange={(event) => field('llmBaseUrl', event.target.value)} placeholder="https://api.openai.com/v1" /></div><div className="field"><label htmlFor="llm-model">模型</label><input id="llm-model" value={form.llmModel} onChange={(event) => field('llmModel', event.target.value)} placeholder="gpt-4o-mini" /></div><ApiKeyField kind="llm" title="语言模型" onPendingChange={(pending) => setKeyPendingFor('llm', pending)} /><LlmServiceTest blocked={llmTestBlocked} reason={busy ? '正在保存设置，请稍后测试。' : keyPending.llm ? '请先保存新密钥，再测试。' : '请先保存语言模型地址和模型，再测试。'} hasKey={keyStatus.llm} /></div></section></>}
        <section className="panel">
          <div className="panel-head"><h2>回答内容</h2></div>
          <div className="panel-body settings-section">
            <div className="field"><label htmlFor="answer-format">回答形式</label><select id="answer-format" value={form.answerFormat} onChange={(event) => field('answerFormat', event.target.value as Settings['answerFormat'])}><option value="direct">简明回答</option><option value="detailed">详细解释</option><option value="code">代码与公式</option></select></div>
            <div className="field"><label htmlFor="programming-language">编程语言</label><input id="programming-language" value={form.programmingLanguage} maxLength={80} onChange={(event) => field('programmingLanguage', event.target.value)} placeholder="例如：Java" /></div>
            <div className="field"><label htmlFor="custom-prompt">自定义要求</label><textarea id="custom-prompt" value={form.customPrompt} maxLength={2000} onChange={(event) => field('customPrompt', event.target.value)} placeholder="例如：优先给出工程实践中的取舍" /></div>
          </div>
        </section>
        <section className="panel">
          <div className="panel-head"><h2>视觉题与答案窗口</h2></div>
          <div className="panel-body settings-section">
            {(!serverManaged || ownModel) && <div className="field"><label htmlFor="vision-model">视觉模型</label><input id="vision-model" value={form.visionModel} maxLength={100} onChange={(event) => field('visionModel', event.target.value)} placeholder="留空沿用语言模型" /><span className="field-hint">需使用支持图片输入的模型；截图只发送到当前配置的模型服务。</span></div>}
            <div className="field"><label htmlFor="answer-window-display">答案窗口位置</label><select id="answer-window-display" value={form.answerWindowDisplay} onChange={(event) => field('answerWindowDisplay', event.target.value as Settings['answerWindowDisplay'])}><option value="auto">自动优先副屏</option><option value="primary">主屏</option><option value="secondary">副屏</option></select></div>
            <div className="toggle-row"><div><strong>录音时自动打开答案窗口</strong></div><button type="button" role="switch" aria-checked={form.answerWindowAutoOpen} aria-label="录音时自动打开答案窗口" className={`toggle ${form.answerWindowAutoOpen ? 'on' : ''}`} onClick={() => field('answerWindowAutoOpen', !form.answerWindowAutoOpen)} /></div>
          </div>
        </section>
      </div>
    </div>
  </>;
}
