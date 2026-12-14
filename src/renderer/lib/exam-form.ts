import { parseExamDoc, type ExamDifficulty, type ExamDoc, type ExamItem, type KDotLevel, type Stimulus } from '../../core/exam.js';

export type ExamStep = 0 | 1 | 2 | 3;

export interface ExamWizardDraft {
  step: ExamStep;
  doc: ExamDoc;
  targetPoints: number;
  targetCount: number;
  kdotTarget: KDotLevel[];
  difficultyTarget: ExamDifficulty;
  extraCondition: string;
  referenceText: string;
  stimulusMode: '직접' | '생성';
  stimulusCondition: string;
  checks: { stimuli: string[]; items: string[]; rubric: string[] };
  history: { stimuli: string[]; items: string[]; rubric: string[] };
}

export const EXAM_DRAFT_KEY = 'geulnun.examWizard.draft.v1';

export function defaultExamSemester(d = new Date()): string {
  const m = d.getMonth() + 1;
  if (m >= 3 && m <= 8) return `${d.getFullYear()} 1학기`;
  return `${m <= 2 ? d.getFullYear() - 1 : d.getFullYear()} 2학기`;
}

export function newExamDraft(d = new Date()): ExamWizardDraft {
  return {
    step: 0,
    doc: {
      버전: 'exam-v1',
      제목: '',
      학기: defaultExamSemester(d),
      대상: { 학년: 1, 반: [1] },
      성취기준: [],
      평가요소: [],
      제시자료: [],
      문항: [],
    },
    targetPoints: 10,
    targetCount: 3,
    kdotTarget: [2, 3, 4],
    difficultyTarget: '중',
    extraCondition: '',
    referenceText: '',
    stimulusMode: '직접',
    stimulusCondition: '',
    checks: { stimuli: [], items: [], rubric: [] },
    history: { stimuli: [], items: [], rubric: [] },
  };
}

export const splitLines = (s: string): string[] => s.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
export const splitComma = (s: string): string[] => s.split(/[,，]/).map(x => x.trim()).filter(Boolean);

export function parseExamClasses(s: string): number[] {
  const nums = s.split(/[\s,·]+/).map(x => Number(x.trim())).filter(n => Number.isInteger(n) && n > 0);
  return [...new Set(nums)].sort((a, b) => a - b);
}

export function renumberStimuli(list: Stimulus[]): Stimulus[] {
  return list.map((s, i) => ({ ...s, 번호: i + 1 }));
}

export function renumberItems(list: ExamItem[]): ExamItem[] {
  return list.map((q, i) => {
    const 번호 = i + 1;
    return {
      ...q,
      번호,
      정량단위: q.정량단위.map(u => ({ ...u, 문항: 번호 })),
      정성단위: q.정성단위.map(u => ({ ...u, 문항: 번호 })),
    };
  });
}

export const emptyStimulus = (nextNo: number): Stimulus => ({ 번호: nextNo, 유형: '글', 내용: '' });

export const emptyExamItem = (nextNo: number): ExamItem => ({
  번호: nextNo,
  발문: '',
  유형: '문장형',
  kdot: 2,
  난이도: '중',
  답란줄수: 3,
  정량단위: [],
  정성단위: [],
});

export function buildStimulusCondition(d: ExamWizardDraft): string {
  return [
    `모드: ${d.stimulusMode === '직접' ? '직접 입력·첨부 자료 분석' : 'AI 제시자료 생성'}`,
    d.doc.교과단원 ? `교과·단원: ${d.doc.교과단원}` : '',
    `대상: ${d.doc.대상.학년}학년`,
    `목표 난이도: ${d.difficultyTarget}`,
    d.stimulusCondition.trim() ? `제시자료 조건: ${d.stimulusCondition.trim()}` : '',
    d.extraCondition.trim() ? `추가 조건: ${d.extraCondition.trim()}` : '',
  ].filter(Boolean).join('\n');
}

export function buildItemCondition(d: ExamWizardDraft): string {
  return [
    `목표 문항 수: ${d.targetCount}문항`,
    `목표 만점: ${d.targetPoints}점`,
    `목표 K-DOT 수준: ${d.kdotTarget.length ? d.kdotTarget.map(n => `K-DOT ${n}`).join(', ') : '적절히 배분'}`,
    `목표 난이도: ${d.difficultyTarget}`,
    d.extraCondition.trim() ? `추가 조건: ${d.extraCondition.trim()}` : '',
  ].filter(Boolean).join('\n');
}

export function buildRubricCondition(d: ExamWizardDraft): string {
  return [
    `목표 만점: ${d.targetPoints}점 (모든 문항 채점 단위 배점 합계를 이 점수에 맞출 것)`,
    d.extraCondition.trim() ? `추가 조건: ${d.extraCondition.trim()}` : '',
  ].filter(Boolean).join('\n');
}

/** 0단계 입력 검증: 통과하면 null, 아니면 안내 메시지 */
export function validateDesignStep(d: ExamWizardDraft): string | null {
  if (!d.doc.제목.trim()) return '시험 제목을 입력하세요.';
  if (!d.doc.학기.trim()) return '학기를 입력하세요.';
  if (!Number.isInteger(d.doc.대상.학년) || d.doc.대상.학년 < 1) return '학년은 1 이상의 정수여야 합니다.';
  if (!d.doc.대상.반.length) return '대상 반을 하나 이상 입력하세요.';
  if (!Number.isFinite(d.targetPoints) || d.targetPoints <= 0) return '목표 만점은 0보다 커야 합니다.';
  if (!Number.isInteger(d.targetCount) || d.targetCount < 1) return '목표 문항 수는 1 이상이어야 합니다.';
  return null;
}

export function saveExamDraft(storage: Pick<Storage, 'setItem'>, draft: ExamWizardDraft): void {
  try { storage.setItem(EXAM_DRAFT_KEY, JSON.stringify(draft)); } catch { /* 저장 공간 부족은 무시 */ }
}

export function clearExamDraft(storage: Pick<Storage, 'removeItem'>): void {
  try { storage.removeItem(EXAM_DRAFT_KEY); } catch { /* 무시 */ }
}

export function loadSavedExamDraft(storage: Pick<Storage, 'getItem'>): ExamWizardDraft | null {
  try {
    const raw = storage.getItem(EXAM_DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ExamWizardDraft>;
    if (!parsed || typeof parsed !== 'object' || !parsed.doc) return null;
    // 제목이 아직 비어 있는 미완성 초안도 이어서 쓸 수 있게 기본 모양만 확인하고, 내용이 있으면 parseExamDoc으로 점검한다
    const base = newExamDraft();
    const merged: ExamWizardDraft = {
      ...base,
      ...parsed,
      step: ([0, 1, 2, 3].includes(parsed.step as number) ? parsed.step : 0) as ExamStep,
      stimulusMode: parsed.stimulusMode === '생성' ? '생성' : '직접',
      checks: { stimuli: parsed.checks?.stimuli ?? [], items: parsed.checks?.items ?? [], rubric: parsed.checks?.rubric ?? [] },
      history: { stimuli: parsed.history?.stimuli ?? [], items: parsed.history?.items ?? [], rubric: parsed.history?.rubric ?? [] },
    };
    if (merged.doc.제목?.trim() && merged.doc.문항?.length) parseExamDoc(merged.doc);
    return merged;
  } catch {
    return null;
  }
}
