import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft, CheckCircle2, CircleAlert, Clock3, Headphones, Mic2, Pause, Play, RotateCcw,
  Send, SkipForward, Sparkles, Trash2, Volume2, VolumeX,
} from 'lucide-react';
import type { Question, QuestionSet } from '../../shared/contracts';
import type { MockConfig, MockRun, MockTurn } from '../../shared/mock';
import { useWorkspaceApi } from '../useWorkspace';
import { errorMessage, useCoachStore } from '../state';
import { EmptyState, PageHeading, Spinner } from '../ui';
import { MockVoice } from './MockVoice';
import {
  DEFAULT_MOCK_CONFIG, MOCK_DIFFICULTIES, MOCK_STYLES, answeredMockTurns, currentMockTurn,
  formatMockScore, getMockDraft, mockDuration, mockProgress, replaceMockRun, retryConfigForQuestions,
  setMockDraft, weakMockQuestions,
} from '../mockInterview';
import '../mockInterview.css';

type MockViewPhase = 'setup' | 'active' | 'review';
type BusyAction = 'load' | 'start' | 'submit' | 'finish' | 'delete' | null;

const difficultyLabels: Record<MockConfig['difficulty'], string> = { basic: '基础', standard: '标准', challenge: '挑战' };
const styleLabels: Record<MockConfig['style'], string> = { friendly: '鼓励型', formal: '专业型', strict: '严格型' };

function uniqueQuestions(sets: QuestionSet[]): Question[] {
  const seen = new Set<string>();
  const result: Question[] = [];
  for (const item of sets.flatMap((set) => set.questions)) {
    const question = item.question.trim();
    if (!question || seen.has(question)) continue;
    seen.add(question);
    result.push({ ...item, question });
  }
  return result;
}

function sourceLabel(turn: MockTurn): string {
  if (turn.source === 'selected') return '已选题目';
  if (turn.source === 'local') return '本机题目';
  return '模型出题';
}

function feedbackSourceLabel(turn: MockTurn): string {
  if (turn.feedbackSource === 'model') return '模型反馈';
  if (turn.feedbackSource === 'local') return '基础反馈';
  return turn.source === 'model' ? '模型反馈' : '基础反馈';
}

function averageScore(run: MockRun): number | null {
  const scores = answeredMockTurns(run).map((turn) => turn.score).filter((score): score is number => typeof score === 'number' && Number.isFinite(score));
  return scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : null;
}

function answerPreview(turn: MockTurn): string {
  if (turn.skipped) return '已跳过本题';
  if (!turn.answer?.trim()) return '未记录回答';
  return turn.answer.trim();
}

function RunStatus({ run }: { run: MockRun }) {
  return <span className={`pill ${run.endedAt ? 'green' : 'orange'}`}>{run.endedAt ? '已完成' : '进行中'}</span>;
}

function TurnReport({ turn, index }: { turn: MockTurn; index: number }) {
  return <article className="panel mock-report-item">
    <div className="mock-report-item-header">
      <div><span className="mock-question-source">{turn.followUp ? '追问' : `第 ${index + 1} 题`} · {sourceLabel(turn)}</span><strong>{turn.question}</strong></div>
      <div className="row-wrap"><span className={`pill ${turn.score === null ? '' : turn.score < 70 ? 'red' : 'green'}`}>{formatMockScore(turn.score)}</span><span className="pill">{feedbackSourceLabel(turn)}</span></div>
    </div>
    <p className="mock-report-answer">{answerPreview(turn)}</p>
    {turn.feedback && <div className="callout"><CheckCircle2 size={15} /><span>{turn.feedback}</span></div>}
    {turn.reference && <p className="field-hint">参考思路：{turn.reference}</p>}
  </article>;
}

