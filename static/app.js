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
  modeBox.innerHTML = '<button data-mode="teleport" class="on">定点</button>'
    + '<button data-mode="route">路线</button>'
    + '<button data-mode="campus">校园</button>';
  L.DomEvent.disableClickPropagation(modeBox);
  modeBox.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-mode]");
    if (!btn) return;
    mode = btn.dataset.mode;
    modeBox.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === btn));
    if (mode === "campus") {
      if (!campus.center) {
        const lat = parseFloat($("#lat").value);
        const lon = parseFloat($("#lon").value);
        if (isFinite(lat) && isFinite(lon)) setCampusCenter(lat, lon);
      }
      drawCampus();
      updateCampusHint();
    }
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
    } else if (mode === "campus") {
      if (campus.shape === "checkpoints") {
        campus.pts.push([lat, lng]);
        invalidateCampusRoute();
        drawCampus();
        updateCampusHint();
      } else {
        setCampusCenter(lat, lng);
      }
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

  /* ---------------- 校园跑 ---------------- */

  const CAMPUS_KEY = "ios-locator.campus";
  const campus = (() => {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(CAMPUS_KEY) || "{}") || {}; } catch (_) {}
    return {
      center: Array.isArray(saved.center) ? saved.center : null,
      radius: Number(saved.radius) || 600,
      shape: saved.shape || "loop",
      preset: saved.preset || "generic",
      coord: saved.coord || "wgs84",
      rotate: Number(saved.rotate) || 0,
      scale: Number(saved.scale) || 1,
      ratio: Number(saved.ratio) || 1.167,
      pts: [],
      route: null,
    };
  })();

  const PRESETS = {
    generic: { paceMax: 9.5, pace: 6.5, target: 2.4, hint: "" },
    zijing: {
      paceMax: 7.5,
      pace: 6.5,
      target: 2.0,
      hint: "紫荆悦跑：配速须快于 8'00\"/km，里程按活动要求；定位权限选「始终允许」，跑步时别锁屏。",
    },
    chengxi: {
      paceMax: 9.5,
      pace: 6.5,
      target: 2.0,
      shape: "track",
      radius: 103,                       // 外廓半径（边缘实测：中线 49.4 m）
      ratio: 0.62,                       // 这条跑道直道很短（半圆占比大）
      rotate: 88,                        // 长轴方位（瓦片测量 87~88°）
      scale: 1.0,
      coord: "gcj02",
      center: [19.982200, 110.335126],   // GCJ-02（小程序里看到的位置）
      view: [19.984208, 110.330758],     // 对应的 WGS-84，用于地图定位
      hint: "海南医科大学城西校区操场：按 18 级瓦片像素级校准，轨迹贴内道；"
        + "坐标是 GCJ-02，小程序里正好落在跑道上。",
    },
    qilin: {
      paceMax: 9.5,
      pace: 6.5,
      target: 2.0,
      shape: "track",
      radius: 117,                       // 外廓半径（边缘实测：中线 45.6 m）
      ratio: 1.01,                       // 直道半长 / 中线半径
      rotate: 87,                        // 长轴方位（瓦片级测量 87.3°）
      scale: 1.0,
      coord: "gcj02",
      center: [23.158898, 113.368921],   // GCJ-02（小程序里看到的位置）
      view: [23.161409, 113.363423],     // 对应的 WGS-84，用于地图定位
      hint: "启林南操场（华农启林南运动场）：按 18 级瓦片做过像素级校准（中心、朝向、直道比例），"
        + "轨迹压在跑道中间车道；坐标是 GCJ-02，小程序里正好落在跑道上。",
    },
  };

  const campusLayer = L.layerGroup().addTo(map);
  let campusCircle = null;
  let campusTimer = null;
  let progStart = 0, progTotal = 0, progKm = 0;
  let previewSeq = 0;
  let previewDebounce = null;

  function fmtDur(sec) {
    sec = Math.max(0, Math.round(sec));
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  }

  function saveCampus() {
    localStorage.setItem(CAMPUS_KEY, JSON.stringify({
      center: campus.center, radius: campus.radius, shape: campus.shape,
      preset: campus.preset, coord: campus.coord,
      rotate: campus.rotate, scale: campus.scale, ratio: campus.ratio,
    }));
  }

  function updatePaceLabel() {
    const p = Number($("#c-pace").value);
    $("#c-pace-out").textContent = `${Math.floor(p)}'${String(Math.round((p % 1) * 60)).padStart(2, "0")}"/km`;
  }

  function updatePresetHint() {
    const base = (PRESETS[$("#c-preset").value] || {}).hint || "";
    const coord = $("#c-coord").value === "gcj02"
      ? "GCJ-02 已反算为 WGS-84 下发；预览在本工具地图上会比小程序里「偏」几百米，属正常。"
      : "";
    const txt = [base, coord].filter(Boolean).join(" ");
    const el = $("#c-preset-hint");
    el.textContent = txt;
    el.classList.toggle("hidden", !txt);
  }

  function applyPreset(name, keepValues) {
    const p = PRESETS[name] || PRESETS.generic;
    const slider = $("#c-pace");
    slider.max = String(p.paceMax);
    if (!keepValues || Number(slider.value) > p.paceMax) slider.value = String(p.pace);
    if (!keepValues) {
      $("#c-target").value = String(p.target);
      if (p.shape) {
        campus.shape = p.shape;
        $("#c-shape").value = p.shape;
        $("#c-radius").disabled = p.shape === "checkpoints";
        updateTrackOpts();
      }
      if (p.radius) {
        campus.radius = p.radius;
        $("#c-radius").value = String(p.radius);
        $("#c-radius-out").textContent = `${p.radius} m`;
        if (campusCircle) campusCircle.setRadius(p.radius);
      }
      if (p.rotate !== undefined) {
        campus.rotate = p.rotate;
        $("#c-rotate").value = String(p.rotate);
        $("#c-rotate-out").textContent = `${p.rotate}°`;
      }
      if (p.scale !== undefined) {
        campus.scale = p.scale;
        const pc = Math.round(p.scale * 100);
        $("#c-scale").value = String(pc);
        $("#c-scale-out").textContent = `${pc}%`;
      }
      if (p.ratio !== undefined) {
        campus.ratio = p.ratio;
        $("#c-ratio").value = String(p.ratio);
      }
      if (p.coord) {
        campus.coord = p.coord;
        $("#c-coord").value = p.coord;
      }
      if (p.center) campus.center = p.center.slice();
      saveCampus();
      drawCampus();
      updateCampusHint();
    }
    updatePaceLabel();
    updatePresetHint();
  }

  function setCampusCenter(lat, lon) {
    campus.center = [lat, lon];
    saveCampus();
    invalidateCampusRoute();
    drawCampus();
    updateCampusHint();
  }

  function invalidateCampusRoute() {
    campus.route = null;
    campusLayer.clearLayers();
    ["#c-dist", "#c-time", "#c-laps"].forEach((s) => ($(s).textContent = "—"));
    $("#c-badge").textContent = "—";
    drawCampus();
  }

  function drawCampus() {
    campusLayer.clearLayers();
    campusCircle = null;
    // GCJ-02 输入时，圆心要画在后端反算出的 WGS-84 位置上，否则会偏几百米
    const center = (campus.route && campus.route.center_wgs)
      || (campus.coord === "gcj02" ? null : campus.center);
    if (center && campus.shape !== "checkpoints") {
      campusCircle = L.circle(center, {
        radius: campus.radius, color: "#57b6ff", weight: 1.5,
        dashArray: "4 7", fillColor: "#57b6ff", fillOpacity: 0.05,
      }).addTo(campusLayer);
      L.circleMarker(center, {
        radius: 4.5, color: "#57b6ff", weight: 2, fillColor: "#0f1115", fillOpacity: 1,
      }).addTo(campusLayer);
    }
    campus.pts.forEach((p, i) => {
      L.circleMarker(p, {
        radius: 5, color: "#ffd166", weight: 2, fillColor: "#ffd166", fillOpacity: 0.9,
      }).bindTooltip(`打卡点 ${i + 1}`).addTo(campusLayer);
    });
    if (campus.route && campus.route.preview && campus.route.preview.length > 1) {
      // 先画一层白描边，保证在任何底图上都看得见
      L.polyline(campus.route.preview, {
        color: "#ffffff", weight: 8, opacity: 0.55, interactive: false,
      }).addTo(campusLayer);
      L.polyline(campus.route.preview, {
        color: "#00e6a2", weight: 4, opacity: 1,
      }).addTo(campusLayer);
      L.circleMarker(campus.route.preview[0], {
        radius: 7, color: "#00e6a2", weight: 3, fillColor: "#0f1115", fillOpacity: 1,
      }).bindTooltip("起点 / 终点").addTo(campusLayer);
    }
  }

  function updateCampusHint() {
    const el = $("#c-hint");
    if (campus.shape === "checkpoints") {
      el.textContent = campus.pts.length
        ? `已添加 ${campus.pts.length} 个打卡点：按目标里程自动绕圈，每圈按顺序经过。`
        : "「打卡点连线」：在地图上按顺序点出打卡点，至少 2 个。";
    } else if (!campus.center) {
      el.textContent = "先切到地图左上角「校园」模式，点地图设置校园中心。";
    } else {
      el.textContent = `校园中心 ${campus.center[0].toFixed(4)}, ${campus.center[1].toFixed(4)}`
        + " · 再点地图可移动中心。";
    }
  }

  function renderCampusStats(route) {
    $("#c-dist").textContent = `${(route.distance_m / 1000).toFixed(2)} km`;
    $("#c-time").textContent = fmtDur(route.duration_s);
    const laps = route.lap_m ? route.distance_m / route.lap_m : route.laps;
    const shown = Math.abs(laps - Math.round(laps)) < 0.05
      ? `${Math.round(laps)} 圈`
      : `${laps.toFixed(1)} 圈`;
    $("#c-laps").textContent = (route.shape === "checkpoints" && route.laps <= 1)
      ? `${route.samples} 点`
      : shown;
    $("#c-badge").textContent = `${route.pace_text}/km`;
    $("#c-laps").title = route.lap_m ? `每圈约 ${Math.round(route.lap_m)} m` : "";
  }

  function updateTrackOpts() {
    $("#c-track-opts").classList.toggle("hidden", $("#c-shape").value !== "track");
  }

  function campusBody() {
    const lat = parseFloat($("#lat").value);
    const lon = parseFloat($("#lon").value);
    return {
      center: campus.center || [isFinite(lat) ? lat : DEFAULT_POS[0], isFinite(lon) ? lon : DEFAULT_POS[1]],
      radius: campus.radius,
      target_km: Number($("#c-target").value) || 2.4,
      pace: Number($("#c-pace").value) || 6.5,
      shape: $("#c-shape").value,
      coord: $("#c-coord").value,
      rotate: campus.rotate,
      scale: campus.scale,
      track_ratio: campus.ratio,
      preset: $("#c-preset").value,
      checkpoints: campus.pts,
      interval: Number($("#c-interval").value) || 1,
      noise: Number($("#c-noise").value),
      reverse: $("#c-reverse").checked,
    };
  }

  async function campusPreview(silent) {
    const seq = ++previewSeq;
    const r = await postJSON("/api/campus/preview", campusBody());
    if (seq !== previewSeq) return null;
    if (!r.ok) {
      toast(r.error || "生成路线失败", false);
      return null;
    }
    campus.route = r.route;
    drawCampus();
    renderCampusStats(r.route);
    const warn = (r.route.warnings && r.route.warnings[0]) || "";
    if (!silent) {
      const shift = r.route.coord === "gcj02"
        ? ` · 已反算 WGS-84（偏移 ${Math.round(r.route.coord_shift_m)} m）`
        : "";
      const head = `路线就绪：${(r.route.distance_m / 1000).toFixed(2)} km · ${r.route.pace_text}/km · ${fmtDur(r.route.duration_s)}${shift}`;
      toast(warn ? `${head}（${warn}）` : head, !warn);
      map.fitBounds(r.route.preview, { padding: [50, 50] });
    } else if (warn) {
      toast(warn, false);
    }
    return r.route;
  }

  function schedulePreview() {
    if (!campus.route) return;
    clearTimeout(previewDebounce);
    previewDebounce = setTimeout(() => campusPreview(true), 450);
  }

  function tickProgress() {
    const elapsed = Math.max(0, (Date.now() - progStart) / 1000);
    const p = Math.min(1, elapsed / Math.max(1, progTotal));
    $("#c-prog-bar").style.width = `${(p * 100).toFixed(1)}%`;
    $("#c-prog-text").textContent = `${(progKm * p).toFixed(2)} / ${progKm.toFixed(2)} km`
      + ` · 已跑 ${fmtDur(elapsed)} · 剩余 ${fmtDur(progTotal - elapsed)}`;
    if (p >= 1) {
      clearInterval(campusTimer);
      campusTimer = null;
      setTimeout(() => refreshStatus(true), 4000);
    }
  }

  function startProgress(route, elapsed = 0, waitHandshake = false) {
    progKm = route.distance_m / 1000;
    progTotal = route.duration_s;
    // DVT 建会话要 2~6 秒，进度从握手后开始算
    progStart = Date.now() - elapsed * 1000 + (waitHandshake ? 5000 : 0);
    $("#c-prog-row").classList.remove("hidden");
    $("#c-prog-text").classList.remove("hidden");
    clearInterval(campusTimer);
    campusTimer = setInterval(tickProgress, 1000);
    tickProgress();
  }

  function stopProgress() {
    clearInterval(campusTimer);
    campusTimer = null;
    $("#c-prog-row").classList.add("hidden");
    $("#c-prog-text").classList.add("hidden");
    $("#c-prog-bar").style.width = "0%";
  }

  function syncProgress(sess) {
    const running = !!(sess && sess.active && sess.campus);
    if (running) {
      const c = sess.campus;
      if (!campusTimer) startProgress(c, c.elapsed || 0);
    } else if (campusTimer) {
      stopProgress();
    }
  }

  $("#c-shape").addEventListener("change", (e) => {
    campus.shape = e.target.value;
    saveCampus();
    $("#c-radius").disabled = campus.shape === "checkpoints";
    updateTrackOpts();
    invalidateCampusRoute();
    updateCampusHint();
  });

  $("#c-rotate").addEventListener("input", (e) => {
    campus.rotate = Number(e.target.value);
    $("#c-rotate-out").textContent = `${campus.rotate}°`;
    saveCampus();
    invalidateCampusRoute();
    schedulePreview();
  });

  $("#c-scale").addEventListener("input", (e) => {
    campus.scale = Number(e.target.value) / 100;
    $("#c-scale-out").textContent = `${e.target.value}%`;
    saveCampus();
    invalidateCampusRoute();
    schedulePreview();
  });

  $("#c-radius").addEventListener("input", (e) => {
    campus.radius = Number(e.target.value);
    $("#c-radius-out").textContent = `${campus.radius} m`;
    saveCampus();
    if (campusCircle) campusCircle.setRadius(campus.radius);
    invalidateCampusRoute();
    schedulePreview();
  });

  $("#c-pace").addEventListener("input", () => {
    updatePaceLabel();
    invalidateCampusRoute();
    schedulePreview();
  });

  $("#c-preset").addEventListener("change", (e) => {
    campus.preset = e.target.value;
    saveCampus();
    applyPreset(campus.preset);
    const p = PRESETS[campus.preset] || {};
    if (p.coord === "gcj02") campus.coord = "gcj02";
    if (p.view) {
      map.setView(p.view, 16);
      if (window.__iosLocator && window.__iosLocator.setMode) window.__iosLocator.setMode("campus");
      setCampusCenter(campus.center[0], campus.center[1]);
    }
    invalidateCampusRoute();
    if (p.center) campusPreview(false);
    else schedulePreview();
  });

  $("#c-coord").addEventListener("change", (e) => {
    campus.coord = e.target.value;
    saveCampus();
    updatePresetHint();
    invalidateCampusRoute();
    schedulePreview();
  });

  $("#c-ratio").addEventListener("input", (e) => {
    campus.ratio = Number(e.target.value) || 1.167;
    saveCampus();
    invalidateCampusRoute();
    schedulePreview();
  });

  ["#c-target", "#c-interval", "#c-noise", "#c-reverse"].forEach((sel) => {
    $(sel).addEventListener("input", () => { invalidateCampusRoute(); schedulePreview(); });
  });

  /* ---------------- 操场自动识别 ---------------- */

  let satOn = false;
  function ensureSatellite() {
    if (satOn) return;
    try {
      [osm, dark].forEach((l) => { if (map.hasLayer(l)) map.removeLayer(l); });
      if (!map.hasLayer(sat)) sat.addTo(map);
      satOn = true;
    } catch (_) {}
  }

  let lastDetect = null;

  function detectConfClass(c) {
    if (c >= 0.8) return "good";
    if (c >= 0.55) return "meh";
    return "bad";
  }

  function renderDetect(res) {
    const rows = [
      ["中心", `${res.center.lat.toFixed(6)}, ${res.center.lon.toFixed(6)}`],
      ["朝向", `${res.rotate}°`],
      ["外廓半径", `${res.radius} m`],
      ["跑道比例", res.ratio.toFixed(2)],
      ["一圈", `${res.lap_m} m`],
      ["中线偏差", `${res.offset_m} m`],
      ["覆盖率", `${Math.round(res.coverage * 100)}%`],
      ["内道半径", `${res.inner_r_m} m`],
    ];
    let html = rows
      .map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`)
      .join("");

    const corr = res.standard_lap;
    if (corr) {
      html += `<div style="grid-column:1/-1;margin-top:6px;padding-top:7px;`
        + `border-top:1px dashed var(--stroke)"><span>若按标准 400 m 校正</span>`
        + `<b>比例 ${corr.ratio.toFixed(2)} · 半径 ${corr.radius} m</b></div>`;
    }
    $("#detect-grid").innerHTML = html;

    // 保存两种候选，供「应用」时选择
    lastDetect.candidates = [
      { key: "fit", label: "自动拟合", radius: res.radius, ratio: res.ratio, lap: res.lap_m },
    ];
    if (corr) {
      lastDetect.candidates.push({
        key: "400",
        label: `标准 400 m（比例 ${corr.ratio.toFixed(2)}）`,
        radius: corr.radius, ratio: corr.ratio, lap: 400,
      });
    }
    // 其他可行解（几何歧义时会出现形状不同但覆盖率相近的拟合）
    (res.alternatives || []).forEach((a, i) => {
      if (i === 0) return;   // 第 0 个就是当前结果
      const dup = lastDetect.candidates.some(
        (c) => Math.abs(c.radius - a.radius) < 3 && Math.abs(c.ratio - a.ratio) < 0.06
      );
      if (dup) return;
      lastDetect.candidates.push({
        key: `alt${i}`,
        label: `备选 ${i}：比例 ${a.ratio.toFixed(2)} · ${a.lap_m} m`,
        radius: a.radius, ratio: a.ratio, lap: a.lap_m,
      });
    });

    const sel = $("#detect-cand");
    sel.innerHTML = lastDetect.candidates
      .map((c) => `<option value="${c.key}">${c.label}</option>`).join("");
    sel.classList.toggle("hidden", lastDetect.candidates.length < 2);

    const chip = $("#detect-conf");
    const pct = Math.round(res.confidence * 100);
    chip.className = `detect-conf ${detectConfClass(res.confidence)}`;
    chip.textContent = `置信度 ${pct}%`;
    chip.title = res.confidence >= 0.8
      ? "覆盖率高、中线正，可以直接用"
      : res.confidence >= 0.55
        ? "大体贴合，建议应用后看一眼预览"
        : "拟合较差，换个操场或手动校准";

    $("#detect-card").classList.remove("hidden");
  }

  async function runDetect() {
    const center = campus.center
      || [parseFloat($("#lat").value), parseFloat($("#lon").value)];
    if (!isFinite(center[0]) || !isFinite(center[1])) {
      return toast("先把地图对准操场，点一下设中心", false);
    }
    const btn = $("#btn-c-detect");
    setBusy(btn, true);
    document.body.classList.add("detecting");
    try {
      const res = await window.AutoTrack.detect(
        { lat: center[0], lng: center[1] },
        { standardLap: $("#c-std400").checked ? 400 : 0 }
      );
      lastDetect = res;
      renderDetect(res);
      setCampusCenter(res.center.lat, res.center.lon);
      campus.shape = "track";
      $("#c-shape").value = "track";
      updateTrackOpts();
      campus.radius = res.radius;
      $("#c-radius").value = String(res.radius);
      $("#c-radius-out").textContent = `${res.radius} m`;
      campus.rotate = res.rotate;
      $("#c-rotate").value = String(res.rotate);
      $("#c-rotate-out").textContent = `${res.rotate}°`;
      campus.ratio = res.ratio;
      $("#c-ratio").value = String(res.ratio);
      // 识别结果是像素直接反算的 WGS-84，必须显式声明，
      // 否则会继承预设置下的 GCJ-02 被再反算一次（整体偏 600 m）
      campus.coord = "wgs84";
      $("#c-coord").value = "wgs84";
      invalidateCampusRoute();
      await campusPreview(true);
      // 切到卫星底图并放大，让用户直接看轨迹有没有压在跑道上
      ensureSatellite();
      map.setView(res.center, 18);
      // 收紧视野到操场附近，便于看清贴合
      setTimeout(() => {
        try {
          const r = campus.route;
          if (r && r.preview.length > 2) map.fitBounds(r.preview, { padding: [40, 40] });
        } catch (_) {}
      }, 300);
      toast(`识别完成（${Math.round(res.confidence * 100)}% 置信度）`, res.confidence >= 0.55);
    } catch (err) {
      toast(err.message || "识别失败", false);
    } finally {
      setBusy(btn, false);
      document.body.classList.remove("detecting");
    }
  }

  $("#btn-c-detect").addEventListener("click", runDetect);

  $("#btn-detect-apply").addEventListener("click", () => {
    if (!lastDetect) return;
    const key = $("#detect-cand").value;
    const c = (lastDetect.candidates || []).find((x) => x.key === key);
    if (c) {
      campus.radius = c.radius;
      $("#c-radius").value = String(c.radius);
      $("#c-radius-out").textContent = `${c.radius} m`;
      campus.ratio = c.ratio;
      $("#c-ratio").value = String(c.ratio);
    }
    saveCampus();
    invalidateCampusRoute();
    campusPreview(false);
    $("#detect-card").classList.add("hidden");
    toast(`已应用：${c ? c.label : "识别参数"}`);
  });

  $("#detect-cand").addEventListener("change", (e) => {
    const c = (lastDetect.candidates || []).find((x) => x.key === e.target.value);
    if (!c) return;
    campus.radius = c.radius;
    $("#c-radius").value = String(c.radius);
    $("#c-radius-out").textContent = `${c.radius} m`;
    campus.ratio = c.ratio;
    $("#c-ratio").value = String(c.ratio);
    invalidateCampusRoute();
    campusPreview(true);
  });

  $("#btn-detect-retry").addEventListener("click", () => {
    $("#detect-card").classList.add("hidden");
    runDetect();
  });

  $("#btn-detect-close").addEventListener("click", () => {
    $("#detect-card").classList.add("hidden");
  });

  $("#btn-c-preview").addEventListener("click", async () => {
    if (campus.shape === "checkpoints" && campus.pts.length < 2) {
      return toast("先在地图上点出至少 2 个打卡点", false);
    }
    if (campus.shape !== "checkpoints" && !campus.center) {
      return toast("先在地图上设置校园中心", false);
    }
    const btn = $("#btn-c-preview");
    setBusy(btn, true);
    try { await campusPreview(false); } finally { setBusy(btn, false); }
  });

  $("#btn-c-start").addEventListener("click", async () => {
    if (campus.shape === "checkpoints" && campus.pts.length < 2) {
      return toast("先在地图上点出至少 2 个打卡点", false);
    }
    if (campus.shape !== "checkpoints" && !campus.center) {
      return toast("先在地图上设置校园中心", false);
    }
    const btn = $("#btn-c-start");
    setBusy(btn, true);
    try {
      const r = await postJSON("/api/campus/start", { ...campusBody(), auto_clear: $("#c-autoclear").checked });
      if (!r.ok) {
        if (/developer mode|Failed to start service|InvalidService/i.test(r.message || "")) {
          $("#setup-card").classList.remove("hidden");
        }
        toast(r.message || "启动失败", false);
        return;
      }
      if (r.route) {
        campus.route = r.route;
        drawCampus();
        renderCampusStats(r.route);
      }
      toast(`校园跑开始：${(r.route ? r.route.distance_m / 1000 : 0).toFixed(2)} km`
        + ` · ${r.route ? r.route.pace_text : ""}/km`, true);
      if (r.route) startProgress(r.route, 0, true);
      refreshStatus(true);
    } finally {
      setBusy(btn, false);
    }
  });

  $("#btn-c-stop").addEventListener("click", async () => {
    const r = await postJSON("/api/stop");
    toast(r.message || "已停止", r.ok);
    stopProgress();
    setTimeout(() => refreshStatus(true), 300);
  });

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

  function platLabel(p) {
    return p === "android" ? "Android" : "iOS";
  }

  function renderPlatformSwitch(st) {
    const box = $("#plat-switch");
    const devs = st.devices || {};
    const hasAny = !!(devs.ios || devs.android);
    const both = !!(devs.ios && devs.android);
    box.classList.toggle("hidden", !hasAny);
    box.querySelectorAll("button[data-plat]").forEach((b) => {
      const p = b.dataset.plat;
      b.classList.toggle("on", p === st.target);
      // 只连了一端时，另一端的按钮置灰
      b.disabled = !devs[p];
      b.title = devs[p] ? `切换到 ${platLabel(p)}` : `未检测到 ${platLabel(p)} 设备`;
    });
    if (st.target === "android" && devs.android && devs.android.ready === false) {
      // 未授权时提示一下
      box.title = "Android 未授权：请在手机上点「允许 USB 调试」";
    } else {
      box.title = "";
    }
    return both;
  }

  async function refreshStatus(force = false) {
    try {
      const st = await fetch(`/api/status${force ? "?refresh=1" : ""}`).then((r) => r.json());
      lastStatus = st;
      const chip = $("#chip-device");
      const devs = st.devices || {};
      const plat = st.target || "ios";
      const platformOk = plat === "android" ? st.adb_ok : st.cli_ok;
      const tool = plat === "android" ? "adb（platform-tools）" : "pymobiledevice3";

      if (!platformOk) {
        chip.className = "chip bad";
        chip.textContent = `未安装 ${tool}`;
      } else if (!st.device) {
        chip.className = "chip bad";
        chip.textContent = plat === "android"
          ? "未检测到 Android（USB 调试 + 允许授权）"
          : "未检测到设备（插线并解锁 iPhone）";
      } else if (plat === "android" && st.device.ready === false) {
        chip.className = "chip bad";
        chip.textContent = `Android 未授权：在手机点「允许 USB 调试」（${st.device.serial}）`;
      } else {
        const d = st.device;
        chip.className = "chip ok";
        chip.textContent = plat === "android"
          ? `${d.name} · Android ${d.version}${d.emulator ? " · 模拟器" : ""}`
          : `${d.name} · iOS ${d.version}${st.demo ? " · 演示" : ""}`;
      }
      renderPlatformSwitch(st);
      renderSession(st.session);
      renderSetup(st);
      updateButtons();
    } catch (err) {
      $("#chip-device").className = "chip bad";
      $("#chip-device").textContent = "后端未响应";
    }
  }

  $("#plat-switch").addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-plat]");
    if (!btn || btn.disabled) return;
    const r = await postJSON("/api/target", { platform: btn.dataset.plat });
    if (!r.ok) return toast(r.error || "切换失败", false);
    toast(`已切换到 ${platLabel(btn.dataset.plat)}`);
    refreshStatus(true);
  });

  function renderSetup(st) {
    const devChip = $("#chip-dev");
    const ddiChip = $("#chip-ddi");
    const isIos = !!(st.device && st.device.platform === "ios");

    if (!isIos) {
      devChip.className = "chip muted hidden";
      ddiChip.className = "chip muted hidden";
      $("#setup-card").classList.add("hidden");
      $("#btn-ddi").classList.add("hidden");
      return;
    }
    $("#btn-ddi").classList.remove("hidden");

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
      if (s.mode === "campus" && s.campus) {
        const km = (s.campus.distance_m / 1000).toFixed(2);
        chip.textContent = `校园跑中 · ${km} km · ${Math.round((s.campus.progress || 0) * 100)}%`;
      } else if (s.mode === "play") {
        chip.textContent = `路线播放中 · ${s.route || "?"} 点`;
      } else {
        chip.textContent = `模拟中 · ${Number(s.lat).toFixed(5)}, ${Number(s.lon).toFixed(5)}`;
      }
    } else {
      chip.classList.add("hidden");
      chip.textContent = "无会话";
    }
    syncProgress(s);
  }

  function updateButtons() {
    const st = lastStatus || {};
    const hasDevice = !!st.device && st.device.ready !== false;
    const ready = hasDevice && (st.target === "android" ? st.adb_ok : st.cli_ok);
    ["#btn-go", "#btn-play", "#btn-clear", "#btn-stop", "#btn-c-start"].forEach((sel) => {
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

  // 校园跑：恢复上次的中心 / 半径 / 形状 / 预设
  $("#c-radius").value = campus.radius;
  $("#c-radius-out").textContent = `${campus.radius} m`;
  $("#c-shape").value = campus.shape;
  $("#c-radius").disabled = campus.shape === "checkpoints";
  $("#c-rotate").value = campus.rotate;
  $("#c-rotate-out").textContent = `${campus.rotate}°`;
  $("#c-scale").value = Math.round(campus.scale * 100);
  $("#c-scale-out").textContent = `${Math.round(campus.scale * 100)}%`;
  $("#c-ratio").value = String(campus.ratio);
  updateTrackOpts();
  $("#c-preset").value = campus.preset;
  $("#c-coord").value = campus.coord;
  applyPreset(campus.preset);
  updateCampusHint();
  drawCampus();

  refreshStatus();
  refreshLogs();

  // 便于调试/自动化测试（本地工具，暴露少量内部状态）
  window.__iosLocator = {
    map,
    setMarker,
    teleport,
    addRoutePoint: (lat, lon) => { routePts.push([lat, lon]); drawRoute(); updateRouteHint(); },
    getRoute: () => routePts.slice(),
    setCampusCenter,
    campusPreview: () => campusPreview(false),
    getCampusRoute: () => campus.route,
    getCampus: () => ({ ...campus, pts: campus.pts.slice() }),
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
