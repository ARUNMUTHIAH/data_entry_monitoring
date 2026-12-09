import { useState } from 'react';
import { IconRfid, IconScan } from './Icons.jsx';
import { panelSettings } from '../../../shared/panels.js';
import { SCHEMES, classLabel, schemeLabel, schemeOf, classNumberOf, suggestedBookNumber, suggestedNumber, derivedNumbers, typedByOperator } from '../../../shared/classification.js';
// Renders the "New book record" fields from the admin's form settings.
// Used by the operator screen and by the admin preview in Settings > New record form.

export const isFilled = (v) => v !== undefined && v !== null && String(v).trim() !== '';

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

export { suggestedBookNumber };

/* ---------- Drop-down lists: only a listed option is ever filled ---------- */
const normOpt = (s) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/** The option of a drop-down that matches this value (ignoring capitals and spaces), or '' when it is not listed. */
export function listedOption(fd, value) {
  const n = normOpt(value);
  if (!n) return '';
  return (fd.options || []).find((o) => normOpt(o) === n) || '';
}

/**
 * Class number drop-down (e.g. "Department") with a number per option: the option whose number covers the class
 * number found for the book. DDC 540 covers 540-549 (541.3 too); LCC "QD" covers QD181; the most exact one wins.
 */
export function optionForClass(fd, number, scheme) {
  const v = String(number || '').replace(/\s+/g, '').toUpperCase();
  if (!v || !fd.classCodes) return '';
  let best = ''; let bestLen = 0;
  for (const o of fd.options || []) {
    const code = String(fd.classCodes[o]?.[scheme] || '').replace(/\s+/g, '').toUpperCase();
    if (!code) continue;
    let stem = code;
    if (scheme === 'DDC' && /^\d{3}$/.test(code)) stem = code.replace(/0{1,2}$/, ''); // 500 -> 5, 540 -> 54, 541 -> 541
    let ok = v === code || v.startsWith(stem);
    if (ok && scheme === 'LCC' && v !== code && /[A-Z]$/.test(stem) && /[A-Z]/.test(v[stem.length] || '')) ok = false; // Q is not QD
    if (ok && stem.length > bestLen) { best = o; bestLen = stem.length; }
  }
  return best;
}

/** Values with every drop-down holding a listed option; a value that is not in the list is left empty. */
export function onlyListed(values, config) {
  const out = { ...values };
  for (const fd of config?.fields || []) {
    if (fd.type !== 'select' || !(fd.options || []).length || !isFilled(out[fd.key])) continue;
    out[fd.key] = listedOption(fd, out[fd.key]);
  }
  return out;
}

/** Values a blank form starts with: each field's default value. */
export function blankValues(config, accession = '') {
  const v = {};
  for (const fd of config.fields) v[fd.key] = fd.defaultValue || '';
  v.accession = accession;
  v.rfid = '';
  return v;
}

/** Fills the system fields that follow from other fields. The call number uses the class number in the chosen scheme. */
export function withComputed(values, config) {
  return { ...values, ...derivedNumbers(values, config) }; // typed by the operator, or made by the system
}

/** Sections in order, each with its visible fields. */
export function layout(config, { includeHidden = false } = {}) {
  return config.sections
    .map((name) => ({ name, fields: config.fields.filter((f) => f.section === name && (includeHidden || f.visible)) }))
    .filter((s) => s.fields.length);
}

/**
 * props:
 *  config, values, onChange(key, value)
 *  status: { key: { tone, text } } from the server checks
 *  showErrors: show "mandatory" errors on every field (after a save was tried); otherwise only touched fields
 *  touched: Set of keys the operator has left
 *  onBlur(key)
 *  display: { key: value } overrides what a read-only field shows (e.g. accession range)
 *  addons: { key: ReactNode } shown on the label row (e.g. "Look up" for ISBN)
 *  inputRefs: { key: ref }
 *  hide: keys not to render (e.g. quantity when editing)
 *  disabled: preview mode
 *  onEnter(key, { back }): Enter (or Shift+Enter) was pressed in a field
 *  unlock: system fields the operator may type into (e.g. accession in manual mode)
 *  below: { key: ReactNode } shown under a field (e.g. "None yet" for accession)
 *  custom: { key: ReactNode } shown instead of the field's own box (e.g. the RFID tag of each copy)
 *  wide: keys of fields that take the whole row
 *  onAddOption(key, text): adds a new option to a drop-down the admin opened for it; resolves to the option as listed
 *  editable: keys of the only fields that can be changed (a record sent back by a reviewer); null = as usual
 */
