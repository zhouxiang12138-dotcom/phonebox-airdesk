<div align="center">

# PhoneBox-AirDesk

**非官方社区整合版：PhoneBox 全能本地桌搭副屏 × AirDesk 流体双语歌词 / StandBy 大时钟 / AI 灵动岛**

*An unofficial community integration combining [PhoneBox](https://github.com/ersinkoc/phonebox) with the fluid bilingual lyrics stage, StandBy big clock, and AI Dynamic Island ported from [AirDesk](https://github.com/1105355879zzy/AirDesk).*

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)
[![Base: PhoneBox](https://img.shields.io/badge/Upstream-PhoneBox%200.10.14%20(MIT)-2dd4bf)](https://github.com/ersinkoc/phonebox)
[![Ported UI: AirDesk](https://img.shields.io/badge/Ported%20UI-AirDesk%20v1.0.0%20(GPLv3)-8a63f6)](https://github.com/1105355879zzy/AirDesk)

</div>

---

## 实机预览 / Screenshots

### 1. AirDesk 流体双语歌词页（`airdesk-lyrics` 内置组件）
<img src="docs/screenshots/airdesk-lyrics.png" alt="AirDesk Fluid Lyrics inside PhoneBox" width="94%" />

### 2. 全局 AI 灵动岛 + Glass 毛玻璃 `12×8` 平板布局
<img src="docs/screenshots/home-glass-island.png" alt="PhoneBox Glass 12x8 Tablet Layout with AI Dynamic Island" width="94%" />

---

## 新增整合特性 / What's Added

在保留 [PhoneBox](README.upstream-phonebox.md) 全部原有能力（系统监控、AI 限额/会话、快捷指令、音频频谱、控制甲板、USB/Wi-Fi 本地直连）基础上，原生源码整合了以下能力：

- **内置 `airdesk-lyrics` 全出血流体歌词组件**
  - 专辑封面实时取色流体光晕背景（双层平滑渐变 + 暗角 + 胶片噪点 + Eco 省电模式）
  - 400 粒子随风飘散切歌动效（`CoverStage` 20×20 碎片 + 暂停 3 秒像素休眠马赛克）
  - 封面触控手势（轻点播放/暂停、双击红心收藏、左右滑动切歌）
  - 诗意双语同步滚动歌词（波浪延迟、暖/冷墨对比、300ms 吸气预亮、间奏呼吸留白、点击歌词行跳转）
  - 音量弹窗 + Windows 音频输出设备一键切换 + 右上角歌词偏移/双语/律动微调
- **网易云音乐桌面版深度适配（Windows）**
  - [NetEaseProbe.cs](agent/PhoneBox.Agent/NetEaseProbe.cs)：只读探测 `cloudmusic.exe` 实时毫秒级进度、总时长与精确 `songId`（350ms 轻量快速轮询）
  - 自动从本地 `playingList` / `fmPlay` 拉取 **800×800 高清专辑封面**（替换模糊 SMTC 缩略图）
  - [LyricsService.cs](agent/PhoneBox.Agent/LyricsService.cs)：优先直查网易云双语歌词（`lrc` + `tlyric`），自动回退 LRCLIB
  - Windows 内置 `winsqlite3.dll` 只读读取 `webdb.dat` 实时红心状态，并通过全局快捷键（`Ctrl+Alt+L`）支持平板红心收藏
  - 默认媒体源锁定弹窗 + 音乐播放器智能优先（防止浏览器视频标签抢走歌词焦点）
- **StandBy 极简流体大时钟（停播自动切换）**
  - 液态银渐变大时钟 + 实时天气 + 300s 防烧屏漂移，音乐暂停/停播后自动平滑切换（可在右上角手动切换 `自动 / 歌词 / 大时钟`）
- **跨页面全局 AI 灵动岛 + 边缘呼吸光**
  - [airdesk-island.js](android/app/src/main/assets/www/airdesk-island.js)：全局顶部悬浮胶囊，实时汇总 Antigravity / Claude / Codex / WorkBuddy 等会话，支持执行流光、待确认琥珀呼吸光、完成翡翠绿提示卡
  - 底部页码圆点闲置 3.5 秒自动淡隐，触控/翻页即时浮现

---

## 从源码编译 / Build from Source

### 环境要求 / Prerequisites
- **Windows Agent**：.NET 10 SDK（`net10.0-windows10.0.19041.0`）
- **Android APK**：JDK 17 / 21 + Android SDK（API 35）

### 1. 编译 Windows Agent
```powershell
dotnet test agent/PhoneBox.Agent.Tests/PhoneBox.Agent.Tests.csproj
dotnet publish agent/PhoneBox.Agent/PhoneBox.Agent.csproj `
  -c Release -f net10.0-windows10.0.19041.0 -r win-x64 `
  --self-contained true -p:PublishSingleFile=true -o dist/agent
```

### 2. 编译 Android APK
```powershell
cd android
.\gradlew.bat assembleRelease --no-daemon
# 输出位于: android/app/build/outputs/apk/release/app-release.apk
```

### 3. 配置说明
- 在 PhoneBox 设置中新增或将 `Music` 页设为 `AirDesk Fluid Lyrics`（`12×6` 或平板 `12×8` 全屏）。
- 建议将 `config.json` 中 `"updates": { "auto": false }`，防止官方自动更新覆盖自定义构建的 Agent。
- 如需在平板使用网易云红心功能，请在网易云桌面端 **设置 → 快捷键** 开启「启用全局快捷键」（默认 `Ctrl+Alt+L`）。

---

## 开源协议与致谢 / License & Attribution

本项目为**非官方社区整合衍生版**，整体以 **GNU General Public License v3.0**（[LICENSE](LICENSE)）发布：

- **PhoneBox**（上游基础框架）：[ersinkoc/phonebox](https://github.com/ersinkoc/phonebox) — Copyright (c) 2026 Ersin KOÇ，原 MIT 许可保留于 [licenses/PHONEBOX-MIT.txt](licenses/PHONEBOX-MIT.txt)（原版 README 存档于 [README.upstream-phonebox.md](README.upstream-phonebox.md)）。
- **AirDesk**（移植的流体双语歌词界面、400 粒子切歌、StandBy 大时钟、AI 灵动岛与网易云进度/红心探测逻辑）：[1105355879zzy/AirDesk](https://github.com/1105355879zzy/AirDesk) — GNU GPL v3.0。
- 其余第三方依赖许可见 [agent/PhoneBox.Agent/THIRD-PARTY-NOTICES.txt](agent/PhoneBox.Agent/THIRD-PARTY-NOTICES.txt)。
