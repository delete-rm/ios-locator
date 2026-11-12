#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""iOS 模拟定位 GUI

一个只在 127.0.0.1 上跑的本地小工具：
  * 后端：Python 标准库 HTTP 服务，负责调用 pymobiledevice3
  * 前端：static/ 下的单页应用（Leaflet + OpenStreetMap）

用法：
    python3 app.py                 # 启动并自动打开浏览器
    python3 app.py --port 8756
    python3 app.py --demo          # 没有设备时也能看界面
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
from collections import deque
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

BASE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(BASE, "static")

ANSI = re.compile(r"\x1b\[[0-9;?]*[a-zA-Z]")

CLAY = None  # 调用 pymobiledevice3 的命令前缀（list）
DEV_LOCK = threading.Lock()
SESSION_LOCK = threading.Lock()

STATE = {
    "demo": False,
    "device": None,
    "device_ts": 0.0,
    "session": None,          # {proc, mode, lat, lon, since}
    "logs": deque(maxlen=300),
}


# --------------------------------------------------------------------------
# 基础工具
# --------------------------------------------------------------------------

def log(level: str, msg: str) -> None:
    entry = {"t": time.strftime("%H:%M:%S"), "level": level, "msg": msg}
    STATE["logs"].append(entry)
    tag = {"cmd": "$", "err": "!", "ok": "+"}.get(level, " ")
    print(f"{tag} {msg}", flush=True)


def find_cli():
    """返回调用 pymobiledevice3 的命令前缀（list），找不到返回 None"""
    # 1) 当前解释器里就有这个包（安装包里的 .venv 属于这种）
    try:
        import importlib.util

        if importlib.util.find_spec("pymobiledevice3") is not None:
            return [sys.executable, "-m", "pymobiledevice3"]
    except Exception:  # noqa: BLE001
        pass

    # 2) 项目内 .venv / 常见安装位置
    cands = [
        os.environ.get("PYMOBILEDEVICE3"),
        os.path.join(BASE, ".venv", "bin", "pymobiledevice3"),
        shutil.which("pymobiledevice3"),
        os.path.expanduser("~/.local/bin/pymobiledevice3"),
        "/opt/homebrew/bin/pymobiledevice3",
        "/usr/local/bin/pymobiledevice3",
    ]
    for c in cands:
        if c and os.path.isfile(c) and os.access(c, os.X_OK):
            return [c]
    return None


def run(args, timeout=30, quiet=False):
    """同步执行 pymobiledevice3，返回 (returncode, 输出)"""
    if CLAY is None:
        return 127, "未找到 pymobiledevice3，请先安装（见 README）"
    cmd = CLAY + ["--no-color"] + args
    if not quiet:
        log("cmd", "pymobiledevice3 " + " ".join(args))
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        out = ANSI.sub("", (p.stdout or "") + (p.stderr or "")).strip()
        return p.returncode, out
    except subprocess.TimeoutExpired:
        return 124, f"命令超时（{timeout}s）"
    except Exception as exc:  # noqa: BLE001
        return 1, f"执行失败：{exc}"


def ios_major(version: str) -> int:
    m = re.match(r"(\d+)", version or "")
    return int(m.group(1)) if m else 0


# --------------------------------------------------------------------------
# 设备
# --------------------------------------------------------------------------

def _parse_usbmux(out: str):
    """usbmux list 输出可能是 JSON，也可能是每行一个 UDID"""
    udids = []
    try:
        data = json.loads(out)
        if isinstance(data, list):
            for item in data:
                if isinstance(item, str):
                    udids.append(item)
                elif isinstance(item, dict):
                    for key in ("UniqueDeviceID", "udid", "Udid", "SerialNumber"):
                        if item.get(key):
                            udids.append(str(item[key]))
                            break
            return udids
    except Exception:  # noqa: BLE001
        pass
    for line in out.splitlines():
        line = line.strip().strip(",").strip('"')
        if re.fullmatch(r"[0-9A-Fa-f]{8}-[0-9A-Fa-f]{16}|[0-9a-f]{40}|[0-9A-F]{24}", line):
            udids.append(line)
    return udids