export function RecordFields({ config, values, onChange, status = {}, showErrors = false, touched, onBlur, display = {}, addons = {}, inputRefs = {}, hide = [], disabled = false, onEnter, unlock = [], below = {}, custom = {}, wide = [], onAddOption, editable = null }) {
  let n = 0;
  const scheme = schemeOf(values, config); // the class number box follows the chosen classification scheme
  return layout(config).map((sec) => {
    // A field "shown only when … is ticked" appears when that box is ticked
    const fields = sec.fields.filter((f) => !hide.includes(f.key) && (!f.showIf || String(values[f.showIf] ?? '') === '1'));
    if (!fields.length) return null;
    return (
      <div key={sec.name}>
        <div className="form-sec">{sec.name}</div>
        <div className="fgrid">
          {fields.map((fd) => {
            n += 1;
            let st = status[fd.key];
            if (st?.block && !showErrors && !touched?.has(fd.key)) st = null;
            const typed = typedByOperator(fd); // book number / call number typed by the operator
            const locked = !!editable && !editable.includes(fd.key); // sent back: not a field the reviewer questioned
            const ro = locked || (unlock.includes(fd.key) || typed ? false : fd.readOnly || (!!fd.auto && fd.auto !== 'quantity'));
            const value = display[fd.key] ?? values[fd.key] ?? '';
            // The call number's help names the chosen scheme, e.g. "UDC number and book number."
            const help = fd.key === 'callNumber' && fd.help
              ? fd.help.replace(/\b(DDC|LCC|UDC|CC)\b/, scheme)
              : fd.help;
            const common = {
              id: `f-${fd.key}`,
              value,
              readOnly: ro,
              // A locked field (sent back, not questioned) cannot even be clicked into
              disabled: disabled || locked,
              placeholder: fd.key === 'ddc' ? `e.g. ${SCHEMES[scheme].example}` : fd.placeholder || undefined,
              className: fd.mono ? 'mono' : '',
              spellCheck: fd.spellcheck,
              ref: inputRefs[fd.key],
              onChange: (e) => onChange?.(fd.key, e.target.value),
              onBlur: () => onBlur?.(fd.key),
              // ISBN: no browser drop-down of ISBNs typed before (each book has its own; it is scanned or typed fresh)
              ...(fd.key === 'isbn' ? { autoComplete: 'off', spellCheck: false } : {}),
              // Enter moves to the next field (Shift+Enter goes back). Ctrl+Enter is left to the page, which saves.
              // In long text, Enter makes a new line. Nothing happens while an input method (e.g. Tamil keyboard) is composing.
              onKeyDown: (e) => {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
                if (fd.type === 'textarea') return; // Tab leaves a long text field
                e.preventDefault();
                onEnter?.(fd.key, { back: e.shiftKey });
              },
            };
            let input;
            if (fd.type === 'checkbox') {
              const ticked = String(values[fd.key] ?? '') === '1';
              return (
                <div className={`fld fld-check w${fd.width} ${st?.tone || ''}${locked ? ' fld-locked' : ''}`} key={fd.key} title={locked ? 'Not questioned by the reviewer: cannot be changed' : undefined}>
                  {/* Same layout as every other field: label row, a box of the same height, then help */}
                  <label htmlFor={`f-${fd.key}`}>
                    <span>{fd.label}{fd.required && <span className="req" title="Must be ticked"> *</span>}</span>
                    {addons[fd.key] || <span className="n">{n}</span>}
                  </label>
                  <label className={`tick ${ticked ? 'on' : ''}`}>
                    <input
                      type="checkbox" id={`f-${fd.key}`} ref={inputRefs[fd.key]} checked={ticked} disabled={disabled || ro || locked}
                      onChange={(e) => onChange?.(fd.key, e.target.checked ? '1' : '0')}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); onEnter?.(fd.key, { back: e.shiftKey }); } }}
                    />
                    <span>{ticked ? 'Yes' : 'No'}</span>
                  </label>
                  {st?.text ? <div className="msg">{st.text}</div> : fd.help ? <div className="msg help">{fd.help}</div> : null}
                </div>
              );
            }
            if (custom[fd.key]) input = custom[fd.key];
            else if (fd.type === 'textarea') input = <textarea rows={2} {...common} />;
            else if (fd.type === 'select' && !ro && fd.allowAdd && onAddOption && !disabled) {
              input = <AddableSelect fd={fd} common={common} value={listedOption(fd, value)} onAdd={onAddOption} onChange={onChange} />;
            } else if (fd.type === 'select' && !ro) {
              input = (
                // Only the listed options: a value that is not in the list is never shown as chosen
                <select {...common} value={listedOption(fd, value)} className="fld-select">
                  <option value="">Choose…</option>
                  {fd.options.map((o) => <option key={o} value={o}>{fd.key === 'classScheme' ? schemeLabel(o) : o}</option>)}
                </select>
              );
            } else if (fd.type === 'number') input = <input type="number" min={fd.min ?? undefined} max={fd.max ?? undefined} {...common} />;
            else if (fd.type === 'date') input = <input type="date" {...common} />;
            else input = <input {...common} maxLength={fd.maxLength || undefined} />;
            return (
              <div className={`fld w${wide.includes(fd.key) ? 4 : fd.width} ${st?.tone || ''}${locked ? ' fld-locked' : ''}`} key={fd.key} title={locked ? 'Not questioned by the reviewer: cannot be changed' : undefined}>
                <label htmlFor={`f-${fd.key}`}>
                  <span>{fd.key === 'ddc' && fd.type !== 'select' ? classLabel(fd.label, scheme) : fd.label}{fd.required && (fd.auto !== 'accession' || unlock.includes(fd.key)) && <span className="req" title="Mandatory"> *</span>}</span>
                  {addons[fd.key] || <span className="n">{n}</span>}
                </label>
                {input}
                {fd.key === 'ddc' && fd.type === 'select' ? (
                  // A drop-down such as "Department": the choice stays; its class number follows the scheme
                  st?.text ? <div className="msg">{st.text}</div>
                    : <div className="msg help">{isFilled(value) && classNumberOf(values, config) !== String(value).trim()
                      ? <>{scheme} class number: <b className="mono">{classNumberOf(values, config)}</b></>
                      : isFilled(value) && fd.classCodes && Object.keys(fd.classCodes).length ? `No ${scheme} number set for ${value}` : fd.help}</div>
                ) : fd.key === 'ddc' ? (
                  // Every scheme's help is laid in the same spot, so the box is as tall as the longest one
                  // and changing the scheme does not move the fields below (e.g. Purchase)
                  <div className="msg-stack">
                    {Object.entries(SCHEMES).map(([code, sc]) => (
                      <div key={code} className="msg help" aria-hidden={!!st?.text || code !== scheme} style={{ visibility: !st?.text && code === scheme ? 'visible' : 'hidden' }}>{sc.name}: {sc.help}</div>
                    ))}
                    {st?.text && <div className="msg">{st.text}</div>}
                  </div>
                ) : typed ? (
                  // Filled by the system and editable: when the operator changed it, the system's value is offered back
                  st?.text ? <div className="msg">{st.text}</div> : (() => {
                    const sug = suggestedNumber(fd.key, values, config);
                    const cur = String(value).trim();
                    if (sug && cur && sug !== cur && !disabled && !ro) {
                      return <div className="msg help">Changed by you. System value: <button type="button" className="link-btn mono" onClick={() => onChange?.(fd.key, sug)}>Use {sug}</button></div>;
                    }
                    if (sug && cur === sug) return <div className="msg help">Filled automatically. You can change it.</div>;
                    return help ? <div className="msg help">{help}</div> : null;
                  })()
                ) : st?.text ? <div className="msg">{st.text}</div> : help ? <div className="msg help">{help}</div> : null}
                {below[fd.key]}
              </div>
            );
          })}
        </div>
      </div>
    );
  });
}

