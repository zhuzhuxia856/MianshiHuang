import { expect, it } from 'vitest';
import { importQuestionLines } from './importQuestions';
it('filters duplicate questions and keeps decimal prefixes',()=>{
    expect(importQuestionLines('1. 事务如何实现？\n2、事务如何实现？\r\n\n- 索引呢？\n3.14 有何意义？'))
      .toEqual(['事务如何实现？','索引呢？','3.14 有何意义？']);
  });
