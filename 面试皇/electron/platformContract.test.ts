import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Session } from '../shared/contracts';
import { forwardChat } from '../面试皇后端/src/providers';
import { generateQuestions, generateReport, testLlm } from './ai';
vi.mock('./storage',()=>({
  getSettings:()=>({llmBaseUrl:'https://unused.invalid/v1',llmModel:'test'}),
  getApiKey:()=>null, getResume:()=>null,
}));
vi.mock('./billingClient',()=>({
  billingConfigured:()=>true, paidProviderRoute:(purpose:string)=>({url:'local:'+purpose,headers:{}}),
}));
const session = {position:'研发',utterances:[{role:'self',content:'测试',startMs:0,endMs:10}]} as Session;
afterEach(()=>vi.unstubAllGlobals());
describe('desktop requests through actual backend provider validation',()=>{
  it('validates diagnostics, question generation and long interview reports without a desktop key', async()=>{
    const payloads = ['ok','[{"question":"题目一"}]','{"summary":"真实反馈","structureScore":81}'];
    const upstream: unknown[] = [];
    vi.stubGlobal('fetch',async(url:string,init:RequestInit)=>{
      const body = JSON.parse(String(init.body));
      if (!url.startsWith('local:')) {
        upstream.push(body.stream);
        return new Response(JSON.stringify({choices:[{message:{content:payloads.shift()}}]}));
      }
      const data: Uint8Array[]=[];
      const response=Object.assign(new EventEmitter(),{writeHead:vi.fn(),write:(b:Uint8Array)=>{data.push(b);return true;},end:vi.fn()});
      await forwardChat(body,{llmBaseUrl:'https://provider.invalid/v1',llmModel:'test',llmKey:'fixture'},response as unknown as ServerResponse);
      return new Response(Buffer.concat(data));
    });
    expect(await testLlm()).toMatchObject({text:'ok'});
    expect((await generateQuestions('开发'))[0].question).toBe('题目一');
    const report=await generateReport({...session,utterances:[{...session.utterances[0],content:'长'.repeat(50000)}]});
    expect(report).toMatchObject({source:'model',summary:'真实反馈',metrics:{structureScore:81}});
    expect(upstream).toEqual([false,false,false]);
  });
  it('distinguishes a failed online request from successful scoring',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockRejectedValue(new Error('offline')));
    const report=await generateReport(session);
    expect(report.source).toBe('local');
    expect(report.metrics.structureScore).toBeNull();
    expect(report.notice).toContain('AI 复盘未完成');
  });
});
