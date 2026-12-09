import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api.js';
import { Card, Loading, Pill, Toggle, useToast } from '../../components/ui.jsx';
import { RecordFields, TopPanels, blankValues, withComputed } from '../../components/RecordForm.jsx';
import { PANEL_LIMITS, panelSettings } from '../../../../shared/panels.js';
import { LIMITS, SYSTEM_REQUIRED, validateConfig } from '../../../../shared/formRules.js';
import { ACCESSION_LIMITS, accessionSettings, formatAccession } from '../../../../shared/accession.js';
import { BOOK_NUMBER_STYLES, MAX_CODE, SCHEMES, SCHEME_CODES } from '../../../../shared/classification.js';

const TYPES = [
  { value: 'text', label: 'Text' },
  { value: 'textarea', label: 'Long text' },
  { value: 'number', label: 'Number' },
  { value: 'select', label: 'Drop-down list' },
  { value: 'date', label: 'Date' },
  { value: 'checkbox', label: 'Tick box (yes / no)' },
];
const typeLabel = (t) => TYPES.find((x) => x.value === t)?.label || t;
const AUTO_NOTE = {
  accession: 'Numbers come from one counter in the database, so two computers never get the same number. With a quantity, each copy gets the next number.',
  rfid: 'Read from the RFID pad for each copy.',
  quantity: 'How many copies of this book to save at once. Hide it to always save one copy.',
  bookNumber: 'Filled automatically from the author: first three letters of the surname (or a Cutter number, see below). It stays the same for every classification scheme. The operator can change it.',
  callNumber: 'Filled automatically from the class number (in the chosen scheme, found by the ISBN lookup) and the book number, e.g. "005.133 KER". It updates when either changes. The operator can change it; a changed value is kept.',
};

/** What each built-in field is for, shown when the admin gave it another label (e.g. "Department" on the class number). */
const BUILTIN_MEANING = {
  isbn: 'ISBN', language: 'Language', title: 'Title', subtitle: 'Subtitle', edition: 'Edition', author: 'Author, surname first',
  otherAuthors: 'Other authors', publisher: 'Publisher', place: 'Place of publication', year: 'Year', pages: 'Pages', series: 'Series',
  price: 'Price', keywords: 'Subject keywords', classScheme: 'Classification scheme', ddc: 'Class number', supplier: 'Supplier and bill number',
  cd: 'Comes with a CD', cdNumber: 'CD number', damaged: 'Damaged', withdrawn: 'Withdrawn',
};

const keyFromLabel = (label, taken) => {
  const base = `c_${String(label).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'field'}`;
  let k = base; let i = 2;
  while (taken.has(k)) k = `${base}_${i++}`;
  return k;
};
const numOrEmpty = (v) => (v === null || v === undefined ? '' : v);
const toNum = (v) => (v === '' || v === null || v === undefined ? null : Number(v));

/** The form settings as JSON, without what the server sets on save. */
const bodyOf = (c, words) => JSON.stringify({ ...c, spellWords: words, version: undefined, updatedAt: undefined, updatedBy: undefined });

