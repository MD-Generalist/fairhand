import test from 'node:test';
import assert from 'node:assert/strict';
import { examSourceText, examToKey, parseExamDoc, type ExamDoc } from '../src/core/exam.js';
import { checkExam, checkItem, itemPoints } from '../src/core/exam-check.js';
import { buildExamDoc, examExportFileName, examExportOptionsArg } from '../src/core/exam-doc.js';
import { criteriaHtml } from '../src/core/criteria-html.js';
import { criteriaHwpx } from '../src/core/criteria-hwpx.js';
import { extractText } from '../src/core/hwpx.js';
import { formatKDot, KDOT } from '../src/core/kdot.js';
import { DataError } from '../src/core/types.js';
import {
  buildItemCondition, buildRubricCondition, buildStimulusCondition, clearExamDraft,
  loadSavedExamDraft, newExamDraft, parseExamClasses, renumberItems, saveExamDraft, validateDesignStep,
} from '../src/renderer/lib/exam-form.js';

const sampleDoc = (): ExamDoc => ({
  버전: 'exam-v1',
  제목: '논증과 설득 형성평가',
  학기: '2026 2학기',
  교과단원: '국어 / 논증',
  대상: { 학년: 2, 반: [1, 2] },
  성취기준: ['[9국02-04] 주장과 근거의 타당성을 평가하며 읽는다.'],
  평가요소: ['글의 핵심 주장을 파악하고 근거를 인용해 평가할 수 있다.'],
  제시자료: [{ 번호: 1, 제목: '읽기 글', 유형: '글', 내용: '배움은 삶이다. 교사는 학생의 성장을 돕는 비계 역할을 한다.', 출처: '교사 제작' }],
  문항: [
    {
      번호: 1, 발문: '지문에서 교사의 역할을 뜻하는 용어의 의미를 쓰시오.', 유형: '단답형', kdot: 1, 난이도: '하',
      정량단위: [{ id: '1-1', 문항: 1, 설명: '교사 역할 용어', 정답: '비계', 허용: ['발판'], 배점: 2, 유형: '단답형' }],
      정성단위: [],
      예시답안: [
        { 수준: '상', 점수: 2, 답안: '비계', 해설: '정확한 용어를 제시함' },
        { 수준: '중', 점수: 0, 답안: '도움', 해설: '핵심 용어 누락' },
        { 수준: '하', 점수: 0, 답안: '없음', 해설: '오답' },
      ],
    },
    {
      번호: 2, 발문: '지문의 문장을 인용하고 근거를 제시하여 입증하시오.', 유형: '논술형', kdot: 4, 난이도: '상',
      정량단위: [
        { id: '2-1', 문항: 2, 설명: '핵심 문장 인용', 정답: '배움은 삶이다', 배점: 2, 유형: '논술형', 종류: '인용' },
        { id: '2-2', 문항: 2, 설명: '핵심 용어 활용', 정답: '비계', 배점: 2, 유형: '논술형', 종류: '용어' },
      ],
      정성단위: [],
      예시답안: [
        { 수준: '상', 점수: 4, 답안: '배움은 삶이다라고 하며 비계가 필요하다.', 해설: '인용·용어 모두 충족' },
        { 수준: '중', 점수: 2, 답안: '비계 역할이 중요하다.', 해설: '용어만 충족' },
        { 수준: '하', 점수: 0, 답안: '잘 모르겠다.', 해설: '요소 미충족' },
      ],
    },
  ],
});

test('KDOT: 1~5 수준 표와 프롬프트 포맷을 제공한다', () => {
  assert.deepEqual(Object.keys(KDOT).map(Number), [1, 2, 3, 4, 5]);
  const text = formatKDot();
  assert.ok(text.includes('K-DOT 1') && text.includes('K-DOT 5') && text.includes('결론을 도출하시오'));
});

test('parseExamDoc·examToKey·examSourceText: 정답표와 지문으로 정확히 변환하고 잘못된 문서는 거절한다', () => {
  const doc = sampleDoc();
  assert.deepEqual(parseExamDoc(JSON.stringify(doc)), doc);
  const key = examToKey(doc);
  assert.equal(key.세트, '논증과 설득 형성평가');
  assert.equal(key.확인?.완료, false);
  assert.equal(key.정량.length, 3);
  assert.equal(key.정성.length, 0);
  assert.ok(examSourceText(doc).includes('배움은 삶이다.'));
  assert.throws(() => parseExamDoc({ ...doc, 버전: 'old' }), DataError);
  assert.throws(() => parseExamDoc({ ...doc, 대상: { 학년: 2, 반: [] } }), DataError);
});

