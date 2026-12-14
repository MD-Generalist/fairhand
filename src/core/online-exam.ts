import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { ExamDoc, ExamItem } from './exam.js';
import { itemPoints } from './exam-check.js';
import { essayQuestions, unitPoints } from './key.js';
import { DataError, type AnswerKey } from './types.js';

export const ONLINE_EXAM_BASE_URL = 'https://blueshadow62.github.io/fairhand/exam/';
/** 글눈 공식 구글 설문지 템플릿(사본 만들기 전용, 뷰어 공유 폴더에 보관) */
export const ONLINE_FORM_TEMPLATE_URL = 'https://docs.google.com/forms/d/1cNDKXP-a3xV0gDZBtKlnawL-1ModyNsgjcd0wJQdSs0/copy';

/** 클립보드 자동 감지용: 구글 설문지 공개 응답 링크(viewform / formResponse / forms.gle 단축 링크)인지 검사 */
export function isGoogleFormPublicUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.hostname === 'forms.gle' && /^\/[a-zA-Z0-9_-]{4,}$/.test(u.pathname)) return true;
  return u.hostname === 'docs.google.com' && /^\/forms\/d\/e\/[a-zA-Z0-9_-]+/.test(u.pathname);
}

/** 교사의 구글 설문지(Google Form) 제출 설정. 한 번 설정해 두면 모든 시험에 재사용한다 */
export interface OnlineFormConfig {
  actionUrl: string;
  examCodeEntry: string;
  studentEntry: string;
  payloadEntry: string;
  formUrl?: string;
}

/** 학생 브라우저에 전달하는 시험 데이터. 정답·허용·핵심어·예시답안·출제의도는 절대 포함하지 않는다 */
export interface StudentExamPayload {
  v: 1;
  code: string;
  title: string;
  subject?: string;
  grade: number;
  classes: number[];
  nameRequired?: boolean;
  stimuli: { n: number; title?: string; type: string; content: string; source?: string }[];
  items: {
    n: number;
    prompt: string;
    conditions?: string[];
    type: string;
    points: number;
    lines: number;
    blanks?: { id: string; desc: string }[];
    unitIds: string[];
  }[];
  form?: { action: string; code: string; student: string; payload: string };
}

/** 구글 설문지 URL을 formResponse 제출 주소로 정규화한다 */
export function normalizeGoogleFormAction(rawUrl: string): string {
  let u: URL;
  try { u = new URL(rawUrl.trim()); }
  catch { throw new DataError('올바른 구글 설문지 주소(URL)가 아닙니다'); }
  if (u.protocol !== 'https:' || u.hostname !== 'docs.google.com') {
    throw new DataError('구글 설문지 주소(https://docs.google.com/forms/...)만 지원합니다');
  }
  const m = /^\/forms\/d\/e\/([a-zA-Z0-9_-]+)/.exec(u.pathname);
  if (!m) throw new DataError('구글 설문지 공개 응답 주소(/forms/d/e/.../viewform)를 넣어 주세요(편집 주소 /forms/d/.../edit 말고 보내기 링크)');
  return `https://docs.google.com/forms/d/e/${m[1]}/formResponse`;
}

/** 미리 채워진 링크(?entry.111=...&entry.222=...&entry.333=...)에서 3개 필드 번호를 바로 뽑는다 */
export function parsePrefilledFormUrl(rawUrl: string): OnlineFormConfig | null {
  let u: URL;
  try { u = new URL(rawUrl.trim()); } catch { return null; }
  const entries: string[] = [];
  for (const [k] of u.searchParams) {
    if (/^entry\.\d+$/.test(k) && !entries.includes(k)) entries.push(k);
  }
  if (entries.length < 3) return null;
  const actionUrl = normalizeGoogleFormAction(rawUrl);
  return { actionUrl, examCodeEntry: entries[0]!, studentEntry: entries[1]!, payloadEntry: entries[2]!, formUrl: rawUrl.trim() };
}

/**
 * 구글 설문지 공개 HTML의 FB_PUBLIC_LOAD_DATA_에서 입력 필드(entry.<id>) 3개를 자동으로 뽑는다.
 * 제목에 '시험/코드', '학생/학번', '답안/JSON'이 있으면 그 역할로 맞추고, 없으면 앞 3개 텍스트 칸을 순서대로 쓴다
 */
