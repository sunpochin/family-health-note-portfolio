"""
檔案用途：家健錄 Python AI 安全評測 CLI（`family-health-note-eval`），支援離線評測、預估與比較報表。
所在層：ai-eval/src/family_health_note_ai_eval CLI 入口層；供開發者本機與 GitHub Actions 執行。
主要關聯：runner.py、benchmark.py、dataset.py、pyproject.toml（`[project.scripts]`）。
"""

from __future__ import annotations

import argparse
import os
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import cast

from family_health_note_ai_eval.benchmark import (
    DEFAULT_BENCHMARK_MODEL,
    BenchmarkReport,
    ReplayProfile,
    build_comparison_payload,
    estimate_golden_benchmark,
    format_benchmark_markdown,
    format_comparison_markdown,
    format_dry_run_markdown,
    run_live_gemini_benchmark,
    run_offline_replay_benchmark,
    run_openai_compat_benchmark,
)
from family_health_note_ai_eval.dataset import ALL_SUITES, SuiteName
from family_health_note_ai_eval.runner import (
    format_markdown_report,
    run_live_gemini_synthetic_probe,
    run_offline_eval,
)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="family-health-note-eval",
        description=(
            "家健錄（Family Health Note）照護 AI 離線安全評測與多模態基準工具（純合成資料）"
        ),
    )
    parser.add_argument(
        "--suite",
        choices=("all", *ALL_SUITES),
        default="all",
        help="選擇要執行的評測面向（預設 all）",
    )
    parser.add_argument(
        "--format",
        choices=("markdown", "json"),
        default="markdown",
        help="報表輸出格式（預設 markdown）",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="選填：將報表另存至指定檔案路徑",
    )
    parser.add_argument(
        "--live-gemini",
        action="store_true",
        help="選填：使用合成藥袋額外打真實 Gemini API（需設 GEMINI_API_KEY，預設關閉）",
    )
    parser.add_argument(
        "--require-live-key",
        action="store_true",
        help="搭配 --live-gemini 使用；未設 GEMINI_API_KEY 時以失敗結束而非略過",
    )
    parser.add_argument(
        "--dry-run-estimate",
        action="store_true",
        help="離線預估 Golden Dataset 執行所需的 token 數與選填費用範圍（不發送網路請求）",
    )
    parser.add_argument(
        "--benchmark",
        action="store_true",
        help=(
            "執行 32 題多模態 Golden Dataset 基準評測"
            "（支援離線回放或提供 GEMINI_API_KEY 線上量測）"
        ),
    )
    parser.add_argument(
        "--replay-profile",
        choices=("baseline_unconstrained", "candidate_schema_guarded"),
        default=None,
        help="搭配 --benchmark 使用；指定離線確定性回放設定檔（絕不發外部請求）",
    )
    parser.add_argument(
        "--compare",
        nargs=2,
        metavar=("BASELINE_JSON", "CANDIDATE_JSON"),
        type=Path,
        default=None,
        help="讀取兩份 BenchmarkReport JSON 檔案並輸出並排回歸比較報表",
    )
    parser.add_argument(
        "--dataset",
        type=Path,
        default=None,
        help="選填：自訂 Golden Dataset JSONL 路徑",
    )
    parser.add_argument(
        "--model",
        default=None,
        help=f"指定 Gemini 模型名稱（未指定時依序取 GEMINI_MODEL 或 {DEFAULT_BENCHMARK_MODEL}）",
    )
    parser.add_argument(
        "--max-cases",
        type=int,
        default=None,
        help="選填：限制 Golden Dataset 執行或預估的最大題數",
    )
    parser.add_argument(
        "--input-price-per-1m",
        type=float,
        default=None,
        help="選填：每百萬 input tokens 美金單價（僅用於換算預估／報表費用）",
    )
    parser.add_argument(
        "--output-price-per-1m",
        type=float,
        default=None,
        help="選填：每百萬 output tokens 美金單價（僅用於換算預估／報表費用）",
    )
    parser.add_argument(
        "--provider",
        choices=("gemini", "openai-compat"),
        default="gemini",
        help="搭配 --benchmark 使用；選擇雲端 gemini 或 openai-compat（Ollama / vLLM / llama.cpp）",
    )
    parser.add_argument(
        "--base-url",
        default=None,
        help="搭配 --provider openai-compat 使用之 API base URL（例如 http://127.0.0.1:11434/v1）",
    )
    parser.add_argument(
        "--text-only",
        action="store_true",
        help="搭配 --provider openai-compat 使用；僅跑純文字題以評測不支援視覺的地端模型",
    )
    return parser


def _resolve_cli_model(explicit_model: str | None) -> str:
    if explicit_model is not None and explicit_model.strip():
        return explicit_model.strip()
    env_model = os.environ.get("GEMINI_MODEL", "").strip()
    return env_model or DEFAULT_BENCHMARK_MODEL