def _parse_lockdown(out: str):
    info = {"name": None, "version": None, "product": None}
    try:
        data = json.loads(out)
        if isinstance(data, dict):
            info["name"] = data.get("DeviceName")
            info["version"] = data.get("ProductVersion")
            info["product"] = data.get("ProductType")
            return info
    except Exception:  # noqa: BLE001
        pass
    for key, field in (("DeviceName", "name"), ("ProductVersion", "version"), ("ProductType", "product")):
        m = re.search(rf"{key}['\"]?\s*[:=]\s*['\"]?([^'\"\n,}}]+)", out)
        if m:
            info[field] = m.group(1).strip()
    return info


def discover(force=False):
    """返回当前设备信息 dict，没有设备则 None"""
    if STATE["demo"]:
        return {"udid": "DEMO-DEVICE", "name": "演示 iPhone", "version": "18.2",
                "product": "iPhone16,1", "major": 18, "demo": True}

    now = time.time()
    with DEV_LOCK:
        if not force and now - STATE["device_ts"] < 15:
            return STATE["device"]

        rc, out = run(["usbmux", "list", "--simple"], timeout=15, quiet=True)
        udids = _parse_usbmux(out) if rc == 0 else []
        if rc != 0:  # --simple 不被支持时才退回完整列表
            rc2, out2 = run(["usbmux", "list"], timeout=20)
            udids = _parse_usbmux(out2) if rc2 == 0 else []

        if not udids:
            STATE["device"] = None
            STATE["device_ts"] = now
            return None

        udid = udids[0]
        rc, out = run(["lockdown", "info", "--udid", udid], timeout=20)
        info = _parse_lockdown(out) if rc == 0 else {"name": None, "version": None, "product": None}
        dev = {
            "udid": udid,
            "name": info["name"] or f"iOS 设备 {udid[:8]}",
            "version": info["version"] or "未知",
            "product": info["product"] or "未知",
            "major": ios_major(info["version"]),
            "demo": False,
        }
        STATE["device"] = dev
        STATE["device_ts"] = now
        log("ok", f"设备：{dev['name']} · iOS {dev['version']}")
        return dev


def prefix_for(dev):
    if (dev or {}).get("major", 0) >= 17:
        return ["developer", "dvt", "simulate-location"]
    return ["developer", "simulate-location"]


# --------------------------------------------------------------------------
# 开发者模式 / DeveloperDiskImage
# --------------------------------------------------------------------------

def dev_mode(force=False):
    """返回 True / False / None(未知)"""
    dev = discover()
    if not dev:
        return None
    if STATE["demo"]:
        return False
    now = time.time()
    cached, ts = STATE.get("devmode", (None, 0.0))
    if not force and now - ts < 10:
        return cached
    rc, out = run(["amfi", "developer-mode-status", "--udid", dev["udid"]],
                  timeout=40, quiet=True)
    val = None
    if rc == 0:
        low = out.strip().lower()
        if "true" in low:
            val = True
        elif "false" in low:
            val = False
    STATE["devmode"] = (val, now)
    return val


def ddi_mounted(force=False):
    """DeveloperDiskImage / PersonalizedDMG / Cryptex1 DDI 是否已挂载"""
    dev = discover()
    if not dev:
        return None
    if STATE["demo"]:
        return False
    now = time.time()
    cached, ts = STATE.get("ddi", (None, 0.0))
    if not force and now - ts < 20:
        return cached
    rc, out = run(["mounter", "list", "--udid", dev["udid"]], timeout=40, quiet=True)
    val = None
    if rc == 0:
        try:
            val = bool(json.loads(out))
        except Exception:  # noqa: BLE001
            val = bool(out.strip()) and out.strip() != "[]"
    STATE["ddi"] = (val, now)
    return val


def reveal_dev_mode():
    dev = discover()
    if not dev:
        return False, "未检测到设备"
    if STATE["demo"]:
        return True, "演示模式：已模拟执行"
    rc, out = run(["amfi", "reveal-developer-mode", "--udid", dev["udid"]], timeout=60)
    if rc != 0:
        return False, out or "执行失败"
    return True, "已在手机的「设置 → 隐私与安全性」底部显示「开发者模式」开关"


def enable_dev_mode():
    dev = discover()
    if not dev:
        return False, "未检测到设备"
    if STATE["demo"]:
        return True, "演示模式：已模拟执行"
    rc, out = run(["amfi", "enable-developer-mode", "--udid", dev["udid"]], timeout=300)
    if rc != 0:
        low = out.lower()
        if "passcode" in low:
            return False, "手机设了锁屏密码，无法直接开启。请用「在手机上显示开关」，然后在手机上手动打开。"
        return False, out or "执行失败"
    return True, "开发者模式已开启，手机可能正在重启"


