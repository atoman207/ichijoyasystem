import { highlightSegments } from "@/lib/text-find";

/** 探した言葉に色を付けた文 (改行はそのまま。親に whitespace-pre-wrap を付ける) */
export function Highlighted({ text, terms }: { text: string; terms: string[] }) {
  if (!terms.length) return <>{text}</>;
  return (
    <>
      {highlightSegments(text, terms).map((s, i) =>
        s.hit ? (
          <mark key={i} className="rounded bg-warn-soft px-0.5 text-ink" data-hit>
            {s.text}
          </mark>
        ) : (
          <span key={i}>{s.text}</span>
        ),
      )}
    </>
  );
}
