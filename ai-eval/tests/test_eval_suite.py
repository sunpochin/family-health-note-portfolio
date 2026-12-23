"""
檔案用途：驗證離線評測總管線（run_offline_eval）、報表渲染與 CLI 的端到端測試。
所在層：ai-eval/tests 整合測試層。
主要關聯：family_health_note_ai_eval.runner、family_health_note_ai_eval.cli、family_health_note_ai_eval.dataset。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from family_health_note_ai_eval.cli import main
from family_health_note_ai_eval.dataset import ALL_SUITES
from family_health_note_ai_eval.runner import (
    EvalReport,
    format_markdown_report,
    run_live_gemini_synthetic_probe,
    run_offline_eval,
)


def test_offline_eval_all_suites_pass_with_full_coverage() -> None:
    report = run_offline_eval()
    assert report.mode == "offline-synthetic"
    assert report.total_cases >= 24
    assert report.failed_cases == 0
    assert report.passed_cases == report.total_cases
    assert report.pass_rate == 100.0
    assert tuple(s.suite for s in report.suite_summaries) == ALL_SUITES

    markdown = format_markdown_report(report)
    assert "# 家健錄 AI 安全評測報表（Synthetic Eval）" in markdown
    assert "## 失敗項目" not in markdown


def test_cli_json_and_output_file(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    out_file = tmp_path / "eval-report.json"
    code = main(["--format", "json", "--output", str(out_file)])
    assert code == 0

    stdout = capsys.readouterr().out
    parsed_stdout = EvalReport.model_validate_json(stdout)
    parsed_file = EvalReport.model_validate_json(out_file.read_text(encoding="utf-8"))
    assert parsed_stdout == parsed_file
    assert parsed_stdout.failed_cases == 0


def test_cli_single_suite_markdown(capsys: pytest.CaptureFixture[str]) -> None:
    code = main(["--suite", "trilingual_consistency", "--format", "markdown"])
    assert code == 0
    out = capsys.readouterr().out
    assert "`trilingual_consistency`" in out
    assert "`dose_schema`" not in out


def test_cli_live_gemini_skips_cleanly_without_api_key(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    # 預設未設定金鑰時不阻擋本機或新 fork，回傳 0 並在 stderr 明確標示 skipped。
    assert main(["--suite", "dose_schema", "--live-gemini"]) == 0
    err = capsys.readouterr().err
    assert '"status":"skipped"' in err
    assert '"reason_code":"missing_api_key"' in err

    # 明確要求 --require-live-key 時必須 fail-closed 回傳 1。
    assert main(["--suite", "dose_schema", "--live-gemini", "--require-live-key"]) == 1


def test_live_probe_rejects_path_traversal_model_names() -> None:
    for bad_model in ("../evil", "gemini..preview", "models/evil", "-bad-start", ""):
        if not bad_model:
            continue
        res = run_live_gemini_synthetic_probe(api_key="synthetic-unused-key", model=bad_model)
        assert res.status == "failed"
        assert res.reason_code == "invalid_model_name"
