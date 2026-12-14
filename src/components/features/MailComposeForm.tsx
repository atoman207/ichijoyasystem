"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { unstable_rethrow, useRouter } from "next/navigation";
import { Loader2, Paperclip, Send, X } from "lucide-react";
import { toast } from "@/components/ui/toast";
import { buttonClass } from "@/components/ui";
import { sendOrdinaryMail } from "@/lib/actions/mail";
import { MAIL_FILES_BYTES, MAIL_FILES_MAX, MAIL_TO_MAX, mailFilesProblem, parseMailRecipients } from "@/lib/mail-compose";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";

/** 送信の途中で画面が切り替わった・通信が切れたときに入力を戻すための下書き (同じタブの sessionStorage。添付のファイルは残らない) */
const DRAFT_PREFIX = "ichijoya:mail-draft:";
const DRAFT_HOURS = 24;
type Draft = { to: string; subject: string; body: string; at: number };

/**
 * 通常のメールの作成 (お客様のご質問 2026-12-11「■14」。/mail/new)。送信に失敗しても入力は残る。
 * 送信元は会社のメール (from)。宛先は 5 件まで・1 通ずつ別々に送る。
 * 一部の宛先に送れなかったときは、宛先の欄を送れなかった宛先だけにして画面に残る (もう一度押すと、その宛先にだけ送る)。
 * 送る前に入力を下書きとして残し、結果が返ってきたら消す (通信が切れた・ログインし直したときは、次にこの画面を開くと戻る)
 */
