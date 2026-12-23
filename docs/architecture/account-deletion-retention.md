<!--
檔案用途：定義刪除操作人帳號與保留病人健康紀錄的邊界、匿名化例外及競態驗證（#1275）。
所在層：docs/architecture；現行資料層合約，健康平台匯入仍依產品文件的前置閘門。
主要關聯：auth-and-rls.md、data-model.md、audit-coverage-design.md §6.4、../product/health-platform-integration.md D10、supabase/tests/account-deletion-retention.sql。
-->

# 刪帳號與病人紀錄保留

`20261013170637_preserve_patient_records_on_account_deletion.sql` 修改 `delete_user_account()`：操作人離開不代表病人資料也應刪除。既有血壓、體溫、體液、檢驗值、體重及其他照護／用藥紀錄保留原 `patient_id`、數值、時間、來源與狀態；只匿名化資料庫能以可信 UID 確認作者的四個 email 欄位。無法證明歸屬的舊署名保留原樣，避免重用信箱或可修改欄位把另一位照護者的紀錄誤認成刪帳者。其他照護者仍由原有 `care_access` 決定能否讀寫。

RPC 現為 `delete_user_account(p_displayed_disclosure_version text DEFAULT NULL)`，只接受畫面實際顯示的 `2026-10-15` 刪帳說明版本。舊零參數 overload 移除；未帶參數、NULL、過期或未知版本在任何鎖定／改寫前以 `account_deletion_disclosure_required`（SQLSTATE `22023`）拒絕。這個版本由刪帳畫面的獨立常數提交，不以先前的一般條款或健康資料同意紀錄代替。migration 先上線時，仍承諾刪除全部資料的舊 PWA／原生殼因此不能執行新保留行為；使用者須先看到新版說明再自行確認。

與照護通知（#1336）的 `2026-10-22` 政策整合時，`20261025000000_reconcile_retention_and_notification_consent.sql` 將 privacy／health 升為 `2026-10-25`，兩份三語告知同時呈現在接受畫面；terms、付款 helper 與獨立刪帳說明仍是 `2026-10-15`。不沿用 `10-22`，因為已接受通知告知的人還沒接受本 PR 的保存邊界；也不改寫已上線的通知 migration。新 helper 合併兩邊的歷史版本並按 `10-15 → 10-22 → 10-25` 排序，不回填同意或付款證據。通知同意門檻仍是 `10-22`：只接受保存告知的人不能因此取得外送同意，已接受通知者也不會因新增保存告知而被取消原通知同意。SQL 回歸同時驗證兩種舊客戶端不降版、一般政策不代簽健康同意，及代理人身分不變。

## 範圍與身分依據

- 匿名化清單只包括由資料庫寫入且不可由 client 改寫的 `medication_plan_change_logs.actor_user_id`、PRN 用藥事件 `recorded_by_user_id`、PRN 每日評估 `assessed_by_user_id`；`voided_by_user_id` 只在事件已是 `voided` 時採用，因為 active 列可預填未發生的作廢人。
- 不以 email、可修改 UID 或登入者目前信箱推斷作者。特別是血壓 `recorded_by_user_id` 可由具照護權限的 client 更新，`patient_visit_questions.created_by_user_id` 也不是不可變作者憑據，因此兩表的署名 email 都保留；刪除 auth 帳號時血壓 UID 仍由原 FK 清成 NULL，但不改 email。只有登入帳號／設定清理使用已驗證信箱候選，而且先排除其他 UID 在 `care_access.profile_email` 的明確引用。
- 匿名值為 `deleted-account+md5(record-id)@anonymous.invalid`；每病人一列且無 `id` 的紀錄使用 `patient_id`。這是既有紀錄鍵的匿名標記，不取自原 email 或 actor UID。不同健康列仍有不同標記，保留 legacy 體重與無 plan 服藥紀錄原有唯一鍵及 `ON CONFLICT` 契約。
- 只匿名化三張表的四個可信 actor email 欄位；不遞迴改寫自由筆記或 JSON 歷史快照。`record_change_logs` 等不可變稽核的 dangling UID、既有付款／同意證據與已接受邀請沿用各自保存政策；本功能不是全資料庫 PII 抹除器。
- 帳號設定、本人授權與登入帳號依既有流程移除；未接受邀請刪除，付款人訂閱請求取消。既有裝置／通知绑定依 auth FK 清除。尚未建立的 `health_platform_device_bindings` 仍須由健康平台 I1 實作撤銷與回歸測試，本 migration 不建立匯入功能。
- 刪除 auth 帳號前，先撤銷所有 `created_by_user_id` 等於本人的未撤銷分享連結。保留 token hash、來源 email、同意及存取歷史；UID 照既有外鍵清為 NULL。否則舊讀取函式會把 SET NULL 誤認成 legacy email 身分，讓同地址另一 UID 的分享能力延續原 token。不同非 NULL UID 的連結不因同 email 被撤銷，已撤銷連結也不重寫時間。

