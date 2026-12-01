// line-reserve-app からのアンケート集計の取り込み（src/lib/survey-import.ts）の回帰テスト。
//
//   npm run test:survey-import      （npm test でほかのテストと一緒に走る）
//
// なぜこれがあるのか:
//   受け口（POST /api/surveys/import）は外のアプリから呼ばれ、Origin の確認が使えない。
//   秘密の値の照合・入力の確かめ・項目への振り分けを、DB に触らずここで固定する。
//
// 読み込み方は test-shift-logic.mjs と同じ（esbuild でその場でバンドル）。

import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function load(entry) {
  const result = await build({
    entryPoints: [resolve(root, entry)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    tsconfig: resolve(root, 'tsconfig.json'),
    write: false,
  });
  const code = result.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

const { verifyImportSecret, importSurveySchema, matchItems, buildNote, NOTE_LIMIT } =
  await load('src/lib/survey-import.ts');

let failed = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    console.log(`  OK   ${label}`);
  } else {
    failed++;
    console.log(`  NG   ${label}\n       期待: ${e}\n       実際: ${a}`);
  }
}

// ===== 秘密の値 ==============================================================
console.log('\n■ 秘密の値（verifyImportSecret）');
const SECRET = 'test-secret-0123456789';
check('正しい値', verifyImportSecret(`Bearer ${SECRET}`, SECRET), true);
check('違う値', verifyImportSecret('Bearer wrong', SECRET), false);
check('長さが違う値', verifyImportSecret(`Bearer ${SECRET}x`, SECRET), false);
check('Bearer が無い', verifyImportSecret(SECRET, SECRET), false);
check('ヘッダが無い', verifyImportSecret(null, SECRET), false);
check('こちらの値が空なら必ず通さない', verifyImportSecret('Bearer ', ''), false);

// ===== 入力の確かめ ==========================================================
console.log('\n■ 入力（importSurveySchema）');
const base = {
  external_key: 'line-reserve:0f2b-aa:9c1d-bb',
  date: '2026-12-05',
  title: '入学準備会アンケート（ナイトタイム 12/5）',
  respondent_count: 12,
  items: [
    { label: '満足度（平均）', number_value: 4.25 },
    { label: '感想', text_value: '・分かりやすかった' },
  ],
};
check('正しい形', importSurveySchema.safeParse(base).success, true);
check('external_key に記号', importSurveySchema.safeParse({ ...base, external_key: 'a b/../c' }).success, false);
check('値の無い項目', importSurveySchema.safeParse({ ...base, items: [{ label: 'x' }] }).success, false);
check('項目が多すぎる', importSurveySchema.safeParse({ ...base, items: Array(201).fill({ label: 'x', number_value: 1 }) }).success, false);
check('記述が長すぎる', importSurveySchema.safeParse({ ...base, items: [{ label: 'x', text_value: 'あ'.repeat(2001) }] }).success, false);
check('回答数が負', importSurveySchema.safeParse({ ...base, respondent_count: -1 }).success, false);
check('日付の形が違う', importSurveySchema.safeParse({ ...base, date: '12/5' }).success, false);

// ===== 項目への振り分け ======================================================
console.log('\n■ 項目への振り分け（matchItems）');
const master = [
  { id: 'q1', label: '満足度（平均）', answer_type: 'number', is_active: true },
  { id: 'q2', label: '感想', answer_type: 'text', is_active: true },
  { id: 'q3', label: '古い項目', answer_type: 'number', is_active: false },
  { id: 'q4', label: '参加しましたか：はい', answer_type: 'text', is_active: true },
];
const r = matchItems(master, [
  { label: '満足度（平均）', number_value: 4.25 },
  { label: ' 感想 ', text_value: '・よかった' },
  { label: '古い項目', number_value: 3 }, // アーカイブ済みには入れない
  { label: '参加しましたか：はい', number_value: 10 }, // 種類が違う
  { label: '無い項目', number_value: 1 },
  { label: '満足度（平均）', number_value: 1 }, // 2回目
]);
check('入った値', r.answers, [
  { question_id: 'q1', number_value: 4.25, text_value: null },
  { question_id: 'q2', number_value: null, text_value: '・よかった' },
]);
check('入らなかった名前', r.unmatched.map((u) => u.label), ['古い項目', '参加しましたか：はい', '無い項目', '満足度（平均）']);

// ===== 概要への書き足し ======================================================
console.log('\n■ 概要（buildNote）');
check('入らなかったものが無ければそのまま', buildNote('総評', []), '総評');
check('空なら null', buildNote('  ', []), null);
check(
  '入らなかったものを書き足す',
  buildNote('', [{ label: '無い項目', number_value: 1 }, { label: '感想2', text_value: '・a' }]),
  '【項目が無いため、ここに入れた値】\n・無い項目：1\n・感想2：\n・a'
);
const many = Array.from({ length: 100 }, (_, i) => ({ label: `項目${i}`, text_value: 'あ'.repeat(50) }));
const long = buildNote('総評', many);
check('上限を超えない', long.length <= NOTE_LIMIT, true);
check('省略した数を書く', /…ほか\d+件（入りきらないため省略）$/.test(long), true);

console.log(failed === 0 ? '\nすべて OK' : `\n${failed} 件 NG`);
process.exit(failed === 0 ? 0 : 1);
