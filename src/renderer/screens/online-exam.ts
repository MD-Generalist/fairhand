import type { ExamDoc } from '../../core/exam.js';
import { essayQuestions } from '../../core/key.js';
import type { OnlineFormConfig } from '../../core/online-exam.js';
import { isGoogleFormPublicUrl } from '../../shared/online-url.js';
import type { OnlineColumnMap } from '../../core/online-import.js';
import type { OnlineImportPreviewView, OnlineImportResultView, OnlineLinkView, SetData } from '../../shared/ipc.js';
import type { Ctx } from '../app.js';
import { api } from '../lib/api.js';
import { clear, el, put } from '../lib/el.js';
import { t } from '../lib/i18n.js';

export interface OnlineLinkSource {
  폴더?: string;
  doc?: ExamDoc;
  variant?: string;
}

/** GitHub Pages 학생용 온라인 시험 링크 만들기 창 (구글 설문지 1회 자동 연결 포함) */
export function openOnlineLinkDialog(ctx: Ctx, source: OnlineLinkSource): void {
  const { store, showInfo } = ctx;
  let busy = false;
  let formCfg: OnlineFormConfig | null = store.state.settings.온라인폼 ?? null;
  let urlInputVal = formCfg?.formUrl ?? formCfg?.actionUrl ?? '';
  let waitingCopy = false;
  let lastTriedClip = '';
  let nameRequired = true;
  let customCode = '';
  let result: OnlineLinkView | null = null;
  let statusMsg = '';
  let statusErr = false;

  const body = el('div', { class: 'online-body' });
  const statusEl = el('div', { class: 'ew-status' });
  const closeBtn = el('button', { onclick: () => dlg.close() }, t('region.batch.close'));
  const dlg = el('dialog', { class: 'modal online-dialog', 'aria-label': t('online.link.title') },
    el('div', { class: 'row' }, el('h3', {}, t('online.link.title')), el('span', { class: 'rb-gap' }), closeBtn),
    body,
    el('div', { class: 'row ew-foot' }, statusEl));

  const onWindowFocus = () => {
    if (busy || !dlg.open || (!waitingCopy && formCfg)) return;
    void navigator.clipboard.readText().then(raw => {
      const clip = raw.trim();
      if (!clip || clip === lastTriedClip || clip === formCfg?.formUrl || !isGoogleFormPublicUrl(clip)) return;
      lastTriedClip = clip;
      urlInputVal = clip;
      void connectForm(true);
    }).catch(() => undefined);
  };
  window.addEventListener('focus', onWindowFocus);
  dlg.addEventListener('close', () => { window.removeEventListener('focus', onWindowFocus); dlg.remove(); });
  dlg.addEventListener('cancel', e => { if (busy) e.preventDefault(); });

  function setStatus(msg: string, isErr = false): void {
    statusMsg = msg; statusErr = isErr;
    statusEl.textContent = msg;
    statusEl.className = `ew-status${isErr ? ' error' : ''}`;
  }

  async function openTemplate(): Promise<void> {
    if (busy) return;
    try {
      await api.openExternal('onlineFormTemplate');
      waitingCopy = true;
      setStatus(t('online.form.templateOpened'));
      render();
    } catch (e) { setStatus((e as Error).message, true); }
  }

  async function connectForm(fromClipboard = false): Promise<void> {
    if (busy) return;
    if (!urlInputVal.trim()) { setStatus(t('online.form.urlEmpty'), true); return; }
    busy = true; closeBtn.disabled = true; setStatus(t(fromClipboard ? 'online.form.autoConnecting' : 'online.form.connecting')); render();
    try {
      const cfg = await api.inspectOnlineForm(urlInputVal.trim());
      const saved = await api.saveSettings({ 온라인폼: cfg });
      store.update({ settings: saved });
      formCfg = cfg;
      waitingCopy = false;
      result = null;
      setStatus(t(fromClipboard ? 'online.form.autoConnected' : 'online.form.connected'));
      if (fromClipboard) showInfo(t('online.form.autoConnected'));
    } catch (e) { setStatus((e as Error).message, true); }
    finally { busy = false; closeBtn.disabled = false; render(); }
  }

  async function disconnectForm(): Promise<void> {
    if (busy) return;
    busy = true; closeBtn.disabled = true; render();
    try {
      const saved = await api.saveSettings({ 온라인폼: null });
      store.update({ settings: saved });
      formCfg = null;
      urlInputVal = '';
      result = null;
      setStatus(t('online.form.disconnected'));
    } catch (e) { setStatus((e as Error).message, true); }
    finally { busy = false; closeBtn.disabled = false; render(); }
  }

  async function generateLink(): Promise<void> {
    if (busy) return;
    busy = true; closeBtn.disabled = true; setStatus(t('online.link.building')); render();
    try {
      result = await api.buildOnlineLink({
        ...source,
        nameRequired,
        form: formCfg,
        code: customCode.trim() || undefined,
      });
      setStatus(t('online.link.ready', { code: result.code }));
    } catch (e) { setStatus((e as Error).message, true); }
    finally { busy = false; closeBtn.disabled = false; render(); }
  }

  async function copyUrl(): Promise<void> {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.url);
      setStatus(t('online.link.copied'));
      showInfo(t('online.link.copied'));
    } catch (e) { setStatus((e as Error).message, true); }
  }

  function render(): void {
    clear(body);
    const urlIn = el('input', {
      type: 'url', value: urlInputVal, disabled: busy,
      placeholder: t('online.form.placeholder'),
      oninput: (e: Event) => { urlInputVal = (e.target as HTMLInputElement).value; },
    });
    const formCard = el('div', { class: 'card ew-card' },
      el('strong', {}, t('online.form.title')),
      el('div', { class: 'muted' }, t('online.form.help')),
      formCfg
        ? el('div', { class: 'band info' },
          el('div', {}, el('strong', {}, t('online.form.statusConnected'))),
          el('div', { class: 'path' }, `${formCfg.actionUrl} (${formCfg.examCodeEntry}, ${formCfg.studentEntry}, ${formCfg.payloadEntry})`),
          el('div', { class: 'row' }, el('button', { class: 'small', disabled: busy, onclick: () => void disconnectForm() }, t('online.form.disconnect'))))
        : el('div', { class: 'band warn' }, t('online.form.notConnected')),
      el('div', { class: 'row' },
        el('button', { class: formCfg ? '' : 'primary', disabled: busy, onclick: () => void openTemplate() }, t('online.form.createTemplate')),
        el('span', { class: 'muted' }, t('online.form.templateHint'))),
      waitingCopy ? el('div', { class: 'band info' }, t('online.form.templateOpened')) : null,
      el('div', { class: 'row' }, urlIn,
        el('button', { disabled: busy, onclick: () => void connectForm(false) }, t('online.form.connect'))),
      el('details', {},
        el('summary', {}, t('online.form.guideTitle')),
        el('ol', { class: 'ew-list' },
          el('li', {}, t('online.form.guide1')),
          el('li', {}, t('online.form.guide2')),
          el('li', {}, t('online.form.guide3')))));

    const codeIn = el('input', {
      type: 'text', value: customCode, disabled: busy,
      placeholder: t('online.link.codePlaceholder'),
      oninput: (e: Event) => { customCode = (e.target as HTMLInputElement).value; },
    });
    const nameCb = el('label', { class: 'ew-inline' },
      el('input', {
        type: 'checkbox', checked: nameRequired, disabled: busy,
        onchange: (e: Event) => { nameRequired = (e.target as HTMLInputElement).checked; },
      }),
      t('online.link.nameRequired'));

    const resBox = result ? el('div', { class: 'card ew-card' },
      el('div', { class: 'row' },
        el('strong', {}, t('online.link.resultTitle', { code: result.code })),
        el('span', { class: `band ${result.qrOk ? 'info' : 'warn'}` },
          t(result.qrOk ? 'online.link.sizeOk' : 'online.link.sizeLong', { n: result.bytes }))),
      el('textarea', { rows: 3, readonly: true, value: result.url, class: 'online-url' }),
      el('div', { class: 'row' },
        el('button', { class: 'primary', onclick: () => void copyUrl() }, t('online.link.copy')),
        el('span', { class: 'muted' }, t('online.link.shareHint')))) : null;

    const buildCard = el('div', { class: 'card ew-card' },
      el('strong', {}, t('online.link.optionsTitle')),
      el('div', { class: 'row' }, nameCb, el('label', { class: 'ew-inline' }, t('online.link.codeLabel'), codeIn)),
      el('div', { class: 'row' },
        el('button', { class: 'primary', disabled: busy, onclick: () => void generateLink() }, t('online.link.build'))));

    put(body, formCard, buildCard, resBox);
    if (statusMsg) setStatus(statusMsg, statusErr);
  }

  document.body.append(dlg);
  dlg.showModal();
  render();
}

