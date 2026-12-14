import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadExcel } from './excel.js';
import { essayQuestions } from './key.js';
import { decideTwoStep } from './rejudge.js';
import { matchRoster } from './roster.js';
import { DataError, type AnswerKey, type Panjeong, type Student, type Transcript } from './types.js';

/** GitHub Pages 응시 화면이 구글 폼(또는 .json 백업)으로 제출하는 표준 답안 JSON */
export interface OnlineSubmission {
  v: 1;
  code: string;
  grade: number | null;
  class: number | null;
  number: number | null;
  name?: string | null;
  answers: Record<string, string>;
  essays?: Record<string, string>;
  blurCount?: number;
  elapsedSec?: number;
  submittedAt?: string;
}

/** 열 매핑. payloadCol이 있으면 답안JSON을 바로 읽고, 없으면 answers(단위 id 또는 'essay:<문항>') 열에서 읽는다 */
export interface OnlineColumnMap {
  examCodeCol?: number;
  payloadCol?: number;
  studentIdCol?: number;
  gradeCol?: number;
  classCol?: number;
  numberCol?: number;
  nameCol?: number;
  answers: Record<string, number>;
}

/** RFC-4180 CSV 파서(큰따옴표 안 줄바꿈·쉼표·"" 이스케이프 지원) */
export function parseCsv(text: string): string[][] {
  const s = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = false;
      } else cur += ch;
    } else {
      if (ch === '"') inQuotes = true;
      else if (ch === ',') { row.push(cur); cur = ''; }
      else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && s[i + 1] === '\n') i++;
        row.push(cur); cur = '';
        if (row.some(c => c.trim() !== '')) rows.push(row);
        row = [];
      } else cur += ch;
    }
  }
  row.push(cur);
  if (row.some(c => c.trim() !== '')) rows.push(row);
  return rows;
}

function decodeBuffer(buf: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch { return new TextDecoder('euc-kr').decode(buf); }
}

function cellToString(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    const o = v as { richText?: { text: string }[]; result?: unknown; text?: unknown };
    if (o.richText) return o.richText.map(x => x.text).join('');
    if ('formula' in o || 'sharedFormula' in o) return cellToString(o.result);
    if (o.text !== undefined) return String(o.text);
  }
  return String(v);
}

/** XLSX · CSV · JSON(단일 제출 또는 배열)을 공통 2차원 문자열 표(rows[0] = 머리글)로 읽는다 */
export async function readOnlineTable(filePath: string): Promise<string[][]> {
  const ext = path.extname(filePath).toLowerCase();
  const where = path.basename(filePath);
  const buf = await readFile(filePath);
  if (ext === '.csv') {
    const rows = parseCsv(decodeBuffer(buf));
    if (rows.length < 2) throw new DataError(`${where}: 응답 행이 없습니다`);
    return rows;
  }
  if (ext === '.xlsx') {
    const wb = new (await loadExcel()).Workbook();
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
    const ws = wb.worksheets[0];
    if (!ws) throw new DataError(`${where}: 시트가 없습니다`);
    const rows: string[][] = [];
    ws.eachRow({ includeEmpty: false }, row => {
      const vals = (row.values as unknown[]).slice(1).map(cellToString);
      if (vals.some(c => c.trim() !== '')) rows.push(vals);
    });
    if (rows.length < 2) throw new DataError(`${where}: 응답 행이 없습니다`);
    return rows;
  }
  if (ext === '.json') {
    let parsed: unknown;
    try { parsed = JSON.parse(decodeBuffer(buf)); }
    catch { throw new DataError(`${where}: JSON을 읽지 못했습니다`); }
    const list = Array.isArray(parsed) ? parsed : [parsed];
    if (!list.length) throw new DataError(`${where}: 응답이 비어 있습니다`);
    return [
      ['시험코드', '학생정보', '답안JSON'],
      ...list.map(item => {
        const o = (item ?? {}) as Partial<OnlineSubmission>;
        const who = [o.grade, o.class, o.number].every(n => typeof n === 'number') ? `${o.grade}-${o.class}-${o.number}${o.name ? ` ${o.name}` : ''}` : String(o.name ?? '');
        return [String(o.code ?? ''), who, JSON.stringify(item)];
      }),
    ];
  }
  throw new DataError(`${where}: 온라인 응답은 xlsx, csv, json 파일만 지원합니다`);
}

