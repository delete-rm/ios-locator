#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""iOS / Android 模拟定位 GUI

一个只在 127.0.0.1 上跑的本地小工具：
  * iOS 后端：调用 pymobiledevice3 的 DVT 模拟定位
  * Android 后端：adb 的 test provider（Android 12+）/ 模拟器 geo fix
  * 前端：static/ 下的单页应用（Leaflet + OpenStreetMap）

用法：
    python3 app.py                 # 启动并自动打开浏览器
    python3 app.py --port 8756
    python3 app.py --demo          # 没有设备时也能看界面
"""

from __future__ import annotations

import argparse
import bisect
import json
import math
import os
import random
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
ADB = None   # adb 可执行文件路径
DEV_LOCK = threading.Lock()
SESSION_LOCK = threading.Lock()

STATE = {
    "demo": False,
    "device": None,
    "device_ts": 0.0,
    "android": None,
    "android_ts": 0.0,
    "target": "ios",          # ios | android
    "target_locked": False,   # 用户手动切换后不再自动回退
    "session": None,          # {platform, proc/stop, mode, lat, lon, since}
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


def find_adb():
    """返回 adb 可执行文件路径，找不到返回 None"""
    cands = [
        os.environ.get("ADB"),
        shutil.which("adb"),
        os.path.expanduser("~/Library/Android/sdk/platform-tools/adb"),
        os.path.expanduser("~/tools/platform-tools/adb"),
        os.path.expanduser("~/android-platform-tools/platform-tools/adb"),
        "/opt/homebrew/bin/adb",
        "/usr/local/bin/adb",
    ]
    for c in cands:
        if c and os.path.isfile(c) and os.access(c, os.X_OK):
            return c
    return None


def adb_run(args, timeout=20, quiet=True):
    """同步执行 adb，返回 (returncode, 输出)"""
    if ADB is None:
        return 127, "未找到 adb"
    cmd = [ADB] + args
    if not quiet:
        log("cmd", "adb " + " ".join(args))
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return p.returncode, ((p.stdout or "") + (p.stderr or "")).strip()
    except subprocess.TimeoutExpired:
        return 124, f"adb 超时（{timeout}s）"
    except Exception as exc:  # noqa: BLE001
        return 1, f"adb 执行失败：{exc}"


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


def discover_ios(force=False):
    """返回 iOS 设备信息 dict，没有设备则 None"""
    if STATE["demo"]:
        return {"platform": "ios", "udid": "DEMO-DEVICE", "name": "演示 iPhone", "version": "18.2",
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
            "platform": "ios",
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


def discover_android(force=False):
    """返回 Android 设备信息 dict，没有设备则 None"""
    now = time.time()
    if not force and now - STATE["android_ts"] < 8:
        return STATE["android"]
    if ADB is None:
        STATE["android"] = None
        STATE["android_ts"] = now
        return None

    rc, out = adb_run(["devices", "-l"], timeout=12)
    serial, state, model = None, None, None
    if rc == 0:
        for line in out.splitlines()[1:]:
            parts = line.split()
            if len(parts) < 2:
                continue
            if parts[1] not in ("device", "unauthorized", "offline"):
                continue
            serial, state = parts[0], parts[1]
            m = re.search(r"model:(\S+)", line)
            model = m.group(1).replace("_", " ") if m else None
            break

    if not serial:
        STATE["android"] = None
        STATE["android_ts"] = now
        return None
    if state != "device":
        dev = {
            "platform": "android", "serial": serial, "name": model or serial,
            "version": "未授权" if state == "unauthorized" else state,
            "sdk": 0, "emulator": serial.startswith("emulator-"),
            "ready": False, "demo": False,
        }
        STATE["android"] = dev
        STATE["android_ts"] = now
        return dev

    def prop(name):
        rc, out = adb_run(["-s", serial, "shell", "getprop", name], timeout=10)
        return out.strip() if rc == 0 else ""

    try:
        sdk = int(prop("ro.build.version.sdk") or 0)
    except ValueError:
        sdk = 0
    dev = {
        "platform": "android",
        "serial": serial,
        "name": model or prop("ro.product.model") or serial,
        "version": prop("ro.build.version.release") or "未知",
        "sdk": sdk,
        "emulator": serial.startswith("emulator-"),
        "ready": True,
        "demo": False,
    }
    STATE["android"] = dev
    STATE["android_ts"] = now
    return dev


def current_device(force=False):
    """按 STATE['target'] 返回当前选中的设备；目标平台没设备时自动回退"""
    ios = discover_ios(force)
    android = discover_android(force)
    target = STATE.get("target") or "ios"
    if target == "android" and android:
        return android
    if target == "ios" and ios:
        return ios
    if STATE.get("target_locked"):
        return None
    if ios:
        STATE["target"] = "ios"
        return ios
    if android:
        STATE["target"] = "android"
        return android
    return None


def discover(force=False):
    return current_device(force)


def prefix_for(dev):
    if (dev or {}).get("major", 0) >= 17:
        return ["developer", "dvt", "simulate-location"]
    return ["developer", "simulate-location"]


# --------------------------------------------------------------------------
# 开发者模式 / DeveloperDiskImage
# --------------------------------------------------------------------------

def dev_mode(force=False):
    """返回 True / False / None(未知)"""
    dev = discover_ios()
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
    dev = discover_ios()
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
    dev = discover_ios()
    if not dev:
        return False, "未检测到设备"
    if STATE["demo"]:
        return True, "演示模式：已模拟执行"
    rc, out = run(["amfi", "reveal-developer-mode", "--udid", dev["udid"]], timeout=60)
    if rc != 0:
        return False, out or "执行失败"
    return True, "已在手机的「设置 → 隐私与安全性」底部显示「开发者模式」开关"


def enable_dev_mode():
    dev = discover_ios()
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
    dev = discover_ios()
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
    # 校园跑一次上千个点，逐点日志会把终端刷满；进度另由 _campus_watch 汇报
    quiet = mode == "campus"
    try:
        for line in proc.stdout:
            line = ANSI.sub("", line).rstrip()
            if not line:
                continue
            if quiet and ("set location to" in line or "waiting for" in line):
                continue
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
    stop = sess.get("stop")
    if stop is not None:
        stop.set()
        sess["active"] = False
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


def no_device_msg():
    if STATE.get("target") == "android":
        return ("未检测到 Android 设备：打开「USB 调试」，插线后在手机上点「允许 USB 调试」"
                "（部分机型还要开「USB 调试(安全设置)」）")
    return "未检测到设备：请用数据线连接 iPhone 并解锁，首次连接需在手机上点「信任」"


def session_active(sess):
    if not sess:
        return False
    if STATE["demo"]:
        return bool(sess.get("active", True))
    if sess.get("platform") == "android":
        return bool(sess.get("active"))
    proc = sess.get("proc")
    return bool(proc and proc.poll() is None)


def start_session(dev, mode, extra_args, meta):
    if STATE["demo"]:
        time.sleep(0.6)
        STATE["session"] = {"platform": "ios", "proc": None, "mode": mode,
                            "since": time.time(), "active": True, **meta}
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
        STATE["session"] = {"platform": "ios", "proc": proc, "mode": mode,
                            "since": time.time(), "active": True, **meta}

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
        return False, no_device_msg()
    if dev.get("platform") == "android":
        return android_teleport(lat, lon)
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
        return False, no_device_msg()
    if dev.get("platform") == "android":
        kill_session()
        return android_clear()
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
# Android（adb mock provider）
#
# 真机无 root 的做法：adb shell cmd location providers 的 test provider
# （Android 12 / API 31 起可用）。模拟器则直接用 adb emu geo fix。
# 注意：test provider 会被 App 通过 Location.isMock() 识别，属于"测试定位"。
# --------------------------------------------------------------------------

def android_ready():
    dev = discover_android()
    if not dev:
        return None, "未检测到 Android 设备（adb devices 为空，检查 USB 调试与授权）"
    if not dev.get("ready"):
        return dev, "设备未授权：请在手机上点「允许 USB 调试」后重试"
    return dev, None


def android_prepare():
    """确保 mock provider 可用"""
    dev, err = android_ready()
    if err:
        return False, err
    if dev["emulator"]:
        return True, "模拟器：用 adb emu geo fix"
    rc, out = adb_run(["-s", dev["serial"], "shell", "cmd", "location",
                       "providers", "list-test-providers"], timeout=10)
    if rc != 0 or "Unknown command" in out:
        return False, (f"这台 Android {dev['version']} 不支持 cmd location 测试定位"
                       "（需要 Android 12 及以上；旧版本只能 root 或模拟器）")
    if "gps" not in out:
        rc, out = adb_run(["-s", dev["serial"], "shell", "cmd", "location", "providers",
                           "add-test-provider", "gps", "--requiresSatellite",
                           "--supportsAltitude", "--supportsSpeed", "--supportsBearing",
                           "--powerRequirement", "1", "--accuracy", "1"], timeout=10)
        if rc != 0 and "exists" not in out.lower():
            return False, f"创建测试 provider 失败：{out}"
    rc, out = adb_run(["-s", dev["serial"], "shell", "cmd", "location", "providers",
                       "set-test-provider-enabled", "gps", "true"], timeout=10)
    if rc != 0:
        return False, f"启用测试 provider 失败：{out}"
    return True, "mock provider 就绪"


def android_set_location(lat, lon):
    dev, err = android_ready()
    if err:
        return False, err
    if dev["emulator"]:
        rc, out = adb_run(["-s", dev["serial"], "emu", "geo", "fix",
                           f"{lon:.6f}", f"{lat:.6f}"], timeout=10)
    else:
        rc, out = adb_run(["-s", dev["serial"], "shell", "cmd", "location", "providers",
                           "set-test-provider-location", "gps",
                           "--location", f"{lat:.6f},{lon:.6f}"], timeout=10)
    return (rc == 0), (out or "ok")


def android_clear():
    dev = discover_android()
    if not dev or not dev.get("ready"):
        return False, "未检测到 Android 设备"
    if dev["emulator"]:
        return True, "模拟器：停止下发即可"
    adb_run(["-s", dev["serial"], "shell", "cmd", "location", "providers",
             "set-test-provider-enabled", "gps", "false"], timeout=10)
    adb_run(["-s", dev["serial"], "shell", "cmd", "location", "providers",
             "remove-test-provider", "gps"], timeout=10)
    return True, "已关闭测试定位"


def _android_player(sess, points, finish_msg="", auto_clear=True):
    """按相对时间戳逐点下发；points: [(lat, lon, t)]"""
    t0 = time.time()
    ok = True
    for lat, lon, t in points:
        wait = t0 + t - time.time()
        if wait > 0 and sess["stop"].wait(wait):
            break
        if sess["stop"].is_set() or STATE.get("session") is not sess:
            break
        ok, msg = android_set_location(lat, lon)
        if not ok:
            log("err", f"Android 定位下发失败：{msg}")
            break
    if STATE.get("session") is not sess:
        return
    sess["active"] = False
    if ok and finish_msg:
        log("ok", finish_msg)
    if auto_clear:
        android_clear()
        STATE["session"] = None


def _new_android_session(mode, meta):
    sess = {
        "platform": "android",
        "proc": None,
        "stop": threading.Event(),
        "active": True,
        "mode": mode,
        "since": time.time(),
        **meta,
    }
    kill_session()   # 先清掉上一个
    with SESSION_LOCK:
        STATE["session"] = sess
    return sess


def android_teleport(lat, lon):
    ok, msg = android_prepare()
    if not ok:
        return False, msg
    ok, msg = android_set_location(lat, lon)
    if not ok:
        return False, msg
    _new_android_session("set", {"lat": lat, "lon": lon})
    return True, "已下发（Android 测试定位）"


def android_play_route(points, speed_kmh):
    ok, msg = android_prepare()
    if not ok:
        return False, msg
    speed = max(0.5, float(speed_kmh)) * 1000 / 3600
    timed, acc = [], 0.0
    for i, (lat, lon) in enumerate(points):
        if i:
            acc += haversine(points[i - 1], (lat, lon)) / speed
        timed.append((lat, lon, acc))
    sess = _new_android_session("play", {"route": len(points), "speed": speed_kmh})
    threading.Thread(target=_android_player, args=(sess, timed, "", False), daemon=True).start()
    return True, "已下发（Android 逐点回放）"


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
        return False, no_device_msg()
    if len(points) < 2:
        return False, "路线至少需要两个点"
    if dev.get("platform") == "android":
        return android_play_route(points, speed_kmh)
    kill_session()
    gpx = build_gpx(points, speed_kmh)
    args = ["play", "--udid", dev["udid"], gpx]
    if noise_ms:
        args.append(str(int(noise_ms)))
    ok, msg = start_session(dev, "play", args, {"route": len(points), "speed": speed_kmh})
    return ok, msg


# --------------------------------------------------------------------------
# 校园跑
#
# 目标不是「把定位挪过去」，而是让手机上报的轨迹像一次真跑：
#   * 一条闭合、圆滑、随机但每次不同的校园路线（操场 / 环线 / 打卡点）
#   * 配速从热身慢起、中段自然起伏、最后一两百米提一下，全程落进
#     App 常见的有效配速区间（3'00"–9'30" / km）
#   * 1Hz 采样 + 米级横向漂移，避免出现「完美几何线 + 恒定速度」
# --------------------------------------------------------------------------

M_PER_DEG = 111320.0


def _mx(lat: float) -> float:
    """该纬度下 1° 经度对应的米数"""
    return M_PER_DEG * max(0.05, math.cos(math.radians(lat)))


# --- GCJ-02（火星坐标） ------------------------------------------------------
# iOS 的 CoreLocation 与 DVT 接口都是 WGS-84；微信小程序请求 gcj02 时由微信负责
# WGS→GCJ 转换，所以「腾讯/高德地图上的坐标」要先用 gcj2wgs 反算回来。

GCJ_A = 6378245.0
GCJ_EE = 0.00669342162296594323


def _gcj_out_of_china(lat: float, lon: float) -> bool:
    return not (72.004 <= lon <= 137.8347 and 0.8293 <= lat <= 55.8271)


def _gcj_dlat(x: float, y: float) -> float:
    ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * math.sqrt(abs(x))
    ret += (20.0 * math.sin(6.0 * x * math.pi) + 20.0 * math.sin(2.0 * x * math.pi)) * 2.0 / 3.0
    ret += (20.0 * math.sin(y * math.pi) + 40.0 * math.sin(y / 3.0 * math.pi)) * 2.0 / 3.0
    ret += (160.0 * math.sin(y / 12.0 * math.pi) + 320 * math.sin(y * math.pi / 30.0)) * 2.0 / 3.0
    return ret


def _gcj_dlon(x: float, y: float) -> float:
    ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * math.sqrt(abs(x))
    ret += (20.0 * math.sin(6.0 * x * math.pi) + 20.0 * math.sin(2.0 * x * math.pi)) * 2.0 / 3.0
    ret += (20.0 * math.sin(x * math.pi) + 40.0 * math.sin(x / 3.0 * math.pi)) * 2.0 / 3.0
    ret += (150.0 * math.sin(x / 12.0 * math.pi) + 300.0 * math.sin(x / 30.0 * math.pi)) * 2.0 / 3.0
    return ret


def wgs2gcj(lat: float, lon: float):
    """WGS-84 → GCJ-02（国内偏移约几百米）"""
    if _gcj_out_of_china(lat, lon):
        return lat, lon
    dlat = _gcj_dlat(lon - 105.0, lat - 35.0)
    dlon = _gcj_dlon(lon - 105.0, lat - 35.0)
    radlat = math.radians(lat)
    magic = 1 - GCJ_EE * math.sin(radlat) ** 2
    sqrtmagic = math.sqrt(magic)
    dlat = (dlat * 180.0) / ((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtmagic) * math.pi)
    dlon = (dlon * 180.0) / (GCJ_A / sqrtmagic * math.cos(radlat) * math.pi)
    return lat + dlat, lon + dlon


def gcj2wgs(lat: float, lon: float):
    """GCJ-02 → WGS-84：迭代两轮，误差 < 0.5 m"""
    if _gcj_out_of_china(lat, lon):
        return lat, lon
    wlat, wlon = lat, lon
    for _ in range(2):
        glat, glon = wgs2gcj(wlat, wlon)
        wlat -= glat - lat
        wlon -= glon - lon
    return wlat, wlon


def _offset(center, dx, dy):
    """以 center 为原点平移 dx/dy 米"""
    lat0, lon0 = center
    return (lat0 + dy / M_PER_DEG, lon0 + dx / _mx(lat0))


def _scale_about(p, c, k):
    return (c[0] + (p[0] - c[0]) * k, c[1] + (p[1] - c[1]) * k)


def _centroid(points):
    n = max(1, len(points))
    return (sum(p[0] for p in points) / n, sum(p[1] for p in points) / n)


def _catmull_closed(ctrl, per_seg=26):
    """闭合 Catmull-Rom 样条：给少量控制点，得到圆滑的闭环"""
    n = len(ctrl)
    if n < 3:
        return list(ctrl)
    out = []
    for i in range(n):
        p0, p1, p2, p3 = ctrl[(i - 1) % n], ctrl[i], ctrl[(i + 1) % n], ctrl[(i + 2) % n]
        for k in range(per_seg):
            t = k / per_seg
            t2, t3 = t * t, t * t * t
            out.append(tuple(
                0.5 * ((2 * p1[j]) + (-p0[j] + p2[j]) * t
                       + (2 * p0[j] - 5 * p1[j] + 4 * p2[j] - p3[j]) * t2
                       + (-p0[j] + 3 * p1[j] - 3 * p2[j] + p3[j]) * t3)
                for j in (0, 1)
            ))
    return out


def _path_len(points):
    return sum(haversine(points[i - 1], points[i]) for i in range(1, len(points)))


def _resample(points, step=1.0):
    """按 step 米等距重采样（保留首尾）"""
    if len(points) < 2:
        return list(points)
    out = [points[0]]
    carry = 0.0
    for i in range(1, len(points)):
        a, b = points[i - 1], points[i]
        seg = haversine(a, b)
        if seg < 1e-9:
            continue
        d = step - carry
        while d <= seg:
            t = d / seg
            out.append((a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t))
            d += step
        carry = seg - (d - step)
    if out[-1] != points[-1]:
        out.append(points[-1])
    return out


def _organic_lap(center, radius, rng, n=13):
    """校园环线：半径由三条低频正弦叠加，闭合后不会有锯齿也不会收成一条线"""
    phases = [rng.uniform(0, math.tau) for _ in range(3)]
    waves = ((0.11, 2), (0.065, 3), (0.035, 5))
    ctrl = []
    for i in range(n):
        th = math.tau * i / n
        f = 1.0 + sum(a * math.sin(freq * th + ph) for (a, freq), ph in zip(waves, phases))
        r = radius * max(0.45, min(0.97, 0.82 * f))
        ctrl.append(_offset(center, r * math.cos(th), r * math.sin(th)))
    return _catmull_closed(ctrl)


def _rot(x, y, deg):
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    return x * c - y * s, x * s + y * c


def _track_lap(center, radius, rng=None, n_arc=40, steps=14, rotate_deg=0.0, scale=1.0,
               ratio=1.167):
    """操场：两条直道 + 两个半圆。
    radius 是场地外廓半径，scale 是大小系数，ratio = 直道半长 / 半圆半径
    （标准 400 m 跑道约 1.17；有些学校跑道更狭长，可以调到 1.4~1.6）"""
    scale = max(0.3, min(1.25, scale))
    ratio = max(0.4, min(2.2, ratio))
    extent = radius * 0.78 * scale                 # 半长轴（到直道外沿）
    r = extent / (1.0 + ratio)
    r = min(r, radius * 0.52)                      # 宽度不超出半径圆（半圆半径 ≤ R）
    hl = extent - r

    def put(x, y):
        return _offset(center, *_rot(x, y, rotate_deg))

    pts = []
    for k in range(steps):
        x = -hl + 2 * hl * k / steps
        pts.append(put(x, r))
    for k in range(n_arc):
        th = math.pi / 2 - math.pi * k / n_arc
        pts.append(put(hl + r * math.cos(th), r * math.sin(th)))
    for k in range(steps):
        x = hl - 2 * hl * k / steps
        pts.append(put(x, -r))
    for k in range(n_arc):
        th = -math.pi / 2 - math.pi * k / n_arc
        pts.append(put(-hl + r * math.cos(th), r * math.sin(th)))
    return pts


def _fit_lap(shape, center, radius, target_m, checkpoints, rng, rotate_deg=0.0, scale=1.0,
             track_ratio=1.167):
    """决定「一圈长什么样、要绕几圈」。
    操场 / 打卡点：圈数由目标里程决定，末尾用 _trim_path 截到目标里程；
    校园环线：保持闭合，直接在半径内缩放到目标周长。"""
    if shape == "checkpoints":
        if len(checkpoints) == 2:
            pts = [tuple(checkpoints[0]), tuple(checkpoints[1]), tuple(checkpoints[0])]
        else:
            pts = _catmull_closed([tuple(p) for p in checkpoints], per_seg=40)
            pts.append(pts[0])
        length = _path_len(pts)
        # 目标里程大于一圈时按圈数跑；不足一圈就只能跑整圈（打卡点必须都经过）
        laps = max(1, int(math.ceil(target_m / max(1.0, length) - 1e-9)))
        return pts, laps, length

    kwargs = {"rotate_deg": rotate_deg, "scale": scale, "ratio": track_ratio} if shape == "track" else {}
    make = _track_lap if shape == "track" else _organic_lap
    lap = make(center, radius, rng, **kwargs)
    lap.append(lap[0])
    length = _path_len(lap)
    laps = max(1, int(math.ceil(target_m / max(1.0, length) - 1e-9)))
    if shape == "track":
        # 场地大小由「缩放」决定，里程用圈数 + 末尾截断来凑，不去改场地尺寸
        return lap, laps, length

    # 校园环线：闭合路线，在半径内缩放以贴合目标周长
    k = max(0.12, min(0.99, target_m / (laps * max(1.0, length))))
    if abs(k - 1.0) > 0.02:
        lap = make(center, radius * k, rng)
        lap.append(lap[0])
        length = _path_len(lap)
    return lap, laps, length


def _trim_path(path, limit_m):
    """沿路径截到指定里程（用于操场/打卡点的末尾半圈）"""
    if limit_m <= 0:
        return [path[0]]
    out = [path[0]]
    acc = 0.0
    for i in range(1, len(path)):
        seg = haversine(path[i - 1], path[i])
        if acc + seg >= limit_m:
            t = (limit_m - acc) / seg if seg > 1e-9 else 0.0
            out.append((path[i - 1][0] + (path[i][0] - path[i - 1][0]) * t,
                        path[i - 1][1] + (path[i][1] - path[i - 1][1]) * t))
            return out
        acc += seg
        out.append(path[i])
    return out


def _stack_laps(lap, laps, alternate=True, drift_m=1.2):
    """多圈：每圈外移一点（换道），默认隔圈反向；打卡点路线必须保持顺序"""
    if laps <= 1:
        return list(lap)
    c = _centroid(lap)
    radius = max(30.0, max(haversine(c, p) for p in lap))
    out = []
    for i in range(laps):
        k = 1.0 + min(0.06, i * drift_m / radius)
        pts = [_scale_about(p, c, k) for p in lap]
        if alternate and i % 2 == 1:
            pts = pts[::-1]
        out.extend(pts)
    return out


def _pos_at(path, cum, s):
    """按弧长取点，返回 (点, 切向单位向量-米制)"""
    if s <= 0:
        s = 0.0
    if s >= cum[-1]:
        i = len(path) - 1
        j = max(0, i - 1)
    else:
        i = bisect.bisect_right(cum, s)
        j = i - 1
    a, b = path[j], path[min(len(path) - 1, j + 1)]
    seg = cum[min(len(path) - 1, j + 1)] - cum[j]
    t = 0.0 if seg <= 1e-9 else (s - cum[j]) / seg
    p = (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
    dx = (b[1] - a[1]) * _mx(p[0])
    dy = (b[0] - a[0]) * M_PER_DEG
    norm = math.hypot(dx, dy) or 1.0
    return p, (dx / norm, dy / norm)


def _simulate_run(path, cum, avg_speed, interval, rng):
    """按配速曲线沿路径推时间，返回 [(lat, lon, t, s)]"""
    total = cum[-1]
    est_total = total / max(0.1, avg_speed)
    ph1, ph2 = rng.uniform(0, math.tau), rng.uniform(0, math.tau)
    drift = 0.0
    t, s = 0.0, 0.0
    out = []
    while True:
        p, _ = _pos_at(path, cum, s)
        out.append((p[0], p[1], t, s))
        if s >= total - 1e-6:
            break
        warmup = 0.87 + 0.13 * min(1.0, t / 90.0)              # 前 90 秒
        kick = 1.0 + 0.05 * max(0.0, 1.0 - (est_total - t) / 60.0)  # 最后一分钟
        wave = 0.045 * math.sin(t / 41.0 + ph1) + 0.028 * math.sin(t / 16.0 + ph2)
        drift = 0.86 * drift + 0.05 * rng.gauss(0, 1)           # AR(1)，σ ≈ 0.1
        mult = min(1.18, max(0.72, warmup * kick * (1 + wave + drift)))
        ds = max(0.2, avg_speed * mult) * interval
        if s + ds >= total:
            t += interval * (total - s) / ds
            s = total
        else:
            s += ds
            t += interval
    return out


def _apply_drift(samples, path, cum, amp, rng):
    """横向漂移：AR(1) 平滑游走，起终点归零；模拟真实 GPS 不会每次都踩在线上"""
    out = []
    off = 0.0
    total = cum[-1]
    for lat, lon, t, s in samples:
        _, (tx, ty) = _pos_at(path, cum, s)
        off = 0.92 * off + 0.26 * rng.gauss(0, max(0.01, amp))
        off = max(-3.0 * amp, min(3.0 * amp, off))
        fade = min(1.0, s / 25.0, max(0.0, total - s) / 25.0)
        o = off * fade
        out.append((lat + (ty * o) / M_PER_DEG, lon + (tx * o) / _mx(lat), t))
    return out


def _fmt_pace(pace: float) -> str:
    m = int(pace)
    s = int(round((pace - m) * 60))
    if s == 60:
        m, s = m + 1, 0
    return f"{m}'{s:02d}\""


def _fmt_dur(sec: float) -> str:
    sec = int(round(sec))
    return f"{sec // 60}:{sec % 60:02d}"


def build_campus_route(opts):
    """生成一次校园跑：返回下发点列、统计与抽稀后的预览"""
    center = (float(opts["center"][0]), float(opts["center"][1]))
    radius = max(80.0, min(5000.0, float(opts.get("radius") or 600)))
    target_m = max(500.0, min(20000.0, float(opts.get("target_km") or 2.4) * 1000))
    pace = max(3.0, min(9.5, float(opts.get("pace") or 6.5)))      # 分钟/公里
    shape = opts.get("shape") if opts.get("shape") in ("loop", "track", "checkpoints") else "loop"
    checkpoints = [tuple(map(float, p)) for p in (opts.get("checkpoints") or []) if len(p) == 2]
    interval = max(0.5, min(5.0, float(opts.get("interval") or 1.0)))
    noise = max(0.0, min(8.0, float(opts.get("noise") if opts.get("noise") is not None else 1.0)))
    seed = int(opts.get("seed") or random.randint(1, 10 ** 9))

    rng = random.Random(seed)
    warnings = []

    # 微信小程序（wx.getLocation / startLocationUpdate）拿的是 GCJ-02。
    # 如果用户填的是腾讯/高德地图上的坐标，先反算回 WGS-84 再下发，
    # 这样微信再转一次 GCJ-02，App 地图上才会正好落在校园里。
    coord = "gcj02" if str(opts.get("coord") or "").lower() in ("gcj02", "gcj") else "wgs84"
    coord_shift = 0.0
    if coord == "gcj02":
        wlat, wlon = gcj2wgs(center[0], center[1])
        coord_shift = haversine(center, (wlat, wlon))
        center = (wlat, wlon)
        checkpoints = [gcj2wgs(p[0], p[1]) for p in checkpoints]

    if shape == "checkpoints" and len(checkpoints) < 2:
        shape = "loop"
        warnings.append("打卡点不足 2 个，已改用校园环线")

    rotate_deg = float(opts.get("rotate") or 0.0) % 360.0
    track_ratio = max(0.4, min(2.2, float(opts.get("track_ratio") or 1.167)))
    scale = max(0.35, min(1.15, float(opts.get("scale") if opts.get("scale") is not None else 1.0)))

    lap, laps, lap_len = _fit_lap(
        shape, center, radius, target_m, checkpoints, rng,
        rotate_deg=rotate_deg, scale=scale, track_ratio=track_ratio,
    )
    path = _stack_laps(lap, laps, alternate=(shape == "loop"),
                       drift_m={"checkpoints": 0.3, "track": 0.4}.get(shape, 1.2))
    # 操场 / 多圈打卡点：末尾截到目标里程（真人跑也是跑完半圈就停）
    if shape == "track" or (shape == "checkpoints" and laps > 1):
        if _path_len(path) > target_m + 1.0:
            path = _trim_path(path, target_m)
    if shape == "checkpoints":
        if laps > 1:
            warnings.append(f"打卡点每圈 {lap_len / 1000:.2f} km，共 {laps} 圈，末尾截到目标里程")
        elif target_m < 0.88 * lap_len:
            warnings.append(f"打卡点决定的实际里程为 {lap_len / 1000:.2f} km（无法再缩短）")
    if opts.get("reverse"):
        path = path[::-1]
    path = _resample(path, 1.0)
    if len(path) < 3:
        path = path + path[::-1][1:]
    cum = [0.0]
    for i in range(1, len(path)):
        cum.append(cum[-1] + haversine(path[i - 1], path[i]))
    if cum[-1] < 20.0:
        raise ValueError("生成的路线太短，请调大校园半径或目标里程")

    speed = 1000.0 / (pace * 60.0)                                  # m/s
    samples = _simulate_run(path, cum, speed, interval, rng)
    samples = _apply_drift(samples, path, cum, noise, rng)

    distance = _path_len([(a, b) for a, b, _ in samples])
    duration = samples[-1][2]
    # 热身段会把均速拉慢一点：整体缩放时间轴，让平均配速正好等于设定值
    target_dur = (distance / 1000.0) * pace * 60.0
    if duration > 0 and abs(target_dur - duration) > 1.0:
        k = target_dur / duration
        samples = [(a, b, t * k) for a, b, t in samples]
        duration = target_dur
    pace_actual = (duration / 60.0) / max(0.001, distance / 1000.0)
    max_speed = 0.0
    for i in range(1, len(samples)):
        dt = samples[i][2] - samples[i - 1][2]
        if dt > 0:
            max_speed = max(max_speed, haversine(samples[i - 1][:2], samples[i][:2]) / dt)
    if not (3.0 <= pace_actual <= 9.5):
        warnings.append(f"实际配速 {_fmt_pace(pace_actual)}/km 超出常见有效区间")

    preview = [(a, b) for a, b, _ in samples][::8]
    if preview[-1] != (samples[-1][0], samples[-1][1]):
        preview.append((samples[-1][0], samples[-1][1]))

    return {
        "points": [(round(a, 6), round(b, 6), t) for a, b, t in samples],
        "preview": [(round(a, 6), round(b, 6)) for a, b in preview],
        "distance_m": round(distance, 1),
        "duration_s": round(duration, 1),
        "pace": round(pace_actual, 2),
        "pace_text": _fmt_pace(pace_actual),
        "laps": laps,
        "lap_m": round(lap_len, 1),
        "samples": len(samples),
        "max_speed_kmh": round(max_speed * 3.6, 1),
        "shape": shape,
        "rotate": round(rotate_deg, 1),
        "track_ratio": round(track_ratio, 2),
        "scale": round(scale, 2),
        "coord": coord,
        "coord_shift_m": round(coord_shift, 1),
        "center_wgs": [round(center[0], 6), round(center[1], 6)],
        "seed": seed,
        "warnings": warnings,
    }


def _public_route(route):
    """给前端的版本：不带逐秒点列，只留预览和统计"""
    out = {k: v for k, v in route.items() if k != "points"}
    out["points"] = len(route["points"])
    return out


def write_campus_gpx(route):
    t0 = time.time() + 1.0
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<gpx version="1.1" creator="ios-locator" xmlns="http://www.topografix.com/GPX/1/1">',
        "  <trk><name>campus-run</name><trkseg>",
    ]
    for lat, lon, t in route["points"]:
        ts = t0 + t
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ts)) + f".{int((ts % 1) * 1000):03d}Z"
        lines.append(f'    <trkpt lat="{lat:.6f}" lon="{lon:.6f}"><time>{stamp}</time></trkpt>')
    lines += ["  </trkseg></trk>", "</gpx>"]
    path = os.path.join(tempfile.gettempdir(), f"ios-locator-campus-{int(time.time() * 1000)}.gpx")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines))
    return path


def _campus_watch(sess, route, auto_clear):
    """play 播完不会退出，得自己等时长、报进度、决定要不要清除"""
    start = time.time()
    total = route["duration_s"]
    next_report = 60.0
    while True:
        if STATE.get("session") is not sess:
            return
        elapsed = time.time() - start
        left = total + 8.0 - elapsed
        if elapsed >= next_report and left > 20:
            next_report += 120.0
            done_m = route["distance_m"] * min(1.0, max(0.0, elapsed - 4.0) / max(1.0, total))
            log("ok", f"校园跑 {done_m / 1000:.2f}/{route['distance_m'] / 1000:.2f} km"
                      f" · 剩余约 {_fmt_dur(max(0.0, total - (elapsed - 4.0)))}")
        if left <= 0:
            break
        time.sleep(min(15.0, max(0.5, left)))
    if STATE.get("session") is not sess:
        return
    log("ok", f"校园跑完成：{route['distance_m'] / 1000:.2f} km · "
              f"{route['pace_text']}/km · {_fmt_dur(total)}")
    if auto_clear:
        log("cmd", "跑完自动清除模拟定位")
        clear_location()


def start_campus_run(opts):
    dev = discover()
    if not dev:
        return False, no_device_msg(), None
    route = build_campus_route(opts)
    if dev.get("platform") == "android":
        ok, msg = android_prepare()
        if not ok:
            return False, msg, None
        auto_clear = bool(opts.get("auto_clear", True))
        meta = {
            "route": len(route["points"]),
            "lat": route["points"][0][0],
            "lon": route["points"][0][1],
            "campus": {
                "distance_m": route["distance_m"],
                "duration_s": route["duration_s"],
                "pace": route["pace"],
                "pace_text": route["pace_text"],
                "laps": route["laps"],
                "shape": route["shape"],
                "start_ts": time.time(),
            },
        }
        sess = _new_android_session("campus", meta)
        finish = (f"校园跑完成：{route['distance_m'] / 1000:.2f} km · "
                  f"{route['pace_text']}/km · {_fmt_dur(route['duration_s'])}")
        threading.Thread(target=_android_player,
                         args=(sess, route["points"], finish, auto_clear), daemon=True).start()
        return True, "已下发（Android 逐点回放）", route

    gpx = write_campus_gpx(route)
    kill_session()
    ok, msg = start_session(
        dev, "campus",
        ["play", "--udid", dev["udid"], gpx],
        {
            "route": len(route["points"]),
            "lat": route["points"][0][0],
            "lon": route["points"][0][1],
            "campus": {
                "distance_m": route["distance_m"],
                "duration_s": route["duration_s"],
                "pace": route["pace"],
                "pace_text": route["pace_text"],
                "laps": route["laps"],
                "shape": route["shape"],
                "start_ts": time.time(),
            },
        },
    )
    if ok and not STATE["demo"]:
        sess = STATE["session"]
        threading.Thread(
            target=_campus_watch,
            args=(sess, route, bool(opts.get("auto_clear", True))),
            daemon=True,
        ).start()
    return ok, msg, route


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
            force = qs.get("refresh") == ["1"]
            ios = discover_ios(force)
            android = discover_android(force)
            dev = current_device(force)
            sess = STATE["session"] or {}
            campus = sess.get("campus") or None
            if campus:
                campus = dict(campus)
                campus["elapsed"] = round(max(0.0, time.time() - campus["start_ts"]), 1)
                campus["progress"] = round(min(1.0, campus["elapsed"] / max(1.0, campus["duration_s"])), 4)
            is_ios = bool(dev and dev.get("platform") == "ios")
            return self._json({
                "ok": True,
                "cli": " ".join(CLAY) if CLAY else None,
                "cli_ok": bool(CLAY),
                "adb": ADB,
                "adb_ok": bool(ADB),
                "target": STATE.get("target"),
                "devices": {"ios": ios, "android": android},
                "device": dev,
                "dev_mode": dev_mode() if (dev and is_ios) else None,
                "ddi": ddi_mounted() if (dev and is_ios) else None,
                "session": {
                    "active": session_active(sess),
                    "platform": sess.get("platform"),
                    "mode": sess.get("mode"),
                    "lat": sess.get("lat"),
                    "lon": sess.get("lon"),
                    "route": sess.get("route"),
                    "campus": campus,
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

        if path == "/api/target":
            want = (self._body() or {}).get("platform")
            if want not in ("ios", "android"):
                return self._json({"ok": False, "error": "platform 必须是 ios 或 android"}, 400)
            STATE["target"] = want
            STATE["target_locked"] = True
            return self._json({"ok": True, "target": want, "device": current_device(True)})

        if path == "/api/clear":
            ok, msg = clear_location()
            return self._json({"ok": ok, "message": msg}, 200 if ok else 500)

        if path == "/api/play":
            data = self._body()
            pts = [(float(p[0]), float(p[1])) for p in data.get("points", [])]
            ok, msg = play_route(pts, data.get("speed", 5), data.get("noise", 0))
            return self._json({"ok": ok, "message": msg}, 200 if ok else 500)

        if path == "/api/campus/preview":
            data = self._body()
            try:
                route = build_campus_route(data)
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "error": f"生成失败：{exc}"}, 400)
            return self._json({"ok": True, "route": _public_route(route)})

        if path == "/api/campus/start":
            data = self._body()
            try:
                ok, msg, route = start_campus_run(data)
            except Exception as exc:  # noqa: BLE001
                return self._json({"ok": False, "message": f"生成失败：{exc}"}, 400)
            payload = {"ok": ok, "message": msg}
            if route:
                payload["route"] = _public_route(route)
            return self._json(payload, 200 if ok else 500)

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
    global ADB
    CLAY = find_cli()
    ADB = find_adb()
    if CLAY:
        log("ok", f"pymobiledevice3: {' '.join(CLAY)}")
    else:
        log("err", "未找到 pymobiledevice3（界面仍可打开，但无法下发定位）")

    if ADB:
        log("ok", f"adb: {ADB}")
    else:
        log("err", "未找到 adb（Android 功能不可用；可下载 platform-tools）")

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
