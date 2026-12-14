import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ExamDoc } from '../src/core/exam.js';
import { parseKey } from '../src/core/key.js';
import { auditExam, draftExamItems, draftExamRubric, draftStimuli, reviseExamItems, variantExam } from '../src/engine/exam.js';
import { EngineError, type RawResult, type StructuredProvider, type StructuredRequest } from '../src/engine/provider.js';
import { EngineBridge } from '../src/main/engine-bridge.js';
import { createSetFromExam, EXAM_DOC_FILE } from '../src/main/exam.js';
import { SecretStore } from '../src/main/secrets.js';
import { SettingsStore } from '../src/main/settings.js';
import { SOURCE_TEXT_FILE } from '../src/core/setio.js';

const baseDoc = (): ExamDoc => ({
  버전: 'exam-v1',
  제목: '과학 탐구 서논술형',
  학기: '2026 2학기',
  교과단원: '과학 / 에너지 전환',
  대상: { 학년: 2, 반: [1, 2] },
  성취기준: ['[9과05-01] 에너지 전환 과정을 설명할 수 있다.'],
  평가요소: ['에너지 보존 원리를 근거로 현상을 설명한다.'],
  제시자료: [],
  문항: [],
});

const fixed = (outputs: unknown[]): StructuredProvider & { calls: StructuredRequest[] } => {
  const calls: StructuredRequest[] = [];
  return {
    id: 'api',
    calls,
    async complete(req): Promise<RawResult> {
      calls.push(req);
      return { output: outputs[calls.length - 1], model: 'fake' };
    },
  };
};

const signal = new AbortController().signal;
const storage = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() };

test('3단계 출제 파이프라인(제시자료 → 문항 → 채점기준·예시답안) 및 말로 수정', async () => {
  // 1단계: AI 생성
  const p1 = fixed([{
    checks: ['성취기준과 중2 어휘 수준에 적합함'],
    stimuli: [{ number: 1, title: '롤러코스터의 움직임', type: '글', content: '롤러코스터가 내려올 때 위치 에너지가 운동 에너지로 전환된다.', source: '' }],
  }]);
  const r1 = await draftStimuli(p1, { 원안: baseDoc(), 출제조건: '읽기 글 1편', 모드: '생성', effort: 'low' }, signal);
  assert.equal(r1.원안.제시자료.length, 1);
  assert.ok(p1.calls[0]!.system.includes('K-DOT 1'));

  // 1단계 직접 모드: 텍스트 원문을 유지한다
  const directInput: ExamDoc = { ...baseDoc(), 제시자료: [{ 번호: 1, 유형: '글', 내용: '원문 그대로 유지되어야 한다.' }] };
  const pDirect = fixed([{
    checks: ['원문 분석 완료'],
    stimuli: [{ number: 1, title: '', type: '글', content: '모델이 멋대로 바꾼 글', source: '' }],
  }]);
  const rDirect = await draftStimuli(pDirect, { 원안: directInput, 출제조건: '직접 입력', 모드: '직접' }, signal);
  assert.equal(rDirect.원안.제시자료[0]!.내용, '원문 그대로 유지되어야 한다.');

  // 2단계: 문항 생성 + 말로 수정
  const p2 = fixed([
    {
      checks: ['K-DOT 3 수준에 맞는 발문임'],
      items: [{ number: 1, prompt: '에너지 전환 관계를 설명하시오.', conditions: ['위치 에너지와 운동 에너지를 모두 쓸 것'], type: '문장형', kdot: 3, task: '관계 분석', difficulty: '중', standard: '[9과05-01]', lines: 3 }],
    },
    {
      checks: ['1번 발문을 K-DOT 4로 상향함'],
      items: [{ number: 1, prompt: '에너지 보존에 근거하여 최고점 높이를 예측/추론하시오.', conditions: ['근거를 제시할 것'], type: '논술형', kdot: 4, task: '추론', difficulty: '상', standard: '[9과05-01]', lines: 6 }],
    },
  ]);
  const r2 = await draftExamItems(p2, { 원안: r1.원안, 출제조건: '1문항' }, signal);
  assert.equal(r2.원안.문항[0]!.kdot, 3);
  const r2Rev = await reviseExamItems(p2, { 원안: r2.원안, 출제조건: '1문항', 지시: 'K-DOT 4 논술형으로 높여 줘', 앞선지시: ['초안 생성'] }, signal);
  assert.equal(r2Rev.원안.문항[0]!.유형, '논술형');
  assert.ok(p2.calls[1]!.system.includes('앞선지시는 이미 반영했다'));

  // 3단계: 채점기준표 + 점수별 예시답안
  const p3 = fixed([{
    checks: ['제시자료·문항·채점기준·예시답안 4자 일치 확인'],
    rubrics: [{
      number: 1,
      intent: '에너지 보존 원리를 근거로 추론하는 능력 평가',
      mistakes: ['마찰 손실을 무시하지 않고 반대로 추론함'],
      quant: [
        { id: '1-1', description: '핵심 용어 사용', points: 2, answer: '위치 에너지', accepted: ['퍼텐셜 에너지'], keywords: [], kind: '용어' },
        { id: '1-2', description: '원문 문장 인용', points: 2, answer: '위치 에너지가 운동 에너지로 전환된다', accepted: [], keywords: [], kind: '인용' },
      ],
      qual: [],
      samples: [
        { level: '상', score: 4, answer: '위치 에너지가 운동 에너지로 전환된다고 했으므로 같다.', explanation: '두 요소 모두 충족' },
        { level: '중', score: 2, answer: '위치 에너지 때문이다.', explanation: '용어만 충족' },
        { level: '하', score: 0, answer: '속도가 빨라서다.', explanation: '핵심 요소 누락' },
      ],
    }],
  }]);
  const r3 = await draftExamRubric(p3, { 원안: r2Rev.원안, 출제조건: '목표 만점 4점' }, signal);
  assert.equal(r3.원안.문항[0]!.정량단위.length, 2);
  assert.equal(r3.원안.문항[0]!.예시답안?.length, 3);
  assert.equal(r3.원안.생성정보?.규칙, 'exam-rubric-v1');
});

