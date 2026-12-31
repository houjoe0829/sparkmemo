# 图片附件

## 目标与范围

在快速记录 Tab 里支持粘贴 / 拖拽 / 上传图片作为条目附件，并在保存前做三件事：一是在收到图片后立刻渲染带加载动画的占位缩略图（处理完成或失败、取消、关闭视图后自动清理）；二是在图片有 EXIF 时间且明显早于当前时刻时，询问用户是否用图片自带的拍摄时间和 GPS；三是按平台原生能力压缩图片后再落盘，减少 vault 体积。

**包含：**
- 图片的采集入口（粘贴、拖拽、点击上传）与处理中占位反馈
- EXIF 时间与 GPS 的单次头部读取及确认弹窗
- 原生图片压缩管线（支持 WebP 编码的环境优先 WebP，iOS 等直接走原生 JPEG）
- 图片文件保存位置

**不包含：**
- 反向地理编码把坐标变成城市名（见 [locations.md](locations.md)）
- 语音录制（见 [capture-audio.md](capture-audio.md)）

## 用户可感知行为

- 在记录输入框内粘贴 / 拖入图片，或点击附件按钮上传：
  - 收到图片后立即在附件条显示带加载动效的占位缩略图（优先用本地 `objectURL` 预览），保持输入卡片展开并暂禁发送按钮，直到压缩与写盘结束；失败、取消编辑或关闭视图时自动清理占位与预览地址
  - 若图片带 EXIF 拍摄时间，且和「现在」相差较大（比如相册里翻出几天前的旧照），弹出确认框：「是否使用图片自带的时间 / 位置？」
  - 用户选「是」→ 条目时间戳用 EXIF 时间，GPS 以 `[地点](geo:lat,lon)` 形式附在文本里
  - 用户选「否」→ 用当前时间，忽略 EXIF
  - 关闭 `imageTimeCheck` 后不再弹，永远用当前时间
- 图片默认开启原生压缩：
  - 质量由 `imageCompressionQuality` 控制（0.1–1.0，默认 0.8）
  - 长边超过 `imageCompressionMaxSize` 的会被等比缩到该值（默认 1920px，0 表示不限）
  - 支持原生 `canvas.toBlob('image/webp')` 的环境（如桌面端与 Android）转为 WebP；不支持原生 WebP 编码的环境（如 iOS）直接走原生硬件 JPEG（PNG 等含透明通道图片转 JPEG 前自动垫白底），不再在主线程读取 `getImageData` 或调用 WASM 编码
  - 若压缩后体积不小于原图或编码失败，则自动回退保存原图
  - 关闭 `imageCompressionEnabled` 后按原格式保存
- 图片文件写入 `imageFolder`（vault 相对路径，空则用 Obsidian 的附件目录），文件名基于时间戳。
- 条目最终以 Markdown 图片语法插入 Memo section。
- 点击缩略图（待提交的附件条、时间线里已提交的条目）打开全屏预览：
  - 滚轮 / 触控板双指缩放（1×–8×），放大后可拖拽平移，双击复位
  - 未缩放时单击图片或点背景关闭
  - 同一条目有多张图时显示左右切换按钮和「当前 / 总数」计数，也可用 ← → 方向键切换，切换后缩放与位移重置
  - 右键图片弹出菜单：「下载到本地」把图片存到系统下载目录，「复制图片」把图片放进剪贴板，「复制图片链接」把 `![[vault 路径]]` 放进剪贴板，便于在其他笔记里引用同一份文件；无法解析出 vault 路径的图片不显示该项

## 实现要点

- **EXIF 读取**：[exif.ts](../../src/exif.ts)（无外部依赖，纯手写 JPEG EXIF parser）。`readExifMetadata` 单次扫描 IFD0 同时返回 `{ capturedAt, gps }`；`capture-view.ts` 只切片读取原图头部前 256 KB（`EXIF_HEADER_MAX_BYTES`），并跳过 Exif 之前出现的非 Exif APP1 段（如 XMP）。
- **原生压缩**：[image-compression.ts](../../src/image-compression.ts) 封装 `compressImageFile()`，桌面端等支持原生 WebP 的环境使用 `canvas.toBlob('image/webp')`，iOS 直接走 `canvas.toBlob('image/jpeg')`（`preferJpeg: Platform.isIosApp`），透明图转 JPEG 时先垫白底；`webp-encoder.ts` 保留在仓库供独立单测使用，已不再被 `capture-view.ts` 引入或打包进 `dist/main.js`。
- **处理中占位与会话保护**：`addImageFiles` 使用 `processingImages` 队列和 `composerSessionVersion` 版本号；先渲染占位并让出一帧绘制，再逐张压缩落盘，若途中切换编辑、取消或关闭视图，则自动清理占位、释放 `objectURL` 并丢弃过期落盘结果。
- **确认弹窗**：capture-view 里对比 `exif.dateTimeOriginal` 与 `Date.now()`，差值超过阈值才弹；文案走 [i18n.ts](../../src/i18n.ts) 的 `capture.*` / `notice.*`。
- **保存路径**：`imageFolder` 为空时调用 Obsidian 的 `getAttachmentFolder()` 得到默认目录；文件名用当前时间戳 + 随机后缀避免冲突。
- **GPS 落地**：坐标写成 `[地名占位](geo:lat,lon)`，先用占位文本（如 `位置`），后续由 [locations.md](locations.md) 描述的地点 Tab 逆地理解码为城市名并可选回填。
- **预览弹窗**：`ImagePreviewModal`（[capture-view.ts](../../src/capture-view.ts)）。缩放 / 平移用 CSS `transform` 实现，缩放以光标位置为锚点；多图以 `ImagePreviewItem[]` + 当前下标驱动，切图只改 `src` 不重建 DOM。
- **右键下载**：`fetch(src)` 取回 Blob，用 `URL.createObjectURL` + `<a download>` 触发浏览器下载流程，文件名从 src 路径解析，解析不出时回退 `image.png`。
- **右键复制**：剪贴板基本只可靠接受 PNG，非 PNG（WebP / JPEG）先经 canvas 重编码为 PNG，再用 `navigator.clipboard.write` 写入。

## 已知约束与遗留

- **仅 JPEG 有 EXIF**：PNG / HEIC 等格式的时间/GPS 提取不支持；HEIC 目前也不做转码，Obsidian 端可能显示不了。
- **iOS 相册关窗前停顿**：在 iOS `WKWebView` 中，用户从系统相册（`PHPickerViewController`）点选照片并确认后，WebKit 会先在相册界面内将 HEIC 现场转码为 JPEG 并拷贝到临时目录，完成后才关闭相册并触发 `change` 事件；此阶段插件代码尚未被唤醒，无法干预或消除系统转码等待。
- **压缩质量取舍**：默认 0.8 对手机截图友好，对艺术照略偏损；用户可自行调高。
- **EXIF 时间无时区**：EXIF 里的 `DateTimeOriginal` 没有时区信息，直接当作本地时间使用；跨时区旅拍可能偏差。
