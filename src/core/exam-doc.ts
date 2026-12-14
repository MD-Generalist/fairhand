import type { CriteriaBlock, CriteriaColumn, CriteriaDoc, CriteriaFormat, CriteriaLang } from './criteria.js';
import { examToKey, type ExamDoc, type ExamItem } from './exam.js';
import { itemPoints } from './exam-check.js';
import { fullScore, unitPoints } from './key.js';
import { KDOT } from './kdot.js';
import { dateTag, safeName } from './names.js';

/** combined: 통합형(문항+답란), split: 분리형(앞쪽 문항지 + 새 쪽 답안지), teacher: 교사용 출제 원안·채점 기준표 */
export type ExamExportKind = 'combined' | 'split' | 'teacher';

export interface ExamExportOptions {
  형식: CriteriaFormat;
  종류: ExamExportKind;
  이름칸: boolean;
  /** 비우면 원본 문항, 변형 이름을 넣으면 해당 변형 버전의 문항으로 출력한다 */
  변형?: string;
}

export const DEFAULT_EXAM_EXPORT_OPTIONS: ExamExportOptions = { 형식: 'pdf', 종류: 'combined', 이름칸: false };

export function examExportOptionsArg(raw: unknown): ExamExportOptions {
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  return {
    형식: o.형식 === 'hwpx' ? 'hwpx' : 'pdf',
    종류: o.종류 === 'split' || o.종류 === 'teacher' ? o.종류 : 'combined',
    이름칸: o.이름칸 === true,
    ...(typeof o.변형 === 'string' && o.변형.trim() ? { 변형: o.변형.trim() } : {}),
  };
}

const clean = (s: string): string => s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ');

function cols(defs: [string, number, 'left' | 'center'][]): CriteriaColumn[] {
  const sum = defs.reduce((s, d) => s + d[1], 0);
  return defs.map(([label, w, align]) => ({ label, width: w / sum, align }));
}

function activeItems(doc: ExamDoc, variant?: string): { items: ExamItem[]; suffix: string } {
  if (!variant) return { items: doc.문항, suffix: '' };
  const found = doc.변형버전?.find(v => v.이름 === variant);
  return found ? { items: found.문항, suffix: ` (${found.이름})` } : { items: doc.문항, suffix: '' };
}

function answerLines(q: ExamItem): number {
  if (q.답란줄수 && q.답란줄수 > 0) return q.답란줄수;
  if (q.유형 === '빈칸형' || q.유형 === '단답형') return 1;
  if (q.유형 === '문장형') return 3;
  if (q.유형 === '요소형') return Math.max(3, q.정량단위.length * 2);
  if (q.유형 === '논술형') return 8;
  return 4;
}

function studentIdTable(이름칸: boolean, lang: CriteriaLang): CriteriaBlock {
  if (lang === 'en') {
    const c = 이름칸
      ? cols([['Grade', 1, 'center'], ['Class', 1, 'center'], ['No.', 1, 'center'], ['Name', 2, 'center']])
      : cols([['Grade', 1, 'center'], ['Class', 1, 'center'], ['No.', 1, 'center']]);
    return { kind: 'table', columns: c, rows: [c.map(() => ' ')] };
  }
  const c = 이름칸
    ? cols([['학년', 1, 'center'], ['반', 1, 'center'], ['번호', 1, 'center'], ['이름', 2, 'center']])
    : cols([['학년', 1, 'center'], ['반', 1, 'center'], ['번호', 1, 'center']]);
  return { kind: 'table', columns: c, rows: [c.map(() => ' ')] };
}

function answerBox(q: ExamItem, lang: CriteriaLang): CriteriaBlock {
  const lines = answerLines(q);
  const label = lang === 'en' ? `Answer ${q.번호} (${itemPoints(q)} pt)` : `${q.번호}번 답안 (${itemPoints(q)}점)`;
  const blank = Array.from({ length: lines }, () => ' ').join('\n');
  if (q.유형 === '빈칸형' && q.정량단위.length > 1) {
    return {
      kind: 'table',
      columns: cols([[lang === 'en' ? 'Blank' : '칸', 1.4, 'center'], [label, 8.6, 'left']]),
      rows: q.정량단위.map((u, i) => [`(${i + 1}) ${u.설명 ? clean(u.설명) : u.id}`, ' ']),
    };
  }
  return { kind: 'table', columns: cols([[label, 1, 'left']]), rows: [[blank]] };
}

