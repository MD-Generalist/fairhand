import {
  buildOnlineExamUrl, buildPayloadFromKey, buildStudentExamPayload, normalizeGoogleFormAction,
  parseGoogleFormHtml, parsePrefilledFormUrl, type OnlineFormConfig,
} from '../core/online-exam.js';
import {
  extractExamCodes, guessColumnMap, readOnlineTable, rowsToTranscripts, type OnlineColumnMap,
} from '../core/online-import.js';
import { listPages, loadSet, readSourceText, saveTranscript } from '../core/setio.js';
import { DataError, type Student } from '../core/types.js';
import { readExamDoc } from './exam.js';
import { rebuildResult } from './results.js';

export interface OnlineLinkResult { url: string; code: string; bytes: number; qrOk: boolean }
export interface OnlineImportPreview {
  headers: string[];
  sampleRows: string[][];
  totalRows: number;
  guessedMap: OnlineColumnMap;
  examCodes: string[];
}
export interface OnlineImportResult {
  추가: number;
  건너뜀: number;
  경고: string[];
  엑셀?: string;
  엑셀오류?: string;
}

/** 구글 설문지 공개 링크(또는 단축 링크 forms.gle / 미리 채워진 링크)에서 제출 주소와 3개 필드 번호(entry.xxx)를 자동으로 읽는다 */
export async function inspectGoogleFormUrl(rawUrl: string, fetchFn: typeof fetch = fetch): Promise<OnlineFormConfig> {
  const prefilled = parsePrefilledFormUrl(rawUrl);
  if (prefilled) return prefilled;
  const trimmed = rawUrl.trim();
  let u: URL;
  try { u = new URL(trimmed); }
  catch { throw new DataError('올바른 구글 설문지 주소(URL)가 아닙니다'); }
  const viewUrl = u.protocol === 'https:' && u.hostname === 'forms.gle'
    ? trimmed
    : normalizeGoogleFormAction(trimmed).replace(/\/formResponse$/, '/viewform');
  let res: Response;
  try { res = await fetchFn(viewUrl, { redirect: 'follow' }); }
  catch (e) { throw new DataError(`구글 설문지에 연결하지 못했습니다: ${(e as Error).message}`); }
  if (!res.ok) throw new DataError(`구글 설문지를 열지 못했습니다(HTTP ${res.status}). 설문지를 [게시]했는지 확인하세요`);
  const finalUrl = res.url && res.url.startsWith('https://docs.google.com/forms/d/e/') ? res.url : viewUrl;
  return parseGoogleFormHtml(await res.text(), finalUrl);
}

/** 세트 폴더(원본/출제.json 또는 정답표.json)에서 학생용 GitHub Pages 링크를 만든다 */
export async function buildOnlineLinkForSet(
  setDir: string,
  opts: { nameRequired?: boolean; variant?: string; form?: OnlineFormConfig; code?: string } = {},
): Promise<OnlineLinkResult> {
  const examDoc = await readExamDoc(setDir);
  if (examDoc) {
    return buildOnlineExamUrl(buildStudentExamPayload(examDoc, opts));
  }
  const { key } = await loadSet(setDir);
  const src = await readSourceText(setDir);
  return buildOnlineExamUrl(buildPayloadFromKey(key, src, opts));
}

/** 온라인 응답 파일(XLSX·CSV·JSON)을 미리 읽어 머리글·예시 행·자동 추정 열 매핑·시험코드 목록을 돌려준다 */
export async function previewOnlineImport(setDir: string, filePath: string): Promise<OnlineImportPreview> {
  const { key } = await loadSet(setDir);
  const rows = await readOnlineTable(filePath);
  const headers = rows[0]!;
  const sampleRows = rows.slice(1, 6);
  const guessedMap = guessColumnMap(headers, key, sampleRows);
  const examCodes = extractExamCodes(rows, guessedMap);
  return { headers, sampleRows, totalRows: rows.length - 1, guessedMap, examCodes };
}

/** 매핑대로 온라인 응답을 글눈 전사 파일(transcripts/pNN.json)로 저장하고 엑셀을 다시 만든다 */
export async function commitOnlineImport(
  setDir: string,
  filePath: string,
  map: OnlineColumnMap,
  opts: { examCodeFilter?: string; roster?: Student[] | null; version: string },
): Promise<OnlineImportResult> {
  const { key, transcripts: existing } = await loadSet(setDir);
  const pages = await listPages(setDir);
  const startPage = Math.max(0, ...pages, ...existing.map(t => t.page)) + 1;
  const rows = await readOnlineTable(filePath);
  const r = rowsToTranscripts(rows, key, map, { startPage, examCodeFilter: opts.examCodeFilter, roster: opts.roster });
  if (!r.transcripts.length) throw new DataError('가져올 응답이 없습니다(시험코드 필터나 매핑을 확인하세요)');
  for (const t of r.transcripts) await saveTranscript(setDir, t);
  try {
    const { 엑셀 } = await rebuildResult(setDir, opts.roster ?? null, { version: opts.version });
    return { 추가: r.transcripts.length, 건너뜀: r.skipped, 경고: r.warnings, 엑셀 };
  } catch (e) {
    return { 추가: r.transcripts.length, 건너뜀: r.skipped, 경고: r.warnings, 엑셀오류: e instanceof Error ? e.message : String(e) };
  }
}
