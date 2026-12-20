# 发送至 Koda

## 目标与范围

把某一条 memo 连同所属日记路径直接交给 Koda，在桌面端、手机与 iPad 上打开一个新的空白对话输入框，并把这条 memo 挂成输入框上方的可移除参考卡片。Spark Memo 不再自己弹出输入窗，也不维护 `@` 引用补全或快捷建议按钮。

**包含：**
- memo 长按 / 右键菜单入口的显示条件
- 跨端桥接探测与异常提示（优先识别 `koda`，向后兼容旧插件 ID 桌面端 `myclaudian` 与移动端 `myclaudian-remote` / `myclaudian`）
- 移交 `memo` 上下文负载（`kind: 'memo'`、`date`、`timestamp`、`text`、`notePath`）

**不包含：**
- 中间编辑弹窗、自定义 `@` 选择器与一键预设建议按钮（全部统一交回 Koda 主输入框）
- 对话界面、模型选择、推理强度、会话持久化与权限控制
- memo 里的图片与音频附件（当前只移交文字和来源日记路径）

## 用户可感知行为

- 功能默认关闭，且设置面板里没有开关。想启用只能改 `src/section.ts` 里 `DEFAULT_SETTINGS.sendToMyClaudianEnabled`，重新构建。这是有意为之：它只在本机同时装了 Koda 时才有意义，不该出现在一个陌生用户的设置页里。
- 满足两个条件时，memo 菜单里出现「发送至 Koda」：开关已打开，且当前端的 Koda 插件（优先 `koda`，向后兼容旧 ID 桌面端 `myclaudian` 或移动端 `myclaudian-remote` / `myclaudian`）已启用并公开了 `openComposerWithContext` 方法。不再限制仅限桌面端。
- 点击「发送至 Koda」后不再弹窗，直接调用 Koda 的 `openComposerWithContext({ kind: 'memo', date, timestamp, text, notePath })`：
  - 桌面端在主区域打开一个新的空白标签页并聚焦输入框，memo 作为上方参考卡片挂载。
  - 手机与 iPad 在空白新对话界面挂载参考卡片并聚焦输入框；若当前已有未发送草稿，由 Koda 保护原草稿。
  - 不会自动发出消息；用户可以在 Koda 里自由选模型、使用 `@` 引用、` /` 命令或补充指令后再手动发送。
  - 发送时若带有 `notePath`，Koda 会把本次对话记在该日记的「与此相关」里。
- 如果在打开前或调用时 Koda 不可用或抛错，保留当前 memo 列表界面，并通过翻译后的 Notice 提示不可用或附带原始错误详情的失败原因。

## 实现要点

### 与 Koda 的接口

`src/myclaudian-bridge.ts` 负责跨端识别与移交：
- 桌面端依次检查插件 `koda` 与 `myclaudian`，移动端（`Platform.isMobile`）依次检查 `koda`、`myclaudian-remote` 与 `myclaudian`，校验启用状态及 `openComposerWithContext` 方法是否存在。
- `openMemoInMyClaudian(app, seed)` 组装 `{ kind: 'memo', date, timestamp, text, ...(notePath ? { notePath } : {}) }` 并调用 `openComposerWithContext`，捕获异常后调用 `notice(t('myclaudian.sendError', { error }))`。

### 设置项与国际化

- 保留 `sendToMyClaudianEnabled: boolean`（默认 `false`，不在设置面板渲染）。
- 四种语言（`en`、`zh`、`zh-TW`、`ja`）仅保留菜单标题 `capture.menuSendToMyClaudian` 与两条错误提示 `myclaudian.unavailable`、`myclaudian.sendError`。

## 历史

- 0.2.x 早期曾内置独立对话侧栏（`chat-pane.ts` / `chat-runtime.ts` / `chat-store.ts`），后改为 Spark Memo 自己弹中间窗口并配 `SendToMyClaudianModal` + `mention-suggest.ts` 调用 `sendFromPlugin`。
- 现已移除 `SendToMyClaudianModal` 与 `mention-suggest.ts`，改为直接移交给 Koda 统一输入框，消除无法选择模型和输入体验割裂的问题；旧遗留目录 `.spark-memo/chats/` 仍由用户自行清理。
