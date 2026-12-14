import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EngineBridge } from '../src/main/engine-bridge.js';
import { SettingsStore } from '../src/main/settings.js';
import { SecretStore } from '../src/main/secrets.js';
import type { RawResult, StructuredRequest, TranscribeProvider } from '../src/engine/provider.js';
import { DataError } from '../src/core/types.js';

const FX = fileURLToPath(new URL('../../tests/fixtures/세트샘플/', import.meta.url));
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const out = (page: number) => ({ page, grade: 3, class: 1, number: page, name: null, id_confidence: '확실', quant: [{ id: '1-1', answer: 'x', verdict: 'X' }, { id: '3-1', answer: '', verdict: '빈칸' }], qual: [{ id: 'E1', responded: false, answer: '' }], notes: [] });
const fakeProvider = (): TranscribeProvider => ({
  id: 'api',
  async complete(req: StructuredRequest): Promise<RawResult> { const page = Number(/page는 (\d+)/.exec(req.user)?.[1]); return { output: out(page), model: 'fake' }; },
  async transcribe(input): Promise<RawResult> { return { output: out(input.page), model: 'fake' }; },
});
const storage = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() };

async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), 'geulnun-bridge-'));
  const set = path.join(dir, '세트A');
  await cp(FX, set, { recursive: true });
  await rm(path.join(set, 'transcripts'), { recursive: true, force: true });
  await (await import('node:fs/promises')).mkdir(path.join(set, 'pages'), { recursive: true });
  for (const p of [1, 2, 3]) await writeFile(path.join(set, 'pages', `p0${p}.jpg`), JPEG);
  const settings = new SettingsStore(path.join(dir, 'settings.json'));
  await settings.save({ 동시장수: 1 }); // 아래 시험들은 한 장씩 차례로 도는 진행·중단 순서를 본다. 동시 전사는 따로 시험한다
  const bridge = new EngineBridge({ settings, secrets: new SecretStore(path.join(dir, 'secrets.json'), storage), version: 't', env: {} });
  (bridge as any).provider = async () => fakeProvider(); // 실제 CLI/API 대신
  return { dir, set, bridge };
}

