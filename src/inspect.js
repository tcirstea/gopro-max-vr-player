// Bounded ISO-BMFF inspection: read box headers, never load video payloads.
const MAX_MOOV = 16 * 1024 * 1024;
const MAX_BOXES = 10000;
const ascii = (v, o, n) => String.fromCharCode(...new Uint8Array(v.buffer, v.byteOffset + o, n));
function header(v, offset, limit) {
  if (offset + 8 > limit) throw new Error('Truncated MP4 box header.');
  let size = v.getUint32(offset), bytes = 8;
  const type = ascii(v, offset + 4, 4);
  if (size === 1) {
    if (offset + 16 > limit) throw new Error('Truncated extended MP4 box.');
    size = Number(v.getBigUint64(offset + 8)); bytes = 16;
  } else if (size === 0) size = limit - offset;
  if (!Number.isSafeInteger(size) || size < bytes) throw new Error('Invalid MP4 box size.');
  return {type, size, bytes};
}
export function children(v, start, end) {
  const result = []; let offset = start;
  while (offset < end) {
    if (result.length >= MAX_BOXES) throw new Error('Too many MP4 boxes.');
    const b = header(v, offset, end);
    if (offset + b.size > end) throw new Error('MP4 box exceeds its container.');
    result.push({...b, start: offset + b.bytes, end: offset + b.size}); offset += b.size;
  }
  return result;
}
// Best-effort variant for optional metadata: keep the well-formed boxes that
// precede a malformed one instead of losing all of them. Playback selection
// and demuxing keep using the strict children() above.
export function childrenUpToError(v, start, end) {
  const result = []; let offset = start;
  try {
    while (offset < end) {
      if (result.length >= MAX_BOXES) break;
      const b = header(v, offset, end);
      if (offset + b.size > end) break;
      result.push({...b, start: offset + b.bytes, end: offset + b.size}); offset += b.size;
    }
  } catch { /* Return the salvaged prefix. */ }
  return result;
}
export function descend(v, parent, path) {
  let box = parent;
  for (const type of path) {
    box = children(v, box.start, box.end).find(b => b.type === type);
    if (!box) return null;
  }
  return box;
}
// Opening a clip, the playlist and its preview all need the same tables. A File is a
// fixed snapshot, so read them from storage once and keep the most recently used.
const MOVIE_CACHE_BYTES = 16 * 1024 * 1024, MOVIE_CACHE_FILES = 128;
const movies = new Map();
export async function readMovie(file) {
  let entry = movies.get(file);
  if (!entry) {
    entry = {bytes: 0, movie: loadMovie(file)};
    entry.movie.then(({moov}) => {
      entry.bytes = moov.byteLength;
      let total = 0, count = 0;
      for (const [key, other] of [...movies].reverse()) if ((total += other.bytes) > MOVIE_CACHE_BYTES || ++count > MOVIE_CACHE_FILES) movies.delete(key);
    }, () => { if (movies.get(file) === entry) movies.delete(file); });
  }
  movies.delete(file); movies.set(file, entry);
  return entry.movie;
}
async function loadMovie(file) {
  let offset = 0, count = 0, moov = null, brand = null;
  while (offset < file.size) {
    if (++count > MAX_BOXES) throw new Error('Too many top-level MP4 boxes.');
    const buf = await file.slice(offset, Math.min(offset + 32, file.size)).arrayBuffer();
    // A short read (file changed or truncated under us) must not be parsed
    // as if the declared boxes were present.
    if (buf.byteLength !== Math.min(32, file.size - offset)) throw new Error('Truncated MP4 container.');
    const view = new DataView(buf);
    const b = header(view, 0, buf.byteLength);
    if (view.getUint32(0) === 0) b.size = file.size - offset;
    if (offset + b.size > file.size) throw new Error('Truncated MP4 container.');
    if (b.type === 'ftyp' && b.size >= b.bytes + 4) brand = ascii(view, b.bytes, 4);
    if (b.type === 'moov') {
      if (b.size > MAX_MOOV) throw new Error('Metadata exceeds the safe 16 MiB inspection limit.');
      const payload = await file.slice(offset + b.bytes, offset + b.size).arrayBuffer();
      if (payload.byteLength !== b.size - b.bytes) throw new Error('Truncated MP4 container.');
      moov = new DataView(payload);
    }
    offset += b.size;
  }
  if (!moov) throw new Error('No MP4 movie metadata found. Select an MP4 or GoPro .360 file.');
  return {moov, brand};
}
async function inspectISOFile(file) {
  const {moov, brand} = await readMovie(file);
  const tracks = children(moov, 0, moov.byteLength).filter(b => b.type === 'trak').map(trak => {
    const handler = descend(moov, trak, ['mdia', 'hdlr']);
    const stsd = descend(moov, trak, ['mdia', 'minf', 'stbl', 'stsd']);
    const type = handler && handler.start + 12 <= handler.end ? ascii(moov, handler.start + 8, 4) : 'unknown';
    const entries = stsd && stsd.start + 8 <= stsd.end ? children(moov, stsd.start + 8, stsd.end) : [];
    const entry = entries[0];
    return {type, codec: entry?.type ?? 'unknown', width: type === 'vide' && entry && entry.start + 28 <= entry.end ? moov.getUint16(entry.start + 24) : null, height: type === 'vide' && entry && entry.start + 28 <= entry.end ? moov.getUint16(entry.start + 26) : null};
  });
  const videoTracks = tracks.filter(t => t.type === 'vide');
  return {brand, tracks, videoTracks, nativeCandidate: /\.360$/i.test(file.name)};
}
// ISO inspection is useful for MAX selection, not a prerequisite for the
// browser's own demuxer (WebM, Ogg, and other supported local containers).
// Explicit .360 files still report inspection errors rather than silently
// displaying an unstitched track as flat video.
export async function inspectFile(file, {allowBrowser=false} = {}) {
  try { return await inspectISOFile(file); }
  catch (error) {
    if (!allowBrowser || /\.360$/i.test(file.name || '')) throw error;
    return {brand:null, tracks:[], videoTracks:[], nativeCandidate:false, browserFallback:true};
  }
}
export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}
