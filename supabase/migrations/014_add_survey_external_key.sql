-- =====================
-- line-reserve-app からのアンケート集計の取り込み（下書き）
-- =====================
-- line-reserve-app（LINE の予約アプリ）の管理画面で［adviser-shift-app に送る］を押すと、
-- 入学準備会1回分の集計が POST /api/surveys/import に届き、surveys に下書きとして入る。
--
-- external_key: 送り元の「どのアンケートの、どの回か」を表す値（例 line-reserve:<アンケートID>:<枠ID>）。
--   同じ回を送り直したとき、下書きが2つにならず上書きされるように一意にする。
--   管理画面から手で作った回は NULL のまま（NULL どうしは重複にならない）。
--
-- 適用順: このファイルを先に流してから、コードを反映する（列が無いと取り込みが失敗するだけで、
-- ほかの画面には影響しない）。

ALTER TABLE surveys ADD COLUMN IF NOT EXISTS external_key TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'surveys_external_key_key'
  ) THEN
    ALTER TABLE surveys ADD CONSTRAINT surveys_external_key_key UNIQUE (external_key);
  END IF;
END $$;

-- 確認: SELECT column_name FROM information_schema.columns WHERE table_name = 'surveys' AND column_name = 'external_key';