def mount_ddi():
    dev = discover()
    if not dev:
        return False, "未检测到设备"
    if STATE["demo"]:
        return True, "演示模式：已模拟执行"
    major = dev.get("major", 0)
    if major >= 27:
        rc, out = run(["mounter", "auto-mount", "--udid", dev["udid"]], timeout=600)
        if rc != 0:
            rc, out = run(["cryptex", "auto-install", "--udid", dev["udid"]], timeout=600)
    else:
        rc, out = run(["mounter", "auto-mount", "--udid", dev["udid"]], timeout=600)
    STATE["ddi"] = (None, 0.0)
    if rc != 0:
        return False, out or "挂载失败"
    return True, out or "DeveloperDiskImage 已挂载"


# --------------------------------------------------------------------------
# 会话（set / play 是阻塞命令，必须常驻）
# --------------------------------------------------------------------------

def _pump(proc, mode):
    """把子进程输出转发到日志"""
    try:
        for line in proc.stdout:
            line = ANSI.sub("", line).rstrip()
            if line:
                log("ok" if mode == "set" else "cmd", line)
    except Exception:  # noqa: BLE001
        pass
    rc = proc.poll()
    if rc not in (None, 0):
        log("err", f"{mode} 会话退出（code={rc}）")


def kill_session():
    with SESSION_LOCK:
        sess = STATE["session"]
        STATE["session"] = None
    if not sess:
        return
    proc = sess.get("proc")
    if proc is not None and proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except Exception:  # noqa: BLE001
            try:
                proc.kill()
            except Exception:  # noqa: BLE001
                pass
    log("cmd", f"结束上一个会话（{sess['mode']}）")


def start_session(dev, mode, extra_args, meta):
    if STATE["demo"]:
        time.sleep(0.6)
        STATE["session"] = {"proc": None, "mode": mode, "since": time.time(), **meta}
        log("ok", f"[演示模式] {mode} -> {meta}")
        return True, "演示模式：已模拟执行"

    cmd = CLAY + ["--no-color"] + prefix_for(dev) + extra_args
    log("cmd", "pymobiledevice3 " + " ".join(prefix_for(dev) + extra_args))
    proc = subprocess.Popen(
        cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, bufsize=1, env={**os.environ, "NO_COLOR": "1"},
    )
    threading.Thread(target=_pump, args=(proc, mode), daemon=True).start()
    with SESSION_LOCK:
        STATE["session"] = {"proc": proc, "mode": mode, "since": time.time(), **meta}

    # 等待 12 秒：要么失败退出，要么还在跑（正常，会话常驻）
    deadline = time.time() + 12
    while time.time() < deadline:
        if proc.poll() is not None:
            tail = "\n".join(l["msg"] for l in list(STATE["logs"])[-6:])
            if proc.returncode == 0:
                return True, "已下发（会话已结束）"
            return False, tail or f"命令失败（code={proc.returncode}）"
        time.sleep(0.2)
    return True, "已下发"


def set_location(lat: float, lon: float):
    dev = discover()
    if not dev:
        return False, "未检测到设备：请用数据线连接 iPhone 并解锁，首次连接需在手机上点「信任」"
    kill_session()
    lat_s, lon_s = f"{lat:.6f}", f"{lon:.6f}"
    ok, msg = start_session(
        dev, "set",
        ["set", "--udid", dev["udid"], "--", lat_s, lon_s],
        {"lat": lat, "lon": lon},
    )
    if not ok:
        # iOS 17 判断失误时回退到旧接口
        legacy = ["developer", "simulate-location", "set", "--udid", dev["udid"], "--", lat_s, lon_s]
        ok2, msg2 = start_session(dev, "set", legacy, {"lat": lat, "lon": lon})
        if ok2:
            return True, msg2
        return False, msg
    return ok, msg


