import { Link } from 'react-router-dom';
import { useApi, fmtUS } from '../../api.js';
import { Topbar } from '../../components/AdminLayout.jsx';
import { BarRow, Card, Loading, Pill, Stat } from '../../components/ui.jsx';
import { AGENT_MISSING, AGENT_SETUP_URL, readerLabel, useReaderStatus } from '../../readerAgent.js';

const pctOf = (a, b) => (b ? ((a / b) * 100).toFixed(1) : '0.0');

export default function Overview() {
  const { data, error } = useApi('/admin/overview');
  const reader = useReaderStatus();
  if (!data) return <><Topbar title="Overview" /><Loading error={error} /></>;
  const { project: p, team, pipeline, checksFlagged, progress, payments: pay } = data;
  const maxFlag = Math.max(1, ...checksFlagged.map((c) => c.value));
  const late = p.forecastDay && p.totalDays ? p.forecastDay - p.totalDays : null;
  const pace = !p.totalBooks ? { tone: 'gray', text: 'Set the number of books in Settings' }
    : !p.avg7 ? { tone: 'gray', text: 'No records in the last 7 days' }
      : late > p.totalDays ? { tone: 'red', text: 'Far behind the plan at this pace' }
        : late > 0 ? { tone: 'amber', text: `About ${late} day${late > 1 ? 's' : ''} late at this pace` } : { tone: 'green', text: 'On track at this pace' };
  const forecast = !p.forecastDay ? '—' : late > p.totalDays ? `after Day ${p.totalDays * 2}` : `Day ${p.forecastDay}`;

  return (
    <>
      <Topbar title="Overview" />
      <div className="page">
        <ReaderBar reader={reader} team={team} />
        <div className="grid g5">
          {/* Every card opens the screen with its details */}
          <Link to="/admin/reports?r=daily" className="stat-link" title="Open Reports: day by day">
            <Stat label="Books entered" value={fmtUS(p.entered)} sub={p.totalBooks ? `of ${fmtUS(p.totalBooks)} · ${pctOf(p.entered, p.totalBooks)}%` : 'set the total in Settings'} />
          </Link>
          <Link to="/admin/export" className="stat-link" title="Open Export data: accepted records">
            <Stat label="Accepted for payment" value={fmtUS(p.accepted)} sub={`${pctOf(p.accepted, p.entered)}% of entered`} />
          </Link>
          <Link to="/admin/hourly-output" className="stat-link" title="Open Hourly output for today">
            <Stat label="Entered today" value={fmtUS(p.enteredToday)} sub={`daily need ${p.dailyNeed} · ${p.flaggedToday} flagged`} />
          </Link>
          <Link to="/admin/review-queue" className="stat-link" title="Open the Review queue">
            <Stat label="Waiting for your review" value={fmtUS(p.waitingReview)} tone="red" sub={`${p.sentBackToOperators} more sent back to operators`} />
          </Link>
          {pay && (
            <Link to="/admin/payment" className="stat-link" title="Open Contractor payment">
              <Stat
                label="Payment approved"
                value={pay.approved}
                tone="green"
                sub={pay.count
                  ? `${pay.count} payment${pay.count > 1 ? 's' : ''} · ${pay.month} this month${pay.last ? ` · last ${pay.last}` : ''}`
                  : 'nothing approved yet'}
              >
                {pay.due && <div className={`tiny ${pay.peopleDue ? 'amber' : 'green'}`} style={{ marginTop: 6, fontWeight: 600 }}>{pay.peopleDue ? `${pay.due} still due to ${pay.peopleDue} ${pay.peopleDue > 1 ? 'people' : 'person'}` : 'everyone is paid up'}</div>}
              </Stat>
            </Link>
          )}
        </div>

        <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 1.85fr) minmax(0, 1fr)' }}>
          <Card title={p.totalDays ? `Will it finish in ${p.totalDays} days?` : 'Progress'} right={<Pill tone={pace.tone}>{pace.text}</Pill>}>
            <div className="chart-wrap">
              <div className="grow">{p.totalBooks && p.totalDays ? <ProgressChart p={p} progress={progress} /> : <div className="empty-note">Set the number of books and the project length in Settings to see the plan.</div>}</div>
              <div className="forecast" style={{ width: 120 }}>
                <div className="k">7-day average</div><div className="v">{p.avg7} a day</div>
                <div className="k">Needed from today</div><div className="v">{p.dailyNeed} a day</div>
                <div className="k">Forecast finish</div><div className="v" style={{ marginBottom: 0 }}>{forecast}</div>
                <div className="tiny muted">plan: Day {p.totalDays}{p.planEnd ? `, ${p.planEnd}` : ''}</div>
              </div>
            </div>
          </Card>
          <Card title="Where the books are">
            {pipeline.map((s) => <BarRow key={s.label} label={s.label} value={fmtUS(s.value)} pct={pipeline[0].value ? (s.value / pipeline[0].value) * 100 : 0} variant="dark" />)}
          </Card>
        </div>

        <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 1.85fr) minmax(0, 1fr)' }}>
          <Card title="Team today" right="Red row: right first time under 90%">
            {team.length === 0 && <div className="empty-note">No active operators. Add them in Settings.</div>}
            <div className="table-scroll"><table className="table">
              <thead><tr><th>Operator</th><th>Now</th><th>Logged in</th><th className="r">Time entering</th><th className="r">Records</th><th className="r">Books / hour</th><th className="r">Error-free %</th><th className="r">Flagged</th><th>Card reader</th></tr></thead>
              <tbody>
                {team.map((t) => (
                  <tr key={t.name} className={t.rft !== null && t.rft < 90 ? 'hl' : ''}>
                    <td className="bold">{t.name}</td>
                    <td><Pill tone={t.now.tone}>{t.now.label}</Pill></td>
                    <td>{t.late ? <Pill tone="amber">{t.login}</Pill> : t.login}</td>
                    <td className="r">{t.time}</td>
                    <td className="r bold">{t.records}</td>
                    <td className="r">{t.perHour}</td>
                    <td className="r">{t.rft === null ? '—' : t.rft < 95 ? <Pill tone="red">{t.rft.toFixed(1)}%</Pill> : `${t.rft.toFixed(1)}%`}</td>
                    <td className="r">{t.flagged}</td>
                    <td title={t.reader?.title}>{t.reader && <span className={`reader-line ${t.reader.tone}`} style={{ marginTop: 0 }}><i className={`dot ${t.reader.tone}`} /> {t.reader.state === 'unknown' ? '—' : t.reader.label.replace('Reader ', '')}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          </Card>
          <Card title="What the checks flagged" right="last 7 days">
            {checksFlagged.length === 0 && <div className="empty-note">Nothing flagged in the last 7 days.</div>}
            {checksFlagged.map((c) => <BarRow key={c.label} label={c.label} value={c.value} pct={(c.value / maxFlag) * 100} />)}
          </Card>
        </div>
      </div>
    </>
  );
}

function ProgressChart({ p, progress }) {
  const W = 360, H = 130, L = 30, B = 18, T = 6, R = 8;
  const days = p.totalDays; const total = p.totalBooks;
  const x = (d) => L + ((d - 1) / Math.max(1, days - 1)) * (W - L - R);
  const y = (v) => T + (1 - Math.min(v, total) / total) * (H - T - B);
  const pts = progress.filter((pt) => pt.day <= days);
  const actual = pts.map((pt, i) => `${i ? 'L' : 'M'}${x(pt.day).toFixed(1)},${y(pt.cum).toFixed(1)}`).join(' ');
  const today = Math.min(p.day, days);
  const pace = `M${x(today)},${y(p.entered)} L${x(days)},${y(p.entered + p.avg7 * (days - today))}`;
  const step = total / 4;
  const ticks = [0, step, step * 2, step * 3, total];
  const dayTicks = [...new Set([1, ...[0.2, 0.4, 0.6, 0.8].map((f) => Math.round(days * f)), days])];
  const k = (v) => (v >= 1000 ? `${Math.round(v / 100) / 10}k` : Math.round(v));
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ display: 'block' }}>
      {ticks.map((v) => (
        <g key={v}>
          <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="#efefef" />
          <text x={L - 5} y={y(v) + 3} fontSize="7.5" textAnchor="end" fill="#555">{k(v)}</text>
        </g>
      ))}
      {dayTicks.map((d) => <text key={d} x={x(d)} y={H - 4} fontSize="7.5" textAnchor="middle" fill="#555">{d}</text>)}
      <line x1={x(1)} y1={y(0)} x2={x(days)} y2={y(total)} stroke="#999" strokeDasharray="2 2" />
      <text x={x(days * 0.6)} y={y(total * 0.71)} fontSize="7.5" fill="#444">Plan</text>
      {p.avg7 > 0 && <path d={pace} stroke="var(--red)" strokeDasharray="3 2" fill="none" strokeWidth="1" />}
      {actual && <path d={actual} stroke="var(--red)" strokeWidth="1.8" fill="none" />}
      <circle cx={x(today)} cy={y(p.entered)} r="2.6" fill="var(--red)" />
      <text x={Math.min(x(today) + 5, W - 70)} y={y(p.entered) - 5} fontSize="8" fontWeight="700" fill="#222">{fmtUS(p.entered)} today</text>
    </svg>
  );
}

