# 檔案用途：以非 root 最小化容器打包 python-sidecar，供雲端或本機隔離啟動 FastAPI 服務。
# 所在層：python-sidecar 部署層；建置上下文須設為 repo root（需同時存取 ai-eval 與 python-sidecar）。
# 主要關聯：python-sidecar/pyproject.toml、ai-eval/pyproject.toml、docs/product/voice-care-python-sidecar.md。

FROM ghcr.io/astral-sh/uv:0.11.31 AS uv-bin
FROM python:3.13-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy

COPY --from=uv-bin /uv /uvx /usr/local/bin/

RUN useradd --create-home --shell /usr/sbin/nologin appuser
WORKDIR /app

# 明確白名單只複製 Python 原始碼與型別標記，並搭配 Dockerfile.dockerignore 雙重阻擋
# __pycache__、*.pyc、.env* 與本機測試音檔誤包進映像層。
COPY ai-eval/pyproject.toml ai-eval/uv.lock ai-eval/README.md ./ai-eval/
COPY ai-eval/src/family_health_note_ai_eval/*.py ai-eval/src/family_health_note_ai_eval/py.typed ./ai-eval/src/family_health_note_ai_eval/
COPY python-sidecar/pyproject.toml python-sidecar/uv.lock python-sidecar/README.md ./python-sidecar/
COPY python-sidecar/src/family_health_note_voice_sidecar/*.py python-sidecar/src/family_health_note_voice_sidecar/py.typed ./python-sidecar/src/family_health_note_voice_sidecar/

WORKDIR /app/python-sidecar
RUN uv sync --frozen --no-dev && chown -R appuser:appuser /app

USER appuser
EXPOSE 8080

# 直接使用 venv 內的 Python 執行標準庫健康檢查，避免系統 python 缺少套件且不額外啟動子程序環境。
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/app/python-sidecar/.venv/bin/python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=3).read()"]

CMD ["/app/python-sidecar/.venv/bin/uvicorn", "family_health_note_voice_sidecar.app:app", "--host", "0.0.0.0", "--port", "8080"]
