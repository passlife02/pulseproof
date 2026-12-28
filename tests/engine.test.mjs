import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const PP = require('../src/engine.js');

const DEFAULT_UART = { baud: 115200, dataBits: 8, parity: 'none', stopBits: 1 };
const DEFAULT_SPI = { freqKHz: 1000, mode: 0, order: 'msb' };

function uart(fault = 'none', overrides = {}) {
  return PP.encodeUART({
    bytes: overrides.bytes || [0x48, 0x69],
    config: { ...DEFAULT_UART, ...(overrides.config || {}) },
    fault
  });
}

function spi(fault = 'none', overrides = {}) {
  return PP.encodeSPI({
    tx: overrides.tx || [0xA5, 0x3C],
    rx: overrides.rx || [0x5A, 0xC3],
    config: { ...DEFAULT_SPI, ...(overrides.config || {}) },
    fault
  });
}

function byId(result, id) {
  return result.tests.find((t) => t.id === id);
}

function failingIds(result) {
  return result.tests.filter((t) => !t.pass).map((t) => t.id);
}

/* ───────────────────────── input + utilities ───────────────────────── */

test('parseHex accepts spaced, comma, compact and 0x-prefixed bytes', () => {
  for (const text of ['48 69', '48,69', '48, 69', '4869', '0x48 0x69', '0X48,0x69', ' 48\t69\n']) {
    assert.deepEqual(PP.parseHex(text), { ok: true, bytes: [0x48, 0x69], error: '' }, text);
  }
  assert.deepEqual(PP.parseHex('0').bytes, [0]);
  assert.deepEqual(PP.parseHex('f').bytes, [0x0f]);
  assert.deepEqual(PP.parseHex('48 69 00 FF').bytes, [0x48, 0x69, 0x00, 0xff]);
});

test('parseHex rejects empty, malformed, odd-run and oversized input', () => {
  for (const text of ['', '   ', 'GG', '48 ZZ', '0x', '48 0x', '-1', '1 2 3 4 5 6 7 8 9']) {
    const result = PP.parseHex(text);
    assert.equal(result.ok, false, JSON.stringify(text));
    assert.equal(result.bytes.length, 0);
    assert.ok(result.error.length > 0);
  }
  assert.match(PP.parseHex('').error, /至少输入 1 个字节/);
  assert.match(PP.parseHex('100').error, /不是 00–FF/);
  assert.match(PP.parseHex('01 02 03 04 05 06 07 08 09').error, /最多 8 字节/);
  assert.equal(PP.parseHex(123).ok, false);
});

test('hex and ASCII formatting stay byte-bounded', () => {
  assert.equal(PP.formatHex([0, 10, 255, 0x1ff]), '00 0A FF FF');
  assert.equal(PP.hexByte(-1), '0xFF');
  assert.equal(PP.hexByte(256), '0x00');
  assert.equal(PP.asciiPreview([0x48, 0x69]), '"Hi"');
  assert.equal(PP.asciiPreview([0x00, 0x41, 0x7f]), '“·A·”');
  assert.equal(PP.displayValue(null), '—');
  assert.equal(PP.displayValue(true), '是');
  assert.equal(PP.displayValue([1, 0, 1]), '1 0 1');
});

test('valueAt returns the last edge at or before t', () => {
  const edges = [{ t: 0, v: 1 }, { t: 10, v: 0 }, { t: 10, v: 1 }, { t: 25, v: 0 }];
  assert.equal(PP.valueAt(edges, -2), 1);
  assert.equal(PP.valueAt(edges, 9), 1);
  assert.equal(PP.valueAt(edges, 10), 1);
  assert.equal(PP.valueAt(edges, 24), 1);
  assert.equal(PP.valueAt(edges, 25), 0);
  assert.equal(PP.valueAt(edges, 1e9), 0);
  assert.equal(PP.valueAt([], 12), 0);
});