export function MailComposeForm(props: { from: string; to?: string; subject?: string; body?: string; replyId?: string; returnTo: string; caseId?: string }) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [toText, setToText] = useState(props.to ?? "");
  const parsed = parseMailRecipients(toText);
  const draftKey = `${DRAFT_PREFIX}${props.replyId ? `r:${props.replyId}` : `n:${props.caseId ? `${props.caseId}:` : ""}${props.to ?? ""}`}`;

  useEffect(() => {
    let d: Draft | undefined;
    try {
      const raw = window.sessionStorage.getItem(draftKey);
      d = raw ? (JSON.parse(raw) as Draft) : undefined;
    } catch {
      d = undefined;
    }
    if (!d || typeof d.at !== "number" || Date.now() - d.at > DRAFT_HOURS * 3600_000) {
      if (d) window.sessionStorage.removeItem(draftKey);
      return;
    }
    const form = formRef.current;
    const subject = form?.elements.namedItem("subject");
    const body = form?.elements.namedItem("body");
    if (subject instanceof HTMLInputElement) subject.value = d.subject ?? "";
    if (body instanceof HTMLTextAreaElement) body.value = d.body ?? "";
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sessionStorage はブラウザでしか読めない
    setToText(d.to ?? "");
    toast.info("送信の途中だったメールの入力を戻しました。送れたかどうかは下の「送ったメール」で確かめてから送ってください (添付のファイルは付け直してください)。");
  }, [draftKey]);

  const saveDraft = (fd: FormData) => {
    try {
      const d: Draft = { to: fd.get("to")?.toString() ?? "", subject: fd.get("subject")?.toString() ?? "", body: fd.get("body")?.toString() ?? "", at: Date.now() };
      window.sessionStorage.setItem(draftKey, JSON.stringify(d));
    } catch {
      // 保存できない (プライベートブラウズなど) ときは下書きなしで送る
    }
  };
  const clearDraft = () => {
    try {
      window.sessionStorage.removeItem(draftKey);
    } catch {
      // なにもしない
    }
  };

  const addFiles = (list: FileList | null) => {
    if (!list) return;
    const next = [...files, ...Array.from(list)].slice(0, MAIL_FILES_MAX + 1);
    const problem = mailFilesProblem(next);
    if (problem) {
      toast.warn(problem);
      return;
    }
    setFiles(next);
  };

  const submit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    fd.delete("files");
    for (const f of files) fd.append("files", f);
    setError("");
    setNote("");
    saveDraft(fd);
    start(async () => {
      let r: Awaited<ReturnType<typeof sendOrdinaryMail>> | undefined;
      try {
        r = await sendOrdinaryMail(fd);
      } catch (e) {
        unstable_rethrow(e); // ログインし直しなどの画面の移動はそのまま (入力は下書きに残っている)
        r = undefined;
      }
      if (!r) {
        // 通信が切れた・サーバーの応答がない (送れたかどうか分からない)。入力は残す
        const msg = "送信の結果を受け取れませんでした。入力はそのまま残っています。送れたかどうかは下の「送ったメール」で確かめてから、もう一度送ってください。";
        setError(msg);
        toast.error(msg);
        router.refresh();
        return;
      }
      clearDraft();
      if (!r.ok) {
        setError(r.error);
        toast.error(r.error);
        return;
      }
      if (r.failed?.length) {
        // 一部の宛先に送れなかった: 送れた宛先に二重に送らないように、宛先の欄を送れなかった宛先だけにして画面に残る
        setToText(r.failed.join(", "));
        setNote("送れなかった宛先だけを宛先の欄に残しました。件名・本文・添付はそのままです。宛先を確かめて、もう一度「送信する」を押すと、その宛先にだけ送ります。");
        toast.warn(r.message);
        router.refresh();
        return;
      }
      toast.success(r.message);
      router.push(props.returnTo);
      router.refresh();
    });
  };

  const total = files.reduce((a, f) => a + f.size, 0);
  return (
    <form ref={formRef} onSubmit={submit} className="space-y-3" data-testid="mail-compose">
      <NoEnterSubmit />
      {props.caseId && <input type="hidden" name="caseId" value={props.caseId} />}
      {props.replyId && <input type="hidden" name="replyId" value={props.replyId} />}
      <div className="text-xs text-ink-3">
        送信元: <span className="font-medium text-ink-2">{props.from}</span>
      </div>
      <label className="block">
        <span className="mb-1 block text-sm font-medium text-ink">
          宛先 <span className="text-critical">*</span>
        </span>
        <input name="to" value={toText} onChange={(e) => setToText(e.target.value)} required autoComplete="off" inputMode="email" placeholder="例: yamada@example.jp" className="field" aria-describedby="mail-to-hint" />
        <span id="mail-to-hint" className="mt-1 block text-[11px] text-ink-3">
          {MAIL_TO_MAX} 件まで (カンマで区切る)。複数の宛先には 1 通ずつ別々に送ります (ほかの宛先は相手に見えません)
          {parsed.bad.length > 0 && <span className="ml-1 font-medium text-critical-ink">形が正しくない宛先: {parsed.bad.slice(0, 3).join("、")}</span>}
        </span>
      </label>
      <label className="block">
        <span className="mb-1 block text-sm font-medium text-ink">
          件名 <span className="text-critical">*</span>
        </span>
        <input name="subject" defaultValue={props.subject} required maxLength={150} className="field" />
      </label>
      <label className="block">
        <span className="mb-1 block text-sm font-medium text-ink">
          本文 <span className="text-critical">*</span>
        </span>
        <textarea name="body" defaultValue={props.body} required rows={14} className="field min-h-[16rem] font-[inherit] leading-relaxed" />
      </label>
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-panel px-3 py-1.5 text-sm text-ink-2 hover:bg-subtle">
            <Paperclip className="h-4 w-4" aria-hidden />
            ファイルを添付
            <input type="file" multiple className="sr-only" onChange={(e) => { addFiles(e.currentTarget.files); e.currentTarget.value = ""; }} />
          </label>
          <span className="text-[11px] text-ink-3">
            {MAIL_FILES_MAX} つ・合計 {Math.round(MAIL_FILES_BYTES / 1024 / 1024)} MB まで{files.length > 0 && ` (いま ${(total / 1024 / 1024).toFixed(1)} MB)`}
          </span>
        </div>
        {files.length > 0 && (
          <ul className="mt-2 flex flex-wrap gap-2">
            {files.map((f, i) => (
              <li key={`${f.name}-${i}`} className="inline-flex items-center gap-1 rounded-md bg-subtle px-2 py-1 text-xs text-ink-2">
                {f.name}
                <button type="button" onClick={() => setFiles(files.filter((_, j) => j !== i))} className="text-ink-3 hover:text-critical" aria-label={`${f.name} を外す`}>
                  <X className="h-3.5 w-3.5" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <label className="flex items-start gap-2 text-sm text-ink-2">
        <input type="checkbox" name="registerReply" defaultChecked className="mt-1" />
        <span>登録のない相手に送るときは、返信が「届いたメッセージ」に表示されるように、そのアドレスを「メールを表示する差出人」に登録する</span>
      </label>
      {error && <p className="rounded-lg bg-critical-soft px-3 py-2 text-sm text-critical-ink" role="alert">{error}</p>}
      {note && <p className="rounded-lg bg-warn-soft px-3 py-2 text-sm text-warn-ink" role="status" data-testid="mail-partial">{note}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={pending} className={buttonClass("primary", "md")} data-testid="mail-send">
          {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Send className="h-4 w-4" aria-hidden />}
          送信する
        </button>
        <span className="text-[11px] text-ink-3">送ったメールは下の「送ったメール」と、お客様・仕入先のやりとり履歴に残ります</span>
      </div>
    </form>
  );
}