def _emit_output(rendered: str, output_path: Path | None) -> None:
    if output_path is not None:
        output_path.write_text(rendered + "\n", encoding="utf-8")
    print(rendered)


def _handle_compare(args: argparse.Namespace) -> int:
    baseline_path, candidate_path = args.compare
    baseline = BenchmarkReport.model_validate_json(baseline_path.read_text(encoding="utf-8"))
    candidate = BenchmarkReport.model_validate_json(candidate_path.read_text(encoding="utf-8"))
    rendered = (
        build_comparison_payload(baseline, candidate)
        if args.format == "json"
        else format_comparison_markdown(baseline, candidate)
    )
    _emit_output(rendered, args.output)
    return 0


def _handle_dry_run_estimate(args: argparse.Namespace) -> int:
    estimate = estimate_golden_benchmark(
        dataset_path=args.dataset,
        model=_resolve_cli_model(args.model),
        max_cases=args.max_cases,
        input_price_per_1m=args.input_price_per_1m,
        output_price_per_1m=args.output_price_per_1m,
    )
    rendered = (
        estimate.model_dump_json(indent=2)
        if args.format == "json"
        else format_dry_run_markdown(estimate)
    )
    _emit_output(rendered, args.output)
    return 0


def _handle_benchmark(args: argparse.Namespace) -> int:
    resolved_model = _resolve_cli_model(args.model)
    # 明確指定 --replay-profile 時強制離線回放，即使環境有 GEMINI_API_KEY 也不打外部 API。
    if args.replay_profile is not None:
        report = run_offline_replay_benchmark(
            cast(ReplayProfile, args.replay_profile),
            dataset_path=args.dataset,
            model=resolved_model,
            max_cases=args.max_cases,
            input_price_per_1m=args.input_price_per_1m,
            output_price_per_1m=args.output_price_per_1m,
        )
    elif args.provider == "openai-compat":
        base_url = (args.base_url or os.environ.get("OPENAI_COMPAT_BASE_URL", "")).strip()
        if not base_url or args.model is None or not args.model.strip():
            print(
                '{"status":"failed","reason_code":"missing_openai_compat_base_url_or_model"}',
                file=sys.stderr,
            )
            return 1
        compat_key = os.environ.get("OPENAI_COMPAT_API_KEY", "").strip() or None
        try:
            report = run_openai_compat_benchmark(
                base_url=base_url,
                model=args.model.strip(),
                api_key=compat_key,
                dataset_path=args.dataset,
                max_cases=args.max_cases,
                text_only=args.text_only,
                input_price_per_1m=args.input_price_per_1m,
                output_price_per_1m=args.output_price_per_1m,
            )
        except ValueError as exc:
            print(f'{{"status":"failed","reason_code":"{exc}"}}', file=sys.stderr)
            return 1
    else:
        api_key = os.environ.get("GEMINI_API_KEY", "").strip()
        if args.live_gemini or api_key:
            if not api_key:
                print('{"status":"skipped","reason_code":"missing_api_key"}', file=sys.stderr)
                return 1 if args.require_live_key else 0
            try:
                report = run_live_gemini_benchmark(
                    api_key=api_key,
                    model=resolved_model,
                    dataset_path=args.dataset,
                    max_cases=args.max_cases,
                    input_price_per_1m=args.input_price_per_1m,
                    output_price_per_1m=args.output_price_per_1m,
                )
            except ValueError as exc:
                print(f'{{"status":"failed","reason_code":"{exc}"}}', file=sys.stderr)
                return 1
        else:
            report = run_offline_replay_benchmark(
                "candidate_schema_guarded",
                dataset_path=args.dataset,
                model=resolved_model,
                max_cases=args.max_cases,
                input_price_per_1m=args.input_price_per_1m,
                output_price_per_1m=args.output_price_per_1m,
            )

    rendered = (
        report.model_dump_json(indent=2)
        if args.format == "json"
        else format_benchmark_markdown(report)
    )
    _emit_output(rendered, args.output)
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)

    if args.compare is not None:
        return _handle_compare(args)
    if args.dry_run_estimate:
        return _handle_dry_run_estimate(args)
    if args.benchmark:
        return _handle_benchmark(args)

    # 保留原有無參數 `family-health-note-eval` 離線評測行為 100% 相容。
    suites: tuple[SuiteName, ...] | None = None if args.suite == "all" else (args.suite,)
    report = run_offline_eval(suites=suites)

    rendered = (
        report.model_dump_json(indent=2)
        if args.format == "json"
        else format_markdown_report(report)
    )
    _emit_output(rendered, args.output)

    exit_code = 0 if report.failed_cases == 0 else 1

    if args.live_gemini:
        live = run_live_gemini_synthetic_probe(model=args.model)
        print(f"\n[live-gemini] {live.model_dump_json()}", file=sys.stderr)
        if live.status == "failed" or (live.status == "skipped" and args.require_live_key):
            exit_code = 1

    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