test('exam 엔진: 잘못된 출력이면 실패 사유를 덧붙여 한 번 재시도하고, 두 번째도 틀리면 invalid-output', async () => {
  const p = fixed([
    { checks: [], stimuli: [] }, // 1차 실패: checks/stimuli 누락
    { checks: ['재시도 통과'], stimuli: [{ number: 1, title: '', type: '글', content: '정상 지문', source: '' }] },
  ]);
  const r = await draftStimuli(p, { 원안: baseDoc(), 출제조건: '1편', 모드: '생성' }, signal);
  assert.equal(p.calls.length, 2);
  assert.ok(p.calls[1]!.user.includes('이전 응답 검증 실패'));
  assert.equal(r.원안.제시자료[0]!.내용, '정상 지문');

  await assert.rejects(
    draftStimuli(fixed([{ checks: [], stimuli: [] }, { checks: [], stimuli: [] }]), { 원안: baseDoc(), 출제조건: '1편', 모드: '생성' }, signal),
    (e: unknown) => e instanceof EngineError && e.kind === 'invalid-output',
  );
});

test('EngineBridge.runExamStage 및 createSetFromExam: 정답표·지문·출제원안이 세트 폴더에 저장된다', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'geulnun-exam-'));
  try {
    const bridge = new EngineBridge({
      settings: new SettingsStore(path.join(dir, 'settings.json')),
      secrets: new SecretStore(path.join(dir, 'secrets.json'), storage),
      version: 't',
      env: {},
    });
    (bridge as any).provider = async () => fixed([{
      checks: ['통과'],
      stimuli: [{ number: 1, title: '지문', type: '글', content: '광합성은 빛에너지를 화학에너지로 바꾼다.', source: '' }],
    }]);
    const st = await bridge.runExamStage('stimuli', false, { 원안: baseDoc(), 출제조건: '1편', 모드: '생성' });
    const fullDoc: ExamDoc = {
      ...st.원안,
      문항: [{
        번호: 1, 발문: '광합성의 의미를 쓰시오.', 유형: '단답형', kdot: 1, 난이도: '하',
        정량단위: [{ id: '1-1', 문항: 1, 설명: '에너지 형태', 정답: '화학에너지', 배점: 2, 유형: '단답형' }],
        정성단위: [],
      }],
    };
    const info = await createSetFromExam(dir, fullDoc);
    assert.equal(info.쪽수, 0);
    const setDir = path.join(dir, info.폴더);
    const key = parseKey(await readFile(path.join(setDir, '정답표.json'), 'utf-8'));
    assert.equal(key.정량[0]!.정답, '화학에너지');
    assert.ok((await readFile(path.join(setDir, SOURCE_TEXT_FILE), 'utf-8')).includes('광합성은'));
    const savedDoc = JSON.parse(await readFile(path.join(setDir, EXAM_DOC_FILE), 'utf-8')) as ExamDoc;
    assert.equal(savedDoc.제목, '과학 탐구 서논술형');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('auditExam·variantExam: 4자 적합성 진단과 동형 변형 문항을 생성하고 검증한다', async () => {
  const fullDoc: ExamDoc = {
    ...baseDoc(),
    제시자료: [{ 번호: 1, 제목: '에너지', 유형: '글', 내용: '위치 에너지가 운동 에너지로 전환된다.' }],
    문항: [{
      번호: 1, 발문: '에너지 전환 관계를 설명하시오.', 유형: '단답형', kdot: 1, 난이도: '하',
      출제의도: '핵심 용어 파악', 예상오답: ['열에너지'],
      정량단위: [{ id: '1-1', 문항: 1, 설명: '전환 형태', 정답: '운동 에너지', 배점: 2, 유형: '단답형' }],
      정성단위: [],
      예시답안: [
        { 수준: '상', 점수: 2, 답안: '운동 에너지', 해설: '정확함' },
        { 수준: '중', 점수: 0, 답안: '에너지', 해설: '구체성 부족' },
        { 수준: '하', 점수: 0, 답안: '모름', 해설: '미충족' },
      ],
    }],
  };
  const pAudit = fixed([{
    summary: '전반적으로 양호하나 허용 답 보강이 필요합니다.',
    findings: [{ item: 1, severity: '제안', category: '복수 정답', message: '띄어쓰기 없는 표기도 인정할 수 있습니다.', suggestion: '1-1 허용 답에 운동에너지를 추가하세요.' }],
  }]);
  const audited = await auditExam(pAudit, fullDoc, signal, 'low');
  assert.equal(audited.항목.length, 1);
  assert.equal(audited.항목[0]!.분류, '복수 정답');

  const pVar = fixed([{
    variantName: 'B형(동형)',
    notes: ['1번: 운동 에너지 대신 위치 에너지를 묻도록 변형'],
    items: [{
      number: 1, prompt: '전환 전 저장된 에너지의 의미를 쓰시오.', conditions: [], type: '단답형',
      kdot: 1, task: '용어 회상', difficulty: '하', standard: '[9과05-01]', lines: 1,
      intent: '위치 에너지 용어 회상', mistakes: ['운동 에너지'],
      quant: [{ id: '1-1', description: '저장 에너지', points: 2, answer: '위치 에너지', accepted: ['위치에너지'], keywords: [], kind: '' }],
      qual: [],
      samples: [
        { level: '상', score: 2, answer: '위치 에너지', explanation: '정답' },
        { level: '중', score: 0, answer: '에너지', explanation: '핵심어 부족' },
        { level: '하', score: 0, answer: '없음', explanation: '오답' },
      ],
    }],
  }]);
  const v = await variantExam(pVar, { 원안: fullDoc, 종류: '동형', effort: 'low' }, signal);
  assert.equal(v.이름, 'B형(동형)');
  assert.equal(v.문항[0]!.정량단위[0]!.정답, '위치 에너지');
});