/** 학번 문자열('2-3-15', '2학년 3반 15번 홍길동', '20315', '315')에서 학년·반·번호·이름을 뽑는다 */
export function parseStudentIdText(raw: string, defaultGrade?: number): { 학년: number | null; 반: number | null; 번호: number | null; 이름: string | null } {
  const s = raw.trim();
  if (!s) return { 학년: null, 반: null, 번호: null, 이름: null };
  // 1) "2학년 3반 15번 홍길동" 또는 "2-3-15 홍길동"
  let m = /^(\d{1,2})\s*(?:학년|[-./])\s*(\d{1,2})\s*(?:반|[-./])\s*(\d{1,2})\s*번?\s*(.*)$/.exec(s);
  if (m) return { 학년: Number(m[1]), 반: Number(m[2]), 번호: Number(m[3]), 이름: m[4]!.trim() || null };
  // 2) 5자리 학번 "20315" (학년 1자리 + 반 2자리 + 번호 2자리) 또는 4자리 "2315" (학년 1 + 반 1 + 번호 2)
  m = /^(\d{5})\s*(.*)$/.exec(s);
  if (m) {
    const code = m[1]!;
    return { 학년: Number(code[0]), 반: Number(code.slice(1, 3)), 번호: Number(code.slice(3, 5)), 이름: m[2]!.trim() || null };
  }
  m = /^(\d{4})\s*(.*)$/.exec(s);
  if (m) {
    const code = m[1]!;
    return { 학년: Number(code[0]), 반: Number(code[1]), 번호: Number(code.slice(2, 4)), 이름: m[2]!.trim() || null };
  }
  // 3) 3자리 "315" (반 1 + 번호 2, 기본 학년 사용)
  m = /^(\d{3})\s*(.*)$/.exec(s);
  if (m && defaultGrade) {
    const code = m[1]!;
    return { 학년: defaultGrade, 반: Number(code[0]), 번호: Number(code.slice(1, 3)), 이름: m[2]!.trim() || null };
  }
  return { 학년: null, 반: null, 번호: null, 이름: s };
}

/** 머리글과 첫 몇 행을 보고 열 매핑을 자동 추정한다 */
export function guessColumnMap(headers: string[], key: AnswerKey, sampleRows: string[][] = []): OnlineColumnMap {
  const map: OnlineColumnMap = { answers: {} };
  const norm = headers.map(h => h.trim().toLowerCase());
  const find = (re: RegExp) => norm.findIndex(h => re.test(h));

  // 답안JSON 열이 실제 JSON을 담고 있거나 머리글로 드러나면 자동 감지
  const payloadByHeader = find(/답안\s*json|payload|제출\s*json/);
  const payloadByValue = sampleRows.length
    ? headers.findIndex((_, ci) => sampleRows.some(r => { const v = (r[ci] ?? '').trim(); return v.startsWith('{') && v.includes('"answers"'); }))
    : -1;
  const payloadCol = payloadByHeader >= 0 ? payloadByHeader : payloadByValue;
  if (payloadCol >= 0) map.payloadCol = payloadCol;

  const codeCol = find(/시험\s*코드|exam\s*code|^코드$/);
  if (codeCol >= 0) map.examCodeCol = codeCol;
  const idCol = find(/학번|학생\s*정보|student/);
  if (idCol >= 0) map.studentIdCol = idCol;
  const gCol = find(/^학년$|grade/);
  if (gCol >= 0) map.gradeCol = gCol;
  const cCol = find(/^반$|class/);
  if (cCol >= 0) map.classCol = cCol;
  const nCol = find(/^번호$|number|no\.?$/);
  if (nCol >= 0) map.numberCol = nCol;
  const nameCol = find(/^이름$|^성명$|name/);
  if (nameCol >= 0) map.nameCol = nameCol;

  // 일반 설문 시트용 문항/단위 열 자동 추정
  const essayQs = new Set(essayQuestions(key));
  for (const q of essayQs) {
    const idx = headers.findIndex(h => new RegExp(`(^|\\D)${q}\\s*번|Q\\s*${q}\\b|문항\\s*${q}\\b`, 'i').test(h));
    if (idx >= 0) map.answers[`essay:${q}`] = idx;
  }
  for (const u of [...key.정량, ...key.정성]) {
    if ('유형' in u && u.유형 === '논술형') continue;
    const escapedId = u.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let idx = headers.findIndex(h => new RegExp(`(^|[^\\w-])${escapedId}([^\\w-]|$)`, 'i').test(h));
    if (idx < 0 && key.정량.filter(x => x.문항 === u.문항).length + key.정성.filter(x => x.문항 === u.문항).length === 1) {
      idx = headers.findIndex(h => new RegExp(`(^|\\D)${u.문항}\\s*번|Q\\s*${u.문항}\\b|문항\\s*${u.문항}\\b`, 'i').test(h));
    }
    if (idx >= 0) map.answers[u.id] = idx;
  }
  return map;
}

