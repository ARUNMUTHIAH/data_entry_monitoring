import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, useApi, fmtUS } from '../../api.js';
import { Topbar } from '../../components/AdminLayout.jsx';
import { Card, DownloadLink, Loading, Pill, Stat, noEnterSave, useToast } from '../../components/ui.jsx';

/**
 * Contractor payment.
 *  Pay & approve:   what each person earned (on their terms), what is already paid, and what is due. Approve = paid.
 *  Standard rates:  rates the admin sets once (per book, per day, per hour, project amount).
 */
export default function Payment() {
  const [tab, setTab] = useState(() => (new URLSearchParams(window.location.search).get('tab') === 'rates' ? 'rates' : 'pay'));
  const pick = (t) => { setTab(t); window.history.replaceState(null, '', t === 'rates' ? '?tab=rates' : window.location.pathname); };
  const tabs = (
    <div className="tabs-pill" style={{ marginLeft: 16 }}>
      <button className={tab === 'pay' ? 'on' : ''} onClick={() => pick('pay')}>Pay &amp; approve</button>
      <button className={tab === 'rates' ? 'on' : ''} onClick={() => pick('rates')}>Standard rates</button>
    </div>
  );
  return tab === 'rates' ? <StandardRates tabs={tabs} onDone={() => pick('pay')} /> : <PayAndApprove tabs={tabs} goRates={() => pick('rates')} />;
}

/** A rupee amount as typed: digits and at most 2 decimals (no minus sign, no "1e3"). Returns a message or null. */
const MONEY = /^\d{1,9}(\.\d{1,2})?$/;
const moneyProblem = (raw, { required = false } = {}) => {
  const t = String(raw ?? '').trim();
  if (!t) return required ? 'Enter an amount.' : null;
  if (t.startsWith('-')) return 'Negative amounts are not allowed.';
  if (/e/i.test(t)) return 'Type the amount in digits, for example 1000 (not 1e3).';
  if (!/^[0-9.]+$/.test(t)) return 'Only digits and one decimal point, for example 0.50 or 600.';
  if (!MONEY.test(t)) return 'At most 2 decimals, for example 0.50 or 600.';
  return null;
};

const TYPE_TONE = { per_book: 'red', per_day: 'amber', per_hour: 'green', project: 'gray' };
const STEPS = [
  { t: '1. Standard rates', s: 'set once: per book, day, hour, project' },
  { t: '2. Each person', s: 'own rate, else contractor\'s, else standard' },
  { t: '3. Earned', s: 'work up to the date × rate' },
  { t: '4. Due', s: 'earned minus already paid' },
  { t: '5. Approve', s: 'the due amount is recorded as paid', hl: true },
];

