# Zotero Jump Paste

在 Obsidian 桌面版粘贴 Zotero PDF 摘录、文字批注和框选图片，点击链接回到原文。支持手动拉取、编辑和推回 Zotero 笔记。

## 安装

1. 在 Obsidian 仓库的 `.obsidian/plugins/` 下创建 `zotero-jump-paste` 文件夹。把同一版本的 `main.js` 和 `manifest.json` 放进去。使用安装包时，直接将包内文件夹解压到 plugins 下。
2. 重启 Obsidian，在第三方插件中启用 Zotero Jump Paste。
3. 使用整篇笔记功能时，在 Zotero 中启用本地 API，保持 Zotero 运行。默认连接 `127.0.0.1:23119`。推回需要支持本地写入的 Zotero 版本，在本机确认授权。

## 用法

- 在 Zotero PDF 中直接选中文字，或从侧栏复制文字或框选批注。在 Obsidian 编辑器中按 Ctrl+V。直接选文的链接定位到页，带批注 ID 的链接可定位到批注。
- 在命令面板搜索「从 Zotero 拉取整篇笔记到 Obsidian」。默认目录为 `Zotero Notes`。
- 编辑后执行「将当前笔记推回 Zotero 原笔记」。默认尽量恢复原生高亮，也可在设置中切换为普通链接。
- 拉取覆盖或推回前请备份重要笔记。两端同时编辑时先核对版本，插件不会自动合并。复杂排版可能有变化。

## 兼容性和换机

当前只在 Windows 桌面环境验证过。macOS 和 Linux 的剪贴板格式尚未验证，不支持移动端。无需额外安装 Node.js 即可使用插件。

直接选文依赖 Zotero 的特殊剪贴板格式和 Obsidian 内置的 `node:sqlite`。插件按需在临时目录复制当前用户主目录下的 `Zotero/zotero.sqlite` 和可用的 WAL，读取附件信息后清理副本。大文库首次解析可能需要额外时间和磁盘空间。框选图片优先读取 `Zotero/cache`。使用自定义数据目录时，这两项功能可能受限。

换机时需单独迁移 Zotero 文库和 PDF，保留原条目标识。要继续编辑已有笔记，请私下迁移整个笔记目录、引用的图片和插件目录中的 `metadata/`，保留相对路径和笔记属性。在新设备重新授权。插件不会自动跨设备同步。

## 隐私与开发

请勿公开 `data.json`（含本机授权信息）、`metadata/`（含批注信息）、文库或笔记附件。发布插件只需两个安装文件。

源码无需构建。开发测试使用 Node.js 24，在仓库根目录运行 `npm ci` 和 `npm test`。测试使用模拟编辑器环境和示例数据，不访问个人文库。
