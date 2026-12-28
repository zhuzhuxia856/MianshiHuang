import { useWorkspaceApi, useWorkspaceAction } from '../useWorkspace';
import { useState } from 'react';
import { BookOpenText, FilePlus2, FileText, Pencil, Plus, Search, Sparkles, StickyNote, Trash2, X } from 'lucide-react';
import type { Card } from '../../shared/contracts';
import { errorMessage, formatDate, useCoachStore } from '../state';
import { EmptyState, PageHeading, Spinner } from '../ui';

export function ResumeView() {
  const coach = useWorkspaceApi();
  const bootstrap = useCoachStore((state) => state.bootstrap)!;
  const setResume = useWorkspaceAction('setResume');
  const setPage = useWorkspaceAction('setPage');
  const notify = useWorkspaceAction('notify');
  const [busy, setBusy] = useState(false);

  async function importResume() {
    setBusy(true);
    try {
      const imported = await coach.importResume();
      if (imported) {
        setResume(imported);
        notify('简历已导入');
      }
    } catch (error) {
      notify(`导入失败：${errorMessage(error)}`, true);
    } finally {
      setBusy(false);
    }
  }

  const resume = bootstrap.resume;
  return <>
    <PageHeading title="简历档案" description="导入 PDF 简历，用于生成更贴近经历的练习题。" actions={<button type="button" className="button primary" disabled={busy} onClick={() => void importResume()}>{busy ? <Spinner label="正在解析" /> : <><FilePlus2 size={15} />{resume ? '更新简历' : '导入 PDF'}</>}</button>} />
    {resume ? <div className="split-layout">
      <section className="panel"><div className="panel-head"><h2>简历内容</h2><span className="pill">文本预览</span></div><div className="resume-preview">{resume.text || '未提取到文字，请确认 PDF 中的内容可以复制。'}</div></section>
      <aside className="stack"><section className="panel panel-pad"><div className="eyebrow">当前文件</div><strong style={{ fontSize: 13, overflowWrap: 'anywhere' }}>{resume.filename}</strong><p className="muted" style={{ fontSize: 11, lineHeight: 1.7 }}>导入时间：{formatDate(resume.importedAt)}</p></section>
        <section className="panel panel-pad"><div className="eyebrow">技能关键词</div>{resume.profile.skills.length ? <div className="row-wrap">{resume.profile.skills.map((skill, index) => <span className="pill green" key={`${skill}-${index}`}>{skill}</span>)}</div> : <p className="muted" style={{ fontSize: 12 }}>暂未识别</p>}</section>
        <section className="panel panel-pad"><div className="eyebrow">项目与经历</div>{resume.profile.projects.length + resume.profile.experience.length ? <ul className="insight-list">{[...resume.profile.projects, ...resume.profile.experience].map((item, index) => <li key={index}>{item}</li>)}</ul> : <p className="muted" style={{ fontSize: 12 }}>暂未识别</p>}</section>
        <section className="panel panel-pad"><div className="eyebrow">下一步</div><p className="muted" style={{ fontSize: 12, lineHeight: 1.7 }}>结合目标岗位与简历经历，生成模拟面试问题。</p><button type="button" className="button secondary" onClick={() => setPage('questions')}><BookOpenText size={14} />生成练习题</button></section></aside>
    </div> : <div className="panel"><EmptyState icon={<FileText size={30} />} title="还没有导入简历" description="选择一份可复制文字的 PDF，生成题目时会参考其中的技能与经历。" action={<button type="button" className="button primary small" onClick={() => void importResume()} disabled={busy}>导入 PDF</button>} /></div>}
  </>;
}

import { importQuestionLines } from '../practice/importQuestions';

