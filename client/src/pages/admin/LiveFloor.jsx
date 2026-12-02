import { useEffect } from 'react';
import { useApi } from '../../api.js';
import { Topbar } from '../../components/AdminLayout.jsx';
import { Card, Loading, Pill } from '../../components/ui.jsx';
import { IconBell } from '../../components/Icons.jsx';

export default function LiveFloor() {
  const { data, error, reload } = useApi('/admin/live-floor');
  // Refreshes every 30 seconds
  useEffect(() => { const t = setInterval(reload, 30000); return () => clearInterval(t); }, [reload]);
  if (!data) return <><Topbar title="Live floor" /><Loading error={error} /></>;
  const { summary: s } = data;
  const alerts = data.cards.filter((c) => c.alert).length;

  return (
    <>
      <Topbar title="Live floor" />
      <div className="page">
        <div className="alert-bar">
          <IconBell size={14} />
          <span className="grow"><b>{alerts} alert{alerts === 1 ? '' : 's'}.</b> {data.alerts}</span>
        </div>
        <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 2.15fr) minmax(0, 1fr)', alignItems: 'start' }}>
          <div>
            <div className="between" style={{ marginBottom: 8 }}>
              <div className="small"><b>{s.loggedIn} of {s.total} logged in</b> · {s.typing} typing now · {s.lastHour} records in the last hour · <span className="green">{s.readersOnline} reader{s.readersOnline === 1 ? '' : 's'} online</span>{s.readersOffline > 0 && <> · <span className="red bold">{s.readersOffline} offline</span></>}</div>
              <div className="tiny muted">Refreshes every 30 seconds</div>
            </div>
            {data.cards.length === 0 && <div className="card empty-note">No active operators. Add them in Settings.</div>}
            <div className="grid g3">
              {data.cards.map((c) => <OpCard key={c.id} c={c} />)}
            </div>
            <div className="note-box" style={{ marginTop: 12 }}>Auto break means logged in with no keyboard or mouse use for {data.idleMinutes} minutes; it is counted as break, not working time, and ends at the next key press. Breaks are started by the operator with Take a break. Both limits are set in Settings. Reader online / offline is the RFID reader on each operator's PC, reported by the operator screen every 30 seconds.</div>
          </div>
          <Card title="Saves as they happen" right={<Pill tone="green">Live</Pill>}>
            {data.feed.length === 0 && <div className="empty-note">No records saved today yet.</div>}
            {data.feed.map((f, i) => (
              <div key={i} className="feed-item">
                <span className="t">{f.t}</span>
                <div className="grow"><div className="bold">{f.who}</div><div className="muted ellipsis">{f.title}</div></div>
                <Pill tone={f.tone}>{f.result}</Pill>
              </div>
            ))}
          </Card>
        </div>
      </div>
    </>
  );
}

function OpCard({ c }) {
  const max = Math.max(...c.bars, 1);
  return (
    <div className={`op-card ${c.alert ? 'alert' : ''} ${c.out ? 'out' : ''}`}>
      <div className="between">
        <div className="row">
          <span className={`avatar ${c.red ? 'red' : ''}`}>{c.initials}</span>
          <div><div className="bold" style={{ fontSize: 12.5 }}>{c.name}</div><div className="tiny muted">{c.id}</div></div>
        </div>
        <Pill tone={c.badge.tone}>{c.badge.label}</Pill>
      </div>
      <div className="task">
        <div className="st"><i className={`dot ${c.dot}`} /> {c.state}</div>
        {c.reader && <div className={`reader-line ${c.reader.tone}`} title={c.reader.title}><i className={`dot ${c.reader.tone}`} /> {c.reader.label}{c.reader.state === 'no-agent' ? ' · agent not running' : ''}</div>}
        <div className="tt ellipsis">{c.task}</div>
      </div>
      <div className="between" style={{ alignItems: 'flex-end' }}>
        <div>
          <div style={{ fontSize: 21, fontWeight: 700 }}>{c.count}</div>
          <div className="tiny muted" style={{ maxWidth: 90 }}>today · {c.saved}</div>
        </div>
        <div className="spark">{c.bars.map((b, i) => <span key={i} style={{ height: `${Math.max(2, (b / max) * 30)}px` }} />)}</div>
      </div>
    </div>
  );
}
