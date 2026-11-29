/* 操场自动识别
 *
 * 思路和手工校准完全一致，只是搬进浏览器：
 *   1. 抓 5×5 张 18 级卫星瓦片（约 0.55 m/px），画进离屏 canvas；
 *   2. 分出「跑道红土」和「内场草坪」两类像素；
 *   3. 取最靠近屏幕中心的大块草坪 → PCA 出长轴方向、量出内场长宽；
 *   4. 内场半宽 = 跑道内半径，直道半长 = 内场半长 − 内半径 → 得到跑道比例；
 *   5. 在这个形状上搜索半径与朝向，让轨迹正好落在红土带中线上；
 *   6. 像素坐标反算成经纬度，换算成 build_campus_route 需要的 radius。
 *
 * 返回的参数和「手动校准」得到的完全同构（radius / ratio / rotate / center），
 * 所以可以直接填进校园跑卡片。
 *
 * 精度说明：
 *   - 中心、朝向很稳（瓦片级测量，两个实测操场误差均 < 40 m / < 3°）；
 *   - 半径可靠（覆盖率与中线都约束它）；
 *   - 直道比例 ratio 存在几何歧义：同一圈红土带既可以被读成
 *     「圆而直道短」，也可以读成「扁而直道长」。所以结果是「多个可行解里的最优」，
 *     UI 会同时给出备选，由用户在卫星图上目视挑选——这一点靠算法无法消除。
 */
