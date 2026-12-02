// Export data > "Images with accession numbers": a .zip with one folder, and in it each book's image
// named by its accession number (073453.jpg). Copies of a book share one image (books.cover_image_id),
// so the same picture is saved once per copy, each under that copy's own accession number.
// A list.csv beside the images says which file is which book, and which records have no image.
import archiver from 'archiver';
import { db } from './db.js';
import { csvCell } from './security.js'; // CSV cells safe from formula injection

export const IMAGE_EXPORT_MAX = 10000; // records per zip; images are streamed, a few at a time

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
// Characters Windows does not allow in a file name (e.g. "LIB/073453/2026" -> "LIB-073453-2026")
const safeName = (s) => String(s).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/^[\s.-]+|[\s.]+$/g, '').slice(0, 120) || 'record';

/**
 * rows: books rows (id, accession, title, author, isbn, call_number, cover_image_id), in export order.
 * Streams the zip to `res`. Returns { files, withoutImage }.
 */
export async function streamImagesZip(rows, { folder, fileName, res }) {
  const zip = archiver('zip', { store: true }); // photos are already compressed
  let failed = null;
  zip.on('warning', (e) => console.warn('Image zip:', e.message));
  zip.on('error', (e) => { failed = e; });
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  zip.pipe(res);

  const used = new Set();
  const nameFor = (r, ext) => {
    const base = r.accession ? safeName(r.accession) : `no-accession_record-${r.id}`;
    let n = `${base}.${ext}`;
    for (let i = 2; used.has(n.toLowerCase()); i++) n = `${base}_${i}.${ext}`; // two records with the same accession text
    used.add(n.toLowerCase());
    return n;
  };

  const list = [['Accession number', 'Image file', 'Title', 'Author', 'ISBN', 'Call number']];
  const byImage = new Map(); // image id -> rows using it
  for (const r of rows) if (r.cover_image_id) (byImage.get(r.cover_image_id) || byImage.set(r.cover_image_id, []).get(r.cover_image_id)).push(r);
  const fileOf = new Map(); // row id -> file name
  let files = 0;

  // Images are read 50 at a time and written as they come
  const ids = [...byImage.keys()];
  for (let i = 0; i < ids.length && !failed; i += 50) {
    const [imgs] = await db().query('SELECT id, mime_type, data FROM book_images WHERE id IN (?)', [ids.slice(i, i + 50)]);
    for (const im of imgs) {
      const ext = EXT[im.mime_type] || 'jpg';
      for (const r of byImage.get(im.id) || []) {
        const name = nameFor(r, ext);
        zip.append(im.data, { name: `${folder}/${name}` });
        fileOf.set(r.id, name);
        files += 1;
      }
    }
  }
  let withoutImage = 0;
  for (const r of rows) {
    const f = fileOf.get(r.id);
    if (!f) withoutImage += 1;
    list.push([r.accession || '(no accession number)', f || 'No image', r.title || '', r.author || '', r.isbn || '', r.call_number || '']);
  }
  zip.append(`﻿${list.map((l) => l.map(csvCell).join(',')).join('\r\n')}\r\n`, { name: `${folder}/list.csv` });
  await zip.finalize();
  if (failed) throw failed;
  return { files, withoutImage };
}
