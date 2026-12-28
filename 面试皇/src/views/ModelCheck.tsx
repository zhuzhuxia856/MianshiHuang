import { useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, Eye, Gauge, Send } from 'lucide-react';
import type { ReasoningEffort } from '../../shared/reasoning';
import { useWorkspaceApi } from '../useWorkspace';
import { errorMessage } from '../state';
import { Spinner } from '../ui';
import '../model-check.css';

export interface ModelCheckProps {
  disabled: boolean;
  effort: ReasoningEffort;
  onChange: (value: ReasoningEffort) => void;
}

type CheckKind = 'stream' | 'vision' | 'effort';
type CheckResult = { kind: 'success' | 'error' | 'info'; text: string };

const labels: Record<CheckKind, string> = { stream: '文本流式验证', vision: '固定色块图片验证', effort: '推理强度兼容验证' };
const options: ReadonlyArray<{ value: ReasoningEffort; label: string }> = [
  { value: 'default', label: '默认' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

export function ModelCheck({ disabled, effort, onChange }: ModelCheckProps) {
  const coach = useWorkspaceApi();
  const [running, setRunning] = useState<CheckKind | null>(null);
  const [result, setResult] = useState<Partial<Record<CheckKind, CheckResult>>>({});
  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const requestRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
    };
  }, []);

  async function run(kind: CheckKind) {
    if (disabled || busyRef.current || kind === 'effort' && effort === 'default') return;
    busyRef.current = true;
    const request = ++requestRef.current;
    setRunning(kind);
    setResult((current) => ({ ...current, [kind]: undefined }));
    try {
      const response = await coach.testOwnModel(kind);
      if (!mountedRef.current || request !== requestRef.current) return;
      setResult((current) => ({ ...current, [kind]: { kind: response.ok ? 'success' : 'error', text: response.message } }));
    } catch (cause) {
      if (mountedRef.current && request === requestRef.current) {
        setResult((current) => ({ ...current, [kind]: { kind: 'error', text: `验证失败：${errorMessage(cause)}` } }));
      }
    } finally {
      if (mountedRef.current && request === requestRef.current) {
        busyRef.current = false;
        setRunning(null);
      }
    }
  }

  function button(kind: CheckKind, Icon: typeof Send) {
    const currentResult = result[kind];
    return <article className="model-check-item" key={kind}>
      <div className="model-check-item-heading"><Icon size={15} /><strong>{labels[kind]}</strong></div>
      <p>{kind === 'stream'
        ? '发送固定短句，确认已保存模型是否能返回文本流。'
        : kind === 'vision'
          ? '只发送一张程序生成的彩色测试图，不读取屏幕截图、简历或练习资料。'
          : effort === 'default'
            ? '未手动选择推理强度，兼容性验证会跳过。'
            : `单独发送 reasoning_effort=${effort}，检查服务是否接受该参数。`}</p>
      {kind === 'vision' && <div className="model-check-disclosure"><Eye size={13} /><span>固定测试图为绿色底色、中央红色方块和左上白色小标记，尺寸 48 × 32 像素。</span></div>}
      {kind === 'effort' && <div className="field model-check-effort-field"><label htmlFor="model-check-effort">推理强度（仅在手动选择后测试）</label><select id="model-check-effort" value={effort} disabled={disabled || running !== null} onChange={(event) => onChange(event.target.value as ReasoningEffort)}>{options.map((option) => <option value={option.value} key={option.value}>{option.label}</option>)}</select></div>}
      <div className="model-check-action-row"><button type="button" className="button secondary small" disabled={disabled || running !== null || kind === 'effort' && effort === 'default'} onClick={() => void run(kind)}>{running === kind ? <Spinner label="验证中" /> : kind === 'stream' ? <><Send size={13} />验证文本</> : kind === 'vision' ? <><Eye size={13} />验证图片</> : <><Gauge size={13} />验证参数</>}</button>{kind === 'effort' && effort === 'default' && <span className="model-check-auto-skip"><CircleAlert size={12} />自动跳过</span>}</div>
      {currentResult && <div className={`service-test-result ${currentResult.kind}`} role={currentResult.kind === 'error' ? 'alert' : 'status'}>{currentResult.kind === 'success' && <Check size={13} />}{currentResult.text}</div>}
    </article>;
  }

  return <section className="panel model-check" aria-label="自有模型能力验证">
    <div className="panel-head"><div><h2>验证自有模型</h2><p>每项检查都由你单独触发，并使用已保存的模型配置直接请求自有或本地模型。</p></div><span className="pill">不会调用平台模型</span></div>
    <div className="model-check-body">
      <div className="model-check-grid">{button('stream', Send)}{button('vision', Eye)}{button('effort', Gauge)}</div>
      <p className="field-hint">先保存模型地址、模型名和密钥，再运行验证。验证请求可能产生模型服务费用。</p>
    </div>
  </section>;
}
