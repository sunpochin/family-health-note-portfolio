<!--
檔案用途：記錄大便黑血觀察模組的行為、資料隔離與驗證邊界。
所在層：docs/features；提供實作與審查可共用的功能契約。
主要關聯：DailyCarePage、DailyCareDisplaySettings、src/lib/stoolBlood.ts、stool_blood_records。
-->
# 大便是否有黑血

「每日照護顯示」新增 `stoolBlood`，自動範本僅供人類，預設關閉；開啟後出現獨立頁籤。它是尚無趨勢與門診報表的實驗模組，沿用既有標示。所有文字同時提供 zh／id／en。

每次觀察必選有（`yes`）、沒有（`no`）、不確定（`uncertain`）；預設不選，未觀察可明確記為不確定。每筆保存台北觀察時間、最多 240 字的選填備註。頁面顯示最近 30 筆，可確認後刪除錯誤紀錄再重記。它只記錄照護者的觀察，不從顏色、排便次數或糞便評分推論診斷，不提供健康警報。

## 資料與決策

- 新表 `stool_blood_records` 每次觀察一筆，以 `(patient_id, occurred_at DESC)` 索引。沒有觀察答案的列不合法；不以 boolean 的預設 false 假造「沒有」。不沿用消化健康的每日單列，避免同一天不同觀察互相覆寫。
- 查詢、刪除、顯示開關和 Demo 都依 patient_id 隔離。正式資料只透過 caller-scoped Supabase；RLS 每次檢查 `care_access.user_id = auth.uid()` 及相符 patient_id。寫入另需 can_record 且 recorded_by 等於 JWT email；recorded_by 是操作署名，不是病人身分。
- authenticated 只有 SELECT／INSERT／DELETE；沒有 UPDATE，也不授予 anon／PUBLIC。修正以刪除重記完成，避免為初版新增任意改綁病人的更新路徑。仍掛既有 forbid_patient_id_change、account_deletion_actor_lock 與 180 天刪除稽核，保留既有健康資料生命週期。
- 刪帳號仍保留病人的健康紀錄；email-only 歷史署名沿用既有保守保留契約，本次不改 delete_user_account。新資料不自動加入分享、匯出或 Telegram 通知白名單。
- 顯示開關 `show_stool_blood` 預設 false，加入「至少開一項」CHECK；只開此模組也能保存。migration 不回填觀察、不改任何既有 care_access。
- DailyCarePage 用 patientId 作 React key；換人立刻丟棄草稿及訊息，在途讀寫不得回寫已卸載的畫面。讀取與儲存狀態分開，讀取可重試；保存失敗保留草稿，資料庫已確認 INSERT 成功後即使刷新失敗也保留成功提示，避免重複送出。
- 分頁實際打開時更新尚未編輯的觀察時間，保留已開始的草稿及手動補登時間；成功／錯誤提示也隨目前語言更新。唯讀照護者可看紀錄、不能送出或刪除；DELETE 必須回傳已刪除的列，避免 RLS 零筆刪除被誤報成功。
- Demo 使用既有 demo-state.v3 的 stoolBloodRecords，不建立另一個儲存系統；localStorage 寫入被拒絕時回報失敗，不假報成功。

## 驗證

`tests/unit/stoolBlood.test.ts` 驗證三態、病人分區、台北日期解析、儲存失敗及刪除零列不得假報成功；`tests/unit/stoolBloodPage.test.ts` 驗證表單三語、未選不送出、重試、保存失敗保留與舊病人慢回應。瀏覽器檢查另記於 PR 證據。`supabase/tests/stool-blood.sql` 用虛構 JWT／authenticated 角色驗證讀寫、唯讀、跨病人、偽造署名、撤權、刪除稽核及只開新模組。搭配既有 rls-authorization.sql 驗核心照護授權矩陣。測試資料不代表正式帳號或實機驗收。