const ADD_NEW = '__add_new__';
/** A drop-down whose last entry, "+ Add new …", opens a box to type a new option (e.g. a new library). */
function AddableSelect({ fd, common, value, onAdd, onChange }) {
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const what = fd.label.toLowerCase();
  const close = () => { setAdding(false); setText(''); setErr(''); setTimeout(() => document.getElementById(common.id)?.focus(), 0); };
  const add = async () => {
    const t = text.trim().replace(/\s+/g, ' ');
    if (!t) { setErr(`Type the new ${what}.`); return; }
    setBusy(true); setErr('');
    try {
      const opt = await onAdd(fd.key, t);
      onChange?.(fd.key, opt);
      close();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  if (adding) {
    return (
      <div className="add-option">
        <div className="row" style={{ gap: 6 }}>
          <input id={common.id} autoFocus maxLength={80} placeholder={`New ${what}`} value={text} disabled={busy} style={{ flex: 1, minWidth: 0 }}
            onChange={(e) => { setText(e.target.value); setErr(''); }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); add(); }
              if (e.key === 'Escape') { e.preventDefault(); close(); }
            }} />
          <button type="button" className="btn btn-sm btn-primary" onClick={add} disabled={busy}>{busy ? 'Adding…' : 'Add'}</button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={close} disabled={busy} aria-label="Cancel">✕</button>
        </div>
        {err && <div className="tiny" style={{ color: 'var(--red)', marginTop: 3 }}>{err}</div>}
      </div>
    );
  }
  return (
    <select {...common} value={value} className="fld-select"
      onChange={(e) => { if (e.target.value === ADD_NEW) { setAdding(true); return; } onChange?.(fd.key, e.target.value); }}>
      <option value="">Choose…</option>
      {fd.options.map((o) => <option key={o} value={o}>{o}</option>)}
      <option value={ADD_NEW}>+ Add new {what}…</option>
    </select>
  );
}

