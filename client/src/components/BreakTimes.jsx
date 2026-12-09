/** The breaks one person took on the day, with start and end times. */
export default function BreakTimes({ list = [], empty = 'No breaks taken.' }) {
  const own = list.filter((b) => b.kind === 'break');
  return (
    <div className="break-times">
      <div className="small bold" style={{ marginBottom: 6 }}>
        Breaks taken{list.length ? ` · ${own.length} ${own.length === 1 ? 'break' : 'breaks'} taken by the operator` : ''}
      </div>
      {list.length === 0 ? <div className="muted small">{empty}</div> : (
        <div className="table-scroll">
        <table className="table table-compact">
          <thead><tr><th>S.No</th><th>Type</th><th>Started</th><th>Ended</th><th className="r">Length</th></tr></thead>
          <tbody>
            {list.map((b, i) => (
              <tr key={i}>
                <td className="muted">{i + 1}</td>
                <td><i className={`sw ${b.code}`} /> {b.label}</td>
                <td>{b.from}</td>
                <td>{b.open ? <b>still on it</b> : b.to}</td>
                <td className="r">{b.len}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
    </div>
  );
}
