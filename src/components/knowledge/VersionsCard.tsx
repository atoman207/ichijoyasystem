import clsx from "clsx";
import type { KnowledgeEntry, KnowledgeVersion } from "@/lib/db/types";
import { lineDiff } from "@/lib/doc-drafts";
import { fieldChanges, VERSION_REASON_LABEL, versionPair } from "@/lib/knowledge-versions";
import { restoreKnowledgeVersion } from "@/lib/actions/knowledge";
import { userName } from "@/lib/db/queries";
import { fmtDateTime } from "@/lib/format";
import Link from "@/components/ui/Link";
import { Badge, Button, Card, CardHeader } from "@/components/ui";

/**
 * 社内資料の版の履歴 (社内資料の画面・議事録の画面で共通)。
 * 版を選ぶと、その版と次の版 (なければ今の内容) の違いを出す。戻せる人には「この版に戻す」
 */
export function VersionsCard({
  entry,
  versions,
  shown,
  basePath,
  canRestore,
  title = "版の履歴",
  anchor = "versions",
}: {
  entry: KnowledgeEntry;
  versions: KnowledgeVersion[];
  /** 違いを出す版の番号 (?v=) */
  shown?: number;
  /** 画面の場所 (版のリンク・戻した後の戻り先) */
  basePath: string;
  canRestore: boolean;
  title?: string;
  anchor?: string;
}) {
  const pair = shown ? versionPair(versions, entry, shown) : null;
  const href = (v?: number) => `${basePath}${basePath.includes("?") ? "&" : "?"}${v ? `v=${v}` : ""}#${anchor}`;
  return (
    <Card id={anchor}>
      <CardHeader
        title={title}
        description={versions.length ? `保存のたびに、変える前の内容を残しています (新しい順・${versions.length} 版)。版を押すと次の内容との違いを出します` : "まだ以前の版はありません (内容を変えると、変える前の内容がここに残ります)"}
      />
      {versions.length > 0 && (
        <ul className="divide-y divide-line text-sm" data-testid="knowledge-versions">
          {versions.map((v) => (
            <li key={v.id} className={clsx("flex flex-wrap items-center gap-x-3 gap-y-1 py-2", shown === v.version && "bg-accent-soft/40")}>
              <Link href={href(v.version)} className="font-medium text-accent hover:underline">版 {v.version}</Link>
              <span className="text-xs text-ink-2">{fmtDateTime(v.replacedAt)} に {userName(v.replacedBy)} が置き換え</span>
              <Badge tone={v.reason === "delete" ? "critical" : v.reason === "restore" ? "warn" : "info"} dot={false}>{VERSION_REASON_LABEL[v.reason]}</Badge>
              <span className="min-w-0 truncate text-xs text-ink-3">{v.title}</span>
            </li>
          ))}
        </ul>
      )}
      {pair && (
        <div className="mt-4 border-t border-line pt-3" data-testid="knowledge-version-diff">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium text-ink">
              版 {pair.from.version} ({fmtDateTime(pair.from.savedAt)} {userName(pair.from.savedBy)} の保存) → {pair.toLabel}
            </p>
            <Link href={href()} className="text-xs text-accent hover:underline">閉じる</Link>
          </div>
          <p className="mb-2 text-xs text-ink-3">赤 = 版 {pair.from.version} にあって {pair.toLabel} にない行 / 緑 = {pair.toLabel} で増えた行</p>
          {fieldChanges(pair.from, pair.to).length > 0 && (
            <ul className="mb-2 space-y-0.5 text-xs">
              {fieldChanges(pair.from, pair.to).map((c) => (
                <li key={c.label}>
                  {c.label}: <span className="bg-critical-soft text-critical-ink line-through">{c.from}</span> → <span className="bg-good-soft text-good-ink">{c.to}</span>
                </li>
              ))}
            </ul>
          )}
          <pre className="max-h-[480px] overflow-auto rounded-lg border border-line bg-subtle p-3 font-sans text-sm leading-relaxed whitespace-pre-wrap">
            {lineDiff(pair.from.body, pair.to.body ?? "").map((l, i) => (
              <div key={i} className={clsx(l.op === "add" && "bg-good-soft text-good-ink", l.op === "del" && "bg-critical-soft text-critical-ink line-through")}>
                <span className="mr-2 inline-block w-3 text-ink-3 select-none" aria-hidden>{l.op === "add" ? "+" : l.op === "del" ? "−" : " "}</span>
                {l.text || " "}
              </div>
            ))}
          </pre>
          {canRestore && (
            <form action={restoreKnowledgeVersion.bind(null, entry.id)} className="mt-2">
              <input type="hidden" name="version" value={pair.from.version} />
              <input type="hidden" name="returnTo" value={basePath} />
              <Button type="submit" size="sm" variant="secondary">この版 (版 {pair.from.version}) の内容に戻す</Button>
              <span className="ml-2 text-xs text-ink-3">今の内容も版に残ります</span>
            </form>
          )}
        </div>
      )}
    </Card>
  );
}
