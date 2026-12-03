// Looks up book details from an ISBN.
// Order: records already in this catalogue -> Open Library -> Google Books -> Library of Congress (set GOOGLE_BOOKS_API_KEY for a reliable quota).
// Class numbers (DDC, LCC) come from OCLC WorldCat (when OCLC_CLIENT_ID / OCLC_CLIENT_SECRET are set), else the
// Library of Congress catalogue, else Open Library. UDC and CC numbers are made from the DDC number (shared/concordance.js).
// Only the ISBN is sent to the outside services.
import { checkText } from './spell.js';
import { openLibraryCover } from './bookImages.js';
import { classesFrom } from '../shared/classification.js';

export const cleanIsbn = (raw) => String(raw || '').replace(/[^0-9Xx]/g, '').toUpperCase();

export function isbnValid(raw) {
  const s = cleanIsbn(raw);
  if (/^\d{13}$/.test(s)) {
    const sum = s.slice(0, 12).split('').reduce((a, d, i) => a + Number(d) * (i % 2 ? 3 : 1), 0);
    return (10 - (sum % 10)) % 10 === Number(s[12]);
  }
  if (/^\d{9}[\dX]$/.test(s)) {
    const sum = s.split('').reduce((a, d, i) => a + (d === 'X' ? 10 : Number(d)) * (10 - i), 0);
    return sum % 11 === 0;
  }
  return false;
}

export function toIsbn13(raw) {
  const s = cleanIsbn(raw);
  if (s.length === 13) return s;
  if (s.length !== 10) return s;
  const core = `978${s.slice(0, 9)}`;
  const sum = core.split('').reduce((a, d, i) => a + Number(d) * (i % 2 ? 3 : 1), 0);
  return core + ((10 - (sum % 10)) % 10);
}

const LANG = {
  eng: 'English', hin: 'Hindi', tam: 'Tamil', tel: 'Telugu', kan: 'Kannada', mal: 'Malayalam', mar: 'Marathi', ben: 'Bengali',
  guj: 'Gujarati', pan: 'Punjabi', urd: 'Urdu', san: 'Sanskrit', fre: 'French', fra: 'French', ger: 'German', deu: 'German', spa: 'Spanish',
  en: 'English', hi: 'Hindi', ta: 'Tamil', te: 'Telugu', kn: 'Kannada', ml: 'Malayalam', mr: 'Marathi', bn: 'Bengali', gu: 'Gujarati',
  pa: 'Punjabi', ur: 'Urdu', sa: 'Sanskrit', fr: 'French', de: 'German', es: 'Spanish',
};

// Name suffixes that are not the surname: "George C. Clark Jr." has the surname Clark
const SUFFIX = /^(jr|sr|ii|iii|iv|v)\.?$/i;
const fixSuffix = (s) => (/^(jr|sr)\.?$/i.test(s) ? `${s[0].toUpperCase()}${s.slice(1, 2).toLowerCase()}.` : s.toUpperCase());

/**
 * "Brian W. Kernighan" -> "Kernighan, Brian W."
 * "George C. Clark Jr." or "George C. Clark, Jr." -> "Clark, George C., Jr."
 * A name already written surname first ("Clark, George C.") is kept.
 */
export function surnameFirst(name) {
  let n = String(name || '').replace(/\s+/g, ' ').trim();
  if (!n) return n;
  // Take a trailing suffix off first, with or without a comma before it
  let suffix = '';
  const m = n.match(/^(.*?)[,\s]+(jr|sr|ii|iii|iv|v)\.?$/i);
  if (m && m[1].includes(' ')) { n = m[1].trim(); suffix = fixSuffix(m[2]); }
  if (n.includes(',')) return suffix ? `${n}, ${suffix}` : n;
  const parts = n.split(' ');
  if (parts.length < 2) return suffix ? `${n}, ${suffix}` : n;
  const last = parts.pop();
  return `${last}, ${parts.join(' ')}${suffix ? `, ${suffix}` : ''}`;
}

/** The same person listed twice ("Clark, George C." and "Clark, George C., Jr.") is kept once, with the fuller form. */
export function uniqueAuthors(names) {
  const key = (s) => s.toLowerCase().split(',').map((p) => p.trim()).filter((p) => p && !SUFFIX.test(p)).join(',').replace(/[^a-z,]/g, '');
  const out = [];
  for (const n of names.filter((x) => x && !SUFFIX.test(x.trim()))) {
    const i = out.findIndex((o) => key(o) === key(n));
    if (i < 0) out.push(n);
    else if (n.length > out[i].length) out[i] = n;
  }
  return out;
}

