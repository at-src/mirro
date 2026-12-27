"""Disposable native release lab. No production env files or provider credentials."""
import asyncio
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from urllib.error import HTTPError
from contextlib import ExitStack

import asyncpg

ROOT = Path(__file__).resolve().parents[1]
LAB = ROOT / "tests"
FRONT, API, RT1, RT2, PG, REDIS, STUB, WEB_HEALTH = range(18170,18178)
HOST = "127.0.0.1"
CADDY = os.getenv("CADDY_BIN", "caddy")
STATIC_ROOT = Path(os.getenv("LAB_WEB_DIST", ROOT/"web/dist")).resolve()
RT_MAIN = Path(os.getenv("LAB_RT_MAIN", ROOT/"realtime/dist/main.js")).resolve()
logs = Path(tempfile.mkdtemp(prefix="mirro-checks-"))
print("Verification logs", logs, flush=True)
env = {k:v for k,v in os.environ.items() if k.upper() in {
    "PATH","HOME","TEMP","TMP","SYSTEMROOT","WINDIR","LOCALAPPDATA","APPDATA",
    "COMSPEC","USERPROFILE","PROGRAMFILES","PROGRAMFILES(X86)","CHROME_PATH","LANG",
    "PATHEXT","PROGRAMDATA","NODE_EXTRA_CA_CERTS","PLAYWRIGHT_BROWSERS_PATH","LC_ALL"
}}
env.update(BASE_URL=f"http://{HOST}:{FRONT}", PYTHONUTF8="1", PYTHONUNBUFFERED="1")
password = secrets.token_hex(20)
config = dict(DATABASE_URL=f"postgresql://mirro:{password}@{HOST}:{PG}/mirro_release_test",
              REDIS_URL=f"redis://{HOST}:{REDIS}/0", INTERNAL_SECRET=secrets.token_hex(32),
              JWT_SECRET=secrets.token_hex(32), ENABLE_EVAL="true",
              API_URL=f"http://{HOST}:{API}", REALTIME_URL=f"http://{HOST}:{RT1}",
              REALTIME_FALLBACK_URL=f"http://{HOST}:{RT2}", LAB_FIXTURE_PORT=str(STUB),
              RT_BIND=HOST, TMPDIR=str(logs), TEMP=str(logs), TMP=str(logs))
children = {}
stack = ExitStack()


def spawn(name, command, settings, cwd=ROOT):
    log = stack.enter_context((logs / (name+".log")).open("ab"))
    children[name] = subprocess.Popen(command, cwd=cwd, env={**env, **settings},
                                     stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)


def stop(name):
    child = children.pop(name)
    if child.poll() is None:
        child.kill()
    child.wait(timeout=15)


def wait(name, port, path="/health"):
    until = time.monotonic()+75
    while time.monotonic() < until and children[name].poll() is None:
        try:
            with urllib.request.urlopen(f"http://{HOST}:{port}{path}",timeout=2) as res:
                if res.status == 200:
                    return
        except OSError:
            time.sleep(.15)
    raise RuntimeError(f"Readiness failed for {name}. Inspect {logs}")


def realtime(n):
    port = [RT1,RT2][n-1]
    name = f"rt{n}"
    spawn(name, ["node","--require",str(LAB/"metrics.cjs"),str(RT_MAIN)],
          {**config,"PORT":str(port),"MEMORY_LOG":str(logs/f"{name}.json")}, ROOT/"realtime")
    wait(name, port)


def storage(command):
    stores.stdin.write((command+"\n").encode())
    stores.stdin.flush()
    if stores.stdout.readline().strip() != b"READY":
        raise RuntimeError("Test store unavailable. See stores.log")
    if command in (password, "postgres-restart"):
        # pg_ctl waits inside Linux. WSL may still be reconnecting the
        # Windows loopback port used by the API and both Node processes.
        asyncio.run(wait_for_database())


async def wait_for_database():
    deadline = time.monotonic() + 15
    while True:
        try:
            db = await asyncpg.connect(config["DATABASE_URL"], timeout=2)
            try:
                await db.execute("SELECT 1", timeout=2)
                return
            finally:
                await db.close(timeout=2)
        except (OSError, asyncpg.CannotConnectNowError, asyncpg.PostgresConnectionError):
            if time.monotonic() >= deadline:
                raise
            await asyncio.sleep(0.15)