## 不可變欄位的窄例外

`account_deletion_context` 只在 RPC 同一筆交易存在，以交易 ID＋actor UID 為鍵，不保存 email；成功前刪除、失敗一併回滾。表有 RLS 且撤回所有 API role 權限。只靠可偽造 GUC 或 `current_user` 不足：原有一些 trigger 本身就是 `SECURITY DEFINER`。

`is_account_deletion_anonymization()` 必須同時確認可信 context、正確 actor、非 NULL 且相符的資料庫可信 UID、精確匿名標記，以及除白名單 email 欄位以外的完整 OLD／NEW 相同。缺 UID 或 UID 欄位數量不符就 fail closed。通過才可略過原有署名不可變檢查、PRN 欄位重寫與用藥 hold 判定。任何數值、時間、UID、病人、來源或狀態混改仍走原本守門。

匿名化期間略過一般健康列 audit；既有 audit 保持原樣。撤銷授權前恢復 audit，以 `user` 和 `actor_source = delete_user_account` 如實記錄撤權。最後恢復呼叫前的 GUC。

## 同時寫入與原子性

刪帳的第一把鎖是 `account_deletion:<uid>` 的交易級排他 advisory lock；健康寫入持共享鎖直到交易結束。已在進行的寫入先完成，刪除再掃描；刪除開始後的新寫入用 try-lock 立即拋 `55P03`，整筆回滾。這是刻意的失敗回報，呼叫端不得當作成功。

舊藥單 RPC 可能先拿 plan／patient 鎖，因此共享鎖不能改為等待；否則刪帳持 actor 鎖等健康列、寫入持健康列等 actor，會死鎖。寫入接著用 `auth.users FOR KEY SHARE NOWAIT` 確認帳號仍存在；已刪帳號的舊 JWT 不能再寫入。刪帳最初只讀 auth 列，不先 `FOR UPDATE`，保留付款流程既有的「家庭訂閱鎖 → auth FK」順序。

任何尾端失敗都回滾匿名化、撤權與 context，沒有部分成功。migration 只改 schema／function／trigger，不在套用時刪除帳號或改寫既有健康資料；第一次實際呼叫刪帳 RPC 才套用新行為。匿名化不可還原原 email，不應藉回滾程式把病人紀錄恢復成刪除行為。

判斷 email 歧義前，先按穩定順序對現有同信箱 `profiles` 與 `care_access` 列取 `FOR UPDATE NOWAIT`。profile 鎖阻擋新引用的 FK `KEY SHARE`，授權列鎖保護判斷依據；遇到在途異動立即失敗回滾，避免 child／parent 相反鎖序死鎖。清除本人 UID 授權後，只刪沒有任何剩餘引用的 profile。拒絕直接刪 profile 再讓 CASCADE 撤權，也不把他人快照自動改成另一地址：兩者都會把信箱重用誤當成身分或授權轉移。

分享連結掃描前另取 `auth.users FOR UPDATE NOWAIT`，位置在所有家庭訂閱鎖／更新之後，以維持訂閱鎖 → auth 的既有順序。尚未提交的分享建立交易持有 auth FK `KEY SHARE` 時，刪帳立即失敗回滾；一旦刪帳持鎖，新連結不能插入並漏過撤銷掃描。只先掃描分享列、最後才刪 auth 並不足夠：在途 INSERT 可先漏過掃描，再被 FK 清掉 UID 而重新落入 email fallback。

