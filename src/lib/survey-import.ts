import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

// line-reserve-app からのアンケート集計の取り込み（POST /api/surveys/import）。
// DB にも Next にも触らない純粋な部分だけをここに置く（scripts/test-survey-import.mjs で確かめる）。
//
// 安全の条件（line-reserve-app の docs/機能拡張設計.md 6章）:
//   - 届くのは集計だけ（回答数・選択肢ごとの件数・平均・送り元のスタッフが選んだ自由記述）。個人の情報は来ない
//   - 受け口は下書きを作るだけで、データを返さない
//   - 認証は 2つのアプリだけが知る秘密の値（SHIFT_APP_IMPORT_SECRET）。Origin は使えない（サーバーからの送信）

/** Authorization: Bearer <秘密の値> を一定時間で照合する。長さが違っても時間で漏らさないよう、ハッシュどうしで比べる */
export function verifyImportSecret(header: string | null, secret: string): boolean {
  if (!header || !secret) return false;
  const match = /^Bearer\s+(.+)$/.exec(header.trim());
  if (!match) return false;
  const a = createHash('sha256').update(match[1]).digest();
  const b = createHash('sha256').update(secret).digest();
  return timingSafeEqual(a, b);
}

const importItemSchema = z
  .object({
    // 項目名。こちらの項目マスタ（survey_questions.label）と同じ名前の有効な項目に入る
    label: z.string().trim().min(1).max(200),
    number_value: z.number().finite().nullable().optional(),
    text_value: z.string().trim().max(2000).nullable().optional(),
  })
  .refine(
    (v) => (v.number_value ?? null) !== null || !!v.text_value,
    { message: '値がありません' }
  );

export const importSurveySchema = z.object({
  external_key: z
    .string()
    .regex(/^[A-Za-z0-9:_-]{1,120}$/, '形式が不正です'),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  title: z.string().trim().min(1).max(100),
  note: z.string().trim().max(1000).nullable().optional(),
  respondent_count: z.number().int().min(0).max(1000000),
  items: z.array(importItemSchema).max(200),
});
export type ImportSurveyInput = z.infer<typeof importSurveySchema>;
export type ImportItem = ImportSurveyInput['items'][number];

type MasterQuestion = { id: string; label: string; answer_type: string; is_active: boolean };

export type MatchedAnswer = {
  question_id: string;
  number_value: number | null;
  text_value: string | null;
};

/**
 * 届いた項目を、項目マスタの有効な項目に名前で合わせる。
 * 名前が同じでも種類が違う（数値の値なのに文字の項目など）ものや、同じ項目に2回目に来たものは unmatched。
 */
export function matchItems(
  questions: MasterQuestion[],
  items: ImportItem[]
): { answers: MatchedAnswer[]; unmatched: ImportItem[] } {
  const byLabel = new Map<string, MasterQuestion>();
  for (const q of questions) {
    if (!q.is_active) continue;
    const key = q.label.trim();
    if (!byLabel.has(key)) byLabel.set(key, q);
  }
  const used = new Set<string>();
  const answers: MatchedAnswer[] = [];
  const unmatched: ImportItem[] = [];
  for (const item of items) {
    const q = byLabel.get(item.label.trim());
    const isNumber = (item.number_value ?? null) !== null;
    if (!q || used.has(q.id) || (q.answer_type === 'number') !== isNumber) {
      unmatched.push(item);
      continue;
    }
    used.add(q.id);
    answers.push({
      question_id: q.id,
      number_value: isNumber ? (item.number_value as number) : null,
      text_value: isNumber ? null : (item.text_value as string),
    });
  }
  return { answers, unmatched };
}

/** 管理画面の概要欄の上限（validators.ts の note と同じ） */
export const NOTE_LIMIT = 2000;

/**
 * 項目マスタに無かった値は、捨てずに概要（note）の後ろに書き足す。
 * 管理者は下書きで中身を全部見られ、項目を作れば次から項目に入る。概要の上限を超える分は数だけ書く。
 */
export function buildNote(note: string | null | undefined, unmatched: ImportItem[]): string | null {
  const head = (note ?? '').trim();
  if (unmatched.length === 0) return head || null;
  const lines = unmatched.map((u) =>
    (u.number_value ?? null) !== null
      ? `・${u.label}：${u.number_value}`
      : `・${u.label}：\n${u.text_value}`
  );
  const title = '【項目が無いため、ここに入れた値】';
  // 「…ほか N件」の行のぶんを空けておく（head は schema で 1000 文字まで）
  const reserve = 40;
  let out = [head, title].filter(Boolean).join('\n\n');
  let written = 0;
  for (const line of lines) {
    if (out.length + 1 + line.length > NOTE_LIMIT - reserve) break;
    out += '\n' + line;
    written++;
  }
  if (written < lines.length) {
    out += `\n…ほか${lines.length - written}件（入りきらないため省略）`;
  }
  return out;
}
