// Book cover images. Found by the ISBN lookup (Open Library, Google Books) or uploaded / photographed by the operator.
// Kept in MySQL (book_images); every copy of a book points to the same image (books.cover_image_id).
import { db } from './db.js';
import { contentMatches, decodeBase64 } from './security.js';

export const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
export const IMAGE_MAX = 5 * 1024 * 1024;
// A found cover is downloaded on save only from these sites (never from an address typed by someone)
const COVER_HOSTS = [/(^|\.)openlibrary\.org$/, /(^|\.)archive\.org$/, /^books\.google\.[a-z.]+$/, /(^|\.)googleusercontent\.com$/];
const okHost = (u) => { try { const x = new URL(u); return x.protocol === 'https:' && COVER_HOSTS.some((re) => re.test(x.hostname)); } catch { return false; } };
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** Cover address for an ISBN at Open Library, if it has one (it answers 404 when it does not). */
export async function openLibraryCover(isbn13) {
  const url = `https://covers.openlibrary.org/b/isbn/${isbn13}-L.jpg?default=false`;
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(5000) });
    return res.ok ? url : null;
  } catch { return null; }
}

async function download(url) {
  if (!okHost(url)) throw bad('That book image cannot be used. Upload a photo of the cover instead.');
  const failed = () => bad('The book image could not be downloaded. Save again, or upload a photo of the cover.');
  // Redirects are followed one at a time, and every address on the way must be one of the cover sites: a cover site
  // that redirects elsewhere (e.g. to an address inside this network) is never fetched
  let res; let at = url;
  const signal = AbortSignal.timeout(10000);
  for (let hop = 0; ; hop++) {
    try { res = await fetch(at, { redirect: 'manual', signal, headers: { 'User-Agent': 'LibraryDataEntry/1.0 (book cataloguing)' } }); } catch { throw failed(); }
    if (res.status < 300 || res.status > 399) break;
    const next = res.headers.get('location');
    if (!next || hop >= 5) throw failed();
    try { at = new URL(next, at).href; } catch { throw failed(); }
    if (!okHost(at)) throw failed();
  }
  if (!res.ok) throw failed();
  const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!IMAGE_TYPES[type]) throw bad('The book image found is not a photo. Upload a photo of the cover instead.');
  if (Number(res.headers.get('content-length')) > IMAGE_MAX) throw bad('The book image found is too large. Upload a photo of the cover instead.');
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > IMAGE_MAX) throw bad('The book image found is too large. Upload a photo of the cover instead.');
  if (!contentMatches(buf, type)) throw bad('The book image found is not a photo. Upload a photo of the cover instead.');
  return { buf, type };
}

function decodeUpload(c) {
  const type = String(c.type || '').toLowerCase();
  if (!IMAGE_TYPES[type]) throw bad('The book image must be a photo (JPG, PNG or WebP).');
  const buf = decodeBase64(c.data);
  if (!buf.length) throw bad('The book image is empty. Choose the photo again.');
  if (!contentMatches(buf, type)) throw bad('The book image is not a real JPG, PNG or WebP photo. Choose the photo again.');
  if (buf.length > IMAGE_MAX) throw bad('The book image can be at most 5 MB.');
  return { buf, type };
}

/**
 * What the form sent as `cover` -> an image id to put on the record.
 *   { kind: 'url', url }               a cover found by the ISBN lookup: downloaded and kept here
 *   { kind: 'upload', type, data }     a photo the operator chose or took (base64)
 *   { kind: 'image', id }              an image already kept here (another copy, a draft, the record itself)
 *   { kind: 'none' }                   no image
 * Returns { id } (id null = no image), or undefined when `cover` was not sent (edit: keep the current one).
 */
export async function resolveCover(cover, { isbn13, by }) {
  if (cover === undefined || cover === null) return undefined;
  if (cover.kind === 'none') return { id: null };
  if (cover.kind === 'image') {
    const [[r]] = await db().query('SELECT id FROM book_images WHERE id = ?', [Number(cover.id) || 0]);
    if (!r) throw bad('The book image was not found. Choose it again.');
    return { id: r.id };
  }
  let img; let source; let url = null;
  if (cover.kind === 'url') { img = await download(String(cover.url || '')); source = 'lookup'; url = String(cover.url).slice(0, 500); } else if (cover.kind === 'upload') { img = decodeUpload(cover); source = 'upload'; } else throw bad('Unknown book image.');
  const [r] = await db().query('INSERT INTO book_images SET ?', [{ isbn13: isbn13 || null, mime_type: img.type, size_bytes: img.buf.length, data: img.buf, source, source_url: url, uploaded_by: by }]);
  return { id: r.insertId };
}

/** Sends one image (GET /api/images/:id). */
export async function sendImage(id, res) {
  const [[r]] = await db().query('SELECT mime_type, data FROM book_images WHERE id = ?', [Number(id) || 0]);
  if (!r) return res.status(404).json({ error: 'Image not found.' });
  res.setHeader('Content-Type', r.mime_type);
  res.setHeader('Cache-Control', 'private, max-age=86400, immutable'); // an image never changes; a new photo gets a new id
  res.send(r.data);
}