test('normalizers clamp unsupported configurations to safe defaults', () => {
  assert.deepEqual(PP.normalizeUART({ baud: -1, dataBits: 9, parity: 'mark', stopBits: 3 }),
    { baud: 115200, dataBits: 8, parity: 'none', stopBits: 1 });
  assert.deepEqual(PP.normalizeUART({ baud: 9600, dataBits: 5, parity: 'odd', stopBits: 2 }),
    { baud: 9600, dataBits: 5, parity: 'odd', stopBits: 2 });
  assert.deepEqual(PP.normalizeSPI({ freqKHz: 0, mode: 7, order: 'middle' }),
    { freqKHz: 1000, mode: 0, order: 'msb' });
  assert.deepEqual(PP.normalizeSPI({ freqKHz: 250, mode: 3, order: 'lsb' }),
    { freqKHz: 250, mode: 3, order: 'lsb' });
  assert.equal(PP.UART_BAUDS.length, 4);
  assert.equal(PP.SPI_MODES.length, 4);
  assert.equal(PP.SPI_ORDERS.length, 2);
});

/* ───────────────────────── UART waveform + decoder ───────────────────────── */

test('UART default timing, frame layout and transitions are exact', () => {
  const sample = uart();
  const bit = PP.uartBitNs(115200);
  assert.equal(bit, 8681);
  assert.equal(sample.meta.bitNs, bit);
  assert.equal(sample.meta.frameBits, 10);
  assert.equal(sample.meta.initialIdleNs, 2 * bit);
  assert.equal(sample.meta.gapNs, bit);
  assert.equal(sample.meta.tailIdleNs, 2 * bit);
  assert.equal(sample.duration, 26 * bit);
  assert.equal(sample.duration, 225706);
  assert.deepEqual(sample.transitions.tx[0], { t: 0, v: 1 });
  assert.equal(PP.valueAt(sample.transitions.tx, 0), 1);
  assert.equal(PP.valueAt(sample.transitions.tx, 2 * bit - 1), 1);
  assert.equal(PP.valueAt(sample.transitions.tx, 2 * bit), 0);
  assert.equal(sample.frames.length, 2);
  assert.deepEqual(sample.frames.map((f) => f.byte), [0x48, 0x69]);
  assert.equal(sample.frames[0].start, 2 * bit);
  assert.equal(sample.frames[0].end, 12 * bit);
  assert.equal(sample.frames[1].start, 13 * bit);
  assert.equal(sample.frames[1].end, 23 * bit);
  assert.equal(sample.annotations.length, 20);
  assert.deepEqual(sample.annotations.slice(0, 5).map((x) => x.label), ['START', 'D0', 'D1', 'D2', 'D3']);
  assert.deepEqual(sample.annotations.slice(0, 5).map((x) => x.value), [0, 0, 0, 0, 1]);
  assert.equal(PP.valueAt(sample.transitions.tx, sample.duration - 1), 1);
  assert.equal(sample.fault, null);
  assert.equal(sample.meta.title, 'UART · 8N1 · 115200 baud');
});

test('UART parity, stop bits and data-length masks are encoded truthfully', () => {
  const even = uart('none', { bytes: [0x07], config: { parity: 'even', stopBits: 2 } });
  assert.equal(even.annotations.find((x) => x.kind === 'parity').value, 1);
  assert.equal(even.annotations.filter((x) => x.kind === 'stop').length, 2);
  assert.equal(even.meta.frameBits, 12);
  assert.equal(PP.valueAt(even.transitions.tx, even.frames[0].start + 9.5 * even.meta.bitNs), 1);
  assert.equal(PP.valueAt(even.transitions.tx, even.frames[0].start + 11.5 * even.meta.bitNs), 1);

  const odd = uart('none', { bytes: [0x07], config: { parity: 'odd' } });
  assert.equal(odd.annotations.find((x) => x.kind === 'parity').value, 0);
  assert.equal(PP.parityBit(0x07, 8, 'even'), 1);
  assert.equal(PP.parityBit(0x07, 8, 'odd'), 0);
  assert.equal(PP.parityBit(0x00, 5, 'even'), 0);
  assert.equal(PP.parityBit(0x1f, 5, 'even'), 1);

  for (const dataBits of [5, 6, 7, 8]) {
    const mask = (1 << dataBits) - 1;
    const sample = PP.encodeUART({ bytes: [0xff, 0x00, 0xa5], config: { ...DEFAULT_UART, dataBits }, fault: 'none' });
    assert.deepEqual(sample.request.bytes, [mask, 0, 0xa5 & mask], `wire payload for ${dataBits} bits`);
    assert.deepEqual(sample.frames.map((f) => f.byte), [mask, 0, 0xa5 & mask]);
    const decoded = PP.decodeUART(sample);
    assert.equal(decoded.ok, true);
    assert.deepEqual(decoded.bytes, [mask, 0, 0xa5 & mask]);
    assert.equal(sample.annotations.filter((x) => x.kind === 'data').length, dataBits * 3);
  }
});

