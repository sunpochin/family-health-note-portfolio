<!--
檔案用途：整理藥品目錄、病人藥單、服藥紀錄與管理後台的現行設計。
所在層：docs/features；供 medication feature、TFDA sync 與藥單 RLS 修改使用。
主要關聯：src/features/medication、src/lib/medication/medications.ts、medicationCatalog.ts 與 data-model。
-->

# 服藥 / Medication

眼藥水／皮膚外用藥的二至三步實際使用倒數、跨裝置來源對帳及到時個人通知見 [用藥順序與間隔](./medication-sequences.md)（#1335）。

血壓條件用藥的醫囑版本、當日整顆藥暫停、隔日重測、補記／更正與資料庫防線見 [血壓當日暫停契約](./medication-blood-pressure-hold.md)（#1258）。兩者交界處已修正（P1-5）：`guard_medication_hold_intake()` 僅依目前生效且 `enabled = true` 的規則、涵蓋當下或紀錄時間的未解除暫停事件與既有 `hold_event_id` 紀錄把關，已停用的暫停規則不再誤擋用藥順序或一般打卡；若確有啟用中規則或未解除暫停，`record_medication_sequence_step()` 仍由資料庫阻擋且不偽造 `hold_event_id`，前端改以可恢復的 `hold_required` 狀態引導照護者回藥卡完成確認，不會永久卡死在 `review`；`guard_medication_hold_intake()` 的判斷時間 `v_now` 在取得病人暫停鎖之後才以 `clock_timestamp()` 取樣，避免等待並行 `save_medication_hold_rule` 期間新生效的規則被排除而遭繞過，並於條件藥卡完成確認或更正後立即通知順序區塊刷新。

## 產品邊界

服藥頁是每日照護工作區，不把尚未確認的醫囑猜成固定時段。固定藥按 plan 逐顆勾選；PRN 不計入固定時段完成判斷。完成卡只在當下成功操作後顯示，重新載入或切換病人不重播舊提示。

### 還原病人專屬藥品外觀（#1344）

`readMedicationAdminData` 回傳的 `selectedMedication` 已合併病人專屬外觀，不能用它還原共用原值。`useMedicationAppearanceOverride` 開啟時另以既有 RLS 讀取共用目錄的顏色、形狀、照片與備註；有覆蓋時整組使用覆蓋（包含 null），沒有覆蓋才使用共用列。還原依序清除指定 `patient_id`／`medication_id` 的覆蓋、重讀目前共用四欄並等待父層清單刷新，再更新仍開啟的表單與成功提示。共用目錄僅讀取，不改醫囑、藥量、RLS 或 schema。

讀取或還原尚未完成時，hook 本身會擋下送出與重複還原；清除失敗與「已清除但刷新失敗」分別顯示三語訊息，失敗後必須收合、重新開啟並讀取成功才恢復操作。病人／藥品／面板開關改變或卸載後，舊請求不得回填欄位或送出舊事件；父層快照也綁定病人，只接受目前對象的最新讀取回應，防止延遲刷新把前一人的覆蓋重新帶入。

原本因為既有覆蓋而走病人專屬路徑的面板，在本次開啟期間維持該路徑，避免清除瞬間露出舊共用修正欄位。未核對且已無覆蓋的藥若在收合、重開後恢復既有 direct 路徑，`ExistingPlanForm` 只在這次讀取成功後預填一次共用顏色、形狀與照片；正常刷新不覆蓋正在輸入的草稿。這同時處理還原成功與已清除但刷新失敗之後的重開流程。

未採用「只把 selectedMedication 加進預填 effect 依賴」：它既可能還是合併值，也會在一般父層刷新時覆蓋尚未儲存的草稿；也未採用清空四欄當作還原，因為共用照片與備註可能有值。回歸測試 `medicationAppearanceRestoreFlow.test.ts` 實際執行 `useMedicationAdminForm` → `ExistingPlanForm` → 外觀 hook 與合併資料層，只在 Supabase 邊界提供合成資料，涵蓋 A→B→還原、延遲刷新、各階段失敗與切換對象。本機測試不取代 staging 畫面驗收；合併後仍須依 Issue #1344 的合成個案重播並確認藥卡、開啟中的表單及覆蓋列，共用目錄保持不變。

### PRN 使用事件與每日狀態

PRN 顯示在固定藥之外的獨立區塊，不產生黃色「尚未服用」卡，也不影響固定藥進度或餐次完成。每次按「記錄使用」都建立一筆 `prn_medication_events`，保存實際使用時間、台北 04:00 `care_date`、實際量、原因／症狀、效果狀態、備註與記錄人；同日可有多筆，不使用 routine 的 `dose_number`。

畫面上的使用次數、最後時間與 `used` 狀態由 active events 計算。沒有事件只表示 `not_assessed`，不等於今天不需要；照護者必須明確標記 `not_needed` 才會顯示「今天未需要」。系統不推導再次使用時間、最大劑量或醫療建議，表單會提醒核對藥袋／醫囑。

每筆事件以 client 產生的 UUID 做冪等鍵，網路重試只回讀原事件。更正流程是輸入原因將原事件作廢，保留作廢時間、操作者與原因；若需要正確資料，再建立另一筆事件，不直接刪除或覆寫原始事實。Demo 沿用相同語意但只寫入 localStorage；PRN 事件不自動建立 `care_timeline_entries`，避免把每次使用淹沒交接時間線。

既有 `as_needed = true` 的 plan 安全搬遷時只由新 adapter 分區讀取，不把未知歷史使用回填成事件，也不改寫原有 schedule slot、routine intake history 或 plan id。migration 尚未進入預覽環境時，routine 讀取仍可工作；PRN 寫入前仍需先套用 `20260812020000_create_prn_medication_events.sql`。

## 照護日邊界

每日服藥的「今天」固定採 `Asia/Taipei` 04:00–隔日 04:00 的照護日。凌晨 00:00–03:59 的睡前藥仍保留 `taken_at` 真實時間，但會歸在前一個照護日；05:00 起床則已屬新照護日。這是照護工作區的分組規則，不是醫囑、提醒時間或醫療上的服藥建議。

`medication_intake_logs.care_date` 是每日卡片、查詢與跨裝置去重的 canonical 欄位；`taken_on` 保留既有日曆日相容性，`taken_at` 永遠是稽核用的實際時間。結構化藥單與舊版單顆藥各自以照護日建立唯一鍵，避免 02:00 重新繞過去重。資料庫 trigger 會依 `taken_at` 重算 `care_date`，避免舊版 PWA 或手動請求送入錯誤日期。歷史衝突在 migration 期間會停止並要求人工判斷，不靜默刪除或合併服藥紀錄。

## 離線打卡佇列

補送競態與逾時（PR #1271）：服藥佇列只在本機同一劑仍等於這次送出的快照時清除；另一分頁在請求途中改成撤回或重新打卡的版本會留下來，由下一輪按原本規則補送。這個比較由服藥 adapter 提供，共用佇列預設行為不變，血壓補上 `notified` 旗標後仍正常完成清理。刻意不只廣播「正在送」來阻擋撤回：未更新的分頁或延遲訊號仍可能寫入撤回，完成清理本身保留新意圖才能避免遺失。

