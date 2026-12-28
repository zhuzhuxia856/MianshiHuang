import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import type { MockConfig } from '../shared/mock';
let dir = '';
vi.mock('electron', () => ({app:{getPath:()=>dir}, safeStorage:{}, dialog:{}}));
vi.mock('./ai', () => ({chat:vi.fn()}));
import { chat } from './ai';
import {
  closeDatabase, createSession, appendRecordingChunk, saveAnswer, finishSession,
  getSession, deleteSession, recordingPath, database, saveResume,
} from './storage';
import { startMock, submitMock, finishMock, deleteMock, listMocks } from './mockInterview';
import { saveKnowledge } from './knowledge';

const config: MockConfig = {position:'数据库开发',company:'',difficulty:'standard',style:'formal',count:2,
  requirements:'',useResume:false,useKnowledge:false,questions:['请描述你的索引策略']};
const feedback = { score: 65, feedback: '请具体说明指标', reference:'对比前后耗时', followUp:'这些指标是怎么测量的？' };
describe.runIf(process.env.ELECTRON_RUN_AS_NODE === '1')('mock interviews and recordings on Electron SQLite',()=>{
  beforeEach(()=>{ dir = mkdtempSync(join(tmpdir(),'coach-mock-test-')); vi.mocked(chat).mockReset(); });
  afterEach(()=>{closeDatabase();rmSync(dir,{recursive:true,force:true});});

  it('runs a chosen question, a follow-up, a skip and persists the report across reopen',async()=>{
    vi.mocked(chat).mockResolvedValueOnce(['索引为什么会失效？']).mockResolvedValue(feedback);
    const s = await startMock(config);
    expect(s.turns[0].source).toBe('selected');
    const input = {id:s.id,index:0,answer:'对比统计数据',skip:false};
    const first = submitMock(input);
    await expect(submitMock(input)).rejects.toThrow('提交');
    const followed = await first;
    expect(followed.turns[1]).toMatchObject({followUp:true,question:feedback.followUp});
    await expect(submitMock(input)).rejects.toThrow('题目已更新');
    const next = await submitMock({...input,index:1});
    expect(next.turns[2].question).toBe('索引为什么会失效？');
    const end = await submitMock({...input,index:2,skip:true,answer:''});
    expect(end.summary).toContain('65 分');
    expect(end.turns[2].score).toBeNull();
    closeDatabase();
    expect(listMocks()[0].endedAt).toBeTruthy();
    expect(finishMock(s.id).summary).toEqual(end.summary);
    deleteMock(s.id);
    expect(listMocks()).toHaveLength(0);
  });
  it('keeps consented context separate and produces unscored fallback when offline',async()=>{
    saveResume('test.pdf','专有简历内容',{skills:[],projects:[],experience:[]});
    saveKnowledge({kind:'experience',title:'数据库开发',body:'内部资料甲',});
    vi.mocked(chat).mockRejectedValue(new Error('offline'));
    const s = await startMock(config);
    expect(vi.mocked(chat).mock.calls[0][1]).not.toContain('专有简历内容');
    expect(vi.mocked(chat).mock.calls[0][1]).not.toContain('内部资料甲');
    const r = await submitMock({id:s.id,index:0,answer:'先观察',skip:false});
    expect(r.turns[0]).toMatchObject({score:null,feedbackSource:'local'});
    expect(r.turns[1].followUp).toBe(true);
    expect(r.warning).toBeTruthy();
    await startMock({...config,useKnowledge:true,useResume:true});
    expect(vi.mocked(chat).mock.calls.at(-1)?.[1]).toContain('专有简历内容');
    expect(vi.mocked(chat).mock.calls.at(-1)?.[1]).toContain('内部资料甲');
  });
  it('preserves partial audio and generated answers when reopening, then deletes all parts',async()=>{
    const {id}=createSession({position:'开发',mode:'practice',title:'录音'});
    for (const part of [0,2]) await appendRecordingChunk({sessionId:id,role:'self',part,bytesBase64:'QUJD'});
    saveAnswer(id,{id:'answer1',question:'问题',mode:'standard',text:'测试回答',createdAt:1});
    finishSession(id,10500);
    closeDatabase();
    expect(getSession(id)).toMatchObject({activeMs:10500,recordingParts:{self:[0,2]},answers:[{text:'测试回答'}]});
    await deleteSession(id);
    expect(existsSync(recordingPath(id,'self',2))).toBe(false);
    expect(existsSync(recordingPath(id,'self'))).toBe(false);
    expect(database().prepare('SELECT * FROM saved_answers').all()).toHaveLength(0);
  });
});
