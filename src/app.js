/*!
 * PULSEPROOF · 脉证 — interaction layer, Canvas oscilloscope, ledger UI.
 * Original implementation. MIT licensed. No external dependencies.
 */
(function () {
  'use strict';

  const PP = window.PP;
  if (!PP) throw new Error('PULSEPROOF engine failed to load');

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const TAU = Math.PI * 2;
  const MONO = 'Consolas, "SFMono-Regular", "Liberation Mono", ui-monospace, monospace';
  const SANS = '"Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", sans-serif';
  const prefersReduced = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  const COLORS = {
    grid: 'rgba(145, 182, 204, 0.13)',
    gridStrong: 'rgba(145, 182, 204, 0.22)',
    panel: 'rgba(7, 14, 24, 0.64)',
    panelStroke: 'rgba(145, 182, 204, 0.16)',
    axis: '#7d9caf',
    laneMuted: 'rgba(156, 189, 210, 0.48)',
    cursor: '#ffd44f',
    pinPass: '#8fb7ff',
    pinFail: '#ff6b6b',
    fail: '#ff6b6b',
    ink: '#eaf2f6'
  };
  const KIND_COLORS = {
    start: '#ff9478',
    data: '#62ead7',
    parity: '#ffd166',
    stop: '#9fe0a4'
  };

  const els = {
    form: $('#benchForm'),
    uartFields: $('#uartFields'),
    spiFields: $('#spiFields'),
    uartPayload: $('#uartPayload'),
    uartPayloadError: $('#uartPayloadError'),
    uartAscii: $('#uartAscii'),
    spiTx: $('#spiTx'),
    spiRx: $('#spiRx'),
    spiError: $('#spiError'),
    spiModeHint: $('#spiModeHint'),
    faultSelect: $('#faultSelect'),
    faultHint: $('#faultHint'),
    runStatus: $('#runStatus'),
    runBtn: $('#runBtn'),
    scope: $('#scope'),
    scopeChips: $('#scopeChips'),
    scopeProtocol: $('#scopeProtocol'),
    scopeConfig: $('#scopeConfig'),
    scopeDuration: $('#scopeDuration'),
    canvas: $('#waveCanvas'),
    cursorTime: $('#cursorTime'),
    cursorValues: $('#cursorValues'),
    scopeNote: $('#scopeNote'),
    viewRange: $('#viewRange'),
    zoomOut: $('#zoomOut'),
    zoomIn: $('#zoomIn'),
    zoomFit: $('#zoomFit'),
    scanBtn: $('#scanBtn'),
    scanLabel: $('#scanLabel'),
    exportVcd: $('#exportVcd'),
    exportReport: $('#exportReport'),
    exportAnnounce: $('#exportAnnounce'),
    verdictCard: $('#verdictCard'),
    verdictIcon: $('#verdictIcon'),
    verdictTitle: $('#verdictTitle'),
    verdictMessage: $('#verdictMessage'),
    statChecks: $('#statChecks'),
    statGroups: $('#statGroups'),
    statTime: $('#statTime'),
    testList: $('#testList'),
    testCountLabel: $('#testCountLabel'),
    testDetail: $('#testDetail'),
    detailEyebrow: $('#detailEyebrow'),
    detailTitle: $('#detailTitle'),
    detailBadge: $('#detailBadge'),
    detailDescription: $('#detailDescription'),
    detailExpected: $('#detailExpected'),
    detailObserved: $('#detailObserved'),
    detailAt: $('#detailAt'),
    detailCheckSummary: $('#detailCheckSummary'),
    detailChecks: $('#detailChecks'),
    detailLocateNote: $('#detailLocateNote'),
    locateTest: $('#locateTest')
  };

  const state = {
    protocol: 'uart',
    faultByProtocol: { uart: 'none', spi: 'none' },
    sample: null,
    result: null,
    selectedTestId: null,
    cursorNs: 0,
    zoom: 1,
    viewStartNs: 0,
    viewSpanNs: 1,
    lastOverallOk: null,
    geom: null,
    sweep: null,
    raf: 0,
    drag: null,
    lastCanvasW: 0,
    lastCanvasH: 0,
    lastCanvasDpr: 0
  };

  let runTimer = 0;

  /* ───────────────────────── helpers ───────────────────────── */

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function trimNum(n, digits) {
    const s = Number(n).toFixed(digits);
    return s.indexOf('.') >= 0 ? s.replace(/\.?0+$/, '') : s;
  }

  function formatTime(ns) {
    if (!Number.isFinite(ns)) return '—';
    const a = Math.abs(ns);
    if (a >= 1e6) return trimNum(ns / 1e6, 3) + ' ms';
    if (a >= 1000) return trimNum(ns / 1000, 2) + ' µs';
    return trimNum(ns, 1) + ' ns';
  }

  function formatTimePrecise(ns) {
    if (!Number.isFinite(ns)) return '—';
    const a = Math.abs(ns);
    if (a >= 1e6) return trimNum(ns / 1e6, 3) + ' ms';
    if (a >= 1000) return trimNum(ns / 1000, 2) + ' µs';
    return Math.round(ns) + ' ns';
  }

  function formatTick(ns, spanNs) {
    if (Math.abs(ns) < 1e-6) return '0';
    if (spanNs >= 1e6) return trimNum(ns / 1e6, 3) + ' ms';
    if (spanNs >= 1000) return trimNum(ns / 1000, spanNs < 25000 ? 2 : 1) + ' µs';
    return trimNum(ns, 0) + ' ns';
  }

  function niceStep(raw) {
    if (!Number.isFinite(raw) || raw <= 0) return 1;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / mag;
    const factor = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
    return factor * mag;
  }

  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function selectedTest() {
    if (!state.result) return null;
    return state.result.tests.find((t) => t.id === state.selectedTestId) || state.result.tests[0] || null;
  }

  function testIndex(id) {
    if (!state.result) return -1;
    return state.result.tests.findIndex((t) => t.id === id);
  }

  function setRunStatus(kind, text) {
    els.runStatus.dataset.state = kind;
    const span = els.runStatus.querySelector('span');
    if (span) span.textContent = text;
  }

  function announceExport(text) {
    els.exportAnnounce.textContent = text;
  }

  /* ───────────────────────── form reading / validation ───────────────────────── */

  function checkedValue(name) {
    const node = els.form.querySelector(`input[name="${name}"]:checked`);
    return node ? node.value : null;
  }

  function currentUartFaults() {
    return PP.uartFaults({
      baud: Number(checkedValue('uartBaud') || 115200),
      dataBits: 8,
      parity: checkedValue('uartParity') || 'none',
      stopBits: Number(checkedValue('uartStop') || 1)
    });
  }

  function modeHint() {
    const mode = Number(checkedValue('spiMode') || 0);
    const cpol = mode >> 1;
    const cpha = mode & 1;
    return `Mode ${mode} · CPOL=${cpol} · CPHA=${cpha} · 空闲时钟为${cpol ? '高' : '低'}，${cpha ? '后沿' : '前沿'}采样。`;
  }

  function updateModeHint() {
    els.spiModeHint.textContent = modeHint();
  }

  function syncFaultOptions() {
    const proto = state.protocol;
    const faults = proto === 'uart' ? currentUartFaults() : PP.spiFaults();
    const wanted = state.faultByProtocol[proto] || 'none';
    els.faultSelect.innerHTML = faults
      .map((f) => `<option value="${escapeHtml(f.id)}">${escapeHtml(f.label)}</option>`)
      .join('');
    if (faults.some((f) => f.id === wanted)) {
      els.faultSelect.value = wanted;
    } else {
      els.faultSelect.value = 'none';
      state.faultByProtocol[proto] = 'none';
    }
    const def = faults.find((f) => f.id === els.faultSelect.value) || faults[0];
    els.faultHint.textContent = def ? def.description : '';
  }

  function setFieldError(input, errorEl, message) {
    if (message) {
      input.setAttribute('aria-invalid', 'true');
      errorEl.textContent = message;
      errorEl.hidden = false;
    } else {
      input.removeAttribute('aria-invalid');
      errorEl.textContent = '';
      errorEl.hidden = true;
    }
  }

  // Reads the active protocol's fields. Returns { kind, payload, config } or null.
  // showErrors controls inline text only; the inputs always reflect the live state.
  function readForm(showErrors) {
    if (state.protocol === 'uart') {
      const parsed = PP.parseHex(els.uartPayload.value, PP.MAX_BYTES);
      if (showErrors) setFieldError(els.uartPayload, els.uartPayloadError, parsed.ok ? '' : parsed.error);
      if (!parsed.ok) {
        els.uartAscii.textContent = '—';
        return null;
      }
      els.uartAscii.textContent = PP.asciiPreview(parsed.bytes);
      return {
        payload: { bytes: parsed.bytes },
        config: {
          baud: Number(checkedValue('uartBaud') || 115200),
          dataBits: 8,
          parity: checkedValue('uartParity') || 'none',
          stopBits: Number(checkedValue('uartStop') || 1)
        }
      };
    }

    const tx = PP.parseHex(els.spiTx.value, PP.MAX_BYTES);
    const rx = PP.parseHex(els.spiRx.value, PP.MAX_BYTES);
    let txError = tx.ok ? '' : `TX：${tx.error}`;
    let rxError = rx.ok ? '' : `RX：${rx.error}`;
    let joint = '';
    if (tx.ok && rx.ok && tx.bytes.length !== rx.bytes.length) {
      joint = `TX 与 RX 必须等长（当前 TX ${tx.bytes.length} 字节，RX ${rx.bytes.length} 字节）。`;
    }
    if (showErrors) {
      setFieldError(els.spiTx, els.spiError, joint || txError || (tx.ok ? '' : 'TX 输入有误'));
      setFieldError(els.spiRx, els.spiError, joint || rxError || (rx.ok ? '' : 'RX 输入有误'));
      if (joint) {
        els.spiError.textContent = joint;
        els.spiError.hidden = false;
      } else if (!tx.ok || !rx.ok) {
        els.spiError.textContent = [txError, rxError].filter(Boolean).join(' ');
        els.spiError.hidden = false;
      } else {
        els.spiError.textContent = '';
        els.spiError.hidden = true;
      }
    }
    if (!tx.ok || !rx.ok || joint) return null;
    return {
      payload: { tx: tx.bytes, rx: rx.bytes },
      config: {
        freqKHz: Number(checkedValue('spiClock') || 1000),
        mode: Number(checkedValue('spiMode') || 0),
        order: checkedValue('spiOrder') || 'msb'
      }
    };
  }

  /* ───────────────────────── run / selection ───────────────────────── */

  function showInvalidState() {
    setRunStatus('invalid', '输入有误 · 保留上一次有效波形');
  }

  function runNow() {
    clearTimeout(runTimer);
    stopSweep();
    const spec = readForm(true);
    if (!spec) {
      showInvalidState();
      return;
    }

    // The fault dropdown is refreshed when parity changes; keep it authoritative.
    state.faultByProtocol[state.protocol] = els.faultSelect.value || 'none';

    let sample;
    try {
      sample = state.protocol === 'uart'
        ? PP.encodeUART({ bytes: spec.payload.bytes, config: spec.config, fault: state.faultByProtocol.uart })
        : PP.encodeSPI({ tx: spec.payload.tx, rx: spec.payload.rx, config: spec.config, fault: state.faultByProtocol.spi });
    } catch (err) {
      setRunStatus('invalid', `无法生成波形 · ${err.message}`);
      return;
    }

    const result = PP.runAssertions(sample);
    const prevHadResult = !!state.result;
    const prevSelected = state.selectedTestId;
    const prevOk = state.lastOverallOk;
    const firstFailure = result.tests.find((t) => !t.pass);
    let selected;
    if (firstFailure) {
      selected = firstFailure.id;
    } else if (prevHadResult && prevSelected && result.tests.some((t) => t.id === prevSelected) && prevOk === true) {
      selected = prevSelected;
    } else {
      selected = result.tests[0] ? result.tests[0].id : null;
    }

    state.sample = sample;
    state.result = result;
    state.lastOverallOk = result.ok;
    state.selectedTestId = selected;
    state.zoom = 1;
    state.viewSpanNs = sample.duration;
    state.viewStartNs = 0;
    const focus = selectedTest();
    state.cursorNs = focus ? clamp(focus.focusAt, 0, sample.duration) : 0;

    renderAll();
  }

  function selectTest(id, options = {}) {
    if (!state.result) return;
    const test = state.result.tests.find((t) => t.id === id);
    if (!test) return;
    stopSweep();
    state.selectedTestId = test.id;
    state.cursorNs = clamp(test.focusAt, 0, state.sample.duration);
    if (options.pan !== false) ensureTimeVisible(state.cursorNs);
    renderTestList();
    renderDetail();
    updateScopeNote();
    updateCursorReadout();
    updateViewRange();
    drawScope();
  }

  function ensureTimeVisible(t, bias = 0.42) {
    if (!state.sample) return;
    const start = state.viewStartNs;
    const end = start + state.viewSpanNs;
    if (t < start || t > end) {
      state.viewStartNs = clamp(t - state.viewSpanNs * bias, 0, Math.max(0, state.sample.duration - state.viewSpanNs));
    }
  }

  /* ───────────────────────── DOM rendering ───────────────────────── */

  function renderVerdict() {
    const r = state.result;
    if (!r) return;
    els.verdictCard.dataset.state = r.ok ? 'pass' : 'fail';
    els.verdictIcon.textContent = r.ok ? '✓' : '×';
    els.verdictTitle.textContent = r.ok ? '全部通过' : `${r.failedTests} 组断言未通过`;
    els.verdictMessage.textContent = r.ok
      ? `${r.totalTests} 组断言、${r.totalChecks} 项检查全部通过。当前激励与协议一致，波形可以签字。`
      : `${r.failedTests} 组断言、${r.failedChecks} 项检查失败。第一次偏差已钉在波形上，点击任意一组查看预期与实测。`;
    els.statChecks.textContent = `${r.passedChecks} / ${r.totalChecks}`;
    els.statGroups.textContent = `${r.passedTests} / ${r.totalTests}`;
    els.statTime.textContent = `${r.durationMs.toFixed(2)} ms`;

    if (r.ok) {
      setRunStatus('pass', `清洁激励 · ${r.passedTests} / ${r.totalTests} 组通过 · ${r.totalChecks} 项检查`);
    } else {
      setRunStatus('fail', `故障注入已捕获 · ${r.failedTests} 组失败 / ${r.failedChecks} 项检查`);
    }
  }

  function renderTestList() {
    const r = state.result;
    if (!r) return;
    els.testCountLabel.textContent = `${r.totalTests} 组 · ${r.passedTests} 通过`;
    els.testList.innerHTML = r.tests.map((t) => {
      const active = t.id === state.selectedTestId;
      const passCount = t.checks.length - t.failedCount;
      return `<div class="test-list-item" role="listitem">
        <button type="button" class="test-row ${t.pass ? 'is-pass' : 'is-fail'} ${active ? 'is-active' : ''}" data-test-id="${escapeHtml(t.id)}" aria-pressed="${active ? 'true' : 'false'}">
          <span class="test-status" aria-hidden="true">${t.pass ? '✓' : '×'}</span>
          <span class="test-copy"><span class="test-id">${escapeHtml(t.id)}</span><span class="test-name">${escapeHtml(t.title)}</span></span>
          <span class="test-score"><span class="sr-only">${t.pass ? '通过' : '失败'}，通过 ${passCount} / ${t.checks.length} 项</span><span aria-hidden="true">${passCount}/${t.checks.length}</span></span>
        </button>
      </div>`;
    }).join('');
  }

  function checkRow(c) {
    return `<div class="check-row ${c.pass ? 'is-pass' : 'is-fail'}">
      <span class="check-mark" aria-hidden="true">${c.pass ? '✓' : '×'}</span>
      <span class="check-label">${escapeHtml(c.label)}</span>
      <span class="check-values"><span><em>预期</em> <code>${escapeHtml(c.expected)}</code></span><span><em>实测</em> <code>${escapeHtml(c.observed)}</code></span></span>
    </div>`;
  }

  function renderDetail() {
    const t = selectedTest();
    const r = state.result;
    if (!t || !r) return;
    const idx = testIndex(t.id);
    els.testDetail.dataset.state = t.pass ? 'pass' : 'fail';
    els.detailEyebrow.textContent = `TEST DETAIL · ${String(idx + 1).padStart(2, '0')} / ${String(r.totalTests).padStart(2, '0')} · ${t.id}`;
    els.detailTitle.textContent = t.title;
    els.detailBadge.textContent = t.pass ? 'PASS' : 'FAIL';
    els.detailDescription.textContent = t.description;

    const failed = t.checks.filter((c) => !c.pass);
    const passed = t.checks.filter((c) => c.pass);
    const focus = failed[0] || t.checks[0] || null;
    els.detailExpected.textContent = focus ? focus.expected : '—';
    els.detailObserved.textContent = focus ? focus.observed : '—';
    if (focus) {
      const ch = focus.channel ? ` · ${focus.channel.toUpperCase()}` : '';
      els.detailAt.textContent = `${formatTimePrecise(focus.at)}${ch}`;
    } else {
      els.detailAt.textContent = '—';
    }

    const total = t.checks.length;
    els.detailCheckSummary.textContent = failed.length
      ? `${passed.length} / ${total} 通过 · ${failed.length} 项失败`
      : `${total} / ${total} 通过`;
    let shown;
    if (failed.length) shown = failed.slice(0, 6).concat(passed.slice(0, Math.max(0, 6 - Math.min(6, failed.length))));
    else shown = passed.slice(0, 6);
    const extra = total - shown.length;
    els.detailChecks.innerHTML = shown.map(checkRow).join('')
      + (extra > 0 ? `<p class="checks-more">另有 ${extra} 项检查未逐行展开${failed.length ? '；上方优先显示失败项' : '，全部通过'}。</p>` : '');

    if (failed.length) {
      els.detailLocateNote.textContent = `已选失败检查 · 采样点 ${formatTimePrecise(focus.at)}${focus.channel ? ' · ' + focus.channel.toUpperCase() : ''}`;
      els.locateTest.dataset.state = 'fail';
    } else {
      els.detailLocateNote.textContent = `探针已对准该组首个检查 · ${formatTimePrecise(focus.at)}${focus.channel ? ' · ' + focus.channel.toUpperCase() : ''}`;
      els.locateTest.dataset.state = 'pass';
    }
    els.locateTest.setAttribute('aria-label', `在波形上定位 ${t.id} ${t.title} 的采样点`);
  }

  function sampleConfigLabel(sample) {
    if (sample.protocol === 'uart') {
      const c = sample.config;
      const p = c.parity === 'none' ? 'N' : c.parity === 'even' ? 'E' : 'O';
      return `${c.dataBits}${p}${c.stopBits} · ${c.baud} baud`;
    }
    const c = sample.config;
    return `MODE ${c.mode} · ${c.freqKHz >= 1000 ? c.freqKHz / 1000 + ' MHz' : c.freqKHz + ' kHz'} · ${c.order.toUpperCase()}`;
  }

  function updateScopeNote() {
    const t = selectedTest();
    if (!t) {
      els.scopeNote.textContent = '把指针移到波形上读出电平。';
      els.scopeNote.dataset.state = 'neutral';
      return;
    }
    els.scopeNote.dataset.state = t.pass ? 'pass' : 'fail';
    if (t.pass) {
      els.scopeNote.textContent = `探针 ${t.id} · ${t.title} ｜ 采样点 ${formatTimePrecise(t.focusAt)} · 通过`;
    } else {
      els.scopeNote.textContent = `失败探针 ${t.id} · ${t.title} ｜ 采样点 ${formatTimePrecise(t.focusAt)} · ${t.failedCount} 项检查失败`;
    }
  }

  function updateViewRange() {
    if (!state.sample) return;
    const start = state.viewStartNs;
    const end = start + state.viewSpanNs;
    els.viewRange.textContent = state.zoom <= 1.001
      ? `窗口 0–${formatTime(state.sample.duration)}`
      : `窗口 ${formatTime(start)}–${formatTime(end)} · ${state.zoom.toFixed(1)}×`;
    els.zoomIn.disabled = state.zoom >= 63.99;
    els.zoomOut.disabled = state.zoom <= 1.001;
  }

  function updateCursorReadout() {
    const s = state.sample;
    if (!s) return;
    const t = clamp(state.cursorNs, 0, s.duration);
    els.cursorTime.textContent = `t = ${formatTimePrecise(t)}`;
    els.cursorValues.textContent = s.channels
      .map((c) => `${c.label} = ${PP.valueAt(s.transitions[c.id], t)}`)
      .join(' · ');
  }

  function updateCanvasAria() {
    const s = state.sample;
    const r = state.result;
    if (!s || !r) return;
    let payload;
    if (s.protocol === 'uart') payload = `发送字节 ${PP.formatHex(s.request.bytes)}`;
    else payload = `MOSI ${PP.formatHex(s.request.tx)}，MISO ${PP.formatHex(s.request.rx)}`;
    const verdict = r.ok ? `${r.totalTests} 组断言通过` : `${r.failedTests} 组断言失败，已选 ${state.selectedTestId}`;
    els.canvas.setAttribute('aria-label', `${s.protocol.toUpperCase()} 波形，${payload}，${sampleConfigLabel(s)}，时长 ${formatTime(s.duration)}，${verdict}。方向键移动游标，加减号缩放时间轴。`);
    els.canvas.textContent = `${s.protocol.toUpperCase()} 波形：${payload}（${sampleConfigLabel(s)}），时长 ${formatTime(s.duration)}。${verdict}。`;
  }

  function renderScope() {
    const s = state.sample;
    if (!s) return;
    els.scope.dataset.protocol = s.protocol;
    els.scopeProtocol.textContent = s.protocol.toUpperCase();
    els.scopeConfig.textContent = sampleConfigLabel(s);
    els.scopeDuration.textContent = `DURATION · ${formatTime(s.duration)}`;
    els.scopeChips.innerHTML = s.channels
      .map((c) => `<span class="scope-chip" data-channel="${escapeHtml(c.id)}"><i style="background:${escapeHtml(c.color)}"></i>${escapeHtml(c.label)}</span>`)
      .join('');
    updateViewRange();
    updateCursorReadout();
    updateScopeNote();
    updateCanvasAria();
    drawScope();
  }

  function renderAll() {
    renderVerdict();
    renderTestList();
    renderDetail();
    renderScope();
  }

  /* ───────────────────────── canvas oscilloscope ───────────────────────── */

  function fitCanvas() {
    const c = els.canvas;
    const rect = c.getBoundingClientRect();
    const cssW = Math.max(1, Math.round(rect.width));
    const cssH = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    const pixelW = Math.max(1, Math.round(cssW * dpr));
    const pixelH = Math.max(1, Math.round(cssH * dpr));
    if (state.lastCanvasW !== cssW || state.lastCanvasH !== cssH || state.lastCanvasDpr !== dpr || c.width !== pixelW || c.height !== pixelH) {
      c.width = pixelW;
      c.height = pixelH;
      state.lastCanvasW = cssW;
      state.lastCanvasH = cssH;
      state.lastCanvasDpr = dpr;
    }
    const ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w: cssW, h: cssH, dpr };
  }

  function laneLayout(sample, w, h, x0, x1, yTop, yBot) {
    const lanes = [];
    if (sample.protocol === 'uart') {
      const compact = w < 430;
      const left = compact ? 34 : 52;
      const width = w - left - 12;
      x0 = left;
      x1 = w - 12;
      const laneTop = yTop + 6;
      const laneBottom = yBot - 6;
      const cellY = laneBottom - 28;
      const cellH = 20;
      const low = Math.min(laneBottom - 44, cellY - 20);
      const high = laneTop + Math.max(22, Math.min(62, (low - laneTop) * 0.25));
      lanes.push({
        id: 'tx', label: 'TX', color: sample.channels[0].color,
        top: laneTop, bottom: laneBottom, center: (laneTop + laneBottom) / 2,
        high, low
      });
      return {
        x0, x1, width, compact, lanes, cellY, cellH,
        yTop, yBot, h, w
      };
    }

    const compact = w < 430;
    const left = compact ? 46 : 62;
    x0 = left;
    x1 = w - 12;
    const width = w - left - 12;
    const laneTop = yTop + 5;
    const laneBottom = yBot - 5;
    const gap = 6;
    const laneH = (laneBottom - laneTop - gap * (sample.channels.length - 1)) / sample.channels.length;
    sample.channels.forEach((c, i) => {
      const top = laneTop + i * (laneH + gap);
      const bottom = top + laneH;
      const center = (top + bottom) / 2;
      const amp = Math.max(9, Math.min(22, laneH * 0.27));
      lanes.push({
        id: c.id, label: c.label, color: c.color,
        top, bottom, center, high: center - amp, low: center + amp
      });
    });
    return { x0, x1, width, compact, lanes, cellY: null, cellH: 0, yTop, yBot, h, w };
  }

  function drawGrid(ctx, g, sample) {
    const { x0, x1, yTop, yBot, w, compact } = g;
    const span = state.viewSpanNs;
    const start = state.viewStartNs;
    const end = start + span;
    ctx.save();
    ctx.fillStyle = COLORS.panel;
    roundRect(ctx, x0, yTop, x1 - x0, yBot - yTop, 9);
    ctx.fill();
    ctx.strokeStyle = COLORS.panelStroke;
    ctx.lineWidth = 1;
    ctx.stroke();

    // Vertical time grid + bottom tick labels.
    const targetTicks = Math.max(3, Math.floor((x1 - x0) / (compact ? 66 : 92)));
    const step = niceStep(span / targetTicks);
    ctx.font = `10px ${MONO}`;
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 1;
    for (let k = Math.ceil((start - step * 1e-6) / step); k * step <= end + step * 1e-6; k++) {
      const t = k * step;
      const x = x0 + ((t - start) / span) * (x1 - x0);
      if (x < x0 - 0.5 || x > x1 + 0.5) continue;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, yTop + 1);
      ctx.lineTo(Math.round(x) + 0.5, yBot - 1);
      ctx.strokeStyle = COLORS.grid;
      ctx.stroke();
      ctx.fillStyle = COLORS.axis;
      const label = formatTick(t, span);
      let align = 'center';
      if (x < x0 + 22) align = 'left';
      else if (x > x1 - 22) align = 'right';
      ctx.textAlign = align;
      ctx.fillText(label, x, yBot + 19);
    }
    // Horizontal time axis caption.
    ctx.fillStyle = 'rgba(157,188,208,.42)';
    ctx.font = `9px ${MONO}`;
    ctx.textAlign = 'right';
    ctx.fillText('TIME →', x1 - 2, yTop + 12);

    // Horizontal separators for multi-lane buses.
    if (g.lanes.length > 1) {
      for (let i = 1; i < g.lanes.length; i++) {
        const y = g.lanes[i].top - 3.5;
        ctx.beginPath();
        ctx.moveTo(x0 + 8, y);
        ctx.lineTo(x1 - 8, y);
        ctx.strokeStyle = 'rgba(145,182,204,.09)';
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function txPath(ctx, lane, points) {
    if (!points.length) return;
    ctx.beginPath();
    const v0 = points[0].v;
    ctx.moveTo(points[0].x, v0 ? lane.high : lane.low);
    let prev = v0;
    for (let i = 1; i < points.length; i++) {
      const p = points[i];
      const y0 = prev ? lane.high : lane.low;
      const y1 = p.v ? lane.high : lane.low;
      ctx.lineTo(p.x, y0);
      ctx.lineTo(p.x, y1);
      prev = p.v;
    }
    ctx.lineTo(points[points.length - 1].endX, prev ? lane.high : lane.low);
  }

  function drawWave(ctx, lane, transitions, g) {
    const start = state.viewStartNs;
    const end = start + state.viewSpanNs;
    const span = state.viewSpanNs;
    const { x0, x1 } = g;
    let v = PP.valueAt(transitions, start);
    const points = [{ x: x0, v, endX: x1 }];
    for (const e of transitions) {
      if (e.t <= start) continue;
      if (e.t >= end) break;
      v = e.v;
      points.push({ x: x0 + ((e.t - start) / span) * (x1 - x0), v, endX: x1 });
    }
    points[points.length - 1].endX = x1;
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    txPath(ctx, lane, points);
    ctx.globalAlpha = 0.21;
    ctx.strokeStyle = lane.color;
    ctx.lineWidth = g.compact ? 6.5 : 8;
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = lane.color;
    ctx.lineWidth = g.compact ? 2 : 2.3;
    ctx.stroke();
    ctx.restore();
  }

  function sampleDot(ctx, x, y, color, r = 2.5) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fillStyle = '#0e1b29';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = color;
    ctx.stroke();
    ctx.restore();
  }

  function drawFault(ctx, g, s) {
    if (!s.fault) return;
    const region = s.fault.region;
    const lane = g.lanes.find((l) => l.id === region.channel) || g.lanes[0];
    const start = state.viewStartNs;
    const end = start + state.viewSpanNs;
    const span = state.viewSpanNs;
    const xa = Math.max(g.x0, g.x0 + ((region.t0 - start) / span) * (g.x1 - g.x0));
    const xb = Math.min(g.x1, g.x0 + ((region.t1 - start) / span) * (g.x1 - g.x0));
    if (xb - xa < 1.5) return;
    ctx.save();
    ctx.fillStyle = 'rgba(255, 102, 102, 0.105)';
    ctx.fillRect(xa, lane.top, xb - xa, lane.bottom - lane.top);
    ctx.strokeStyle = 'rgba(255, 126, 126, 0.36)';
    ctx.setLineDash([3, 4]);
    ctx.strokeRect(Math.round(xa) + 0.5, Math.round(lane.top) + 0.5, Math.max(1, Math.round(xb - xa) - 1), Math.max(1, Math.round(lane.bottom - lane.top) - 1));
    ctx.setLineDash([]);
    const label = '故障注入 · ' + s.fault.label;
    ctx.font = `600 10px ${SANS}`;
    if (xb - xa > ctx.measureText(label).width + 16) {
      ctx.fillStyle = 'rgba(255, 173, 173, 0.96)';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(label, xa + 6, lane.top + 5);
    }
    ctx.restore();
  }

  function drawUartAnnotations(ctx, g, s) {
    const start = state.viewStartNs;
    const end = start + state.viewSpanNs;
    const span = state.viewSpanNs;
    const toX = (t) => g.x0 + ((t - start) / span) * (g.x1 - g.x0);
    const lane = g.lanes[0];

    // Frame labels and brackets in the top gutter.
    for (const f of s.frames) {
      const xa = Math.max(g.x0, toX(f.start));
      const xb = Math.min(g.x1, toX(f.end));
      if (xb - xa < 20) continue;
      const bad = f.phases.some((p) => p.mutated);
      ctx.save();
      ctx.strokeStyle = bad ? 'rgba(255, 143, 143, 0.8)' : 'rgba(166, 204, 226, 0.42)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(xa + 1, 28.5);
      ctx.lineTo(xa + 1, 24.5);
      ctx.lineTo(xb - 1, 24.5);
      ctx.lineTo(xb - 1, 28.5);
      ctx.stroke();
      ctx.font = `600 10px ${MONO}`;
      ctx.fillStyle = bad ? '#ffb1b1' : '#b7cbdb';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      const cw = xb - xa;
      let label;
      if (cw < 72) label = `F${f.index + 1}`;
      else if (cw < 132) label = `FRAME ${f.index + 1} · ${PP.hexByte(f.byte)}`;
      else label = `FRAME ${f.index + 1} · ${PP.hexByte(f.byte)} · ${s.meta.frameBits} bits`;
      ctx.fillText(label, (xa + xb) / 2, 18);
      ctx.restore();
    }

    // Sample dots at bit midpoints.
    ctx.save();
    for (const a of s.annotations) {
      if (a.t1 < start || a.t0 > end) continue;
      const cellPx = ((a.t1 - a.t0) / span) * (g.x1 - g.x0);
      if (cellPx < 9) continue;
      const mid = (a.t0 + a.t1) / 2;
      const x = toX(mid);
      if (x < g.x0 || x > g.x1) continue;
      const y = a.value ? lane.high : lane.low;
      const color = a.mutated ? COLORS.fail : (KIND_COLORS[a.kind] || lane.color);
      sampleDot(ctx, x, y, color, g.compact ? 2.2 : 2.6);
    }
    ctx.restore();

    // Bit-cell boxes beneath the waveform.
    for (const a of s.annotations) {
      if (a.t1 < start || a.t0 > end) continue;
      const xa = Math.max(g.x0, toX(a.t0));
      const xb = Math.min(g.x1, toX(a.t1));
      const wa = xb - xa;
      if (wa < 8) continue;
      const color = a.mutated ? COLORS.fail : (KIND_COLORS[a.kind] || lane.color);
      ctx.save();
      roundRect(ctx, xa + 1, g.cellY, Math.max(2, wa - 2), g.cellH, 4);
      ctx.globalAlpha = a.mutated ? 0.2 : 0.105;
      ctx.fillStyle = color;
      ctx.fill();
      ctx.globalAlpha = a.mutated ? 0.9 : 0.48;
      ctx.strokeStyle = color;
      ctx.lineWidth = a.mutated ? 1.3 : 0.9;
      ctx.stroke();
      ctx.globalAlpha = 1;
      if (wa >= 23) {
        let label = a.label;
        if (wa < 38) {
          if (a.kind === 'start') label = 'S';
          else if (a.kind === 'parity') label = 'P';
          else if (a.kind === 'stop') label = 'ST';
        }
        if (wa < 48 && a.kind === 'data') label = `D${a.bitIndex}`;
        ctx.font = `${a.mutated ? '700' : '600'} ${wa < 30 ? 8.5 : 9.5}px ${MONO}`;
        ctx.fillStyle = a.mutated ? '#ffd0d0' : color;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, (xa + xb) / 2, g.cellY + g.cellH / 2 + 0.5);
      }
      ctx.restore();
    }
  }

  function drawSpiAnnotations(ctx, g, s) {
    const start = state.viewStartNs;
    const end = start + state.viewSpanNs;
    const span = state.viewSpanNs;
    const toX = (t) => g.x0 + ((t - start) / span) * (g.x1 - g.x0);
    const m = s.meta;

    // Byte brackets in the top gutter.
    for (const word of s.words) {
      const b0 = m.tClock0 + word.index * 8 * m.periodNs;
      const b1 = b0 + 8 * m.periodNs;
      const xa = Math.max(g.x0, toX(b0));
      const xb = Math.min(g.x1, toX(b1));
      if (xb - xa < 20) continue;
      ctx.save();
      ctx.strokeStyle = 'rgba(166, 204, 226, 0.42)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(xa + 1, 28.5);
      ctx.lineTo(xa + 1, 24.5);
      ctx.lineTo(xb - 1, 24.5);
      ctx.lineTo(xb - 1, 28.5);
      ctx.stroke();
      ctx.font = `600 10px ${MONO}`;
      ctx.fillStyle = '#b7cbdb';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      const cw = xb - xa;
      const txh = PP.hexByte(word.tx).slice(2);
      const rxh = PP.hexByte(word.rx).slice(2);
      let label;
      if (cw < 66) label = `W${word.index + 1}`;
      else if (cw < 184) label = `TX ${txh} · RX ${rxh}`;
      else label = `WORD ${word.index + 1} · MOSI ${txh} · MISO ${rxh}`;
      ctx.fillText(label, (xa + xb) / 2, 18);
      ctx.restore();
    }

    // Sample points on the MOSI / MISO lanes at the active clock edge.
    const periodPx = (m.periodNs / span) * (g.x1 - g.x0);
    if (periodPx >= 8) {
      const mosiLane = g.lanes.find((l) => l.id === 'mosi');
      const misoLane = g.lanes.find((l) => l.id === 'miso');
      const sck = s.transitions.sck;
      ctx.save();
      for (const e of sck) {
        if (e.t < m.tCs || e.t > m.tEndNominal) continue;
        if (e.t < start || e.t > end) continue;
        const isSampleEdge = m.cpha === 0 ? e.v === 1 - m.cpol : e.v === m.cpol;
        if (!isSampleEdge) continue;
        const x = toX(e.t);
        const tx = PP.valueAt(s.transitions.mosi, e.t);
        const rx = PP.valueAt(s.transitions.miso, e.t);
        sampleDot(ctx, x, tx ? mosiLane.high : mosiLane.low, mosiLane.color, g.compact ? 2 : 2.5);
        sampleDot(ctx, x, rx ? misoLane.high : misoLane.low, misoLane.color, g.compact ? 2 : 2.5);
      }
      ctx.restore();
    }
  }

  function drawCursorAndProbe(ctx, g, s) {
    const start = state.viewStartNs;
    const span = state.viewSpanNs;
    const toX = (t) => g.x0 + ((t - start) / span) * (g.x1 - g.x0);
    const t = selectedTest();

    if (t) {
      const focus = clamp(t.focusAt, start, start + span);
      const inside = t.focusAt >= start - 0.001 && t.focusAt <= start + span + 0.001;
      if (inside) {
        const x = clamp(toX(focus), g.x0, g.x1);
        const color = t.pass ? COLORS.pinPass : COLORS.pinFail;
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.25;
        ctx.globalAlpha = 0.88;
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(x, g.yTop + 1);
        ctx.lineTo(x, g.yBot - 1);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(x - 5, g.yTop - 1);
        ctx.lineTo(x + 5, g.yTop - 1);
        ctx.lineTo(x, g.yTop + 6);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
    }

    const cursorT = clamp(state.cursorNs, start, start + span);
    const cx = clamp(toX(cursorT), g.x0, g.x1);
    const inView = state.cursorNs >= start && state.cursorNs <= start + span;
    if (!inView) return;
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 212, 79, 0.88)';
    ctx.lineWidth = 1.15;
    ctx.beginPath();
    ctx.moveTo(cx, g.yTop + 2);
    ctx.lineTo(cx, g.yBot - 2);
    ctx.stroke();
    // Top cursor cap.
    ctx.fillStyle = COLORS.cursor;
    ctx.beginPath();
    ctx.arc(cx, g.yTop + 1, 2.6, 0, TAU);
    ctx.fill();
    // Sample values under the cursor.
    for (const lane of g.lanes) {
      const v = PP.valueAt(s.transitions[lane.id], state.cursorNs);
      const y = v ? lane.high : lane.low;
      ctx.beginPath();
      ctx.arc(cx, y, g.compact ? 3.8 : 4.4, 0, TAU);
      ctx.fillStyle = COLORS.cursor;
      ctx.fill();
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = '#0d1925';
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawLaneLabels(ctx, g) {
    ctx.save();
    for (const lane of g.lanes) {
      ctx.font = `700 ${g.compact ? 10.5 : 12}px ${MONO}`;
      ctx.fillStyle = lane.color;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(lane.label, 9, lane.center);
      ctx.font = `9px ${MONO}`;
      ctx.fillStyle = COLORS.laneMuted;
      ctx.textAlign = 'right';
      ctx.fillText('1', g.x0 - 4, lane.high);
      ctx.fillText('0', g.x0 - 4, lane.low);
    }
    ctx.restore();
  }

  function drawScope() {
    const s = state.sample;
    if (!s) return;
    const { ctx, w, h } = fitCanvas();
    ctx.clearRect(0, 0, w, h);
    const yTop = 36;
    const yBot = h - 36;
    const g = laneLayout(s, w, h, 0, w, yTop, yBot);
    state.geom = g;

    drawGrid(ctx, g, s);
    drawLaneLabels(ctx, g);

    for (const lane of g.lanes) {
      drawWave(ctx, lane, s.transitions[lane.id], g);
    }
    if (s.protocol === 'uart') drawUartAnnotations(ctx, g, s);
    else drawSpiAnnotations(ctx, g, s);
    drawFault(ctx, g, s);
    drawCursorAndProbe(ctx, g, s);
  }

  /* ───────────────────────── canvas interactions ───────────────────────── */

  function timeAtClientX(clientX) {
    const rect = els.canvas.getBoundingClientRect();
    const g = state.geom;
    if (!g) return 0;
    const x = clamp(clientX - rect.left, g.x0, g.x1);
    return clamp(state.viewStartNs + ((x - g.x0) / (g.x1 - g.x0)) * state.viewSpanNs, 0, state.sample.duration);
  }

  function updateCursorOnly(t) {
    state.cursorNs = clamp(t, 0, state.sample.duration);
    updateCursorReadout();
    drawScope();
  }

  function zoomView(factor, anchorNs) {
    if (!state.sample) return;
    stopSweep();
    const dur = state.sample.duration;
    const oldSpan = state.viewSpanNs;
    const oldStart = state.viewStartNs;
    const anchor = clamp(Number.isFinite(anchorNs) ? anchorNs : oldStart + oldSpan / 2, oldStart, oldStart + oldSpan);
    const ratio = oldSpan > 0 ? (anchor - oldStart) / oldSpan : 0.5;
    const newZoom = clamp(state.zoom * factor, 1, 64);
    const newSpan = dur / newZoom;
    const newStart = clamp(anchor - ratio * newSpan, 0, Math.max(0, dur - newSpan));
    state.zoom = newZoom;
    state.viewSpanNs = newSpan;
    state.viewStartNs = newStarted(newZoom, dur, newStart);
    updateViewRange();
    drawScope();
  }

  function newStarted(zoom, dur, start) {
    return zoom <= 1.0001 ? 0 : clamp(start, 0, Math.max(0, dur - dur / zoom));
  }

  function resetView() {
    if (!state.sample) return;
    stopSweep();
    state.zoom = 1;
    state.viewSpanNs = state.sample.duration;
    state.viewStartNs = 0;
    updateViewRange();
    drawScope();
  }

  function setScanUI(active) {
    els.scanBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
    els.scanBtn.classList.toggle('is-scanning', active);
    els.scanLabel.textContent = active ? '停止扫描' : '扫描波形';
    const icon = els.scanBtn.querySelector('.scan-icon');
    if (icon) icon.textContent = active ? '■' : '▶';
  }

  function stopSweep() {
    if (state.raf) cancelAnimationFrame(state.raf);
    state.raf = 0;
    if (state.sweep) {
      state.sweep = null;
      setScanUI(false);
    }
  }

  function startSweep() {
    if (!state.sample) return;
    if (state.sweep) {
      stopSweep();
      return;
    }
    const from = state.viewStartNs;
    const to = state.viewStartNs + state.viewSpanNs;
    const duration = prefersReduced() ? 1 : 3600;
    state.sweep = { from, to, startedAt: performance.now(), duration };
    setScanUI(true);
    const step = (now) => {
      if (!state.sweep) return;
      const p = clamp((now - state.sweep.startedAt) / state.sweep.duration, 0, 1);
      const eased = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
      state.cursorNs = state.sweep.from + (state.sweep.to - state.sweep.from) * eased;
      updateCursorReadout();
      drawScope();
      if (p < 1) {
        state.raf = requestAnimationFrame(step);
      } else {
        state.raf = 0;
        state.sweep = null;
        setScanUI(false);
      }
    };
    state.raf = requestAnimationFrame(step);
  }

  function bindCanvasEvents() {
    const c = els.canvas;

    c.addEventListener('pointerdown', (e) => {
      if (!state.sample) return;
      if (e.button !== undefined && e.button !== 0) return;
      stopSweep();
      try { c.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      state.drag = { id: e.pointerId, x: e.clientX, startView: state.viewStartNs, moved: false };
    });

    c.addEventListener('pointermove', (e) => {
      if (!state.sample) return;
      const d = state.drag;
      if (d && d.id === e.pointerId) {
        const dx = e.clientX - d.x;
        if (Math.abs(dx) > 2) d.moved = true;
        if (d.moved) {
          const g = state.geom;
          const delta = g ? (-dx / (g.x1 - g.x0)) * state.viewSpanNs : 0;
          state.viewStartNs = clamp(d.startView + delta, 0, Math.max(0, state.sample.duration - state.viewSpanNs));
          updateViewRange();
          // Keep cursor under the finger while panning, if it is in the new view.
          updateCursorReadout();
          drawScope();
          return;
        }
      }
      const g = state.geom;
      if (g) {
        const rect = c.getBoundingClientRect();
        const x = e.clientX - rect.left;
        if (x >= g.x0 && x <= g.x1) updateCursorOnly(timeAtClientX(e.clientX));
      }
    });

    const endDrag = (e) => {
      const d = state.drag;
      if (!d || d.id !== e.pointerId) return;
      state.drag = null;
      try { c.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      if (!d.moved) updateCursorOnly(timeAtClientX(e.clientX));
    };
    c.addEventListener('pointerup', endDrag);
    c.addEventListener('pointercancel', () => { state.drag = null; });

    c.addEventListener('wheel', (e) => {
      if (!state.sample) return;
      e.preventDefault();
      const dir = e.deltaY < 0 ? 1 : -1;
      zoomView(dir > 0 ? 1.18 : 1 / 1.18, timeAtClientX(e.clientX));
    }, { passive: false });

    c.addEventListener('keydown', (e) => {
      if (!state.sample) return;
      const s = state.sample;
      const base = Math.max(1, state.viewSpanNs / 80);
      let handled = true;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        stopSweep();
        const delta = (e.key === 'ArrowLeft' ? -1 : 1) * base * (e.shiftKey ? 10 : 1);
        state.cursorNs = clamp(state.cursorNs + delta, 0, s.duration);
        ensureTimeVisible(state.cursorNs);
        updateViewRange();
        updateCursorReadout();
        drawScope();
      } else if (e.key === 'Home') {
        stopSweep();
        state.cursorNs = 0;
        ensureTimeVisible(0);
        updateViewRange();
        updateCursorReadout();
        drawScope();
      } else if (e.key === 'End') {
        stopSweep();
        state.cursorNs = s.duration;
        ensureTimeVisible(s.duration, 0.9);
        updateViewRange();
        updateCursorReadout();
        drawScope();
      } else if (e.key === '+' || e.key === '=') {
        zoomView(1.55, state.cursorNs);
      } else if (e.key === '-' || e.key === '_') {
        zoomView(1 / 1.55, state.cursorNs);
      } else if (e.key === '0') {
        resetView();
      } else {
        handled = false;
      }
      if (handled) e.preventDefault();
    });

    if ('ResizeObserver' in window) {
      const ro = new ResizeObserver(() => {
        if (state.sample) drawScope();
      });
      ro.observe(c.parentElement);
    } else {
      window.addEventListener('resize', () => { if (state.sample) drawScope(); });
    }
  }

  /* ───────────────────────── exports ───────────────────────── */

  function safeStem(sample) {
    if (sample.protocol === 'uart') return 'uart-' + PP.formatHex(sample.request.bytes).replace(/\s+/g, '').toLowerCase();
    return 'spi-' + PP.formatHex(sample.request.tx).replace(/\s+/g, '').toLowerCase() + '-' + PP.formatHex(sample.request.rx).replace(/\s+/g, '').toLowerCase();
  }

  function downloadFile(filename, contents, mime) {
    const blob = new Blob([contents], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    announceExport(`已准备下载：${filename}`);
  }

  function exportVcd() {
    if (!state.sample) return;
    const name = `pulseproof-${safeStem(state.sample)}.vcd`;
    downloadFile(name, PP.toVCD(state.sample), 'text/plain;charset=utf-8');
  }

  function exportReport() {
    if (!state.sample || !state.result) return;
    const name = `pulseproof-${safeStem(state.sample)}.report.json`;
    const report = PP.buildReport(state.sample, state.result);
    downloadFile(name, JSON.stringify(report, null, 2) + '\n', 'application/json;charset=utf-8');
  }

  /* ───────────────────────── event wiring ───────────────────────── */

  function syncProtocolUI() {
    const uart = state.protocol === 'uart';
    els.uartFields.hidden = !uart;
    els.spiFields.hidden = uart;
    els.form.dataset.protocol = state.protocol;
    els.scope.dataset.protocol = state.protocol;
    $$('.proto-tab').forEach((btn) => {
      const on = btn.dataset.protocol === state.protocol;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function scheduleRun(delay = 140) {
    clearTimeout(runTimer);
    runTimer = setTimeout(runNow, delay);
  }

  function bindFormEvents() {
    $$('.proto-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.protocol === state.protocol) return;
        state.protocol = btn.dataset.protocol;
        state.faultByProtocol[state.protocol] = state.faultByProtocol[state.protocol] || 'none';
        syncProtocolUI();
        if (state.protocol === 'spi') updateModeHint();
        syncFaultOptions();
        // Reset inline errors for the incoming protocol, keep the last valid sample until the next one is ready.
        readForm(true);
        runNow();
      });
    });

    els.form.addEventListener('submit', (e) => {
      e.preventDefault();
      clearTimeout(runTimer);
      runNow();
      els.runBtn.classList.remove('is-pulsing');
      void els.runBtn.offsetWidth;
      els.runBtn.classList.add('is-pulsing');
    });

    els.form.addEventListener('input', (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (target.id === 'faultSelect') {
        state.faultByProtocol[state.protocol] = els.faultSelect.value;
        const defs = state.protocol === 'uart' ? currentUartFaults() : PP.spiFaults();
        const def = defs.find((f) => f.id === els.faultSelect.value);
        els.faultHint.textContent = def ? def.description : '';
        scheduleRun(0);
        return;
      }
      if (target.name === 'uartParity') syncFaultOptions();
      if (target.name === 'spiMode') updateModeHint();

      const spec = readForm(true);
      if (target.matches('input[type="radio"]')) {
        // Radios change discrete config: react without a visible wait.
        scheduleRun(0);
      } else if (spec) {
        scheduleRun(150);
      } else {
        clearTimeout(runTimer);
        showInvalidState();
      }
    });

    // Some browsers/assistive tools fire change without input on select.
    els.faultSelect.addEventListener('change', () => {
      const next = els.faultSelect.value;
      if (state.faultByProtocol[state.protocol] === next) return;
      state.faultByProtocol[state.protocol] = next;
      const defs = state.protocol === 'uart' ? currentUartFaults() : PP.spiFaults();
      const def = defs.find((f) => f.id === next);
      els.faultHint.textContent = def ? def.description : '';
      scheduleRun(0);
    });
  }

  function bindDeskEvents() {
    els.testList.addEventListener('click', (e) => {
      const row = e.target instanceof Element ? e.target.closest('.test-row') : null;
      if (!row) return;
      selectTest(row.dataset.testId);
    });
    els.locateTest.addEventListener('click', () => {
      const t = selectedTest();
      if (!t) return;
      stopSweep();
      state.cursorNs = clamp(t.focusAt, 0, state.sample.duration);
      ensureTimeVisible(state.cursorNs, 0.3);
      updateViewRange();
      updateCursorReadout();
      drawScope();
      const reduce = prefersReduced();
      const behavior = reduce ? 'auto' : 'smooth';
      els.scope.scrollIntoView({ behavior, block: 'center' });
      setTimeout(() => { try { els.canvas.focus({ preventScroll: true }); } catch (_) { els.canvas.focus(); } }, reduce ? 0 : 360);
    });

    els.zoomIn.addEventListener('click', () => zoomView(1.55, state.cursorNs));
    els.zoomOut.addEventListener('click', () => zoomView(1 / 1.55, state.cursorNs));
    els.zoomFit.addEventListener('click', resetView);
    els.scanBtn.addEventListener('click', startSweep);
    els.exportVcd.addEventListener('click', exportVcd);
    els.exportReport.addEventListener('click', exportReport);
  }

  function bindNavSpy() {
    if (!('IntersectionObserver' in window)) return;
    const links = $$('.main-nav a');
    const map = new Map(links.map((a) => [a.getAttribute('href').slice(1), a]));
    const io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        links.forEach((a) => {
          const on = a === map.get(en.target.id);
          a.classList.toggle('is-current', on);
          if (on) a.setAttribute('aria-current', 'location');
          else a.removeAttribute('aria-current');
        });
      }
    }, { rootMargin: '-28% 0px -58% 0px', threshold: 0 });
    ['bench', 'assert', 'fusion'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) io.observe(el);
    });
  }

  function init() {
    syncProtocolUI();
    updateModeHint();
    syncFaultOptions();
    bindFormEvents();
    bindCanvasEvents();
    bindDeskEvents();
    bindNavSpy();
    readForm(true);
    runNow();
  }

  init();
})();
