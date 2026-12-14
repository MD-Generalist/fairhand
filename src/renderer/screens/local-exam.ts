import type { LocalRoomMode, LocalRoomState, SetData, StopLocalRoomResult } from '../../shared/ipc.js';
import type { Ctx } from '../app.js';
import { api } from '../lib/api.js';
import { clear, el, put } from '../lib/el.js';
import { t } from '../lib/i18n.js';

export interface LocalExamDialogOptions {
  defaultMode?: LocalRoomMode;
  onStopped?: () => Promise<void>;
}

/** 교사 PC 내장 로컬 시험실 감독 창 (같은 Wi-Fi 실시간 응시·현황판·결과 공개) */
export function openLocalExamDialog(ctx: Ctx, data: SetData, opts: LocalExamDialogOptions = {}): void {
  const { showInfo, showError } = ctx;
  let busy = false;
  let state: LocalRoomState | null = null;
  let mode: LocalRoomMode = opts.defaultMode ?? 'exam';
  let nameRequired = true;
  let waitBeforeStart = true;
  let onlyVerifiedFeedback = true;
  let stopResult: StopLocalRoomResult | null = null;
  let statusMsg = '';
  let statusErr = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const body = el('div', { class: 'online-body' });
  const statusEl = el('div', { class: 'ew-status' });
  const closeBtn = el('button', { onclick: () => dlg.close() }, t('region.batch.close'));
  const dlg = el('dialog', { class: 'modal online-dialog local-dialog', 'aria-label': t('local.title') },
    el('div', { class: 'row' }, el('h3', {}, t('local.title')), el('span', { class: 'rb-gap' }), closeBtn),
    body,
    el('div', { class: 'row ew-foot' }, statusEl));

  function stopPolling(): void {
    if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
  }
  function startPolling(): void {
    stopPolling();
    pollTimer = setInterval(() => {
      if (busy || !dlg.open) return;
      void api.localExamState().then(s => {
        state = s;
        if (!s) stopPolling();
        render();
      }).catch(() => undefined);
    }, 2000);
  }

  dlg.addEventListener('close', () => { stopPolling(); dlg.remove(); });
  dlg.addEventListener('cancel', e => { if (busy) e.preventDefault(); });

  function setStatus(msg: string, isErr = false): void {
    statusMsg = msg; statusErr = isErr;
    statusEl.textContent = msg;
    statusEl.className = `ew-status${isErr ? ' error' : ''}`;
  }

  async function startRoom(): Promise<void> {
    if (busy) return;
    busy = true; closeBtn.disabled = true; setStatus(t('local.starting')); render();
    try {
      stopResult = null;
      state = await api.localExamStart(data.폴더, {
        mode,
        nameRequired,
        waitBeforeStart: mode === 'exam' ? waitBeforeStart : false,
        onlyVerifiedFeedback,
      });
      setStatus(t('local.started', { code: state.code }));
      startPolling();
    } catch (e) { setStatus((e as Error).message, true); }
    finally { busy = false; closeBtn.disabled = false; render(); }
  }

  async function changePhase(next: 'open' | 'closed'): Promise<void> {
    if (busy || !state) return;
    if (next === 'closed' && !confirm(t('local.closePhaseConfirm'))) return;
    busy = true; render();
    try {
      state = await api.localExamPhase(next);
      setStatus(t(next === 'open' ? 'local.phaseOpened' : 'local.phaseClosed'));
    } catch (e) { setStatus((e as Error).message, true); }
    finally { busy = false; render(); }
  }

  async function allowResubmit(studentKey: string): Promise<void> {
    if (busy || !state) return;
    busy = true; render();
    try {
      state = await api.localExamAllowResubmit(studentKey);
      setStatus(t('local.resubmitAllowed', { who: studentKey }));
    } catch (e) { setStatus((e as Error).message, true); }
    finally { busy = false; render(); }
  }

  async function changeIp(ip: string): Promise<void> {
    if (busy || !state) return;
    busy = true; render();
    try { state = await api.localExamSelectIp(ip); }
    catch (e) { setStatus((e as Error).message, true); }
    finally { busy = false; render(); }
  }

  async function stopRoom(): Promise<void> {
    if (busy || !state) return;
    if (state.mode === 'exam' && state.phase !== 'closed' && !confirm(t('local.stopConfirm'))) return;
    busy = true; closeBtn.disabled = true; stopPolling(); setStatus(t('local.stopping')); render();
    try {
      const res = await api.localExamStop();
      state = null;
      stopResult = res;
      if (res.엑셀오류) showError(t('common.excelFailed', { error: res.엑셀오류 }));
      else showInfo(t('local.stopped', { n: res.savedCount }));
      setStatus(t('local.stopped', { n: res.savedCount }));
      if (opts.onStopped) await opts.onStopped();
    } catch (e) { setStatus((e as Error).message, true); }
    finally { busy = false; closeBtn.disabled = false; render(); }
  }

  async function copyUrl(): Promise<void> {
    if (!state) return;
    try {
      await navigator.clipboard.writeText(state.url);
      setStatus(t('local.copied'));
      showInfo(t('local.copied'));
    } catch (e) { setStatus((e as Error).message, true); }
  }

  function renderSetup(): HTMLElement {
    const modeSel = el('div', { class: 'row' },
      el('label', { class: 'ew-inline' },
        el('input', { type: 'radio', name: 'local-mode', checked: mode === 'exam', disabled: busy, onchange: () => { mode = 'exam'; render(); } }),
        t('local.mode.exam')),
      el('label', { class: 'ew-inline' },
        el('input', { type: 'radio', name: 'local-mode', checked: mode === 'feedback', disabled: busy, onchange: () => { mode = 'feedback'; render(); } }),
        t('local.mode.feedback')));

    const optsBox = mode === 'exam'
      ? el('div', { class: 'row' },
        el('label', { class: 'ew-inline' },
          el('input', { type: 'checkbox', checked: nameRequired, disabled: busy, onchange: (e: Event) => { nameRequired = (e.target as HTMLInputElement).checked; } }),
          t('online.link.nameRequired')),
        el('label', { class: 'ew-inline' },
          el('input', { type: 'checkbox', checked: waitBeforeStart, disabled: busy, onchange: (e: Event) => { waitBeforeStart = (e.target as HTMLInputElement).checked; } }),
          t('local.opt.wait')))
      : el('div', { class: 'row' },
        el('label', { class: 'ew-inline' },
          el('input', { type: 'checkbox', checked: onlyVerifiedFeedback, disabled: busy, onchange: (e: Event) => { onlyVerifiedFeedback = (e.target as HTMLInputElement).checked; } }),
          t('local.opt.onlyVerified')));

    return el('div', { class: 'card ew-card' },
      el('div', { class: 'muted' }, t('local.help')),
      modeSel,
      optsBox,
      mode === 'feedback' && !data.transcripts.length
        ? el('div', { class: 'band warn' }, t('local.feedbackNoData'))
        : null,
      el('div', { class: 'row' },
        el('button', {
          class: 'primary',
          disabled: busy || (mode === 'feedback' && !data.transcripts.length),
          onclick: () => void startRoom(),
        }, t(mode === 'exam' ? 'local.openExam' : 'local.openFeedback'))));
  }

  function renderActive(s: LocalRoomState): HTMLElement {
    const ipPicker = s.ips.length > 1
      ? el('label', { class: 'ew-inline' }, t('local.ipSelect'),
        el('select', { disabled: busy, onchange: (e: Event) => void changeIp((e.target as HTMLSelectElement).value) },
          ...s.ips.map(ip => el('option', { value: ip, selected: ip === s.selectedIp }, ip))))
      : null;

    const diagBand = s.diagPings > 0
      ? el('div', { class: 'band info' }, t('local.diagOk', { n: s.diagPings }))
      : el('div', { class: 'band warn' }, t('local.diagPending'));

    const connCard = el('div', { class: 'card ew-card' },
      el('div', { class: 'local-qr-grid' },
        el('img', { class: 'local-qr', src: s.qrDataUrl, alt: 'QR', width: '180', height: '180' }),
        el('div', { class: 'local-conn-info' },
          el('div', { class: 'row' },
            el('strong', {}, t(s.mode === 'exam' ? 'local.mode.exam' : 'local.mode.feedback')),
            el('span', { class: `band ${s.phase === 'open' ? 'info' : 'warn'}` }, t(`local.phase.${s.phase}` as Parameters<typeof t>[0]))),
          el('div', { class: 'row' },
            el('span', { class: 'muted' }, t('local.codeLabel')),
            el('span', { class: 'local-code' }, s.code)),
          ipPicker,
          el('div', { class: 'row' },
            el('span', { class: 'path' }, s.url),
            el('button', { class: 'small', onclick: () => void copyUrl() }, t('local.copyUrl'))),
          diagBand)),
      el('div', { class: 'row' },
        s.mode === 'exam' && s.phase === 'waiting'
          ? el('button', { class: 'primary', disabled: busy, onclick: () => void changePhase('open') }, t('local.startAll'))
          : null,
        s.mode === 'exam' && s.phase === 'open'
          ? el('button', { disabled: busy, onclick: () => void changePhase('closed') }, t('local.closeAll'))
          : null,
        s.mode === 'exam' && s.phase === 'closed'
          ? el('button', { disabled: busy, onclick: () => void changePhase('open') }, t('local.reopen'))
          : null,
        el('span', { class: 'rb-gap' }),
        el('button', { class: 'danger', disabled: busy, onclick: () => void stopRoom() }, t('local.stopRoom'))));

    const joined = s.students.length;
    const writing = s.students.filter(x => x.status === 'writing').length;
    const submitted = s.students.filter(x => x.status === 'submitted').length;
    const summaryText = s.mode === 'exam'
      ? t('local.statsExam', { joined, writing, submitted })
      : t('local.statsFeedback', { viewed: submitted });

    const table = s.students.length
      ? el('div', { class: 'online-table-wrap' },
        el('table', { class: 'ew-table' },
          el('tr', {},
            el('th', {}, t('local.col.student')),
            el('th', {}, t('local.col.status')),
            s.mode === 'exam' ? el('th', {}, t('local.col.progress')) : null,
            s.mode === 'exam' ? el('th', {}, t('local.col.blur')) : null,
            el('th', {}, t('local.col.time')),
            s.mode === 'exam' ? el('th', {}, '') : null),
          ...s.students.map(st => el('tr', {},
            el('td', {}, `${st.grade}-${st.class}-${st.number}${st.name ? ` ${st.name}` : ''}`),
            el('td', {}, t(s.mode === 'feedback' ? 'local.status.viewed' : `local.status.${st.status}` as Parameters<typeof t>[0])),
            s.mode === 'exam' ? el('td', {}, `${st.answeredCount}/${st.totalItems}`) : null,
            s.mode === 'exam' ? el('td', { class: st.blurCount > 0 ? 'local-blur-warn' : '' }, st.blurCount > 0 ? `${st.blurCount}` : '-') : null,
            el('td', {}, (st.submittedAt ?? st.lastSeen).slice(11, 19)),
            s.mode === 'exam' ? el('td', {}, st.status === 'submitted'
              ? el('button', { class: 'small', disabled: busy || st.allowResubmit, onclick: () => void allowResubmit(st.key) },
                t(st.allowResubmit ? 'local.resubmitPending' : 'local.allowResubmit'))
              : null) : null))))
      : el('div', { class: 'muted' }, t('local.noStudents'));

    const dashCard = el('div', { class: 'card ew-card' },
      el('div', { class: 'row' }, el('strong', {}, t('local.dashboard')), el('span', { class: 'muted' }, summaryText)),
      table);

    return el('div', { class: 'ew-section' }, connCard, dashCard);
  }

  function render(): void {
    clear(body);
    const resCard = stopResult ? el('div', { class: 'card ew-card' },
      el('div', { class: 'band info' }, t('local.stopped', { n: stopResult.savedCount })),
      stopResult.엑셀 ? el('div', { class: 'row' }, el('span', { class: 'path' }, stopResult.엑셀),
        el('button', { class: 'small', onclick: () => api.revealPath(stopResult!.엑셀!).catch(e => showError(e.message)) }, t('common.reveal'))) : null) : null;
    put(body, state ? renderActive(state) : renderSetup(), resCard);
    if (statusMsg) setStatus(statusMsg, statusErr);
  }

  document.body.append(dlg);
  dlg.showModal();
  render();
  void api.localExamState().then(s => {
    if (!dlg.open) return;
    if (s) { state = s; startPolling(); render(); }
  }).catch(() => undefined);
}
