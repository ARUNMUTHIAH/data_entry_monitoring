import { createRef, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useOutletContext, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../../api.js';
import { Pill, useToast } from '../../components/ui.jsx';
import { RecordFields, TopPanels, blankValues, cleanIsbn, isFilled, isbnValid, withComputed, listedOption, optionForClass, onlyListed } from '../../components/RecordForm.jsx';
import { validateQuantity } from '../../../../shared/formRules.js';
import { accessionRange, accessionSettings, parseAccession } from '../../../../shared/accession.js';
import { panelSettings } from '../../../../shared/panels.js';
import { schemeOf, followNumbers, classNumberOf } from '../../../../shared/classification.js';
import { fromDdc } from '../../../../shared/concordance.js';
import BookImage, { coverPayload, imageUrl } from '../../components/BookImage.jsx';
import { EMPTY_TAG, RfidTags, hasTag, useTagReader } from '../../components/TagReader.jsx';
import TagWriter from '../../components/TagWriter.jsx';
import { cleanTag, looksLikeIsbn13, tagProblem } from '../../../../shared/rfid.js';

/* ---------- ISBN lookup -> form fields ---------- */
// A field the admin added (or renamed) is matched to the lookup by its label, first match wins.
const LABEL_MATCH = [
  [/isbn[\s-]*10/i, 'isbn10'], [/isbn[\s-]*13/i, 'isbn13'],
  [/sub[\s-]*title/i, 'subtitle'], [/\btitle\b/i, 'title'],
  [/other|co[\s-]*author|joint|additional author/i, 'otherAuthors'], [/author|writer/i, 'author'],
  [/statement of resp|by statement/i, 'byStatement'],
  [/publish(ed|ing)? date|date of pub|pub(lication)? date/i, 'publishDate'],
  [/year/i, 'year'], [/publisher|imprint/i, 'publisher'], [/place|city|location of pub/i, 'place'],
  [/edition/i, 'edition'], [/pages|pagination|extent/i, 'pages'], [/series/i, 'series'],
  [/description|summary|abstract|synopsis|blurb/i, 'description'], [/note/i, 'notes'],
  [/subject/i, 'subjects'], [/keyword/i, 'keywords'], [/categor|genre/i, 'categories'],
  [/dimension|size|height/i, 'dimensions'], [/weight/i, 'weight'], [/format|binding|cover type/i, 'format'],
  [/language/i, 'language'], [/price|mrp|cost/i, 'price'],
  [/\blccn\b/i, 'lccn'], [/\boclc\b/i, 'oclc'], [/\blcc\b|library of congress/i, 'lcc'],
];
const lookupKeyOf = (fd) => LABEL_MATCH.find(([re]) => re.test(fd.label || ''))?.[1];

/** The lookup value for a field, shaped for its box (drop-down option, number, date), or '' when it does not fit. */
function lookupValue(fd, book) {
  let v = book[fd.key];
  if (v === undefined || v === null || v === '') v = fd.key.startsWith('c_') || !(fd.key in book) ? book[lookupKeyOf(fd)] : v;
  v = v === undefined || v === null ? '' : String(v).trim();
  if (!v) return '';
  if (fd.type === 'checkbox') return v === '1' || v === '0' ? v : '';
  if (fd.type === 'select') {
    // Only a listed option is filled; a value that is not in the list leaves the drop-down empty for the operator
    const listed = listedOption(fd, v);
    if (listed) return listed;
    // Class number drop-down (e.g. Department): the option whose class number covers the number found
    return fd.key === 'ddc' ? optionForClass(fd, v, book._scheme || 'DDC') : '';
  }
  if (fd.type === 'number') {
    const n = (v.replace(/,/g, '').match(/\d+(\.\d+)?/g) || []).pop(); // "x, 272" -> 272, "₹ 425" -> 425
    if (!n) return '';
    if ((fd.min !== null && fd.min !== undefined && Number(n) < fd.min) || (fd.max !== null && fd.max !== undefined && Number(n) > fd.max)) return '';
    return n;
  }
  if (fd.type === 'date') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
    const d = new Date(v);
    return /\d{4}/.test(v) && /[a-z]{3}|\d{1,2}[/-]\d{1,2}/i.test(v) && !Number.isNaN(d.getTime())
      ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : '';
  }
  if (fd.type !== 'textarea') v = v.replace(/\s+/g, ' '); // one-line box: no line breaks
  return fd.maxLength ? v.slice(0, fd.maxLength) : v;
}
// Never filled from a lookup: numbers this library gives each copy, and the ISBN itself
const NO_LOOKUP = new Set(['isbn', 'accession', 'rfid', 'quantity']);
// Fields that describe the book (not this copy): a saved record whose ISBN is changed gets all of them from the new book.
// Price, supplier, location, shelf and the like belong to the copy and are kept.
const BOOK_KEYS = new Set(['title', 'subtitle', 'edition', 'author', 'otherAuthors', 'publisher', 'place', 'year', 'pages', 'series', 'keywords', 'language']);
const isBookField = (fd) => {
  if (NO_LOOKUP.has(fd.key) || fd.auto || fd.readOnly || fd.type === 'checkbox' || fd.key === 'classScheme') return false;
  if (BOOK_KEYS.has(fd.key)) return true;
  const lk = fd.key.startsWith('c_') ? lookupKeyOf(fd) : null;
  return !!lk && lk !== 'price';
};

/**
 * New book record (F3). Also used to finish a draft (?draft=D-1) and to edit a saved record (/operator/records/:key/edit).
 * Accession numbers come from the database counter (auto), or are typed by the operator (manual mode, set by the admin).
 * The fields, their order, mandatory fields and validation come from Settings > New record form.
 */
