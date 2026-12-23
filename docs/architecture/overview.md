<!--
檔案用途：說明家健錄的執行時分層、feature-first 邊界與主要資料流。
所在層：docs/architecture；供跨功能開發先建立整體模型。
主要關聯：TECHNICAL.md 索引、src/App.tsx、src/features、src/lib 與 Supabase 文件。
-->

# 架構總覽 / Architecture Overview

## 分層

家健錄是 Vite + React + TypeScript 的 mobile-first SPA。`src/App.tsx` 負責登入、公開頁與主畫面路由；`src/features/` 以照護領域分組頁面與元件；`src/components/` 放跨功能 UI；`src/lib/` 放資料存取、規則、時間、i18n 與儲存 adapter；`supabase/migrations/` 是資料庫契約。

```text
App shell / session
  ├─ public pages: privacy, terms, health-data-notice, demo
  └─ authenticated shell
       ├─ vitals: input, dashboard, weight
       ├─ medication: today, plans, catalog, admin
       ├─ care-family: daily care, timeline, patients, members
       └─ system-admin: account, export, legal, admin
```

這樣的切分保留 feature 的狀態與測試邊界；不把所有畫面抽成一個巨型 `App`，因為照護流程與管理流程的資料風險不同。

### 系統分層與端到端授權邊界

```mermaid
flowchart TD
    subgraph Client["客戶端 (Client Shell)"]
        SPA["React + TypeScript SPA (Vite / PWA)"]
        Cap["Capacitor Native Shell (iOS / Android)"]
        Cache["localStorage / IndexedDB<br/>(以 patient_id 分區快取)"]
        SPA --- Cache
    end

    subgraph AuthProvider["身分驗證 (Auth Provider)"]
        GIS["Google Identity Services<br/>(ID Token + Nonce)"]
        SupaAuth["Supabase Auth<br/>(JWT Session)"]
        GIS --> SupaAuth
    end

    subgraph SecurityBoundary["資料庫安全邊界 (Database Trust Boundary: PostgreSQL RLS)"]
        Profiles["profiles / household_members"]
        CareAccess["care_access 表 (存取控制核心)<br/>驗證 access.user_id = auth.uid()"]
        Patient["patients 表 (照護對象 UUID)<br/>🔒 Self 也是獨立 patient UUID"]

        subgraph HealthData["健康與照護資料 (Patient-Scoped Tables)"]
            Vitals["vitals (血壓 / 體溫 / 體重)"]
            Med["medications / medication_plans"]
            Timeline["care_timeline_entries (照護事件)"]
        end

        Trigger["BEFORE UPDATE Trigger<br/>🔒 嚴格鎖定 patient_id 不得變更"]
    end

    subgraph AsyncOutbox["非同步副作用與可靠通知 (Asynchronous Outbox)"]
        EdgeFunc["Supabase Edge Functions<br/>(blood-pressure-notifier)"]
        Outbox["personal_notifications_v2 表<br/>(5 狀態原子 Claim Ledger)"]
        DrainWorker["personal-notification-drain"]
        Telegram["Telegram Bot API"]
    end

    SPA -->|"1. 官方按鈕登入"| GIS
    SupaAuth -->|"2. 簽發 JWT Session"| SPA
    SPA -->|"3. 帶 JWT 與 patient_id 存取"| CareAccess
    CareAccess -->|"4. RLS 驗證通過"| HealthData
    HealthData --- Trigger

    SPA -.->|"5. INSERT 成功後非同步觸發 (帶 recordId)"| EdgeFunc
    EdgeFunc -->|"6. 以 caller JWT 重新驗證"| CareAccess
    EdgeFunc -->|"7. 排入通知佇列"| Outbox
    Outbox -->|"8. 條件式原子取單 (claim_token)"| DrainWorker
    DrainWorker -->|"9. 發送通知"| Telegram
```

## 主要資料流

1. Supabase Auth 建立已驗證 session。
2. `useAuth`／tenant adapter 取得 profile、household 與可存取 patient。
3. 頁面只傳遞目前 patient UUID；資料讀寫函式也必須帶明確病人範圍。
4. Supabase RLS 再次檢查登入者與 patient 的關係。
5. 成功資料回到 Dashboard、每日照護、匯出或交接視圖；失敗時 UI 顯示可行動的雙語訊息，詳細錯誤留在維護者可查的 log。