const ORDINAL_WORDS = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12 };
const editionShort = (e) => {
  let s = String(e || '').trim();
  const w = s.toLowerCase().match(/\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth)\b/);
  if (w) s = String(ORDINAL_WORDS[w[1]]);
  const m = s.match(/(\d+)\s*(st|nd|rd|th)?/i);
  if (!m) return s.replace(/\s*ed(ition)?\.?$/i, '').trim();
  const n = Number(m[1]);
  const suf = m[2] || (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
  return `${n}${suf.toLowerCase()}`;
};
const yearOf = (d) => (String(d || '').match(/\b(1[5-9]\d\d|20\d\d)\b/) || [])[1] || '';
const cleanPlace = (p) => String(p || '').replace(/[[\]]/g, '').replace(/[\s,:;]+$/, '').trim();
const cleanPages = (p) => {
  const s = String(p || '').replace(/\s*cm\.?\s*$/i, '').replace(/\s*p\.?\s*[;:,]?\s*$/i, '').replace(/[\s;:,]+$/, '').trim();
  return /\d/.test(s) ? s : '';
};
// "PEARSON INDIA" -> "Pearson India", "MANO, M. MORRIS" -> "Mano, M. Morris". Mixed case is kept as it is.
const fixCaps = (s) => {
  const v = String(s || '').trim();
  if (!v || v !== v.toUpperCase() || !/[A-Z]{3}/.test(v)) return v;
  return v.toLowerCase().replace(/(^|[\s,.(\-'])([a-z])/g, (_m, p, c) => p + c.toUpperCase());
};
const clip = (s, n = 2000) => String(s || '').trim().slice(0, n);
const CURRENCY = { INR: '₹', USD: '$', GBP: '£', EUR: '€' };
const priceText = (amount, code) => `${CURRENCY[code] || code || ''} ${Number(amount)}`.trim();
const ddcOf = (d) => String(d || '').replace(/\//g, '').replace(/[^\d.]/g, '');

const timeout = (ms) => AbortSignal.timeout(ms);
async function getJson(url) {
  const res = await fetch(url, { signal: timeout(7000), headers: { 'User-Agent': 'LibraryDataEntry/1.0 (book cataloguing)' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function openLibrary(isbn) {
  let failed = 0;
  const miss = (e) => { if (!/HTTP 404/.test(e.message)) failed += 1; return null; };
  const [data, edition] = await Promise.all([
    getJson(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`).then((j) => j[`ISBN:${isbn}`]).catch(miss),
    getJson(`https://openlibrary.org/isbn/${isbn}.json`).catch(miss),
  ]);
  if (!data && !edition) { if (failed === 2) throw new Error('Open Library not reachable'); return null; }
  const authors = uniqueAuthors((data?.authors || []).map((a) => surnameFirst(a.name)));
  const lang = (edition?.languages || [])[0]?.key?.split('/').pop();
  // Open Library mixes subjects in many languages. Keep English ones (no word the dictionary flags).
  const subjects = (data?.subjects || []).map((s) => s.name)
    .filter((s) => !/accessible book|protected daisy|in library|lending library|_/i.test(s))
    .filter((s) => checkText(s.toLowerCase()).length === 0);
  const desc = edition?.description;
  return {
    description: clip(typeof desc === 'object' ? desc?.value : desc),
    notes: clip(typeof edition?.notes === 'object' ? edition.notes?.value : edition?.notes || data?.notes),
    subjects: subjects.slice(0, 12).join('; '),
    dimensions: String(edition?.physical_dimensions || '').trim(),
    format: String(edition?.physical_format || '').trim(),
    weight: String(data?.weight || edition?.weight || '').trim(),
    publishDate: String(data?.publish_date || edition?.publish_date || '').trim(),
    isbn10: (data?.identifiers?.isbn_10 || edition?.isbn_10 || [])[0] || '',
    isbn13: (data?.identifiers?.isbn_13 || edition?.isbn_13 || [])[0] || '',
    lccn: (data?.identifiers?.lccn || edition?.lccn || [])[0] || '',
    oclc: (data?.identifiers?.oclc || edition?.oclc_numbers || [])[0] || '',
    byStatement: String(data?.by_statement || edition?.by_statement || '').trim(),
    title: data?.title || edition?.title || '',
    subtitle: data?.subtitle || edition?.subtitle || '',
    edition: editionShort(edition?.edition_name),
    author: authors[0] || '',
    otherAuthors: authors.slice(1).join('; '),
    publisher: data?.publishers?.[0]?.name || edition?.publishers?.[0] || '',
    place: cleanPlace(data?.publish_places?.[0]?.name || edition?.publish_places?.[0]),
    year: yearOf(data?.publish_date || edition?.publish_date),
    pages: cleanPages(data?.pagination || edition?.pagination) || String(data?.number_of_pages || edition?.number_of_pages || ''),
    keywords: subjects.slice(0, 4).join('; '),
    ddc: ddcOf(data?.classifications?.dewey_decimal_class?.[0] || edition?.dewey_decimal_class?.[0]),
    lcc: String(data?.classifications?.lc_classifications?.[0] || edition?.lc_classifications?.[0] || '').replace(/\s+/g, ' ').trim(),
    language: LANG[lang] || '',
    series: (edition?.series || [])[0] || '',
    coverUrl: data?.cover?.large || data?.cover?.medium || ((edition?.covers || [])[0] > 0 ? `https://covers.openlibrary.org/b/id/${edition.covers[0]}-L.jpg` : ''),
  };
}

async function googleBooks(isbn) {
  const key = process.env.GOOGLE_BOOKS_API_KEY ? `&key=${process.env.GOOGLE_BOOKS_API_KEY}` : '';
  const j = await getJson(`https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}${key}`);
  const v = j.items?.[0]?.volumeInfo;
  if (!v) return null;
  const authors = uniqueAuthors((v.authors || []).map(surnameFirst));
  const ids = Object.fromEntries((v.industryIdentifiers || []).map((x) => [x.type, x.identifier]));
  const s = j.items[0].saleInfo || {};
  const p = s.listPrice || s.retailPrice;
  return {
    description: clip(String(v.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()),
    categories: (v.categories || []).join('; '),
    subjects: (v.categories || []).join('; '),
    publishDate: String(v.publishedDate || ''),
    format: v.printType === 'BOOK' ? '' : String(v.printType || '').toLowerCase(),
    isbn10: ids.ISBN_10 || '', isbn13: ids.ISBN_13 || '',
    price: p?.amount ? priceText(p.amount, p.currencyCode) : '',
    title: v.title || '', subtitle: v.subtitle || '', edition: '',
    author: authors[0] || '', otherAuthors: authors.slice(1).join('; '),
    publisher: v.publisher || '', place: '', year: yearOf(v.publishedDate),
    pages: v.pageCount ? String(v.pageCount) : '', keywords: (v.categories || []).join('; '),
    ddc: '', language: LANG[v.language] || '', series: '',
    coverUrl: (v.imageLinks?.thumbnail || v.imageLinks?.smallThumbnail || '').replace(/^http:/, 'https:').replace(/&edge=curl/, ''),
  };
}

/* ---------- Class numbers from other editions of the same book (Open Library works) ----------
 * Many editions (Indian reprints especially) carry no class number of their own, but another edition of the same
 * work does. Open Library's search gathers the DDC and LCC numbers of all editions of a work. */
// Open Library's sortable LCC ("QA-0076.73000000.C15 K47 1988") -> "QA76.73.C15"
export function lccFromSort(s) {
  const m = String(s || '').trim().match(/^([A-Z]{1,3})-0*(\d+)(?:\.(\d+))?(?:\s*\.?\s*([A-Z]\d+[A-Z]?))?/);
  if (!m) return '';
  const dec = (m[3] || '').replace(/0+$/, '');
  return `${m[1]}${m[2]}${dec ? `.${dec}` : ''}${m[4] ? `.${m[4]}` : ''}`;
}
// DDC 001.6 (computing) was moved to 004-006 in DDC 20 (1989): never pick it when a current number is there too
const OBSOLETE_DDC = /^001\.6/;
/** The best DDC of a list gathered from many editions: the most common one, current numbers first, the most exact. */
export function bestDdc(list) {
  const nums = (list || []).map(ddcOf).filter((d) => /^\d{3}(\.\d+)?$/.test(d));
  if (!nums.length) return '';
  const count = new Map(); for (const d of nums) count.set(d, (count.get(d) || 0) + 1);
  return [...count.keys()].sort((a, b) => (OBSOLETE_DDC.test(a) - OBSOLETE_DDC.test(b)) || (count.get(b) - count.get(a)) || (b.length - a.length))[0];
}
/** The most common LCC class of a list (sortable form), as "QA76.73.C15". */
function bestLcc(list) {
  const count = new Map();
  for (const s of list || []) { const c = lccFromSort(s); if (c) count.set(c, (count.get(c) || 0) + 1); }
  return [...count.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0]?.[0] || '';
}
const plainTitle = (t) => String(t || '').toLowerCase().replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const surnameOf = (a) => String(a || '').split(',')[0].trim();

/** English subjects of a list (Open Library mixes many languages): no word the dictionary flags, no library tags. */
const englishSubjects = (list) => [...new Set((list || []).map((s) => String(s || '').trim()).filter(Boolean))]
  .filter((s) => !/accessible book|protected daisy|in library|lending library|nyt:|_|reading level|large type/i.test(s))
  .filter((s) => checkText(s.toLowerCase()).length === 0);

/**
 * The work this ISBN belongs to (all its editions together): DDC / LCC, and the author and subjects for an edition
 * whose own record has none (many reprints, Indian editions especially, carry only title and publisher).
 */
async function openLibraryWork(isbn) {
  const j = await getJson(`https://openlibrary.org/search.json?q=isbn:${isbn}&fields=key,ddc,lcc,author_name,subject&limit=1`);
  const d = j.docs?.[0];
  if (!d) return null;
  const authors = uniqueAuthors((d.author_name || []).map(surnameFirst));
  const subjects = englishSubjects(d.subject);
  return { ddc: bestDdc(d.ddc), lcc: bestLcc(d.lcc), author: authors[0] || '', otherAuthors: authors.slice(1, 4).join('; '), subjects: subjects.slice(0, 12).join('; '), keywords: subjects.slice(0, 4).join('; ') };
}
/** DDC / LCC of another work with the same title and author (e.g. the original of a special Indian edition). */
async function openLibrarySameTitle(title, author) {
  const t = plainTitle(title);
  // Every name word of the author (catalogue author data is often mixed up: "Bates, Albert Malvino and David")
  const names = new Set(plainTitle(author).split(' ').filter((w) => w.length >= 3 && w !== 'and'));
  if (t.length < 4 || !names.size || !surnameOf(author)) return null;
  const j = await getJson(`https://openlibrary.org/search.json?title=${encodeURIComponent(t)}&fields=key,title,author_name,ddc,lcc&limit=20`);
  // The same book only: the title equals ours (or one starts with the other) and an author name word is shared
  const same = (j.docs || []).filter((d) => {
    const x = plainTitle(d.title);
    const titleOk = x === t || x.startsWith(`${t} `) || t.startsWith(`${x} `);
    const authorOk = (d.author_name || []).some((n) => plainTitle(n).split(' ').some((w) => names.has(w)));
    return titleOk && authorOk;
  });
  const ddc = bestDdc(same.flatMap((d) => d.ddc || []));
  const lcc = bestLcc(same.flatMap((d) => d.lcc || []));
  return ddc || lcc ? { ddc, lcc } : null;
}

/* ---------- Library of Congress catalogue (free, no key): MARC records over SRU ---------- */
const xmlText = (t) => String(t || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim();
const trimPunct = (t) => String(t || '').replace(/[\s/:;,=.]+$/, '').trim();
function marcFields(xml) {
  const out = {};
  for (const m of xml.matchAll(/<datafield tag="(\d{3})"[^>]*>([\s\S]*?)<\/datafield>/g)) {
    const subs = {};
    for (const sm of m[2].matchAll(/<subfield code="(.)">([\s\S]*?)<\/subfield>/g)) (subs[sm[1]] ||= []).push(xmlText(sm[2]));
    (out[m[1]] ||= []).push(subs);
  }
  return out;
}
async function libraryOfCongress(isbn) {
  const url = `http://lx2.loc.gov:210/lcdb?version=1.1&operation=searchRetrieve&query=bath.isbn=${isbn}&maximumRecords=1&recordSchema=marcxml`;
  const res = await fetch(url, { signal: timeout(8000), headers: { 'User-Agent': 'LibraryDataEntry/1.0 (book cataloguing)' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const xml = await res.text();
  if (!/<datafield/.test(xml)) return null;
  const f = marcFields(xml);
  const one = (tag, code) => f[tag]?.[0]?.[code]?.[0] || '';
  const pub = f['264']?.[0] || f['260']?.[0] || {};
  return {
    title: trimPunct(one('245', 'a')), subtitle: trimPunct(one('245', 'b')),
    author: one('100', 'a').replace(/[\s,]+$/, ''), // keep the full stop of an initial ("Kernighan, Brian W.")
    edition: one('250', 'a') ? editionShort(one('250', 'a')) : '',
    publisher: trimPunct(pub.b?.[0]), place: cleanPlace(trimPunct(pub.a?.[0])), year: yearOf(pub.c?.[0]),
    pages: cleanPages(one('300', 'a')),
    series: trimPunct(one('490', 'a')),
    lccn: one('010', 'a').trim(),
    ddc: ddcOf(one('082', 'a')),
    lcc: [one('050', 'a'), one('050', 'b')].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim(),
  };
}

/* ---------- OCLC WorldCat Search API v2 (needs a WSKey: OCLC_CLIENT_ID and OCLC_CLIENT_SECRET) ---------- */
let oclcToken = null;
async function worldcatToken() {
  if (oclcToken && oclcToken.until > Date.now()) return oclcToken.value;
  const basic = Buffer.from(`${process.env.OCLC_CLIENT_ID}:${process.env.OCLC_CLIENT_SECRET}`).toString('base64');
  const res = await fetch('https://oauth.oclc.org/token?grant_type=client_credentials&scope=wcapi', {
    method: 'POST', signal: timeout(7000), headers: { Authorization: `Basic ${basic}`, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`OCLC sign-in failed (HTTP ${res.status})`);
  const j = await res.json();
  oclcToken = { value: j.access_token, until: Date.now() + (Number(j.expires_in || 1200) - 60) * 1000 };
  return oclcToken.value;
}
async function worldcat(isbn) {
  if (!process.env.OCLC_CLIENT_ID || !process.env.OCLC_CLIENT_SECRET) return null;
  const token = await worldcatToken();
  const res = await fetch(`https://americas.discovery.api.oclc.org/worldcat/search/v2/bibs?q=bn:${isbn}&limit=1`, {
    signal: timeout(8000), headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const rec = (await res.json()).bibRecords?.[0];
  if (!rec) return null;
  const cls = rec.classification || {};
  const first = (v) => (Array.isArray(v) ? v[0] : v);
  return {
    ddc: ddcOf(first(cls.dewey)), lcc: String(first(cls.lc) || '').replace(/\s+/g, ' ').trim(),
    oclc: String(rec.identifier?.oclcNumber || ''),
  };
}

// Lookups are remembered: a complete answer (with a class number) for a day, anything less for 10 minutes, so a
// service that was slow or down once is asked again instead of leaving the class number (and call number) empty
const cache = new Map();
const CACHE_FULL = 24 * 3600 * 1000;
const CACHE_PARTIAL = 10 * 60 * 1000;
const cacheGet = (k) => {
  const e = cache.get(k);
  if (!e) return null;
  if (Date.now() > e.until) { cache.delete(k); return null; }
  return e.value;
};
const cacheSet = (k, value) => {
  const full = value.found && (value.book?.ddc || value.book?.lcc);
  cache.set(k, { value, until: Date.now() + (full ? CACHE_FULL : CACHE_PARTIAL) });
  if (cache.size > 5000) cache.delete(cache.keys().next().value); // oldest first
};
/** A cover from Open Library by ISBN alone, when the details had none. */
const coverOnly = async (i13) => { const url = await openLibraryCover(i13); return url ? { url, source: 'Open Library' } : null; };

/** DDC number from the catalogue record found for this ISBN (if it was looked up since the server started). */
export function catalogueDdc(isbn) {
  if (!isbnValid(isbn)) return null;
  const hit = cacheGet(toIsbn13(isbn));
  return hit?.found && hit.book?.ddc ? { ddc: hit.book.ddc, source: hit.source } : null;
}

/**
 * existing: saved records ({ acc, fields }) used first, so a second copy of a book fills from the first one.
 * Returns { found, source, book, note, cover }. cover = { url, source } (found online) or { imageId, source } (kept here) or null.
 */
export async function lookupIsbn(raw, existing = []) {
  const isbn = cleanIsbn(raw);
  if (!isbnValid(isbn)) return { found: false, note: 'ISBN is not valid. Check the digits or scan the barcode.' };
  const i13 = toIsbn13(isbn);

  const prev = existing.find((r) => r.fields && !r.draft && toIsbn13(r.fields.isbn) === i13);
  if (prev) {
    const { accession, rfid, quantity, bookNumber, callNumber, isbn: _isbn, ...book } = prev.fields;
    const cover = prev.coverImageId ? { imageId: prev.coverImageId, source: 'this catalogue' } : await coverOnly(i13);
    return { found: true, source: `this catalogue (accession ${prev.acc})`, book, cover, note: `This ISBN is already entered as accession ${prev.acc}. If this is another copy, save it.` };
  }

  const cached = cacheGet(i13);
  if (cached) return cached;
  // All services are asked at the same time. The first one with a title gives the details; the others fill
  // what it left empty (e.g. Google Books gives pages and price, Open Library gives place).
  const ol = async () => (await openLibrary(i13)) || (isbn.length === 10 ? openLibrary(isbn) : null);
  const loc = async () => (await libraryOfCongress(i13)) || (isbn.length === 10 ? libraryOfCongress(isbn) : null);
  const results = await Promise.allSettled([ol(), googleBooks(i13), loc(), worldcat(i13), openLibraryWork(i13)]);
  const names = ['Open Library', 'Google Books', 'Library of Congress', 'OCLC WorldCat'];
  const data = results.map((r) => (r.status === 'fulfilled' ? r.value : null));
  const offline = results.slice(0, 3).filter((r) => r.status === 'rejected').length;
  const hits = data.slice(0, 3).map((d, i) => ({ source: names[i], data: d })).filter((h) => h.data?.title);
  if (hits.length) {
    const book = {};
    const used = new Set([hits[0].source]);
    for (const h of hits) {
      for (const [k, v] of Object.entries(h.data)) {
        if (!v || book[k] || k === 'ddc' || k === 'lcc') continue;
        book[k] = v;
        if (k !== 'coverUrl') used.add(h.source);
      }
    }
    // Author and subjects missing from this edition's own records: from the work (all editions of the same book)
    const work = data[4];
    if (work) {
      for (const k of ['author', 'otherAuthors', 'subjects', 'keywords']) {
        if (work[k] && !book[k] && !(k === 'otherAuthors' && book.author && book.author !== work.author)) { book[k] = work[k]; used.add('Open Library'); }
      }
    }
    // Class numbers: WorldCat first, then the Library of Congress, then Open Library.
    // UDC and CC are made from the DDC number; the operator adds facets from the schedules.
    const classSource = {};
    for (const i of [3, 2, 0]) {
      const d = data[i];
      if (!d) continue;
      if (d.ddc && !book.ddc) { book.ddc = d.ddc; classSource.DDC = names[i]; used.add(names[i]); }
      if (d.lcc && !book.lcc) { book.lcc = d.lcc; classSource.LCC = names[i]; used.add(names[i]); }
      if (i === 3 && d.oclc) book.oclc = d.oclc;
    }
    // No class number in this edition's own records: take it from the other editions of the same book, and then
    // from another work with the same title and author (e.g. the original of a special Indian edition)
    const fill = (d, from) => {
      if (!d) return;
      if (d.ddc && !book.ddc) { book.ddc = d.ddc; classSource.DDC = from; used.add('Open Library'); }
      if (d.lcc && !book.lcc) { book.lcc = d.lcc; classSource.LCC = from; used.add('Open Library'); }
    };
    fill(data[4], 'Open Library (other editions of this book)');
    if (!book.ddc || !book.lcc) {
      try { fill(await openLibrarySameTitle(book.title, book.author), 'Open Library (same title and author)'); } catch { /* not reachable: left empty */ }
    }
    book.classes = classesFrom(book.ddc, book.lcc);
    for (const sch of ['UDC', 'CC']) if (book.classes[sch]) classSource[sch] = `made from DDC ${book.ddc}`;
    book.classSource = classSource;
    const { coverUrl, ...details } = book;
    for (const k of ['title', 'subtitle', 'author', 'otherAuthors', 'publisher', 'place', 'series']) details[k] = fixCaps(details[k]);
    if (details.otherAuthors) details.otherAuthors = details.otherAuthors.split('; ').map(fixCaps).join('; ');
    const source = [...used].join(' + ');
    const coverFrom = hits.find((h) => h.data.coverUrl)?.source;
    const cover = coverUrl ? { url: coverUrl, source: coverFrom } : await coverOnly(i13);
    const out = { found: true, source, book: Object.fromEntries(Object.entries(details).filter(([, v]) => v)), cover };
    cacheSet(i13, out);
    return out;
  }
  const out = { found: false, note: offline >= 3 ? 'Could not reach the book lookup services. Enter the details by hand.' : 'No details found for this ISBN. Enter them by hand.', cover: offline >= 3 ? null : await coverOnly(i13) };
  if (offline < 3) cacheSet(i13, out);
  return out;
}