export default function NewRecord() {
  const { key: editKey } = useParams();
  const [params] = useSearchParams();
  const draftId = params.get('draft');
  const editing = !!editKey;
  const { reloadDay } = useOutletContext() || {};
  // Operators use /operator/…; an admin entering books uses /admin/… (each has a My records list)
  const base = useLocation().pathname.startsWith('/admin') ? '/admin' : '/operator';
  const listPage = `${base}/my-records`;
  const toast = useToast();
  const navigate = useNavigate();

  const [config, setConfig] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [values, setValues] = useState({});
  const [nextAcc, setNextAcc] = useState(''); // next free accession, formatted (LIB/073453)
  const [nextNo, setNextNo] = useState(null); // its number part (73453)
  const [accTouched, setAccTouched] = useState(false); // operator typed over the suggested accession (manual mode)
  const [noAcc, setNoAcc] = useState(false); // "None yet": save without an accession number
  const [editAccMode, setEditAccMode] = useState('keep'); // edit: keep | next
  const [accError, setAccError] = useState(null); // e.g. number already used on another computer
  const [editInfo, setEditInfo] = useState(null); // { copy, copies, batch: [{key, acc}], acc, rfid }
  const [applyToBatch, setApplyToBatch] = useState(true);
  const [result, setResult] = useState(null);
  const [ignore, setIgnore] = useState([]);
  const [touched, setTouched] = useState(() => new Set());
  const [showErrors, setShowErrors] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lookup, setLookup] = useState({ state: 'idle' }); // idle | busy | found | none
  const [lastSaved, setLastSaved] = useState(null);
  // Book image: found by the ISBN lookup, or a photo the operator uploads / takes
  const [cover, setCoverState] = useState(null);
  const [foundCover, setFoundCover] = useState(null); // what the lookup found, to go back to after uploading
  const coverChanged = useRef(false); // edit: send the image only when it was changed
  const setCover = (c) => { coverChanged.current = true; setCoverState(c); };
  const fromLookup = (c) => (!c ? null : c.imageId
    ? { kind: 'image', id: c.imageId, src: imageUrl(c.imageId), source: c.source, auto: true }
    : { kind: 'url', url: c.url, src: c.url, source: c.source, auto: true });
  // RFID tag of each copy, read from the tag reader (or typed). Edit: one row, this copy's tag.
  const [tags, setTags] = useState([EMPTY_TAG]);
  const savedTag = useRef(''); // edit: the tag the record had when opened
  const autoKeys = useRef(new Set()); // fields filled by the ISBN lookup and not changed since
  const lastLooked = useRef('');
  const fromSaved = useRef(false); // the form holds a saved record or draft whose details were not looked up here
  // Class number of each scheme for this book: from the lookup (WorldCat / Library of Congress / Open Library),
  // or what the operator typed before changing the scheme. Changing the scheme puts that scheme's number in the box.
  const classMemo = useRef({});
  const [classInfo, setClassInfo] = useState(null); // { classes: { DDC, LCC, UDC, CC }, sources: { DDC: 'Library of Congress', ... } }
  const timer = useRef();
  const refs = useMemo(() => ({ isbn: createRef() }), []);
  const formRef = useRef(null);
  const saveBtnRef = useRef(null);
  const savingRef = useRef(false); // blocks a second save while one is running (fast Enter / double click)
  const focusAfterLoad = useRef(true);

  // Load the form settings and, when editing, the record
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const cfg = await api.get('/form-config');
        let v = blankValues(cfg);
        if (editing) {
          const r = await api.get(`/records/${editKey}`);
          v = { ...v, ...r.fields, accession: r.acc || '' };
          // editable: a record sent back by a reviewer, where only the questioned fields can be changed (null = all)
          setEditInfo({ copy: r.copy, copies: r.copies, batch: r.batch || [], acc: r.acc || '', rfid: r.fields.rfid, editable: r.editable || null, saved: r.fields });
          savedTag.current = cleanTag(r.fields.rfid);
          setTags([r.fields.rfid ? { tag: r.fields.rfid, state: 'saved', problem: '' } : EMPTY_TAG]);
          setIgnore(r.ignore || []);
          lastLooked.current = cleanIsbn(r.fields.isbn);
          fromSaved.current = true;
          if (r.coverImageId) setCoverState({ kind: 'image', id: r.coverImageId, src: imageUrl(r.coverImageId), source: 'saved' });
        } else {
          const { accession, number } = await api.get('/records/next-accession');
          setNextAcc(accession);
          setNextNo(number);
          v.accession = accession;
          if (draftId) {
            const d = await api.get(`/records/${draftId}`);
            v = { ...v, ...d.fields, accession, quantity: String(d.copies || 1) };
            setIgnore(d.ignore || []);
            lastLooked.current = cleanIsbn(d.fields.isbn);
            fromSaved.current = true;
            if (d.coverImageId) setCoverState({ kind: 'image', id: d.coverImageId, src: imageUrl(d.coverImageId), source: 'saved' });
          }
        }
        if (!live) return;
        setConfig(cfg);
        // Drop-downs hold only listed options (a value saved before the list changed is left for the operator to pick)
        setValues(onlyListed(v, cfg));
      } catch (e) { if (live) setLoadError(e.message); }
    })();
    return () => { live = false; };
  }, [editing, editKey, draftId]);

  const full = useMemo(() => withComputed(values, config), [values, config]);
  // Sent back by a reviewer: fields not questioned are sent as saved (e.g. not changed by an ISBN look-up)
  const lockedToSaved = (f) => {
    if (!editInfo?.editable) return f;
    const out = { ...f };
    for (const k of Object.keys(out)) if (!['accession', 'rfid'].includes(k) && !editInfo.editable.includes(k) && k in (editInfo.saved || {})) out[k] = editInfo.saved[k];
    return out;
  };
  const quantity = Math.max(1, Math.round(Number(values.quantity) || 1));
  const qField = config?.fields.find((f) => f.auto === 'quantity');
  const copies = !editing && qField?.visible ? quantity : 1;
  // Quantity is checked here because the server checks it only on save
  const qErr = config && !editing ? validateQuantity(values.quantity, config) : null;
  const selfKeys = editing ? (applyToBatch && editInfo?.batch?.length ? editInfo.batch.map((b) => b.key) : [editKey]) : [];

  /* ---------- RFID tags ---------- */
  const rfidFd = config?.fields.find((f) => f.auto === 'rfid');
  const rfidOn = !!rfidFd?.visible;
  // Tag writing (Settings): after each save the tag is placed on the reader, so it is not needed before saving
  const tagWritingOn = !!config?.tagWriting;
  const rfidRequired = rfidOn && !!rfidFd.required && !tagWritingOn;
  // One row per copy; rows already read are kept when the quantity changes
  useEffect(() => {
    setTags((t) => (t.length === copies ? t : Array.from({ length: copies }, (_, i) => t[i] || EMPTY_TAG)));
  }, [copies]);
  const setTag = (i, v) => setTags((ts) => ts.map((t, j) => (j === i ? { ...EMPTY_TAG, ...v } : t)));
  /** Asks the server whether the tag is already on a saved book. */
  const checkTag = (i, tag) => {
    setTag(i, { tag, state: 'checking' });
    api.get(`/records/rfid-check?tag=${encodeURIComponent(tag)}${editing ? `&except=${encodeURIComponent(editKey)}` : ''}`)
      .then((r) => setTags((ts) => ts.map((t, j) => (j === i && cleanTag(t.tag) === r.tag ? { tag: r.tag, state: r.ok ? 'ok' : 'bad', problem: r.ok ? '' : r.problem } : t))))
      .catch((e) => setTags((ts) => ts.map((t, j) => (j === i && cleanTag(t.tag) === tag ? { ...t, state: 'unchecked', problem: `Not checked yet (${e.message}). It is checked again on save.` } : t))));
  };
  const sameAs = (tag, i) => tags.findIndex((t, j) => j !== i && cleanTag(t.tag) === tag);
  // A tag (or a barcode) from the reader
  const onReaderRead = (raw, where, from = {}) => {
    // The barcode scanner types like the tag reader. A book's ISBN barcode goes to the ISBN box.
    if (!from.agent && looksLikeIsbn13(raw) && config.fields.find((f) => f.key === 'isbn')?.visible) {
      set('isbn', raw.replace(/[\s-]/g, ''));
      toast.info('That was the ISBN barcode, so it went into the ISBN field.', { title: 'ISBN scanned' });
      return;
    }
    const tag = cleanTag(raw);
    const problem = tagProblem(tag);
    if (problem) { toast.warning(problem, { title: 'Tag not read' }); return; }
    const dup = sameAs(tag, -1);
    if (dup >= 0) { toast.info(copies > 1 ? `This tag is already read for copy ${dup + 1}. Tap the next copy's tag.` : 'This tag is already read.', { title: 'Same tag' }); return; }
    const inRow = where?.dataset?.rfidSlot;
    let slot = inRow !== undefined ? Number(inRow) : tags.findIndex((t) => !hasTag(t));
    if (slot < 0) {
      if (copies > 1) { toast.warning(`All ${copies} tags are read. Remove one to read it again.`, { title: 'Every copy has a tag' }); return; }
      slot = 0; // one copy: a new tap replaces the tag
    }
    checkTag(slot, tag);
  };
  // After saving: write each copy's accession number to its tag (PC/SC reader through the reader agent)
  const [writeTags, setWriteTags] = useState(null);
  useTagReader({ enabled: rfidOn && !writeTags, onRead: onReaderRead, skip: (el) => el?.id === 'f-isbn', onReadError: (m) => toast.warning(m, { title: 'Tag not read' }) });
  const typeTag = (i, v) => setTag(i, { tag: v, state: v.trim() ? 'typed' : 'empty' });
  // A typed tag is checked when the operator leaves the row or presses Enter
  const commitTag = (i) => {
    const t = tags[i];
    if (!t || t.state !== 'typed') return;
    const tag = cleanTag(t.tag);
    if (!tag) { setTag(i, EMPTY_TAG); return; }
    const problem = tagProblem(tag);
    if (problem) { setTag(i, { tag, state: 'bad', problem }); return; }
    const dup = sameAs(tag, i);
    if (dup >= 0) { setTag(i, { tag, state: 'bad', problem: `Same tag as copy ${dup + 1}.` }); return; }
    checkTag(i, tag);
  };
  const tagsRead = tags.filter((t) => hasTag(t) && t.state !== 'bad').length;

  // Accession: how it is given on this screen
  const fmt = accessionSettings(config);
  const manual = fmt.mode === 'manual';
  const accField = config?.fields.find((f) => f.auto === 'accession');
  const accOptional = !!accField && !accField.required;
  const typedAcc = parseAccession(values.accession, fmt);
  /** What the server should do with the accession: next | manual | none | keep */
  const accessionMode = () => {
    if (noAcc) return 'none';
    if (editing) {
      // Editing a saved record: a typed accession is used in either mode (the server checks it is not on another book)
      if (accTouched && values.accession !== (editInfo?.acc || '')) return 'manual';
      return editAccMode;
    }
    // New record: a number the operator typed over the suggestion is used in either mode (the server checks it is free)
    return accTouched && values.accession !== nextAcc ? 'manual' : 'next';
  };

  // A typed accession number is checked against the database as the operator types (not only on save)
  const [accCheck, setAccCheck] = useState({ value: '', state: 'idle', problem: '' }); // idle | checking | ok | taken
  const accManual = !!config && accessionMode() === 'manual';
  useEffect(() => {
    const value = String(values.accession ?? '').trim();
    if (!accManual || !value) { setAccCheck({ value: '', state: 'idle', problem: '' }); return undefined; }
    setAccCheck({ value, state: 'checking', problem: '' });
    const t = setTimeout(() => {
      const q = `value=${encodeURIComponent(value)}&quantity=${copies}${editing ? `&except=${encodeURIComponent(editKey)}` : ''}`;
      api.get(`/records/accession-check?${q}`)
        .then((r) => setAccCheck((c) => (c.value === value ? { value, state: r.ok ? 'ok' : 'taken', problem: r.ok ? '' : r.problem } : c)))
        .catch(() => setAccCheck((c) => (c.value === value ? { value, state: 'idle', problem: '' } : c))); // checked again on save
    }, 400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values.accession, accManual, copies, editing, editKey]);
  const accTaken = accCheck.state === 'taken' && accCheck.value === String(values.accession ?? '').trim() ? accCheck.problem : null;

  // Checks run as they type (debounced)
  useEffect(() => {
    if (!config) return undefined;
    clearTimeout(timer.current);
    // Remember which ISBN the checks were for, so a class number suggested for the previous book is not used for a new one
    const forIsbn = cleanIsbn(full.isbn);
    const sent = full; const sentIgnore = ignore;
    timer.current = setTimeout(() => { api.post('/checks', { fields: full, ignore, selfKeys }).then((r) => setResult({ ...r, forIsbn, _for: sent, _ignore: sentIgnore })).catch(() => {}); }, 300);
    return () => clearTimeout(timer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [full, ignore, config, applyToBatch]);

  // Look up book details as soon as a valid ISBN is typed or scanned
  useEffect(() => {
    if (!config?.isbnLookup) return undefined;
    const isbn = cleanIsbn(values.isbn);
    if (!isbnValid(isbn) || isbn === lastLooked.current) return undefined;
    const t = setTimeout(() => runLookup(isbn), 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values.isbn, config]);

  // A class number from the catalogue record for this ISBN fills the empty class number box by itself (no "Use"
  // click needed), so the call number is made at once. The operator can still change it. Done once per ISBN:
  // if the operator clears the box, it stays empty.
  const autoClassFor = useRef('');
  useEffect(() => {
    if (!config) return;
    const fd = config.fields.find((f) => f.key === 'ddc');
    if (!fd?.visible || fd.readOnly || isFilled(values.ddc)) return;
    const isbn = cleanIsbn(values.isbn);
    if (!isbnValid(isbn) || autoClassFor.current === isbn) return;
    const sch = schemeOf(values, config);
    const sug = result?.forIsbn === isbn ? result.suggestion : null;
    let num = sch === 'DDC' ? (sug?.source === 'catalogue' ? sug.number : classInfo?.classes?.DDC || '') : (classInfo?.classes?.[sch] || '');
    // No catalogue has a class number for this ISBN: once the lookup is over, use the number made from the title
    // and subject words, so the call number is still made. The operator is told to check it.
    let guessed = false;
    if (!num && sch === 'DDC' && lookup.looked && lastLooked.current === isbn && sug?.source === 'rule' && isFilled(values.title)) {
      num = sug.number; guessed = true;
    }
    if (!num) return;
    // A drop-down (e.g. Department) takes only one of its options
    const val = fd.type === 'select' ? (listedOption(fd, num) || optionForClass(fd, num, sch)) : num;
    if (!val) return;
    autoClassFor.current = isbn;
    set('ddc', val);
    autoKeys.current.add('ddc');
    if (guessed) {
      setLookup((l) => ({ ...l, note: `No class number was found in the catalogues for this ISBN, so ${num}${sug.label ? ` (${sug.label})` : ''} was taken from the title words. Check it against the book and change it if needed.` }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result, classInfo, values.ddc, values.isbn, values.title, values.classScheme, config, lookup.looked]);

  // The class number found for this ISBN, in the chosen scheme (catalogue record, online lookup or an earlier copy)
  const foundClass = () => {
    if (!config) return '';
    const sch = schemeOf(values, config);
    const sug = result?.forIsbn === cleanIsbn(values.isbn) ? result.suggestion : null;
    return (sch === 'DDC' && sug?.source === 'catalogue' ? sug.number : '') || classInfo?.classes?.[sch] || classMemo.current[sch] || '';
  };

  // When the class number box cannot hold the number found (it is turned off, or it is a drop-down such as
  // Department with no option for it), the call number is made straight from the found number and the book number.
  // It keeps following the book number until the operator types their own call number.
  useEffect(() => {
    if (!config) return;
    const callFd = config.fields.find((f) => f.key === 'callNumber');
    if (!callFd?.visible || callFd.readOnly) return;
    if (classNumberOf(values, config)) return; // the class number box gives the call number (see followNumbers)
    const cur = String(values.callNumber ?? '').trim();
    if (cur && !autoKeys.current.has('callNumber')) return; // typed by the operator: keep it
    const num = foundClass();
    if (!num) return;
    const book = String(values.bookNumber ?? '').trim();
    const want = book ? `${num} ${book}` : num;
    if (cur === want) return;
    autoKeys.current.add('callNumber');
    setValues((r) => ({ ...r, callNumber: want }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result, classInfo, values.ddc, values.bookNumber, values.callNumber, values.classScheme, config]);

  const set = (k, v) => {
    autoKeys.current.delete(k);
    if (k === 'accession') { setAccTouched(true); setAccError(null); }
    setValues((r) => {
      const next = { ...r, [k]: v };
      const ddcFd = config?.fields.find((f) => f.key === 'ddc');
      if (k === 'classScheme' && ddcFd?.type !== 'select') {
        const from = schemeOf(r, config);
        const to = schemeOf(next, config);
        if (from !== to) {
          // Keep the number of the scheme we leave; take the new scheme's number (looked up, typed earlier, or made from DDC)
          const memo = classMemo.current;
          const cur = String(r.ddc ?? '').trim();
          if (cur) memo[from] = cur;
          next.ddc = memo[to] || fromDdc(memo.DDC, to) || '';
          if (next.ddc) autoKeys.current.add('ddc'); else autoKeys.current.delete('ddc');
        }
      }
      // Book number and call number follow the author, title, class number and scheme while they still hold what
      // the system made; a value the operator typed is kept
      if (config) followNumbers(r, next, config, { changed: k, auto: autoKeys.current });
      return next;
    });
  };
  const apply = (field, value) => {
    // "Use <number>" with a class number drop-down that has no option for it: put the number in the call number
    const fd = config?.fields.find((f) => f.key === 'ddc');
    if (field === 'ddc' && fd?.type === 'select' && !listedOption(fd, value) && !optionForClass(fd, value, schemeOf(values, config))) {
      const book = String(values.bookNumber ?? '').trim();
      set('callNumber', book ? `${value} ${book}` : value);
      autoKeys.current.add('callNumber');
      return;
    }
    const wasLookedUp = autoKeys.current.has(field);
    set(field, value);
    // A class number suggestion the operator accepted is still the system's value: a new ISBN replaces it.
    // A spelling fix on a looked-up value (e.g. the subjects) keeps it looked up, so the next ISBN replaces it too.
    if (field === 'ddc' || wasLookedUp) autoKeys.current.add(field);
  };

  /**
   * A new ISBN is a different book. The class number, book number and call number always start again (an empty
   * book number / call number box is made by the system, so they follow the new book at once). Other fields the
   * previous lookup filled are emptied; the lookup then fills them from the new book.
   */
  const NUMBER_KEYS = new Set(['ddc', 'bookNumber', 'callNumber']);
  const clearLookedUp = (next) => {
    for (const fd of config.fields) {
      const k = fd.key;
      const isNumber = NUMBER_KEYS.has(k) || fd.auto === 'bookNumber' || fd.auto === 'callNumber';
      if (!isNumber && (NO_LOOKUP.has(k) || fd.auto || fd.readOnly || !autoKeys.current.has(k))) continue;
      next[k] = isNumber && k !== 'ddc' ? '' : (fd.defaultValue ?? '');
      autoKeys.current.delete(k);
    }
  };
  /** "+ Add new …" in a drop-down the admin opened for it: added to the list for everyone, then chosen here. */
  const addOption = async (key, text) => {
    const r = await api.post('/form-config/options', { key, value: text });
    setConfig((c) => ({ ...r.config, tagWriting: c?.tagWriting ?? r.config.tagWriting }));
    const fd = r.config.fields.find((f) => f.key === key);
    toast.success(r.existed ? `"${r.option}" was already in the list, so it is chosen.` : `"${r.option}" is added to ${fd?.label || 'the list'} and chosen.`, { title: r.existed ? 'Already listed' : 'Added' });
    return r.option;
  };
  const blur = (k) => setTouched((t) => (t.has(k) ? t : new Set(t).add(k)));

  async function runLookup(isbnIn) {
    const isbn = cleanIsbn(isbnIn ?? values.isbn);
    if (!isbnValid(isbn)) { setLookup({ state: 'none', note: 'Type or scan a valid ISBN first.' }); return; }
    const prevIsbn = lastLooked.current;
    lastLooked.current = isbn;
    setLookup({ state: 'busy' });
    // A different book: the class numbers found for the previous ISBN no longer apply
    // (The first ISBN on a form keeps what the operator typed before it; only a change of ISBN starts again.)
    // Editing a saved record (e.g. a duplicate entered with the wrong ISBN): changing its ISBN is a different book
    // too, so its details are loaded from the new ISBN. Opening the record does not look it up again.
    const newBook = !!prevIsbn && prevIsbn !== isbn;
    if (newBook) { classMemo.current = {}; setClassInfo(null); }
    // A saved record's details came from its old ISBN: every book field is treated as looked up, so the new
    // book replaces all of them (a field the new book does not have is emptied, not left from the old book)
    const replaceSaved = newBook && fromSaved.current;
    if (replaceSaved) {
      for (const fd of config.fields) if (isBookField(fd)) autoKeys.current.add(fd.key);
      fromSaved.current = false;
    }
    try {
      const r = await api.get(`/isbn/${isbn}`);
      if (cleanIsbn(lastLooked.current) !== isbn) return; // the ISBN was changed again while this lookup ran
      const c = fromLookup(r.cover);
      setFoundCover(c);
      setCoverState((cur) => {
        // Keep the operator's own photo. The image saved with the record is kept too, unless its ISBN was changed:
        // then it is the old book's cover and the new book's cover replaces it.
        const oldSaved = cur?.source === 'saved' && replaceSaved;
        if (cur && !cur.auto && !oldSaved) return cur;
        if (cur?.auto || oldSaved || c) coverChanged.current = true;
        return c;
      });
      if (!r.found) {
        // Nothing found for the new ISBN: the previous book's details (and the call number made from them) are cleared
        if (newBook) {
          setValues((cur) => {
            const next = { ...cur };
            clearLookedUp(next);
            followNumbers({ ...next }, next, config, { auto: autoKeys.current });
            return next;
          });
        }
        setLookup({ state: 'none', note: r.note, looked: true });
        return;
      }
      const fromCatalogue = /this catalogue/.test(r.source || '');
      setClassInfo(!fromCatalogue && r.book?.classes ? { classes: r.book.classes, sources: r.book.classSource || {} } : null);
      const filled = [];
      setValues((cur) => {
        const next = { ...cur };
        // A new ISBN: what the previous lookup filled is emptied first, so a value the new book does not have
        // (most often its class number, and with it the call number) is not left from the previous book
        if (newBook) clearLookedUp(next);
        const before = { ...next }; // book number / call number follow from here (empty after a new ISBN)
        const book = { ...r.book };
        // An earlier copy in this catalogue gives its own scheme; take it first, so the class number matches it
        const schemeFd = config.fields.find((f) => f.key === 'classScheme');
        if (fromCatalogue && book.classScheme && schemeFd?.visible) {
          const replaceable = !isFilled(next.classScheme) || autoKeys.current.has('classScheme') || next.classScheme === schemeFd.defaultValue;
          if (replaceable && next.classScheme !== book.classScheme && schemeFd.options.includes(book.classScheme)) {
            next.classScheme = book.classScheme; autoKeys.current.add('classScheme'); filled.push(schemeFd.label);
          }
        }
        // Online, the lookup gives a class number for each scheme (DDC and LCC from WorldCat / Library of Congress,
        // UDC and CC made from the DDC): fill the one for the chosen scheme, and keep the others for a change of scheme
        if (!fromCatalogue) {
          const sch = schemeOf(next, config);
          const classes = book.classes || {};
          classMemo.current = { ...classes };
          book.ddc = classes[sch];
        } else if (book.ddc) {
          classMemo.current = { [book.classScheme || 'DDC']: book.ddc };
        }
        book._scheme = schemeOf(next, config); // for a class number drop-down (option by its number)
        delete book.classes;
        delete book.classSource;
        // Every field on the screen that the operator types into
        for (const fd of config.fields) {
          const k = fd.key;
          if (NO_LOOKUP.has(k) || k === 'classScheme' || fd.auto || fd.readOnly || !fd.visible) continue;
          if (fd.showIf && String(next[fd.showIf] ?? '') !== '1' && !(fromCatalogue && book[fd.showIf] === '1')) continue;
          if (fd.type === 'checkbox' && !fromCatalogue) continue; // tick boxes describe this copy; only an earlier copy can tell
          const val = lookupValue(fd, book);
          if (!val) continue;
          // A new ISBN reloads every field from the new book. Looking up the same ISBN again never overwrites what the
          // operator typed: only empty fields, defaults, or values from an earlier lookup are replaced.
          const replaceable = newBook || !isFilled(next[k]) || autoKeys.current.has(k) || (next[k] === fd.defaultValue);
          if (!replaceable || next[k] === val) continue;
          next[k] = val;
          autoKeys.current.add(k);
          filled.push(fd.label);
        }
        // Book number and call number: made from what was just filled (author, class number), unless the operator
        // typed their own. They stay editable.
        for (const k of followNumbers(newBook ? before : cur, next, config, { auto: autoKeys.current })) {
          const fd = config.fields.find((f) => f.key === k);
          if (fd?.visible) filled.push(fd.label);
        }
        return next;
      });
      // No class number in the catalogues: the call number cannot be made yet, so say what to do
      const scheme = schemeOf(values, config);
      const callFd = config.fields.find((f) => f.key === 'callNumber');
      const noClass = !fromCatalogue && callFd?.visible && !(r.book?.classes || {})[scheme] && !isFilled(values.ddc);
      const note = [r.note, noClass ? `No ${scheme} class number was found for this ISBN. Type the class number and the ${callFd.label.toLowerCase()} fills in by itself.` : ''].filter(Boolean).join(' ');
      setLookup({ state: 'found', source: r.source, filled, note, looked: true });
    } catch (e) {
      setLookup({ state: 'none', note: e.message });
    }
  }

  /* ---------- Keyboard ---------- */
  // Fields the operator can type into, in screen order
  const editableEls = () => [...(formRef.current?.querySelectorAll('[id^="f-"]') || [])]
    .filter((el) => !el.readOnly && !el.disabled && el.offsetParent !== null);
  const focusEl = (el) => { if (!el) return; el.focus(); if (el.value && typeof el.select === 'function' && el.type !== 'date') el.select(); };
  const focusFirst = () => focusEl(editableEls()[0]);
  // Enter: next field; Shift+Enter: previous field; Enter in the last field: the Save button
  const focusNext = (key, back = false) => {
    const els = editableEls();
    const i = els.findIndex((el) => el.id === `f-${key}`);
    const next = els[i + (back ? -1 : 1)];
    if (next) focusEl(next);
    else if (!back) saveBtnRef.current?.focus();
  };
  const onEnter = (key, { back } = {}) => {
    if (key === 'isbn' && !back) {
      const isbn = cleanIsbn(values.isbn);
      if (isbn && !isbnValid(isbn)) { runLookup(isbn); focusEl(refs.isbn.current); return; } // stay and fix it
      // A scanner sends Enter after the barcode: look it up once, then carry on with the next field
      if (isbn && config?.isbnLookup && isbn !== lastLooked.current) runLookup(isbn);
    }
    focusNext(key, back);
  };

  const scan = () => {
    const el = refs.isbn.current;
    if (!el) { toast.warning('The ISBN field is turned off on this form. Ask the admin to show it.', { title: 'No ISBN field' }); return; }
    el.focus();
    el.select?.();
    toast.info('Scan the barcode on the back cover now. The details fill in by themselves.', { title: 'Ready to scan' });
  };

  const resetForNext = (accession, number) => {
    setValues(blankValues(config, accession));
    setNextAcc(accession);
    setNextNo(number);
    setAccTouched(false);
    setNoAcc(false);
    setAccError(null);
    setTouched(new Set());
    setShowErrors(false);
    setIgnore([]);
    setLookup({ state: 'idle' });
    setTags([EMPTY_TAG]);
    setCoverState(null);
    setFoundCover(null);
    coverChanged.current = false;
    autoKeys.current = new Set();
    lastLooked.current = '';
    classMemo.current = {};
    setClassInfo(null);
    setTimeout(focusFirst, 0);
  };

  const firstError = (errors) => {
    const order = config.fields.map((f) => f.key);
    const k = order.find((key) => errors?.[key]);
    const typed = (key) => !!config.fields.find((f) => f.key === key)?.manual;
    const source = { bookNumber: typed('bookNumber') ? 'bookNumber' : 'author', callNumber: typed('callNumber') ? 'callNumber' : errors?.ddc || !isFilled(values.ddc) ? 'ddc' : 'author' }[k] || k;
    const el = document.getElementById(`f-${source}`) || document.getElementById(`f-${k}`);
    el?.focus();
  };

  // A question on the page itself (not a browser pop-up, which can be hidden or blocked): resolves to true / false
  const [ask, setAsk] = useState(null);
  const askUser = (q) => new Promise((resolve) => setAsk({ ...q, resolve }));
  const answer = (yes) => { ask?.resolve(yes); setAsk(null); };
  // A save the form refused: counted in the Quality and review report (never blocks anything)
  const reportRefused = (errors) => { if (errors && Object.keys(errors).length) api.post('/records/save-refused', { errors }).catch(() => {}); };

  const save = async (draft) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      if (!draft) {
        // The checks ran as the operator typed (result). When the last change is not checked yet (Save clicked right
        // after fixing a field), check now, so the click is not lost on an old answer.
        let fresh = result;
        if (!fresh || fresh._for !== full || fresh._ignore !== ignore) {
          try {
            clearTimeout(timer.current);
            const r = await api.post('/checks', { fields: full, ignore, selfKeys });
            fresh = { ...r, forIsbn: cleanIsbn(full.isbn), _for: full, _ignore: ignore };
            setResult(fresh);
          } catch { fresh = result || { blocked: false, errors: {} }; } // the server checks again on save
        }
        if (fresh.blocked || qErr) {
          setShowErrors(true);
          firstError({ ...(fresh.errors || {}), ...(qErr ? { quantity: qErr } : {}) });
          reportRefused({ ...(fresh.errors || {}), ...(qErr ? { quantity: qErr } : {}) });
          toast.warning(`${Object.keys(fresh.errors || {}).length + (qErr ? 1 : 0) || 'Some'} field${Object.keys(fresh.errors || {}).length + (qErr ? 1 : 0) === 1 ? ' is' : 's are'} marked in red. Fill or correct them, then save again.`, { title: 'Not saved yet' });
          return;
        }
      }
      if (!draft && accTaken) {
        setShowErrors(true);
        document.getElementById('f-accession')?.focus();
        toast.error(`${accTaken} Type another number, or use the next free number.`, { title: 'Accession number already used' });
        return;
      }
      if (!draft && rfidOn) {
        const focusRow = (i) => document.getElementById(i === 0 ? 'f-rfid' : `f-rfid-${i + 1}`)?.focus();
        if (tags.some((t) => t.state === 'checking')) { toast.info('Still checking the RFID tag. Save again in a moment.', { title: 'One moment' }); return; }
        const bad = tags.findIndex((t) => t.state === 'bad');
        if (bad >= 0) { focusRow(bad); toast.error(`${copies > 1 ? `Copy ${bad + 1}: ` : ''}${tags[bad].problem}`, { title: 'RFID tag problem' }); return; }
        const missing = tags.findIndex((t) => !hasTag(t));
        if (rfidRequired && missing >= 0) {
          setShowErrors(true);
          focusRow(missing);
          toast.warning(copies > 1 ? `Tap the RFID tag of every copy on the reader (${tagsRead} of ${copies} read).` : 'Tap the book\'s RFID tag on the reader before saving.', { title: 'RFID tag needed' });
          return;
        }
      }
      if (!draft && !cover && !(await askUser({
        title: 'This book has no image',
        text: 'Save it without a picture of the front cover, or go back and upload or take a photo first.',
        ok: 'Save without image', cancel: 'Go back and add a photo',
      }))) return;
      if (editing) {
        const r = await api.put(`/records/${editKey}`, {
          fields: lockedToSaved(full), applyToBatch: applyToBatch && editInfo?.copies > 1 && !editInfo?.editable, ignore, accessionMode: accessionMode(), accession: values.accession,
          ...(coverChanged.current ? { cover: coverPayload(cover) } : {}),
          ...(rfidOn && cleanTag(tags[0]?.tag) !== savedTag.current ? { rfid: cleanTag(tags[0]?.tag) } : {}),
        });
        toast.success(r.updated.length > 1 ? `The changes were saved to all ${r.updated.length} copies.` : r.accession ? `Accession ${r.accession} is updated.` : 'The record is updated. It has no accession number yet.', { title: 'Changes saved' });
        reloadDay?.();
        navigate(listPage);
        return;
      }
      const r = await api.post('/records', {
        fields: full, quantity: qField?.visible ? values.quantity : 1, draft, draftId, ignore,
        accessionMode: accessionMode(), accession: values.accession, cover: coverPayload(cover),
        ...(rfidOn && !draft ? { rfids: tags.map((t) => cleanTag(t.tag)) } : {}),
      });
      if (draft) {
        if (r.draft?.coverImageId) setCoverState({ kind: 'image', id: r.draft.coverImageId, src: imageUrl(r.draft.coverImageId), source: cover?.source || 'saved' });
        toast.success('Find it under My records when you want to finish it.', { title: 'Draft saved' });
        if (!draftId) navigate(`${base}/new-record?draft=${r.draft.key}`, { replace: true });
        return;
      }
      const accs = r.accessions;
      const first = accs[0]; const last = accs[accs.length - 1];
      // Tag writing on: place each copy's tag on the reader; its accession number is written to it and the tag is linked.
      // A tag already read for a copy during entry must be that copy's tag; otherwise any new tag is used.
      if (tagWritingOn) {
        const sentTags = rfidOn ? tags.map((t) => cleanTag(t.tag)) : [];
        const toWrite = r.records.map((x, i) => ({ key: x.key, acc: x.acc, title: full.title, copy: i + 1, copies: r.records.length, expect: sentTags[i] || '' })).filter((x) => x.acc);
        if (toWrite.length) setWriteTags(toWrite);
      }
      setLastSaved({ items: r.records, title: full.title, flags: r.flags });
      const what = !first ? `${accs.length > 1 ? `${accs.length} copies` : 'Record'} saved without an accession number`
        : accs.length > 1 ? `${accs.length} copies saved, accession ${first} to ${last}` : `Accession ${first} saved`;
      if (r.flags) toast.success(`${what}. ${r.flags} thing${r.flags > 1 ? 's were' : ' was'} flagged, so a reviewer will check it.`, { title: 'Saved, sent for review' });
      else toast.success(`${what}. No problems found.`, { title: 'Saved' });
      resetForNext(r.nextAccession, r.nextNumber);
      if (draftId) navigate(`${base}/new-record`, { replace: true });
      reloadDay?.();
    } catch (e) {
      if (e.data?.errors?.accession) setAccError(e.data.errors.accession);
      if (e.data?.code === 'ACCESSION_TAKEN') {
        // Another computer used the number: refresh the suggestion from the database
        api.get('/records/next-accession').then((n) => { setNextAcc(n.accession); setNextNo(n.number); if (!accTouched) setValues((v) => ({ ...v, accession: n.accession })); }).catch(() => {});
      }
      if (e.data?.code === 'RFID_TAKEN') {
        // Mark the rows whose tag is on another book
        const taken = new Set(e.data.taken || []);
        setTags((ts) => ts.map((t) => (taken.has(cleanTag(t.tag)) ? { ...t, state: 'bad', problem: 'Already on another book. Use a new tag.' } : t)));
      }
      if (e.data?.errors) { setShowErrors(true); firstError(e.data.errors); if (e.data.result) setResult(e.data.result); reportRefused(e.data.errors); }
      toast.error(e.message, { title: e.data?.code === 'ACCESSION_TAKEN' ? 'Accession number already used' : e.data?.code === 'RFID_TAKEN' ? 'RFID tag already used' : e.data?.errors ? 'Not saved yet' : 'Not saved' });
    } finally { savingRef.current = false; setSaving(false); }
  };

  // Ctrl+Enter or Ctrl+S saves from anywhere on the page
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.key === 'Enter' || e.key.toLowerCase() === 's') { e.preventDefault(); saveRef.current(false); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // When the form first appears, put the cursor in the first field
  useEffect(() => {
    if (config && focusAfterLoad.current) { focusAfterLoad.current = false; setTimeout(focusFirst, 0); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config]);

  if (loadError) return <div className="op-page"><div className="card muted">Could not load the form: {loadError}</div></div>;
  if (!config) return <div className="op-page"><div className="card muted">Loading…</div></div>;

  // Accession numbers this save will use (shown before saving)
  const startNo = accTouched ? typedAcc?.number : nextNo;
  const planned = noAcc ? []
    : (accTouched && typedAcc && typedAcc.number === null) ? [typedAcc.text]
      : Number.isInteger(startNo) ? accessionRange(startNo, copies, fmt) : [];
  const accFrom = planned[0] || '';
  const accTo = !editing && planned.length > 1 ? planned[planned.length - 1] : null;
  // The accession can always be typed or corrected (editing: unless "Give next number" is on).
  const accUnlocked = !noAcc && (editing ? editAccMode !== 'next' : true);
  let accDisplay;
  if (noAcc) accDisplay = 'None yet';
  else if (!accUnlocked) {
    if (editing) accDisplay = editAccMode === 'next' ? 'Next free number, given on save' : (editInfo?.acc || 'None yet');
    else accDisplay = accTo ? `${accFrom} – ${accTo}` : accFrom;
  }
  const display = {
    ...(accDisplay !== undefined ? { accession: accDisplay } : {}),
    bookNumber: full.bookNumber,
    callNumber: full.callNumber,
  };
  const blockedCount = Object.keys(result?.errors || {}).length + (qErr ? 1 : 0);
  const status = {
    ...(result?.field || {}),
    ...(qErr ? { quantity: { tone: 'red', text: qErr, block: true } } : {}),
    ...(accError || accTaken ? { accession: { tone: 'red', text: accError || accTaken } } : {}),
    ...(showErrors && rfidRequired && tagsRead < copies ? { rfid: { tone: 'red', text: copies > 1 ? `Tap the tag of every copy (${tagsRead} of ${copies} read).` : 'Tap the tag on the reader.' } } : {}),
  };
  // Enter in a tag row: next box (Shift+Enter: previous)
  const focusFrom = (el, back) => {
    const els = editableEls();
    const next = els[els.indexOf(el) + (back ? -1 : 1)];
    if (next) focusEl(next); else if (!back) saveBtnRef.current?.focus();
  };
  const rfidBox = rfidOn ? (
    <RfidTags
      tags={tags}
      labels={editing ? [editInfo?.acc || ''] : planned}
      onType={typeTag}
      onCommit={commitTag}
      onRemove={(i) => setTag(i, EMPTY_TAG)}
      onEnter={(el, { back }) => focusFrom(el, back)}
    />
  ) : null;
  // Small controls on the accession field
  const accAddon = (() => {
    if (!accField) return null;
    if (editing && accTouched && values.accession !== (editInfo?.acc || '')) {
      return <button type="button" className="link-btn" onClick={() => { setValues((v) => ({ ...v, accession: editInfo?.acc || '' })); setAccTouched(false); setAccError(null); }}>Undo ({editInfo?.acc || 'none'})</button>;
    }
    if (accUnlocked && accTouched && nextAcc && values.accession !== nextAcc) {
      return <button type="button" className="link-btn" onClick={() => { setValues((v) => ({ ...v, accession: nextAcc })); setAccTouched(false); setAccError(null); }}>Use next ({nextAcc})</button>;
    }
    if (editing && !editInfo?.acc && !noAcc && !values.accession) {
      return editAccMode === 'next'
        ? <button type="button" className="link-btn" onClick={() => setEditAccMode('keep')}>Undo</button>
        : <button type="button" className="link-btn" onClick={() => setEditAccMode('next')}>Give next number</button>;
    }
    return null;
  })();
  const accBelow = accOptional && (!editing || manual || !editInfo?.acc) ? (
    <label className="none-yet">
      <input type="checkbox" checked={noAcc} onChange={(e) => { setNoAcc(e.target.checked); setAccError(null); }} />
      None yet. Save without an accession number and add it later with Edit.
    </label>
  ) : null;

  return (
    <div className="op-page">
      <div className="between">
        <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
          <div className="page-title">{editing ? 'Edit book record' : draftId ? 'Finish draft' : 'New book record'}</div>
          {editing
            ? <span className="chip">{editInfo?.acc ? `Accession ${editInfo.acc}` : 'No accession number yet'}{editInfo?.copies > 1 ? ` · copy ${editInfo.copy} of ${editInfo.copies}` : ''}</span>
            : <span className="chip">
              {noAcc ? 'No accession number yet'
                : !accFrom ? (manual ? 'Type the accession number' : 'Accession number')
                  : accTo ? `Accession ${accFrom} to ${accTo} · ${copies} copies`
                    : accTouched && values.accession !== nextAcc ? `Accession ${accFrom} · typed` : `Accession ${accFrom} · next in the register`}
            </span>}
        </div>
        <div className="row small">
          {blockedCount > 0 && <Pill tone="red">{blockedCount} field{blockedCount > 1 ? 's' : ''} to fill or fix</Pill>}
          {result && <Pill tone={result.flags ? 'amber' : 'green'} title="Flags send the saved record to review">{result.flags ? `${result.flags} flag${result.flags > 1 ? 's' : ''} for review` : 'No flags'}</Pill>}
          <span className="muted">{result ? `${result.filled} of ${result.total} fields filled` : ''}</span>
        </div>
      </div>

      {lastSaved && !editing && (
        <div className="saved-banner">
          <div>
            <b>{lastSaved.items.length > 1 ? `${lastSaved.items.length} copies saved` : 'Saved'}</b> · {lastSaved.title}
            <div className="row" style={{ gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
              {lastSaved.items.map((x, i) => <Link key={x.key} to={`${base}/records/${x.key}/edit`} className="acc-chip" title="Edit this record">{x.acc || `Copy ${i + 1}, no accession`} ✎</Link>)}
            </div>
          </div>
          <button className="btn btn-sm btn-ghost" onClick={() => setLastSaved(null)} aria-label="Close">✕</button>
        </div>
      )}

      <div className="grid nr-grid">
        <div className="card" style={{ padding: 14 }} ref={formRef}>
          {!editing && <TopPanels config={config} lookup={lookup} copies={copies} onScan={scan} tagsRead={rfidOn ? tagsRead : null} />}

          {(editing || !panelSettings(config).scan.visible) && lookup.state !== 'idle' && (
            <div className={`copies-note ${lookup.state === 'found' ? 'ok' : ''}`}>
              {lookup.state === 'busy' ? 'Looking up the ISBN…'
                : lookup.state === 'found' ? `Found in ${lookup.source}. ${lookup.filled.length ? `Filled: ${[...new Set(lookup.filled)].join(', ')}.` : 'Your values were kept.'}`
                  : lookup.note}
            </div>
          )}

          <RecordFields
            config={config}
            values={full}
            onChange={set}
            status={status}
            showErrors={showErrors}
            touched={touched}
            onBlur={blur}
            display={display}
            inputRefs={refs}
            hide={editing ? ['quantity'] : []}
            onEnter={onEnter}
            unlock={accUnlocked ? ['accession'] : []}
            below={accBelow ? { accession: accBelow } : {}}
            custom={rfidBox ? { rfid: rfidBox } : {}}
            wide={copies > 1 ? ['rfid'] : []}
            onAddOption={addOption}
            editable={editInfo?.editable || null}
            addons={{
              ...(config.isbnLookup && !editInfo?.editable ? { isbn: <button type="button" className="link-btn" onClick={() => runLookup()} disabled={lookup.state === 'busy'}>{lookup.state === 'busy' ? 'Looking up…' : 'Look up'}</button> } : {}),
              ...(accAddon ? { accession: accAddon } : {}),
            }}
          />

          {!editing && copies > 1 && (
            <div className="copies-note">
              Saving <b>{copies} copies</b> of this book.{' '}
              {noAcc ? 'They are saved without accession numbers.'
                : planned.length === copies
                  ? <>Each copy gets the next accession number: <span className="mono">{planned.slice(0, 6).join(', ')}{copies > 6 ? ` … ${accTo}` : ''}</span>{!accTouched && <span className="muted"> (checked again against the database when you save)</span>}</>
                  : 'Type a number as the accession, so each copy can get the next number.'}
            </div>
          )}

          <div className="form-actions">
            {editing && editInfo?.copies > 1 && !editInfo?.editable && (
              <label className="row small" style={{ gap: 6, marginRight: 'auto', cursor: 'pointer' }}>
                <input type="checkbox" checked={applyToBatch} onChange={(e) => setApplyToBatch(e.target.checked)} />
                Apply these changes to all {editInfo.copies} copies{editInfo.batch?.[0]?.acc ? ` (${editInfo.batch[0].acc} to ${editInfo.batch[editInfo.batch.length - 1].acc || '…'})` : ''}. The accession number stays per copy.
              </label>
            )}
            {showErrors && blockedCount > 0 && <span className="small" style={{ color: 'var(--red)', marginRight: 'auto' }}>{blockedCount} field{blockedCount > 1 ? 's' : ''} to fix before saving</span>}
            {editing
              ? <Link to={listPage} className="btn btn-lg">Cancel</Link>
              : <button className="btn btn-lg" onClick={() => save(true)} disabled={saving}>Save draft</button>}
            <span className="tiny muted kbd-hint" style={{ marginRight: 'auto' }}><kbd>Enter</kbd> next field · <kbd>Shift</kbd>+<kbd>Enter</kbd> back · <kbd>Ctrl</kbd>+<kbd>Enter</kbd> save</span>
            <button ref={saveBtnRef} className="btn btn-primary btn-lg" onClick={() => save(false)} disabled={saving}>
              {saving ? 'Saving…' : editing ? 'Save changes' : copies > 1 && !qErr ? `Save ${copies} copies` : 'Save record'}
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <BookImage cover={cover} onChange={setCover} found={foundCover} lookupDone={!!lookup.looked} hasIsbn={isbnValid(cleanIsbn(values.isbn))} />
          {(result?.spelling?.length > 0 || ignore.length > 0) && (
            <div className="card" style={{ padding: 14 }}>
              <div className="between" style={{ marginBottom: 8 }}>
                <div className="row"><span className="tag-ai">AI</span><span className="card-title">Spelling</span></div>
                {result?.spelling?.some((sp) => sp.fixAll) && (
                  <button className="btn btn-sm" onClick={() => result.spelling.forEach((sp) => sp.fixAll && apply(sp.fixAll.field, sp.fixAll.value))}>Fix all</button>
                )}
              </div>
              {(result?.spelling || []).map((sp) => (
                <div key={sp.field} className="spell-block">
                  <div className="tiny muted" style={{ marginBottom: 4 }}>{sp.label}</div>
                  {sp.words.map((w) => (
                    <div key={w.word} className="spell-row">
                      <span className="spell-bad">{w.word}</span>
                      <span className="grow row" style={{ gap: 4, flexWrap: 'wrap' }}>
                        {w.fixes.length ? w.fixes.map((fx) => (
                          <button key={fx.label} className="sugg" onClick={() => apply(fx.field, fx.value)}>{fx.label}</button>
                        )) : <span className="tiny muted">No suggestion. Check the book.</span>}
                      </span>
                      <button className="link-btn tiny" onClick={() => setIgnore((l) => [...l, w.word])} title="The word is correct. Stop flagging it on this record.">Ignore</button>
                    </div>
                  ))}
                </div>
              ))}
              {ignore.length > 0 && (
                <div className="tiny muted" style={{ marginTop: 6 }}>
                  Ignored on this record: {ignore.join(', ')} · <button className="link-btn tiny" onClick={() => setIgnore([])}>Check again</button>
                </div>
              )}
            </div>
          )}

          <div className="card" style={{ padding: 14 }}>
            <div className="card-title" style={{ marginBottom: 10 }}>Checks on this record</div>
            {(result?.checks || []).filter((c) => !c.spelling).map((c, i) => (
              <div key={i} className={`check-item ${c.tone}`}>
                <span className={c.kind === 'AI' ? 'tag-ai' : 'tag-rule'}>{c.kind}</span>
                <span>
                  {c.bold && <b>{c.bold}</b>}{c.bold && c.text && !/^[:\s]/.test(c.text) ? ' ' : ''}{c.text}
                  {c.fix && <> <span className="underline" onClick={() => apply(c.fix.field, c.fix.value)}>Change it</span></>}
                </span>
              </div>
            ))}
            {result && !result.checks.some((c) => !c.spelling) && <div className="small muted">Nothing to check yet.</div>}
          </div>
        </div>
      </div>
      {ask && (
        <div className="overlay" onKeyDown={(e) => { if (e.key === 'Escape') answer(false); }}>
          <div className="modal" role="alertdialog" aria-modal="true" aria-labelledby="ask-title" style={{ width: 440 }}>
            <h2 id="ask-title">{ask.title}</h2>
            <div className="small" style={{ marginTop: 6, lineHeight: 1.5 }}>{ask.text}</div>
            <div className="row" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
              <button className="btn" onClick={() => answer(false)}>{ask.cancel}</button>
              <button className="btn btn-primary" autoFocus onClick={() => answer(true)}>{ask.ok}</button>
            </div>
          </div>
        </div>
      )}
      {writeTags && <TagWriter items={writeTags} heading={writeTags.length > 1 ? 'Write accession numbers to the tags' : 'Write accession to the tag'} onClose={() => setWriteTags(null)} />}
    </div>
  );
}
