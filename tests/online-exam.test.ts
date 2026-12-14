import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import ExcelJS from 'exceljs';
import type { ExamDoc } from '../src/core/exam.js';
import {
  buildOnlineExamUrl, buildPayloadFromKey, buildStudentExamPayload, decodeExamHash, encodeExamHash,
  isGoogleFormPublicUrl, normalizeGoogleFormAction, ONLINE_FORM_TEMPLATE_URL, parseGoogleFormHtml,
  parsePrefilledFormUrl, type OnlineFormConfig,
} from '../src/core/online-exam.js';
import {
  extractExamCodes, guessColumnMap, parseCsv, parseStudentIdText, readOnlineTable, rowsToTranscripts,
  type OnlineColumnMap, type OnlineSubmission,
} from '../src/core/online-import.js';
import { loadSet } from '../src/core/setio.js';
import type { AnswerKey, Student } from '../src/core/types.js';
import { createSetFromExam } from '../src/main/exam.js';
import {
  buildOnlineLinkForSet, commitOnlineImport, inspectGoogleFormUrl, previewOnlineImport,
} from '../src/main/online.js';
import { parseSettings } from '../src/main/settings.js';

function sampleDoc(): ExamDoc {
  return {
    버전: 'exam-v1',
    제목: '논증과 설득 형성평가',
    학기: '2026-2학기',
    교과단원: '국어 / 논증',
    대상: { 학년: 2, 반: [1, 2] },
    성취기준: ['[9국02-04] 주장과 근거의 타당성을 평가한다.'],
    평가요소: ['핵심 주장을 파악하고 근거를 들어 서술할 수 있다.'],
    제시자료: [{ 번호: 1, 제목: '자료 1', 유형: '글', 내용: '공공 도서관은 모두의 학습 공간이다. 예산 확대가 필요하다.', 출처: '교사 작성' }],
    문항: [
      {
        번호: 1, 발문: '글쓴이의 핵심 주장을 한 단어로 쓰시오.', 유형: '단답형', kdot: 1, 난이도: '하', 답란줄수: 1,
        정량단위: [{ id: '1-1', 문항: 1, 설명: '핵심어', 정답: '예산 확대', 허용: ['예산증액'], 배점: 2, 유형: '단답형' }],
        정성단위: [],
        예시답안: [
          { 수준: '상', 점수: 2, 답안: '예산 확대', 해설: '정확함' },
          { 수준: '중', 점수: 1, 답안: '도서관 예산', 해설: '부분' },
          { 수준: '하', 점수: 0, 답안: '운동장', 해설: '무관' },
        ],
      },
      {
        번호: 2, 발문: '근거를 두 가지 항목으로 나누어 쓰시오.', 유형: '요소형', kdot: 3, 난이도: '중', 답란줄수: 3,
        정량단위: [
          { id: '2-1', 문항: 2, 설명: '대상', 정답: '모두', 배점: 2, 유형: '요소형' },
          { id: '2-2', 문항: 2, 설명: '기능', 정답: '학습 공간', 배점: 2, 유형: '요소형' },
        ],
        정성단위: [],
      },
      {
        번호: 3, 발문: '제시자료의 문장을 인용하여 도서관의 가치를 논술하시오.', 조건: ['3문장 이상 작성할 것'], 유형: '논술형', kdot: 4, 난이도: '상', 답란줄수: 6,
        정량단위: [
          { id: '3-1', 문항: 3, 설명: '원문 인용', 정답: '모두의 학습 공간', 배점: 2, 유형: '논술형', 종류: '인용' },
          { id: '3-2', 문항: 3, 설명: '핵심 용어', 정답: '예산 확대', 배점: 2, 유형: '논술형', 종류: '용어' },
        ],
        정성단위: [],
      },
      {
        번호: 4, 발문: '평소 도서관 이용 소감을 자유롭게 쓰시오.', 유형: '응답형', kdot: 5, 난이도: '하', 답란줄수: 2,
        정량단위: [],
        정성단위: [{ id: 'E1', 문항: 4, 설명: '자기 성찰', 배점: 1 }],
      },
    ],
  };
}

const sampleForm: OnlineFormConfig = {
  actionUrl: 'https://docs.google.com/forms/d/e/1FAIpQLScTestForm12345/formResponse',
  examCodeEntry: 'entry.111111',
  studentEntry: 'entry.222222',
  payloadEntry: 'entry.333333',
};

