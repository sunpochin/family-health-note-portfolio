<!--
檔案用途：記錄 AI 特徵工程 SQL、公開藥品／照護記憶雙軌 RAG 檢索，以及個人基準線時序引擎與 Capacitor 端側視覺模型的 RLS、隱私法遵與非醫療器材（Non-SaMD）架構紅線決策。
所在層：docs/adr；保存跨資料庫 RLS、向量檢索、法遵同意版本、端側原生薄殼與 AI 評測守門仍有效的設計理由。
主要關聯：AGENTS.md（§3.3 資料治理、§3.4 核心照護授權、§3.5 生理數值對象綁定、§3.6 三語介面）、docs/architecture/ai-boundaries.md、docs/architecture/auth-and-rls.md、docs/operations/ai-eval-harness.md、docs/adr/004-mobile-delivery-strategy.md、docs/adr/007-notification-delivery-semantics.md、docs/adr/008-audit-coverage-boundary.md、docs/adr/009-share-summary-v2-disclosure-boundary.md、src/lib/careDay.ts、src/lib/legalConsent.ts、src/lib/preVisitBrief.ts、src/lib/medication/medicationAiDraft.ts、Issue #1498、#1499、#1480、#1497、Epic #810。
-->

# ADR-014：AI 特徵工程 SQL、混合 RAG 檢索與端側模型之 RLS／隱私／非 SaMD 邊界

- 狀態：Proposed（Stage-0 架構與安全紅線定案，各實作依獨立票與 `db:replay`／實機驗收）
- 日期：2026-12-23
- 範圍：`#1498`（SQL 特徵工程）、`#1499`（藥品與照護記憶 RAG）、`#1480`（個人時序引擎與端側視覺模型）、`#1497`（`ai-eval/` 評測守門）

## ELI5 生活比喻與核心技術白話導讀

這份決策橫跨資料庫安全、向量搜尋與手機端側推論。為了讓非 AI 背景的工程師與審查者能在同一套直覺下把關，先用五個生活比喻對齊核心機制：

1. **為什麼 Materialized View 與預設 Postgres View 會繞過 RLS？什麼是 `security_invoker = true`？**
   - 把資料庫的 **RLS（Row-Level Security，資料列層級安全）** 想成醫院病歷室門口的警衛：每位登入者拿自己的識別證，只能領出自己獲授權（`care_access`）照顧的那位長輩病歷。
   - **預設的 Postgres View**（未指定時為 `security_invoker = false`，等同 `SECURITY DEFINER` 語意）像是「請病歷室主任（View 的建立者，通常是擁有 `BYPASSRLS` 特權的系統角色）代領病歷再轉交給你」——警衛看到是主任來拿，直接放行全院病歷，導致沒權限的使用者透過 View 就能偷看別家病人的統計特徵。加上 **`WITH (security_invoker = true)`**（PostgreSQL 15+）則是規定「主任不代領，警衛必須檢查當下按下查詢那個人自己的識別證」，底層表的 RLS 才會照常生效。
   - **Materialized View（實體化檢視表）** 則是「半夜先把全院所有病人的統計印成一本電話簿攤在大廳桌上」——PostgreSQL 原生**完全不支援**在 Materialized View 上啟用 RLS，也不支援 `security_invoker`；只要放在 PostgREST 暴露的 `public` schema，任何連線一翻就是跨家庭全院資料，因此對病人與稽核資料必須全面禁用。
2. **什麼是 Hybrid Search（混合檢索）＋ RRF（Reciprocal Rank Fusion，倒數排名融合）？**
   - 搜尋藥品或照護紀錄時，等於同時請兩位專長互補的圖書管理員幫忙：第一位是「字面比對員」（稀疏檢索：`pg_trgm`／全文／關鍵字，最會精準抓商品名、批號、`5mg` 等字面縮寫）；第二位是「語意理解員」（稠密向量檢索：Embedding 餘弦距離，聽得懂「吃了頭暈的白圓降壓藥」這類口語描述）。
   - 兩位管理員打分的尺完全不同（字元重疊率 vs. 向量夾角），直接相加會被單邊分數綁架。**RRF** 就是「不看原始分數、只看各自排第幾名」的公平計票法（把兩邊名次取倒數相加，如 `1 / (k + rank)`）：兩邊都排前段班的候選會穩穩浮上第一名，只有單邊命中的精準字面或口語描述也不會被漏掉。
