// The two boxes above the New record form, set by the admin in Settings > New record form.
//   scan  "Scan the ISBN barcode": a hint and a button that puts the cursor in the ISBN field
//   rfid  "RFID tag": a reminder about the RFID tag for each copy
// While a lookup runs, the scan box shows its progress instead of the admin's text.

export const PANEL_DEFAULTS = {
  scan: { visible: true, title: 'Scan the ISBN barcode', help: 'Title, author, publisher and more fill in from the ISBN', button: 'Scan' },
  rfid: { visible: true, title: 'RFID tag', help: 'Read and verified when the tag is placed' },
};
export const PANEL_LIMITS = { title: 60, help: 160, button: 20 };

export function panelSettings(config) {
  const p = config?.panels || {};
  return {
    scan: { ...PANEL_DEFAULTS.scan, ...(p.scan || {}) },
    rfid: { ...PANEL_DEFAULTS.rfid, ...(p.rfid || {}) },
  };
}

/** Problems in the admin's box settings: [{ prop, message }]. */
export function validatePanels(config) {
  const out = [];
  const p = panelSettings(config);
  const name = { scan: 'Scan box', rfid: 'RFID box' };
  for (const k of ['scan', 'rfid']) {
    if (p[k].visible && !String(p[k].title || '').trim()) out.push({ prop: `panels.${k}.title`, message: `${name[k]}: give it a heading, or hide the box.` });
    for (const prop of ['title', 'help', 'button']) {
      if (p[k][prop] !== undefined && String(p[k][prop]).length > PANEL_LIMITS[prop]) out.push({ prop: `panels.${k}.${prop}`, message: `${name[k]}: the ${prop === 'help' ? 'hint' : prop} can have at most ${PANEL_LIMITS[prop]} characters.` });
    }
  }
  if (p.scan.visible && !String(p.scan.button || '').trim()) out.push({ prop: 'panels.scan.button', message: 'Scan box: give the button a label.' });
  return out;
}
