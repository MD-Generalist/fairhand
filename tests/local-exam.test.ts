import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ExamDoc } from '../src/core/exam.js';
import { encodeQrMatrix, qrDataUrl, qrSvg } from '../src/core/qr.js';
import { loadSet, saveTranscript } from '../src/core/setio.js';
import { createSetFromExam } from '../src/main/exam.js';
import { listLocalIps, LocalExamServer } from '../src/main/local-exam-server.js';

function sampleExamDoc(): ExamDoc {
  return {
    버전: 'exam-v1',
    제목: '로컬 시험실 테스트 평가',
    학기: '2026-2학기',
    교과단원: '국어 / 비평',
    대상: { 학년: 2, 반: [1, 2] },
    성취기준: ['[9국02-04] 근거의 타당성을 평가한다.'],
    평가요소: ['핵심 개념을 쓰고 근거를 들어 논술한다.'],
    제시자료: [{ 번호: 1, 제목: '읽기 글', 유형: '글', 내용: '공공 도서관은 모두의 학습 공간이다.', 출처: '교사' }],
    문항: [
      {
        번호: 1, 발문: '핵심 단어를 쓰시오.', 유형: '단답형', kdot: 1, 난이도: '하', 답란줄수: 1,
        정량단위: [{ id: '1-1', 문항: 1, 설명: '핵심어', 정답: '학습 공간', 허용: ['배움터'], 배점: 2, 유형: '단답형' }],
        정성단위: [],
      },
      {
        번호: 2, 발문: '도서관의 가치를 논술하시오.', 유형: '논술형', kdot: 4, 난이도: '상', 답란줄수: 6,
        정량단위: [{ id: '2-1', 문항: 2, 설명: '원문 인용', 정답: '모두의 학습 공간', 배점: 3, 유형: '논술형', 종류: '인용' }],
        정성단위: [],
      },
    ],
  };
}

test('QR 코드 인코더: 행렬 크기·파인더 패턴·고정 모듈·SVG/Data URL 생성', () => {
  const shortM = encodeQrMatrix('http://192.168.0.5:41234/?c=ABCDEF');
  assert.equal(shortM.length, shortM[0]!.length);
  assert.ok(shortM.length >= 25); // v2+
  const n = shortM.length;
  // 좌상·우상·좌하 파인더 코너 및 고정 어두운 모듈 (n-8, 8)
  assert.equal(shortM[0]![0], true);
  assert.equal(shortM[3]![3], true);
  assert.equal(shortM[0]![n - 1], true);
  assert.equal(shortM[n - 1]![0], true);
  assert.equal(shortM[n - 8]![8], true);

  // 버전 7 이상(18비트 버전 정보 경로)도 정상 생성
  const longM = encodeQrMatrix('http://192.168.100.200:54321/?c=ABCDEF&extra=' + 'x'.repeat(110));
  assert.ok(longM.length >= 45);

  const svg = qrSvg('http://192.168.0.5:4000/?c=ABC123', 180);
  assert.ok(svg.startsWith('<svg ') && svg.includes('width="180"') && svg.endsWith('</svg>'));
  const dataUrl = qrDataUrl('http://192.168.0.5:4000/?c=ABC123', 180);
  assert.ok(dataUrl.startsWith('data:image/svg+xml;utf8,'));
  assert.ok(listLocalIps().length >= 1);
});

