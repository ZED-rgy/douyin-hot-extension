# Architecture

## Runtime modules

### Configuration module

`config.js` exposes one shared interface for defaults, normalization and validation. Popup、options 和 background 都通过这个接口理解配置，避免相同规则分散在多个调用方。

### Collection module

`background.js` 是运行时编排模块，内部包含四组实现：

1. Chrome 标签页与脚本执行；
2. 三种抖音采集流程；
3. 数据规范化与字段映射；
4. 飞书鉴权、记录读取和批量写入。

它对 UI 的外部接口是少量 runtime message：

| Message | 行为 |
| --- | --- |
| `RUN_NOW` | 启动一次采集 |
| `SAVE_CONFIG` | 规范化并保存配置，重设闹钟 |
| `GET_HEALTH` | 返回配置校验结果 |
| `TEST_FEISHU` | 鉴权并读取目标表字段 |
| `SETUP_ALARM` | 根据当前配置重设每日任务 |

运行状态通过 `chrome.storage.local.hotStatus` 暴露给 popup。停止操作把状态改为非 `running` 并关闭专用采集标签页；长循环会在关键词、账号、搜索和详情层级检查状态。

### Page interceptor

`interceptor.js` 在 creator.douyin.com 的 MAIN world 中运行。它包装页面的 `fetch` 和 `XMLHttpRequest`，只捕获包含 `itemQuery` 的响应，并写入页面内存中的 `window.__DOUYIN_HOT_CAPTURED__`。后台模块通过 `chrome.scripting.executeScript` 读取这些结果。

### Local dashboard adapter

`dashboard.js` 位于可选外部集成的 seam。它隐藏了心跳、运行日志和 App Secret 读取的具体请求。默认实现指向本机 `127.0.0.1:8765`，配置默认关闭，Chrome 权限也在用户启用时才申请。

## Data flow

1. 用户在 popup 或 options 保存配置。
2. `config.js` 规范化输入并由 background 保存。
3. background 创建非活动标签页，按启用模式导航到抖音页面。
4. 页面提取结果被规范化为统一作品对象。
5. background 读取飞书已有记录和字段定义。
6. 作品按 URL 去重，字段按目标表实际类型转换。
7. 新作品批量创建，已有作品批量更新。
8. popup 从本地状态存储渲染进度与结果。

## Change guidance

- 配置语义变化：修改 `config.js` 及其测试。
- 抖音 DOM 变化：优先修改对应的页面提取函数及测试夹具。
- 飞书字段变化：保持 `toFeishuFields` 生成候选字段，让 `adaptFields` 根据真实字段定义过滤。
- 新增外部系统：在独立 adapter 中实现，并保持默认关闭或明确授权。
