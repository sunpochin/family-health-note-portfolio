<!--
檔案用途：定義所有照護資料新增、修改與刪除的 Telegram 通知、隱私邊界與驗收方式。
所在層：docs/features；補充個人通知規格。
主要關聯：personal-notifications.md、ADR-007、ADR-008、care_record_notification_events 與 personal-notification-drain。
-->

# 照護紀錄變更通知

使用者要求：既有血壓通知延伸到所有照護輸入；新增、修改、刪除都通知。

## 來源與去重

| 輸入 | 正規來源 | 注意事項 |
| --- | --- | --- |
| 血壓 | blood_pressure_records | 新增沿用原通知；修改、刪除走變更事件，避免雙送 |
| 體溫、體重、液體平衡 | body_temperature_records、patient_weight_measurement_records、fluid_balance_records | 不監聽舊體重鏡像表 |
| 飲食 | meal_records、meal_record_items | 空餐次殼不通知；品項通知包含餐次與時間；整餐刪除不另送 cascade 品項刪除 |
| 服藥、臨時用藥與評估 | medication_intake_logs、prn_medication_events、prn_medication_daily_assessments | 自動建立的未評估占位不通知；作廢狀態明確顯示 |
| 藥單、停藥及醫囑 | medication_plan_change_logs、medication_hold_rules、medication_hold_events、patient_medication_instructions、patient_medication_appearance_overrides | 藥單新增／調整／停用及批次入口共用權威異動快照，包含同藥名稱／劑型／外觀更正；taken 衍生事件不重複服藥通知；不傳照片位置 |
| 失智照護、時間軸 | dementia_care_records、care_timeline_entries | 藥單異動自動產生的時間軸不重複通知 |
| 到期事項、問診問題 | care_due_reminders、patient_visit_questions | 操作通知與原到期提醒各自保留語意 |
| 檢驗、血糖、胰島素 | patient_lab_results、pet_blood_glucose_records、pet_insulin_records | 包含手動及使用者匯入；不改判讀與醫囑 |
| 食慾、排泄、飲水、皮下輸液 | pet_appetite_records、pet_digestion_records、pet_liquid_intake_records、pet_subcutaneous_fluid_records | 同一正規表支援的對象都涵蓋 |
| 個人健康標準 | patient_bp_standards、patient_anomaly_alert_settings、pet_blood_glucose_target_ranges | 血壓標準舊版本自動關閉不重複通知 |

無實質欄位變更的 UPDATE 不通知。帳號偏好、管理後台、全域藥品目錄不是照護紀錄；不猜測其所屬病人。

## 設計

