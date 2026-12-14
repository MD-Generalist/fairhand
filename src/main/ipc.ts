import { app, BrowserWindow, dialog, ipcMain, Notification, shell } from 'electron';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { answerPdfOptionsArg } from '../core/answer-pdf.js';
import { criteriaOptionsArg } from '../core/criteria.js';
import { parseExamDoc } from '../core/exam.js';
import { examExportFileName, examExportOptionsArg } from '../core/exam-doc.js';
import { maskRectArg, parseKey } from '../core/key.js';
import { criteriaFileName, keyExportName, setFolderName } from '../core/names.js';
import { appendUpload, loadSet, loadUploads, listPages, readSourceText, removePage, SOURCE_TEXT_FILE } from '../core/setio.js';
import { parseTranscript } from '../core/transcript.js';
import { DataError, type AnswerKey, type MaskRect, type UploadRecord } from '../core/types.js';
import { EngineError, userFacingMessage } from '../engine/provider.js';
import { CHANNELS, type ExamStageRequest, type ExternalLink, type IpcResult, type SaveKeyResult, type SetInfo } from '../shared/ipc.js';
import type { EngineBridge } from './engine-bridge.js';
import { leaveChoice, leaveDialogOptions, pickFileOptions, type PickKind } from './dialogs.js';
import { listSets, nextPageNumber, pageFile, pagesToDelete, resolveSetDir, uniqueFolderName } from './paths.js';
import { listTrash, purgeSet, restoreSet, trashSet } from './trash.js';
import { buildAllCumulative, latestResult, saveAndRebuild, rebuildResult } from './results.js';
import type { SecretStore } from './secrets.js';
import type { SettingsStore } from './settings.js';
import type { Updater } from './update.js';
import { copySampleSet, makeDefaultSemester } from './sample.js';
import { exportAnswerPdf } from './answer-pdf.js';
import { buildOnlineExamUrl, buildStudentExamPayload, ONLINE_FORM_TEMPLATE_URL, type OnlineFormConfig } from '../core/online-exam.js';
import type { OnlineColumnMap } from '../core/online-import.js';
import { criteriaFile, examExportFile, writeCriteriaFile } from './criteria.js';
import { createSetFromExam } from './exam.js';
import { buildOnlineLinkForSet, commitOnlineImport, inspectGoogleFormUrl, previewOnlineImport } from './online.js';
import type { LocalExamServer, LocalRoomMode, LocalRoomPhase } from './local-exam-server.js';
import type { PrintDocs } from './protocols.js';
import { notifyArgs } from './notify.js';

/** 지문은 1단계 전사의 요청마다 지시문에 들어간다. 단편 한 편(수만 자)은 받되, 책 한 권을 붙여 장마다 보내는 일은 막는다 */
const MAX_SOURCE_CHARS = 100_000;
const LINKS: Record<ExternalLink, string> = { install: 'https://code.claude.com/docs/ko/setup', codexInstall: 'https://developers.openai.com/codex/cli', geminiKey: 'https://aistudio.google.com/apikey', openaiKey: 'https://platform.openai.com/api-keys', privacy: 'https://github.com/blueshadow62/fairhand/blob/main/PRIVACY.md', guide: 'https://github.com/blueshadow62/fairhand#readme', releases: 'https://github.com/blueshadow62/fairhand/releases/latest', onlineFormTemplate: ONLINE_FORM_TEMPLATE_URL };

export interface IpcDeps { bridge: EngineBridge; settings: SettingsStore; secrets: SecretStore; version: string; window: () => BrowserWindow | null; updater: Updater; sampleDir: string; printDocs: PrintDocs; localExam: LocalExamServer }

async function wrap<T>(fn: () => Promise<T>): Promise<IpcResult<T>> {
  try { return { ok: true, value: await fn() }; }
  catch (e) {
    if (e instanceof DataError) return { ok: false, error: e.message };
    if (e instanceof EngineError) return { ok: false, error: userFacingMessage(e) };
    console.error('[ipc]', e); // 비밀은 여기까지 오지 않는다(키는 메시지에 넣지 않음)
    return { ok: false, error: `예상하지 못한 오류: ${(e as Error)?.message ?? String(e)}` };
  }
}

