import { difficulties, itemTypes, stimulusTypes, parseExamDoc, type ExamDoc, type KDotLevel } from '../core/exam.js';
import { itemPoints } from '../core/exam-check.js';
import { formatKDot } from '../core/kdot.js';
import { DataError } from '../core/types.js';
import { EngineError, withRetry, type Effort, type StructuredProvider, type StructuredRequest } from './provider.js';
import { EXAM_ITEMS_RULES, EXAM_RUBRIC_RULES, EXAM_STIMULUS_RULES, loadRules } from './rules.js';

export interface ExamInput {
  원안: ExamDoc;
  출제조건: string;
  참고?: string;
  그림?: string[];
  모드?: '직접' | '생성';
  지시?: string;
  앞선지시?: string[];
  effort?: Effort;
}
export interface ExamResult { 원안: ExamDoc; 점검: string[] }

// 공급자에 보낼 JSON 스키마와 응답 검증기를 한 곳에서 정의해 어긋남을 막는다
interface Field<T> { schema: Record<string, unknown>; read(v: unknown): T }
function bad(detail: string): never { throw new EngineError('invalid-output', `출제 응답 오류: ${detail}`); }
const str: Field<string> = { schema: { type: 'string' }, read: v => (typeof v === 'string' ? v : bad('문자열 누락')) };
const text: Field<string> = { ...str, read: v => str.read(v).trim() || bad('빈 내용') };
const num: Field<number> = { schema: { type: 'number' }, read: v => (typeof v === 'number' && Number.isFinite(v) ? v : bad('숫자 누락')) };
const int: Field<number> = { schema: { type: 'integer' }, read: v => (Number.isSafeInteger(v) ? num.read(v) : bad('정수 필요')) };
function choice<T extends string>(values: readonly T[]): Field<T> {
  return { schema: { type: 'string', enum: [...values] }, read: v => values.find(x => x === v) ?? bad(`선택값 오류(${String(v)})`) };
}
function array<T>(field: Field<T>): Field<T[]> {
  return { schema: { type: 'array', items: field.schema }, read: v => (Array.isArray(v) ? v.map(x => field.read(x)) : bad('목록 누락')) };
}
function object<T extends Record<string, Field<any>>>(fields: T): Field<{ [K in keyof T]: ReturnType<T[K]['read']> }> {
  const entries = Object.entries(fields);
  return {
    schema: {
      type: 'object', additionalProperties: false, required: Object.keys(fields),
      properties: Object.fromEntries(entries.map(([k, f]) => [k, f.schema])),
    },
    read(v) {
      if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !Object.hasOwn(fields, k))) bad('객체 양식 오류');
      return Object.fromEntries(entries.map(([k, f]) => [k, f.read((v as Record<string, unknown>)[k])])) as { [K in keyof T]: ReturnType<T[K]['read']> };
    },
  };
}

const checksField = array(text);
const stimuliField = object({
  checks: checksField,
  stimuli: array(object({ number: int, title: str, type: choice(stimulusTypes), content: text, source: str })),
});
const itemsField = object({
  checks: checksField,
  items: array(object({
    number: int, prompt: text, conditions: array(text), type: choice(itemTypes),
    kdot: int, task: str, difficulty: choice(difficulties), standard: str, lines: int,
  })),
});
const unitBase = { id: text, description: text, points: num };
const rubricField = object({
  checks: checksField,
  rubrics: array(object({
    number: int, intent: text, mistakes: array(text),
    quant: array(object({ ...unitBase, answer: text, accepted: array(text), keywords: array(text), kind: choice(['인용', '용어', ''] as const) })),
    qual: array(object(unitBase)),
    samples: array(object({ level: choice(difficulties), score: num, answer: text, explanation: text })),
  })),
});

const optText = (s: string): string | undefined => (s.trim() ? s.trim() : undefined);

type StageFn = (p: StructuredProvider, input: ExamInput, signal: AbortSignal) => Promise<ExamResult>;

