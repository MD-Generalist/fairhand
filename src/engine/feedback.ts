import type { ExamDoc } from '../core/exam.js';
import { DataError, type AnswerKey, type EssayFeedback, type Transcript } from '../core/types.js';
import { EngineError, withRetry, type Effort, type StructuredProvider, type StructuredRequest } from './provider.js';
import type { Rules } from './rules.js';

const str = { type: 'string' };
const points = { type: 'array', items: { type: 'object', properties: { quote: str, comment: str }, required: ['quote', 'comment'], additionalProperties: false } };

export function feedbackSchema(): Record<string, unknown> {
  return { type: 'object', properties: { summary: str, strengths: points, improvements: points }, required: ['summary', 'strengths', 'improvements'], additionalProperties: false };
}

export function feedbackReviewSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: { issues: { type: 'array', items: str }, summary: str, strengths: points, improvements: points },
    required: ['issues', 'summary', 'strengths', 'improvements'],
    additionalProperties: false,
  };
}

/** 세트에 원본/출제.json이 있으면 그 문항의 발문·작성 조건·점수별 예시답안을 피드백 참고 자료로 붙인다(신원 정보 없음) */
export interface FeedbackItemContext {
  prompt: string;
  conditions?: string[];
  samples?: { level: string; score: number; answer: string; explanation: string }[];
}

export function feedbackContextFromExam(doc: ExamDoc | null, 문항: number): FeedbackItemContext | undefined {
  const q = doc?.문항.find(x => x.번호 === 문항);
  if (!q) return undefined;
  return {
    prompt: q.발문,
    ...(q.조건?.length ? { conditions: q.조건 } : {}),
    ...(q.예시답안?.length ? { samples: q.예시답안.map(a => ({ level: a.수준, score: a.점수, answer: a.답안, explanation: a.해설 })) } : {}),
  };
}

function feedbackElements(key: AnswerKey, t: Transcript, 문항: number) {
  return key.정량.filter(u => u.유형 === '논술형' && u.문항 === 문항)
    .map(u => ({ id: u.id, description: u.설명, answer: u.정답, accepted: u.허용 ?? [], verdict: t.정량[u.id]?.판정 ?? '미채점' }));
}

/** 그 문항의 글 전체와 논술형 단위·판정(있으면 출제 발문·예시답안)만 보낸다. 학년·반·번호·이름과 다른 문항의 답은 보내지 않는다 */
export function feedbackRequest(key: AnswerKey, rules: Rules, t: Transcript, 문항: number, effort: Effort = 'medium', retryNote?: string, itemContext?: FeedbackItemContext): StructuredRequest {
  const essay = t.논술글?.[String(문항)];
  if (essay === undefined) throw new DataError(`${t.page}장: ${문항}번 글 전체가 없습니다. 다시 전사하면 받습니다`);
  const elements = feedbackElements(key, t, 문항);
  const payload = { question: 문항, elements, essay, ...(itemContext ? { itemContext } : {}), ...(retryNote ? { retryNote } : {}) };
  return { system: rules.본문.trimEnd(), user: JSON.stringify(payload), schema: feedbackSchema(), effort };
}

/** Reviewer 검토 요청: 생성된 피드백 초안을 6가지 기준(환각·과도한 칭찬·근거 없는 제안·판정 모순 등)으로 검토·수정한다 */
export function feedbackReviewRequest(
  key: AnswerKey,
  reviewRules: Rules,
  t: Transcript,
  문항: number,
  draftText: string,
  effort: Effort = 'medium',
  retryNote?: string,
  itemContext?: FeedbackItemContext,
): StructuredRequest {
  const essay = t.논술글?.[String(문항)] ?? '';
  const payload = {
    question: 문항,
    elements: feedbackElements(key, t, 문항),
    essay,
    draftFeedback: draftText,
    ...(itemContext ? { itemContext } : {}),
    ...(retryNote ? { retryNote } : {}),
  };
  return { system: reviewRules.본문.trimEnd(), user: JSON.stringify(payload), schema: feedbackReviewSchema(), effort };
}

const flat = (s: string): string => s.normalize('NFC').replace(/\s+/g, ' ').trim();
/** 모델이 quote 앞뒤에 따옴표를 덧씌워 돌려준 경우 바깥 쌍만 벗긴다 */
function stripOuterQuotes(s: string): string {
  const t = s.trim();
  const pairs: [string, string][] = [['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』']];
  for (const [l, r] of pairs) if (t.length >= 2 && t.startsWith(l) && t.endsWith(r)) return t.slice(1, -1).trim();
  return t;
}
const bad = (m: string): never => { throw new EngineError('invalid-output', `피드백 출력 검증 실패: ${m}`); };

