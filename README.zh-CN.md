# Libris

[English](README.md) | 简体中文

Libris 是面向 macOS（Apple Silicon / Intel）和 Windows（x64 / ARM64）的本地离线 PDF 3D 书架与阅读器，基于 [MyGo](https://github.com/egoist/mygo) 封装 [Folio](https://github.com/proclus381/folio) 的书架与 PDF.js 阅读器。当前仅支持 PDF（不支持 EPUB），没有跨设备同步，也没有 Linux 安装包。

![Libris 3D 书架（日光）](https://github.com/user-attachments/assets/7a41fdc3-706b-4ea8-bec3-61a9cc96161f)

## 主要能力与使用契约

- **3D 书架与环境氛围**：导入 PDF 后生成立体书脊与封面，可在 `Light and room` 中切换房间灯光、墙面主题与 `Dark pages`（暗色页面）。阅读时按需通过 HTTP Range 流式读取 PDF，不会把整本大文件读入内存。

![Libris 夜间书架（黑墙与油灯）](https://github.com/user-attachments/assets/2260ae19-56a5-4a41-b32f-6d7cfc8e0ab0)

- **阅读与批注工具**：双页展开阅读，内置钢笔、铅笔、高亮、橡皮、阅读放大镜（`Reading glass`）、书签（`Bookmark`）与全文搜索（`Search`）。

![Libris 双页阅读与批注](https://github.com/user-attachments/assets/0079287c-d4f2-46bd-90c2-0d989e7f7089)

- **文件存储与备份契约**：原生导入**不会**把 PDF 复制进独立书库，原文件保留在原路径（移动或删除原文件会导致无法打开），导入不等于备份。需要整库备份时，可在 `Settings` 中导出为 ZIP（包含 PDF、封面与标记），并在另一台设备或重装后恢复。
- **带批注导出 PDF**：导出到新位置时，会在原 PDF 上追加增量更新，保留原文件与原有内容不变，不覆盖原件。
- **自动更新**：支持通过 GitHub Releases 下载并校验签名更新。

## 下载与安装

前往 [GitHub Releases 最新版本](https://github.com/kipyin/libris/releases/latest) 下载对应平台的安装包（当前首个公开版本为 `v2026.12.0`）：

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| macOS（Apple Silicon / Intel） | `.dmg` 通用安装包 | 需 macOS 13.0 及以上，已签名并公证 |
| Windows（x64 / ARM64） | `.exe` 安装包 | 首版暂未做代码签名，安装时系统可能弹出 SmartScreen 提示 |

## 常用操作

### 日常使用

- **导入书籍**：点击右上角 `Add PDFs` 选择单个或多个 PDF，或选择 `A folder, as a shelf` 按文件夹导入。
- **选书与阅读**：在书架上点击书脊或使用方向键选书并打开；阅读时可翻页、使用批注工具、搜索全文或导出带批注的 PDF。
- **整库备份与恢复**：在 `Settings` 中导出整库 ZIP 备份；重装或更换设备后，在同一入口导入该 ZIP 即可恢复书架、封面与标记。

### 常用快捷键

- **书架**：`←` / `→` 选书，`Enter` 或空格打开，`D` 查看详情（`About this book`），`I` 打开索引（`All books`），`⌘O` / `Ctrl+O` 导入 PDF。
- **阅读**：`→` / `PageDown` 翻页，`M` 开关放大镜（`Reading glass`），`B` 添加或取消书签（`Bookmark`），`E` 切换橡皮。

### 借助 AI 操作项目

如果你通过 AI 助手在本地启动或验证项目，可以直接发送类似下面的指令：

- **本地启动开发版**：「帮我安装依赖并启动 Libris 本地开发版，确认窗口能正常打开。」
- **运行全部测试**：「帮我运行 Libris 的 Go 和前端测试，完成后告诉我通过了多少项、有没有失败。」

## 本地开发与测试

前置环境：Go 1.27+、Bun。

```bash
bun install      # 安装 mygo-cli 等依赖
bun run dev      # 启动本地开发版（调用 mygo dev）
bun run build    # 本地打包（调用 mygo build）
go test ./...    # 运行 Go 后端与导出测试
bun test         # 运行前端与桥接测试（4 个测试文件，34 项用例）
```

说明：`mygo.config.ts` 中包含正式签名与公证配置，普通本地环境运行 `bun run build` 不会自动完成签名。另外，不要把 `scripts/bootstrap-libris.sh` 当作普通开发安装步骤，它会重新克隆上游仓库并覆盖 `frontend/app/`。

## 进阶入口与致谢

- 更新记录：[CHANGELOG.md](CHANGELOG.md)
- PDF 流式读取与导出桥接说明：[frontend/bridge/README.md](frontend/bridge/README.md)
- 应用与更新配置：[mygo.config.ts](mygo.config.ts)
- 发布工作流：[.github/workflows/release.yml](.github/workflows/release.yml)

Libris 的书架与阅读器前端基于 [proclus381/folio](https://github.com/proclus381/folio)，桌面容器基于 [MyGo](https://github.com/egoist/mygo)。