function makeStage<T extends { checks: string[] }>(
  version: string,
  field: Field<T>,
  merge: (d: ExamDoc, out: T, input: ExamInput) => ExamDoc,
  revise = false,
): StageFn {
  return async (p, input, signal) => {
    const { 원안, 출제조건, 참고, 그림, 모드, 지시, 앞선지시 } = input;
    parseExamDoc(원안);
    if (revise && !지시?.trim()) throw new DataError('수정 지시를 입력하세요');
    const rules = await loadRules(version);
    const system = [
      rules.본문.trimEnd(),
      '',
      '# K-DOT 1~5 사고수준 표',
      formatKDot(),
      ...(revise ? ['', '앞선지시는 이미 반영했다. 이번 지시만 적용해 이 단계 전체를 다시 내고, 무엇을 바꿨는지 checks 첫 줄에 한 문장으로 적는다.'] : []),
    ].join('\n');
    const baseUser = JSON.stringify({
      원안, 출제조건, ...(참고?.trim() ? { 참고: 참고.trim() } : {}), ...(모드 ? { 모드 } : {}),
      ...(revise ? { 앞선지시: 앞선지시?.slice(-5), 지시: 지시!.trim() } : {}),
    });
    let req: StructuredRequest = {
      system, user: baseUser, schema: field.schema,
      ...(그림?.length ? { images: 그림 } : {}), effort: input.effort ?? 'high',
    };
    for (let attempt = 0; ; attempt++) {
      try {
        const raw = await withRetry(() => p.complete(req, signal), signal);
        const out = field.read(raw.output);
        if (!out.checks.length) bad('점검 누락');
        const doc = merge(원안, out, input);
        return { 원안: parseExamDoc(doc), 점검: out.checks };
      } catch (e) {
        const err = e instanceof DataError ? new EngineError('invalid-output', e.message) : e;
        if (attempt >= 1 || !(err instanceof EngineError) || err.kind !== 'invalid-output') throw err;
        // 같은 실수를 되풀이하지 않게 실패 까닭을 덧붙여 한 번만 다시 묻는다
        req = { ...req, user: `${baseUser}\n\n이전 응답 검증 실패: ${err.message}. 양식과 규칙에 맞게 다시 작성하세요.` };
      }
    }
  };
}

function stimulusStage(revise: boolean): StageFn {
  return makeStage(EXAM_STIMULUS_RULES, stimuliField, (d, out, input) => {
    if (!out.stimuli.length) bad('제시자료 누락');
    const direct = !revise && input.모드 === '직접';
    const 제시자료 = out.stimuli.map(s => ({
      번호: s.number, ...(optText(s.title) ? { 제목: optText(s.title) } : {}),
      유형: s.type, 내용: s.content, ...(optText(s.source) ? { 출처: optText(s.source) } : {}),
    }));
    // 직접 입력 지문 분석만 요청했을 때는 모델이 원문을 고치거나 요약하지 못하게 원문 그대로 유지한다
    if (direct && !input.그림?.length && d.제시자료.length) return { ...d, 문항: [] };
    return { ...d, 제시자료, 문항: [] };
  }, revise);
}

function itemStage(revise: boolean): StageFn {
  return makeStage(EXAM_ITEMS_RULES, itemsField, (d, out) => {
    if (!out.items.length) bad('문항 누락');
    return {
      ...d,
      문항: out.items.map(q => ({
        번호: q.number, 발문: q.prompt, ...(q.conditions.length ? { 조건: q.conditions } : {}),
        유형: q.type, kdot: q.kdot as KDotLevel,
        ...(optText(q.task) ? { 수행요소: optText(q.task) } : {}),
        난이도: q.difficulty, ...(optText(q.standard) ? { 성취기준: optText(q.standard) } : {}),
        답란줄수: q.lines, 정량단위: [], 정성단위: [],
      })),
    };
  }, revise);
}

function rubricStage(revise: boolean): StageFn {
  return makeStage(EXAM_RUBRIC_RULES, rubricField, (d, out) => {
    if (!d.문항.length || out.rubrics.length !== d.문항.length) bad('채점기준표 문항 수 불일치');
    return {
      ...d,
      생성정보: { 규칙: EXAM_RUBRIC_RULES, 일시: new Date().toISOString() },
      문항: d.문항.map((q, i) => {
        const r = out.rubrics[i]!, 문항 = q.번호;
        if (r.number !== 문항 || !r.mistakes.length || (q.유형 === '응답형' ? !r.qual.length : !r.quant.length)) bad(`${문항}번 기준 누락`);
        const item = {
          ...q,
          출제의도: r.intent,
          예상오답: r.mistakes,
          정량단위: r.quant.map(u => ({
            id: u.id, 문항, 설명: u.description, 배점: u.points, 정답: u.answer,
            ...(u.accepted.length ? { 허용: u.accepted } : {}),
            ...(u.keywords.length ? { 핵심: u.keywords } : {}),
            ...(q.유형 === '응답형' ? {} : { 유형: q.유형 }),
            ...(u.kind ? { 종류: u.kind } : {}),
          })),
          정성단위: r.qual.map(u => ({ id: u.id, 문항, 설명: u.description, 배점: u.points })),
          예시답안: r.samples.map(a => ({ 수준: a.level, 점수: a.score, 답안: a.answer, 해설: a.explanation })),
        };
        const max = itemPoints(item);
        if (r.samples.length !== 3 || new Set(r.samples.map(a => a.level)).size !== 3 ||
            r.samples.some(a => (a.level === '상' ? a.score !== max : a.level === '하' ? a.score !== 0 : a.score < 0 || a.score > max))) {
          bad(`${문항}번 예시답안 점수 오류`);
        }
        return item;
      }),
    };
  }, revise);
}

export const draftStimuli = stimulusStage(false);
export const reviseStimuli = stimulusStage(true);
export const draftExamItems = itemStage(false);
export const reviseExamItems = itemStage(true);
export const draftExamRubric = rubricStage(false);
export const reviseExamRubric = rubricStage(true);