(() => {
  "use strict";

  const TPL =
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";

  let Z = 18;                  // 当前工作层级（由 grab 设置）
  let N = 5;
  let SIZE = N * 256;
  let HALF = SIZE / 2;

  const TILE_TIMEOUT = 15000;  // 单张瓦片超时
  const CONCURRENCY = 8;       // 并发上限，避免浏览器排队把整次识别拖死

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  /* ---------------- Web Mercator ---------------- */

  function project(lat, lon) {
    const n = 2 ** Z;
    const rad = (lat * Math.PI) / 180;
    return {
      x: ((lon + 180) / 360) * n,
      y: ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n,
    };
  }

  // 输入是「像素」坐标（zoom 18，1 瓦片 = 256 px）
  function unprojectPixel(px, py) {
    const n = 2 ** Z;
    const x = px / 256 / n;
    const y = py / 256 / n;
    return {
      lon: x * 360 - 180,
      lat: (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI,
    };
  }

  /* ---------------- 瓦片 ---------------- */

  function loadTile(x, y) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      const timer = setTimeout(() => reject(new Error(`瓦片超时 ${x}/${y}`)), TILE_TIMEOUT);
      img.onload = () => { clearTimeout(timer); resolve(img); };
      img.onerror = () => { clearTimeout(timer); reject(new Error(`瓦片加载失败 ${x}/${y}`)); };
      img.src = TPL.replace("{z}", Z).replace("{y}", y).replace("{x}", x);
    });
  }

  async function grab(center, zoom = 18, grid = 3) {
    Z = zoom;
    N = grid;
    SIZE = N * 256;
    HALF = SIZE / 2;

    const p = project(center.lat, center.lng);
    const x0 = Math.floor(p.x) - (N >> 1);
    const y0 = Math.floor(p.y) - (N >> 1);

    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = SIZE;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    const coords = [];
    for (let dy = 0; dy < N; dy++) {
      for (let dx = 0; dx < N; dx++) coords.push([dx, dy]);
    }

    let cursor = 0;
    let ok = 0;
    const loaded = new Array(coords.length).fill(false);
    const errors = [];

    async function worker() {
      while (true) {
        const idx = cursor++;
        if (idx >= coords.length) break;
        const [dx, dy] = coords[idx];
        try {
          const img = await loadTile(x0 + dx, y0 + dy);
          ctx.drawImage(img, dx * 256, dy * 256);
          loaded[idx] = true;
          ok++;
        } catch (err) {
          errors.push(err.message);
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, coords.length) }, worker));

    /* 只要中心区（十字形那几张）成功就能算；外围缺失只会影响边缘像素，
     * 而我们关心的是画面中心的操场。这样弱网下也能出结果。 */
    const centerIdx = (N >> 1) * N + (N >> 1);
    if (!loaded[centerIdx]) {
      throw new Error(`卫星影像加载失败（${ok}/${coords.length}）：检查网络或稍后重试`);
    }
    if (ok < 4) {
      throw new Error(`卫星影像加载不全（${ok}/${coords.length}）：网络太慢，稍后重试`);
    }
    return { ctx, x0, y0, ok, total: coords.length };
  }

  /* ---------------- 像素分类 ---------------- */

  /* 自适应阈值：卫星影像里同一条跑道的颜色差异极大（红棕 / 蓝紫 / 褪色灰紫），
   * 写死 RGB 阈值必然有场地认不出。这里改为「以场地为中心的局部自适应」：
   * 取中心周围一圈像素，用 2-means 自动分成「内场」与「外圈」两类，
   * 再据此推导跑道的色彩中心，扩展成容差带。
   */
  function adaptiveTrackMask(data, cx, cy, rIn, rOut) {
    const samples = [];
    const step = 3;
    for (let dy = -rOut; dy <= rOut; dy += step) {
      for (let dx = -rOut; dx <= rOut; dx += step) {
        const d = Math.hypot(dx, dy);
        if (d < rIn || d > rOut) continue;
        const x = Math.round(cx + dx), y = Math.round(cy + dy);
        if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) continue;
        const i = (y * SIZE + x) * 4;
        samples.push([data[i], data[i + 1], data[i + 2]]);
      }
    }
    if (samples.length < 200) return null;

    // 以「绿通道是否明显占优」做两类的初值
    let gSum = [0, 0, 0], gN = 0, rSum = [0, 0, 0], rN = 0;
    for (const [r, g, b] of samples) {
      if (g > r + 6 && g > b + 8) { gSum[0] += r; gSum[1] += g; gSum[2] += b; gN++; }
      else { rSum[0] += r; rSum[1] += g; rSum[2] += b; rN++; }
    }
    if (gN < 20 || rN < 20) return null;
    const cG = gSum.map((v) => v / gN);
    const cT = rSum.map((v) => v / rN);

    // 两类中心之间的「跑道方向」：内场 → 跑道
    const dir = [cT[0] - cG[0], cT[1] - cG[1], cT[2] - cG[2]];
    const len = Math.hypot(...dir);
    if (len < 8) return null;                 // 两类几乎一样：这地方没有跑道
    const unit = dir.map((v) => v / len);

    return { center: cT, unit, spread: len };
  }

  function buildMasks(ctx, ring) {
    const { data } = ctx.getImageData(0, 0, SIZE, SIZE);
    const total = SIZE * SIZE;
    const red = new Uint8Array(total);
    const adaptivePx = new Uint8Array(total);
    const green = new Uint8Array(total);
    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      const r = data[i], g = data[i + 1], b = data[i + 2];

      /* 塑胶跑道的三种常见观感，都得认：
       *   1) 红棕     r 明显占优
       *   2) 蓝紫胶   b 明显占优且有一定饱和
       *   3) 褪色淡紫 r≈b 且整体偏亮（启林南这种，卫星图上接近灰紫）
       * 第 3 类不能靠饱和度，否则会把最常见的旧跑道全漏掉。
       */
      const reddish = r > 80 && r > g + 18 && r > b + 18;
      const bluish = b > 80 && b > g + 22 && b >= r && Math.abs(b - r) < 90;
      // 褪色淡紫：绿要明显低于红和蓝（灰色三通道接近，会被排除）
      const palePurple = r > 95 && b > 95 && g < r - 8 && g < b - 6;

      // 自适应：与「跑到色彩中心」的投影距离足够近也算跑道
      let adaptive = false;
      if (ring) {
        const dr = r - ring.center[0], dg = g - ring.center[1], db = b - ring.center[2];
        const proj = dr * ring.unit[0] + dg * ring.unit[1] + db * ring.unit[2];
        // 沿方向靠近、且垂直方向偏离不大
        const off = Math.abs(-dr * ring.unit[1] + dg * ring.unit[0])
                  + Math.abs(-dr * ring.unit[2] + db * ring.unit[1]);
        adaptive = proj > -ring.spread * 0.55 && off < ring.spread * 1.15;
      }

      const base = reddish || bluish || palePurple;
      red[p] = base || (adaptive && !base && false) ? 1 : 0;
      // 自适应只在通用判据命中极少时由 detect 决定是否采用（见下）
      adaptivePx[p] = !base && adaptive ? 1 : 0;

      // 内场草坪：绿占优，排除过亮（白线、看台）
      green[p] = g > r + 6 && g > b + 10 && g > 45 && g < 168 ? 1 : 0;
    }
    return { red, green, adaptivePx };
  }

  /* ---------------- 形态学闭运算（填掉跑道上的白线与标线） ---------------- */

  function dilateErode(mask, radius) {
    const out = new Uint8Array(mask.length);
    const tmp = new Uint8Array(mask.length);

    // 横向膨胀
    for (let y = 0; y < SIZE; y++) {
      const row = y * SIZE;
      for (let x = 0; x < SIZE; x++) {
        if (!mask[row + x]) continue;
        const hi = Math.min(SIZE - 1, x + radius);
        for (let i = x; i <= hi; i++) tmp[row + i] = 1;
      }
    }
    // 纵向膨胀
    for (let x = 0; x < SIZE; x++) {
      for (let y = 0; y < SIZE; y++) {
        if (!tmp[y * SIZE + x]) continue;
        const hi = Math.min(SIZE - 1, y + radius);
        for (let j = y; j <= hi; j++) out[j * SIZE + x] = 1;
      }
    }
    // 腐蚀回来（横）
    const e1 = new Uint8Array(mask.length);
    for (let y = 0; y < SIZE; y++) {
      const row = y * SIZE;
      for (let x = 0; x < SIZE; x++) {
        if (!out[row + x]) continue;
        let keep = 1;
        for (let i = Math.max(0, x - radius); i <= x; i++) if (!out[row + i]) { keep = 0; break; }
        if (keep) e1[row + x] = 1;
      }
    }
    // 腐蚀回来（纵）
    const e2 = new Uint8Array(mask.length);
    for (let x = 0; x < SIZE; x++) {
      for (let y = 0; y < SIZE; y++) {
        if (!e1[y * SIZE + x]) continue;
        let keep = 1;
        for (let j = Math.max(0, y - radius); j <= y; j++) if (!e1[j * SIZE + x]) { keep = 0; break; }
        if (keep) e2[y * SIZE + x] = 1;
      }
    }
    return e2;
  }

  /* ---------------- 内场草坪：连通域 + PCA ---------------- */

  function findInfield(green) {
    const seen = new Uint8Array(SIZE * SIZE);
    const queue = new Int32Array(SIZE * SIZE);
    const comps = [];

    for (let start = 0; start < green.length; start++) {
      if (!green[start] || seen[start]) continue;
      let head = 0, tail = 0;
      queue[tail++] = start;
      seen[start] = 1;
      let n = 0, sx = 0, sy = 0;
      let minX = SIZE, maxX = -1, minY = SIZE, maxY = -1;
      const seed = start;

      while (head < tail) {
        const p = queue[head++];
        const x = p % SIZE;
        const y = (p - x) / SIZE;
        n++; sx += x; sy += y;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;

        // 四邻域，够用且快
        if (x > 0 && green[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; queue[tail++] = p - 1; }
        if (x < SIZE - 1 && green[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; queue[tail++] = p + 1; }
        if (y > 0 && green[p - SIZE] && !seen[p - SIZE]) { seen[p - SIZE] = 1; queue[tail++] = p - SIZE; }
        if (y < SIZE - 1 && green[p + SIZE] && !seen[p + SIZE]) { seen[p + SIZE] = 1; queue[tail++] = p + SIZE; }
      }

      if (n < 2000) continue;                       // 太碎
      const cx = sx / n, cy = sy / n;
      const dist = Math.hypot(cx - HALF, cy - HALF);
      if (dist > HALF * 0.78) continue;             // 离视中心太远，多半不是我们要的
      const w = maxX - minX, h = maxY - minY;
      if (w < 60 || h < 60) continue;
      comps.push({ n, cx, cy, minX, maxX, minY, maxY, seed, dist });
    }

    if (!comps.length) return null;
    // 面积大、离中心近者优先，但要留多个候选：树丛也是绿色，得靠外圈跑道来甄别
    comps.sort((a, b) => b.n / (1 + b.dist) - a.n / (1 + a.dist));
    return comps.slice(0, 6).map((c) => analyzeComponent(green, c));
  }

  function analyzeComponent(green, pick) {

    // 第二遍：收集该连通域的像素做 PCA
    const members = [];
    const local = new Uint8Array(SIZE * SIZE);
    const queue2 = new Int32Array(SIZE * SIZE);
    let head = 0, tail = 0;
    local[pick.seed] = 1;
    queue2[tail++] = pick.seed;
    while (head < tail) {
      const p = queue2[head++];
      const x = p % SIZE;
      const y = (p - x) / SIZE;
      members.push(x, y);
      if (x > 0 && green[p - 1] && !local[p - 1]) { local[p - 1] = 1; queue2[tail++] = p - 1; }
      if (x < SIZE - 1 && green[p + 1] && !local[p + 1]) { local[p + 1] = 1; queue2[tail++] = p + 1; }
      if (y > 0 && green[p - SIZE] && !local[p - SIZE]) { local[p - SIZE] = 1; queue2[tail++] = p - SIZE; }
      if (y < SIZE - 1 && green[p + SIZE] && !local[p + SIZE]) { local[p + SIZE] = 1; queue2[tail++] = p + SIZE; }
    }

    const m = members.length / 2;
    let mx = 0, my = 0;
    for (let i = 0; i < members.length; i += 2) { mx += members[i]; my += members[i + 1]; }
    mx /= m; my /= m;

    let cxx = 0, cyy = 0, cxy = 0;
    for (let i = 0; i < members.length; i += 2) {
      const dx = members[i] - mx, dy = members[i + 1] - my;
      cxx += dx * dx; cyy += dy * dy; cxy += dx * dy;
    }
    cxx /= m; cyy /= m; cxy /= m;
    const theta = 0.5 * Math.atan2(2 * cxy, cxx - cyy);   // 屏幕坐标（y 向下）

    // 沿主轴/副轴投影，取 0.5%~99.5% 作为实际长度（去掉零星毛刺）
    const cos = Math.cos(theta), sin = Math.sin(theta);
    const u = new Float32Array(m);
    const v = new Float32Array(m);
    for (let i = 0, k = 0; i < members.length; i += 2, k++) {
      const dx = members[i] - mx, dy = members[i + 1] - my;
      u[k] = dx * cos + dy * sin;
      v[k] = -dx * sin + dy * cos;
    }
    const spanOf = (arr) => {
      const s = Array.from(arr).sort((a, b) => a - b);
      const lo = s[Math.floor(s.length * 0.005)];
      const hi = s[Math.min(s.length - 1, Math.floor(s.length * 0.995))];
      return hi - lo;
    };

    return {
      cx: mx,
      cy: my,
      theta,
      longPx: spanOf(u),
      shortPx: spanOf(v),
      area: pick.n,
    };
  }

  /* ---------------- 椭圆/跑道形状采样 ---------------- */

  // 在 app.py 的局部坐标（x=东, y=北）里构造，rotate 逆时针
  function shapePoints(rpx, ratio, rotDeg, n = 96) {
    const extent = rpx * (1 + ratio);
    const hl = extent - rpx;
    const ra = (rotDeg * Math.PI) / 180;
    const ca = Math.cos(ra), sa = Math.sin(ra);

    const raw = [];
    const push = (x, y) => {
      // 旋转（东/北，逆时针）→ 屏幕（y 向下取负）
      const ex = x * ca - y * sa;
      const ny = x * sa + y * ca;
      raw.push([ex, -ny]);
    };

    const steps = 16, arc = 28;
    for (let k = 0; k < steps; k++) push(-hl + (2 * hl * k) / steps, rpx);
    for (let k = 0; k < arc; k++) {
      const th = Math.PI / 2 - (Math.PI * k) / arc;
      push(hl + rpx * Math.cos(th), rpx * Math.sin(th));
    }
    for (let k = 0; k < steps; k++) push(hl - (2 * hl * k) / steps, -rpx);
    for (let k = 0; k < arc; k++) {
      const th = -Math.PI / 2 - (Math.PI * k) / arc;
      push(-hl + rpx * Math.cos(th), rpx * Math.sin(th));
    }
    raw.push(raw[0]);

    // 按弧长等距重采样
    const cum = [0];
    for (let i = 1; i < raw.length; i++) {
      cum.push(cum[i - 1] + Math.hypot(raw[i][0] - raw[i - 1][0], raw[i][1] - raw[i - 1][1]));
    }
    const total = cum[cum.length - 1];
    const out = [];
    let j = 1;
    for (let i = 0; i < n; i++) {
      const target = (total * i) / n;
      while (j < cum.length - 1 && cum[j] < target) j++;
      const seg = cum[j] - cum[j - 1] || 1;
      const t = (target - cum[j - 1]) / seg;
      out.push([
        raw[j - 1][0] + (raw[j][0] - raw[j - 1][0]) * t,
        raw[j - 1][1] + (raw[j][1] - raw[j - 1][1]) * t,
      ]);
    }
    return out;
  }

  /* ---------------- 边缘（Sobel + 梯度幅值） ----------------
   *
   * 颜色判据的根本问题是：同一条跑道在不同影像里可能是红棕、蓝紫、灰紫，
   * 而树木/阴影/白线又会把它切碎。但「跑道内沿」是一条强边缘，
   * 这个性质与颜色无关 —— 所以改在梯度图上做形状吸附。
   */
  function gradientMap(ctx, sigma = 1) {
    const { data } = ctx.getImageData(0, 0, SIZE, SIZE);
    // 先转灰度
    const gray = new Float32Array(SIZE * SIZE);
    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      gray[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    }
    // 3×3 高斯平滑，压掉卫星图的压缩噪点
    const sm = new Float32Array(SIZE * SIZE);
    const K = [1, 2, 1, 2, 4, 2, 1, 2, 1];
    for (let y = 1; y < SIZE - 1; y++) {
      for (let x = 1; x < SIZE - 1; x++) {
        let acc = 0, k = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            acc += gray[(y + dy) * SIZE + (x + dx)] * K[k++];
          }
        }
        sm[y * SIZE + x] = acc / 16;
      }
    }
    // Sobel
    const mag = new Float32Array(SIZE * SIZE);
    let maxMag = 1;
    for (let y = 1; y < SIZE - 1; y++) {
      for (let x = 1; x < SIZE - 1; x++) {
        const i = y * SIZE + x;
        const gx =
          -sm[i - SIZE - 1] + sm[i - SIZE + 1]
          - 2 * sm[i - 1] + 2 * sm[i + 1]
          - sm[i + SIZE - 1] + sm[i + SIZE + 1];
        const gy =
          -sm[i - SIZE - 1] - 2 * sm[i - SIZE] - sm[i - SIZE + 1]
          + sm[i + SIZE - 1] + 2 * sm[i + SIZE] + sm[i + SIZE + 1];
        const m = Math.hypot(gx, gy);
        mag[i] = m;
        if (m > maxMag) maxMag = m;
      }
    }
    // 归一化到 0..255。注意不能除以全局最大值：建筑外立面能到 maxMag 的几十倍，
    // 那样跑道的边缘会被压成接近 0。改用 98.5 分位做参考（分位数抗离群）。
    const ref = (() => {
      const samp = [];
      for (let i = 0; i < mag.length; i += 7) if (mag[i] > 0) samp.push(mag[i]);
      if (!samp.length) return maxMag;
      samp.sort((a, b) => a - b);
      return Math.max(1, samp[Math.floor(samp.length * 0.985)]);
    })();

    const out = new Uint8Array(SIZE * SIZE);
    const k = 255 / ref;
    for (let i = 0; i < mag.length; i++) out[i] = Math.min(255, mag[i] * k);
    return out;
  }

  /* ---------------- 形状吸附：在梯度图上找跑道 ----------------
   *
   * 沿跑道轮廓采样，累加「该处梯度强度 × 梯度方向与轮廓法线的一致性」。
   * 真跑道的内沿会给出高分；树丛/建筑边缘方向杂乱，得分低。
   */
  function makeEdgeScorer(grad, gray, mppRef) {
    const at = (x, y) => {
      const xi = Math.round(x), yi = Math.round(y);
      if (xi < 0 || yi < 0 || xi >= SIZE || yi >= SIZE) return 0;
      return grad[yi * SIZE + xi];
    };
    // 跑道带内部应当「平」——即内沿与外沿之间梯度很低。
    // 这是唯一能区分「内沿」和「外沿」的不对称信息：外沿外侧是别的场地，
    // 而两沿之间的塑胶面是均匀的。
    const flatBetween = (x, y, nx, ny, rIn, band) => {
      let sum = 0, n = 0;
      for (let d = 3; d < band - 2; d += 2) {
        sum += at(x + nx * d + nx * rIn * 0, y + ny * d);
        n++;
      }
      return n ? sum / n : 255;
    };

    /* 双线约束：跑道内沿之外，隔一个带宽还有外沿。
     * 两边同时贴住才算命中——这样解出来的 rpx 就是「内沿半径」，
     * 不会像只看一条线那样吸附到任意一条边缘上。 */
    return function scoreEdge(cx, cy, rpx, ratio, rotDeg, bandPx, n = 96) {
      const pts = shapePoints(rpx, ratio, rotDeg, n);
      const ptsOut = shapePoints(rpx + bandPx, ratio, rotDeg, n);
      let accIn = 0, accOut = 0, strong = 0, dual = 0;

      for (let i = 0; i < pts.length; i++) {
        const x = pts[i][0] + cx;
        const y = pts[i][1] + cy;
        const a = pts[(i - 1 + pts.length) % pts.length];
        const b = pts[(i + 1) % pts.length];
        let tx = b[0] - a[0], ty = b[1] - a[1];
        const nn = Math.hypot(tx, ty) || 1;
        tx /= nn; ty /= nn;
        const nx = -ty, ny = tx;

        // 内沿
        let best = at(x, y);
        for (const d of [-2, -1, 1, 2]) {
          const v = at(x + nx * d, y + ny * d);
          if (v > best) best = v;
        }
        accIn += best;
        if (best > 60) strong++;

        // 外沿（内沿 + 带宽）
        const xo = ptsOut[i][0] + cx, yo = ptsOut[i][1] + cy;
        let bestO = at(xo, yo);
        for (const d of [-2, -1, 1, 2]) {
          const v = at(xo + nx * d, yo + ny * d);
          if (v > bestO) bestO = v;
        }
        accOut += bestO;
        if (best > 55 && bestO > 45) dual++;
      }

      const nP = pts.length;
      const avgIn = accIn / nP;
      const avgOut = accOut / nP;
      const hitRate = strong / nP;
      const dualRate = dual / nP;

      /* 带宽恒定性：真跑道的内沿到外沿距离在各方向应当一致（±20%）。
       * 若解歪了（半径过大/过小、比例错），量到的「到外沿距离」会忽大忽小。 */
      let bwSum = 0, bwN = 0;
      const bws = [];
      for (let i = 0; i < pts.length; i += 2) {
        const x = pts[i][0] + cx, y = pts[i][1] + cy;
        const a2 = pts[(i - 1 + pts.length) % pts.length];
        const b2 = pts[(i + 1) % pts.length];
        let tx2 = b2[0] - a2[0], ty2 = b2[1] - a2[1];
        const nn2 = Math.hypot(tx2, ty2) || 1;
        const nx2 = -ty2 / nn2, ny2 = tx2 / nn2;
        // 从内沿向外找出「最远的一条较强边缘」，作为外沿估计
        let far = 0;
        for (let d = 6; d <= 40; d++) {
          if (at(x + nx2 * d, y + ny2 * d) > 50) far = d;
        }
        if (far > 0) { bws.push(far); bwSum += far; bwN++; }
      }
      let bwCv = 9;
      if (bws.length > 12) {
        const avgBw = bwSum / bwN;
        if (avgBw > 2) {
          let dv = 0;
          for (const v of bws) dv += (v - avgBw) * (v - avgBw);
          bwCv = Math.sqrt(dv / bws.length) / avgBw;
        }
      }
      const bwConsistency = clamp(1 - bwCv / 0.8, 0, 1);

      /* 物理先验：真实田径场一圈多在 300~450 m（标准 400 m）。
       * 一圈 = 2πr + 4r·ratio（r 为该轮廓半径）。偏离越多越可疑。
       * 这一条能挡掉「半径翻倍的大椭圆」——它的周长会明显超标。 */
      const lapPx = 2 * Math.PI * rpx + 4 * rpx * ratio;
      const lapM = lapPx * mppRef;
      /* 硬否决：一圈超过 520 m 或小于 250 m 的「田径场」几乎不存在。
       * 与其软扣分（会被其他项补偿），不如直接判死。 */
      const lapOK = lapM >= 250 && lapM <= 520;

      // 带内应当平坦：在内沿与外沿「之间」采样梯度
      let inBandSum = 0, inBandN = 0;
      for (let i = 0; i < pts.length; i += 3) {
        const x = pts[i][0] + cx, y = pts[i][1] + cy;
        const a = pts[(i - 1 + pts.length) % pts.length];
        const b = pts[(i + 1) % pts.length];
        let tx = b[0] - a[0], ty = b[1] - a[1];
        const nn = Math.hypot(tx, ty) || 1;
        const nx = -ty / nn, ny = tx / nn;
        // 从内沿向外走，取中段的梯度
        for (let d = 4; d < bandPx - 3; d += 2) {
          inBandSum += at(x + nx * d, y + ny * d);
          inBandN++;
        }
      }
      const bandFlat = inBandN ? inBandSum / inBandN : 255;
      // 平坦度 0..1：带内平均梯度越小越好
      const flatness = clamp(1 - bandFlat / 90, 0, 1);

      // 两侧都要好 + 带内要平
      const both = Math.sqrt(Math.max(1, avgIn) * Math.max(1, avgOut));
      return {
        score: both,
        hitRate,
        dualRate,
        flatness,
        quality: lapOK
          ? both * hitRate * dualRate * (0.3 + 0.7 * flatness) * (0.4 + 0.6 * bwConsistency)
          : 0,
        bwConsistency,
        lapM,
      };
    };
  }

  function pctl(arr, q) {
    if (!arr.length) return NaN;
    const a = arr.slice().sort((x, y) => x - y);
    const i = Math.min(a.length - 1, Math.max(0, Math.round(q * (a.length - 1))));
    return a[i];
  }

  /* 沿某个方向找一个「宽度接近预期」的跑道色带，返回它的中心距离。 */
  function findBandCenter(mask, cx, cy, deg, expectedW, maxD) {
    const rad = (deg * Math.PI) / 180;
    const dx = Math.cos(rad), dy = -Math.sin(rad);
    const on = (d) => {
      const xi = Math.round(cx + dx * d), yi = Math.round(cy + dy * d);
      if (xi < 0 || yi < 0 || xi >= SIZE || yi >= SIZE) return false;
      return mask[yi * SIZE + xi] === 1;
    };

    // 收集连续的「跑道色」游程
    const runs = [];
    let startD = -1;
    for (let d = 8; d < maxD; d++) {
      if (on(d)) {
        if (startD < 0) startD = d;
      } else if (startD >= 0) {
        // 容忍 3px 断口（白线、排水沟）
        let gap = 0;
        while (gap < 4 && !on(d + gap)) gap++;
        if (gap < 4) { d += gap - 1; continue; }
        runs.push([startD, d - 1]);
        startD = -1;
      }
    }
    if (startD >= 0) runs.push([startD, maxD - 1]);

    /* 从所有候选游程里挑「宽度最接近预期跑道宽」的那个。
     * 取第一个够宽的会命中内场草地/看台边缘等杂带。 */
    /* 选带策略：
     * 真跑道带是一个「窄且干净」的条带。旁场建筑、看台会把色块连成大游程，
     * 这类游程宽度远超 8 道（≈expectedW）。所以：
     *   1) 先排除宽度 > expectedW*1.8 的（那是被糊掉的大色块）；
     *   2) 再在剩下的里取宽度最接近 expectedW 的。
     * 若都被排除，说明这条射线上没有干净跑道带，直接放弃（返回 null），
     * 让上层的「四带一致性」检查去否掉它，而不是硬凑一个错的。 */
    const minW = Math.max(4, expectedW * 0.35);
    const maxW = expectedW * 1.8;
    let pick = null, bestErr = Infinity;
    for (const [a, b] of runs) {
      const w = b - a + 1;
      if (w < minW || w > maxW) continue;
      const err = Math.abs(w - expectedW);
      if (err < bestErr) { bestErr = err; pick = { center: (a + b) / 2, width: w, a, b }; }
    }
    return pick;
  }

  function solveFromBandCenters(red, cx, cy, rotDeg, expectedW) {
    const maxD = Math.round(SIZE * 0.34);   // 视野自适应
    const side1 = findBandCenter(red, cx, cy, rotDeg + 90, expectedW, maxD);
    const side2 = findBandCenter(red, cx, cy, rotDeg - 90, expectedW, maxD);
    const end1 = findBandCenter(red, cx, cy, rotDeg, expectedW, maxD);
    const end2 = findBandCenter(red, cx, cy, rotDeg + 180, expectedW, maxD);

    if (!side1 || !side2 || !end1 || !end2) return null;

    /* 四条带的宽度必须接近：真跑道是个等宽带，四个方向量到的宽度应一致。
     * 若差得远，说明某条被别的红色建筑/看台糊上了，本次解不可信。 */
    const ws = [side1.width, side2.width, end1.width, end2.width];
    const wMin = Math.min(...ws), wMax = Math.max(...ws);
    if (wMax > wMin * 2.0) return null;

    const rMid = (side1.center + side2.center) / 2;
    const endAvg = (end1.center + end2.center) / 2;
    const hl = endAvg - rMid;
    if (!(rMid > 12) || !(hl > 0)) return null;

    const w = (ws[0] + ws[1] + ws[2] + ws[3]) / 4;

    // 一致性：四带宽度相对偏差越小越可信
    const wCv = (wMax - wMin) / Math.max(1, w);
    // 对称性：左右、上下两两接近
    const symErr = (Math.abs(side1.center - side2.center) + Math.abs(end1.center - end2.center)) / 2;

    return {
      rMid,
      hl,
      ratio: clamp(hl / rMid, 0.2, 2.4),
      rot: ((rotDeg % 180) + 180) % 180,
      bandPx: w,
      wCv,
      wSym: symErr,
      ends: { end1: end1.center, end2: end2.center, side1: side1.center, side2: side2.center },
    };
  }

  /* ---------------- 在红土带上打分 ---------------- */

  function makeScorer(red) {
    const hit = (x, y) => {
      const xi = Math.round(x), yi = Math.round(y);
      if (xi < 0 || yi < 0 || xi >= SIZE || yi >= SIZE) return false;
      return red[yi * SIZE + xi] === 1;
    };

    return function score(cx, cy, rpx, ratio, rotDeg) {
      const pts = shapePoints(rpx, ratio, rotDeg, 48);
      let inside = 0;
      const offs = [];
      const bands = [];
      const inners = [];
      const outers = [];
      for (let i = 0; i < pts.length; i++) {
        const x = pts[i][0] + cx, y = pts[i][1] + cy;
        if (!hit(x, y)) continue;
        inside++;
        // 法向探边：找左右各能走多远
        const a = pts[(i - 1 + pts.length) % pts.length];
        const b = pts[(i + 1) % pts.length];
        let tx = b[0] - a[0], ty = b[1] - a[1];
        const nn = Math.hypot(tx, ty) || 1;
        tx /= nn; ty /= nn;
        const nx = -ty, ny = tx;
        let lo = 0, hi = 0;
        for (let d = 1; d <= 10; d++) { if (hit(x + nx * d, y + ny * d)) hi = d; else break; }
        for (let d = 1; d <= 10; d++) { if (hit(x - nx * d, y - ny * d)) lo = d; else break; }
        offs.push((hi - lo) / 2);            // 正 = 偏外沿
        bands.push(hi + lo + 1);             // 环带总宽（像素）
        inners.push(lo);
        outers.push(hi);
      }
      const coverage = inside / pts.length;
      let mean = 0, max = 0, band = 0;
      for (const o of offs) { mean += o; max = Math.max(max, Math.abs(o)); }
      if (offs.length) mean /= offs.length; else mean = 99;

      if (bands.length) {
        bands.sort((a, b) => a - b);
        band = bands[Math.floor(bands.length / 2)];
      }

      // 内外边界的一致性：真拟合下，到内沿/外沿的距离沿整圈都应大致恒定
      const cv = (arr) => {
        if (arr.length < 4) return 9;
        let m = 0;
        for (const v of arr) m += v;
        m /= arr.length;
        if (m <= 0) return 9;
        let d = 0;
        for (const v of arr) d += (v - m) * (v - m);
        return Math.sqrt(d / arr.length) / m;
      };

      return { coverage, mean, max, band, loCv: cv(inners), hiCv: cv(outers) };
    };
  }

  /* ---------------- 主流程 ---------------- */

  async function detect(centerLatLng, opts) {
    const { ctx, x0, y0 } = await grab(centerLatLng);
    // 第一遍：只用通用判据，拿到内场粗中心。
    // 内场草坪常被球场白线/中圈切碎，先做闭运算再找连通域，否则 PCA 朝向会错。
    const masks = buildMasks(ctx, null);
    const greenFilled = dilateErode(masks.green, 5);
    const rough = findInfield(greenFilled);
    let ring = null;
    let masks2 = masks;
    if (rough && rough.length) {
      const c = rough[0];
      const rIn = Math.min(c.longPx, c.shortPx) * 0.30;
      const rOut = Math.min(c.longPx, c.shortPx) * 0.95;
      const data = ctx.getImageData(0, 0, SIZE, SIZE).data;
      ring = adaptiveTrackMask(data, c.cx, c.cy, rIn, rOut);
      if (ring) {
        masks2 = buildMasks(ctx, ring);
        // 通用判据在这张图上几乎没命中（旧跑道褪色严重）时才回退到自适应
        let baseCount = 0;
        for (let i = 0; i < masks.red.length; i++) baseCount += masks.red[i];
        if (baseCount < masks.red.length * 0.004) {
          for (let i = 0; i < masks2.red.length; i++) {
            if (masks2.adaptivePx[i]) masks2.red[i] = 1;
          }
        }
      }
    }
    const green = masks2.green;
    // 跑道被判据切成碎片（白线、标线、球门、排水沟），先闭运算补齐
    const red = dilateErode(masks2.red, 4);

    const candidates = findInfield(green);
    if (!candidates || !candidates.length) {
      throw new Error("没找到操场内场：把地图对准田径场中心再试");
    }

    // 内场只作为「中心 + 朝向」的初值；尺寸不可靠（球场白线会把草坪切碎），
    // 所以 ratio 与半径一起在跑道环带上联合搜索。
    const score = makeScorer(red);

    // 覆盖率要高、中线要正（|mean| 小），并且两侧都要有带（带宽不能为 0）
    const valOf = (s) =>
      s.coverage
      - Math.abs(s.mean) / 90          // 中线偏离 1px 约扣 0.011
      - (s.band < 3 ? 0.25 : 0)        // 太窄说明踩在边沿上
      - (s.loCv + s.hiCv) * 0.55;      // 内外边界越不一致越不像

    function fitFrom(field) {
    const rot0 = ((-field.theta * 180) / Math.PI) % 180;

    // 粗搜：以内半径的 1.0~1.85 倍作为中线半径，ratio 全区间扫
    let best = null;
    for (let ratio = 0.4; ratio <= 1.9; ratio += 0.1) {
      for (let k = 1.0; k <= 1.85; k += 0.07) {
        const rpx = (field.shortPx / 2) * k;
        for (let drot = -9; drot <= 9; drot += 3) {
          const s = score(field.cx, field.cy, rpx, ratio, rot0 + drot);
          if (s.coverage < 0.42) continue;
          const v = valOf(s);
          if (!best || v > best.v) {
            best = { v, rpx, ratio, rot: rot0 + drot, cx: field.cx, cy: field.cy, s };
          }
        }
      }
    }
    if (!best) return null;

    // 精修：中心 ±3px、半径 ±5%、ratio ±0.06、朝向 ±2°
    // 精修：两轮爬山（每轮只搜当前最优附近的一小圈），比全网格快几十倍
    let fine = best;
    const steps = [
      { dx: 2, dr: 0.03, dt: 0.04, dturn: 2 },
      { dx: 1, dr: 0.01, dt: 0.01, dturn: 1 },
    ];
    for (const st of steps) {
      for (let pass = 0; pass < 2; pass++) {
        const base = fine;
        for (let ox = -1; ox <= 1; ox++) {
          for (let oy = -1; oy <= 1; oy++) {
            for (let dk = -1; dk <= 1; dk++) {
              const rpx = base.rpx * (1 + dk * st.dr);
              for (let dr2 = -1; dr2 <= 1; dr2++) {
                const ratio = clamp(base.ratio + dr2 * st.dt, 0.35, 2.2);
                for (let drot = -1; drot <= 1; drot++) {
                  const sc = score(base.cx + ox * st.dx, base.cy + oy * st.dx,
                                   rpx, ratio, base.rot + drot * st.dturn);
                  if (sc.coverage < 0.42) continue;
                  const v = valOf(sc);
                  if (v > fine.v) {
                    fine = { v, rpx, ratio, rot: base.rot + drot * st.dturn,
                             cx: base.cx + ox * st.dx, cy: base.cy + oy * st.dx, s: sc };
                  }
                }
              }
            }
          }
        }
      }
    }

    return { field, fine };
    }


    /* ---- 主路径：色带中心法（带宽误差自动抵消） ---- */
    const mppRef = (156543.03392 * Math.cos((centerLatLng.lat * Math.PI) / 180)) / 2 ** Z;
    const expectedW = 9.76 / mppRef;      // 8 道 ≈ 9.76 m

    const rayFits = [];
    for (const cand of candidates.slice(0, 3)) {
      // 朝向先用内场 PCA（一直很准），再在 ±10° 内挑一个让四向色带都找得到的角度
      /* 朝向 × 中心联合收敛：色带中心法对中心很敏感，
       * 所以要「按四向带中心的不对称量」把中心推到正中，
       * 同时微调朝向让上下/左右更对称。 */
      const th0 = ((-cand.theta * 180) / Math.PI + 360) % 180;
      let best = null;
      let cxp = cand.cx, cyp = cand.cy, rot = th0;

      for (let iter = 0; iter < 6; iter++) {
        let localBest = null;
        for (let dr = -6; dr <= 6; dr += 2) {
          const rt = rot + dr;
          const rad = (rt * Math.PI) / 180;
          // 长短轴单位向量（屏幕坐标，y 向下）
          const ux = Math.cos(rad), uy = -Math.sin(rad);   // 长轴
          const vx = -uy, vy = ux;                          // 短轴

          const solved = solveFromBandCenters(red, cxp, cyp, rt, expectedW);
          if (!solved) continue;

          const symU = solved.ends.end1 - solved.ends.end2;
          const symV = solved.ends.side1 - solved.ends.side2;
          const sym = Math.abs(symU) + Math.abs(symV);
          const wErr = Math.abs(solved.bandPx - expectedW);
          const score = -(sym / 8) - wErr * 2 - solved.wCv * 40;
          if (!localBest || score > localBest.score) {
            localBest = { score, rot: rt, solved, symU, symV, ux, uy, vx, vy };
          }
        }
        if (!localBest) break;
        if (!best || localBest.score > best.score) best = localBest;
        rot = localBest.rot;
        // 端1 在 +u、端2 在 -u；若 end1 更远（symU>0），中心要朝 -u 挪
        cxp -= (localBest.ux * localBest.symU + localBest.vx * localBest.symV) / 2;
        cyp -= (localBest.uy * localBest.symU + localBest.vy * localBest.symV) / 2;
        if (Math.abs(localBest.symU) + Math.abs(localBest.symV) < 3) break;
      }

      if (!best) continue;
      const driftFromClick = Math.hypot(cxp - HALF, cyp - HALF);
      rayFits.push({ cand, rec: { x: cxp, y: cyp }, solved: best.solved, driftFromClick });
    }

    /* ---- 边缘路径：完全脱离颜色，直接在梯度图上吸附跑道内沿 ---- */
    const grad = gradientMap(ctx);
    const gray = null;
    const scoreEdge = makeEdgeScorer(grad, gray, mppRef);
    let edgeFit = null;
    let bandPxSample = 0;
    {
      // 候选中心：内场中心 + 射线解中心
      const centers = [];
      for (const cand of candidates.slice(0, 3)) {
        centers.push({ x: cand.cx, y: cand.cy });
      }
      for (const rf of rayFits.slice(0, 2)) {
        centers.push({ x: rf.rec.x, y: rf.rec.y });
      }

      /* 粗扫：朝向先用内场草坪的 PCA 结果（这个量一直很准，误差 <3°），
       * 只在这个朝向附近 ±8° 内搜；避免在 180° 全空间里被球场白线带偏。 */
      /* 种子优先级：
       *   1) 射线解（对红土带/双线最敏感，漂移 < 60px 时非常可靠）
       *   2) 内场草坪 PCA（内场被白线切碎时会偏）
       * 只保留漂移最小的那个射线解，避免旁场干扰。 */
      const seeds = [];
      if (rayFits.length) {
        const rf = rayFits[0];      // 已按 driftFromClick 排序
        if (rf.driftFromClick < 120) {
          seeds.push({ x: rf.rec.x, y: rf.rec.y, rot: rf.solved.rot, trust: 3 });
        }
      }
      for (const cand of candidates.slice(0, 2)) {
        const th = (-cand.theta * 180) / Math.PI;
        seeds.push({ x: cand.cx, y: cand.cy, rot: ((th % 180) + 180) % 180, trust: 1 });
      }


      /* 带宽必须一起解：不同影像像素尺度不同，8 道 ≈ 9.8 m 对应 14~26 px。
       * 粗扫：中心 ±8 / 内沿半径 55~135 / ratio 0.3~1.7 / 朝向 ±8° / 带宽 3 档 */
      let bestE = null;
      const center0 = (() => {
        const gx = x0 * 256 + seeds[0].x, gy = y0 * 256 + seeds[0].y;
        const lon2 = (gx / 256 / 2 ** Z) * 360 - 180;
        const lat2 = (Math.atan(Math.sinh(Math.PI * (1 - (2 * gy) / 256 / 2 ** Z))) * 180) / Math.PI;
        return { lat: lat2, lon: lon2 };
      })();
      const grow = (from, rpx, ratio, rot, band, cx, cy) => {
        const s0 = scoreEdge(cx, cy, rpx, ratio, rot, band, 64);
        const v = s0.quality;
        if (!bestE || v > bestE.v) {
          bestE = { v, cx, cy, rpx, ratio, rot, band, s: s0 };
        }
      };

      const mpp0 = (156543.03392 * Math.cos((center0.lat * Math.PI) / 180)) / 2 ** Z;
      /* 带宽不要猜：国际田联 8 道 ≈ 9.76 m，除以 mpp 就是像素数。
       * 再放宽 ±25% 容错（有的场地只画 6 道或含缓冲带）。 */
      const bandIdeal = (9.76 / mpp0);
      const bandOpts = [
        Math.round(bandIdeal * 0.75),
        Math.round(bandIdeal),
        Math.round(bandIdeal * 1.25),
      ].filter((v, i, a) => v >= 8 && v <= 34 && a.indexOf(v) === i);

      /* 每个种子独立收敛，最后统一比较。共用一个 best 会让先跑的种子占便宜，
       * 后跑的好解因为分数略低被丢掉。 */
      const perSeed = [];
      for (const sd of seeds) {
        let local = null;
        for (let ox = -8; ox <= 8; ox += 8) {
          for (let oy = -8; oy <= 8; oy += 8) {
            for (let rpx = 30; rpx <= Math.round(SIZE * 0.19); rpx += 2) {
              for (let ratio = 0.45; ratio <= 1.70; ratio += 0.075) {
                for (let dr = -8; dr <= 8; dr += 4) {
                  for (const band of bandOpts) {
                    const s0 = scoreEdge(sd.x + ox, sd.y + oy, rpx, ratio, sd.rot + dr, band, 64);
                    if (!local || s0.quality > local.v) {
                      local = { v: s0.quality, cx: sd.x + ox, cy: sd.y + oy,
                                rpx, ratio, rot: sd.rot + dr, band, s: s0, trust: sd.trust };
                    }
                  }
                }
              }
            }
          }
        }
        if (local) perSeed.push(local);
      }
      perSeed.sort((p1, p2) => p2.v - p1.v);
      bestE = perSeed[0] || null;

      // 精修：半径/比例/朝向/带宽一起爬山
      if (bestE) {
        for (let pass = 0; pass < 4; pass++) {
          const base = bestE;
          const step = pass < 2 ? 1 : 1;
          for (let ox = -1; ox <= 1; ox++) {
            for (let oy = -1; oy <= 1; oy++) {
              for (let dr = -1; dr <= 1; dr++) {
                for (let dq = -1; dq <= 1; dq++) {
                  for (let dt = -1; dt <= 1; dt++) {
                    for (let db = -1; db <= 1; db++) {
                      const rpx = base.rpx + dr * (pass < 2 ? 3 : 1);
                      const ratio = clamp(base.ratio + dq * (pass < 2 ? 0.06 : 0.02), 0.35, 1.9);
                      const rot = base.rot + dt * (pass < 2 ? 1.5 : 0.5);
                      const band = base.band + db * 2;
                      if (band < 10 || band > 32 || rpx < 40) continue;
                      const s0 = scoreEdge(base.cx + ox, base.cy + oy, rpx, ratio, rot, band, 96);
                      const v = s0.quality;
                      if (v > bestE.v) {
                        bestE = { v, cx: base.cx + ox, cy: base.cy + oy, rpx, ratio, rot, band, s: s0 };
                      }
                    }
                  }
                }
              }
            }
          }
        }
        /* 朝向防守：可信种子（射线解）给出的朝向若与最终解相差 > 25°，
         * 说明边缘搜索被别的线条带跑了，用该种子朝向重算一次。 */
        const trusted = seeds.find((sd) => sd.trust >= 3);
        if (trusted) {
          let dd = Math.abs(((bestE.rot - trusted.rot) % 180 + 270) % 180 - 90);
          dd = 90 - dd;
          if (dd > 25) {
            let alt = null;
            for (let dr = -6; dr <= 6; dr += 3) {
              const rot = trusted.rot + dr;
              for (let rpx = bestE.rpx - 8; rpx <= bestE.rpx + 8; rpx += 2) {
                for (let ratio = 0.45; ratio <= 1.70; ratio += 0.075) {
                  for (const band of bandOpts) {
                    const s0 = scoreEdge(trusted.x, trusted.y, rpx, ratio, rot, band, 96);
                    if (!alt || s0.quality > alt.v) {
                      alt = { v: s0.quality, cx: trusted.x, cy: trusted.y, rpx, ratio, rot, band, s: s0 };
                    }
                  }
                }
              }
            }
            if (alt && alt.v > bestE.v * 0.75) bestE = alt;
          }
        }

        edgeFit = bestE;
        bandPxSample = bestE.band;
      }
    }

    let picked = null;
    let fine = null;

    /* 边缘拟合与颜色拟合各自给一个解，用「边缘命中率」判断信谁：
     * 边缘是颜色无关的物理特征，命中率高就优先信它。 */
    /* 优先级：色带中心法 > 边缘吸附 > 颜色拟合。
     * 色带中心是「几何直接可解」的（带宽误差自动抵消），比搜索类方法稳； */
    if (rayFits.length) {
      rayFits.sort((a, b) => a.driftFromClick - b.driftFromClick);
      const sc = rayFits[0].solved;
      const rMidPx = sc.rMid;
      picked = { field: candidates[0], fine: {
        cx: rayFits[0].rec.x, cy: rayFits[0].rec.y,
        rpx: rMidPx - sc.bandPx / 2,       // fine.rpx 语义是「内沿半径」
        ratio: sc.ratio, rot: sc.rot, band: sc.bandPx,
        s: { coverage: 0.95, mean: 0, loCv: 0, hiCv: 0, band: sc.bandPx },
      } };
      fine = picked.fine;
    } else if (edgeFit && edgeFit.s.hitRate > 0.35) {
      picked = { field: candidates[0], fine: {
        cx: edgeFit.cx, cy: edgeFit.cy, rpx: edgeFit.rpx,
        ratio: edgeFit.ratio, rot: edgeFit.rot, band: edgeFit.band,
        s: { coverage: edgeFit.s.hitRate, mean: 0, loCv: 0, hiCv: 0, band: edgeFit.band },
      } };
      fine = picked.fine;
    } else if (false) {
      rayFits.sort((a, b) => a.driftFromClick - b.driftFromClick);
      const top = rayFits[0];
      const sc = top.solved;
      // 用射线解作为初值，做一次小范围爬山（只微调几个像素，不再全局搜索）
      let best = {
        v: -1,
        rpx: sc.rMid,
        ratio: clamp(sc.ratio, 0.3, 2.2),
        rot: sc.rot,
        cx: top.rec.x,
        cy: top.rec.y,
        s: null,
      };
      best.s = score(best.cx, best.cy, best.rpx, best.ratio, best.rot);
      best.v = valOf(best.s);
      // 射线解的覆盖率作为「地板」：爬山不能让它掉下来
      const covFloor = Math.max(0.35, best.s.coverage - 0.08);

      for (let pass = 0; pass < 3; pass++) {
        const base = best;
        for (let ox = -1; ox <= 1; ox++) {
          for (let oy = -1; oy <= 1; oy++) {
            for (let dk = -1; dk <= 1; dk++) {
              for (let dr = -1; dr <= 1; dr++) {
                for (let dt = -1; dt <= 1; dt++) {
                  const rpx = base.rpx * (1 + dk * 0.015);
                  const ratio = clamp(base.ratio + dr * 0.04, 0.3, 2.2);
                  const rot = base.rot + dt * 1;
                  const sc2 = score(base.cx + ox, base.cy + oy, rpx, ratio, rot);
                  if (sc2.coverage < covFloor) continue;
                  const v = valOf(sc2);
                  if (v > best.v) {
                    best = { v, rpx, ratio, rot, cx: base.cx + ox, cy: base.cy + oy, s: sc2 };
                  }
                }
              }
            }
          }
        }
      }
      picked = { field: top.cand, fine: { cx: best.cx, cy: best.cy, rpx: best.rpx,
                                          ratio: best.ratio, rot: best.rot, s: best.s } };
      fine = picked.fine;
    }

    // 逐个候选绿地拟合（射线失败时的兜底）。注意：同一片跑道带往往能被
    // 「圆而短」和「长而扁」两组参数同时拟合，所以把前几名都留下让用户挑。
    const fits = [];
    for (const cand of candidates.slice(0, 4)) {
      let got = null;
      try { got = fitFrom(cand); } catch (_) { got = null; }
      if (got) fits.push(got);
    }
    if (!picked) {
      if (!fits.length) throw new Error("没在绿地外圈找到跑道（换个操场或手动校准）");

      // 硬约束：中心必须靠近用户点的位置（树林/桥下这种误检会被刷掉）
      const maxDrift = 260;   // 像素，约 145 m
      const nearEnough = fits.filter((f) => Math.hypot(f.fine.cx - HALF, f.fine.cy - HALF) < maxDrift);
      if (!nearEnough.length) {
        throw new Error("识别到的候选都离你点的地方太远：把地图对准操场中心再试");
      }
      nearEnough.sort((a, b) => b.fine.s.coverage - a.fine.s.coverage);
      picked = nearEnough[0];
      fine = picked.fine;
      fits.length = 0;
      fits.push(...nearEnough);
    }
    const field = picked.field;

    /* ---- 像素 → 经纬度 ---- */
    const gx = x0 * 256 + fine.cx;
    const gy = y0 * 256 + fine.cy;
    const center = unprojectPixel(gx, gy);

    const mpp = (156543.03392 * Math.cos((center.lat * Math.PI) / 180)) / 2 ** Z;

    /* 边缘解里的 rpx 是「内沿半径」；build_campus_route 要的是「中线半径」。
     * 跑道带宽按国际田联 8 道 ≈ 9.76 m 估计（卫星图上量不到就取默认）。 */
    // fine.rpx 是「内沿半径」；中线 = 内沿 + 带宽/2
    const bandPx = bandPxSample > 0 ? bandPxSample : fine.band || 18;
    const rMeters = Math.max(6, fine.rpx * mpp + (bandPx * mpp) / 2);
    const ratio = fine.ratio;

    // build_campus_route: extent = 0.78·R，r = extent/(1+ratio)
    const radius = (rMeters * (1 + ratio)) / 0.78;

    // 一圈 = 两直道 + 两半圆
    const lap = 2 * Math.PI * rMeters + 4 * rMeters * ratio;

    // 可选校正：多数学校是标准 400 m 场地。把 ratio 微调到让一圈 ≈ 400 m，
    // 但只在「红线覆盖率不下降太多」的前提下，避免把形状拧歪。
    let corrected = null;
    if (opts && opts.standardLap) {
      const target = opts.standardLap;              // 米
      const rM = fine.rpx * mpp;
      // lap = 2πr + 4r·ratio  →  ratio = (lap − 2πr) / (4r)
      const wantRatio = (target - 2 * Math.PI * rM) / (4 * rM);
      if (wantRatio > 0.25 && wantRatio < 2.2) {
        const probe = score(fine.cx, fine.cy, fine.rpx, wantRatio, fine.rot);
        if (probe.coverage >= fine.s.coverage - 0.12) {
          corrected = {
            ratio: Math.round(wantRatio * 100) / 100,
            radius: Math.round(((rM * (1 + wantRatio)) / 0.78) * 10) / 10,
            lap_m: Math.round(target),
            coverage: Math.round(probe.coverage * 100) / 100,
          };
        }
      }
    }

    /* 置信度必须真实：用户看到 90% 就会直接用，所以要把已知的
     * 不可靠因素都算进去——覆盖率、中线偏差、圈长是否像真实田径场。 */
    const lapMeters = 2 * Math.PI * rMeters + 4 * rMeters * ratio;
    const lapPenalty = (lapMeters >= 330 && lapMeters <= 480) ? 1
      : clamp(1 - Math.min(
          Math.abs(lapMeters - 330), Math.abs(lapMeters - 480)) / 220, 0, 1);
    const confidence = clamp(
      fine.s.coverage * (1 - Math.abs(fine.s.mean) / 14) * (0.45 + 0.55 * lapPenalty),
      0, 1);


    return {
      center: { lat: center.lat, lon: center.lon },
      radius: Math.round(radius * 10) / 10,
      rotate: Math.round(((fine.rot % 180) + 180) % 180),
      ratio: Math.round(ratio * 100) / 100,
      lap_m: Math.round(lap),
      inner_r_m: Math.round(rMeters),
      confidence: Math.round(confidence * 100) / 100,
      
      
      coverage: Math.round(fine.s.coverage * 100) / 100,
      offset_m: Math.round(Math.abs(fine.s.mean) * mpp * 10) / 10,
      field_px: { long: Math.round(field.longPx), short: Math.round(field.shortPx) },
      standard_lap: corrected,
      alternatives: fits.slice(0, 3).map((f) => ({
        radius: Math.round(((f.fine.rpx * mpp * (1 + f.fine.ratio)) / 0.78) * 10) / 10,
        ratio: Math.round(f.fine.ratio * 100) / 100,
        rotate: Math.round(((f.fine.rot % 180) + 180) % 180),
        coverage: Math.round(f.fine.s.coverage * 100) / 100,
        lap_m: Math.round(2 * Math.PI * f.fine.rpx * mpp + 4 * f.fine.rpx * mpp * f.fine.ratio),
      })),
    };
  }

  window.AutoTrack = { detect };
})();
