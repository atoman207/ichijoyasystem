import Link from "@/components/ui/Link";
import { Download } from "lucide-react";
import { canManagePunchDevices, canViewAttendanceOf } from "@/lib/auth/permissions";
import { punchDevices } from "@/lib/hr/devices";
import { isDateKey, shiftDays } from "@/lib/hr/leave";
import { attendanceMonthOf } from "@/lib/hr/timecard";
import { PUNCH_LOG_MAX_DAYS, jstStamp, punchLogActor, punchLogRows, punchLogText, punchLogUsers, type PunchLogKind } from "@/lib/hr/punch-log";
import { Badge, Card, CardHeader, EmptyRow, Field, Input, Note, Select, StoreTag, Table, Td, Th, Tr, buttonClass } from "@/components/ui";
import { mdw, type Ctx } from "./parts";

/** 画面に出す行の上限 (それより多いときは CSV) */
const SHOW_MAX = 500;

/**
 * 打刻の記録 (店長は自店舗の社員、本部・管理者は全員)。
 * 誰が・いつ・どの端末で打刻したか、押し間違いの取消し・打刻修正・休憩の変更・承認の取消しを、1 操作 1 行で出す (記録は消さない)。
 * お客様のご質問 2026-12-01「打刻の履歴も管理者側で確認できるのか」。計算は src/lib/hr/punch-log.ts、CSV は /api/attendance/punch-log
 */