3. **為什麼 `pgvector` 全域 HNSW Post-filter 會造成「跨病人外洩風險」與「召回飢餓（Recall Starvation）」？**
   - HNSW 是一張把全庫向量連成高速公路網的近似最近鄰（ANN）索引圖。如果採用 **Global ANN Post-filtering**（先在全院所有病人的大圖裡抓最像的前 10 筆，事後才把不屬於當前 `patient_id` 的踢掉），會同時踩中兩個致命陷阱：
     - **召回飢餓（Recall Starvation）**：假設全庫有 10 萬筆向量，當前長輩只有 40 筆；全院最像的前 10 名可能剛好全是別家病人的紀錄，事後把別人踢掉就只剩 **0 筆**——長輩昨天明明記過一模一樣的症狀，系統卻回答找不到。
     - **跨病人外洩風險**：只要外層過濾在複雜 JOIN 或應用層組裝時漏寫一個條件，別家病人的敏感自由文字就會直接流進當前查詢或 LLM Prompt。
   - 解法就是強制 **Pre-filter（先鎖定單一病人再算距離）**：在家庭照護規模下，先用複合 B-tree 索引把範圍鎖死在該位長輩自己的幾百筆紀錄，再於分區內算精確餘弦距離（100% 召回率且物理上碰不到別家資料）；即使未來規模極大才啟用 HNSW，也必須依賴 `pgvector >= 0.8.0` 的 `hnsw.iterative_scan = strict_order` 邊走圖邊嚴格過濾。
4. **什麼是模型量化（INT8／FP16）與 CoreML／LiteRT？**
   - 雲端多模態大模型像醫院的巨型儀器，準確但必須把照片傳上雲端；**模型量化（Quantization）** 則是把神經網路權重從 32 位元浮點數壓縮成 16 位元（FP16）或 8 位元整數（INT8），像把厚重百科濃縮成 `<= 5 MB` 的隨身速查卡，直接交給 iPhone 的 **CoreML（`.mlpackage`）** 與 Android 的 **LiteRT（原 TFLite，`.tflite`）** 硬體加速器在手機本地秒算。推論過程完全不連網（`network_egress = false`），相機畫面只在記憶體（RAM）停留一瞬間、算完立刻清零，徹底杜絕照片外流。
5. **什麼是 Non-SaMD（非醫療器材軟體）紅線？**
   - 軟體一旦跨過界線去「診斷疾病、斷言因果、建議加減藥量，或看照片鑑定一顆裸藥是什麼成分」，在法規與臨床上就踏入醫療器材軟體（SaMD）範圍——模型猜錯一次就可能害長輩吃錯藥或延誤急診。家健錄嚴守**照護紀錄與醫病溝通輔助**定位：端側模型只負責「把血壓計螢幕數字抄進草稿格（人眼核對才存檔）」或「提醒這顆藥跟自己先前登錄的外觀不太一樣，請再核對藥袋」；時序引擎只負責「整理近 28 天紀錄變化，提醒回診時請與醫師確認」，絕不替醫師下判斷、絕不自動寫入資料庫、絕不觸發緊急推播。

## 背景

家健錄（[`AGENTS.md`](../../AGENTS.md)）目前已累積兩類截然不同的資料資產：一類是完全不含個人資料的**公開藥品與飲食目錄**（TFDA 西藥、健保中藥、農業部動物用藥、飲食主檔）；另一類是高度敏感、嚴格受 `care_access.patient_id` RLS、生理數值對象綁定（`AGENTS.md` § 3.5）、審計邊界（[`ADR-008`](./008-audit-coverage-boundary.md)）與分享揭露邊界（[`ADR-009`](./009-share-summary-v2-disclosure-boundary.md)）保護的**多維照護時序與自由文字紀錄**。

在規劃下一階段 AI 與資料工程能力——包含照護特徵工程 SQL（`#1498`）、公開藥品與個人照護記憶混合 RAG（`#1499`）、個人基準線時序引擎與 Capacitor 端側視覺模型（`#1480`），以及統一的 Python `ai-eval/` 安全評測守門（`#1497`，見 [`docs/operations/ai-eval-harness.md`](../operations/ai-eval-harness.md)）——之前，每一條技術路徑都會直接觸碰不可逆的架構邊界：資料庫檢視表是否會繞過 RLS、向量索引是否會跨病人混用或留下刪不掉的幽靈向量、病人自由文字出境前是否具備合法同意與降級路徑，以及端側模型是否會打破 [`ADR-004`](./004-mobile-delivery-strategy.md) Capacitor 薄殼或踩入 SaMD 醫療判斷紅線。本 ADR 於 Stage-0 先行鎖死上述安全不變量，作為後續各獨立實作票與離線 POC 不可放寬的硬約束。

