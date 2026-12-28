import { useEffect, useMemo, useState } from 'react';
import { BookOpenText, FilePlus2, Pencil, Plus, Search, Trash2, X } from 'lucide-react';
import type { KnowledgeInput, KnowledgeItem } from '../../shared/knowledge';
import { useWorkspaceApi } from '../useWorkspace';
import { EmptyState, PageHeading, Spinner } from '../ui';
import { errorMessage, formatDate, useCoachStore } from '../state';
import '../knowledge.css';

const TITLE_MAX = 160;
const BODY_MAX = 20_000;

function previewBody(body: string, query: string): string {
  const compact = body.replace(/\s+/g, ' ').trim();
  if (!query.trim()) return compact.slice(0, 220) + (compact.length > 220 ? '…' : '');
  const index = compact.toLocaleLowerCase().indexOf(query.trim().toLocaleLowerCase());
  if (index < 0) return compact.slice(0, 220) + (compact.length > 220 ? '…' : '');
  const start = Math.max(0, index - 70);
  const text = compact.slice(start, start + 260);
  return `${start ? '…' : ''}${text}${start + text.length < compact.length ? '…' : ''}`;
}

export function KnowledgeView() {
  const coach = useWorkspaceApi();
  const notify = useCoachStore((state) => state.notify);
  const [items, setItems] = useState<KnowledgeItem[]>([]);
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<KnowledgeItem | 'new' | null>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [kind, setKind] = useState<KnowledgeItem['kind']>('document');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);

  async function load() {
    setLoading(true);
    try { setItems(await coach.listKnowledge()); }
    catch (error) { notify(`读取资料失败：${errorMessage(error)}`, true); }
    finally { setLoading(false); }
  }

  useEffect(() => { void load(); }, []);

  const filtered = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) return items;
    return items.filter((item) => `${item.title}\n${item.body}`.toLocaleLowerCase().includes(normalized));
  }, [items, query]);

  function openNew() {
    setTitle(''); setBody(''); setKind('document'); setEditing('new');
  }

  function openEdit(item: KnowledgeItem) {
    setTitle(item.title); setBody(item.body); setKind(item.kind); setEditing(item);
  }

  async function save() {
    if (!title.trim() || !body.trim()) return notify('请填写标题和内容', true);
    if ([...title.trim()].length > TITLE_MAX || [...body.trim()].length > BODY_MAX) {
      return notify(`标题最多 ${TITLE_MAX} 字，内容最多 ${BODY_MAX} 字`, true);
    }
    setBusy(true);
    try {
      const saved = await coach.saveKnowledge({ id: editing !== 'new' && editing ? editing.id : undefined,
        title: title.trim(), body: body.replace(/\r\n?/g, '\n').trim(), kind });
      setItems((current) => [saved, ...current.filter((item) => item.id !== saved.id)]);
      setEditing(null);
      notify('资料已保存');
    } catch (error) { notify(`保存失败：${errorMessage(error)}`, true); }
    finally { setBusy(false); }
  }

  async function remove(item: KnowledgeItem) {
    if (!window.confirm(`确定删除“${item.title}”吗？`)) return;
    setBusy(true);
    try {
      await coach.deleteKnowledge(item.id);
      setItems((current) => current.filter((candidate) => candidate.id !== item.id));
      notify('资料已删除');
    } catch (error) { notify(`删除失败：${errorMessage(error)}`, true); }
    finally { setBusy(false); }
  }

  async function importFiles() {
    setBusy(true);
    try {
      const result = await coach.importKnowledge();
      await load();
      if (result.added) notify(`已导入 ${result.added} 条资料${result.errors.length ? `，${result.errors.length} 个文件失败` : ''}`);
      else if (result.errors.length) notify(result.errors.join('；'), true);
    } catch (error) { notify(`导入失败：${errorMessage(error)}`, true); }
    finally { setBusy(false); }
  }

  return <>
    <PageHeading title="个人知识库" description="整理可主动引用的文档和经历。资料只保存在当前账户的本机资料库，不会自动发送给模型。"
      actions={<div className="heading-actions"><button type="button" className="button secondary" disabled={busy} onClick={() => void importFiles()}><FilePlus2 size={15} />批量导入</button><button type="button" className="button primary" disabled={busy} onClick={openNew}><Plus size={15} />新建资料</button></div>} />
    <div className="knowledge-toolbar">
      <div className="search"><Search size={15} /><input className="search-input" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索标题和内容" aria-label="搜索个人知识库" /></div>
      <span className="muted knowledge-count">{query.trim() ? `${filtered.length} / ${items.length}` : `${items.length} 条资料`}</span>
    </div>
    {loading ? <div className="panel knowledge-loading"><Spinner label="正在读取资料" /></div>
      : filtered.length ? <div className="knowledge-grid">{filtered.map((item) => <article className="panel knowledge-card" key={item.id}>
        <div className="knowledge-card-head"><div><span className={`pill ${item.kind === 'experience' ? 'green' : ''}`}>{item.kind === 'experience' ? '经历' : '文档'}</span><h2>{item.title}</h2></div><span className="subtle knowledge-date">{formatDate(item.updatedAt)}</span></div>
        <p className="knowledge-preview">{previewBody(item.body, query)}</p>
        <div className="knowledge-card-actions"><button type="button" className="button ghost small" disabled={busy} onClick={() => openEdit(item)}><Pencil size={14} />编辑</button><button type="button" className="button ghost small danger-text" disabled={busy} onClick={() => void remove(item)}><Trash2 size={14} />删除</button></div>
      </article>)}</div>
      : <div className="panel"><EmptyState icon={<BookOpenText size={30} />} title={query ? '没有匹配资料' : '还没有个人资料'} description={query ? '换一个关键词试试。' : '可手工记录项目经历，也可批量导入 TXT、MD 或 PDF。'} action={!query ? <button type="button" className="button primary small" disabled={busy} onClick={openNew}><Plus size={14} />新建资料</button> : undefined} /></div>}
    {editing && <div className="modal-backdrop" role="presentation" onClick={() => setEditing(null)}><section className="modal knowledge-editor" role="dialog" aria-modal="true" aria-label={editing === 'new' ? '新建资料' : '编辑资料'} onClick={(event) => event.stopPropagation()}>
      <div className="modal-header"><div><h2>{editing === 'new' ? '新建资料' : '编辑资料'}</h2><p>支持 Markdown 和纯文本，内容仅保存到当前本机账户。</p></div><button type="button" className="button ghost icon-only" aria-label="关闭编辑" onClick={() => setEditing(null)}><X size={17} /></button></div>
      <div className="modal-body knowledge-editor-body"><label className="field"><span>标题</span><input value={title} maxLength={TITLE_MAX} onChange={(event) => setTitle(event.target.value)} placeholder="例如：订单系统项目经历" autoFocus /></label><label className="field"><span>类型</span><select value={kind} onChange={(event) => setKind(event.target.value as KnowledgeItem['kind'])}><option value="document">文档</option><option value="experience">经历</option></select></label><label className="field"><span>内容</span><textarea value={body} maxLength={BODY_MAX} onChange={(event) => setBody(event.target.value)} placeholder="输入可在回答中引用的事实、项目细节或技术文档" rows={14} /><small>{body.length} / {BODY_MAX}</small></label><div className="knowledge-editor-actions"><button type="button" className="button secondary" disabled={busy} onClick={() => setEditing(null)}>取消</button><button type="button" className="button primary" disabled={busy || !title.trim() || !body.trim()} onClick={() => void save()}>{busy ? <Spinner label="保存中" /> : '保存资料'}</button></div></div>
    </section></div>}
  </>;
}
