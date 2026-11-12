# 第三方组件

本仓库自身的代码（`app.py`、`static/`、`installer/`、`build_installer.sh`）按 MIT 发布。
**发布用的安装包 zip 里另外打包了以下第三方组件**，它们各自遵循自己的许可，与 MIT 无关。

## 安装包内包含

| 组件 | 许可 | 说明 |
| --- | --- | --- |
| CPython 3.15.2（python-build-standalone 构建） | PSF License 2.0 | 位于 `payload/python/`，已裁剪 `test`/`idlelib`/`tkinter`/`include` 等目录 |
| pymobiledevice3 及其依赖的 90 个 wheel | 各自许可 | 位于 `payload/wheels/`，均为从 PyPI 原样下载、未修改的二进制 wheel；具体许可见各 wheel 内 `*.dist-info/` 下的 LICENSE 文件 |

主要依赖及其许可（参考）：

- `pymobiledevice3` — GPL-3.0
- `cryptography` — Apache-2.0 / BSD-3-Clause
- `Pillow` — MIT-CMU
- `qh3` / `aioquic` — BSD-3-Clause
- `rich` / `typer` / `click` — MIT / BSD-3-Clause

> 如果要再分发这个安装包，请保留 `payload/python/LICENSE.txt` 与各 wheel 内的许可文件；
> 若你的用途对 GPL-3.0 有顾虑（`pymobiledevice3` 是 GPL-3.0），请不要打包分发，改为让使用者
> 自行 `pip install pymobiledevice3`。

## 前端

- Leaflet 1.9.4 — BSD-2-Clause，位于 `static/vendor/`
- 底图瓦片：OpenStreetMap（ODbL）、Esri（Esri Master Agreement），使用需保留地图右下角的版权信息

## 商标

"iOS"、"iPhone" 是 Apple Inc. 的商标。本项目与 Apple 无任何关联，也未获得其认可。
