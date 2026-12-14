import { difficulties, itemTypes, parseExamDoc, stimulusTypes, type ExamDifficulty, type ExamItem, type KDotLevel, type Stimulus } from '../../core/exam.js';
import { checkExam, checkItem, itemPoints } from '../../core/exam-check.js';
import { DEFAULT_EXAM_EXPORT_OPTIONS, type ExamExportKind, type ExamExportOptions } from '../../core/exam-doc.js';
import { KDOT } from '../../core/kdot.js';
import type { ExamAuditResultView, ExamVariantKindView, ExamVariantResultView } from '../../shared/ipc.js';
import type { Ctx } from '../app.js';
import { api } from '../lib/api.js';
import { filesToDraft } from '../lib/draft-files.js';
import { clear, el, put } from '../lib/el.js';
import {
  buildItemCondition, buildRubricCondition, buildStimulusCondition, clearExamDraft, emptyExamItem, emptyStimulus,
  loadSavedExamDraft, newExamDraft, parseExamClasses, renumberItems, renumberStimuli, saveExamDraft, splitComma,
  splitLines, validateDesignStep, type ExamStep, type ExamWizardDraft,
} from '../lib/exam-form.js';
import { t } from '../lib/i18n.js';
import { openOnlineLinkDialog } from './online-exam.js';
import { requestOpenSet } from './key.js';

/**
 * 시작 화면 '새 시험 출제' 4단계 마법사(Phase 1 MVP).
 * 0단계(인지모형) → 1단계(제시자료) → 2단계(문항·K-DOT) → 3단계(채점기준표·점수별 예시답안) → 글눈 세트 자동 생성
 */