/**
 * The boxes above the form (Settings > New record form > Boxes above the form).
 * lookup: { state: idle | busy | found | none, source, filled, note } from the ISBN lookup.
 * While a lookup runs or has a result, the scan box shows that instead of the admin's text.
 */
export function TopPanels({ config, lookup = { state: 'idle' }, copies = 1, onScan, disabled = false, tagsRead = null }) {
  const { scan, rfid } = panelSettings(config);
  const isbnShown = config.fields.find((f) => f.key === 'isbn')?.visible;
  const boxes = [];
  if (scan.visible) {
    const title = lookup.state === 'busy' ? 'Looking up the ISBN…' : lookup.state === 'found' ? `Details found in ${lookup.source}` : scan.title;
    const help = lookup.state === 'found'
      ? (lookup.filled?.length ? `Filled ${lookup.filled.length} field${lookup.filled.length > 1 ? 's' : ''}: ${lookup.filled.join(', ')}. Check them against the book.` : 'Nothing new to fill.') + (lookup.note ? ` ${lookup.note}` : '')
      : lookup.state === 'none' ? lookup.note
        : config.isbnLookup ? scan.help : `${scan.help ? `${scan.help} ` : ''}(ISBN lookup is turned off.)`.trim();
    boxes.push(
      <div key="scan" className={`scan-box ${lookup.state === 'found' ? 'ok' : ''}`}>
        <IconScan size={18} />
        <div className="grow">
          <div className="bold" style={{ fontSize: 12.5 }}>{title}</div>
          {help && <div className="tiny muted">{help}</div>}
        </div>
        {isbnShown && scan.button && <button type="button" className="btn btn-sm" onClick={onScan} disabled={disabled}>{scan.button}</button>}
      </div>,
    );
  }
  if (rfid.visible) {
    // tagsRead: how many tags the reader has read on this screen (null in the admin preview)
    const done = tagsRead !== null && tagsRead >= copies;
    const title = tagsRead === null ? (copies > 1 ? `${copies} RFID tags needed` : rfid.title)
      : copies > 1 ? `${tagsRead} of ${copies} RFID tags read` : done ? 'RFID tag read' : rfid.title;
    const help = done ? 'Every copy has its tag.'
      : tagsRead === null ? (copies > 1 ? 'Each copy gets its own tag and accession number' : rfid.help)
        : copies > 1 ? 'Tap each copy\'s tag on the reader, one after another.' : 'Tap the tag on the reader. The cursor can be in any field.';
    boxes.push(
      <div key="rfid" className={`scan-box ${tagsRead === null || done ? 'ok' : ''}`}>
        <IconRfid size={18} />
        <div>
          <div className="bold" style={{ fontSize: 12.5 }}>{title}</div>
          {help && <div className="tiny muted">{help}</div>}
        </div>
      </div>,
    );
  }
  if (!boxes.length) return null;
  return <div className={`grid ${boxes.length === 2 ? 'g2' : ''}`} style={{ gap: 10, marginBottom: 10 }}>{boxes}</div>;
}
