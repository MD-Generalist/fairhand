/**
 * 교사 PC 내장 로컬 시험실(Phase 4)이 학생 브라우저에 내려주는 단일 HTML 앱.
 * 외부 CDN/의존성 0개(폐쇄망·교실 Wi-Fi 완전 독립).
 * - exam 모드: 입장코드·학번 입장 → 대기/일괄 시작 → 2단 응시(형광펜·메모·확대·전체화면·이탈 감지·자동 저장) → 즉시 제출·재제출
 * - feedback 모드: 입장코드·본인 학번/이름 인증 → 본인 채점 결과 및 교사 확인 AI 피드백 열람
 */
export function localExamHtml(): string {
  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>글눈 로컬 시험실</title>
<style>
  :root {
    --bg: #f6f8fb; --card: #ffffff; --ink: #1e2430; --muted: #5f6b7a;
    --line: #d9e1ec; --accent: #2563eb; --accent-soft: #eff6ff;
    --ok: #15803d; --ok-soft: #f0fdf4; --warn: #b45309; --warn-soft: #fffbeb;
    --bad: #b91c1c; --bad-soft: #fef2f2; --fs: 16px;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, 'Malgun Gothic', sans-serif; background: var(--bg); color: var(--ink); font-size: var(--fs); line-height: 1.65; }
  header { position: sticky; top: 0; z-index: 20; background: var(--card); border-bottom: 1px solid var(--line); padding: 10px 16px; display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  header h1 { margin: 0; font-size: 1.05rem; flex: 1 1 200px; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  button { font: inherit; font-size: 0.9rem; padding: 6px 12px; border-radius: 8px; border: 1px solid var(--line); background: var(--card); color: var(--ink); cursor: pointer; }
  button:hover:not(:disabled) { border-color: var(--accent); }
  button.primary { background: var(--accent); color: #fff; border-color: var(--accent); font-weight: 600; }
  button.active { background: #fef08a; border-color: #eab308; color: #713f12; font-weight: 600; }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  main { max-width: 1240px; margin: 0 auto; padding: 16px; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 16px; margin-bottom: 14px; }
  .band { padding: 10px 14px; border-radius: 10px; margin-bottom: 12px; font-size: 0.92rem; }
  .band.info { background: var(--accent-soft); color: #1e40af; border: 1px solid #bfdbfe; }
  .band.warn { background: var(--warn-soft); color: var(--warn); border: 1px solid #fde68a; }
  .band.ok { background: var(--ok-soft); color: var(--ok); border: 1px solid #bbf7d0; }
  .band.bad { background: var(--bad-soft); color: var(--bad); border: 1px solid #fecaca; }
  .join-box { max-width: 520px; margin: 28px auto; }
  .grid-in { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 10px; margin: 12px 0; }
  label.fld { display: flex; flex-direction: column; gap: 4px; font-size: 0.85rem; color: var(--muted); }
  input, select, textarea { font: inherit; color: var(--ink); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; background: #fff; }
  input:focus, select:focus, textarea:focus { outline: 2px solid #93c5fd; border-color: var(--accent); }
  .exam-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr); gap: 16px; align-items: start; }
  .exam-grid.single { grid-template-columns: minmax(0, 1fr); max-width: 820px; margin: 0 auto; }
  .passage-col { position: sticky; top: 68px; max-height: calc(100vh - 86px); overflow: auto; }
  .stim-body { white-space: pre-wrap; user-select: text; }
  .stim-body mark { background: #fef08a; padding: 0 2px; border-radius: 3px; cursor: pointer; }
  .stim-src { font-size: 0.82rem; color: var(--muted); margin-top: 8px; text-align: right; }
  .item-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
  .badge { font-size: 0.78rem; padding: 2px 8px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); font-weight: 600; }
  .prompt { white-space: pre-wrap; margin: 4px 0 8px; font-weight: 500; }
  .conds { margin: 0 0 10px; padding-left: 20px; font-size: 0.9rem; color: var(--muted); }
  textarea { width: 100%; resize: vertical; line-height: 1.6; }
  input.ans { width: 100%; }
  .meta-line { display: flex; justify-content: space-between; font-size: 0.82rem; color: var(--muted); margin-top: 4px; }
  .memo-box { position: fixed; right: 16px; bottom: 16px; width: min(340px, 90vw); z-index: 30; box-shadow: 0 10px 30px rgba(0,0,0,0.14); }
  .submit-bar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; }
  table { width: 100%; border-collapse: collapse; font-size: 0.92rem; }
  th, td { padding: 8px 10px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
  th { background: var(--bg); color: var(--muted); font-size: 0.84rem; }
  .v-O { color: var(--ok); font-weight: 700; }
  .v-X { color: var(--bad); font-weight: 700; }
  .fb-box { white-space: pre-wrap; background: var(--ok-soft); border: 1px solid #bbf7d0; border-radius: 10px; padding: 12px 14px; margin-top: 8px; }
  .hidden { display: none !important; }
  @media (max-width: 860px) {
    .exam-grid { grid-template-columns: 1fr; }
    .passage-col { position: static; max-height: none; }
  }
</style>
</head>
<body>
<header>
  <h1 id="examTitle">글눈 로컬 시험실</h1>
  <div class="toolbar hidden" id="examTools">
    <button type="button" id="hlBtn" title="지문에서 글자를 드래그해 형광펜 표시">형광펜</button>
    <button type="button" id="memoBtn">메모장</button>
    <button type="button" id="fsBtn">전체화면</button>
    <button type="button" id="fontMinus">A-</button>
    <button type="button" id="fontPlus">A+</button>
  </div>
</header>
<main>
  <div id="notice" class="band info hidden"></div>
  <div id="blurWarn" class="band warn hidden"></div>

  <!-- 입장 화면 (응시/결과 열람 공통) -->
  <section id="joinSection" class="card join-box">
    <h2 id="joinHeading" style="margin:0 0 6px;font-size:1.1rem;">로컬 시험실 입장</h2>
    <div id="joinSub" style="font-size:0.9rem;color:var(--muted);">선생님 화면의 입장코드와 본인 학번을 입력하세요.</div>
    <div class="grid-in">
      <label class="fld">입장코드<input id="inCode" type="text" maxlength="10" autocomplete="off" style="text-transform:uppercase;font-weight:700;letter-spacing:2px;" /></label>
      <label class="fld">학년<input id="inGrade" type="number" min="1" max="6" /></label>
      <label class="fld">반<input id="inClass" type="number" min="1" max="30" /></label>
      <label class="fld">번호<input id="inNum" type="number" min="1" max="60" /></label>
      <label class="fld" id="nameWrap">이름<input id="inName" type="text" placeholder="이름" /></label>
    </div>
    <button type="button" class="primary" id="joinBtn" style="width:100%;padding:10px;">입장하기</button>
  </section>

  <!-- 대기 화면 (일괄 시작 대기) -->
  <section id="waitSection" class="card join-box hidden" style="text-align:center;">
    <h2 style="margin:0 0 8px;">입장 완료! 시험 시작을 기다리고 있습니다</h2>
    <p id="waitWho" style="color:var(--muted);margin:0 0 12px;"></p>
    <div class="band info">선생님이 [일괄 시작]을 누르면 이 화면이 자동으로 문항 화면으로 바뀝니다. 창을 닫지 마세요.</div>
  </section>

  <!-- 시험 응시 화면 -->
  <section id="examGrid" class="exam-grid hidden">
    <div id="passageCol" class="passage-col"></div>
    <div id="itemCol"></div>
  </section>

  <section id="submitBar" class="card submit-bar hidden">
    <span id="saveState" style="font-size:0.86rem;color:var(--muted);">자동 임시저장 중</span>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <button type="button" id="downloadBtn">답안 백업(.json)</button>
      <button type="button" class="primary" id="submitBtn">답안 제출하기</button>
    </div>
  </section>
  <div id="doneBox" class="band ok hidden"></div>

  <!-- 결과·피드백 열람 화면 -->
  <section id="feedbackSection" class="hidden"></section>
</main>

<div id="memoBox" class="card memo-box hidden">
  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
    <strong>간단 메모장 (제출되지 않음)</strong>
    <button type="button" id="memoClose" style="padding:2px 8px;">닫기</button>
  </div>
  <textarea id="memoText" rows="6" placeholder="개요나 생각을 자유롭게 적어 보세요."></textarea>
</div>

<script>
(() => {
  const $ = id => document.getElementById(id);
  let roomInfo = null, payload = null, token = null, student = null;
  let answers = {}, essays = {}, blurCount = 0, startedAt = Date.now(), fontSize = 16, hlOn = false;
  let submitted = false, allowResubmit = false, locked = false, hbTimer = null;

  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function showNotice(msg, kind = 'info') {
    const b = $('notice');
    b.textContent = msg; b.className = 'band ' + kind;
    b.classList.remove('hidden');
  }
  function hideNotice() { $('notice').classList.add('hidden'); }
  function draftKey() { return 'geulnun_local_' + (roomInfo?.code || 'x') + '_' + (student ? student.grade + '-' + student.class + '-' + student.number : ''); }
  function saveDraft() {
    if (!student) return;
    try {
      localStorage.setItem(draftKey(), JSON.stringify({ answers, essays, memo: $('memoText').value, blurCount }));
      $('saveState').textContent = '임시저장됨 · ' + new Date().toLocaleTimeString('ko-KR');
    } catch {}
  }
  function loadDraft() {
    try {
      const d = JSON.parse(localStorage.getItem(draftKey()) || 'null');
      if (!d) return;
      answers = d.answers || {}; essays = d.essays || {}; blurCount = d.blurCount || 0;
      $('memoText').value = d.memo || '';
    } catch {}
  }

  function answeredCount() {
    if (!payload) return 0;
    let n = 0;
    for (const q of payload.items) {
      if (q.type === '논술형') { if ((essays[String(q.n)] || '').trim()) n++; }
      else if (q.blanks && q.blanks.length > 1) { if (q.blanks.some(b => (answers[b.id] || '').trim())) n++; }
      else { if ((answers[q.unitIds[0] || ('q' + q.n)] || '').trim()) n++; }
    }
    return n;
  }

  async function postJson(url, body) {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('요청 실패 (' + res.status + ')'));
    return data;
  }

  function renderExam(p) {
    payload = p;
    $('examTitle').textContent = p.title + (p.subject ? ' · ' + p.subject : '');
    $('examTools').classList.remove('hidden');
    const pCol = $('passageCol'), iCol = $('itemCol');
    pCol.innerHTML = ''; iCol.innerHTML = '';

    if (p.stimuli && p.stimuli.length) {
      $('examGrid').classList.remove('single');
      for (const s of p.stimuli) {
        const card = document.createElement('div'); card.className = 'card';
        const head = document.createElement('div'); head.className = 'item-head';
        head.innerHTML = '<strong>제시자료 ' + s.n + (s.title ? '. ' + esc(s.title) : '') + '</strong><span class="badge">' + esc(s.type) + '</span>';
        const body = document.createElement('div'); body.className = 'stim-body'; body.textContent = s.content;
        body.addEventListener('mouseup', () => {
          if (!hlOn) return;
          const sel = window.getSelection();
          if (!sel || sel.isCollapsed || !body.contains(sel.anchorNode) || !body.contains(sel.focusNode)) return;
          try {
            const range = sel.getRangeAt(0);
            const mark = document.createElement('mark');
            mark.title = '클릭하면 형광펜 지우기';
            range.surroundContents(mark);
            sel.removeAllRanges();
          } catch {}
        });
        body.addEventListener('click', e => {
          if (e.target && e.target.tagName === 'MARK') {
            const m = e.target; m.replaceWith(document.createTextNode(m.textContent || ''));
          }
        });
        card.append(head, body);
        if (s.source) { const src = document.createElement('div'); src.className = 'stim-src'; src.textContent = '출처: ' + s.source; card.append(src); }
        pCol.append(card);
      }
    } else {
      $('examGrid').classList.add('single');
    }

    for (const q of p.items) {
      const card = document.createElement('div'); card.className = 'card';
      const head = document.createElement('div'); head.className = 'item-head';
      head.innerHTML = '<strong>' + q.n + '번</strong><span class="badge">' + esc(q.type) + '</span><span style="font-size:0.85rem;color:var(--muted);">' + q.points + '점</span>';
      const pr = document.createElement('div'); pr.className = 'prompt'; pr.textContent = q.prompt;
      card.append(head, pr);
      if (q.conditions && q.conditions.length) {
        const ul = document.createElement('ul'); ul.className = 'conds';
        for (const c of q.conditions) { const li = document.createElement('li'); li.textContent = c; ul.append(li); }
        card.append(ul);
      }
      if (q.type === '논술형') {
        const key = String(q.n);
        const ta = document.createElement('textarea');
        ta.rows = Math.max(6, q.lines || 8); ta.placeholder = '여기에 논술 답안을 작성하세요.';
        ta.value = essays[key] || '';
        const cnt = document.createElement('span');
        const upd = () => { cnt.textContent = ta.value.length + '자 (공백 제외 ' + ta.value.replace(/\\s/g, '').length + '자)'; };
        ta.oninput = () => { essays[key] = ta.value; upd(); saveDraft(); };
        upd();
        const meta = document.createElement('div'); meta.className = 'meta-line'; meta.append(cnt);
        card.append(ta, meta);
      } else if (q.blanks && q.blanks.length > 1) {
        for (const b of q.blanks) {
          const wrap = document.createElement('label'); wrap.className = 'fld'; wrap.style.marginBottom = '8px';
          wrap.textContent = b.id + ' ' + b.desc;
          const inp = document.createElement('input'); inp.className = 'ans'; inp.value = answers[b.id] || '';
          inp.oninput = () => { answers[b.id] = inp.value; saveDraft(); };
          wrap.append(inp); card.append(wrap);
        }
      } else {
        const ansKey = q.unitIds[0] || ('q' + q.n);
        const multi = q.type !== '단답형' && q.type !== '빈칸형';
        const fld = document.createElement(multi ? 'textarea' : 'input');
        if (multi) fld.rows = Math.max(3, q.lines || 3); else fld.className = 'ans';
        fld.placeholder = q.type === '요소형' ? '각 요소를 줄바꿈으로 구분해 작성하면 좋습니다.' : '답안을 입력하세요.';
        fld.value = answers[ansKey] || '';
        const cnt = document.createElement('span');
        const upd = () => { if (multi) cnt.textContent = fld.value.length + '자'; };
        fld.oninput = () => { answers[ansKey] = fld.value; upd(); saveDraft(); };
        upd();
        const meta = document.createElement('div'); meta.className = 'meta-line'; meta.append(cnt);
        card.append(fld, meta);
      }
      iCol.append(card);
    }
    $('waitSection').classList.add('hidden');
    $('examGrid').classList.remove('hidden');
    $('submitBar').classList.remove('hidden');
    syncLock();
  }

  function syncLock() {
    const disabled = locked || (submitted && !allowResubmit);
    for (const el of document.querySelectorAll('#itemCol input, #itemCol textarea')) el.disabled = disabled;
    $('submitBtn').disabled = disabled;
    $('submitBtn').textContent = submitted ? (allowResubmit ? '다시 제출하기' : '제출 완료') : '답안 제출하기';
  }

  function buildSubmission() {
    return {
      v: 1,
      code: payload.code,
      grade: student.grade, class: student.class, number: student.number, name: student.name || null,
      answers: { ...answers },
      ...(Object.keys(essays).length ? { essays: { ...essays } } : {}),
      blurCount,
      elapsedSec: Math.round((Date.now() - startedAt) / 1000),
      submittedAt: new Date().toISOString(),
    };
  }

  async function doSubmit(auto = false) {
    if (!token || !payload) return;
    if (!auto && !confirm(submitted ? '수정한 답안을 다시 제출할까요?' : '답안을 제출할까요?')) return;
    $('submitBtn').disabled = true;
    $('submitBtn').textContent = '제출 중…';
    try {
      const sub = buildSubmission();
      await postJson('/api/submit', { token, submission: sub });
      submitted = true; allowResubmit = false;
      $('doneBox').textContent = (auto ? '시험이 마감되어 작성 중이던 답안을 자동 제출했습니다. ' : '답안을 제출했습니다! ') + '(' + student.grade + '-' + student.class + '-' + student.number + (student.name ? ' ' + student.name : '') + ' · ' + new Date().toLocaleTimeString('ko-KR') + ')';
      $('doneBox').classList.remove('hidden');
      syncLock();
    } catch (e) {
      showNotice(e.message, 'bad');
      syncLock();
    }
  }

  async function sendHeartbeat() {
    if (!token) return;
    try {
      const r = await postJson('/api/heartbeat', { token, answeredCount: answeredCount(), blurCount });
      if (r.phase === 'open' && !payload && r.payload) {
        loadDraft();
        renderExam(r.payload);
        startedAt = Date.now();
      }
      if (r.allowResubmit && submitted && !allowResubmit) {
        allowResubmit = true;
        showNotice('선생님이 재제출을 허용했습니다. 수정 후 [다시 제출하기]를 누르세요.', 'info');
        syncLock();
      }
      if (r.phase === 'closed' && !locked) {
        locked = true;
        if (payload && !submitted) await doSubmit(true);
        else { showNotice('선생님이 시험을 마감했습니다.', 'warn'); syncLock(); }
      }
    } catch {}
  }

  function renderFeedback(data) {
    $('joinSection').classList.add('hidden');
    const box = $('feedbackSection');
    box.classList.remove('hidden');
    const who = data.student.grade + '학년 ' + data.student.class + '반 ' + data.student.number + '번' + (data.student.name ? ' ' + data.student.name : '');
    let html = '<div class="card"><h2 style="margin:0 0 6px;">' + esc(data.title) + ' — 채점 결과·피드백</h2>'
      + '<div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center;"><strong>' + esc(who) + '</strong>'
      + '<span class="badge">점수: ' + data.score + ' / ' + data.fullScore + '점</span></div></div>';
    html += '<div class="card"><h3 style="margin:0 0 8px;font-size:1rem;">문항별 채점 결과</h3><table><tr><th>단위</th><th>평가 요소</th><th>내 답안</th><th>결과</th></tr>';
    for (const u of data.units) {
      const cls = u.verdict === 'O' || u.verdict === '응답' ? 'v-O' : u.verdict === 'X' ? 'v-X' : '';
      html += '<tr><td>' + esc(u.id) + '</td><td>' + esc(u.desc) + '</td><td>' + esc(u.answer || '(빈칸)') + '</td><td class="' + cls + '">' + esc(u.verdict) + '</td></tr>';
    }
    html += '</table></div>';
    if (data.essays && data.essays.length) {
      for (const e of data.essays) {
        html += '<div class="card"><h3 style="margin:0 0 8px;font-size:1rem;">' + e.question + '번 논술형 글 &amp; 피드백</h3>'
          + '<div style="white-space:pre-wrap;background:var(--bg);padding:10px 12px;border-radius:8px;">' + esc(e.text || '(작성한 글 없음)') + '</div>'
          + (e.feedback ? '<div class="fb-box"><strong>선생님 피드백</strong>\\n' + esc(e.feedback) + '</div>' : '<div class="band info" style="margin-top:8px;">공개된 피드백이 아직 없습니다.</div>')
          + '</div>';
      }
    }
    box.innerHTML = html;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && payload && !submitted && !locked) {
      blurCount++;
      $('blurWarn').textContent = '시험 중 다른 화면으로 이동한 기록이 ' + blurCount + '회 감지되어 선생님 화면에 표시됩니다.';
      $('blurWarn').classList.remove('hidden');
      saveDraft();
      void sendHeartbeat();
    }
  });

  $('hlBtn').onclick = () => { hlOn = !hlOn; $('hlBtn').classList.toggle('active', hlOn); };
  $('memoBtn').onclick = () => $('memoBox').classList.toggle('hidden');
  $('memoClose').onclick = () => $('memoBox').classList.add('hidden');
  $('fsBtn').onclick = () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
    else document.exitFullscreen?.().catch(() => {});
  };
  $('fontMinus').onclick = () => { fontSize = Math.max(13, fontSize - 1); document.documentElement.style.setProperty('--fs', fontSize + 'px'); };
  $('fontPlus').onclick = () => { fontSize = Math.min(24, fontSize + 1); document.documentElement.style.setProperty('--fs', fontSize + 'px'); };
  $('memoText').addEventListener('input', saveDraft);
  $('submitBtn').onclick = () => void doSubmit(false);
  $('downloadBtn').onclick = () => {
    if (!payload || !student) return;
    const sub = buildSubmission();
    const blob = new Blob([JSON.stringify(sub, null, 2)], { type: 'application/json;charset=utf-8' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = sub.code + '_' + sub.grade + '-' + sub.class + '-' + sub.number + '.json';
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  $('joinBtn').onclick = async () => {
    hideNotice();
    const code = $('inCode').value.trim().toUpperCase();
    const grade = Number($('inGrade').value), cls = Number($('inClass').value), num = Number($('inNum').value);
    const name = $('inName').value.trim();
    if (!code) { showNotice('입장코드를 입력하세요.', 'bad'); return; }
    if (!Number.isInteger(grade) || grade < 1 || !Number.isInteger(cls) || cls < 1 || !Number.isInteger(num) || num < 1) {
      showNotice('학년·반·번호를 정확히 입력하세요.', 'bad'); return;
    }
    if (roomInfo?.nameRequired && !name) { showNotice('이름을 입력하세요.', 'bad'); return; }
    $('joinBtn').disabled = true;
    try {
      if (roomInfo?.mode === 'feedback') {
        const data = await postJson('/api/feedback-lookup', { code, grade, class: cls, number: num, name });
        renderFeedback(data);
        return;
      }
      const r = await postJson('/api/join', { code, grade, class: cls, number: num, name });
      token = r.token;
      student = { grade, class: cls, number: num, name };
      submitted = !!r.submitted;
      allowResubmit = !!r.allowResubmit;
      $('joinSection').classList.add('hidden');
      if (r.phase === 'open' && r.payload) {
        loadDraft();
        renderExam(r.payload);
        startedAt = Date.now();
      } else if (r.phase === 'closed') {
        locked = true;
        showNotice('이미 마감된 시험입니다.', 'warn');
      } else {
        $('waitWho').textContent = grade + '학년 ' + cls + '반 ' + num + '번' + (name ? ' ' + name : '');
        $('waitSection').classList.remove('hidden');
      }
      hbTimer = setInterval(() => void sendHeartbeat(), 4000);
    } catch (e) {
      showNotice(e.message, 'bad');
    } finally {
      $('joinBtn').disabled = false;
    }
  };

  async function boot() {
    try {
      const res = await fetch('/api/info');
      roomInfo = await res.json();
      $('examTitle').textContent = roomInfo.title + (roomInfo.mode === 'feedback' ? ' · 결과·피드백 확인' : '');
      const qCode = new URLSearchParams(location.search).get('c');
      if (qCode) $('inCode').value = qCode.toUpperCase();
      if (roomInfo.grade) $('inGrade').value = String(roomInfo.grade);
      if (roomInfo.mode === 'feedback') {
        $('joinHeading').textContent = '내 채점 결과·피드백 확인';
        $('joinSub').textContent = '선생님 화면의 입장코드와 본인 학번·이름을 입력해 내 결과를 확인하세요.';
        $('joinBtn').textContent = '내 결과 확인하기';
      } else if (!roomInfo.nameRequired) {
        $('inName').placeholder = '선택 입력';
      }
      fetch('/api/ping').catch(() => {});
    } catch {
      showNotice('시험실 서버에 연결하지 못했습니다. 선생님과 같은 Wi-Fi인지 확인하세요.', 'bad');
    }
  }
  void boot();
})();
</script>
</body>
</html>`;
}