每劑補送的 INSERT、唯一鍵衝突後的 GET、撤回 DELETE 與必要的受控事實回讀，共用同一個 AbortSignal 與 15 秒 deadline（`MEDICATION_QUEUE_REQUEST_TIMEOUT_MS = 15_000`），回讀不重新計時；換帳號或 provider 卸載會立即中止並釋放 Web Lock。中止不代表伺服器一定沒寫入，原劑次／撤回標記留在原病人與帳號桶，下次靠既有唯一鍵與精確撤回條件重試。這不涵蓋一般直接 foreground 打卡，差異見[平台文件的補送與前景寫入邊界](../platform/pwa-and-offline.md#pending-queue-自動-flush血壓服藥打卡)。拒絕結果立即更新對應病人的同步錯誤，成功也立即清除該病人舊錯誤，不等待後續病人的請求；同輪同病人已有失敗時，後面的成功不會掩蓋它。

服藥打卡遇到連線中斷、408／429 或暫時性 5xx 時，這一劑不再只顯示「同步失敗」要看護重按，而是先存進這支手機的離線佇列；權限與資料錯誤不進佇列，因為重送也不會成功；本機儲存寫不進去時照舊顯示錯誤，不假裝已記錄。登入並完成必要同意後，`MedicationQueueProvider` 常駐於 App 殼層（也包住邀請等待畫面、設定精靈與帳號設定畫面），因此恢復連線、回前景、iOS bfcache 還原或原生殼回前景時，不必先打開服藥區段就會自動補送（issue #1228；觸發器仍與血壓共用 `src/hooks/usePendingWriteFlush.ts`）。

跟血壓佇列最大的不同是去重：血壓兩次量測就是兩筆，服藥同一劑同一個照護日只能一筆。所以佇列項目的 id 不是隨機 UUID，而是劑次本身 `(patient_id, plan_id, care_date, dose_number)`，與既有唯一索引 `idx_medication_intake_logs_patient_plan_care_date_unique` 同一組欄位，不需要新的 migration 或 `client_request_id` 欄位。同一劑重複入列保留第一次（藥是在第一次按下時吃的）。真正的去重仍以資料庫為準：兩台手機各自離線打卡時前端看不到對方，補送撞到唯一鍵就讀回已存在的那筆（server-wins）。

- **服藥時間**：`taken_at` 是按下去那一刻，補送沿用同一個時間。資料庫 trigger 依 `taken_at` 重算 `care_date`，所以 03:50 打卡、幾小時後才送出的那一劑仍歸在前一個照護日。
- **自己還是別人**：補送讀回的那筆若帳號與 `taken_at` 都相同，就是自己上一次「其實已寫入、只是回應遺失」的請求，不提示；否則是別的裝置或家人先記錄，狀態列會說明「已由其他裝置或家人先記錄，畫面以先記錄的時間為準」，避免看護以為打卡不見了而再給一次藥。不做合併 UI。
- **畫面**：待同步的劑次算作已服用（進度、完成提示都算），藥卡改虛線框並標「待同步・點擊取消」；頁面顯示與血壓共用的 `PendingSyncStatus`「N 筆紀錄等待同步」。讀取當天紀錄後會與佇列對帳，伺服器已有的劑次直接移出佇列，同一劑永遠只顯示伺服器那筆，不會算兩次。
- **撤回**：離線時按錯可以撤回，藥卡立刻回到「尚未服用」。佇列裡那筆不是直接刪掉，而是改成撤回標記：排進佇列的原因可能是「伺服器其實已寫入、只是回應遺失」，只刪本機會讓伺服器留著「已服用」、真的漏服也不會被發現。撤回標記連線後刪掉伺服器上「自己那次打卡」寫入的那筆（帳號＋`taken_at` 都要對得上，別的裝置或家人記錄的同一劑不會被誤刪；沒有就刪到 0 列）；送達前畫面先把自己那筆藏起來。撤回後又重新打卡，須先持久替換成完整待送意圖，流程與失敗保護統一見下方「撤回與重新打卡共用鎖」；補送時若伺服器已有該劑，仍以伺服器紀錄為準。正在送出的那一劑例外：結果回來前無法確定伺服器有沒有收到，藥卡與確認鍵都先停用並顯示原因。確認視窗開著時那一劑剛好補送完成，視窗會自動關掉，不拿舊的確認去刪伺服器上（可能是別人記錄）的那筆。
- **讀取與補送同時發生**：讀取當天紀錄要依序打好幾個請求；這段期間完成的補送／撤回會在讀取完成時重新套上去，不會被可能較舊的讀取結果蓋掉而讓藥卡顯示成沒吃。
- **分區與補送範圍**：storage key 依病人與帳號分區。每輪會補送此登入帳號在本機佇列中的所有病人，畫面上這位優先；每筆寫入仍帶自己的 `patient_id`，並由既有 RLS 驗證。登入者若在某筆請求等待期間登出、切換帳號或讓 App 殼層卸載佇列 provider，會立即中止正在等待的補送請求，舊輪次不再送下一劑，避免新 session 接手送出舊帳號的打卡或撤回。畫面只讀取目前病人的待同步劑次與錯誤／衝突提示，補送結果也只併進目前畫面的病人與照護日；按「現在同步」會啟動同一個帳號範圍的補送。
- **常駐與跨分頁**：App 殼層的協調器才註冊自動補送觸發器；服藥頁 hook 只從 context 讀狀態並提供打卡操作。Web Locks 讓同一輪只由一個分頁執行；每筆補送成功後立即更新殼層與目前畫面，因此後續病人的請求即使停住，已完成的劑次也不會留在畫面。另一分頁移除目前病人的佇列項目時，storage 事件會讓掛著的服藥畫面重讀伺服器，保留 server-wins 的實際記錄與操作者時間；server-wins 衝突數量及其關閉狀態則透過依登入帳號過濾的 BroadcastChannel 同步，受限環境退回短暫 storage 訊號。跨分頁提示帶穩定劑次 id 去重，避免一個分頁對帳、另一個分頁補送時把同一衝突算兩次。提示只在分頁間傳遞、不另存成永久佇列，避免下次開啟時出現已過期的衝突提醒。
- **撤回與重新打卡共用鎖**：`useMedicationPendingDoses.prepareRecheck` 在與補送共用的 Web Lock 內，把撤回原子持久替換成完整的待送打卡意圖；不先清空再做 foreground POST，因為別頁若在 POST 完成前讀到空日資料，就會誤以為這一劑可再次給藥。替換成功後畫面維持已服用待同步，釋放鎖才主動交由殼層重試，確保 true→true 的 pending 狀態不沿用長退避。另一頁尚在 DELETE、鎖不支援／被拒絕或 storage 寫入失敗時保留標記並提示，頁面不繼續 foreground POST，也不宣稱重新打卡成功；一般冪等補送仍保留不支援 Web Locks 時的 single-flight 降級。頁面等待前停用重按，回來後確認帳號與病人／照護日。
- **受控事實的舊標記清理**：條件用藥 taken／correction RPC 成功後立即重讀已確認事實，將捕捉到的舊撤回交給常駐殼層等 Web Lock；服藥頁卸載不會丟掉清理工作。只移除仍與捕捉快照相同的標記，不影響等待期間的新撤回／打卡；帳號世代改變則停止舊工作。storage 失敗的清理保留在當次登入的殼層，背景／手動重試先接手清理，再送一般佇列，不能讓 hold guard 永久拒絕舊 DELETE。清理警示與日讀取分離，明確說明事實已儲存、本機標記待清理；讀取成功不抹掉警示，成功清理才消除。若 storage 失敗後整個 App 重開，記憶中的工作已遺失：只有 DELETE 回傳精確 `P0001 / medication_hold_confirmation_required` 時，才用同一 abort／15 秒 deadline 回讀符合原病人、plan、照護日、劑次、操作者與實際時間、且有非空 `hold_event_id` 的 intake；此欄位由既有資料庫 guard 與不可直寫的 taken event 同交易驗證。成功恢復回傳的是已服用事實，提示取消未生效、須走「更正」並填原因；不能回傳撤回成功。空資料、範圍不符、沒有受控事件、權限／網路／中止錯誤都保留標記。若清理再次失敗，恢復證明由殼層保留，下次只清本機、不重送 DELETE；只要仍是同一舊快照，就直接把受控事實投影成已服用，不讓撤回把它藏掉，也不等待藥單 holdContext 刷新。新意圖仍由快照比較保護，畫面按帳號／病人／照護日隔離。之後本頁清理成功時先交棒實際 intake，再清殼層投影；別頁只移除標記時則保留「已服用」投影並鎖定等完整日讀取，不能退回舊撤回。後來成功的完整日讀取會退休該帳號／病人／照護日的舊恢復投影，但保留只做本機清理的工作；避免別裝置已更正後，殼層再把舊事實重播回來。已被 peer 改掉或移除的標記不算本頁新確認，走外部重讀交棒；讀取途中剛收到的新確認則由頁面既有緩衝重放。普通時間衝突與受控更正提示分別計數、同帳號跨分頁去重及關閉。沒有 schema／RPC／RLS 變更。
- **跨頁畫面交棒**：storage／online／pageshow 的共同刷新入口在 drain 時帶原始劑次給畫面 hook，保留只屬於目前帳號／病人／照護日的 provisional 快照；它不再計入待送數量，但仍呈現已知服藥／撤回狀態，並停用所有等待重讀的劑次（含條件藥）。只有完整當日伺服器讀取成功才清除，讀取失敗不會把已服用翻成未服用；局部補記對帳不算完整讀取。不採用「先移掉投影再重讀」，因為讀取延遲／失敗會誤導重複給藥。兩分頁正式 hooks＋supabase-js 回歸在 `tests/unit/medicationQueueCrossTab.test.ts`。


佇列邏輯在 `src/lib/medication/medicationPendingQueue.ts`（建立在共用的 `src/lib/pendingWriteQueue.ts` 上），頁面狀態在 `src/features/medication/hooks/useMedicationPendingDoses.ts`。衝突案例測試在 `tests/unit/medicationPendingQueue.test.ts`（假 Supabase 模擬唯一索引與 care_date trigger），hook 行為在 `tests/unit/useMedicationPendingDoses.test.ts`。頁面層的四個安全分支（只有可重送的錯誤才排佇列、撤回待同步劑次絕不呼叫伺服器刪除、確認視窗在那一劑補送完成或被取代時自己關閉、讀取當天紀錄期間回來的補送結果會重新套用）鎖在 `tests/unit/medicationPageOfflineQueue.test.ts`；改動 `MedicationPage` 這幾段時，那支測試失敗就代表可能掉打卡或誤刪伺服器紀錄。佇列只在讀到藥單之後的打卡才派得上用場；離線時開 App 讀不到藥單就沒有藥卡可按，這是 ADR-004「不做完整 offline-first」的範圍界線。

## 服藥次數回顧

服藥模組內含「近期趨勢」，呈現最近每個照護日**實際完成的劑次數**，資料來自 `medication_intake_logs.care_date`。

刻意不呈現遵從率百分比。要算某一天的「應服次數」必須重建那一天當下的藥單版本，而 `medication_plans` 目前保存的是現況與變更紀錄，不足以可靠還原任意過去日期的完整藥單。硬算出來的百分比會看起來精確卻是錯的，在用藥情境下誤導比缺少更危險，因此只呈現可從紀錄直接驗證的事實次數。若日後要提供真正的遵從率，前提是先為 plan 建立可查詢的歷史快照。

這與「變更紀錄」分頁互補而非重複：變更紀錄回答「藥單被改過什麼」，次數回顧回答「這禮拜到底吃了幾次」。原本兩個問題只有前者答得出來。彙整規則在 `src/lib/trendSeries.ts`，回歸測試在 `tests/unit/trendSeries.test.ts`。

## 換看護交接手冊

`CareHandbookPage` 沿用設定頁入口，v2（#1378）依目前 zh／id／en 顯示單一語言，將長期偏好和當班事實分區。完整資料、授權、列印與驗收契約見 [交接手冊 v2](../product/care-handbook-v2.md)。

- **用藥**：沿用 `readMedicationDay` 的有效藥單、服用方式、條件醫囑、固定劑次與 PRN 實際紀錄，不保存第二份藥單。未有紀錄標示待確認，不代表未服藥或可以給藥。
- **照顧偏好**：`patient_care_preferences` 持久保存作息、稱呼／溝通、祕訣、禁忌／過敏與聯絡備註，附來源與伺服器更新時間。本人表達優先顯示，家屬筆記不是醫囑。
- **當班事項**：引用本照護日事件、到期提醒、待複評與 #1377 未結案求助；各來源失敗獨立標示未確認。
- **病人隔離**：病人與登入 UID 決定掛載範圍；讀寫由 `care_access.patient_id` 驗權，切換、離線或驗權失敗清除草稿。只讀成員可查看／列印，修改需 `can_record`。
- **列印**：按鈕重新讀取並驗權，只印保存內容；直接 Ctrl+P 顯示重新確認提示。`PrintSourceFooter` 的 QR 僅導向公開首頁，不含病人識別，紙本本身仍含當時照護內容，需妥善保管。

## 資料契約

`medications` 是可重用目錄；`medication_plans` 是 patient 的安排；`medication_intake_logs` 是每日實際服用。plan 停用而非刪除，保留 intake history。唯一索引與 idempotent RPC 才是跨裝置防重複邊界，前端停用按鈕只是降低誤觸。

### 藥量倒數提醒

`care_due_reminders` 是獨立的 patient-scoped 排程資料，不把尚未確認的處方頻率猜成提醒日期。藥量提醒由照護者輸入領藥日與天數計算到期日；它只描述時間與數量，不提供診斷或調藥建議。提醒管理沿用 `care_access.can_manage_medication`，通知 delivery 另存 audit，避免重送或刪除歷史時失去可追溯性。

服藥頁的病人切換必須先通過 `care_access.patient_id`。病人本人帳號不能把家庭內寵物當成自己的 patient；若舊版留下寵物的 access，修復 migration 會撤銷它，資料庫 trigger 也會阻止未來再寫入。這避免病人本人在誤選後看到狗的驅蟲藥並把錯誤按鍵變成服藥紀錄。

被照護者的藥單不能以看護登入信箱作主鍵；家屬需要代為照護，而看護不應讀到家屬自己的藥單。新查詢與 RLS 以 patient／plan 身分篩選，舊 RPC 可保留轉接以支援資料庫先於前端升級。

## 目錄與 TFDA

查證特定藥品的官方許可證、仿單或分類網址前，先查 `docs/references/drug-classification-sources.md`，找到就不用重新搜尋；查到新來源也直接補進那份文件。


官方候選資料寫入獨立 `drug_products`，保留許可證、中英文品名、成分、劑型、製造商與日期。搜尋可回傳可能相符，但不靜默修正錯字；藥品連結以官方許可證字號，不以藥名或成分模糊 join。外觀只在有確認來源時回填；多色與多外觀保留原文 note，不假裝成唯一顏色。

未驗證自訂藥允許保留照護價值，但 UI 必須清楚標示 `unverified`，不能拿照片、劑量或相互作用做推測。TFDA 同步只更新公共主檔；若既有補償 migration 仍未套用，照護畫面可能維持舊名稱／外觀，需依下方「TFDA 同步完成閘門」處理。官方外觀圖仍由本站 `/api/tfda-appearance-image` 代理提供；前端 adapter 只接受精確 TFDA 圖片路徑或既有 Supabase Storage URL，未知外站不渲染，避免為了顯示目錄圖片而開放或直連任意外站。代理的好處不是隱藏公開圖片或圖片 path，而是讓 TFDA 看到本站伺服器的請求，不直接看到照護者裝置的 IP／User-Agent；本站仍看得到 proxy 請求，這是減少第三方裝置識別，不是匿名化。

`scripts/import-tfda-drug-products.ts` 除了藥證主檔（dataset 37）與外觀（dataset 42），也同步 TFDA「藥品藥理治療分類 ATC 碼」公開資料集（政府資料開放平臺 dataset #9119，export URL 沿用同一慣例的 dataset 41），寫入 `tfda_drug_atc_classifications`（複合主鍵 `tfda_license_number, atc_code`，因複方藥常對應多個碼；`is_primary` 欄位對照官方「主或次項」標示，只有主項才代表這顆藥的主要功能），再由 `refresh_official_medication_atc()` 回填 `medications.atc_code`（優先採用官方標示的主項分類，同為主項或都缺標示時才退回字母序最小值）。ATC 碼本身不直接顯示；`src/lib/medication/medicationAtcCategories.ts` 用一份靜態雙語對照表（前綴匹配，如 `C09` 對應「降血壓藥（ACE抑制劑／ARB）」）把它轉成照護者看得懂的「主要功能」標籤。這個標籤現在顯示在 `MedicationNameHeading` 的藥名正下方（跟藥名同字級、深灰（`text-slate-700`）粗體——原本的桃紅 fuchsia 已於設計系統 #1146 退役，改靠「紅色藥名 vs 深灰分類」＋獨立一行區隔——取代舊版藏在色塊旁邊的小字藍底徽章，方便長輩一眼看到），每日服藥打卡卡片裡的 `MedicationAppearance` 因此改用 `showCategory={false}` 隱藏原位置避免重複；排藥／PRN 頓服等沒有搭配 `MedicationNameHeading` 的畫面則仍由 `MedicationAppearance` 就地顯示。改分類措辭只需改對照表，不必跑 migration；沒有官方 ATC 資料或對照表沒收錄的分類一律不顯示，不用猜測的標籤誤導照護判斷。

這個回填函式一開始刻意**不**比照 `refresh_official_medication_appearances()` 額外要求 `verification_status = 'official'`：實測發現 `apply_medication_plan_change`（見 `20260821030000_guard_shared_medication_catalog_writes.sql`）不論藥品是否從官方目錄搜尋加入，一律把 `verification_status` 寫成 `'unverified'`；`'official'` 這個狀態目前只有極少數幾筆最早期手動處理過的藥品才有。ATC 分類是純附加資訊、不會覆蓋任何使用者可能自己修正過的欄位（跟外觀顏色／形狀不同），因此不需要額外要求驗證狀態。`20260915111000_relax_medication_appearance_refresh_to_catalog_source_link.sql`（規劃文件 [`docs/product/shared-medication-catalog.md`](../product/shared-medication-catalog.md) §5.7）之後，外觀回填也放寬到同一條件：拿掉 `verification_status = 'official'` 限制、外觀四欄改成 `COALESCE(medications.x, 官方值)` 只補 NULL、不覆蓋任何人已登錄的值，安全性改由「只補空欄位」把關，而不是靠驗證狀態擋下。

**`20260828020047_backfill_generic_medication_atc_codes.sql` 是第二條、人工維護的回填路徑**，跟上面 `refresh_official_medication_atc()` 走的 TFDA 同步表是兩回事：涵蓋的是只知道學名成分、從未連結過任何 TFDA 商品（早期種子裡只填了成分名、「學名／商品未確認」的項目），或已連結官方藥證但該許可證在 `tfda_drug_atc_classifications` 裡剛好沒有 ATC 資料的藥品。這些藥的 WHO ATC 碼是照該成分（不是特定包裝／外觀）的公認藥理分類手動查證後直接寫死在 migration 裡，只在 `atc_code IS NULL` 時才寫入，不會覆蓋已由官方同步算出的結果。之所以能安全略過驗證狀態，是因為 ATC 標籤描述的是「這個成分是什麼藥效」，跟需要核對外觀照片才能顯示的「這顆藥長什麼樣子」是不同等級的風險；但這代表 `medications.atc_code` 目前有兩個彼此獨立的資料來源，之後若要重新同步或除錯分類不準，要記得檢查是不是命中了這條手動路徑。

**連結官方藥證用的是 `catalog_source`／`catalog_source_id`，不是 `drug_product_id`**：`20260827050000_relax_atc_refresh_to_drug_product_link.sql` 第一版誤以為一般藥品會有 `drug_product_id` 這個外鍵，把回填條件改成只要求它連結；但實測正式環境重新同步後回填數量完全沒變（仍是 12 筆）才發現 `apply_medication_plan_change` 從來不會寫入 `drug_product_id`——這個欄位只有早期幾支一次性的手動連結 migration 才會設定。使用者從官方目錄搜尋加入藥品時，實際寫入的是 `catalog_source = 'tfda'` 與 `catalog_source_id`（TFDA 授權字號，見 `src/lib/medication/medicationCatalogRegistry.ts` 的 `TfdaCatalogProvider.sourceId`）。`20260827060000_fix_atc_refresh_to_use_catalog_source_link.sql` 改成同時比對三種可能連結來源（`drug_product_id` 相容舊資料、舊版 `tfda_license_number` 欄位、`catalog_source = 'tfda'` 時的 `catalog_source_id`），一般搜尋加入的藥品才真正吃得到分類；`refresh_official_medication_appearances()` 原本只認 `drug_product_id`，有同樣「一般藥品幾乎回填不到」的問題，`20260915111000_relax_medication_appearance_refresh_to_catalog_source_link.sql` 照抄同一套三種來源優先順序與 CTE 寫法（避免 070000 修過的 `UPDATE ... FROM LATERAL` 42P10 錯誤）補上。

實際欄位名稱已在 2026-08-27 第一次真正對外部執行同步時，由 GitHub Actions log 的 `[tfda atc sample fields]` 確認為：`許可證字號`／`代碼`／`中文分類名稱`／`英文分類名稱`／`主或次項`（`toAtcClassifications()` 仍保留候選欄位清單當保險，TFDA 之後若調整命名，命中失敗只會讓那次同步跳過 ATC 分類，不會讓整個匯入失敗）。

### TFDA 同步完成閘門（防止資料只匯入未顯示）

每次成功執行 TFDA 同步後，若該次或已合併的變更包含官方藥品連結、中文品名或外觀回填 migration，Agent 必須在本機驗證後立即執行對應的非破壞性 `supabase db push`，再檢查目標 `medications` 已有 `brand_name_zh`、正確劑型與已連結資料的外觀欄位。若 CLI 因暫時沒有登入憑證而不可用，可改執行已驗證的手動 GitHub Action 資料回填；它只能補已確認的資料，且恢復 CLI 後仍須補套用 migration。原因是 TFDA 主檔同步只更新公開目錄；尚未套用回填時，照護畫面仍會讀到舊的個人藥單資料。不得以藥名模糊匹配或自行猜測照片來填補缺失。手動 `supabase db push` 仍受 [`AGENTS.md`](../../AGENTS.md) § 3.2 的核准規則約束。

## 後台安全與 UX

`/admin` 是隱藏入口但不是安全邊界；資料庫才限制管理者。管理他人藥單時要求額外確認；搜尋候選被選取後隱藏自訂藥表單，避免官方藥與未驗證藥被誤當成同一流程。新增成功後收合表單、清空選取，避免手機連點重複建立。

### 劑型與單位

劑型 (`medications.dosage_form`) 決定照護者在畫面上讀到的單位，目前有 `tablet`／`capsule`／`liquid`／`powder` 四種，資料庫沒有 enum 限制，新增劑型不需要 migration。

`powder` 是沖泡粉包（例如鈣加 D 檸檬酸鈣），單位是「包 / sachet」而不是「錠」。單位散落在四個地方，加新劑型時必須一起補齊，否則同一顆藥會在不同畫面顯示不同單位：`formatDoseAmount()`（英文）、`formatDoseAmountLocalized()`（中文／印尼文）、`prnDoseUnitForDosageForm()`（PRN 使用紀錄的 `dose_unit`）與 `PrnMedicationSection` 的 `doseUnitLabel()`。劑量欄位標題也跟著 `doseAmountFieldLabel()` 改成「每次幾包」——「每次幾顆」對一包粉是錯誤指示。

外觀示意圖同樣不能退回圓錠：`powder` 沒登錄形狀時使用粉包示意圖，形狀選單也提供「粉包」，避免畫面暗示照護者手上是一顆藥。`parseDosageFormFromText()` 會把官方劑型的「散劑／顆粒／粉劑／乾粉」與 powder／granule／sachet 判成 `powder`；判斷順序要放在錠劑預設之前，否則「顆粒劑」會因為有「顆」字被當成錠劑。

`formatDoseAmountLocalized()` 內部的劑型單位對照表已抽成獨立匯出的 `dosageFormUnitLabel(dosageForm, locale)`；下面「時段顆數摘要」需要同一份單位對照，直接呼叫這個函式，不再各自維護一份複本。加新劑型時仍是同一份對照表，不會因為多了呼叫端而變成要改兩處。

### 單次劑量步距與分數顯示

單次劑量（`dose_amount`）下拉選單步距是 1/4 顆（`0.25`），下限也是 `0.25`，上限維持 9；`validDoseAmount()`（`src/lib/medication/medicationAdminFormHelpers.ts`）與新增／調整藥單表單的下拉選單（`MedicationAdminFormFields.tsx` 的 `DOSE_OPTIONS`）共用這個步距。原本步距是半顆（`0.5`），2026-09 因應長輩減藥時常見的 1/4 顆用量而改細，讓照護者能選到 1/4、3/4 顆。

零頭劑量一律顯示分數（¼／½／¾），不顯示成 `0.25`／`0.75` 這種小數，否則照護者容易誤讀成看不出來要怎麼分藥的數字：下拉選單標籤是 `doseOptionLabel()`；儲存後的顯示（藥單摘要、每週藥單、藥品詳情、服藥打卡分數）共用 `formatDoseAmount()` / `formatDoseAmountLocalized()` 內部匯出的 `formatDoseCountLabel()`，之後如果要再加更細的步距（例如 1/8），也只需要改這一個函式。目前規則刻意只在 1/4、3/4 兩種分數上跟整數合併顯示（例如 `1¼`）；單獨半顆（`0.5`）也顯示 `½`，但合併超過一顆的半顆（例如 `1.5`）維持顯示小數，這是既有測試鎖定的既定行為，未一併擴大。

### 時段顆數摘要：次數（dose_count）≠ 顆數（dose_amount），劑型也不能混算

「服藥打卡」「每週藥單」「排藥」三個畫面的時段標題都會顯示一個顆數摘要，讓照護者不用逐項心算就知道這餐要準備幾種藥、共幾顆／幾包／幾份。這個數字牽涉兩層換算，兩層都不能簡化：

1. **次數（`dose_count`）不等於顆數（`dose_amount`）**：`dose_count` 是同一筆醫囑要在這個時段核對幾次（服藥打卡會拆成對應張數的卡片），`dose_amount` 是每次核對要吞的份量（例如鉀離子藥常見 `dose_amount = 2、dose_count = 1`，一次核對、吞兩顆）。「服藥打卡」畫面同時顯示「N 次已服用」與「M 顆已服用」兩個獨立分數，只顯示次數會讓照護者誤以為顆數也對得上。實際顆數＝該時段所有固定用藥（排除 PRN）的 `dose_amount × dose_count` 加總。
2. **不同劑型不能直接加總**：藥錠／膠囊論「顆」，粉劑論「包」，液劑論「份」，同一時段常見同時有藥錠與粉包（例如鈣加 D 是沖泡粉包）。把 2 顆藥錠＋1 包粉直接加總說成「3 顆」會誤導照護者核對藥盒時對不上實際包裝數量，因此顆數摘要一律先按 `medications.dosage_form` 分組加總，每組各自套用正確單位，多種劑型時用「＋」接起來（例如「2 錠＋1 包」），不會硬併成一個數字。

實作集中在 `src/lib/medication/medicationSchedule.ts` 兩個函式，供上述三個畫面共用同一套換算，不各自寫一份：

- `medicationSlotQuantityText(plans)`：純總量（沒有「已服用」概念），排藥／每週藥單的時段徽章與「每日總計」都呼叫這個。
- `medicationSlotQuantityProgressText(takenDoses, allDoses)`：「已服用／應服用」分數版本，服藥打卡的時段標題呼叫這個；輸入是已展開成一次一份的 dose 陣列（`{ dose_amount, dosage_form }`），不是原始的 plan 陣列。

兩者都回傳 `LocalizedText`（`{ id, zh }`），呼叫端組字串時要分別取 `.id`／`.zh` 接進外層雙語模板，不能對已經解析好語言的 `LocalizedText` 再包一層 `text()`，否則會把目前介面語言的文字誤植入另一個語言的模板。

`AdminMedicationPlan`（排藥）本身沒有 `dosage_form` 欄位，要透過 `medicationById` 查藥品資料才能組出 `{ dose_amount, dose_count, dosage_form }`（見 `hooks/useMedicationAdminForm.ts` 的 `withDosageForm()`）；`MedicationPlanView`（服藥打卡／每週藥單）已經內嵌 `medication.dosage_form`，直接取用即可（見 `MedicationPage.tsx` 的 `medicationQuantityInputs()`）。

`MedicationAdminSection.tsx` 本身只是容器：狀態與讀寫邏輯在 `hooks/useMedicationAdminForm.ts`（一個 hook 回傳所有狀態與操作），表單 UI 拆成 `ExistingPlanForm.tsx`（加入既有藥品／調整醫囑）與 `NewMedicationForm.tsx`（新增未驗證自訂藥品），兩者共用的展示元件（藥品卡片、劑型／時段欄位、照片上傳）在 `MedicationAdminFormFields.tsx`。這個拆分不改變任何寫入行為或畫面文案，純粹是原本 747 行單一元件（37 個 useState）的可讀性重構。

### 調整既有醫囑的可見回饋

藥卡上的「調整」是修改「這一筆醫囑」的時段與劑量，不是換藥。按下後必須有照護者看得見的回饋：表單自動捲到眼前、該張藥卡的按鈕顯示為「調整中」、表單頂端寫出正在調整哪顆藥與目前醫囑，送出鍵改為「儲存調整」，並提供「取消調整」。只把畫面外的表單展開而不捲動，在手機上與「按了沒反應」無法區分，照護者會改用「加入」流程覆蓋原本的醫囑。

調整模式不顯示藥箱與搜尋清單：要換成另一顆藥應該回列表移除後重新加入，才會在稽核紀錄留下停用與新增兩筆事實，而不是把一筆醫囑的藥品欄悄悄換掉。編輯目標 (`editingPlanId`) 必須在收合表單、取消或改選其他藥品時一併清除；殘留的編輯目標會讓下一次送出被當成更新前一筆醫囑。時段、劑量與 PRN 勾選同樣要在換藥時歸零，避免前一顆藥的醫囑被當成系統預填的建議值。

舊資料與 PRN 可能存著 `anytime`、`morning`、`after_meal` 等已不在選單的時段。編輯表單要為這類值補上一個「（原本時段）」選項；缺少它時瀏覽器會顯示第一個選項（早餐前），但送出的仍是舊時段，畫面與實際寫入不一致。

### 修正既有藥品的劑型／外觀登錄錯誤

`medications` 是跨病人共用的目錄（`id` 由品名/學名/劑量/劑型算出，不含 `patient_id`），不是每個病人各自一份。調整既有醫囑時若展開「這顆藥的劑型或顏色登錄錯了嗎？點這裡修正」，送出的 `dosageForm`／`appearanceColor`／`appearanceShape`／`appearancePhotoUrl` 會透過 `apply_medication_plan_change` 的既有機制（帶入 `p_brand_name` 即觸發 `medications` upsert）覆寫這一整筆目錄資料，套用到所有使用這顆藥的病人與所有時段，而不只是眼前這一筆醫囑；確認視窗必須明講這一點。

授權仍以 `care_access.can_manage_medication` 針對呼叫當下的 `p_patient_id` 驗證，但目錄本身不分病人。為了不讓只被授權管理病人 A 的照護者，透過同一個 `medication_id` 悄悄改掉病人 B 看到的資料，RPC 只在「調整既有醫囑」這條路徑（`action = update` 且目錄裡已有這筆舊資料）檢查是否有其他病人的現役醫囑正在使用同一個 `medication_id`；若有，直接擋下並回傳錯誤，要求照護者改成新增一筆獨立藥品，而不是靜默覆蓋或部分套用。新增藥品／從官方目錄建立（`action = create`）維持原本的 idempotent 行為不變，避免把「幫另一位病人加入同一顆已存在藥品」這個既有正常流程也一併擋下。前端會把這個特定錯誤訊息換成雙語提示，不會誤報成一般的網路錯誤。

稽核快照必須反映「真正被取代的舊資料」：RPC 在覆寫 `medications` 之前就先把舊列存進區域變數，`medication_plan_change_logs.before_snapshot` 一律用這份存好的舊值組成，不會重新查表讀到已經被本次 upsert 蓋掉的新值（修正前的舊版本會把「調整前」誤記成「調整後」的劑型，稽核紀錄無法追回真正被取代的值）。

照片網址沿用「新增未驗證自訂藥品」表單的規則，只收 `https://` 開頭的官方網址，或我們自己上傳產生的 bucket path（見下一段），避免修正把 `http://` 或打錯字的值存進共用目錄。

外觀照片改用手機「拍照／從相簿選取」上傳（`src/lib/medication/medicationAppearancePhotos.ts`），不再要求照護者自備圖床貼網址；元件與壓縮流程比照照護大事記照片（見 `docs/features/care-timeline.md`），共用邏輯抽在 `src/lib/imageCompression.ts`／`src/lib/randomId.ts`。bucket 本身改為 **private**（issue #591 中期修法，`20260913170000_privatize_medication_appearance_photo_storage.sql`），並於 `20261224030726_isolate_patient_medication_override_photo_storage.sql`（P0-6）依存取邊界拆成兩段嚴格路徑：

- **共用藥品目錄照片（嚴格 2 段 `photos/<file>.(webp|jpg)`）**：`medications` 跨病人共用，寫入仍只允許 `care_access.can_manage_medication`，讀取維持任一 `care_access` 列可讀；兩條 policy 皆以 `array_length(storage.foldername(name), 1) = 1` 與完整 regex 擋掉巢狀子目錄、雙斜線與跳層。`medications.appearance_photo_url` 的 CHECK 與 `isMedicationAppearancePhotoPath()` 仍只允許 `https://` 或 `photos/...`，避免私人照片路徑流入共用目錄。
- **病人專屬覆蓋照片（嚴格 3 段 `patients/<patient_id>/<file>.(webp|jpg)`）**：`MedicationAppearanceOverridePanel` 透過 `useMedicationAppearanceOverride` 傳入 `patientId` 並以 `key` 隔離；`AppearancePhotoField` 上傳至 `patients/<patient_id>/<random>.(webp|jpg)`（缺漏或非 UUID 直接 fail-closed 拒絕，絕不退回 `photos/`），畫面改顯示「新上傳的照片僅限此病人的照護者可見」三語提示；既有舊覆蓋紀錄裡的 `photos/...` 路徑仍可簽名顯示，並提示重新上傳後才會改存為病人專屬路徑。`storage.objects` 的 SELECT 僅限 `care_access.user_id = auth.uid()` 綁定該 `patient_id` 之使用者；INSERT／DELETE 額外要求 `can_manage_medication = true` 且 `patients.archived_at IS NULL`。`patient_medication_appearance_overrides.appearance_photo_url` 的 CHECK 同步放寬允許 `patients/<同一列 patient_id>/...` 與既有 `photos/...`。
- **孤兒照片清理（`medication-appearance-photo-retention`，P0-7）**：排程以 `sortBy.name` 遞迴掃描 `photos/` 與 `patients/`（含任何非預期巢狀孤兒）；必須**先完成 Storage 物件列舉，再讀取資料庫引用**（不可 `Promise.all` 併行），並搭配 1 小時寬限期保護剛上傳尚未寫入 DB 的物件（缺失 `created_at` 保守跳過，不退回 1970-01-01）。資料表查詢改用確定性主鍵排序與 keyset cursor（`medications` 依 `id`、`patient_medication_appearance_overrides` 依 `(patient_id, medication_id)` 並先排空同病人剩餘列以避開 PostgREST `.or()` 逸出風險），任一刪除批次失敗（`failedBatches > 0`）一律回傳 HTTP `500` 與 `ok: false`。

### 加入一顆藥單已經有的藥

`apply_medication_plan_change` 對 `(patient, medication, schedule_slot)` 是 idempotent 的：以 `create` 送出既有組合會直接改寫那筆醫囑並記成 `update`。所以 UI 不能讓「加入」看起來只是多加一顆藥。

- 選到藥單上已有的藥時，先列出這顆藥現有的每一筆醫囑，並提供「改成調整這一筆」直接切到編輯模式。
- 時段選單標出已被同一顆藥佔用的時段（已有醫囑）；選其他時段＝合法的第二次服用（例如早晚各一次），選同一個時段＝覆蓋。
- 覆蓋時送出鍵改為「覆蓋原本的醫囑」，確認視窗同時列出新醫囑與原本醫囑，並帶上被覆蓋那筆的 `plan_id` 走明確的 `update`，而不是依賴資料庫的三元鍵行為。
- 編輯時若把醫囑改到已被同一顆藥佔用的時段，前端直接擋下並要求改為調整那一筆或先移除；資料庫的 `update` 分支不會去重，放行會留下兩筆重複醫囑。

每個可見狀態同時使用文字、圖示與顏色；未服用與已服用卡片不能只靠色差。服藥頁、管理頁、錯誤與確認都必須符合目前語系與雙語規範。

### 藥卡顯示偏好

每日服藥頁預設直接展開每個用餐時段的藥卡，讓照護者不用先點開餐次才能核對或記錄。設定頁可切換為精簡收合模式；精簡模式只展開排序後最早的時段，展開模式則保持所有時段展開。兩種模式都允許手動收合單一餐次。

登入帳號的閱讀密度偏好寫入 `user_settings`，以 `auth.uid()` 作為唯一帳號鍵並由 RLS 限制只能讀寫自己的設定，因此在手機、平板與桌機登入同一帳號時會同步。找不到設定列時預設展開；若資料庫尚未完成 migration 或暫時讀取失敗，畫面仍安全地回到展開模式並提示使用者。`/demo` 沒有登入身分，才使用 localStorage 作為展示模式的本機備援，不會把展示資料送進 Supabase。

`/demo` 的展示對象清單第一位永遠是「李阿姨」（`DEMO_LEE_PATIENT_ID`，見 `src/lib/demoData.ts`／`src/lib/auth.ts`），藥單是憑空組出來的七項示範服藥（Pantoloc、Norvasc、Concor、Crestor、Diovan、Caltrate、氧化鎂），分在「早餐後」「晚餐前」兩個時段；這份清單刻意不對應任何一位真實使用者的處方（藥單＋劑量＋時段的組合本身就能辨識一個人的治療內容），之後只能在虛構清單上加減，不得回填真實藥單。她不依賴任何登入帳號或真實 Supabase 資料，因此可以在 staging 隨時重現四個服藥分頁與藥名顯示規則（英文優先、紅色醒目）供驗證，且不會因為真實照護資料異動而消失。展示對象預設仍是王美玲（`ownPatientId`），她的血壓／體溫故事線維持不變；李阿姨只保證服藥資料存在。

登入真帳號（不經過 `/demo`）驗證時，同一個「李阿姨」也存在於 `scripts/seed-staging.ts` 種下的真實 Staging Supabase 資料（原本命名為「王阿姨」，改名對應 `/demo` 的展示對象），她的 `patient_id` 是固定的 `33333333-3333-4333-a333-333333333333`，主要家屬、看護、病人本人三個核心照護帳號都已透過 `care_access` 授權可存取，並加入三筆匿名示範藥單（品項見該腳本；staging 種子與 `/demo` 的示範藥單各自維護，兩邊都只能放虛構清單）。這是兩套完全獨立的資料來源：`/demo` 只讀本機 fallback 資料，`seed-staging.ts` 則要由具備 `STAGING_SUPABASE_SERVICE_ROLE_KEY` 的人手動執行 `bun run seed:staging` 才會寫入 Staging 資料庫（見 `scripts/verify-staging-data.ts` 驗證腳本），改完本檔仍要重新執行種子腳本才會反映到畫面上。

取消已記錄的服藥資料必須先顯示 App 內的確認視窗，清楚列出藥品與原本的記錄時間，並提供語意明確的「返回」與「取消紀錄」按鈕。確認取消後，原藥卡要等同步結束並重新可操作才恢復鍵盤焦點，避免焦點落在停用控制項。完成提示只能說明「已記錄為服用」，不能聲稱系統已確認病人實際吞服；這會保留照護紀錄的可稽核語意。

服藥工作區與輸入血壓工作區共用病人、頁首與底部導覽，但各自保持領域狀態；藥單管理與變更藥物避免在一張輸入表單中塞入醫囑編輯，改走獨立畫面。服藥頁固定顯示「服藥打卡」「每週藥單」「排藥」「變更藥物」四個頁籤（`MedicationViewTabs`），取代原本只把後三者降級成今日畫面角落文字連結的設計；四個頁籤共用同一套 `role="tablist"` 鍵盤左右鍵切換與 `aria-controls` 對應面板，跟每日照護的 `DailyCareSectionTabs` 是同一套規範。藥品外觀辨識卡只顯示已確認的資料，保健品可保存包裝劑量（例如 IU／µg）而不強轉成 mg。

四個頁籤中的藥名一律用 `MedicationNameHeading`／`MedicationSnapshotNameHeading`（`src/features/medication/components/MedicationNameHeading.tsx`）呈現：紅色粗體主要名稱＋灰階次要名稱，避免各分頁各自重寫顏色與排序判斷。主要／次要名稱何者是英文商品名、何者是本地化品名由「藥名優先顯示英文商品名」帳號偏好決定（`src/lib/preferences/medicationDisplayPreference.ts` 的 `medication_name_english_first`，預設英文優先），跟「每餐是否展開」使用同一張 `user_settings` 表但各自獨立讀寫，登入帳號寫 Supabase、`/demo` 寫 localStorage。預設英文優先是因為外籍看護與家屬核藥時最先認得包裝上的英文商品名。

「每週藥單」是唯讀畫面，直接沿用目前固定套用的 `medication_plans`（服藥模組尚未有「星期幾」層級的排程，因此本週＝現行藥單），任何有讀取權限的人（包含被照顧者自己）都能看到，不受排藥權限限制，也不提供任何寫入操作。「排藥」（原「調整藥單」）與「變更藥物」（原「變更紀錄」）則只開放給 `care_access.can_manage_medication` 為真的照護者，沒有管理權的視角只會看到「服藥打卡」與「每週藥單」兩個頁籤（`MedicationViewTabs` 的 `canManage` 參數）。這個判斷完全走 `care_access` 資料表、不寫死任何 email——服務裡不會只有一組照顧者／被照顧者，之後每多一位被照顧者都要能沿用同一套機制，不能每加一位就多改一次程式碼：

本週藥單的每個餐次保留一張外層卡片，卡片內以獨立 `<li>` 列出每筆 `medication_plan`，用留白與細分隔線切開長品名，並將顯示名稱與劑量資訊分成主次層級。這樣保留餐次群組的掃讀順序，又避免每項唯讀藥品各自套一張陰影卡片，造成手機畫面邊界過多。每一列現在是可點擊的 `button`（右側加 `›` 箭頭提示可互動），點下去開啟 `MedicationDetailDialog`（`src/features/medication/components/MedicationDetailDialog.tsx`）詳情視窗，PRN 清單比照辦理；藥單本身仍是唯讀，這個互動只用來查看，不提供任何寫入操作。

### 藥品詳情視窗（用途／副作用／衛教）

詳情視窗只呈現系統已確認的資料：外觀（沿用 `MedicationAppearance`）、劑量與時段、學名成分、資料驗證狀態（`verification_status`）與 `tfda_license_number`。刻意不顯示「用途」「副作用」「相關衛教」這類出院衛教單常見的欄位，因為 TFDA 目前同步的三個公開資料集（藥證主檔 dataset 37、外觀 dataset 42、ATC 分類 dataset 41）都不包含這類完整衛教文字；`medications.indications` 欄位目前只有農業部動物用藥同步（`scripts/import-moa-animal-drugs.ts`）會寫入，人用藥從未有值。用 AI 生成或網路爬來的內容假裝成這些欄位，等於把沒藥師核對過的用藥資訊當成事實顯示給照護者，風險比「暫時沒有」更高，因此視窗改為明講目前沒有這項資料，並附上 TFDA 許可證查詢系統入口（`https://info.fda.gov.tw/MLMS/H0001.aspx`）與許可證字號，讓照護者自己核對官方仿單；這個查詢系統是通用搜尋頁，不支援用字號直接深連結到單一藥品頁，因此只印出字號給人工貼上查詢，不假裝成已經連好的仿單連結。

視窗下方同時附一顆「用 Google 搜尋『英文商品名 仿單』」連結（`buildDrugSearchUrl()`），只帶 `q` 查詢字串，不照抄使用者瀏覽器產生的搜尋網址——那種網址常帶 `rlz`／`oq`／`gs_lcrp` 這類個人帳號與 session 追蹤參數，寫進程式碼等於把別人的個資到處散布。用英文商品名（`brand_name`）而非中文譯名，是因為包裝上照護者最先認得出的字就是英文商品名，搜尋準確度也比中文譯名高。這條連結刻意跟 TFDA 官方連結分開標示，因為 Google 搜尋結果不受我們控制（可能出現藥局業配文或非官方網站），只當作「還有其他管道可以查」的備援，不是官方資料來源。

日後如果要讓用途／副作用／衛教變成系統真正顯示的資料，需要另外幫 `medications`（跨病人共用目錄）加可信欄位並設計人工輸入／審核流程（例如比照外觀照片先由照護者上傳出院衛教單再由人核對），屬於需要另外走 Supabase migration 核准流程與可能修改 `apply_medication_plan_change` 的獨立任務，目前不在此次範圍內。

- 帳號自己的 patient 若沒有任何 `care_access` 列，預設 `canManageMedication = true`（見 `src/lib/auth.ts` 的 `profileForEmail`）——這是給一般自行管理健康資料的使用者的合理預設。
- 被照顧者透過「被照顧者邀請」流程（`create_household_patient_invitation` → `accept_patient_care_invitation`，見 `20260814040000_add_patient_care_invitations.sql`）加入時，接受邀請當下就會明確寫入 `can_record = true、can_manage_medication = false` 的 `care_access` 列，蓋掉上面的預設值，讓她能查看服藥打卡／每週藥單與服藥進度，但看不到「排藥」「變更藥物」。
- 家人（兄弟姐妹、看護）的「調整藥單」權限在「設定 → 邀請家人一起照護」建立邀請時逐項勾選，owner 確認加入後生效；已加入者只能用「撤銷此病人權限」收回，要改變能力位需撤銷後重新邀請（`docs/product/family-invitations.md`）。原本能事後逐人勾選的「家庭成員與照護授權」畫面（`HouseholdMemberManagement`）自 2026-07-30 起沒有掛載點，已於 #1173 移除；`set_household_patient_access` RPC 仍在資料庫，前端目前沒有呼叫端。
- 若被照顧者的帳號是在邀請流程上線前就建立、還沒有這筆明確 `care_access` 列，則走一次性資料修正（例如 `20260820102714_backfill_care_recipient_medication_access.sql`）補上，而不是在應用程式邏輯裡加 email 判斷。

切換病人或日期時，藥單卡片的收合預設必須等新對象的 plans 真正載入後才初始化；舊 plans 只能暫留作畫面過渡，不能決定新對象第一個待辦時段。複方藥與保健品的管理、確認與日常畫面都優先沿用已核對的 `strength_label`，避免把複方成分相加成錯誤的單一 mg 數字。

藥單變更與停用要留下交接可讀的歷史；固定藥時段完成後提示「該時段已完成」，但 PRN 不算缺漏。這些提示不能因切換 patient、跨日或非同步回應順序錯亂而顯示到另一位病人身上。

### 調藥稽核與時間線投影

調整藥單只能透過 `apply_medication_plan_change`。資料庫在同一 transaction 產生唯一一筆 `medication_plan_change_logs`，action 明確為 `create`、`update` 或 `deactivate`，並保存 before／after snapshot、操作人、記錄時間與生效時間。`reason` 是補充說明，不再被用來猜 action。

每筆 change log 同 transaction 投影一筆 system-generated `care_timeline_entries`，由 FK `medication_plan_change_log_id` 與 partial unique index 強制一對一；timeline 也帶快照 projection，因此 plan 停用或藥品目錄改名後，歷史仍能顯示當時藥名與劑量。此 system event 不消耗每日手動大事記配額（預設 9，#1058），也不能由一般 UI/RLS 修改或刪除；修正應再做一次補償性 plan mutation。

既有舊 log 的 `upsert` 會在 migration 中依同一 plan 的時間順序保守轉成 `create`／`update`，並標記部分快照；不重建時間線、不刪除歷史，避免把未知的舊事件偽造得比實際更精確。新 UI 的時間線表單不再提供 `medication_change` 或任意藥單關聯；尚未套用的醫師指示請使用 `doctor_instruction`，真正調藥請到藥單管理。

### 同一顆藥多個時段一次停用／調劑量（issue #1232）

一天三次／四次的藥，在 `medication_plans` 是同一個 `medication_id` 底下的三、四筆醫囑（每個時段一筆）。醫師停藥或調劑量時若要逐筆操作，漏掉一個時段，服藥打卡就會繼續顯示那一筆，這是錯誤的用藥指示。`apply_medication_plan_batch_change(p_action, p_patient_id, p_medication_id, p_plan_ids[], p_dose_amount, p_reason, p_effective_at, p_expected_plans, p_expect_all_schedules)`（`20261008062002_add_medication_plan_batch_change.sql`，升級於 `20261014102619_medication_plan_batch_version_check.sql`）把這件事收成一次操作：

- **只有 `update`（改單次劑量）與 `deactivate`**。換時段每筆各不相同，批次新增也沒有「同一顆藥」可以對齊，兩者都仍走單筆 RPC。
- **整批原子性**：同一個 transaction 內逐筆呼叫 `apply_medication_plan_change`，任何一筆失敗整批 rollback。前端必須用 `applyMedicationPlanBatchChange()`（`src/lib/medication/medicationAdmin.ts`），不可迴圈呼叫單筆 API：每次 `supabase.rpc()` 是各自的 transaction，中途失敗會留下「早午停了、晚上還在」。這跟下方「多時段批次寫入」的新增流程刻意不同；新增失敗只會少一筆，停藥失敗則會多留一筆仍在生效的醫囑。
- **授權先於鎖列**：先以 `current_care_access(p_patient_id).can_manage_medication` 驗證（錯誤訊息逐字沿用單筆 RPC），再以 `patient_id` 限定、`ORDER BY id` 取 `FOR UPDATE` 鎖，避免兩位照護者同時批次調整時 deadlock。混入另一顆藥、別的病人、已停用、不存在、重複或 NULL 的 `plan_id` 一律整批拒絕，錯誤訊息不指出是哪一筆，免得被拿來探測別的病人的 plan。上限 11 筆，等於時段 CHECK 的數量。比對「同一顆藥」之前，先跟單筆 RPC 一樣沿 `merged_into_medication_id` 解析到 canonical id：舊 PWA 分頁送來已被合併的舊 id 時，批次不能比逐筆操作更容易失敗。migration 結尾也照慣例 `NOTIFY pgrst, 'reload schema'`，部署後前端可以馬上呼叫新函式。
- **鎖列時樂觀並發比對（快照核對）**：`p_expected_plans` 接收前端送出確認時的各時段醫囑快照（`id`、`schedule_slot`、`dose_amount`、`dose_count`、`active`、`as_needed`）。在以 `ORDER BY id FOR UPDATE` 鎖定列後，逐筆嚴格比對快照與資料庫最新狀態；若任一欄位不符（例如另一位照護者已更新劑量或停用），立即拋出 `Medication plan batch does not match this medication` 整批拒絕並 rollback，防止舊畫面送出的過期批次覆寫新醫囑。未傳入或為 NULL 時維持相容舊簽名。
- **只動醫囑，不碰共用目錄**：批次一律不帶 `p_brand_name`，所以絕不會 upsert 跨病人共用的 `medications`。每筆的 `dose_count`、時段、PRN 原樣帶回，醫囑內容只有劑量會變。注意目前單筆「調整」的前端固定送 `dose_count = 1`，批次不能照抄，否則會把「一個時段核對兩次」的醫囑改成一次。單筆 RPC 的 update 也會把 `account_email` 改成操作者、`display_order` 改成現在時間，這跟單筆調整相同；因此實際改到的時段會在服藥打卡的排序中往後移。
- **劑量先捨入到欄位精度 `numeric(8,3)`** 再檢查與比較：否則 1.0004 會寫出假的「1 → 1」，0.0004 會通過 `> 0` 後撞上 CHECK。**劑量已相同的時段略過**，不寫出「1 顆 → 1 顆」的假變更。回傳值是實際寫入筆數，0 代表沒有需要改的時段。
- **稽核仍是一筆醫囑一筆 log**。同一批的 log 與時間線投影共用同一個 `(patient_id, medication_id, actor_user_id, recorded_at)`：既有 RPC 的 `recorded_at` 是 `now()`，也就是 transaction 開始時間，同一 transaction 內完全相同。之後時間線要把一批摺成一條，就用這組 key。`tests/unit/medicationPlanBatchChangeMigration.test.ts` 鎖住既有 RPC 仍然用 `now()`；改成 `clock_timestamp()` 會讓測試失敗，屆時必須同步改這裡的設計。
- **生效時間**：`p_effective_at` 原樣傳給單筆 RPC，預設 `now()`。今天已記錄的服藥（`medication_intake_logs`）是獨立資料列，不會因為醫囑改變而被改寫。
- **全選的群組契約**：新版 UI 全選時送 `p_expect_all_schedules = true`；鎖定與比對所選列後、任何寫入前，再以同一 `patient_id` 與 canonical `medication_id` 查詢 active、非 PRN 的完整 ID 集合。與確認的 ID 集合不符就整批拒絕，重新顯示最新清單，不會默默留下別人新加的固定時段。部分選取或舊呼叫預設 false，只驗所選醫囑，未選或新增加的時段不受影響。群組查詢快照是此判定的線性化點；與批次重疊且判定後才提交的新增，可視為批次之後的新醫囑，不宣稱所有寫入入口共用群組鎖。替代方案「只在前端重新讀一次」仍有跨裝置競態，因此不採用。
- `/demo` 的 `applyDemoMedicationPlanBatchChange()` 採相同的拒絕條件與錯誤訊息，全部驗證完才寫一次 localStorage。

不採用的做法：

- **藥物療程（regimen）父表**：要 backfill、補 RLS，還會和 `medication_plans` 變成兩個事實來源。「同一顆藥」本來就能由 `medication_id` 推出。
- **`medication_plan_change_logs.batch_id` 欄位**：change log 有 `prevent_medication_plan_change_log_mutation_trigger`，寫入後不能 UPDATE，無法事後補上。要寫進去只能整支重寫 22 參數、約 250 行的 `apply_medication_plan_change`，爆炸半徑遠大於這個功能；天然的 transaction 時間戳已足以識別同一批。

排藥頁的固定藥卡提供「整顆藥」入口（`MedicationPlanBatchForm`／`useMedicationPlanBatchForm`）。`groupPlansByMedication()` 以 `(patient_id, medication_id)` 分組，只納入 active 且非 PRN 的醫囑；保留原有餐次清單，避免改變照護者排藥時的掃讀順序。開啟時預設全選各時段，新的單次劑量先留白，要求照護者依醫囑明確選擇；選單與單筆表單共用 `DOSE_OPTIONS`／`validDoseAmount()` 的 ¼ 步距。停用不需選劑量，未勾選的時段不送入 RPC。

送出前沿用 `useConfirm`，列出病人、藥品、每個勾選時段的「原劑量 → 新劑量／停用」、原因與「立即生效；今天已記錄的服藥不受影響」。確認與送出期間共用排藥頁的寫入鎖，並以同步 ref 擋下快速連點。確認前後重查本機病人、有效醫囑、時段與劑量；切換病人時沿用頁面的 `key={selectedPatientId}` 卸載表單，舊確認不得繼續寫入，舊請求不得回填新表單。但已送出的結果仍通知父層重新讀取：使用者可能在停藥尚未回應時切回打卡頁，不能讓卸載防護把藥單更新通知一併吞掉。

每次操作只呼叫一次批次 API（帶入確認時的 `expectedPlans` 快照），不使用單筆迴圈、離線佇列或自動重試。成功後重讀排藥與服藥清單；寫入成功但重讀失敗要明講已完成。失敗或網路結果不明也先重讀再核對，不宣稱一定沒有寫入。`medicationErrorStatus()` 提供三個批次錯誤的 zh／id／en 提示，清單不匹配時要求重新讀取並核對。回傳 0 則說明劑量已相同，沒有新增變更。

驗證：`tests/unit/medicationPlanGroups.test.ts`、`useMedicationPlanBatchForm.test.ts`、`medicationPlanBatchChange.test.ts` 驗證病人分組、取消、競態、單次送出、快照比對及失敗狀態；`tests/medicationBatch.spec.ts` 以攔截網路的虛構資料驗證 375px 手機、三語、全停用、部分調量與分頁切換後刷新。這些瀏覽器測試不取代既有 SQL 原子性／授權測試；staging 真實資料庫的三時段驗收仍需在獲准寫入測試資料時執行。時間線同批摺疊依 #1232 最新交接屬可選項，維持每筆醫囑各自顯示。

**並發安全與資料庫升級（PR #1288）**：`20261014102619_medication_plan_batch_version_check.sql` 已完成資料庫層的鎖列樂觀比對。送出時由 `useMedicationPlanBatchForm` 鎖定當下確認的 `expectedPlans` 快照陣列，在同一 transaction 的 `FOR UPDATE` 鎖內比對舊劑量、時段、dose_count、active 與 as_needed，任一差異整批拒絕；全選另比對完整固定時段群組。不可用「送出前先重讀一次」代替。部分選取的未勾選時段維持不變。Staging 真實資料庫三時段回歸驗收需於獲准寫入測試資料時執行；promotion 至 main 前需依 § 3.2 列出此 migration。

結果提示遵守 `useSaveStatus` 與 Rule C（讀／寫狀態分離）：只在 `ok`／`err` 顯示；另一筆單筆或新增寫入開始時清空舊批次結果，寫完也不再出現。自己的批次送出則保留其狀態機。錯誤使用警示語意，避免舊成功訊息被誤讀。結果反饋獨立於表單 `disabled`／載入狀態，即使重讀失敗或唯讀，仍維持可見，避免照護者在無提示下誤重送。缺少本地化藥名時仍保留原始藥品名稱作為醒目標示。

並發回歸另涵蓋：最後一筆勾選醫囑的時段、劑量、dose_count、active 或 PRN 任一快照不符時，Demo 與 SQL 都不得留下部分醫囑或稽核變更；實際變更醫囑後的舊確認快照重送必須拒絕且不新增稽核（原本就無須變更的提交仍可安全回傳 0）。Hook 另驗證「寫入回應遺失且重讀也失敗」仍要求重新核對，不自動重試。這些是隔離本機與虛構資料的證據，不能代替 staging 實際帳號、三時段與跨裝置並發驗收。

### 服用方式（issue #622／#624／#625／#627 決策落地）

回答「這顆藥到底能不能吞」，分兩層資料來源，A、B 兩層各自唯讀／可寫，互不覆蓋：

- **A 層（系統自己知道的）**：`src/lib/medication/medicationSwallowGuidance.ts` 的 `resolveSwallowGuidance()`，
  純前端靜態關鍵字對照表（結構比照 `medicationAtcCategories.ts`），輸入 `medications.official_dosage_form_text`
  （官方劑型原文，由 `refresh_official_medication_dosage_details()` 從 TFDA 藥證主檔回填，跟 `atc_code`
  同一套 service-role refresh 機制，`apply_medication_plan_change` 不碰）與收斂後的四值 `dosage_form`，
  回傳 `{ level, severity, text }`。**只證明「不可以」（`sublingual`／`chewable`／`dissolve_in_water`／
  `swallow_whole` 這幾個 caution 等級），證明不了「可以」**——沒命中任何關鍵字一律回 `unknown`，
  把不確定明白講出來，不預設安全。`official_score_text`（刻痕）不參與判斷：刻痕只是外觀壓痕，不保證
  剝半後藥效不變，膜衣緩釋錠一樣可能有刻痕，因此沒有 `scored` 等級。
- **B 層（人講過的）**：`patient_medication_instructions`（`(patient_id, medication_id)` 為主鍵，一個病人的一顆藥
  只有一種吃法）。刻意不塞進 `medications`（跨病人共用目錄，會波及別的病人）或 `medication_plans`
  （同一顆藥早晚各一筆就要各填一次，且要動 20 參數 RPC）；只用一般 `supabase.from()` 讀寫，由 RLS
  （`care_access` ＋寫入需 `can_manage_medication`）把關，完全不需要 RPC。`src/lib/medication/medicationInstructions.ts`
  匯出 `MEDICATION_INSTRUCTION_CODES`（chip 代碼字典）、`SOURCE_LABELS`（藥師／醫師／藥袋仿單／家屬自行記錄）、
  `readPatientMedicationInstructions()`／`savePatientMedicationInstruction()`／`clearPatientMedicationInstruction()`。
  `updated_by`／`updated_at` 由資料庫 trigger 從 JWT 強制寫入，前端不送這兩欄；只寫自己這張表，不進
  `medication_plan_change_logs`。

**衝突不靜默裁決**：`detectInstructionConflict(guidanceLevel, codes)` 把 A 層等級與 B 層代碼都投影到同一組
互斥的「給藥動作」（整顆吞下／破壞劑型／舌下含服／嚼碎／泡水溶解後喝／在口中化開）再兩兩比對，
不是寫死配對清單——寫死的配對會漏掉 `sublingual`＋`swallow_whole`、`chewable`＋`swallow_whole` 這類真實
可達的矛盾。兩層衝突時畫面**兩邊都照顯示**，另外加一條「官方劑型與紀錄不一致，請再跟藥師確認」，
不隱藏任何一邊，也不自動判定哪邊比較安全。

**顯示**：`src/features/medication/components/MedicationIntakeGuidance.tsx` 是唯一的「等級→顏色」判斷來源，
`compact` prop 切精簡徽章／完整區塊，四個顯示點共用同一份邏輯：

| 位置 | 呈現 |
|---|---|
| `MedicationDetailDialog.tsx` | 完整區塊，放在既有琥珀色「用途／副作用尚未提供」面板之前 |
| `MedicationPage.tsx` 服藥打卡卡片（尚未服用） | 精簡徽章，只在 A 層 `caution` 或 B 層有紀錄時出現 |
| `MedicationPage.tsx` 每週藥單（含 PRN） | 同上 |
| `CareHandbookPage.tsx` 交接手冊 | 不經過互動元件；直接呼叫 `resolveSwallowGuidance()`／`instructionCodeText()`／
  `sourceLabelText()` 產生目前 zh／id／en 語系文字，畫面與列印共用 `HandbookMedication` |

精簡徽章三種語氣互斥（衝突永遠蓋過其餘兩種）：紅（衝突，`bg-red-600`）／橘（A 層需注意，`bg-orange-700`）／
深灰（僅 B 層有紀錄，`bg-slate-700`；設計系統 #1146 退役 sky，且刻意不用 brand 綠，避免這顆徽章出現在「尚未服用」琥珀卡時跟已服用的綠色語意混淆），色階沿用 `VitalAlertBadge.tsx` 的 700／600 色階（WCAG AA 4.5:1），
且徽章與完整區塊都是文字＋圖示（unicode 符號，`aria-hidden`）＋顏色三者齊備，不靠顏色單獨傳遞語意。

**填寫入口**：`MedicationInstructionEditor.tsx` 掛在 `PlanFields` 裡，只在 `patientId`／`medicationId`
都有值（已確認的病人專屬藥品）時渲染；新增自訂藥品當下 `medicationId` 尚未建立，因此該流程不會出現，
要等藥品建立成新醫囑、以「調整既有醫囑」進來才會出現。刻意不放進會覆寫跨病人共用目錄的琥珀色
「修正藥品資料」fieldset，避免照護者以為改的是共用藥品資料。

**Demo**：`src/lib/demoData.ts` 的李阿姨藥單裡，保衛康治潰樂（腸溶錠）示範 A 層——`official_dosage_form_text`
直接填官方原文，讓 `resolveSwallowGuidance()` 命中 `swallow_whole`；冠脂妥示範 B 層——
`getFallbackDemoLeePatientMedicationInstructions()` 模擬藥師交代過可磨粉配水、隨餐服用，跟藥單／藥品目錄
一樣在 `initialDemoState()` 永遠存在，不需要真實資料或手動填寫就能驗證四個分頁與交接手冊。

## 藥袋照片 OCR（issue #423 決策落地，MVP；2026-09-11 起前端入口暫時隱藏）

**目前狀態**：production 尚未設定 `GOOGLE_CLOUD_VISION_API_KEY`，`MedicationAiDraftSection` 原本在 AI 配額用完或辨識失敗時
提供的「改用基礎拍照辨識 (Vision OCR 備援)」切換按鈕，實際點開只會得到「尚未開通、請改用手動輸入」，對照護者是死路。
`MedicationAdminSection` 因此暫時不再傳入 `onPickOcrCandidate`，讓 `MedicationAiDraftSection` 內的條件渲染整段跳過，
`MedicationPhotoOcrSection` 元件與 `medication-ocr` Edge Function 都還在，未刪除任何程式碼；重新開通（設定 Vision Key
並恢復傳入 `onPickOcrCandidate`）另外開票追蹤。**恢復入口時要同步拿掉服務條款第 5 節
（`TermsPage.tsx`）「基礎版藥袋文字辨識目前暫停提供」那一句**（#1122）：條款只能說現在真的用得到的功能，
入口隱藏期間仍承諾「恢復後免費」，不把它列進免費功能清單。

拍藥袋只是幫忙猜品名，不是另一條寫入路徑：`MedicationPhotoOcrSection` 呼叫 `supabase/functions/medication-ocr`
把壓縮後的照片位元組（沿用 `careEventPhotos.ts` 的 `prepareSingleCompressedImage`，不經 Storage、只存在單次
請求的記憶體中）送給 Google Cloud Vision Text Detection；辨識結果回來後比對病人 `patients.display_name`，
捨棄含姓名的文字行，剩下的文字才拿去跑候選斷詞與 `search_drug_products`／`search_nhi_tcm_products`／
`search_moa_animal_drugs` 目錄比對。照護者點選候選卡片後，只是把猜到的品名字串塞進 `MedicationAdminSection`
既有的搜尋欄位（`externalCatalogQuery` prop），接下來仍走原本「搜尋 → 確認藥品 → 選時段劑量 → 送出」的
完整人工流程與 `apply_medication_plan_change` RPC——沒有新增任何繞過人工確認的儲存路徑。

`medication_ocr_call_logs` 只記錄「誰、哪個病人、何時、成功或失敗」，靠 `enforce_daily_medication_ocr_limit`
trigger（比照血壓/大事記的 `account_usage_limits` + `pg_advisory_xact_lock` 慣例）擋每日呼叫上限，即使辨識
失敗也算一次，避免無限重試推高 Vision 帳單。沒有設定 `GOOGLE_CLOUD_VISION_API_KEY` 時 Edge Function 會回傳
「尚未開通、請改用手動輸入」，前端優雅退回既有手動流程，不會整個功能掛掉。

去識別化措辭經過一次修正：一開始的決策記錄寫「送出前遮蔽姓名」，但這在技術上有雞生蛋問題（要遮蔽姓名必須先
定位文字，定位文字通常得先做一次辨識，若那次也送 Google 就等於還是送出過未遮蔽原圖）；改為「整張照片送出、
辨識後由我方伺服器事後過濾捨棄」，`/privacy` 與 `/health-data-notice` 的文案與 `docs/product/growth-roadmap.md`
P0-1 決策記錄都已同步更新為這個措辭，同意版本也一併升版到 2026-08-26（見 `src/lib/legalConsent.ts` 的
`CURRENT_HEALTH_CONSENT_VERSION`）。

## AI 藥單草稿（issue #663／#664／#665 決策落地，2026-09-11 開放免費限次試用）

這是比上面「藥袋照片 OCR」更進一步的辨識：`MedicationAiDraftSection` 呼叫
`supabase/functions/medication-ai-draft`，改用 Gemini 多模態模型一次讀出整張藥袋的結構化欄位
（品名、劑型、單次劑量、一天次數、服藥時機、劑量標示原文），不只是猜品名字串。照護者點「套用到
新增用藥表單」後，這些欄位只是預填進 `MedicationAdminSection`「新增用藥」表單（`NewMedicationForm`）
的初始值——低信心或 AI 讀不出來的欄位一律留白並標示「藥袋上沒讀到，請自行填寫」，絕不用猜測值頂替；
一天次數與服藥時機僅供畫面參考顯示，不會自動填入表單，因為誤填服藥時段的風險高於留白讓照護者自己選。
最終仍要走同一套人工確認流程與 `createMedicationPlan`／`apply_medication_plan_change`，沒有新增任何
繞過人工確認的儲存路徑，安全邊界與基礎版 OCR 完全一致。

**權限模型與基礎版 OCR 不同**：基礎版 Vision OCR（上方段落）對所有使用者一律免費，只受
`medication_ocr_daily_limit` 的每日上限保護（**每位病人**每天 4 次）；AI 藥單草稿則以**病人所屬家庭**為單位
分兩級配額（issue #1177，ADR-012 D4）——免費家庭**全家**每天 3 次免費試用，Premium 家庭全家每天 20 次；
兩位病人的家庭是兩人共用，不是每人各 3／20（成本才有上限，owner 1.7.4）。付費與否看病人屬於哪個家庭，
不看是誰在操作：同一位看護在 Premium 家庭拿 20、在免費家庭拿 3。呼叫記在
`medication_ocr_call_logs`（`call_kind='llm_draft'`），配額 trigger 的 `llm_draft` 分支以
`current_household_daily_limit` 取額度、以全家庭病人計數、advisory lock 也鎖家庭（三者必須一起換，漏一個就會在
兩位病人同時掃時超量）；Vision 分支不變。遷移期間（H7 #1188 之前）是 dual-read：記錄者帳號若已開通舊制
`account_usage_limits.medication_ai_draft_tier = 'ai'`，取家庭與帳號兩者較大的額度，既有付費帳號不會在家庭
補登前掉功能。後台全域 kill switch（`paid_feature_suspensions` 有 `medication_ai_draft`）在兩者之前判定：
掛起時一律退回免費 3 次，舊制旗標也救不回來。免費額度用完時，畫面會顯示明確的「升級 Premium」提示（三語），
不是單純的錯誤訊息；付費家庭用完則只顯示「明天再試」，不重複推銷；掛起期間用完顯示「Premium 的 AI 加值
暫停提供」（三語），不叫人升級。升級提示只說「付費升級
Premium 後每日次數大幅提升」，免費次數引用 `freeDailyLimit`、不寫死付費後的次數，也**不再叫使用者去找
家庭照護管理者開通**（#1047）：目前只有系統管理者能在 `/admin` 開通，家庭照護管理者沒有這個權限，
照提示做的人完成不了升級；提示同樣不放價格、按鈕或聯絡窗口（付費方式仍在 #1037 規劃）。詳細的產品決策、
成本估算與被否決的替代方案見 [`docs/product/premium-entitlements-and-ai-medication-draft.md`](../product/premium-entitlements-and-ai-medication-draft.md)。

**病人切換防呆（三道防線）**：拍照到辨識結果回來之間，照護者可能已經切換病人。Edge Function 會
原樣帶回請求時的 `patientId`；前端 `src/lib/medication/medicationAiDraft.ts` 的 `draftMatchesPatient` 是這三道
防線唯一共用的判斷式——(1) 回應抵達當下比對目前選定病人，不符就整包丟棄、不渲染；(2) 病人一旦切換，
`useEffect` 立刻清空已顯示的草稿與錯誤訊息，不等遲到的回應決定；(3) 照護者按下「套用」當下再比對一次，
避免草稿顯示後才切換病人的空窗期。三處共用同一個純函式，避免各自重複比較邏輯而出現不一致。

**Demo 一鍵 AI 安全防線沙盒（`src/lib/medication/medicationAiDemoScenarios.ts`）**：在 `/demo`（`isDemoMode() === true`）下，`MedicationAiDraftSection` 額外提供三個免上傳照片的合成情境按鈕（「標準雙藥示範」、「安全防呆測試」、「跨病人攔截測試」），供訪客直接重現越界劑量退回空白（拒絕夾值成 9）、虛構病人姓名後置去識別化、以及遲到回應未通過 `draftMatchesPatient` 時的自動丟棄流程；正式登入模式不渲染此區塊。

**前端上傳照片壓縮上限（issue #1513、#1516、#1532）與本機品質預檢**：`MedicationAiDraftSection` 透過 `prepareMedicationDraftPhoto(file, DRAFT_PHOTO_MAX_DIMENSION, DRAFT_PHOTO_MAX_BYTES)`（`src/lib/medication/medicationPhotoQuality.ts`）在單次圖片解碼內先做純瀏覽器本機品質預檢（零網路、零外送、零額外費用）：檢查解析度（短邊 ≥ 320px、長邊 ≥ 480px）、亮度／過曝（須同時極亮且標準差過低才判過曝，避免白底黑字藥袋誤報）與 4 鄰域 Laplacian 銳利度。若照片偏模糊、過暗、過曝或解析度過低，會先在前端攔截並以 `PhotoQualityWarningCard`（三語）提示重拍／重選，**不發出 Edge Function 請求也不扣今日 AI 配額**，同時保留「仍然送出辨識」逃生門並於切換病人時立即清空暫存警示；若環境不支援 Canvas `getImageData` readback，則採 fail-open 只檢查解析度不阻擋流程。長邊上限由最初 `1800px` → `1280px`（`#1516`）進一步收斂至 **`1024px`**（`#1532`，`600 KiB` 上限不變）。依 `#1513` 實測，`1024px` 與 `1800px` 在 Gemini Vision 屬同一 `1,746` image prompt token 級距，卻可減少 `53.7%` 上傳檔案體積與行動網路延遲，Edge Function 端仍保留 `MAX_IMAGE_BYTES`（`2 MB`）作為伺服器防繞過上限。

**辨識進行中取消與額度提醒（issue #1452、#1474）**：`MedicationAiDraftSection` 透過 `buildMedicationPhotoInvokeOptions(..., controller.signal)` 把 `AbortController.signal` 交給 `supabase.functions.invoke()`，照護者按取消、切換病人或元件卸載時都會立即中止瀏覽器端的網路請求。若是在本地壓縮（`preparing`）階段取消，不會送出網路請求也不顯示額度警告；若已進入 `analyzing`（非展示模式），即使前端中止連線，已抵達 Edge Function 的請求仍可能已寫入 `pending` call-log 計入當日配額，但若在剛進入 `analyzing` 等待 `getAccessToken()` 時立刻按取消，`fetch` 會於本機中止而未實際送出 HTTP 封包，因此取消後改以條件式三語文案（「若請求已送出，仍可能計入今日 AI 辨識次數」）提醒，避免重複取消重試意外耗盡額度。此外，在 `invoke()` 返回後優先檢查 `requestSeq` 並防禦性確認 `typeof context?.json === 'function'`，避免 `FunctionsFetchError`（`context` 為 `DOMException`）觸發 `TypeError`。不採用「取消時自動回補伺服器配額」的替代方案，以免破壞既有每日上限防濫用邊界或擴大為資料庫／Edge Function 權限變更。

**⚠️ 上傳 header 的 Content-Type 大小寫是硬性約定（issue #808 迴歸教訓）**：
`MedicationAiDraftSection.tsx`／`MedicationPhotoOcrSection.tsx` 呼叫 `supabase.functions.invoke()`
上傳照片時，自訂 content type 的 header key **必須寫成 `'Content-Type'`（開頭大寫），不能是
`'content-type'`**。`@supabase/functions-js` 判斷「呼叫端是否已自訂 content type」用的是區分大小寫的
`Object.prototype.hasOwnProperty.call(headers, 'Content-Type')`；用小寫會偵測不到，讓 library 自動幫
Blob body 注入 `Content-Type: application/octet-stream`，兩個大小寫不同的 key 最終都被送進
`fetch()`，瀏覽器把同名（大小寫不敏感）標頭合併成 `"application/octet-stream, image/webp"` 這種
畸形值。Edge Function 端 `rawContentType.startsWith('image/')` 判斷因此失敗、悄悄退回寫死的
`'image/jpeg'`——但瀏覽器實際編碼的是 WebP（`imageCompression.ts` 的 `detectWebpEncodeSupport()`，
現代瀏覽器多半支援），mimeType 標錯讓 Gemini `inlineData` 解碼失敗，症狀是 AI 藥單辨識對每一張
照片都回傳通用的「辨識失敗」，而基礎 Vision OCR 不受影響（Vision 用內容自動偵測格式，不依賴宣告的
mimeType）。任何未來改動這兩個呼叫點、或把上傳邏輯換一套 HTTP client，都要保留這個大小寫約定；
迴歸測試見 `tests/unit/medicationAiDraftContentTypeRegression.test.ts`（用真正的
`@supabase/functions-js` `FunctionsClient` 重現瀏覽器實際送出的標頭，而非只 mock 整個 `invoke`）。

**服藥頻率預設與時段複選（2026-09-11 升級）**：
原本輸入藥物介面只支援單選固定時段，且「AI 藥袋辨識」會產出「一天次數 3, 一次服用量 2」等結果，但照護者必須重複選時段或手動建立多次。
本次升級：
1. **常用服藥頻率預設（`src/lib/medication/medicationFrequencyPresets.ts`）**：
   定義台灣常見處方頻率預設組合（包含三語名稱、對應 schedule slots）：
   - 一天三次（TID）：`tid_pc`（餐後：早餐後、午餐後、晚餐後）、`tid_any`（餐前餐後都可以：早餐後、午餐後、晚餐後）、`tid_ac`（餐前：早餐前、午餐前、晚餐前）。
   - 一天四次（QID）：`qid_pc_hs`（三餐後及睡前）、`qid_ac_hs`（三餐前及睡前）。
   - 一天二次（BID）：`bid_pc`（早晚飯後）、`bid_ac`（早晚飯前）。
   - 一天一次（QD）：`qd_morning_pc`（早餐後）、`qd_morning_ac`（早餐前）、`qd_hs`（睡前）。
2. **AI 草稿智慧比對（`matchFrequencyPreset`）**：
   根據 LLM 產出的 `timesPerDay` 與 `timingHint`（如「一天三次，餐後」、「餐前餐後都可以」），智慧比對最相近的預設選項並預先勾選對應時段（草稿預覽卡亦會顯示「建議時段組合」）。
3. **多時段批次寫入（`useMedicationAdminForm`）**：
   新增藥物與安排既有藥物支援複選多個時段，前端在確認後依序批次呼叫 `createMedicationPlan` 或 `addExistingMedicationPlan`，後端 schema 與 RPC 維持完全相容。
   批次寫入不是單一交易：中途若有一個時段失敗，前面已成功的時段仍留在資料庫。失敗時前端一律重新讀取藥單清單，讓照護者看到目前實際狀態；若原本選了多個時段，錯誤訊息會額外提醒「可能已部分儲存」，請照護者先核對清單再決定是否重試，避免對已成功的時段重複送出（`apply_medication_plan_change` 對同一 (patient, medication, slot) 是 idempotent 的，重送不會造成重複醫囑）。
4. **移除重複區塊**：
   移除排藥介面中原本單純猜測品名的舊版「拍藥袋辨識(實驗功能)」區塊（`MedicationPhotoOcrSection`），統一收斂至多模態 AI 藥袋辨識。

## 不採用的替代

- 不以 localStorage 作服藥真相，因為 iPhone 與 Mac 會分裂。
- 不複製被照護者的藥單給照顧者，因為兩份 plan 與 log 會失去同步。
- 不把舊處方每日一次猜成早餐或睡前；缺少提醒比錯誤醫囑安全。
- 不刪除 plan／medication 來整理畫面，避免破壞歷史外鍵。
- 不把登入帳號的閱讀偏好只放在 localStorage，因為 iPhone、Android 與桌機會各自記住不同狀態；偏好放在獨立的 `user_settings`，並以 `auth.uid()` RLS 隔離，不碰 patient 的健康資料授權。
- 不讓 `/demo` 為了模擬跨裝置設定建立匿名資料列；展示模式只留在目前瀏覽器，避免把虛構資料混進正式帳號資料。
- 不使用瀏覽器原生 `confirm()` 取消服藥紀錄，因為按鈕名稱會隨瀏覽器而變成模糊的 OK／Cancel，也無法呈現正在修改的藥品與記錄時間。
