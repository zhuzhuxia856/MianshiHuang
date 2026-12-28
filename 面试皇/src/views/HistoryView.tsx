import { useWorkspaceApi, useWorkspaceAction } from '../useWorkspace';
import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, AudioLines, ChevronDown, Copy, Download, FileText, History, Pencil, Play, Plus, Search, Sparkles, Trash2, X } from 'lucide-react';
import type { AudioRole, Report, SavedAnswer, Session, Utterance } from '../../shared/contracts';
import { errorMessage, formatDate, formatOffset, formatSessionDuration, useCoachStore } from '../state';
import { EmptyState, PageHeading, Spinner } from '../ui';
import './historyReview.css';

function reportLabel(report: Report) {
  return report.source === 'local' ? '本机统计' : report.source === 'model' ? 'AI 复盘' : '复盘报告';
}

function SessionTable({ sessions }: { sessions: Session[] }) {
  const showSession = useWorkspaceAction('showSession');
  const liveId = useCoachStore(state => state.liveSessionId);
  const paused = useCoachStore(state => state.capturePhase === 'paused');
  return <div className="panel">
    {sessions.length ? <table className="list-table"><thead><tr><th>练习</th><th>日期</th><th>时长</th><th>状态</th><th aria-label="操作" /></tr></thead><tbody>
      {sessions.map((session) => <tr key={session.id}>
        <td><div className="cell-title">{session.title}</div><div className="cell-sub">{session.position || '未指定岗位'} · 对话练习</div></td>
        <td>{formatDate(session.startedAt)}</td><td>{session.id === liveId && !paused ? '—' : formatSessionDuration(session)}</td>
        <td><span className={`pill ${session.report?.source === 'local' ? 'orange' : session.report ? 'green' : session.endedAt ? 'orange' : ''}`}>
          {session.id === liveId ? paused ? '已暂停' : '进行中' : session.report ? reportLabel(session.report) : session.endedAt ? session.utterances.length ? '待复盘' : '已保存' : '未结束'}
        </span></td>
        <td><div className="table-actions"><button type="button" className="button secondary small" onClick={() => showSession(session.id)}>查看</button></div></td>
      </tr>)}
    </tbody></table> : <EmptyState icon={<History size={29} />} title="没有符合条件的记录" />}
  </div>;
}

function ReportView({ report }: { report: Report }) {
  const local = report.source === 'local';
  const fillerTotal = Object.values(report.metrics.fillerCounts).reduce((sum, count) => sum + count, 0);
  const metrics = [
    { label: '语速', value: report.metrics.speakingRate || '—', unit: '字/分' },
    { label: '长停顿', value: report.metrics.longPauses, unit: '次' },
    { label: '口头禅', value: fillerTotal, unit: '次' },
    { label: '回答结构', value: report.metrics.structureScore ?? '—', unit: report.metrics.structureScore === null ? '' : '分' },
    { label: '内容覆盖', value: report.metrics.coverageScore ?? '—', unit: report.metrics.coverageScore === null ? '' : '分' },
  ];
  return <>
    <div className="section-heading"><div><h2>{reportLabel(report)}</h2><p>生成于 {formatDate(report.createdAt)}</p></div></div>
    {report.notice && <div className={`callout report-notice ${local ? 'warning' : ''}`} role="status">{report.notice}</div>}
    <div className={`report-grid ${local ? 'report-local' : ''}`}>{(local ? metrics.slice(0, 3) : metrics).map((metric) => <div className="panel metric" key={metric.label}><div className="metric-label">{metric.label}</div><div className="metric-value">{metric.value}<small>{metric.unit}</small></div></div>)}</div>
    <div className="section-heading"><h2>本场总结</h2></div>
    <div className="panel panel-pad"><p className="summary-text">{report.summary || '暂无总结'}</p></div>
    {(!local || report.improvements.length > 0) && <div className={local ? '' : 'report-columns'} style={{ marginTop: 14 }}>
      {!local && <div className="panel panel-pad"><div className="eyebrow">做得较好</div>{report.strengths.length ? <ul className="insight-list">{report.strengths.map((item, index) => <li key={index}>{item}</li>)}</ul> : <p className="muted" style={{ fontSize: 12 }}>转写内容不足以判断</p>}</div>}
      <div className="panel panel-pad"><div className="eyebrow">下次改进</div>{report.improvements.length ? <ul className="insight-list">{report.improvements.map((item, index) => <li key={index}>{item}</li>)}</ul> : <p className="muted" style={{ fontSize: 12 }}>暂无建议</p>}</div>
    </div>}
    {(report.questions.length > 0 || fillerTotal > 0) && <div className="report-columns" style={{ marginTop: 14 }}>
      {report.questions.length > 0 && <div className="panel panel-pad"><div className="eyebrow">本场问题</div><ol className="insight-list">{report.questions.map((item, index) => <li key={index}>{item}</li>)}</ol></div>}
      {fillerTotal > 0 && <div className="panel panel-pad"><div className="eyebrow">口头禅分布</div><div className="row-wrap">{Object.entries(report.metrics.fillerCounts).map(([word, count]) => <span className="pill" key={word}>{word} · {count}</span>)}</div></div>}
    </div>}
  </>;
}