## 決策

### 一、照護特徵 SQL 與正式資料庫隔離邊界（#1498）

1. **嚴禁對病人與稽核資料建立 Materialized View**：嚴禁於 `public`（或任何暴露給 PostgREST API 的 schema）針對病人健康紀錄、家庭成員關聯或營運稽核資料建立 `CREATE MATERIALIZED VIEW`。因 PostgreSQL Materialized View 原生不支援 RLS 與 `security_invoker`，暴露於 API schema 等同建立跨家庭全域讀取破口。
2. **Postgres View 強制 `security_invoker = true` 與反向驗證**：若未來確需落地一般 Postgres View，建立語句必須強制宣告 `WITH (security_invoker = true)`（防止預設 View Owner 以 `BYPASSRLS` 特權繞過底層表 `care_access`），並同步執行 `REVOKE ALL ON <view_name> FROM anon, public`（僅對 `authenticated` 授予必要之 `SELECT`）。任何新增 View 均須於 `bun run db:replay` 補齊未授權／跨家庭反向測試，並驗證 `AGENTS.md` § 3.4 核心照護帳號之讀寫權限零退化。
3. **優先採用單一 `p_patient_id` 有界 RPC 模式**：照護特徵查詢優先封裝為單一病人範圍之強型別 RPC，強制滿足四項契約：
   - 單一 `p_patient_id uuid` 為必填參數（拒絕 `NULL`、萬用字元或多病人陣列）；
   - 時間窗參數設硬上限（例如 `<= 90` 天），拒絕無界歷史全表掃描；
   - 函式入口顯式檢查 `(public.current_care_access(p_patient_id)).patient_id IS NOT NULL`；
   - 函式內所有 CTE 與子查詢皆顯式帶上 `WHERE patient_id = p_patient_id`，嚴禁任何跨病人彙總、群體常模或跨家庭比較查詢（嚴守 `AGENTS.md` § 3.5）。
4. **對齊 `04:00` 照護日界線與稽核遙測權限分級**：
   - 所有每日滾動視窗與日界聚合必須嚴格對齊 [`src/lib/careDay.ts`](../../src/lib/careDay.ts) 之 **`04:00`（`Asia/Taipei`）照護日界線**（半開區間 `[04:00, 隔日 04:00)`），確保凌晨 `00:00–03:59` 的夜間量測與睡前補記不會與前端今日照護畫面產生跨日分裂。
   - 純健康生理與服藥特徵遵循一般 `care_access` 可讀權限（含純 viewer）；但凡涉及 [`ADR-008`](./008-audit-coverage-boundary.md) `record_change_logs` 之紀錄改寫率、刪除頻率或稽核遙測特徵，必須額外要求 `(public.current_care_access(p_patient_id)).can_record = true`（純 viewer 不可讀），且回傳欄位絕對不得洩漏同家庭其他成員之 `account_email` 或個人識別資訊。

### 二、公開藥品 Hybrid Search 與 `Care Memory RAG` 雙軌隔離邊界（#1499）

1. **Track 1（公開目錄）與 Track 2（病人記憶）物理分表與查詢遮蔽**：
   - **Track 1（公開零個資目錄）**：僅涵蓋 `drug_products`、`drug_product_aliases`、`tfda_drug_appearances`、`tfda_drug_atc_classifications`、`nhi_tcm_products`、`moa_animal_drugs`、`meal_food_catalog_items` 七類公開主檔，不含任何病人欄位。
   - **Track 2（`Care Memory RAG` 病人自由文字記憶）**：儲存病人專屬自由文字片段與向量，與 Track 1 **物理分表**，嚴禁混放於同一向量表或共用索引。
   - 執行期即便只查詢 Track 1 公開目錄，將使用者輸入字串送往外部 Embedding 服務前，**嚴禁自動拼接**當前病人姓名、年齡或個人健康背景，並須對查詢字串先執行基本 PII 遮蔽（過濾當前病人顯示姓名、身分證號、電話與 Email），防止使用者於搜尋框誤貼個資而外流。
