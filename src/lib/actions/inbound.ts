"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate } from "@/lib/db/store";
import type { AuditChange, Database, StoreId } from "@/lib/db/types";
import { canManageIntegrations, canManageMailSenders } from "@/lib/auth/permissions";
import { INBOUND_SETTINGS_ID, inboundSettings, financeMailOn, formMailOn, quoteMailOn, type InboundSettings } from "@/lib/inbound/feed";
import { inboundMailConfig, pollInboundMail } from "@/lib/inbound/mail";
import { normSender } from "@/lib/bills/senders";
import { MAIL_SENDERS_ID, MAIL_SENDERS_MAX, MAIL_SENDER_BLOCKED_ID, MAIL_SENDER_KIND_LABEL, MAIL_SENDER_SEEN_ID, blockedSenders, dropSeenSenders, isMailSenderKind, mailSenderOf, mailSenders, ownDomainsOf, parseSenderPaste, seenSenders, triageOfSeen, writeBlockedSenders, writeMailSenders, type MailSender, type MailSenderKind, type SeenMail } from "@/lib/inbound/senders";
import { MAIL_TRIAGE_LABEL, MAIL_TRIAGES, type MailTriage } from "@/lib/inbound/triage";
import { mailAccess } from "@/lib/inbound/mail-access";
import { loadMailMessage } from "@/lib/inbound/mail-view";
import { recordMail, type MailPush } from "@/lib/inbound/mail-record";
import { intakeWebFormMail } from "@/lib/inbound/web-form";
import { pushLater } from "@/lib/notify/push";
import { receptionHref } from "@/lib/reception";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 外部から届いたメッセージの通知の設定 (設定 → 外部連携・AI。管理者)。src/lib/inbound/feed.ts
 * - メールの受信を通知する (オン・オフ)・今すぐ確認
 * - ホームページのお問い合わせのメールを問合せ登録に取り込む (オン・オフ)
 * - メールを表示する差出人の登録・変更・削除 (本部・管理者。src/lib/inbound/senders.ts。お客様のご質問 2026-12-10「■15」)
 * - Slack のチャンネル → 知らせる店舗
 */

const BACK = "/settings?tab=integrations#inbound";

function saveSettings(db: Parameters<Parameters<typeof mutate>[0]>[0], userId: string, patch: Partial<InboundSettings>): InboundSettings {
  let row = db.settings.find((s) => s.id === INBOUND_SETTINGS_ID);
  const now = new Date().toISOString();
  if (!row) {
    row = { id: INBOUND_SETTINGS_ID, value: {}, updatedBy: userId, updatedAt: now };
    db.settings.push(row);
  }
  const next = { ...inboundSettings(db), ...patch };
  row.value = next;
  row.updatedAt = now;
  row.updatedBy = userId;
  return next;
}

/** メールの受信を通知する (オン・オフ) */
export async function setInboundMail(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  if (!canManageIntegrations(user)) fail(back, "メールの受信の設定を変えられるのは管理者です。");
  const on = str(formData, "enabled") === "1";
  if (on && !inboundMailConfig()) fail(back, "メールサーバーの設定 (INBOUND_MAIL_* か SMTP_*) がないため、受信を始められません。");
  await mutate((db) => {
    const before = Boolean(inboundSettings(db).mailEnabled);
    if (before === on) fail(back, on ? "すでにオンです。" : "すでにオフです。");
    saveSettings(db, user.id, { mailEnabled: on });
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: INBOUND_SETTINGS_ID, entityLabel: "外部から届いたメッセージの通知", summary: on ? "メールの受信の通知をオンにしました" : "メールの受信の通知をオフにしました", changes: [{ field: "mailEnabled", before, after: on }] });
  });
  let note = "";
  if (on) {
    const r = await pollInboundMail({ force: true });
    note = r.ok ? ` 最初の確認: 登録した差出人のメール ${r.recorded ?? 0} 通${r.baseline ? " (直近 24 時間)" : ""}。` : ` ただし接続に失敗しました: ${r.error}`;
  }
  revalidatePath("/", "layout");
  redirect(withMsg(back, on ? `メールの受信の通知をオンにしました。新しいメールは 2〜5 分ごとに確認し、登録した差出人のメールだけを表示します。${note}` : "メールの受信の通知をオフにしました。"));
}

