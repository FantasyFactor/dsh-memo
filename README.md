# dsh-memo

会话内的 Markdown 备忘，挂在右侧栏。

每条备忘是**会话工作目录**下的一个目录：

```
<会话工作目录>/.dsh/memo/
    <8 位 key>/
        index.md        正文（Markdown，纯文本即真源）
        meta.json       标题、状态、时间戳
        assets/         附件：图片、txt/csv/json、pdf、Office 文档
        history/        历史快照：index.3.20261126165521.md
```

设置不在工作目录里：它是**全局**的，存在 `$DSH_HOME/memo-settings.json`（因为设置页没有会话上下文）。

没有数据库、没有内存状态：文件就是唯一的真相。你可以直接用编辑器改 `index.md`，也可以在 git 里查看历史；agent 同样能读这些文件。

## 功能

- **列表**：标题、摘要、状态、时间；支持**搜索**（标题+正文）、**按状态筛选**、**排序**（最近更新 / 创建时间 / 标题）。
- **标题**：默认取正文**第一行的前 10 个字**；在详情页顶部的输入框里可以改成任意标题，清空就回到自动取的那个。
- **编辑 / 预览**：`预览` 切渲染视图；按设置自动保存（停止输入若干毫秒），关闭自动保存时出现「保存」按钮。
- **贴图 / 附件**：编辑区 `Ctrl+V` 粘贴截图，或把文件**拖进编辑区**。图片插入 `![](assets/xxx.png)`（粘贴按光标位置，拖入追加到末尾）；文档插入 `[文件名](assets/xxx.xlsx)`。
- **状态标签**：**下拉框直接选** `记录 / 待办 / 执行中 / 完成`（不再点击循环）。
- **执行**：二次确认后，把「标题 + 正文全文 + 附件清单（相对路径）」作为一条用户消息发进当前会话，随后状态自动变为**执行中**；完成由你手动选。执行与删除收在 **⋯ 操作菜单**里（列表每行、详情页各有一个），删除仍需二次确认。
- **版本对比 / 恢复**：详情页状态标签右边的下拉框可选某个备份版本，选中后正文区变成**逐行差异视图**（`+` 新增 / `−` 删除），此时「预览/编辑」按钮变成**恢复**。点恢复会把该备份写回正文，并且**先把当前版本另存为一个新备份**——所以恢复本身也能回退。
- **设置位置**：DSH 设置 › **备忘**（独立页签）。三项：自动保存开关、自动保存间隔、历史备份条数。改完即时生效，备忘面板底部的提示会跟着变。
- **附件白名单**：图片（png/jpg/jpeg/webp/gif/bmp）、文本（txt/md/csv/json/log/yaml）、文档（pdf/xlsx/xls/docx/doc/pptx/ppt），单文件 ≤10 MB、单条 ≤32 个。**脚本类一律拒绝**。

## 安装 / 卸载

从 GitHub 安装：

```powershell
dsh plugin --profile web add git+https://github.com/FantasyFactor/dsh-memo.git
dsh plugin --profile web remove dsh-memo
```

装好后**重启 profile**（重新执行 `dsh web`）才会装载——它是 profile 组合里的一行，不是运行时热加载。

本地开发时也可以直接指向工作副本（路径按你 clone 下来的位置填）：

```powershell
dsh plugin --profile web add link:<你本地的 dsh-memo 目录>
```

改**客户端**（client.js）后刷新页面即可；改**宿主半**（index.js）需要重启 profile。

## 打开

右侧栏 → 顶部「+」或引导页里的 **备忘** 卡片。一个会话一个面板实例。

## 接口

宿主只暴露两个路由，都要求通过 harness 的连接信任校验（`connection.requestRejection`，返回 401/403 就拒绝；**没有 connection 服务时直接 403，fail-closed**）：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/dsh-memo/api?sessionId=…&op=list\|get` | 读列表 / 单条 |
| POST | `/dsh-memo/api` | `create` `save` `status` `setTitle` `delete` `upload` `removeAsset` `send` `getSettings` `saveSettings` `history` `restore` |
| GET | `/dsh-memo/asset?sessionId=…&key=…&name=assets/…` | 取附件（非图片强制 `attachment` 下载） |

## 安全边界

- 路径只落在 `<cwd>/.dsh/memo/<key>/` 内；`key` 必须匹配 `^[a-z0-9]{8}$`，附件名取 `basename`、拒绝 `.` 开头与路径分隔符，落盘前再校验解析结果仍在 `assets/` 内。
- 写文件用 `0o600`，且是「临时文件 + rename」原子替换。
- 不发任何出站请求；宿主半没有 `child_process` / `eval`。
- 发消息的 `source` 声明为 `{ kind: 'plugin:dsh-memo', form: 'notice' }`，会话里能看出这是插件注入的。

## 开发

```powershell
npm test         # 94 条断言：建/存/列/传附件/取附件/发送/改状态/删除 + 信任门 401
                 #   + 同名附件不覆盖 + meta.json 损坏与 assets 被占用的容错 + 越权守卫
                 #   + 备份列表/读取/恢复（含恢复可再回退）+ 无改动保存不动 updatedAt
npm run verify   # 56 项预检：manifest 规则 + 真正执行一次客户端注册 + 宿主导出 + 主题 token 对表
```

`verify` 做四件事，都是照 harness 自己的规则来的：

1. **manifest**：`exports["./client"]` 必须解析到真实文件、`dsh.client.platform` 必须是字符串、`inject` 必须是字符串数组、`immediately` 必须缺省或布尔、patch 只 insert 一行且 id 唯一。任一条不满足，面板会**静默不出现**，所以先在这里拦。
2. **注册**：以 harness 模块加载器的入口形状（`window.__ModuleLoader__.load({ id, factory })`）求值客户端模块，用录制用的 ctx 跑一遍 `apply()`，断言注册了 1 个 tab 类型 + 3 个槽位（tab body / tab title / 设置页签），且各自的 `key` 或 `id` 与类型 id 一致。
3. **宿主导出**：`name` / `inject`（含 `webServer`、`sessions`）/ `apply`。
4. **主题 token**（可选）：把 `DSH_THEME_CSS` 指向一个 harness 检出里的 `ui-theme/src/styles`，就会逐个核对面板引用的 `--dsw-*` 是否真有定义——拼错一个，另一套主题下会静默失效。不设就跳过这一项，预检因此在任何机器上都能跑。

它**不渲染 React、不截图**，所以不能替代肉眼看面板。

## 已知限制

- **`.dsh/` 在工作目录里，会进 git**。如果你不想让备忘进版本库，把 `.dsh/` 加进 `.gitignore`；反过来，想让团队共享纪要就直接提交它。
- 历史只**备份**，回看与恢复在面板内完成（版本下拉 → 差异 → 恢复）；文件本身仍可直接打开 `history/` 里的 md 复制内容。
- 选中哪条备忘不会跟随刷新保留（重开面板回到列表）。
- 单条备忘不做版本历史压缩：开启备份且编辑频繁时，`history/` 会按条数上限滚动。
- 正文上限 40 万字符；「执行」会把正文**整段**发进上下文，超过 4000 字时确认框会提示字数。