
import { useEffect, useId, useState } from 'react';
import mermaid from 'mermaid';

mermaid.initialize({
  startOnLoad: false,
  securityLevel: 'strict',
  theme: 'base',
  themeVariables: {
    background: '#ffffff',
    primaryColor: '#ffffff',
    primaryTextColor: '#111111',
    primaryBorderColor: '#333333',
    lineColor: '#333333',
    secondaryColor: '#ffffff',
    tertiaryColor: '#ffffff',
    fontFamily: 'Arial, sans-serif',
  },
});

function inline(text, keyBase) {
  const out = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/g;
  let last = 0;
  let match;
  let i = 0;

  while ((match = re.exec(text))) {
    if (match.index > last) out.push(text.slice(last, match.index));

    const token = match[0];
    const key = `${keyBase}-${i++}`;

    if (token.startsWith('`')) {
      out.push(<code key={key}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('**')) {
      out.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else {
      out.push(<em key={key}>{token.slice(1, -1)}</em>);
    }

    last = match.index + token.length;
  }

  if (last < text.length) out.push(text.slice(last));
  return out;
}

function CodeBlock({ lang, code }) {
  const [copied, setCopied] = useState(false);

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch (error) {
      console.error('Copy failed:', error);
    }
  }

  return (
    <div className="md-code">
      <div className="md-code-bar">
        <span>{lang || 'code'}</span>
        <button className="ghost tiny" onClick={copyCode}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre><code>{code}</code></pre>
    </div>
  );
}

function MermaidBlock({ code }) {
  const reactId = useId();
  const diagramId = `mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const [svg, setSvg] = useState('');
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;

    async function renderDiagram() {
      try {
        setSvg('');
        setError(false);

        const result = await mermaid.render(diagramId, code);

        if (active) setSvg(result.svg);
      } catch (err) {
        console.error('Mermaid rendering error:', err);
        if (active) setError(true);
      }
    }

    renderDiagram();

    return () => {
      active = false;
    };
  }, [code, diagramId]);

  if (error) {
    return (
      <div className="md-mermaid-error">
        <p>Diagram could not be rendered. Mermaid source:</p>
        <CodeBlock lang="mermaid" code={code} />
      </div>
    );
  }

  if (!svg) {
    return <div className="md-mermaid-loading">Rendering diagram...</div>;
  }

  return (
    <div
      className="md-mermaid"
      style={{
        width: '100%',
        overflowX: 'auto',
        padding: '12px',
        margin: '12px 0',
        background: '#fff',
        border: '1px solid #ddd',
        borderRadius: '8px',
        boxSizing: 'border-box',
      }}
    >
      <div
        style={{
          minWidth: 'max-content',
          display: 'flex',
          justifyContent: 'center',
        }}
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    </div>
  );
}

export default function Markdown({ text }) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const blocks = [];

  let i = 0;
  let k = 0;

  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^```\s*([\w+-]*)/);

    if (fence) {
      const code = [];
      const language = (fence[1] || '').toLowerCase();

      i++;

      while (i < lines.length && !lines[i].startsWith('```')) {
        code.push(lines[i]);
        i++;
      }

      if (i < lines.length) i++;

      const source = code.join('\n');

      if (language === 'mermaid') {
        blocks.push(<MermaidBlock key={k++} code={source} />);
      } else {
        blocks.push(
          <CodeBlock key={k++} lang={language} code={source} />
        );
      }

      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.*)/);

    if (heading) {
      blocks.push(
        <p key={k++} className={`md-h md-h${heading[1].length}`}>
          {inline(heading[2], k)}
        </p>
      );
      i++;
      continue;
    }

    if (/^\s*([-*•]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]/.test(line);
      const items = [];

      while (
        i < lines.length &&
        /^\s*([-*•]|\d+[.)])\s+/.test(lines[i])
      ) {
        const content = lines[i].replace(
          /^\s*([-*•]|\d+[.)])\s+/,
          ''
        );

        items.push(
          <li key={items.length}>
            {inline(content, `${k}-${items.length}`)}
          </li>
        );

        i++;
      }

      blocks.push(
        ordered ? <ol key={k++}>{items}</ol> : <ul key={k++}>{items}</ul>
      );
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    const paragraph = [];

    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(```|#{1,4}\s|\s*([-*•]|\d+[.)])\s+)/.test(lines[i])
    ) {
      paragraph.push(lines[i]);
      i++;
    }

    blocks.push(
      <p key={k++}>{inline(paragraph.join(' '), k)}</p>
    );
  }

  return <div className="md">{blocks}</div>;
}

// Plain text for reading aloud. Code and Mermaid blocks are skipped.
export const speakable = (md) =>
  String(md || '')
    .replace(/```[\s\S]*?```/g, ' (see the code or diagram) ')
    .replace(/[`*#>]/g, '')
    .replace(/\n+/g, '. ');
