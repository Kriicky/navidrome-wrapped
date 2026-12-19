#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * pack.js — Node zip fallback for .ndp packaging.
 *
 * An .ndp file is a flat zip of manifest.json + plugin.wasm.
 * No `zip` binary is needed: we build the
 * archive with Node's built-in zlib (deflateRaw) — no npm dependencies.
 *
 * Usage:
 *   node scripts/pack.js [--out dist/navidrome-wrapped.ndp]
 *   node scripts/pack.js <manifest.json> <plugin.wasm> <output.ndp>
 *
 * Defaults: input = plugin/manifest.json + dist/plugin.wasm,
 *           output = dist/navidrome-wrapped.ndp
 */
import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

// Minimal zip writer (no deps, STORE + DEFLATE methods)
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function deflateRaw(buf) {
  return new Promise((resolve, reject) => {
    try {
      const result = deflateRawSync(buf, { level: 9 });
      resolve(result);
    } catch (e) { reject(e); }
  });
}

async function makeZip(entries) {
  const localHeaders = [];
  const centralHeaders = [];
  let offset = 0;

  for (const { name, data, compress } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const compData = compress ? await deflateRaw(data) : data;
    const method = compress && compData.length < data.length ? 8 : 0; // 8=deflate, 0=store
    const finalData = method === 8 ? compData : data;

    // Local file header
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);  // signature
    local.writeUInt16LE(20, 4);           // version needed
    local.writeUInt16LE(0, 6);            // flags
    local.writeUInt16LE(method, 8);       // compression
    local.writeUInt16LE(0, 10);           // mod time
    local.writeUInt16LE(0, 12);           // mod date
    local.writeUInt32LE(crc, 14);         // crc-32
    local.writeUInt32LE(finalData.length, 18); // compressed size
    local.writeUInt32LE(data.length, 22);      // uncompressed size
    local.writeUInt16LE(nameBuf.length, 26);   // filename length
    local.writeUInt16LE(0, 28);                // extra field length
    nameBuf.copy(local, 30);

    // Capture THIS entry's offset before advancing (central dir needs it).
    const entryOffset = offset;
    localHeaders.push({ header: local, data: finalData, offset: entryOffset });
    offset += local.length + finalData.length;

    // Central directory header — must reference entryOffset (where the local
    // header lives), NOT the post-increment offset.
    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);  // signature
    central.writeUInt16LE(20, 4);           // version made by
    central.writeUInt16LE(20, 6);           // version needed
    central.writeUInt16LE(0, 8);            // flags
    central.writeUInt16LE(method, 10);      // compression
    central.writeUInt16LE(0, 12);           // mod time
    central.writeUInt16LE(0, 14);           // mod date
    central.writeUInt32LE(crc, 16);         // crc-32
    central.writeUInt32LE(finalData.length, 20); // compressed size
    central.writeUInt32LE(data.length, 24);      // uncompressed size
    central.writeUInt16LE(nameBuf.length, 28);   // filename length
    central.writeUInt16LE(0, 30);                // extra field length
    central.writeUInt16LE(0, 32);                // comment length
    central.writeUInt16LE(0, 34);                // disk number start
    central.writeUInt16LE(0, 36);                // internal attrs
    central.writeUInt32LE(0, 38);                // external attrs
    central.writeUInt32LE(entryOffset, 42);      // local header offset
    nameBuf.copy(central, 46);

    centralHeaders.push(central);
  }

  // End of central directory
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);           // signature
  eocd.writeUInt16LE(0, 4);                     // disk number
  eocd.writeUInt16LE(0, 6);                     // disk with central dir
  eocd.writeUInt16LE(entries.length, 8);        // entries on disk
  eocd.writeUInt16LE(entries.length, 10);       // total entries
  const centralSize = centralHeaders.reduce((s, b) => s + b.length, 0);
  eocd.writeUInt32LE(centralSize, 12);          // central dir size
  eocd.writeUInt32LE(offset, 16);               // central dir offset
  eocd.writeUInt16LE(0, 20);                    // comment length

  return Buffer.concat([
    ...localHeaders.flatMap(h => [h.header, h.data]),
    ...centralHeaders,
    eocd
  ]);
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function fileExists(path) {
  try { await access(path); return true; } catch { return false; }
}

async function main() {
  const args = process.argv.slice(2);

  // Support both: pack.js <manifest> <wasm> <out>  and  pack.js [--out <out>]
  let manifestPath, wasmPath, outPath;
  if (args.length >= 3 && !args[0].startsWith("--")) {
    // Legacy positional args
    manifestPath = args[0];
    wasmPath = args[1];
    outPath = args[2];
  } else {
    // Default paths with optional --out flag
    manifestPath = join(ROOT, "plugin", "manifest.json");
    wasmPath = join(ROOT, "dist", "plugin.wasm");
    if (!(await fileExists(wasmPath))) wasmPath = join(ROOT, "plugin", "plugin.wasm");
    if (!(await fileExists(wasmPath))) wasmPath = join(ROOT, "plugin.wasm");
    outPath = join(ROOT, "dist", "navidrome-wrapped.ndp");
    const outIdx = args.indexOf("--out");
    if (outIdx !== -1 && args[outIdx + 1]) outPath = args[outIdx + 1];
  }

  if (!(await fileExists(manifestPath))) {
    console.error(`pack.js: ${manifestPath} not found. Run the Go build first.`);
    process.exit(1);
  }
  if (!(await fileExists(wasmPath))) {
    console.error(`pack.js: plugin.wasm not found. Build with:
  cd ${ROOT}/plugin && GOOS=wasip1 GOARCH=wasm GOTOOLCHAIN=auto go build -trimpath -buildvcs=false -buildmode=c-shared -o ../dist/plugin.wasm .`);
    process.exit(1);
  }

  const manifest = await readFile(manifestPath);
  const wasm = await readFile(wasmPath);

  const zip = await makeZip([
    { name: "manifest.json", data: manifest, compress: true },
    { name: "plugin.wasm", data: wasm, compress: true },
  ]);

  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, zip);
  console.log(`pack.js: wrote ${outPath} (${(zip.length / 1024).toFixed(1)} KB)`);
  console.log(`  manifest.json: ${(manifest.length / 1024).toFixed(1)} KB`);
  console.log(`  plugin.wasm:   ${(wasm.length / 1024).toFixed(1)} KB`);
}

main().catch(e => { console.error(e); process.exit(1); });
