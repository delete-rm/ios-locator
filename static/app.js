/* iOS 定位 GUI 前端逻辑 */
(() => {
  "use strict";

  const $ = (s) => document.querySelector(s);
  const FAV_KEY = "ios-locator.favorites";
  const POS_KEY = "ios-locator.last-pos";
  const DEFAULT_POS = [39.9087, 116.3975];

  let mode = "teleport";           // teleport | route
  let routePts = [];
  let marker = null;
  let routeLayer = L.layerGroup();
  let busyCount = 0;

  /* ---------------- 地图 ---------------- */

  const startPos = (() => {
    try {
      const p = JSON.parse(localStorage.getItem(POS_KEY));
      if (Array.isArray(p) && p.length === 2) return p;
    } catch (_) {}
    return DEFAULT_POS;
  })();

  const map = L.map("map", { zoomControl: true }).setView(startPos, 13);

  const osm = L.tileLayer("https://tile.openstreetmap.de/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  });

  // Esri 的底图不需要 key；CARTO 的 basemaps 现在会返回 "API key required" 的占位图，已弃用
  const dark = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
    {
      maxNativeZoom: 16,
      maxZoom: 19,
      attribution: 'Tiles &copy; <a href="https://www.esri.com/">Esri</a> — Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
    }
  );

  const sat = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    {
      maxZoom: 19,
      attribution: 'Tiles &copy; <a href="https://www.esri.com/">Esri</a> — Esri, Maxar, Earthstar Geographics',
    }
  );

  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  (prefersDark ? dark : osm).addTo(map);

  L.control.layers({ "标准": osm, "暗色": dark, "卫星": sat }, null, { position: "bottomright" }).addTo(map);

  // 底图挂了也别慌：坐标输入和传送不依赖地图
  let tileWarned = false;
  [osm, dark, sat].forEach((layer) => {
    layer.on("tileerror", () => {
      if (tileWarned) return;
      tileWarned = true;
      toast("底图瓦片加载失败，可换「暗色/卫星」或直接手填经纬度", false);
    });
  });
  routeLayer.addTo(map);

  /* ---------------- 模式切换控件 ---------------- */

  const modeBox = L.DomUtil.create("div", "mode-switch leaflet-bar");
  modeBox.innerHTML = '<button data-mode="teleport" class="on">定点</button><button data-mode="route">路线</button>';
  L.DomEvent.disableClickPropagation(modeBox);
  modeBox.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-mode]");
    if (!btn) return;
    mode = btn.dataset.mode;
    modeBox.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === btn));
    updateRouteHint();
  });
  const ModeCtl = L.Control.extend({ onAdd: () => modeBox });
  new ModeCtl({ position: "topleft" }).addTo(map);

  /* ---------------- 图钉 ---------------- */

  function setMarker(lat, lon, recenter = false) {
    if (!marker) {
      marker = L.marker([lat, lon], { draggable: true }).addTo(map);
      marker.on("dragend", () => {
        const p = marker.getLatLng();
        fillInputs(p.lat, p.lng);
      });
    } else {
      marker.setLatLng([lat, lon]);
    }
    fillInputs(lat, lon);
    if (recenter) map.setView([lat, lon], Math.max(map.getZoom(), 13));
  }

  function fillInputs(lat, lon) {
    $("#lat").value = Number(lat).toFixed(6);
    $("#lon").value = Number(lon).toFixed(6);
  }

  map.on("click", (e) => {
    const { lat, lng } = e.latlng;
    if (mode === "route") {
      routePts.push([lat, lng]);
      drawRoute();
      updateRouteHint();
    } else {
      setMarker(lat, lng);
    }
  });

  /* ---------------- 路线 ---------------- */

  function drawRoute() {
    routeLayer.clearLayers();
    if (!routePts.length) return;
    L.polyline(routePts, { color: "#35d0a5", weight: 4, opacity: 0.9 }).addTo(routeLayer);
    routePts.forEach((p, i) => {
      L.circleMarker(p, {
        radius: 6, color: "#35d0a5", weight: 2,
        fillColor: i === 0 ? "#35d0a5" : "#0f1115", fillOpacity: 1,
      }).addTo(routeLayer).bindTooltip(String(i + 1));
    });
  }

  function updateRouteHint() {
    const el = $("#route-hint");
    if (mode === "route") {
      el.textContent = routePts.length
        ? `已添加 ${routePts.length} 个路径点，继续点击地图加点。`
        : "路线模式：点击地图依次添加路径点。";
    } else {
      el.textContent = "切换到地图左上角「路线」模式后连续点选路径点。";
    }
  }

  /* ---------------- 提示 ---------------- */

  let toastTimer = null;
  function toast(msg, ok = true) {
    const el = $("#toast");
    el.textContent = msg;
    el.className = `toast ${ok ? "ok" : "bad"}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 4200);
  }

  async function postJSON(url, body) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    return res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  }

  function setBusy(btn, on) {
    busyCount += on ? 1 : -1;
    document.body.classList.toggle("busy", busyCount > 0);
    if (btn) {
      btn.disabled = on;
      btn.classList.toggle("busy", on);
    }
  }

  /* ---------------- 设备状态 ---------------- */

  let lastStatus = null;

  async function refreshStatus(force = false) {
    try {
      const st = await fetch(`/api/status${force ? "?refresh=1" : ""}`).then((r) => r.json());
      lastStatus = st;
      const chip = $("#chip-device");
      if (!st.cli_ok) {
        chip.className = "chip bad";
        chip.textContent = "未安装 pymobiledevice3";
      } else if (!st.device) {
        chip.className = "chip bad";
        chip.textContent = "未检测到设备（插线并解锁 iPhone）";
      } else {
        const d = st.device;
        chip.className = "chip ok";
        chip.textContent = `${d.name} · iOS ${d.version}${st.demo ? " · 演示" : ""}`;
      }
      renderSession(st.session);
      renderSetup(st);
      updateButtons();
    } catch (err) {
      $("#chip-device").className = "chip bad";
      $("#chip-device").textContent = "后端未响应";
    }
  }

  function renderSetup(st) {
    const devChip = $("#chip-dev");
    const ddiChip = $("#chip-ddi");

    if (st.dev_mode === true) {
      devChip.className = "chip ok";
      devChip.textContent = "开发者模式 已开";
    } else if (st.dev_mode === false) {
      devChip.className = "chip bad";
      devChip.textContent = "开发者模式 未开";
    } else {
      devChip.className = "chip muted hidden";
    }

    if (st.device && st.ddi !== null && st.ddi !== undefined) {
      ddiChip.className = st.ddi ? "chip ok" : "chip muted";
      ddiChip.textContent = st.ddi ? "DDI 已挂载" : "DDI 未挂载";
      ddiChip.title = "只有 core-device 类命令需要 DDI，模拟定位不需要";
    } else {
      ddiChip.className = "chip muted hidden";
    }

    const needSetup = !!(st.device && st.dev_mode === false);
    $("#setup-card").classList.toggle("hidden", !needSetup);
  }

  function renderSession(s) {
    const chip = $("#chip-session");
    if (s && s.active) {
      chip.classList.remove("hidden");
      chip.className = "chip ok";
      chip.textContent = s.mode === "play"
        ? `路线播放中 · ${s.route || "?"} 点`
        : `模拟中 · ${Number(s.lat).toFixed(5)}, ${Number(s.lon).toFixed(5)}`;
    } else {
      chip.classList.add("hidden");
      chip.textContent = "无会话";
    }
  }

  function updateButtons() {
    const hasDevice = !!(lastStatus && lastStatus.device);
    const hasCli = !!(lastStatus && lastStatus.cli_ok);
    const ready = hasDevice && hasCli;
    ["#btn-go", "#btn-play", "#btn-clear", "#btn-stop"].forEach((sel) => {
      const el = $(sel);
      if (el && !el.classList.contains("busy")) el.disabled = !ready;
    });
  }

  /* ---------------- 动作 ---------------- */

  async function teleport(lat, lon) {
    const btn = $("#btn-go");
    setBusy(btn, true);
    try {
      const r = await postJSON("/api/location", { lat, lon });
      const msg = r.message || r.error || "失败";
      if (!r.ok && /developer mode|Failed to start service|InvalidService/i.test(msg)) {
        $("#setup-card").classList.remove("hidden");
        toast("手机还没开开发者模式，看左侧的引导卡片", false);
        refreshStatus(true);
        return;
      }
      toast(r.ok ? `已传送到 ${Number(lat).toFixed(5)}, ${Number(lon).toFixed(5)}` : msg, r.ok);
      localStorage.setItem(POS_KEY, JSON.stringify([lat, lon]));
      refreshStatus();
    } finally {
      setBusy(btn, false);
    }
  }

  $("#btn-go").addEventListener("click", () => {
    const lat = parseFloat($("#lat").value);
    const lon = parseFloat($("#lon").value);
    if (!isFinite(lat) || !isFinite(lon)) return toast("先填经纬度，或在地图上点一下", false);
    teleport(lat, lon);
  });

  $("#btn-clear").addEventListener("click", async () => {
    const btn = $("#btn-clear");
    setBusy(btn, true);
    try {
      const r = await postJSON("/api/clear");
      toast(r.ok ? "已清除模拟定位" : r.message || "清除失败", r.ok);
      refreshStatus();
    } finally {
      setBusy(btn, false);
    }
  });

  $("#btn-stop").addEventListener("click", async () => {
    const r = await postJSON("/api/stop");
    toast(r.message || "已停止", r.ok);
    setTimeout(() => refreshStatus(true), 300);
  });

  $("#btn-play").addEventListener("click", async () => {
    if (routePts.length < 2) return toast("至少点两个路径点", false);
    const btn = $("#btn-play");
    setBusy(btn, true);
    try {
      const speed = Number($("#speed").value);
      const noise = Number($("#noise").value) || 0;
      const r = await postJSON("/api/play", { points: routePts, speed, noise });
      toast(r.ok ? `开始播放 ${routePts.length} 点路线（${speed} km/h）` : r.message || "播放失败", r.ok);
      refreshStatus();
    } finally {
      setBusy(btn, false);
    }
  });

  $("#btn-route-clear").addEventListener("click", () => {
    routePts = [];
    drawRoute();
    updateRouteHint();
  });

  $("#speed").addEventListener("input", (e) => {
    $("#speedOut").textContent = `${e.target.value} km/h`;
  });

  $("#btn-refresh").addEventListener("click", () => refreshStatus(true));

  $("#btn-reveal").addEventListener("click", async () => {
    const btn = $("#btn-reveal");
    setBusy(btn, true);
    try {
      const r = await postJSON("/api/devmode", { action: "reveal" });
      toast(r.message || (r.ok ? "已显示开关" : "失败"), r.ok);
      setTimeout(() => refreshStatus(true), 800);
    } finally {
      setBusy(btn, false);
    }
  });

  $("#btn-recheck").addEventListener("click", () => refreshStatus(true));

  $("#btn-recheck2").addEventListener("click", () => refreshStatus(true));

  $("#btn-ddi").addEventListener("click", async () => {
    const btn = $("#btn-ddi");
    if (!confirm("挂载/安装 DDI 会下载镜像（首次可能上百 MB，几分钟），继续？")) return;
    setBusy(btn, true);
    try {
      const r = await postJSON("/api/ddi");
      toast(r.ok ? r.message.split("\n")[0] : `挂载失败：${r.message || ""}`.slice(0, 160), r.ok);
      setTimeout(() => refreshStatus(true), 800);
    } finally {
      setBusy(btn, false);
    }
  });

  $("#btn-quit").addEventListener("click", async () => {
    if (!confirm("停止本地服务？页面随后会失去连接。")) return;
    try { await postJSON("/api/quit"); } catch (_) {}
    document.body.innerHTML =
      '<div style="display:flex;height:100vh;align-items:center;justify-content:center;flex-direction:column;gap:10px;color:#8b95a5">'
      + '<div style="font-size:18px;color:#e6e9ef">服务已退出</div>'
      + '<div>可以关闭此页面；下次双击「iOS 定位.app」重新启动。</div></div>';
  });

  /* ---------------- 搜索 ---------------- */

  const searchInput = $("#q");
  const resultsEl = $("#results");

  async function doSearch() {
    const q = searchInput.value.trim();
    if (!q) return;
    try {
      const r = await fetch(`/api/geocode?q=${encodeURIComponent(q)}`).then((x) => x.json());
      if (!r.ok) return toast(r.error || "搜索失败", false);
      if (!r.results.length) return toast("没找到这个地点", false);
      resultsEl.innerHTML = "";
      r.results.forEach((item) => {
        const row = document.createElement("div");
        row.textContent = item.name;
        row.addEventListener("click", () => {
          resultsEl.classList.add("hidden");
          map.setView([item.lat, item.lon], 14);
          setMarker(item.lat, item.lon);
        });
        resultsEl.appendChild(row);
      });
      resultsEl.classList.remove("hidden");
    } catch (err) {
      toast("搜索失败：网络或 Nominatim 不可达", false);
    }
  }

  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); doSearch(); }
    if (e.key === "Escape") resultsEl.classList.add("hidden");
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".searchwrap")) resultsEl.classList.add("hidden");
  });

  /* ---------------- 收藏 ---------------- */

  function loadFavs() {
    try {
      const list = JSON.parse(localStorage.getItem(FAV_KEY) || "[]");
      return Array.isArray(list) ? list : [];
    } catch (_) {
      return [];
    }
  }

  function saveFavs(list) {
    localStorage.setItem(FAV_KEY, JSON.stringify(list));
    renderFavs();
  }

  function renderFavs() {
    const list = loadFavs();
    const ul = $("#favs");
    ul.innerHTML = "";
    $("#fav-count").textContent = String(list.length);
    $("#fav-empty").classList.toggle("hidden", list.length > 0);

    list.forEach((f, idx) => {
      const li = document.createElement("li");

      const name = document.createElement("span");
      name.className = "name";
      name.textContent = f.name || `${Number(f.lat).toFixed(3)}, ${Number(f.lon).toFixed(3)}`;
      name.title = `${f.lat}, ${f.lon}`;

      const coord = document.createElement("span");
      coord.className = "coord";
      coord.textContent = `${Number(f.lat).toFixed(4)},${Number(f.lon).toFixed(4)}`;

      const go = document.createElement("span");
      go.className = "del";
      go.textContent = "⚡";
      go.title = "直接传送";
      go.addEventListener("click", (e) => {
        e.stopPropagation();
        setMarker(f.lat, f.lon, true);
        teleport(f.lat, f.lon);
      });

      const del = document.createElement("span");
      del.className = "del";
      del.textContent = "×";
      del.title = "删除";
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        const next = loadFavs();
        next.splice(idx, 1);
        saveFavs(next);
      });

      li.append(name, coord, go, del);
      li.addEventListener("click", () => {
        map.setView([f.lat, f.lon], 14);
        setMarker(f.lat, f.lon);
      });
      ul.appendChild(li);
    });
  }

  $("#btn-save").addEventListener("click", () => {
    const lat = parseFloat($("#lat").value);
    const lon = parseFloat($("#lon").value);
    if (!isFinite(lat) || !isFinite(lon)) return toast("先选一个位置", false);
    const list = loadFavs();
    list.unshift({ name: $("#favname").value.trim(), lat, lon });
    saveFavs(list.slice(0, 40));
    $("#favname").value = "";
    toast("已收藏");
  });

  /* ---------------- 日志 ---------------- */

  let logSig = "";

  async function refreshLogs() {
    try {
      const r = await fetch("/api/logs").then((x) => x.json());
      const sig = `${r.logs.length}:${r.logs.length ? r.logs[r.logs.length - 1].t + r.logs[r.logs.length - 1].msg : ""}`;
      if (sig === logSig) return;
      logSig = sig;
      const pre = $("#log");
      pre.innerHTML = r.logs
        .map((l) => {
          const cls = l.level === "err" ? "err" : l.level === "cmd" ? "cmd" : l.level === "ok" ? "ok" : "";
          const esc = String(l.msg).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
          return `<span class="${cls}">[${l.t}] ${esc}</span>`;
        })
        .join("\n");
      pre.scrollTop = pre.scrollHeight;
    } catch (_) {}
  }

  $("#btn-log-clear").addEventListener("click", () => {
    $("#log").textContent = "";
    logSig = "";
  });

  /* ---------------- 启动 ---------------- */

  setMarker(startPos[0], startPos[1]);
  renderFavs();
  updateRouteHint();
  refreshStatus();
  refreshLogs();

  // 便于调试/自动化测试（本地工具，暴露少量内部状态）
  window.__iosLocator = {
    map,
    setMarker,
    teleport,
    addRoutePoint: (lat, lon) => { routePts.push([lat, lon]); drawRoute(); updateRouteHint(); },
    getRoute: () => routePts.slice(),
    setMode: (m) => {
      mode = m;
      modeBox.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.mode === m));
      updateRouteHint();
    },
  };

  setInterval(() => refreshStatus(), 20000);
  setInterval(refreshLogs, 2500);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) { refreshStatus(); refreshLogs(); }
  });
})();