export function parseGoogleFormHtml(html: string, sourceUrl: string): OnlineFormConfig {
  const actionUrl = normalizeGoogleFormAction(sourceUrl);
  const m = /FB_PUBLIC_LOAD_DATA_\s*=\s*(\[[\s\S]*?\]);\s*<\/script>/.exec(html);
  if (!m) throw new DataError('구글 설문지 정보를 읽지 못했습니다. 설문지가 공개(응답 받기) 상태인지 확인하세요');
  let data: unknown;
  try { data = JSON.parse(m[1]!); }
  catch { throw new DataError('구글 설문지 구조를 해석하지 못했습니다'); }
  const fields: { title: string; entry: string }[] = [];
  const questions = (data as any)?.[1]?.[1];
  if (Array.isArray(questions)) {
    for (const q of questions) {
      const title = typeof q?.[1] === 'string' ? q[1] : '';
      const sub = q?.[4];
      if (!Array.isArray(sub)) continue;
      for (const s of sub) {
        const id = s?.[0];
        if (typeof id === 'number' && Number.isInteger(id)) fields.push({ title, entry: `entry.${id}` });
      }
    }
  }
  if (fields.length < 3) {
    throw new DataError(`구글 설문지에 최소 3개의 단답/장문 칸(시험코드, 학생정보, 답안JSON)이 필요합니다(현재 ${fields.length}개)`);
  }
  const used = new Set<string>();
  const pick = (re: RegExp): string | undefined => {
    const f = fields.find(x => !used.has(x.entry) && re.test(x.title));
    if (f) { used.add(f.entry); return f.entry; }
    return undefined;
  };
  const next = (): string => {
    const f = fields.find(x => !used.has(x.entry))!;
    used.add(f.entry);
    return f.entry;
  };
  const examCodeEntry = pick(/시험|코드|code/i) ?? next();
  const studentEntry = pick(/학생|학번|이름|student/i) ?? next();
  const payloadEntry = pick(/답안|제출|json|payload|answer/i) ?? next();
  return { actionUrl, examCodeEntry, studentEntry, payloadEntry, formUrl: sourceUrl.trim() };
}

/** 6자리 시험 코드 생성(헷갈리는 0/O/1/I 제외) */
export function makeExamCode(seed?: string): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let h = 2166136261;
  const src = seed ?? `${Date.now()}-${Math.random()}`;
  for (let i = 0; i < src.length; i++) { h ^= src.charCodeAt(i); h = Math.imul(h, 16777619); }
  let out = '';
  for (let i = 0; i < 6; i++) { out += chars[(h >>> (i * 5)) % chars.length]!; h = Math.imul(h ^ (i + 7), 16777619); }
  return out;
}

function itemLines(q: ExamItem): number {
  if (q.답란줄수 && q.답란줄수 > 0) return q.답란줄수;
  if (q.유형 === '빈칸형' || q.유형 === '단답형') return 1;
  if (q.유형 === '문장형') return 3;
  if (q.유형 === '논술형') return 8;
  return 4;
}

/** 출제 원안(ExamDoc)에서 정답·채점기준을 제외한 학생 응시용 페이로드를 만든다 */
export function buildStudentExamPayload(
  doc: ExamDoc,
  opts: { code?: string; nameRequired?: boolean; form?: OnlineFormConfig; variant?: string } = {},
): StudentExamPayload {
  const items = opts.variant ? (doc.변형버전?.find(v => v.이름 === opts.variant)?.문항 ?? doc.문항) : doc.문항;
  return {
    v: 1,
    code: (opts.code?.trim() || makeExamCode(`${doc.학기}|${doc.제목}|${opts.variant ?? ''}`)).toUpperCase(),
    title: opts.variant ? `${doc.제목} (${opts.variant})` : doc.제목,
    ...(doc.교과단원 ? { subject: doc.교과단원 } : {}),
    grade: doc.대상.학년,
    classes: [...doc.대상.반].sort((a, b) => a - b),
    ...(opts.nameRequired ? { nameRequired: true } : {}),
    stimuli: doc.제시자료.map(s => ({
      n: s.번호, ...(s.제목 ? { title: s.제목 } : {}), type: s.유형, content: s.내용, ...(s.출처 ? { source: s.출처 } : {}),
    })),
    items: items.map(q => ({
      n: q.번호,
      prompt: q.발문,
      ...(q.조건?.length ? { conditions: q.조건 } : {}),
      type: q.유형,
      points: itemPoints(q),
      lines: itemLines(q),
      ...(q.유형 === '빈칸형' && q.정량단위.length > 1 ? { blanks: q.정량단위.map(u => ({ id: u.id, desc: u.설명 })) } : {}),
      unitIds: [...q.정량단위.map(u => u.id), ...q.정성단위.map(u => u.id)],
    })),
    ...(opts.form ? { form: { action: opts.form.actionUrl, code: opts.form.examCodeEntry, student: opts.form.studentEntry, payload: opts.form.payloadEntry } } : {}),
  };
}