test('UART decoder round-trips every byte across the full engine option space', () => {
  const parities = PP.UART_PARITY;
  for (const dataBits of [5, 6, 7, 8]) {
    const limit = 1 << dataBits;
    for (const parity of parities) {
      for (const stopBits of [1, 2]) {
        const config = { baud: 115200, dataBits, parity, stopBits };
        for (let b = 0; b < limit; b++) {
          const sample = PP.encodeUART({ bytes: [b], config, fault: 'none' });
          const decoded = PP.decodeUART(sample);
          assert.equal(decoded.ok, true, `${JSON.stringify(config)} byte ${b}`);
          assert.deepEqual(decoded.bytes, [b]);
          assert.equal(decoded.frames[0].dataBits.length, dataBits);
        }
      }
    }
  }
});

test('UART decoder survives a +5% sample offset at every selectable baud', () => {
  for (const baud of [...PP.UART_BAUDS, 9600, 19200, 38400, 57600]) {
    for (const parity of PP.UART_PARITY) {
      const sample = uart('none', { bytes: [0x00, 0xff, 0x55, 0xaa], config: { baud, parity, stopBits: 2 } });
      const shifted = PP.decodeUART(sample, { sampleOffset: 0.05 });
      assert.equal(shifted.ok, true, `${baud} ${parity}`);
      assert.deepEqual(shifted.bytes, sample.request.bytes);
    }
  }
});

test('UART decoder detects parity errors without losing the data byte', () => {
  const sample = uart('none', { bytes: [0x48, 0x69], config: { parity: 'even' } });
  const decoded = PP.decodeUART(sample, { config: { parity: 'odd' } });
  assert.equal(decoded.ok, false);
  assert.deepEqual(decoded.bytes, [0x48, 0x69]);
  assert.deepEqual(decoded.errors.map((e) => e.code), ['PARITY', 'PARITY']);
  assert.equal(decoded.frames.every((f) => f.ok === false), true);
});

test('UART faults alter the waveform, not the expectation or property tests', () => {
  const clean = PP.runAssertions(uart());
  assert.equal(clean.ok, true);
  assert.equal(clean.totalTests, 10);
  assert.equal(clean.totalChecks, 300);
  assert.equal(clean.passedChecks, 300);
  assert.equal(clean.failedChecks, 0);

  const flipSample = uart('bit-flip');
  assert.equal(flipSample.fault.id, 'bit-flip');
  assert.equal(flipSample.fault.region.channel, 'tx');
  assert.equal(flipSample.annotations.filter((a) => a.mutated).length, 1);
  assert.equal(flipSample.annotations.find((a) => a.mutated).label, 'D3');
  assert.deepEqual(flipSample.request.bytes, [0x48, 0x69]);
  const flip = PP.runAssertions(flipSample);
  assert.equal(flip.ok, false);
  assert.equal(flip.failedTests, 3);
  assert.equal(flip.failedChecks, 3);
  assert.deepEqual(failingIds(flip), ['U03', 'U07', 'U08']);
  const u03Failures = byId(flip, 'U03').checks.filter((c) => !c.pass);
  assert.equal(u03Failures.length, 1);
  assert.deepEqual([u03Failures[0].expected, u03Failures[0].observed], ['1', '0']);
  assert.equal(byId(flip, 'U09').pass, true);
  assert.equal(byId(flip, 'U10').pass, true);

  for (const parity of ['even', 'odd']) {
    const sample = uart('parity-flip', { config: { parity } });
    assert.deepEqual(sample.request.bytes, [0x48, 0x69]);
    assert.equal(sample.annotations.filter((a) => a.mutated).length, 1);
    assert.equal(sample.annotations.find((a) => a.mutated).kind, 'parity');
    const result = PP.runAssertions(sample);
    assert.deepEqual(failingIds(result), ['U04', 'U07', 'U08']);
    assert.equal(result.failedChecks, 3);
    assert.equal(byId(result, 'U09').pass, true);
    assert.equal(byId(result, 'U10').pass, true);
    const decoded = PP.decodeUART(sample);
    assert.deepEqual(decoded.bytes, [0x48, 0x69]);
    assert.ok(decoded.errors.every((e) => e.code === 'PARITY'));
  }

  const stopSample = uart('stop-low');
  assert.equal(stopSample.annotations.filter((a) => a.mutated).length, 1);
  const stop = PP.runAssertions(stopSample);
  assert.deepEqual(failingIds(stop), ['U05', 'U07', 'U08']);
  assert.equal(stop.failedChecks, 6);
  assert.equal(stop.passedChecks, 294);
  assert.equal(byId(stop, 'U09').pass, true);
  assert.equal(byId(stop, 'U10').pass, true);
  const decoded = PP.decodeUART(stopSample);
  assert.ok(decoded.errors.some((e) => e.code === 'FRAMING'));
  assert.equal(decoded.frames.length, 1);
  assert.deepEqual(decoded.frames[0].stopBits, [0]);

  // parity-flip is not offered when parity is disabled and is coerced to clean.
  const unavailable = uart('parity-flip', { config: { parity: 'none' } });
  assert.equal(unavailable.fault, null);
  assert.equal(PP.runAssertions(unavailable).ok, true);
});