/** 시트에서 발견된 고유 시험코드 목록(필터 선택용) */
export function extractExamCodes(rows: string[][], map: OnlineColumnMap): string[] {
  const codes = new Set<string>();
  for (const r of rows.slice(1)) {
    if (map.examCodeCol !== undefined) {
      const c = (r[map.examCodeCol] ?? '').trim().toUpperCase();
      if (c) codes.add(c);
    } else if (map.payloadCol !== undefined) {
      try {
        const p = JSON.parse(r[map.payloadCol] ?? '') as Partial<OnlineSubmission>;
        if (typeof p.code === 'string' && p.code.trim()) codes.add(p.code.trim().toUpperCase());
      } catch { /* 무시 */ }
    }
  }
  return [...codes].sort();
}

const toIntOrNull = (s: string | undefined): number | null => {
  if (!s) return null;
  const m = /(\d+)/.exec(s.trim());
  return m ? Number(m[1]) : null;
};

/**
 * 온라인 응답 행들을 글눈 Transcript 배열로 변환한다.
 * 빈칸·정답 정확 일치·사례는 decideTwoStep으로 즉시 채점하고, 나머지는 '미채점'으로 두어 2단계 AI 채점으로 이어지게 한다
 */
export function rowsToTranscripts(
  rows: string[][],
  key: AnswerKey,
  map: OnlineColumnMap,
  opts: { startPage: number; examCodeFilter?: string; roster?: Student[] | null; now?: Date },
): { transcripts: Transcript[]; skipped: number; warnings: string[] } {
  const now = (opts.now ?? new Date()).toISOString();
  const filterCode = opts.examCodeFilter?.trim().toUpperCase() || null;
  const essayQs = new Set(essayQuestions(key));
  const transcripts: Transcript[] = [];
  const warnings: string[] = [];
  let skipped = 0;
  let page = opts.startPage;

  rows.slice(1).forEach((row, idx) => {
    const line = idx + 2;
    if (!row.some(c => c.trim() !== '')) return;

    let sub: OnlineSubmission | null = null;
    if (map.payloadCol !== undefined && (row[map.payloadCol] ?? '').trim()) {
      try { sub = JSON.parse(row[map.payloadCol]!) as OnlineSubmission; }
      catch { warnings.push(`${line}행: 답안JSON을 읽지 못해 건너뛰었습니다`); skipped++; return; }
    }

    const rowCode = (sub?.code || (map.examCodeCol !== undefined ? row[map.examCodeCol] : '') || '').trim().toUpperCase();
    if (filterCode && rowCode !== filterCode) { skipped++; return; }

    // 학생 정보 구성
    let 학년: number | null = sub?.grade ?? null;
    let 반: number | null = sub?.class ?? null;
    let 번호: number | null = sub?.number ?? null;
    let 이름: string | null = (sub?.name ?? '').trim() || null;
    if (map.studentIdCol !== undefined && (학년 === null || 반 === null || 번호 === null)) {
      const p = parseStudentIdText(row[map.studentIdCol] ?? '', key.대상.학년);
      학년 ??= p.학년; 반 ??= p.반; 번호 ??= p.번호; 이름 ??= p.이름;
    }
    if (map.gradeCol !== undefined && 학년 === null) 학년 = toIntOrNull(row[map.gradeCol]);
    if (map.classCol !== undefined && 반 === null) 반 = toIntOrNull(row[map.classCol]);
    if (map.numberCol !== undefined && 번호 === null) 번호 = toIntOrNull(row[map.numberCol]);
    if (map.nameCol !== undefined && !이름) 이름 = (row[map.nameCol] ?? '').trim() || null;
    if (학년 === null && (반 !== null || 번호 !== null)) 학년 = key.대상.학년;

    // 정량·정성·논술글 구성
    const 정량: Transcript['정량'] = {};
    const 정성: Transcript['정성'] = {};
    const 논술글: Record<string, string> = {};

    for (const q of essayQs) {
      const k = String(q);
      const fromSub = sub?.essays?.[k] ?? sub?.answers?.[`q:${q}`] ?? sub?.answers?.[`essay:${q}`];
      const fromCol = map.answers[`essay:${q}`] !== undefined ? (row[map.answers[`essay:${q}`]!] ?? '') : '';
      논술글[k] = (fromSub ?? fromCol).trim();
    }

    // 요소형 문항이 단일 답으로 들어온 경우 줄바꿈으로 나누거나 첫 단위에 배치해 2단계 AI 채점이 요소별로 배정하게 한다
    const elemSplit = new Map<number, string[]>();
    for (const u of key.정량) {
      if (u.유형 !== '요소형' || elemSplit.has(u.문항)) continue;
      const group = key.정량.filter(x => x.유형 === '요소형' && x.문항 === u.문항);
      const combined = sub?.answers?.[`q:${u.문항}`];
      if (combined !== undefined) {
        const parts = combined.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        if (parts.length > 1 && parts.length <= group.length) elemSplit.set(u.문항, parts);
        else elemSplit.set(u.문항, [combined.trim()]);
      }
    }

    const elemIndex = new Map<number, number>();
    for (const u of key.정량) {
      let ans = '';
      if (u.유형 === '논술형') {
        ans = ''; // 2단계 AI 채점이 논술글에서 뽑아 판정한다
      } else if (u.유형 === '요소형' && elemSplit.has(u.문항)) {
        const i = elemIndex.get(u.문항) ?? 0;
        elemIndex.set(u.문항, i + 1);
        ans = elemSplit.get(u.문항)![i] ?? '';
      } else {
        const fromSub = sub?.answers?.[u.id] ?? (key.정량.filter(x => x.문항 === u.문항).length === 1 ? sub?.answers?.[`q:${u.문항}`] : undefined);
        const fromCol = map.answers[u.id] !== undefined ? (row[map.answers[u.id]!] ?? '') : '';
        ans = (fromSub ?? fromCol).trim();
      }
      정량[u.id] = { 답: ans, 판정: '미채점' as Panjeong };
    }

    for (const u of key.정성) {
      const fromSub = sub?.answers?.[u.id] ?? sub?.answers?.[`q:${u.문항}`];
      const fromCol = map.answers[u.id] !== undefined ? (row[map.answers[u.id]!] ?? '') : '';
      const ans = (fromSub ?? fromCol).trim();
      정성[u.id] = { 응답: ans.length > 0, 답: ans };
    }

    const 비고: string[] = [];
    if (sub?.blurCount && sub.blurCount > 0) 비고.push(`온라인 제출: 창 이탈 ${sub.blurCount}회`);

    const base: Transcript = {
      page: page++,
      학년, 반, 번호, 이름,
      식별확신: 학년 !== null && 반 !== null && 번호 !== null ? '확실' : '불명',
      정량, 정성, 비고,
      확인완료: false,
      ...(Object.keys(논술글).length ? { 논술글 } : {}),
      전사정보: { 엔진: '사람', 모델: 'online', effort: 'none', 규칙: 'online-v1', 일시: now },
    };

    const ds = decideTwoStep(key, base);
    const judged: Transcript = {
      ...base,
      정량: Object.fromEntries(Object.entries(base.정량).map(([id, v]) => [id, { ...v, 판정: ds[id]?.판정 ?? '미채점' }])),
    };
    transcripts.push(opts.roster ? matchRoster(judged, key, opts.roster).transcript : judged);
  });

  return { transcripts, skipped, warnings };
}