async def stats():
    db=await asyncpg.connect(config["DATABASE_URL"])
    try:
        for r in await db.fetch("""SELECT left(regexp_replace(query,'[[:space:]]+',' ','g'),65) AS statement,
               calls, round(total_exec_time::numeric,1) AS total_ms, round(mean_exec_time::numeric,3) AS mean_ms
               FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
               AND calls>10 ORDER BY total_exec_time DESC LIMIT 8"""):
            print(dict(r))
        print("Snapshot and tail",dict(await db.fetchrow(
            """SELECT seq, checkpoint, octet_length(snapshot) AS bytes FROM rt_boards ORDER BY seq DESC LIMIT 1""")))
    finally:
        await db.close()


def run(script, *args, **options):
    print("Checking",script,flush=True)
    subprocess.run(["node",script,*args],env={**env,**options},cwd=ROOT/"web",
                   check=True,timeout=480)


def faults():
    child = subprocess.Popen(["node","tests/blackbox.mjs","--faults"],cwd=ROOT/"web",
        env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        for line in child.stdout:
            print(line.rstrip(),flush=True)
            if line.startswith("lab:"):
                cmd=line.strip()[4:]
                if cmd in ("redis-down","redis-up","postgres-restart"):
                    storage(cmd)
                elif cmd in ("rt1","rt2"):
                    stop(cmd)
                elif cmd in ("up1","up2"):
                    realtime(int(cmd[-1]))
                else:
                    raise ValueError("Unexpected test directive")
                child.stdin.write("ok\n")
                child.stdin.flush()
        if child.wait(timeout=10):
            raise RuntimeError("Black-box check failed")
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()


def check_gates():
    """Exercise the real production entry point without either provider key."""
    def request(path, token=None, data=None, method="GET", expected=200):
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        req = urllib.request.Request(env["BASE_URL"] + path,
            json.dumps(data).encode() if data is not None else None, headers, method=method)
        try:
            response = urllib.request.urlopen(req, timeout=12)
        except HTTPError as error:
            response = error
        with response:
            if response.status != expected:
                raise RuntimeError(f"{method} {path} returned {response.status}, expected {expected}")
            if expected == 200:
                return json.load(response)

    session = request("/api/eval/session", method="POST")
    owner = session["owner_token"]
    board = "/api/boards/" + session["board_id"]
    item = dict(type="sticky", x=5, y=6, w=120, h=85, text="retained")
    obj = request(board + "/objects", owner, item, "POST")
    stop("api")
    production = {k:v for k,v in config.items() if k != "ENABLE_EVAL"}
    spawn("api", [sys.executable, "-m", "uvicorn", "main:app", "--host", HOST,
                  "--port", str(API)], production, ROOT/"api")
    wait("api", API, "/api/health")
    request("/api/eval/session", method="POST", expected=404)
    request(board + "/objects", owner, expected=404)
    request(board + "/objects", owner, item, "POST", 404)
    request(board + "/objects/" + obj["id"], owner, {"text":"changed"}, "PATCH", 404)
    if request(board, owner)["role"] != "owner" or request(board+"/state", owner)["generation"] != 1:
        raise RuntimeError("Normal API unavailable after restart")
    print("PASS all evaluation routes default off after API restart, ordinary authorized access retained")


def main():
    global stores
    valid = {"suites", "faults", "ui", "load", "gates"}
    modes = set(sys.argv[1:]) or valid
    if not modes <= valid:
        raise SystemExit("Choose suites, faults, ui or load")
    if not RT_MAIN.is_file() or not (STATIC_ROOT/"index.html").is_file():
        raise SystemExit("Build the realtime and web bundles before starting the lab")
    for port in range(FRONT,WEB_HEALTH+1):
        with socket.socket() as s:
            s.bind((HOST,port))
    prefix = ["wsl.exe","-d",os.getenv("LAB_WSL","Ubuntu-22.04"),"--"] if os.name=="nt" else []
    stores = subprocess.Popen([*prefix,"bash","tests/stores.sh",str(PG),str(REDIS)],cwd=ROOT,
            stdin=subprocess.PIPE,stdout=subprocess.PIPE,
            stderr=stack.enter_context((logs/"stores.log").open("wb")))
    try:
        storage(password)
        print("Stores ready",flush=True)
        for name in ["stub","api"]:
            spawn(name,[sys.executable,str(LAB/"fixture.py"),name],config)
            wait(name,STUB if name=="stub" else API, "/health" if name=="stub" else "/api/health")
        realtime(1)
        realtime(2)
        if "suites" in modes:
            settings = {**env, **config, "TEST_DATABASE_URL":config["DATABASE_URL"],
                        "TEST_REDIS_URL": config["REDIS_URL"], "MIRRO_TEST_REALTIME":"1"}
            subprocess.run(["npm.cmd" if os.name=="nt" else "npm", "test"], cwd=ROOT/"realtime",
                           env=settings, check=True, timeout=180)
            subprocess.run([sys.executable, "-m", "pytest", "-q", "--tb=short", "--assert=plain"], cwd=ROOT/"api",
                           env=settings, check=True, timeout=240)
            run("src/canvas/tests/run.mjs")
        spawn("worker",[sys.executable,str(LAB/"fixture.py"),"worker"],config)
        gateway=dict(SITE_ADDRESS=f":{FRONT}", GATEWAY_BIND=HOST, HEALTH_PORT=str(WEB_HEALTH),
            STATIC_ROOT=STATIC_ROOT.as_posix(),
            API_UPSTREAM=f"{HOST}:{API}",RT_PRIMARY=f"{HOST}:{RT1}",RT_SECONDARY=f"{HOST}:{RT2}",
            XDG_CONFIG_HOME=str(logs),XDG_DATA_HOME=str(logs),APPDATA=str(logs))
        spawn("gateway",[CADDY,"run","--config","web/Caddyfile","--adapter","caddyfile"],gateway)
        wait("gateway",FRONT,"/api/health")
        wait("gateway",WEB_HEALTH)
        if "faults" in modes:
            faults()
            gateway_log = (logs/"gateway.log").read_text(encoding="utf-8")
            if "token=" in gateway_log or "redaction-check" in gateway_log:
                raise RuntimeError("Gateway recorded a socket token")
            if "/ws/offline" not in gateway_log:
                raise RuntimeError("Missing gateway redaction probe")
            print("PASS failed upstream request logged without socket token")
        if "ui" in modes:
            run("tests/live.mjs", SIX_BROWSERS="1")
            run("tests/mentions.mjs")
            run("tests/product.mjs")
            run("tests/ui-audit.mjs")
            run("tests/providers.mjs","cluster","diagram-two","summary","summary-zero","cluster-zero","diagram-zero","critique","voice",
                MIRRO_PROVIDER_CHECK="fixture")
        if "load" in modes:
            run("tests/benchmark.mjs", SEED_FILE=str(logs/"seed.json"), SEED_ONLY="1")
            stop("rt1")
            stop("rt2")
            storage("postgres-restart")
            realtime(1)
            realtime(2)
            started = time.monotonic()
            wait("gateway", FRONT, "/api/health")
            print("Database readiness via gateway (ms)", round((time.monotonic()-started)*1000))
            time.sleep(1)
            print("Idle replica memory",[(logs/f"rt{n}.json").read_text() for n in [1,2]])
            run("tests/benchmark.mjs", SEED_FILE=str(logs/"seed.json"), WARM="1")
            (logs/"seed.json").unlink()
            print("Loaded replica memory",[(logs/f"rt{n}.json").read_text() for n in [1,2]])
        if "gates" in modes:
            check_gates()
        subprocess.run([sys.executable,"worker.py","--health"],cwd=ROOT/"api",
                       env={**env,**config},timeout=15,check=True)
        asyncio.run(stats())
    finally:
        for name in list(children)[::-1]:
            stop(name)
        if stores.poll() is None:
            stores.stdin.close()
            stores.wait(timeout=90)
        stack.close()


if __name__=="__main__":
    main()
