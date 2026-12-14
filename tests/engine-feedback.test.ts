import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseKey } from '../src/core/key.js';
import { parseTranscript } from '../src/core/transcript.js';
import { essayFeedback, feedbackRequest, feedbackText } from '../src/engine/feedback.js';
import { FEEDBACK_RULES, loadRules } from '../src/engine/rules.js';
import { EngineError, type RawResult, type StructuredProvider, type StructuredRequest } from '../src/engine/provider.js';
import type { AnswerKey, Transcript } from '../src/core/types.js';

const base = parseKey(readFileSync(new URL('../../tests/fixtures/세트샘플/정답표.json', import.meta.url), 'utf-8'));
const key: AnswerKey = { ...base, 정량: [
  { id: '1-1', 문항: 1, 설명: '빈칸', 정답: '가나' },
  { id: '9-1', 문항: 9, 설명: '인용 1', 정답: '배움은 삶이다', 유형: '논술형', 종류: '인용' },
  { id: '9-2', 문항: 9, 설명: '용어 1', 정답: '비계', 허용: ['발판'], 유형: '논술형', 종류: '용어' },
] };
const essay = '나는 배움은\n삶이다 라고 생각한다. 교사는 도움을 준다.';
const t: Transcript = { page: 4, 학년: 3, 반: 7, 번호: 29, 이름: '박가상', 식별확신: '확실', 비고: [],
  정량: { '1-1': { 답: '비밀답', 판정: 'X' }, '9-1': { 답: '배움은 삶이다', 판정: 'O' }, '9-2': { 답: '', 판정: 'X' } }, 정성: {}, 논술글: { '9': essay } };
const rules = await loadRules(FEEDBACK_RULES);
const signal = new AbortController().signal;
const out = (quote: string) => ({ summary: '주장이 분명해요.', strengths: [{ quote, comment: '인용을 잘 살렸어요.' }], improvements: [{ quote: '', comment: '교사의 역할을 뜻하는 말을 더 생각해 보세요.' }] });
const fixed = (outputs: unknown[]): StructuredProvider & { calls: StructuredRequest[] } => {
  const calls: StructuredRequest[] = [];
  return { id: 'api', calls, async complete(req): Promise<RawResult> { calls.push(req); return { output: outputs[calls.length - 1], model: 'm' }; } };
};

test('feedbackRequest: 그 문항의 글·요소·판정만 보내고 신원과 다른 문항의 답은 보내지 않는다', () => {
  const r = feedbackRequest(key, rules, t, 9);
  assert.deepEqual(JSON.parse(r.user), { question: 9, essay, elements: [
    { id: '9-1', description: '인용 1', answer: '배움은 삶이다', accepted: [], verdict: 'O' },
    { id: '9-2', description: '용어 1', answer: '비계', accepted: ['발판'], verdict: 'X' }] });
  for (const bad of ['박가상', '비밀답', '"7"', '29']) assert.ok(!`${r.system}\n${r.user}`.includes(bad), bad);
  assert.ok(r.system.startsWith('# 논술형 피드백 규칙 (feedback-v1)'));
  assert.equal(r.images, undefined);
  assert.throws(() => feedbackRequest(key, rules, { ...t, 논술글: undefined }, 9), /9번 글 전체가 없습니다/);
});

test('feedbackText: 인용은 공백·바깥 따옴표 차이만 허용하고, 빈 요약은 거절하며 선생님이 고칠 글 하나로 만든다', () => {
  assert.equal(feedbackText(out('배움은 삶이다'), essay),
    '주장이 분명해요.\n\n잘한 점\n- "배움은 삶이다": 인용을 잘 살렸어요.\n\n고칠 점\n- 교사의 역할을 뜻하는 말을 더 생각해 보세요.');
  // 모델이 quote 바깥에 따옴표를 덧씌워도 원문과 같으면 받아들이고 중복 따옴표 없이 낸다
  assert.equal(feedbackText(out('"배움은 삶이다"'), essay),
    '주장이 분명해요.\n\n잘한 점\n- "배움은 삶이다": 인용을 잘 살렸어요.\n\n고칠 점\n- 교사의 역할을 뜻하는 말을 더 생각해 보세요.');
  assert.throws(() => feedbackText(out('배움은 놀이다'), essay), (e: unknown) => e instanceof EngineError && e.kind === 'invalid-output');
  assert.throws(() => feedbackText({ summary: '   ', strengths: [], improvements: [] }, essay), (e: unknown) => e instanceof EngineError && e.kind === 'invalid-output');
  assert.throws(() => feedbackText({ summary: 1 }, essay), (e: unknown) => e instanceof EngineError && e.kind === 'invalid-output');
  assert.equal(feedbackText({ summary: '쓴 글이 없어요.', strengths: [], improvements: [] }, ''), '쓴 글이 없어요.');
});

test('essayFeedback: 없는 인용이면 실패 까닭을 덧붙여 한 번 다시 묻고, 두 번째도 틀리면 멈춘다', async () => {
  const p = fixed([out('지어낸 문장'), out('교사는 도움을 준다.')]);
  const r = await essayFeedback(p, key, rules, t, 9, signal, 'low', () => new Date('2026-12-06T00:00:00Z'));
  assert.equal(p.calls.length, 2);
  assert.equal(JSON.parse(p.calls[0]!.user).retryNote, undefined);
  assert.match(JSON.parse(p.calls[1]!.user).retryNote, /지어낸 문장/);
  assert.deepEqual({ ...r.피드백, 글: r.피드백.글.split('\n')[0] }, { 글: '주장이 분명해요.', 규칙: 'feedback-v1', 일시: '2026-12-06T00:00:00.000Z' });
  await assert.rejects(essayFeedback(fixed([out('x'), out('y')]), key, rules, t, 9, signal), (e: unknown) => e instanceof EngineError && e.kind === 'invalid-output');
});

test('parseTranscript: 피드백은 모양이 틀리거나 글이 빈 항목만 버리고 나머지는 그대로 읽는다', () => {
  const raw = { ...t, 피드백: { '9': { 글: '좋아요', 규칙: 'feedback-v1', 일시: 'x', 확인: true }, '8': { 글: 3 }, '7': { 글: '   ', 규칙: 'feedback-v1', 일시: 'x' } } };
  assert.deepEqual(parseTranscript(JSON.stringify(raw), 'p04.json').피드백, { '9': { 글: '좋아요', 규칙: 'feedback-v1', 일시: 'x', 확인: true } });
  assert.equal(parseTranscript(JSON.stringify({ ...t, 피드백: [] }), 'p04.json').피드백, undefined);
});
