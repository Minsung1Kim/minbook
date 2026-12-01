"use client";

import React, { useState } from "react";
import { BarChart3, ChevronDown, ChevronUp } from "lucide-react";

const QUANT_START_TAG = "<!--QUANT_MATH_START-->";
const QUANT_END_TAG = "<!--QUANT_MATH_END-->";

function splitQuantMathContent(raw: string): {
  mainContent: string;
  quantContent: string | null;
} {
  const startIdx = raw.indexOf(QUANT_START_TAG);
  if (startIdx === -1) {
    return { mainContent: raw, quantContent: null };
  }

  const endIdx = raw.indexOf(QUANT_END_TAG, startIdx + QUANT_START_TAG.length);
  const mainContent = raw.slice(0, startIdx).trimEnd();
  if (endIdx === -1) {
    // Still streaming the hidden quant block — don't flash raw comment tags
    return { mainContent, quantContent: null };
  }

  const quantBody = raw
    .slice(startIdx + QUANT_START_TAG.length, endIdx)
    .trim();
  const trailing = raw.slice(endIdx + QUANT_END_TAG.length).trim();
  const combinedMain = trailing ? `${mainContent}\n\n${trailing}`.trim() : mainContent;

  return {
    mainContent: combinedMain,
    quantContent: quantBody || null,
  };
}