- 成功的資料交易透過 trigger 建立短期事件，失敗或 rollback 不產生通知。一般來源使用 AFTER；餐點刪除在 BEFORE 保存品項摘要，整筆交易失敗仍全部 rollback。事件只存白名單欄位的 before/after，不複製原始整列、操作人 email 等身分欄位、照片路徑或自由 JSON；使用者筆記本身可能包含個人資料，已納入告知。
- `care_record_notification_events` 只供 service role 讀取；瀏覽器沒有讀寫權限。事件以 patient_id 隔離，24 小時到期後由下一輪成功的 drain 搶單清理；Cron 停擺會延後清理，發布驗收須確認 Cron 實際執行。這是刪除也能通知的短期送達資料，不擴大 ADR-008 的 180 天 audit INSERT 範圍。
- 只捕捉有登入者的操作；系統保留期清除及帳號刪除的 audit bypass 不群發。舊資料不回填。
- 三語政策與健康告知升為 `2026-10-22`，不回填同意。輸入者尚未確認新版時，舊 App 仍可存原紀錄但不建立這類新外送事件；收件人及輸入者的新版同意在送出前再次確認，缺少或撤回就不送。原免費危險血壓路徑不依賴這個新類型的同意查詢。
- 每個事件對每位已綁 Telegram、具明確 care_access 的收件人建立一列 outbox。發送前再查收件人、care_access、綁定及現有 Premium／停權規則；事件 patient_id 必須與 outbox 相同。
- 免費危險血壓通知保持原路徑。新增的例行紀錄變更遵循現有 Premium 條件，不擴大 LINE 產品範圍。
- outbox 保持只存參照，傳送結果沿用 ADR-007：30 分鐘期限、429 有證據未送出才重試、結果不明不盲重送、claim token 防止舊處理者覆寫。
- 共用 Telegram sender 的單次 HTTP 送出與回覆本文合用10秒期限（#1348），由 `AbortSignal.timeout` 取消等待。尚無 HTTP 回應時逾時回 `delivery_unknown`／`provider_network_unknown`；已收到 header 時保留 HTTP 狀態並沿用分類器，2xx 或429的本文讀不到仍屬結果不明，不把它當作可重試的拒絕。drain 依原 claim token 寫終局；綁定 webhook 也共用此期限。
- 通知用收件人最近一次登入 App 的語言（zh/id/en，首次預設 zh），顯示單一語言、對象、操作、時間與資料；修改並列修改前後，刪除顯示刪前內容。長文字明確縮短並提示到 App 查看。
- 完整且帶時區的事件／量測時刻統一轉為 `Asia/Taipei`，並以收件人語言標示台北時間；純日期與純時鐘值不轉換，避免跨錯照護日。
- 若修改只發生在 700 字預覽以後，短期 `after_data._truncated_changes` 只存白名單欄位名稱，通知明示該欄位後段已修改。保留原文長度上限，不以加長外送原文解決相同預覽問題，也不把相同預覽畫成不同前後值。
- 政策更新畫面在確認勾選前，以獨立區塊顯示新外送範圍；政策連結另成一列。Telegram 的三語使用目的同時說明照護紀錄的新增、修改與刪除。
- 新版 drain 使用 claim v3。v2 保留舊三種 kind 範圍，確保 migration 先上而 Edge Function 尚未更新時，舊 drain 不會吃掉新事件。血壓優先權不變。
- v3 以 `v2(0)` 重用既有來源撤回／到期清理，再於同一個 `SKIP LOCKED` 候選集合領取四類通知：血壓優先，其餘按 `COALESCE(next_attempt_at, created_at)`、`id` 排序。舊照護變更不再被每輪較新的提醒插隊，較舊提醒也不會被較新照護變更插隊；每批上限仍限制為 0–100（預設 25），0／負值／NULL 只清理、不領取。

排除先由 v2 領滿舊類別、再把剩餘名額給照護變更：持續提醒流量會讓照護變更在 30 分鐘內完全無法嘗試。也不另設固定類別配額或新 helper；共同排序即可維持非血壓工作間的公平性。持續滿批血壓或總輸入超過處理容量仍可能讓例行通知逾期，不宣稱保證送達。

排除在每個畫面分別呼叫通知：容易漏掉離線同步、RPC、匯入與舊 App。排除把所有 INSERT 加入通用 audit：違反既定保留邊界，且不必要地長期複製健康資料。排除發送時重讀原紀錄：修改與刪除會讓通知失真。

發送期限排除只用 `Promise.race` 停止呼叫端等待：原連線與本文仍可能繼續執行。也不在 header 到達後重新起算期限，避免本文停滯又耗完 worker 的時間；原生 AbortSignal 同時涵蓋兩段。本次不新增重試，不更改既有 sending 稽核列，也不宣稱10秒 sender 期限可保證整批25列、資料庫查詢或 worker 生命週期不會逾時。歷史卡住的精確階段與實收仍須另外核對。

藥單不能直接監聽 `medication_plans`：藥品目錄在 plan UPDATE 前已被覆寫，純名稱／劑型更正會消失。因此使用現行單筆／批次 RPC 的 `medication_plan_change_logs`，同步修正 A 換 B 的舊快照選錯藥與補齊外觀事實。全域目錄整理及不再使用的歷史 RPC 不在現行照護入口範圍。

## 驗收與發布

1. 隔離本機重播 migration 與 SQL 測試：來源 CRUD、rollback、無權操作、跨病人、收件人去重、白名單、系統清除、舊 v2 不搶新 kind。
2. 單元及實際 drain handler 測試：語言、內容、刪除快照、撤權／解除綁定／停權不送、來源 patient 不符不送、既有免費危險級與 429／不明結果語意不退步。
3. 獨立 reviewer 審核，CI 通過後在 staging 用假資料與測試 Telegram 帳號驗證各模組新增／修改／刪除，確認真實 provider 接收及無跨對象通知；不可只用 skipped workflow 或綠燈宣告完成。
4. Production 發布依 AGENTS.md 正式發布規則取得使用者核准；不以本機測試、PR 或 staging 合併代替正式收件驗證。

既有每輪 25 列與 30 分鐘期限仍適用；大量匯入可能超過送達容量，屆時以 outbox 結果與告警處理，不宣稱無限吞吐或保證送達。
