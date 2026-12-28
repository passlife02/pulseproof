/*!
 * PULSEPROOF · 脉证 — deterministic signal, protocol and assertion engine.
 * Original implementation. MIT licensed. Runs in Node and in the browser.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PP = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VERSION = '1.0.0';
  const MAX_BYTES = 8;
  const UART_BAUDS = [115200, 230400, 460800, 921600];
  const SPI_FREQS = [250, 500, 1000, 2000];
  const UART_PARITY = ['none', 'even', 'odd'];
  const SPI_MODES = [0, 1, 2, 3];
  const SPI_ORDERS = ['msb', 'lsb'];
  const UART_LABELS = { none: '无校验', even: '偶校验', odd: '奇校验' };
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  function hexByte(n) {
    return '0x' + (Number(n) & 255).toString(16).toUpperCase().padStart(2, '0');
  }

  function parseHex(text, maxBytes = MAX_BYTES) {
    if (typeof text !== 'string') return { ok: false, bytes: [], error: '请输入十六进制字节。' };
    const raw = text.trim();
    if (!raw) return { ok: false, bytes: [], error: '至少输入 1 个字节，例如 48 69。' };
    let tokens;
    if (/[\s,]/.test(raw)) {
      tokens = raw.split(/[\s,]+/).filter(Boolean).map((t) => t.replace(/^0x/i, ''));
    } else {
      const t = raw.replace(/^0x/i, '');
      if (t.length <= 2) tokens = [t];
      else if (t.length % 2 === 0) tokens = t.match(/../g) || [];
      else tokens = [t];
    }
    const bytes = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,2}$/i.test(tok)) {
        return { ok: false, bytes: [], error: `“${tok}” 不是 00–FF 的十六进制字节。` };
      }
      bytes.push(parseInt(tok, 16));
    }
    if (!bytes.length) return { ok: false, bytes: [], error: '至少输入 1 个字节。' };
    if (bytes.length > maxBytes) {
      return { ok: false, bytes: [], error: `最多 ${maxBytes} 字节（当前 ${bytes.length} 字节）。` };
    }
    return { ok: true, bytes, error: '' };
  }

  function formatHex(bytes) {
    return bytes.map((b) => (Number(b) & 255).toString(16).toUpperCase().padStart(2, '0')).join(' ');
  }

  function asciiPreview(bytes) {
    const chars = bytes.map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '·')).join('');
    return bytes.every((b) => b >= 32 && b <= 126) ? `"${chars}"` : `“${chars}”`;
  }

  function valueAt(transitions, t) {
    if (!transitions || !transitions.length) return 0;
    let lo = 0;
    let hi = transitions.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (transitions[mid].t <= t) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return transitions[ans].v;
  }

  function addEdge(list, t, v) {
    const last = list[list.length - 1];
    if (last && t === last.t) {
      last.v = v;
      if (list.length > 1 && list[list.length - 2].v === v) list.pop();
      return;
    }
    if (last && last.v === v) return;
    if (last && t < last.t) throw new Error('transition times must be monotonic');
    list.push({ t, v });
  }

  function displayValue(v) {
    if (v === null || v === undefined) return '—';
    if (Array.isArray(v)) return v.join(' ');
    if (typeof v === 'boolean') return v ? '是' : '否';
    return String(v);
  }

  function mkCheck(label, expected, observed, pass, at, channel) {
    return {
      label: String(label),
      expected: displayValue(expected),
      observed: displayValue(observed),
      pass: !!pass,
      at: Math.max(0, Math.round(Number.isFinite(at) ? at : 0)),
      channel: channel || null
    };
  }

  /* ───────────────────────────── UART ───────────────────────────── */

  function uartBitNs(baud) {
    return Math.max(1, Math.round(1e9 / Number(baud)));
  }

  function normalizeUART(cfg = {}) {
    const baud = Number(cfg.baud);
    const dataBits = [5, 6, 7, 8].includes(Number(cfg.dataBits)) ? Number(cfg.dataBits) : 8;
    const parity = UART_PARITY.includes(cfg.parity) ? cfg.parity : 'none';
    return {
      baud: UART_BAUDS.includes(baud) || (Number.isFinite(baud) && baud > 0) ? Math.round(baud) : 115200,
      dataBits,
      parity,
      stopBits: Number(cfg.stopBits) === 2 ? 2 : 1
    };
  }

  function parityBit(byte, dataBits, parity) {
    let x = 0;
    for (let i = 0; i < dataBits; i++) x ^= (byte >> i) & 1;
    return parity === 'odd' ? x ^ 1 : x;
  }

  function uartBitMask(dataBits) {
    return dataBits >= 8 ? 255 : (1 << dataBits) - 1;
  }

  function uartFaults(config) {
    const parity = normalizeUART(config).parity;
    const out = [
      { id: 'none', label: '无注入 · 干净激励', short: '无注入', description: '编码器输出不添加任何异常。' },
      { id: 'bit-flip', label: '翻转数据位 · 第 1 帧', short: '翻转数据位', description: '把第 1 帧数据位 D3 取反，观察一致性断言如何抓住它。' }
    ];
    if (parity !== 'none') {
      out.push({ id: 'parity-flip', label: '翻转校验位 · 第 1 帧', short: '翻转校验位', description: '只改校验位，不改数据位：帧仍能读出字节，但奇偶校验应报警。' });
    }
    out.push({ id: 'stop-low', label: '拉低停止位 · 第 1 帧', short: '拉低停止位', description: '把第 1 帧全部停止位保持为低；接收端应报告帧错误。' });
    return out;
  }

  function encodeUART(input) {
    const config = normalizeUART(input.config);
    const mask = uartBitMask(config.dataBits);
    // The request is the normalized payload that actually goes on the wire.
    const bytes = (input.bytes || []).slice(0, MAX_BYTES).map((b) => Number(b) & mask);
    if (!bytes.length) throw new Error('UART needs at least one byte');
    const faultId = uartFaults(config).some((f) => f.id === input.fault) ? input.fault : 'none';
    const bitNs = uartBitNs(config.baud);
    const hasParity = config.parity !== 'none';
    const initialIdleNs = bitNs * 2;
    const gapNs = bitNs;
    const tailIdleNs = bitNs * 2;
    const tx = [{ t: 0, v: 1 }];
    const annotations = [];
    const words = [];
    const frames = [];
    let t = initialIdleNs;

    bytes.forEach((origByte, fi) => {
      const byte = origByte;
      const frameStart = t;
      const phases = [];
      phases.push({ label: 'START', kind: 'start', value: 0, bitIndex: null });
      for (let i = 0; i < config.dataBits; i++) {
        phases.push({ label: `D${i}`, kind: 'data', value: (byte >> i) & 1, bitIndex: i });
      }
      if (hasParity) {
        phases.push({ label: 'P', kind: 'parity', value: parityBit(byte, config.dataBits, config.parity), bitIndex: null });
      }
      for (let s = 0; s < config.stopBits; s++) {
        phases.push({ label: config.stopBits > 1 ? `STOP${s + 1}` : 'STOP', kind: 'stop', value: 1, bitIndex: s });
      }

      // Fault injection alters the transmitted waveform, never the expectation.
      if (fi === 0 && faultId === 'bit-flip') {
        const target = Math.min(3, config.dataBits - 1);
        const p = phases.find((x) => x.kind === 'data' && x.bitIndex === target);
        p.value ^= 1;
        p.mutated = true;
      } else if (fi === 0 && faultId === 'parity-flip' && hasParity) {
        const p = phases.find((x) => x.kind === 'parity');
        p.value ^= 1;
        p.mutated = true;
      } else if (fi === 0 && faultId === 'stop-low') {
        phases.forEach((p) => {
          if (p.kind === 'stop') {
            p.value = 0;
            p.mutated = true;
          }
        });
      }

      const framePhases = [];
      phases.forEach((p, idx) => {
        addEdge(tx, t, p.value);
        const item = {
          t0: t,
          t1: t + bitNs,
          label: p.label,
          kind: p.kind,
          value: p.value,
          byteIndex: fi,
          phaseIndex: idx,
          bitIndex: p.bitIndex,
          mutated: !!p.mutated
        };
        annotations.push(item);
        framePhases.push(item);
        t += bitNs;
      });
      const frameEnd = t;
      frames.push({ index: fi, start: frameStart, end: frameEnd, byte: byte, phases: framePhases });
      words.push({ index: fi, t0: frameStart, t1: frameEnd, byte: byte, label: hexByte(byte) });
      // Every byte is followed by a line-idle gap (also after the final byte).
      addEdge(tx, t, 1);
      t += gapNs;
    });
    const duration = t + tailIdleNs;
    const mutated = annotations.filter((a) => a.mutated);
    let fault = null;
    if (faultId !== 'none' && mutated.length) {
      const def = uartFaults(config).find((f) => f.id === faultId);
      fault = {
        id: faultId,
        label: def.short,
        description: def.description,
        region: { t0: mutated[0].t0, t1: mutated[mutated.length - 1].t1, channel: 'tx' }
      };
    }
    return {
      protocol: 'uart',
      config,
      request: { bytes },
      channels: [{ id: 'tx', label: 'TX', name: '发送线', color: '#62ead7' }],
      transitions: { tx },
      duration,
      annotations,
      words,
      frames,
      fault,
      meta: {
        bitNs,
        frameBits: 1 + config.dataBits + (hasParity ? 1 : 0) + config.stopBits,
        initialIdleNs,
        gapNs,
        tailIdleNs,
        title: `UART · ${config.dataBits}${config.parity === 'none' ? 'N' : config.parity === 'even' ? 'E' : 'O'}${config.stopBits} · ${config.baud} baud`
      }
    };
  }

  function decodeUART(sample, options = {}) {
    const cfg = normalizeUART({ ...sample.config, ...(options.config || {}) });
    const offset = Number.isFinite(options.sampleOffset) ? options.sampleOffset : 0;
    const tx = sample.transitions.tx;
    const bitNs = uartBitNs(cfg.baud);
    const hasParity = cfg.parity !== 'none';
    const frameBits = 1 + cfg.dataBits + (hasParity ? 1 : 0) + cfg.stopBits;
    const starts = [];
    for (let i = 1; i < tx.length; i++) {
      if (tx[i].v === 0 && tx[i - 1].v === 1) starts.push(tx[i].t);
    }
    const frames = [];
    const errors = [];
    let nextAllowed = 0;
    for (const st of starts) {
      if (st < nextAllowed) continue;
      if (valueAt(tx, st + (0.5 + offset) * bitNs) !== 0) continue;
      const dataBits = [];
      let byte = 0;
      for (let i = 0; i < cfg.dataBits; i++) {
        const v = valueAt(tx, st + (1.5 + i + offset) * bitNs);
        dataBits.push(v);
        if (v) byte |= 1 << i;
      }
      let cursor = 1 + cfg.dataBits;
      let parityObserved = null;
      let parityExpected = null;
      if (hasParity) {
        parityObserved = valueAt(tx, st + (cursor + 0.5 + offset) * bitNs);
        parityExpected = parityBit(byte, cfg.dataBits, cfg.parity);
        cursor += 1;
      }
      const stopObserved = [];
      let framingT = null;
      for (let s = 0; s < cfg.stopBits; s++) {
        const v = valueAt(tx, st + (cursor + s + 0.5 + offset) * bitNs);
        stopObserved.push(v);
        if (v !== 1 && framingT === null) framingT = st + (cursor + s + 0.5 + offset) * bitNs;
      }
      const frameIndex = frames.length;
      const frameErrors = [];
      if (hasParity && parityObserved !== parityExpected) {
        frameErrors.push({
          code: 'PARITY',
          t: Math.round(st + (1 + cfg.dataBits + 0.5 + offset) * bitNs),
          frameIndex,
          expected: parityExpected,
          observed: parityObserved,
          message: '奇偶校验不符'
        });
      }
      if (framingT !== null) {
        frameErrors.push({
          code: 'FRAMING',
          t: Math.round(framingT),
          frameIndex,
          expected: 1,
          observed: 0,
          message: '停止位电平为低'
        });
      }
      errors.push(...frameErrors);
      frames.push({
        byte,
        start: st,
        end: st + frameBits * bitNs,
        dataBits,
        parity: { expected: parityExpected, observed: parityObserved },
        stopBits: stopObserved,
        errors: frameErrors,
        ok: frameErrors.length === 0
      });
      nextAllowed = st + frameBits * bitNs;
      if (framingT !== null) break;
    }
    return {
      protocol: 'uart',
      bytes: frames.map((f) => f.byte),
      frames,
      errors,
      ok: errors.length === 0 && frames.length > 0
    };
  }

  function uartChecks(sample) {
    const cfg = sample.config;
    const tx = sample.transitions.tx;
    const bitNs = sample.meta.bitNs;
    const payload = sample.request.bytes;
    const frames = sample.frames;
    const annotations = sample.annotations;
    const first = frames[0];
    const tests = [];

    tests.push({
      id: 'U01',
      title: '预置空闲电平',
      description: '激励开始前与整帧结束后，TX 都应保持逻辑高；空闲线不是“无所谓”的区间。',
      run() {
        const ts = [
          ['激励起点', 0],
          ['起始沿之前', Math.max(0, first.start - bitNs * 0.25)],
          ['帧尾空闲', sample.duration - bitNs * 0.5]
        ];
        return ts.map(([label, at]) => {
          const obs = valueAt(tx, at);
          return mkCheck(`${label} · TX`, '1', String(obs), obs === 1, at, 'tx');
        });
      }
    });

    tests.push({
      id: 'U02',
      title: '起始位下跳与低电平',
      description: '起始位必须是高到低的跳变，并在位中点稳定为 0；这里直接探测实际波形。',
      run() {
        const mid = first.start + bitNs * 0.5;
        const obs = valueAt(tx, mid);
        const before = valueAt(tx, first.start - 1);
        const edge = tx.some((e) => e.t === first.start && e.v === 0);
        return [
          mkCheck('起始位中点 · TX', '0', String(obs), obs === 0, mid, 'tx'),
          mkCheck('下降沿之前 1 ns · TX', '1', String(before), before === 1, first.start - 1, 'tx'),
          mkCheck('起始下降沿存在', `t = ${first.start} ns`, edge ? `t = ${first.start} ns` : '缺失', edge, first.start, 'tx')
        ];
      }
    });

    tests.push({
      id: 'U03',
      title: '数据位与 LSB 位序',
      description: '逐位探测每帧 D0…D7 的中点，期望值取自原始载荷，按低位优先重建字节。',
      run() {
        const checks = [];
        frames.forEach((f, fi) => {
          for (let i = 0; i < cfg.dataBits; i++) {
            const a = annotations.find((x) => x.byteIndex === fi && x.kind === 'data' && x.bitIndex === i);
            const at = a.t0 + bitNs * 0.5;
            const expected = (payload[fi] >> i) & 1;
            const observed = valueAt(tx, at);
            checks.push(mkCheck(`帧 ${fi + 1} · D${i}（2^${i}）`, String(expected), String(observed), expected === observed, at, 'tx'));
          }
        });
        return checks;
      }
    });

    tests.push({
      id: 'U04',
      title: cfg.parity === 'none' ? '无校验帧结构' : '奇偶校验位',
      description: cfg.parity === 'none'
        ? '无校验配置中，停止位必须紧接最后一位数据，不留下未知空档。'
        : `按 ${UART_LABELS[cfg.parity]} 规则算出期望值，再探测每帧校验位中点。`,
      run() {
        if (cfg.parity === 'none') {
          return frames.map((f, fi) => {
            const lastData = annotations.find((x) => x.byteIndex === fi && x.kind === 'data' && x.bitIndex === cfg.dataBits - 1);
            const stop = annotations.find((x) => x.byteIndex === fi && x.kind === 'stop');
            const parityAbsent = !annotations.some((x) => x.byteIndex === fi && x.kind === 'parity');
            const gapOk = stop && lastData && stop.t0 === lastData.t1;
            return mkCheck(`帧 ${fi + 1} · P 位缺席且 STOP 紧随`, `STOP = D${cfg.dataBits - 1} + 1 bit`, gapOk && parityAbsent ? '结构吻合' : '出现多余区间', !!gapOk && parityAbsent, lastData ? lastData.t1 : f.start, 'tx');
          });
        }
        return frames.map((f, fi) => {
          const a = annotations.find((x) => x.byteIndex === fi && x.kind === 'parity');
          const at = a.t0 + bitNs * 0.5;
          const expected = parityBit(payload[fi] & uartBitMask(cfg.dataBits), cfg.dataBits, cfg.parity);
          const observed = valueAt(tx, at);
          return mkCheck(`帧 ${fi + 1} · P（${UART_LABELS[cfg.parity]}）`, String(expected), String(observed), expected === observed, at, 'tx');
        });
      }
    });

    tests.push({
      id: 'U05',
      title: '停止位保持高',
      description: '每个停止位的中点都必须为 1；只需一位拉低，就足以让整帧失去帧同步。',
      run() {
        const checks = [];
        frames.forEach((f, fi) => {
          for (let s = 0; s < cfg.stopBits; s++) {
            const a = annotations.find((x) => x.byteIndex === fi && x.kind === 'stop' && x.bitIndex === s);
            const at = a.t0 + bitNs * 0.5;
            const observed = valueAt(tx, at);
            checks.push(mkCheck(`帧 ${fi + 1} · STOP${cfg.stopBits > 1 ? s + 1 : ''}`, '1', String(observed), observed === 1, at, 'tx'));
          }
        });
        return checks;
      }
    });

    tests.push({
      id: 'U06',
      title: '帧间与帧尾恢复空闲',
      description: '停止位之后到下一帧起始沿之前，线路要重新回到高电平，避免把间隙误判成新的起始位。',
      run() {
        const checks = frames.map((f, fi) => {
          const at = f.end + bitNs * 0.5;
          const observed = valueAt(tx, at);
          const label = fi === frames.length - 1 ? '最后一帧之后' : `帧 ${fi + 1} → 帧 ${fi + 2} 间隙`;
          return mkCheck(label, '1', String(observed), observed === 1, at, 'tx');
        });
        const tailAt = frames[frames.length - 1].end + bitNs * 1.5;
        const tailObs = valueAt(tx, tailAt);
        checks.push(mkCheck('帧尾空闲 · 1.5 bit 后', '1', String(tailObs), tailObs === 1, tailAt, 'tx'));
        return checks;
      }
    });

    tests.push({
      id: 'U07',
      title: '解码器线序往返',
      description: '把实际波形交给独立解码器：起始沿触发、位中点采样后应还原原始字节且不报告错误。',
      run() {
        const dec = decodeUART(sample);
        const checks = [];
        checks.push(mkCheck('识别到的帧数', String(frames.length), String(dec.frames.length), dec.frames.length === frames.length, first.start, 'tx'));
        frames.forEach((f, fi) => {
          const exp = payload[fi] & uartBitMask(cfg.dataBits);
          const has = fi < dec.frames.length;
          const obs = has ? dec.frames[fi].byte : null;
          checks.push(mkCheck(`帧 ${fi + 1} · 解码字节`, hexByte(exp), has ? hexByte(obs) : '未解出', has && obs === exp, f.start, 'tx'));
        });
        const codes = dec.errors.map((e) => e.code).join(' / ');
        const errAt = dec.errors.length ? dec.errors[0].t : sample.duration - 1;
        checks.push(mkCheck('解码错误标志', '无', dec.errors.length ? codes : '无', dec.errors.length === 0, errAt, 'tx'));
        return checks;
      }
    });

    tests.push({
      id: 'U08',
      title: '接收端 +5% 采样偏移',
      description: '不改波形，把接收端采样时刻整体推迟 5% 位宽；合格的位时序应仍能被正确还原。',
      run() {
        const dec = decodeUART(sample, { sampleOffset: 0.05 });
        const checks = [];
        frames.forEach((f, fi) => {
          const exp = payload[fi] & uartBitMask(cfg.dataBits);
          const has = fi < dec.frames.length;
          const obs = has ? dec.frames[fi].byte : null;
          const at = f.start + bitNs * 1.55;
          checks.push(mkCheck(`+5% 偏移 · 帧 ${fi + 1}`, hexByte(exp), has ? hexByte(obs) : '未解出', has && obs === exp, at, 'tx'));
        });
        const codes = dec.errors.map((e) => e.code).join(' / ');
        const errAt = dec.errors.length ? dec.errors[0].t : frames[0].start + bitNs * 1.55;
        checks.push(mkCheck('+5% 偏移 · 错误标志', '无', dec.errors.length ? codes : '无', dec.errors.length === 0, errAt, 'tx'));
        return checks;
      }
    });

    tests.push({
      id: 'U09',
      title: `全 ${1 << cfg.dataBits} 字节属性往返`,
      description: '保持当前帧格式，对数据位所有取值逐一执行 encode → decode，验证每一种载荷都可逆。这是性质测试，不受故障注入影响。',
      run() {
        const checks = [];
        const limit = 1 << cfg.dataBits;
        let firstAt = bitNs * 8;
        for (let b = 0; b < limit; b++) {
          const enc = encodeUART({ bytes: [b], config: cfg, fault: 'none' });
          const dec = decodeUART(enc);
          const ok = dec.ok && dec.frames.length === 1 && dec.frames[0].byte === b;
          if (b === 0) firstAt = enc.frames[0].start + bitNs * 0.5;
          checks.push(mkCheck(`0x${b.toString(16).toUpperCase().padStart(2, '0')} → decode`, hexByte(b), dec.frames.length ? hexByte(dec.frames[0].byte) : '未解出', ok, firstAt, 'tx'));
        }
        return checks;
      }
    });

    tests.push({
      id: 'U10',
      title: '八档波特率往返扫描',
      description: '从 9600 到 921600 baud，用当前帧格式与载荷逐个重跑编码和解码，确认位宽缩放后仍能往返。',
      run() {
        const bauds = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
        const checks = [];
        bauds.forEach((baud, i) => {
          const c = { ...cfg, baud };
          const enc = encodeUART({ bytes: payload, config: c, fault: 'none' });
          const dec = decodeUART(enc);
          const ok = dec.ok && dec.bytes.length === payload.length && payload.every((b, k) => (b & uartBitMask(c.dataBits)) === dec.bytes[k]);
          const exp = payload.map((b) => hexByte(b & uartBitMask(c.dataBits))).join(' ');
          const obs = dec.frames.length ? dec.bytes.map(hexByte).join(' ') : '未解出';
          const at = i === 0 ? enc.frames[0].start + enc.meta.bitNs * 0.5 : enc.duration - 1;
          checks.push(mkCheck(`${baud} baud · 往返`, exp, obs, ok, at, 'tx'));
        });
        return checks;
      }
    });

    return tests;
  }

  /* ───────────────────────────── SPI ───────────────────────────── */

  function spiHalfNs(freqKHz) {
    return Math.max(1, Math.round(500000 / Number(freqKHz)));
  }

  function normalizeSPI(cfg = {}) {
    const freqKHz = Number(cfg.freqKHz);
    return {
      freqKHz: SPI_FREQS.includes(freqKHz) || (Number.isFinite(freqKHz) && freqKHz > 0) ? Math.round(freqKHz) : 1000,
      mode: SPI_MODES.includes(Number(cfg.mode)) ? Number(cfg.mode) : 0,
      order: cfg.order === 'lsb' ? 'lsb' : 'msb'
    };
  }

  function spiFaults() {
    return [
      { id: 'none', label: '无注入 · 干净激励', short: '无注入', description: '编码器输出不添加任何异常。' },
      { id: 'mosi-bit', label: '翻转 MOSI · 第 1 字节 D3', short: '翻转 MOSI 数据位', description: '只翻转主机输出第 1 个字节的数据位 D3，观察主从两侧断言的不同反应。' },
      { id: 'miso-stuck', label: 'MISO 恒为低', short: 'MISO 恒低', description: '把从机回读线固定为低电平，接收数据应发生偏差。' },
      { id: 'cs-stuck', label: 'CS 结束后不释放', short: 'CS 未释放', description: '事务末尾不把片选拉回高电平，事务边界断言将失败。' }
    ];
  }

  function spiBit(byte, bitPos, order) {
    const idx = order === 'msb' ? 7 - bitPos : bitPos;
    return (byte >> idx) & 1;
  }

  function spiBytesFromBits(bits, order) {
    const bytes = [];
    for (let i = 0; i + 8 <= bits.length; i += 8) {
      let b = 0;
      for (let k = 0; k < 8; k++) b |= bits[i + k] << (order === 'msb' ? 7 - k : k);
      bytes.push(b);
    }
    return bytes;
  }

  function encodeSPI(input) {
    const config = normalizeSPI(input.config);
    const txBytes = (input.tx || []).slice(0, MAX_BYTES).map((b) => Number(b) & 255);
    const rxBytes = (input.rx || txBytes).slice(0, MAX_BYTES).map((b) => Number(b) & 255);
    if (!txBytes.length) throw new Error('SPI needs at least one byte');
    if (rxBytes.length !== txBytes.length) throw new Error('SPI needs TX and RX to have equal byte length');
    const faultId = spiFaults().some((f) => f.id === input.fault) ? input.fault : 'none';
    const cpol = config.mode >> 1;
    const cpha = config.mode & 1;
    const halfNs = spiHalfNs(config.freqKHz);
    const periodNs = halfNs * 2;
    const totalBits = txBytes.length * 8;
    const faultBitIndex = config.order === 'msb' ? 4 : 3; // data bit D3 (weight 2^3) in wire order
    const txBits = [];
    const rxBits = [];
    for (let i = 0; i < txBytes.length; i++) {
      for (let bitPos = 0; bitPos < 8; bitPos++) {
        txBits.push(spiBit(txBytes[i], bitPos, config.order));
        rxBits.push(spiBit(rxBytes[i], bitPos, config.order));
      }
    }
    const physicalTxBits = txBits.slice();
    const physicalRxBits = rxBits.slice();
    if (faultId === 'mosi-bit') physicalTxBits[faultBitIndex] ^= 1;
    if (faultId === 'miso-stuck') physicalRxBits.fill(0);

    const tCs = periodNs * 2;
    const leadNs = periodNs;
    const trailNs = periodNs;
    const postIdleNs = periodNs * 2;
    const tClock0 = tCs + leadNs;
    const tEndNominal = tClock0 + (totalBits - 1) * periodNs + halfNs + trailNs;
    const duration = tEndNominal + postIdleNs;
    const cs = [{ t: 0, v: 1 }];
    const sck = [{ t: 0, v: cpol }];
    const mosi = [{ t: 0, v: 0 }];
    const miso = [{ t: 0, v: 0 }];
    addEdge(cs, tCs, 0);
    if (cpha === 0) {
      addEdge(mosi, tCs, physicalTxBits[0]);
      addEdge(miso, tCs, physicalRxBits[0]);
    }
    for (let i = 0; i < totalBits; i++) {
      const leading = tClock0 + i * periodNs;
      const trailing = leading + halfNs;
      if (cpha === 0 && i > 0) {
        addEdge(mosi, leading - halfNs, physicalTxBits[i]);
        addEdge(miso, leading - halfNs, physicalRxBits[i]);
      }
      if (cpha === 1) {
        addEdge(mosi, leading, physicalTxBits[i]);
        addEdge(miso, leading, physicalRxBits[i]);
      }
      addEdge(sck, leading, 1 - cpol);
      addEdge(sck, trailing, cpol);
    }
    addEdge(mosi, tEndNominal, 0);
    addEdge(miso, tEndNominal, 0);
    if (faultId !== 'cs-stuck') addEdge(cs, tEndNominal, 1);

    const words = txBytes.map((b, i) => {
      const startBit = i * 8;
      const t0 = tClock0 + startBit * periodNs;
      const t1 = tClock0 + (startBit + 7) * periodNs + halfNs;
      return { index: i, t0, t1, tx: txBytes[i], rx: rxBytes[i], label: `TX ${hexByte(txBytes[i])} · RX ${hexByte(rxBytes[i])}` };
    });
    let fault = null;
    if (faultId !== 'none') {
      const def = spiFaults().find((f) => f.id === faultId);
      let region;
      if (faultId === 'mosi-bit') {
        const t0 = tClock0 + faultBitIndex * periodNs;
        region = { t0, t1: t0 + periodNs, channel: 'mosi' };
      }
      else if (faultId === 'miso-stuck') region = { t0: tCs, t1: tEndNominal, channel: 'miso' };
      else region = { t0: tEndNominal, t1: duration, channel: 'cs' };
      fault = { id: faultId, label: def.short, description: def.description, region };
    }
    return {
      protocol: 'spi',
      config,
      request: { tx: txBytes, rx: rxBytes },
      channels: [
        { id: 'cs', label: 'CS', name: '片选', color: '#ffc35c' },
        { id: 'sck', label: 'SCLK', name: '时钟', color: '#62ead7' },
        { id: 'mosi', label: 'MOSI', name: '主出从入', color: '#b6a0ff' },
        { id: 'miso', label: 'MISO', name: '主入从出', color: '#ff9478' }
      ],
      transitions: { cs, sck, mosi, miso },
      duration,
      words,
      fault,
      meta: {
        halfNs,
        periodNs,
        cpol,
        cpha,
        tCs,
        leadNs,
        trailNs,
        tClock0,
        tEndNominal,
        totalBits,
        title: `SPI · Mode ${config.mode} · ${config.freqKHz >= 1000 ? config.freqKHz / 1000 + ' MHz' : config.freqKHz + ' kHz'} · ${config.order.toUpperCase()}`
      }
    };
  }

  function decodeSPI(sample, options = {}) {
    const cfg = normalizeSPI({ ...sample.config, ...(options.config || {}) });
    const cpol = cfg.mode >> 1;
    const cpha = cfg.mode & 1;
    const cs = sample.transitions.cs;
    const sck = sample.transitions.sck;
    const mosi = sample.transitions.mosi;
    const miso = sample.transitions.miso;
    const intervals = [];
    const errors = [];
    let open = null;
    let openAt = 0;
    for (const e of cs) {
      if (e.v === 0 && open === null) {
        open = e.t;
        openAt = e.t;
      } else if (e.v === 1 && open !== null) {
        intervals.push([open, e.t]);
        open = null;
      }
    }
    if (open !== null) {
      intervals.push([open, sample.duration]);
      errors.push({ code: 'CS_NOT_RELEASED', t: openAt, expected: 1, observed: 0, message: 'CS 在记录末尾仍为低' });
    }
    if (!intervals.length) errors.push({ code: 'NO_TRANSACTION', t: 0, expected: 'CS 拉低', observed: '未发现', message: '没有有效事务' });

    const tx = [];
    const rx = [];
    const words = [];
    for (const [t0, t1] of intervals) {
      const inWindow = sck.filter((e) => e.t >= t0 && e.t <= t1);
      const sampleEdges = inWindow.filter((e) => (cpha === 0 ? e.v === 1 - cpol : e.v === cpol));
      const mosiBits = [];
      const misoBits = [];
      for (const e of sampleEdges) {
        mosiBits.push(valueAt(mosi, e.t));
        misoBits.push(valueAt(miso, e.t));
      }
      if (mosiBits.length % 8 !== 0) {
        errors.push({ code: 'WORD_ALIGN', t: sampleEdges.length ? sampleEdges[sampleEdges.length - 1].t : t0, expected: '8 的倍数', observed: mosiBits.length, message: '采样边沿数不是 8 的倍数' });
      }
      tx.push(...spiBytesFromBits(mosiBits, cfg.order));
      rx.push(...spiBytesFromBits(misoBits, cfg.order));
      for (let i = 0; i + 8 <= mosiBits.length; i += 8) {
        words.push({ t0: sampleEdges[i].t, t1: sampleEdges[i + 7].t, tx: spiBytesFromBits(mosiBits.slice(i, i + 8), cfg.order)[0], rx: spiBytesFromBits(misoBits.slice(i, i + 8), cfg.order)[0] });
      }
    }
    return { protocol: 'spi', tx, rx, words, errors, ok: errors.length === 0 && tx.length > 0, csReleased: cs[cs.length - 1].v === 1 };
  }

  function spiChecks(sample) {
    const cfg = sample.config;
    const m = sample.meta;
    const halfNs = m.halfNs;
    const periodNs = m.periodNs;
    const cpol = m.cpol;
    const cpha = m.cpha;
    const txReq = sample.request.tx;
    const rxReq = sample.request.rx;
    const totalBits = m.totalBits;
    const cs = sample.transitions.cs;
    const sck = sample.transitions.sck;
    const mosi = sample.transitions.mosi;
    const miso = sample.transitions.miso;
    const tCs = m.tCs;
    const tClock0 = m.tClock0;
    const tEnd = m.tEndNominal;
    const firstSampleEdge = tClock0 + (cpha ? halfNs : 0);
    const tests = [];
    const sampleEdgeAt = (i) => tClock0 + i * periodNs + (cpha ? halfNs : 0);

    tests.push({
      id: 'S01',
      title: '片选边界：拉低与释放',
      description: '事务开始前 CS 空闲为高，进入事务拉低，结束后必须重新释放为高。',
      run() {
        const atStart = tCs;
        const atPre = Math.max(0, tCs - 1);
        const atEnd = tEnd;
        const vStart = valueAt(cs, atStart);
        const vPre = valueAt(cs, atPre);
        const vEnd = valueAt(cs, atEnd);
        return [
          mkCheck('CS · 事务开始后', '0', String(vStart), vStart === 0, atStart, 'cs'),
          mkCheck('CS · 事务开始前', '1', String(vPre), vPre === 1, atPre, 'cs'),
          mkCheck('CS · 事务结束后释放', '1', String(vEnd), vEnd === 1, atEnd, 'cs')
        ];
      }
    });

    tests.push({
      id: 'S02',
      title: '片选在事务中保持低',
      description: '每个字节窗口内 CS 都必须被持续拉低，否则从机可能提前放弃这次传输。',
      run() {
        return sample.words.map((w, i) => {
          const at = w.t0 + periodNs;
          const obs = valueAt(cs, at);
          return mkCheck(`字节 ${i + 1} · 采样期间 CS`, '0', String(obs), obs === 0, at, 'cs');
        });
      }
    });

    tests.push({
      id: 'S03',
      title: '时钟空闲极性 = CPOL',
      description: `Mode ${cfg.mode} 对应 CPOL=${cpol}、CPHA=${cpha}。第一个有效沿之前、最后一个沿之后，SCLK 都应回到 CPOL。`,
      run() {
        const beforeFirst = tClock0 - 1;
        const atFirst = tClock0 + 1;
        const after = Math.min(sample.duration - 1, tEnd + halfNs);
        const v0 = valueAt(sck, beforeFirst);
        const v1 = valueAt(sck, atFirst);
        const v2 = valueAt(sck, after);
        return [
          mkCheck('SCK · 首个有效沿之前', String(cpol), String(v0), v0 === cpol, beforeFirst, 'sck'),
          mkCheck('SCK · 首个有效沿方向', String(1 - cpol), String(v1), v1 === 1 - cpol, tClock0, 'sck'),
          mkCheck('SCK · 事务结束后空闲', String(cpol), String(v2), v2 === cpol, after, 'sck')
        ];
      }
    });

    tests.push({
      id: 'S04',
      title: 'MOSI 建立与采样',
      description: cpha === 0
        ? 'CPHA=0：在每个时钟周期的前沿采样 MOSI，数据应在该沿之前已经稳定。'
        : 'CPHA=1：在每个时钟周期的后沿采样 MOSI，数据在前沿移出后保持稳定。',
      run() {
        const checks = [];
        for (let i = 0; i < totalBits; i++) {
          const at = sampleEdgeAt(i);
          const byteIdx = Math.floor(i / 8);
          const bitPos = i % 8;
          const weight = cfg.order === 'msb' ? 7 - bitPos : bitPos;
          const expected = spiBit(txReq[byteIdx], bitPos, cfg.order);
          const observed = valueAt(mosi, at);
          checks.push(mkCheck(`字节 ${byteIdx + 1} · bit ${weight} · MOSI`, String(expected), String(observed), expected === observed, at, 'mosi'));
        }
        return checks;
      }
    });

    tests.push({
      id: 'S05',
      title: 'MISO 同步回读',
      description: '同一条采样边沿上读取从机数据线 MISO，验证全双工回读字节与激励配置一致。',
      run() {
        const checks = [];
        for (let i = 0; i < totalBits; i++) {
          const at = sampleEdgeAt(i);
          const byteIdx = Math.floor(i / 8);
          const bitPos = i % 8;
          const weight = cfg.order === 'msb' ? 7 - bitPos : bitPos;
          const expected = spiBit(rxReq[byteIdx], bitPos, cfg.order);
          const observed = valueAt(miso, at);
          checks.push(mkCheck(`字节 ${byteIdx + 1} · bit ${weight} · MISO`, String(expected), String(observed), expected === observed, at, 'miso'));
        }
        return checks;
      }
    });

    tests.push({
      id: 'S06',
      title: 'SCLK 周期与边沿计数',
      description: `每次传输共 ${totalBits} bit，应出现 ${totalBits * 2} 次时钟边沿，相邻采样沿间隔等于一个时钟周期 ${periodNs} ns。`,
      run() {
        const inside = sck.filter((e) => e.t >= tCs && e.t <= tEnd);
        const edgeCheck = mkCheck('事务内 SCK 边沿总数', String(totalBits * 2), String(inside.length), inside.length === totalBits * 2, tEnd, 'sck');
        const checks = [edgeCheck];
        for (let i = 1; i < totalBits; i++) {
          const prev = sampleEdgeAt(i - 1);
          const cur = sampleEdgeAt(i);
          const observed = cur - prev;
          checks.push(mkCheck(`bit ${i} → ${i + 1} · 时钟周期`, `${periodNs} ns`, `${observed} ns`, observed === periodNs, cur, 'sck'));
        }
        return checks;
      }
    });

    tests.push({
      id: 'S07',
      title: '解码器线序往返',
      description: '让解码器只看波形与模式设置，不读取请求载荷；它应还原 TX 与 RX 的每个字节，并确认事务边界完整。',
      run() {
        const dec = decodeSPI(sample);
        const checks = [];
        checks.push(mkCheck('事务末尾 · CS 释放', '已释放', dec.csReleased ? '已释放' : '仍为低', dec.csReleased, tEnd, 'cs'));
        checks.push(mkCheck('识别到的 TX 字节数', String(txReq.length), String(dec.tx.length), dec.tx.length === txReq.length, tClock0, 'mosi'));
        checks.push(mkCheck('识别到的 RX 字节数', String(rxReq.length), String(dec.rx.length), dec.rx.length === rxReq.length, tClock0, 'miso'));
        for (let i = 0; i < txReq.length; i++) {
          const tObs = i < dec.tx.length ? hexByte(dec.tx[i]) : '未解出';
          const rObs = i < dec.rx.length ? hexByte(dec.rx[i]) : '未解出';
          const at = i < sample.words.length ? sample.words[i].t0 : tClock0;
          checks.push(mkCheck(`字节 ${i + 1} · TX 往返`, hexByte(txReq[i]), tObs, tObs === hexByte(txReq[i]), at, 'mosi'));
          checks.push(mkCheck(`字节 ${i + 1} · RX 往返`, hexByte(rxReq[i]), rObs, rObs === hexByte(rxReq[i]), at, 'miso'));
        }
        const codes = dec.errors.map((e) => e.code).join(' / ');
        const errAt = dec.errors.length ? dec.errors[0].t : tEnd;
        checks.push(mkCheck('解码错误标志', '无', dec.errors.length ? codes : '无', dec.errors.length === 0, errAt, 'cs'));
        return checks;
      }
    });

    tests.push({
      id: 'S08',
      title: '四种模式 × 全 256 字节往返',
      description: '固定全双工单字节，遍历 Mode 0–3 与 0x00–0xFF 的每个主机字节，从机返回其按位取反值；共 1,024 组性质样本。自检属性不受故障注入影响。',
      run() {
        const checks = [];
        let firstAt = periodNs * 3;
        for (let mode = 0; mode < 4; mode++) {
          for (let b = 0; b < 256; b++) {
            const rx = (~b) & 255;
            const enc = encodeSPI({ tx: [b], rx: [rx], config: { ...cfg, mode, order: 'msb' }, fault: 'none' });
            const dec = decodeSPI(enc);
            const ok = dec.ok && dec.tx.length === 1 && dec.rx.length === 1 && dec.tx[0] === b && dec.rx[0] === rx;
            if (mode === 0 && b === 0) firstAt = enc.meta.tClock0 + (enc.meta.cpha ? enc.meta.halfNs : 0);
            checks.push(mkCheck(`Mode ${mode} · 0x${b.toString(16).toUpperCase().padStart(2, '0')}`, `TX ${hexByte(b)} / RX ${hexByte(rx)}`, `TX ${dec.tx.length ? hexByte(dec.tx[0]) : '—'} / RX ${dec.rx.length ? hexByte(dec.rx[0]) : '—'}`, ok, firstAt, 'mosi'));
          }
        }
        return checks;
      }
    });

    tests.push({
      id: 'S09',
      title: '两种位序 × 全 256 字节往返',
      description: '在 MSB-first 与 LSB-first 下各跑一遍全部 256 个字节，确保位序改变只改变移位方向，不破坏可逆性。共 512 组性质样本。',
      run() {
        const checks = [];
        let firstAt = periodNs * 3;
        for (const order of ['msb', 'lsb']) {
          for (let b = 0; b < 256; b++) {
            const rx = (b ^ 0xA5) & 255;
            const enc = encodeSPI({ tx: [b], rx: [rx], config: { ...cfg, mode: 0, order }, fault: 'none' });
            const dec = decodeSPI(enc);
            const ok = dec.ok && dec.tx.length === 1 && dec.rx.length === 1 && dec.tx[0] === b && dec.rx[0] === rx;
            if (order === 'msb' && b === 0) firstAt = enc.meta.tClock0 + (enc.meta.cpha ? enc.meta.halfNs : 0);
            checks.push(mkCheck(`${order.toUpperCase()} · 0x${b.toString(16).toUpperCase().padStart(2, '0')}`, `TX ${hexByte(b)} / RX ${hexByte(rx)}`, `TX ${dec.tx.length ? hexByte(dec.tx[0]) : '—'} / RX ${dec.rx.length ? hexByte(dec.rx[0]) : '—'}`, ok, firstAt, 'mosi'));
          }
        }
        return checks;
      }
    });

    return tests;
  }

  /* ───────────────────────────── RUNNER ───────────────────────────── */

  function runAssertions(sample) {
    const tests = sample.protocol === 'uart' ? uartChecks(sample) : spiChecks(sample);
    const started = now();
    const results = tests.map((t) => {
      const t0 = now();
      const checks = t.run();
      const ms = now() - t0;
      const failed = checks.filter((c) => !c.pass);
      const focus = failed.length ? failed[0] : checks[0] || null;
      return {
        id: t.id,
        title: t.title,
        description: t.description,
        pass: failed.length === 0,
        durationMs: ms,
        checks,
        failedCount: failed.length,
        focusAt: focus ? focus.at : 0,
        focusChannel: focus ? focus.channel : null
      };
    });
    const durationMs = now() - started;
    const checksFlat = results.reduce((n, t) => n + t.checks.length, 0);
    const checksPassed = results.reduce((n, t) => n + (t.checks.length - t.failedCount), 0);
    const failedTests = results.filter((t) => !t.pass).length;
    return {
      protocol: sample.protocol,
      tests: results,
      totalTests: results.length,
      passedTests: results.length - failedTests,
      failedTests,
      totalChecks: checksFlat,
      passedChecks: checksPassed,
      failedChecks: checksFlat - checksPassed,
      ok: failedTests === 0,
      durationMs
    };
  }

  function buildReport(sample, result) {
    return {
      generator: 'PULSEPROOF',
      version: VERSION,
      generatedAt: new Date().toISOString(),
      protocol: sample.protocol,
      configuration: sample.config,
      stimulus: sample.request,
      fault: sample.fault ? { id: sample.fault.id, label: sample.fault.label, description: sample.fault.description } : null,
      waveform: {
        durationNs: sample.duration,
        channels: sample.channels.map((c) => ({ id: c.id, label: c.label })),
        transitions: sample.transitions
      },
      verdict: {
        ok: result.ok,
        totalTests: result.totalTests,
        passedTests: result.passedTests,
        failedTests: result.failedTests,
        totalChecks: result.totalChecks,
        passedChecks: result.passedChecks,
        failedChecks: result.failedChecks,
        durationMs: Number(result.durationMs.toFixed(3))
      },
      tests: result.tests.map((t) => ({
        id: t.id,
        title: t.title,
        pass: t.pass,
        checks: t.checks.length,
        failedChecks: t.failedCount,
        durationMs: Number(t.durationMs.toFixed(3)),
        failures: t.checks.filter((c) => !c.pass).slice(0, 24).map((c) => ({ label: c.label, expected: c.expected, observed: c.observed, atNs: c.at, channel: c.channel }))
      }))
    };
  }

  function toVCD(sample) {
    const ids = 'abcdefghijklmnopqrstuvwxyz';
    const lines = [];
    lines.push('$version PULSEPROOF ' + VERSION + ' $end');
    lines.push('$comment ' + (sample.protocol === 'uart' ? sample.meta.title : sample.meta.title) + (sample.fault ? ' | fault=' + sample.fault.id : '') + ' $end');
    lines.push('$timescale 1ns $end');
    lines.push('$scope module pulseproof $end');
    sample.channels.forEach((c, i) => lines.push(`$var wire 1 ${ids[i]} ${c.id} $end`));
    lines.push('$upscope $end');
    lines.push('$enddefinitions $end');
    let cur = 0;
    let hasHeader = false;
    const writeTime = (t) => {
      if (t !== cur || !hasHeader) {
        lines.push(`#${t}`);
        cur = t;
        hasHeader = true;
      }
    };
    const events = [];
    sample.channels.forEach((c, i) => {
      sample.transitions[c.id].forEach((e) => events.push({ t: e.t, v: e.v, id: ids[i], ch: i }));
    });
    events.sort((a, b) => a.t - b.t || a.ch - b.ch);
    // Initial values at #0.
    lines.push('#0');
    hasHeader = true;
    sample.channels.forEach((c, i) => {
      const v = valueAt(sample.transitions[c.id], 0);
      lines.push(`${v}${ids[i]}`);
    });
    for (const e of events) {
      if (e.t === 0) continue;
      writeTime(e.t);
      lines.push(`${e.v}${e.id}`);
    }
    lines.push('#' + sample.duration);
    return lines.join('\n') + '\n';
  }

  return {
    VERSION,
    MAX_BYTES,
    UART_BAUDS,
    SPI_FREQS,
    SPI_MODES,
    SPI_ORDERS,
    UART_PARITY,
    UART_LABELS,
    hexByte,
    parseHex,
    formatHex,
    asciiPreview,
    valueAt,
    displayValue,
    parityBit,
    uartBitNs,
    spiHalfNs,
    normalizeUART,
    normalizeSPI,
    uartFaults,
    spiFaults,
    encodeUART,
    decodeUART,
    encodeSPI,
    decodeSPI,
    runAssertions,
    buildReport,
    toVCD
  };
});
