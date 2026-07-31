# Contributing

感谢你帮助改进 Douyin Hot Extension。

## 开发约定

1. 从单一问题创建分支，避免在同一次改动中混入无关重构。
2. 不要提交真实 App ID、App Secret、Base Token、Table ID、账号 sec_uid、Chrome 用户数据或本机绝对路径。
3. 抖音页面提取逻辑变化时，请同时补充或更新测试夹具。
4. 共享配置规则应放在 `config.js`，不要在 popup、options 和 background 中各复制一份。
5. 新增外部连接时必须说明数据流、默认关闭，并尽量使用 Chrome 可选权限。

## 本地检查

```powershell
npm run validate
```

提交 Pull Request 前，请确认：

- manifest 可以解析；
- 所有 JavaScript 文件通过语法检查；
- 测试全部通过；
- 敏感信息扫描没有命中；
- README 或相关文档已经反映行为变化。

## 报告问题

请附上 Chrome 版本、扩展版本、启用的采集模式、失败阶段和脱敏后的错误信息。不要在公开 Issue 中粘贴凭证、Cookie、完整飞书 URL 或个人账号标识。