export function openExamWizard(ctx: Ctx): void {
  const { store, showError, showInfo, goTo } = ctx;
  let draft: ExamWizardDraft = loadSavedExamDraft(localStorage) ?? newExamDraft();
  let busy = false;
  let busyStarted = 0;
  let busyTimer: ReturnType<typeof setInterval> | undefined;
  let statusMsg = '';
  let statusError = false;
  let attachedImages: ArrayBuffer[] = [];
  let attachedNotes: string[] = [];
  let refNotes: string[] = [];
  let reviseInputVal = '';
  let auditResult: ExamAuditResultView | null = null;
  let pendingVariant: ExamVariantResultView | null = null;
  let exportOpts: ExamExportOptions = { ...DEFAULT_EXAM_EXPORT_OPTIONS };
  let exportedFile: string | null = null;

  const stepBar = el('div', { class: 'ew-steps', role: 'tablist' });
  const body = el('div', { class: 'ew-body' });
  const statusEl = el('div', { class: 'ew-status', role: 'status' });
  const stopBtn = el('button', { class: 'small danger', hidden: true, onclick: () => { void api.cancelRun().catch(() => undefined); } }, t('exam.stop'));
  const resetBtn = el('button', { class: 'small', onclick: () => {
    if (busy || !confirm(t('exam.resetConfirm'))) return;
    draft = newExamDraft();
    attachedImages = []; attachedNotes = []; refNotes = []; reviseInputVal = '';
    auditResult = null; pendingVariant = null; exportedFile = null;
    clearExamDraft(localStorage);
    setStatus('');
    render();
  } }, t('exam.reset'));
  const closeBtn = el('button', { onclick: () => dlg.close() }, t('region.batch.close'));
  const dlg = el('dialog', { class: 'exam-wizard', 'aria-labelledby': 'exam-wizard-title' },
    el('div', { class: 'ew-head' }, el('h3', { id: 'exam-wizard-title' }, t('exam.title')), el('span', { class: 'rb-gap' }), resetBtn, closeBtn),
    stepBar,
    body,
    el('div', { class: 'row ew-foot' }, statusEl, stopBtn));

  dlg.addEventListener('cancel', e => { if (busy) e.preventDefault(); });
  dlg.addEventListener('close', () => {
    clearInterval(busyTimer);
    if (busy) void api.cancelRun().catch(() => undefined);
    dlg.remove();
  });

  function persist(): void { saveExamDraft(localStorage, draft); }

  function setStatus(msg: string, err = false): void {
    statusMsg = msg; statusError = err;
    statusEl.textContent = msg;
    statusEl.classList.toggle('error', err);
    statusEl.setAttribute('role', err ? 'alert' : 'status');
  }

  function setBusy(on: boolean, label = ''): void {
    busy = on;
    stopBtn.hidden = !on;
    closeBtn.disabled = resetBtn.disabled = on;
    clearInterval(busyTimer);
    if (on) {
      busyStarted = Date.now();
      const tick = () => setStatus(t('exam.running', { label, sec: Math.round((Date.now() - busyStarted) / 1000) }));
      tick();
      busyTimer = setInterval(tick, 1000);
    }
    render();
  }

  /** 현재 단계의 AI 생성 또는 말로 수정을 실행한다 */
  async function runStage(stage: 'stimuli' | 'items' | 'rubric', revise: boolean): Promise<void> {
    if (busy) return;
    const designErr = validateDesignStep(draft);
    if (designErr) { setStatus(designErr, true); return; }
    if (revise && !reviseInputVal.trim()) { setStatus(t('exam.reviseEmpty'), true); return; }
    if (stage === 'stimuli' && !revise && draft.stimulusMode === '직접' && !draft.doc.제시자료.some(s => s.내용.trim()) && !attachedImages.length) {
      setStatus(t('exam.needStimulusInput'), true); return;
    }
    if (stage === 'items' && !draft.doc.제시자료.some(s => s.내용.trim())) {
      setStatus(t('exam.needStimulusFirst'), true); return;
    }
    if (stage === 'rubric' && !draft.doc.문항.length) {
      setStatus(t('exam.needItemsFirst'), true); return;
    }
    // 유효한 원안 스냅샷을 만든다(빈 내용은 제외)
    const cleanDoc = {
      ...draft.doc,
      제시자료: renumberStimuli(draft.doc.제시자료.filter(s => s.내용.trim())),
      문항: renumberItems(draft.doc.문항.filter(q => q.발문.trim())),
    };
    const label = t(stage === 'stimuli' ? 'exam.stage.1' : stage === 'items' ? 'exam.stage.2' : 'exam.stage.3');
    setBusy(true, label);
    try {
      const cond = stage === 'stimuli' ? buildStimulusCondition(draft) : stage === 'items' ? buildItemCondition(draft) : buildRubricCondition(draft);
      const payload = {
        원안: cleanDoc,
        출제조건: cond,
        참고: draft.referenceText.trim() || undefined,
        그림: stage === 'stimuli' && attachedImages.length ? attachedImages : undefined,
        모드: stage === 'stimuli' ? draft.stimulusMode : undefined,
        수정: revise,
        지시: revise ? reviseInputVal.trim() : undefined,
        앞선지시: revise ? draft.history[stage] : undefined,
      };
      const res = stage === 'stimuli' ? await api.examStimuli(payload)
        : stage === 'items' ? await api.examItems(payload)
          : await api.examRubric(payload);
      if (!dlg.open) return;
      draft.doc = res.원안;
      draft.checks[stage] = res.점검;
      if (revise) {
        draft.history[stage] = [...draft.history[stage], reviseInputVal.trim()].slice(-5);
        reviseInputVal = '';
      }
      persist();
      setStatus(t('exam.stageDone', { label }));
    } catch (e) {
      setStatus((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  }

  /** AI 4자 적합성 진단(제시자료·문항·채점기준·예시답안) */
  async function runAudit(): Promise<void> {
    if (busy) return;
    let doc;
    try { doc = parseExamDoc(draft.doc, '출제 진단'); }
    catch (e) { setStatus((e as Error).message, true); return; }
    setBusy(true, t('exam.audit.btn'));
    try {
      const res = await api.examAudit(doc);
      if (!dlg.open) return;
      auditResult = res;
      setStatus(t('exam.audit.done', { n: res.항목.length }));
    } catch (e) { setStatus((e as Error).message, true); }
    finally { setBusy(false); }
  }

  /** 동형(A/B형)·수준별(쉬움·어려움) 변형 문항 생성 */
  async function runVariant(kind: ExamVariantKindView): Promise<void> {
    if (busy) return;
    let doc;
    try { doc = parseExamDoc(draft.doc, '변형 문항'); }
    catch (e) { setStatus((e as Error).message, true); return; }
    setBusy(true, t('exam.variant.running', { kind }));
    try {
      const res = await api.examVariant({ 원안: doc, 종류: kind });
      if (!dlg.open) return;
      pendingVariant = res;
      setStatus(t('exam.variant.done', { name: res.이름 }));
    } catch (e) { setStatus((e as Error).message, true); }
    finally { setBusy(false); }
  }

  /** 문항지·답안지(통합형/분리형) 및 교사용 출제 원안을 HWPX·PDF로 내보낸다 */
  async function runExport(): Promise<void> {
    if (busy) return;
    let doc;
    try { doc = parseExamDoc(draft.doc, '시험지 내보내기'); }
    catch (e) { setStatus((e as Error).message, true); return; }
    setBusy(true, t('exam.export.btn'));
    try {
      const file = await api.exportExam(doc, exportOpts);
      if (!dlg.open) return;
      if (file) { exportedFile = file; setStatus(t('exam.export.done')); }
      else setStatus('');
    } catch (e) { setStatus((e as Error).message, true); }
    finally { setBusy(false); }
  }

  /** 최종 글눈 세트를 만들고 문항 설정 탭으로 연다 */
  async function createSet(): Promise<void> {
    if (busy) return;
    const designErr = validateDesignStep(draft);
    if (designErr) { setStatus(designErr, true); return; }
    let validated;
    try { validated = parseExamDoc(draft.doc, '새 시험 출제'); }
    catch (e) { setStatus((e as Error).message, true); return; }
    const warnings = checkExam(validated, draft.targetPoints);
    if (warnings.length && !confirm(t('exam.createWarnConfirm', { n: warnings.length }))) return;
    setBusy(true, t('exam.createSet'));
    try {
      const info = await api.createSetFromExam(validated);
      clearExamDraft(localStorage);
      await store.refreshSets().catch(() => undefined);
      setBusy(false);
      dlg.close();
      showInfo(t('exam.setCreated', { name: info.폴더 }));
      // 문항 설정 화면으로 바로 열어 정답표 확인·인쇄·채점으로 이어지게 한다
      const req = { 폴더: info.폴더 };
      if (!requestOpenSet(req)) { goTo('key'); requestOpenSet(req); }
      else goTo('key');
    } catch (e) {
      setBusy(false);
      setStatus((e as Error).message, true);
    }
  }

  function goStep(next: ExamStep): void {
    if (busy) return;
    if (next > 0) {
      const err = validateDesignStep(draft);
      if (err) { setStatus(err, true); return; }
    }
    if (next >= 2 && !draft.doc.제시자료.some(s => s.내용.trim())) {
      setStatus(t('exam.needStimulusFirst'), true); return;
    }
    if (next >= 3 && !draft.doc.문항.some(q => q.발문.trim())) {
      setStatus(t('exam.needItemsFirst'), true); return;
    }
    draft.step = next;
    reviseInputVal = '';
    setStatus('');
    persist();
    render();
  }

  function renderSteps(): void {
    clear(stepBar);
    const labels = [t('exam.stage.0'), t('exam.stage.1'), t('exam.stage.2'), t('exam.stage.3')];
    labels.forEach((lbl, i) => {
      const step = i as ExamStep;
      const b = el('button', {
        class: `ew-step${draft.step === step ? ' active' : ''}`,
        role: 'tab', 'aria-selected': String(draft.step === step),
        disabled: busy,
        onclick: () => goStep(step),
      }, lbl);
      stepBar.append(b);
    });
  }

  /** 말로 수정(대화형 다듬기) 줄 + AI 점검 결과 띠 */
  function revisePanel(stage: 'stimuli' | 'items' | 'rubric', placeholder: string): HTMLElement {
    const checks = draft.checks[stage];
    const hist = draft.history[stage];
    const input = el('input', {
      class: 'chat-input', value: reviseInputVal, placeholder, disabled: busy,
      oninput: () => { reviseInputVal = input.value; },
      onkeydown: (e: Event) => { const ke = e as KeyboardEvent; if (ke.key === 'Enter' && !ke.isComposing) { ke.preventDefault(); void runStage(stage, true); } },
    });
    return el('div', { class: 'ew-panel' },
      checks.length ? el('div', { class: 'band info' }, el('strong', {}, t('exam.aiChecks')), el('ul', { class: 'ew-list' }, ...checks.map(c => el('li', {}, c)))) : null,
      hist.length ? el('div', { class: 'muted ew-hist' }, t('exam.prevInstructions', { list: hist.join(' → ') })) : null,
      el('div', { class: 'row chat-row' }, input,
        el('button', { class: 'small', disabled: busy, onclick: () => void runStage(stage, true) }, t('exam.revise'))));
  }

  function renderStep0(): HTMLElement {
    const d = draft.doc;
    const titleIn = el('input', { value: d.제목, placeholder: t('exam.titlePlaceholder'), disabled: busy, oninput: () => { d.제목 = titleIn.value; persist(); } });
    const semIn = el('input', { value: d.학기, disabled: busy, oninput: () => { d.학기 = semIn.value; persist(); } });
    const subjIn = el('input', { value: d.교과단원 ?? '', placeholder: t('exam.subjectPlaceholder'), disabled: busy, oninput: () => { d.교과단원 = subjIn.value.trim() || undefined; persist(); } });
    const gradeIn = el('input', { type: 'number', min: '1', max: '12', value: String(d.대상.학년), disabled: busy, oninput: () => { d.대상.학년 = Number(gradeIn.value) || 1; persist(); } });
    const classIn = el('input', { value: d.대상.반.join(', '), placeholder: '1, 2, 3', disabled: busy, oninput: () => { d.대상.반 = parseExamClasses(classIn.value); persist(); } });
    const ptsIn = el('input', { type: 'number', min: '1', max: '200', value: String(draft.targetPoints), disabled: busy, oninput: () => { draft.targetPoints = Number(ptsIn.value) || 0; persist(); } });
    const cntIn = el('input', { type: 'number', min: '1', max: '20', value: String(draft.targetCount), disabled: busy, oninput: () => { draft.targetCount = Number(cntIn.value) || 1; persist(); } });
    const diffSel = el('select', { disabled: busy, onchange: () => { draft.difficultyTarget = diffSel.value as ExamDifficulty; persist(); } },
      ...difficulties.map(v => el('option', { value: v, selected: draft.difficultyTarget === v }, v)));
    const stdIn = el('textarea', { rows: '3', placeholder: t('exam.standardsPlaceholder'), disabled: busy, oninput: () => { d.성취기준 = splitLines(stdIn.value); persist(); } }, d.성취기준.join('\n'));
    const elemIn = el('textarea', { rows: '3', placeholder: t('exam.elementsPlaceholder'), disabled: busy, oninput: () => { d.평가요소 = splitLines(elemIn.value); persist(); } }, d.평가요소.join('\n'));
    const extraIn = el('textarea', { rows: '2', placeholder: t('exam.extraPlaceholder'), disabled: busy, oninput: () => { draft.extraCondition = extraIn.value; persist(); } }, draft.extraCondition);
    const refIn = el('textarea', { rows: '3', placeholder: t('exam.refPlaceholder'), disabled: busy, oninput: () => { draft.referenceText = refIn.value; persist(); } }, draft.referenceText);

    const refFile = el('input', { type: 'file', multiple: true, class: 'hidden' });
    refFile.addEventListener('change', () => void (async () => {
      const files = [...(refFile.files ?? [])]; refFile.value = '';
      if (!files.length) return;
      const r = await filesToDraft(files);
      if (r.text) { draft.referenceText = [draft.referenceText.trim(), r.text].filter(Boolean).join('\n\n'); refIn.value = draft.referenceText; }
      refNotes = r.notes;
      persist(); render();
    })());

    // 기존 글눈 세트를 기출 참고 문항으로 불러오기
    const setPick = el('select', {
      disabled: busy || !store.state.sets.length,
      onchange: () => {
        const s = store.state.sets.find(x => x.폴더 === setPick.value);
        if (!s) return;
        const lines = [...s.key.정량.map(u => `${u.문항}번(${u.유형 ?? '빈칸형'}): ${u.설명} [정답: ${u.정답}]`),
          ...s.key.정성.map(u => `${u.문항}번(응답형): ${u.설명}`)];
        draft.referenceText = [draft.referenceText.trim(), `# 참고 세트: ${s.폴더}`, ...lines].filter(Boolean).join('\n');
        setPick.value = '';
        persist(); render();
      },
    }, el('option', { value: '' }, t('exam.importSetRef')), ...store.state.sets.map(s => el('option', { value: s.폴더 }, s.폴더)));

    const kdotChecks = el('div', { class: 'row ew-kdot' }, ...([1, 2, 3, 4, 5] as KDotLevel[]).map(n => {
      const cb = el('input', {
        type: 'checkbox', checked: draft.kdotTarget.includes(n), disabled: busy,
        onchange: () => {
          draft.kdotTarget = cb.checked ? [...new Set([...draft.kdotTarget, n])].sort() : draft.kdotTarget.filter(x => x !== n);
          persist();
        },
      });
      return el('label', { title: `${KDOT[n].사고기능} — ${KDOT[n].수행요소}` }, cb, ` K-DOT ${n} (${KDOT[n].사고기능})`);
    }));

    return el('div', { class: 'ew-section' },
      el('div', { class: 'ew-grid' },
        el('label', {}, t('exam.field.title'), titleIn),
        el('label', {}, t('exam.field.semester'), semIn),
        el('label', {}, t('exam.field.subject'), subjIn),
        el('label', {}, t('exam.field.grade'), gradeIn),
        el('label', {}, t('exam.field.classes'), classIn),
        el('label', {}, t('exam.field.points'), ptsIn),
        el('label', {}, t('exam.field.count'), cntIn),
        el('label', {}, t('exam.field.difficulty'), diffSel)),
      el('label', { class: 'ew-block' }, t('exam.field.kdot'), kdotChecks),
      el('div', { class: 'ew-grid-2' },
        el('label', {}, t('exam.field.standards'), stdIn),
        el('label', {}, t('exam.field.elements'), elemIn)),
      el('label', { class: 'ew-block' }, t('exam.field.extra'), extraIn),
      el('div', { class: 'ew-block' },
        el('div', { class: 'row' }, el('strong', {}, t('exam.field.ref')),
          el('button', { class: 'small', disabled: busy, onclick: () => refFile.click() }, t('exam.uploadRef')), refFile, setPick),
        refNotes.length ? el('div', { class: 'muted' }, refNotes.join(' · ')) : null,
        refIn),
      el('div', { class: 'row ew-nav' },
        el('span', { class: 'rb-gap' }),
        el('button', { class: 'primary', disabled: busy, onclick: () => goStep(1) }, t('exam.next.1'))));
  }

  function renderStep1(): HTMLElement {
    const modeBar = el('div', { class: 'seg', role: 'tablist' },
      el('button', { class: draft.stimulusMode === '직접' ? 'active' : '', disabled: busy, onclick: () => { draft.stimulusMode = '직접'; persist(); render(); } }, t('exam.stim.direct')),
      el('button', { class: draft.stimulusMode === '생성' ? 'active' : '', disabled: busy, onclick: () => { draft.stimulusMode = '생성'; persist(); render(); } }, t('exam.stim.ai')));

    const fileIn = el('input', { type: 'file', multiple: true, class: 'hidden' });
    fileIn.addEventListener('change', () => void (async () => {
      const files = [...(fileIn.files ?? [])]; fileIn.value = '';
      if (!files.length) return;
      const r = await filesToDraft(files);
      if (r.images.length) attachedImages = [...attachedImages, ...r.images];
      if (r.text) {
        draft.doc.제시자료 = renumberStimuli([...draft.doc.제시자료, { 번호: draft.doc.제시자료.length + 1, 유형: '글', 내용: r.text }]);
      }
      attachedNotes = [...attachedNotes, ...r.notes];
      persist(); render();
    })());

    const stimCondIn = el('textarea', {
      rows: '2', placeholder: t('exam.stim.condPlaceholder'), disabled: busy,
      oninput: () => { draft.stimulusCondition = stimCondIn.value; persist(); },
    }, draft.stimulusCondition);

    // 직접 입력 모드인데 제시자료가 비어 있으면 바로 적을 수 있게 빈 카드 1개를 준비해 둔다
    if (draft.stimulusMode === '직접' && !draft.doc.제시자료.length) {
      draft.doc.제시자료 = [emptyStimulus(1)];
    }

    const cards = draft.doc.제시자료.map((s, idx) => {
      const tIn = el('input', { value: s.제목 ?? '', placeholder: t('exam.stim.titlePlaceholder'), disabled: busy, oninput: () => { s.제목 = tIn.value.trim() || undefined; persist(); } });
      const tySel = el('select', { disabled: busy, onchange: () => { s.유형 = tySel.value as Stimulus['유형']; persist(); } },
        ...stimulusTypes.map(v => el('option', { value: v, selected: s.유형 === v }, v)));
      const srcIn = el('input', { value: s.출처 ?? '', placeholder: t('exam.stim.sourcePlaceholder'), disabled: busy, oninput: () => { s.출처 = srcIn.value.trim() || undefined; persist(); } });
      const cIn = el('textarea', { rows: '5', placeholder: t('exam.stim.contentPlaceholder'), disabled: busy, oninput: () => { s.내용 = cIn.value; persist(); } }, s.내용);
      return el('div', { class: 'card ew-card' },
        el('div', { class: 'row' },
          el('strong', {}, t('exam.stim.label', { n: s.번호 })), tySel, tIn, srcIn,
          el('button', { class: 'small', disabled: busy, onclick: () => { draft.doc.제시자료 = renumberStimuli(draft.doc.제시자료.filter((_, j) => j !== idx)); persist(); render(); } }, t('common.delete'))),
        cIn);
    });

    return el('div', { class: 'ew-section' },
      el('div', { class: 'row' }, modeBar,
        draft.stimulusMode === '직접' ? el('button', { class: 'small', disabled: busy, onclick: () => fileIn.click() }, t('exam.stim.upload')) : null,
        fileIn,
        el('button', { class: 'small', disabled: busy, onclick: () => { draft.doc.제시자료 = renumberStimuli([...draft.doc.제시자료, emptyStimulus(draft.doc.제시자료.length + 1)]); persist(); render(); } }, t('exam.stim.add')),
        el('span', { class: 'rb-gap' }),
        el('button', { class: 'primary', disabled: busy, onclick: () => void runStage('stimuli', false) }, t(draft.stimulusMode === '직접' ? 'exam.stim.analyzeBtn' : 'exam.stim.generateBtn'))),
      attachedNotes.length ? el('div', { class: 'muted' }, attachedNotes.join(' · '),
        attachedImages.length ? el('button', { class: 'small', disabled: busy, onclick: () => { attachedImages = []; attachedNotes = []; render(); } }, t('exam.clearImages')) : null) : null,
      draft.stimulusMode === '생성' ? el('label', { class: 'ew-block' }, t('exam.stim.condLabel'), stimCondIn) : null,
      ...cards,
      revisePanel('stimuli', t('exam.stim.revisePlaceholder')),
      el('div', { class: 'row ew-nav' },
        el('button', { disabled: busy, onclick: () => goStep(0) }, t('exam.prev')),
        el('span', { class: 'rb-gap' }),
        el('button', { class: 'primary', disabled: busy, onclick: () => goStep(2) }, t('exam.confirm.1'))));
  }

  function renderStep2(): HTMLElement {
    const cards = draft.doc.문항.map((q, idx) => {
      const tySel = el('select', { disabled: busy, onchange: () => { q.유형 = tySel.value as ExamItem['유형']; persist(); render(); } },
        ...itemTypes.map(v => el('option', { value: v, selected: q.유형 === v }, t(`unit.${v}` as Parameters<typeof t>[0]))));
      const kdSel = el('select', { disabled: busy, onchange: () => { q.kdot = Number(kdSel.value) as KDotLevel; persist(); render(); } },
        ...([1, 2, 3, 4, 5] as KDotLevel[]).map(n => el('option', { value: String(n), selected: q.kdot === n }, `K-DOT ${n} (${KDOT[n].사고기능})`)));
      const dfSel = el('select', { disabled: busy, onchange: () => { q.난이도 = dfSel.value as ExamDifficulty; persist(); } },
        ...difficulties.map(v => el('option', { value: v, selected: q.난이도 === v }, v)));
      const lnIn = el('input', { type: 'number', min: '1', max: '30', class: 'ew-num', value: String(q.답란줄수 ?? 3), disabled: busy, oninput: () => { q.답란줄수 = Number(lnIn.value) || undefined; persist(); } });
      const stdIn = el('input', { value: q.성취기준 ?? '', placeholder: t('exam.item.stdPlaceholder'), disabled: busy, oninput: () => { q.성취기준 = stdIn.value.trim() || undefined; persist(); } });
      const pIn = el('textarea', { rows: '3', placeholder: t('exam.item.promptPlaceholder'), disabled: busy, oninput: () => { q.발문 = pIn.value; persist(); } }, q.발문);
      const condIn = el('textarea', { rows: '2', placeholder: t('exam.item.condPlaceholder'), disabled: busy, oninput: () => { const xs = splitLines(condIn.value); q.조건 = xs.length ? xs : undefined; persist(); } }, (q.조건 ?? []).join('\n'));
      const warn = checkItem(q);
      const hint = KDOT[q.kdot];
      return el('div', { class: 'card ew-card' },
        el('div', { class: 'row' },
          el('strong', {}, t('exam.item.label', { n: q.번호 })), tySel, kdSel, dfSel,
          el('label', { class: 'ew-inline' }, t('exam.item.lines'), lnIn),
          stdIn,
          el('button', { class: 'small', disabled: busy, onclick: () => { draft.doc.문항 = renumberItems(draft.doc.문항.filter((_, j) => j !== idx)); persist(); render(); } }, t('common.delete'))),
        el('div', { class: 'muted' }, t('exam.item.kdotHint', { verbs: hint.반응지시어.join(' · ') })),
        pIn, condIn,
        warn.length ? el('div', { class: 'band warn' }, warn.join(' / ')) : null);
    });

    return el('div', { class: 'ew-section' },
      el('div', { class: 'row' },
        el('button', { class: 'primary', disabled: busy, onclick: () => void runStage('items', false) }, t('exam.item.generateBtn')),
        el('button', { class: 'small', disabled: busy, onclick: () => { draft.doc.문항 = renumberItems([...draft.doc.문항, emptyExamItem(draft.doc.문항.length + 1)]); persist(); render(); } }, t('exam.item.add'))),
      ...cards,
      revisePanel('items', t('exam.item.revisePlaceholder')),
      el('div', { class: 'row ew-nav' },
        el('button', { disabled: busy, onclick: () => goStep(1) }, t('exam.prev')),
        el('span', { class: 'rb-gap' }),
        el('button', { class: 'primary', disabled: busy, onclick: () => goStep(3) }, t('exam.confirm.2'))));
  }

  function renderStep3(): HTMLElement {
    const warnings = checkExam(draft.doc, draft.targetPoints);
    const cards = draft.doc.문항.map(q => {
      const intentIn = el('input', { value: q.출제의도 ?? '', placeholder: t('exam.rubric.intentPlaceholder'), disabled: busy, oninput: () => { q.출제의도 = intentIn.value.trim() || undefined; persist(); } });
      const mistIn = el('textarea', { rows: '2', placeholder: t('exam.rubric.mistakesPlaceholder'), disabled: busy, oninput: () => { const xs = splitLines(mistIn.value); q.예상오답 = xs.length ? xs : undefined; persist(); } }, (q.예상오답 ?? []).join('\n'));

      const qtyTable = q.유형 === '응답형' ? null : el('table', { class: 'ew-table' },
        el('tr', {}, el('th', {}, 'id'), el('th', {}, t('exam.rubric.desc')), el('th', {}, t('exam.rubric.answer')), el('th', {}, t('exam.rubric.allow')),
          q.유형 === '문장형' ? el('th', {}, t('exam.rubric.keywords')) : null,
          q.유형 === '논술형' ? el('th', {}, t('exam.rubric.kind')) : null,
          el('th', {}, t('exam.rubric.points')), el('th', {})),
        ...q.정량단위.map((u, ui) => {
          const idIn = el('input', { value: u.id, class: 'ew-id', disabled: busy, oninput: () => { u.id = idIn.value.trim(); persist(); } });
          const dIn = el('input', { value: u.설명, disabled: busy, oninput: () => { u.설명 = dIn.value; persist(); } });
          const aIn = el('input', { value: u.정답, disabled: busy, oninput: () => { u.정답 = aIn.value; persist(); } });
          const alIn = el('input', { value: (u.허용 ?? []).join(', '), disabled: busy, oninput: () => { const xs = splitComma(alIn.value); u.허용 = xs.length ? xs : undefined; persist(); } });
          const kwIn = q.유형 === '문장형' ? el('input', { value: (u.핵심 ?? []).join(', '), disabled: busy, oninput: (e: Event) => { const xs = splitComma((e.target as HTMLInputElement).value); u.핵심 = xs.length ? xs : undefined; persist(); } }) : null;
          const kSel = q.유형 === '논술형' ? el('select', { disabled: busy, onchange: (e: Event) => { u.종류 = (e.target as HTMLSelectElement).value as '인용' | '용어'; persist(); } },
            el('option', { value: '인용', selected: u.종류 === '인용' }, t('exam.rubric.quote')),
            el('option', { value: '용어', selected: u.종류 !== '인용' }, t('exam.rubric.term'))) : null;
          const ptIn = el('input', { type: 'number', step: '0.5', min: '0.5', max: '100', class: 'ew-num', value: String(u.배점 ?? 1), disabled: busy, oninput: () => { u.배점 = Number(ptIn.value) || 1; persist(); } });
          return el('tr', {}, el('td', {}, idIn), el('td', {}, dIn), el('td', {}, aIn), el('td', {}, alIn),
            kwIn ? el('td', {}, kwIn) : null, kSel ? el('td', {}, kSel) : null,
            el('td', {}, ptIn),
            el('td', {}, el('button', { class: 'small', disabled: busy, onclick: () => { q.정량단위.splice(ui, 1); persist(); render(); } }, '×')));
        }));

      const qualTable = q.유형 !== '응답형' ? null : el('table', { class: 'ew-table' },
        el('tr', {}, el('th', {}, 'id'), el('th', {}, t('exam.rubric.desc')), el('th', {}, t('exam.rubric.points')), el('th', {})),
        ...q.정성단위.map((u, ui) => {
          const idIn = el('input', { value: u.id, class: 'ew-id', disabled: busy, oninput: () => { u.id = idIn.value.trim(); persist(); } });
          const dIn = el('input', { value: u.설명, disabled: busy, oninput: () => { u.설명 = dIn.value; persist(); } });
          const ptIn = el('input', { type: 'number', step: '0.5', min: '0.5', max: '100', class: 'ew-num', value: String(u.배점 ?? 1), disabled: busy, oninput: () => { u.배점 = Number(ptIn.value) || 1; persist(); } });
          return el('tr', {}, el('td', {}, idIn), el('td', {}, dIn), el('td', {}, ptIn),
            el('td', {}, el('button', { class: 'small', disabled: busy, onclick: () => { q.정성단위.splice(ui, 1); persist(); render(); } }, '×')));
        }));

      const samplesBox = q.예시답안?.length ? el('div', { class: 'ew-samples' },
        el('strong', {}, t('exam.rubric.samples')),
        ...q.예시답안.map(a => {
          const sIn = el('input', { type: 'number', step: '0.5', min: '0', max: '100', class: 'ew-num', value: String(a.점수), disabled: busy, oninput: () => { a.점수 = Number(sIn.value) || 0; persist(); } });
          const aIn = el('textarea', { rows: '2', disabled: busy, oninput: () => { a.답안 = aIn.value; persist(); } }, a.답안);
          const eIn = el('input', { value: a.해설, disabled: busy, oninput: () => { a.해설 = eIn.value; persist(); } });
          return el('div', { class: 'ew-sample' },
            el('div', { class: 'row' }, el('span', { class: 'band info' }, `${a.수준}`), el('label', { class: 'ew-inline' }, t('exam.rubric.score'), sIn), eIn),
            aIn);
        })) : null;

      return el('div', { class: 'card ew-card' },
        el('div', { class: 'row' },
          el('strong', {}, `${q.번호}번 (${t(`unit.${q.유형}` as Parameters<typeof t>[0])} · K-DOT ${q.kdot} · ${itemPoints(q)}${t('exam.ptUnit')})`),
          el('span', { class: 'muted' }, q.발문.length > 60 ? `${q.발문.slice(0, 60)}…` : q.발문),
          el('span', { class: 'rb-gap' }),
          el('button', {
            class: 'small', disabled: busy,
            onclick: () => {
              if (q.유형 === '응답형') q.정성단위.push({ id: `E${q.번호}`, 문항: q.번호, 설명: '', 배점: 1 });
              else q.정량단위.push({ id: `${q.번호}-${q.정량단위.length + 1}`, 문항: q.번호, 설명: '', 정답: '', 배점: 1, 유형: q.유형, ...(q.유형 === '논술형' ? { 종류: '용어' as const } : {}) });
              persist(); render();
            },
          }, t('exam.rubric.addUnit'))),
        el('div', { class: 'ew-grid-2' }, el('label', {}, t('exam.rubric.intent'), intentIn), el('label', {}, t('exam.rubric.mistakes'), mistIn)),
        qtyTable, qualTable, samplesBox);
    });

    const auditBox = auditResult ? el('div', { class: 'card ew-card' },
      el('strong', {}, t('exam.audit.title')),
      el('div', {}, auditResult.요약),
      ...(auditResult.항목.length ? auditResult.항목.map(f => el('div', { class: `band ${f.심각도 === '경고' ? 'warn' : 'info'}` },
        el('div', { class: 'row' },
          el('strong', {}, `${f.문항 ? `${f.문항}번` : t('exam.audit.all')} · ${f.분류} (${f.심각도})`),
          el('span', { class: 'rb-gap' }),
          el('button', {
            class: 'small', disabled: busy,
            onclick: () => { reviseInputVal = `${f.문항 ? `${f.문항}번: ` : ''}${f.수정제안}`; void runStage('rubric', true); },
          }, t('exam.audit.apply'))),
        el('div', {}, f.내용),
        el('div', { class: 'muted' }, `${t('exam.audit.suggest')}: ${f.수정제안}`)))
        : [el('div', { class: 'muted' }, t('exam.audit.none'))])) : null;

    const variantPreview = pendingVariant ? el('div', { class: 'card ew-card' },
      el('div', { class: 'row' },
        el('strong', {}, t('exam.variant.preview', { name: pendingVariant.이름 })),
        el('span', { class: 'rb-gap' }),
        el('button', {
          class: 'small primary', disabled: busy,
          onclick: () => {
            const v = pendingVariant!;
            const existing = draft.doc.변형버전 ?? [];
            const unique = existing.some(x => x.이름 === v.이름) ? `${v.이름} (${existing.length + 1})` : v.이름;
            draft.doc.변형버전 = [...existing, { 이름: unique, 문항: v.문항 }];
            pendingVariant = null; persist(); setStatus(t('exam.variant.saved', { name: unique })); render();
          },
        }, t('exam.variant.keep')),
        el('button', {
          class: 'small', disabled: busy,
          onclick: () => {
            if (!confirm(t('exam.variant.replaceConfirm'))) return;
            draft.doc.문항 = pendingVariant!.문항;
            pendingVariant = null; persist(); render();
          },
        }, t('exam.variant.replace')),
        el('button', { class: 'small', disabled: busy, onclick: () => { pendingVariant = null; render(); } }, t('region.batch.close'))),
      el('ul', { class: 'ew-list' }, ...pendingVariant.설명.map(s => el('li', {}, s))),
      ...pendingVariant.문항.map(q => el('div', { class: 'ew-sample' },
        el('strong', {}, `${q.번호}번 (${t(`unit.${q.유형}` as Parameters<typeof t>[0])} · K-DOT ${q.kdot} · ${q.난이도} · ${itemPoints(q)}${t('exam.ptUnit')})`),
        el('div', {}, q.발문)))) : null;

    const storedVariants = draft.doc.변형버전?.length ? el('div', { class: 'row' },
      el('span', { class: 'muted' }, t('exam.variant.stored')),
      ...draft.doc.변형버전.map((v, vi) => el('span', { class: 'band info' }, v.이름, ' ',
        el('button', {
          class: 'small', disabled: busy,
          onclick: () => {
            draft.doc.변형버전 = draft.doc.변형버전!.filter((_, j) => j !== vi);
            if (!draft.doc.변형버전.length) delete draft.doc.변형버전;
            if (exportOpts.변형 === v.이름) delete exportOpts.변형;
            persist(); render();
          },
        }, '×')))) : null;

    const kindSel = el('select', { disabled: busy, onchange: () => { exportOpts.종류 = kindSel.value as ExamExportKind; render(); } },
      el('option', { value: 'combined', selected: exportOpts.종류 === 'combined' }, t('exam.export.combined')),
      el('option', { value: 'split', selected: exportOpts.종류 === 'split' }, t('exam.export.split')),
      el('option', { value: 'teacher', selected: exportOpts.종류 === 'teacher' }, t('exam.export.teacher')));
    const fmtSel = el('select', { disabled: busy, onchange: () => { exportOpts.형식 = fmtSel.value === 'hwpx' ? 'hwpx' : 'pdf'; } },
      el('option', { value: 'pdf', selected: exportOpts.형식 === 'pdf' }, 'PDF'),
      el('option', { value: 'hwpx', selected: exportOpts.형식 === 'hwpx' }, 'HWPX'));
    const verSel = draft.doc.변형버전?.length ? el('select', { disabled: busy, onchange: (e: Event) => { exportOpts.변형 = (e.target as HTMLSelectElement).value || undefined; } },
      el('option', { value: '', selected: !exportOpts.변형 }, t('exam.export.original')),
      ...draft.doc.변형버전.map(v => el('option', { value: v.이름, selected: exportOpts.변형 === v.이름 }, v.이름))) : null;
    const nameCb = exportOpts.종류 !== 'teacher' ? el('label', { class: 'ew-inline' },
      el('input', { type: 'checkbox', checked: exportOpts.이름칸, disabled: busy, onchange: (e: Event) => { exportOpts.이름칸 = (e.target as HTMLInputElement).checked; } }),
      t('exam.export.nameBox')) : null;
    const exportBar = el('div', { class: 'card ew-card' },
      el('strong', {}, t('exam.export.title')),
      el('div', { class: 'row' }, kindSel, fmtSel, verSel, nameCb,
        el('button', { class: 'primary', disabled: busy, onclick: () => void runExport() }, t('exam.export.btn')),
        el('button', {
          disabled: busy,
          onclick: () => {
            try {
              const doc = parseExamDoc(draft.doc, '온라인 시험 링크');
              openOnlineLinkDialog(ctx, { doc, variant: exportOpts.변형 });
            } catch (e) { setStatus((e as Error).message, true); }
          },
        }, t('online.link.openBtn'))),
      exportedFile ? el('div', { class: 'row' }, el('span', { class: 'path' }, exportedFile),
        el('button', { class: 'small', onclick: () => api.revealPath(exportedFile!).catch(e => showError(e.message)) }, t('common.reveal'))) : null);

    return el('div', { class: 'ew-section' },
      el('div', { class: 'row' },
        el('button', { class: 'primary', disabled: busy, onclick: () => void runStage('rubric', false) }, t('exam.rubric.generateBtn')),
        el('button', { class: 'small', disabled: busy, onclick: () => void runAudit() }, t('exam.audit.btn')),
        el('button', { class: 'small', disabled: busy, onclick: () => void runVariant('동형') }, t('exam.variant.parallel')),
        el('button', { class: 'small', disabled: busy, onclick: () => void runVariant('쉬움') }, t('exam.variant.easier')),
        el('button', { class: 'small', disabled: busy, onclick: () => void runVariant('어려움') }, t('exam.variant.harder')),
        el('button', { class: 'small', disabled: busy, onclick: () => render() }, t('exam.rubric.recheck'))),
      warnings.length
        ? el('div', { class: 'band warn' }, el('strong', {}, t('exam.ruleWarnings', { n: warnings.length })), el('ul', { class: 'ew-list' }, ...warnings.map(w => el('li', {}, w))))
        : el('div', { class: 'band info' }, t('exam.ruleOk')),
      auditBox,
      storedVariants,
      variantPreview,
      ...cards,
      revisePanel('rubric', t('exam.rubric.revisePlaceholder')),
      exportBar,
      el('div', { class: 'row ew-nav' },
        el('button', { disabled: busy, onclick: () => goStep(2) }, t('exam.prev')),
        el('span', { class: 'rb-gap' }),
        el('button', { class: 'primary', disabled: busy, onclick: () => void createSet() }, t('exam.createSet'))));
  }

  function render(): void {
    renderSteps();
    clear(body);
    put(body, draft.step === 0 ? renderStep0() : draft.step === 1 ? renderStep1() : draft.step === 2 ? renderStep2() : renderStep3());
    if (statusMsg) setStatus(statusMsg, statusError);
  }

  document.body.append(dlg);
  dlg.showModal();
  render();
}
