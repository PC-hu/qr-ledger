# 码序 · QR Ledger

移动端二维码批量扫描记录工具，可直接静态运行。DeepSeek API 模式通过 Vercel Function 调用。

## 功能

- 手机摄像头连续扫码，自动保存与去重
- 在「扫码设置 → 二维码＋领取码 → 领取码位置」中选择票面版本。默认选中新版，识别二维码右侧分两行印刷的标签和数字。旧版识别二维码下方的领取码。本地 OCR 和 DeepSeek API 共用此设置，浏览器会记住选择。

## 运行与部署

纯静态本地调试可在仓库根目录运行 `python -m http.server 8000 --directory public`，然后打开 `http://localhost:8000`。使用摄像头前，请切换到“仅二维码”，或在“二维码＋领取码”下选择“本地 OCR”。

手机摄像头需要 HTTPS。纯静态部署只发布 `public/`，无需构建命令。识别库已随源码提供，无需外部 CDN。

### DeepSeek API 模式

将仓库导入 Vercel，项目根目录使用仓库根目录，Framework Preset 选 `Other`，静态产物目录为 `public`。Vercel 直接托管网页，并将 `api/claim-code.mjs` 部署到同源的 `/api/claim-code`。

在 Vercel Marketplace 将 [Upstash for Redis](https://vercel.com/marketplace/upstash/upstash-kv) 连接到项目，确认目标环境有 `KV_REST_API_URL` 和可写的 `KV_REST_API_TOKEN`。在 **Settings → Environment Variables** 添加 DeepSeek 密钥 `API_KEY`，配置 `Production`，需要在预览部署中试用时也给 `Preview` 配置这三个变量。保存后重新部署。连接同一 Redis 数据库的部署共用额度。

当前生产项目的新 Redis 连接使用 Vercel 分配的前缀 `PSTASH_KV_AMBER_FLOWER`。函数优先使用 `PSTASH_KV_AMBER_FLOWER_KV_REST_API_URL` 和 `PSTASH_KV_AMBER_FLOWER_KV_REST_API_TOKEN`，缺少任一项时整组使用上面的无前缀变量。运行时请求失败不会切换数据库，以免绕过限额。

本地联调可在仓库根目录的 `.env.local` 中配置上述三个环境变量，使用 Node.js 20.12 或更新版本运行 `npm run dev`。该命令加载本地配置并启动 Vercel CLI，无需关联项目。打开 `http://localhost:8000`，确认保存模式为“二维码＋领取码”，领取码识别为“DeepSeek API”。已关联 Vercel 项目时，也可以配置 `Development` 环境变量并直接运行 `vercel dev`。

浏览器只把校正后的领取码裁图发送到同源接口。函数校验 PNG 或 JPEG，再向 Redis 申请全站额度，通过后调用 DeepSeek Flash 并原样转发响应体和 HTTP 状态。三个滚动窗口同时生效，每秒最多 3 次，每 15 分钟最多 150 次，每 24 小时最多 900 次。超限返回 `429` 和 `Retry-After`。Redis 未配置或不可用时返回 `503`，可切换到本地 OCR。浏览器解析模型输出，保留数字的前导零。扫码记录保存在当前浏览器，密钥只由函数读取。

## 文件

- `public/index.html`：页面结构
- `public/style.css`：响应式样式
- `public/app.js`：摄像头、记录管理、持久化和导出逻辑
- `api/claim-code.mjs`：同源的 DeepSeek 领取码接口
- `public/ocr.js`、`public/scan.css`：领取码提取、方向及透视校正、双模式界面样式
- `public/vendor/ocr/`：本地 OCR 运行资源及许可说明，部署时必须保留完整目录
- `public/vendor/qrcode.js`：qrcode-generator 1.4.4（MIT，许可声明见文件头），本地生成网站分享二维码
- `public/vendor/jsQR.js`：jsQR 1.4.0（Apache-2.0，许可证见 `public/vendor/LICENSE-jsQR`）

## 使用与数据

通过 Android Chrome 或 iOS Safari 打开，点击开始扫描并授权摄像头。数据保存在当前设备、当前浏览器、当前网站域名下。启用 API 模式时，领取码裁图会发送至 DeepSeek。清除浏览器数据会删除记录，请及时导出。切换部署域名不会自动迁移历史记录。

CSV 编号和领取码使用前置制表符帮助 Excel 保留前导零；可能被识别为公式的内容使用前置单引号防护，应用内保留原始内容。不同表格软件的显示行为可能不同。

## 验证

运行 `npm test`（无需安装依赖），覆盖原有功能及双模式保存条件、领取码补齐和冲突、过期任务丢弃、编辑搜索、CSV 前导零和旧格式兼容、存储失败，以及 DeepSeek 响应的透传和前端解析。API 测试使用模拟响应，无需密钥。

离线图片验收：使用 Node.js 20.12 或更新版本，先运行 `npm ci`，再运行 `npm run test:ocr`。测试使用 `tests/fixtures/` 中的合成样票，在内存中旋转 0°、90°、180°、270°，验证二维码内容一致、新版领取码为 `00123456`、旧版为 `14120305`，并检查模糊样图不会错误解码。原图不会被修改，不启动浏览器或摄像头。

如需额外验证新版实拍图，将文件保存在仓库外，使用 `CLAIM_SAMPLE=/path/to/photo.jpg CLAIM_DIGITS=00123456 npm run test:ocr`，将示例数字替换为票面上的领取码。测试在本地运行，不会调用 DeepSeek。

OCR 资源已经随仓库提供，网页仍可直接静态部署，无需 npm 或构建。需要重新生成资源时，安装依赖后运行 `npm run vendor:ocr`；依赖版本由 `package-lock.json` 锁定。浏览器只在本地 OCR 模式识别时加载 OCR Worker 和中文模型（包含数字及拉丁字符），运行资源均来自本站。

本地 OCR 可通过 Node 和离线样图验证。摄像头实际效果、浏览器资源加载和手机性能需要在浏览器或手机上单独验收。

已通过 500 条记录的逻辑测试，覆盖去重、删除后继续编号、备注持久化与 CSV 转义。手机摄像头识别效果、iOS Safari 兼容性和震动反馈仍需真机验证。