/** 会社のメールに届いた協力業者様の見積書の取り込み (オン・オフ。既定はオン) */
export async function setQuoteMail(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  if (!canManageIntegrations(user)) fail(back, "見積書のメールの取り込みを変えられるのは管理者です。");
  const on = str(formData, "enabled") === "1";
  await mutate((db) => {
    const before = quoteMailOn(inboundSettings(db));
    if (before === on) fail(back, on ? "すでにオンです。" : "すでにオフです。");
    saveSettings(db, user.id, { quoteMail: on });
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: INBOUND_SETTINGS_ID, entityLabel: "外部から届いたメッセージの通知", summary: on ? "メールに届いた見積書の取り込みをオンにしました" : "メールに届いた見積書の取り込みをオフにしました", changes: [{ field: "quoteMail", before, after: on }] });
  });
  revalidatePath("/", "layout");
  redirect(withMsg(back, on ? "メールに届いた協力業者様の見積書の取り込みをオンにしました。" : "メールに届いた協力業者様の見積書の取り込みをオフにしました。"));
}

/** 経理のメール (PayPay の決済・入金のお知らせ・仕入先の請求書・Web の請求書のお知らせ) の取り込みのオン・オフ */
export async function setFinanceMail(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  if (!canManageIntegrations(user)) fail(back, "経理のメールの取り込みを変えられるのは管理者です。");
  const on = str(formData, "enabled") === "1";
  await mutate((db) => {
    const before = financeMailOn(inboundSettings(db));
    if (before === on) fail(back, on ? "すでにオンです。" : "すでにオフです。");
    saveSettings(db, user.id, { financeMail: on });
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: INBOUND_SETTINGS_ID, entityLabel: "外部から届いたメッセージの通知", summary: on ? "メールに届いた経理のメール (PayPay・請求書) の取り込みをオンにしました" : "メールに届いた経理のメール (PayPay・請求書) の取り込みをオフにしました", changes: [{ field: "financeMail", before, after: on }] });
  });
  revalidatePath("/", "layout");
  redirect(withMsg(back, on ? "メールに届いた PayPay のお知らせ・請求書の取り込みをオンにしました。" : "メールに届いた PayPay のお知らせ・請求書の取り込みをオフにしました。"));
}

/** 今すぐメールを確認する */
export async function checkInboundMailNow(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  if (!canManageIntegrations(user)) fail(back, "メールの受信を確認できるのは管理者です。");
  const r = await pollInboundMail({ force: true });
  if (r.skipped === "disabled") fail(back, "メールの受信の通知と、見積書・経理・ホームページのお問い合わせのメールの取り込みがすべてオフです。");
  if (r.skipped === "not_configured") fail(back, "メールサーバーの設定 (INBOUND_MAIL_* か SMTP_*) がありません。");
  if (r.skipped === "running") fail(back, "ほかの確認が実行中です。少し待ってからもう一度押してください。");
  if (!r.ok) fail(back, r.error ?? "メールの受信に失敗しました。");
  revalidatePath("/", "layout");
  const notify = Boolean(inboundSettings(getDb()).mailEnabled);
  const first = r.baseline ? (notify ? " (最初の確認のため直近 24 時間)" : " (最初の確認のため、これまでのメールは取り込まず、これから届くメールを確かめます)") : "";
  redirect(withMsg(back, `メールを確認しました: ${notify ? `登録した差出人の新しいメール ${r.recorded ?? 0} 通` : "接続できました"}${r.quotes ? `・見積書 ${r.quotes} 通を取り込み` : ""}${r.forms ? `・ホームページのお問い合わせ ${r.forms} 件を問合せ登録に` : ""}${notify && r.ignored ? ` (登録のない差出人のメール ${r.ignored} 通は表示しません)` : ""}${first}。`));
}