export function LogTab({ ctx }: { ctx: Ctx }) {
  const { db, user, sp, today } = ctx;
  const to = sp.to && isDateKey(sp.to) ? sp.to : today;
  const from0 = sp.from && isDateKey(sp.from) ? sp.from : shiftDays(to, -6);
  const from = from0 > to ? to : from0 < shiftDays(to, -PUNCH_LOG_MAX_DAYS) ? shiftDays(to, -PUNCH_LOG_MAX_DAYS) : from0;
  const employees = punchLogUsers(db, from, to, (u) => canViewAttendanceOf(user, u));
  const who = employees.some((u) => u.id === sp.user) ? sp.user : undefined;
  const kind: PunchLogKind = sp.kind === "stamp" || sp.kind === "changes" ? sp.kind : "all";
  const devices = punchDevices(db);
  /** 登録の記録に出す端末 (店長は自店舗の端末) */
  const ownDevices = devices.filter((d) => canManagePunchDevices(user, d.storeId));
  const device = sp.device && (sp.device === "personal" || sp.device === "approval" || devices.some((d) => d.id === sp.device)) ? sp.device : undefined;
  const rows = punchLogRows(db, { from, to, users: employees, userId: who, device, kind });
  const shown = rows.slice(0, SHOW_MAX);
  const query = new URLSearchParams({ from, to, ...(who ? { user: who } : {}), ...(device ? { device } : {}), ...(kind !== "all" ? { kind } : {}) }).toString();
  const storeOf = (id: string) => db.stores.find((s) => s.id === id);
  const undo = rows.filter((r) => r.kind === "clear" && r.via === "device").length;
  const fixes = rows.filter((r) => r.kind === "fix" || r.kind === "breaks" || (r.kind === "clear" && r.via !== "device")).length;
  return (
    <div className="space-y-4">
      <Card>
        <form method="get" action="/attendance" className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="tab" value="log" />
          <Field label="勤務日 (から)">
            <Input type="date" name="from" defaultValue={from} />
          </Field>
          <Field label="(まで)">
            <Input type="date" name="to" defaultValue={to} />
          </Field>
          {employees.length > 1 && (
            <Field label="社員">
              <Select name="user" defaultValue={who ?? ""}>
                <option value="">すべての社員</option>
                {employees.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name} · {storeOf(u.storeId)?.shortName ?? ""}
                    {u.active ? "" : " (退職)"}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field label="端末・経路">
            <Select name="device" defaultValue={device ?? ""}>
              <option value="">すべて</option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                  {d.revokedAt ? " (登録を外した端末)" : ""}
                </option>
              ))}
              <option value="personal">本人の端末 (ログインして打刻)</option>
              <option value="approval">申請の承認・承認者が直接</option>
            </Select>
          </Field>
          <Field label="操作">
            <Select name="kind" defaultValue={kind}>
              <option value="all">すべて</option>
              <option value="stamp">出勤・退勤の打刻だけ</option>
              <option value="changes">取消し・修正だけ</option>
            </Select>
          </Field>
          <button type="submit" className={buttonClass("secondary", "md")}>表示</button>
          <a href={`/api/attendance/punch-log?${query}`} className={buttonClass("ghost", "md")}>
            <Download aria-hidden /> CSV
          </a>
        </form>
      </Card>

      <Card padded={false}>
        <div className="p-4 pb-2">
          <CardHeader
            title={`打刻の記録 ${mdw(from)}〜${mdw(to)}`}
            description={`${rows.length} 件 (押し間違いの取消し ${undo} 件・修正 ${fixes} 件)。新しい操作が上です。打刻・取消し・修正の記録は消えません`}
          />
        </div>
        <Table className="rounded-none border-0 shadow-none" minWidth="min-w-[960px]">
          <thead>
            <tr>
              <Th>操作の日時</Th>
              <Th>社員</Th>
              <Th>勤務日</Th>
              <Th>操作</Th>
              <Th>内容</Th>
              <Th>端末・経路</Th>
              <Th>操作した人</Th>
              <Th>理由・メモ</Th>
            </tr>
          </thead>
          <tbody data-testid="punch-log">
            {shown.length === 0 && <EmptyRow colSpan={8}>この条件の打刻の記録はありません</EmptyRow>}
            {shown.map((r, i) => {
              const dev = r.deviceId ? devices.find((d) => d.id === r.deviceId) : undefined;
              return (
                <Tr key={`${r.userId}:${r.at}:${i}`}>
                  <Td className="whitespace-nowrap text-xs tabular-nums">{jstStamp(r.at)}</Td>
                  <Td className="whitespace-nowrap">
                    <span className="font-medium text-ink">{r.userName}</span> <StoreTag store={storeOf(r.storeId)} short />
                  </Td>
                  <Td className="whitespace-nowrap text-xs">
                    <Link href={`/attendance?tab=sheet&user=${r.userId}&month=${attendanceMonthOf(db, r.date)}#d-${r.date}`} className="text-accent hover:underline">
                      {mdw(r.date)}
                    </Link>
                  </Td>
                  <Td>
                    <Badge tone={r.kind === "in" ? "good" : r.kind === "out" ? "accent" : r.kind === "clear" ? "critical" : "warn"} dot={false}>
                      {r.label}
                    </Badge>
                  </Td>
                  <Td className="text-xs tabular-nums">{punchLogText(r)}</Td>
                  <Td className="text-xs">
                    {r.device ? (
                      <>
                        <span className="text-ink">{r.device}</span>
                        {dev && <div className="text-[11px] text-ink-3">{storeOf(dev.storeId)?.shortName ?? ""}{dev.revokedAt ? " · 登録を外した端末" : ""}</div>}
                      </>
                    ) : (
                      <span className="text-ink-2">{r.viaLabel}</span>
                    )}
                  </Td>
                  <Td className="text-xs">{punchLogActor(r)}</Td>
                  <Td className="text-xs text-ink-2">{r.note ?? ""}</Td>
                </Tr>
              );
            })}
          </tbody>
        </Table>
        {rows.length > SHOW_MAX && (
          <div className="p-4">
            <Note tone="warn">画面には新しい {SHOW_MAX} 件だけを出しています (全 {rows.length} 件)。すべては CSV で確かめてください。</Note>
          </div>
        )}
      </Card>
      <p className="text-xs text-ink-3">
        打刻端末では、社員が自分の名前を押して打刻します (端末ではログインしないため、記録の「社員」は押された名前です)。押し間違いの取消しは、同じ端末で 5 分以内だけできます。取り消した打刻も、取消しの操作も、ここに残ります。それより後の修正は勤務表の「直す」からの申請 (承認した人と申請者が残ります) です。
      </p>

      {canManagePunchDevices(user) && (
        <Card padded={false}>
          <div className="p-4 pb-2">
            <CardHeader title="打刻端末の登録の記録" description="どの端末を、いつ、だれが登録したか・登録を外したか (店長は自店舗の端末)。登録・名前の変更・登録を外す操作は 勤怠 → 設定 の「打刻端末」で行います" />
          </div>
          <Table className="rounded-none border-0 shadow-none" minWidth="min-w-[760px]">
            <thead>
              <tr>
                <Th>端末</Th>
                <Th>置いてある店舗</Th>
                <Th>登録</Th>
                <Th>最後の打刻</Th>
                <Th>状態</Th>
                <Th align="right">この期間の記録</Th>
              </tr>
            </thead>
            <tbody>
              {ownDevices.length === 0 && <EmptyRow colSpan={6}>打刻端末はまだ登録されていません</EmptyRow>}
              {ownDevices.map((d) => (
                <Tr key={d.id}>
                  <Td className="font-medium">{d.name}</Td>
                  <Td>
                    <StoreTag store={storeOf(d.storeId)} short />
                  </Td>
                  <Td className="whitespace-nowrap text-xs">
                    {jstStamp(d.createdAt).slice(0, 16)} · {nameOf(ctx, d.createdBy)}
                  </Td>
                  <Td className="whitespace-nowrap text-xs">{d.lastUsedAt ? jstStamp(d.lastUsedAt).slice(0, 16) : "-"}</Td>
                  <Td className="text-xs">
                    {d.revokedAt ? (
                      <Badge tone="neutral" dot={false}>
                        {jstStamp(d.revokedAt).slice(0, 16)} に登録を外した ({nameOf(ctx, d.revokedBy)})
                      </Badge>
                    ) : (
                      <Badge tone="good" dot={false}>使用中</Badge>
                    )}
                  </Td>
                  <Td align="right" className="tabular-nums">
                    {rows.filter((r) => r.deviceId === d.id).length}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </div>
  );
}

const nameOf = (ctx: Ctx, id?: string) => (id ? (ctx.db.users.find((u) => u.id === id)?.name ?? "-") : "-");
