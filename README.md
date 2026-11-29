# American Express e-Statement Batch Downloader

美国运通（American Express / `global.americanexpress.com`）「PDF 月结单」页面批量下载油猴脚本。

## 功能

- **本页勾选批量下载（`批量下载`）**：在每行结单日期前添加勾选框，串行逐份拉取 PDF（每份间隔 1.2 秒），自动按卡片与结单日期命名保存（如 `Amex_12345_2026-11-02.pdf`）。
- **一键展开并下载全部（`展开并下载全部`）**：检测到「過往月結單」等折叠分组时自动显示，一键展开全部折叠面板并把全部历史月结单串行下完。
- **一键下载最新结单（`下载最新`）**：单点直接下载最上方最新 1 份月结单，不影响勾选框。
- **单页跳转自动挂载**：支持从 Amex 首页（`/dashboard`）直接切到 `/activity/statements` 时自动出现工具栏，并校验 `%PDF-` 文件头、支持中途停止与仅选失败项重试。

## 安装与更新

安装 [Tampermonkey](https://www.tampermonkey.net/) 后直接打开 Raw 链接安装（已配置 `@updateURL` 支持自动更新）：

https://raw.githubusercontent.com/chasezhang1999/amex-estatement-downloader/main/amex-estatement-downloader.user.js

## 使用说明

1. 在 Chrome 中登录美国运通网上服务，进入「賬戶概況 → 下載PDF月結單」（`https://global.americanexpress.com/activity/statements`）。
2. 「最近月結單」上方会自动出现批量下载工具栏，按需点击「批量下载」、「展开并下载全部」或「下载最新」。
3. 首次批量下载时，浏览器顶部会提示「允许 `global.americanexpress.com` 下载多个文件」，点一次「允许」即可。

## 安全说明

纯前端脚本，仅在本地浏览器已登录的网银页面内运行，不含任何账号信息、不向第三方服务器发送任何请求。
