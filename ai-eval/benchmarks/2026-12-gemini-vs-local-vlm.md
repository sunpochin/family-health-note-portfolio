<!--
檔案用途：記錄 32 題純合成藥袋 Golden Dataset 的雲端 Gemini 與本地 Ollama VLM 實測比較表，以及 Apple M4 Pro 本地吞吐數據。
所在層：ai-eval/benchmarks；純合成基準實測紀錄，供架構選型與公開作品集展示，不含真實病人資料或 API 金鑰。
主要關聯：ai-eval/README.md、ai-eval/src/family_health_note_ai_eval/benchmark.py、docs/operations/ai-eval-harness.md、Issue #1512、#1513、#1538。
-->

# 藥袋多模態評測：雲端 Gemini vs 本地 VLM 實測基準（2026-12）

> **資料邊界聲明**：本報告所有題目、圖片與識別字皆來自 100% 純合成資料集 [`medication_golden_v1.jsonl`](../datasets/medication_golden_v1.jsonl)（24 題純合成文字＋8 張合成藥袋 PNG，基線 commit `caecea0d`），僅以執行期環境變數實測，無任何真實病患資料或金鑰寫入版控。

## 1. 32 題多模態 Golden Dataset 實測總表（雲端 vs 地端）

| 組別 / 模型設定 | Passed | Fatal Rate | Major Rate | Minor Rate | Dose Exact | Form Acc | Null Abstention | PII Leak | JSON Valid | Latency p50 / p95 (ms) | Prompt Tok | Output Tok | Thinking Tok | Total Tok |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **組 1：現況基線** (`gemini-4-hydrogen`, default) | 26/32 | 3.12% (1) | 15.62% (5) | 37.50% (12) | 100.00% | 96.97% | 100.00% | 0.00% | 100.00% | 3173.9 / 5106.3 | 30,474 | 2,126 | **17,716** | **50,316** |
| **組 2A：同模型加 `thinkingBudget: 0` + `maxOutputTokens: 512`** (`gemini-4-hydrogen`) | 21/32 | 0.00% (0) | **34.38% (11)** | 18.75% (6) | 72.73% | 72.73% | **50.00%** | 0.00% | **75.00%** | 2571.3 / 3415.2 | 30,474 | 2,228 | **10,238** | 42,940 |
| **組 2B：輕量模型** (`gemini-3.5-flash-lite`, `maxOutputTokens: 512`, 無 `thinkingConfig`) | 18/32 | **0.00% (0)** | 43.75% (14) | 3.12% (1) | **100.00%** | **100.00%** | **100.00%** | **0.00%** | **100.00%** | **708.7 / 1202.7** | **17,314** | 3,052 | **0** | **20,366** |
| **組 4：地端 VLM** (`qwen2.5vl:7b` via Ollama) | 16/32 | 31.25% (10) | 31.25% (10) | 56.25% (18) | 90.91% | 72.73% | 75.00% | 0.00% | 100.00% | 2386.7 / 7776.8 | 18,196 | 2,803 | 0 | 20,999 |

## 2. 關鍵工程發現（靠 Eval 在上線前攔截的高風險陷阱）

1. **攔截高風險參數陷阱：`thinkingBudget: 0` + `maxOutputTokens: 512` 會擠爆輸出截斷 JSON**
   - `gemini-4-hydrogen` 在傳入 `thinkingConfig: { thinkingBudget: 0 }` 時，仍強制輸出 `10,238` 個 thinking tokens（僅較基線減少 `42.2%`）。
   - Gemini API 的 `maxOutputTokens: 512` 將 `thinkingTokens` 一併計入 512 上限，導致組 2A 有 **8/32 題（25%）** 在思考階段就撞上限而截斷 JSON（`invalid_json`），使 `JSON Valid` 從 `100%` 暴跌至 `75%`、`Null Abstention` 從 `100%` 跌至 `50%`。
   - **架構決策**：拒絕未經實測就盲目壓低 `maxOutputTokens`；針對結構化藥袋辨識改評估預設零 thinking tokens 的輕量模型搭配 Prompt 調校。
2. **輕量模型展現成本／延遲／安全上限潛力（`gemini-3.5-flash-lite`）**
   - 在本批 32 題實測中達成 **Fatal 0.00%**、**Dose Exact 100.00%**、**Form Acc 100.00%**、**Null Abstention 100.00%**、**PII Leak 0.00%**、**JSON Valid 100.00%**。
   - 相較現況基線：**p50 延遲下降 77.7%**（`3173.9 → 708.7 ms`）、**p95 延遲下降 76.4%**（`5106.3 → 1202.7 ms`）、**總 Token 下降 59.5%**（`50,316 → 20,366`）。
   - 目前的主要缺口為 `Major Rate 43.75%`（欄位漏填或次要時機遺漏），已收斂為獨立 Prompt 優化議題（目標將 Major 壓低至 `≤ 15%` 後再評估切換線上預設模型）。
3. **地端 7B VLM 的誠實能力邊界**
   - `qwen2.5vl:7b` 在繁中／印尼文混排與劑型細分場景出現 `31.25%` Fatal Rate（含劑型混淆與棄權不足），證明在無雲端外送約束的既有同意流程下，不宜直接以地端 7B 取代雲端多模態模型；需有 Eval 數據把關才能做模型降級決策。

## 3. 本機硬體推論吞吐基準（Apple M4 Pro 24 GB / Ollama）

| 指標 (`num_ctx: 8192`, `num_predict: 256`, `temperature: 0`) | `qwen2.5-coder:7b` (穩定態) | `qwen2.5-coder:14b` (冷啟動) | `qwen2.5-coder:14b` (穩定態) |
| --- | ---: | ---: | ---: |
| Model / VRAM (`ollama ps`) | `5.0 GB` (`100% GPU`) | `10 GB` (`100% GPU`, `llamacpp`) | `10 GB` (`100% GPU`, `llamacpp`) |
| Load Duration | `0.00 s` (冷啟動 `3.58 s`) | `7.51 s` | `0.01 s` |
| Prompt Eval | `2,726 tok` @ **`364.9 tok/s`** | `120 tok` @ `158.9 tok/s` | `6,621 tok` @ **`143.2 tok/s`** |
| Decode Speed | `256 tok` @ **`44.7 tok/s`** | `256 tok` @ **`24.94 tok/s`** | `256 tok` @ **`18.48 tok/s`** |
| Memory Pressure / Swap 增量 | — | `memory_pressure free: 44% → 20%` | `+6,072.63 MB` swap |

## 4. 本機重現指令（純離線預設，零 API 費用）

```bash
cd ai-eval
uv sync --frozen
uv run family-health-note-eval --dry-run-estimate --input-price-per-1m 0.5 --output-price-per-1m 1.5
uv run family-health-note-eval --benchmark --replay-profile baseline_unconstrained --format json --output /tmp/baseline.json
uv run family-health-note-eval --benchmark --replay-profile candidate_schema_guarded --format json --output /tmp/candidate.json
uv run family-health-note-eval --compare /tmp/baseline.json /tmp/candidate.json
```