test('checkExam: 정상 원안은 경고 0건, 배점·인용 원문 누락·핵심어 누락·요소형 1단위·K-DOT 불일치를 잡아낸다', () => {
  const ok = sampleDoc();
  assert.deepEqual(checkExam(ok, 6), []);
  assert.equal(itemPoints(ok.문항[1]!), 4);

  const bad: ExamDoc = {
    ...ok,
    문항: [
      {
        번호: 1, 발문: '사건들 간의 관계를 설명하시오.', 유형: '빈칸형', kdot: 1, 난이도: '하',
        정량단위: [{ id: '1-1', 문항: 1, 설명: '빈칸', 정답: '가 또는 나', 배점: 1, 유형: '빈칸형' }],
        정성단위: [],
      },
      {
        번호: 2, 발문: '요약하시오.', 유형: '문장형', kdot: 2, 난이도: '중',
        정량단위: [{ id: '2-1', 문항: 2, 설명: '요약', 정답: '요약 답안', 배점: 2, 유형: '문장형' }],
        정성단위: [],
      },
      {
        번호: 3, 발문: '작동 원리를 분석하시오.', 유형: '요소형', kdot: 3, 난이도: '중',
        정량단위: [{ id: '3-1', 문항: 3, 설명: '요소 1', 정답: '원리', 배점: 2, 유형: '요소형' }],
        정성단위: [],
      },
      {
        번호: 4, 발문: '근거를 제시하여 입증하시오.', 유형: '논술형', kdot: 4, 난이도: '상',
        정량단위: [{ id: '4-1', 문항: 4, 설명: '인용', 정답: '지문에 없는 문장', 배점: 2, 유형: '논술형', 종류: '인용' }],
        정성단위: [],
      },
    ],
  };
  const ws = checkExam(bad, 10);
  assert.ok(ws.some(w => /목표 만점 10점/.test(w)), ws.join('\n'));
  assert.ok(ws.some(w => /다른 K-DOT 수준/.test(w)), ws.join('\n'));
  assert.ok(ws.some(w => /복수 정답 소지/.test(w)), ws.join('\n'));
  assert.ok(ws.some(w => /문장형 핵심어가 없습니다/.test(w)), ws.join('\n'));
  assert.ok(ws.some(w => /요소형 단위가 하나뿐/.test(w)), ws.join('\n'));
  assert.ok(ws.some(w => /인용 문장이 제시자료 원문에 없습니다/.test(w)), ws.join('\n'));
  assert.ok(checkItem(bad.문항[0]!).length >= 1);
});

test('exam-form: 초안 검증·반 파싱·조건 조립·로컬 임시저장이 동작한다', () => {
  const d = newExamDraft(new Date('2026-10-01'));
  assert.equal(d.doc.학기, '2026 2학기');
  assert.equal(d.stimulusMode, '직접');
  assert.ok(validateDesignStep(d)); // 제목 없음
  d.doc.제목 = '단원 평가';
  d.doc.대상.반 = parseExamClasses('3, 1, 2, 1');
  assert.deepEqual(d.doc.대상.반, [1, 2, 3]);
  assert.equal(validateDesignStep(d), null);
  assert.ok(buildStimulusCondition(d).includes('직접 입력'));
  assert.ok(buildItemCondition(d).includes('K-DOT 2'));
  assert.ok(buildRubricCondition(d).includes('10점'));

  const mem = new Map<string, string>();
  const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); }, removeItem: (k: string) => { mem.delete(k); } };
  saveExamDraft(store, d);
  assert.equal(loadSavedExamDraft(store)?.doc.제목, '단원 평가');
  clearExamDraft(store);
  assert.equal(loadSavedExamDraft(store), null);

  const re = renumberItems([sampleDoc().문항[1]!]);
  assert.equal(re[0]!.번호, 1);
  assert.equal(re[0]!.정량단위[0]!.문항, 1);
});

test('buildExamDoc·HWPX·HTML: 통합형·분리형(쪽 나눔)·교사용 원안·변형 버전 출력이 모두 동작한다', async () => {
  const base = sampleDoc();
  const doc: ExamDoc = {
    ...base,
    변형버전: [{ 이름: 'B형(동형)', 문항: base.문항.map(q => ({ ...q, 발문: `[B형] ${q.발문}` })) }],
  };
  const now = new Date('2026-12-14T00:00:00Z');
  assert.deepEqual(examExportOptionsArg({ 형식: 'hwpx', 종류: 'split', 이름칸: true, 변형: 'B형(동형)' }), { 형식: 'hwpx', 종류: 'split', 이름칸: true, 변형: 'B형(동형)' });
  assert.match(examExportFileName(doc, { 형식: 'hwpx', 종류: 'teacher', 변형: 'B형(동형)' }), /B형\(동형\)_교사용원안\.hwpx$/);

  const combined = buildExamDoc(doc, { 종류: 'combined', 이름칸: true }, 'ko', now);
  assert.ok(!combined.blocks.some(b => b.kind === 'pageBreak'));
  const split = buildExamDoc(doc, { 종류: 'split', 이름칸: false, 변형: 'B형(동형)' }, 'ko', now);
  assert.ok(split.blocks.some(b => b.kind === 'pageBreak'));
  const splitHtml = criteriaHtml(split, 'geulnun://app/criteria.css');
  assert.ok(splitHtml.includes('<div class="page-break"></div>') && splitHtml.includes('[B형]'));

  const teacher = buildExamDoc(doc, { 종류: 'teacher', 이름칸: false }, 'ko', now);
  const hwpx = criteriaHwpx(teacher, now);
  const extracted = await extractText('test.hwpx', hwpx);
  assert.ok(extracted.includes('K-DOT 4') && extracted.includes('점수별 예시답안') && extracted.includes('배움은 삶이다'));
});
