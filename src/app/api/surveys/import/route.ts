import { headers } from 'next/headers';
import { getSupabaseAdmin } from '@/lib/supabase';
import { optionalEnv } from '@/lib/env';
import { jsonError, jsonOk, parseBody, withRoute } from '@/lib/http';
import {
  buildNote,
  importSurveySchema,
  matchItems,
  verifyImportSecret,
} from '@/lib/survey-import';

// POST /api/surveys/import
// line-reserve-app（LINE の予約アプリ）から、入学準備会1回分のアンケートの集計を受け取り、
// 当日アンケート結果の**下書き**を作る（同じ external_key なら下書きを上書き）。
//
// - 書き込み専用。返すのは「作ったか・上書きしたか」と、項目マスタに無かった名前（送り元が送った名前そのもの）だけ
// - 公開は必ずこちらの管理者が下書きを読んでから（/admin/surveys）。公開済みの回は上書きしない
// - 認証は SHIFT_APP_IMPORT_SECRET（Authorization: Bearer）。未設定なら受け口ごと無い扱い（404）
// - **ここだけ Origin を確かめない**（サーバーからの送信には Origin が付かない）。
//   代わりに秘密の値で確かめる。Cookie も使わないので、ブラウザ経由の CSRF は成り立たない
async function postHandler(req: Request) {
  const secret = optionalEnv('SHIFT_APP_IMPORT_SECRET');
  if (!secret) return jsonError('見つかりません', 404, 'NOT_FOUND');

  const h = await headers();
  if (!verifyImportSecret(h.get('authorization'), secret)) {
    return jsonError('認証に失敗しました', 401, 'UNAUTHORIZED');
  }

  const parsed = await parseBody(req, importSurveySchema);
  if (!parsed.ok) return parsed.response;
  const input = parsed.data;

  const supabase = getSupabaseAdmin();
  const [{ data: existing, error: existingError }, { data: questions, error: questionError }] =
    await Promise.all([
      supabase
        .from('surveys')
        .select('id, status')
        .eq('external_key', input.external_key)
        .maybeSingle(),
      supabase.from('survey_questions').select('id, label, answer_type, is_active'),
    ]);
  if (existingError || questionError) {
    return jsonError('取り込みに失敗しました', 500, 'IMPORT_FAILED');
  }
  if (existing && existing.status !== 'draft') {
    return jsonError(
      'この回はすでに公開されています。下書きに戻してから送り直してください',
      409,
      'ALREADY_PUBLISHED'
    );
  }

  const { answers, unmatched } = matchItems(questions ?? [], input.items);
  const now = new Date().toISOString();
  const meta = {
    date: input.date,
    title: input.title,
    note: buildNote(input.note, unmatched),
    respondent_count: input.respondent_count,
    updated_at: now,
  };

  let surveyId: string;
  if (existing) {
    surveyId = existing.id as string;
    // 公開と取り違えないよう、status = draft のときだけ上書きする
    const { data: updated, error } = await supabase
      .from('surveys')
      .update(meta)
      .eq('id', surveyId)
      .eq('status', 'draft')
      .select('id')
      .maybeSingle();
    if (error) return jsonError('取り込みに失敗しました', 500, 'IMPORT_FAILED');
    if (!updated) {
      return jsonError('この回はすでに公開されています', 409, 'ALREADY_PUBLISHED');
    }
    const { error: deleteError } = await supabase
      .from('survey_answers')
      .delete()
      .eq('survey_id', surveyId);
    if (deleteError) return jsonError('取り込みに失敗しました', 500, 'IMPORT_FAILED');
  } else {
    const { data: created, error } = await supabase
      .from('surveys')
      .insert({ ...meta, external_key: input.external_key, status: 'draft', scope: 'all' })
      .select('id')
      .single();
    if (error || !created) {
      // 同時に2回届いたとき（一意制約）。送り直せば上書きになる
      if (error?.code === '23505') {
        return jsonError('同時に送られました。もう一度送ってください', 409, 'CONFLICT');
      }
      return jsonError('取り込みに失敗しました', 500, 'IMPORT_FAILED');
    }
    surveyId = created.id as string;
  }

  if (answers.length > 0) {
    const { error } = await supabase
      .from('survey_answers')
      .insert(answers.map((a) => ({ ...a, survey_id: surveyId, updated_at: now })));
    if (error) return jsonError('値の保存に失敗しました', 500, 'IMPORT_FAILED');
  }

  return jsonOk(
    {
      ok: true,
      created: !existing,
      matched: answers.length,
      unmatched_labels: unmatched.map((u) => u.label),
    },
    existing ? 200 : 201
  );
}

export const POST = withRoute(postHandler);
