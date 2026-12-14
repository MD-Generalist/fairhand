import { randomBytes, randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import { essayQuestions, fullScore, roundScore, unitPoints } from '../core/key.js';
import { localExamHtml } from '../core/local-exam-html.js';
import { buildPayloadFromKey, buildStudentExamPayload, type StudentExamPayload } from '../core/online-exam.js';
import { rowsToTranscripts, type OnlineSubmission } from '../core/online-import.js';
import { qrDataUrl } from '../core/qr.js';
import { listPages, loadSet, readSourceText, saveTranscript } from '../core/setio.js';
import { DataError, type AnswerKey, type Student } from '../core/types.js';
import { readExamDoc } from './exam.js';
import { rebuildResult } from './results.js';

export type LocalRoomMode = 'exam' | 'feedback';
export type LocalRoomPhase = 'waiting' | 'open' | 'closed';

export interface LocalStudentState {
  key: string;
  grade: number;
  class: number;
  number: number;
  name: string;
  status: 'joined' | 'writing' | 'submitted';
  answeredCount: number;
  totalItems: number;
  blurCount: number;
  lastSeen: string;
  submittedAt?: string;
  savedPage?: number;
  allowResubmit?: boolean;
}

export interface LocalRoomState {
  running: boolean;
  mode: LocalRoomMode;
  phase: LocalRoomPhase;
  setFolder: string;
  title: string;
  code: string;
  port: number;
  ips: string[];
  selectedIp: string;
  url: string;
  qrDataUrl: string;
  nameRequired: boolean;
  onlyVerifiedFeedback: boolean;
  diagPings: number;
  students: LocalStudentState[];
}

export interface StartLocalRoomOptions {
  setDir: string;
  setFolder: string;
  mode: LocalRoomMode;
  nameRequired?: boolean;
  waitBeforeStart?: boolean;
  onlyVerifiedFeedback?: boolean;
  roster?: Student[] | null;
  version: string;
  variant?: string;
  port?: number;
}

export interface StopLocalRoomResult {
  savedCount: number;
  엑셀?: string;
  엑셀오류?: string;
}

const MAX_BODY_BYTES = 256 * 1024;
const CLOSE_GRACE_MS = 12_000;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeRoomCode(): string {
  const buf = randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += CODE_CHARS[buf[i]! % CODE_CHARS.length]!;
  return out;
}

function ipPriority(ip: string): number {
  if (ip.startsWith('192.168.')) return 0;
  if (ip.startsWith('10.')) return 1;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
  if (ip.startsWith('169.254.')) return 9;
  return 5;
}

/** 이 PC의 같은 Wi-Fi/LAN IPv4 후보 목록을 우선순위대로 반환한다 */
export function listLocalIps(): string[] {
  const nets = os.networkInterfaces();
  const found: string[] = [];
  for (const list of Object.values(nets)) {
    for (const info of list ?? []) {
      if (info.family === 'IPv4' && !info.internal && !found.includes(info.address)) {
        found.push(info.address);
      }
    }
  }
  const usable = found.filter(ip => !ip.startsWith('169.254.'));
  const result = (usable.length ? usable : found).sort((a, b) => ipPriority(a) - ipPriority(b));
  return result.length ? result : ['127.0.0.1'];
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': data.length,
  });
  res.end(data);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new DataError('요청 크기가 너무 큽니다');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new DataError('올바른 JSON 요청이 아닙니다');
  }
}

interface InternalStudent extends LocalStudentState {
  token: string;
}

interface ActiveRoom {
  server: http.Server;
  setDir: string;
  setFolder: string;
  mode: LocalRoomMode;
  phase: LocalRoomPhase;
  closedAt: number | null;
  title: string;
  grade: number;
  classes: number[];
  code: string;
  port: number;
  ips: string[];
  selectedIp: string;
  nameRequired: boolean;
  onlyVerifiedFeedback: boolean;
  diagPings: number;
  key: AnswerKey;
  payload: StudentExamPayload | null;
  roster: Student[] | null;
  version: string;
  maxPage: number;
  dirtyExcel: boolean;
  savedCount: number;
  students: Map<string, InternalStudent>;
  tokens: Map<string, string>;
}

