import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream';
import * as zlib from 'node:zlib';

export function logCodec(filename) {
  if (filename.endsWith('.jsonl')) return 'plain';
  if (filename.endsWith('.jsonl.gz')) return 'gzip';
  if (/\.jsonl\.zst(?:d)?$/.test(filename)) return 'zstd';
  if (/\.jsonl\.(?:bz2|br|xz|zip|lz4|7z)$/.test(filename)) return 'unsupported';
  return null;
}

// Limit each decompressed line before converting it to a string. The decoder
// can resume at the following newline even if an oversized line spans chunks.
export async function* readLogLines(path, diagnostics, maxLineBytes = 64 * 1024 * 1024) {
  const codec = logCodec(path);
  if (codec === 'unsupported' || codec === 'zstd' && !zlib.createZstdDecompress) {
    diagnostics.unsupportedCompressedFiles++;
    return;
  }
  const file = createReadStream(path);
  const decoder = codec === 'gzip' ? zlib.createGunzip() : codec === 'zstd' ? zlib.createZstdDecompress() : null;
  // A compressed file cut off mid-write fails inside the decoder. The pipeline
  // hands that failure to the loop below, where it counts as an unreadable file.
  const stream = decoder ? pipeline(file, decoder, () => {}) : file;
  let parts = [], bytes = 0, skipping = false;
  try {
    for await (const chunk of stream) {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline;
        if (!skipping) {
          bytes += end - start;
          if (bytes > maxLineBytes) {
            diagnostics.oversizedLines++;
            parts = []; skipping = true;
          } else if (end > start) parts.push(chunk.subarray(start, end));
        }
        if (newline < 0) break;
        if (!skipping) yield Buffer.concat(parts, bytes).toString('utf8');
        parts = []; bytes = 0; skipping = false;
        start = newline + 1;
      }
    }
    if (!skipping && bytes) yield Buffer.concat(parts, bytes).toString('utf8');
  } catch { diagnostics.unreadableFiles++; }
  finally { stream.destroy(); file.destroy(); }
}