test('every UART configuration passes all assertions on a clean waveform', () => {
  for (const dataBits of [5, 6, 7, 8]) {
    for (const parity of PP.UART_PARITY) {
      for (const stopBits of [1, 2]) {
        for (const baud of PP.UART_BAUDS) {
          const config = { baud, dataBits, parity, stopBits };
          const sample = PP.encodeUART({ bytes: [0x00, 0xff, 0x55], config, fault: 'none' });
          const result = PP.runAssertions(sample);
          assert.equal(result.ok, true, `${JSON.stringify(config)} → ${failingIds(result)}`);
          assert.equal(result.failedChecks, 0);
          assert.equal(result.passedTests, result.totalTests);
        }
      }
    }
  }
});

/* ───────────────────────── SPI waveform + decoder ───────────────────────── */

test('SPI default timing and four-wire geometry are exact', () => {
  const sample = spi();
  assert.equal(sample.meta.halfNs, 500);
  assert.equal(sample.meta.periodNs, 1000);
  assert.equal(sample.meta.tCs, 2000);
  assert.equal(sample.meta.tClock0, 3000);
  assert.equal(sample.meta.tEndNominal, 19500);
  assert.equal(sample.duration, 21500);
  assert.equal(sample.meta.totalBits, 16);
  assert.deepEqual(sample.transitions.cs, [{ t: 0, v: 1 }, { t: 2000, v: 0 }, { t: 19500, v: 1 }]);
  assert.deepEqual(sample.channels.map((c) => c.id), ['cs', 'sck', 'mosi', 'miso']);
  assert.equal(sample.transitions.sck[0].v, 0);
  assert.equal(sample.transitions.sck.filter((e) => e.t >= 2000 && e.t <= 19500).length, 32);
  assert.equal(sample.transitions.sck[sample.transitions.sck.length - 1].v, 0);
  assert.equal(sample.words.length, 2);
  assert.deepEqual(sample.words.map((w) => [w.tx, w.rx]), [[0xa5, 0x5a], [0x3c, 0xc3]]);
  assert.equal(sample.fault, null);
  assert.equal(sample.meta.title, 'SPI · Mode 0 · 1 MHz · MSB');
});