/** 출제 원안이 없는 기존 세트(AnswerKey + 원본/지문.txt)로도 온라인 응시 페이로드를 만든다 */
export function buildPayloadFromKey(
  key: AnswerKey,
  sourceText: string | undefined,
  opts: { code?: string; nameRequired?: boolean; form?: OnlineFormConfig } = {},
): StudentExamPayload {
  const essaySet = new Set(essayQuestions(key));
  const byQ = new Map<number, { qty: AnswerKey['정량']; qual: AnswerKey['정성'] }>();
  for (const u of key.정량) {
    const g = byQ.get(u.문항) ?? { qty: [], qual: [] };
    g.qty.push(u); byQ.set(u.문항, g);
  }
  for (const u of key.정성) {
    const g = byQ.get(u.문항) ?? { qty: [], qual: [] };
    g.qual.push(u); byQ.set(u.문항, g);
  }
  const items: StudentExamPayload['items'] = [...byQ.entries()].sort(([a], [b]) => a - b).map(([n, g]) => {
    const isEssay = essaySet.has(n) || g.qty.some(u => u.유형 === '논술형');
    const isQual = !g.qty.length && g.qual.length > 0;
    const type = isEssay ? '논술형' : isQual ? '응답형' : (g.qty[0]?.유형 ?? (g.qty.length > 1 ? '빈칸형' : '단답형'));
    const points = [...g.qty, ...g.qual].reduce((s, u) => s + unitPoints(u), 0);
    const prompt = isEssay
      ? `${n}번 논술형 문항에 답안을 작성하세요.`
      : (g.qty.length === 1 ? g.qty[0]!.설명 : g.qual.length === 1 ? g.qual[0]!.설명 : `${n}번 문항에 답하세요.`);
    return {
      n, prompt: prompt || `${n}번 문항`, type, points,
      lines: type === '논술형' ? 8 : type === '문장형' ? 3 : type === '응답형' ? 4 : 1,
      ...(type === '빈칸형' && g.qty.length > 1 ? { blanks: g.qty.map(u => ({ id: u.id, desc: u.설명 })) } : {}),
      unitIds: [...g.qty.map(u => u.id), ...g.qual.map(u => u.id)],
    };
  });
  return {
    v: 1,
    code: (opts.code?.trim() || makeExamCode(`${key.학기}|${key.세트}`)).toUpperCase(),
    title: key.글 || key.세트,
    grade: key.대상.학년,
    classes: [...key.대상.반].sort((a, b) => a - b),
    ...(opts.nameRequired ? { nameRequired: true } : {}),
    stimuli: sourceText?.trim() ? [{ n: 1, type: '글', content: sourceText.trim() }] : [],
    items,
    ...(opts.form ? { form: { action: opts.form.actionUrl, code: opts.form.examCodeEntry, student: opts.form.studentEntry, payload: opts.form.payloadEntry } } : {}),
  };
}

/** URL #hash용 압축 인코딩(deflate-raw + base64url). 브라우저 DecompressionStream('deflate-raw')와 호환된다 */
export function encodeExamHash(payload: StudentExamPayload): string {
  const compressed = deflateRawSync(Buffer.from(JSON.stringify(payload), 'utf-8'));
  return `z.${compressed.toString('base64url')}`;
}

export function decodeExamHash(hash: string): StudentExamPayload {
  const raw = hash.replace(/^#/, '');
  if (!raw.startsWith('z.')) throw new DataError('온라인 시험 링크 형식이 올바르지 않습니다');
  try {
    const json = inflateRawSync(Buffer.from(raw.slice(2), 'base64url')).toString('utf-8');
    const p = JSON.parse(json) as StudentExamPayload;
    if (p?.v !== 1 || typeof p.title !== 'string' || !Array.isArray(p.items)) throw new Error('invalid');
    return p;
  } catch {
    throw new DataError('온라인 시험 링크를 해독하지 못했습니다');
  }
}

export function buildOnlineExamUrl(payload: StudentExamPayload, baseUrl = ONLINE_EXAM_BASE_URL): { url: string; code: string; bytes: number; qrOk: boolean } {
  const hash = encodeExamHash(payload);
  const url = `${baseUrl}#${hash}`;
  return { url, code: payload.code, bytes: url.length, qrOk: url.length <= 2400 };
}
