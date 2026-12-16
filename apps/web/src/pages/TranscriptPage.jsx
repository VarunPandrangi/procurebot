import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { negotiations } from '../lib/api.js';
import './transcript-print.css';

const labels = { buyer: 'Buyer', supplier: 'Supplier', bot: 'Negotiation assistant', system: 'System' };

export default function TranscriptPage() {
  const { id } = useParams();
  const [transcript, setTranscript] = useState(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setTranscript(null);
    setError(false);
    negotiations.transcript(id, { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setTranscript(data);
    }).catch(() => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [id]);

  return (
    <main className="print-transcript">
      <div className="print-transcript-actions">
        <Link to={`/negotiations/${id}`}>Back to negotiation</Link>
        {transcript && <button type="button" className="btn btn-primary" onClick={() => window.print()}>Print or save PDF</button>}
      </div>
      {error && <p role="alert">This transcript could not be loaded.</p>}
      {!transcript && !error && <p role="status">Loading transcript…</p>}
      {transcript && (
        <article>
          <header>
            <p className="print-transcript-label">ProcureBot · Negotiation transcript</p>
            <h1>{transcript.name}</h1>
            <p>{transcript.supplierName} · {transcript.status.replaceAll('_', ' ')}</p>
          </header>
          {!transcript.messages.length && <p>No delivered messages.</p>}
          {transcript.messages.map((message) => (
            <section key={message.id} className="print-transcript-message">
              <h2>{labels[message.role] ?? 'Participant'}</h2>
              <time dateTime={message.visibleAt}>{new Date(message.visibleAt).toLocaleString()}</time>
              <p>{message.content}</p>
            </section>
          ))}
        </article>
      )}
    </main>
  );
}