function stimulusBlocks(doc: ExamDoc, lang: CriteriaLang): CriteriaBlock[] {
  const blocks: CriteriaBlock[] = [];
  for (const s of doc.제시자료) {
    const title = [lang === 'en' ? `[Passage ${s.번호}]` : `[제시자료 ${s.번호}]`, s.제목 ? clean(s.제목) : ''].filter(Boolean).join(' ');
    const body = [clean(s.내용), s.출처 ? (lang === 'en' ? `Source: ${clean(s.출처)}` : `출처: ${clean(s.출처)}`) : ''].filter(Boolean).join('\n\n');
    blocks.push({ kind: 'table', columns: cols([[title, 1, 'left']]), rows: [[body]] });
  }
  return blocks;
}

function itemPromptBlocks(q: ExamItem, lang: CriteriaLang): CriteriaBlock[] {
  const pts = itemPoints(q);
  const head = lang === 'en' ? `Question ${q.번호} (${pts} pt)` : `${q.번호}번 (${pts}점)`;
  const out: CriteriaBlock[] = [
    { kind: 'heading', text: head },
    { kind: 'note', text: clean(q.발문) },
  ];
  if (q.조건?.length) {
    out.push({ kind: 'list', items: q.조건.map(c => (lang === 'en' ? `Condition: ${clean(c)}` : `조건: ${clean(c)}`)) });
  }
  return out;
}

