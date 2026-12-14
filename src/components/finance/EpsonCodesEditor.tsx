"use client";

import { useRef, useState } from "react";
import { Download, FileUp } from "lucide-react";
import { Button, Field, Textarea, buttonClass } from "@/components/ui";
import { toast } from "@/components/ui/toast";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import type { MergeReport } from "@/lib/accounting-epson-master";

/**
 * エプソンの科目コード・部門コードの対応表の編集 (会計データの出力 → 設定 #epson)。
 * 「科目マスターを読み込む」= 税理士事務所からいただいた科目一覧 (エプソンの書き出し・Excel・CSV・記入した一覧) を読み、
 * 名前で突き合わせて欄に足す (/api/accounting/epson-master。保存は「保存」で actions の updateEpsonCodes)。
 * 「記入用の一覧」= システムの科目・部門の CSV (税理士事務所に記入をお願いする用)
 */
export function EpsonCodesEditor({ action, initialAccounts, initialDepartments }: { action: (fd: FormData) => void | Promise<void>; initialAccounts: string; initialDepartments: string }) {
  const [accounts, setAccounts] = useState(initialAccounts);
  const [departments, setDepartments] = useState(initialDepartments);
  const [report, setReport] = useState<MergeReport>();
  const [reading, setReading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  async function readMaster(files: FileList | null) {
    if (!files?.length) return;
    setReading(true);
    try {
      const body = new FormData();
      for (const f of files) body.append("files", f);
      body.set("accountsText", accounts);
      body.set("departmentsText", departments);
      const res = await fetch("/api/accounting/epson-master", { method: "POST", body });
      const data = (await res.json().catch(() => ({}))) as Partial<MergeReport> & { error?: string };
      if (!res.ok || typeof data.accountsText !== "string") {
        toast.error(data.error ?? "ファイルを読み取れませんでした。");
        return;
      }
      setAccounts(data.accountsText);
      setDepartments(data.departmentsText ?? departments);
      setReport(data as MergeReport);
      const added = data.added?.length ?? 0;
      if (added) toast.success(`${added} 件のコードを欄に入れました。内容を確かめて「保存」を押してください。`);
      else toast.info("新しく入れられるコードはありませんでした。");
    } finally {
      setReading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  const guessed = report?.added.filter((a) => a.guessed) ?? [];
  return (
    <form action={action} className="space-y-3" data-testid="epson-codes">
      <NoEnterSubmit />
      <div className="flex flex-wrap items-center gap-2">
        <input ref={fileRef} type="file" accept=".xlsx,.xlsm,.csv,.txt,.tsv,.pdf,application/pdf" multiple className="hidden" onChange={(e) => void readMaster(e.currentTarget.files)} data-testid="epson-master-file" />
        <Button type="button" size="sm" variant="secondary" disabled={reading} onClick={() => fileRef.current?.click()}>
          <FileUp className="h-4 w-4" /> {reading ? "読み取り中…" : "科目マスター・部門マスターを読み込む"}
        </Button>
        <a href="/api/accounting/epson-master" className={buttonClass("ghost", "sm")} download>
          <Download className="h-4 w-4" /> 記入用の一覧 (CSV)
        </a>
      </div>
      <p className="text-[11px] leading-relaxed text-ink-3">
        税理士事務所からいただいた科目の一覧 (エプソンから書き出したファイル・Excel・CSV・科目マスターの PDF) をそのまま読み込むと、システムの科目名と名前で突き合わせてコードを欄に入れます。すでに入っているコードは変えません。
        一覧がないときは「記入用の一覧」をお渡しし、コードを記入したファイルを読み込んでください。読み込むだけでは保存されません。
      </p>
      {report && (
        <div className="rounded-md border border-line bg-subtle p-3 text-xs leading-relaxed" data-testid="epson-master-report">
          <p>
            読み込んだ一覧: 科目 {report.masterAccounts} 件{report.masterDepartments ? `・部門 ${report.masterDepartments} 件` : ""}。新しく入れたコード {report.added.length} 件 (すでに入っていた {report.kept} 件はそのまま)。
          </p>
          {guessed.length > 0 && (
            <p className="mt-1 text-warn-ink">
              名前が同じでないため、呼び方から決めたもの (確かめてください): {guessed.map((g) => `${g.name} → ${g.epsonName} (${g.code})`).join("・")}
            </p>
          )}
          {report.missing.length > 0 && (
            <p className="mt-1 text-critical">
              一覧に見つからなかったもの ({report.missing.length} 件。欄の最後に「#」の行で残しました。コードを書き足し、# を外してください): {report.missing.map((m) => (m.kind === "department" ? `部門 ${m.name}` : m.name)).join("・")}
            </p>
          )}
        </div>
      )}
      <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-2">
        <Field label="科目のコード (1 行に 1 科目: 科目名,コード)">
          <Textarea name="accountsText" rows={12} value={accounts} onChange={(e) => setAccounts(e.currentTarget.value)} placeholder={"普通預金,131\n売掛金,151\n売上高,511\n(会計ソフトの科目名が違うときは 3 つ目に: 売上高,511,売上)"} className="font-mono text-xs" />
        </Field>
        <Field label="部門のコード (1 行に 1 部門: 店舗名,コード)">
          <Textarea name="departmentsText" rows={12} value={departments} onChange={(e) => setDepartments(e.currentTarget.value)} placeholder={"合志店,1\n中央店,2"} className="font-mono text-xs" />
        </Field>
      </div>
      <Button type="submit" size="sm">保存</Button>
    </form>
  );
}