/**
 * 교사 PC 내장 로컬 시험실 서버 (node:http).
 * 한 번에 하나의 시험실만 열며, 학생 제출 답안을 곧바로 세트의 transcripts/pNN.json에 저장한다.
 */
export class LocalExamServer {
  private room: ActiveRoom | null = null;
  private readonly html = localExamHtml();

  async start(opts: StartLocalRoomOptions): Promise<LocalRoomState> {
    if (this.room) throw new DataError('이미 열려 있는 로컬 시험실이 있습니다. 먼저 시험실을 닫으세요');
    const { key, transcripts } = await loadSet(opts.setDir);
    const pages = await listPages(opts.setDir);
    const maxPage = Math.max(0, ...pages, ...transcripts.map(t => t.page));
    const code = makeRoomCode();

    let payload: StudentExamPayload | null = null;
    if (opts.mode === 'exam') {
      const doc = await readExamDoc(opts.setDir);
      if (doc) {
        payload = buildStudentExamPayload(doc, { code, nameRequired: opts.nameRequired, variant: opts.variant });
      } else {
        const src = await readSourceText(opts.setDir);
        payload = buildPayloadFromKey(key, src, { code, nameRequired: opts.nameRequired });
      }
    }

    const ips = listLocalIps();
    const server = http.createServer((req, res) => {
      void this.handle(req, res).catch(e => {
        const msg = e instanceof DataError ? e.message : '서버 처리 중 오류가 발생했습니다';
        if (!res.headersSent) sendJson(res, e instanceof DataError ? 400 : 500, { error: msg });
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port ?? 0, '0.0.0.0', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new DataError('로컬 시험실 포트를 열지 못했습니다');
    }

    this.room = {
      server,
      setDir: opts.setDir,
      setFolder: opts.setFolder,
      mode: opts.mode,
      phase: opts.mode === 'exam' && opts.waitBeforeStart ? 'waiting' : 'open',
      closedAt: null,
      title: payload?.title ?? key.세트,
      grade: key.대상.학년,
      classes: [...key.대상.반].sort((a, b) => a - b),
      code,
      port: addr.port,
      ips,
      selectedIp: ips[0]!,
      nameRequired: opts.nameRequired ?? true,
      onlyVerifiedFeedback: opts.onlyVerifiedFeedback ?? true,
      diagPings: 0,
      key,
      payload,
      roster: opts.roster ?? null,
      version: opts.version,
      maxPage,
      dirtyExcel: false,
      savedCount: 0,
      students: new Map(),
      tokens: new Map(),
    };
    return this.snapshot(this.room);
  }

  getState(): LocalRoomState | null {
    return this.room ? this.snapshot(this.room) : null;
  }

  setPhase(phase: LocalRoomPhase): LocalRoomState {
    if (!this.room) throw new DataError('열려 있는 로컬 시험실이 없습니다');
    this.room.phase = phase;
    this.room.closedAt = phase === 'closed' ? Date.now() : null;
    return this.snapshot(this.room);
  }

  allowResubmit(studentKey: string): LocalRoomState {
    if (!this.room) throw new DataError('열려 있는 로컬 시험실이 없습니다');
    const st = this.room.students.get(studentKey);
    if (!st) throw new DataError('해당 학생을 찾을 수 없습니다');
    st.allowResubmit = true;
    if (this.room.phase === 'closed') {
      this.room.phase = 'open';
      this.room.closedAt = null;
    }
    return this.snapshot(this.room);
  }

  selectIp(ip: string): LocalRoomState {
    if (!this.room) throw new DataError('열려 있는 로컬 시험실이 없습니다');
    if (!this.room.ips.includes(ip)) throw new DataError('선택할 수 없는 IP 주소입니다');
    this.room.selectedIp = ip;
    return this.snapshot(this.room);
  }

  async stop(): Promise<StopLocalRoomResult> {
    const room = this.room;
    if (!room) return { savedCount: 0 };
    this.room = null;
    await new Promise<void>(resolve => {
      room.server.close(() => resolve());
      room.server.closeAllConnections?.();
    });
    if (!room.dirtyExcel) return { savedCount: room.savedCount };
    try {
      const { 엑셀 } = await rebuildResult(room.setDir, room.roster, { version: room.version });
      return { savedCount: room.savedCount, 엑셀 };
    } catch (e) {
      return { savedCount: room.savedCount, 엑셀오류: e instanceof Error ? e.message : String(e) };
    }
  }

  private snapshot(r: ActiveRoom): LocalRoomState {
    const url = `http://${r.selectedIp}:${r.port}/?c=${r.code}`;
    const students: LocalStudentState[] = [...r.students.values()]
      .sort((a, b) => a.grade - b.grade || a.class - b.class || a.number - b.number)
      .map(({ token: _tok, ...pub }) => ({ ...pub }));
    return {
      running: true,
      mode: r.mode,
      phase: r.phase,
      setFolder: r.setFolder,
      title: r.title,
      code: r.code,
      port: r.port,
      ips: [...r.ips],
      selectedIp: r.selectedIp,
      url,
      qrDataUrl: qrDataUrl(url, 220),
      nameRequired: r.nameRequired,
      onlyVerifiedFeedback: r.onlyVerifiedFeedback,
      diagPings: r.diagPings,
      students,
    };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const r = this.room;
    if (!r) { sendJson(res, 503, { error: '시험실이 닫혔습니다' }); return; }
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const method = req.method ?? 'GET';

    if (method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const buf = Buffer.from(this.html, 'utf8');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': buf.length });
      res.end(buf);
      return;
    }
    if (method === 'GET' && url.pathname === '/api/ping') {
      r.diagPings++;
      sendJson(res, 200, { ok: true, pings: r.diagPings });
      return;
    }
    if (method === 'GET' && url.pathname === '/api/info') {
      sendJson(res, 200, {
        mode: r.mode, title: r.title, grade: r.grade, classes: r.classes,
        phase: r.phase, nameRequired: r.nameRequired,
      });
      return;
    }
    if (method === 'POST' && url.pathname === '/api/join') {
      if (r.mode !== 'exam') throw new DataError('지금은 응시 모드가 아닙니다');
      const body = await readJsonBody(req);
      const code = String(body.code ?? '').trim().toUpperCase();
      if (code !== r.code) { sendJson(res, 403, { error: '입장코드가 올바르지 않습니다' }); return; }
      const grade = Number(body.grade), cls = Number(body.class), num = Number(body.number);
      const name = String(body.name ?? '').trim();
      if (!Number.isInteger(grade) || grade < 1 || !Number.isInteger(cls) || cls < 1 || !Number.isInteger(num) || num < 1) {
        throw new DataError('학년·반·번호를 정확히 입력하세요');
      }
      if (r.nameRequired && !name) throw new DataError('이름을 입력하세요');

      const key = `${grade}-${cls}-${num}`;
      const existing = r.students.get(key);
      if (existing) r.tokens.delete(existing.token);
      const token = randomUUID();
      const now = new Date().toISOString();
      const rec: InternalStudent = existing
        ? { ...existing, name: name || existing.name, token, lastSeen: now }
        : {
          key, grade, class: cls, number: num, name, token,
          status: 'joined', answeredCount: 0, totalItems: r.payload?.items.length ?? 0,
          blurCount: 0, lastSeen: now,
        };
      r.students.set(key, rec);
      r.tokens.set(token, key);
      sendJson(res, 200, {
        token,
        phase: r.phase,
        submitted: rec.status === 'submitted',
        allowResubmit: !!rec.allowResubmit,
        payload: r.phase === 'open' ? r.payload : null,
      });
      return;
    }
    if (method === 'POST' && url.pathname === '/api/heartbeat') {
      const body = await readJsonBody(req);
      const st = this.findByToken(r, body.token);
      if (!st) { sendJson(res, 401, { error: '세션이 만료되었습니다. 다시 입장하세요' }); return; }
      const answered = Number(body.answeredCount);
      const blur = Number(body.blurCount);
      if (Number.isInteger(answered) && answered >= 0) st.answeredCount = answered;
      if (Number.isInteger(blur) && blur >= 0) st.blurCount = Math.max(st.blurCount, blur);
      if (st.status === 'joined' && st.answeredCount > 0) st.status = 'writing';
      st.lastSeen = new Date().toISOString();
      sendJson(res, 200, {
        phase: r.phase,
        allowResubmit: !!st.allowResubmit,
        payload: r.phase === 'open' ? r.payload : null,
      });
      return;
    }
    if (method === 'POST' && url.pathname === '/api/submit') {
      if (r.mode !== 'exam') throw new DataError('지금은 응시 모드가 아닙니다');
      const body = await readJsonBody(req);
      const st = this.findByToken(r, body.token);
      if (!st) { sendJson(res, 401, { error: '세션이 만료되었습니다. 다시 입장하세요' }); return; }
      const withinGrace = r.phase === 'closed' && r.closedAt !== null && Date.now() - r.closedAt <= CLOSE_GRACE_MS && st.status !== 'submitted';
      if (r.phase === 'waiting' || (r.phase === 'closed' && !withinGrace)) {
        sendJson(res, 403, { error: '지금은 답안을 제출할 수 없습니다(시험 마감)' });
        return;
      }
      if (st.status === 'submitted' && !st.allowResubmit) {
        sendJson(res, 409, { error: '이미 제출했습니다. 수정하려면 선생님께 재제출 허용을 요청하세요' });
        return;
      }
      const rawSub = body.submission as Partial<OnlineSubmission> | undefined;
      if (!rawSub || typeof rawSub !== 'object') throw new DataError('답안 데이터가 비었습니다');
      // 학생 본인이 입장한 학번·이름을 강제해 타인 학번 위조를 막는다
      const sub: OnlineSubmission = {
        v: 1,
        code: r.code,
        grade: st.grade,
        class: st.class,
        number: st.number,
        name: st.name || null,
        answers: rawSub.answers && typeof rawSub.answers === 'object' ? rawSub.answers : {},
        essays: rawSub.essays && typeof rawSub.essays === 'object' ? rawSub.essays : undefined,
        blurCount: Math.max(st.blurCount, Number(rawSub.blurCount) || 0),
        elapsedSec: Number(rawSub.elapsedSec) || undefined,
        submittedAt: new Date().toISOString(),
      };
      const pageNo = st.savedPage ?? (++r.maxPage);
      const rows = [
        ['시험코드', '학생정보', '답안JSON'],
        [r.code, `${st.grade}-${st.class}-${st.number}`, JSON.stringify(sub)],
      ];
      const conv = rowsToTranscripts(rows, r.key, { examCodeCol: 0, payloadCol: 2, answers: {} }, {
        startPage: pageNo,
        roster: r.roster,
      });
      const tr = conv.transcripts[0];
      if (!tr) throw new DataError('답안을 전사 형식으로 변환하지 못했습니다');
      await saveTranscript(r.setDir, tr);
      if (st.savedPage === undefined) r.savedCount++;
      st.savedPage = tr.page;
      st.status = 'submitted';
      st.allowResubmit = false;
      st.blurCount = sub.blurCount ?? st.blurCount;
      st.submittedAt = sub.submittedAt;
      st.lastSeen = sub.submittedAt!;
      r.dirtyExcel = true;
      sendJson(res, 200, { ok: true, page: tr.page });
      return;
    }
    if (method === 'POST' && url.pathname === '/api/feedback-lookup') {
      if (r.mode !== 'feedback') throw new DataError('지금은 결과 공개 모드가 아닙니다');
      if (r.phase === 'closed') { sendJson(res, 403, { error: '결과 공개가 종료되었습니다' }); return; }
      const body = await readJsonBody(req);
      const code = String(body.code ?? '').trim().toUpperCase();
      if (code !== r.code) { sendJson(res, 403, { error: '입장코드가 올바르지 않습니다' }); return; }
      const grade = Number(body.grade), cls = Number(body.class), num = Number(body.number);
      const name = String(body.name ?? '').trim();
      if (!Number.isInteger(grade) || grade < 1 || !Number.isInteger(cls) || cls < 1 || !Number.isInteger(num) || num < 1) {
        throw new DataError('학년·반·번호를 정확히 입력하세요');
      }
      const { key, transcripts } = await loadSet(r.setDir);
      const tr = transcripts.find(t => t.학년 === grade && t.반 === cls && t.번호 === num);
      if (!tr) { sendJson(res, 404, { error: '해당 학번의 채점 결과를 찾을 수 없습니다' }); return; }
      // 본인 확인: 전사에 이름이 기록되어 있으면 이름이 일치해야 열람할 수 있다
      const normName = (s: string) => s.replace(/\s+/g, '');
      if (tr.이름 && normName(tr.이름) !== normName(name)) {
        sendJson(res, 403, { error: '이름이 일치하지 않습니다. 본인 이름을 정확히 입력하세요' });
        return;
      }
      const score = roundScore(
        key.정량.reduce((s, u) => s + (tr.정량[u.id]?.판정 === 'O' ? unitPoints(u) : 0), 0)
        + key.정성.reduce((s, u) => s + (tr.정성[u.id]?.응답 ? unitPoints(u) : 0), 0),
      );
      const units = [
        ...key.정량.map(u => ({ id: u.id, desc: u.설명, answer: tr.정량[u.id]?.답 ?? '', verdict: tr.정량[u.id]?.판정 ?? '빈칸' })),
        ...key.정성.map(u => ({ id: u.id, desc: u.설명, answer: tr.정성[u.id]?.답 ?? '', verdict: tr.정성[u.id]?.응답 ? '응답' : '미응답' })),
      ];
      const essays = essayQuestions(key).map(q => {
        const fb = tr.피드백?.[String(q)];
        const visibleFb = fb && (!r.onlyVerifiedFeedback || fb.확인 === true) ? fb.글 : null;
        return { question: q, text: tr.논술글?.[String(q)] ?? '', feedback: visibleFb };
      });
      // 열람 기록을 감독 현황판에 표시
      const stKey = `${grade}-${cls}-${num}`;
      r.students.set(stKey, {
        key: stKey, grade, class: cls, number: num, name: tr.이름 ?? name,
        token: '', status: 'submitted', answeredCount: units.length, totalItems: units.length,
        blurCount: 0, lastSeen: new Date().toISOString(), submittedAt: new Date().toISOString(),
      });
      sendJson(res, 200, {
        title: key.세트,
        student: { grade, class: cls, number: num, name: tr.이름 ?? name },
        score,
        fullScore: fullScore(key),
        units,
        essays,
      });
      return;
    }
    sendJson(res, 404, { error: '요청한 경로를 찾을 수 없습니다' });
  }

  private findByToken(r: ActiveRoom, rawToken: unknown): InternalStudent | null {
    if (typeof rawToken !== 'string' || !rawToken) return null;
    const key = r.tokens.get(rawToken);
    return key ? r.students.get(key) ?? null : null;
  }
}