function isSafeLinkHref(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function getBadgeToneClass(inner: string): string {
  const upper = inner.trim().toUpperCase();
  if (
    upper === "FRESH" ||
    upper === "GO" ||
    upper.startsWith("FULL SIZE") ||
    upper === "BULLISH" ||
    upper === "LEAN BULLISH"
  ) {
    return "bg-emerald-500/10 text-emerald-300 border-emerald-500/30";
  }
  if (
    upper.includes("DELAYED") ||
    upper.startsWith("HALF SIZE") ||
    upper === "HALF-SIZE" ||
    upper === "WAIT" ||
    upper === "NEUTRAL"
  ) {
    return "bg-amber-500/10 text-amber-300 border-amber-500/30";
  }
  if (
    upper === "STALE" ||
    upper === "SAMPLE" ||
    upper === "VETO" ||
    upper.includes("STAND ASIDE") ||
    upper === "BEARISH" ||
    upper === "HIGH RISK" ||
    upper === "TILT WARNING"
  ) {
    return "bg-rose-500/10 text-rose-300 border-rose-500/30";
  }
  return "bg-zinc-950 text-zinc-100 border-zinc-800";
}

function getHeadingMeta(text: string): {
  titleClass: string;
  dotClass: string;
  isTldr: boolean;
} {
  const lower = text.toLowerCase();
  if (lower.includes("tl;dr") || lower.includes("tldr")) {
    return {
      titleClass: "text-zinc-100",
      dotClass: "bg-zinc-300",
      isTldr: true,
    };
  }
  if (
    lower.includes("careful") ||
    lower.includes("wary") ||
    lower.includes("warning") ||
    lower.includes("watch out") ||
    lower.includes("risk")
  ) {
    return {
      titleClass: "text-amber-300",
      dotClass: "bg-amber-400",
      isTldr: false,
    };
  }
  if (
    lower.includes("expect") ||
    lower.includes("scenario") ||
    lower.includes("level")
  ) {
    return {
      titleClass: "text-sky-300",
      dotClass: "bg-sky-400",
      isTldr: false,
    };
  }
  if (
    lower.includes("gameplan") ||
    lower.includes("plan") ||
    lower.includes("management")
  ) {
    return {
      titleClass: "text-emerald-300",
      dotClass: "bg-emerald-400",
      isTldr: false,
    };
  }
  return {
    titleClass: "text-zinc-100",
    dotClass: "bg-zinc-400",
    isTldr: false,
  };
}

function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRegex = /(\*\*[^*]+\*\*|`[^`]+`|~~[^~]+~~|\[[^\]]+\]\([^)]+\)|\*[^*]+\*)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;

    if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key} className="font-semibold text-zinc-100">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      nodes.push(
        <del key={key} className="text-zinc-500 line-through">
          {token.slice(2, -2)}
        </del>
      );
    } else if (token.startsWith("[") && token.includes("](") && token.endsWith(")")) {
      const splitIdx = token.indexOf("](");
      const label = token.slice(1, splitIdx);
      const href = token.slice(splitIdx + 2, -1).trim();
      if (isSafeLinkHref(href)) {
        nodes.push(
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-emerald-400 hover:text-emerald-300 underline underline-offset-2"
          >
            {label}
          </a>
        );
      } else {
        nodes.push(label);
      }
    } else if (token.startsWith("`") && token.endsWith("`")) {
      const inner = token.slice(1, -1);
      const toneClass = getBadgeToneClass(inner);
      nodes.push(
        <code
          key={key}
          className={`px-1.5 py-0.5 rounded border font-mono text-[12px] tabular-nums ${toneClass}`}
        >
          {inner}
        </code>
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(
        <em key={key} className="italic text-zinc-400">
          {token.slice(1, -1)}
        </em>
      );
    }

    lastIdx = match.index + token.length;
  }

  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }

  return nodes;
}

function renderMarkdownBlocks(
  content: string,
  compact = false
): React.ReactNode[] {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;

  const textSizeClass = compact
    ? "text-xs leading-relaxed text-zinc-300"
    : "text-[13.5px] sm:text-sm leading-[1.65] text-zinc-200";

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (line.trim().startsWith("```")) {
      const lang = line.trim().slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      i++;
      blocks.push(
        <div
          key={`code-${i}`}
          className="my-2.5 rounded-md border border-zinc-800 bg-zinc-950 overflow-x-auto"
        >
          {lang && (
            <div className="px-3 py-1 border-b border-zinc-800/80 text-[10px] font-mono uppercase tracking-wider text-zinc-500">
              {lang}
            </div>
          )}
          <pre className="p-3 text-xs font-mono text-zinc-200 leading-relaxed whitespace-pre">
            {codeLines.join("\n")}
          </pre>
        </div>
      );
      continue;
    }

    // Markdown table
    if (
      line.trim().startsWith("|") &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|/.test(lines[i + 1])
    ) {
      const parseRow = (rowLine: string) =>
        rowLine
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());

      const headers = parseRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(parseRow(lines[i]));
        i++;
      }

      blocks.push(
        <div
          key={`tbl-${i}`}
          className="my-2.5 overflow-x-auto rounded border border-zinc-800 bg-zinc-950/60"
        >
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-zinc-800 bg-zinc-900/70">
                {headers.map((h, idx) => (
                  <th
                    key={idx}
                    className="px-2.5 py-1.5 font-mono text-[11px] uppercase tracking-wider text-zinc-400 font-medium"
                  >
                    {renderInline(h, `th-${i}-${idx}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/60">
              {rows.map((row, rIdx) => (
                <tr key={rIdx} className="hover:bg-zinc-900/40">
                  {row.map((cell, cIdx) => (
                    <td key={cIdx} className="px-2.5 py-1.5 text-zinc-200 align-top">
                      {renderInline(cell, `td-${i}-${rIdx}-${cIdx}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      const meta = getHeadingMeta(text);

      // Render TL;DR section as a crisp summary card
      if (!compact && level <= 2 && meta.isTldr) {
        const tldrLines: string[] = [];
        i++;
        while (i < lines.length && !/^#{1,2}\s+/.test(lines[i])) {
          tldrLines.push(lines[i]);
          i++;
        }
        blocks.push(
          <div
            key={`tldr-${i}`}
            className="mt-4 rounded-md border border-zinc-700/80 bg-zinc-950/90 px-3.5 py-3"
          >
            <div className="flex items-center gap-2 text-xs font-mono uppercase tracking-wider font-semibold text-zinc-100 mb-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
              <span>{renderInline(text, `tldr-h-${i}`)}</span>
            </div>
            <div className="space-y-1">
              {renderMarkdownBlocks(tldrLines.join("\n"), false)}
            </div>
          </div>
        );
        continue;
      }

      if (level === 1) {
        blocks.push(
          <div
            key={`h-${i}`}
            className="text-sm font-semibold text-zinc-100 mt-4 mb-2 border-b border-zinc-800/80 pb-1.5 first:mt-0"
          >
            {renderInline(text, `h-${i}`)}
          </div>
        );
      } else if (level === 2) {
        blocks.push(
          <div
            key={`h-${i}`}
            className={`flex items-center gap-2 text-[12.5px] font-mono uppercase tracking-wider font-semibold mt-4 mb-2 pt-3 border-t border-zinc-800/70 first:mt-0 first:pt-0 first:border-t-0 ${meta.titleClass}`}
          >
            <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${meta.dotClass}`} />
            <span>{renderInline(text, `h-${i}`)}</span>
          </div>
        );
      } else {
        blocks.push(
          <div key={`h-${i}`} className="text-[13px] font-semibold text-zinc-100 mt-3 mb-1">
            {renderInline(text, `h-${i}`)}
          </div>
        );
      }
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*---+\s*$/.test(line)) {
      blocks.push(<hr key={`hr-${i}`} className="my-3 border-zinc-800/80" />);
      i++;
      continue;
    }

    // Blockquote
    if (line.trim().startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote
          key={`bq-${i}`}
          className="my-2.5 pl-3 border-l-2 border-amber-500/70 text-[13px] text-zinc-200 bg-amber-500/5 py-2 pr-3 rounded-r"
        >
          {renderInline(quoteLines.join(" "), `bq-${i}`)}
        </blockquote>
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ""));
        i++;
      }
      blocks.push(
        <ul
          key={`ul-${i}`}
          className={`my-2 space-y-1.5 pl-4 list-disc marker:text-zinc-500`}
        >
          {items.map((item, idx) => (
            <li key={idx} className={textSizeClass}>
              {renderInline(item, `ul-${i}-${idx}`)}
            </li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      blocks.push(
        <ol
          key={`ol-${i}`}
          className="my-2 space-y-2 pl-4 list-decimal marker:text-zinc-400 marker:font-mono marker:text-xs"
        >
          {items.map((item, idx) => (
            <li key={idx} className={textSizeClass}>
              {renderInline(item, `ol-${i}-${idx}`)}
            </li>
          ))}
        </ol>
      );
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Paragraph (collect consecutive non-special lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trim().startsWith("```") &&
      !lines[i].trim().startsWith("#") &&
      !lines[i].trim().startsWith(">") &&
      !lines[i].trim().startsWith("|") &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*---+\s*$/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }

    blocks.push(
      <p key={`p-${i}`} className={`${textSizeClass} my-1.5`}>
        {renderInline(paraLines.join(" "), `p-${i}`)}
      </p>
    );
  }

  return blocks;
}

export function MarkdownMessage({ content }: { content: string }) {
  const [showQuantMath, setShowQuantMath] = useState(false);
  const { mainContent, quantContent } = splitQuantMathContent(content);

  return (
    <div className="space-y-1 break-words">
      {renderMarkdownBlocks(mainContent, false)}

      {quantContent && (
        <div className="pt-2.5 mt-2 border-t border-zinc-800/70">
          <button
            type="button"
            onClick={() => setShowQuantMath((prev) => !prev)}
            className="inline-flex items-center space-x-1.5 px-2.5 py-1 rounded bg-zinc-950 hover:bg-zinc-900 border border-zinc-800 text-[11px] font-mono text-zinc-300 transition-colors"
          >
            <BarChart3 className="w-3.5 h-3.5 text-zinc-400" />
            <span>{showQuantMath ? "Hide Quant Math" : "Show Quant Math"}</span>
            {showQuantMath ? (
              <ChevronUp className="w-3 h-3" />
            ) : (
              <ChevronDown className="w-3 h-3" />
            )}
          </button>

          {showQuantMath && (
            <div className="mt-2 rounded-md border border-zinc-800/80 bg-zinc-950/90 px-3 py-2.5 font-mono tabular-nums">
              {renderMarkdownBlocks(quantContent, true)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