test('구글 설문지 주소 정규화 및 미리 채워진 링크·HTML 자동 추출', () => {
  assert.equal(
    normalizeGoogleFormAction('https://docs.google.com/forms/d/e/1FAIpQLScABC_123/viewform?usp=sf_link'),
    'https://docs.google.com/forms/d/e/1FAIpQLScABC_123/formResponse',
  );
  assert.throws(() => normalizeGoogleFormAction('https://example.com/not-a-form'), /구글 설문지/);

  const prefilled = parsePrefilledFormUrl(
    'https://docs.google.com/forms/d/e/1FAIpQLScABC/viewform?usp=pp_url&entry.101=CODE&entry.202=STU&entry.303=JSON',
  );
  assert.deepEqual(prefilled, {
    actionUrl: 'https://docs.google.com/forms/d/e/1FAIpQLScABC/formResponse',
    examCodeEntry: 'entry.101',
    studentEntry: 'entry.202',
    payloadEntry: 'entry.303',
    formUrl: 'https://docs.google.com/forms/d/e/1FAIpQLScABC/viewform?usp=pp_url&entry.101=CODE&entry.202=STU&entry.303=JSON',
  });

  // FB_PUBLIC_LOAD_DATA_ 순서를 뒤섞어도 제목 키워드로 시험코드/학생정보/답안JSON 자동 매칭
  const fbData = [null, [null, [
    [10, '답안JSON (수정금지)', null, 1, [[333333]]],
    [11, '학생정보(학번/이름)', null, 0, [[222222]]],
    [12, '시험코드', null, 0, [[111111]]],
  ]]];
  const html = `<html><script>var FB_PUBLIC_LOAD_DATA_ = ${JSON.stringify(fbData)};</script></html>`;
  const viewUrl = 'https://docs.google.com/forms/d/e/1FAIpQLScTestForm12345/viewform';
  const parsed = parseGoogleFormHtml(html, viewUrl);
  assert.deepEqual(parsed, { ...sampleForm, formUrl: viewUrl });

  // 질문이 2개뿐이면 오류
  const badHtml = `<script>var FB_PUBLIC_LOAD_DATA_ = [null,[null,[[1,"A",null,0,[[111]]],[2,"B",null,0,[[222]]]]]];</script>`;
  assert.throws(() => parseGoogleFormHtml(badHtml, 'https://docs.google.com/forms/d/e/1FAIpQLScTest/viewform'), /3개/);

  // 템플릿 URL 및 공개 응답 URL(단축 링크 forms.gle 포함) 판별
  assert.ok(ONLINE_FORM_TEMPLATE_URL.endsWith('/copy'));
  assert.equal(isGoogleFormPublicUrl('https://docs.google.com/forms/d/e/1FAIpQLScABC/viewform'), true);
  assert.equal(isGoogleFormPublicUrl('https://forms.gle/AbCdEf12345'), true);
  assert.equal(isGoogleFormPublicUrl('https://docs.google.com/forms/d/1editId/edit'), false);
  assert.equal(isGoogleFormPublicUrl('https://example.com/form'), false);
});

test('학생용 페이로드에는 정답·허용·예시답안·채점기준이 절대 포함되지 않는다 + 압축 왕복', () => {
  const doc = sampleDoc();
  const payload = buildStudentExamPayload(doc, { form: sampleForm, nameRequired: true, code: 'EXAM2026' });
  const jsonText = JSON.stringify(payload);
  // 정답·허용·예시답안 텍스트 유출 차단 검증
  assert.equal(jsonText.includes('예산증액'), false);
  assert.equal(jsonText.includes('운동장'), false);
  assert.equal(jsonText.includes('정확함'), false);
  assert.equal(payload.items.length, 4);
  assert.deepEqual(payload.items[1]!.unitIds, ['2-1', '2-2']); // 요소형은 2개 단위
  assert.deepEqual(payload.items[2]!.unitIds, ['3-1', '3-2']); // 논술형
  assert.deepEqual(payload.items[3]!.unitIds, ['E1']); // 응답형은 정성 단위 1칸

  const hash = encodeExamHash(payload);
  assert.ok(hash.startsWith('z.'));
  assert.deepEqual(decodeExamHash(hash), payload);

  const built = buildOnlineExamUrl(payload);
  assert.ok(built.url.startsWith('https://blueshadow62.github.io/fairhand/exam/#z.'));
  assert.equal(built.code, 'EXAM2026');
  assert.equal(built.bytes, built.url.length);
  assert.deepEqual(decodeExamHash(built.url.split('#')[1]!), payload);

  // 정답표만 있는 세트에서도 링크 생성 가능
  const keyOnly: AnswerKey = {
    세트: '단독정답표', 글: '단독정답표', 학기: '2026-2학기', 대상: { 학년: 1, 반: [3] },
    정량: [{ id: '1-1', 문항: 1, 설명: '단어 쓰기', 정답: '비밀정답', 배점: 2, 유형: '단답형' }],
    정성: [],
  };
  const keyPayload = buildPayloadFromKey(keyOnly, '본문 지문입니다.');
  assert.equal(JSON.stringify(keyPayload).includes('비밀정답'), false);
  assert.equal(keyPayload.stimuli.length, 1);
});

