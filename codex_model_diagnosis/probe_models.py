"""Read model lists from an existing daemon or a fresh stdio app server."""
import json
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
cli = (Path.home() / "AppData/Roaming/npm/node_modules/@openai/codex/"
       "node_modules/@openai/codex-win32-x64/vendor/"
       "x86_64-pc-windows-msvc/bin/codex.exe")
mode = sys.argv[1] if len(sys.argv) > 1 else "proxy"
args = [str(cli), "app-server"]
args += ["proxy"] if mode == "proxy" else ["--stdio"]
proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE, text=True, encoding="utf-8",
                        errors="replace")
messages = queue.Queue()
errors = []

def collect_output():
    for line in proc.stdout:
        try:
            messages.put(json.loads(line))
        except json.JSONDecodeError:
            pass
    messages.put({"eof": True})

def collect_errors():
    for line in proc.stderr:
        errors.append(line)

threading.Thread(target=collect_output, daemon=True).start()
threading.Thread(target=collect_errors, daemon=True).start()

def send(data):
    proc.stdin.write(json.dumps(data) + "\n")
    proc.stdin.flush()

def request(request_id, method, params):
    send({"id": request_id, "method": method, "params": params})
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        data = messages.get(timeout=max(.01, deadline - time.monotonic()))
        if data.get("id") == request_id:
            if "error" in data:
                raise RuntimeError(str(data["error"]))
            return data.get("result")
        if data.get("eof"):
            raise RuntimeError("App-server closed before replying")
    raise TimeoutError(method)

try:
    init = request(1, "initialize", {
        "clientInfo": {"name": "model_diagnosis", "version": "1.0"},
        "capabilities": {"experimentalApi": True},
    })
    print("TRANSPORT", mode, "SERVER", init.get("userAgent"))
    send({"method": "initialized"})
    result = request(2, "model/list", {"limit": 100, "includeHidden": False})
    for model in result.get("data", []):
        print("MODEL", {key: model[key] for key in
                        ("id", "model", "displayName", "isDefault") if key in model})
    print("NEXT_CURSOR", result.get("nextCursor"))
    result = request(3, "config/read", {"includeLayers": True})
    config = result.get("config", {})
    print("CONFIG", {key: config[key] for key in
                     ("model", "model_provider", "model_catalog_json", "profile")
                     if key in config})
    for layer in result.get("layers", []) or []:
        layer_config = layer.get("config", {})
        print("LAYER", layer.get("name"), {key: layer_config[key] for key in
              ("model", "model_provider", "model_catalog_json", "profile")
              if key in layer_config})
except Exception as exc:
    print("PROBE_FAILED", type(exc).__name__, str(exc))
    for line in errors[-5:]:
        if not any(word in line.lower() for word in
                   ("token", "secret", "authorization", "api_key", "bearer")):
            print("STDERR", line.strip()[:800])
    sys.exitcode = 1
finally:
    if proc.poll() is None:
        proc.terminate()
    proc.wait(timeout=10)