/** 모델 출력을 선생님이 고칠 글 하나로. 인용이 학생 글에 그대로 없으면(공백·바깥 따옴표 차이만 허용) invalid-output */
export function feedbackText(raw: unknown, essay: string): string {
  const r = raw as { summary?: unknown; strengths?: unknown; improvements?: unknown } | null;
  if (typeof r?.summary !== 'string' || !Array.isArray(r.strengths) || !Array.isArray(r.improvements)) return bad('모양이 다름');
  if (!r.summary.trim()) return bad('전체 평(summary)이 비었음');
  const flatEssay = flat(essay);
  const lines = (title: string, xs: unknown[]): string[] => {
    const out = xs.map(x => {
      const { quote, comment } = (x ?? {}) as { quote?: unknown; comment?: unknown };
      if (typeof quote !== 'string' || typeof comment !== 'string' || !comment.trim()) return bad(`${title} 항목이 비었거나 글이 아님`);
      let shown = quote.trim();
      if (flat(shown)) {
        if (!flatEssay.includes(flat(shown))) {
          const unwrapped = stripOuterQuotes(shown);
          if (flat(unwrapped) && flatEssay.includes(flat(unwrapped))) shown = unwrapped;
          else return bad(`인용이 학생 글에 그대로 있지 않음: ${quote}`);
        }
      }
      return flat(shown) ? `- "${shown}": ${comment.trim()}` : `- ${comment.trim()}`;
    });
    return out.length ? ['', title, ...out] : [];
  };
  return [r.summary.trim(), ...lines('잘한 점', r.strengths), ...lines('고칠 점', r.improvements)].join('\n').trim();
}

export interface EssayFeedbackOptions {
  /** 출제 원안(원본/출제.json)의 문항 발문·예시답안 */
  itemContext?: FeedbackItemContext;
  /** 주면 Generator 뒤 Reviewer(feedback-review-v1) 단계로 한 번 더 검토·수정한다 */
  reviewRules?: Rules;
}

/** 한 장·한 문항의 피드백(feedback-v1, 선택으로 feedback-review-v1 검토). 저장은 부르는 쪽이 한다 */
export async function essayFeedback(
  provider: StructuredProvider,
  key: AnswerKey,
  rules: Rules,
  t: Transcript,
  문항: number,
  signal: AbortSignal,
  effort?: Effort,
  now: () => Date = () => new Date(),
  opts: EssayFeedbackOptions = {},
): Promise<{ 피드백: EssayFeedback; inputTokens?: number; outputTokens?: number }> {
  let req = feedbackRequest(key, rules, t, 문항, effort, undefined, opts.itemContext);
  const essay = t.논술글![String(문항)]!;
  let inputTokens: number | undefined, outputTokens: number | undefined;
  const addTokens = (raw: { inputTokens?: number; outputTokens?: number }) => {
    if (raw.inputTokens !== undefined) inputTokens = (inputTokens ?? 0) + raw.inputTokens;
    if (raw.outputTokens !== undefined) outputTokens = (outputTokens ?? 0) + raw.outputTokens;
  };

  let draftText = '';
  for (let attempt = 1; ; attempt++) {
    const raw = await withRetry(() => provider.complete(req, signal), signal);
    addTokens(raw);
    try { draftText = feedbackText(raw.output, essay); break; }
    catch (e) {
      if (!(e instanceof EngineError) || e.kind !== 'invalid-output' || attempt >= 2) throw e;
      // 같은 실수를 되풀이하지 않게 실패 까닭을 덧붙여 한 번만 다시 묻는다
      req = feedbackRequest(key, rules, t, 문항, effort, `${e.message}. quote는 학생 글(essay)에 있는 구절을 글자 그대로(따옴표 없이) 옮기거나 빈 문자열로 두세요.`, opts.itemContext);
    }
  }

  let finalText = draftText;
  let version = rules.버전;
  if (opts.reviewRules) {
    let revReq = feedbackReviewRequest(key, opts.reviewRules, t, 문항, draftText, effort, undefined, opts.itemContext);
    for (let attempt = 1; ; attempt++) {
      const raw = await withRetry(() => provider.complete(revReq, signal), signal);
      addTokens(raw);
      try { finalText = feedbackText(raw.output, essay); break; }
      catch (e) {
        if (!(e instanceof EngineError) || e.kind !== 'invalid-output' || attempt >= 2) throw e;
        revReq = feedbackReviewRequest(key, opts.reviewRules, t, 문항, draftText, effort, `${e.message}. quote는 학생 글(essay)에 있는 구절 그대로 옮기세요.`, opts.itemContext);
      }
    }
    version = `${rules.버전}+${opts.reviewRules.버전}`;
  }

  return { 피드백: { 글: finalText, 규칙: version, 일시: now().toISOString() }, inputTokens, outputTokens };
}
