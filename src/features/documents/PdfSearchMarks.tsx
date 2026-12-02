"use client";
import { useLayoutEffect, useRef } from "react";
import { collapsePdfWhitespace } from "@/domain/pdfText";

/** PDF.js positions each text item independently. Draw on a sibling layer so the original
 * text stays selectable, including matches that wrap to another printed line. */
export function PdfSearchMarks({ spans, phrase, page }: {
  spans: HTMLElement[] | undefined; phrase: string; page: number;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  const lastRevealed = useRef<{ phrase: string; page: number } | null>(null);
  useLayoutEffect(() => {
    const layer = overlay.current;
    const words = collapsePdfWhitespace(phrase);
    if (!layer || !words || !spans) return;
    const pattern = words.split(" ").map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
    const text = spans.map(span => span.textContent ?? "").join(" ");
    const origin = layer.getBoundingClientRect();
    const markers = document.createDocumentFragment();
    let item = 0;
    let start = 0;
    let count = 0;
    let first: DOMRect | undefined;
    for (const match of text.matchAll(new RegExp(pattern, "giu"))) {
      if (++count > 100) break; // Bound layout work for a short search on a very dense page.
      const end = match.index + match[0].length;
      while (item < spans.length && start < end) {
        const node = spans[item]?.firstChild;
        const length = node?.textContent?.length ?? 0;
        const from = Math.max(0, match.index - start);
        const to = Math.min(length, end - start);
        if (node?.nodeType === Node.TEXT_NODE && from < to) {
          const range = document.createRange();
          range.setStart(node, from);
          range.setEnd(node, to);
          for (const rect of range.getClientRects()) {
            if (!(rect.width && rect.height)) continue;
            first ??= rect;
            const mark = document.createElement("span");
            mark.className = "absolute rounded-sm bg-amber-400/45";
            mark.style.left = `${rect.left - origin.left}px`;
            mark.style.top = `${rect.top - origin.top}px`;
            mark.style.width = `${rect.width}px`;
            mark.style.height = `${rect.height}px`;
            markers.append(mark);
          }
        }
        if (end <= start + length) break;
        start += length + 1;
        item++;
      }
    }
    layer.replaceChildren(markers);
    // Reveal the label inside the PDF viewport without moving the surrounding record or keyboard focus.
    const viewport = layer.closest<HTMLElement>("[data-pdf-viewport]");
    if (viewport && first && (lastRevealed.current?.phrase !== words || lastRevealed.current.page !== page)) {
      const bounds = viewport.getBoundingClientRect();
      if (first.top < bounds.top || first.bottom > bounds.bottom) viewport.scrollTop += first.top - bounds.top - viewport.clientHeight / 3;
      if (first.left < bounds.left || first.right > bounds.right) viewport.scrollLeft += first.left - bounds.left - 16;
      lastRevealed.current = { phrase: words, page };
    }
    return () => layer.replaceChildren();
  }, [spans, phrase, page]);
  return <div ref={overlay} aria-hidden="true" className="pdf-search-marks pointer-events-none absolute inset-0" />;
}