test('LocalExamServer 응시 모드: 대기→일괄시작→제출→재제출 덮어쓰기→종료 시 엑셀 생성', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'geulnun-local-exam-'));
  const server = new LocalExamServer();
  try {
    const info = await createSetFromExam(dir, sampleExamDoc());
    const setDir = join(dir, info.폴더);
    const state = await server.start({
      setDir, setFolder: info.폴더, mode: 'exam', nameRequired: true, waitBeforeStart: true, version: '0.2.25',
    });
    const base = `http://127.0.0.1:${state.port}`;
    assert.equal(state.phase, 'waiting');
    assert.equal(state.code.length, 6);
    assert.ok(state.qrDataUrl.startsWith('data:image/svg+xml;utf8,'));

    // 1) 학생 HTML 및 3초 연결 진단 ping
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes('글눈 로컬 시험실'));

    const pingRes = await fetch(`${base}/api/ping`);
    assert.equal(pingRes.status, 200);
    assert.equal(server.getState()!.diagPings, 1);

    // /api/info에는 입장코드나 정답이 노출되지 않는다
    const infoJson = await (await fetch(`${base}/api/info`)).json() as Record<string, unknown>;
    assert.equal(infoJson.mode, 'exam');
    assert.equal('code' in infoJson, false);

    // 2) 잘못된 입장코드 거절
    const badJoin = await fetch(`${base}/api/join`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'WRONG1', grade: 2, class: 1, number: 5, name: '홍길동' }),
    });
    assert.equal(badJoin.status, 403);

    // 3) 정상 입장 (대기 상태에서는 payload가 아직 내려오지 않음)
    const joinRes = await fetch(`${base}/api/join`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: state.code, grade: 2, class: 1, number: 5, name: '홍길동' }),
    });
    assert.equal(joinRes.status, 200);
    const joined = await joinRes.json() as { token: string; phase: string; payload: unknown };
    assert.equal(joined.phase, 'waiting');
    assert.equal(joined.payload, null);

    // 4) 교사가 일괄 시작 → heartbeat로 정답 없는 payload 수신
    server.setPhase('open');
    const hb = await (await fetch(`${base}/api/heartbeat`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: joined.token, answeredCount: 1, blurCount: 1 }),
    })).json() as { phase: string; payload: { items: unknown[] } };
    assert.equal(hb.phase, 'open');
    assert.equal(hb.payload.items.length, 2);
    assert.equal(JSON.stringify(hb.payload).includes('배움터'), false); // 허용 답 유출 금지
    assert.equal(server.getState()!.students[0]!.status, 'writing');
    assert.equal(server.getState()!.students[0]!.blurCount, 1);

    // 5) 최초 제출 → transcripts/p01.json 저장 + 중복 제출 409 차단
    const sub1 = await fetch(`${base}/api/submit`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: joined.token,
        submission: { answers: { '1-1': '배움터' }, essays: { '2': '모두의 학습 공간이다.' }, blurCount: 1 },
      }),
    });
    assert.equal(sub1.status, 200);
    assert.equal((await sub1.json() as { page: number }).page, 1);

    const dupSub = await fetch(`${base}/api/submit`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: joined.token,
        submission: { answers: { '1-1': '수정답' }, essays: { '2': '수정글' } },
      }),
    });
    assert.equal(dupSub.status, 409);

    // 6) 교사가 재제출 허용 → 같은 page(1)에 덮어쓰기(중복 페이지 생성 안 됨)
    server.allowResubmit('2-1-5');
    const sub2 = await fetch(`${base}/api/submit`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: joined.token,
        submission: { answers: { '1-1': '학습 공간' }, essays: { '2': '공공 도서관은 모두의 학습 공간이다.' }, blurCount: 2 },
      }),
    });
    assert.equal(sub2.status, 200);
    assert.equal((await sub2.json() as { page: number }).page, 1);

    // 7) 시험실 닫기 → 엑셀 자동 생성 및 저장 결과 확인
    const stopped = await server.stop();
    assert.equal(stopped.savedCount, 1);
    assert.ok(stopped.엑셀);
    const loaded = await loadSet(setDir);
    assert.equal(loaded.transcripts.length, 1);
    assert.equal(loaded.transcripts[0]!.정량['1-1']!.판정, 'O');
    assert.ok(loaded.transcripts[0]!.논술글?.['2']?.includes('공공 도서관'));
    assert.ok(loaded.transcripts[0]!.비고.some(b => b.includes('이탈 2회')));
  } finally {
    await server.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test('LocalExamServer 결과·피드백 공개 모드: 타인 열람 차단 및 교사 확인 피드백만 공개', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'geulnun-local-fb-'));
  const server = new LocalExamServer();
  try {
    const info = await createSetFromExam(dir, sampleExamDoc());
    const setDir = join(dir, info.폴더);
    await saveTranscript(setDir, {
      page: 1, 학년: 2, 반: 1, 번호: 5, 이름: '홍길동', 식별확신: '확실',
      정량: { '1-1': { 답: '학습 공간', 판정: 'O' }, '2-1': { 답: '모두의 학습 공간', 판정: 'O' } },
      정성: {}, 비고: [], 확인완료: true,
      논술글: { '2': '공공 도서관은 모두의 학습 공간입니다.' },
      피드백: { '2': { 글: '핵심 문장을 정확히 인용했어요.', 규칙: 'feedback-v1', 일시: '2026-12-14T12:00:00Z', 확인: true } },
    });
    await saveTranscript(setDir, {
      page: 2, 학년: 2, 반: 1, 번호: 6, 이름: '김철수', 식별확신: '확실',
      정량: { '1-1': { 답: '오답', 판정: 'X' }, '2-1': { 답: '', 판정: '빈칸' } },
      정성: {}, 비고: [], 확인완료: true,
      논술글: { '2': '도서관이 좋습니다.' },
      피드백: { '2': { 글: '아직 교사 미확인 피드백', 규칙: 'feedback-v1', 일시: '2026-12-14T12:00:00Z', 확인: false } },
    });

    const state = await server.start({
      setDir, setFolder: info.폴더, mode: 'feedback', onlyVerifiedFeedback: true, version: '0.2.25',
    });
    const base = `http://127.0.0.1:${state.port}`;

    // 1) 이름 불일치로 타인 성적 조회 시도 → 403 차단
    const wrongName = await fetch(`${base}/api/feedback-lookup`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: state.code, grade: 2, class: 1, number: 5, name: '김철수' }),
    });
    assert.equal(wrongName.status, 403);

    // 2) 본인 인증 성공 → 점수(5/5) 및 교사 확인 피드백 열람
    const okRes = await fetch(`${base}/api/feedback-lookup`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: state.code, grade: 2, class: 1, number: 5, name: '홍길동' }),
    });
    assert.equal(okRes.status, 200);
    const fb1 = await okRes.json() as { score: number; fullScore: number; essays: { feedback: string | null }[] };
    assert.equal(fb1.score, 5);
    assert.equal(fb1.fullScore, 5);
    assert.equal(fb1.essays[0]!.feedback, '핵심 문장을 정확히 인용했어요.');

    // 3) 교사 미확인 피드백은 onlyVerifiedFeedback=true일 때 숨겨진다
    const unverifiedRes = await fetch(`${base}/api/feedback-lookup`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: state.code, grade: 2, class: 1, number: 6, name: '김철수' }),
    });
    assert.equal(unverifiedRes.status, 200);
    const fb2 = await unverifiedRes.json() as { score: number; essays: { feedback: string | null }[] };
    assert.equal(fb2.score, 0);
    assert.equal(fb2.essays[0]!.feedback, null);
  } finally {
    await server.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