function RecordingPlayer({ session, disabled, open }: {
  session: Session;
  disabled: boolean;
  open: (role: AudioRole, part: number) => void;
}) {
  const [selected, setSelected] = useState<number | null>(null);
  const self = session.recordingParts?.self ?? (session.recordings?.self ? [0] : []);
  const interviewer = session.recordingParts?.interviewer ?? (session.recordings?.interviewer ? [0] : []);
  const parts = Array.from(new Set([...self, ...interviewer])).sort((a, b) => a - b);
  if (!parts.length) return null;
  // Keep the actual file number even if an interrupted restart wrote no audio.
  const part = selected !== null && parts.includes(selected) ? selected : parts[0];
  return <section className="panel history-recordings" aria-label="回听录音">
    <div className="row"><AudioLines size={17} /><strong>回听录音</strong><span>{parts.length} 段</span></div>
    <div className="row-wrap">
      {parts.length > 1 && <select aria-label="选择录音片段" value={part} onChange={(event) => setSelected(Number(event.target.value))}>
        {parts.map((n, i) => <option key={n} value={n}>第 {i + 1} 段</option>)}
      </select>}
      {self.includes(part) && <button type="button" className="button secondary small" onClick={() => open('self', part)} disabled={disabled}><Play size={13} />我的录音</button>}
      {interviewer.includes(part) && <button type="button" className="button secondary small" onClick={() => open('interviewer', part)} disabled={disabled}><Play size={13} />对方录音</button>}
    </div>
  </section>;
}

const answerLabels: Record<SavedAnswer['mode'], string> = {
  standard: '普通回答', resume: '简历回答', 'vision-standard': '截图回答', 'vision-deep': '深度回答',
};

function SavedAnswers({ answers }: { answers: SavedAnswer[] }) {
  const notify = useWorkspaceAction('notify');
  async function copy(answer: SavedAnswer) {
    try { await navigator.clipboard.writeText(answer.text); notify('已复制回答原文'); }
    catch { notify('无法复制，请选中回答后手动复制', true); }
  }
  return <section aria-label="辅助回答记录">
    <div className="section-heading"><div><h2>辅助回答记录</h2><p>保留本场生成的回答原文，修改转写不会改写这里的内容。</p></div><span className="pill">{answers.length} 条</span></div>
    <div className="panel history-answers">{answers.map((answer, index) => <details key={answer.id}>
      <summary><span className="history-answer-index">{String(index + 1).padStart(2, '0')}</span>
        <strong>{answer.question || answerLabels[answer.mode]}</strong>
        <span className="pill">{answerLabels[answer.mode]}</span><ChevronDown size={16} />
      </summary>
      <div className="history-answer-content">
        <div className="space-between"><time>{formatDate(answer.createdAt)}</time>
          <button type="button" className="button ghost small" onClick={() => void copy(answer)}><Copy size={13} />复制原文</button>
        </div>
        <p>{answer.text}</p>
      </div>
    </details>)}</div>
  </section>;
}