2. **嚴禁 Global ANN Post-filtering，強制單一 `p_patient_id` Pre-filter**：
   - Track 2 全面禁止 Global ANN Post-filtering（先全表向量索引取 Top-K 再過濾 `patient_id`），以同時杜絕跨病人資料外洩與小分區 **Recall Starvation（召回飢餓）**。
   - 強制單一 `p_patient_id` Pre-filter：在家庭照護之單病人紀錄規模下，以複合 B-tree `(patient_id, source_table, occurred_at DESC)` 先精確鎖定該病人分區，再於分區內執行精確餘弦距離排序並與關鍵字／`pg_trgm` 結果做 RRF 融合；若未來資料量成長至需啟用 HNSW 索引，硬性要求資料庫 `pgvector >= 0.8.0` 且檢索 RPC 於交易內強制執行 `SET LOCAL hnsw.iterative_scan = strict_order`。
3. **白名單來源表即時 `INNER JOIN`、零幽靈向量與分享隔離**：
   - Track 2 第一階段允許納入檢索的來源表採封閉白名單，僅限 `care_timeline_entries`、`patient_medication_instructions`、`patient_visit_questions`、`dementia_care_records` 四張表，**明確排除** [`ADR-008`](./008-audit-coverage-boundary.md) 之 `record_change_logs`。
   - 向量表必須透過 `ON DELETE CASCADE` 綁定 `patients(id)` 與來源列生命週期，且檢索查詢時強制與白名單原始來源表做即時 `INNER JOIN`（使來源表既有 RLS 與最新文字狀態即時生效），確保紀錄或病人刪除後**零幽靈向量**殘留。
   - 依 [`ADR-009`](./009-share-summary-v2-disclosure-boundary.md) 自由文字不進分享摘要之邊界，全面禁止 `/share` 公開分享連結與 `anon` 角色存取 Track 2 向量表及檢索 RPC（`REVOKE ALL FROM anon, public`）。
4. **外部 Embedding Stage-0 法遵閘門與 `pg_trgm` 無縫降級**：
   - 真實病人自由文字出境建立或查詢向量前，必須先通過二選一之 Stage-0 法遵閘門：
     - **零外送方案**：採用自控地端／私有雲無狀態多語 Embedding 容器（推論全程零第三方外送、零留存）；
     - **外部供應商方案**：簽署具法律拘束力之 Zero-Data-Retention（零留存、不作模型訓練）條款，於新 migration 的 `legal_policy_version_rank()` 白名單**尾端追加**新版本（絕不回填既有使用者同意紀錄），同步調升 [`src/lib/legalConsent.ts`](../../src/lib/legalConsent.ts) 之 `CURRENT_PRIVACY_POLICY_VERSION` 與 `CURRENT_HEALTH_CONSENT_VERSION` 要求明確重新同意，且文字出境前強制遮蔽病人姓名與證號／聯絡資訊。
   - 伺服器端必須驗證同意版本；對尚未同意或拒絕外部 AI 同意之使用者，不得阻斷查詢功能，必須無縫退回 Postgres 內建 `pg_trgm`／關鍵字檢索。

### 三、個人基準線時序引擎與 Capacitor 端側視覺模型之非 SaMD／隱私邊界（#1480）

1. **Track A（個人基準線時序引擎）之觀察級、棄權門檻與三語禁語契約**：
   - **觀察級定位（`tone = 'ok'`）**：所有個人基準線偏移摘要僅作觀察級資訊呈現，**絕不觸發** `blood-pressure-notifier` 或任何推播管道（嚴守 [`ADR-007`](./007-notification-delivery-semantics.md)），亦**絕不修改**已凍結之 D1 九級血壓判讀表（[`src/config/blood-pressure-spec.json`](../../src/config/blood-pressure-spec.json)）與雙軸標準模板。
   - **樣本不足強制棄權**：28 個照護日內有效量測 `< 14` 筆時，強制棄權並回傳結構化狀態 `insufficient_baseline`，不得以少量點位硬算趨勢。
   - **三語禁用詞與固定結尾**：所有輸出文案須同時提供 `zh`／`id`／`en` 三語（`AGENTS.md` § 3.6），全數通過 [`ai-eval/`](../../ai-eval/README.md) 禁用詞檢查（對齊 [`src/lib/preVisitBrief.ts`](../../src/lib/preVisitBrief.ts) 之 `PRE_VISIT_FORBIDDEN_PHRASES`），並強制以「請與醫師確認／Tanyakan kepada dokter／Please confirm with the doctor」結尾。
