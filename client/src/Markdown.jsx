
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

// Safe URL handling for Markdown links.
function safeUrl(url) {
  try {
    const parsed = new URL(url, window.location.origin);

    if (['http:', 'https:', 'mailto:'].includes(parsed.protocol)) {
      return url;
    }

    return null;
  } catch {
    return null;
  }
}

// Inline Markdown: bold, italic, code and links.
function inline(text, keyBase) {
  const out = [];

  const re = new RegExp(
    '(`[^`]+`|\\*\\*[^*]+\\*\\*|\\*[^*\\s][^*]*\\*|\\[[^\\]]+\\]\\([^)]+\\))',
    'g'
  );

  let last = 0;
  let match;
  let i = 0;

  while ((match = re.exec(text))) {
    if (match.index > last) {
      out.push(text.slice(last, match.index));
    }

    const token = match[0];
    const key = `${keyBase}-${i++}`;

    if (token.startsWith('`')) {
      out.push(
        <code key={key}>{token.slice(1, -1)}</code>
      );
    } else if (token.startsWith('**')) {
      out.push(
        <strong key={key}>{token.slice(2, -2)}</strong>
      );
    } else if (token.startsWith('*')) {
      out.push(
        <em key={key}>{token.slice(1, -1)}</em>
      );
    } else {
      const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);

      if (link) {
        const href = safeUrl(link[2]);

        out.push(
          href ? (
            <a
              key={key}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
            >
              {link[1]}
            </a>
          ) : (
            link[1]
          )
        );
      }
    }

    last = match.index + token.length;
  }

  if (last < text.length) {
    out.push(text.slice(last));
  }

  return out;
}

function CodeBlock({ lang, code }) {
  const [copied, setCopied] = useState(false);

  async function copyCode() {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = code;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();

        const success = document.execCommand('copy');
        document.body.removeChild(textarea);

        if (!success) throw new Error('Copy failed');
      }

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

      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function MermaidBlock({ code }) {
  const reactId = useId();

  const diagramId =
    `mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const [svg, setSvg] = useState('');
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;

    async function renderDiagram() {
      try {
        setSvg('');
        setError(false);

        const result = await mermaid.render(diagramId, code);

        if (active) {
          setSvg(result.svg);
        }
      } catch (err) {
        console.error('Mermaid rendering error:', err);

        if (active) {
          setError(true);
        }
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
    return (
      <div className="md-mermaid-loading">
        Rendering diagram...
      </div>
    );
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

// Markdown table separator detection.
function isTableSeparator(line) {
  return /^\s*\|?[\s:|-]+\|?\s*$/.test(line) &&
    line.includes('-');
}

function parseTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function MarkdownTable({ headers, rows }) {
  return (
    <div className="md-table-wrap">
      <table className="md-table">
        <thead>
          <tr>
            {headers.map((header, i) => (
              <th key={i}>
                {inline(header, `th-${i}`)}
              </th>
            ))}
          </tr>
        </thead>

        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {headers.map((_, colIndex) => (
                <td key={colIndex}>
                  {inline(row[colIndex] || '', `${rowIndex}-${colIndex}`)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function Markdown({ text }) {
  const lines = String(text || '')
    .replace(/\r/g, '')
    .split('\n');

  const blocks = [];

  let i = 0;
  let k = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code blocks.
    const fence = line.match(/^\s*```([a-zA-Z0-9_-]*)\s*$/);

    if (fence) {
      const code = [];
      const language = (fence[1] || '').toLowerCase();

      i++;

      while (
        i < lines.length &&
        !/^\s*```\s*$/.test(lines[i])
      ) {
        code.push(lines[i]);
        i++;
      }

      if (i < lines.length) {
        i++;
      }

      const source = code.join('\n');

      if (language === 'mermaid') {
        blocks.push(
          <MermaidBlock key={k++} code={source} />
        );
      } else {
        blocks.push(
          <CodeBlock
            key={k++}
            lang={language}
            code={source}
          />
        );
      }

      continue;
    }

    // Headings.
    const heading = line.match(/^(#{1,4})\s+(.*)/);

    if (heading) {
      blocks.push(
        <p
          key={k++}
          className={`md-h md-h${heading[1].length}`}
        >
          {inline(heading[2], k)}
        </p>
      );

      i++;
      continue;
    }

    // Horizontal rule.
    if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push(<hr key={k++} className="md-hr" />);
      i++;
      continue;
    }

    // Markdown tables.
    if (
      i + 1 < lines.length &&
      line.includes('|') &&
      isTableSeparator(lines[i + 1])
    ) {
      const headers = parseTableRow(line);
      const rows = [];

      i += 2;

      while (i < lines.length && lines[i].includes('|')) {
        rows.push(parseTableRow(lines[i]));
        i++;
      }

      blocks.push(
        <MarkdownTable
          key={k++}
          headers={headers}
          rows={rows}
        />
      );

      continue;
    }

    // Blockquotes.
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];

      while (
        i < lines.length &&
        /^\s*>\s?/.test(lines[i])
      ) {
        quoteLines.push(
          lines[i].replace(/^\s*>\s?/, '')
        );

        i++;
      }

      blocks.push(
        <blockquote key={k++} className="md-quote">
          {quoteLines.map((quote, index) => (
            <p key={index}>
              {inline(quote, `quote-${index}`)}
            </p>
          ))}
        </blockquote>
      );

      continue;
    }

    // Ordered and unordered lists.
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
        ordered ? (
          <ol key={k++}>{items}</ol>
        ) : (
          <ul key={k++}>{items}</ul>
        )
      );

      continue;
    }

    // Ignore empty lines.
    if (!line.trim()) {
      i++;
      continue;
    }

    // Normal paragraphs.
    const paragraph = [];

    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(```|#{1,4}\s|([-*•]|\d+[.)])\s+|>)/.test(lines[i]) &&
      !(
        i + 1 < lines.length &&
        lines[i].includes('|') &&
        isTableSeparator(lines[i + 1])
      ) &&
      !/^\s*(---+|\*\*\*+|___+)\s*$/.test(lines[i])
    ) {
      paragraph.push(lines[i]);
      i++;
    }

    blocks.push(
      <p key={k++}>
        {inline(paragraph.join(' '), k)}
      </p>
    );
  }

  return <div className="md">{blocks}</div>;
}

// Plain text for reading aloud.
// Code and Mermaid blocks are skipped.
export const speakable = (md) =>
  String(md || '')
    .replace(/```[\s\S]*?```/g, ' (see the code or diagram) ')
    .replace(/!\[.*?\]\(.*?\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[`*#>]/g, '')
    .replace(/\n+/g, '. ');