export function registerIpc(d: IpcDeps): void {
  const semester = async () => { const s = await d.settings.load(); if (!s.학기폴더) throw new DataError('설정에서 학기 폴더를 먼저 고르세요'); return s.학기폴더; };
  const setDir = async (폴더: unknown) => { if (typeof 폴더 !== 'string') throw new DataError('세트 폴더 이름이 글자가 아닙니다'); return resolveSetDir(await semester(), 폴더); };
  const roster = async () => { const s = await d.settings.load(); return s.명단 ? (await import('../core/roster.js')).readRoster(s.명단) : null; };
  const h = <A extends unknown[], T>(ch: string, fn: (...a: A) => Promise<T>) => ipcMain.handle(ch, (_e, ...a: unknown[]) => wrap(() => fn(...(a as A))));

  h(CHANNELS.version, async () => d.version);
  h(CHANNELS.getSettings, () => d.settings.load());
  h(CHANNELS.saveSettings, (patch: Parameters<SettingsStore['save']>[0]) => d.settings.save(patch));
  // 사용자가 폴더 고르기 창에서 고른 폴더와 답안지 PDF를 쓴 곳만 기억한다: PDF는 고른 폴더에만 쓰고, 학기 폴더 밖이라도 쓴 곳은 '폴더 열기'로 보인다
  const pickedFolders = new Set<string>(), exportedPaths = new Set<string>();
  // 상한 200: 고르기·내보내기 한 번에 경로 하나씩만 들어오므로 쓰던 경로는 지워지지 않는다
  const remember = (set: Set<string>, p: string) => {
    const r = path.resolve(p);
    set.delete(r); set.add(r);
    if (set.size > 200) set.delete(set.values().next().value!);
  };
  h(CHANNELS.pickFolder, async () => {
    const r = await dialog.showOpenDialog(d.window()!, { properties: ['openDirectory', 'createDirectory'] });
    const p = r.canceled ? null : r.filePaths[0] ?? null;
    if (p) remember(pickedFolders, p);
    return p;
  });
  h(CHANNELS.pickFile, async (kind: PickKind) => {
    const r = await dialog.showOpenDialog(d.window()!, pickFileOptions(kind, process.platform)); return r.canceled ? null : r.filePaths[0] ?? null;
  });
  h(CHANNELS.askLeave, async () => { const s = await d.settings.load(); const r = await dialog.showMessageBox(d.window()!, leaveDialogOptions(s.언어)); return leaveChoice(r.response); });
  h(CHANNELS.openExternal, async (link: ExternalLink) => { const url = Object.hasOwn(LINKS, link) ? LINKS[link] : undefined; if (!url) throw new DataError('허용되지 않은 주소'); await shell.openExternal(url); });
  h(CHANNELS.revealPath, async (p: string) => { if (typeof p === 'string' && exportedPaths.has(path.resolve(p))) { shell.showItemInFolder(p); return; } const sem = await semester(); const rel = path.relative(sem, p); if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new DataError('학기 폴더 밖은 열지 않습니다'); shell.showItemInFolder(p); });
  // 오래 걸리는 전사 중 다른 창을 보고 있으면 끝난 줄 모른다. 창에 초점이 있으면 띄우지 않고, 알림을 누르면 창을 앞으로 가져온다
  let lastNote: Notification | null = null; // 붙잡아 두지 않으면 알림을 누르기 전에 사라져 click이 오지 않는다
  h(CHANNELS.notify, async (title: unknown, body: unknown) => {
    const n = notifyArgs(title, body);
    const w = d.window();
    if (!w || w.isDestroyed() || w.isFocused() || !Notification.isSupported()) return false;
    const note = new Notification(n);
    note.on('click', () => { if (w.isDestroyed()) return; if (w.isMinimized()) w.restore(); w.show(); w.focus(); });
    lastNote = note;
    lastNote.show();
    return true;
  });

  h(CHANNELS.secretView, (id: string) => d.secrets.view(id));
  h(CHANNELS.secretSet, (id: string, key: string) => d.secrets.set(id, key));
  h(CHANNELS.secretClear, (id: string) => d.secrets.clear(id));
  h(CHANNELS.secretTest, (id: string) => d.bridge.testApiKey(id));
  h(CHANNELS.cliStatus, (id: string) => d.bridge.cliStatus(id));
  h(CHANNELS.cliLogin, (id: string) => d.bridge.openLogin(id));
  h(CHANNELS.cliInstall, (id: string) => d.bridge.openInstall(id));

  h(CHANNELS.listSets, async () => listSets(await semester()));
  h(CHANNELS.deleteSet, async (폴더: string) => {
    const dir = await setDir(폴더);
    if (d.bridge.running()) throw new DataError('전사가 실행 중입니다. 끝나거나 중단한 뒤 지우세요');
    await trashSet(await semester(), path.basename(dir));
  });
  h(CHANNELS.listTrash, async () => listTrash(await semester()));
  h(CHANNELS.restoreSet, async (id: string) => restoreSet(await semester(), id));
  h(CHANNELS.purgeSet, async (id: string) => purgeSet(await semester(), id));
  h(CHANNELS.createSet, async (raw: unknown): Promise<SetInfo> => {
    const key = parseKey(JSON.stringify(raw), '새 정답표');
    const sem = await semester();
    const 폴더 = uniqueFolderName(sem, setFolderName(key), existsSync);
    const dir = path.join(sem, 폴더);
    await mkdir(path.join(dir, 'pages'), { recursive: true }); await mkdir(path.join(dir, 'transcripts'), { recursive: true }); await mkdir(path.join(dir, '원본'), { recursive: true });
    await writeFile(path.join(dir, '정답표.json'), JSON.stringify(key, null, 1), 'utf-8');
    return { 폴더, key, 쪽수: 0, 전사수: 0, 확인수: 0, 미전사수: 0, 미채점수: 0 };
  });
  h(CHANNELS.readSet, async (폴더: string) => {
    const dir = await setDir(폴더); const { key, transcripts } = await loadSet(dir);
    const all = await roster().catch(() => null); // 명단 파일이 깨져도 세트는 열리게(엑셀 만들 때 오류가 보인다)
    const 명단 = all ? all.filter(x => x.학년 === key.대상.학년 && key.대상.반.includes(x.반)) : null; // 검토 화면의 미제출 목록용
    return { 폴더, key, transcripts, pages: await listPages(dir), 올린파일: await loadUploads(dir), 명단있음: !!all, 명단 };
  });
  h(CHANNELS.saveKey, async (폴더: string, raw: unknown): Promise<SaveKeyResult> => d.bridge.saveKey(await setDir(폴더), raw));
  h(CHANNELS.setNameMask, async (폴더: string, rect: unknown): Promise<AnswerKey> => d.bridge.setNameMask(await setDir(폴더), rect as MaskRect | null));
  h(CHANNELS.setEffort, async (폴더: string, effort: unknown): Promise<AnswerKey> => d.bridge.setEffort(await setDir(폴더), effort)); // 값은 bridge의 정답표 검사가 본다
  h(CHANNELS.setTranscribeMode, async (폴더: string, mode: unknown): Promise<AnswerKey> => d.bridge.setTranscribeMode(await setDir(폴더), mode));
  h(CHANNELS.setIdentityMask, async (폴더: string, rect: unknown): Promise<AnswerKey> => d.bridge.setIdentityMask(await setDir(폴더), maskRectArg(rect)));
  h(CHANNELS.setAnswerRegion, async (폴더: string, 단위: unknown, rect: unknown): Promise<AnswerKey> => d.bridge.setAnswerRegion(await setDir(폴더), 단위, maskRectArg(rect)));
  h(CHANNELS.setAnswerRegions, async (폴더: string, 변경: unknown): Promise<AnswerKey> => d.bridge.setAnswerRegions(await setDir(폴더), 변경));
  h(CHANNELS.findAnswerRegions, async (폴더: string, page: unknown, 단위: unknown) => {
    if (typeof page !== 'number' || !Number.isInteger(page) || page < 1) throw new DataError('답 칸을 찾을 장 번호가 잘못되었습니다');
    if (!Array.isArray(단위) || !단위.every(x => typeof x === 'string')) throw new DataError('답 칸을 찾을 단위 목록이 잘못되었습니다');
    return d.bridge.findAnswerRegions(await setDir(폴더), page, 단위);
  });
  h(CHANNELS.findAnswerRegionsMulti, async (폴더: string, 단위: unknown) => {
    if (!Array.isArray(단위) || !단위.every(x => typeof x === 'string')) throw new DataError('답 칸을 찾을 단위 목록이 잘못되었습니다');
    return d.bridge.findAnswerRegionsMulti(await setDir(폴더), 단위, e => d.window()?.webContents.send(CHANNELS.progress, e));
  });
  h(CHANNELS.matchRoster, async (폴더: string) => d.bridge.matchRosterAll(await setDir(폴더)));
  h(CHANNELS.importKey, async () => { const r = await dialog.showOpenDialog(d.window()!, { properties: ['openFile'], filters: [{ name: '정답표', extensions: ['json'] }] }); if (r.canceled || !r.filePaths[0]) return null; return parseKey(await readFile(r.filePaths[0], 'utf-8'), path.basename(r.filePaths[0])); });
  h(CHANNELS.exportKey, async (폴더: string) => { const dir = await setDir(폴더); const { key } = await loadSet(dir); const r = await dialog.showSaveDialog(d.window()!, { defaultPath: keyExportName(key), filters: [{ name: '정답표', extensions: ['json'] }] }); if (r.canceled || !r.filePath) return null; await writeFile(r.filePath, JSON.stringify(key, null, 1), 'utf-8'); return r.filePath; });
  h(CHANNELS.attachSource, async (폴더: string) => {
    const dir = await setDir(폴더);
    const r = await dialog.showOpenDialog(d.window()!, { properties: ['openFile'], filters: [{ name: '지문', extensions: ['pdf', 'txt'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const src = r.filePaths[0], out = path.join(dir, '원본');
    await mkdir(out, { recursive: true });
    const { name: stem, ext } = path.parse(src);
    let name = path.basename(src);
    for (let i = 2; existsSync(path.join(out, name)); i++) name = `${stem} (${i})${ext}`; // 같은 이름의 지문을 덮어쓰지 않는다
    await copyFile(src, path.join(out, name));
    return name;
  });
  h(CHANNELS.exportAnswerPdf, async (폴더: string, outDir: unknown, opts: unknown) => {
    const dir = await setDir(폴더);
    if (typeof outDir !== 'string' || !pickedFolders.has(path.resolve(outDir))) throw new DataError('받을 폴더를 폴더 고르기 창에서 다시 골라 주세요');
    const r = await exportAnswerPdf(dir, path.resolve(outDir), answerPdfOptionsArg(opts));
    remember(exportedPaths, r.파일.length === 1 ? r.파일[0]! : r.폴더); // 화면의 '폴더에서 보기'가 여는 경로와 같아야 한다(파일마다 넣으면 학생별 PDF 수백 개가 상한을 넘긴다)
    return r;
  });
  // 저장된 정답표로 만든다(화면의 저장하지 않은 고침은 들어가지 않는다. 화면이 먼저 저장하게 한다). 쓴 경로는 '폴더에서 보기'로 열 수 있게 기억한다
  h(CHANNELS.exportCriteria, async (폴더: string, raw: unknown) => {
    const o = criteriaOptionsArg(raw);
    const dir = await setDir(폴더); const { key } = await loadSet(dir);
    const r = await dialog.showSaveDialog(d.window()!, { defaultPath: criteriaFileName(key, o.형식), filters: [o.형식 === 'hwpx' ? { name: 'HWPX', extensions: ['hwpx'] } : { name: 'PDF', extensions: ['pdf'] }] });
    if (r.canceled || !r.filePath) return null;
    const lang = (await d.settings.load()).언어 === 'en' ? 'en' : 'ko';
    await writeCriteriaFile(r.filePath, await criteriaFile(key, o, lang, new Date(), d.printDocs));
    remember(exportedPaths, r.filePath);
    return r.filePath;
  });
  h(CHANNELS.readSourceText, async (폴더: string) => readSourceText(await setDir(폴더)));
  h(CHANNELS.saveSourceText, async (폴더: string, text: unknown) => {
    const dir = await setDir(폴더);
    if (typeof text !== 'string') throw new DataError('지문이 글자가 아닙니다');
    if (text.length > MAX_SOURCE_CHARS) throw new DataError(`지문이 너무 깁니다(${text.length.toLocaleString()}자). ${MAX_SOURCE_CHARS.toLocaleString()}자까지 저장합니다`);
    await mkdir(path.join(dir, '원본'), { recursive: true });
    await writeFile(path.join(dir, SOURCE_TEXT_FILE), text, 'utf-8');
  });

  h(CHANNELS.draftKey, (input: { 글: string; 문제: string; 지문?: string; 문제그림?: ArrayBuffer[]; 지문그림?: ArrayBuffer[] }) => {
    const imgs = (a?: ArrayBuffer[]) => (a ?? []).map(b => Buffer.from(b).toString('base64'));
    if (imgs(input.문제그림).length + imgs(input.지문그림).length > 40) throw new DataError('그림은 모두 합쳐 40장까지만 보낼 수 있습니다');
    return d.bridge.draftKey({ 글: input.글, 문제: input.문제, 지문: input.지문, 문제그림: imgs(input.문제그림), 지문그림: imgs(input.지문그림) });
  });
  h(CHANNELS.reviseKey, (input: { 글: string; 문제: string; 지문?: string; 문제그림?: ArrayBuffer[]; 지문그림?: ArrayBuffer[]; 현재: { 정량: AnswerKey['정량']; 정성: AnswerKey['정성'] }; 지시: string; 앞선지시?: string[] }) => {
    const imgs = (a?: ArrayBuffer[]) => (a ?? []).map(b => Buffer.from(b).toString('base64'));
    return d.bridge.reviseKey({ 글: input.글, 문제: input.문제, 지문: input.지문, 문제그림: imgs(input.문제그림), 지문그림: imgs(input.지문그림), 현재: input.현재, 지시: input.지시, 앞선지시: input.앞선지시?.slice(-5) });
  });
  const examInput = (input: ExamStageRequest) => {
    const 그림 = (input.그림 ?? []).map(b => Buffer.from(b).toString('base64'));
    if (그림.length > 40) throw new DataError('그림은 모두 합쳐 40장까지만 보낼 수 있습니다');
    return { 원안: input.원안, 출제조건: input.출제조건, 참고: input.참고, 그림: 그림.length ? 그림 : undefined, 모드: input.모드, 지시: input.지시, 앞선지시: input.앞선지시?.slice(-5) };
  };
  h(CHANNELS.examStimuli, (input: ExamStageRequest) => d.bridge.runExamStage('stimuli', input.수정 === true, examInput(input)));
  h(CHANNELS.examItems, (input: ExamStageRequest) => d.bridge.runExamStage('items', input.수정 === true, examInput(input)));
  h(CHANNELS.examRubric, (input: ExamStageRequest) => d.bridge.runExamStage('rubric', input.수정 === true, examInput(input)));
  h(CHANNELS.examAudit, (raw: unknown) => d.bridge.auditExamDoc(parseExamDoc(raw, '출제 진단')));
  h(CHANNELS.examVariant, (input: { 원안: unknown; 종류: unknown; 대상문항?: unknown }) => {
    const doc = parseExamDoc(input?.원안, '변형 문항');
    const 종류 = input?.종류 === '쉬움' || input?.종류 === '어려움' ? input.종류 : '동형';
    const 대상문항 = Array.isArray(input?.대상문항) ? input.대상문항.filter((n): n is number => Number.isInteger(n) && n >= 1) : undefined;
    return d.bridge.variantExamDoc({ 원안: doc, 종류, 대상문항 });
  });
  h(CHANNELS.exportExam, async (raw: unknown, rawOpts: unknown) => {
    const doc = parseExamDoc(raw, '시험지 내보내기');
    const o = examExportOptionsArg(rawOpts);
    const r = await dialog.showSaveDialog(d.window()!, {
      defaultPath: examExportFileName(doc, o),
      filters: [o.형식 === 'hwpx' ? { name: 'HWPX', extensions: ['hwpx'] } : { name: 'PDF', extensions: ['pdf'] }],
    });
    if (r.canceled || !r.filePath) return null;
    const lang = (await d.settings.load()).언어 === 'en' ? 'en' : 'ko';
    await writeCriteriaFile(r.filePath, await examExportFile(doc, o, lang, new Date(), d.printDocs));
    remember(exportedPaths, r.filePath);
    return r.filePath;
  });
  h(CHANNELS.createSetFromExam, async (raw: unknown): Promise<SetInfo> => createSetFromExam(await semester(), raw));
  h(CHANNELS.inspectOnlineForm, async (url: unknown) => {
    if (typeof url !== 'string' || !url.trim()) throw new DataError('구글 설문지 주소를 입력하세요');
    return inspectGoogleFormUrl(url);
  });
  h(CHANNELS.buildOnlineLink, async (input: { 폴더?: string; doc?: unknown; nameRequired?: boolean; variant?: string; form?: OnlineFormConfig | null; code?: string }) => {
    const savedForm = (await d.settings.load()).온라인폼 ?? undefined;
    const form = input?.form === null ? undefined : (input?.form ?? savedForm);
    if (input?.doc) {
      const doc = parseExamDoc(input.doc, '온라인 시험 링크');
      return buildOnlineExamUrl(buildStudentExamPayload(doc, { nameRequired: input.nameRequired === true, variant: input.variant, form, code: input.code }));
    }
    if (typeof input?.폴더 === 'string' && input.폴더) {
      return buildOnlineLinkForSet(await setDir(input.폴더), { nameRequired: input.nameRequired === true, variant: input.variant, form, code: input.code });
    }
    throw new DataError('온라인 링크를 만들 시험 원안이나 세트가 없습니다');
  });
  h(CHANNELS.previewOnlineImport, async (폴더: string, filePath: unknown) => {
    if (typeof filePath !== 'string' || !filePath.trim()) throw new DataError('응답 파일을 고르세요');
    return previewOnlineImport(await setDir(폴더), filePath);
  });
  h(CHANNELS.commitOnlineImport, async (폴더: string, filePath: unknown, map: unknown, examCodeFilter?: unknown) => {
    if (typeof filePath !== 'string' || !filePath.trim()) throw new DataError('응답 파일을 고르세요');
    if (!map || typeof map !== 'object') throw new DataError('열 매핑 정보가 잘못되었습니다');
    return commitOnlineImport(await setDir(폴더), filePath, map as OnlineColumnMap, {
      examCodeFilter: typeof examCodeFilter === 'string' && examCodeFilter.trim() ? examCodeFilter.trim() : undefined,
      roster: await roster().catch(() => null),
      version: d.version,
    });
  });
  h(CHANNELS.localExamStart, async (폴더: string, opts: { mode?: unknown; nameRequired?: unknown; waitBeforeStart?: unknown; onlyVerifiedFeedback?: unknown; variant?: unknown }) => {
    const mode: LocalRoomMode = opts?.mode === 'feedback' ? 'feedback' : 'exam';
    const dir = await setDir(폴더);
    return d.localExam.start({
      setDir: dir,
      setFolder: path.basename(dir),
      mode,
      nameRequired: opts?.nameRequired !== false,
      waitBeforeStart: opts?.waitBeforeStart === true,
      onlyVerifiedFeedback: opts?.onlyVerifiedFeedback !== false,
      variant: typeof opts?.variant === 'string' && opts.variant ? opts.variant : undefined,
      roster: await roster().catch(() => null),
      version: d.version,
    });
  });
  h(CHANNELS.localExamState, async () => d.localExam.getState());
  h(CHANNELS.localExamPhase, async (phase: unknown) => {
    if (phase !== 'waiting' && phase !== 'open' && phase !== 'closed') throw new DataError('잘못된 시험실 상태입니다');
    return d.localExam.setPhase(phase as LocalRoomPhase);
  });
  h(CHANNELS.localExamAllowResubmit, async (studentKey: unknown) => {
    if (typeof studentKey !== 'string' || !studentKey.trim()) throw new DataError('학생 정보가 잘못되었습니다');
    return d.localExam.allowResubmit(studentKey.trim());
  });
  h(CHANNELS.localExamSelectIp, async (ip: unknown) => {
    if (typeof ip !== 'string' || !ip.trim()) throw new DataError('IP 주소가 잘못되었습니다');
    return d.localExam.selectIp(ip.trim());
  });
  h(CHANNELS.localExamStop, async () => d.localExam.stop());
  h(CHANNELS.extractText, async (name: string, data: ArrayBuffer) => (await import('../core/hwpx.js')).extractText(name, Buffer.from(data)));
  h(CHANNELS.tryPage, async (폴더: string, jpeg: ArrayBuffer) => d.bridge.tryPage(await setDir(폴더), Buffer.from(jpeg)));
  // 렌더러가 보낸 값은 형이 아니라 검사로 믿는다: 쪽 번호는 1 이상 정수만 파일 이름이 된다
  const pageList = (p: unknown): number[] | undefined => {
    if (p === undefined || p === null) return undefined;
    if (!Array.isArray(p) || !p.every(n => Number.isInteger(n) && n >= 1)) throw new DataError('쪽 번호 목록이 잘못되었습니다');
    return p as number[];
  };
  h(CHANNELS.startRun, async (폴더: string, opts: { pages?: unknown; force?: unknown }) => d.bridge.startRun(await setDir(폴더), { pages: pageList(opts?.pages), force: opts?.force === true }, e => d.window()?.webContents.send(CHANNELS.progress, e)));
  h(CHANNELS.cancelRun, async () => d.bridge.cancel());
  h(CHANNELS.addPages, async (폴더: string, jpegs: ArrayBuffer[], thumbs?: ArrayBuffer[]) => {
    const dir = await setDir(폴더);
    await mkdir(path.join(dir, 'pages', 'thumbs'), { recursive: true });
    let n = await nextPageNumber(dir); const made: number[] = [];
    for (const [i, j] of jpegs.entries()) {
      await writeFile(pageFile(dir, n), Buffer.from(j));
      if (thumbs?.[i]) await writeFile(path.join(dir, 'pages', 'thumbs', path.basename(pageFile(dir, n))), Buffer.from(thumbs[i]!));
      made.push(n++);
    }
    return made;
  });
  h(CHANNELS.deletePage, async (폴더: string, page: number) => {
    const dir = await setDir(폴더);
    const { 전사있었음 } = await removePage(dir, page);
    if (!전사있었음 || !(await loadSet(dir)).transcripts.length) return {};
    try { return await rebuildResult(dir, await roster(), { version: d.version }); }
    catch (e) { return { 엑셀오류: e instanceof Error ? e.message : String(e) }; }
  });
  h(CHANNELS.deletePages, async (폴더: string, pages: unknown) => {
    const dir = await setDir(폴더);
    const list = pagesToDelete(pages);
    const have = new Set(await listPages(dir));
    const missing = list.filter(p => !have.has(p));
    if (missing.length) throw new DataError(`이미 없는 장이 있어 아무것도 지우지 않았습니다: ${missing.join(', ')}`); // 중간에 멈춰 엑셀과 어긋나지 않게 먼저 확인
    let 전사있었음 = false;
    for (const p of list) if ((await removePage(dir, p)).전사있었음) 전사있었음 = true;
    const 삭제 = list.length;
    if (!전사있었음 || !(await loadSet(dir)).transcripts.length) return { 삭제 };
    try { return { 삭제, ...(await rebuildResult(dir, await roster(), { version: d.version })) }; } // 엑셀은 다 지운 뒤 한 번만
    catch (e) { return { 삭제, 엑셀오류: e instanceof Error ? e.message : String(e) }; }
  });
  h(CHANNELS.recordUpload, async (폴더: string, r: Omit<UploadRecord, '일시'>) => appendUpload(await setDir(폴더),
    { 이름: String(r.이름), 크기: Number(r.크기), 지문: String(r.지문), 장수: Number(r.장수), 시작: Number(r.시작), 끝: Number(r.끝), 일시: new Date().toISOString() }));

  h(CHANNELS.saveTranscript, async (폴더: string, raw: unknown) => { const dir = await setDir(폴더); const t = parseTranscript(JSON.stringify(raw), '검토 화면'); return saveAndRebuild(dir, t, await roster(), { version: d.version }); });
  h(CHANNELS.buildResult, async (폴더: string) => rebuildResult(await setDir(폴더), await roster(), { version: d.version }));
  // 렌더러는 세트 이름만 보내고, 열 파일은 메인이 그 세트 폴더 안에서 고른다(아무 경로나 열게 하지 않는다)
  h(CHANNELS.openResult, async (폴더: string) => {
    const dir = await setDir(폴더);
    const file = (await latestResult(dir)) ?? (await rebuildResult(dir, await roster(), { version: d.version })).엑셀;
    const error = await shell.openPath(file); // 못 열면 까닭을 글로 돌려준다(빈 글이면 열림)
    if (error) throw new DataError(`엑셀 파일을 열지 못했습니다: ${error}`);
    return file;
  });
  h(CHANNELS.setUnitResults, async (폴더: string, req: unknown) => d.bridge.setUnitResults(await setDir(폴더), req)); // 요청 모양은 bridge가 검사한다
  h(CHANNELS.applyCase, async (폴더: string, c: unknown) => d.bridge.applyCase(await setDir(폴더), c)); // 요청 모양은 bridge가 검사한다
  h(CHANNELS.revertCase, async (폴더: string, req: unknown) => d.bridge.revertCase(await setDir(폴더), req));
  h(CHANNELS.removeCase, async (폴더: string, 단위: string, 답: string) => d.bridge.removeCase(await setDir(폴더), 단위, 답));
  h(CHANNELS.rejudge, async (폴더: string) => d.bridge.rejudge(await setDir(폴더)));
  h(CHANNELS.judgeWithModel, async (폴더: string, opts: { pages?: unknown; 미채점?: unknown }) => d.bridge.judgeWithModel(await setDir(폴더), pageList(opts?.pages), e => d.window()?.webContents.send(CHANNELS.progress, e), { 미채점: opts?.미채점 === true }));
  h(CHANNELS.feedbackPage, async (폴더: string, raw: unknown, 문항: unknown, opts?: { 검토?: unknown }) => {
    if (!Number.isInteger(문항)) throw new DataError('문항 번호가 정수가 아닙니다');
    return d.bridge.feedbackPage(await setDir(폴더), raw, 문항 as number, { 검토: opts?.검토 === true }); // 전사 모양은 bridge가 parseTranscript로 검사한다
  });
  h(CHANNELS.feedbackAll, async (폴더: string, opts?: { 검토?: unknown }) => d.bridge.feedbackAll(await setDir(폴더), e => d.window()?.webContents.send(CHANNELS.progress, e), { 검토: opts?.검토 === true }));
  h(CHANNELS.createSampleSet, async () => ({ 폴더: await copySampleSet(d.sampleDir, await semester()) }));
  h(CHANNELS.makeDefaultSemester, async () => { const p = await makeDefaultSemester(app.getPath('documents')); await d.settings.save({ 학기폴더: p }); return p; });
  h(CHANNELS.updateStatus, async () => d.updater.status());
  h(CHANNELS.checkUpdate, () => d.updater.check(true));
  h(CHANNELS.downloadUpdate, () => d.updater.download());
  h(CHANNELS.installUpdate, async () => d.updater.install());
  h(CHANNELS.buildCumulative, async () => buildAllCumulative(await semester(), await roster(), { version: d.version }));
}
