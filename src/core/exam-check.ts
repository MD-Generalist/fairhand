import { examToKey, type ExamDoc, type ExamItem } from './exam.js';
import { fullScore, keyProblems, unitPoints, roundScore } from './key.js';
import { KDOT } from './kdot.js';

const flat = (s: string) => s.normalize('NFC').replace(/[\s\p{P}]/gu, '');

export function checkItem(q: ExamItem): string[] {
  const level = KDOT[q.kdot], warnings: string[] = [];
  if (!level || !level.추천유형.includes(q.유형)) warnings.push('K-DOT 수준과 문항 유형을 확인하세요');
  if (level && !level.반응지시어.some(x => flat(q.발문).includes(flat(x))) &&
      Object.values(KDOT).some(l => l.반응지시어.some(x => flat(q.발문).includes(flat(x))))) {
    warnings.push('다른 K-DOT 수준의 반응 지시어가 있습니다');
  }
  return warnings.map(w => q.번호 + '번 ' + w);
}

export function itemPoints(q: ExamItem): number {
  return roundScore([...q.정량단위, ...q.정성단위].reduce((s, u) => s + unitPoints(u), 0));
}

export function checkExam(doc: ExamDoc, targetPoints?: number): string[] {
  const key = examToKey(doc), total = fullScore(key);
  const warnings = keyProblems(key);
  const sources = doc.제시자료.map(s => flat(s.내용));
  if (targetPoints !== undefined && total !== targetPoints) warnings.push('배점 합계 ' + total + '점이 목표 만점 ' + targetPoints + '점과 다릅니다');
  if (!doc.문항.length) warnings.push('문항이 없습니다');
  doc.문항.forEach((q, i) => {
    if (q.번호 !== i + 1) warnings.push('문항 번호 누락 또는 중복 (' + (i + 1) + '번 확인)');
    warnings.push(...checkItem(q));
    const units = [...q.정량단위, ...q.정성단위];
    if (!units.length) warnings.push(q.번호 + '번 채점 단위가 없습니다');
    if (q.유형 === '요소형' && q.정량단위.length === 1) warnings.push(q.번호 + '번 요소형 단위가 하나뿐입니다');
    for (const u of units) if (!u.문항 || u.문항 !== q.번호) warnings.push(u.id + ' 문항 번호 누락 또는 불일치');
    for (const u of q.정량단위) {
      const type = u.유형 ?? q.유형, answer = flat(u.정답);
      if (!answer) warnings.push(u.id + ' 정답이 비었습니다');
      if (type === '빈칸형' || type === '단답형') {
        if (answer.length > 20) warnings.push(u.id + ' 정답이 깁니다. 문장형도 고려하세요');
        if (/또는|혹은|[,/|;·]/.test(u.정답)) warnings.push(u.id + ' 복수 정답 소지가 있습니다. 허용 답을 확인하세요');
      }
      if (type === '문장형' && !u.핵심?.some(x => x.trim())) warnings.push(u.id + ' 문장형 핵심어가 없습니다');
      if (type === '논술형' && u.종류 === '인용' && (!answer || !sources.some(s => s.includes(answer)))) warnings.push(u.id + ' 인용 문장이 제시자료 원문에 없습니다');
    }
    const samples = q.예시답안;
    if (samples && (samples.length !== 3 || new Set(samples.map(a => a.수준)).size !== 3 ||
        samples.some(a => a.수준 === '상' ? a.점수 !== itemPoints(q) : a.수준 === '하' ? a.점수 !== 0 : a.점수 > itemPoints(q)))) {
      warnings.push(q.번호 + '번 예시답안 점수와 배점을 확인하세요');
    }
  });
  return warnings;
}
