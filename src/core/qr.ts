/**
 * 순수 TypeScript ISO/IEC 18004 QR 코드 생성기 (Byte 모드, 오류복원 L, 버전 1~10).
 * 외부 의존성 없이 로컬 시험실 접속 주소(최대 ~270바이트)를 선명한 SVG/data URL로 만든다.
 */

interface VersionSpec {
  v: number;
  data: number;     // 총 데이터 코드워드 수
  ec: number;       // 블록당 오류정정 코드워드 수
  g1: number;       // 그룹 1 블록 수
  d1: number;       // 그룹 1 블록당 데이터 수
  g2: number;       // 그룹 2 블록 수
  d2: number;       // 그룹 2 블록당 데이터 수
  align: number[];  // 정렬 패턴 중심 좌표
}

const VERSIONS: VersionSpec[] = [
  { v: 1, data: 19, ec: 7, g1: 1, d1: 19, g2: 0, d2: 0, align: [] },
  { v: 2, data: 34, ec: 10, g1: 1, d1: 34, g2: 0, d2: 0, align: [6, 18] },
  { v: 3, data: 55, ec: 15, g1: 1, d1: 55, g2: 0, d2: 0, align: [6, 22] },
  { v: 4, data: 80, ec: 20, g1: 1, d1: 80, g2: 0, d2: 0, align: [6, 26] },
  { v: 5, data: 108, ec: 26, g1: 1, d1: 108, g2: 0, d2: 0, align: [6, 30] },
  { v: 6, data: 136, ec: 18, g1: 2, d1: 68, g2: 0, d2: 0, align: [6, 34] },
  { v: 7, data: 156, ec: 20, g1: 2, d1: 78, g2: 0, d2: 0, align: [6, 22, 38] },
  { v: 8, data: 194, ec: 24, g1: 2, d1: 97, g2: 0, d2: 0, align: [6, 24, 42] },
  { v: 9, data: 232, ec: 30, g1: 2, d1: 116, g2: 0, d2: 0, align: [6, 26, 46] },
  { v: 10, data: 274, ec: 18, g1: 2, d1: 68, g2: 2, d2: 69, align: [6, 28, 50] },
];

// GF(256) with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
})();

const gfMul = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!);

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j]! ^= poly[j]!;
      next[j + 1]! ^= gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGenerator(ecLen);
  const rem = new Uint8Array(ecLen);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    for (let j = 0; j < ecLen; j++) rem[j]! ^= gfMul(gen[j + 1]!, factor);
  }
  return rem;
}

function formatBitsL(mask: number): number {
  const data = (0b01 << 3) | mask; // ECC L = 01
  let r = data << 10;
  for (let i = 14; i >= 10; i--) if (r & (1 << i)) r ^= 0x537 << (i - 10);
  return ((data << 10) | r) ^ 0x5412;
}

function versionBits(v: number): number {
  let r = v << 12;
  for (let i = 17; i >= 12; i--) if (r & (1 << i)) r ^= 0x1f25 << (i - 12);
  return (v << 12) | r;
}