/** Slack のチャンネルの通知を知らせる店舗 (空 = 本部・管理者だけ) */
export async function setSlackChannelStore(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  if (!canManageIntegrations(user)) fail(back, "Slack のチャンネルの設定を変えられるのは管理者です。");
  const channel = str(formData, "channel");
  if (!/^[CG][A-Z0-9]+$/.test(channel)) fail(back, "チャンネルが正しくありません。");
  const raw = str(formData, "storeId");
  await mutate((db) => {
    const storeId = raw && db.stores.some((s) => s.id === raw) && raw !== "hq" ? (raw as StoreId) : undefined;
    const cur = { ...(inboundSettings(db).slackStores ?? {}) };
    const before = cur[channel] ?? "";
    if (storeId) cur[channel] = storeId;
    else delete cur[channel];
    saveSettings(db, user.id, { slackStores: cur });
    const label = storeId ? (db.stores.find((s) => s.id === storeId)?.name ?? storeId) : "本部・管理者だけ";
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: INBOUND_SETTINGS_ID, entityLabel: "Slack のチャンネル", summary: `Slack のチャンネル ${channel} の通知を「${label}」に知らせる`, changes: [{ field: `slack:${channel}`, before, after: storeId ?? "" }] });
  });
  revalidatePath("/settings");
  redirect(withMsg(back, "Slack のチャンネルの知らせる先を変更しました (これから届くメッセージから)。"));
}

/** ホームページのお問い合わせのメール (フォーム) を問合せ登録の確認待ちに取り込む (オン・オフ。既定はオン) */
export async function setFormMail(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  if (!canManageIntegrations(user)) fail(back, "ホームページのお問い合わせのメールの取り込みを変えられるのは管理者です。");
  const on = str(formData, "enabled") === "1";
  await mutate((db) => {
    const before = formMailOn(inboundSettings(db));
    if (before === on) fail(back, on ? "すでにオンです。" : "すでにオフです。");
    saveSettings(db, user.id, { formMail: on });
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: INBOUND_SETTINGS_ID, entityLabel: "外部から届いたメッセージの通知", summary: on ? "ホームページのお問い合わせのメールの取り込みをオンにしました" : "ホームページのお問い合わせのメールの取り込みをオフにしました", changes: [{ field: "formMail", before, after: on }] });
  });
  revalidatePath("/", "layout");
  redirect(withMsg(back, on ? "ホームページのお問い合わせのメールを、問合せ登録の確認待ちに取り込むようにしました。" : "ホームページのお問い合わせのメールの取り込みをやめました (メールボックスにはこれまでどおり届きます)。"));
}

/* ------------------------------------------------------------------ */
/* メールを表示する差出人 (本部・管理者)                                  */
/* ------------------------------------------------------------------ */

const SENDERS_BACK = "/notices/inbound/senders";

function senderFields(db: Database, formData: FormData, back: string): Omit<MailSender, "addedBy" | "addedAt"> {
  const address = normSender(str(formData, "address"));
  if (!address) fail(back, "メールアドレス (例: info@example.co.jp) か、ドメイン (例: @example.co.jp) を入れてください。");
  const name = str(formData, "name").replace(/\s+/g, " ").trim().slice(0, 80);
  const kindRaw = str(formData, "kind");
  const kind: MailSenderKind = isMailSenderKind(kindRaw) ? kindRaw : "business";
  const storeRaw = str(formData, "storeId");
  const storeId = storeRaw && storeRaw !== "hq" && db.stores.some((s) => s.id === storeRaw) ? (storeRaw as StoreId) : undefined;
  const supplierRaw = str(formData, "supplierId");
  const supplierId = supplierRaw && db.suppliers.some((s) => s.id === supplierRaw) ? supplierRaw : undefined;
  const note = str(formData, "note").trim().slice(0, 200) || undefined;
  const supplierName = supplierId ? db.suppliers.find((s) => s.id === supplierId)?.name : undefined;
  return { address: address!, name: name || supplierName || address!, kind: supplierId ? "supplier" : kind, storeId, supplierId, note };
}

const senderLabel = (s: Pick<MailSender, "name" | "address">) => `${s.name} <${s.address}>`;

/** 「メールの確認」に並んでいた、その差出人の最近のメール (新しい順に 3 通まで) */
function waitingMails(db: Database, address: string): { address: string; mail: SeenMail }[] {
  return seenSenders(db)
    .filter((x) => mailSenderOf([{ address }], x.address))
    .flatMap((x) => (x.mails ?? []).map((mail) => ({ address: x.address, mail })))
    .sort((a, b) => b.mail.at.localeCompare(a.mail.at))
    .slice(0, 3);
}