def clear_location():
    dev = discover()
    if not dev:
        return False, "未检测到设备"
    kill_session()
    if STATE["demo"]:
        time.sleep(0.4)
        log("ok", "[演示模式] clear")
        return True, "演示模式：已清除"

    rc, out = run(prefix_for(dev) + ["clear", "--udid", dev["udid"]], timeout=40)
    if rc != 0:
        rc2, out2 = run(["developer", "simulate-location", "clear", "--udid", dev["udid"]], timeout=40)
        if rc2 == 0:
            return True, out2 or "已清除模拟定位"
        return False, out or out2
    return True, out or "已清除模拟定位"


# --------------------------------------------------------------------------
# GPX 路线
# --------------------------------------------------------------------------

def haversine(a, b):
    lat1, lon1, lat2, lon2 = map(math.radians, (*a, *b))
    dlat, dlon = lat2 - lat1, lon2 - lon1
    h = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2
    return 2 * 6371000 * math.asin(math.sqrt(h))


def build_gpx(points, speed_kmh):
    speed = max(0.5, float(speed_kmh)) * 1000 / 3600  # m/s
    t = time.time()
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<gpx version="1.1" creator="ios-locator" xmlns="http://www.topografix.com/GPX/1/1">',
        "  <trk><name>route</name><trkseg>",
    ]
    for i, (lat, lon) in enumerate(points):
        if i:
            dist = haversine(points[i - 1], (lat, lon))
            t += max(0.5, dist / speed)
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))
        lines.append(f'    <trkpt lat="{lat:.6f}" lon="{lon:.6f}"><time>{stamp}</time></trkpt>')
    lines += ["  </trkseg></trk>", "</gpx>"]
    path = os.path.join(tempfile.gettempdir(), f"ios-locator-{int(time.time()*1000)}.gpx")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines))
    return path


def play_route(points, speed_kmh, noise_ms=0):
    dev = discover()
    if not dev:
        return False, "未检测到设备"
    if len(points) < 2:
        return False, "路线至少需要两个点"
    kill_session()
    gpx = build_gpx(points, speed_kmh)
    args = ["play", "--udid", dev["udid"], gpx]
    if noise_ms:
        args.append(str(int(noise_ms)))
    ok, msg = start_session(dev, "play", args, {"route": len(points), "speed": speed_kmh})
    return ok, msg


# --------------------------------------------------------------------------
# 地址搜索（代理 Nominatim，避免浏览器端 CORS / UA 问题）
# --------------------------------------------------------------------------

def _http_json(url, headers=None, timeout=10):
    import urllib.request

    req = urllib.request.Request(url, headers=headers or {})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _photon(query):
    """komoot Photon，国内可达性通常好于 Nominatim"""
    import urllib.parse

    url = ("https://photon.komoot.io/api/?limit=6&q=" + urllib.parse.quote(query))
    data = _http_json(url, headers={"User-Agent": "ios-locator/1.0"})
    out = []
    for feat in data.get("features", []):
        props = feat.get("properties", {})
        lon, lat = feat["geometry"]["coordinates"][:2]
        parts = [props.get("name"), props.get("street"), props.get("city"),
                 props.get("state"), props.get("country")]
        label = " ".join([p for p in parts if p])
        out.append({"name": label or f"{lat:.5f},{lon:.5f}", "lat": float(lat), "lon": float(lon)})
    return out


def _nominatim(query):
    import urllib.parse

    url = ("https://nominatim.openstreetmap.org/search?format=json&limit=6&q="
           + urllib.parse.quote(query))
    data = _http_json(url, headers={"User-Agent": "ios-locator/1.0 (local tool)"})
    return [
        {"name": d.get("display_name", ""), "lat": float(d["lat"]), "lon": float(d["lon"])}
        for d in data
    ]


def geocode(query):
    errors = []
    for fn in (_photon, _nominatim):
        try:
            res = fn(query)
            if res:
                return res
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{fn.__name__}: {exc}")
    if errors:
        raise RuntimeError("；".join(errors))
    return []


# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------

