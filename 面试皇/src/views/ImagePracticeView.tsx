import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ImagePlus, RotateCcw, Send, Square, Trash2, X } from 'lucide-react';
import { useWorkspaceApi } from '../useWorkspace';
import { errorMessage, useCoachStore } from '../state';
import { EmptyState, PageHeading, Spinner } from '../ui';
import '../image-practice.css';

const MAX_IMAGES = 4;
const MAX_TOTAL_JPEG_BYTES = 1_500_000;
const MAX_PROMPT_CHARS = 2_000;
const ACCEPTED_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);

interface SelectedImage {
  id: string;
  file: File;
  url: string;
}

function newId(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function fileAccepted(file: File): boolean {
  if (ACCEPTED_TYPES.has(file.type.toLowerCase())) return true;
  return /\.(?:jpe?g|png|webp)$/i.test(file.name);
}

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`无法读取图片：${file.name}`));
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error(`无法读取图片：${file.name}`));
    reader.readAsDataURL(file);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('图片解码失败，请换一张图片重试'));
    image.src = src;
  });
}

function fit(width: number, height: number, maxDimension: number): { width: number; height: number } {
  const scale = Math.min(1, maxDimension / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Converts selected files to ordered JPEG base64 strings without touching capture devices. */
export async function compressImageFiles(files: File[]): Promise<string[]> {
  if (files.length < 1 || files.length > MAX_IMAGES) throw new Error(`请选择 1 至 ${MAX_IMAGES} 张图片`);
  if (files.some((file) => !fileAccepted(file))) throw new Error('仅支持 JPG、PNG 或 WebP 图片');
  const loaded = await Promise.all(files.map(async (file) => ({ file, image: await loadImage(await readDataUrl(file)) })));
  const attempts = [
    { maxDimension: 2048, quality: .84 }, { maxDimension: 2048, quality: .72 }, { maxDimension: 1800, quality: .64 },
    { maxDimension: 1500, quality: .56 }, { maxDimension: 1200, quality: .46 }, { maxDimension: 960, quality: .38 },
  ];
  for (const attempt of attempts) {
    const encoded = loaded.map(({ image }) => {
      const size = fit(image.naturalWidth || image.width, image.naturalHeight || image.height, attempt.maxDimension);
      const canvas = document.createElement('canvas');
      canvas.width = size.width; canvas.height = size.height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('无法准备图片压缩器');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, size.width, size.height);
      context.drawImage(image, 0, 0, size.width, size.height);
      const dataUrl = canvas.toDataURL('image/jpeg', attempt.quality);
      const comma = dataUrl.indexOf(',');
      if (comma < 0) throw new Error('图片压缩结果无效');
      return dataUrl.slice(comma + 1);
    });
    const bytes = encoded.reduce((total, image) => total + Math.floor(image.length * 3 / 4), 0);
    if (bytes <= MAX_TOTAL_JPEG_BYTES) return encoded;
  }
  throw new Error('图片压缩后仍超过 1.5 MB，请减少图片或降低图片分辨率');
}

export function ImagePracticeView() {
  const coach = useWorkspaceApi();
  const notify = useCoachStore((state) => state.notify);
  const [selected, setSelected] = useState<SelectedImage[]>([]);
  const [prompt, setPrompt] = useState('');
  const [deep, setDeep] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'compressing' | 'submitting' | 'done' | 'error' | 'cancelled'>('idle');
  const [answer, setAnswer] = useState('');
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const requestRef = useRef<string | null>(null);
  const runRef = useRef(0);
  const selectedRef = useRef<SelectedImage[]>([]);

  useEffect(() => { selectedRef.current = selected; }, [selected]);
  useEffect(() => () => {
    runRef.current += 1;
    requestRef.current = null;
    selectedRef.current.forEach((item) => URL.revokeObjectURL(item.url));
  }, []);

  function addFiles(files: FileList | File[]) {
    const candidates = [...files].filter(fileAccepted);
    const available = MAX_IMAGES - selected.length;
    if (candidates.length > available) notify(`最多选择 ${MAX_IMAGES} 张图片，超出的文件未加入`, true);
    const additions = candidates.slice(0, Math.max(0, available)).map((file) => ({ id: newId(), file, url: URL.createObjectURL(file) }));
    setSelected((current) => [...current, ...additions]);
    if (candidates.length !== files.length) notify('仅支持 JPG、PNG 或 WebP 图片', true);
  }

  function remove(id: string) {
    setSelected((current) => {
      const item = current.find((candidate) => candidate.id === id);
      if (item) URL.revokeObjectURL(item.url);
      return current.filter((candidate) => candidate.id !== id);
    });
  }

  function move(index: number, delta: number) {
    const target = index + delta;
    if (target < 0 || target >= selected.length) return;
    setSelected((current) => {
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  async function submit() {
    if (!selected.length) return notify('请先选择至少一张图片', true);
    if ([...prompt].length > MAX_PROMPT_CHARS) return notify(`题目要求不能超过 ${MAX_PROMPT_CHARS} 个字符`, true);
    const run = ++runRef.current;
    const requestId = newId();
    requestRef.current = requestId;
    setError(null); setAnswer(''); setPhase('compressing');
    try {
      const images = await compressImageFiles(selected.map((item) => item.file));
      if (run !== runRef.current) return;
      setPhase('submitting');
      const result = await coach.solveImages({ requestId, images, prompt: prompt.trim(), deep });
      if (run !== runRef.current) return;
      setAnswer(result); setPhase('done'); requestRef.current = null;
    } catch (cause) {
      if (run !== runRef.current) return;
      setError(errorMessage(cause)); setPhase('error'); requestRef.current = null;
    }
  }

  async function stop() {
    runRef.current += 1;
    const requestId = requestRef.current;
    requestRef.current = null;
    if (requestId) await coach.cancelImages(requestId).catch(() => undefined);
    setPhase('cancelled');
  }

  function clearAnswer() {
    setAnswer(''); setError(null); setPhase('idle');
  }

  const busy = phase === 'compressing' || phase === 'submitting';
  return <>
    <PageHeading title="图片练习" description="手动选择练习图片，提交给当前模型进行识题和解析。不会自动截图、录音或采集摄像头。" actions={<button type="button" className="button secondary" disabled={busy || selected.length >= MAX_IMAGES} onClick={() => inputRef.current?.click()}><ImagePlus size={15} />添加图片</button>} />
    <input ref={inputRef} className="image-practice-file-input" type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={(event) => { if (event.target.files) addFiles(event.target.files); event.currentTarget.value = ''; }} />
    <div className="image-practice-layout">
      <section className="panel image-practice-input-panel">
        <div className="panel-head"><div><h2>题目图片</h2><p className="image-practice-help">按当前顺序发送 1 至 {MAX_IMAGES} 张图片。拖放文件到下方区域，或点击添加图片。</p></div><span className="pill">{selected.length} / {MAX_IMAGES}</span></div>
        <div className="image-practice-body">
          <div className={`image-drop-zone ${selected.length ? 'has-images' : ''}`} onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; }} onDrop={(event) => { event.preventDefault(); addFiles(event.dataTransfer.files); }} onClick={() => !selected.length && inputRef.current?.click()} role="button" tabIndex={0} onKeyDown={(event) => { if ((event.key === 'Enter' || event.key === ' ') && !selected.length) inputRef.current?.click(); }}>
            {selected.length ? <div className="image-preview-grid">{selected.map((item, index) => <div className="image-preview-card" key={item.id} onClick={(event) => event.stopPropagation()}><img src={item.url} alt={`练习图片 ${index + 1}`} /><div className="image-preview-footer"><span>第 {index + 1} 张</span><div><button type="button" className="button ghost icon-only small" title="上移" aria-label="上移图片" disabled={index === 0 || busy} onClick={() => move(index, -1)}><ArrowUp size={13} /></button><button type="button" className="button ghost icon-only small" title="下移" aria-label="下移图片" disabled={index === selected.length - 1 || busy} onClick={() => move(index, 1)}><ArrowDown size={13} /></button><button type="button" className="button ghost icon-only small danger-text" title="移除" aria-label="移除图片" disabled={busy} onClick={() => remove(item.id)}><Trash2 size={13} /></button></div></div></div>)}</div> : <EmptyState icon={<ImagePlus size={29} />} title="选择练习图片" description="支持 JPG、PNG、WebP，最多 4 张。" action={<button type="button" className="button primary small" onClick={(event) => { event.stopPropagation(); inputRef.current?.click(); }}><ImagePlus size={14} />选择图片</button>} />}
          </div>
          <label className="field"><span>补充题目要求 <small>可选</small></span><textarea value={prompt} maxLength={MAX_PROMPT_CHARS} onChange={(event) => setPrompt(event.target.value)} placeholder="例如：先给结论，再解释时间复杂度；如果是选择题请说明选项依据。" rows={4} /></label>
          <label className="image-deep-toggle"><input type="checkbox" checked={deep} onChange={(event) => setDeep(event.target.checked)} /><span><strong>详细解析</strong><small>给出更多步骤、边界条件和必要代码</small></span></label>
          <div className="image-disclosure">提交时会把你选中的图片按当前顺序转为 JPEG，并连同补充要求发送给当前设置的模型。平台模型使用练习额度；在线自有模型会先由后端校验练习权限，再直连你已配置的模型。未选择的文件、屏幕内容、麦克风和摄像头不会被采集或发送。图片和题目可能包含个人信息，请确认内容适合发送给该模型服务。</div>
          <div className="image-practice-actions">{busy ? <button type="button" className="button danger" onClick={() => void stop()}><Square size={14} />停止</button> : <button type="button" className="button primary" disabled={!selected.length} onClick={() => void submit()}><Send size={14} />{phase === 'error' ? '重试' : '提交解析'}</button>}{(answer || error || phase === 'cancelled') && !busy && <button type="button" className="button secondary" onClick={clearAnswer}><X size={14} />清空结果</button>}</div>
        </div>
      </section>
      {(answer || error || phase === 'cancelled') && <section className="panel image-answer-panel"><div className="panel-head"><div><h2>解析结果</h2><p>{phase === 'error' ? '请求失败，可检查设置后重试。' : phase === 'cancelled' ? '本次请求已停止。' : '结果来自当前模型，仅供学习核对。'}</p></div><button type="button" className="button ghost icon-only" title="清空结果" aria-label="清空结果" onClick={clearAnswer}><RotateCcw size={15} /></button></div><div className={`image-answer-body ${error ? 'error' : ''}`}>{error || answer || '本次请求已停止。'}</div></section>}
    </div>
  </>;
}