/** 登録した差出人の、これまでに届いていたメールを「届いたメッセージ」に入れる (メールボックスから読む)。戻り値 = 入れた数 */
async function importWaitingMails(list: { address: string; mail: SeenMail }[]): Promise<{ added: number; failed: number }> {
  let added = 0;
  let failed = 0;
  const cfg = inboundMailConfig();
  if (!list.length || !cfg) return { added, failed: list.length };
  const ownDomains = ownDomainsOf([cfg.user, process.env.MAIL_FROM]);
  for (const x of [...list].reverse()) {
    const got = await loadMailMessage(x.mail.id, { fromAddress: x.address, at: x.mail.at });
    if (!got.ok) {
      failed++;
      continue;
    }
    const m = got.mail;
    const pushes: MailPush[] = [];
    const res = await mutate((db) => {
      pushes.length = 0;
      return recordMail(db, { fromAddress: m.fromAddress, fromName: m.fromName, subject: m.subject, text: m.text }, { id: x.mail.id, at: x.mail.at, auth: m.auth, ownDomains, pushes });
    });
    if (res === "recorded") added++;
    if (pushes.length) pushLater(pushes);
  }
  return { added, failed };
}

/** 差出人を 1 件登録する・変更する (original = 変更する前のアドレス) */
export async function saveMailSender(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), SENDERS_BACK);
  if (!canManageMailSenders(user)) fail(back, "メールを表示する差出人を登録できるのは本部・管理者です。");
  const original = normSender(str(formData, "original"));
  let waiting: { address: string; mail: SeenMail }[] = [];
  const label = await mutate((db) => {
    const next = senderFields(db, formData, back);
    const list = mailSenders(db);
    const i = original ? list.findIndex((x) => x.address === original) : -1;
    if (original && i < 0) fail(back, "変更する差出人が見つかりません (ほかの方が削除した可能性があります)。");
    if (list.some((x, j) => j !== i && x.address === next.address)) fail(back, `${next.address} はすでに登録しています。`);
    if (i < 0 && list.length >= MAIL_SENDERS_MAX) fail(back, `登録できるのは ${MAIL_SENDERS_MAX} 件までです。使わない差出人を削除してください。`);
    const now = new Date().toISOString();
    const changes: AuditChange[] = [];
    if (i >= 0) {
      const before = list[i];
      for (const k of ["address", "name", "kind", "storeId", "supplierId", "note"] as const) if ((before[k] ?? "") !== (next[k] ?? "")) changes.push({ field: `mailSender.${k}`, before: before[k] ?? "", after: next[k] ?? "" });
      if (!changes.length) fail(back, "変更はありません。");
      list[i] = { ...before, ...next };
    } else {
      list.push({ ...next, addedBy: user.id, addedAt: now });
      changes.push({ field: "mailSender", before: "", after: senderLabel(next) });
    }
    writeMailSenders(db, list, user.id);
    waiting = waitingMails(db, next.address);
    // 「今後表示しない」にしていた差出人を登録したら、そちらからは外す
    const blocked = blockedSenders(db);
    const keepBlocked = blocked.filter((x) => x.address !== next.address && !mailSenderOf([{ address: next.address }], x.address));
    if (keepBlocked.length !== blocked.length) writeBlockedSenders(db, keepBlocked, user.id);
    dropSeenSenders(db, [next.address]);
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: MAIL_SENDERS_ID, entityLabel: "メールを表示する差出人", summary: `${i >= 0 ? "差出人を変更" : "差出人を登録"}: ${senderLabel(next)} (${MAIL_SENDER_KIND_LABEL[next.kind]})`, changes });
    return { label: senderLabel(next), edited: i >= 0 };
  });
  const got = label.edited ? { added: 0, failed: 0 } : await importWaitingMails(waiting);
  revalidatePath("/", "layout");
  const note = got.added ? `届いていたメール ${got.added} 通を「届いたメッセージ」に入れました。これから届くメールも表示します。` : "これから届くメールから表示します。";
  redirect(withMsg(back, label.edited ? `${label.label} を変更しました。` : `${label.label} を登録しました。${note}${got.failed ? ` (${got.failed} 通はメールサーバーから読めませんでした。メールソフトでご確認ください)` : ""}`));
}

