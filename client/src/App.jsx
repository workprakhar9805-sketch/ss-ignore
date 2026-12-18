import { useEffect, useState } from 'react';

const api = (path, opts) =>
  fetch(`/api${path}`, { headers: { 'Content-Type': 'application/json' }, ...opts });

export default function App() {
  const [notes, setNotes] = useState([]);
  const [text, setText] = useState('');
  const [db, setDb] = useState('checking');
  const [error, setError] = useState('');
  const shield = window.popup?.protected;

  const load = async () => {
    try {
      const health = await (await api('/health')).json();
      setDb(health.db);
      if (health.db === 'connected') setNotes(await (await api('/notes')).json());
    } catch {
      setDb('unreachable');
    }
  };

  useEffect(() => { load(); }, []);

  const add = async (e) => {
    e.preventDefault();
    if (!text.trim()) return;
    const res = await api('/notes', { method: 'POST', body: JSON.stringify({ text }) });
    if (!res.ok) return setError((await res.json()).error || 'Save failed');
    setError('');
    setText('');
    load();
  };

  const remove = async (id) => {
    await api(`/notes/${id}`, { method: 'DELETE' });
    load();
  };

  return (
    <div className="app">
      <header>
        <h1>Private Notes</h1>
        <span className={`badge ${shield ? 'on' : 'off'}`}>
          {shield === undefined ? 'Browser: not protected' : shield ? 'Hidden from screenshots' : 'Protection unavailable'}
        </span>
      </header>

      <p className="db">Database: <b>{db}</b></p>

      <form onSubmit={add}>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Write a note..." />
        <button type="submit" disabled={db !== 'connected'}>Add</button>
      </form>
      {error && <p className="error">{error}</p>}

      <ul>
        {notes.map((n) => (
          <li key={n._id}>
            <span>{n.text}</span>
            <button className="x" onClick={() => remove(n._id)} aria-label="Delete">×</button>
          </li>
        ))}
        {db === 'connected' && notes.length === 0 && <li className="empty">No notes yet.</li>}
      </ul>
    </div>
  );
}