/* ===================================================================== Pay & approve */
function PayAndApprove({ tabs, goRates }) {
  const [upTo, setUpTo] = useState('');
  const { data, error, reload } = useApi(`/admin/payment/people${upTo ? `?upTo=${upTo}` : ''}`);
  const [approving, setApproving] = useState(null); // { title, items: [row], payee }
  const [showAll, setShowAll] = useState(false);
  const toast = useToast();
  const title = <Topbar title="Contractor payment">{tabs}</Topbar>;
  if (!data) return <>{title}<Loading error={error} /></>;
  const s = data.stats;
  const noStandard = data.standard.every((x) => x.text === 'Not set');

  const cancel = async (h) => {
    const reason = window.prompt(`Cancel the payment of ${h.amount} to ${h.name}? The amount becomes due again.\n\nReason (optional):`);
    if (reason === null) return;
    try { await api.post(`/admin/payment/payments/${h.id}/cancel`, { reason }); toast.success(`Payment to ${h.name} cancelled. ${h.amount} is due again.`); reload(); } catch (e) { toast.error(e.message); }
  };

  return (
    <>
      {title}
      <div className="page">
        <div className="flow">{STEPS.map((f) => <div key={f.t} className={f.hl ? 'hl' : ''}><div className="t">{f.t}</div><div className="s">{f.s}</div></div>)}</div>

        {noStandard && (
          <div className="pay-warn small" role="alert">
            <b>No standard rates yet.</b> Set the rate per book, per day, per hour and the project amount once, and everyone without their own rate is paid at them.{' '}
            <button className="btn btn-sm" onClick={goRates}>Set standard rates</button>
          </div>
        )}

        <div className="card pay-period">
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <b className="small">Work up to</b>
            <input type="date" className="date-input" value={data.upTo} max={data.today} onChange={(e) => setUpTo(e.target.value)} aria-label="Work up to" />
            {data.upTo !== data.today && <button className="btn btn-sm" onClick={() => setUpTo('')}>Today</button>}
            <span className="small muted">Standard: {data.standard.filter((x) => x.text !== 'Not set').map((x) => x.text).join(' · ') || 'not set'} · <button className="link-btn" onClick={goRates}>change</button></span>
          </div>
          <DownloadLink className="btn btn-sm" url={`/api/admin/payment/people.csv?upTo=${data.upTo}`}>Download pay sheet (Excel CSV)</DownloadLink>
        </div>

        <div className="grid g4">
          <Stat label="Earned so far" value={s.earned} sub={`work up to ${data.upToLabel}`} />
          <Stat label="Already paid" value={s.paid} sub="approved payments" />
          <Stat label="Due now" value={s.due} tone={s.peopleDue ? 'amber' : 'green'} sub={s.peopleDue ? `${s.peopleDue} ${s.peopleDue === 1 ? 'person' : 'people'} to pay` : 'everyone is paid up'} />
          <Stat label="Books not yet accepted" value={fmtUS(s.pendingBooks)} sub="paid per book once accepted" />
        </div>

        <div className="pay-rules small"><b>How pay is worked out.</b> {data.rules.text} Change full / half day hours in <Link to="/admin/settings">Settings</Link>.</div>
        {s.notSet.length > 0 && (
          <div className="pay-warn small" role="alert">
            <b>Pay terms not set</b> for {s.notSet.join(', ')}. Set them in <Link to="/admin/operators">Operators</Link>, or set a standard rate.
          </div>
        )}

        {data.groups.length === 0 && <div className="card muted">No operators yet.</div>}
        {data.groups.map((g) => {
          const dueRows = g.rows.filter((r) => r.payType && r.due > 0.004);
          return (
            <Card
              key={g.key}
              title={<div className="card-title">{g.title} <span className="muted" style={{ fontWeight: 400 }}>· {g.kind === 'contractor' ? 'contractor' : g.kind === 'staff' ? 'company staff' : 'paid directly'}</span></div>}
              right={(
                <span className="row" style={{ gap: 10 }}>
                  <span>earned {g.earnedLabel} · paid {g.paidLabel} · <b className={g.due ? 'amber' : 'green'}>due {g.dueLabel}</b></span>
                  {dueRows.length > 1 && (
                    <button className="btn btn-sm btn-primary" onClick={() => setApproving({ title: g.kind === 'contractor' ? `Pay ${g.title}` : `Pay ${g.title}`, payee: g.kind === 'contractor' ? g.title : '', items: dueRows })}>
                      Approve all · {g.dueLabel}
                    </button>
                  )}
                </span>
              )}
            >
              <div style={{ overflowX: 'auto' }}>
                <table className="table pay-table">
                  <thead>
                    <tr>
                      <th>Person</th><th>Pay terms</th>
                      <th className="r">Accepted books</th><th className="r">Days</th><th className="r">Working hours</th>
                      <th className="r">Earned</th><th className="r">Paid</th><th className="r">Due</th><th />
                    </tr>
                  </thead>
                  <tbody>
                    {g.rows.map((r) => (
                      <tr key={r.id} className={r.disabled ? 'fb-hidden' : ''}>
                        <td>
                          <div className="bold">{r.name}</div>
                          <div className="tiny muted mono">{r.id}{r.disabled ? ' · login disabled' : ''}</div>
                          {r.basis.referredBy && <div className="tiny muted">referred by {(r.basis.referredByList?.length ? r.basis.referredByList : [r.basis.referredBy]).join(', ')}</div>}
                          {r.basis.workRole !== 'entry' && <div className="tiny amber">{r.workRole}</div>}
                        </td>
                        <td>
                          {r.payType ? <Pill tone={TYPE_TONE[r.payType]}>{r.basis.terms.label}</Pill> : <span className="tiny muted">{r.calc}</span>}
                          {r.basis.terms.from === 'contractor' && <div className="tiny muted" style={{ marginTop: 2 }}>contractor's rate</div>}
                          {r.basis.terms.from === 'standard' && r.payType && <div className="tiny muted" style={{ marginTop: 2 }}>standard rate</div>}
                        </td>
                        <td className={`r ${r.uses === 'per_book' ? 'used' : ''}`}>
                          {fmtUS(r.books)}
                          {r.pendingBooks > 0 && <div className="tiny muted">+{fmtUS(r.pendingBooks)} not accepted</div>}
                        </td>
                        <td className={`r ${r.uses === 'per_day' ? 'used' : ''}`}>{r.dayUnits}<div className="tiny muted">{r.fullDays} full · {r.halfDays} half</div></td>
                        <td className={`r ${r.uses === 'per_hour' ? 'used' : ''}`}>{r.hoursLabel}</td>
                        <td className="r" title={r.calc}>{r.earnedLabel}</td>
                        <td className="r">{r.paidLabel}{r.lastPaid && <div className="tiny muted">last {r.lastPaid}</div>}</td>
                        <td className="r bold">{r.payType ? r.dueLabel : '—'}</td>
                        <td className="r" style={{ whiteSpace: 'nowrap' }}>
                          {r.payType && r.due > 0.004
                            ? <button className="btn btn-sm btn-primary" onClick={() => setApproving({ title: `Pay ${r.name}`, payee: r.basis.engagement === 'contractor' ? r.basis.contractor : '', items: [r], single: true })}>Approve</button>
                            : <Pill tone={r.status.tone}>{r.status.label}</Pill>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          );
        })}
        <div className="tiny muted">The shaded column is the one each person is paid on. Hover an Earned amount to see the sum.</div>

        <Card title="Payments made" right={data.history.length ? `${data.history.filter((h) => !h.cancelled).length} payments` : ''}>
          <div className="table-scroll"><table className="table">
            <thead><tr><th>When</th><th>Paid to</th><th>For work up to</th><th>Worked out as</th><th className="r">Amount</th><th>Reference</th><th>Approved by</th><th /></tr></thead>
            <tbody>
              {data.history.length === 0 && <tr><td colSpan={8} className="muted">No payments yet. Approve a due amount above and it is listed here.</td></tr>}
              {(showAll ? data.history : data.history.slice(0, 10)).map((h) => (
                <tr key={h.id} className={h.cancelled ? 'fb-hidden' : ''}>
                  <td className="muted" style={{ whiteSpace: 'nowrap' }}>{h.when}</td>
                  <td><b>{h.name}</b>{h.contractor && <div className="tiny muted">through {h.contractor}</div>}</td>
                  <td>{h.upTo}</td>
                  <td className="small muted">{h.basis}</td>
                  <td className="r bold" style={h.cancelled ? { textDecoration: 'line-through' } : undefined}>{h.amount}</td>
                  <td className="small">{h.reference || <span className="muted">—</span>}{h.note && <div className="tiny muted">{h.note}</div>}</td>
                  <td className="small">{h.by}{h.cancelled && <div className="tiny red">{h.cancelled}</div>}</td>
                  <td className="r">{!h.cancelled && <button className="btn btn-sm btn-ghost" onClick={() => cancel(h)}>Cancel</button>}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
          {data.history.length > 10 && <button className="btn btn-sm" style={{ marginTop: 8 }} onClick={() => setShowAll(!showAll)}>{showAll ? 'Show fewer' : `Show all ${data.history.length}`}</button>}
        </Card>
      </div>
      {approving && (
        <ApproveModal
          a={approving} upTo={data.upTo} upToLabel={data.upToLabel}
          onClose={() => setApproving(null)}
          onDone={(r) => { setApproving(null); toast.success(`${r.amount} paid to ${r.names.join(', ')}.`, { title: 'Payment approved' }); reload(); }}
        />
      )}
    </>
  );
}

/** Confirm a payment: one person (amount can be lowered for a part payment) or everyone due in a group. */
function ApproveModal({ a, upTo, upToLabel, onClose, onDone }) {
  const total = a.items.reduce((s, r) => s + r.due, 0);
  const [amount, setAmount] = useState(String(Math.round(total * 100) / 100));
  const [reference, setReference] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const rupee = (v) => `₹${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

  const submit = async (e) => {
    e.preventDefault();
    setErr('');
    const amt = Number(amount);
    const mp = a.single ? moneyProblem(amount, { required: true }) : null;
    if (mp) return setErr(mp);
    if (a.single && !(amt > 0)) return setErr('Enter the amount to pay (more than ₹0).');
    if (a.single && amt > total + 0.009) return setErr(`At most ${rupee(total)} is due.`);
    setBusy(true);
    try {
      const items = a.items.map((r) => ({ id: r.id, expected: r.due, amount: a.single ? amt : r.due }));
      onDone(await api.post('/admin/payment/approve', { items, upTo, reference, note }));
    } catch (x) { setErr(x.message); } finally { setBusy(false); }
  };

  return (
    <div className="overlay">
      <form className="modal" style={{ width: 500 }} onSubmit={submit} onKeyDown={noEnterSave} noValidate>
        <div className="between"><h2>{a.title}</h2><button type="button" className="btn btn-sm btn-ghost" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="small muted" style={{ marginTop: 2 }}>For work up to {upToLabel}{a.payee ? ` · paid through ${a.payee}` : ''}</div>

        <div className="table-scroll" style={{ marginTop: 10 }}><table className="table">
          <tbody>
            {a.items.map((r) => (
              <tr key={r.id}><td><b>{r.name}</b><div className="tiny muted">{r.calc}{r.paid ? ` · ${r.paidLabel} already paid` : ''}</div></td><td className="r bold">{r.dueLabel}</td></tr>
            ))}
            {a.items.length > 1 && <tr><td className="bold">Total</td><td className="r bold green">{rupee(total)}</td></tr>}
          </tbody>
        </table></div>

        {a.single && (
          <div className="fld" style={{ marginBottom: 10 }}>
            <label htmlFor="pay-amt"><span>Amount to pay now (₹)</span></label>
            <input id="pay-amt" inputMode="decimal" value={amount} onChange={(e) => { setAmount(e.target.value); setErr(''); }} aria-invalid={!!moneyProblem(amount)} />
            {moneyProblem(amount) ? <div className="msg" style={{ color: 'var(--red)' }}>{moneyProblem(amount)}</div>
              : Number(amount) > total + 0.009 ? <div className="msg" style={{ color: 'var(--red)' }}>At most {rupee(total)} is due.</div>
                : <div className="msg help">{rupee(total)} is due. Enter less for a part payment; the rest stays due.</div>}
          </div>
        )}
        <div className="fld" style={{ marginBottom: 10 }}>
          <label htmlFor="pay-ref"><span>Payment reference <span className="muted">(optional)</span></span></label>
          <input id="pay-ref" maxLength={100} placeholder="UTR, cheque number, or cash" value={reference} onChange={(e) => setReference(e.target.value)} />
        </div>
        <div className="fld" style={{ marginBottom: 10 }}>
          <label htmlFor="pay-note"><span>Note <span className="muted">(optional)</span></span></label>
          <input id="pay-note" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
        </div>

        {err && <div className="login-error">{err}</div>}
        <div className="row" style={{ justifyContent: 'space-between', marginTop: 12 }}>
          <span className="tiny muted">Approving records the amount as paid.</span>
          <span className="row" style={{ gap: 8 }}>
            <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
            <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : `Approve and mark paid · ${rupee(a.single ? Number(amount) || 0 : total)}`}</button>
          </span>
        </div>
      </form>
    </div>
  );
}

/* ===================================================================== Standard rates */
function StandardRates({ tabs, onDone }) {
  const { data, error, setData } = useApi('/admin/payment/rates');
  const [v, setV] = useState({});
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  useEffect(() => { if (data) setV(Object.fromEntries(data.rates.map((r) => [r.key, r.rate === '' ? '' : String(r.rate)]))); }, [data]);
  const title = <Topbar title="Contractor payment">{tabs}</Topbar>;
  if (!data) return <>{title}<Loading error={error} /></>;

  const problems = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, moneyProblem(x)]).filter(([, m]) => m));
  const save = async (e) => {
    e.preventDefault();
    if (Object.keys(problems).length) { toast.error('Fix the rates marked in red. Nothing was saved.', { title: 'Not saved' }); return; }
    setBusy(true);
    try { setData(await api.put('/admin/payment/rates', v)); toast.success('Standard rates saved. Pay amounts use them now.'); } catch (x) { toast.error(x.message); } finally { setBusy(false); }
  };
  const EXAMPLE = { per_book: '0.50', per_day: '600', per_hour: '80', project: '15000' };

  return (
    <>
      {title}
      <div className="page">
        <Card title="Standard rates" right="Set once. Used for everyone who has no rate of their own.">
          <form onSubmit={save} onKeyDown={noEnterSave}>
            <div className="table-scroll"><table className="table">
              <thead><tr><th>Paid</th><th>For</th><th style={{ width: 180 }}>Rate (₹)</th><th className="r">People on this rate</th></tr></thead>
              <tbody>
                {data.rates.map((r) => (
                  <tr key={r.key}>
                    <td><Pill tone={TYPE_TONE[r.key]}>{r.label}</Pill></td>
                    <td className="small muted">{r.help}</td>
                    <td>
                      <div className="row" style={{ gap: 6 }}>
                        <input className="set-input" inputMode="decimal" style={{ width: 110, ...(problems[r.key] ? { borderColor: 'var(--red)' } : {}) }} placeholder={EXAMPLE[r.key]} value={v[r.key] ?? ''} onChange={(e) => setV({ ...v, [r.key]: e.target.value.trim() })} aria-label={`${r.label} rate`} aria-invalid={!!problems[r.key]} />
                        <span className="tiny muted">{r.key === 'project' ? 'in total' : `per ${r.unit}`}</span>
                      </div>
                      {problems[r.key] && <div className="tiny" style={{ color: 'var(--red)', marginTop: 3 }}>{problems[r.key]}</div>}
                    </td>
                    <td className="r">{r.people}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
            <div className="row" style={{ justifyContent: 'space-between', marginTop: 12 }}>
              <span className="tiny muted">Per book: 50 paise = 0.50. Leave a rate empty if you do not use it. A person or contractor with their own rate keeps it.</span>
              <span className="row" style={{ gap: 8 }}>
                <button type="button" className="btn" onClick={onDone}>Back to pay</button>
                <button className="btn btn-primary" disabled={busy || Object.keys(problems).length > 0}>{busy ? 'Saving…' : 'Save rates'}</button>
              </span>
            </div>
          </form>
        </Card>
        <Card title="Which rate a person is paid at">
          <ol className="small" style={{ margin: 0, paddingLeft: 18, lineHeight: 1.7 }}>
            <li>Their own rate, if one is entered on the operator (Operators → Edit → Payment basis and rate).</li>
            <li>Else their contractor's rate, if they were referred by a contractor whose pay terms are set.</li>
            <li>Else the standard rate for their payment basis (the rate on the operator left empty).</li>
          </ol>
        </Card>
      </div>
    </>
  );
}
