// English spell check for book records, using the Hunspell en-US dictionary (nspell + dictionary-en),
// a list of common misspellings, and words that are normal in library and technical catalogues.
import nspell from 'nspell';
import dictionaryEn from 'dictionary-en';

const spell = nspell(Buffer.from(dictionaryEn.aff).toString('utf8'), Buffer.from(dictionaryEn.dic).toString('utf8'));

// Words the general dictionary does not know but that are correct in a book catalogue
const LIBRARY_WORDS = `
programming programmer microprocessor microprocessors microcontroller microcontrollers thermodynamics electrodynamics
optoelectronics nanotechnology biotechnology bioinformatics geotechnical geoinformatics mechatronics photonics
javascript typescript python java kotlin matlab simulink autocad solidworks linux unix android ios html css sql nosql mysql
postgresql oracle dotnet golang rust django flutter tensorflow pytorch hadoop blockchain cryptocurrency cybersecurity
middleware firmware dataset datasets datatype datatypes metadata analytics multithreading multicore multiprocessor
interoperability scalability virtualization virtualisation containerization kubernetes devops microservices
iot vlsi asic fpga cmos dsp pcb rf ic ics api apis gui uml erp crm ai ml nlp cnn rnn gpu cpu
ebook ebooks handbook handbooks textbook textbooks coursebook workbook workbooks lab labs
vol vols ed eds edn rev pvt ltd inc co corp univ dept intl
isbn issn ddc marc rfid opac koha soul inflibnet
analog analogue colour colours behaviour behaviours centre centres organisation organisations
signalling modelling labelling travelling programme programmes catalogue catalogues
nonlinear multivariable multivariate stochastic heuristics heuristic metaheuristics eigenvalues eigenvectors
semiconductor semiconductors superconductors superconductivity electrochemistry geophysics astrophysics
hydraulics pneumatics geomatics biomechanics biomaterials polymer polymers nanomaterials
chennai mumbai delhi kolkata bengaluru bangalore hyderabad pune ahmedabad jaipur lucknow kanpur nagpur indore bhopal
patna noida gurugram gurgaon chandigarh coimbatore madurai trichy tiruchirappalli vellore salem kochi trivandrum
thiruvananthapuram mysuru mysore mangaluru visakhapatnam vijayawada guwahati bhubaneswar dehradun meerut jalandhar
ludhiana amritsar varanasi allahabad prayagraj agra raipur ranchi
`.split(/\s+/).filter(Boolean);

const BASE_WORDS = LIBRARY_WORDS.map((w) => w.toLowerCase());
let known = new Set(BASE_WORDS);
let spellingDictionary = {}; // common misspellings from the database: wrong -> correct

/** Called by refdata.js with the lists from the database. */
export function setReferenceWords({ corrections = {}, names = [] }) {
  spellingDictionary = corrections;
  const next = new Set(BASE_WORDS);
  // Words in approved author and publisher names (Kernighan, Prentice, ...)
  for (const name of names) for (const w of String(name).match(/[A-Za-z]+/g) || []) next.add(w.toLowerCase());
  known = next;
}

const suggestCache = new Map();
function suggest(word) {
  if (suggestCache.has(word)) return suggestCache.get(word);
  const s = spell.suggest(word).slice(0, 4);
  if (suggestCache.size > 5000) suggestCache.clear();
  suggestCache.set(word, s);
  return s;
}

const matchCase = (orig, fix) => {
  if (orig === orig.toUpperCase()) return fix.toUpperCase();
  if (orig[0] === orig[0].toUpperCase()) return fix[0].toUpperCase() + fix.slice(1);
  return fix;
};

/**
 * Finds misspelt words in a piece of text.
 * extra: Set of lower-case words the admin has accepted. ignore: Set of lower-case words the operator ignored.
 * Returns [{ word, suggestions, sure }]. `sure` is true for well-known misspellings.
 */
export function checkText(text, extra = new Set(), ignore = new Set()) {
  const out = [];
  const seen = new Set();
  const words = String(text || '').match(/[\p{L}]+(?:['’][\p{L}]+)*/gu) || [];
  for (const raw of words) {
    const word = raw.replace(/['’]s$/i, '');
    const lower = word.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    if (word.length < 3) continue;
    if (!/^[A-Za-z'’]+$/.test(word)) continue; // only English letters are checked (Hindi, Tamil etc. are left alone)
    if (word === word.toUpperCase()) continue; // acronyms such as VLSI, MATLAB
    if (/[a-z][A-Z]/.test(word)) continue; // mixed case such as JavaScript, McGraw
    if (known.has(lower) || extra.has(lower) || ignore.has(lower)) continue;

    const common = spellingDictionary[lower];
    if (common) { out.push({ word, suggestions: [matchCase(word, common.toLowerCase())], sure: true }); continue; }
    if (spell.correct(word) || spell.correct(lower)) continue;

    const suggestions = suggest(word);
    // A capitalised word with no close match is most likely a name (an author, a place). Leave it.
    if (!suggestions.length && word[0] === word[0].toUpperCase()) continue;
    out.push({ word, suggestions: suggestions.map((s) => matchCase(word, s)), sure: false });
  }
  return out;
}

/** Replaces every whole-word use of `word` in text with `fix`. */
export function replaceWord(text, word, fix) {
  const esc = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return String(text).replace(new RegExp(`(?<![\\p{L}])${esc}(?![\\p{L}])`, 'gu'), fix);
}