前端的選擇器、email 判斷與 route guard 是減少誤觸的 UX，不是資料安全邊界。

### 照護對象與權限核心關聯模型

```mermaid
erDiagram
    AUTH_USER ||--|| PROFILES : "1對1 帳號資訊"
    PROFILES ||--o{ HOUSEHOLD_MEMBERS : "加入家庭"
    HOUSEHOLDS ||--o{ HOUSEHOLD_MEMBERS : "包含成員"

    PROFILES ||--o{ CARE_ACCESS : "被授權身分 (user_id)"
    PATIENTS ||--o{ CARE_ACCESS : "被照護對象 (patient_id)"

    PATIENTS ||--o{ BLOOD_PRESSURE_RECORDS : "生理量測 (patient_id)"
    PATIENTS ||--o{ MEDICATION_PLANS : "用藥計畫 (patient_id)"
    PATIENTS ||--o{ CARE_TIMELINE : "照護事件 (patient_id)"

    CARE_ACCESS {
        uuid user_id PK "授權的使用者"
        uuid patient_id PK "照護對象 (Self 亦為獨立 UUID)"
        boolean can_record "可否打卡量測"
        boolean can_manage_medication "可否調整藥單"
        boolean is_primary_caregiver "是否為主要照顧者"
    }

    PATIENTS {
        uuid id PK "患者唯一識別碼"
        string display_name "顯示名稱 (例: 媽媽)"
        string subject_type "human 或 pet"
    }

    BLOOD_PRESSURE_RECORDS {
        uuid id PK "量測唯一識別碼"
        uuid patient_id FK "🔒 Trigger 鎖定不可改動"
        int systolic "收縮壓"
        int diastolic "舒張壓"
        int pulse "心跳脈搏"
        uuid recorded_by_user_id FK "操作者 (不代表數值屬於誰)"
        timestamp recorded_at "量測時間"
    }
```

## 讀取層的共用基礎元件

以 patient 為邊界的非同步讀取有三個每次都會遇到、且一旦各自實作就會慢慢漂移的問題。它們各自收斂成一個共用模組，新的資料 hook 應該直接沿用，不要再抄一份：

| 問題 | 共用模組 | 為什麼不各寫一份 |
| --- | --- | --- |
| 切換照護對象時，前一位的查詢比較晚回來 | `src/hooks/useLatestRequest.ts` | 過期結果若被回寫，畫面會把上一位的血壓標成目前對象的數值，直接違反「生理數值必須綁定 `patient_id`」的不變量。`begin()` 回傳的判定函式是唯一的回寫閘門。 |
| Supabase／網路錯誤形狀不一致（`code`／`status`／原生 `TypeError`） | `src/lib/dataErrors.ts` | 過去有四份各自的 `'code' in error` 型別窄化，已經開始漂移——體溫少了「連線／設定有問題」這個分支。判斷收斂後兩邊行為自動一致。 |
| 離線快取與本機儲存的 JSON 壞掉、欄位型別錯置、儲存被停用或容量已滿 | `src/lib/localCache.ts`、`src/lib/storageJson.ts` | `localStorage` 在 Safari 無痕模式會直接 throw，容量滿時 `setItem` 會丟 `QuotaExceededError`；這些都只該降級成「這次沒有離線備份」，不能讓剛成功的線上讀取失敗。所有 `localStorage`／`sessionStorage` 反序列化一律走 `unknown`＋純函式結構驗證（`storageJson.ts`，不引入重型 schema 套件以維持 PWA bundle 輕巧）：一般快取／偏好壞掉時清掉單一 key 退回預設值、不印出原始值且不影響其他病人快取；用藥順序待補送證據（`medicationSequencePending.ts`）則刻意 fail-closed 保留原鍵並警示，避免靜默遺失已給藥紀錄。`patientScopedCacheKey()` 讓快取分區在 key 層就綁定病人。 |
| 編譯期把 `user_id`、`household_id` 或裸字串誤傳成 `patient_id`／跨邊界混用（§ 3.5） | `src/types/ids.ts` | 定義零執行期成本的 `PatientId`／`UserId`／`HouseholdId` Branded Type（不同 `unique symbol`）；僅在已驗證授權出口（`lib/auth.ts` 的 `profiles`／`care_access`、`lib/tenant.ts` 家庭與病人查詢、`lib/adminHouseholds.ts` 後台回應驗證、`lib/caregiverInvitations.ts` 邀請列表與離線佇列反序列化守門）簽發對應品牌，並在病人分區快取、離線寫入佇列、核心血壓寫入／讀取、家庭管理、照護邀請與家庭 Premium 後台邊界由 TypeScript 編譯期擋下跨身分混用（issue #1458 與 `HouseholdId` 延伸；負向斷言見 `tests/unit/fixtures/brandedIdsTypeAssertions.ts`）。 |
| 血壓寫入遇到暫時性網路錯誤 | `src/lib/bloodPressurePendingQueue.ts`、`src/lib/bloodPressureRecords.ts` | pending queue 只收暫時性寫入失敗，並以病人／帳號 storage key 與固定 client UUID 去重；RLS／配額錯誤不重試，通知副作用也不跟著盲目重播。補送涵蓋這個帳號所有照護對象，不只畫面上那位（issue #1125）；補送器 `src/features/vitals/hooks/useBloodPressureQueueCoordinator.ts` 掛在 App 殼層，登入後不論分頁都在（issue #1138）。 |
| 服藥打卡遇到暫時性網路錯誤 | `src/lib/medication/medicationPendingQueue.ts`、`src/lib/pendingWriteQueue.ts` | 與血壓共用佇列基礎，但去重鍵是劑次本身 `(patient_id, plan_id, care_date, dose_number)`，對齊資料庫唯一索引；同一劑不論重按、重送或兩台手機各自離線打卡都只留一筆，衝突時伺服器那筆為準。 |

