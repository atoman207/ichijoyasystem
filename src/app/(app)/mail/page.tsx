import { redirect } from "next/navigation";

/** メニューの「メール」: 届いたメールの一覧へ (送ったメール・メールの確認・作成は画面の上のタブから) */
export default function MailHome() {
  redirect("/notices/inbound?channel=email");
}
