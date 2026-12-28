import { describe, expect, it } from 'vitest';
import { correctVocabulary, normalizeVocabulary, VOCABULARY_MAX_ALIASES, VOCABULARY_MAX_ENTRIES, VOCABULARY_MAX_LENGTH } from './vocabulary';

describe('vocabulary', () => {
  it('normalizes bounds, duplicate terms, aliases, and ambiguous aliases', () => {
    const entries = normalizeVocabulary([
      { term: ' React ', aliases: ['react', ' 瑞阿克特 ', '瑞阿克特'] },
      { term: 'react', aliases: ['前端库'] },
      { term: 'Vue', aliases: ['前端库'] },
      { term: '超长', aliases: ['x'.repeat(VOCABULARY_MAX_LENGTH + 10)] },
    ]);
    expect(entries[0]).toEqual({ term: 'React', aliases: ['瑞阿克特'] });
    expect(entries.find((entry) => entry.term === 'Vue')?.aliases).toEqual([]);
    expect(entries.find((entry) => entry.term === '超长')?.aliases[0]).toHaveLength(VOCABULARY_MAX_LENGTH);
    expect(normalizeVocabulary(Array.from({ length: VOCABULARY_MAX_ENTRIES + 4 }, (_, index) => ({ term: `词${index}`, aliases: Array.from({ length: VOCABULARY_MAX_ALIASES + 2 }, (_, alias) => `别名${alias}`) })))).toHaveLength(VOCABULARY_MAX_ENTRIES);
  });

  it('replaces aliases in one pass and avoids ASCII substring replacements', () => {
    const entries = [
      { term: 'A 标准', aliases: ['甲'] },
      { term: 'B 标准', aliases: ['A'] },
      { term: '缓存', aliases: ['缓冲'] },
      { term: 'Kubernetes', aliases: ['k8s'] },
    ];
    expect(correctVocabulary('甲和A，还有foobar、k8s，以及缓冲。', entries)).toBe('A 标准和B 标准，还有foobar、Kubernetes，以及缓存。');
  });

  it('returns original text when there is nothing to correct', () => {
    expect(correctVocabulary('原文', [])).toBe('原文');
    expect(correctVocabulary('', [{ term: '标准', aliases: ['别名'] }])).toBe('');
  });
});