test('SPI clock idle polarity and edge direction follow all four modes', () => {
  for (const mode of PP.SPI_MODES) {
    const cpol = mode >> 1;
    const cpha = mode & 1;
    for (const order of PP.SPI_ORDERS) {
      const sample = spi('none', { config: { mode, order, freqKHz: 500 } });
      const m = sample.meta;
      const sck = sample.transitions.sck;
      assert.equal(sck[0].v, cpol, `mode ${mode} idle`);
      for (let i = 0; i < m.totalBits; i++) {
        const lead = m.tClock0 + i * m.periodNs;
        const trail = lead + m.halfNs;
        assert.equal(PP.valueAt(sck, lead), 1 - cpol, `mode ${mode} leading edge ${i}`);
        assert.equal(PP.valueAt(sck, trail), cpol, `mode ${mode} trailing edge ${i}`);
        const sampleAt = lead + (cpha ? m.halfNs : 0);
        const bitIndex = i % 8;
        const weight = order === 'msb' ? 7 - bitIndex : bitIndex;
        const byteIndex = Math.floor(i / 8);
        assert.equal(PP.valueAt(sample.transitions.mosi, sampleAt), (sample.request.tx[byteIndex] >> weight) & 1);
        assert.equal(PP.valueAt(sample.transitions.miso, sampleAt), (sample.request.rx[byteIndex] >> weight) & 1);
      }
      assert.equal(sck[sck.length - 1].v, cpol);
      assert.equal(PP.decodeSPI(sample).ok, true);
    }
  }
});

test('SPI decoder round-trips all modes, bit orders, frequencies and byte lengths', () => {
  const vectors = [
    [[0x00], [0xff]],
    [[0xa5, 0x3c], [0x5a, 0xc3]],
    [[0x01, 0x80, 0x7e, 0xff], [0xfe, 0x81, 0xa5, 0x00]],
    [[0xff, 0xff, 0x00, 0x00, 0x01, 0x80, 0x55, 0xaa], [0x00, 0x80, 0xff, 0x01, 0xaa, 0x55, 0x00, 0xfe]]
  ];
  for (const mode of PP.SPI_MODES) {
    for (const order of PP.SPI_ORDERS) {
      for (const freqKHz of PP.SPI_FREQS) {
        for (const [tx, rx] of vectors) {
          const sample = PP.encodeSPI({ tx, rx, config: { mode, order, freqKHz }, fault: 'none' });
          const decoded = PP.decodeSPI(sample);
          assert.equal(decoded.ok, true, `M${mode} ${order} ${freqKHz} ${tx.length}B`);
          assert.deepEqual(decoded.tx, tx);
          assert.deepEqual(decoded.rx, rx);
          assert.equal(decoded.csReleased, true);
          assert.equal(decoded.errors.length, 0);
        }
      }
    }
  }
});

test('SPI decoder observes the selected clock mode', () => {
  const sample = spi('none', { config: { mode: 0 } });
  assert.equal(PP.decodeSPI(sample).ok, true);
  const wrong = PP.decodeSPI(sample, { config: { mode: 1 } });
  assert.notDeepEqual(wrong.tx, sample.request.tx);
  assert.notDeepEqual(wrong.rx, sample.request.rx);
});

test('SPI faults hit the intended channel and self-checks stay green', () => {
  const clean = PP.runAssertions(spi());
  assert.equal(clean.ok, true);
  assert.equal(clean.totalTests, 9);
  assert.equal(clean.totalChecks, 1600);
  assert.equal(clean.failedChecks, 0);

  const mosiSample = spi('mosi-bit');
  assert.equal(mosiSample.fault.region.channel, 'mosi');
  assert.equal(mosiSample.fault.region.t0, mosiSample.meta.tClock0 + 4 * mosiSample.meta.periodNs);
  assert.deepEqual(mosiSample.request.tx, [0xa5, 0x3c]);
  const mosi = PP.runAssertions(mosiSample);
  assert.deepEqual(failingIds(mosi), ['S04', 'S07']);
  assert.equal(mosi.failedChecks, 2);
  assert.deepEqual(PP.decodeSPI(mosiSample).tx, [0xad, 0x3c]);
  for (const id of ['S05', 'S08', 'S09']) assert.equal(byId(mosi, id).pass, true, id);

  const misoSample = spi('miso-stuck');
  assert.equal(misoSample.fault.region.channel, 'miso');
  assert.equal(PP.valueAt(misoSample.transitions.miso, misoSample.meta.tClock0), 0);
  const miso = PP.runAssertions(misoSample);
  assert.deepEqual(failingIds(miso), ['S05', 'S07']);
  assert.equal(miso.failedChecks, 10);
  assert.deepEqual(PP.decodeSPI(misoSample).rx, [0x00, 0x00]);
  assert.equal(byId(miso, 'S08').pass, true);
  assert.equal(byId(miso, 'S09').pass, true);

  const csSample = spi('cs-stuck');
  assert.equal(csSample.fault.region.channel, 'cs');
  assert.equal(csSample.transitions.cs[csSample.transitions.cs.length - 1].v, 0);
  const cs = PP.runAssertions(csSample);
  assert.deepEqual(failingIds(cs), ['S01', 'S07']);
  assert.equal(cs.failedChecks, 3);
  const csDecoded = PP.decodeSPI(csSample);
  assert.equal(csDecoded.csReleased, false);
  assert.equal(csDecoded.ok, false);
  assert.ok(csDecoded.errors.some((e) => e.code === 'CS_NOT_RELEASED'));
  assert.deepEqual(csDecoded.tx, [0xa5, 0x3c]);
  assert.equal(byId(cs, 'S08').pass, true);
  assert.equal(byId(cs, 'S09').pass, true);
});

