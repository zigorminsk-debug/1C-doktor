'use strict';
/* global Charts */
(function () {
  const api = window.doctor;
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  // ------------------------------------------------------------ helpers
  function esc(s) {
    return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtMs(ms) {
    if (ms === null || ms === undefined || isNaN(ms)) return '—';
    if (ms < 1000) return Math.round(ms) + ' мс';
    const s = ms / 1000;
    if (s < 60) return s.toFixed(1).replace('.', ',') + ' с';
    const m = Math.floor(s / 60);
    return m + ' мин ' + Math.round(s - m * 60) + ' с';
  }
  function fmtBytes(b) {
    b = Number(b) || 0;
    const u = ['Б', 'КБ', 'МБ', 'ГБ'];
    let i = 0;
    while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
    return (i === 0 ? b : b.toFixed(b >= 100 ? 0 : 1).replace('.', ',')) + ' ' + u[i];
  }
  function fmtDate(t) {
    return new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function toast(text, kind, ms) {
    const el = document.createElement('div');
    el.className = 'toast ' + (kind || '');
    el.textContent = text;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), ms || 5000);
  }
  function modal(title, html, okText, cancelText) {
    return new Promise((resolve) => {
      $('#modalTitle').textContent = title;
      $('#modalBody').innerHTML = html;
      $('#modalOk').textContent = okText || 'OK';
      $('#modalCancel').textContent = cancelText || 'Отмена';
      $('#modalCancel').classList.toggle('hidden', cancelText === false);
      $('#modal').classList.remove('hidden');
      const done = (v) => {
        $('#modal').classList.add('hidden');
        $('#modalOk').onclick = null;
        $('#modalCancel').onclick = null;
        resolve(v);
      };
      $('#modalOk').onclick = () => done(true);
      $('#modalCancel').onclick = () => done(false);
    });
  }

  const store = {
    get(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* ignore */ } },
  };

  // ------------------------------------------------------------ state
  const state = {
    info: null,
    discover: null,
    bases: [],
    defaults: {},
    client: 'thin',
    running: false,
    launchAt: null,
    readyAt: null,
    result: null,
    fixState: {},
    stagesDone: new Set(),
  };

  // ------------------------------------------------------------ navigation
  function showView(name) {
    $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
    if (name === 'history') loadHistory();
    if (name === 'watch') loadWatch();
    if (name === 'monitor' && liveChart) liveChart.draw();
    if (name === 'results' && resChart) resChart.draw();
  }
  $$('.nav-item').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));

  // ------------------------------------------------------------ discovery
  async function doDiscover() {
    const st = $('#discoverState');
    st.className = 'discover-state';
    st.innerHTML = '<span class="spinner"></span> Поиск платформ и информационных баз…';
    try {
      const data = await api.discover();
      state.discover = data.discover;
      state.bases = data.bases || [];
      state.defaults = {};
      for (const d of data.defaults || []) state.defaults[d.key] = d;
      fillForm();
      const d = data.discover;
      $('#fPlatforms').textContent = (d.installs || []).length ? d.installs.map((i) => i.version + ' ' + i.arch).slice(0, 3).join(', ') + ((d.installs.length > 3) ? ` и ещё ${d.installs.length - 3}` : '') : 'не найдены';
      $('#fBases').textContent = state.bases.length;
      $('#fComputer').textContent = (d.computer || '—') + (d.user ? ' / ' + d.user : '');
      $('#fAdmin').textContent = d.isAdmin ? 'есть' : 'нет (запрос UAC при исправлениях)';
      $('#adminBadge').textContent = d.isAdmin ? 'Запущено от администратора' : '';
      $('#runningWarn').classList.toggle('hidden', !(d.running || []).some((p) => p.name !== '1cestart'));
      if (!(d.installs || []).length) {
        st.className = 'discover-state err';
        st.textContent = 'Платформа 1С:Предприятие 8 не найдена. Можно выполнить проверку настроек системы без запуска 1С.';
        $('#checkBtn').disabled = false;
        $('#startBtn').disabled = true;
      } else {
        st.classList.add('hidden');
        $('#startBtn').disabled = false;
        $('#checkBtn').disabled = false;
      }
    } catch (e) {
      st.className = 'discover-state err';
      st.textContent = 'Ошибка поиска: ' + e.message;
      $('#checkBtn').disabled = false;
    }
  }

  function fillForm() {
    const sel = $('#baseSelect');
    const groups = { file: 'Файловые базы', server: 'Клиент-серверные базы', web: 'Веб-публикации', unknown: 'Прочие' };
    let html = '';
    for (const type of Object.keys(groups)) {
      const list = state.bases.filter((b) => b.type === type);
      if (!list.length) continue;
      html += `<optgroup label="${esc(groups[type])}">` + list.map((b) => `<option value="${esc(b.key)}">${esc(b.name)}</option>`).join('') + '</optgroup>';
    }
    html += '<option value="__custom">Другая база (указать путь)…</option>';
    sel.innerHTML = html;
    const last = store.get('lastBase');
    if (last && state.bases.find((b) => b.key === last)) sel.value = last;
    else if (!state.bases.length) sel.value = '__custom';
    const insts = (state.discover.installs || []).slice().sort((a, b) => cmpVer(b.version, a.version));
    $('#installSelect').innerHTML = insts.map((i) => `<option value="${esc(i.version + '|' + i.arch)}">${esc(i.version)} (${i.arch === 'x64' ? '64-бит' : i.arch === 'x86' ? '32-бит' : esc(i.arch)})</option>`).join('');
    onBaseChange();
  }

  function cmpVer(a, b) {
    const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
    for (let i = 0; i < 4; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    return 0;
  }

  function currentInstall() {
    const [v, a] = String($('#installSelect').value || '').split('|');
    return (state.discover && state.discover.installs || []).find((i) => i.version === v && i.arch === a);
  }

  function onBaseChange() {
    const key = $('#baseSelect').value;
    $('#customBaseRow').classList.toggle('hidden', key !== '__custom');
    const def = state.defaults[key];
    if (def && def.install) $('#installSelect').value = def.install;
    setClient(def ? def.client : 'thin');
  }

  function setClient(c) {
    const inst = currentInstall();
    const base = state.bases.find((b) => b.key === $('#baseSelect').value);
    const thickOk = inst && inst.thick && !(base && base.type === 'web');
    const thinOk = !inst || !!inst.thin;
    if (c === 'thick' && !thickOk) c = 'thin';
    if (c === 'thin' && !thinOk && thickOk) c = 'thick';
    state.client = c;
    $$('#clientSeg button').forEach((b) => {
      b.classList.toggle('active', b.dataset.v === c);
      b.disabled = b.dataset.v === 'thick' ? !thickOk : !thinOk;
    });
  }

  $('#baseSelect').addEventListener('change', onBaseChange);
  $('#installSelect').addEventListener('change', () => setClient(state.client));
  $$('#clientSeg button').forEach((b) => b.addEventListener('click', () => setClient(b.dataset.v)));
  $('#pickFolderBtn').addEventListener('click', async () => {
    try { const p = await api.pickFolder(); if (p) $('#customPath').value = p; } catch (e) { toast(e.message, 'err'); }
  });

  function collectOpts() {
    const key = $('#baseSelect').value;
    const opts = {
      install: $('#installSelect').value || null,
      client: state.client,
      user: $('#user').value.trim(),
      password: $('#password').value,
      timeoutSec: Number($('#timeoutSec').value) || 240,
      closeAfter: $('#closeAfter').checked,
      runs: Number($('#runs').value) || 1,
      techlog: $('#techlog').checked,
      cleanStart: $('#cleanStart').checked,
    };
    if (key === '__custom') {
      opts.customPath = $('#customPath').value.trim();
    } else {
      opts.baseKey = key;
      store.set('lastBase', key);
    }
    return opts;
  }

  // ------------------------------------------------------------ diagnostics
  const liveChart = new Charts.LineChart($('#liveChart'), {
    series: [
      { key: 'cpu', color: '#4c8dff', fill: 'rgba(76,141,255,.18)' },
      { key: 'c1', color: '#34c27a' },
      { key: 'disk', color: '#f5a524', width: 1.5 },
    ],
    minWindowMs: 40000,
  });
  const resChart = new Charts.LineChart($('#resChart'), {
    series: [
      { key: 'cpu', color: '#4c8dff', fill: 'rgba(76,141,255,.15)' },
      { key: 'c1', color: '#34c27a' },
      { key: 'disk', color: '#f5a524', width: 1.5 },
    ],
    minWindowMs: 10000,
  });
  const historyChart = new Charts.BarChart($('#historyChart'));

  function setRunning(on) {
    state.running = on;
    $('#startBtn').disabled = on || !(state.discover && (state.discover.installs || []).length);
    $('#checkBtn').disabled = on;
    $('#rerunBtn').disabled = on;
    $('#cancelBtn').disabled = !on;
    $('.nav-item[data-view="monitor"]').classList.toggle('busy', on);
  }

  function resetMonitor() {
    liveChart.reset();
    $('#eventLog').innerHTML = '';
    $('#topTable tbody').innerHTML = '';
    state.launchAt = null;
    state.readyAt = null;
    state.stagesDone = new Set();
    $$('#stepper li').forEach((li) => li.classList.remove('done', 'current'));
    $('#timer').textContent = '0,0 с';
    $('#markReadyBtn').disabled = true;
    ['#mCpu', '#mC1', '#mWs', '#mDisk', '#mNet'].forEach((s) => { $(s).textContent = '—'; });
  }

  function logLine(text, cls, t) {
    const li = document.createElement('li');
    if (cls) li.className = cls;
    const rel = state.launchAt && t ? ((t - state.launchAt) / 1000) : null;
    const time = rel !== null ? (rel >= 0 ? '+' : '') + rel.toFixed(1).replace('.', ',') + ' с' : new Date(t || Date.now()).toLocaleTimeString('ru-RU');
    li.innerHTML = `<time>${esc(time)}</time><span>${esc(text)}</span>`;
    const ul = $('#eventLog');
    ul.appendChild(li);
    ul.scrollTop = ul.scrollHeight;
  }

  async function startDiagnostics() {
    if (state.running) return;
    const opts = collectOpts();
    if (opts.customPath === '') { toast('Укажите путь к информационной базе', 'warn'); return; }
    resetMonitor();
    showView('monitor');
    setRunning(true);
    $('#stageLabel').innerHTML = '<span class="spinner"></span> Подготовка…';
    try {
      await api.start(opts);
    } catch (e) {
      setRunning(false);
      $('#stageLabel').textContent = 'Ошибка';
      logLine(e.message, 'err');
      toast(e.message, 'err', 8000);
    }
  }

  async function checkOnly() {
    if (state.running) return;
    const opts = collectOpts();
    setRunning(true);
    const btn = $('#checkBtn');
    const old = btn.textContent;
    btn.innerHTML = '<span class="spinner"></span> Проверка…';
    try {
      const r = await api.checkOnly(opts);
      await renderResults(r);
      showView('results');
    } catch (e) {
      toast('Ошибка проверки: ' + e.message, 'err', 8000);
    } finally {
      btn.textContent = old;
      setRunning(false);
    }
  }

  $('#startBtn').addEventListener('click', startDiagnostics);
  $('#checkBtn').addEventListener('click', checkOnly);
  $('#rerunBtn').addEventListener('click', () => { if (state.discover && (state.discover.installs || []).length) startDiagnostics(); else checkOnly(); });
  $('#markReadyBtn').addEventListener('click', async () => { try { await api.markReady(); } catch (e) { toast(e.message, 'err'); } });
  $('#cancelBtn').addEventListener('click', async () => { try { await api.cancel(); } catch (e) { toast(e.message, 'err'); } });

  function setStage(stage, label) {
    const order = ['monitor', 'baseline', 'launch', 'waiting', 'collect', 'analyze'];
    const idx = order.indexOf(stage);
    $$('#stepper li').forEach((li) => {
      const i = order.indexOf(li.dataset.s);
      li.classList.toggle('done', i < idx);
      li.classList.toggle('current', i === idx);
    });
    $('#stageLabel').innerHTML = `<span class="spinner"></span> ${esc(label)}`;
  }

  function tickTimer() {
    if (state.launchAt) {
      const end = state.readyAt || Date.now();
      $('#timer').textContent = fmtMs(Math.max(0, end - state.launchAt)).replace(' мс', ' мс');
    }
    requestAnimationFrame(tickTimer);
  }
  requestAnimationFrame(tickTimer);

  function onSample(s) {
    liveChart.add(s);
    $('#mCpu').textContent = s.cpu + '%';
    $('#mCpuBar').style.width = Math.min(100, s.cpu) + '%';
    $('#mC1').textContent = String(s.c1).replace('.', ',') + '%';
    $('#mC1Bar').style.width = Math.min(100, s.c1) + '%';
    $('#mWs').textContent = s.ws ? fmtBytes(s.ws) : '—';
    $('#mFree').textContent = s.freeMem ? 'свободно ' + fmtBytes(s.freeMem * 1048576) : '';
    $('#mDisk').textContent = s.disk + '%';
    $('#mDiskBar').style.width = Math.min(100, s.disk) + '%';
    $('#mNet').textContent = fmtBytes(s.net) + '/с';
    const avRe = /^(msmpeng|mpdefendercoreservice|avp|ekrn|dwservice|dwengine|avastsvc|avgsvc|mcshield|savservice|bdservicehost|ccsvchst|nissrv)$/i;
    $('#topTable tbody').innerHTML = (s.top || []).map((p) => `<tr class="${avRe.test(p.name) ? 'av' : ''}"><td>${esc(p.name)}</td><td class="num">${esc(String(p.cpu).replace('.', ','))}%</td></tr>`).join('') || '<tr><td class="muted">нет активности</td></tr>';
  }

  const EVENT_CLASS = { ready: 'good', manual: 'good', login: 'warn', dialog: 'warn', timeout: 'err', exited: 'err', not_started: 'err', process_exit: 'warn', cancelled: 'warn', hung: 'warn', window_open: '' };
  const MARKERS = { process: ['процесс', '#8fb4ff'], window: ['окно', '#8fb4ff'], login: ['пароль', '#8d95a9'], ready: ['готово', '#34c27a'], manual: ['готово', '#34c27a'], timeout: ['таймаут', '#ef4f56'], hung: ['не отвечает', '#f5a524'] };

  api.onEvent((ev) => {
    switch (ev.type) {
      case 'stage':
        setStage(ev.stage, ev.label);
        if (ev.stage === 'collect' || ev.stage === 'analyze') $('#markReadyBtn').disabled = true;
        break;
      case 'log':
        logLine(ev.text, ev.level === 'warn' ? 'warn' : ev.level === 'error' ? 'err' : '', ev.t);
        break;
      case 'sample':
        onSample(ev.sample);
        break;
      case 'launched':
        state.launchAt = ev.t;
        state.readyAt = null;
        if (!ev.run || ev.run === 1) liveChart.setOrigin(ev.t);
        liveChart.addMarker({ t: ev.t, label: ev.runs > 1 ? `запуск ${ev.run}` : 'запуск', color: '#ffcd1c' });
        $('#markReadyBtn').disabled = false;
        logLine(ev.runs > 1 ? `Команда запуска отправлена (${ev.run} из ${ev.runs})` : 'Команда запуска отправлена', '', ev.t);
        break;
      case 'event': {
        const e = ev.event;
        logLine(ev.text, EVENT_CLASS[e.type] || '', e.t);
        if (MARKERS[e.type]) liveChart.addMarker({ t: e.t, label: MARKERS[e.type][0], color: MARKERS[e.type][1] });
        if (['ready', 'manual', 'timeout', 'exited', 'not_started', 'cancelled'].includes(e.type)) {
          state.readyAt = e.t;
          $('#markReadyBtn').disabled = true;
        }
        break;
      }
      case 'done':
        setRunning(false);
        $$('#stepper li').forEach((li) => { li.classList.add('done'); li.classList.remove('current'); });
        $('#stageLabel').textContent = 'Готово';
        renderResults(ev.result).then(() => showView('results'));
        break;
      case 'error':
        setRunning(false);
        $('#stageLabel').textContent = 'Ошибка';
        logLine(ev.message, 'err');
        toast(ev.message, 'err', 9000);
        break;
      case 'cancelled':
        setRunning(false);
        $('#stageLabel').textContent = 'Отменено';
        $$('#stepper li').forEach((li) => li.classList.remove('current'));
        break;
      default:
    }
  });

  // ------------------------------------------------------------ results
  const SEV_ICON = { critical: '!', warning: '!', info: 'i', ok: '✓' };
  const IMPACT = { high: 'сильное влияние', medium: 'среднее влияние', low: 'слабое влияние' };
  let filter = 'problems';
  $$('#filters .chip').forEach((c) => c.addEventListener('click', () => {
    filter = c.dataset.f;
    $$('#filters .chip').forEach((x) => x.classList.toggle('active', x === c));
    renderFindings();
  }));

  async function renderResults(r) {
    state.result = r;
    state.fixState = {};
    for (const f of r.fixes || []) state.fixState[f.id] = f.ok ? { status: 'ok' } : { status: 'err', message: f.error };
    $('#resultsEmpty').classList.add('hidden');
    $('#resultsBody').classList.remove('hidden');
    const a = r.analysis;
    const m = r.measurement;

    // score
    const ring = $('#scoreRing');
    const circ = 326.7;
    ring.style.strokeDashoffset = String(circ - (circ * a.score) / 100);
    ring.style.stroke = a.score >= 85 ? '#34c27a' : a.score >= 70 ? '#9bd34b' : a.score >= 50 ? '#f5a524' : '#ef4f56';
    $('#scoreVal').textContent = a.score;
    $('#gradeVal').textContent = a.grade;

    // KPIs
    $('#kTotal').textContent = m ? fmtMs(m.cleanMs) : 'без запуска';
    $('#kWindow').textContent = m ? fmtMs(m.firstWindowMs) : '—';
    const load = m && m.readyMs !== null && m.firstWindowMs !== null ? m.readyMs - m.firstWindowMs - (m.userWaitMs || 0) : null;
    $('#kLoad').textContent = load !== null ? fmtMs(Math.max(0, load)) : '—';
    $('#kProblems').textContent = `${a.counts.critical + a.counts.warning}`;
    $('#kProblemsSub').textContent = `критичных: ${a.counts.critical}, предупреждений: ${a.counts.warning}, советов: ${a.counts.info}`;
    $('#resBaseName').textContent = r.context.base ? `· ${r.context.base.name} · ${r.context.install ? r.context.install.version + ' ' + r.context.install.arch : ''} · ${r.context.client === 'thick' ? 'толстый' : 'тонкий'} клиент` : '';

    // сравнение с предыдущим замером
    const cmp = $('#kCompare');
    cmp.className = 'small muted';
    cmp.textContent = m ? (m.status === 'manual' ? 'готовность отмечена вручную' : '') : '';
    if (m && m.cleanMs && r.context.base) {
      try {
        const hist = await api.history();
        const prev = hist.find((h) => h.id !== r.id && h.baseKey === r.context.base.key && h.mode === 'launch' && h.cleanMs && h.date < r.finishedAt);
        if (prev) {
          const diff = (m.cleanMs - prev.cleanMs) / prev.cleanMs * 100;
          cmp.className = 'small ' + (diff < -3 ? 'better' : diff > 3 ? 'worse' : 'muted');
          cmp.textContent = `было ${fmtMs(prev.cleanMs)} → ${diff < 0 ? '−' : '+'}${Math.abs(Math.round(diff))}%`;
        }
      } catch (e) { /* ignore */ }
    }

    // timeline
    const tl = $('#timeline');
    $('#timelineCard').classList.toggle('hidden', !m);
    if (m && m.readyMs) {
      const total = m.readyMs;
      const start = Math.max(0, m.firstWindowMs || 0);
      const user = m.userWaitMs || 0;
      const rest = Math.max(0, total - start - user);
      const seg = (cls, ms, label) => ms > 0 ? `<div class="${cls}" style="flex:${ms}" title="${esc(label)}: ${esc(fmtMs(ms))}">${esc(label)} · ${esc(fmtMs(ms))}</div>` : '';
      tl.innerHTML = seg('tl-start', start, 'Старт платформы') + seg('tl-user', user, 'Ввод пароля') + seg('tl-load', rest, 'Загрузка конфигурации');
      resChart.setOrigin(m.launchAt);
      resChart.setData((m.series || []).filter((p) => p.t >= m.launchAt - 4000 && p.t <= m.launchAt + total + 4000));
      const mk = [{ t: m.launchAt, label: 'запуск', color: '#ffcd1c' }];
      if (m.firstWindowMs !== null) mk.push({ t: m.launchAt + m.firstWindowMs, label: 'окно', color: '#8fb4ff' });
      mk.push({ t: m.launchAt + m.readyMs, label: 'готово', color: '#34c27a' });
      resChart.setMarkers(mk);
    } else {
      tl.innerHTML = '';
      resChart.setData([]);
    }

    // серия замеров
    const ri = $('#runsInfo');
    if (m && m.runs && m.runs.length > 1) {
      ri.classList.remove('hidden');
      ri.innerHTML = '<b>Серия запусков:</b> ' + m.runs.map((x) => {
        const v = x.cleanMs !== null && x.cleanMs !== undefined ? fmtMs(x.cleanMs) : '—';
        return `<span class="run${x.n === m.runIndex ? ' main' : ''}" title="${x.n === 1 ? 'холодный запуск' : 'повторный (тёплый) запуск'}">${x.n === 1 ? '❄ ' : ''}${esc(v)}</span>`;
      }).join('') + `<span class="muted"> · в результате — медианный запуск №${m.runIndex}</span>`;
    } else {
      ri.classList.add('hidden');
      ri.innerHTML = '';
    }

    renderFindings();
    renderParams();
  }

  function fixableFindings() {
    const a = state.result ? state.result.analysis : null;
    if (!a) return [];
    return a.findings.filter((f) => f.fix && f.severity !== 'ok');
  }

  function renderFindings() {
    const r = state.result;
    if (!r) return;
    const a = r.analysis;
    const list = a.findings.filter((f) => filter === 'all' || (filter === 'ok' ? f.severity === 'ok' : f.severity !== 'ok'));
    const cats = a.categories;
    const groups = {};
    for (const f of list) (groups[f.category] = groups[f.category] || []).push(f);
    let html = '';
    for (const cat of Object.keys(cats)) {
      const fs = groups[cat];
      if (!fs || !fs.length) continue;
      html += `<div class="cat-title">${esc(cats[cat])}</div>`;
      for (const f of fs) html += findingHtml(f);
    }
    if (!html) html = `<div class="card muted">${filter === 'problems' ? 'Проблем не обнаружено 🎉' : 'Нет элементов'}</div>`;
    $('#findings').innerHTML = html;
    $$('#findings [data-fix]').forEach((b) => b.addEventListener('click', () => applyOne(b.dataset.fix)));

    const fixable = fixableFindings();
    const pending = fixable.filter((f) => !state.fixState[f.id] || state.fixState[f.id].status !== 'ok');
    const bulk = bulkCandidates();
    $('#applyAllBtn').disabled = !bulk.length || state.running;
    $('#applyAllBtn').textContent = bulk.length ? `⚡ Применить рекомендуемые исправления (${bulk.length})` : '⚡ Применить рекомендуемые исправления';
    const manual = a.findings.filter((f) => !f.fix && (f.severity === 'critical' || f.severity === 'warning')).length;
    $('#fixSummary').textContent = fixable.length
      ? `Автоматически можно исправить: ${fixable.length} (осталось ${pending.length}). Требуют ручных действий: ${manual}.`
      : `Автоматических исправлений нет. Требуют ручных действий: ${manual}.`;
  }

  function findingHtml(f) {
    const st = state.fixState[f.id];
    let fix = '';
    if (f.fix && f.severity !== 'ok') {
      if (st && st.status === 'ok') fix = '<div class="f-fix"><span class="state ok">✓ Исправлено</span></div>';
      else if (st && st.status === 'running') fix = '<div class="f-fix"><span class="spinner"></span></div>';
      else {
        fix = `<div class="f-fix"><button class="btn primary fix" data-fix="${esc(f.id)}">${esc(f.fix.label || 'Исправить')}</button>` +
          (f.fix.admin && !(state.discover && state.discover.isAdmin) ? '<span class="shield">🛡 нужны права администратора</span>' : '') +
          (st && st.status === 'err' ? `<span class="state err">${esc(st.message)}</span>` : '') + '</div>';
      }
    }
    const tags = f.severity !== 'ok' && f.impact ? `<span class="f-tags"><span class="tag ${esc(f.impact)}">${esc(IMPACT[f.impact])}</span></span>` : '';
    return `<div class="finding ${esc(f.severity)}">
      <div class="sev-ico">${SEV_ICON[f.severity]}</div>
      <div>
        <div class="f-title">${esc(f.title)}${tags}</div>
        ${f.details ? `<div class="f-details">${esc(f.details)}</div>` : ''}
        ${f.recommendation ? `<div class="f-rec">${esc(f.recommendation)}</div>` : ''}
      </div>
      ${fix || '<div></div>'}
    </div>`;
  }

  function renderParams() {
    const groups = {};
    for (const p of state.result.analysis.params || []) (groups[p.group] = groups[p.group] || []).push(p);
    $('#paramsBody').innerHTML = Object.keys(groups).map((g) => `<div class="pgroup"><h4>${esc(g)}</h4><table>${groups[g].map((p) => `<tr><td>${esc(p.name)}</td><td>${esc(p.value)}</td></tr>`).join('')}</table></div>`).join('');
  }

  function bulkCandidates() {
    let list = fixableFindings().filter((f) => !f.fix.confirm && !(state.fixState[f.id] && state.fixState[f.id].status === 'ok'));
    if (list.some((f) => f.fix.action === 'clear_cache' && !(f.fix.params && f.fix.params.ids))) {
      list = list.filter((f) => !(f.fix.action === 'clear_cache' && f.fix.params && f.fix.params.ids));
    }
    return list;
  }

  async function runFixes(findings) {
    if (!findings.length) return;
    for (const f of findings) state.fixState[f.id] = { status: 'running' };
    renderFindings();
    $('#applyAllBtn').disabled = true;
    try {
      const res = await api.applyFixes(findings.map((f) => ({ id: f.id, action: f.fix.action, params: f.fix.params, admin: !!f.fix.admin, label: f.fix.label })));
      let ok = 0, bad = 0;
      for (const r of res) {
        state.fixState[r.id] = r.ok ? { status: 'ok' } : { status: 'err', message: r.error || 'ошибка' };
        if (r.ok) ok++; else bad++;
      }
      for (const f of findings) if (state.fixState[f.id].status === 'running') state.fixState[f.id] = { status: 'err', message: 'нет ответа' };
      if (ok) toast(`Выполнено исправлений: ${ok}. Повторите замер, чтобы оценить ускорение.`, 'ok', 7000);
      if (bad) toast(`Не удалось выполнить: ${bad}. Подробности — в карточках.`, 'err', 7000);
      if (ok) $('#rerunBtn').classList.replace('ghost', 'primary');
    } catch (e) {
      for (const f of findings) state.fixState[f.id] = { status: 'err', message: e.message };
      toast(e.message, 'err', 8000);
    }
    renderFindings();
  }

  async function applyOne(id) {
    const f = state.result.analysis.findings.find((x) => x.id === id);
    if (!f || !f.fix) return;
    if (f.fix.confirm) {
      const ok = await modal('Подтверждение', `<p>${esc(f.fix.confirm)}</p>`, 'Применить', 'Отмена');
      if (!ok) return;
    } else if (f.fix.needs1CClosed) {
      const ok = await modal(f.fix.label, '<p>Перед выполнением закройте все окна 1С:Предприятие.</p>', 'Продолжить', 'Отмена');
      if (!ok) return;
    }
    await runFixes([f]);
  }

  $('#applyAllBtn').addEventListener('click', async () => {
    const list = bulkCandidates();
    if (!list.length) return;
    const isAdmin = state.discover && state.discover.isAdmin;
    const items = list.map((f) => `<li>${esc(f.fix.label)} — <span class="muted">${esc(f.title)}</span>${f.fix.admin && !isAdmin ? ' 🛡' : ''}</li>`).join('');
    const skipped = fixableFindings().filter((f) => f.fix.confirm && !(state.fixState[f.id] && state.fixState[f.id].status === 'ok'));
    const html = `<p>Будут выполнены следующие действия:</p><ul>${items}</ul>` +
      (list.some((f) => f.fix.admin) && !isAdmin ? '<p>🛡 — потребуется подтверждение прав администратора (окно UAC).</p>' : '') +
      (list.some((f) => f.fix.needs1CClosed) ? '<p><b>Закройте все окна 1С</b> перед продолжением — кэш не может быть очищен, пока 1С запущена.</p>' : '') +
      (skipped.length ? `<p class="muted">Требуют отдельного подтверждения и не включены: ${skipped.map((f) => esc(f.fix.label)).join(', ')}.</p>` : '');
    if (await modal('Применить исправления', html, 'Применить', 'Отмена')) await runFixes(list);
  });

  $('#exportBtn').addEventListener('click', async () => {
    if (!state.result) return;
    try {
      const p = await api.exportReport(state.result.id);
      if (p) toast('Отчёт сохранён: ' + p, 'ok', 7000);
    } catch (e) { toast(e.message, 'err'); }
  });

  // ------------------------------------------------------------ history
  async function loadHistory() {
    let hist = [];
    try { hist = await api.history(); } catch (e) { toast(e.message, 'err'); }
    const tb = $('#historyTable tbody');
    $('#historyEmpty').classList.toggle('hidden', hist.length > 0);
    tb.innerHTML = hist.map((h) => `<tr data-id="${esc(h.id)}">
      <td>${esc(fmtDate(h.date))}</td><td>${esc(h.base)}</td><td>${esc(h.platform)}</td>
      <td>${h.mode === 'launch' ? 'замер запуска' : 'проверка'}</td>
      <td>${h.mode === 'launch' ? esc(fmtMs(h.cleanMs)) + (h.status && h.status !== 'ready' ? ` <span class="muted small">(${esc(h.status)})</span>` : '') : '—'}</td>
      <td>${esc(h.score)} <span class="muted small">${esc(h.grade)}</span></td>
      <td class="small">${esc((h.fixes || []).join(', ')) || '<span class="muted">—</span>'}</td></tr>`).join('');
    $$('#historyTable tbody tr').forEach((tr) => tr.addEventListener('click', async () => {
      try {
        const r = await api.getResult(tr.dataset.id);
        if (!r) { toast('Подробные данные этого замера не сохранились', 'warn'); return; }
        await renderResults(r);
        showView('results');
      } catch (e) { toast(e.message, 'err'); }
    }));
    const runs = hist.filter((h) => h.mode === 'launch' && h.cleanMs).slice(0, 14).reverse();
    historyChart.setData(runs.map((h) => ({
      value: h.cleanMs,
      label: new Date(h.date).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }) + ' ' + new Date(h.date).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }),
      sub: String(h.base || '').slice(0, 16),
      color: h.cleanMs <= 8000 ? '#34c27a' : h.cleanMs <= 20000 ? '#9bd34b' : h.cleanMs <= 45000 ? '#f5a524' : '#ef4f56',
    })));
  }
  $('#clearHistoryBtn').addEventListener('click', async () => {
    if (!(await modal('Очистить историю', '<p>Удалить все сохранённые замеры?</p>', 'Удалить', 'Отмена'))) return;
    await api.clearHistory();
    loadHistory();
  });


  // ------------------------------------------------------------ фоновое наблюдение
  const watch = { status: null, days: 1, report: null, chart: null, memChart: null, loading: false };
  const hasWatch = typeof api.watchStatus === 'function';
  if (!hasWatch) $('.nav-item[data-view="watch"]').classList.add('hidden');

  function fillWatchBases() {
    const sel = $('#wBase');
    const cur = watch.status && watch.status.settings && watch.status.settings.watch.baseKey;
    sel.innerHTML = '<option value="">— без проверки сети —</option>' + state.bases.map((b) => `<option value="${esc(b.key)}">${esc(b.name)}${b.type === 'server' ? ' (сервер)' : b.type === 'web' ? ' (веб)' : /^\\\\/.test(b.path || '') ? ' (сеть)' : ''}</option>`).join('');
    const pick = cur || store.get('lastBase') || '';
    if (state.bases.find((b) => b.key === pick)) sel.value = pick;
  }

  function renderWatchStatus() {
    const st = watch.status;
    if (!st) return;
    const on = st.running;
    $('#wDot').classList.toggle('on', on);
    $('.nav-item[data-view="watch"]').classList.toggle('busy', on);
    $('#wTitle').textContent = on ? 'Наблюдение включено' : 'Наблюдение выключено';
    let sub = on ? `С ${fmtDate(st.startedAt)}` : 'Программа будет работать в области уведомлений и раз в минуту записывать нагрузку, зависания 1С, память и задержку до сервера.';
    if (on && st.target && st.target.host) sub += ` · сеть: ${st.target.host}:${st.target.port}`;
    if (on && st.last) sub += ` · сейчас CPU ${Math.round(st.last.cpu || 0)}%, диск ${Math.round(st.last.disk || 0)}%, память 1С ${st.last.onecWsMB || 0} МБ`;
    if (on && !st.last) sub += ' · первая запись появится через минуту';
    $('#wSub').textContent = sub;
    $('#wToggle').textContent = on ? 'Остановить' : 'Включить наблюдение';
    $('#wToggle').className = on ? 'btn ghost' : 'btn primary';
    $('#wBase').disabled = on;
    const set = st.settings || {};
    $('#wNotify').checked = !!(set.watch && set.watch.notify);
    $('#wAutostart').checked = !!set.autostart;
    if (set.weekly) {
      $('#wWeekly').checked = st.weeklyTask ? !!st.weeklyTask.enabled : !!set.weekly.enabled;
      $('#wWeekDay').value = String(set.weekly.day);
      $('#wWeekTime').value = set.weekly.time || '10:00';
    }
    const lw = set.lastWeekly;
    $('#wWeeklyLast').textContent = lw ? `Последняя проверка ${fmtDate(lw.at)}: ${lw.text}` : 'Проверка выполняет те же проверки, что и кнопка «Только проверка», и сравнивает результат с прошлой неделей.';
  }

  async function loadWatch() {
    if (!hasWatch) return;
    try {
      watch.status = await api.watchStatus();
      fillWatchBases();
      renderWatchStatus();
      await loadWatchReport();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function loadWatchReport() {
    if (watch.loading) return;
    watch.loading = true;
    try {
      const rep = await api.watchReport(watch.days);
      watch.report = rep;
      renderWatchReport(rep);
    } catch (e) { toast(e.message, 'err'); } finally { watch.loading = false; }
  }

  function renderWatchReport(rep) {
    const t = rep.totals || {};
    $('#wkFreeze').textContent = t.freezes || 0;
    $('#wkFreezeSub').textContent = t.freezes ? `суммарно ${fmtMs((t.hungSec || 0) * 1000)}, макс. ${fmtMs((t.longestFreezeSec || 0) * 1000)}` : 'нет';
    $('#wkMem').textContent = t.onecMaxMB ? fmtBytes(t.onecMaxMB * 1048576) : '—';
    $('#wkCpu').textContent = t.cpuAvg !== null && t.cpuAvg !== undefined ? Math.round(t.cpuAvg) + '%' : '—';
    $('#wkCpuSub').textContent = (t.events || {}).cpu ? `пиков: ${t.events.cpu}` : '';
    $('#wkLat').textContent = t.latAvg !== null && t.latAvg !== undefined ? String(t.latAvg).replace('.', ',') + ' мс' : '—';
    $('#wkLatSub').textContent = ((t.events || {}).netfail ? `обрывов: ${t.events.netfail}` : '') || (t.latAvg === null || t.latAvg === undefined ? 'база не выбрана или файловая' : '');
    $('#wkHours').textContent = (Math.round((t.minutes || 0) / 6) / 10).toString().replace('.', ',') + ' ч';
    $('#wkHoursSub').textContent = `1С работала ${(Math.round((t.onecMinutes || 0) / 6) / 10).toString().replace('.', ',')} ч`;
    if (!watch.chart) {
      watch.chart = new Charts.LineChart($('#wChart'), { clock: true, pad: { l: 58, r: 12, t: 10, b: 22 }, minWindowMs: 3600000, gapMs: 30 * 60000, series: [{ key: 'cpu', color: '#4c8dff', width: 1.5 }, { key: 'disk', color: '#f5a524', width: 1.5 }] });
      watch.memChart = new Charts.LineChart($('#wMemChart'), { clock: true, minWindowMs: 3600000, gapMs: 30 * 60000, yMin: 1024, yStep: 1024, pad: { l: 58, r: 12, t: 10, b: 22 }, yFmt: (v) => (v >= 1024 ? (v / 1024).toFixed(1).replace('.', ',') + ' ГБ' : Math.round(v) + ' МБ'), series: [{ key: 'memMB', color: '#34c27a', width: 1.5 }] });
    }
    watch.chart.setData(rep.series || []);
    watch.memChart.setData(rep.series || []);
    watch.chart.setMarkers((rep.events || []).filter((e) => e.type === 'freeze').slice(-30).map((e) => ({ t: e.t, label: '', color: 'rgba(239,79,86,.6)' })));
    $('#wAdvice').innerHTML = (rep.advice || []).map((a) => `<li class="${esc(a.severity)}">${esc(a.text)}</li>`).join('') || '<li>Данных пока нет — включите наблюдение и поработайте в 1С.</li>';
    const hours = rep.hours || [];
    const val = (h) => (h.events || 0) + (h.hungSec || 0) / 10;
    const maxV = Math.max(1, ...hours.map(val));
    $('#wHours').innerHTML = hours.map((h) => `<div class="${val(h) >= maxV * 0.6 && val(h) > 0 ? 'hot' : ''}" style="height:${Math.max(3, Math.round(val(h) / maxV * 100))}%" title="${h.h}:00 — событий: ${h.events}, зависаний: ${h.hungSec} с${h.cpu !== null ? `, CPU ${Math.round(h.cpu)}%` : ''}">${h.h % 3 === 0 ? `<span>${h.h}</span>` : ''}</div>`).join('');
    const evs = (rep.events || []).slice().reverse().slice(0, 150);
    const cls = { freeze: 'warn', mem32: 'err', memgrowth: 'warn', cpu: '', disk: 'warn', lowmem: 'warn', latency: 'warn', netfail: 'err' };
    $('#wEvents').innerHTML = evs.map((e) => `<li class="${cls[e.type] || ''}"><time>${esc(new Date(e.t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }))}</time><span><b>${esc(e.title || e.type)}.</b> ${esc(e.text || '')}</span></li>`).join('') || '<li class="muted"><span>Событий нет</span></li>';
  }

  if (hasWatch) {
    $('#wToggle').addEventListener('click', async () => {
      try {
        if (watch.status && watch.status.running) watch.status = Object.assign(watch.status, await api.watchStop());
        else {
          watch.status = Object.assign(watch.status || {}, await api.watchStart($('#wBase').value || null));
          toast('Наблюдение включено. При закрытии окна программа продолжит работать в области уведомлений.', 'ok', 7000);
        }
        await loadWatch();
      } catch (e) { toast(e.message, 'err'); }
    });
    $('#wNotify').addEventListener('change', (e) => api.watchNotify(e.target.checked).catch((err) => toast(err.message, 'err')));
    $('#wAutostart').addEventListener('change', (e) => api.watchAutostart(e.target.checked).catch((err) => toast(err.message, 'err')));
    const saveWeekly = async () => {
      try {
        await api.watchWeekly({ enabled: $('#wWeekly').checked, day: Number($('#wWeekDay').value), time: $('#wWeekTime').value || '10:00' });
        toast($('#wWeekly').checked ? 'Еженедельная проверка добавлена в Планировщик заданий' : 'Еженедельная проверка отключена', 'ok');
      } catch (e) { toast(e.message, 'err'); $('#wWeekly').checked = !$('#wWeekly').checked; }
    };
    $('#wWeekly').addEventListener('change', saveWeekly);
    $('#wWeekDay').addEventListener('change', () => { if ($('#wWeekly').checked) saveWeekly(); });
    $('#wWeekTime').addEventListener('change', () => { if ($('#wWeekly').checked) saveWeekly(); });
    $('#wWeeklyNow').addEventListener('click', async () => {
      const btn = $('#wWeeklyNow');
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner"></span> Проверка…';
      try {
        const sum = await api.watchWeeklyNow();
        toast(sum.text, sum.newProblems && sum.newProblems.length ? 'warn' : 'ok', 9000);
        await loadWatch();
      } catch (e) { toast(e.message, 'err'); } finally { btn.disabled = false; btn.textContent = 'Проверить сейчас'; }
    });
    $$('#wPeriod button').forEach((b) => b.addEventListener('click', () => {
      $$('#wPeriod button').forEach((x) => x.classList.toggle('active', x === b));
      watch.days = Number(b.dataset.d);
      loadWatchReport();
    }));
    $('#wExport').addEventListener('click', async () => {
      try { const f = await api.watchExport(watch.days); if (f) toast('Отчёт сохранён: ' + f, 'ok'); } catch (e) { toast(e.message, 'err'); }
    });
    if (api.onAppEvent) {
      let lastReload = 0;
      api.onAppEvent(async (ch, payload) => {
        if (ch === 'watch:status') {
          const prevLast = watch.status && watch.status.last && watch.status.last.t;
          watch.status = Object.assign(watch.status || {}, payload);
          renderWatchStatus();
          const active = $('#view-watch').classList.contains('active');
          if (active && payload.last && payload.last.t !== prevLast && Date.now() - lastReload > 55000) { lastReload = Date.now(); loadWatchReport(); }
        } else if (ch === 'nav') {
          showView(payload);
        } else if (ch === 'open-result') {
          try { const r = await api.getResult(payload); if (r) { await renderResults(r); showView('results'); } } catch (e) { /* ignore */ }
        }
      });
    }
  }

  // ------------------------------------------------------------ init
  (async function init() {
    try {
      state.info = await api.info();
      $('#appVersion').textContent = 'Версия ' + state.info.version;
      $('#aboutVersion').textContent = 'v' + state.info.version;
      if (state.info.demo) {
        $('#envBadge').classList.remove('hidden');
        $('#envBadge').title = 'Работа с имитацией: компьютер, 1С и замеры смоделированы';
      }
    } catch (e) { /* ignore */ }
    doDiscover();
  })();
})();
