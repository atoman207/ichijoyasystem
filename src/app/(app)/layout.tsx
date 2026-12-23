import type { ReactNode } from "react";
import { requireUser } from "@/lib/auth/session";
import { notificationsFor, storeById, storeName, userName } from "@/lib/db/queries";
import { lineText, noticeTime, unreadNotices } from "@/lib/change-notices";
import { canManageAttendance, canApproveSignup, canExportAccounting, canExportData, canManageMaps, canManageSettings, canManageUsers, canRegisterPurchase, canSeeAllStores, canViewRegistry, canViewReports, canViewSuppliers } from "@/lib/auth/permissions";
import { dbRevision, getDb } from "@/lib/db/store";
import type { StoreId } from "@/lib/db/types";
import { approvalSettings } from "@/lib/approval-rules";
import { avatarUrl } from "@/lib/account-rules";
import { ROLE_LABEL, APPROVAL_TYPE_LABEL } from "@/lib/constants";
import { AppShell, type NavItem, type NotificationItem } from "@/components/layout/AppShell";
import { logout } from "@/lib/actions/auth";
import { canManageFinance, canPay, canViewPurchase, canViewReceivables } from "@/lib/auth/permissions";
import { missingBills } from "@/lib/payables/arrival";
import { overduePurchases } from "@/lib/payables/match";
import { payDateOf } from "@/lib/suppliers";
import { canViewMgmt } from "@/lib/mgmt/access";
import { canViewPromoAnalysis } from "@/lib/auth/permissions";
import { toDateKey, yen } from "@/lib/format";
import { policyReader } from "@/lib/access-policy";
import { isLeaveApprover } from "@/lib/auth/permissions";
import { managerDecidedHr } from "@/lib/hr/approval-notice";
import { attentionDays } from "@/lib/hr/timecard";
import { kpiSettings } from "@/lib/kpi-settings";
import { canManageHeriStock } from "@/lib/auth/permissions";
import { officeCtx } from "@/lib/office";
import { heriBelow } from "@/lib/heri-stock";
import { canManageKnowledgeSources, canViewKnowledge } from "@/lib/auth/permissions";
import { isManagerOrAbove } from "@/lib/auth/permissions";
import { liveSignature } from "@/lib/notify-live";
import { BACKEND } from "@/lib/db/store";
import { knowledgeSources } from "@/lib/knowledge";
import { myReviewItems, reviewCtx } from "@/lib/knowledge-review";
import { cronHealth } from "@/lib/knowledge-sync";
import { docDraftAttention } from "@/lib/doc-drafts";
import { casePostAttention } from "@/lib/case-posts";
import { costAlerts, costRequestLabel } from "@/lib/mgmt/cost-requests";
import { canEditMgmt } from "@/lib/mgmt/access";
import { nextPendingReception, pendingReceptionIds, receptionHref } from "@/lib/reception";
import { seenKey } from "@/lib/notify-seen";
import { faxAttention } from "@/lib/fax/attention";
import { attendanceTodo } from "@/lib/hr/attendance-auto";
import { materialRows } from "@/lib/material-orders/plan";
import { canManageMailSenders, canViewMaterialOrders } from "@/lib/auth/permissions";
import { mailsToCheck } from "@/lib/inbound/senders";
import { INBOUND_BELL_DAYS, INBOUND_CHANNEL_LABEL, inboundBellGroups, inboundForUser, inboundLine, inboundListHref } from "@/lib/inbound/feed";
import { chatState } from "@/lib/chat/inbox";
import { prefsOf } from "@/lib/chat/repo";
import type { ChatSummary } from "@/lib/chat/types";
import { dueReminders, jstToday as sharedTablesToday, reminderHref, reminderText } from "@/lib/shared-tables/reminders";

export const dynamic = "force-dynamic";

/** 材料発注の未発注の数 (ヘッダー)。画面を移るたびに全受注を数え直さないよう、データのリビジョンが同じ間は使い回す */
let materialKeyCache: { rev: number; today: string; storeId: string; keys: string[] } | undefined;
function unorderedMaterialKeys(storeId: string): string[] {
  const today = toDateKey(new Date());
  const rev = dbRevision();
  if (materialKeyCache && materialKeyCache.rev === rev && materialKeyCache.today === today && materialKeyCache.storeId === storeId) return materialKeyCache.keys;
  const keys = materialRows(getDb(), today, { storeId: storeId as StoreId | "all" }).filter((r) => r.status === "unordered").map((r) => seenKey("mo", r.key));
  materialKeyCache = { rev, today, storeId, keys };
  return keys;
}