export function QuestionsView() {
  const [draft, setDraft] = useState('');
  const [importing, setImporting] = useState(false);
  const draftQuestions = importQuestionLines(draft);
  async function importSet() {
    if (busy || !position.trim() || !draftQuestions.length) return;
    if (draftQuestions.length > 80 || draftQuestions.some(q => q.length > 1000)) return notify('每次最多导入 80 题，每题不超过 1000 字。', true);
    setBusy(true);
    try {
      const created = await coach.importQuestions({ position: position.trim(), questions: draftQuestions });
      setQuestionSets(await coach.listQuestionSets());
      setSelectedId(created.id); setQuery(''); setImporting(false); setDraft('');
      notify(`已导入 ${created.questions.length} 道题，可在 AI 模拟面试中选用`);
    } catch (error) { notify(errorMessage(error), true); }
    finally { setBusy(false); }
  }
  const coach = useWorkspaceApi();
  const bootstrap = useCoachStore((state) => state.bootstrap)!;
  const questionSets = bootstrap.questionSets;
  const setQuestionSets = useWorkspaceAction('setQuestionSets');
  const notify = useWorkspaceAction('notify');
  const setPage = useWorkspaceAction('setPage');
  const [position, setPosition] = useState(bootstrap.settings.position);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedSet = questionSets.find((set) => set.id === selectedId) || questionSets[0] || null;
  const questions = selectedSet?.questions || [];
  const filtered = questions.filter((item) => `${item.question} ${item.category} ${item.followUps.join(' ')}`.toLowerCase().includes(query.trim().toLowerCase()));

  async function generate() {
    if (!position.trim()) return notify('请先输入目标岗位', true);
    setBusy(true);
    try {
      await coach.generateQuestions({ position: position.trim() });
      const sets = await coach.listQuestionSets();
      setQuestionSets(sets);
      setSelectedId(sets[0]?.id || null);
      setQuery('');
      notify('练习题已生成');
    } catch (error) {
      notify(`生成失败：${errorMessage(error)}`, true);
    } finally {
      setBusy(false);
    }
  }

  async function removeSet() {
    if (!selectedSet || !window.confirm(`确定删除 ${selectedSet.position} 的这组练习题吗？`)) return;
    setBusy(true);
    try {
      await coach.deleteQuestionSet(selectedSet.id);
      const sets = await coach.listQuestionSets();
      setQuestionSets(sets);
      setSelectedId(sets[0]?.id || null);
      notify('题集已删除');
    } catch (error) {
      notify(`删除失败：${errorMessage(error)}`, true);
    } finally {
      setBusy(false);
    }
  }

  return <>
    <PageHeading title="练习题库" description="围绕目标岗位和简历经历准备问题与追问。" actions={<button type="button" className="button secondary" onClick={() => setPage('mock')}><Plus size={14} />去模拟面试选题</button>} />
    <div className="panel panel-pad" style={{ marginBottom: 20 }}><div className="form-grid" style={{ alignItems: 'end' }}><div className="field"><label htmlFor="question-position">目标岗位</label><input id="question-position" value={position} onChange={(event) => setPosition(event.target.value)} placeholder="例如：Java 后端工程师" maxLength={120} /></div><div className="row-wrap"><button type="button" className="button primary" disabled={busy || !position.trim()} onClick={() => void generate()}>{busy ? <Spinner label="正在生成题目" /> : <><Sparkles size={14} />生成题目</>}</button><button type="button" className="button secondary" onClick={()=>setImporting(!importing)} disabled={busy}>{importing ? '收起导入' : '导入面经'}</button><span className="muted" style={{ fontSize: 11 }}>{bootstrap.resume ? '已参考导入的简历' : '未导入简历，按岗位生成'}</span></div></div></div>
    {importing && <section className="panel panel-pad stack" style={{marginBottom:20}}>
      <div className="field">
        <label htmlFor="question-upload">从本机读取 UTF-8 文件，或直接粘贴问题</label>
        <input id="question-upload" type="file" accept=".txt,.md,.markdown" disabled={busy} onChange={async event=>{
          const file=event.target.files?.[0]; event.target.value='';
          if (!file) return;
          if (file.size > 512000 || !/\.(md|markdown|txt)$/i.test(file.name)) return notify('请选择小于 500 KB 的 TXT 或 Markdown 文件。', true);
          try { setDraft(await file.text()); } catch { notify('无法读取文件',true); }
        }}/>
      </div>
      <div className="field"><label htmlFor="question-paste">每行一道题，保存前可在此删去答案和多余文字</label>
        <textarea id="question-paste" rows={6} value={draft} onChange={event=>setDraft(event.target.value)} placeholder="1. 如何确定一次线上请求变慢的根因？" />
        <span className="field-hint">去除空行、序号和重复题后共 {draftQuestions.length} 题。仅保存在本机，每组限 80 题，每题最多 1000 字。</span>
      </div>
      <div><button className="button primary" disabled={busy || !draftQuestions.length || !position.trim()} onClick={()=>void importSet()}>保存到题库</button>
        {!position.trim() && <small className="muted"> 请先填写目标岗位</small>}</div>
    </section>}
    {questionSets.length > 0 && <div className="toolbar"><div className="row-wrap" style={{ flex: 1 }}><div className="field" style={{ minWidth: 205, maxWidth: 330, flex: 1 }}><label htmlFor="question-set">已保存题集</label><select id="question-set" value={selectedSet?.id || ''} onChange={(event) => { setSelectedId(event.target.value); setQuery(''); }}>{questionSets.map((set) => <option value={set.id} key={set.id}>{set.position} · {formatDate(set.createdAt)}</option>)}</select></div><button type="button" className="button danger icon-only" style={{ alignSelf: 'end' }} title="删除题集" aria-label="删除题集" disabled={busy} onClick={() => void removeSet()}><Trash2 size={14} /></button></div><span className="muted" style={{ fontSize: 12 }}>{questionSets.length} 组题集</span></div>}
    {questions.length > 0 && <div className="toolbar"><div className="search"><Search size={15} /><input className="search-input" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="筛选问题" aria-label="筛选问题" /></div><span className="muted" style={{ fontSize: 12 }}>{filtered.length} / {questions.length} 题</span></div>}
    {questions.length ? <div className="question-list">{filtered.length ? filtered.map((item, index) => <div className="question-item" key={item.id}><span className="question-index">{String(index + 1).padStart(2, '0')}</span><div className="question-body"><span className="pill" style={{ marginBottom: 7 }}>{item.category}</span><h3>{item.question}</h3>{item.followUps.length > 0 && <details><summary>查看 {item.followUps.length} 个追问</summary><ul>{item.followUps.map((followUp, i) => <li key={i}>{followUp}</li>)}</ul></details>}</div></div>) : <div className="panel"><EmptyState icon={<Search size={27} />} title="没有匹配的问题" /></div>}</div> : <div className="panel"><EmptyState icon={<BookOpenText size={29} />} title="还没有生成题目" description="输入岗位并生成一组针对性练习题。" action={<button type="button" className="button primary small" onClick={() => void generate()} disabled={busy || !position.trim()}>生成题目</button>} /></div>}
  </>;
}

