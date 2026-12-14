import { caseCandidates, needsCaseConfirm, previewCases, revertTranscript, type CaseRevertRequest } from '../../core/cases.js';
import { essayQuestions, roundScore, unitPoints } from '../../core/key.js';
import { essayTextMarks } from '../../core/rejudge.js';
import type { Hwaksin, Panjeong, QtyUnit, Transcript } from '../../core/types.js';
import { unjudgedUnits } from '../../core/transcript.js';
import { setSheetDone } from '../../core/unit-results.js';
import type { SetData } from '../../shared/ipc.js';
import type { Ctx } from '../app.js';
import { answerSpot, spotScrollLeft, spotScrollTop } from '../lib/answer-spot.js';
import { api, imageUrl } from '../lib/api.js';
import { collapseToggle } from '../lib/collapse.js';
import { clearCrops } from '../lib/crop-cache.js';
import { clear, el, put } from '../lib/el.js';
import { t } from '../lib/i18n.js';
import { essayNodes, essaySpanViews } from '../lib/essay-view.js';
import { essayStatus, keyLine, orderFreeLine } from '../lib/item-review.js';
import { applyFilter, missingStudents, toItems, type Filter } from '../lib/review-filter.js';
import { makeGuard, makeLeaveGuard, tag } from '../lib/screen-utils.js';
import { openAnswerPdfDialog } from './answer-pdf.js';
import { openLocalExamDialog } from './local-exam.js';
import { askCaseRecord } from './case-confirm.js';
import { createItemPane } from './item-review.js';

