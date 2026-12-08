# Musicdl-Desktop · 声轨

一个基于 [CharlesPikachu/musicdl](https://github.com/CharlesPikachu/musicdl)
构建的**非商业开源桌面音乐播放器**。本项目把 musicdl 的多平台音乐检索能力与
现代化桌面播放界面整合在一起，使用 Python、Flask 和 pywebview 实现。

> **重要**：本项目基于上游 `musicdl` 的改动与再分发，完整遵守
> [PolyForm Noncommercial License 1.0.0](LICENSE)。仓库只发布源代码，
> **不附带任何 exe 或衍生打包发行包**。非商业用途之外的使用，以及公开再分发
> 打包程序，需征得上游版权所有者许可。

## 上游项目与署名

- 上游项目：[CharlesPikachu/musicdl](https://github.com/CharlesPikachu/musicdl)
- 原作者：Zhenchao Jin（CharlesPikachu）
- 上游许可证：PolyForm Noncommercial License 1.0.0
- 本项目的桌面界面、交互和整合实现是在上游公开示例及 `musicdl` API 基础上完成的

本仓库不是上游官方项目，也不代表 CharlesPikachu 为本项目提供担保或背书。

## 功能

- 咪咕音乐、网易云音乐、酷我音乐、QQ 音乐四个音源，默认同时启用
- SSE 实时搜索，结果会持续填充列表，无需等待所有平台加载完成
- 桌面播放控制：播放、暂停、上一首、下一首、进度与音量
- 收藏夹持久化；收藏歌曲缓存为 **320 kbps MP3**，降低本地占用
- 普通下载保留平台提供的原始音频，可能为无损格式
- 收藏夹作为默认播放顺序
- 独立的“下一首播放”队列，不覆盖收藏夹顺序
- 随机播放、顺序播放、单曲循环
- 搜索结果与收藏列表批量选择、批量收藏、下载和取消收藏
- 应用内确认卡片，不依赖系统浏览器确认框
- 同步歌词、当前歌词整块高亮
- 可开关的歌词翻译，原文在上、翻译小字在下，并随当前歌词滚动
- 无边框透明标题栏、窗口边缘缩放、最大化与最小化
- 播放栏收藏按钮与播放模式按钮对称布局

## 技术架构

```text
musicdl_desktop.py   Windows 桌面入口、pywebview 窗口与服务启动
app.py               Flask API、SSE 搜索、收藏缓存、下载与歌词接口
static/              原生 HTML/CSS/JavaScript 播放器界面
```

收藏歌曲的处理流程：

```text
musicdl 解析原始音频 URL
        ↓
临时下载原始文件
        ↓
PyAV + libmp3lame 转为 320 kbps / 44.1 kHz / 立体声 MP3
        ↓
保存到 favorites 并删除临时原文件
```

普通下载走独立流程，不会被转码为 MP3。

## 本地运行

要求 Python 3.12。

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
python musicdl_desktop.py
```

也可以仅启动 Web 服务：

```powershell
python app.py
```

然后访问 `http://127.0.0.1:5000`。

## Windows 本地构建

仓库不提供打包后的 exe。你可以在本地、非商业用途下自行构建：

```powershell
python -m pip install -r requirements-dev.txt
pyinstaller --noconfirm --clean --onefile --windowed `
  --name Musicdl `
  --add-data "static;static" `
  musicdl_desktop.py
```

构建产物会出现在 `dist/`，并已被 `.gitignore` 排除。

## 数据目录

运行时会自动创建：

```text
downloads/        普通下载
favorites/        320 kbps 收藏缓存
logs/             运行日志和 WebView 缓存
musicdl_outputs/  musicdl 输出目录
```

这些目录均不会提交到 Git，避免上传个人音乐、账号信息或浏览数据。

## 许可证与合规

本项目按上游要求使用 **PolyForm Noncommercial License 1.0.0**。

- 仅允许非商业用途
- 必须保留上游署名、许可证和项目链接
- 不允许未经授权公开分发打包后的可执行程序
- 不支持或鼓励绕过付费、DRM、地区限制或其他访问控制
- 搜索、试听和下载必须遵守各音乐平台的版权条款

完整条款见 [LICENSE](LICENSE)，补充说明见 [NOTICE](NOTICE)。

## 安全与隐私

- 服务只监听本机 `127.0.0.1`
- 收藏、下载、日志和个人配置不会进入代码仓库
- 不采集遥测，不包含第三方统计 SDK
- 使用部分音乐平台时可能需要用户自行提供合法 Cookie

## 贡献

提交代码前请确认：

1. 不提交音乐文件、Cookie、Token、日志或个人路径；
2. 不使用本仓库公开分发未经授权的 exe；
3. 不增加绕过付费或访问控制的功能；
4. 保留上游署名与许可证链接。

## 致谢

感谢 [CharlesPikachu/musicdl](https://github.com/CharlesPikachu/musicdl)
提供多平台音乐检索与下载能力，以及公开的 Web 播放器示例。