2. **Track B（端側視覺模型：血壓計 LCD 與藥丸外觀）之人工確認與不夾值紅線**：
   - **血壓計 LCD 離線草稿**：輸出僅作量測表單預填草稿並強制標記 `human_review_required: true`，未經人工確認點擊儲存絕不寫入資料庫；遇低信心、螢幕反光／缺劃歧義，或違反生理與範圍常理（如 `systolic <= diastolic` 或越界），**強制將該欄回傳 `null` 留白，嚴禁自動夾值（Clamping）或對調修補**。
   - **藥丸視覺外觀比對**：僅限於「與該病人既有已登錄藥品外觀之差異提醒（提示請再核對藥袋）」，**嚴禁作為藥品身分鑑定器（Pill Identifier）** 對未知裸藥猜測品名、成分或用法。
3. **維持 `ADR-004` Capacitor 薄殼、合成訓練、5 MB 上限與零外送記憶體清零**：
   - **嚴禁真實病人照片訓練**：模型訓練與微調只允許使用 100% 合成影像或公開合法商用授權資料集於離線環境完成，嚴禁蒐集或使用真實病人／照護者照片。
   - **量化格式與 `<= 5 MB` 硬上限**：採用 INT8／FP16 量化之 iOS CoreML（`.mlpackage`）與 Android LiteRT（`.tflite`），隨包單一模型硬上限 `<= 5 MB`（若超過須改為經寫死之 SHA-256 雜湊驗章的按需下載資產）。
   - **極薄原生 Bridge 與零外送揮發記憶體**：遵循 [`ADR-004`](./004-mobile-delivery-strategy.md)，不引進肥大第三方視覺 SDK，待 Epic `#810` 原生閘門通過後以自研極薄 Swift／Kotlin Bridge 接線；推論全程 `network_egress = false`，相機影像與 tensor 僅駐留揮發性記憶體（RAM）、嚴禁寫入磁碟或 Storage，並於推論結束後立即清零釋放。
   - **強制 `patientId` 往返驗證**：原生回傳強制原樣帶回發動當下之 `patientId`，Web 端套用預填前必須經 [`src/lib/medication/medicationAiDraft.ts`](../../src/lib/medication/medicationAiDraft.ts) 之 `draftMatchesPatient`（對應 `ai-eval` 守門之 `draft_matches_patient`）驗證一致方可預填，切換病人立即清空未套用草稿（`AGENTS.md` § 3.5）。

## 影響與不變量

- **RLS 與核心照護授權不變**：`care_access.patient_id` ＋底層表 RLS 仍是唯一資料授權邊界；`AGENTS.md` § 3.4 核心照護帳號之讀寫與藥單管理權在所有新 View／RPC／向量表下維持不變，由 `bun run db:replay` 強制鎖定。
- **病人對象綁定與刪帳語意不變（`AGENTS.md` § 3.5）**：SQL 特徵、Track 2 向量、時序基準線與端側草稿一律綁定明確 `patient_id`。操作者（`recorded_by`）刪除個人帳號時保留病人健康紀錄與對應之病人照護記憶向量（僅匿名化／移除操作者識別，對齊 [`ADR-013`](./013-health-platform-boundary.md) 與 `#1275`）；只有病人本身或該筆原始來源紀錄被刪除時，才透過 `ON DELETE CASCADE` 連帶消滅衍生向量。
- **三語與 `ai-eval` 跨語言守門不變（`AGENTS.md` § 3.6、`#1497`）**：所有使用者可見之觀察文案、草稿警示與降級提示皆於同一次變更具備 `zh`／`id`／`en` 三語，並受 `ai-eval/` 自動檢查禁語、數值極性與跨語言契約一致性；所有離線 POC 實驗報告統一收納於 `ai-eval/docs/`，不污染正式執行路徑。
- **現有血壓判讀與緊急通知鏈零變動**：D1 九級判讀表、`blood-pressure-notifier` 與 [`ADR-011`](./011-paywall-safety-boundary.md) 危險級免費送達路徑完全不受本 ADR 新增之觀察引擎或端側草稿影響。

## 被拒絕的替代方案