### 離線寫入排隊與重試冪等性流程

```mermaid
flowchart TD
    Start(["看護輸入量測或服藥打卡"]) --> CheckOnline{"檢查目前網路連線"}

    CheckOnline -- 線上 (Online) --> SendDB["發送寫入請求至 Supabase"]
    CheckOnline -- 斷線 (Offline) --> EnqueueLocal["寫入本機 pendingQueue<br/>標記 client UUID 或 (patient_id, plan_id, date, dose)"]

    SendDB --> DBResp{"伺服器回應"}
    DBResp -- 201 成功 --> Success(["立即更新畫面，流程結束"])
    DBResp -- 暫時性網路錯誤 (5xx / Timeout) --> EnqueueLocal
    DBResp -- 永久性錯誤 (400 / 403 RLS) --> ShowError(["顯示可行動雙語錯誤，不重試"])

    EnqueueLocal --> Coordinator["Coordinator 監聽 online 事件與定時輪詢"]
    Coordinator --> NetBack["網路恢復連線"]
    NetBack --> Replay["Coordinator 逐筆重放佇列寫入"]

    Replay --> CheckReplay{"資料庫寫入結果"}
    CheckReplay -- 成功寫入 --> RemoveQueue["自本機佇列清除"]
    CheckReplay -- 23505 唯一鍵衝突<br/>(先前請求已成功寫入) --> HandleConflict["以 'already-existed' 判定成功<br/>清除佇列，防止重複寫入"]
    CheckReplay -- 仍為網路失敗 --> KeepQueue["保留於佇列，等待下次重試"]

    RemoveQueue --> SyncDone(["背景同步完成"])
    HandleConflict --> SyncDone
```

`dataErrors` 的訊息函式一律回傳 `LocalizedText` 而不是已經選好語言的字串。這是刻意的型別設計：呼叫端只能透過 `text()`／`localized()` 顯示，因此憲法要求的「兩種語言都要有、畫面只顯示一種」在編譯期就被強制，不可能再出現把中印文用斜線串成一句丟到畫面上的寫法。同理，資料庫原始錯誤只進 `console`，畫面永遠只拿到看護能據以行動的雙語句子。

## UI 與效能設計