/** 差出人を削除する (これから届くメールを表示しなくなる。これまでの記録は残る) */
export async function removeMailSender(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), SENDERS_BACK);
  if (!canManageMailSenders(user)) fail(back, "メールを表示する差出人を削除できるのは本部・管理者です。");
  const address = normSender(str(formData, "address"));
  const label = await mutate((db) => {
    const list = mailSenders(db);
    const hit = list.find((x) => x.address === address);
    if (!hit) fail(back, "削除する差出人が見つかりません。");
    writeMailSenders(db, list.filter((x) => x !== hit), user.id);
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: MAIL_SENDERS_ID, entityLabel: "メールを表示する差出人", summary: `差出人を削除: ${senderLabel(hit!)}`, changes: [{ field: "mailSender", before: senderLabel(hit!), after: "" }] });
    return senderLabel(hit!);
  });
  revalidatePath("/", "layout");
  redirect(withMsg(back, `${label} を削除しました。これから届くメールは表示しません。`));
}

/** 一覧を貼り付けてまとめて登録する (1 行 1 件。登録済みのアドレスはそのまま) */
export async function addMailSendersPaste(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), SENDERS_BACK);
  if (!canManageMailSenders(user)) fail(back, "メールを表示する差出人を登録できるのは本部・管理者です。");
  const { rows, bad } = parseSenderPaste(str(formData, "text"));
  if (!rows.length) fail(back, bad.length ? `メールアドレスを読み取れませんでした: ${bad.slice(0, 3).join(" / ")}` : "登録する一覧を貼り付けてください。");
  const kindRaw = str(formData, "kind");
  const kind: MailSenderKind = isMailSenderKind(kindRaw) ? kindRaw : "business";
  const res = await mutate((db) => {
    const list = mailSenders(db);
    const now = new Date().toISOString();
    const added: MailSender[] = [];
    let same = 0;
    for (const r of rows) {
      if (list.some((x) => x.address === r.address)) {
        same++;
        continue;
      }
      if (list.length >= MAIL_SENDERS_MAX) fail(back, `登録できるのは ${MAIL_SENDERS_MAX} 件までです。`);
      const s: MailSender = { address: r.address, name: r.name, kind, addedBy: user.id, addedAt: now };
      list.push(s);
      added.push(s);
    }
    if (added.length) {
      writeMailSenders(db, list, user.id);
      dropSeenSenders(db, added.map((x) => x.address));
      addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: MAIL_SENDERS_ID, entityLabel: "メールを表示する差出人", summary: `差出人をまとめて登録: ${added.length} 件 (${MAIL_SENDER_KIND_LABEL[kind]})`, changes: added.map((x) => ({ field: "mailSender", before: "", after: senderLabel(x) })) });
    }
    return { added: added.length, same };
  });
  revalidatePath("/", "layout");
  redirect(withMsg(back, `${res.added} 件を登録しました${res.same ? ` (登録済み ${res.same} 件はそのまま)` : ""}${bad.length ? `。読み取れなかった行 ${bad.length} 件: ${bad.slice(0, 3).join(" / ")}` : ""}。仕入先マスタにある会社は、各行の「変更」で仕入先を選ぶと、発注のトーク・やりとり履歴にも残ります。`));
}

/* ------------------------------------------------------------------ */
/* メールの確認 (登録のない差出人のメールの振り分け。お客様のご要望 2026-12-14「■2」。本部・管理者) */
/* ------------------------------------------------------------------ */

const CHECK_BACK = "/notices/inbound/check";

/** この差出人のメールを今後「メールの確認」に並べない (domain = 1 なら会社のドメインごと)。メールボックスのメールはそのまま */
export async function blockMailSender(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), CHECK_BACK);
  if (!canManageMailSenders(user)) fail(back, "メールの確認ができるのは本部・管理者です。");
  const address = normSender(str(formData, "address"));
  if (!address) fail(back, "差出人のアドレスが正しくありません。");
  const target = str(formData, "domain") === "1" && !address!.startsWith("@") ? `@${address!.slice(address!.lastIndexOf("@") + 1)}` : address!;
  await mutate((db) => {
    if (mailSenderOf(mailSenders(db), target) || mailSenders(db).some((x) => x.address === target)) fail(back, `${target} は「メールを表示する差出人」に登録しています。先に登録を外してください。`);
    const list = blockedSenders(db);
    if (!list.some((x) => x.address === target)) {
      const name = seenSenders(db).find((x) => x.address === address)?.name;
      writeBlockedSenders(db, [...list, { address: target, name, by: user.id, at: new Date().toISOString() }], user.id);
    }
    dropSeenSenders(db, [target]);
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: MAIL_SENDER_BLOCKED_ID, entityLabel: "メールの確認", summary: `今後表示しない差出人にしました: ${target}`, changes: [{ field: "mailSenderBlocked", before: "", after: target }] });
  });
  revalidatePath("/", "layout");
  redirect(withMsg(back, `${target} のメールは、今後「メールの確認」に表示しません (メールソフトにはこれまでどおり届きます)。`));
}