test('startRun: 확인 안 된 정답표는 거절', async () => {
  const { dir, set, bridge } = await setup();
  try {
    const keyPath = path.join(set, '정답표.json');
    const key = JSON.parse(await (await import('node:fs/promises')).readFile(keyPath, 'utf-8'));
    delete key.확인;
    await writeFile(keyPath, JSON.stringify(key), 'utf-8');
    await assert.rejects(bridge.startRun(set, {}, () => undefined), (e: unknown) => e instanceof DataError && /확인/.test(e.message));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('startRun: 장마다 진행을 알리고 전사를 저장하며, 두 번 동시에는 거절', async () => {
  const { dir, set, bridge } = await setup();
  try {
    const keyPath = path.join(set, '정답표.json');
    const key = JSON.parse(await (await import('node:fs/promises')).readFile(keyPath, 'utf-8'));
    key.확인 = { 완료: true, 일시: '2026-11-06' };
    await writeFile(keyPath, JSON.stringify(key), 'utf-8');
    const seen: number[] = [];
    const running = bridge.startRun(set, {}, e => seen.push(e.page));
    await assert.rejects(bridge.startRun(set, {}, () => undefined), /이미 실행 중/);
    const r = await running;
    assert.deepEqual(r.ok, [1, 2, 3]); assert.deepEqual(seen, [1, 2, 3]);
    assert.equal((await readdir(path.join(set, 'transcripts'))).length, 3);
    assert.ok(r.엑셀);
    // 다음 전사의 예상 시간에 쓸 기록: 기본 프로필(Claude Code, 노력 기본값)로 3장. 가짜 제공자는 토큰을 알려 주지 않는다
    const settings = new SettingsStore(path.join(dir, 'settings.json'));
    const rec = (await settings.load()).전사기록?.['cli||medium'];
    assert.deepEqual([rec?.장, rec?.토큰장], [3, 0]);
    assert.ok(rec!.초 >= 0);
    await bridge.tryPage(set, JPEG); // 시험 한 장도 같은 기록에 더한다
    assert.equal((await settings.load()).전사기록?.['cli||medium']?.장, 4);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('tryPage: 시험 한 장을 저장하지 않고 전사해 돌려준다(모델이 묻는 장 번호를 그대로 돌려줘도 통과)', async () => {
  const { dir, set, bridge } = await setup();
  try {
    const keyPath = path.join(set, '정답표.json');
    const key = JSON.parse(await (await import('node:fs/promises')).readFile(keyPath, 'utf-8'));
    key.확인 = { 완료: true };
    await writeFile(keyPath, JSON.stringify(key), 'utf-8');
    const tr = await bridge.tryPage(set, JPEG);
    assert.deepEqual(Object.keys(tr.정량), ['1-1', '3-1']);
    await assert.rejects(readdir(path.join(set, 'transcripts'))); // 시험 결과는 저장하지 않는다
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('startRun·tryPage: 설정 답 위치 받기를 전사 요청에 넘긴다(끄면 위치 없이)', async () => {
  const { dir, set, bridge } = await setup();
  try {
    const keyPath = path.join(set, '정답표.json');
    const key = JSON.parse(await (await import('node:fs/promises')).readFile(keyPath, 'utf-8'));
    key.확인 = { 완료: true };
    await writeFile(keyPath, JSON.stringify(key), 'utf-8');
    const asked: (boolean | undefined)[] = [];
    (bridge as any).provider = async () => ({ ...fakeProvider(), async transcribe(input: { page: number; 위치?: boolean }): Promise<RawResult> { asked.push(input.위치); return { output: out(input.page), model: 'fake' }; } });
    await bridge.tryPage(set, JPEG);
    const settings = new SettingsStore(path.join(dir, 'settings.json'));
    await settings.save({ 답위치: true });
    await bridge.tryPage(set, JPEG);
    await bridge.startRun(set, { pages: [1] }, () => undefined);
    assert.deepEqual(asked, [false, true, true]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('startRun: 설정의 동시 장 수만큼 한꺼번에 전사한다', async () => {
  const { dir, set, bridge } = await setup();
  try {
    const keyPath = path.join(set, '정답표.json');
    const key = JSON.parse(await (await import('node:fs/promises')).readFile(keyPath, 'utf-8'));
    key.확인 = { 완료: true };
    await writeFile(keyPath, JSON.stringify(key), 'utf-8');
    await new SettingsStore(path.join(dir, 'settings.json')).save({ 동시장수: 3 });
    let inFlight = 0, max = 0;
    const slow: TranscribeProvider = { ...fakeProvider(), async transcribe(input) {
      inFlight++; max = Math.max(max, inFlight);
      await new Promise(res => setTimeout(res, 30));
      inFlight--;
      return { output: out(input.page), model: 'fake' };
    } };
    (bridge as any).provider = async () => slow;
    const r = await bridge.startRun(set, {}, () => undefined);
    assert.deepEqual(r.ok, [1, 2, 3]);
    assert.equal(max, 3);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('setEffort: 세트의 노력 단계를 정답표에 적고 null이면 지운다. 틀린 값은 거절하고, 문항 설정 저장으로는 지워지지 않는다', async () => {
  const { dir, set, bridge } = await setup();
  try {
    const on = await bridge.setEffort(set, 'high');
    assert.equal(on.노력, 'high');
    const { 노력: _dropped, ...rebuilt } = on; // 문항 설정 화면이 조립한 정답표에는 이 칸이 없다
    assert.equal((await bridge.saveKey(set, rebuilt)).key.노력, 'high');
    assert.equal((await bridge.saveKey(set, { ...on, 노력: 'low' })).key.노력, 'high'); // 문항 설정 저장으로는 바꾸지 못한다
    await assert.rejects(bridge.setEffort(set, 'turbo'), (e: unknown) => e instanceof DataError && /노력/.test(e.message));
    assert.equal((await bridge.setEffort(set, null)).노력, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('setTranscribeMode: 없으면 한 번에(transcribe-v1), 두단계면 1단계(transcribe-v2)와 저장한 지문으로 전사한다. 문항 설정 저장으로는 지워지지 않고 틀린 값은 거절한다', async () => {
  const { dir, set, bridge } = await setup();
  try {
    const keyPath = path.join(set, '정답표.json');
    const key = JSON.parse(await (await import('node:fs/promises')).readFile(keyPath, 'utf-8'));
    key.확인 = { 완료: true };
    await writeFile(keyPath, JSON.stringify(key), 'utf-8');
    await mkdir(path.join(set, '원본'), { recursive: true });
    await writeFile(path.join(set, '원본', '지문.txt'), '가짜 지문', 'utf-8');
    const seen: string[] = [];
    const p: TranscribeProvider = { ...fakeProvider(), async transcribe(input) { seen.push(`${input.rules.버전}:${input.지문 ?? ''}`); return { output: out(input.page), model: 'fake' }; } };
    (bridge as any).provider = async () => p;
    await bridge.startRun(set, { pages: [1] }, () => undefined);
    const on = await bridge.setTranscribeMode(set, '두단계');
    assert.equal(on.전사방식, '두단계');
    const { 전사방식: _dropped, ...rebuilt } = on; // 문항 설정 화면이 조립한 정답표에는 이 칸이 없다
    assert.equal((await bridge.saveKey(set, rebuilt)).key.전사방식, '두단계');
    await bridge.startRun(set, { pages: [1], force: true }, () => undefined);
    assert.deepEqual(seen, ['transcribe-v1:가짜 지문', 'transcribe-v2:가짜 지문']); // 지문은 넘기되 v1 지시문은 쓰지 않는다(provider 테스트)
    await assert.rejects(bridge.setTranscribeMode(set, '세단계'), (e: unknown) => e instanceof DataError && /전사방식/.test(e.message));
    assert.equal((await bridge.setTranscribeMode(set, null)).전사방식, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('startRun·tryPage·judgeWithModel: 세트의 노력 단계가 있으면 그 값으로, 없으면 프로필 값으로 요청하고 예상 기록도 그 노력으로 쌓는다', async () => {
  const { dir, set, bridge } = await setup();
  try {
    const keyPath = path.join(set, '정답표.json');
    const key = JSON.parse(await (await import('node:fs/promises')).readFile(keyPath, 'utf-8'));
    key.확인 = { 완료: true };
    await writeFile(keyPath, JSON.stringify(key), 'utf-8');
    const asked: string[] = [];
    const p: TranscribeProvider = { ...fakeProvider(),
      async transcribe(input) { asked.push(input.effort); return { output: out(input.page), model: 'fake' }; },
      async complete(req: StructuredRequest) { asked.push(`재판정:${req.effort}`); return { output: out(1), model: 'fake' }; } };
    (bridge as any).provider = async () => p;
    await bridge.setTranscribeMode(set, '두단계'); // 한 장 시험이 2단계까지 도는 방식
    await bridge.setEffort(set, 'high');
    await bridge.startRun(set, {}, () => undefined);
    await bridge.tryPage(set, JPEG);
    await bridge.judgeWithModel(set, [1], () => undefined);
    assert.deepEqual(asked, ['high', 'high', 'high', 'high', '재판정:high', '재판정:high']); // 한 장 시험은 전사에 이어 AI 채점까지 한다
    const rec = (await new SettingsStore(path.join(dir, 'settings.json')).load()).전사기록;
    assert.deepEqual([rec?.['cli||high']?.장, rec?.['cli||medium']], [4, undefined]); // 기본 프로필(Claude Code, 노력 기본값)이지만 세트 값으로 쌓는다
    await bridge.setEffort(set, null);
    asked.length = 0;
    await bridge.tryPage(set, JPEG);
    assert.deepEqual(asked, ['medium', '재판정:medium']); // 세트 값이 없으면 프로필 값(기본 medium). AI 채점도 같은 노력
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('cancel: 중단하면 끝낸 장은 남고 나머지는 멈춘다', async () => {
  const { dir, set, bridge } = await setup();
  try {
    const keyPath = path.join(set, '정답표.json');
    const key = JSON.parse(await (await import('node:fs/promises')).readFile(keyPath, 'utf-8'));
    key.확인 = { 완료: true };
    await writeFile(keyPath, JSON.stringify(key), 'utf-8');
    const slow: TranscribeProvider = { ...fakeProvider(), async transcribe(input, signal) { await new Promise<void>((res, rej) => { const t = setTimeout(res, 30); signal.addEventListener('abort', () => { clearTimeout(t); rej(new Error('abort')); }); }); return { output: out(input.page), model: 'fake' }; } };
    (bridge as any).provider = async () => slow;
    const running = bridge.startRun(set, {}, e => { if (e.page === 1) bridge.cancel(); });
    const r = await running;
    assert.deepEqual(r.ok, [1]);
    assert.equal(bridge.running(), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('saveKey는 이름 가림을 바꾸지 못한다(문항 설정 저장으로 꺼져 이름이 나가지 않게), setNameMask로만 켜고 끈다', async () => {
  const { dir, set, bridge } = await setup();
  try {
    const rect = { x: 0.7, y: 0.05, w: 0.3, h: 0.05 };
    const on = await bridge.setNameMask(set, rect);
    assert.deepEqual(on.이름가림, rect);
    const { 이름가림: _dropped, ...rebuilt } = on; // 문항 설정 화면이 조립한 정답표에는 이 칸이 없다
    assert.deepEqual((await bridge.saveKey(set, rebuilt)).key.이름가림, rect);
    assert.deepEqual((await bridge.saveKey(set, { ...on, 이름가림: { ...rect, w: 0.1 } })).key.이름가림, rect);
    assert.equal((await bridge.setNameMask(set, null)).이름가림, undefined);
    assert.equal((await bridge.saveKey(set, { ...rebuilt, 이름가림: rect })).key.이름가림, undefined);
    await assert.rejects(bridge.setNameMask(set, { ...rect, x: 0.9 }), /이름가림/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('feedbackPage·feedbackAll: 다문항 병합·기존 피드백 보존·동시 처리·비논술형 거절', async () => {
  const { dir, set, bridge } = await setup();
  try {
    const keyPath = path.join(set, '정답표.json');
    const baseKey = JSON.parse(await (await import('node:fs/promises')).readFile(keyPath, 'utf-8'));
    const essayKey = { ...baseKey, 확인: { 완료: true }, 정량: [
      { id: '1-1', 문항: 1, 설명: '빈칸', 정답: '가나' },
      { id: '8-1', 문항: 8, 설명: '인용', 정답: '배움', 유형: '논술형', 종류: '용어' },
      { id: '9-1', 문항: 9, 설명: '용어', 정답: '비계', 유형: '논술형', 종류: '용어' },
    ] };
    await writeFile(keyPath, JSON.stringify(essayKey), 'utf-8');
    await mkdir(path.join(set, 'transcripts'), { recursive: true });
    const mkTr = (page: number, keep9?: string) => ({
      page, 학년: 3, 반: 1, 번호: page, 이름: `학생${page}`, 식별확신: '확실',
      정량: { '1-1': { 답: '가나', 판정: 'O' }, '8-1': { 답: '배움', 판정: 'O' }, '9-1': { 답: '비계', 판정: 'O' } },
      정성: { E1: { 응답: false, 답: '' } }, 비고: [],
      논술글: { '8': '배움은 중요하다.', '9': '비계가 필요하다.' },
      ...(keep9 ? { 피드백: { '9': { 글: keep9, 규칙: 'feedback-v1', 일시: '2026-12-01T00:00:00Z', 확인: true } } } : {}),
    });
    for (const [p, keep9] of [[1, '선생님이 고친 글'], [2, undefined], [3, undefined]] as const)
      await writeFile(path.join(set, 'transcripts', `p0${p}.json`), JSON.stringify(mkTr(p, keep9)));

    const settings = new SettingsStore(path.join(dir, 'settings.json'));
    await settings.save({ 동시장수: 3 });
    let active = 0, peak = 0;
    const provider: TranscribeProvider = {
      ...fakeProvider(),
      async complete(req: StructuredRequest): Promise<RawResult> {
        active++; peak = Math.max(peak, active);
        await new Promise(r => setTimeout(r, 25));
        active--;
        const body = JSON.parse(req.user);
        return { output: { summary: `${body.question}번 잘 썼어요.`, strengths: [], improvements: [] }, model: 'fake', inputTokens: 10, outputTokens: 5 };
      },
    };
    (bridge as any).provider = async () => provider;

    // 비논술형 문항은 거절
    await assert.rejects(bridge.feedbackPage(set, mkTr(1), 1), /논술형 문항이 아닙니다/);
    // 한 장 피드백은 저장하지 않고 돌려준다
    const one = await bridge.feedbackPage(set, mkTr(1), 8);
    assert.equal(one.글, '8번 잘 썼어요.');
    assert.equal(JSON.parse(await (await import('node:fs/promises')).readFile(path.join(set, 'transcripts', 'p01.json'), 'utf-8')).피드백['8'], undefined);

    // 일괄 실행: p01은 9번 기존 피드백 유지 + 8번만 추가, p02·p03은 8·9번 모두 병합 저장, 장 단위 동시 실행
    const events: { page: number; done: number; total: number }[] = [];
    const r = await bridge.feedbackAll(set, e => events.push({ page: e.page, done: e.done, total: e.total }));
    assert.equal(r.만든, 5);
    assert.equal(r.failed.length, 0);
    assert.ok(peak >= 2, `동시장수 3이면 여러 장이 동시에 돌아야 한다 (peak=${peak})`);
    assert.equal(events.at(-1)?.total, 5);
    const p1 = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(set, 'transcripts', 'p01.json'), 'utf-8'));
    const p2 = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(set, 'transcripts', 'p02.json'), 'utf-8'));
    assert.equal(p1.피드백['9'].글, '선생님이 고친 글');
    assert.equal(p1.피드백['8'].글, '8번 잘 썼어요.');
    assert.equal(p2.피드백['8'].글, '8번 잘 썼어요.');
    assert.equal(p2.피드백['9'].글, '9번 잘 썼어요.');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('judgeWithModel: 설정의 동시 장 수만큼 한꺼번에 AI 채점한다', async () => {
  const { dir, set, bridge } = await setup();
  try {
    const keyPath = path.join(set, '정답표.json');
    const key = JSON.parse(await (await import('node:fs/promises')).readFile(keyPath, 'utf-8'));
    await writeFile(keyPath, JSON.stringify({ ...key, 확인: { 완료: true } }), 'utf-8');
    await mkdir(path.join(set, 'transcripts'), { recursive: true });
    for (const p of [1, 2, 3]) {
      await writeFile(path.join(set, 'transcripts', `p0${p}.json`), JSON.stringify({
        page: p, 학년: 3, 반: 1, 번호: p, 이름: null, 식별확신: '확실',
        정량: { '1-1': { 답: '어쩌고', 판정: '미채점' }, '3-1': { 답: '', 판정: '빈칸' } },
        정성: { E1: { 응답: false, 답: '' } }, 비고: [],
      }));
    }
    await new SettingsStore(path.join(dir, 'settings.json')).save({ 동시장수: 3 });
    let active = 0, peak = 0;
    (bridge as any).provider = async () => ({
      ...fakeProvider(),
      async complete(): Promise<RawResult> {
        active++; peak = Math.max(peak, active);
        await new Promise(r => setTimeout(r, 25));
        active--;
        return { output: { quant: [{ id: '1-1', answer: '어쩌고', verdict: 'O' }, { id: '3-1', answer: '', verdict: '빈칸' }], notes: [] }, model: 'fake' };
      },
    });
    const r = await bridge.judgeWithModel(set, undefined, () => undefined, { 미채점: true });
    assert.equal(r.failed.length, 0);
    assert.deepEqual(r.바뀐장.map(x => x.page), [1, 2, 3]);
    assert.ok(peak >= 2, `동시장수 3이면 여러 장이 동시에 돌아야 한다 (peak=${peak})`);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