export function CardsView() {
  const coach = useWorkspaceApi();
  const cards = useCoachStore((state) => state.bootstrap!.cards);
  const upsertCard = useWorkspaceAction('upsertCard');
  const removeCard = useWorkspaceAction('removeCard');
  const notify = useWorkspaceAction('notify');
  const [editing, setEditing] = useState<Card | 'new' | null>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const filtered = cards.filter((item) => `${item.title} ${item.body}`.toLowerCase().includes(query.trim().toLowerCase()));

  function edit(card: Card | 'new') {
    setEditing(card);
    setTitle(card === 'new' ? '' : card.title);
    setBody(card === 'new' ? '' : card.body);
  }

  async function save() {
    if (!title.trim() || !body.trim()) return notify('请填写标题和内容', true);
    setBusy(true);
    try {
      const card = await coach.saveCard({ id: editing && editing !== 'new' ? editing.id : undefined, title: title.trim(), body: body.trim() });
      upsertCard(card);
      setEditing(null);
      notify('卡片已保存');
    } catch (error) {
      notify(`保存失败：${errorMessage(error)}`, true);
    } finally {
      setBusy(false);
    }
  }

  async function remove(card: Card) {
    if (!window.confirm(`确定删除“${card.title}”吗？`)) return;
    setBusy(true);
    try {
      await coach.deleteCard(card.id);
      removeCard(card.id);
      notify('卡片已删除');
    } catch (error) {
      notify(`删除失败：${errorMessage(error)}`, true);
    } finally {
      setBusy(false);
    }
  }

  async function openTeleprompter() {
    try { await coach.openTeleprompter(); } catch (error) { notify(errorMessage(error), true); }
  }

  return <>
    <PageHeading title="要点卡片" description="保存回答提纲，在练习时随时打开独立窗口。" actions={<><button type="button" className="button secondary" onClick={() => void openTeleprompter()}><StickyNote size={14} />打开提词窗口</button><button type="button" className="button primary" onClick={() => edit('new')}><Plus size={15} />新建卡片</button></>} />
    {cards.length > 0 && <div className="toolbar"><div className="search"><Search size={15} /><input className="search-input" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索卡片" aria-label="搜索卡片" /></div><span className="muted" style={{ fontSize: 12 }}>共 {cards.length} 张</span></div>}
    {cards.length ? <div className="card-list" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 290px), 1fr))', alignItems: 'start' }}>{filtered.length ? filtered.map((card) => <article className="note-card" key={card.id} style={{ minHeight: 140, display: 'flex', flexDirection: 'column' }}><div className="space-between"><h3>{card.title}</h3><span className="subtle" style={{ fontSize: 10 }}>{formatDate(card.updatedAt)}</span></div><p style={{ flex: 1, maxHeight: 100, overflow: 'hidden' }}>{card.body}</p><div className="note-card-actions"><button type="button" className="button ghost icon-only small" title="编辑卡片" aria-label={`编辑${card.title}`} onClick={() => edit(card)}><Pencil size={14} /></button><button type="button" className="button ghost icon-only small" title="删除卡片" aria-label={`删除${card.title}`} disabled={busy} onClick={() => void remove(card)}><Trash2 size={14} /></button></div></article>) : <div className="panel"><EmptyState icon={<Search size={27} />} title="没有匹配的卡片" /></div>}</div> : <div className="panel"><EmptyState icon={<StickyNote size={30} />} title="还没有要点卡片" description="把常见问题的回答结构、项目亮点和反问清单记在这里。" action={<button type="button" className="button primary small" onClick={() => edit('new')}>新建卡片</button>} /></div>}
    {editing && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setEditing(null); }}><div className="modal" role="dialog" aria-modal="true" aria-labelledby="card-dialog-title"><div className="modal-header"><div><h2 id="card-dialog-title">{editing === 'new' ? '新建卡片' : '编辑卡片'}</h2><p>整理成练习时一眼能看到的要点。</p></div><button type="button" className="button ghost icon-only" aria-label="关闭" disabled={busy} onClick={() => setEditing(null)}><X size={16} /></button></div><div className="modal-body stack"><div className="field"><label htmlFor="card-title">标题</label><input id="card-title" autoFocus value={title} maxLength={80} onChange={(event) => setTitle(event.target.value)} placeholder="例如：项目经历 STAR" /></div><div className="field"><label htmlFor="card-body">内容</label><textarea id="card-body" value={body} onChange={(event) => setBody(event.target.value)} style={{ minHeight: 170 }} placeholder="写下你想记住的关键词和回答提纲" /></div><div className="form-actions"><button type="button" className="button secondary" disabled={busy} onClick={() => setEditing(null)}>取消</button><button type="button" className="button primary" disabled={busy || !title.trim() || !body.trim()} onClick={() => void save()}>{busy ? <Spinner label="保存中" /> : '保存卡片'}</button></div></div></div></div>}
  </>;
}
