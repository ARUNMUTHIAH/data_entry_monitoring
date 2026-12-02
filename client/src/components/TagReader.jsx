import { useEffect, useRef } from 'react';
import { RFID_MIN, cleanTag } from '../../../shared/rfid.js';
import { onAgentTag } from '../readerAgent.js';

/*
 * RFID tag reader that works like a keyboard (HID "keyboard wedge"): when a tag is placed on it,
 * it types the tag number very fast and presses Enter (some readers press Tab).
 *
 * useTagReader listens to the whole page, so the operator does not have to click a box first.
 * People type far slower than a reader, so a run of characters a few milliseconds apart that ends
 * with Enter is a tag. Characters of the run are kept out of the field the cursor is in; if the run
 * turns out to be a person typing fast, they are put back where they belong.
 */

const GAP = 50; // ms: longest pause between two characters from the reader

const editable = (el) => !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && !el.readOnly && !el.disabled;

/** Puts a value into a React-controlled field as if typed, so its onChange runs. */
function setFieldValue(el, value) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
  if (setter) setter.call(el, value); else el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
function insertText(el, text) {
  try {
    el.setRangeText(text, el.selectionStart, el.selectionEnd, 'end');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  } catch { // number and date boxes have no cursor position
    setFieldValue(el, el.value + text);
  }
}
/** Takes back the first character of a tag, which reached the field before the run was recognised. */
function removeLeaked({ el, ch }) {
  if (!el.isConnected) return;
  try {
    const pos = el.selectionStart;
    if (pos > 0 && el.value[pos - 1] === ch) {
      el.setRangeText('', pos - 1, pos, 'end');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  } catch {
    if (el.value.endsWith(ch)) setFieldValue(el, el.value.slice(0, -1));
  }
}

/**
 * onRead(text, element): a tag was read; element is where the cursor was.
 * skip(element): true where reader-like input must be left alone (the ISBN box, where the barcode scanner types).
 * onReadError(message): a tag was placed on a PC/SC reader but its number could not be read.
 * Tags come from keyboard-style readers and from PC/SC readers (OMNIKEY…) through the reader agent.
 */
export function useTagReader({ enabled = true, onRead, skip, onReadError }) {
  const cb = useRef({ onRead, skip, onReadError });
  cb.current = { onRead, skip, onReadError };

  // PC/SC reader through the reader agent: the tag goes to the RFID row the cursor is in, else to the next empty row
  useEffect(() => {
    if (!enabled) return undefined;
    return onAgentTag(
      (uid) => {
        const el = document.activeElement;
        cb.current.onRead?.(uid, el?.dataset?.rfidSlot !== undefined ? el : null, { agent: true });
      },
      (msg) => cb.current.onReadError?.(msg),
    );
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return undefined;
    let buf = '';       // characters of the current fast run
    let held = '';      // characters kept out of the field (all but the first)
    let leaked = null;  // { el, ch }: the first character, which did reach the field
    let target = null;  // where the run is typed
    let last = 0;
    let timer = null;

    const reset = () => { buf = ''; held = ''; leaked = null; target = null; clearTimeout(timer); };
    // Not a tag after all: give the held-back characters to the field
    const flush = () => {
      if (held && editable(target) && target.isConnected) insertText(target, held);
      reset();
    };

    const onKey = (e) => {
      if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) { flush(); return; }
      const el = e.target;
      if (cb.current.skip?.(el)) { flush(); return; }
      const now = performance.now();
      const gap = now - last;

      if (e.key === 'Enter' || e.key === 'Tab') {
        if (buf.length >= RFID_MIN && el === target && gap <= GAP * 2) {
          e.preventDefault();
          e.stopPropagation(); // the form must not move to the next field or save
          if (leaked) removeLeaked(leaked);
          const text = buf;
          const where = target;
          reset();
          cb.current.onRead?.(text, where);
          return;
        }
        flush();
        return;
      }
      if (e.key === 'Shift' || e.key === 'CapsLock') return; // readers press Shift for capitals
      if (e.key.length !== 1) { flush(); return; } // arrows, Backspace…: a person

      if (buf && gap <= GAP && el === target) {
        e.preventDefault(); // keep it out of the field until we know
        buf += e.key;
        held += e.key;
      } else {
        flush();
        buf = e.key;
        target = el;
        leaked = editable(el) ? { el, ch: e.key } : null;
      }
      last = now;
      clearTimeout(timer);
      timer = setTimeout(flush, GAP * 3);
    };

    window.addEventListener('keydown', onKey, true);
    return () => { window.removeEventListener('keydown', onKey, true); flush(); };
  }, [enabled]);
}

export const EMPTY_TAG = { tag: '', state: 'empty', problem: '' };
export const hasTag = (t) => !!cleanTag(t?.tag);

const STATE_TEXT = { checking: 'Checking…', ok: '✓ Read', saved: '✓ Saved', typed: 'Press Enter to check' };

/**
 * The RFID tag of each copy. tags: [{ tag, state: empty | typed | checking | ok | saved | bad | unchecked, problem }]
 * labels: accession number of each copy (may be empty). A tap on the reader fills the next empty row;
 * with the cursor in a row, it fills that row. A tag can also be typed when the reader cannot read it.
 */
export function RfidTags({ tags, labels = [], onType, onCommit, onRemove, onEnter, listening = true }) {
  const next = tags.findIndex((t) => !hasTag(t));
  return (
    <div className="rfid-list">
      {tags.map((t, i) => {
        const id = i === 0 ? 'f-rfid' : `f-rfid-${i + 1}`;
        const msg = t.problem || STATE_TEXT[t.state] || '';
        return (
          <div key={i} className={`rfid-slot ${t.state} ${i === next && listening ? 'next' : ''}`}>
            {tags.length > 1 && <label htmlFor={id} className="rfid-copy">Copy {i + 1}{labels[i] ? <span className="mono"> · {labels[i]}</span> : null}</label>}
            <input
              id={id}
              data-rfid-slot={i}
              className="mono"
              value={t.tag}
              autoComplete="off"
              spellCheck={false}
              maxLength={80}
              placeholder={i === next && listening ? 'Tap the tag on the reader' : hasTag(t) ? '' : 'Waiting for tag'}
              onChange={(e) => onType(i, e.target.value)}
              onBlur={() => onCommit(i)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.ctrlKey || e.metaKey) return;
                e.preventDefault();
                onCommit(i);
                onEnter?.(e.currentTarget, { back: e.shiftKey });
              }}
            />
            {msg && <span className="rfid-state" title={msg}>{msg}</span>}
            {hasTag(t) && <button type="button" className="link-btn tiny" onClick={() => onRemove(i)} title="Remove this tag and read it again">Remove</button>}
          </div>
        );
      })}
    </div>
  );
}
