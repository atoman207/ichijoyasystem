import Link from "next/link";
import { Note } from "@/components/ui";
import type { CapturedDocument } from "@/lib/db/types";
import { habitChecks, type ReadingHabit } from "@/lib/bills/reading-habits";

/**
 * この仕入先の請求書で、前回までに担当者が読み取りを直した点 (請求書の受信箱・仕入請求書の登録の画面)。
 * 今回の読み取りが同じ形なら、確かめる点を添える (値は変えない)
 */
export function HabitNote({ habits, doc, applied, compact }: { habits: ReadingHabit[]; doc?: Pick<CapturedDocument, "extracted">; applied?: string[]; compact?: boolean }) {
  if (!habits.length) return null;
  const checks = doc ? habitChecks(habits, doc) : [];
  const body = (
    <>
      <p className="font-medium">
        この仕入先の請求書で、前回までに読み取りを直した点{applied?.length ? " (今回の読み取りで AI に伝えました)" : ""}:
      </p>
      <ul className="mt-0.5 list-disc pl-5">
        {habits.map((h) => (
          <li key={h.kind}>
            {h.label} (直近 {h.of} 通のうち {h.count} 通
            {h.examples[0] && (
              <>
                。例: <Link href={`/purchases/${h.examples[0].purchaseId}`} className="underline">{h.examples[0].number}</Link> 読み取り {h.examples[0].read} → 登録 {h.examples[0].registered}
              </>
            )}
            )
          </li>
        ))}
      </ul>
      {checks.length > 0 && (
        <ul className="mt-1 list-disc pl-5 font-medium">
          {checks.map((c, i) => (
            <li key={i}>{c}</li>
          ))}
        </ul>
      )}
    </>
  );
  if (compact) return <div className={`mt-1 ${checks.length ? "text-warn-ink" : "text-ink-2"}`} data-testid="bill-habits">{body}</div>;
  return (
    <div data-testid="bill-habits">
      <Note tone={checks.length ? "warn" : "neutral"}>{body}</Note>
    </div>
  );
}