test('CSV 파서(줄바꿈·따옴표·쉼표) 및 학번 문자열 파싱', () => {
  const csv = '\uFEFF타임스탬프,시험코드,학생정보,답안JSON\r\n"2026-12-14","C1","2-1-5 홍길동","{""a"":""첫줄\n둘째줄, 쉼표""}"\r\n';
  const rows = parseCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]![0], '타임스탬프');
  assert.equal(rows[1]![3], '{"a":"첫줄\n둘째줄, 쉼표"}');

  assert.deepEqual(parseStudentIdText('2-1-15 홍길동'), { 학년: 2, 반: 1, 번호: 15, 이름: '홍길동' });
  assert.deepEqual(parseStudentIdText('2학년 3반 7번 김철수'), { 학년: 2, 반: 3, 번호: 7, 이름: '김철수' });
  assert.deepEqual(parseStudentIdText('20315 이영희'), { 학년: 2, 반: 3, 번호: 15, 이름: '이영희' });
  assert.deepEqual(parseStudentIdText('315', 2), { 학년: 2, 반: 3, 번호: 15, 이름: null });
});

test('답안JSON 모드 및 일반 설문 열 매핑 모드 → Transcript 변환·2단계 판정·명단 매칭', () => {
  const doc = sampleDoc();
  const key: AnswerKey = {
    세트: doc.제목, 글: doc.제목, 학기: doc.학기, 대상: doc.대상,
    정량: doc.문항.flatMap(q => q.정량단위),
    정성: doc.문항.flatMap(q => q.정성단위),
  };
  const roster: Student[] = [
    { 학년: 2, 반: 1, 번호: 5, 이름: '홍길동' },
    { 학년: 2, 반: 1, 번호: 8, 이름: '김철수' },
  ];

  // 1) 답안JSON 모드 (구글 설문지 제출 형식)
  const sub1: OnlineSubmission = {
    v: 1, code: 'EXAM2026', submittedAt: '2026-12-14T10:00:00Z',
    grade: 2, class: 1, number: 5, name: '',
    answers: {
      '1-1': '예산증액', // 허용 답 -> 결정적 O
      '2-1': '모두',     // 정답 -> 결정적 O
      '2-2': '공부하는 곳', // 다름 -> 2단계 미채점
      'E1': '자주 이용하고 싶습니다.',
    },
    essays: {
      '3': '공공 도서관은 모두의 학습 공간이다. 따라서 예산 확대가 꼭 필요하다.',
    },
    blurCount: 2, elapsedSec: 180,
  };
  const subOther: OnlineSubmission = {
    v: 1, code: 'OTHER_EXAM', submittedAt: '2026-12-14T10:05:00Z',
    grade: 2, class: 1, number: 8, name: '김철수',
    answers: { '1-1': '예산 확대' },
  };
  const rows = [
    ['타임스탬프', '시험코드', '학생정보', '답안JSON'],
    ['2026-12-14 10:00', 'EXAM2026', '2-1-5', JSON.stringify(sub1)],
    ['2026-12-14 10:05', 'OTHER_EXAM', '2-1-8 김철수', JSON.stringify(subOther)],
  ];
  const map = guessColumnMap(rows[0]!, key, rows.slice(1));
  assert.equal(map.payloadCol, 3);
  assert.equal(map.examCodeCol, 1);
  assert.deepEqual(extractExamCodes(rows, map), ['EXAM2026', 'OTHER_EXAM']);

  const res = rowsToTranscripts(rows, key, map, { startPage: 10, examCodeFilter: 'EXAM2026', roster });
  assert.equal(res.transcripts.length, 1);
  assert.equal(res.skipped, 1);
  const tr = res.transcripts[0]!;
  assert.equal(tr.page, 10);
  assert.equal(tr.이름, '홍길동'); // 명단 매칭으로 빈 이름 채워짐
  assert.equal(tr.정량['1-1']!.판정, 'O');
  assert.equal(tr.정량['2-1']!.판정, 'O');
  assert.equal(tr.정량['2-2']!.판정, '미채점');
  assert.equal(tr.정량['3-1']!.판정, '미채점');
  assert.equal(tr.정성['E1']!.응답, true);
  assert.ok(tr.논술글?.['3']?.includes('모두의 학습 공간'));
  assert.ok(tr.비고.some(n => n.includes('이탈 2회')));
  assert.equal(tr.전사정보?.규칙, 'online-v1');

  // 2) 일반 구글/네이버 설문지 열 매핑 모드
  const plainRows = [
    ['타임스탬프', '학번', '이름', '1-1 핵심어', '2-1 대상', '2-2 기능', '3번 논술', 'E1 소감'],
    ['2026-12-14', '2-1-8', '김철수', '예산 확대', '모두', '학습 공간', '모두의 학습 공간이라 예산 확대 필요', '좋았습니다'],
  ];
  const manualMap: OnlineColumnMap = {
    studentIdCol: 1, nameCol: 2,
    answers: { '1-1': 3, '2-1': 4, '2-2': 5, 'essay:3': 6, 'E1': 7 },
  };
  const plainRes = rowsToTranscripts(plainRows, key, manualMap, { startPage: 1, roster });
  assert.equal(plainRes.transcripts.length, 1);
  assert.equal(plainRes.transcripts[0]!.정량['1-1']!.판정, 'O');
  assert.equal(plainRes.transcripts[0]!.정량['2-2']!.판정, 'O');
  assert.ok(plainRes.transcripts[0]!.논술글?.['3']?.includes('예산 확대'));
});

