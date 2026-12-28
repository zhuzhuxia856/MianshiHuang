import { useEffect, useRef, useState } from 'react';
import { Plus, Trash2, WandSparkles } from 'lucide-react';
import type { VocabularyEntry } from '../../shared/vocabulary';
import { correctVocabulary, normalizeVocabulary, VOCABULARY_MAX_ALIASES, VOCABULARY_MAX_ENTRIES, VOCABULARY_MAX_LENGTH } from '../../shared/vocabulary';
import '../vocabulary.css';

export interface VocabularyEditorProps {
  value: VocabularyEntry[];
  onChange: (entries: VocabularyEntry[]) => void;
}

function aliasesText(aliases: string[]): string { return aliases.join('，'); }

function parseAliases(value: string): string[] {
  return value.split(/[，,\n]/).slice(0, VOCABULARY_MAX_ALIASES).map(item => item.slice(0, VOCABULARY_MAX_LENGTH));
}

export function VocabularyEditor({ value, onChange }: VocabularyEditorProps) {
  const [drafts, setDrafts] = useState<VocabularyEntry[]>(() => value.map((entry) => ({ ...entry, aliases: [...entry.aliases] })));
  const sentValue = useRef<string | null>(null);
  const [previewInput, setPreviewInput] = useState('');

  useEffect(() => {
    const serialized = JSON.stringify(value);
    if (sentValue.current === serialized) { sentValue.current = null; return; }
    setDrafts(value.map((entry) => ({ ...entry, aliases: [...entry.aliases] })));
  }, [value]);

  function emit(next: VocabularyEntry[]) {
    const normalized = normalizeVocabulary(next);
    sentValue.current = JSON.stringify(normalized);
    onChange(normalized);
  }

  function update(index: number, patch: Partial<VocabularyEntry>) {
    const next = drafts.map((entry, current) => current === index ? { ...entry, ...patch } : entry);
    setDrafts(next);
    emit(next);
  }

  function add() {
    if (drafts.length >= VOCABULARY_MAX_ENTRIES) return;
    setDrafts((current) => [...current, { term: '', aliases: [] }]);
  }

  function remove(index: number) {
    const next = drafts.filter((_, current) => current !== index);
    setDrafts(next);
    emit(next);
  }

  const normalizedDrafts = normalizeVocabulary(drafts);
  const preview = correctVocabulary(previewInput, normalizedDrafts);

  return <section className="panel vocabulary-editor" aria-label="个人热词表">
    <div className="panel-head"><div><h2>个人热词表</h2><p className="vocabulary-help">只在本机把转写中的别名替换为标准词，不会把热词上传到语音平台，也不会修改原始音频。</p></div><span className="pill">{value.length} / {VOCABULARY_MAX_ENTRIES}</span></div>
    <div className="vocabulary-body">
      {drafts.map((entry, index) => <div className="vocabulary-row" key={index}>
        <div className="vocabulary-field"><label htmlFor={`vocabulary-term-${index}`}>标准词</label><input id={`vocabulary-term-${index}`} value={entry.term} maxLength={VOCABULARY_MAX_LENGTH} onChange={(event) => update(index, { term: event.target.value })} placeholder="例如：Kubernetes" /></div>
        <div className="vocabulary-field vocabulary-alias-field"><label htmlFor={`vocabulary-alias-${index}`}>转写别名 <small>用逗号分隔，最多 {VOCABULARY_MAX_ALIASES} 个</small></label><input id={`vocabulary-alias-${index}`} value={aliasesText(entry.aliases)} maxLength={VOCABULARY_MAX_ALIASES * (VOCABULARY_MAX_LENGTH + 1)} onChange={(event) => update(index, { aliases: parseAliases(event.target.value) })} placeholder="例如：k8s，库伯内提斯" /></div>
        <button type="button" className="button ghost icon-only vocabulary-remove" aria-label={`删除热词 ${entry.term || '未命名'}`} title="删除热词" onClick={() => remove(index)}><Trash2 size={15} /></button>
      </div>)}
      {!drafts.length && <p className="vocabulary-empty">还没有设置热词。标准词会替换对应的转写别名。</p>}
      <button type="button" className="button secondary vocabulary-add" disabled={drafts.length >= VOCABULARY_MAX_ENTRIES} onClick={add}><Plus size={14} />添加热词</button>
      <div className="vocabulary-preview"><div className="vocabulary-preview-heading"><div><h3>测试预览</h3><p>这里只在本机预览替换结果，保存后作用于后续转写文本。</p></div><WandSparkles size={17} /></div><textarea value={previewInput} onChange={(event) => setPreviewInput(event.target.value)} rows={3} placeholder="输入一段转写文本，例如：我用 k8s 部署服务。" /><div className="vocabulary-preview-result" aria-live="polite">{preview || '替换后的文本会显示在这里。'}</div></div>
    </div>
  </section>;
}