export default async function AppLayout({ children }: { children: ReactNode }) {
  const user = await requireUser();
  const n = notificationsFor(user);
  const allStores = canSeeAllStores(user);
  const store = storeById(user.storeId);
  const signups = canManageUsers(user) ? getDb().users.filter((u) => u.signupStatus === "pending" && canApproveSignup(user)) : [];
  // FAX (お客様のご要望 2026-12-08「■8」): 自分の店舗あて (と担当) の未対応の受信・振り分け待ち (本部・管理者)・自分が送って失敗した送信。
  // 広告・不要・対応済みは数えない (店舗の誰か 1 人が「対応済み」を押せば全員の数字から消える。src/lib/fax/attention.ts)
  const faxAtt = faxAttention(getDb(), user);
  const faxStoreKeys = faxAtt.store.map((f) => seenKey("fax", f.id));
  const faxSortKeys = faxAtt.sort.map((f) => seenKey("fax", f.id));
  const faxFailedKeys = faxAtt.failed.map((f) => seenKey("fax", f.id, f.status));
  const faxOpen = faxStoreKeys.length;
  const faxSort = faxSortKeys.length;
  const faxFailed = faxFailedKeys.length;
  // ヘッダーの数字は確認していない記録の数だけを出す (記録ごとのキー。src/lib/notify-seen.ts・AppShell)
  const approvalKeys = n.pendingApprovals.map((a) => seenKey("apv", a.id));
  const inquiryKeys = n.newInquiryIds.map((id) => seenKey("inq", id));
  const materialKeys = canViewMaterialOrders(user) ? unorderedMaterialKeys(canSeeAllStores(user) ? "all" : user.storeId) : [];
  const receptionKeys = pendingReceptionIds(getDb(), user).map((id) => seenKey("rcp", id));
  const invoiceKeys = n.overdueInvoiceIds.map((id) => seenKey("inv", id));
  const conflictKeys = [...new Set(n.conflictPairs)].map((pair) => seenKey("cf", pair));
  // 休暇・打刻修正・休日出勤の申請 (承認する人だけ: 店舗スタッフの申請は所属店舗の店長、店長本人・本部・店長のいない店舗の申請は管理者。
  // お客様のご要望 2026-12-11「■2」: 本部・管理者の承認はいらない。permissions.ts の isLeaveApprover)
  const leavePending = (getDb().leaveRequests ?? []).filter((r) => r.status === "pending" && isLeaveApprover(user, r, getDb().users));
  const leaveKeys = leavePending.map((r) => seenKey("lv", r.id));
  const attPending = (getDb().attendanceRequests ?? []).filter((r) => r.status === "pending" && isLeaveApprover(user, r, getDb().users));
  const attMissing = (() => {
    try {
      return attentionDays(getDb(), user, toDateKey(new Date()), kpiSettings(getDb()).clerkUserIds);
    } catch {
      return [];
    }
  })();
  const attKeys = [...attPending.map((r) => seenKey("atr", r.id)), ...attMissing.map((d) => seenKey("atm", d.date, d.warnings.length))];
  const signupKeys = signups.map((u) => seenKey("su", u.id));
  // 支払 (経理の第 1 段階): 支払予定日を過ぎた未払い (見られる人) と、毎月届く請求書の未着 (本部・管理者)
  const payLate = canRegisterPurchase(user) ? overduePurchases(getDb(), toDateKey(new Date())).filter((p) => canViewPurchase(user, p)) : [];
  const billMissing = canManageFinance(user) ? missingBills(getDb(), toDateKey(new Date())) : [];
  const payLateKeys = payLate.map((p) => seenKey("pyl", p.id, payDateOf(p)));
  const billKeys = billMissing.map((x) => seenKey("bil", x.row.supplier.id, x.month));
  const payKeys = [...payLateKeys, ...billKeys];
  // 登録のない差出人の、業務のメールの可能性があるメール (本部・管理者。src/lib/inbound/triage.ts)
  const mailCheck = canManageMailSenders(user) ? mailsToCheck(getDb()) : [];
  const mailCheckKeys = mailCheck.slice(0, 100).map((x) => seenKey("mtr", x.address.replace("@", "＠"), x.lastAt));
  // チャットのアイコン (要対応 = 業務依頼・未確認の重要メッセージ・未読のメンション / 未読)。チャットのデータ (SQLite) が読めなくても画面は出す
  let chat: ChatSummary | undefined;
  try {
    const cs = chatState(getDb(), user, { withLists: false });
    chat = { ...cs.counts, prefs: prefsOf(user.id) };
  } catch (err) {
    console.warn("[chat] summary failed:", err instanceof Error ? err.message : err);
  }

  // short: ヘッダーのタブに表示する短い名前 (正式名はツールチップに表示)
  const nav: NavItem[] = [
    { href: "/", label: "ダッシュボード", short: "ホーム", icon: "dashboard" },
    { href: "/customers", label: "顧客", icon: "customers", group: "営業・施工" },
    { href: "/inquiries", label: "問い合わせ", icon: "inquiries", group: "営業・施工", badge: inquiryKeys.length + receptionKeys.length || undefined, seenKeys: [...inquiryKeys, ...receptionKeys] },
    { href: "/quotes", label: "見積", icon: "quotes", group: "営業・施工" },
    { href: "/orders", label: "受注・施工", icon: "orders", group: "営業・施工" },
    { href: "/cases", label: "案件の進捗 (問い合わせ〜入金・全処理完了)", short: "案件進捗", icon: "cases", group: "営業・施工" },
    { href: "/schedule", label: "予定表", icon: "schedule", group: "営業・施工", badge: conflictKeys.length || undefined, seenKeys: conflictKeys, pinned: true },
    { href: "/work-reports", label: "作業日報 (引取・納品の件数・枚数の月次集計)", short: "作業日報", icon: "workReport", group: "営業・施工" },
    // 材料発注 (お客様のご要望 2026-11-27「■4」): 数字 = 未発注の材料 (自店舗。本部・管理者は全店舗)
    { href: "/material-orders", label: "材料発注 (襖紙・カーテン・クロス・リフォームの手配・在庫補充)", short: "材料発注", icon: "materialOrders", group: "営業・施工", badge: materialKeys.length || undefined, seenKeys: materialKeys },
    // 点検電話 (以前に施工したお客様への点検のご案内の電話。src/lib/inspections)
    { href: "/inspections", label: "点検電話 (施工したお客様への点検のご案内・結果・点検の予定)", short: "点検電話", icon: "inspections", group: "営業・施工" },
    { href: "/invoices", label: "請求・入金", icon: "invoices", group: "経理", badge: n.overdueInvoices || undefined, seenKeys: invoiceKeys },
    { href: "/finance", label: "入出金の予定 (未入金・支払待ち)", short: "入出金予定", icon: "finance", group: "経理" },
    { href: "/expenses", label: "経費精算", icon: "expenses", group: "経理" },
    { href: "/cashbook", label: "現金出納帳", short: "現金出納", icon: "cashbook", group: "経理" },
  ];
  if (canViewReceivables(user)) {
    nav.push({ href: "/finance/month", label: "月末の確認と月次の資料 (売掛一覧・売上集計表・税理士への一括出力)", short: "月次資料", icon: "monthDocs", group: "経理" });
  }
  if (canRegisterPurchase(user)) {
    nav.push({ href: "/purchases", label: "仕入・買掛 (支払依頼)", short: "仕入・買掛", icon: "purchases", group: "経理" });
    // 支払の管理 (経理の第 1 段階): 数字 = 支払予定日を過ぎた未払い + 毎月届く請求書の未着 (本部・管理者)
    nav.push({ href: "/payables", label: canPay(user) ? "支払の管理 (支払の台帳・請求書の到着・定期の支払・買掛一覧・支払予定表・今月末の支払)" : "支払の管理 (支払の台帳・請求書の到着・定期の支払・買掛一覧・支払予定表)", short: "支払管理", icon: "payables", group: "経理", badge: payKeys.length || undefined, seenKeys: payKeys });
  }
  nav.push({ href: "/purchase-orders", label: "発注書 (仕入先への発注・FAX 送信)", short: "発注書", icon: "purchaseOrders", group: "経理" });
  if (canViewSuppliers(user)) {
    nav.push({ href: "/suppliers", label: "仕入先・協力業者", short: "取引先", icon: "suppliers", group: "経理" });
  }
  if (canExportAccounting(user)) {
    nav.push({ href: "/accounting", label: "会計データの出力 (仕訳・明細)", short: "会計データ", icon: "accounting", group: "経理" });
  }
  nav.push(
    { href: "/capture", label: "書類取込 (紙→データ)", short: "書類取込", icon: "capture", group: "業務支援" },
    { href: "/approvals", label: "承認", icon: "approvals", group: "業務支援", badge: n.pendingApprovals.length || undefined, seenKeys: approvalKeys },
    // チャット (チャンネル・DM) と業務依頼・社内連絡の通知をまとめる (お客様のご要望 2026-11-25「■6」)。数字 = 要対応
    // pinned: ロゴの右 (予定表の隣) に常に出す (お客様のご要望 2026-11-25「チャットをヘッダーに常に表示・目立たせる」)
    { href: "/chat", label: "チャット・業務依頼 (チャンネル・DM・社内連絡)", short: "チャット", icon: "chat", group: "業務支援", badge: (chat ? chat.action : n.mentions.length + n.taskCount) || undefined, pinned: true },
    { href: "/fax", label: "FAX 送受信 (店舗ごとの受信・発注書と資料の送信)", short: "FAX", icon: "fax", group: "業務支援", badge: faxOpen + faxSort + faxFailed || undefined, seenKeys: [...faxStoreKeys, ...faxSortKeys, ...faxFailedKeys] },
    // メール (届いたメール・メールの確認・送ったメール・作成。お客様のご要望 2026-12-14「■2」「■11」)。数字 = 登録のない差出人の、業務のメールの可能性があるメール (本部・管理者)
    { href: "/mail", label: "メール (届いたメール・送ったメール・メールの確認)", short: "メール", icon: "mail", group: "業務支援", badge: mailCheckKeys.length || undefined, seenKeys: mailCheckKeys },
    { href: "/contacts", label: "連絡履歴 (お客様・協力業者)", short: "連絡履歴", icon: "contacts", group: "業務支援" },
    { href: "/ai", label: "AIアシスタント (質問・検索・文書の作成)", short: "AI", icon: "ai", group: "業務支援" },
    { href: "/knowledge", label: "社内資料 (ナレッジ・AI の回答の根拠)", short: "社内資料", icon: "knowledge", group: "業務支援" },
    { href: "/minutes", label: "議事録 (会議ごとの決定事項・宿題)", short: "議事録", icon: "minutes", group: "業務支援" },
    { href: "/materials", label: "資料・写真", icon: "materials", group: "業務支援" },
  );
  // 共有の表 (src/lib/shared-tables)。数字 = 自分あての今日・明日の期限 (表の設定の「期限のお知らせ」)
  const tableDue = dueReminders(getDb(), sharedTablesToday()).filter((d) => d.userId === user.id);
  const tableDueKeys = tableDue.map((d) => seenKey("stb", `${d.tableId}~${d.rowId}`, d.date));
  nav.push({ href: "/tables", label: "共有の表 (車両・設備・SNS のネタ・イベントなどの一覧)", short: "共有の表", icon: "sharedTables", group: "業務支援", badge: tableDueKeys.length || undefined, seenKeys: tableDueKeys });
  nav.push({ href: "/leave", label: "有給・休日出勤 (休暇の申請・承認・振休・年度の取得状況)", short: "有給・休暇", icon: "leave", group: "業務支援", badge: leavePending.length || undefined, seenKeys: leaveKeys });
  // 勤怠 (打刻・勤務表・申請・労務士へ送る勤務表)。数字 = 自分の打刻漏れの日 + 承認する打刻修正・休日出勤の申請
  nav.push({ href: "/attendance", label: "勤怠 (出勤・退勤の打刻・勤務表・打刻修正と休日出勤の申請・労務士へ送る勤務表)", short: "勤怠", icon: "attendance", group: "業務支援", badge: attKeys.length || undefined, seenKeys: attKeys });
  // 事務 (事務改善シート・慶弔リスト) と縁在庫。縁在庫のバッジ = 共通在庫が規定量を下回った品番の数 (事務担当・本部・管理者・店長)
  const heriKeys = canManageHeriStock(user, officeCtx(getDb())) || user.role === "store_manager" ? heriBelow(getDb()).map((r) => seenKey("heri", r.material.id, r.common)) : [];
  const heriBadge = heriKeys.length;
  nav.push({ href: "/office", label: "事務 (事務改善シート・慶弔リスト)", short: "事務", icon: "office", group: "業務支援" });
  nav.push({ href: "/heri", label: "縁在庫 (品番 × 場所の数量・入庫・振り分け・使用・棚卸)", short: "縁在庫", icon: "heri", group: "業務支援", badge: heriBadge || undefined, seenKeys: heriKeys });
  // 棚卸 (6 月末・12 月末。src/lib/inventory/)。店舗の社員は自店舗、本部・管理者は全店舗
  nav.push({ href: "/inventory", label: "棚卸 (6 月末・12 月末の在庫の数量と金額)", short: "棚卸", icon: "inventory", group: "業務支援" });
  nav.push({ href: "/kpi", label: "KPI (アンケート・クレーム・口コミ・インセンティブ)", short: "KPI", icon: "kpi", group: "管理" });
  // 経営の数字の画面は、閲覧の範囲の設定で全社員に広げられる (src/lib/access-policy.ts)
  const figureReader = policyReader(getDb(), user);
  if (canViewReports(figureReader)) {
    nav.push({ href: "/reports", label: "経営ダッシュボード (売上・受注・施工・請求・経費)", short: "経営", icon: "reports", group: "管理" });
  }
  if (canViewPromoAnalysis(figureReader)) {
    nav.push({ href: "/promotions", label: "販促と媒体の分析 (チラシ・イベント・DM の反応)", short: "販促分析", icon: "promotions", group: "管理" });
  }
  if (canViewMgmt(figureReader)) {
    nav.push({ href: "/management", label: "管理会計 (店舗別損益・内部受注・材料原価・在庫・共通経費の案分)", short: "管理会計", icon: "management", group: "管理" });
  }
  if (canExportData(user)) {
    nav.push({ href: "/data", label: "データ入出力 (CSV・スプレッドシート)", short: "入出力", icon: "dataio", group: "管理" });
  }
  if (canViewRegistry(user)) {
    nav.push({ href: "/registry", label: "データ台帳 (全データ・会社の資料・社内の活動の一覧)", short: "データ台帳", icon: "registry", group: "管理" });
  }
  if (canManageMaps(user)) {
    nav.push({ href: "/maps", label: "地図・住宅地図 (場所・住宅地図の PDF・一括処理)", short: "地図", icon: "maps", group: "管理" });
  }
  nav.push({ href: "/audit", label: "変更履歴", icon: "audit", group: "管理" });
  nav.push({ href: "/settings", label: canManageSettings(user) ? "設定" : canManageUsers(user) ? "設定 (閲覧・自店舗のアカウント管理)" : "設定 (閲覧)", short: "設定", icon: "settings", group: "管理", badge: signups.length || undefined, seenKeys: signupKeys });
  nav.push({ href: "/help", label: "使い方 (操作説明)", short: "使い方", icon: "help", group: "管理" });

  // 業務依頼・メンションは依頼の画面へ。案件の依頼は、その画面にお客様の電話・住所・内容と日程の登録が出る (お客様のご要望 2026-11-25「メンションからの日程調整・予定登録」)
  const threadLink = (threadId: string) => `/messages/${threadId}`;
  // メンション・業務依頼はチャットのアイコンにまとめる (ベルに二重に出さない)。チャットが使えないときだけベルに出す
  const notifications: NotificationItem[] = [
    ...n.pendingApprovals.map<NotificationItem>((a) => ({
      kind: "approval",
      title: `承認依頼: ${APPROVAL_TYPE_LABEL[a.type]}`,
      detail: a.type === "record_view" || a.type === "handover_change" || a.type === "store_change" || a.type === "inquiry_delete" || a.type === "customer_delete" ? a.title : `${a.title} (${yen(a.amount)})`,
      href: "/approvals?tab=mine",
      keys: [seenKey("apv", a.id)],
    })),
    ...(chat
      ? []
      : n.mentions.map<NotificationItem>((m) => ({
          kind: "mention",
          title: `${m.from} さんからメンション`,
          detail: m.body,
          href: threadLink(m.threadId),
          keys: [seenKey("th", m.threadId, m.at)],
        }))),
  ];
  if (!chat) {
    for (const t of n.tasks) {
      notifications.push({ kind: "task", title: t.title, detail: t.detail, href: threadLink(t.threadId), keys: [seenKey("th", t.threadId, t.title)] });
    }
  }
  // 日程・仕様・金額の変更と予定の担当のお知らせは、設定 → 承認ルールでオンにしたときだけベルに出す (既定 = 出さない。お客様のご要望 2026-11-27「■2」)
  const changeBell = approvalSettings(getDb()).changeBell;
  for (const e of changeBell ? n.assignedEvents : []) {
    notifications.push({
      kind: "schedule",
      title: `${e.updated ? "予定が変更されました" : "予定の担当になりました"}: ${e.title}`,
      detail: `${e.when} · ${e.updated ? "変更" : "登録"} ${e.by}`,
      href: `/schedule/${e.id}`,
      keys: [seenKey("ev", e.id, e.stamp)],
    });
  }
  if (n.myConflicts > 0) {
    notifications.push({ kind: "conflict", title: `あなたの予定が ${n.myConflicts} 件重複しています`, detail: "今後 2 週間に時間の重なる予定があります。予定表で日時・担当を調整してください", href: "/schedule?view=list&user=me&store=all&conflicts=1", keys: conflictKeys });
  }
  if (n.newInquiries > 0) {
    notifications.push({ kind: "inquiry", title: `未対応の問い合わせ ${n.newInquiries} 件`, detail: "担当者の割当と初回対応をお願いします", href: "/inquiries?status=new", keys: inquiryKeys });
  }
  if (receptionKeys.length > 0) {
    const first = nextPendingReception(getDb(), user);
    notifications.push({ kind: "inquiry", title: `確認が必要な受付 ${receptionKeys.length} 件`, detail: "問合せ登録の確認画面で、問い合わせとして登録するか、記録せずに閉じてください", href: first ? `${receptionHref(first.id)}?need=1` : "/inquiries/reception", keys: receptionKeys });
  }
  if (n.overdueInvoices > 0) {
    notifications.push({ kind: "overdue", title: `支払期日超過の請求 ${n.overdueInvoices} 件`, detail: "入金確認・督促が必要です", href: "/invoices?status=overdue", keys: invoiceKeys });
  }
  if (payLate.length > 0) {
    notifications.push({ kind: "overdue", title: `支払予定日を過ぎた未払い ${payLate.length} 件`, detail: `${yen(payLate.reduce((a, p) => a + p.amount, 0))}。支払ったものは支払完了に、まだのものは支払予定日を確かめてください`, href: "/payables?tab=ledger&state=late", keys: payLateKeys });
  }
  if (billMissing.length > 0) {
    notifications.push({ kind: "overdue", title: `届いていない請求書 ${billMissing.length} 社`, detail: `${billMissing.slice(0, 3).map((x) => `${x.row.supplier.name} (${Number(x.month.slice(5))}月分)`).join("・")}${billMissing.length > 3 ? " ほか" : ""}。登録するか「取引なし」「確認済み」にしてください`, href: `/payables?tab=arrival&month=${billMissing[0].month}`, keys: billKeys });
  }
  if (faxOpen > 0) {
    notifications.push({ kind: "fax", title: `未対応の受信 FAX ${faxOpen} 件`, detail: "内容を確かめて、対応したら「対応済み」を押してください (店舗の誰か 1 人が押せば、全員の未対応から消えます)", href: "/fax?tab=inbox&open=1", keys: faxStoreKeys });
  }
  if (faxSort > 0) {
    notifications.push({ kind: "fax", title: `振り分け待ちの受信 FAX ${faxSort} 件`, detail: "あて先の店舗を判別できない FAX です。該当の店舗に振り分けてください", href: "/fax?tab=sort", keys: faxSortKeys });
  }
  if (faxFailed > 0) {
    notifications.push({ kind: "fax", title: `FAX の送信に失敗 ${faxFailed} 件`, detail: "理由を確認して再送してください", href: "/fax?tab=outbox", keys: faxFailedKeys });
  }
  // 文書の下書き (src/lib/doc-drafts.ts): 承認を待っている文書 (承認できる人)・差し戻された自分の文書
  const drafts = docDraftAttention(getDb(), user);
  if (drafts.toApprove.length > 0) {
    notifications.push({ kind: "approval", title: `文書の承認依頼 ${drafts.toApprove.length} 件`, detail: `${drafts.toApprove.slice(0, 3).map((d) => d.title).join("・")}${drafts.toApprove.length > 3 ? " ほか" : ""}。内容を読んで承認するか差し戻してください`, href: "/ai/drafts?view=approve", keys: drafts.toApprove.map((d) => seenKey("dr", d.id, d.status)) });
  }
  if (drafts.returned.length > 0) {
    notifications.push({ kind: "task", title: `差し戻された文書 ${drafts.returned.length} 件`, detail: "理由を確かめて文面を直し、もう一度「内容を確認した」を押してください", href: "/ai/drafts?view=returned", keys: drafts.returned.map((d) => seenKey("dr", d.id, "returned")) });
  }
  // 施工事例の投稿 (src/lib/case-posts.ts): 確認を待っている投稿 (確認する人)・差し戻された自分の投稿・承認されてまだ投稿していない自分の投稿
  const posts = casePostAttention(getDb(), user);
  if (posts.toReview.length > 0) {
    notifications.push({ kind: "approval", title: `施工事例の投稿の確認依頼 ${posts.toReview.length} 件`, detail: `${posts.toReview.slice(0, 3).map((p) => p.title || p.number).join("・")}${posts.toReview.length > 3 ? " ほか" : ""}。投稿文と写真を確かめて承認するか差し戻してください`, href: "/materials?tab=cases&view=review", keys: posts.toReview.map((p) => seenKey("cp", p.id, p.status)) });
  }
  if (posts.returned.length > 0) {
    notifications.push({ kind: "task", title: `差し戻された施工事例の投稿 ${posts.returned.length} 件`, detail: "理由を確かめて直し、もう一度「確認を依頼する」を押してください", href: "/materials?tab=cases&view=draft", keys: posts.returned.map((p) => seenKey("cp", p.id, p.status)) });
  }
  if (posts.toPost.length > 0) {
    notifications.push({ kind: "task", title: `承認された施工事例の投稿 ${posts.toPost.length} 件 (投稿待ち)`, detail: "文面をコピー・写真を保存して投稿し、投稿したら記録してください", href: "/materials?tab=cases&view=approved", keys: posts.toPost.map((p) => seenKey("cp", p.id, p.status)) });
  }
  // 原価未設定の材料 (お客様のご要望 2026-12-06「③」): 売上確定で登録された原価表にない縁・畳床・銘柄と、単価のない材料。本部・管理者に (src/lib/mgmt/cost-requests.ts)
  if (canEditMgmt(user)) {
    const ca = costAlerts(getDb());
    if (ca.count > 0) {
      const names = [...ca.requests.map((r) => costRequestLabel(r)), ...ca.unpriced.map((m) => m.name)];
      notifications.push({
        kind: "task",
        title: `原価未設定の材料 ${ca.count} 件`,
        detail: `${names.slice(0, 3).join("・")}${names.length > 3 ? " ほか" : ""}。管理会計 → マスタの「原価未設定」で原価を設定してください (設定すると、その案件と次からの案件を自動で計算します)`,
        href: "/management?tab=masters#cost-requests",
        keys: [...ca.requests.map((r) => seenKey("mcr", r.id, r.uses.length)), ...ca.unpriced.map((m) => seenKey("mcp", m.id))],
      });
    }
  }
  // 共有の表の期限 (自分あて。1 行 1 件、5 件まで)
  tableDue.slice(0, 5).forEach((d, i) => {
    const tx = reminderText(d);
    notifications.push({ kind: "task", title: tx.title, detail: tx.body, href: reminderHref(d), keys: [tableDueKeys[i]] });
  });
  if (attPending.length > 0) {
    const nameOf = (id: string) => getDb().users.find((u) => u.id === id)?.name ?? "";
    notifications.push({ kind: "approval", title: `打刻修正・休日出勤の申請 ${attPending.length} 件`, detail: `${attPending.slice(0, 3).map((r) => `${nameOf(r.userId)} ${r.date.slice(5).replace("-", "/")}`).join("・")}${attPending.length > 3 ? " ほか" : ""}。承認または却下してください`, href: "/attendance?tab=requests", keys: attPending.map((r) => seenKey("atr", r.id)) });
  }
  if (attMissing.length > 0) {
    notifications.push({ kind: "task", title: `打刻漏れ・休日の打刻 ${attMissing.length} 日`, detail: `${attMissing.slice(0, 3).map((d) => d.date.slice(5).replace("-", "/")).join("・")}${attMissing.length > 3 ? " ほか" : ""}。勤務表の「直す」から打刻修正を申請してください`, href: "/attendance?tab=sheet", keys: attMissing.map((d) => seenKey("atm", d.date, d.warnings.length)) });
  }
  // 自動で作った労務士へ送る勤務表 (本部・管理者。確かめて確定・送信するまで)
  if (canManageAttendance(user)) {
    const todo = attendanceTodo(getDb(), toDateKey(new Date()));
    if (todo) {
      const label = `${Number(todo.month.yearMonth.slice(5))}月分の勤務表`;
      notifications.push({ kind: "task", title: todo.failed ? `${label}を労務士へ送れませんでした` : `${label}ができました`, detail: todo.failed ? "送信の設定を確かめて、もう一度送ってください" : todo.warnings ? `確かめること ${todo.warnings} 件を直してから、確定して労務士へ送ってください` : "内容を確かめて、確定して労務士へ送ってください", href: `/attendance?tab=monthly&id=${todo.month.id}`, keys: [seenKey("atb", todo.month.yearMonth, `${todo.warnings}${todo.failed ? "f" : ""}`)] });
    }
  }
  // 店長が承認した休暇・打刻修正・休日出勤の申請のお知らせ (本部・管理者。確認のためで、承認の操作はいらない。お客様のご要望 2026-12-11「■2」)
  {
    const decided = managerDecidedHr(getDb(), user, new Date());
    if (decided.length > 0) {
      const nameOf = (id: string) => getDb().users.find((u) => u.id === id)?.name ?? "";
      notifications.push({
        kind: "change",
        title: `店長が承認した申請 ${decided.length} 件 (お知らせ)`,
        detail: `${decided.slice(0, 3).map((d) => `${nameOf(d.userId)} ${d.label} ${d.date.slice(5).replace("-", "/")}`).join("・")}${decided.length > 3 ? " ほか" : ""}。店長の承認で完了しています (本部・管理者の承認はいりません)`,
        href: "/attendance?tab=requests#decided",
        keys: decided.map((d) => seenKey("atd", d.key)),
      });
    }
  }
  if (leavePending.length > 0) {
    const nameOf = (id: string) => getDb().users.find((u) => u.id === id)?.name ?? "";
    notifications.push({ kind: "approval", title: `休暇の申請 ${leavePending.length} 件`, detail: `${leavePending.slice(0, 3).map((r) => `${nameOf(r.userId)} ${r.date.slice(5).replace("-", "/")}`).join("・")}${leavePending.length > 3 ? " ほか" : ""}。承認または却下してください`, href: "/leave?tab=approve", keys: leaveKeys });
  }
  // 社内資料: 自分が担当で確認期限を過ぎたもの / スプレッドシートの同期の失敗・定期の同期の停止 (本部・管理者)。src/lib/knowledge-review.ts・knowledge-sync.ts
  {
    const kdb = getDb();
    const mine = myReviewItems(kdb.knowledge.filter((k) => canViewKnowledge(user, k)), user.id, reviewCtx(kdb));
    if (mine.overdue.length > 0) {
      notifications.push({ kind: "knowledge", title: `確認期限を過ぎた社内資料 ${mine.overdue.length} 件`, detail: `${mine.overdue.slice(0, 3).map((k) => k.title).join("・")}${mine.overdue.length > 3 ? " ほか" : ""}。内容を確かめて「確認した」を押してください`, href: "/knowledge?health=mine", keys: mine.overdue.map((k) => seenKey("kn", k.id, k.reviewDue)) });
    }
    if (canManageKnowledgeSources(user)) {
      const sources = knowledgeSources(kdb);
      for (const s of sources.filter((x) => x.failCount)) {
        notifications.push({ kind: "knowledge", title: `社内資料の同期に失敗: ${s.label}`, detail: `${s.failCount} 回続けて失敗 · ${(s.lastError ?? "").slice(0, 80)}`, href: `/knowledge/sources/${s.id}`, keys: [seenKey("ks", s.id, s.lastSuccessAt ?? "never")] });
      }
      const cron = cronHealth(kdb);
      if (sources.length && !cron.ok && BACKEND === "supabase") notifications.push({ kind: "knowledge", title: "社内資料の定期の同期が止まっています", detail: cron.detail, href: "/knowledge", keys: [seenKey("kc", "cron")] });
    }
  }
  // 案件の変更のお知らせ (予定・明細・金額・担当・お客様の付け替えなど。担当店舗・本部・管理者。src/lib/change-notices.ts)
  if (changeBell) {
    const changes = unreadNotices(getDb(), user);
    for (const c of changes.slice(0, 4)) {
      notifications.push({ kind: "change", title: `${c.topic}: ${[c.number, c.title].filter(Boolean).join(" ")}`.slice(0, 80), detail: `${c.lines.slice(0, 2).map(lineText).join(" / ")} · ${userName(c.actorId)} ${noticeTime(c.at)}`, href: `/notices/${c.id}/open`, keys: [seenKey("chg", c.id, c.at)] });
    }
    if (changes.length > 4) notifications.push({ kind: "change", title: `ほかの変更のお知らせ ${changes.length - 4} 件`, detail: "変更のお知らせの一覧で確かめてください", href: "/notices", keys: changes.slice(4).map((c) => seenKey("chg", c.id, c.at)) });
  }
  // 外部から届いたメッセージ (LINE・メール・Slack・Chatwork。届いた店舗の社員と本部・管理者。src/lib/inbound/feed.ts)。経路ごとに 1 行、
  // 1 件なら送り主と関係する記録へ、2 件以上なら一覧へ。確認していない件数はキー (in) で数える
  for (const g of inboundBellGroups(inboundForUser(getDb(), user, { days: INBOUND_BELL_DAYS }))) {
    const latest = g.items[0];
    const label = g.party === "supplier" ? `仕入先 ${INBOUND_CHANNEL_LABEL[g.channel]}` : g.party === "other" ? `関係先 ${INBOUND_CHANNEL_LABEL[g.channel]}` : INBOUND_CHANNEL_LABEL[g.channel];
    const when = new Date(latest.at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
    notifications.push({
      kind: "inbound",
      channel: g.channel,
      // グループ名・チャンネル名だけを添える (「LINE (1 対 1)」「Chatwork」のように経路の名前と同じものは重ねない)
      title: g.items.length === 1 ? `${label}: ${latest.from}${latest.fromDetail && g.channel !== "email" && !latest.fromDetail.startsWith(INBOUND_CHANNEL_LABEL[g.channel]) ? ` (${latest.fromDetail})` : ""}` : `${label} のメッセージ ${g.items.length} 件`,
      detail: `${inboundLine(latest)} · ${when}`,
      href: g.items.length === 1 && latest.href ? latest.href : inboundListHref(g.channel, g.party),
      keys: g.items.slice(0, 100).map((i) => seenKey("in", i.id)),
    });
  }
  // 登録のない差出人の、業務のメールの可能性があるメール (本部・管理者。src/lib/inbound/triage.ts)
  if (mailCheck.length > 0) {
    notifications.push({ kind: "inbound", channel: "email", title: `確認が必要なメール ${mailCheck.length} 件 (登録のない差出人)`, detail: mailCheck.slice(0, 2).map((x) => `${x.name || x.address}: ${x.subject ?? "(件名なし)"}`).join(" / ").slice(0, 120), href: "/notices/inbound/check", keys: mailCheckKeys });
  }
  if (signups.length > 0) {
    notifications.push({ kind: "signup", title: `新規登録の申請 ${signups.length} 件`, detail: `${signups.slice(0, 3).map((u) => `${u.name} (${ROLE_LABEL[u.role]})`).join("・")}${signups.length > 3 ? " ほか" : ""}。承認または却下してください`, href: "/staff#signups", keys: signupKeys });
  }

  return (
    <AppShell
      user={{
        id: user.id,
        name: user.name,
        email: user.email,
        title: user.title,
        roleLabel: ROLE_LABEL[user.role],
        storeLabel: allStores ? "全店舗" : storeName(user.storeId),
        storeColor: allStores ? "#4a5ae8" : (store?.color ?? "#4a5ae8"),
        scopeLabel: allStores ? "全店舗の情報を閲覧できます" : `${storeName(user.storeId)} の情報のみ閲覧できます`,
        avatarSrc: avatarUrl(user),
        canManageStaff: canManageUsers(user),
        canApprove: isManagerOrAbove(user),
      }}
      nav={nav}
      notifications={notifications}
      counts={{
        // 承認のアイコン (ベルの左) の数字: 業務の承認 + 休暇・打刻修正・休日出勤の申請 (お客様のご要望 2026-12-11「■2」)。
        // 業務の承認がなく勤怠の申請だけのときは、アイコンから勤怠の申請・承認の画面を開く
        approvals: n.pendingApprovals.length + leavePending.length + attPending.length,
        approvalsHref: n.pendingApprovals.length === 0 && leavePending.length + attPending.length > 0 ? "/attendance?tab=requests" : undefined,
        mentions: n.mentions.length,
        signups: signups.length,
        approvalKeys: [...approvalKeys, ...leaveKeys, ...attPending.map((r) => seenKey("atr", r.id))],
        signupKeys,
      }}
      live={{ sig: liveSignature(user, n).sig }}
      chat={chat}
      logoutAction={logout}
    >
      {children}
    </AppShell>
  );
}