const sid = (t: { 학년: number | null; 반: number | null; 번호: number | null }) => `${t.학년 ?? '?'}-${t.반 ?? '?'}-${t.번호 ?? '?'}`;
const numOrNull = (v: string) => (v.trim() === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const MAC = /Mac/.test(navigator.platform);
/** 맥에서 Option+←/→는 입력란에서 낱말 단위로 커서를 옮기는 기본 동작이라, 글을 고치는 중에는 쪽 넘기기로 가로채지 않는다 */
const editingText = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && !['checkbox', 'radio', 'button'].includes(t.type)));
/** 비고 문장에 단위 id가 들어 있는지('1-1'이 '1-10'에 걸리지 않게) */
const mentions = (notes: string[], id: string) => notes.some(n => new RegExp(`(^|[^\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(n));

// 접힌 칸의 너비가 바뀌면(창·나눔선) 넘침 표시를 다시 잰다. 편집 칸을 새로 그릴 때 disconnect
const clipFits = new WeakMap<Element, () => void>();
const clipWatch = new ResizeObserver(es => { for (const e of es) if (document.activeElement !== e.target) clipFits.get(e.target)?.(); });

/**
 * 평소에는 rows줄로 접혀 있다가, 누르면(포커스) 쓴 답이 다 보이게 넓고 길게 펼쳐지는 입력란.
 * 한 줄 칸에서는 긴 답(논술형 등)이 잘려 보이지 않았다. 접힌 채 넘치면 끝에 '…'를 보인다.
 */
function growArea(value: string, onInput: (v: string) => void, opts: { rows: number; singleLine?: boolean; label?: string }): HTMLElement {
  const area = el('textarea', { rows: opts.rows, 'aria-label': opts.label, oninput: () => { onInput(area.value); fit(); } });
  area.value = value;
  const wrap = el('div', { class: 'grow' }, area);
  function fit(): void {
    const on = document.activeElement === area, scroll = area.scrollTop;
    wrap.classList.remove('open');
    for (const p of ['height', 'width']) area.style.removeProperty(p);
    wrap.style.removeProperty('height');
    if (on) {
      // 답 칸은 좁아서(표의 자동 너비) 높이만 늘리면 두세 글자씩 끊긴다. 왼쪽 설명 칸 위로 넓히고, 판정 칸은 그대로 보이게 둔다.
      // 펼친 입력란은 띄워서(absolute) 표가 칸 너비를 다시 재지 않게 하고, 감싼 칸이 높이를 차지해 아래 줄을 밀어낸다
      const box = wrap.getBoundingClientRect(); // 접힌 모양: 표가 정한 칸 너비와 접힌 높이
      const cells = wrap.closest('tr')?.children;
      const extra = cells && cells.length > 2 ? Math.max(0, Math.round(box.left - (cells[1] as HTMLElement).getBoundingClientRect().left - 6)) : 0;
      wrap.classList.add('open');
      wrap.style.height = `${box.height}px`;
      area.style.width = `${Math.round(box.width) + extra}px`;
      // 화면 배율 150%에서는 1px 테두리가 0.67px로 그려진다. offsetHeight - clientHeight(정수)로 재면 1px 남짓 모자라 다 보이는데도 스크롤 막대가 생겼다
      const cs = getComputedStyle(area), border = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
      const h = Math.max(box.height, Math.min(Math.ceil(area.scrollHeight + border), Math.round(window.innerHeight * 0.45))); // 접힌 높이보다 줄이지는 않는다
      area.style.height = wrap.style.height = `${h}px`;
      area.scrollTop = scroll; // 잠깐 접었다 펼치는 사이 글 위치가 맨 위로 튀지 않게
    }
    wrap.classList.toggle('clipped', !on && area.scrollHeight > area.clientHeight + 1);
  }
  area.addEventListener('focus', fit);
  area.addEventListener('blur', () => { fit(); area.scrollTop = 0; });
  // 예전 한 줄 칸처럼 Enter로는 줄을 바꾸지 않는다(Shift+Enter는 줄바꿈). 한글 조합 중 Enter는 글자 확정이라 막지 않는다
  if (opts.singleLine) area.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) e.preventDefault(); });
  clipFits.set(area, fit); clipWatch.observe(area);
  return wrap;
}

export function mount(root: HTMLElement, ctx: Ctx): void {
  const { store, showError, showInfo } = ctx;
  root.classList.add('review-screen');
  let data: SetData | null = null;
  let shownFor: string | null | undefined;
  let T: Transcript | null = null;  // 편집 중인 전사(사본)
  let dirty = false;
  let zoom = 1;
  let essayOpen = true; // 논술형 글 전체 칸을 접었는지(장을 넘겨도 같은 상태로)
  let feedbackBusy = false; // AI 피드백을 만드는 동안 장 이동·저장·다른 실행을 잠근다
  let feedbackReview = false; // 켜면 Generator 뒤 Reviewer 단계로 과도한 칭찬·환각·근거 없는 제안을 한 번 더 검토한다
  let feedbackQ: number | null = null;
  let feedbackStarted = 0;
  let feedbackCancelled = false;
  let feedbackTimer: ReturnType<typeof setInterval> | undefined;
  let feedbackRenders: (() => void)[] = [];
  let feedbackTick: (() => void) | null = null;
  const CASE_PREF = 'geulnun.review.recordCases';
  let recordCases = (() => { try { return localStorage.getItem(CASE_PREF) !== '0'; } catch { return true; } })();
  const remember = (on: boolean) => { try { localStorage.setItem(CASE_PREF, on ? '1' : '0'); } catch { /* 저장 못 해도 기본값(켬)으로 */ } };
  const filter: Filter = { 비고만: false, 문제먼저: true, 반: null, 검색: '', 미확인만: false };

  const guard = makeGuard(showError);

  const top = el('div', { class: 'row review-head' });
  const notice = el('div');
  const listItems = el('div');
  const filters = el('div', { class: 'filters' });
  const list = el('div', { class: 'list' }, filters, listItems);
  const img = el('img', { alt: t('review.imageAlt') });
  const zoomText = el('span');
  const viewer = el('div', { class: 'viewer' });
  const editor = el('div', { class: 'editor' });
  const splitter = el('div', { class: 'splitter', role: 'separator', tabindex: '0', 'aria-orientation': 'vertical', 'aria-label': t('review.splitter'), title: t('review.splitterHelp') });
  const grid = el('div', { class: 'review' }, list, viewer, splitter, editor);
  // 좁은 창(1024 등)에서 그림 칸이 240px 남짓이라 장 목록을 접을 수 있게 한다. 접으면 좁은 띠만 남는다
  list.prepend(collapseToggle({ target: grid, cls: 'list-collapsed', pref: 'geulnun.review.listCollapsed', label: t('review.list.title'), collapse: t('review.list.collapse'), expand: t('review.list.expand') }));
  const item = createItemPane(ctx, { notice, refresh: () => reload(), recordCases: () => recordCases, setRecordCases: on => { recordCases = on; remember(on); } });
  root.append(top, notice, grid, item.root);

  // ── 검토 방식: 문항별(기본, 신원 숨김)·답안지별. 같은 실행 안에서는 마지막에 고른 쪽을 유지한다(언어를 바꿔 다시 불러와도) ──
  type Mode = 'item' | 'sheet';
  const MODE_PREF = 'geulnun.review.mode';
  let mode: Mode = (() => { try { return sessionStorage.getItem(MODE_PREF) === 'sheet' ? 'sheet' : 'item'; } catch { return 'item'; } })();
  const modeButtons = new Map<Mode, HTMLButtonElement>();
  const seg = el('div', { class: 'seg', role: 'tablist', 'aria-label': t('review.mode') }, ...(['item', 'sheet'] as Mode[]).map(m => {
    const b = el('button', { role: 'tab', onclick: () => void setMode(m) }, t(`review.mode.${m}`));
    modeButtons.set(m, b);
    return b;
  }));
  function showPanes(has: boolean): void {
    for (const [m, b] of modeButtons) { b.classList.toggle('active', m === mode); b.setAttribute('aria-selected', String(m === mode)); }
    grid.classList.toggle('hidden', !has || mode !== 'sheet');
    item.root.classList.toggle('hidden', !has || mode !== 'item');
  }
  async function setMode(m: Mode): Promise<void> {
    if (m === mode || redoing || feedbackBusy) return; // 다시 전사·AI 피드백 생성 중에는 답안지별에 머문다
    if (mode === 'sheet' && !(await leaveOk())) return; // 답안지별에서 고치던 것은 저장하거나 버린 뒤에 바꾼다
    mode = m;
    try { sessionStorage.setItem(MODE_PREF, m); } catch { /* 이번 화면에서만 유지 */ }
    showPanes(true);
    await reload(); // 다른 쪽에서 바뀐 전사를 읽고, 버리기로 한 고침도 지운다
  }
  const title = el('h2');
  const rebuildBtn = el('button', { onclick: () => guard(async () => { if (!data) return; const r = await api.buildResult(data.폴더); showInfo(t('review.excelRebuilt', { path: r.엑셀 })); }) }, t('review.rebuildExcel'));
  // 학생에게 돌려줄 답안지. 고친 판정이 반영되게 저장하지 않은 고침이 있으면 먼저 저장하거나 버린 뒤, 새로 읽은 세트로 연다
  const pdfBtn = el('button', { onclick: () => guard(async () => {
    if (!data || !(await leaveOk())) return;
    const d = await api.readSet(data.폴더);
    // PDF 창에서 답 칸을 한꺼번에 잡아 저장하면 검토 화면(문항별 잘라 보기, 답 자리 띠)도 새 답 칸으로 다시 그린다
    openAnswerPdfDialog(d, { onRegionsSaved: key => { if (data?.폴더 !== d.폴더) return; data.key = key; clearCrops(); item.render(data); } });
  }) }, t('review.answerPdf'));
  const shareResultBtn = el('button', { onclick: () => guard(async () => {
    if (!data || !(await leaveOk())) return;
    const d = await api.readSet(data.폴더);
    openLocalExamDialog(ctx, d, { defaultMode: 'feedback' });
  }) }, t('local.shareFeedbackBtn'));

  // ── 그림 칸과 전사 칸 사이를 끌어 너비 바꾸기. 두 칸의 최소 너비는 CSS(minmax)가 지킨다 ──
  const EDITOR_PREF = 'geulnun.review.editorWidth';
  const editorWidth = () => editor.getBoundingClientRect().width;
  const setEditorWidth = (px: number | null) => { if (px === null) grid.style.removeProperty('--editor-w'); else grid.style.setProperty('--editor-w', `${Math.round(px)}px`); };
  const keepEditorWidth = () => {
    if (grid.style.getPropertyValue('--editor-w')) setEditorWidth(editorWidth()); // 최소·최대에 걸린 값이면 실제 너비로 맞춰 둔다
    try { const v = grid.style.getPropertyValue('--editor-w'); if (v) localStorage.setItem(EDITOR_PREF, v); else localStorage.removeItem(EDITOR_PREF); } catch { /* 못 저장하면 다음에 기본 너비 */ }
  };
  try { const v = localStorage.getItem(EDITOR_PREF); if (v && /^\d+px$/.test(v)) grid.style.setProperty('--editor-w', v); } catch { /* 기본 너비 */ }
  let split: { x: number; w: number } | null = null;
  splitter.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault(); // 끄는 동안 글자가 선택되지 않게
    splitter.setPointerCapture(e.pointerId);
    split = { x: e.clientX, w: editorWidth() }; splitter.classList.add('dragging');
  });
  splitter.addEventListener('pointermove', e => { if (split) setEditorWidth(split.w - (e.clientX - split.x)); });
  const endSplit = () => { if (!split) return; split = null; splitter.classList.remove('dragging'); keepEditorWidth(); };
  splitter.addEventListener('pointerup', endSplit);
  splitter.addEventListener('pointercancel', endSplit);
  splitter.addEventListener('dblclick', () => { setEditorWidth(null); keepEditorWidth(); });
  splitter.addEventListener('keydown', e => {
    if ((e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    setEditorWidth(editorWidth() + (e.key === 'ArrowLeft' ? 24 : -24)); keepEditorWidth();
  });

  // ── 그림: 확대·축소, Ctrl+휠, 끌어서 옮기기 ──
  const setZoom = (z: number) => { zoom = Math.min(3, Math.max(0.5, Math.round(z * 10) / 10)); img.style.width = `${zoom * 100}%`; zoomText.textContent = `${Math.round(zoom * 100)}%`; hideSpot(); };
  const viewerBar = el('div', { class: 'viewer-bar' },
    el('button', { onclick: () => setZoom(zoom - 0.25) }, '−'), zoomText, el('button', { onclick: () => setZoom(zoom + 0.25) }, '+'),
    el('button', { onclick: () => setZoom(1) }, t('review.fit')), el('span', { class: 'muted' }, t('review.zoomHelp')));
  // 답 자리 띠: 단위를 누르면 그림을 그 높이로 옮기고 그 자리를 잠깐 보인다(그림 위 끌기는 막지 않는다)
  const spotBox = el('div', { class: 'answer-spot', 'aria-hidden': 'true' });
  const noImageBox = el('div', { class: 'no-image hidden' }, t('review.onlineNoImage'));
  viewer.append(viewerBar, img, noImageBox, spotBox);
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  function hideSpot(): void { spotBox.classList.remove('flash'); }
  /** 교사가 잡은 답 칸(답영역)이 먼저, 없으면 AI가 전사 때 돌려준 위치. 둘 다 없거나 그림을 아직 받지 못했으면 움직이지 않는다 */
  function showSpot(단위: string): void {
    if (!T || !data || !data.pages.includes(T.page) || !img.complete || !img.naturalHeight) return;
    const s = answerSpot(data.key, T, 단위);
    if (!s) return;
    const W = img.offsetWidth, H = img.offsetHeight, top = img.offsetTop + s.y * H, left = img.offsetLeft + s.x * W;
    const toLeft = s.출처 === '답칸' ? spotScrollLeft({ left, scroll: viewer.scrollLeft, view: viewer.clientWidth }) : null;
    viewer.scrollTo({ top: spotScrollTop({ top, bar: viewerBar.offsetHeight, view: viewer.clientHeight, max: viewer.scrollHeight - viewer.clientHeight }),
      ...(toLeft === null ? {} : { left: toLeft }), behavior: reduceMotion.matches ? 'auto' : 'smooth' });
    Object.assign(spotBox.style, { top: `${top}px`, left: `${left}px`, width: `${s.w * W}px`, height: `${s.h * H}px` });
    hideSpot(); void spotBox.offsetWidth; spotBox.classList.add('flash'); // 같은 단위를 다시 눌러도 처음부터 보인다
  }
  viewer.addEventListener('wheel', e => { if (!e.ctrlKey) return; e.preventDefault(); setZoom(zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1)); }, { passive: false });
  let drag: { x: number; y: number; l: number; t: number } | null = null;
  viewer.addEventListener('mousedown', e => { if (e.target !== img) return; e.preventDefault(); drag = { x: e.clientX, y: e.clientY, l: viewer.scrollLeft, t: viewer.scrollTop }; });
  window.addEventListener('mousemove', e => { if (drag) { viewer.scrollLeft = drag.l - (e.clientX - drag.x); viewer.scrollTop = drag.t - (e.clientY - drag.y); } });
  window.addEventListener('mouseup', () => { drag = null; });
  setZoom(1);

  const visibleItems = () => (data ? applyFilter(toItems(data.transcripts), filter) : []);
  const untranscribed = () => (data ? data.pages.filter(p => !data!.transcripts.some(t => t.page === p)) : []);
  const order = () => [...visibleItems().map(i => i.page), ...untranscribed()];

  async function reload(keepPage?: number): Promise<void> {
    const 폴더 = store.state.current;
    shownFor = 폴더;
    clear(notice); dropUndo();
    if (!폴더) { data = null; T = null; clear(top); notice.append(el('div', { class: 'muted' }, t('common.chooseSet'))); showPanes(false); item.render(null); return; }
    showPanes(true);
    let d: SetData;
    try { d = await api.readSet(폴더); } catch (e) { clear(top); showError((e as Error).message); return; }
    if (shownFor !== 폴더) return; // 기다리는 사이 다른 세트로 바뀌었으면 늦게 온 응답은 버린다
    data = d;
    // 머리 줄은 비우지 않고 제목만 바꾼다. 문항별 검토는 판정마다 다시 읽어서, 비웠다 채우면 화면이 위아래로 튄다
    title.textContent = t('review.title', { name: 폴더 });
    if (!top.firstChild) put(top, seg, title, rebuildBtn, pdfBtn, shareResultBtn); // 누가기록은 세트 하나가 아닌 학기 전체의 일이라 시작 화면의 세트 현황에서 만든다
    renderFilters();
    const pages = order();
    const target = keepPage !== undefined && pages.includes(keepPage) ? keepPage : T && pages.includes(T.page) ? T.page : pages[0];
    if (target !== undefined) openPage(target); else { T = null; renderEditor(); renderList(); }
    item.render(d);
  }

  function renderFilters(): void {
    clear(filters);
    if (!data) return;
    const chk = (label: string, k: '비고만' | '문제먼저' | '미확인만') => el('label', {}, el('input', { type: 'checkbox', checked: filter[k], onchange: (e: Event) => { filter[k] = (e.target as HTMLInputElement).checked; renderList(); } }), label);
    const cls = el('select', { onchange: () => { filter.반 = cls.value ? Number(cls.value) : null; renderList(); } },
      el('option', { value: '' }, t('review.allClasses')), ...data.key.대상.반.map(b => el('option', { value: String(b), selected: filter.반 === b }, t('review.classN', { n: b }))));
    const search = el('input', { type: 'search', placeholder: t('review.searchPlaceholder'), value: filter.검색, oninput: () => { filter.검색 = search.value; renderList(); } });
    filters.append(chk(t('review.onlyNotes'), '비고만'), chk(t('review.problemsFirst'), '문제먼저'), chk(t('review.onlyUnchecked'), '미확인만'), cls, search);
  }

  function renderList(): void {
    clear(listItems);
    if (!data) return;
    const items = visibleItems();
    const done = data.transcripts.filter(t => t.확인완료).length;
    listItems.append(el('div', { class: 'item muted' }, t('review.checked', { done, total: data.transcripts.length })));
    for (const i of items) {
      const 학생 = i.학년 === null && i.반 === null && i.번호 === null ? t('review.unidentified') : sid(i);
      listItems.append(el('button', { class: `item${T?.page === i.page ? ' active' : ''}${i.중복 || i.식별확신 === '불명' ? ' bad' : ''}`, onclick: () => go(i.page) },
        [tag(i.page), 학생, i.이름, i.식별확신 !== '확실' ? t(`hwaksin.${i.식별확신}`) : null, i.중복 ? t('review.duplicate') : null, i.비고수 ? t('review.notesCount', { n: i.비고수 }) : null,
          unjudgedTag(i.page), i.확인완료 ? '✓' : null].filter(Boolean).join(' · ')));
    }
    for (const p of untranscribed()) listItems.append(el('div', { class: `item bad${T?.page === p ? ' active' : ''}`, onclick: () => go(p) }, t('review.noTranscript', { page: tag(p) })));
    // 반을 고르면 이 줄도 그 반만. 검색·비고·미확인 거르기는 답안지에 대한 것이라 미제출 학생에게는 쓰지 않는다
    const missing = missingStudents(data.key, data.transcripts, data.명단, filter.반);
    if (missing.length) listItems.append(el('div', { class: 'item muted' }, t('review.missing', { list: missing.map(s => `${sid(s)}${s.이름 ? ` ${s.이름}` : ''}`).join(', ') })));
  }

  /** 목록 줄의 '미채점 n'(없으면 null) */
  function unjudgedTag(page: number): string | null {
    const tr = data?.transcripts.find(x => x.page === page), n = tr ? unjudgedUnits(data!.key, tr).length : 0;
    return n ? t('review.unjudgedTag', { n }) : null;
  }
  /** 미채점이 남은 장은 확인 완료로 두지 않는다(0점이 확정된 것처럼 보인다). 남았으면 알리고 false */
  function canMarkDone(tr: Transcript): boolean {
    const left = data ? unjudgedUnits(data.key, tr) : [];
    if (left.length) showError(t('review.unjudgedDone', { list: left.join(', ') }));
    return !left.length;
  }

  function blankTranscript(page: number): Transcript {
    const k = data!.key;
    return { page, 학년: null, 반: null, 번호: null, 이름: null, 식별확신: '불명',
      정량: Object.fromEntries(k.정량.map(u => [u.id, { 답: '', 판정: '빈칸' as Panjeong }])),
      정성: Object.fromEntries(k.정성.map(u => [u.id, { 응답: false, 답: '' }])), 비고: [], 확인완료: false };
  }

  const leaveOk = makeLeaveGuard(api, { isDirty: () => dirty, save: async () => { await save(); }, discard: () => { dirty = false; } });
  ctx.setLeaveGuard(leaveOk);

  function go(page: number): void {
    if (T?.page === page || redoing || feedbackBusy) return;
    void leaveOk().then(ok => { if (ok) openPage(page); });
  }

  /** keepUndo: '저장하고 다음'이 저장에 이어 넘기는 것이면 방금 저장의 되돌리기를 남긴다. 그 밖의 장 이동은 되돌리기를 거둔다 */
  function openPage(page: number, keepUndo = false): void {
    if (!data) return;
    if (!keepUndo) dropUndo();
    const saved = data.transcripts.find(x => x.page === page);
    T = saved ? structuredClone(saved) : blankTranscript(page);
    dirty = false;
    hideSpot();
    const hasImg = data.pages.includes(page);
    viewerBar.classList.toggle('hidden', !hasImg);
    img.classList.toggle('hidden', !hasImg);
    noImageBox.classList.toggle('hidden', hasImg);
    if (hasImg) img.src = imageUrl(data.폴더, page);
    else img.removeAttribute('src');
    renderEditor(); renderList();
  }

  /** 지금 목록 순서에서 d칸 옆 장. 이 장이 목록에 없으면(필터로 빠짐) 목록의 첫 장 */
  function neighbor(d: number): number | undefined {
    if (!T) return undefined;
    const pages = order(), i = pages.indexOf(T.page);
    return pages[i < 0 ? 0 : i + d];
  }

  function step(d: number): void {
    const next = neighbor(d);
    if (next !== undefined) go(next);
  }

  // 머리 줄을 다시 그리지 않고 표시만 켠다. 다시 그리면 방금 누른 '확인 완료' 체크에서 초점이 빠진다
  const unsavedTag = el('span', { class: 'band warn hidden' }, t('review.unsaved'));
  const touch = () => { if (!dirty) { dirty = true; unsavedTag.classList.remove('hidden'); } updateScore(); };
  const headerBox = el('div');
  const scoreText = el('span');
  let doneBox: HTMLInputElement | null = null;
  const updateScore = () => {
    if (!T || !data) return;
    const cur = T, k = data.key; // 배점(없으면 1점)만큼 더한다
    scoreText.textContent = t('review.score', { n: roundScore(k.정량.reduce((s, u) => s + (cur.정량[u.id]?.판정 === 'O' ? unitPoints(u) : 0), 0)
      + k.정성.reduce((s, u) => s + (cur.정성[u.id]?.응답 ? unitPoints(u) : 0), 0)) });
  };

  function renderHeader(): void {
    clear(headerBox);
    if (!T) return;
    const tr = T;
    updateScore();
    unsavedTag.classList.toggle('hidden', !dirty);
    const done = el('input', { type: 'checkbox', checked: tr.확인완료 === true, onchange: () => { if (done.checked && !canMarkDone(tr)) { done.checked = false; return; } setSheetDone(tr, done.checked); touch(); } });
    doneBox = done;
    // 저장하지 않은 변경 표시는 사례 기록 앞에 둔다. 뒤에 두면 고치기 시작할 때 줄이 하나 늘어 아래가 밀린다
    put(headerBox, el('div', { class: 'row' },
      el('button', { onclick: () => step(-1), title: MAC ? '⌥←' : 'Alt+←' }, t('review.prev')), el('button', { onclick: () => step(1), title: MAC ? '⌥→' : 'Alt+→' }, t('review.next')),
      el('strong', {}, tag(tr.page)), scoreText,
      el('button', { class: 'primary', onclick: () => void save(), title: MAC ? '⌘S' : 'Ctrl+S' }, t('common.save')),
      el('button', { onclick: () => void saveAndNext(), title: MAC ? '⌘Enter' : 'Ctrl+Enter' }, t('review.saveNext')),
      el('label', {}, done, t('review.done')),
      unsavedTag,
      el('label', { title: t('review.recordCasesTitle') }, el('input', { type: 'checkbox', checked: recordCases, onchange: (e: Event) => { recordCases = (e.target as HTMLInputElement).checked; remember(recordCases); } }), t('review.recordCases')),
      redoBtn));
    syncRedo();
  }

  // ── 이 장 다시 전사(답안지별에만. 문항별은 학생 신원을 가리는 화면이라 두지 않는다) ──
  // 실행 잠금은 메인이 맡는다: 채점 실행의 전사·한 장 시험·모델 다시 판정이 돌고 있으면 startRun이 거절하고, 그 오류를 그대로 보인다
  let redoing = false;
  const redoBtn = el('button', { class: 'small redo-page', onclick: () => void redoPage() });
  function syncRedo(): void {
    const confirmed = data?.key.확인?.완료 === true;
    const hasImg = !!T && !!data?.pages.includes(T.page);
    redoBtn.disabled = redoing || !T || !confirmed || !hasImg;
    redoBtn.textContent = t(redoing ? 'review.redoRunning' : 'review.redo');
    redoBtn.title = !hasImg ? t('review.onlineNoImage') : confirmed ? t('review.redoTitle') : t('common.notConfirmed');
  }
  /** 도는 동안 장 목록·전사 칸을 잠근다. 그사이 고친 것이나 넘긴 장이 새 전사와 섞이지 않게(한 장이라 짧다) */
  function lockForRedo(on: boolean): void {
    list.inert = editor.inert = on;
    for (const b of modeButtons.values()) b.disabled = on;
    grid.classList.toggle('redoing', on);
    syncRedo();
  }

  function lockForFeedback(on: boolean): void {
    list.inert = headerBox.inert = on;
    for (const b of modeButtons.values()) b.disabled = on;
    grid.classList.toggle('redoing', on);
  }

  async function redoPage(): Promise<void> {
    if (!T || !data || redoing || saving || feedbackBusy || data.key.확인?.완료 !== true) return;
    if (!(await leaveOk())) return; // 고치던 것은 덮어쓰기 전에 저장하거나 버린다
    if (!T || !data || redoing) return;
    const page = T.page, 폴더 = data.폴더;
    if (!confirm(t('review.redoConfirm', { page: tag(page) }))) return;
    redoing = true; lockForRedo(true);
    const started = Date.now();
    const band = el('div', { class: 'band info', role: 'status' });
    const tick = () => { band.textContent = t('review.redoProgress', { page: tag(page), sec: Math.round((Date.now() - started) / 1000) }); };
    tick();
    const timer = setInterval(tick, 1000);
    notice.append(band);
    let report = () => { /* 아래에서 정한다 */ };
    let excelError: string | undefined;
    try {
      const r = await api.startRun(폴더, { pages: [page], force: true });
      const f = r.failed.find(x => x.page === page);
      excelError = r.엑셀오류;
      // 실패해도 메인은 기존 전사 파일을 지우지 않는다(성공한 때만 쓴다)
      report = f ? () => showError(t('review.redoFailed', { page: tag(page), error: f.error }))
        : r.ok.includes(page) ? () => showInfo(t('review.redoDone', { page: tag(page) }))
        : () => showInfo(t('review.redoStopped', { page: tag(page) })); // 채점 실행 화면에서 중단한 때
    } catch (e) { const m = (e as Error).message; report = () => showError(m); }
    finally { clearInterval(timer); band.remove(); redoing = false; lockForRedo(false); }
    if (shownFor === 폴더) {
      await reload(page); // reload가 notice를 비우므로 알림은 그 뒤에
      if (data?.폴더 === 폴더 && data.pages.includes(page) && T?.page !== page) openPage(page); // 거르기(비고만 등)에서 빠져도 그 장을 보인다
    }
    report();
    if (excelError) notice.append(el('div', { class: 'band warn' }, t('common.excelFailed', { error: excelError })));
    // 메인이 적은 장당 시간 기록(채점 실행의 예상 줄)과 시작 화면의 세트 현황을 새로 읽는다
    try { store.update({ settings: await api.getSettings() }); } catch { /* 예상 줄만 옛 기록으로 */ }
    await store.refreshSets().catch(() => undefined);
  }

  /** '저장하고 다음'(Ctrl+Enter): 이 장을 확인 완료로 저장하고 목록의 다음 장을 연다. 저장이 안 되면 머물고, 마지막 장이면 머물며 알린다 */
  async function saveAndNext(): Promise<void> {
    if (!T || !data || saving || redoing || feedbackBusy) return;
    const page = T.page, 폴더 = data.폴더;
    // 다음 장은 누른 때의 목록 순서로 정한다. 저장하면 목록이 다시 정렬되거나(문제 먼저) 이 장이 빠진다(미확인만)
    const next = neighbor(1);
    // 전사 없는 장을 손대지 않은 채 저장하면 빈 전사가 생겨 다음 전사 때 그 장을 건너뛴다. 이미 확인한 깨끗한 장은 다시 저장할 것이 없다
    const blank = !data.transcripts.some(x => x.page === page);
    const needSave = dirty || (!blank && !T.확인완료);
    if (needSave) {
      if (!T.확인완료 && !canMarkDone(T)) return;
      if (!T.확인완료) { T.확인완료 = true; if (doneBox) doneBox.checked = true; touch(); }
      if (!(await save()) || data?.폴더 !== 폴더) return;
    }
    const target = next ?? page;
    if (T?.page !== target) openPage(target, true); // 저장 뒤 다시 읽으면 '미확인만'에서는 이 장이 목록에서 빠져 다른 장이 열려 있다
    if (next === undefined) showInfo(t(needSave ? 'review.savedLast' : 'review.lastPage'));
  }

  let saving = false; // Ctrl+S 연타·버튼 연타로 저장과 엑셀 생성이 두 벌 도는 것을 막는다. 사례 되돌리기도 같은 표시로 겹치지 않게
  /** 전사가 저장되고 사례 기록도 탈 없이 끝나면 true. '저장하고 다음'은 그때만 다음 장으로 간다. 사례 확인 창에서 취소하면 저장하지 않는다 */
  async function save(): Promise<boolean> {
    if (!T || !data || saving || redoing || feedbackBusy) return false;
    saving = true;
    const tr = T, 폴더 = data.폴더;
    const cases = caseCandidates(data.key, data.transcripts.find(x => x.page === tr.page), tr);
    try {
      let record = recordCases && cases.length > 0;
      if (record) {
        // 같은 답을 쓴 다른 장까지 바뀌거나 정답표와 맞는 답을 X로 기록할 때는 바꾸기 전에 묻는다(전에는 바뀐 뒤에 알렸다)
        const previews = previewCases(data.key, data.transcripts, cases, tr.page);
        if (needsCaseConfirm(previews)) {
          const choice = await askCaseRecord(previews);
          if (choice === 'cancel') return false;
          record = choice === 'record';
        }
      }
      dropUndo(); // 되돌리기는 다음 저장 전까지만. 확인 창에서 취소한 것은 저장이 아니라 그대로 둔다
      let r = await api.saveTranscript(폴더, tr);
      dirty = false;
      const undo: CaseRevertRequest = { 사례: [], 변경: [] };
      let caseError: string | null = null; // 전사는 이미 저장됐으니 사례 기록이 실패해도 화면은 저장된 상태로 다시 읽는다
      if (record) for (const c of cases) {
        try {
          const res = await api.applyCase(폴더, { ...c, page: tr.page });
          undo.사례.push(res.이전사례 ? { ...c, 이전사례: res.이전사례 } : c);
          undo.변경.push(...res.판정변경.filter(ch => ch.page !== tr.page)); // 이 장의 판정은 선생님이 직접 정한 것이라 되돌리지 않는다
          if (res.엑셀 || res.엑셀오류) r = res;
        } catch (e) { caseError = (e as Error).message; break; }
      }
      await reload(store.state.current === 폴더 ? tr.page : undefined); // reload가 notice를 비우므로 안내는 그 뒤에
      if (undo.사례.length) showCaseBand(폴더, undo);
      if (r.엑셀오류) notice.append(el('div', { class: 'band warn' }, t('review.savedExcelFailed', { error: r.엑셀오류 })));
      else if (!caseError) showInfo(t('review.saved'));
      // 알림은 하나만 보이므로 사례 기록 오류는 '저장했습니다'에 덮이지 않게 맨 뒤에
      if (caseError) showError(caseError);
      return caseError === null;
    } catch (e) { showError((e as Error).message); return false; }
    finally { saving = false; }
  }

  // ── 방금 기록한 사례 되돌리기: 다음 저장이나 장 이동 전까지만(그 뒤에는 다른 장을 고쳤을 수 있다) ──
  let undoBtn: HTMLButtonElement | null = null;
  function dropUndo(): void { undoBtn?.remove(); undoBtn = null; }

  function showCaseBand(폴더: string, undo: CaseRevertRequest): void {
    const byPage = new Map<number, string[]>();
    for (const ch of undo.변경) byPage.set(ch.page, [...(byPage.get(ch.page) ?? []), `${ch.단위} ${t(`verdict.${ch.이전}`)}→${t(`verdict.${ch.이후}`)}`]);
    const others = byPage.size ? t('review.othersChanged', { list: [...byPage].map(([p, ch]) => `${tag(p)}(${ch.join(', ')})`).join(', ') }) : t('review.noOthers');
    const btn = el('button', { class: 'small', title: t('review.case.undoTitle'), onclick: () => void undoCases(폴더, undo, band, btn) }, t('review.case.undo'));
    const band = el('div', { class: 'band info case-band' }, el('span', {}, t('review.casesRecorded', { n: undo.사례.length, others })), btn);
    undoBtn = btn;
    notice.append(band);
  }

  /** 고치던 장이 있으면 그 고침은 두고 세트만 다시 읽어 목록과 문항별 칸을 새로 그린다 */
  async function refreshData(폴더: string): Promise<void> {
    const d = await api.readSet(폴더);
    if (shownFor !== 폴더) return;
    data = d; renderList(); item.render(d);
  }

  async function undoCases(폴더: string, undo: CaseRevertRequest, band: HTMLElement, btn: HTMLButtonElement): Promise<void> {
    if (saving || btn !== undoBtn) return;
    saving = true; btn.disabled = true;
    try {
      const r = await api.revertCase(폴더, undo);
      undoBtn = null; band.remove();
      if (dirty && T && data?.폴더 === 폴더) {
        // 고치던 장도 되돌릴 장이면 화면의 사본에 같은 되돌리기를 한다. 그대로 두면 저장할 때 바뀐 판정을 다시 써 버린다
        const mine = undo.변경.filter(c => c.page === T!.page);
        if (mine.length) { T = revertTranscript(T, mine).transcript; renderEditor(); }
        await refreshData(폴더);
      } else await reload(store.state.current === 폴더 ? T?.page : undefined);
      notice.append(el('div', { class: 'band info' }, [t('review.case.undone', { cases: r.사례, n: r.복원 }), r.건너뜀 ? t('review.case.undoSkipped', { n: r.건너뜀 }) : ''].join(' ').trim()));
      if (r.엑셀오류) notice.append(el('div', { class: 'band warn' }, t('review.savedExcelFailed', { error: r.엑셀오류 })));
    } catch (e) { showError((e as Error).message); btn.disabled = false; }
    finally { saving = false; }
  }

  /** 명단에서 학생을 고르면 학년·반·번호·이름을 채운다(불명이면 추정으로) */
  function rosterPick(tr: Transcript): HTMLElement {
    const list = data!.명단!;
    const pick = el('select', { onchange: () => {
      const st = list.find(x => `${x.반}-${x.번호}` === pick.value);
      if (!st) return;
      Object.assign(tr, { 학년: st.학년, 반: st.반, 번호: st.번호, 이름: st.이름 });
      if (tr.식별확신 === '불명') tr.식별확신 = '추정';
      touch(); renderEditor();
    } }, el('option', { value: '' }, t('review.rosterPick')), ...list.map(st => el('option', { value: `${st.반}-${st.번호}`, selected: st.반 === tr.반 && st.번호 === tr.번호 && st.학년 === tr.학년 }, `${sid(st)} ${st.이름 ?? ''}`)));
    return el('div', { class: 'row' }, t('review.roster'), pick);
  }

  function renderEditor(): void {
    clipWatch.disconnect(); clear(editor);
    feedbackRenders = [];
    if (!T || !data) { editor.append(el('div', { class: 'muted' }, t('review.noTranscriptEditor'))); return; }
    const tr = T, key = data.key;
    const numIn = (k: '학년' | '반' | '번호') => { const i = el('input', { type: 'number', min: '1', 'aria-label': t(k === '학년' ? 'review.grade' : k === '반' ? 'review.class' : 'review.number'), value: tr[k] === null ? '' : String(tr[k]), oninput: () => { tr[k] = numOrNull(i.value); touch(); } }); return i; };
    const nameIn = el('input', { 'aria-label': t('review.name'), value: tr.이름 ?? '', oninput: () => { tr.이름 = nameIn.value.trim() || null; touch(); } });
    const conf = el('select', { onchange: () => { tr.식별확신 = conf.value as Hwaksin; touch(); } }, ...(['확실', '추정', '불명'] as Hwaksin[]).map(v => el('option', { value: v, selected: v === tr.식별확신 }, t(`hwaksin.${v}`))));
    // 비고는 평소 한 줄로 접어 정량 표를 위로 올린다. 누르면 쓴 줄이 다 보이게 펼친다(Enter는 줄바꿈 그대로: 줄마다 하나)
    const notes = growArea(tr.비고.join('\n'), v => { tr.비고 = v.split(/\r?\n/).map(s => s.trim()).filter(Boolean); touch(); markNotes(); }, { rows: 1, label: t('review.notes') });

    // 1점이 아닌 단위만 배점을 보인다(대부분의 세트는 모두 1점이라 표가 그대로)
    const pointsTag = (u: { 배점?: number }) => (unitPoints(u) === 1 ? null : el('div', { class: 'muted' }, t('review.points', { n: unitPoints(u) })));
    const orderFreeEl = (u: QtyUnit) => { const line = orderFreeLine(u, key); return line ? el('div', { class: 'muted order-free-line' }, line) : null; };
    const essayPaint = new Map<number, () => void>(); // 논술형 문항 → 글 전체 다시 칠하기(단위의 답을 고치면 밑줄이 따라간다)
    const qtyRows = key.정량.map(u => {
      const v = tr.정량[u.id] ??= { 답: '', 판정: '빈칸' };
      // 논술형은 답 칸 아래에 정답·허용 표기가 그대로 들어 있는지 작게 보인다(답을 고치면 바로 다시 본다). 다른 유형은 그대로
      const essay = u.유형 === '논술형' ? el('div', { class: 'essay-hit', title: t('review.essay.title') }) : null;
      const showEssay = () => { if (!essay) return; const k = essayStatus(u, v.답); essay.textContent = k ? t(k) : ''; essay.classList.toggle('found', k !== null && k !== 'review.essay.none'); };
      const ans = growArea(v.답, s => { v.답 = s; touch(); showEssay(); essayPaint.get(u.문항)?.(); }, { rows: 1, singleLine: true, label: t('review.col.student') });
      showEssay();
      const sel = el('select', { class: `v-${v.판정}`, onchange: () => { v.판정 = sel.value as Panjeong; sel.className = `v-${v.판정}`; touch(); } },
        ...([...(['O', 'X', '빈칸'] as Panjeong[]), ...(v.판정 === '미채점' ? ['미채점' as const] : [])]).map(p => el('option', { value: p, selected: p === v.판정 }, t(`verdict.${p}`)))); // 미채점은 고르는 값이 아니라 지금 상태로만 보인다
      return el('tr', { 'data-unit': u.id }, el('td', {}, u.id, pointsTag(u)), el('td', {}, u.설명, el('div', { class: 'muted' }, keyLine(u)), orderFreeEl(u)), el('td', {}, ans, essay), el('td', {}, sel));
    });
    const qualRows = key.정성.map(u => {
      const v = tr.정성[u.id] ??= { 응답: false, 답: '' };
      const cb = el('input', { type: 'checkbox', checked: v.응답, onchange: () => { v.응답 = cb.checked; touch(); } });
      const ta = growArea(v.답, s => { v.답 = s; touch(); }, { rows: 3, label: t('review.col.answer') });
      return el('tr', { 'data-unit': u.id }, el('td', {}, u.id, pointsTag(u)), el('td', {}, u.설명), el('td', {}, el('label', {}, cb, t('review.responded'))), el('td', {}, ta));
    });
    /**
     * 논술형 문항의 학생 글 전체(전사할 때 받은 것). 그 문항 모든 단위의 정답·허용 표기에 색과 단위 표시, AI가 단위의 답으로 옮긴 부분에 밑줄.
     * 글을 받기 전에 전사한 장은 다시 전사하면 받는다고 알린다
     */
    function essayRow(q: number): HTMLElement {
      const text = tr.논술글?.[String(q)];
      if (text === undefined) return el('tr', { class: 'essay-row' }, el('td', { colspan: '4', class: 'muted' }, t('review.essay.noFull', { n: q })));
      const units = key.정량.filter(u => u.유형 === '논술형' && u.문항 === q);
      const body = el('div', { class: 'essay-text' });
      const paint = () => body.replaceChildren(...(text.trim()
        ? essayNodes(essaySpanViews(essayTextMarks(units, text, Object.fromEntries(units.map(u => [u.id, tr.정량[u.id]?.답 ?? '']))), true))
        : [el('span', { class: 'muted' }, t('review.essay.emptyText'))]));
      essayPaint.set(q, paint); paint();
      const box = el('details', { class: 'essay-full', open: essayOpen, ontoggle: () => { essayOpen = box.open; } },
        el('summary', {}, t('review.essay.fullTitle', { n: q })), el('div', { class: 'muted essay-legend' }, t('review.essay.fullHelp')), body);
      return el('tr', { class: 'essay-row' }, el('td', { colspan: '4' }, box, feedbackBox(q, text)));
    }
    /**
     * 학생에게 줄 AI 피드백. 만든 글은 이 장의 고친 내용으로 두고, 선생님이 읽고 고친 뒤 장을 저장할 때 함께 저장된다.
     * 다시 만들면 고친 글이 사라지므로 묻는다. 편집기 전체 대신 이 칸만 다시 그려 초점·스크롤이 튀지 않게 하고, 만드는 중에는 중단할 수 있다
     */
    function feedbackBox(q: number, text: string): HTMLElement {
      const wrap = el('div', { class: 'essay-feedback' });
      const paint = () => {
        clear(wrap);
        const f = tr.피드백?.[String(q)];
        const mine = feedbackBusy && feedbackQ === q;
        const make = async () => {
          if (feedbackBusy) return;
          if (f && !confirm(t('review.feedback.redoConfirm'))) return;
          feedbackBusy = true; feedbackQ = q; feedbackStarted = Date.now(); feedbackCancelled = false;
          lockForFeedback(true);
          for (const fn of feedbackRenders) fn();
          feedbackTimer = setInterval(() => { feedbackTick?.(); }, 1000);
          try {
            const made = await api.feedbackPage(data!.폴더, tr, q, { 검토: feedbackReview });
            if (T === tr) { tr.피드백 = { ...tr.피드백, [String(q)]: made }; touch(); }
          } catch (e) {
            const msg = (e as Error).message;
            if (feedbackCancelled || msg === '중단했습니다.') showInfo(t('review.feedback.stopped'));
            else showError(msg);
          } finally {
            clearInterval(feedbackTimer); feedbackTimer = undefined; feedbackTick = null;
            feedbackBusy = false; feedbackQ = null; feedbackCancelled = false;
            lockForFeedback(false);
            if (T === tr) for (const fn of feedbackRenders) fn();
          }
        };
        const stopBtn = mine ? el('button', { class: 'small danger', onclick: () => { feedbackCancelled = true; void api.cancelRun().catch(() => undefined); } }, t('review.feedback.stop')) : null;
        const label = () => (mine ? t('review.feedback.makingSec', { sec: Math.round((Date.now() - feedbackStarted) / 1000) })
          : t(f ? 'review.feedback.redo' : 'review.feedback.make'));
        const button = el('button', { class: 'small', disabled: feedbackBusy || !text.trim(), title: t('review.feedback.privacy'), onclick: () => void make() }, label());
        const revBox = el('input', { type: 'checkbox', checked: feedbackReview, disabled: feedbackBusy, onchange: () => { feedbackReview = revBox.checked; } });
        const revOpt = el('label', { title: t('review.feedback.reviewHelp') }, revBox, t('review.feedback.reviewOpt'));
        if (mine) feedbackTick = () => { button.textContent = label(); };
        if (!f) {
          wrap.classList.add('row');
          put(wrap, button, stopBtn, revOpt, el('span', { class: 'muted' }, t('review.feedback.help')));
          return;
        }
        wrap.classList.remove('row');
        const ok = el('input', { type: 'checkbox', checked: f.확인 === true, disabled: feedbackBusy, onchange: () => { f.확인 = ok.checked || undefined; touch(); } });
        put(wrap,
          el('div', { class: 'row' }, el('strong', {}, t('review.feedback.title', { n: q })), el('label', {}, ok, t('review.feedback.checked')), revOpt, button, stopBtn),
          growArea(f.글, v => { f.글 = v; touch(); }, { rows: 6, label: t('review.feedback.title', { n: q }) }));
      };
      feedbackRenders.push(paint);
      paint();
      return wrap;
    }
    // 글 전체 줄은 그 문항의 마지막 단위 바로 아래에 둔다(단위 행과 함께 보게). 문항 번호가 없는 논술형 단위는 글 전체를 받지 않는다
    const essayQs = new Set(essayQuestions(key));
    const qtyBody = key.정량.flatMap((u, i) => (essayQs.has(u.문항) && u.유형 === '논술형' && !key.정량.slice(i + 1).some(x => x.유형 === '논술형' && x.문항 === u.문항)
      ? [qtyRows[i]!, essayRow(u.문항)] : [qtyRows[i]!]));
    const qtyTable = el('table', {}, el('tr', {}, el('th', {}, t('review.col.id')), el('th', {}, t('review.col.descKey')), el('th', {}, t('review.col.student')), el('th', {}, t('review.col.verdict'))), ...qtyBody);
    const qualTable = el('table', {}, el('tr', {}, el('th', {}, t('review.col.id')), el('th', {}, t('review.col.question')), el('th', {}, t('review.col.response')), el('th', {}, t('review.col.answer'))), ...qualRows);
    function markNotes(): void { for (const row of [...qtyRows, ...qualRows]) row.classList.toggle('note', mentions(tr.비고, row.dataset.unit!)); }
    markNotes();
    // 단위 행을 누르거나 행 안 칸에 초점이 오면 그림을 그 답 자리로. 같은 행 안에서 칸을 옮길 때와 칸 안을 누를 때는 다시 움직이지 않는다
    for (const row of [...qtyRows, ...qualRows]) {
      const 단위 = row.dataset.unit!;
      row.addEventListener('focusin', (e: FocusEvent) => { if (!(e.relatedTarget instanceof Node && row.contains(e.relatedTarget))) showSpot(단위); });
      row.addEventListener('click', (e: MouseEvent) => { if (!(e.target instanceof Element && e.target.closest('textarea, input, select, button, label'))) showSpot(단위); });
    }

    renderHeader();
    editor.append(headerBox,
      // 이름표와 칸을 label로 묶어, 전사 칸을 좁혀 줄이 바뀌어도 이름표만 떨어지지 않게.
      // '학생' 제목은 뺐다: 학년·반·번호 이름표로 뜻이 분명하고, 그만큼 정량 표가 위로 올라온다
      el('div', { class: 'row student' }, el('label', {}, t('review.grade'), numIn('학년')), el('label', {}, t('review.class'), numIn('반')),
        el('label', {}, t('review.number'), numIn('번호')), el('label', { class: 'name' }, t('review.name'), nameIn), conf),
      data.명단 ? rosterPick(tr) : '',
      el('h3', {}, t('review.notes')), notes,
      el('h3', {}, t('review.qty')), qtyTable,
      el('h3', {}, t('review.qual')), qualTable);
  }

  document.addEventListener('keydown', e => {
    // 문항별 검토에서는 숨은 답안지별 장을 저장하거나 넘기지 않는다. 사례 확인 창이 떠 있는 동안에도 장을 넘기지 않는다
    if (root.classList.contains('hidden') || !T || mode !== 'sheet' || redoing || feedbackBusy || document.querySelector('dialog[open]')) return;
    if ((e.ctrlKey || (MAC && e.metaKey)) && e.key.toLowerCase() === 's') { e.preventDefault(); void save(); } // 맥은 ⌘S
    // 한글 조합 중의 Enter는 글자 확정이다. 그때 넘기면 마지막 글자가 빠진 채 저장된다
    else if ((e.ctrlKey || (MAC && e.metaKey)) && e.key === 'Enter' && !e.isComposing) { e.preventDefault(); void saveAndNext(); } // 맥은 ⌘Enter
    else if (MAC && e.altKey && editingText(e.target)) return;
    else if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
    else if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); step(1); }
  });
  store.subscribe(s => {
    if (s.current === shownFor) return;
    if (!dirty) { void reload(); return; }
    if (!notice.querySelector('.set-changed')) notice.append(el('div', { class: 'band warn set-changed' }, t('review.setChanged', { name: s.current ?? '' }))); // 고치던 것이 있으면 바꾸지 않고 알린다
  });
  // 다른 탭에서 전사가 바뀌었을 수 있어 탭이 다시 보일 때 새로 읽는다(고치던 것이 있으면 그대로)
  new MutationObserver(() => { if (!root.classList.contains('hidden') && !dirty) void reload(); }).observe(root, { attributes: true, attributeFilter: ['class'] });
  void reload();
}
