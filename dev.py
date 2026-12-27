"""Native dev launcher. Requires running PostgreSQL and Redis, installed dependencies and web/realtime builds."""
from pathlib import Path
import os
import subprocess
import sys
import time

from dotenv import dotenv_values

root = Path(__file__).resolve().parent
env = {**dotenv_values(root / ".env"), **dotenv_values(root / ".local/native.env"), **os.environ}
env = {key: value for key, value in env.items() if value is not None}
for key in ("DATABASE_URL", "REDIS_URL", "JWT_SECRET", "INTERNAL_SECRET"):
    if not env.get(key):
        sys.exit(f"Missing {key}")
env.setdefault("API_URL", "http://127.0.0.1:8000")
env.setdefault("REALTIME_URL", "http://127.0.0.1:4000")
children = []

def start(args, directory, **overrides):
    child_env = {**env, **overrides}
    if "worker.py" not in args:
        for key in ("DEEPSEEK_API_KEY", "DEEPSEEK_BUDGET_USD", "DEEPSEEK_RESERVE_USD"):
            child_env.pop(key, None)
    if "uvicorn" not in args:
        child_env.pop("PASCAL_API_KEY", None)
    if directory == "web":
        for key in ("DATABASE_URL", "JWT_SECRET", "INTERNAL_SECRET", "POSTGRES_PASSWORD", "REDIS_URL"):
            child_env.pop(key, None)
    children.append(subprocess.Popen(args, cwd=root / directory, env=child_env))

try:
    start([sys.executable, "-m", "uvicorn", "main:app", "--port", "8000"], "api")
    start([sys.executable, "worker.py"], "api")
    for port in ["4000", "4001"]:
        start(["node", "dist/main.js"], "realtime", PORT=port)
    start(["node", "node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--strictPort"], "web")
    start(["node", "node_modules/vite/bin/vite.js", "preview", "--host", "127.0.0.1", "--strictPort"], "web")
    while all(p.poll() is None for p in children):
        time.sleep(1)
    sys.exit("A service exited. Check service logs above.")
except KeyboardInterrupt:
    pass
finally:
    for child in children:
        if child.poll() is None:
            child.terminate()
    for child in children:
        try:
            child.wait(timeout=8)
        except subprocess.TimeoutExpired:
            child.kill()