test('SPI MOSI fault means data bit D3 regardless of shift order', () => {
  for (const order of PP.SPI_ORDERS) {
    const sample = spi('mosi-bit', { config: { order } });
    const expectedIndex = order === 'msb' ? 4 : 3;
    assert.equal(sample.fault.region.t0, sample.meta.tClock0 + expectedIndex * sample.meta.periodNs);
    assert.deepEqual(PP.decodeSPI(sample).tx, [0xad, 0x3c], order);
    const failed = PP.runAssertions(sample).tests.find((t) => t.id === 'S04').checks.filter((c) => !c.pass);
    assert.equal(failed.length, 1);
    assert.match(failed[0].label, /bit 3 · MOSI/);
    assert.deepEqual([failed[0].expected, failed[0].observed], ['0', '1']);
  }
});

test('every SPI configuration passes all assertions on a clean waveform', () => {
  for (const mode of PP.SPI_MODES) {
    for (const order of PP.SPI_ORDERS) {
      for (const freqKHz of PP.SPI_FREQS) {
        const sample = PP.encodeSPI({
          tx: [0xa5, 0x3c],
          rx: [0x5a, 0xc3],
          config: { mode, order, freqKHz },
          fault: 'none'
        });
        const result = PP.runAssertions(sample);
        assert.equal(result.ok, true, `M${mode} ${order} ${freqKHz} → ${failingIds(result)}`);
        assert.equal(result.failedChecks, 0);
        assert.equal(result.totalChecks, 1600);
      }
    }
  }
});

/* ───────────────────────── reports + VCD ───────────────────────── */

test('buildReport records configuration, fault, verdict and bounded failures', () => {
  const sample = spi('miso-stuck');
  const result = PP.runAssertions(sample);
  const report = PP.buildReport(sample, result);
  assert.equal(report.generator, 'PULSEPROOF');
  assert.equal(report.version, PP.VERSION);
  assert.equal(report.protocol, 'spi');
  assert.deepEqual(report.stimulus, { tx: [0xa5, 0x3c], rx: [0x5a, 0xc3] });
  assert.equal(report.fault.id, 'miso-stuck');
  assert.equal(report.waveform.durationNs, sample.duration);
  assert.deepEqual(report.waveform.channels.map((c) => c.id), ['cs', 'sck', 'mosi', 'miso']);
  assert.equal(report.waveform.transitions.miso.length, sample.transitions.miso.length);
  assert.deepEqual(report.verdict, {
    ok: false, totalTests: 9, passedTests: 7, failedTests: 2,
    totalChecks: 1600, passedChecks: 1590, failedChecks: 10,
    durationMs: report.verdict.durationMs
  });
  assert.ok(Number.isFinite(report.verdict.durationMs));
  const s05 = report.tests.find((t) => t.id === 'S05');
  assert.equal(s05.pass, false);
  assert.equal(s05.checks, 16);
  assert.equal(s05.failedChecks, 8);
  assert.equal(s05.failures.length, 8);
  assert.deepEqual(Object.keys(s05.failures[0]), ['label', 'expected', 'observed', 'atNs', 'channel']);
  assert.equal(report.tests.find((t) => t.id === 'S08').failures.length, 0);
  assert.ok(!Number.isNaN(Date.parse(report.generatedAt)));
});