- **於 `public` schema 建立 `CREATE MATERIALIZED VIEW` 預先彙總病人特徵或稽核統計**：Materialized View 不支援 RLS 與 `security_invoker`，會直接造成跨家庭健康資料與稽核紀錄外洩，且排程刷新會引入資料延遲與鎖競爭。
- **建立預設（未宣告 `security_invoker = true`）的 Postgres View**：預設以 View Owner 權限讀取底層表，會繞過 `care_access` RLS。
- **對 `Care Memory RAG` 使用 Global HNSW Post-filtering**：全域 ANN 取 Top-K 後才過濾 `patient_id`，在小分區租戶下必然導致 **Recall Starvation（召回飢餓）**，且任何外層過濾疏漏都會造成跨病人自由文字外洩。
- **將公開藥品目錄與病人自由文字混入同一張向量表**：混淆零個資公開主檔與高敏感健康資料的安全等級，迫使公開搜尋背負 RLS 成本或打開權限破口。
- **因操作者（`recorded_by`）刪帳而刪除病人照護記憶向量，或省略與來源表的即時 `INNER JOIN`／`ON DELETE CASCADE`**：前者誤把操作者當成資料擁有者，違反 `AGENTS.md` § 3.5 並破壞長輩連續病史；後者則在原始紀錄刪除後留下「幽靈向量」。
- **未經同意版本升版即把真實病人文字送外部 Embedding，或於 migration 回填既有使用者同意**：違反個資法明確告知同意原則與 `legalConsent.ts` 不回填鐵律；對未同意者直接阻斷搜尋亦不可接受，必須退回 `pg_trgm`／關鍵字搜尋。
- **端側模型高信心時自動寫入健康表，或將 Track A 基準線偏移接入 `blood-pressure-notifier` 緊急推播**：LCD 反光誤讀一旦自動寫入會直接污染健康紀錄與警報判斷；將觀察級基準線波動推播給家屬會造成警報疲勞並混淆 D1 九級標準。
- **將端側越界或 `systolic <= diastolic` 的異常讀數自動夾值（Clamping）或自動對調**：把辨識錯誤偽裝成合理數字會誘導照護者漏看直接存檔；唯一安全行為是回傳 `null` 強制人工輸入。
- **將藥丸視覺模型設計為通用裸藥身分鑑定器（Pill Identifier）**：學名藥外觀高度重疊，單憑照片鑑定藥品身分屬高風險醫療器材行為，只允許做「與既有登錄外觀差異提醒」。
- **使用真實病人拍攝之藥袋／血壓計／藥丸照片訓練模型，或於裝置磁碟快取推論影像**：違反 `AGENTS.md` § 3.3 資料治理紅線並製造手機端敏感影像殘留風險。

## 驗證與回滾

- **驗證**：
  - **離線評測與契約守門（`#1497`）**：以 `ai-eval/`（`uv run ruff check . && uv run mypy src tests && uv run pytest -v`）鎖定三語禁用詞（`PRE_VISIT_FORBIDDEN_PHRASES`）與三語固定結尾語、28 日 `< 14` 筆棄權 `insufficient_baseline`、LCD 歧義／越界回 `null` 不夾值、PII 遮蔽與 `draft_matches_patient` 比對；各離線 POC 實驗數據留存於 `ai-eval/docs/`。
  - **資料庫重播與 RLS 反向測試（`#1498`、`#1499`）**：正式 migration 必跑 `bun run db:replay`，斷言 `public` 無病人／稽核 Materialized View、所有 View 啟用 `security_invoker = true`、跨家庭／未授權／`anon`／`/share` 存取回空或拒絕、純 viewer 無法讀取 `record_change_logs` 衍生改寫率、`AGENTS.md` § 3.4 核心照護帳號讀寫正常、`04:00` 照護日切齊 `careDay.ts`、刪除來源列後零幽靈向量、未升版同意者走 `pg_trgm` 降級。
  - **前端與原生薄殼實機驗證（`#1480`）**：`bun test` 與 `npx tsc --noEmit` 鎖住 `draftMatchesPatient`、切換病人清草稿、觀察卡 `tone = 'ok'` 不觸發 notifier；待 Epic `#810` 通過後，在 iOS／Android 飛航模式（`network_egress = false`）下實測 `<= 5 MB` 量化模型載入、揮發記憶體釋放與假樣本預填。
- **回滾**：
  - `#1498` 特徵 RPC 與 `#1499` 雙軌向量表皆為純衍生讀取／索引層，不更動既有健康表寫入契約；異常時可立即由前端／RPC 開關切回既有確定性查詢與 `pg_trgm` 搜尋，並安全卸除衍生函式或向量表而零資料遺失。
  - `#1480` Track A 觀察卡與 Track B 端側 Bridge 均由 feature flag 與 `isNativeApp()` 守門；停用開關或移除 `.mlpackage`／`.tflite` 模型資產即可無縫退回手動輸入與既有雲端藥袋草稿流程，不影響任何已儲存之健康紀錄、RLS 或血壓警報鏈。