export default function FormSettings() {
  const toast = useToast();
  const [saved, setSaved] = useState(null);
  const [cfg, setCfg] = useState(null);
  const [error, setError] = useState(null);
  const [sel, setSel] = useState(null); // selected field key
  const [newKeys, setNewKeys] = useState(() => new Set()); // custom fields not saved yet (key follows label)
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [wordsText, setWordsText] = useState('');

  // Changes are stored only when the admin clicks "Save changes".
  // The form is compared without version / updatedAt / updatedBy, which the server sets.
  const sentRef = useRef(null); // the form as last saved
  const [savedAt, setSavedAt] = useState(null);

  const load = (c) => { setSaved(c); setCfg(structuredClone(c)); setWordsText(c.spellWords.join('\n')); setNewKeys(new Set()); sentRef.current = bodyOf(c, c.spellWords); };
  useEffect(() => { api.get('/form-config').then(load).catch((e) => setError(e.message)); }, []);

  const body = useMemo(() => (cfg ? bodyOf(cfg, wordsList(wordsText)) : null), [cfg, wordsText]);
  const dirty = !!(saved && body && body !== sentRef.current);
  // Same rules the server applies on save (shared/formRules.js)
  const problems = useMemo(() => (cfg ? validateConfig(cfg) : []), [cfg]);
  const problemsByKey = useMemo(() => {
    const m = {};
    for (const p of problems) if (p.key) (m[p.key] ||= []).push(p);
    return m;
  }, [problems]);
  const formProblems = problems.filter((p) => !p.key);

  // Warn before closing the tab with unsaved changes
  useEffect(() => {
    const h = (e) => { if (dirty) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);
  // ... and before leaving this screen inside the app (menu links, the Settings tabs, Log out)
  const rootRef = useRef(null);
  useEffect(() => {
    if (!dirty) return undefined;
    const onClick = (e) => {
      const el = e.target.closest?.('a[href], .tabs-pill button, [data-leave]');
      if (!el || rootRef.current?.contains(el)) return;
      if (el.tagName === 'A' && (el.target === '_blank' || el.hasAttribute('download'))) return;
      if (!window.confirm('The New record form has changes that are not saved.\n\nOK: leave and lose the changes.\nCancel: stay here, then click "Save changes".')) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [dirty]);

  if (!cfg) return <Loading error={error} />;

  const field = cfg.fields.find((f) => f.key === sel);
  const locked = (f, p) => f.lock?.includes(p);

  const updateField = (key, patch) => setCfg((c) => {
    const fields = c.fields.map((f) => {
      if (f.key !== key) return f;
      const next = { ...f, ...patch };
      if (patch.type && patch.type !== 'select' && f.type === 'select' && !f.builtin) next.options = f.options;
      if (!['text', 'textarea'].includes(next.type)) next.spellcheck = false;
      if (patch.type === 'checkbox') { next.defaultValue = '0'; next.placeholder = ''; next.pattern = ''; next.minLength = null; next.maxLength = null; }
      if (patch.type && patch.type !== 'checkbox' && f.type === 'checkbox') next.defaultValue = '';
      // A hidden field cannot be mandatory (system fields too); making a field mandatory shows it
      if (patch.required === true) next.visible = true;
      if (!next.visible) next.required = false;
      return next;
    });
    return { ...c, fields };
  });

  const renameNewKey = (oldKey, label) => {
    const taken = new Set(cfg.fields.map((f) => f.key).filter((k) => k !== oldKey));
    const key = keyFromLabel(label, taken);
    if (key === oldKey) return;
    setCfg((c) => ({ ...c, fields: c.fields.map((f) => (f.key === oldKey ? { ...f, key } : f)) }));
    setNewKeys((s) => { const n = new Set(s); n.delete(oldKey); n.add(key); return n; });
    setSel(key);
  };

  const move = (key, dir) => setCfg((c) => {
    const f = c.fields.find((x) => x.key === key);
    const same = c.fields.filter((x) => x.section === f.section);
    const idx = same.indexOf(f);
    const swap = same[idx + dir];
    if (!swap) return c;
    const fields = [...c.fields];
    const a = fields.indexOf(f); const b = fields.indexOf(swap);
    [fields[a], fields[b]] = [fields[b], fields[a]];
    return { ...c, fields };
  });

  const moveSection = (name, dir) => setCfg((c) => {
    const s = [...c.sections]; const i = s.indexOf(name); const j = i + dir;
    if (j < 0 || j >= s.length) return c;
    [s[i], s[j]] = [s[j], s[i]];
    return { ...c, sections: s };
  });

  const addSection = () => {
    const name = window.prompt('Name of the new section:');
    if (!name?.trim()) return;
    if (name.trim().length > LIMITS.section) { toast.warning(`A section name can have at most ${LIMITS.section} characters.`, { title: 'Name too long' }); return; }
    if (cfg.sections.some((s) => s.toLowerCase() === name.trim().toLowerCase())) { toast.warning('A section with that name already exists. Choose another name.', { title: 'Name already used' }); return; }
    setCfg((c) => ({ ...c, sections: [...c.sections, name.trim()] }));
  };
  const renameSection = (name) => {
    const next = window.prompt('Rename section:', name)?.trim();
    if (!next || next === name) return;
    if (next.length > LIMITS.section) { toast.warning(`A section name can have at most ${LIMITS.section} characters.`, { title: 'Name too long' }); return; }
    if (cfg.sections.some((s) => s !== name && s.toLowerCase() === next.toLowerCase())) { toast.warning('A section with that name already exists. Choose another name.', { title: 'Name already used' }); return; }
    setCfg((c) => ({ ...c, sections: c.sections.map((s) => (s === name ? next : s)), fields: c.fields.map((f) => (f.section === name ? { ...f, section: next } : f)) }));
  };
  const deleteSection = (name) => {
    if (cfg.fields.some((f) => f.section === name)) { toast.warning('This section still has fields. Move them to another section or delete them first.', { title: 'Section not empty' }); return; }
    setCfg((c) => ({ ...c, sections: c.sections.filter((s) => s !== name) }));
  };

  const addField = (section = cfg.sections[0]) => {
    const taken = new Set(cfg.fields.map((f) => f.key));
    const key = keyFromLabel('New field', taken);
    const f = {
      key, label: 'New field', section, type: 'text', width: 1, visible: true, required: false, readOnly: false,
      defaultValue: '', placeholder: '', help: '', options: [], minLength: null, maxLength: null, min: null, max: null,
      pattern: '', patternMessage: '', spellcheck: false, mono: false, builtin: false, auto: null, lock: [], showIf: '',
    };
    const fields = [...cfg.fields];
    const lastInSection = fields.map((x) => x.section).lastIndexOf(section);
    fields.splice(lastInSection + 1, 0, f);
    setCfg({ ...cfg, fields });
    setNewKeys((s) => new Set(s).add(key));
    setSel(key);
  };

  const deleteField = (f) => {
    if (f.builtin) return;
    if (!newKeys.has(f.key) && !window.confirm(`Delete the field "${f.label}"? Values already saved in records are kept, but the field leaves the form.`)) return;
    setCfg((c) => ({ ...c, fields: c.fields.filter((x) => x.key !== f.key) }));
    if (sel === f.key) setSel(null);
  };

  const save = async () => {
    if (problems.length) {
      const first = problems.find((p) => p.key);
      setSel(first ? first.key : null);
      toast.warning(problems.length === 1 ? problems[0].message : `${problems.length} settings are marked in red. Fix them, then save again.`, { title: 'Not saved yet' });
      return;
    }
    setBusy(true);
    try {
      const r = await api.put('/admin/form-config', { ...cfg, spellWords: wordsList(wordsText) });
      setSavedAt(new Date());
      load(r);
      toast.success('Operators see the new form the next time they open New record.', { title: 'Form saved' });
    } catch (e) {
      const first = e.data?.problems?.find((p) => p.key);
      if (first) setSel(first.key);
      toast.error(e.message, { title: 'Form not saved' });
    } finally { setBusy(false); }
  };
  const reset = async () => {
    if (!window.confirm('Put the New record form back to the default fields? Custom fields are removed from the form.')) return;
    const r = await api.post('/admin/form-config/reset');
    load(r); setSel(null);
    toast.success('The form is back to the default fields.', { title: 'Form reset' });
  };

  const visibleCount = cfg.fields.filter((f) => f.visible).length;
  const requiredCount = cfg.fields.filter((f) => f.visible && f.required && !f.auto).length;
  const customCount = cfg.fields.filter((f) => !f.builtin).length;

  return (
    <div className="page" ref={rootRef}>
      <div className="card fb-toolbar">
        <div>
          <div className="card-title">New book record form</div>
          <div className="tiny muted" style={{ marginTop: 3 }}>
            {visibleCount} fields shown · {requiredCount} mandatory · {customCount} custom
            {saved.updatedAt && <> · last saved {new Date(saved.updatedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}{saved.updatedBy ? ` by ${saved.updatedBy}` : ''}</>}
          </div>
        </div>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          {problems.length > 0 && <Pill tone="red">{problems.length} problem{problems.length > 1 ? 's' : ''} to fix</Pill>}
          {dirty ? <Pill tone="amber">Not saved. Click Save changes</Pill>
            : savedAt ? <Pill tone="green">Saved {savedAt.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}</Pill>
              : null}
          <button className="btn" onClick={() => setPreview((p) => !p)}>{preview ? 'Hide preview' : 'Preview operator screen'}</button>
          <button className="btn" onClick={reset}>Reset to default</button>
          {dirty && <button className="btn" disabled={busy} onClick={() => { if (window.confirm('Discard the changes you have not saved?')) { load(saved); setSel(null); } }}>Discard changes</button>}
          <button className="btn btn-primary" disabled={!dirty || busy} onClick={save} title={problems.length ? 'Fix the problems marked in red first' : undefined}>{busy ? 'Saving…' : 'Save changes'}</button>
        </div>
      </div>

      {problems.length > 0 && (
        <div className="fb-problems" role="alert">
          <b>Fix these before saving</b>
          <ul>
            {problems.slice(0, 8).map((p, i) => (
              <li key={i}>{p.key ? <button onClick={() => setSel(p.key)}>{p.message}</button> : p.message}</li>
            ))}
            {problems.length > 8 && <li>and {problems.length - 8} more</li>}
          </ul>
        </div>
      )}

      {preview && (
        <Card title="Preview" right="This is how operators will see the form" style={{ marginBottom: 12 }}>
          <TopPanels config={cfg} disabled />
          <RecordFields
            config={cfg}
            values={withComputed(blankValues(cfg, formatAccession(1, accessionSettings(cfg))), cfg)}
            display={{ ...(accessionSettings(cfg).mode === 'manual' ? {} : { accession: formatAccession(1, accessionSettings(cfg)) }), rfid: 'Read when the tag is placed' }}
            unlock={accessionSettings(cfg).mode === 'manual' ? ['accession'] : []}
            disabled
          />
        </Card>
      )}

      <div className="grid fb-grid">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {cfg.sections.map((name, si) => {
            const fields = cfg.fields.filter((f) => f.section === name);
            return (
              <div className="card" key={name} style={{ padding: 0 }}>
                <div className="fb-sec-head">
                  <div className="row" style={{ gap: 6 }}>
                    <button className="ord-btn" disabled={si === 0} onClick={() => moveSection(name, -1)} title="Move section up">↑</button>
                    <button className="ord-btn" disabled={si === cfg.sections.length - 1} onClick={() => moveSection(name, 1)} title="Move section down">↓</button>
                    <span className="form-sec" style={{ border: 0, margin: 0, padding: 0 }}>{name}</span>
                    <span className="tiny muted">{fields.length} field{fields.length === 1 ? '' : 's'}</span>
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    <button className="btn btn-sm" onClick={() => addField(name)}>+ Add field</button>
                    <button className="btn btn-sm btn-ghost" onClick={() => renameSection(name)}>Rename</button>
                    <button className="btn btn-sm btn-ghost" onClick={() => deleteSection(name)} disabled={fields.length > 0} title={fields.length ? 'Only an empty section can be deleted' : 'Delete section'}>Delete</button>
                  </div>
                </div>
                <div className="table-scroll"><table className="table fb-table">
                  <thead><tr><th style={{ width: 54 }}>Order</th><th>Field</th><th>Type</th><th className="c">Shown</th><th className="c">Mandatory</th><th /></tr></thead>
                  <tbody>
                    {fields.map((f, i) => (
                      <tr key={f.key} className={`clickable ${sel === f.key ? 'hl' : ''} ${f.visible ? '' : 'fb-hidden'}`} onClick={() => setSel(f.key)}>
                        <td onClick={(e) => e.stopPropagation()}>
                          <button className="ord-btn" disabled={i === 0} onClick={() => move(f.key, -1)} title="Move up">↑</button>
                          <button className="ord-btn" disabled={i === fields.length - 1} onClick={() => move(f.key, 1)} title="Move down">↓</button>
                        </td>
                        <td>
                          <div className="bold">{f.label}</div>
                          <div className="row" style={{ gap: 4, marginTop: 3, flexWrap: 'wrap' }}>
                            <span className="tiny mono muted">{f.key}</span>
                            {f.auto && !f.manual && <span className="mini-badge">System</span>}
                            {!f.builtin && <span className="mini-badge blue">Custom</span>}
                            {f.spellcheck && <span className="mini-badge">Spell check</span>}
                            {f.readOnly && !f.auto && <span className="mini-badge">Read-only</span>}
                            {f.pattern && <span className="mini-badge">Pattern</span>}
                            {f.type === 'checkbox' && <span className="mini-badge">{f.defaultValue === '1' ? 'Ticked by default' : 'Not ticked by default'}</span>}
                            {f.showIf && <span className="mini-badge blue">Only when "{cfg.fields.find((x) => x.key === f.showIf)?.label || f.showIf}" is ticked</span>}
                            {problemsByKey[f.key] && <span className="mini-badge red">{problemsByKey[f.key].length} to fix</span>}
                          </div>
                        </td>
                        <td className="muted small">{typeLabel(f.type)}{f.type === 'select' ? ` (${f.options.length})` : ''}</td>
                        <td className="c" onClick={(e) => e.stopPropagation()}>
                          {locked(f, 'visible') ? <span className="tiny muted">Always</span> : <Toggle on={f.visible} onChange={(v) => updateField(f.key, { visible: v })} />}
                        </td>
                        <td className="c" onClick={(e) => e.stopPropagation()}>
                          <Toggle
                            on={f.required}
                            disabled={locked(f, 'required')}
                            title={locked(f, 'required') ? SYSTEM_REQUIRED[f.key]?.hint || 'Fixed for this system field' : f.required ? 'Mandatory: click to make optional' : 'Optional: click to make mandatory'}
                            onChange={(v) => updateField(f.key, { required: v })}
                          />
                        </td>
                        <td className="r" onClick={(e) => e.stopPropagation()}>
                          <button className="btn btn-sm btn-ghost" onClick={() => setSel(f.key)}>Edit</button>
                          {!f.builtin && <button className="btn btn-sm btn-ghost" style={{ color: 'var(--red)' }} onClick={() => deleteField(f)}>Delete</button>}
                        </td>
                      </tr>
                    ))}
                    {!fields.length && <tr><td colSpan={6} className="muted small">No fields. Add one, or move fields here from another section.</td></tr>}
                  </tbody>
                </table></div>
              </div>
            );
          })}
          <button className="btn" style={{ alignSelf: 'flex-start' }} onClick={addSection}>+ Add section</button>
        </div>

        <div className="fb-side">
          {field ? (
            <FieldEditor
              key={field.key}
              f={field}
              sections={cfg.sections}
              isNew={newKeys.has(field.key)}
              problems={problemsByKey[field.key] || []}
              accession={accessionSettings(cfg)}
              tickBoxes={cfg.fields.filter((x) => x.type === 'checkbox' && x.key !== field.key)}
              onAccession={(patch) => setCfg((c) => ({ ...c, accession: { ...accessionSettings(c), ...patch } }))}
              onChange={(patch) => updateField(field.key, patch)}
              onLabel={(label) => updateField(field.key, { label })}
              onLabelDone={() => { if (newKeys.has(field.key) && field.label.trim()) renameNewKey(field.key, field.label); }}
              onDelete={() => deleteField(field)}
              onClose={() => setSel(null)}
            />
          ) : (
            <Card title="Form options">
              {formProblems.map((p, i) => <div key={i} className="fb-err" style={{ marginBottom: 6 }}>{p.message}</div>)}
              <div className="set-row">
                <div><div className="small">Look up book details from the ISBN</div><div className="tiny muted">Fills title, author, publisher, year, pages and subjects</div></div>
                <Toggle on={cfg.isbnLookup} onChange={(v) => setCfg({ ...cfg, isbnLookup: v })} />
              </div>
              <div className="set-row">
                <div><div className="small">Most copies in one save</div><div className="tiny muted">Upper limit for the Quantity field</div></div>
                <input className="set-input" type="number" min={1} max={LIMITS.maxQuantity} step={1} value={cfg.maxQuantity}
                  onChange={(e) => {
                    const max = Math.max(1, Math.min(LIMITS.maxQuantity, Math.round(Number(e.target.value)) || 1));
                    setCfg({ ...cfg, maxQuantity: max, fields: cfg.fields.map((f) => (f.auto === 'quantity' ? { ...f, max } : f)) });
                  }} />
              </div>
              <PanelsEditor cfg={cfg} problems={formProblems} onChange={(panels) => setCfg({ ...cfg, panels })} />
              <div style={{ marginTop: 10 }}>
                <div className="small">Words the spell check accepts</div>
                <div className="tiny muted" style={{ marginBottom: 6 }}>One per line. Names, local places, subject terms that should never be flagged.</div>
                <textarea className="fb-input" rows={6} value={wordsText} onChange={(e) => setWordsText(e.target.value)} placeholder={'Thiruvalluvar\nKalvi\nNanotronics'} />
              </div>
              <div className="tiny muted" style={{ marginTop: 10, lineHeight: 1.5 }}>Click a field on the left to change its label, type, section, width, default value, validation and spell check.</div>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

function Row({ label, children, hint, error }) {
  return (
    <div className="fb-row">
      <label className="small">{label}</label>
      {children}
      {error ? <div className="fb-err">{error}</div> : hint && <div className="tiny muted" style={{ marginTop: 3 }}>{hint}</div>}
    </div>
  );
}

/** Settings for the two boxes above the form: show or hide, heading, hint, button label. */
function PanelsEditor({ cfg, problems, onChange }) {
  const p = panelSettings(cfg);
  const set = (box, patch) => onChange({ ...p, [box]: { ...p[box], ...patch } });
  const err = (prop) => problems.find((x) => x.prop === prop)?.message;
  const input = (box, prop, label, placeholder) => (
    <Row label={label} error={err(`panels.${box}.${prop}`)}>
      <input className={`fb-input${err(`panels.${box}.${prop}`) ? ' bad' : ''}`} maxLength={PANEL_LIMITS[prop]} value={p[box][prop] ?? ''} placeholder={placeholder} onChange={(e) => set(box, { [prop]: e.target.value })} />
    </Row>
  );
  return (
    <div style={{ marginTop: 10 }}>
      <div className="fb-group">Boxes above the form</div>
      <div className="set-row">
        <div><div className="small">Scan box</div><div className="tiny muted">Hint for scanning, and a button that puts the cursor in the ISBN field</div></div>
        <Toggle on={p.scan.visible} onChange={(v) => set('scan', { visible: v })} />
      </div>
      {p.scan.visible && (
        <div className="panel-edit">
          {input('scan', 'title', 'Heading', 'Scan the ISBN barcode')}
          {input('scan', 'help', 'Hint', 'Title, author, publisher and more fill in from the ISBN')}
          {input('scan', 'button', 'Button label', 'Scan')}
        </div>
      )}
      <div className="set-row">
        <div><div className="small">RFID box</div><div className="tiny muted">Reminder about the RFID tag. With several copies it says how many tags are needed.</div></div>
        <Toggle on={p.rfid.visible} onChange={(v) => set('rfid', { visible: v })} />
      </div>
      {p.rfid.visible && (
        <div className="panel-edit">
          {input('rfid', 'title', 'Heading', 'RFID tag')}
          {input('rfid', 'help', 'Hint', 'Read and verified when the tag is placed')}
        </div>
      )}
      <div className="tiny muted" style={{ lineHeight: 1.5 }}>While an ISBN is being looked up, the scan box shows the progress instead of your hint. Use "Preview operator screen" to see the result.</div>
    </div>
  );
}

function wordsList(text) {
  return [...new Set(String(text).split(/[\n,]+/).map((w) => w.trim()).filter(Boolean))];
}

/**
 * Class number drop-down (e.g. "Department"): the class number of each option in every scheme.
 * The operator's choice stays as picked; the call number uses the number for the chosen scheme.
 */
function ClassCodes({ f, onChange }) {
  const codes = f.classCodes || {};
  const set = (option, scheme, value) => {
    const row = { ...(codes[option] || {}), [scheme]: value.replace(/^\s+/, '').slice(0, MAX_CODE) };
    if (!row[scheme]) delete row[scheme];
    const next = { ...codes, [option]: row };
    if (!Object.keys(row).length) delete next[option];
    onChange({ classCodes: next });
  };
  return (
    <Row label="Class number of each option" hint="Used in the call number. When the operator changes the classification scheme, the choice stays and the call number takes the number for that scheme. Leave a box empty to use the option's name.">
      <div style={{ overflowX: 'auto' }}>
        <table className="table" style={{ margin: 0 }}>
          <thead><tr><th>{f.label}</th>{SCHEME_CODES.map((s) => <th key={s} title={SCHEMES[s].name}>{s}</th>)}</tr></thead>
          <tbody>
            {f.options.map((o) => (
              <tr key={o}>
                <td className="small bold" style={{ whiteSpace: 'nowrap' }}>{o}</td>
                {SCHEME_CODES.map((s) => (
                  <td key={s} style={{ padding: '4px 3px' }}>
                    <input className="fb-input mono" style={{ minWidth: 64, height: 28 }} value={codes[o]?.[s] || ''} placeholder={SCHEMES[s].example}
                      onChange={(e) => set(o, s, e.target.value)} aria-label={`${o}: ${s} number`} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Row>
  );
}

function FieldEditor({ f, sections, isNew, problems = [], accession, onAccession, tickBoxes = [], onChange, onLabel, onLabelDone, onDelete, onClose }) {
  const lock = (p) => f.lock?.includes(p);
  // Message for one setting, and a red border for its input
  const err = (...props) => problems.filter((p) => props.includes(p.prop)).map((p) => p.message).join(' ') || null;
  const bad = (...props) => (err(...props) ? ' bad' : '');
  const typeChoices = f.builtin ? TYPES.filter((t) => (f.allowTypes || [f.type]).includes(t.value)) : TYPES;
  const [optionsText, setOptionsText] = useState(f.options.join('\n'));
  const isText = ['text', 'textarea'].includes(f.type);

  const check = (prop, label, hint) => (
    <label className={`fb-check ${lock(prop) ? 'off' : ''}`} title={lock(prop) ? 'Fixed for this system field' : undefined}>
      <input type="checkbox" checked={!!f[prop]} disabled={lock(prop)} onChange={(e) => onChange({ [prop]: e.target.checked })} />
      <span><span className="small">{label}</span>{hint && <span className="tiny muted" style={{ display: 'block' }}>{hint}</span>}</span>
    </label>
  );

  return (
    <div className="card">
      <div className="between" style={{ marginBottom: 10 }}>
        <div>
          <div className="card-title">{f.label || 'Field'}</div>
          <div className="tiny muted mono" style={{ marginTop: 2 }}>{f.key}{isNew ? ' (made from the label)' : ''}</div>
        </div>
        <button className="btn btn-sm btn-ghost" onClick={onClose} aria-label="Close">✕</button>
      </div>
      {f.auto && <div className="fb-note">{AUTO_NOTE[f.auto]}</div>}
      {f.builtin && BUILTIN_MEANING[f.key] && f.label.trim().toLowerCase() !== BUILTIN_MEANING[f.key].toLowerCase() && (
        <div className="fb-note">Built-in field: the app uses it as <b>{BUILTIN_MEANING[f.key]}</b>{f.key === 'ddc' ? ' (it makes the call number)' : ''}. Renaming it does not change what it is used for.</div>
      )}
      {problems.length > 0 && (
        <div className="fb-err" role="alert" style={{ marginBottom: 8 }}>
          <b>{problems.length === 1 ? '1 problem' : `${problems.length} problems`} in this field:</b> {problems.map((p) => p.message).join(' ')}
        </div>
      )}
      {f.auto === 'bookNumber' && (
        <Row label="Book number style">
          <div className="seg">
            {Object.entries(BOOK_NUMBER_STYLES).map(([k, label]) => (
              <button key={k} className={(f.style || 'surname3') === k ? 'on' : ''} onClick={() => onChange({ style: k })} title={label}>
                {k === 'cutter' ? 'Cutter (WorldCat)' : 'First 3 letters'}
              </button>
            ))}
          </div>
          <div className="tiny muted" style={{ marginTop: 4, lineHeight: 1.45 }}>{BOOK_NUMBER_STYLES[f.style || 'surname3']} The book number stays the same when the classification scheme changes.</div>
        </Row>
      )}

      <Row label="Label" error={err('label', 'key')}>
        <input className={'fb-input' + bad('label', 'key')} maxLength={LIMITS.label} value={f.label} onChange={(e) => onLabel(e.target.value)} onBlur={onLabelDone} autoFocus={isNew} />
      </Row>
      <div className="grid g2" style={{ gap: 8 }}>
        <Row label="Section" error={err('section')}>
          <select className="fb-input" value={f.section} onChange={(e) => onChange({ section: e.target.value })}>
            {sections.map((s) => <option key={s}>{s}</option>)}
          </select>
        </Row>
        <Row label="Type" hint={f.builtin && typeChoices.length > 1 ? 'Books already saved keep their values. New records use the new type.' : !f.builtin ? undefined : 'Fixed: the app depends on this type.'}>
          <select className="fb-input" value={f.type} disabled={lock('type') || typeChoices.length < 2} onChange={(e) => onChange({ type: e.target.value })} title={lock('type') ? 'Fixed for this system field' : undefined}>
            {typeChoices.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </select>
        </Row>
      </div>
      <Row label="Width on the form">
        <div className="seg">
          {[1, 2, 3, 4].map((w) => <button key={w} className={f.width === w ? 'on' : ''} onClick={() => onChange({ width: w })}>{w === 4 ? 'Full row' : `${w}/4`}</button>)}
        </div>
      </Row>

      {f.type === 'select' && lock('options') && (
        <Row label="Options" hint="Fixed for this field. Choose the default below.">
          <div className="small">{f.options.join(', ')}</div>
        </Row>
      )}
      {f.type === 'select' && !lock('options') && (
        <Row label="Options" hint="One per line. The operator picks from this list." error={err('options')}>
          <textarea className={'fb-input' + bad('options')} rows={5} value={optionsText}
            onChange={(e) => { setOptionsText(e.target.value); onChange({ options: [...new Set(e.target.value.split('\n').map((o) => o.trim()).filter(Boolean))] }); }} />
        </Row>
      )}
      {f.type === 'select' && !['classScheme', 'ddc'].includes(f.key) && (
        <label className="fb-check" style={{ marginTop: -4, marginBottom: 10 }}>
          <input type="checkbox" checked={!!f.allowAdd} onChange={(e) => onChange({ allowAdd: e.target.checked })} />
          <span><span className="small">Operators can add a new option</span><span className="tiny muted" style={{ display: 'block' }}>Shows "+ Add new {String(f.label || 'option').toLowerCase()}…" in the list, e.g. a new library. It is added to this list for everyone.</span></span>
        </label>
      )}
      {f.key === 'ddc' && f.type === 'select' && <ClassCodes f={f} onChange={onChange} />}

      {f.type === 'checkbox' && (
        <Row label="On a new record" hint="The operator can still tick or untick it." error={err('defaultValue')}>
          <div className="seg">
            <button className={f.defaultValue !== '1' ? 'on' : ''} onClick={() => onChange({ defaultValue: '0' })}>Not ticked</button>
            <button className={f.defaultValue === '1' ? 'on' : ''} onClick={() => onChange({ defaultValue: '1' })}>Ticked</button>
          </div>
        </Row>
      )}
      {!lock('defaultValue') && f.type !== 'checkbox' && (
        <Row label="Default value" hint="Filled in on every new record. The operator can change it." error={err('defaultValue')}>
          {f.type === 'select' ? (
            <select className={'fb-input' + bad('defaultValue')} value={f.defaultValue} onChange={(e) => onChange({ defaultValue: e.target.value })}>
              <option value="">None</option>
              {f.options.map((o) => <option key={o}>{o}</option>)}
            </select>
          ) : (
            <input className={'fb-input' + bad('defaultValue')} maxLength={LIMITS.defaultValue} type={f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : 'text'} value={f.defaultValue} onChange={(e) => onChange({ defaultValue: e.target.value })} />
          )}
        </Row>
      )}
      {!f.auto && f.type !== 'checkbox' && (
        <>
          <Row label="Placeholder" hint="Grey example text shown in an empty field." error={err('placeholder')}>
            <input className="fb-input" maxLength={LIMITS.placeholder} value={f.placeholder} onChange={(e) => onChange({ placeholder: e.target.value })} />
          </Row>
        </>
      )}
      {!f.auto && (
        <Row label="Show only when" hint={tickBoxes.length ? 'The field appears only while that box is ticked, e.g. CD number only for a book with a CD.' : 'Add a tick box field to use this.'} error={err('showIf')}>
          <select className={'fb-input' + bad('showIf')} value={f.showIf || ''} onChange={(e) => onChange({ showIf: e.target.value })} disabled={!tickBoxes.length && !f.showIf}>
            <option value="">Always (when shown)</option>
            {tickBoxes.map((t) => <option key={t.key} value={t.key}>"{t.label}" is ticked</option>)}
          </select>
        </Row>
      )}
      <Row label="Help text" hint="Shown under the field." error={err('help')}>
        <input className="fb-input" maxLength={LIMITS.help} value={f.help} onChange={(e) => onChange({ help: e.target.value })} />
      </Row>

      <div className="fb-group">Rules</div>
      {check('visible', 'Show on the form', lock('visible') ? 'Always shown' : 'Hidden fields are not checked')}
      {check('required', f.type === 'checkbox' ? 'Must be ticked' : 'Mandatory', f.auto ? SYSTEM_REQUIRED[f.key]?.hint : f.type === 'checkbox' ? 'The record cannot be saved unless this box is ticked' : f.showIf ? 'Mandatory only while the box above is ticked' : 'The record cannot be saved while it is empty')}
      {err('visible', 'required') && <div className="fb-err">{err('visible', 'required')}</div>}
      {!f.auto && f.type !== 'checkbox' && check('readOnly', 'Read-only', 'Shows the default value; the operator cannot change it')}
      {isText && !f.auto && check('spellcheck', 'Spell check', 'Flags misspelt words and suggests fixes')}
      {f.type !== 'checkbox' && check('mono', 'Fixed-width font', 'Good for codes and numbers')}

      {!f.auto && f.type !== 'select' && f.type !== 'date' && f.type !== 'checkbox' && (
        <>
          <div className="fb-group">Validation</div>
          {f.type === 'number' ? (
            <div className="grid g2" style={{ gap: 8 }}>
              <Row label="Lowest value" error={err('min')}><input className={'fb-input' + bad('min')} type="number" value={numOrEmpty(f.min)} onChange={(e) => onChange({ min: toNum(e.target.value) })} /></Row>
              <Row label="Highest value" error={err('max')}><input className={'fb-input' + bad('max')} type="number" value={numOrEmpty(f.max)} onChange={(e) => onChange({ max: toNum(e.target.value) })} /></Row>
            </div>
          ) : (
            <div className="grid g2" style={{ gap: 8 }}>
              <Row label="Fewest characters" error={err('minLength')}><input className={'fb-input' + bad('minLength')} type="number" min={0} step={1} value={numOrEmpty(f.minLength)} onChange={(e) => onChange({ minLength: toNum(e.target.value) })} /></Row>
              <Row label="Most characters" error={err('maxLength')}><input className={'fb-input' + bad('maxLength')} type="number" min={1} max={LIMITS.text} step={1} value={numOrEmpty(f.maxLength)} onChange={(e) => onChange({ maxLength: toNum(e.target.value) })} /></Row>
            </div>
          )}
          {f.type !== 'number' && (
            <>
              <Row label="Pattern (regular expression)" hint={'The whole value must match. Example: \\d{4} for a 4-digit year, [A-Z]{2}-\\d+ for codes like BK-1024.'} error={err('pattern')}>
                <input className={'fb-input mono' + bad('pattern')} value={f.pattern} onChange={(e) => onChange({ pattern: e.target.value })} placeholder="optional" />
              </Row>
              {f.pattern && (
                <Row label="Message when it does not match" error={err('patternMessage')}>
                  <input className="fb-input" maxLength={LIMITS.patternMessage} value={f.patternMessage} onChange={(e) => onChange({ patternMessage: e.target.value })} placeholder={`${f.label} is not in the right format.`} />
                </Row>
              )}
              <PatternTest pattern={f.pattern} />
            </>
          )}
        </>
      )}
      {f.auto === 'accession' && <AccessionNumbering a={accession} onChange={onAccession} err={err} bad={bad} />}

      {f.auto === 'quantity' && (
        <Row label="Highest quantity" hint="Change it with 'Most copies in one save' under Form options.">
          <input className="fb-input" value={f.max ?? ''} disabled />
        </Row>
      )}

      {!f.builtin && (
        <button className="btn btn-sm" style={{ marginTop: 12, color: 'var(--red)' }} onClick={onDelete}>Delete this field</button>
      )}
    </div>
  );
}

/** Settings > New record form > Accession number: how numbers are given and what they look like. */
function AccessionNumbering({ a, onChange, err, bad }) {
  const toast = useToast();
  const [status, setStatus] = useState(null); // { next, nextFormatted, highestUsed, withoutAccession }
  const [nextText, setNextText] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => api.get('/admin/accession').then((r) => { setStatus(r); setNextText(String(r.next)); }).catch(() => {});
  useEffect(() => { load(); }, []);

  const setNext = async () => {
    const n = Number(nextText);
    if (!Number.isInteger(n) || n < 1) { toast.warning('Type a whole number above 0, for example 73453.', { title: 'Number not valid' }); return; }
    if (!window.confirm(`Start the next accession number at ${formatAccession(n, a)}? All computers will continue from this number.`)) return;
    setBusy(true);
    try { const r = await api.put('/admin/accession/next', { next: n }); setStatus(r); setNextText(String(r.next)); toast.success(`Every computer continues from ${formatAccession(r.next, a)}.`, { title: 'Next number set' }); } catch (e) { toast.error(e.message, { title: 'Next number not changed' }); } finally { setBusy(false); }
  };

  const sample = formatAccession(status?.next ?? 1, a);
  return (
    <>
      <div className="fb-group">Numbering</div>
      <Row label="How numbers are given" error={err('accession.mode')}>
        <div className="tiny muted" style={{ lineHeight: 1.45 }}>
          Given automatically on save.
        </div>
      </Row>
      <div className="grid g2" style={{ gap: 8 }}>
        <Row label="Prefix" hint="Before the number, e.g. LIB/" error={err('accession.prefix')}>
          <input className={'fb-input mono' + bad('accession.prefix')} maxLength={ACCESSION_LIMITS.prefix} value={a.prefix} placeholder="none" onChange={(e) => onChange({ prefix: e.target.value.replace(/\s/g, '') })} />
        </Row>
        <Row label="Suffix" hint="After the number, e.g. /2026" error={err('accession.suffix')}>
          <input className={'fb-input mono' + bad('accession.suffix')} maxLength={ACCESSION_LIMITS.suffix} value={a.suffix} placeholder="none" onChange={(e) => onChange({ suffix: e.target.value.replace(/\s/g, '') })} />
        </Row>
      </div>
      <Row label="Digits" hint="The number is padded with zeros to this length." error={err('accession.digits')}>
        <input className={'fb-input' + bad('accession.digits')} type="number" min={ACCESSION_LIMITS.minDigits} max={ACCESSION_LIMITS.maxDigits} step={1} value={a.digits}
          onChange={(e) => onChange({ digits: e.target.value === '' ? '' : Number(e.target.value) })} />
      </Row>
      <div className="acc-preview">
        <span className="tiny muted">Next number will look like</span>
        <b className="mono">{sample}</b>
        <span className="tiny muted">then {formatAccession((status?.next ?? 1) + 1, a)}, {formatAccession((status?.next ?? 1) + 2, a)} …</span>
      </div>
      <div className="tiny muted" style={{ marginTop: -4, marginBottom: 10 }}>Format changes take effect when you save the form.</div>

      <div className="fb-group">Counter in the database</div>
      {status ? (
        <>
          <div className="between small" style={{ marginBottom: 4 }}><span>Highest number used</span><b className="mono">{status.highestUsed ? formatAccession(status.highestUsed, a) : 'none yet'}</b></div>
          {status.withoutAccession > 0 && <div className="between small" style={{ marginBottom: 4 }}><span>Records with no accession yet</span><b>{status.withoutAccession}</b></div>}
          <Row label="Next number" hint={`Applies at once to every computer. It must be above the highest number used${status.highestUsed ? ` (${status.highestUsed})` : ''}.`}>
            <div className="row" style={{ gap: 6 }}>
              <input className="fb-input mono" type="number" min={1} step={1} value={nextText} onChange={(e) => setNextText(e.target.value)} />
              <button className="btn btn-sm" style={{ height: 32 }} disabled={busy || Number(nextText) === status.next} onClick={setNext}>Set</button>
            </div>
          </Row>
        </>
      ) : <div className="tiny muted">Loading the counter…</div>}
    </>
  );
}

function PatternTest({ pattern }) {
  const [sample, setSample] = useState('');
  if (!pattern) return null;
  let re = null; let bad = false;
  try { re = new RegExp(`^(?:${pattern})$`); } catch { bad = true; }
  return (
    <div className="fb-row">
      <label className="small">Try the pattern</label>
      <div className="row" style={{ gap: 6 }}>
        <input className="fb-input" value={sample} onChange={(e) => setSample(e.target.value)} placeholder="Type a sample value" />
        {bad ? <Pill tone="red">Pattern not valid</Pill> : sample ? <Pill tone={re.test(sample) ? 'green' : 'red'}>{re.test(sample) ? 'Matches' : 'No match'}</Pill> : null}
      </div>
    </div>
  );
}