/** 「今後表示しない」を取り消す */
export async function unblockMailSender(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), CHECK_BACK);
  if (!canManageMailSenders(user)) fail(back, "メールの確認ができるのは本部・管理者です。");
  const address = str(formData, "address");
  await mutate((db) => {
    const list = blockedSenders(db);
    if (!list.some((x) => x.address === address)) fail(back, "取り消す差出人が見つかりません。");
    writeBlockedSenders(db, list.filter((x) => x.address !== address), user.id);
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: MAIL_SENDER_BLOCKED_ID, entityLabel: "メールの確認", summary: `「今後表示しない」を取り消しました: ${address}`, changes: [{ field: "mailSenderBlocked", before: address, after: "" }] });
  });
  revalidatePath("/", "layout");
  redirect(withMsg(back, `${address} の「今後表示しない」を取り消しました。次に届いたメールから「メールの確認」に並びます。`));
}

/** 一覧を空にする (group = 分け方。差出人 1 件だけなら address)。また届いたら並ぶ */
export async function clearSeenSenders(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), CHECK_BACK);
  if (!canManageMailSenders(user)) fail(back, "メールの確認ができるのは本部・管理者です。");
  const address = normSender(str(formData, "address"));
  const group = MAIL_TRIAGES.find((t) => t === str(formData, "group")) as MailTriage | undefined;
  if (!address && !group) fail(back, "外す差出人を選んでください。");
  const n = await mutate((db) => {
    const list = seenSenders(db);
    const keep = list.filter((x) => (address ? x.address !== address : triageOfSeen(db, x).triage !== group));
    const row = db.settings.find((x) => x.id === MAIL_SENDER_SEEN_ID);
    if (!row || keep.length === list.length) return 0;
    row.value = { list: keep };
    row.updatedAt = new Date().toISOString();
    row.updatedBy = user.id;
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: MAIL_SENDER_SEEN_ID, entityLabel: "メールの確認", summary: address ? `確認済みにして一覧から外しました: ${address}` : `「${MAIL_TRIAGE_LABEL[group!]}」の一覧を空にしました (${list.length - keep.length} 件)` });
    return list.length - keep.length;
  });
  revalidatePath("/", "layout");
  redirect(withMsg(back, n ? `${n} 件を一覧から外しました。新しいメールが届くと、また並びます。` : "一覧から外す差出人はありませんでした。"));
}

/** 届いたメールを問合せ登録の確認待ちにする (AI が内容を読み取る。お客様・問い合わせの登録は担当者が確かめてから) */
export async function receptionFromMail(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), CHECK_BACK);
  const id = str(formData, "id");
  const acc = mailAccess(getDb(), user, id);
  if (!acc) fail(back, "このメールが見つからないか、見る権限がありません。");
  const got = await loadMailMessage(id, { fromAddress: acc!.fromAddress, at: acc!.at });
  if (!got.ok) fail(back, got.error);
  const m = got.ok ? got.mail : undefined;
  if (!m) return;
  const res = await intakeWebFormMail({ sourceKey: id, origin: "mail", receivedAt: m.at, fromAddress: m.fromAddress, fromName: m.fromName, replyTo: m.replyTo || m.fromAddress, subject: m.subject, text: m.text.slice(0, 20_000) });
  if (res === "skipped") fail(back, "本文が短いため、問い合わせとして読み取れませんでした。「新規」→「問合せ登録」から入力してください。");
  if (acc!.waiting) {
    await mutate((db) => {
      dropSeenSenders(db, [acc!.fromAddress ?? ""]);
      addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: MAIL_SENDER_SEEN_ID, entityLabel: "メールの確認", summary: `届いたメールを問合せ登録にしました: ${acc!.fromAddress ?? ""}「${(m.subject ?? "").slice(0, 40)}」` });
    });
  }
  revalidatePath("/", "layout");
  redirect(withMsg(receptionHref(`doc_${id}`.slice(0, 80)), res === "duplicate" ? "このメールはすでに問合せ登録に入っています。" : "メールの内容を読み取りました。お客様とご用件を確かめて登録してください。"));
}
