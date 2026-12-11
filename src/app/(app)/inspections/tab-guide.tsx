import { canManageInspectionCampaigns } from "@/lib/auth/permissions";
import { saveInspectionGuide } from "@/lib/actions/inspections";
import { guideLines, readInspectionGuide } from "@/lib/inspections/model";
import { Button, Card, CardHeader, Field, Textarea } from "@/components/ui";
import type { Ctx } from "./parts";

/** トークマニュアル・点検ルール (社内の点検関連の資料の内容。本部・管理者が書き換えられる) */
export function GuideTab({ ctx }: { ctx: Ctx }) {
  const g = readInspectionGuide(ctx.db);
  const admin = canManageInspectionCampaigns(ctx.user);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 @3xl:grid-cols-2">
        <Card>
          <CardHeader title="話し方" />
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {guideLines(g.talk).map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ul>
        </Card>
        <Card>
          <CardHeader title="留守番電話に残すメッセージ" />
          <div className="space-y-1 text-sm">
            {guideLines(g.voicemail).map((l, i) => (
              <p key={i}>{l}</p>
            ))}
          </div>
        </Card>
        <Card>
          <CardHeader title="点検ルール" />
          <ol className="list-decimal space-y-1 pl-5 text-sm">
            {guideLines(g.rules).map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ol>
        </Card>
        <Card>
          <CardHeader title="お客様の気になる所 (メモにすぐ入れられる言葉)" />
          <div className="flex flex-wrap gap-1.5 text-xs">
            {guideLines(g.concerns).map((l, i) => (
              <span key={i} className="rounded-full border border-line bg-subtle px-2 py-0.5">
                {l}
              </span>
            ))}
          </div>
        </Card>
      </div>
      {admin && (
        <Card>
          <CardHeader title="案内の文を変更" description="1 行に 1 項目。空欄の欄は初めの内容に戻ります。" />
          <form action={saveInspectionGuide} className="space-y-3">
            <Field label="話し方">
              <Textarea name="talk" defaultValue={g.talk} rows={5} />
            </Field>
            <Field label="留守番電話に残すメッセージ">
              <Textarea name="voicemail" defaultValue={g.voicemail} rows={5} />
            </Field>
            <Field label="点検ルール">
              <Textarea name="rules" defaultValue={g.rules} rows={8} />
            </Field>
            <Field label="お客様の気になる所">
              <Textarea name="concerns" defaultValue={g.concerns} rows={8} />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button type="submit">保存する</Button>
              {g.custom && (
                <Button type="submit" name="reset" value="1" variant="secondary">
                  初めの内容に戻す
                </Button>
              )}
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
