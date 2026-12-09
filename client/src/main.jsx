import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App.jsx';
import { reportClientError } from './api.js';
import './styles.css';

/** A page that crashed: the error goes to the system log and a message is shown instead of a blank screen. */
class CrashGuard extends React.Component {
  constructor(props) { super(props); this.state = { failed: false }; }
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error, info) {
    reportClientError({ kind: 'crash', message: `Page crashed: ${error?.message || error}`, stack: `${error?.stack || ''}\n${info?.componentStack || ''}` });
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div style={{ maxWidth: 460, margin: '80px auto', padding: 24, textAlign: 'center', fontFamily: 'inherit' }}>
        <h2 style={{ fontSize: 18, marginBottom: 8 }}>Something went wrong on this page</h2>
        <p style={{ color: '#555', fontSize: 14, lineHeight: 1.5 }}>The problem has been recorded for the admin. Reload the page to carry on.</p>
        <button type="button" className="btn btn-primary" style={{ marginTop: 14 }} onClick={() => window.location.reload()}>Reload the page</button>
      </div>
    );
  }
}

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <CrashGuard>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </CrashGuard>
  </React.StrictMode>,
);
