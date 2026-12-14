import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { examSourceText, examToKey, parseExamDoc, type ExamDoc } from '../core/exam.js';
import { setFolderName } from '../core/names.js';
import { SOURCE_TEXT_FILE } from '../core/setio.js';
import { DataError } from '../core/types.js';
import type { SetInfo } from '../shared/ipc.js';
import { uniqueFolderName } from './paths.js';

export const EXAM_DOC_FILE = path.join('원본', '출제.json');

/** 세트 폴더에 출제 원안(원본/출제.json)이 있으면 읽는다. 없거나 손상되면 null(채점·피드백을 막지 않는다) */
export async function readExamDoc(setDir: string): Promise<ExamDoc | null> {
  try { return parseExamDoc(await readFile(path.join(setDir, EXAM_DOC_FILE), 'utf-8'), EXAM_DOC_FILE); }
  catch { return null; }
}

/** 출제 마법사의 원안으로 새 글눈 세트를 만든다(정답표.json + 원본/출제.json + 원본/지문.txt) */
export async function createSetFromExam(semesterDir: string, raw: unknown): Promise<SetInfo> {
  const doc = parseExamDoc(raw, '새 시험 출제');
  const key = examToKey(doc);
  if (!key.정량.length && !key.정성.length) throw new DataError('채점 단위가 하나 이상 있어야 세트를 만들 수 있습니다');
  const 폴더 = uniqueFolderName(semesterDir, setFolderName(key), existsSync);
  const dir = path.join(semesterDir, 폴더);
  await mkdir(path.join(dir, 'pages'), { recursive: true });
  await mkdir(path.join(dir, 'transcripts'), { recursive: true });
  await mkdir(path.join(dir, '원본'), { recursive: true });
  await writeFile(path.join(dir, '정답표.json'), JSON.stringify(key, null, 1), 'utf-8');
  await writeFile(path.join(dir, EXAM_DOC_FILE), JSON.stringify(doc, null, 1), 'utf-8');
  const source = examSourceText(doc).trim();
  if (source) await writeFile(path.join(dir, SOURCE_TEXT_FILE), source, 'utf-8');
  return { 폴더, key, 쪽수: 0, 전사수: 0, 확인수: 0, 미전사수: 0, 미채점수: 0 };
}