function maskCond(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function penaltyScore(m: boolean[][]): number {
  const n = m.length;
  let score = 0;
  // Rule 1: 5+ consecutive same-color modules in row or col
  for (let i = 0; i < n; i++) {
    let runR = 1, runC = 1;
    for (let j = 1; j < n; j++) {
      if (m[i]![j] === m[i]![j - 1]) { runR++; if (runR === 5) score += 3; else if (runR > 5) score += 1; } else runR = 1;
      if (m[j]![i] === m[j - 1]![i]) { runC++; if (runC === 5) score += 3; else if (runC > 5) score += 1; } else runC = 1;
    }
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = m[r]![c];
      if (v === m[r]![c + 1] && v === m[r + 1]![c] && v === m[r + 1]![c + 1]) score += 3;
    }
  }
  // Rule 4: dark ratio balance
  let dark = 0;
  for (const row of m) for (const v of row) if (v) dark++;
  const pct = (dark * 100) / (n * n);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

/** UTF-8 문자열을 QR 코드 흑백 행렬(true = 검정)로 인코딩한다 */
export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSIONS.find(s => {
    const countBits = s.v < 10 ? 8 : 16;
    return 4 + countBits + bytes.length * 8 <= s.data * 8;
  });
  if (!spec) throw new Error('QR 코드로 담기에는 주소가 너무 깁니다');

  // 1) 비트 스트림 생성 (Byte 모드 0100 + 길이 + 바이트 + 종결자 + 패딩)
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.v < 10 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = spec.data * 8;
  pushBits(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const dataCodewords = new Uint8Array(spec.data);
  let di = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k]!;
    dataCodewords[di++] = b;
  }
  for (let p = 0; di < spec.data; p++) dataCodewords[di++] = p % 2 === 0 ? 0xec : 0x11;

  // 2) 블록 분할 및 Reed-Solomon ECC 계산 후 인터리빙
  const blocks: Uint8Array[] = [];
  const ecs: Uint8Array[] = [];
  let offset = 0;
  const addGroup = (count: number, len: number) => {
    for (let i = 0; i < count; i++) {
      const blk = dataCodewords.slice(offset, offset + len);
      offset += len;
      blocks.push(blk);
      ecs.push(rsRemainder(blk, spec.ec));
    }
  };
  addGroup(spec.g1, spec.d1);
  addGroup(spec.g2, spec.d2);

  const interleaved: number[] = [];
  const maxBlockLen = Math.max(spec.d1, spec.d2);
  for (let i = 0; i < maxBlockLen; i++) for (const b of blocks) if (i < b.length) interleaved.push(b[i]!);
  for (let i = 0; i < spec.ec; i++) for (const e of ecs) interleaved.push(e[i]!);

  // 3) 기본 기능 패턴 배치
  const n = 17 + 4 * spec.v;
  const base: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
  const func: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= n || c < 0 || c >= n) return;
    base[r]![c] = dark;
    func[r]![c] = true;
  };
  const placeFinder = (tr: number, tc: number) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const inside = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const border = r === 0 || r === 6 || c === 0 || c === 6;
        const core = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        setFunc(tr + r, tc + c, inside && (border || core));
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, n - 7);
  placeFinder(n - 7, 0);

  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }
  for (const ar of spec.align) {
    for (const ac of spec.align) {
      if (func[ar]![ac]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFunc(ar + dr, ac + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }
  // 형식 정보 자리 예약 + 고정 어두운 모듈
  for (let i = 0; i <= 8; i++) {
    if (!func[8]![i]) setFunc(8, i, false);
    if (!func[i]![8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    if (!func[8]![n - 1 - i]) setFunc(8, n - 1 - i, false);
    if (!func[n - 1 - i]![8]) setFunc(n - 1 - i, 8, false);
  }
  setFunc(n - 8, 8, true);

  // 버전 7+ 버전 정보(18비트)
  if (spec.v >= 7) {
    const vb = versionBits(spec.v);
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((vb >>> i) & 1);
      const r = Math.floor(i / 3), c = n - 11 + (i % 3);
      setFunc(r, c, bit);
      setFunc(c, r, bit);
    }
  }

  // 4) 데이터 비트 지그재그 배치
  const raw: boolean[][] = base.map(row => [...row]);
  let bitIdx = 0;
  const totalBits = interleaved.length * 8;
  for (let col = n - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    const upward = (((n - 1 - col) / 2) | 0) % 2 === 0;
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (func[r]![c]) continue;
        const bit = bitIdx < totalBits ? Boolean((interleaved[bitIdx >> 3]! >>> (7 - (bitIdx & 7))) & 1) : false;
        raw[r]![c] = bit;
        bitIdx++;
      }
    }
  }

  // 5) 8개 마스크 중 패널티가 가장 낮은 마스크 선택
  let best: boolean[][] | null = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const m = raw.map((row, r) => row.map((v, c) => (func[r]![c] ? v : maskCond(mask, r, c) ? !v : v)));
    const fb = formatBitsL(mask);
    const setF = (r: number, c: number, bitIdxF: number) => { m[r]![c] = Boolean((fb >>> bitIdxF) & 1); };
    // Top-left format bits (MSB 14 -> LSB 0)
    const coords1: [number, number][] = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i++) setF(coords1[i]![0], coords1[i]![1], 14 - i);
    // Split format bits (bottom-left vertical + top-right horizontal)
    for (let i = 0; i < 7; i++) setF(n - 1 - i, 8, 14 - i);
    for (let i = 0; i < 8; i++) setF(8, n - 8 + i, 7 - i);

    const sc = penaltyScore(m);
    if (sc < bestScore) { bestScore = sc; best = m; }
  }
  return best!;
}

/** QR 코드를 SVG 문자열로 렌더링한다(여백 4모듈 포함) */
export function qrSvg(text: string, size = 220): string {
  const m = encodeQrMatrix(text);
  const n = m.length;
  const quiet = 4;
  const dim = n + quiet * 2;
  const parts: string[] = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (m[r]![c]) parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${size}" height="${size}" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="#fff"/><path d="${parts.join('')}" fill="#000"/></svg>`;
}

/** Strict CSP의 <img src="data:...">에 바로 넣을 수 있는 data URL */
export function qrDataUrl(text: string, size = 220): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(qrSvg(text, size))}`;
}