class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=STATIC, **kw)

    def log_message(self, fmt, *args):  # 安静一点
        return

    def end_headers(self):
        # 本地工具，静态资源不缓存，改完刷新即可生效
        if self.path == "/" or self.path.endswith((".html", ".js", ".css")):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _json(self, payload, code=200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if not length:
            return {}
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:  # noqa: BLE001
            return {}

    def do_GET(self):  # noqa: N802
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if path == "/api/status":
            dev = discover(force=qs.get("refresh") == ["1"])
            sess = STATE["session"] or {}
            alive = bool(sess.get("proc") and sess["proc"].poll() is None) if sess else False
            return self._json({
                "ok": True,
                "cli": " ".join(CLAY) if CLAY else None,
                "cli_ok": bool(CLAY),
                "device": dev,
                "dev_mode": dev_mode() if dev else None,
                "ddi": ddi_mounted() if dev else None,
                "session": {
                    "active": bool(sess) and (alive or STATE["demo"]),
                    "mode": sess.get("mode"),
                    "lat": sess.get("lat"),
                    "lon": sess.get("lon"),
                    "route": sess.get("route"),
                },
                "demo": STATE["demo"],
            })

        if path == "/api/logs":
            return self._json({"ok": True, "logs": list(STATE["logs"])})

        if path == "/api/geocode":
            q = (qs.get("q") or [""])[0].strip()
            if not q:
                return self._json({"ok": False, "error": "缺少关键词"}, 400)
            try:
                return self._json({"ok": True, "results": geocode(q)})
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "error": f"搜索失败：{exc}"}, 502)

        return super().do_GET()

    def do_POST(self):  # noqa: N802
        path = urlparse(self.path).path
        try:
            self._route_post(path)
        except Exception as exc:  # noqa: BLE001
            log("err", f"接口异常 {path}: {exc}")
            self._json({"ok": False, "message": f"服务端异常：{exc}"}, 500)

    def _route_post(self, path):
        if path == "/api/location":
            data = self._body()
            try:
                lat = float(data["lat"])
                lon = float(data["lon"])
            except Exception:  # noqa: BLE001
                return self._json({"ok": False, "error": "经纬度不合法"}, 400)
            if not (-90 <= lat <= 90 and -180 <= lon <= 180):
                return self._json({"ok": False, "error": "经纬度超出范围"}, 400)
            ok, msg = set_location(lat, lon)
            return self._json({"ok": ok, "message": msg}, 200 if ok else 500)

        if path == "/api/clear":
            ok, msg = clear_location()
            return self._json({"ok": ok, "message": msg}, 200 if ok else 500)

        if path == "/api/play":
            data = self._body()
            pts = [(float(p[0]), float(p[1])) for p in data.get("points", [])]
            ok, msg = play_route(pts, data.get("speed", 5), data.get("noise", 0))
            return self._json({"ok": ok, "message": msg}, 200 if ok else 500)

        if path == "/api/stop":
            kill_session()
            return self._json({"ok": True, "message": "已停止"})

        if path == "/api/devmode":
            action = (self._body() or {}).get("action", "reveal")
            if action == "enable":
                ok, msg = enable_dev_mode()
            else:
                ok, msg = reveal_dev_mode()
            STATE["devmode"] = (None, 0.0)
            return self._json({"ok": ok, "message": msg}, 200 if ok else 500)

        if path == "/api/ddi":
            ok, msg = mount_ddi()
            return self._json({"ok": ok, "message": msg}, 200 if ok else 500)

        if path == "/api/quit":
            srv = STATE.get("srv")
            self._json({"ok": True, "message": "服务已退出"})
            if srv is not None:
                threading.Thread(
                    target=lambda: (time.sleep(0.4), srv.shutdown()), daemon=True
                ).start()
            return

        return self._json({"ok": False, "error": "not found"}, 404)


def main():
    global CLAY
    ap = argparse.ArgumentParser(description="iOS 模拟定位 GUI")
    ap.add_argument("--port", type=int, default=8756)
    ap.add_argument("--demo", action="store_true", help="演示模式：不连接设备")
    ap.add_argument("--no-browser", action="store_true")
    args = ap.parse_args()

    STATE["demo"] = args.demo
    CLAY = find_cli()
    if CLAY:
        log("ok", f"pymobiledevice3: {' '.join(CLAY)}")
    else:
        log("err", "未找到 pymobiledevice3（界面仍可打开，但无法下发定位）")

    url = f"http://127.0.0.1:{args.port}/"
    try:
        srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    except OSError as exc:
        print(f"端口 {args.port} 无法监听（{exc}）。可能已经在运行：{url}")
        if not args.no_browser:
            webbrowser.open(url)
        return
    STATE["srv"] = srv
    log("ok", f"服务已启动：{url}")
    if not args.no_browser:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")
    finally:
        kill_session()
        srv.server_close()


if __name__ == "__main__":
    main()
