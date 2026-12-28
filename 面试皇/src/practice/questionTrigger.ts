import type { Utterance } from '../../shared/contracts';

export type QuestionUtterance = Pick<Utterance, 'id' | 'role' | 'content'> &
  Partial<Pick<Utterance, 'startMs' | 'endMs'>>;

export interface QuestionCandidate {
  utteranceId: string;
  question: string;
}

const MAX_QUESTION_LENGTH = 1000;
const CONTINUATION_GAP_MS = 8000;
const QUESTION_WORD = /[?？]|什么|怎么|为什么|如何|哪些|哪个|哪种|哪里|何时|多少|是否|能否|可否|能不能|what|why|how|which|where|when|could you|can you/i;
const QUESTION_PROMPT = /介绍一下|介绍下|说一下|说说|讲一下|讲讲|谈谈|聊聊|解释一下|描述一下|举个例子|举例说明|请介绍|请说明|请谈|请讲|请描述|请分析|对比一下|设计一个|如何设计/i;
const QUESTION_TOPIC = /(?:区别|原理|流程|优缺点|利弊|优劣|经验|方案|思路)$/;
const FILLER = /^(?:(?:嗯|呃|额|哦|啊|这个|那个|就是|对|是|好|好的|好吧|行|可以|明白了?)+|谢谢|等一下|稍等(?:一下)?|我想想|我想一下)$/;
const CONTINUATION = /^(?:重点|尤其|特别|还有|另外|包括|比如|例如|具体|再|同时|并且|以及|关于|主要|顺便)/;
const NEW_QUESTION = /^(?:什么|为什么|怎么|如何|哪些|哪个|哪种|哪里|何时|多少|是否|能否|可否|能不能|请(?:你)?(?:介绍|说明|说|讲|谈|分析|描述|解释|对比)|你(?:在|是|会|能|如何|怎么|为什么|觉得|认为)|what|why|how|which|where|when|could you|can you)/i;
const PUNCTUATION = /[\s?？。！!.,，、；;:：]/g;

function cleanText(content: string): string {
  return content.trim().replace(/\s+/g, ' ');
}

function questionKey(content: string): string {
  return content.toLowerCase().replace(PUNCTUATION, '');
}

function isQuestion(content: string): boolean {
  const plain = questionKey(content);
  if (!plain || FILLER.test(plain)) return false;
  return QUESTION_WORD.test(content) || QUESTION_PROMPT.test(content) || QUESTION_TOPIC.test(plain);
}

function isSameTurn(previous: QuestionUtterance, next: QuestionUtterance): boolean {
  if (previous.role !== 'interviewer' || next.role !== 'interviewer') return false;
  if (previous.endMs === undefined || next.startMs === undefined) return true;
  return next.startMs - previous.endMs <= CONTINUATION_GAP_MS;
}

function startsSeparateQuestion(previous: QuestionUtterance, next: QuestionUtterance): boolean {
  const content = next.content.trim();
  if (questionKey(previous.content) === questionKey(content)) return false;
  return isQuestion(previous.content) && isQuestion(content) && !CONTINUATION.test(content)
    && (/[。?？！!]\s*$/.test(previous.content) || NEW_QUESTION.test(content));
}

function nearestContent(utterances: readonly QuestionUtterance[], index: number, step: -1 | 1): QuestionUtterance | null {
  for (let current = index; current >= 0 && current < utterances.length; current += step) {
    const item = utterances[current];
    if (item.role !== 'interviewer') return null;
    if (!FILLER.test(questionKey(item.content))) return item;
  }
  return null;
}

function limitQuestionLength(content: string, anchor: string): string {
  const characters = Array.from(content);
  if (characters.length <= MAX_QUESTION_LENGTH) return content;

  const anchorContent = cleanText(anchor);
  const offset = content.lastIndexOf(anchorContent);
  let before: number;
  let anchorLength: number;
  if (offset >= 0) {
    before = Array.from(content.slice(0, offset)).length;
    anchorLength = Array.from(anchorContent).length;
  } else {
    const normalized: string[] = [];
    const sourceIndexes: number[] = [];
    characters.forEach((character, index) => {
      for (const part of Array.from(questionKey(character))) {
        normalized.push(part);
        sourceIndexes.push(index);
      }
    });
    const key = Array.from(questionKey(anchorContent));
    const match = normalized.join('').lastIndexOf(key.join(''));
    if (match < 0 || !key.length) return characters.slice(-MAX_QUESTION_LENGTH).join('');
    before = sourceIndexes[match];
    anchorLength = sourceIndexes[match + key.length - 1] - before + 1;
  }
  if (anchorLength >= MAX_QUESTION_LENGTH) return Array.from(anchorContent).slice(0, MAX_QUESTION_LENGTH).join('');

  const available = MAX_QUESTION_LENGTH - anchorLength;
  const beforeCount = Math.min(before, Math.floor(available / 2));
  const afterCount = Math.min(characters.length - before - anchorLength, available - beforeCount);
  const start = before - Math.min(before, available - afterCount);
  return characters.slice(start, before + anchorLength + afterCount).join('');
}

function mergeSegments(segments: readonly QuestionUtterance[], anchor: string): string {
  const parts: string[] = [];
  for (const segment of segments) {
    const content = cleanText(segment.content);
    const key = questionKey(content);
    if (!key || FILLER.test(key)) continue;
    const combinedKey = questionKey(parts.join(' '));
    if (combinedKey && key.includes(combinedKey)) {
      parts.splice(0, parts.length, content);
    } else if (combinedKey.includes(key)) {
      continue;
    } else if (parts.length && key.includes(questionKey(parts[parts.length - 1]))) {
      parts[parts.length - 1] = content;
    } else {
      parts.push(content);
    }
  }
  return limitQuestionLength(parts.join(' '), anchor);
}

export function selectRecentQuestion(utterances: readonly QuestionUtterance[], limit = 12): QuestionCandidate | null {
  if (!Number.isFinite(limit) || limit <= 0) return null;
  const recent = utterances.slice(-Math.floor(limit));
  for (let anchor = recent.length - 1; anchor >= 0; anchor--) {
    const utterance = recent[anchor];
    if (utterance.role !== 'interviewer' || !isQuestion(utterance.content)) continue;

    let first = anchor;
    while (first > 0 && isSameTurn(recent[first - 1], recent[first])) {
      const previous = nearestContent(recent, first - 1, -1);
      const next = nearestContent(recent, first, 1);
      if (previous && next && startsSeparateQuestion(previous, next)) break;
      first--;
    }
    let last = anchor;
    while (last + 1 < recent.length && isSameTurn(recent[last], recent[last + 1])) {
      const previous = nearestContent(recent, last, -1);
      const next = nearestContent(recent, last + 1, 1);
      if (previous && next && startsSeparateQuestion(previous, next)) break;
      last++;
    }
    const question = mergeSegments(recent.slice(first, last + 1), utterance.content);
    if (question) {
      let source = last;
      while (source > first && FILLER.test(questionKey(recent[source].content))) source--;
      return { utteranceId: recent[source].id, question };
    }
  }
  return null;
}
