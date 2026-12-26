#!/usr/bin/env node
// Writes the browser-test fixtures into scratch/fixtures without ffmpeg:
//   tone.wav  1 s 440 Hz 16-bit mono PCM
//   tone.mp3  1 s of silent MPEG-1 Layer III frames (valid headers, zero main data)
//   tone.ogg  1 s of silent Ogg Opus (OpusHead + OpusTags + 50 x 20 ms DTX frames)
//   tone.flac copy of tone.wav (wrong extension on purpose), notes.txt (not audio)
// Usage: node tests/make-fixtures.mjs
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const dir = fileURLToPath(new URL('../scratch/fixtures/', import.meta.url));
mkdirSync(dir, { recursive: true });
mkdirSync(fileURLToPath(new URL('../scratch/downloads/', import.meta.url)), { recursive: true });

function wav() {
  const rate = 44100;
  const n = rate;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), 44 + i * 2);
  return buf;
}

function mp3() {
  // MPEG-1 Layer III, 128 kbps, 44.1 kHz, no padding, no CRC, mono: 417-byte frames, 1152 samples each.
  const frame = Buffer.alloc(417);
  frame[0] = 0xff; frame[1] = 0xfb; frame[2] = 0x90; frame[3] = 0xc4;
  const frames = Math.ceil(44100 / 1152);
  return Buffer.concat(Array.from({ length: frames }, () => frame));
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0;
    t[i] = r >>> 0;
  }
  return t;
})();
function oggCrc(buf) {
  let crc = 0;
  for (const b of buf) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ b) & 0xff]) >>> 0;
  return crc >>> 0;
}
function oggPage(packets, { granule, serial, seq, bos, eos }) {
  const lacing = [];
  for (const p of packets) {
    let len = p.length;
    while (len >= 255) { lacing.push(255); len -= 255; }
    lacing.push(len);
  }
  const head = Buffer.alloc(27 + lacing.length);
  head.write('OggS', 0);
  head[4] = 0;
  head[5] = (bos ? 2 : 0) | (eos ? 4 : 0);
  head.writeBigUInt64LE(BigInt(granule), 6);
  head.writeUInt32LE(serial, 14);
  head.writeUInt32LE(seq, 18);
  head.writeUInt32LE(0, 22);
  head[26] = lacing.length;
  Buffer.from(lacing).copy(head, 27);
  const page = Buffer.concat([head, ...packets]);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}
function ogg() {
  const serial = 0x5a17a51;
  const opusHead = Buffer.alloc(19);
  opusHead.write('OpusHead', 0); opusHead[8] = 1; opusHead[9] = 1;
  opusHead.writeUInt16LE(312, 10); opusHead.writeUInt32LE(48000, 12); opusHead.writeInt16LE(0, 16); opusHead[18] = 0;
  const vendor = Buffer.from('djdeck-fixture');
  const opusTags = Buffer.alloc(8 + 4 + vendor.length + 4);
  opusTags.write('OpusTags', 0); opusTags.writeUInt32LE(vendor.length, 8); vendor.copy(opusTags, 12); opusTags.writeUInt32LE(0, 12 + vendor.length);
  // 20 ms CELT-only fullband mono frame, code 0 (TOC 0xF8) followed by a silence payload.
  const silent = Buffer.from([0xf8, 0xff, 0xfe]);
  const frames = 50;
  const packets = Array.from({ length: frames }, () => silent);
  return Buffer.concat([
    oggPage([opusHead], { granule: 0, serial, seq: 0, bos: true }),
    oggPage([opusTags], { granule: 0, serial, seq: 1 }),
    oggPage(packets, { granule: 312 + frames * 960, serial, seq: 2, eos: true })
  ]);
}

const files = { 'tone.wav': wav(), 'tone.mp3': mp3(), 'tone.ogg': ogg(), 'notes.txt': Buffer.from('not audio\n') };
files['tone.flac'] = files['tone.wav'];
for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
console.log('fixtures: ' + Object.keys(files).filter((n) => existsSync(join(dir, n))).join(', ') + ' -> ' + dir);