刪帳最初在同一個 SELECT 保存 email 與 `auth.users.xmin`；尾端取得 auth 列鎖後比對版本，列消失或版本變動均以 `40001` 整筆回滾。這也涵蓋 email 改走再改回的 ABA；只重比 email 會漏掉中途地址交接。`xmin` 只作同一 RPC 內的短期樂觀驗證，不作持久身分（[PostgreSQL 系統欄位](https://www.postgresql.org/docs/17/ddl-system-columns.html)）。Auth metadata 更新同樣要求重試；不能為了少一次重試提前持 auth 鎖，否則會反轉訂閱鎖序。

血壓署名不納入匿名化，因其 UID 可由有照護權限的 client 修改；trigger 只容許同交易 auth FK 清空本人 UID，並要求其餘欄位完全相同。藥單鎖的精確署名例外仍只用於可信 UID 綁定欄位。否則另一照護者先持 plan row 再請 patient lock，刪帳反向等待即會死鎖；FK UID 清理若不走窄例外仍會在另一鎖序重現。

## 驗證

`supabase/tests/account-deletion-retention.sql` 在可回滾 fixture 中比對 27 張表的完整 payload，包含可信 UID 的正向匿名化、可變 BP／回診問題作者欄位、active PRN 假 voider、已作廢 PRN 作者、手動／模擬平台來源、canonical 較 legacy 新、hold、不可變 audit、不同 UID 同 email、可修改 profile 假別名、兩位操作人同日 legacy 紀錄、尾端失敗回滾與剩餘照護者／無關帳號 RLS。CI 在原有 migration replay job 一併執行。核心照護授權、每一條 auth FK、邀請與付款案例繼續由 `rls-authorization.sql` 覆蓋。

HealthKit／Health Connect 來源 fixture 只驗證保留合約不依 source 刪資料；不代表平台端綁定、實機匯入或 staging 驗收已完成。

獨立信箱重用 fixture 同時涵蓋登入同步的唯一鍵衝突、舊 JWT、現用信箱被其他 UID 引用、不能驗證歸屬的病人署名保留、本人舊信箱授權撤銷、他人授權與設定保留、稽核不偽造撤權，以及剩餘照護者實際通過 RLS 讀寫。

同一 fixture 也驗證舊／錯誤說明版本的零副作用拒絕、匿名角色無 RPC 權限、正確版本成功，以及本人 v1／v2 分享的兌換與已發 session 摘要都拒絕、另一 UID 同信箱連結仍有效、分享證據保留、尾端失敗讓分享撤銷整筆回滾。

`tests/integration/accountDeletionConcurrency.test.ts` 在同一隔離 replay 容器用多條真實 PostgreSQL 連線，驗證舊 JWT email 被重用後 B 對 Q 的新紀錄不會被 A 匿名化、信箱交接／ABA 回滾、跨照護者 plan-row-first／patient-lock-first 兩種順序，以及混改臨床值、無 context 清 UID、本人 context 清他人 UID、藥單匿名化混改 active 均不能略過 patient lock。`db:replay` 與 migration CI 均執行，未提供 replay- 容器即拒絕。Auth 交接由本機 postgres 模擬已驗證狀態；plan-row-first 預持 SECURITY DEFINER RPC 內部同一列鎖，再呼叫實際 authenticated RPC，不代表 client 可直接鎖該列。這些是資料庫回歸證據，尚非 hosted Auth／staging／原生裝置驗收。

資料庫測試從 `tests/integration` 目錄啟動，讀取該目錄的 `bunfig.toml`，避免根目錄 React preload 在無前端依賴的 migration job 提前失敗；CI 使用 `.bun-version`，確保 `--isolate` 真正生效。未為資料庫測試安裝整套應用依賴。

`supabase/setup-cli` 會內部安裝其自用 Bun 1.3.10；因此 repo Bun setup 必須在它之後，並在 migration 前核對 active version，避免先裝 1.4.2 又被降版。此順序以 CI step log 的版本變更確認，不依賴 setup step 曾顯示成功。
