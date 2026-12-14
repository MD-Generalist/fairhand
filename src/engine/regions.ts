import type { AnswerKey, MaskRect, Transcript } from '../core/types.js';
import { EngineError, withRetry, type Effort, type StructuredProvider, type StructuredRequest } from './provider.js';
import { loadRules, type Rules } from './rules.js';
import { unitListSchema } from './schema.js';

/** 답 칸 찾기: 답안지 한 장(신원 영역은 칠해 보낸다)과 그 장의 전사, 찾을 단위 id */
export interface RegionFindInput { imageJpegBase64: string; key: AnswerKey; transcript: Transcript; 단위: string[]; effort: Effort }
/** 단위 id → 쪽 비율 답 칸. 찾지 못했거나 값이 틀리면 null */
export type FoundRegions = Record<string, MaskRect | null>;

const coord = { type: ['integer', 'null'] };

/** 단위 수와 상관없는 목록으로 받는다(단위마다 칸을 두면 API가 양식을 거절한 적이 있다, schema.ts) */
export function regionSchema(ids: string[]): Record<string, unknown> {
  return {
    type: 'object',
    properties: { boxes: unitListSchema(ids, { x0: coord, y0: coord, x1: coord, y1: coord }) },
    required: ['boxes'], additionalProperties: false,
  };
}