function parseVcd(text) {
  const lines = text.trim().split(/\r?\n/);
  assert.equal(lines[0], `$version PULSEPROOF ${PP.VERSION} $end`);
  assert.ok(lines.includes('$timescale 1ns $end'));
  const vars = lines.filter((l) => l.startsWith('$var ')).map((l) => {
    const [, type, width, id, name] = l.split(' ');
    return { type, width, id, name };
  });
  let t = -1;
  let lastT = -1;
  const histories = new Map(vars.map((v) => [v.name, []]));
  const times = [];
  for (const line of lines) {
    if (line.startsWith('#') && /^#\d+$/.test(line)) {
      t = Number(line.slice(1));
      assert.ok(t >= lastT, `time moved backwards: ${lastT} → ${t}`);
      if (t !== lastT) times.push(t);
      lastT = t;
    } else if (/^[01][a-z]$/.test(line)) {
      const v = Number(line[0]);
      const id = line[1];
      const variable = vars.find((x) => x.id === id);
      assert.ok(variable, `unknown id ${id}`);
      const h = histories.get(variable.name);
      if (!h.length || h[h.length - 1].t !== t) h.push({ t, v });
      else h[h.length - 1].v = v;
      while (h.length > 1 && h[h.length - 2].v === h[h.length - 1].v) h.pop();
    }
  }
  return { vars, histories, times, lastT };
}

test('toVCD emits legal identifiers, monotonic timestamps and the exact waveform', () => {
  for (const sample of [uart('bit-flip'), uart('none', { config: { parity: 'even', stopBits: 2 } }), spi('none', { config: { mode: 3, order: 'lsb', freqKHz: 500 } }), spi('cs-stuck')]) {
    const text = PP.toVCD(sample);
    const parsed = parseVcd(text);
    assert.deepEqual(parsed.vars.map((v) => v.name), sample.channels.map((c) => c.id));
    assert.equal(new Set(parsed.vars.map((v) => v.id)).size, parsed.vars.length);
    assert.equal(parsed.times[0], 0);
    assert.equal(parsed.lastT, sample.duration);
    assert.deepEqual(parsed.times, [...new Set(parsed.times)].sort((a, b) => a - b));
    for (const c of sample.channels) {
      assert.deepEqual(parsed.histories.get(c.id), sample.transitions[c.id], `${sample.protocol}/${c.id}`);
      for (let i = 0; i < 25; i++) {
        const t = Math.round((sample.duration * i) / 24);
        const h = parsed.histories.get(c.id);
        const expected = PP.valueAt(sample.transitions[c.id], t);
        const fromVcd = PP.valueAt(h, t);
        assert.equal(fromVcd, expected, `${sample.protocol}/${c.id} @ ${t}ns`);
      }
    }
    if (sample.fault) assert.match(text, new RegExp(`fault=${sample.fault.id}`));
  }
});

test('engine runs are deterministic and do not mutate their request', () => {
  const tx = [0xa5, 0x3c];
  const rx = [0x5a, 0xc3];
  const sample = PP.encodeSPI({ tx, rx, config: { ...DEFAULT_SPI, mode: 2 }, fault: 'none' });
  assert.deepEqual(tx, [0xa5, 0x3c]);
  assert.deepEqual(rx, [0x5a, 0xc3]);
  const a = PP.runAssertions(sample);
  const b = PP.runAssertions(sample);
  const shape = (r) => r.tests.map((t) => [t.id, t.pass, t.checks.length, t.failedCount]);
  assert.deepEqual(shape(a), shape(b));
  assert.equal(a.totalChecks, b.totalChecks);
  assert.equal(a.ok, b.ok);
  assert.deepEqual(sample.request.tx, tx);
  assert.equal(PP.toVCD(sample), PP.toVCD(PP.encodeSPI({ tx, rx, config: { ...DEFAULT_SPI, mode: 2 }, fault: 'none' })));
});