/** Card reader status: the reader on this PC (live), and the operators' PCs (from their screens). */
function ReaderBar({ reader, team }) {
  const here = readerLabel(reader);
  const on = team.filter((t) => t.reader?.state === 'online').length;
  const off = team.filter((t) => ['offline', 'no-agent'].includes(t.reader?.state)).length;
  const hint = reader.agent === 'missing' ? AGENT_MISSING
    : reader.agent === 'running' && !reader.online ? 'No card reader plugged in. Connect it to this PC.'
      : reader.online ? reader.reader : 'Looking for the card reader…';
  return (
    <div className={`card reader-bar ${here.tone}`}>
      <span className={`reader-dot ${here.tone}`} />
      <div className="grow">
        <div className="bold">Card reader on this PC: {here.tone === 'green' ? 'Connected' : here.tone === 'red' ? 'Not connected' : 'Checking…'}</div>
        <div className="tiny muted">{hint}</div>
        {reader.agent === 'missing' && <a className="btn btn-sm" style={{ marginTop: 6 }} href={AGENT_SETUP_URL} download>Download reader setup (once per PC)</a>}
      </div>
      <div className="tiny" style={{ textAlign: 'right' }}>
        <div><b className="green">{on}</b> operator reader{on === 1 ? '' : 's'} online</div>
        {off > 0 && <div><b className="red">{off}</b> offline</div>}
      </div>
    </div>
  );
}
