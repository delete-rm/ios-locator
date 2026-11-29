# 定位模拟器 · iOS / Android

![license](https://img.shields.io/badge/license-MIT-2fd3a5)
![platform](https://img.shields.io/badge/macOS-12%2B%20Apple%20Silicon-6e7bff)
![ios](https://img.shields.io/badge/iOS-17%20~%2027-35d0a5)
[![release](https://img.shields.io/github/v/release/delete-rm/ios-locator?label=%E4%B8%8B%E8%BD%BD)](https://github.com/delete-rm/ios-locator/releases/latest)

**[⬇ 下载安装包](https://github.com/delete-rm/ios-locator/releases/latest)** ·
解压后双击「安装 iOS 定位.command」，内置 Python 与全部依赖，全程离线。

一个跑在本机的定位模拟小工具：iPhone（pymobiledevice3 DVT）和 Android（adb 测试 provider）
共用同一套界面——地图选点 → 一键把手机传送到那里，或者让它按校园路线跑。
后端是 [`pymobiledevice3`](https://github.com/doronz88/pymobiledevice3)，前端是纯标准库托管的单页应用
（Leaflet），界面照 macOS 26 的 Liquid Glass 风格做的，亮/暗色跟随系统。

![界面预览](docs/preview.png)

## 环境

| 组件 | 版本 / 位置 |
| --- | --- |
| iOS 设备 | iPhone 15（iPhone15,4），**iOS 27.0.1** |
| 本机 | macOS 15.8.3（arm64） |
| uv | `~/.local/bin/uv` 0.13.7 |
| pymobiledevice3 | `~/.local/bin/pymobiledevice3` 11.52.1 |
| 项目 venv | `.venv`（uv 托管的 CPython 3.15.2） |

> 启动脚本**不再依赖** `/usr/bin/python3`（那是 CommandLineTools 带的，系统升级后可能变），
> 一律走 `.venv/bin/python`；`.venv` 丢了会自动 `uv venv --python 3.15 .venv` 重建。
> 装依赖时用的是阿里云镜像（`UV_DEFAULT_INDEX=https://mirrors.aliyun.com/pypi/simple`），
> 官方源在这台机器上会卡死。

## Android 支持（adb）

同一套界面可以直接给 Android 手机下发位置，不用装任何 APK：

| 要求 | 说明 |
| --- | --- |
| Android 12+（API 31） | 使用 `cmd location providers` 的 test provider；更老的版本只能 root 或模拟器 |
| USB 调试 | 开发者选项打开，插线后手机上点「允许 USB 调试」 |
| adb | 放进 PATH，或放在 `~/tools/platform-tools/adb`、`~/Library/Android/sdk/platform-tools/adb`（会自动查找），也可用 `ADB=/path/to/adb` 指定 |

插线后工具右上角会出现 **iOS / Android** 切换，切过去即可用同样的定点传送、路线播放、校园跑。
iOS 专属的「开发者模式 / DDI / 挂载 DDI」会自动隐藏。

实现方式：

- 真机（无 root）：`adb shell cmd location providers add-test-provider gps …` →
  `set-test-provider-enabled gps true` → 每秒 `set-test-provider-location gps --location lat,lon`
- 模拟器：`adb emu geo fix lon lat`
- 「清除模拟」：关闭并移除 test provider

> **重要差异**：Android 的测试定位是系统标记过的 mock 点，App 里 `Location.isMock()` 一眼就能看出来
> （Keep、运动世界校园这类原生 App 基本都会判），**无 root 无法隐藏**。
> iPhone 的 DVT 模拟没有这个标记，所以同一份轨迹在 iPhone 上更"干净"。

## 启动

**双击 `启动.command`**（或 `iOS 定位.app`，它只是调起 Terminal 跑同一脚本），浏览器打开
<http://127.0.0.1:8756>。

> 为什么走 Terminal：项目在「文稿」里，后台进程直接读 `app.py` 会被 macOS 的 TCC 拦掉
> （`Operation not permitted`），Terminal 有权限。首次双击若弹窗询问，点允许。

端口被占用会自动打开已有页面；GUI 右上角「退出」停服务。

## iOS 27 首次使用（关键）

iOS 16 起模拟定位必须有**开发者模式**，而这台手机现在是关的（`dev_mode = false`）。
GUI 会自动弹出一张引导卡片，三条路任选：

1. 点卡片里的「**在手机上显示开关**」（等价 `pymobiledevice3 amfi reveal-developer-mode`），
   然后手机：设置 → 隐私与安全性 → 拉到底 → **开发者模式** → 打开 → 重启 → 回来点「重新检测」。
2. 命令行：`pymobiledevice3 amfi enable-developer-mode --udid <UDID>`（手机会自动重启；
   设了锁屏密码时会拒绝，得走第 1 条手动开）。
3. 真机验证过的部分：`amfi reveal-developer-mode` 已执行成功，开关现在应该在手机设置里。

开启并重启后，GUI 顶部的「开发者模式 未开」会变绿，传送按钮才真正可用。

## 能做什么

- **定点传送**：地图点选 / 手填经纬度 / 搜地名（Photon，国内可达），「传送到此位置」。
- **收藏**：坐标存 localStorage，点名字定位、点 ⚡ 直接传送。
- **校园跑**：圈定校园范围，生成闭合路线，按配速曲线回放（见下节）。
- **路线模拟**：地图左上角切「路线」模式连点路径点，设速度与抖动 → 生成 GPX 按真实速度播放。
- **清除模拟**：`simulate-location clear`。
- **高级**（日志卡片里折叠）：挂载 DDI、重新检测。
- **日志**：每条真实命令与输出都在左下角，排障先看它。

对应命令（iOS 27 走 dvt 分支，16 及以下自动去掉 `dvt`）：

```bash
pymobiledevice3 developer dvt simulate-location set  --udid <UDID> -- 31.2397 121.4998
pymobiledevice3 developer dvt simulate-location play --udid <UDID> route.gpx 300
pymobiledevice3 developer dvt simulate-location clear --udid <UDID>
```

## 操场自动识别

地图对准任意田径场，点「**自动识别**」，工具读卫星影像把操场量出来。不用联网跑服务，
全部在浏览器端用 canvas 做。

### 怎么做的

两条独立路径，取可用者：

1. **色带中心法**（几何直接解）
   从中心向短轴两侧、长轴两端各打一条射线，找出「宽度接近 8 道（≈9.76 m）」的
   塑胶色带，取带中心。侧面带中心 = 中线半径，端头带中心 = 直道半长 + 中线半径，
   两者相减就把**带宽误差完全抵消**。要求四条带宽度一致（±2 倍以内），否则视为无效。

2. **边缘吸附**（颜色无关的兜底）
   Sobel 梯度图 + 百分位归一化（不用最大值，否则建筑强边缘会把操场边缘压平），
   然后让「两直道 + 两半圆」这个形状在梯度图上吸附，同时要求**内外双线**都贴合、
   **带内平坦**、**带宽恒定**。朝向锚定在内场草坪的 PCA 结果上（实测误差 < 3°）。

最后用**物理先验**否决不可能的解：一圈必须在 250~520 m 之间（真实田径场）。

### 实测精度

| 场地 | 中心误差 | 朝向 | 半径 | 比例 | 一圈 | 置信度 |
| --- | --- | --- | --- | --- | --- | --- |
| 启林南（华农） | **1~2 m** | **89°**（真值 87°） | 117（真值 107） | 1.16（真值 1.01） | 463 m | 91% |
| 海医城西 | **5 m** | **84°**（真值 88°） | 126（真值 103） | 0.53 | 541 m | **49%** |

**怎么读这个表**：中心与朝向可靠，可以放心用；半径误差 10~20%，比例误差更大。
海医那个例子说明系统会**自己承认不可靠**（一圈 541 m 不合理 → 置信度降到 49%），
这时候请切到备选解或手动微调。

> 内置的「启林南 / 城西校区」两个预设是**逐像素手工校准**的，精度高于自动识别，
> 建议优先用预设；自动识别用于**其他任何操场**的快速起步。

### 已知边界

- 卫星影像里同一条跑道可能是红棕、蓝紫、褪色灰紫，颜色判据必然有覆盖不到的情况；
  边缘路径不依赖颜色，但会被旁边同类色块（看台、球场、道路）干扰。
- 校园操场周围常有建筑的蓝色顶棚，与大半个跑道的色带连成一片，这时色带法会失效。
- **弱网**：单张瓦片可能要数秒。工具按 3×3 取瓦片、限并发 8、单张 15 秒超时，
  只要中心那张加载成功就能算；加载不足会明确报错而不是给错结果。
- 识别完会自动切到卫星底图并把轨迹叠上去（带白色描边），**请目视确认后再用**。

## 校园跑

给「校园跑」类 App（步道乐跑 / 运动世界校园 / 阳光体育 / 各类学校自建打卡）用的定位模拟：
不是把你瞬移过去，而是让手机**以真实配速在校园里跑一圈**。

界面里「校园跑」卡片：

| 参数 | 说明 |
| --- | --- |
| App 预设 | **通用** / **紫荆悦跑**（配速限 7'30"，默认 2.0 km）/ **启林南操场（华农）** |
| 坐标系 | **WGS-84**：本工具地图直接点的坐标；**GCJ-02**：腾讯/高德地图上的坐标，会自动反算成 WGS-84 再下发 |
| 目标里程 | 默认 2.4 km，多数学校单次有效里程 2 km 左右，按你的学校填 |
| 平均配速 | 默认 6'30"/km（9.2 km/h），限制在 3'00"–9'30"/km 之间 |
| 路线形状 | **校园环线**：闭合随机环线；**操场跑道**：多圈 + 每圈换道外移、隔圈反向；**打卡点连线**：按点击顺序依次经过 |
| 校园半径 | 环线/操场都限制在这个圆内；环线闭合，操场/打卡点可能停在中途 |
| 场地旋转 / 缩放 | 仅操场模式：旋转 0–180°，缩放 40–115%（外廓半径不变，场地在圆内放大缩小） |
| 高级 | 采样间隔（默认 1 s）、GPS 漂移（默认 1 m）、跑完自动清除、反向 |

圈数由目标里程决定：一圈不够就绕多圈，最后一圈按目标里程截断（真人跑也是跑完半圈就停）。
**打卡点连线**每圈都按点击顺序经过，目标里程大于一圈时自动绕圈；目标比一圈还短时无法再压缩，
预览会提示实际里程。**校园环线**保持闭合，直接在半径内缩放到目标周长。

地图左上角切「校园」模式：点地图设校园中心（打卡点模式则是连点添加打卡点），
点「预览」先看轨迹与预计用时，确认后再「开始校园跑」。

路线不是匀速直线：

- 前 90 秒热身（约 87% 配速），中段用低频正弦做 ±4.5% 的自然起伏，最后一分钟略提速；
- 叠加 AR(1) 横向漂移（米级、平滑、起终端归零），避免出现「完美几何线」；
- 默认 1 Hz 采样，与手机 GPS 上报频率一致；
- 热身造成的均速偏差会整体缩放时间轴校正，最终平均配速正好等于设定值。

跑完 `play` 进程不会自己退出（CLI 的设计），所以后台按预计时长计时：
默认到点后自动 `clear`，手机回到真实定位；关掉「跑完自动清除」则会停在终点，
需要手动点顶栏「清除模拟」。

**实操建议**：先在手机上打开校园跑 App 点「开始」，再点这里的「开始校园跑」，
两边起点才对得上；跑的过程中手机解锁、App 前台挂着，别锁屏。

**启林南操场预设**（华农启林南运动场）：用 18 级卫星瓦片做过像素级测量——
中心 23.161409, 113.363423（WGS-84）、长轴 87°、半径 107 m、跑道比例 1.01
（直道半长 42.1 m / 中道半径 41.6 m），轨迹压在跑道中间车道，一圈 428 m，默认 2.0 km。
坐标以 GCJ-02 存，选它时小程序地图上正好落在跑道上；本工具是 WGS-84 底图，
预览看到的才是实际下发的点（两者相差约 628 m，属正常的火星坐标偏移）。

**城西校区预设**（海南医科大学城西校区操场）：同样用 18 级瓦片做像素级拟合——
中心 19.984208, 110.330758（WGS-84）、长轴 88°、半径 92 m、跑道比例 0.62
（这条跑道直道很短，半圆占大头），轨迹贴内道，一圈 388 m。坐标以 GCJ-02 存
（19.982200, 110.335126），小程序地图上正好落在跑道上。

**紫荆悦跑实测**（2026-11，解包 `<appid>` 得到，供参考）：

- 不读任何传感器：`onAccelerometerChange` / `startDeviceMotionListening` / `getWeRunData` 均 0 次调用，
  只用 `startLocationUpdateBackground({type:"gcj02"})` + `onLocationChange`，所以**步频不用管**。
- 本地判定：`accuracy > 30 m` 丢点、相邻两点位移 `< 3 m` 不累计、单步速度 `> 10 m/s`（36 km/h）丢点；
  结束时配速必须快于 `qualifyPace`（缺省 8:00/km），里程不低于活动配置的 `minDistance`。
- 上报只有 `{userId, activityId, distance, timeCost, speed}`——**没有轨迹点**，服务端无法校验路线形状。
- 它向微信要 GCJ-02：想让它地图上的轨迹落在校园里，坐标系要选 **GCJ-02** 并填腾讯/高德上的坐标。
- 需要定位权限「使用小程序时和离开后允许」，且跑步时亮屏（代码里 `setKeepScreenOn`）。

**已知边界**：

1. 只改 CoreLocation。App 若额外校验**加速度计 / 步频 / 陀螺仪**（部分学校的新版做了），
   纯定位模拟过不了；iOS 的 DVT 接口只能下发经纬度，没有传感器注入。
2. 个别 App 要求特定打卡点（固定点位 + 随机点位），用「打卡点连线」把点位点全；
   点位分布很散时实际里程会明显大于目标里程，预览里会给出实际值。
3. App 若校验 WiFi / 基站 / 校园 IP，仍会识破。
4. 中途杀掉 GUI 或断线，模拟定位会停在最后一点，重启手机也会失效。

## 工作机制

`simulate-location set` 不是一次性命令：它建立 DVT 会话后**一直挂着**直到被杀。
所以每次传送 = 杀掉上一个会话 + 起新的常驻进程；「清除模拟」= 杀会话 + `clear`。

iOS 17+ 的 RSD 隧道由 CLI 用纯 Python 用户态协议栈自建（`--userspace`，默认），**不需要 sudo**，
新建会话有 2~6 秒握手延迟。

iOS 27 的 DDI 变成了 **Cryptex1**（走 `cryptexd`，需要 RSD 隧道）。但 `developer dvt` 从 iOS 17 起
就只要求开发者模式、**不要求挂 DDI**，所以模拟定位不需要动它；「高级 → 挂载 DDI」只是给
`core-device` 那类命令留的后路，本机尚未实测（首次会下载上百 MB）。

## 已知限制

1. 只改系统 CoreLocation；小程序若额外校验 WiFi / 基站 / IP / 时间戳，仍会识破。
2. 重启手机后模拟失效，需要重新传送；开发者模式开着时手机上有提示条。
3. 底图：亮色 `tile.openstreetmap.de`、暗色 Esri `World_Dark_Gray_Base`、另带一份 Esri 卫星图，
   均为 WGS-84，坐标不偏。CARTO 已弃用——它的 basemaps 现在返回 “API key required” 占位图。
   底图加载失败不影响传送（可直接手填经纬度，地图右下角可切底图）。
4. 地名搜索 Photon → 回退 Nominatim，都不通时手填坐标。
5. 只监听 `127.0.0.1`。

## 分发给朋友（安装包）

```bash
./build_installer.sh      # → dist/iOS定位-安装包.zip（61 MB）
```

推 `v*` tag 时 GitHub Actions（`.github/workflows/release.yml`）会自动跑同一个脚本并把 zip 挂到 Release：

```bash
git tag v1.0 && git push origin v1.0
```

包里是自包含的：**内置 CPython 3.15.2 + 90 个离线 wheel**，对方双击 `安装 iOS 定位.command`
就能装完，全程不需要联网、不需要装 Xcode / CommandLineTools。

安装脚本做的事：

1. 检查 macOS ≥ 12、CPU 架构；
2. 把 Python 运行时装到 `~/Library/Application Support/ios-locator/python`（放这里是因为
   「文稿/桌面」会被 TCC 拦，后台进程读不到自己的代码）；
3. 建 `.venv`，`pip install --no-index --find-links payload/wheels pymobiledevice3`
   （离线失败自动回退阿里云镜像）；
4. 复制程序到 `.../ios-locator/app`；
5. 生成 `~/Applications/iOS 定位.app`（ad-hoc 签名 + 去 quarantine）；
6. **自检**：真起一次服务、curl `/api/status`，通过才报"安装完成"。

Intel Mac 上内置 Python 跑不起来，脚本会自动回退到系统 `python3` + 联网安装（会提示先装
CommandLineTools）。卸载用包里的 `卸载 iOS 定位.command`。

> 未做 notarization（没有 Developer ID），对方第一次打开会撞 Gatekeeper：
> **右键 → 打开**，或 `xattr -dr com.apple.quarantine ~/Downloads/iOS定位-安装包`。

## 卸载

```bash
uv tool uninstall pymobiledevice3
rm -rf ~/.local/share/uv/tools/pymobiledevice3
rm -rf .venv           # 项目自身的 venv
```