/** 출제 원안으로 인쇄·편집용 문서(CriteriaDoc)를 만든다. PDF와 HWPX가 같은 내용을 출력한다 */
export function buildExamDoc(doc: ExamDoc, o: Pick<ExamExportOptions, '종류' | '이름칸' | '변형'>, lang: CriteriaLang, now: Date): CriteriaDoc {
  const { items, suffix } = activeItems(doc, o.변형);
  const viewDoc: ExamDoc = { ...doc, 문항: items };
  const total = fullScore(examToKey(viewDoc));
  const en = lang === 'en';
  const 반 = [...doc.대상.반].sort((a, b) => a - b).join('·');
  const 머리: [string, string][] = [
    [en ? 'Term' : '학기', clean(doc.학기)],
    [en ? 'Target' : '대상', en ? `Grade ${doc.대상.학년}, class ${반}` : `${doc.대상.학년}학년 ${반}반`],
    ...(doc.교과단원 ? [[en ? 'Subject' : '교과·단원', clean(doc.교과단원)] as [string, string]] : []),
    [en ? 'Full score' : '만점', en ? `${total} pt` : `${total}점`],
  ];
  const blocks: CriteriaBlock[] = [];

  if (o.종류 === 'combined') {
    blocks.push(studentIdTable(o.이름칸, lang));
    blocks.push(...stimulusBlocks(doc, lang));
    for (const q of items) {
      blocks.push(...itemPromptBlocks(q, lang));
      blocks.push(answerBox(q, lang));
    }
  } else if (o.종류 === 'split') {
    blocks.push(...stimulusBlocks(doc, lang));
    for (const q of items) blocks.push(...itemPromptBlocks(q, lang));
    blocks.push({ kind: 'pageBreak' });
    blocks.push({ kind: 'heading', text: en ? `${clean(doc.제목)}${suffix} — Answer Sheet` : `${clean(doc.제목)}${suffix} — 학생 답안지` });
    blocks.push(studentIdTable(o.이름칸, lang));
    for (const q of items) blocks.push(answerBox(q, lang));
  } else {
    // 교사용 출제 원안·채점 기준표
    if (doc.성취기준.length) {
      blocks.push({ kind: 'heading', text: en ? 'Achievement standards' : '성취기준' });
      blocks.push({ kind: 'list', items: doc.성취기준.map(clean) });
    }
    if (doc.평가요소.length) {
      blocks.push({ kind: 'heading', text: en ? 'Assessment elements' : '평가요소' });
      blocks.push({ kind: 'list', items: doc.평가요소.map(clean) });
    }
    blocks.push({ kind: 'heading', text: en ? 'Item blueprint (K-DOT distribution)' : '문항 설계표 (K-DOT 분포)' });
    blocks.push({
      kind: 'table',
      columns: cols([
        [en ? 'Q' : '문항', 0.8, 'center'],
        [en ? 'Type' : '유형', 1.3, 'center'],
        ['K-DOT', 2.2, 'left'],
        [en ? 'Difficulty' : '난이도', 1, 'center'],
        [en ? 'Points' : '배점', 0.9, 'center'],
        [en ? 'Intent' : '출제 의도', 3.8, 'left'],
      ]),
      rows: items.map(q => [
        String(q.번호), q.유형, `K-DOT ${q.kdot} (${KDOT[q.kdot].사고기능})`,
        q.난이도, String(itemPoints(q)), clean(q.출제의도 ?? ''),
      ]),
    });
    if (doc.제시자료.length) {
      blocks.push({ kind: 'heading', text: en ? 'Passages' : '제시자료' });
      blocks.push(...stimulusBlocks(doc, lang));
    }
    for (const q of items) {
      blocks.push(...itemPromptBlocks(q, lang));
      const metaLine = [
        `K-DOT ${q.kdot} (${KDOT[q.kdot].사고기능})`,
        `${en ? 'Difficulty' : '난이도'}: ${q.난이도}`,
        q.성취기준 ? `${en ? 'Standard' : '성취기준'}: ${clean(q.성취기준)}` : '',
        q.출제의도 ? `${en ? 'Intent' : '출제 의도'}: ${clean(q.출제의도)}` : '',
      ].filter(Boolean).join(' · ');
      blocks.push({ kind: 'note', text: metaLine });
      if (q.정량단위.length) {
        blocks.push({
          kind: 'table',
          columns: cols([
            ['id', 0.9, 'center'],
            [en ? 'Element' : '채점 요소', 2.4, 'left'],
            [en ? 'Key' : '정답', 2.5, 'left'],
            [en ? 'Allowed / Keywords' : '허용 답 / 핵심어', 2.4, 'left'],
            [en ? 'Pts' : '배점', 0.8, 'center'],
          ]),
          rows: q.정량단위.map(u => [
            u.id,
            u.종류 ? `[${u.종류}] ${clean(u.설명)}` : clean(u.설명),
            clean(u.정답),
            [u.허용?.length ? `${en ? 'Allow' : '허용'}: ${u.허용.map(clean).join(', ')}` : '',
              u.핵심?.length ? `${en ? 'Keywords' : '핵심'}: ${u.핵심.map(clean).join(', ')}` : ''].filter(Boolean).join('\n'),
            String(unitPoints(u)),
          ]),
        });
      }
      if (q.정성단위.length) {
        blocks.push({
          kind: 'table',
          columns: cols([['id', 1.2, 'center'], [en ? 'Response element' : '응답형 요소', 7.8, 'left'], [en ? 'Pts' : '배점', 1, 'center']]),
          rows: q.정성단위.map(u => [u.id, clean(u.설명), String(unitPoints(u))]),
        });
      }
      if (q.예시답안?.length) {
        blocks.push({
          kind: 'table',
          columns: cols([
            [en ? 'Level' : '수준', 0.9, 'center'],
            [en ? 'Score' : '점수', 0.9, 'center'],
            [en ? 'Sample answer' : '점수별 예시답안', 4.6, 'left'],
            [en ? 'Rationale' : '채점 해설', 3.6, 'left'],
          ]),
          rows: q.예시답안.map(a => [a.수준, String(a.점수), clean(a.답안), clean(a.해설)]),
        });
      }
      if (q.예상오답?.length) {
        blocks.push({ kind: 'list', items: q.예상오답.map(m => `${en ? 'Expected mistake' : '예상 오답'}: ${clean(m)}`) });
      }
    }
  }

  const tagTitle = o.종류 === 'teacher' ? (en ? 'Teacher Blueprint' : '교사용 출제 원안')
    : o.종류 === 'split' ? (en ? 'Question & Answer Sheets' : '문항지·답안지')
      : (en ? 'Exam Sheet' : '문항지·답안지');
  return {
    lang,
    제목: `${clean(doc.제목)}${suffix} — ${tagTitle}`,
    머리,
    blocks,
    끝: en ? `Made on ${dateTag(now)} · Made with Geulnun` : `만든 날: ${dateTag(now)} · 글눈으로 만듦`,
  };
}

export function examExportFileName(doc: ExamDoc, o: Pick<ExamExportOptions, '형식' | '종류' | '변형'>): string {
  const kind = o.종류 === 'teacher' ? '교사용원안' : o.종류 === 'split' ? '문항지_답안지분리' : '문항지_답안지';
  const ver = o.변형 ? `_${o.변형}` : '';
  return safeName(`${doc.학기}_${doc.대상.학년}학년_${doc.제목}${ver}_${kind}.${o.형식}`);
}