/** 단위마다 한 줄: id, 문항, 유형, 설명, 이 장에서 학생이 쓴 답. 쓴 글을 알면 모델이 그 글자를 찾아 자리를 잡는다 */
export function regionRequest(input: RegionFindInput, rules: Rules): StructuredRequest {
  const want = new Set(input.단위);
  const qty = input.key.정량.filter(u => want.has(u.id)).map(u => {
    const a = input.transcript.정량[u.id];
    const written = !a || a.판정 === '빈칸' || !a.답.trim() ? '(빈칸)' : JSON.stringify(a.답);
    return `- ${u.id} (문항 ${u.문항}, ${u.유형 ?? '빈칸형'}): ${u.설명 || '(설명 없음)'} | 이 장의 답: ${written}`;
  });
  const qual = input.key.정성.filter(u => want.has(u.id)).map(u => {
    const a = input.transcript.정성[u.id];
    const written = !a || !a.응답 || !a.답.trim() ? '(빈칸)' : JSON.stringify(a.답.length > 80 ? `${a.답.slice(0, 80)}…` : a.답);
    return `- ${u.id} (문항 ${u.문항}, 응답형): ${u.설명 || '(설명 없음)'} | 이 장의 답: ${written}`;
  });
  const user = ['# 찾을 단위', ...qty, ...qual, '', '첨부한 답안지 한 장에서 위 단위마다 답 칸을 찾아 boxes에 낸다.'].join('\n');
  return { system: rules.본문.trimEnd(), user, imageJpegBase64: input.imageJpegBase64, schema: regionSchema(input.단위), effort: input.effort };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const inRange = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1000;

/** 0~1000 정수 상자를 쪽 비율로. 범위 밖·뒤집힌 상자는 null */
export function toRect(b: Record<string, unknown>): MaskRect | null {
  const { x0, y0, x1, y1 } = b;
  if (!inRange(x0) || !inRange(y0) || !inRange(x1) || !inRange(y1) || x1 <= x0 || y1 <= y0) return null;
  return { x: x0 / 1000, y: y0 / 1000, w: (x1 - x0) / 1000, h: (y1 - y0) / 1000 };
}

/** 모양이 틀리면 invalid-output. 단위마다의 값이 틀리면 그 단위만 null(빠짐·두 번 나옴·목록 밖 id 포함) */
export function fromRegionOutput(raw: unknown, ids: string[]): FoundRegions {
  if (!isObj(raw) || !Array.isArray(raw.boxes)) throw new EngineError('invalid-output', '답 칸 출력 검증 실패: boxes 목록이 없음');
  const seen = new Map<string, number>(), first = new Map<string, Record<string, unknown>>();
  for (const b of raw.boxes) {
    if (!isObj(b) || typeof b.id !== 'string') continue;
    seen.set(b.id, (seen.get(b.id) ?? 0) + 1);
    if (!first.has(b.id)) first.set(b.id, b);
  }
  return Object.fromEntries(ids.map(id => {
    const b = first.get(id);
    return [id, b && seen.get(id) === 1 ? toRect(b) : null]; // 두 번 나온 단위는 어느 쪽이 맞는지 몰라 버린다
  }));
}

export async function findRegions(provider: StructuredProvider, input: RegionFindInput, signal: AbortSignal, rules?: Rules): Promise<FoundRegions> {
  const r = rules ?? await loadRules('regions-v1');
  const raw = await withRetry(() => provider.complete(regionRequest(input, r), signal), signal);
  return fromRegionOutput(raw.output, input.단위);
}

/** 여러 장 답 칸 종합: 처음 3장으로 시작해 흩어짐이 큰 단위가 있을 때만 최대 8장까지 늘린다 */
export const REGION_SAMPLE_MIN = 3;
export const REGION_SAMPLE_MAX = 8;
/** 변 좌표의 중앙절대편차(MAD)가 쪽 크기의 1.5%를 넘으면 스캔 밀림·흔들림이 크다고 보고 표본을 늘린다 */
export const REGION_SPREAD_THRESHOLD = 0.015;
/** 스캔 밀림을 감싸려고 넓히는 상한(변마다 쪽 크기의 3%). 흩어짐이 크다고 칸이 쪽 전체로 퍼지지 않게 한다 */
const REGION_EXPAND_MAX = 0.03;

const round4 = (v: number): number => Math.round(v * 10000) / 10000;
const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function mad(xs: number[], center: number): number {
  return xs.length <= 1 ? 0 : median(xs.map(v => Math.abs(v - center)));
}

/** 단위 하나의 여러 장 종합 결과. 일치: 상자를 찾은 장 수, 전체: 조사한 장 수, 흩어짐: 네 변의 최대 MAD */
export interface CombinedRegion { 영역: MaskRect | null; 일치: number; 전체: number; 흩어짐: number }

/**
 * 여러 장에서 찾은 답 칸을 단위마다 종합한다.
 * - 절반 미만에서 찾은 단위는 믿기 어려워 제안하지 않는다(null).
 * - 네 변(x0, y0, x1, y1)의 중앙값을 써 한두 장이 크게 틀려도 상자가 끌려가지 않는다.
 * - 장마다 스캔이 조금씩 밀리는 만큼(MAD, 변당 최대 3%) 바깥으로 넓혀 대부분의 장 답이 칸 안에 들게 한다
 */
export function combineRegions(results: FoundRegions[], ids: string[]): Record<string, CombinedRegion> {
  const 전체 = results.length;
  const out: Record<string, CombinedRegion> = {};
  for (const id of ids) {
    const rects = results.flatMap(r => (r[id] ? [r[id]!] : []));
    const 일치 = rects.length;
    if (!전체 || !일치 || 일치 * 2 < 전체) { out[id] = { 영역: null, 일치, 전체, 흩어짐: 0 }; continue; }
    const xs0 = rects.map(r => r.x), ys0 = rects.map(r => r.y);
    const xs1 = rects.map(r => r.x + r.w), ys1 = rects.map(r => r.y + r.h);
    const mx0 = median(xs0), my0 = median(ys0), mx1 = median(xs1), my1 = median(ys1);
    const dx0 = mad(xs0, mx0), dy0 = mad(ys0, my0), dx1 = mad(xs1, mx1), dy1 = mad(ys1, my1);
    const 흩어짐 = round4(Math.max(dx0, dy0, dx1, dy1));
    const x0 = clamp01(mx0 - Math.min(dx0, REGION_EXPAND_MAX));
    const y0 = clamp01(my0 - Math.min(dy0, REGION_EXPAND_MAX));
    const x1 = clamp01(mx1 + Math.min(dx1, REGION_EXPAND_MAX));
    const y1 = clamp01(my1 + Math.min(dy1, REGION_EXPAND_MAX));
    out[id] = { 영역: { x: round4(x0), y: round4(y0), w: round4(x1 - x0), h: round4(y1 - y0) }, 일치, 전체, 흩어짐 };
  }
  return out;
}

/** 한 단위라도 찾긴 했으나 절반 미만이었거나 흩어짐이 기준을 넘으면 표본을 더 뽑아 확인한다 */
export function needsMoreRegionSamples(combined: Record<string, CombinedRegion>, ids: string[]): boolean {
  return ids.some(id => {
    const c = combined[id];
    return !!c && c.일치 > 0 && (c.영역 === null || c.흩어짐 > REGION_SPREAD_THRESHOLD);
  });
}

/**
 * 답 칸을 찾을 표본 장 고르기: 빈칸이 적은(답이 많이 쓰인) 장을 우선하되 장 번호 앞·뒤에 고르게 퍼지게 뽑는다.
 * exclude: 이미 조사한 장(추가 표본을 뽑을 때 뺀다)
 */
export function pickRegionSamplePages(key: Pick<AnswerKey, '정량' | '정성'>, transcripts: Transcript[], ids: string[], count: number, exclude: ReadonlySet<number> = new Set()): number[] {
  if (count <= 0) return [];
  const qtyIds = new Set(key.정량.map(u => u.id));
  const qualIds = new Set(key.정성.map(u => u.id));
  const eligible = transcripts.filter(t => !exclude.has(t.page)).sort((a, b) => a.page - b.page);
  if (eligible.length <= count) return eligible.map(t => t.page);
  const scored = eligible.map(t => {
    let fill = 0;
    for (const id of ids) {
      if (qtyIds.has(id)) { const a = t.정량[id]; if (a && a.판정 !== '빈칸' && a.답.trim()) fill++; }
      else if (qualIds.has(id)) { const a = t.정성[id]; if (a && a.응답 && a.답.trim()) fill++; }
    }
    return { page: t.page, fill };
  });
  const maxFill = Math.max(...scored.map(s => s.fill));
  const rich = scored.filter(s => s.fill >= Math.floor(maxFill * 0.75));
  const pool = rich.length >= count
    ? rich
    : [...scored].sort((a, b) => b.fill - a.fill || a.page - b.page).slice(0, count).sort((a, b) => a.page - b.page);
  if (count === 1) return [pool[0]!.page];
  return Array.from({ length: count }, (_, i) => pool[Math.round(i * (pool.length - 1) / (count - 1))]!.page);
}
