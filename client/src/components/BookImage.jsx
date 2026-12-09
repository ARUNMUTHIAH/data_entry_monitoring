import { useEffect, useRef, useState } from 'react';
import { SecureImg } from './ui.jsx';

/** Address of an image kept in the database. */
export const imageUrl = (id) => `/api/images/${id}`;

/** The `cover` the server expects on save, from what the panel holds. */
export function coverPayload(cover) {
  if (!cover) return { kind: 'none' };
  if (cover.kind === 'image') return { kind: 'image', id: cover.id };
  if (cover.kind === 'url') return { kind: 'url', url: cover.url };
  return { kind: 'upload', type: cover.type, data: cover.data, name: cover.name };
}

/** Shrinks a photo to at most `max` px on its longest side (JPEG), so it saves fast. Also used for people's photos. */
export function shrinkPhoto(file, max = 1200) { return shrink(file, max); }
function shrink(file, max = 1200) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); // transparent PNGs get a white page
      ctx.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('This file could not be opened as a photo. Choose a JPG or PNG.')); };
    img.src = url;
  });
}

/**
 * Book image panel on New record / Edit.
 * cover: null | { kind: 'url' | 'image' | 'upload', src, source, auto?, url?, id?, data?, type?, name? }
 * found: the cover the ISBN lookup found (to go back to it after uploading); lookupDone: the ISBN was looked up.
 */
export default function BookImage({ cover, onChange, found, lookupDone, hasIsbn }) {
  const fileRef = useRef(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [broken, setBroken] = useState(false);
  const [drag, setDrag] = useState(false);
  // A new cover from the lookup: try showing it again
  useEffect(() => { if (cover?.src) setBroken(false); }, [cover?.src]);
  // A found cover that does not load is dropped, so the save does not try to download it
  const onBroken = () => { setBroken(true); if (cover?.kind === 'url') onChange(null); };

  const take = async (file) => {
    setErr('');
    if (!file) return;
    // Some phones give the file no type: accept it when the name looks like a photo
    if (file.type ? !/^image\//.test(file.type) : !/\.(jpe?g|png|webp|heic|heif|gif|bmp)$/i.test(file.name || '')) { setErr('Choose a photo (JPG, PNG or WebP).'); return; }
    if (file.size > 20 * 1024 * 1024) { setErr('This photo is over 20 MB. Take a smaller one.'); return; }
    setBusy(true);
    try {
      const data = await shrink(file);
      setBroken(false);
      onChange({ kind: 'upload', type: 'image/jpeg', data, name: file.name || 'cover.jpg', src: data, source: 'your photo' });
    } catch (e) {
      setErr(/heic|heif/i.test(file.type || file.name || '') ? 'This phone saved the photo as HEIC, which the browser cannot open. Set the camera to "Most compatible" (JPG), or choose a JPG.' : e.message);
    } finally { setBusy(false); }
  };
  const pick = (e) => { const f = e.target.files?.[0]; e.target.value = ''; take(f); };

  const noneNote = !hasIsbn ? 'No ISBN? Upload a photo of the front cover.'
    : lookupDone ? 'No cover found for this ISBN. Upload or take a photo of the front cover.'
      : 'Scan the ISBN to find the cover, or upload a photo.';
  const showImg = cover && !broken;

  return (
    <div className="card" style={{ padding: 14 }}>
      <div className="between" style={{ marginBottom: 10 }}>
        <span className="card-title">Book image</span>
        {showImg && <span className="tiny muted">{cover.source === 'your photo' ? 'Your photo' : cover.source === 'saved' ? 'Saved with the record' : `Found in ${cover.source}`}</span>}
      </div>
      <div
        className={`cover-box ${showImg ? 'has' : lookupDone || !hasIsbn ? 'missing' : ''} ${drag ? 'drag' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); take(e.dataTransfer.files?.[0]); }}
      >
        {busy ? <span className="small muted">Preparing the photo…</span>
          : showImg ? <SecureImg src={cover.src} alt="Book cover" onError={onBroken} />
            : <span className="small" style={{ lineHeight: 1.45 }}>{broken ? 'The cover found could not be shown. Upload a photo of the front cover.' : noneNote}<br /><span className="tiny muted">You can also drop a photo here.</span></span>}
      </div>
      {err && <div className="tiny" style={{ color: 'var(--red)', marginTop: 6 }}>{err}</div>}
      <div className="row" style={{ gap: 6, marginTop: 10, flexWrap: 'wrap' }}>
        <button type="button" className="btn btn-sm" onClick={() => fileRef.current?.click()} disabled={busy}>{showImg ? 'Change photo' : 'Upload photo'}</button>
        {found && cover?.kind === 'upload' && <button type="button" className="btn btn-sm btn-ghost" onClick={() => { setBroken(false); onChange(found); }}>Use the cover found</button>}
        {cover && <button type="button" className="btn btn-sm btn-ghost" onClick={() => { setBroken(false); onChange(null); }}>Remove</button>}
      </div>
      <input ref={fileRef} type="file" accept="image/*" onChange={pick} style={{ display: 'none' }} />
      {showImg && cover.kind === 'upload' && <div className="tiny green" style={{ marginTop: 6 }}>✓ Photo selected. It is saved with the record.</div>}
      <div className="tiny muted" style={{ marginTop: 8 }}>Check that it is this edition. If not, upload a photo of the front cover. Every copy saved now gets this image.</div>
    </div>
  );
}