function SessionDetail({ session }: { session: Session }) {
  const coach = useWorkspaceApi();
  const setPage = useWorkspaceAction('setPage');
  const upsertSession = useWorkspaceAction('upsertSession');
  const removeSession = useWorkspaceAction('removeSession');
  const notify = useWorkspaceAction('notify');
  const sessionWarning = useCoachStore((state) => state.sessionWarnings[session.id]);
  const live = useCoachStore((state) => state.liveSessionId === session.id);
  const paused = useCoachStore(state => state.capturePhase === 'paused');
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<Utterance | null>(null);
  const [editText, setEditText] = useState('');
  const [adding, setAdding] = useState(false);
  const [newRole, setNewRole] = useState<AudioRole>('self');
  const [newText, setNewText] = useState('');

  async function run(key: string, action: () => Promise<void>) {
    if (busy) return;
    setBusy(key);
    try { await action(); } catch (error) { notify(errorMessage(error), true); } finally { setBusy(null); }
  }

  function generate() {
    void run('report', async () => {
      const report = await coach.generateReport(session.id);
      upsertSession({ ...session, report });
      notify(report.notice ?? (report.source === 'local' ? '已生成本机统计' : '复盘报告已生成'));
    });
  }

  function exportFile(format: 'html' | 'pdf') {
    void run(`export-${format}`, async () => {
      const path = await coach.exportReport({ sessionId: session.id, format });
      if (path) notify(`已导出：${path}`);
    });
  }

  function deleteSession() {
    if (live) return;
    if (!window.confirm(`确定删除“${session.title}”及全部录音、转写、辅助回答和报告吗？此操作无法撤销。`)) return;
    void run('delete', async () => {
      await coach.deleteSession(session.id);
      removeSession(session.id);
      notify('记录已删除');
    });
  }

  function openRecording(role: AudioRole, part: number) {
    void run(`audio-${role}`, async () => { await coach.openRecording({ sessionId: session.id, role, part }); });
  }

  function closeUnfinished() {
    if (live) return;
    void run('finish', async () => {
      upsertSession(await coach.finishSession(session.id));
      notify('会话已结束');
    });
  }

  function editUtterance(item: Utterance) {
    if (live) return;
    setEditing(item);
    setEditText(item.content);
  }

  function saveEdit() {
    if (!editing || !editText.trim()) return;
    void run('edit', async () => {
      await coach.updateUtterance({ id: editing.id, content: editText.trim() });
      const updated = await coach.getSession(session.id);
      if (updated) upsertSession(updated);
      setEditing(null);
      notify('转写已修正，复盘可重新生成');
    });
  }

  function deleteUtterance(item: Utterance) {
    if (live) return;
    if (!window.confirm('确定删除这条转写吗？')) return;
    void run('delete-utterance', async () => {
      await coach.deleteUtterance(item.id);
      const updated = await coach.getSession(session.id);
      if (updated) upsertSession(updated);
      notify('转写已删除，复盘可重新生成');
    });
  }

  function appendManual() {
    if (live) return;
    if (!newText.trim()) return;
    void run('append', async () => {
      const startMs = session.utterances.reduce((latest, item) => Math.max(latest, item.endMs), 0);
      await coach.appendUtterance({ sessionId: session.id, role: newRole, content: newText.trim(), startMs, endMs: startMs });
      const updated = await coach.getSession(session.id);
      if (updated) upsertSession(updated);
      setAdding(false);
      setNewText('');
      notify('转写已补录，复盘可重新生成');
    });
  }

  return <>
    <PageHeading title={session.title} description={`${session.position || '未指定岗位'} · ${formatDate(session.startedAt)} · ${live && !paused ? '进行中' : formatSessionDuration(session)}`} actions={<>
      {live && <button type="button" className="button primary" onClick={() => setPage('session')}>返回练习</button>}
      <button type="button" className="button secondary" onClick={() => useCoachStore.setState({ detailSessionId: null })}><ArrowLeft size={14} />返回列表</button>
      <button type="button" className="button danger icon-only" title={live ? '当前练习尚未结束，不能删除记录' : '删除记录'} aria-label="删除记录" disabled={busy !== null || live} onClick={deleteSession}><Trash2 size={15} /></button>
    </>} />
    {sessionWarning && <div className="callout warning" style={{ marginBottom: 15 }}>{sessionWarning}</div>}
    {!session.endedAt && <div className="callout warning" style={{ marginBottom: 15 }}>
      <span>{live ? paused ? '这场对话练习已暂停，可返回继续或结束练习。' : '练习仍在进行，返回练习后可以暂停或结束。' : '这场练习尚未结束。'}</span>
      {!live && <button type="button" className="button secondary small" disabled={busy !== null} onClick={closeUnfinished}>结束并保存</button>}
    </div>}
    <div className="space-between history-review-actions">
      <div className="row-wrap">
        {session.report && <span className={`pill ${session.report.source === 'local' ? 'orange' : 'green'}`}>{reportLabel(session.report)}</span>}
        <span className="pill">{session.utterances.length} 条转写</span>
        {!!session.answers?.length && <span className="pill">{session.answers.length} 条回答</span>}
      </div>
      <div className="row-wrap">
      {session.report ? <><button type="button" className="button secondary small" disabled={busy !== null} onClick={() => exportFile('pdf')}><Download size={13} />PDF</button><button type="button" className="button secondary small" disabled={busy !== null} onClick={() => exportFile('html')}><FileText size={13} />HTML</button></> : null}
      <button type="button" className="button primary small" disabled={busy !== null || !session.utterances.length || !session.endedAt} onClick={generate}>{busy === 'report' ? <Spinner label="生成中" /> : <><Sparkles size={13} />{session.report?.source === 'local' ? '重试 AI 复盘' : session.report ? '重新生成' : '生成复盘'}</>}</button>
    </div></div>
    {!live && <RecordingPlayer session={session} disabled={busy !== null} open={openRecording} />}
    {session.report ? <ReportView report={session.report} /> : !live && <div className="panel history-report-empty">
      <Sparkles size={17} />
      <span>{session.utterances.length ? '生成复盘后可查看语速、停顿和改进建议。' : '本场暂无转写，可在下方补录文字后生成复盘。'}</span>
    </div>}
    {!!session.answers?.length && <SavedAnswers answers={session.answers} />}
    <div className="section-heading"><h2>完整转写</h2><button type="button" className="button secondary small" disabled={live} onClick={() => setAdding(true)}><Plus size={13} />补录转写</button></div>
    <div className="panel panel-pad">{session.utterances.length ? <div className="timeline">{session.utterances.map((item) => <div className="timeline-row" key={item.id}><time>{formatOffset(item.startMs)}</time><strong>{item.role === 'self' ? '我' : '对方'}</strong><div><p>{item.content}</p><div className="row-wrap" style={{ marginTop: 6 }}><button type="button" className="button ghost icon-only small" title="编辑这条转写" aria-label="编辑这条转写" disabled={busy !== null || live} onClick={() => editUtterance(item)}><Pencil size={13} /></button><button type="button" className="button ghost icon-only small" title="删除这条转写" aria-label="删除这条转写" disabled={busy !== null || live} onClick={() => deleteUtterance(item)}><Trash2 size={13} /></button></div></div></div>)}</div> : <EmptyState icon={<AudioLines size={25} />} title="没有转写内容" />}</div>
    {editing && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setEditing(null); }}><div className="modal" role="dialog" aria-modal="true" aria-labelledby="transcript-dialog-title"><div className="modal-header"><div><h2 id="transcript-dialog-title">修正转写</h2><p>{editing.role === 'self' ? '我' : '对方'} · {formatOffset(editing.startMs)}</p></div><button type="button" className="button ghost icon-only" aria-label="关闭" disabled={busy !== null} onClick={() => setEditing(null)}><X size={16} /></button></div><div className="modal-body"><div className="field"><label htmlFor="transcript-edit">内容</label><textarea id="transcript-edit" autoFocus value={editText} onChange={(event) => setEditText(event.target.value)} /></div><div className="form-actions"><button type="button" className="button secondary" disabled={busy !== null} onClick={() => setEditing(null)}>取消</button><button type="button" className="button primary" disabled={busy !== null || !editText.trim()} onClick={saveEdit}>{busy === 'edit' ? <Spinner label="保存中" /> : '保存修改'}</button></div></div></div></div>}
    {adding && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setAdding(false); }}><div className="modal" role="dialog" aria-modal="true" aria-labelledby="transcript-add-title"><div className="modal-header"><div><h2 id="transcript-add-title">补录转写</h2><p>内容会追加到本场对话。</p></div><button type="button" className="button ghost icon-only" aria-label="关闭" disabled={busy !== null} onClick={() => setAdding(false)}><X size={16} /></button></div><div className="modal-body stack"><div className="field"><label htmlFor="transcript-add-role">说话人</label><select id="transcript-add-role" value={newRole} onChange={(event) => setNewRole(event.target.value as AudioRole)}><option value="self">我</option><option value="interviewer">对方</option></select></div><div className="field"><label htmlFor="transcript-add-text">内容</label><textarea id="transcript-add-text" autoFocus value={newText} onChange={(event) => setNewText(event.target.value)} placeholder="输入遗漏的对话内容" /></div><div className="form-actions"><button type="button" className="button secondary" disabled={busy !== null} onClick={() => setAdding(false)}>取消</button><button type="button" className="button primary" disabled={busy !== null || !newText.trim()} onClick={appendManual}>{busy === 'append' ? <Spinner label="保存中" /> : '添加转写'}</button></div></div></div></div>}
  </>;
}

