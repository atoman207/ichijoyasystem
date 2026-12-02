"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { setInboxFileRole } from "@/lib/actions/costing-inbox";
import { toast } from "@/components/ui/toast";

/**
 * 届いた見積書のファイルごとの扱い: 見積書 (AI で読み取る) / 商品資料・図面・写真 (読み取らず、案件の資料に登録する)。
 * 協力業者様から見積書と一緒にカタログ・図面・写真が届いたときに使う。選ぶとすぐ保存する
 */
export function InboxFileRoles({ id, files }: { id: string; files: { name: string; doc: boolean }[] }) {
  const router = useRouter();
  const [roles, setRoles] = useState(files.map((f) => f.doc));
  const [pending, start] = useTransition();
  const change = (i: number, doc: boolean) => {
    const before = roles;
    setRoles(roles.map((v, n) => (n === i ? doc : v)));
    start(async () => {
      const r = await setInboxFileRole(id, i, doc ? "doc" : "quote");
      if (!r.ok) {
        setRoles(before);
        toast.error(r.error ?? "保存できませんでした。");
        return;
      }
      router.refresh();
    });
  };
  return (
    <div className="space-y-1" data-testid="inbox-file-roles">
      <div className="text-xs font-semibold text-ink-2">ファイルの扱い</div>
      <ul className="space-y-1">
        {files.map((f, i) => (
          <li key={i} className="flex flex-wrap items-center gap-2 text-xs">
            <span className="min-w-0 flex-1 truncate text-ink" title={f.name}>{f.name}</span>
            <select
              aria-label={`${f.name} の扱い`}
              className="rounded-md border border-line bg-white px-2 py-1 text-xs"
              value={roles[i] ? "doc" : "quote"}
              disabled={pending}
              onChange={(e) => change(i, e.target.value === "doc")}
            >
              <option value="quote">見積書 (AI で読み取る)</option>
              <option value="doc">商品資料・図面・写真 (案件の資料に登録)</option>
            </select>
          </li>
        ))}
      </ul>
      <p className="text-xs text-ink-3">カタログ・図面・写真は「商品資料・図面・写真」にすると、案件を選んだときに案件の資料 (商品資料) に登録します。</p>
    </div>
  );
}
