# 对话记忆与巡检

## 记忆如何更新

复用原有记忆提取调用。模型输出的 ref 对应本轮编号，程序按发言人和消息内容复核。未标号、媒体摘要、群聊和无法核对的偏好不作为新的个人偏好依据。这里只处理可识别的中文偏好及支持或反对的观点，复杂事实仍需核实。

- 例子为「我喜欢喝奶茶」和「我现在不喜欢奶茶了」。明确更正后，旧值移出当前事实列表，留在本地版本记录。
- 说法相反但未明确更正时，先搁置并等待另一条依据。重复读取同一消息不算新依据。
- 自身偏好需要两条不同的我方表述。这是对话风格线索，不能证明真实经历。历史数据按需兼容，不批量重写。
- 每个范围保留最近 24 条修订、24 条待判断项及 160 条防重记录。停用前如需回退，请先备份本地状态。

## 可选配置

巡检在专用浏览器运行时每五分钟检查。通过 DOUYIN_WATCHDOG=off 可停用。使用现有 state/watchdog/agent-alert-config.json 时保留自己的 automationTaskId，设置 quiet 为 true、minSeverity 为 critical、maxPerHour 为 1、maxPerDay 为 3。该限额仅控制告警投递，宿主定时任务单独配置。

使用已有 wiki-injection.json 的 wikiRoot、modulePath 和 enabled，在同一文件中开启 localLearning 可改用有限的本地标签及梗检索。仅公开报告进入 learning/public.json 和学习笔记，单聊标签按会话分开保存在 learning/private。不得提交这些运行文件。关闭 localLearning 会恢复原 Wiki 桥接行为。

## 离线验证

运行 node --test tests/memory-revision.test.mjs tests/quality-local.test.mjs tests/watchdog-quiet.test.mjs 。使用模拟来源，不会发送消息。
