import "server-only";
import { NextResponse } from "next/server";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import type { AuditChange, Database, StoreId } from "@/lib/db/types";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { normSender } from "@/lib/bills/senders";
import { INBOUND_SETTINGS_ID, inboundSettings } from "@/lib/inbound/feed";
import { MAIL_SENDERS_ID, MAIL_SENDERS_MAX, MAIL_SENDER_KIND_LABEL, dropSeenSenders, isMailSenderKind, mailSenders, writeMailSenders, type MailSender } from "@/lib/inbound/senders";

/**
 * 開発担当用の手直し task = mail-senders (/api/cron/data-fix。お客様のご質問 2026-12-10「■15 メールの取り込み」)
 * お客様からいただいた「メールを表示する差出人」の一覧を登録する (画面の 本部・管理者 →「メールを表示する差出人」と同じ登録)。
 * 本文 (JSON) = { senders: [{ address, name, kind?, supplier? (仕入先の ID か名前), store? (店舗の ID・名前) , note? }], enable?: true (メールの受信の通知をオンにする) }。
 * 会社・担当者の名前とアドレスはコードに書かない。登録済みのアドレスは送った内容にそろえる (送らなかった登録はそのまま)。確認だけ → apply=1 で書く。何度実行しても同じ
 */

type SenderInput = { address?: unknown; name?: unknown; kind?: unknown; supplier?: unknown; store?: unknown; note?: unknown };

function findSupplier(db: Pick<Database, "suppliers">, key: string) {
  const byId = db.suppliers.filter((s) => s.id === key);
  return byId.length ? byId : db.suppliers.filter((s) => s.name === key);
}

function findStore(db: Pick<Database, "stores">, key: string): StoreId | undefined | null {
  if (!key || key === "hq" || key === "本部") return undefined;
  const hit = db.stores.find((s) => s.id === key || s.name === key || s.shortName === key);
  return hit ? (hit.kind === "hq" ? undefined : hit.id) : null;
}

const FIELDS = ["name", "kind", "storeId", "supplierId", "note"] as const;

export async function mailSendersFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { senders?: SenderInput[]; enable?: unknown } | null;
  if (!Array.isArray(body?.senders) || !body.senders.length) return NextResponse.json({ error: "本文 (JSON) の senders を送ってください" }, { status: 400 });
  const db0 = await syncDb();
  const problems: string[] = [];
  const cur = mailSenders(db0);
  const seen = new Set<string>();
  const plan = body.senders.map((x, i) => {
    const raw = String(x.address ?? "").trim();
    const address = normSender(raw);
    const name = String(x.name ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
    const kindRaw = String(x.kind ?? "business");
    const supplierKey = String(x.supplier ?? "").trim();
    const sups = supplierKey ? findSupplier(db0, supplierKey) : [];
    const store = findStore(db0, String(x.store ?? "").trim());
    const label = `${i + 1} 行目 (${raw || "アドレスなし"})`;
    if (!address) problems.push(`${label}: メールアドレスかドメイン (@example.co.jp) を確かめてください`);
    else if (seen.has(address)) problems.push(`${label}: 同じアドレスが 2 回あります`);
    if (address) seen.add(address);
    if (!name) problems.push(`${label}: 名前 (name) を入れてください`);
    if (!isMailSenderKind(kindRaw)) problems.push(`${label}: 種類 (kind) は ${Object.keys(MAIL_SENDER_KIND_LABEL).join(" / ")} のどれかです`);
    if (supplierKey && sups.length !== 1) problems.push(`${label}: 仕入先「${supplierKey}」が${sups.length ? ` ${sups.length} 社あります (ID で指定してください)` : "見つかりません"}`);
    if (store === null) problems.push(`${label}: 店舗「${String(x.store)}」が見つかりません`);
    const supplierId = sups.length === 1 ? sups[0].id : undefined;
    const next = { name, kind: supplierId ? "supplier" : isMailSenderKind(kindRaw) ? kindRaw : "business", storeId: store ?? undefined, supplierId, note: String(x.note ?? "").trim().slice(0, 200) || undefined } as Omit<MailSender, "address" | "addedBy" | "addedAt">;
    const before = address ? cur.find((c) => c.address === address) : undefined;
    const changes = before ? FIELDS.filter((k) => (before[k] ?? "") !== (next[k] ?? "")).map((k) => ({ field: k, before: before[k] ?? "", after: next[k] ?? "" })) : [];
    return { address: address ?? raw, ...next, supplierName: sups.length === 1 ? sups[0].name : undefined, status: !before ? "new" : changes.length ? "changed" : "same", changes };
  });
  if (cur.length + plan.filter((p) => p.status === "new").length > MAIL_SENDERS_MAX) problems.push(`登録できるのは ${MAIL_SENDERS_MAX} 件までです`);
  const enable = body.enable === true;
  const notifyOn = Boolean(inboundSettings(db0).mailEnabled);
  const summary = { total: plan.length, new: plan.filter((p) => p.status === "new").length, changed: plan.filter((p) => p.status === "changed").length, same: plan.filter((p) => p.status === "same").length, linkedSuppliers: plan.filter((p) => p.supplierId).length, mailNotify: notifyOn ? "オン (そのまま)" : enable ? "オフ → オンにする" : "オフ (そのまま)" };
  if (url.searchParams.get("apply") !== "1" || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, summary, senders: plan, problems });
  const done = await mutate((db) => {
    const list = mailSenders(db);
    const now = nowIso();
    const changes: AuditChange[] = [];
    for (const p of plan) {
      if (p.status === "same") continue;
      const row: MailSender = { address: p.address, name: p.name, kind: p.kind, storeId: p.storeId, supplierId: p.supplierId, note: p.note, addedBy: SYSTEM_USER, addedAt: now };
      const i = list.findIndex((x) => x.address === p.address);
      if (i >= 0) {
        list[i] = { ...list[i], ...row, addedBy: list[i].addedBy, addedAt: list[i].addedAt };
        for (const c of p.changes) changes.push({ field: `mailSender.${p.address}.${c.field}`, before: c.before, after: c.after });
      } else {
        list.push(row);
        changes.push({ field: "mailSender", before: "", after: `${p.name} <${p.address}>` });
      }
    }
    if (changes.length) {
      writeMailSenders(db, list, SYSTEM_USER);
      dropSeenSenders(db, plan.map((p) => p.address));
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "settings", entityId: MAIL_SENDERS_ID, entityLabel: "メールを表示する差出人", summary: `お客様の一覧から差出人を登録: 新規 ${summary.new} 件・変更 ${summary.changed} 件`, changes });
    }
    let enabled = false;
    if (enable && !inboundSettings(db).mailEnabled) {
      let row = db.settings.find((s) => s.id === INBOUND_SETTINGS_ID);
      if (!row) {
        row = { id: INBOUND_SETTINGS_ID, value: {}, updatedBy: SYSTEM_USER, updatedAt: now };
        db.settings.push(row);
      }
      row.value = { ...inboundSettings(db), mailEnabled: true };
      row.updatedAt = now;
      row.updatedBy = SYSTEM_USER;
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "settings", entityId: INBOUND_SETTINGS_ID, entityLabel: "外部から届いたメッセージの通知", summary: "メールの受信の通知をオンにしました (登録した差出人のメールだけを表示)", changes: [{ field: "mailEnabled", before: false, after: true }] });
      enabled = true;
    }
    return { written: changes.length, enabled };
  });
  return NextResponse.json({ ok: true, applied: true, summary, ...done, at: nowIso() });
}