export function HistoryView() {
  const coach = useWorkspaceApi();
  const sessions = useCoachStore((state) => state.bootstrap!.sessions);
  const detailSessionId = useCoachStore((state) => state.detailSessionId);
  const upsertSession = useWorkspaceAction('upsertSession');
  const notify = useWorkspaceAction('notify');
  const setPage = useWorkspaceAction('setPage');
  const [query, setQuery] = useState('');
  const [loadingDetail, setLoadingDetail] = useState(false);
  const detail = sessions.find((item) => item.id === detailSessionId) || null;
  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return sessions;
    return sessions.filter(item =>
      `${item.title} ${item.position}`.toLowerCase().includes(term) ||
      item.answers?.some(answer => answer.question.toLowerCase().includes(term) || answer.text.toLowerCase().includes(term)) ||
      item.utterances.some(utterance => utterance.content.toLowerCase().includes(term)));
  }, [sessions, query]);

  useEffect(() => {
    if (!detailSessionId || detailSessionId === useCoachStore.getState().liveSessionId) {
      setLoadingDetail(false);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    void coach.getSession(detailSessionId).then((session) => {
      if (!cancelled && session) upsertSession(session);
    }).catch((error) => {
      if (!cancelled) notify(`无法读取会话：${errorMessage(error)}`, true);
    }).finally(() => { if (!cancelled) setLoadingDetail(false); });
    return () => { cancelled = true; };
  }, [detailSessionId]);

  if (detailSessionId) return loadingDetail && !detail ? <div className="loading-state"><Spinner /></div> : detail ? <SessionDetail key={detail.id} session={detail} /> : <div className="panel"><EmptyState icon={<History size={28} />} title="记录不存在" action={<button type="button" className="button secondary small" onClick={() => useCoachStore.setState({ detailSessionId: null })}>返回列表</button>} /></div>;
  return <>
    <PageHeading title="历史与复盘" description="查阅对话练习的录音、转写、辅助回答与复盘。AI 模拟面试记录在「模拟面试」中查看。" actions={<button type="button" className="button primary" onClick={() => setPage('session')}>前往对话练习</button>} />
    <div className="toolbar"><div className="search"><Search size={15} /><input className="search-input" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索名称、岗位、转写或回答" aria-label="搜索练习" /></div><span className="muted" style={{ fontSize: 12 }}>共 {filtered.length} 条</span></div>
    {sessions.length ? <SessionTable sessions={filtered} /> : <div className="panel"><EmptyState icon={<History size={29} />} title="还没有练习记录" description="新建一次练习，录音和复盘会在这里长期保存。" action={<button type="button" className="button primary small" onClick={() => setPage('session')}>开始练习</button>} /></div>}
  </>;
}
