import type { Database, User } from "@/lib/db/types";
import { attachmentsOf, canViewAttachment } from "@/lib/attachments";
import { buildCaseMap, type CaseMap } from "@/lib/case-group";
import { AttachmentsCard } from "./AttachmentsCard";

/**
 * 問い合わせで登録した写真・資料 (お客様のご要望 2026-12-04「■3」: 日程を登録する画面・メンション (依頼) の画面の下に、
 * 問い合わせのときに登録した写真 (受付のメモの写真・お客様から届いた写真など) を出す)
 * ------------------------------------------------------------
 * recordId = 案件のどの記録の ID でも (問い合わせ・見積・受注)。案件のすべての問い合わせの写真・資料をまとめて出す
 * (受付のメモの写真は、問い合わせとして登録したときに問い合わせの資料に移っている = reception.ts の relinkDocumentAttachments)。
 * 写真・資料がなければ何も出さない。登録は問い合わせの画面と同じ (いちばん新しい問い合わせに)
 */
export function CaseInquiryPhotos({ db, user, recordId, returnTo, map }: { db: Database; user: User; recordId: string | undefined; returnTo: string; map?: CaseMap }) {
  if (!recordId) return null;
  const caseMap = map ?? buildCaseMap(db);
  const caseId = caseMap.caseOf(recordId);
  const members = caseId ? caseMap.members(caseId) : undefined;
  const inquiries = (members?.inquiries ?? []).filter((i) => !i.deleted).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  if (!inquiries.length) return null;
  const has = inquiries.some((i) => attachmentsOf(db, "inquiry", i.id).some((a) => canViewAttachment(user, db, a)));
  if (!has) return null;
  return (
    <div data-testid="case-inquiry-photos">
      <AttachmentsCard
        db={db}
        user={user}
        parent={{ type: "inquiry", id: inquiries[0].id }}
        extraParents={inquiries.slice(1).map((i) => ({ type: "inquiry" as const, id: i.id }))}
        returnTo={returnTo}
        title="問い合わせの写真・資料"
        description={`問い合わせ ${inquiries.map((i) => i.number).join("・")} で登録した写真 (受付のメモ・お客様から届いた写真など) と資料です`}
      />
    </div>
  );
}