export function MockInterviewView() {
  const coach = useWorkspaceApi();
  const bootstrap = useCoachStore((state) => state.bootstrap);
  const workspaceEpoch = useCoachStore((state) => state.workspaceEpoch);
  const liveSessionId = useCoachStore((state) => state.liveSessionId);
  const draft = useMemo(() => getMockDraft(workspaceEpoch), [workspaceEpoch]);
  const [runs, setRuns] = useState<MockRun[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(true);
  const [activeRun, setActiveRun] = useState<MockRun | null>(null);
  const [phase, setPhase] = useState<MockViewPhase>('setup');
  const [config, setConfig] = useState<MockConfig>(() => draft?.config ?? ({ ...DEFAULT_MOCK_CONFIG, position: bootstrap?.settings.position ?? '' }));
  const [selectedSetId, setSelectedSetId] = useState(() => draft?.selectedSetId ?? '');
  const [selectedQuestions, setSelectedQuestions] = useState<string[]>(() => draft?.selectedQuestions ?? []);
  const [answer, setAnswer] = useState(() => draft?.answer ?? '');
  const [paused, setPaused] = useState(false);
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState<BusyAction>(null);
  const [error, setError] = useState<string | null>(null);
  const [autoRead, setAutoRead] = useState(false);
  const [speechRate, setSpeechRate] = useState(1);
  const [speechVoice, setSpeechVoice] = useState('');
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const spokenQuestionRef = useRef('');
  const draftRestoredRef = useRef(false);
  const questionRef = useRef<HTMLHeadingElement>(null);
  const answerRef = useRef<HTMLTextAreaElement>(null);

  const questionSets = bootstrap?.questionSets ?? [];
  const selectedSet = questionSets.find((set) => set.id === selectedSetId) ?? null;
  const questionChoices = useMemo(() => uniqueQuestions(selectedSet ? [selectedSet] : questionSets), [questionSets, selectedSet]);
  const current = currentMockTurn(activeRun);
  const progress = mockProgress(activeRun);
  const weakQuestions = useMemo(() => weakMockQuestions(activeRun), [activeRun]);
  const currentQuestionKey = activeRun && current ? `${activeRun.id}:${current.index}:${current.turn.question}` : '';
  const speechSupported = typeof window !== 'undefined' && 'speechSynthesis' in window;

  const stopSpeech = useCallback(() => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) window.speechSynthesis.cancel();
  }, []);

  const speakQuestion = useCallback((question: string) => {
    if (!question.trim() || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    stopSpeech();
    const utterance = new SpeechSynthesisUtterance(question);
    utterance.rate = speechRate;
    const selected = voices.find((voice) => voice.voiceURI === speechVoice);
    if (selected) utterance.voice = selected;
    window.speechSynthesis.speak(utterance);
  }, [speechRate, speechVoice, stopSpeech, voices]);

  useEffect(() => {
    if (!speechSupported) return undefined;
    const synth = window.speechSynthesis;
    const refresh = () => setVoices(synth.getVoices());
    refresh();
    synth.addEventListener('voiceschanged', refresh);
    return () => synth.removeEventListener('voiceschanged', refresh);
  }, [speechSupported]);

  useEffect(() => () => stopSpeech(), [stopSpeech]);

  useEffect(() => {
    if (!autoRead || phase !== 'active' || paused || recording || busy || !current || !currentQuestionKey) return;
    if (spokenQuestionRef.current === currentQuestionKey) return;
    spokenQuestionRef.current = currentQuestionKey;
    speakQuestion(current.turn.question);
  }, [autoRead, busy, current, currentQuestionKey, paused, phase, recording, speakQuestion]);

  useEffect(() => {
    if (phase === 'active') questionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [activeRun?.id, currentQuestionKey, phase]);

  const loadRuns = useCallback(async () => {
    setLoadingRuns(true);
    try {
      const loaded = await coach.listMocks();
      setRuns([...loaded].sort((a, b) => b.startedAt - a.startedAt));
      if (!draftRestoredRef.current && draft?.activeRunId) {
        const restored = loaded.find((run) => run.id === draft.activeRunId);
        if (restored) {
          setActiveRun(restored);
          setPhase(restored.endedAt ? 'review' : 'active');
          setAnswer(draft.answer);
        }
      }
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoadingRuns(false);
      draftRestoredRef.current = true;
    }
  }, [coach, draft]);

  useEffect(() => { void loadRuns(); }, [loadRuns]);

  useEffect(() => {
    if (selectedSetId && !selectedSet) setSelectedSetId(questionSets[0]?.id ?? '');
  }, [questionSets, selectedSet, selectedSetId]);

  useEffect(() => {
    setSelectedQuestions((currentQuestions) => currentQuestions.slice(0, config.count));
  }, [config.count]);

  useEffect(() => {
    if (!draftRestoredRef.current) return;
    setMockDraft(workspaceEpoch, { config, selectedSetId, selectedQuestions, answer, activeRunId: activeRun?.id ?? null });
  }, [activeRun?.id, answer, config, selectedQuestions, selectedSetId, workspaceEpoch]);

  function updateConfig<K extends keyof MockConfig>(key: K, value: MockConfig[K]) {
    setConfig((currentConfig) => ({ ...currentConfig, [key]: value }));
  }

  function toggleQuestion(question: string) {
    if (Array.from(question).length > 1000) {
      setError('所选题目超过 1000 字，无法加入本场练习');
      return;
    }
    setSelectedQuestions((currentQuestions) => currentQuestions.includes(question)
      ? currentQuestions.filter((item) => item !== question)
      : currentQuestions.length >= config.count ? currentQuestions : [...currentQuestions, question]);
  }

  function openRun(run: MockRun) {
    stopSpeech();
    setActiveRun(run);
    setAnswer('');
    setPaused(false);
    setError(null);
    setPhase(run.endedAt ? 'review' : 'active');
  }

  function leaveRun() {
    stopSpeech();
    setActiveRun(null);
    setPaused(false);
    setAnswer('');
    setPhase('setup');
    setError(null);
  }

  async function startWithConfig(nextConfig: MockConfig) {
    const position = nextConfig.position.trim();
    if (!position) {
      setError('请先填写目标岗位');
      return;
    }
    setBusy('start');
    setError(null);
    try {
      const created = await coach.startMock({
        ...nextConfig,
        position,
        company: nextConfig.company.trim(),
        requirements: nextConfig.requirements.trim(),
        count: Math.max(1, Math.min(8, Math.round(nextConfig.count))),
        questions: nextConfig.questions.filter((question) => Array.from(question.trim()).length <= 1000).slice(0, Math.max(1, Math.min(8, Math.round(nextConfig.count)))),
      });
      setRuns((currentRuns) => replaceMockRun(currentRuns, created));
      setActiveRun(created);
      setAnswer('');
      setPaused(false);
      setPhase(created.endedAt ? 'review' : 'active');
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  function start() {
    void startWithConfig({ ...config, questions: selectedQuestions.slice(0, config.count) });
  }

  async function submit(skip: boolean) {
    if (!activeRun || phase !== 'active' || paused || busy || recording) return;
    const turn = currentMockTurn(activeRun);
    if (!turn) return;
    const text = answer.trim();
    if (!skip && !text) {
      setError('请先输入回答，或选择跳过本题');
      return;
    }
    setBusy('submit');
    setError(null);
    stopSpeech();
    try {
      const next = await coach.submitMock({ id: activeRun.id, index: turn.index, answer: text, skip });
      setRuns((currentRuns) => replaceMockRun(currentRuns, next));
      setActiveRun(next);
      setAnswer('');
      setPaused(false);
      setPhase(next.endedAt ? 'review' : 'active');
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  async function finish() {
    if (!activeRun || recording || busy || activeRun.endedAt) return;
    if (answer.trim() && !window.confirm('这题还有未提交的回答。结束后将丢弃草稿，确认结束吗？')) return;
    setBusy('finish');
    setError(null);
    stopSpeech();
    try {
      const next = await coach.finishMock(activeRun.id);
      setRuns((currentRuns) => replaceMockRun(currentRuns, next));
      setActiveRun(next);
      setPhase('review');
      setPaused(false);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  async function removeRun(run: MockRun) {
    if (!window.confirm(`确定删除这场${run.endedAt ? '复盘' : '未完成练习'}吗？`)) return;
    setBusy('delete');
    setError(null);
    try {
      await coach.deleteMock(run.id);
      setRuns((currentRuns) => currentRuns.filter((item) => item.id !== run.id));
      if (activeRun?.id === run.id) leaveRun();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  function retry(run: MockRun, questions: string[]) {
    if (!questions.length) {
      setError('这场练习没有可重练的低分题。未评分题目不会被当作低分。');
      return;
    }
    setConfig(retryConfigForQuestions(run, questions));
    setSelectedQuestions(questions.slice(0, run.config.count));
    void startWithConfig(retryConfigForQuestions(run, questions));
  }

  const renderRunList = () => <div className="mock-run-list">
    {loadingRuns ? <Spinner label="正在加载练习记录" /> : runs.length ? runs.map((run) => {
      const score = averageScore(run);
      return <article className={`mock-run-card ${activeRun?.id === run.id ? 'active' : ''}`} key={run.id}>
        <div className="mock-run-card-header"><div><strong>{run.config.position}{run.config.company ? ` · ${run.config.company}` : ''}</strong><small>{new Date(run.startedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</small></div><RunStatus run={run} /></div>
        <div className="mock-status-row"><span>{difficultyLabels[run.config.difficulty]}</span><span>·</span><span>{styleLabels[run.config.style]}</span><span>·</span><span>{run.turns.length} 轮</span>{score !== null && <><span>·</span><span>平均 {Math.round(score)} 分</span></>}</div>
        {run.warning && <p>{run.warning}</p>}
        <div className="mock-run-card-actions"><button type="button" className="button secondary small" onClick={() => openRun(run)}>{run.endedAt ? '查看报告' : '继续练习'}</button>{run.endedAt && weakMockQuestions(run).length > 0 && <button type="button" className="button secondary small" onClick={() => retry(run, weakMockQuestions(run))}><RotateCcw size={13} />重练低分题</button>}<button type="button" className="button ghost icon-only small" aria-label="删除练习" title="删除练习" disabled={busy !== null} onClick={() => void removeRun(run)}><Trash2 size={13} /></button></div>
      </article>;
    }) : <div className="mock-empty-inline">还没有模拟面试记录</div>}
  </div>;

  const renderSetup = () => <>
    <PageHeading title="AI 模拟面试" description="选择岗位和练习方式，逐题作答并获得即时反馈。练习会自动保存，稍后可以继续。" actions={<span className="pill"><Sparkles size={13} />分步练习</span>} />
    <div className="mock-setup-grid">
      <section className="panel mock-setup-panel">
        <div className="mock-kicker">准备一场新的练习</div><h2>设置面试场景</h2><p className="mock-panel-intro">你可以从题库挑选题目，也可以让系统按岗位生成。模型没有返回分数时，页面会如实显示未评分。</p>
        <div className="mock-form-section"><div className="form-grid"><div className="field"><label htmlFor="mock-position">目标岗位 <span aria-hidden="true">*</span></label><input id="mock-position" value={config.position} maxLength={120} onChange={(event) => updateConfig('position', event.target.value)} placeholder="例如：Java 后端工程师" /></div><div className="field"><label htmlFor="mock-company">公司（可选）</label><input id="mock-company" value={config.company} maxLength={120} onChange={(event) => updateConfig('company', event.target.value)} placeholder="例如：某科技公司" /></div></div><div className="field"><label htmlFor="mock-requirements">岗位要求与补充背景</label><textarea id="mock-requirements" value={config.requirements} maxLength={4000} onChange={(event) => updateConfig('requirements', event.target.value)} placeholder="粘贴职位描述，或写下希望重点练习的能力" /><span className="field-hint">最多 4000 字，会随本场练习发送给模型。</span></div></div>
        <div className="mock-form-section"><div className="mock-form-section-title"><strong>练习难度</strong><span>主问题数量 {config.count} 题</span></div><div className="mock-option-grid">{MOCK_DIFFICULTIES.map((item) => <button type="button" className={`mock-option-card ${config.difficulty === item.value ? 'selected' : ''}`} key={item.value} onClick={() => updateConfig('difficulty', item.value)}><strong>{item.label}</strong><span>{item.description}</span></button>)}</div><div className="field"><label htmlFor="mock-count">主问题数量</label><select id="mock-count" value={config.count} onChange={(event) => updateConfig('count', Number(event.target.value))}>{Array.from({ length: 8 }, (_, index) => index + 1).map((value) => <option value={value} key={value}>{value} 题</option>)}</select></div></div>
        <div className="mock-form-section"><div className="mock-form-section-title"><strong>面试风格</strong><span>每题最多一轮追问</span></div><div className="mock-option-grid">{MOCK_STYLES.map((item) => <button type="button" className={`mock-option-card ${config.style === item.value ? 'selected' : ''}`} key={item.value} onClick={() => updateConfig('style', item.value)}><strong>{item.label}</strong><span>{item.description}</span></button>)}</div></div>
        <div className="mock-form-section"><div className="mock-form-section-title"><strong>练习资料</strong><span>默认关闭，按需开启</span></div><label className="mock-check-row"><input type="checkbox" checked={config.useResume} disabled={!bootstrap?.resume} onChange={(event) => updateConfig('useResume', event.target.checked)} /><span><strong>参考已导入简历</strong><br /><small>{bootstrap?.resume ? bootstrap.resume.filename : '请先在简历档案导入 PDF'}</small></span></label><label className="mock-check-row"><input type="checkbox" checked={config.useKnowledge} onChange={(event) => updateConfig('useKnowledge', event.target.checked)} /><span><strong>参考个人知识库</strong><br /><small>只发送与岗位或当前问题匹配的资料片段。</small></span></label></div>
        <p className="field-hint">生成和点评时，模型会收到岗位信息、当前问答、追问上下文和勾选的资料。联网时使用平台模型，需有余额并消耗准备类请求额度。未配置模型或请求失败时，可用本机题目练习，不生成 AI 评分。</p>
        <div className="form-actions"><button type="button" className="button primary" disabled={busy !== null || !config.position.trim()} onClick={start}>{busy === 'start' ? <Spinner label="正在创建" /> : <><Play size={14} />开始模拟面试</>}</button></div>
      </section>
      <aside className="mock-side-stack"><section className="panel mock-library-panel"><div><h2>从题库选题</h2><p className="mock-panel-intro">选中的题目会优先出现在本场练习中，剩余题目由系统补足。</p></div><div className="field"><label htmlFor="mock-question-set">题集</label><select id="mock-question-set" value={selectedSetId} onChange={(event) => { setSelectedSetId(event.target.value); setSelectedQuestions([]); }}><option value="">全部题集</option>{questionSets.map((set) => <option value={set.id} key={set.id}>{set.position} · {new Date(set.createdAt).toLocaleDateString('zh-CN')}</option>)}</select></div>{questionChoices.length ? <><div className="mock-selected-count">已选 {selectedQuestions.length} / {config.count} 题</div><div className="mock-check-list">{questionChoices.map((item) => { const tooLong = Array.from(item.question).length > 1000; return <label className="mock-check-row" key={item.id}><input type="checkbox" checked={selectedQuestions.includes(item.question)} disabled={tooLong} onChange={() => toggleQuestion(item.question)} /><span>{item.question}<br /><small>{tooLong ? '题目超过 1000 字，无法选择' : item.category}</small></span></label>; })}</div></> : <EmptyState icon={<Headphones size={24} />} title="暂无可选题目" description="先在练习题库生成一组岗位题目。" />}</section><section className="panel mock-library-panel"><div className="space-between"><div><h2>最近练习</h2><p className="mock-panel-intro">未结束的练习可以继续，已结束的练习可以回看。</p></div><button type="button" className="button ghost icon-only small" title="刷新" aria-label="刷新练习记录" onClick={() => void loadRuns()} disabled={loadingRuns}><RotateCcw size={13} /></button></div>{renderRunList()}</section></aside>
    </div>
  </>;

  const renderActive = () => {
    if (!activeRun || !current) return <div className="panel"><EmptyState icon={<CircleAlert size={28} />} title="当前没有待回答的问题" description="可以结束本场练习，或回到记录列表重试。" action={<button type="button" className="button secondary small" onClick={() => void finish()}>结束练习</button>} /></div>;
    const progressPercent = progress.total ? Math.min(100, progress.answered / progress.total * 100) : 0;
    return <div className="mock-active-shell">
      <div className="mock-active-header"><div><div className="mock-status-row"><span className={paused ? 'status-dot' : 'status-dot live'} />{paused ? '已暂停' : '进行中'} <span>·</span><Clock3 size={13} />{new Date(activeRun.startedAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})} 开始</div><strong>{activeRun.config.position}{activeRun.config.company ? ` · ${activeRun.config.company}` : ''}</strong><p>{difficultyLabels[activeRun.config.difficulty]} · {styleLabels[activeRun.config.style]} · 自动保存</p></div><div className="mock-active-actions"><div className="mock-progress"><div className="mock-progress-label"><span>进度</span><span>{progress.answered} / {progress.total}</span></div><div className="mock-progress-track"><span style={{ width: `${progressPercent}%` }} /></div></div><button type="button" className="button secondary small" onClick={() => setPaused((value) => !value)} disabled={busy !== null || recording}>{paused ? <><Play size={13} />继续</> : <><Pause size={13} />暂停</>}</button><button type="button" className="button danger small" onClick={() => void finish()} disabled={busy !== null || recording}><ArrowLeft size={13} />结束</button></div></div>
      {paused && <div className="callout mock-warning"><Pause size={15} /><span>已暂停。当前回答仍保留在本机页面，点击“继续”后可继续提交。</span></div>}
      {liveSessionId && <div className="callout mock-warning"><Mic2 size={15} /><span>已有一场普通录音练习正在进行，语音输入已禁用。请先结束那场录音，再使用本页的麦克风。</span></div>}
      {activeRun.warning && <div className="callout mock-warning"><CircleAlert size={15} /><span>{activeRun.warning}</span></div>}
      <div className="mock-active-grid"><section className="panel mock-question-card"><div className="mock-question-meta"><span className="pill">第 {progress.current} 题</span>{current.turn.followUp && <span className="pill orange">追问</span>}<span className="mock-question-source">{sourceLabel(current.turn)}</span></div><h2 ref={questionRef}>{current.turn.question}</h2><div className="mock-answer-area"><div className="field"><label htmlFor="mock-answer">你的回答</label><textarea id="mock-answer" ref={answerRef} value={answer} disabled={paused || busy !== null || recording} maxLength={4000} onChange={(event) => { setAnswer(event.target.value); setError(null); }} placeholder="输入你的回答，也可以用右侧麦克风转写" /></div><div className="mock-answer-footer"><span className="mock-voice-status">{recording ? '正在录音，提交与朗读已暂停' : `${answer.length} / 4000`}</span><div className="mock-answer-actions"><MockVoice onText={(text: string) => { setAnswer((currentAnswer) => (currentAnswer ? `${currentAnswer}\n${text}` : text).slice(0,4000)); setError(null); }} onRecording={(value: boolean) => { setRecording(value); if (value) stopSpeech(); }} disabled={phase !== 'active' || paused || busy !== null || Boolean(liveSessionId)} /><button type="button" className="button secondary" onClick={() => void submit(true)} disabled={paused || busy !== null || recording}><SkipForward size={14} />跳过</button><button type="button" className="button primary" onClick={() => void submit(false)} disabled={paused || busy !== null || recording || !answer.trim()}>{busy === 'submit' ? <Spinner label="点评中" /> : <><Send size={14} />提交并继续</>}</button></div></div></div></section><aside className="mock-side-stack"><section className="panel mock-speech-panel"><div className="space-between"><h3>题目朗读</h3>{speechSupported ? <Volume2 size={15} /> : <VolumeX size={15} />}</div><label className="mock-check-row"><input type="checkbox" checked={autoRead} disabled={!speechSupported || recording || paused} onChange={(event) => { setAutoRead(event.target.checked); if (!event.target.checked) stopSpeech(); }} /><span>新题目自动朗读</span></label><button type="button" className="button secondary small" onClick={() => speakQuestion(current.turn.question)} disabled={!speechSupported || recording || paused || busy !== null}><Volume2 size={13} />朗读当前题目</button><div className="field"><label htmlFor="mock-speech-rate">语速 · {speechRate.toFixed(1)}×</label><input id="mock-speech-rate" type="range" min="0.6" max="1.4" step="0.1" value={speechRate} disabled={!speechSupported || recording} onChange={(event) => setSpeechRate(Number(event.target.value))} /></div><div className="field"><label htmlFor="mock-speech-voice">声音</label><select id="mock-speech-voice" value={speechVoice} disabled={!speechSupported || recording || !voices.length} onChange={(event) => setSpeechVoice(event.target.value)}><option value="">系统默认</option>{voices.map((voice) => <option key={voice.voiceURI} value={voice.voiceURI}>{voice.name} · {voice.lang}</option>)}</select></div><span className="field-hint">朗读使用系统语音。处理方式取决于所选语音服务。</span></section><section className="panel mock-turn-history"><h3>本场反馈</h3>{answeredMockTurns(activeRun).length ? answeredMockTurns(activeRun).map((turn, index) => <div className="mock-turn-item" key={`${index}-${turn.question}`}><div className="mock-turn-item-header"><strong>{turn.followUp ? '追问' : `第 ${index + 1} 题`} · {turn.question}</strong><span className={`pill ${turn.score === null ? '' : turn.score < 70 ? 'red' : 'green'}`}>{formatMockScore(turn.score)}</span></div><p className="mock-turn-answer">{answerPreview(turn)}</p>{turn.feedback && <p className="mock-turn-feedback">{turn.feedback}</p>}</div>) : <p className="mock-empty-inline">提交第一题后，这里会显示即时点评。</p>}</section></aside></div>
    </div>;
  };

  const renderReview = () => {
    if (!activeRun) return null;
    const score = averageScore(activeRun);
    const answered = answeredMockTurns(activeRun);
    const completed = answered.filter((turn) => !turn.skipped).length;
    const feedbackSources = new Set(answered.map((turn) => turn.feedbackSource).filter((source): source is 'model' | 'local' => Boolean(source)));
    const feedbackLabel = feedbackSources.has('model') && feedbackSources.has('local') ? '模型 + 本机' : feedbackSources.has('model') ? '模型' : feedbackSources.has('local') ? '本机' : '未标记';
    return <div className="mock-review-shell"><section className="panel mock-review-header"><div><span className="mock-kicker">本场练习报告</span><h2>{activeRun.config.position}{activeRun.config.company ? ` · ${activeRun.config.company}` : ''}</h2><p>{activeRun.summary || '本场练习已结束。下面保留逐题回答和反馈，供你复盘。'}</p></div><div className="mock-review-actions"><button type="button" className="button secondary small" onClick={leaveRun}><ArrowLeft size={13} />返回设置</button>{weakQuestions.length > 0 && <button type="button" className="button primary small" onClick={() => retry(activeRun, weakQuestions)}><RotateCcw size={13} />重练低分题（{weakQuestions.length}）</button>}<button type="button" className="button secondary small" onClick={() => retry(activeRun, activeRun.turns.filter((turn) => !turn.followUp).map((turn) => turn.question))}><Play size={13} />再练一遍</button></div></section><div className="mock-review-metrics"><div className="panel mock-review-metric"><span>完成题目</span><strong>{completed} / {activeRun.turns.length}</strong></div><div className="panel mock-review-metric"><span>平均分</span><strong>{score === null ? '未评分' : `${Math.round(score)} 分`}</strong></div><div className="panel mock-review-metric"><span>场次跨度（含暂停）</span><strong>{mockDuration(activeRun.startedAt, activeRun.endedAt)}</strong></div><div className="panel mock-review-metric"><span>反馈来源</span><strong>{feedbackLabel}</strong></div></div>{activeRun.warning && <div className="callout mock-warning"><CircleAlert size={15} /><span>{activeRun.warning}</span></div>}{score === null && <div className="callout mock-warning"><CircleAlert size={15} /><span>本场没有 AI 评分，可根据下方建议重新练习。</span></div>}<section className="mock-review-list"><h3>逐题反馈</h3>{answered.length ? answered.map((turn, index) => <TurnReport turn={turn} index={index} key={`${index}-${turn.question}`} />) : <div className="panel"><EmptyState icon={<CircleAlert size={26} />} title="还没有可复盘的回答" description="完成至少一题后，这里会显示回答和点评。" /></div>}</section></div>;
  };

  return <div className="mock-page">{error && <div className="callout error"><CircleAlert size={16} /><span>{error}</span><button type="button" className="button ghost small" onClick={() => { setError(null); void loadRuns(); }}>重试</button></div>}{phase === 'setup' ? renderSetup() : phase === 'active' ? renderActive() : renderReview()}</div>;
}
