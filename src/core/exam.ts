import { keyProblems } from './key.js';
import { DataError, type AnswerKey, type QtyUnit, type QualUnit, type UnitType } from './types.js';

export type KDotLevel = 1 | 2 | 3 | 4 | 5;
export type ExamDifficulty = '하' | '중' | '상';
export interface SampleAnswer { 수준: ExamDifficulty; 점수: number; 답안: string; 해설: string }
export interface Stimulus { 번호: number; 제목?: string; 유형: '글' | '표' | '사례' | '대화' | '기타'; 내용: string; 출처?: string }
export interface ExamItem {
  번호: number; 발문: string; 조건?: string[]; 유형: UnitType | '응답형'; kdot: KDotLevel;
  수행요소?: string; 난이도: ExamDifficulty; 성취기준?: string; 출제의도?: string;
  예상오답?: string[]; 예시답안?: SampleAnswer[]; 정량단위: QtyUnit[]; 정성단위: QualUnit[]; 답란줄수?: number;
}
export interface ExamDoc {
  버전: 'exam-v1'; 제목: string; 학기: string; 교과단원?: string;
  대상: { 학년: number; 반: number[] }; 성취기준: string[]; 평가요소: string[];
  제시자료: Stimulus[]; 문항: ExamItem[];
  변형버전?: { 이름: string; 문항: ExamItem[] }[];
  생성정보?: { 규칙: string; 일시: string };
}

export const itemTypes: ExamItem['유형'][] = ['빈칸형', '단답형', '문장형', '요소형', '논술형', '응답형'];
export const stimulusTypes: Stimulus['유형'][] = ['글', '표', '사례', '대화', '기타'];
export const difficulties: ExamDifficulty[] = ['하', '중', '상'];

export function examToKey(doc: ExamDoc): AnswerKey {
  return { 세트: doc.제목, 글: doc.제목, 학기: doc.학기, 대상: { 학년: doc.대상.학년, 반: [...doc.대상.반] },
    확인: { 완료: false },
    정량: doc.문항.flatMap(q => q.정량단위.map(u => ({ ...u, 유형: u.유형 ?? (q.유형 === '응답형' ? undefined : q.유형) }))),
    정성: doc.문항.flatMap(q => q.정성단위.map(u => ({ ...u }))) };
}

export function examSourceText(doc: ExamDoc): string {
  return doc.제시자료.map(s => [s.제목, s.내용, s.출처].filter(Boolean).join('\n')).join('\n\n');
}

const text = (x: unknown) => typeof x === 'string' && !!x.trim();
const optional = (x: unknown) => x === undefined || typeof x === 'string';
const list = (x: unknown) => Array.isArray(x) && x.every(text);
const positive = (x: number) => Number.isSafeInteger(x) && x > 0;

/** 출제 중에는 문항이나 채점 단위가 아직 없을 수 있다. */
export function parseExamDoc(raw: unknown, where = '원본/출제.json'): ExamDoc {
  const fail = (reason: string): never => { throw new DataError(`${where}: ${reason}`); };
  let d: ExamDoc;
  try { d = typeof raw === 'string' ? JSON.parse(raw) : raw as ExamDoc; }
  catch { return fail('JSON을 읽을 수 없습니다'); }
  if (d?.버전 !== 'exam-v1' || !text(d.제목) || !text(d.학기) || !optional(d.교과단원) ||
      !positive(d.대상?.학년) || !Array.isArray(d.대상.반) || !d.대상.반.length || !d.대상.반.every(positive) ||
      !list(d.성취기준) || !list(d.평가요소)) fail('시험 기본 정보가 잘못되었습니다');
  if (!Array.isArray(d.제시자료) || d.제시자료.some((s, i) => s?.번호 !== i + 1 || !stimulusTypes.includes(s.유형) ||
      !text(s.내용) || !optional(s.제목) || !optional(s.출처))) fail('제시자료 번호·유형·내용을 확인하세요');
  function items(문항: ExamItem[]): void {
    if (!Array.isArray(문항)) fail('문항 목록이 없습니다');
    문항.forEach((q, i) => {
      if (q?.번호 !== i + 1 || !text(q.발문) || !itemTypes.includes(q.유형) || !positive(q.kdot) || q.kdot > 5 ||
          !difficulties.includes(q.난이도) || ![q.수행요소, q.성취기준, q.출제의도].every(optional) ||
          (q.답란줄수 !== undefined && !positive(q.답란줄수)) || (q.조건 !== undefined && !list(q.조건)) ||
          (q.예상오답 !== undefined && !list(q.예상오답))) fail(`${i + 1}번 문항 정보가 잘못되었습니다`);
      if (q.예시답안 !== undefined && (!Array.isArray(q.예시답안) || q.예시답안.some(a =>
        !difficulties.includes(a?.수준) || !Number.isFinite(a.점수) || a.점수 < 0 || !text(a.답안) || !text(a.해설)))) fail(`${q.번호}번 예시답안을 확인하세요`);
      if (!Array.isArray(q.정량단위) || !Array.isArray(q.정성단위) ||
          [...q.정량단위, ...q.정성단위].some(u => u?.문항 !== q.번호 || typeof u.설명 !== 'string') ||
          q.정량단위.some(u => !text(u.정답) || q.유형 === '응답형' || (u.유형 !== undefined && u.유형 !== q.유형) ||
            (u.종류 !== undefined && q.유형 !== '논술형'))) fail(`${q.번호}번 채점 단위를 확인하세요`);
    });
    const errors = keyProblems(examToKey({ ...d, 문항 }));
    if (errors.length) fail(errors.join('\n'));
  }
  items(d.문항);
  if (d.변형버전 !== undefined) {
    if (!Array.isArray(d.변형버전)) fail('변형버전은 목록이어야 합니다');
    for (const v of d.변형버전) { if (!text(v?.이름)) fail('변형 이름이 없습니다'); items(v.문항); }
  }
  if (d.생성정보 !== undefined && (!text(d.생성정보?.규칙) || !text(d.생성정보.일시))) fail('생성정보를 확인하세요');
  return d;
}