/** 온라인 응답 파일(구글 시트 XLSX/CSV 또는 학생 JSON) 가져오기 창 */
export function openOnlineImportDialog(ctx: Ctx, data: SetData, onImported: () => Promise<void>): void {
  const { showInfo, showError } = ctx;
  let busy = false;
  let filePath: string | null = null;
  let preview: OnlineImportPreviewView | null = null;
  let map: OnlineColumnMap = { answers: {} };
  let manualMode = false;
  let codeFilter = '';
  let result: OnlineImportResultView | null = null;
  let statusMsg = '';
  let statusErr = false;

  const body = el('div', { class: 'online-body' });
  const statusEl = el('div', { class: 'ew-status' });
  const closeBtn = el('button', { onclick: () => dlg.close() }, t('region.batch.close'));
  const dlg = el('dialog', { class: 'modal online-dialog', 'aria-label': t('online.import.title') },
    el('div', { class: 'row' }, el('h3', {}, t('online.import.title')), el('span', { class: 'rb-gap' }), closeBtn),
    body,
    el('div', { class: 'row ew-foot' }, statusEl));

  dlg.addEventListener('close', () => dlg.remove());
  dlg.addEventListener('cancel', e => { if (busy) e.preventDefault(); });

  function setStatus(msg: string, isErr = false): void {
    statusMsg = msg; statusErr = isErr;
    statusEl.textContent = msg;
    statusEl.className = `ew-status${isErr ? ' error' : ''}`;
  }

  async function pickFile(): Promise<void> {
    if (busy) return;
    try {
      const p = await api.pickFile('online');
      if (!p) return;
      busy = true; closeBtn.disabled = true; setStatus(t('online.import.reading')); render();
      const pv = await api.previewOnlineImport(data.폴더, p);
      filePath = p;
      preview = pv;
      map = structuredClone(pv.guessedMap);
      manualMode = map.payloadCol === undefined;
      codeFilter = pv.examCodes.length === 1 ? pv.examCodes[0]! : '';
      result = null;
      setStatus(t('online.import.previewReady', { n: pv.totalRows }));
    } catch (e) { setStatus((e as Error).message, true); }
    finally { busy = false; closeBtn.disabled = false; render(); }
  }

  async function commit(): Promise<void> {
    if (busy || !filePath || !preview) return;
    const effectiveMap: OnlineColumnMap = manualMode ? { ...map, payloadCol: undefined } : map;
    busy = true; closeBtn.disabled = true; setStatus(t('online.import.importing')); render();
    try {
      const res = await api.commitOnlineImport(data.폴더, filePath, effectiveMap, codeFilter || undefined);
      result = res;
      if (res.엑셀오류) showError(t('common.excelFailed', { error: res.엑셀오류 }));
      else showInfo(t('online.import.done', { added: res.추가, skipped: res.건너뜀 }));
      setStatus(t('online.import.done', { added: res.추가, skipped: res.건너뜀 }));
      await onImported();
    } catch (e) { setStatus((e as Error).message, true); }
    finally { busy = false; closeBtn.disabled = false; render(); }
  }

  function colSelect(current: number | undefined, onChange: (idx: number | undefined) => void): HTMLSelectElement {
    const headers = preview?.headers ?? [];
    const sel = el('select', {
      disabled: busy,
      onchange: () => onChange(sel.value === '' ? undefined : Number(sel.value)),
    },
      el('option', { value: '', selected: current === undefined }, t('online.import.colNone')),
      ...headers.map((h, i) => el('option', { value: String(i), selected: current === i }, `${i + 1}. ${h || t('online.import.emptyHeader')}`)));
    return sel;
  }

  function render(): void {
    clear(body);
    const pickCard = el('div', { class: 'card ew-card' },
      el('div', { class: 'muted' }, t('online.import.help')),
      el('div', { class: 'row' },
        el('button', { class: filePath ? '' : 'primary', disabled: busy, onclick: () => void pickFile() }, t('online.import.pick')),
        filePath ? el('span', { class: 'path' }, filePath) : null));

    const pv = preview;
    const mapCard = pv ? (() => {
      const hasPayload = pv.guessedMap.payloadCol !== undefined;
      const filterRow = pv.examCodes.length ? el('div', { class: 'row' },
        el('label', { class: 'ew-inline' }, t('online.import.codeFilter'),
          el('select', {
            disabled: busy,
            onchange: (e: Event) => { codeFilter = (e.target as HTMLSelectElement).value; },
          },
            el('option', { value: '', selected: !codeFilter }, t('online.import.codeAll')),
            ...pv.examCodes.map(c => el('option', { value: c, selected: codeFilter === c }, c))))) : null;

      const modeToggle = hasPayload ? el('div', { class: 'row' },
        el('span', { class: 'band info' }, t('online.import.autoDetected', { col: pv.headers[pv.guessedMap.payloadCol!] ?? '' })),
        el('button', { class: 'small', disabled: busy, onclick: () => { manualMode = !manualMode; render(); } },
          t(manualMode ? 'online.import.useAuto' : 'online.import.useManual'))) : null;

      const essayQs = essayQuestions(data.key);
      const nonEssayQty = data.key.정량.filter(u => u.유형 !== '논술형');
      const manualBox = manualMode ? el('div', { class: 'ew-grid' },
        el('label', {}, t('online.import.colStudentId'), colSelect(map.studentIdCol, v => { map.studentIdCol = v; })),
        el('label', {}, t('online.import.colGrade'), colSelect(map.gradeCol, v => { map.gradeCol = v; })),
        el('label', {}, t('online.import.colClass'), colSelect(map.classCol, v => { map.classCol = v; })),
        el('label', {}, t('online.import.colNumber'), colSelect(map.numberCol, v => { map.numberCol = v; })),
        el('label', {}, t('online.import.colName'), colSelect(map.nameCol, v => { map.nameCol = v; })),
        ...essayQs.map(q => el('label', {}, t('online.import.colEssay', { q }), colSelect(map.answers[`essay:${q}`], v => {
          if (v === undefined) delete map.answers[`essay:${q}`]; else map.answers[`essay:${q}`] = v;
        }))),
        ...nonEssayQty.map(u => el('label', {}, `${u.id} (${u.설명})`, colSelect(map.answers[u.id], v => {
          if (v === undefined) delete map.answers[u.id]; else map.answers[u.id] = v;
        }))),
        ...data.key.정성.map(u => el('label', {}, `${u.id} (${u.설명})`, colSelect(map.answers[u.id], v => {
          if (v === undefined) delete map.answers[u.id]; else map.answers[u.id] = v;
        })))) : null;

      const sampleTable = pv.sampleRows.length ? el('div', { class: 'online-table-wrap' },
        el('table', { class: 'ew-table' },
          el('tr', {}, ...pv.headers.map(h => el('th', {}, h))),
          ...pv.sampleRows.map(row => el('tr', {}, ...pv.headers.map((_, ci) => {
            const cell = row[ci] ?? '';
            return el('td', { title: cell }, cell.length > 48 ? `${cell.slice(0, 48)}…` : cell);
          }))))) : null;

      return el('div', { class: 'card ew-card' },
        el('strong', {}, t('online.import.previewTitle', { n: pv.totalRows })),
        modeToggle,
        filterRow,
        manualBox,
        sampleTable,
        el('div', { class: 'row' },
          el('button', { class: 'primary', disabled: busy, onclick: () => void commit() }, t('online.import.commit'))));
    })() : null;

    const resCard = result ? el('div', { class: 'card ew-card' },
      el('div', { class: 'band info' }, t('online.import.done', { added: result.추가, skipped: result.건너뜀 })),
      result.경고.length ? el('ul', { class: 'ew-list' }, ...result.경고.slice(0, 10).map(w => el('li', {}, w))) : null,
      result.엑셀 ? el('div', { class: 'row' }, el('span', { class: 'path' }, result.엑셀),
        el('button', { class: 'small', onclick: () => api.revealPath(result!.엑셀!).catch(e => showError(e.message)) }, t('common.reveal'))) : null) : null;

    put(body, pickCard, mapCard, resCard);
    if (statusMsg) setStatus(statusMsg, statusErr);
  }

  document.body.append(dlg);
  dlg.showModal();
  render();
}
