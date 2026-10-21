#!/usr/bin/env node
// Unpacks a Chrome .pak (v5) into <out>/<id>.<ext>, decompressing gzip and Chrome-framed brotli.
// Used to pull Gemini in Chrome's glic host out of resources.pak: node scripts/unpak.mjs <resources.pak> <outdir> glic
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const [pakPath, outDir, filter] = process.argv.slice(2);
const buf = fs.readFileSync(pakPath);
const version = buf.readUInt32LE(0);
if (version !== 5) throw new Error('pak version ' + version);
const count = buf.readUInt16LE(8);
const aliases = buf.readUInt16LE(10);
const entries = [];
for (let i = 0; i <= count; i++) {
  const o = 12 + i * 6;
  entries.push({ id: buf.readUInt16LE(o), off: buf.readUInt32LE(o + 2) });
}
fs.mkdirSync(outDir, { recursive: true });
let written = 0;
for (let i = 0; i < count; i++) {
  let data = buf.subarray(entries[i].off, entries[i + 1].off);
  try {
    if (data[0] === 0x1f && data[1] === 0x8b) data = zlib.gunzipSync(data);
    else if (data[0] === 0x1e && data[1] === 0x9b) data = zlib.brotliDecompressSync(data.subarray(8));
  } catch { continue; }
  const head = data.subarray(0, 200).toString('latin1');
  const text = /^[\x09\x0a\x0d\x20-\x7e -ÿ]*$/.test(head);
  if (!text) continue;
  const s = data.toString('utf8');
  if (filter && !new RegExp(filter, 'i').test(s)) continue;
  const ext = /^\s*</.test(s) ? (s.includes('<svg') && !s.includes('<html') ? 'svg' : 'html')
    : /^\s*[{[]/.test(s) && !/\bfunction\b|=>/.test(s.slice(0, 500)) ? 'json'
    : /^\s*(@import|:host|\.[a-z-]+\s*{|html\s*{)/.test(s) ? 'css' : 'js';
  fs.writeFileSync(path.join(outDir, `${entries[i].id}.${ext}`), data);
  written++;
}
console.log(`resources=${count} aliases=${aliases} written=${written}`);
