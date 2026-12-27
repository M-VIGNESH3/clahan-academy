import React from 'react';
import { ContentBlock } from '../types/richQuestion';
import { Code, Image as ImageIcon, Table as TableIcon, Terminal, Copy, Check } from 'lucide-react';

interface RichContentRendererProps {
  blocks?: ContentBlock[];
  rawText?: string;
  legacyImages?: string[];
  onImageClick?: (imageUrl: string, altText?: string) => void;
  className?: string;
}

interface RawSegment {
  type: 'text' | 'code';
  content: string;
  language?: string;
}

const CODE_LINE_PATTERNS = [
  /^\s{2,}\S/, // Indented line (2+ spaces)
  /^\t+\S/, // Tab-indented line
  /^(def|class|async\s+def|for|while|if|elif|else:|try:|except|finally:|with|return|yield|import|from|lambda|print\s*\(|input\s*\(|#include|using\s+namespace|int\s+main|public\s+|private\s+|protected\s+|static\s+|void\s+|function\s+|const\s+|let\s+|var\s+|console\.log|SELECT\s+|INSERT\s+|UPDATE\s+|DELETE\s+|CREATE\s+TABLE)\b/,
  /^[A-Za-z_][A-Za-z0-9_.]*(\[[^\]]*\])*\s*(\+|-|\*|\/|\/\/|%|==|!=|<=|>=|=)\s*.+/,
  /^[A-Za-z_][A-Za-z0-9_.]*\(.*\)\s*$/,
  /^@[A-Za-z_][A-Za-z0-9_.]*(\(.*\))?\s*$/,
  /^[\{\}\[\]\(\);]+$/
];

function isProbableCodeLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  // Normal English sentences ending with '?' or '.' that don't start with code keywords are prose
  if (/^(what|which|find|choose|select|predict|identify|how|why|when|where|in\s+the|given|consider|suppose|assume|calculate|determine|evaluate)\b/i.test(trimmed) && !/[;{}]|^\s*(print|def|for|while|if)\b/.test(trimmed)) {
    return false;
  }
  return CODE_LINE_PATTERNS.some(rx => rx.test(line));
}

function parseRawTextSegments(raw: string): RawSegment[] {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const segments: RawSegment[] = [];

  // Handle explicit ```lang ... ``` fenced blocks first
  const fenceRegex = /```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  const pushUnfenced = (chunk: string) => {
    if (!chunk.trim()) return;
    const lines = chunk.split('\n');
    let textBuf: string[] = [];
    let codeBuf: string[] = [];

    const flushText = () => {
      const joined = textBuf.join('\n').trim();
      if (joined) segments.push({ type: 'text', content: joined });
      textBuf = [];
    };
    const flushCode = () => {
      // Preserve leading spaces inside code lines while trimming outer blank lines
      while (codeBuf.length > 0 && !codeBuf[0].trim()) codeBuf.shift();
      while (codeBuf.length > 0 && !codeBuf[codeBuf.length - 1].trim()) codeBuf.pop();
      if (codeBuf.length > 0) segments.push({ type: 'code', content: codeBuf.join('\n') });
      codeBuf = [];
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) {
        if (codeBuf.length > 0) {
          // Keep blank line inside code only if next non-empty line is also code
          const nextNonEmpty = lines.slice(i + 1).find(l => l.trim().length > 0);
          if (nextNonEmpty && isProbableCodeLine(nextNonEmpty)) {
            codeBuf.push('');
          } else {
            flushCode();
          }
        } else if (textBuf.length > 0) {
          textBuf.push('');
        }
        continue;
      }

      if (isProbableCodeLine(line)) {
        flushText();
        codeBuf.push(line);
      } else {
        flushCode();
        textBuf.push(line);
      }
    }
    flushCode();
    flushText();
  };

  while ((match = fenceRegex.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      pushUnfenced(normalized.slice(lastIndex, match.index));
    }
    segments.push({
      type: 'code',
      language: match[1] || 'Code Snippet',
      content: match[2].replace(/^\n+|\n+$/g, '')
    });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < normalized.length) {
    pushUnfenced(normalized.slice(lastIndex));
  }

  return segments.length > 0 ? segments : [{ type: 'text', content: normalized }];
}

export const RichContentRenderer: React.FC<RichContentRendererProps> = ({
  blocks,
  rawText,
  legacyImages,
  onImageClick,
  className = ''
}) => {
  const [copiedCodeId, setCopiedCodeId] = React.useState<string | null>(null);

  const handleCopyCode = (code: string, id: string) => {
    navigator.clipboard.writeText(code);
    setCopiedCodeId(id);
    setTimeout(() => setCopiedCodeId(null), 2000);
  };

  let parsedBlocks: ContentBlock[] = [];
  if (Array.isArray(blocks)) {
    parsedBlocks = blocks;
  } else if (typeof blocks === 'string' && (blocks as string).trim().length > 0) {
    try {
      const parsed = JSON.parse(blocks);
      if (Array.isArray(parsed)) parsedBlocks = parsed;
    } catch (e) {
      parsedBlocks = [];
    }
  }

  let parsedImages: string[] = [];
  if (Array.isArray(legacyImages)) {
    parsedImages = legacyImages.filter(img => typeof img === 'string' && img.trim().length > 0);
  } else if (typeof legacyImages === 'string' && (legacyImages as string).trim().length > 0) {
    try {
      const parsed = JSON.parse(legacyImages);
      if (Array.isArray(parsed)) parsedImages = parsed;
    } catch (e) {
      parsedImages = [legacyImages];
    }
  }

  // 1. If explicit content blocks exist and are non-empty
  if (parsedBlocks && parsedBlocks.length > 0) {
    return (
      <div className={`space-y-4 ${className}`}>
        {parsedBlocks.map((block, index) => {
          if (!block || typeof block !== 'object') return null;
          const key = block.id || `block-${index}`;
          switch (block.type) {
            case 'text':
              return (
                <div 
                  key={key} 
                  className="text-sm md:text-base text-slate-100 dark:text-slate-100 leading-relaxed whitespace-pre-wrap font-sans"
                >
                  {block.content}
                </div>
              );

            case 'image':
              return (
                <div key={key} className="my-3 space-y-1">
                  <div 
                    onClick={() => onImageClick && onImageClick(block.content, block.caption || block.altText)}
                    className="relative group cursor-pointer inline-block max-w-full overflow-hidden rounded-xl border border-white/10 bg-slate-900 shadow-lg"
                  >
                    <img 
                      src={block.content} 
                      alt={block.altText || 'Question Diagram'} 
                      loading="lazy"
                      className="max-w-full h-auto max-h-[450px] object-contain rounded-xl transition-transform duration-200 group-hover:scale-[1.01]"
                    />
                    <div className="absolute inset-0 bg-indigo-950/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-2 text-xs font-bold text-white backdrop-blur-[2px]">
                      <ImageIcon className="h-4 w-4 text-indigo-400" />
                      Click to Zoom / Expand
                    </div>
                  </div>
                  {block.caption && (
                    <p className="text-[11px] text-slate-400 italic font-mono px-1">
                      Figure: {block.caption}
                    </p>
                  )}
                </div>
              );

            case 'code':
              return (
                <div key={key} className="my-3 bg-slate-950 border border-white/10 rounded-xl overflow-hidden shadow-md font-mono text-xs">
                  <div className="bg-slate-900 px-4 py-2 flex items-center justify-between border-b border-white/5 text-[10px] text-slate-400">
                    <span className="font-extrabold uppercase text-indigo-400 flex items-center gap-1.5">
                      <Code className="h-3.5 w-3.5" />
                      {block.language || 'Code Snippet'}
                    </span>
                    <button
                      onClick={() => handleCopyCode(block.content, key)}
                      className="flex items-center gap-1 px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded transition-colors text-[9px] font-bold"
                    >
                      {copiedCodeId === key ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-400" /> Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" /> Copy Code
                        </>
                      )}
                    </button>
                  </div>
                  <pre className="p-4 text-emerald-400 overflow-x-auto whitespace-pre leading-normal">
                    <code>{block.content}</code>
                  </pre>
                </div>
              );

            case 'table':
              return (
                <div key={key} className="my-3 overflow-x-auto rounded-xl border border-white/10 bg-slate-900 shadow-md">
                  {block.tableData && block.tableData.length > 0 ? (
                    <table className="w-full text-xs font-sans text-left text-slate-200">
                      <thead>
                        <tr className="bg-slate-950 border-b border-white/10 text-indigo-400 font-extrabold">
                          {block.tableData[0].map((cell, cIdx) => (
                            <th key={cIdx} className="p-3 border-r last:border-r-0 border-white/5">{cell}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {block.tableData.slice(1).map((row, rIdx) => (
                          <tr key={rIdx} className="border-b last:border-b-0 border-white/5 hover:bg-slate-800/50">
                            {row.map((cell, cIdx) => (
                              <td key={cIdx} className="p-3 border-r last:border-r-0 border-white/5 font-mono">{cell}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <div className="p-4 text-xs font-mono text-slate-300 whitespace-pre-wrap">{block.content}</div>
                  )}
                </div>
              );

            case 'math':
              return (
                <div key={key} className="my-3 p-3 bg-slate-900/80 border border-indigo-500/30 rounded-xl text-center font-mono text-indigo-300 text-sm shadow-inner">
                  <span className="text-[10px] uppercase font-bold text-slate-400 block mb-1">Mathematical Formula</span>
                  <div className="text-base font-extrabold text-white tracking-wide">{block.content}</div>
                </div>
              );

            case 'video':
            case 'audio':
            case 'pdf':
            case 'interactive':
              return (
                <div key={key} className="p-4 bg-slate-900 border border-white/10 rounded-xl text-xs text-indigo-300 font-mono">
                  [{block.type.toUpperCase()} BLOCK]: {block.content}
                </div>
              );

            default:
              return (
                <div key={key} className="text-sm text-slate-200 leading-relaxed font-sans">
                  {block.content}
                </div>
              );
          }
        })}
      </div>
    );
  }

  // 2. Legacy Fallback: rawText string & attached legacyImages array
  const rawSegments = React.useMemo(
    () => (rawText ? parseRawTextSegments(rawText) : []),
    [rawText]
  );

  return (
    <div className={`space-y-4 ${className}`}>
      {rawSegments.map((seg, idx) => {
        if (seg.type === 'code') {
          const codeLines = seg.content.split('\n');
          return (
            <div
              key={`raw-code-${idx}`}
              className="rounded-xl border border-indigo-500/25 bg-slate-950/95 overflow-hidden shadow-lg"
            >
              <div className="px-4 py-2 bg-slate-900/90 border-b border-white/10 flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-indigo-300">
                <span className="flex items-center gap-1.5">
                  <Terminal className="h-3.5 w-3.5 text-indigo-400" />
                  {seg.language || 'Code Snippet'}
                </span>
                <span className="text-slate-500 font-mono">{codeLines.length} {codeLines.length === 1 ? 'line' : 'lines'}</span>
              </div>
              <div className="p-4 overflow-x-auto">
                <table className="w-full border-collapse font-mono text-[13px] md:text-sm leading-6">
                  <tbody>
                    {codeLines.map((ln, lineIdx) => (
                      <tr key={lineIdx} className="hover:bg-white/[0.03]">
                        <td className="select-none pr-4 text-right text-slate-600 w-7 align-top font-mono text-xs">
                          {lineIdx + 1}
                        </td>
                        <td className="text-emerald-300 whitespace-pre align-top">
                          {ln.length > 0 ? ln : ' '}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          );
        }

        return (
          <div
            key={`raw-text-${idx}`}
            className="text-[15px] md:text-base text-slate-100 leading-7 whitespace-pre-wrap font-sans tracking-[0.01em]"
          >
            {seg.content}
          </div>
        );
      })}

      {parsedImages && parsedImages.length > 0 && (
        <div className="flex flex-wrap gap-4 pt-2">
          {parsedImages.map((imgUrl, i) => (
            <div 
              key={i} 
              onClick={() => onImageClick && onImageClick(imgUrl, `Question Attachment #${i + 1}`)}
              className="relative group cursor-pointer overflow-hidden rounded-xl border border-white/10 bg-slate-900 shadow-md"
            >
              <img 
                src={imgUrl} 
                alt={`Question diagram ${i + 1}`} 
                loading="lazy" 
                className="max-w-full h-auto max-h-[350px] object-contain rounded-xl transition-transform duration-200 group-hover:scale-[1.01]"
              />
              <div className="absolute inset-0 bg-indigo-950/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-2 text-xs font-bold text-white backdrop-blur-[2px]">
                <ImageIcon className="h-4 w-4 text-indigo-400" />
                Click to Zoom
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