test('main/online 통합: 설문지 검사(mock fetch)·링크 생성·XLSX/JSON 가져오기·전사/엑셀 저장', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'geulnun-online-'));
  try {
    // 1) inspectGoogleFormUrl (mock fetch)
    const fbData = [null, [null, [
      [1, '시험코드', null, 0, [[111111]]],
      [2, '학생정보', null, 0, [[222222]]],
      [3, '답안JSON', null, 1, [[333333]]],
    ]]];
    const mockFetch = (async () => new Response(`<script>var FB_PUBLIC_LOAD_DATA_ = ${JSON.stringify(fbData)};</script>`, { status: 200 })) as unknown as typeof fetch;
    const viewUrl = 'https://docs.google.com/forms/d/e/1FAIpQLScTestForm12345/viewform';
    const cfg = await inspectGoogleFormUrl(viewUrl, mockFetch);
    assert.deepEqual(cfg, { ...sampleForm, formUrl: viewUrl });

    // forms.gle 단축 링크 리다이렉트 해석
    const mockShortFetch = (async () => ({
      ok: true, status: 200, url: viewUrl,
      text: async () => `<script>var FB_PUBLIC_LOAD_DATA_ = ${JSON.stringify(fbData)};</script>`,
    })) as unknown as typeof fetch;
    const cfgShort = await inspectGoogleFormUrl('https://forms.gle/AbCdEf12345', mockShortFetch);
    assert.deepEqual(cfgShort, { ...sampleForm, formUrl: viewUrl });

    // 2) 세트 생성 및 링크 만들기
    const doc = sampleDoc();
    const info = await createSetFromExam(dir, doc);
    const setDir = join(dir, info.폴더);
    const link = await buildOnlineLinkForSet(setDir, { form: cfg, code: 'SET01' });
    assert.equal(link.code, 'SET01');
    const decoded = decodeExamHash(link.url.split('#')[1]!);
    assert.equal(decoded.title, doc.제목);
    assert.deepEqual(decoded.form, {
      action: cfg.actionUrl, code: cfg.examCodeEntry, student: cfg.studentEntry, payload: cfg.payloadEntry,
    });

    // 3) 구글 시트 XLSX 응답 파일 생성 → preview → commit
    const sub: OnlineSubmission = {
      v: 1, code: 'SET01', submittedAt: '2026-12-14T11:00:00Z',
      grade: 2, class: 1, number: 5, name: '홍길동',
      answers: { '1-1': '예산 확대', '2-1': '모두', '2-2': '학습 공간', 'E1': '유익함' },
      essays: { '3': '모두의 학습 공간이다.' },
    };
    const xlsxPath = join(dir, 'responses.xlsx');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('설문지 응답');
    ws.addRow(['타임스탬프', '시험코드', '학생정보', '답안JSON']);
    ws.addRow(['2026-12-14 11:00', 'SET01', '2-1-5 홍길동', JSON.stringify(sub)]);
    await wb.xlsx.writeFile(xlsxPath);

    const preview = await previewOnlineImport(setDir, xlsxPath);
    assert.equal(preview.totalRows, 1);
    assert.deepEqual(preview.examCodes, ['SET01']);
    assert.equal(preview.guessedMap.payloadCol, 3);

    const commit = await commitOnlineImport(setDir, xlsxPath, preview.guessedMap, { examCodeFilter: 'SET01', version: '0.2.25' });
    assert.equal(commit.추가, 1);
    assert.equal(commit.건너뜀, 0);
    assert.ok(commit.엑셀);

    // 4) 학생 JSON 백업 파일 추가 가져오기 → 페이지 번호가 2로 이어져 겹치지 않는다
    const jsonPath = join(dir, 'student2.json');
    await writeFile(jsonPath, JSON.stringify({
      ...sub,
      grade: 2, class: 2, number: 3, name: '이영희',
    }), 'utf8');
    const jsonRows = await readOnlineTable(jsonPath);
    assert.equal(jsonRows.length, 2);
    const pv2 = await previewOnlineImport(setDir, jsonPath);
    const commit2 = await commitOnlineImport(setDir, jsonPath, pv2.guessedMap, { version: '0.2.25' });
    assert.equal(commit2.추가, 1);

    const loaded = await loadSet(setDir);
    assert.deepEqual(loaded.transcripts.map(t => t.page), [1, 2]);
    assert.deepEqual(loaded.transcripts.map(t => t.이름), ['홍길동', '이영희']);

    // 5) parseSettings의 온라인폼 검증
    const sOk = parseSettings({ 온라인폼: sampleForm });
    assert.deepEqual(sOk.온라인폼, sampleForm);
    const sBad = parseSettings({ 온라인폼: { actionUrl: 'https://evil.com/x', examCodeEntry: 'bad', studentEntry: 'entry.1', payloadEntry: 'entry.2' } });
    assert.equal(sBad.온라인폼, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('정답표만 저장된 세트(원본/출제.json 없음)에서도 온라인 링크를 만들 수 있다', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'geulnun-online-key-'));
  try {
    await writeFile(join(dir, '정답표.json'), JSON.stringify({
      세트: '간단테스트', 글: '간단테스트', 학기: '2026-2학기', 대상: { 학년: 1, 반: [1] },
      정량: [{ id: '1-1', 문항: 1, 설명: '뜻', 정답: '자유', 배점: 2, 유형: '단답형' }],
      정성: [],
    }), 'utf8');
    const link = await buildOnlineLinkForSet(dir);
    const decoded = decodeExamHash(link.url.split('#')[1]!);
    assert.equal(decoded.title, '간단테스트');
    assert.equal(decoded.items.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('렌더러 런타임 모듈 그래프에는 node:* 내장 모듈이나 외부 패키지 import가 섞이지 않는다', async () => {
  const distSrc = resolve('dist/src');
  const root = join(distSrc, 'renderer');
  const files: string[] = [];
  async function walk(d: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (p.endsWith('.js')) files.push(p);
    }
  }
  await walk(root);
  assert.ok(files.length > 0);
  const seen = new Set<string>();
  const bad: string[] = [];
  async function trace(file: string, chain: string[]): Promise<void> {
    if (seen.has(file)) return;
    seen.add(file);
    if (!existsSync(file)) { bad.push(`MISSING: ${chain.join(' -> ')}`); return; }
    const txt = await readFile(file, 'utf8');
    for (const m of txt.matchAll(/(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']/g)) {
      const spec = m[1]!;
      if (spec.startsWith('node:') || (!spec.startsWith('.') && !spec.startsWith('/'))) {
        bad.push(`NODE/BARE: ${[...chain, spec].join(' -> ')}`);
      } else if (!spec.startsWith('/pdfjs/')) {
        const next = resolve(dirname(file), spec);
        await trace(next, [...chain, relative(distSrc, next)]);
      }
    }
  }
  for (const f of files) await trace(f, [relative(distSrc, f)]);
  assert.deepEqual(bad, []);
});