- 主 shell 使用 `dvh`、flex column 與固定底部 tab；可捲動內容只在 main 區域捲動，避免 iOS fixed 元件跳位。
- Dashboard 與管理頁允許內容捲動；輸入頁優先保留量測按鈕、時鐘與狀態提示。
- Feature-first 模組讓後續新增功能能以頁面、資料 adapter、測試一起移動；不另引入路由套件來解決少量公開頁。
- Vercel Speed Insights 掛在 `src/main.tsx`，因為公開頁、登入頁與 app 內頁都需要同一個生命週期。
- Code splitting 與 PWA precache 必須一起驗證；動態 chunk 不能被錯誤的快取策略變成舊版入口。

## 外部服務

Supabase 負責 Auth、Postgres、RLS、RPC 與帶 caller session 的 Edge Function；Vercel 負責前端建置與 hosting；Telegram 是可失敗的通知副作用，不得阻塞健康資料成功儲存。舊 Cloudflare Worker（曾為尚未更新的前端 bundle 保留相容性）已於 2026-09-07 停用並自 repo 移除；健康通知全程只走 Supabase Edge Function。

血壓通知流程是「Supabase INSERT 成功後，前端非同步呼叫 `blood-pressure-notifier`」；Function 透過登入者 JWT／RLS 重新取得精確紀錄與病人名稱，從 JWT 取得提交者，再用 server secret 呼叫 Telegram。Function 失敗只記錄，不回滾已成功的健康紀錄。Vercel Speed Insights 掛在入口 provider，因為公開頁、GIS 登入頁與登入後畫面都屬於需要觀測的前端生命週期。

### 生理數據儲存與可靠通知去耦循序圖

```mermaid
sequenceDiagram
    autonumber
    actor Caregiver as 看護 / 家屬 (Client PWA)
    participant DB as Supabase PostgreSQL (RLS)
    participant Edge as Edge Function (blood-pressure-notifier)
    participant Outbox as Outbox Queue (personal_notifications_v2)
    participant Drain as Drain Worker (personal-notification-drain)
    participant TG as Telegram API

    Caregiver->>DB: 1. INSERT 血壓紀錄 (指定 patient_id, client UUID)
    Note over DB: RLS 驗證 auth.uid() 具有 care_access<br/>BEFORE UPDATE Trigger 鎖定 patient_id
    DB-->>Caregiver: 2. 寫入成功 (201 Created)
    Note over Caregiver: 前端畫面立即呈現健康數值！<br/>核心資料已安全保存，絕不因後續通知失敗而回滾

    rect rgb(240, 248, 255)
    Note over Caregiver,TG: 非同步副作用 (Asynchronous Notification Flow)
    Caregiver-)Edge: 3. 非同步呼叫 (帶 caller JWT, recordId, patientId)
    Edge->>DB: 4. 用 caller JWT 重新透過 RLS 讀取紀錄
    Note over Edge: 驗證 recorded_by 與 JWT email 一致<br/>依醫療規則計算警示等級
    Edge->>Outbox: 5. 呼叫 RPC 排入個人化通知 (enqueue_personal_notifications)
    Edge-->>Caregiver: 6. 回應 sharedTelegram: not_subscribed / queued

    loop 排程拉取 (Drain Loop)
        Drain->>Outbox: 7. 條件式 UPDATE 原子領取單據 (reserve_delivery_v2)
        Outbox-->>Drain: 回傳 claimed=true 與 claim_token
        Drain->>TG: 8. 發送個人化警示通知
        alt 發送成功 (200 OK)
            Drain->>Outbox: 9a. resolve 寫入 status='sent'
        else 網路超時 / 暫時性錯誤 (5xx)
            Drain->>Outbox: 9b. resolve 寫入 status='delivery_unknown'<br/>(不盲目重試，防止重複推播打擾家屬)
        end
    end
    end
```

Code splitting 只在可由 PWA precache 正確管理時採用；動態 chunk 不應被舊 service worker 長期保留。這是效能設計與離線設計的交界，修改其中一方要連同另一方驗證。

## 不採用的架構替代

- 不把人與寵物拆成兩個 app，因為家庭授權、時間線與藥品目錄會重複。
- 不把所有資料寫入 localStorage，因為跨裝置服藥與照護交接需要同一份 server truth。
- 不以 email／姓名作 patient primary key，因為資料搬遷、同名與家庭成員變更都會破壞識別。
- 不以前端 feature flag 代替 RLS，因為 anon key 本來就會出現在瀏覽器。
