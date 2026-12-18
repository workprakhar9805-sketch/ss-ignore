// Builds one continuous transcript from pieces of speech.
//  - Pieces that follow each other closely (same source) join the same paragraph.
//  - A real pause, or a different source (🎤 / 🔊 / 📸), starts a new paragraph with one icon.
//  - Words repeated across the join (overlap) are removed, and an exact repeat of the
//    previous paragraph is skipped.

const norm = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

// Remove the words at the start of `next` that repeat the end of `prev` (at least 3 words).
export function trimOverlap(prev, next) {
  const a = prev.trim().split(/\s+/);
  const b = next.trim().split(/\s+/);
  const max = Math.min(a.length, b.length, 30);
  for (let n = max; n >= 3; n--) {
    const tail = a.slice(-n).map(norm).join(' ');
    const head = b.slice(0, n).map(norm).join(' ');
    if (tail && tail === head) return b.slice(n).join(' ');
  }
  return next.trim();
}

// text: current transcript. Returns the new transcript.
export function addPiece(text, { label, piece, continues }) {
  const clean = piece.trim();
  if (!clean) return text;
  const paragraphs = text ? text.split('\n\n') : [];
  const last = paragraphs[paragraphs.length - 1] || '';
  const sameSource = last.startsWith(label);
  const lastBody = sameSource ? last.slice(label.length).trim() : last;

  if (continues && sameSource) {
    const rest = trimOverlap(lastBody, clean);
    if (!rest) return text;
    paragraphs[paragraphs.length - 1] = `${last} ${rest}`;
    return paragraphs.join('\n\n');
  }
  if (sameSource && norm(lastBody.replace(/\s+/g, '')) === norm(clean.replace(/\s+/g, ''))) return text;
  return (text ? `${text}\n\n` : '') + `${label} ${clean}`;
}
