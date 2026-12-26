/**
 * Optional Chinese UI layer (Settings → Appearance → Language).
 *
 * Faro currently keeps its UI copy inline in React components rather than in
 * locale files. Keeping the translation at the DOM boundary lets it
 * cover existing dialogs and future components without changing connection
 * or transfer behaviour. Technical values (paths, commands and host names)
 * are deliberately left untouched.
 */
const ZH: Record<string, string> = {
  Settings: "设置",
  File: "文件",
  Edit: "编辑",
  View: "视图",
  Help: "帮助",
  Appearance: "外观",
  Transfers: "传输",
  "File panes": "文件面板",
  Terminal: "终端",
  Keyboard: "键盘",
  Connections: "连接",
  "Folder Sync": "文件夹同步",
  "Agent Bridge": "智能代理桥接",
  Backup: "备份",
  About: "关于",
  Mode: "模式",
  Light: "浅色",
  Dark: "深色",
  "Accent color": "强调色",
  "Color palette": "配色方案",
  "Theme default": "默认主题",
  Custom: "自定义",
  Browse: "浏览…",
  Reset: "重置",
  Done: "完成",
  "Not connected": "未连接",
  Editing: "正在编辑",
  Notifications: "通知",
  Clear: "清除",
  "No notifications yet": "暂无通知",
  Sync: "同步",
  Bridge: "桥接",
  Console: "控制台",
  Split: "分栏",
  "Clear finished": "清除已完成",
  Pause: "暂停",
  Resume: "继续",
  Retry: "重试",
  Cancel: "取消",
  Minimize: "最小化",
  Maximize: "最大化",
  Close: "关闭",
  "When the destination already exists": "目标已存在时",
  "Delta sync (send only changed blocks)": "增量同步（仅发送变化的数据块）",
  Overwrite: "覆盖",
  Skip: "跳过",
  Rename: "重命名",
  "Ask before overwriting": "覆盖前询问",
  "Open the transfer panel automatically": "自动打开传输面板",
  "Concurrent transfers": "并行传输数",
  "Bandwidth limit": "带宽限制",
  "Download folder": "下载文件夹",
  "System Downloads": "系统下载目录",
  "Show hidden files": "显示隐藏文件",
  "Default sort": "默认排序",
  Name: "名称",
  Size: "大小",
  Modified: "修改时间",
  Asc: "升序",
  Desc: "降序",
  Details: "详细信息",
  List: "列表",
  Grid: "网格",
  Comfortable: "舒适",
  Compact: "紧凑",
  "Browser layout": "浏览器布局",
  Single: "单栏",
  "Remote image previews": "远程图片预览",
  "Default editor": "默认编辑器",
  "OS default app": "系统默认应用",
  "Font size": "字体大小",
  "Font family": "字体",
  Theme: "主题",
  Scrollback: "回滚行数",
  "Copy on select": "选中即复制",
  "Inline suggestions": "行内建议",
  "Default port for new profiles": "新连接默认端口",
  "Restore last session": "恢复上次会话",
  "When Faro starts, reconnect the server you were using if it was still connected when you quit.":
    "启动 Faro 时，如果退出时仍连接着正在使用的服务器，则重新连接它。",
  "Quit Faro?": "退出 Faro？",
  "Quit anyway": "仍然退出",
  "Allow all — no prompts": "全部允许，不再询问",
  "Auto-approve read-only operations": "自动批准只读操作",
  "Auto-approve safe shell commands": "自动批准安全 Shell 命令",
  "Settings persist locally.": "设置会保存在本地。",
  "Changes save automatically.": "更改会自动保存。",
  "Light theme": "浅色主题",
  "Dark theme": "深色主题",
  "Used while your OS is in light mode.": "系统处于浅色模式时使用。",
  "Used while your OS is in dark mode.": "系统处于深色模式时使用。",
  "Reset to 100%": "重置为 100%",
  "Changed from the default": "已更改默认值",
  "Limit bandwidth": "限制带宽",
  Limit: "上限",
  Storage: "存储",
  "Image thumbnails": "图片缩略图",
  "Transfer resume data": "传输续传数据",
  "Leftover edit copies": "残留的编辑副本",
  "Clearing…": "正在清除…",
  Empty: "空",
  "Theme not found": "找不到主题",
  "Change theme in Settings…": "在设置中更改主题…",
  "Thumbnails cleared": "缩略图已清除",
  "Resume data cleared": "续传数据已清除",
  "Edit copies cleared": "编辑副本已清除",
  "Space Faro uses for things it can rebuild. Clearing never touches your files or settings.":
    "Faro 用于可重建内容的空间。清除不会影响你的文件或设置。",
  "Previews of remote images. They're fetched again the next time you view the folder.":
    "远程图片的预览。下次查看该文件夹时会重新获取。",
  "Partial downloads that let paused or failed transfers continue. Clearing cancels those transfers; running ones are left alone.":
    "用于继续已暂停或失败传输的部分下载。清除会取消这些传输；正在进行的传输不受影响。",
  "Local copies from edit-in-place sessions that are no longer open.":
    "已关闭的就地编辑会话留下的本地副本。",
  "Local files": "本地文件",
  "Keep rail expanded": "保持侧栏展开",
  "Collapse rail": "收起侧栏",
  "Add your first server": "添加第一台服务器",
  "New connection": "新建连接",
  "New Connection": "新建连接",
  "Import connections": "导入连接",
  "Import connections…": "导入连接…",
  Connect: "连接",
  "Switch to": "切换到",
  "Connect & open shell": "连接并打开 Shell",
  "Open shell": "打开 Shell",
  "Open Shell": "打开 Shell",
  "Properties / Edit…": "属性 / 编辑…",
  "Edit…": "编辑…",
  "Test connection…": "测试连接…",
  "Share": "分享",
  "Organize": "整理",
  "More": "更多",
  "Delete…": "删除…",
  "Duplicate…": "复制…",
  "Connect on startup": "启动时连接",
  "Don't connect on startup": "启动时不连接",
  "Turn on Agent Bridge": "开启智能代理桥接",
  "Turn off Agent Bridge": "关闭智能代理桥接",
  "Server view": "服务器视图",
  "Reconnect": "重新连接",
  "Log in with": "登录方式",
  "Cloudflare sign-in": "Cloudflare 登录",
  "Your own key or password": "你自己的密钥或密码",
  "Your Access login is the key.": "你的 Access 登录即是密钥。",
  "Cloudflare only carries the connection.": "Cloudflare 只负责传送连接。",
  "Not with a service token": "不能与服务令牌一起使用",
  "TCP forwards": "TCP 转发",
  "Run again": "再次运行",
  "not reached": "未到达",
  "Check the server": "检查服务器",
  "Open files": "打开文件",
  "Sign in to Cloudflare": "登录 Cloudflare",
  "Trust & connect": "信任并连接",
  "Try again": "重试",
  "Edit details": "编辑详情",
  "Use a key or password instead": "改用密钥或密码",
  "Copy note for your admin": "复制给管理员的说明",
  "Server setup guide": "服务器设置指南",
  "Ask the server's admin to let you in": "请服务器管理员允许你登录",
  "New group…": "新建分组…",
  "Rename group…": "重命名分组…",
  "Move to ": "移动到 ",
  Disconnect: "断开连接",
  Delete: "删除",
  "Disable auto-connect": "禁用启动时自动连接",
  "Auto-connect on startup": "启动时自动连接",
  "Enable Agent Bridge": "启用智能代理桥接",
  "Disable Agent Bridge": "禁用智能代理桥接",
  "Open bridge panel": "打开桥接面板",
  "Start bridge": "启动桥接",
  "Stop bridge": "停止桥接",
  "Disable agent access": "禁用代理访问",
  running: "运行中",
  "Live console": "实时控制台",
  "On — AI access available": "开启 — AI 访问可用",
  "Off — nothing exposed": "关闭 — 未暴露任何内容",
  "Off means no token and no localhost server exist — nothing is exposed. Turn it on only when you want AI help; even then, each connection stays private until you grant it access below.": "关闭时不会创建令牌或本地主机服务，不会暴露任何内容。仅在需要 AI 帮助时开启；即使开启，每个连接在你授予访问权限前仍保持私密。",
  "Let a local AI agent (Claude Code, Cursor…) operate on your connected servers through Faro — run commands, browse, read, search and transfer files, with no agent install on the server and no credentials shared. Faro brokers its authenticated session over a localhost endpoint and asks you to approve each request (unless you relax that below).": "让本地 AI 代理（Claude Code、Cursor 等）通过 Faro 操作已连接的服务器：运行命令、浏览、读取、搜索和传输文件，无需在服务器上安装代理，也不会共享凭据。Faro 通过本地主机端点代理已认证的会话，并要求你批准每个请求（除非你在下方放宽限制）。",
  Stop: "停止",
  Hide: "隐藏",
  Reveal: "显示",
  active: "活动",
  "Connect to a server first, then grant the agent access to it here. Each connection gets its own toggle — bridge as many at once as you like.": "请先连接服务器，然后在此处授予代理访问权限。每个连接都有独立开关，可同时桥接任意数量的连接。",
  "Full machine — the agent can run commands here.": "完整机器 — 代理可以在此运行命令。",
  "File ops only — exec needs an SSH or Faro Agent session.": "仅文件操作 — 执行命令需要 SSH 或 Faro Agent 会话。",
  "By default Faro asks before every agent request. Loosen that here — applies to all enabled sessions.": "默认情况下，Faro 会在每个代理请求前询问。可在此放宽限制 — 对所有已启用的会话生效。",
  "Approve every agent request (commands, reads, transfers) automatically. Most permissive.": "自动批准所有代理请求（命令、读取和传输）。权限最宽松。",
  "The agent can run anything on enabled sessions without confirmation.": "代理可以在已启用的会话中执行任何操作，无需确认。",
  "When a command runs sudo, Faro types this connection's login password to answer the prompt — over a private pseudo-terminal, and only when sudo actually asks (a passwordless server never receives it). Password-auth connections only; key/agent logins have no password to reuse. The command still needs approval above.": "当命令运行 sudo 时，Faro 会通过私有伪终端输入此连接的登录密码来回答提示，仅在 sudo 实际询问时执行（无需密码的服务器不会收到密码）。仅适用于密码认证连接；密钥或代理登录没有可复用的密码。命令仍需通过上方的批准设置。",
  "Faro will send your login password to": "Faro 会将你的登录密码发送给",
  "for approved commands. It's never stored in or shown to the agent.": "用于已批准的命令。密码不会存储或显示给代理。",
  "Recommended.": "推荐。",
  "Add Faro as an MCP server in Claude Code, Cursor or any MCP-compatible agent. The agent talks directly to Faro over a local endpoint — no big skill text to paste, and it auto-discovers the tools.": "将 Faro 添加为 Claude Code、Cursor 或任何兼容 MCP 的代理中的 MCP 服务器。代理通过本地端点直接与 Faro 通信，无需粘贴大段技能文本，并会自动发现工具。",
  "Add to Claude Code automatically": "自动添加到 Claude Code",
  "Fallback: paste a skill (no MCP support)": "备用方案：粘贴技能（不支持 MCP）",
  "If your agent doesn't support MCP, paste one of these skills instead. The read-only skill is safest and least likely to be flagged; the admin skill also allows diagnostic commands on SSH servers.": "如果你的代理不支持 MCP，请改为粘贴以下技能之一。只读技能最安全，也最不容易触发拦截；管理员技能还允许在 SSH 服务器上运行诊断命令。",
  "Start the bridge and grant access to a session to enable this.": "启动桥接并授予某个会话访问权限后即可启用此功能。",
  "Fleet Skills": "批量技能",
  "Named, parameterized, multi-step workflows the AI can compose and run across many servers. Approve AI proposals, author your own, dry-run, then run — with a per-target result summary.": "可命名、可参数化的多步骤工作流，AI 可以组合并在多台服务器上运行。批准 AI 提案、创建自己的工作流、试运行后再执行，并查看每个目标的结果摘要。",
  "Open Skills": "打开技能",
  "Agent Bridge is off — no token or localhost server exists.": "智能代理桥接已关闭 — 不存在令牌或本地主机服务。",
  "Bound to 127.0.0.1 only · token required · per-session opt-in ·": "仅绑定到 127.0.0.1 · 需要令牌 · 每个会话单独启用 ·",
  "auto-approving all requests": "自动批准所有请求",
  "auto-approving some requests": "自动批准部分请求",
  "you approve every request": "你批准每个请求",
  Copy: "复制",
  Copied: "已复制",
  Add: "添加",
  "Named,": "命名的，",
  "pre-approved": "预批准",
  "commands the agent runs by name with no prompt — it can't change the command, only run it. (": "代理按名称运行的预批准命令，无需提示 — 不能修改命令，只能运行它。（",
  "No saved commands yet. Add one the agent can run by name.": "暂无已保存的命令。添加一个让代理按名称运行。",
  "What the agent has done — newest first (kept in memory, last 200).": "代理执行记录 — 最新在前（保存在内存中，最多 200 条）。",
  "Nothing yet. Approved commands, reads, transfers and denials show up here.": "暂无记录。已批准的命令、读取、传输和拒绝操作会显示在这里。",
  "Search servers": "搜索服务器",
  "Search servers · /": "搜索服务器 · /",
  "Search servers  ·  /": "搜索服务器 · /",
  "Search servers…": "搜索服务器…",
  Connected: "已连接",
  bridged: "已桥接",
  "Group name": "分组名称",
  "Remove from group": "从分组移除",
  "Ungroup servers": "取消服务器分组",
  "Expand group": "展开分组",
  "Collapse group": "折叠分组",
  "Local": "本地",
  "Sync folders": "同步文件夹",
  "Synchronized browsing": "同步浏览",
  "Sync browse": "同步浏览",
  Synced: "已同步",
  "Synchronized browsing is on — click to browse each pane independently": "同步浏览已开启 — 点击后两个面板各自独立浏览",
  "Synchronized browsing — keep both panes on the same relative folder": "同步浏览 — 让两个面板停留在相同的相对文件夹",
  "Re-base synchronized browsing": "重设同步浏览的基准",
  "Use these folders as the synchronized base": "以当前打开的文件夹作为同步基准",
  "No matching folder": "没有对应文件夹",
  "Can't open the matching folder": "无法打开对应文件夹",
  "Connection dropped": "连接已断开",
  "Can't mirror that folder": "无法镜像该文件夹",
  "Synchronized base updated": "已更新同步基准",
  "The local pane has no folder at that relative path, so it stayed put.": "本地面板没有该相对路径的文件夹，因此保持原位。",
  "The remote pane has no folder at that relative path, so it stayed put.": "远程面板没有该相对路径的文件夹，因此保持原位。",
  "The local pane can't list that folder (permission denied), so it stayed put.": "本地面板无权列出该文件夹，因此保持原位。",
  "The remote pane can't list that folder (permission denied), so it stayed put.": "远程面板无权列出该文件夹，因此保持原位。",
  "The local pane couldn't be reached, so it stayed put.": "无法访问本地面板，因此保持原位。",
  "The remote pane couldn't be reached, so it stayed put.": "无法访问远程面板，因此保持原位。",
  "The local pane couldn't list that folder, so it stayed put.": "本地面板无法列出该文件夹，因此保持原位。",
  "The remote pane couldn't list that folder, so it stayed put.": "远程面板无法列出该文件夹，因此保持原位。",
  "That path doesn't share a relative structure with the synchronized base, so the other pane stayed put.": "该路径与同步基准没有共同的相对结构，因此另一面板保持原位。",
  "Both panes now mirror relative folders from the directories that are open.": "两个面板现在从当前打开的目录镜像相对文件夹。",
  "Directory Diff": "目录比较",
  Compare: "比较",
  Rerun: "重新运行",
  Search: "搜索",
  "Show more": "显示更多",
  "Show less": "收起",
  Filter: "筛选",
  "Filter connections": "筛选连接",
  "Select all shown": "全选显示的项",
  "No matches": "没有匹配项",
  "Copy all": "全部复制",
  "All copies": "全部复制项",
  "Choose…": "选择…",
  "Close help": "关闭帮助",
  "Terminal font": "终端字体",
  "Sort by": "排序方式",
  "Search failed": "搜索失败",
  "No matches.": "没有匹配项。",
  "Files:": "文件：",
  Path: "路径",
  "Reveal in browser": "在文件浏览器中显示",
  "Open in editor": "在编辑器中打开",
  "Copy path": "复制路径",
  Cut: "剪切",
  Paste: "粘贴",
  "Copy as text": "复制为文本",
  "Copy selected files": "复制所选文件",
  "Cut selected files": "剪切所选文件",
  "Paste files here": "在此粘贴文件",
  "Delete this file?": "删除此文件？",
  "Delete this folder?": "删除此文件夹？",
  "Copy read-only skill": "复制只读技能",
  "Copy admin skill": "复制管理员技能",
  Refresh: "刷新",
  "Clear history": "清除历史",
  History: "历史记录",
  "Saved commands": "已保存命令",
  Command: "命令",
  "Description (optional)": "描述（可选）",
  "Description": "描述",
  "Edit connection": "编辑连接",
  "Icon (optional)": "图标（可选）",
  "Group (optional)": "分组（可选）",
  Host: "主机",
  "Host / IP": "主机 / IP",
  Port: "端口",
  Username: "用户名",
  Password: "密码",
  Auth: "认证",
  "Key path": "密钥路径",
  "Passphrase (optional)": "密码短语（可选）",
  "Key file path": "密钥文件路径",
  "Private key": "私钥",
  "Generate key": "生成密钥",
  "Generate strong password": "生成强密码",
  "Public key": "公钥",
  "Public key copied": "公钥已复制",
  "Password authentication": "密码认证",
  "Key authentication": "密钥认证",
  "Import from PuTTY, OpenSSH, FileZilla…": "从 PuTTY、OpenSSH、FileZilla 导入…",
  "OpenSSH config": "OpenSSH 配置",
  FileZilla: "FileZilla",
  PuTTY: "PuTTY",
  Scan: "扫描",
  "Re-scan": "重新扫描",
  "File path": "文件路径",
  "Source (registry)": "来源（注册表）",
  "New machine paired": "新设备已配对",
  Pair: "配对",
  Pairing: "正在配对",
  "Pairing…": "正在配对…",
  "Scan local network": "扫描本地网络",
  "Rescan network": "重新扫描网络",
  "No machines found.": "未找到设备。",
  Provider: "服务商",
  URL: "URL",
  Token: "令牌",
  "Server URL": "服务器 URL",
  "Server access": "服务器访问",
  "Local endpoint": "本地端点",
  Apply: "应用",
  "Fixed across launches": "重启后保持不变",
  "Agent Bridge port": "智能代理桥接端口",
  "Agent Bridge port unavailable": "智能代理桥接端口不可用",
  "Agent Bridge moved to the new port": "智能代理桥接已切换到新端口",
  "Port saved": "端口已保存",
  "Couldn't change the Agent Bridge port": "无法更改智能代理桥接端口",
  "Invalid port": "端口无效",
  "Pick a whole number between 1024 and 65535.": "请输入 1024 到 65535 之间的整数。",
  "Generate a new token": "生成新令牌",
  "Generate a new token?": "生成新令牌？",
  "Agents you registered with the current token stop working until you register the MCP again. faro-cli picks up the new token on its own.":
    "使用当前令牌注册的代理将停止工作，直到你重新注册 MCP。faro-cli 会自动使用新令牌。",
  Generate: "生成",
  "New token generated": "已生成新令牌",
  "Saved agent configs need the new token: register the MCP again.": "已保存的代理配置需要新令牌：请重新注册 MCP。",
  "Couldn't generate a new token": "无法生成新令牌",
  "Allow all": "全部允许",
  "Auto-approve": "自动批准",
  "Privileged commands (sudo)": "特权命令（sudo）",
  "Answer sudo prompts with my password": "使用我的密码回答 sudo 提示",
  "Connect your AI agent": "连接你的 AI 代理",
  Recommended: "推荐",
  "MCP registered": "MCP 已注册",
  "Couldn't register MCP": "MCP 注册失败",
  "Couldn't start the scan": "无法开始扫描",
  "Delete failed": "删除失败",
  "Save failed": "保存失败",
  "Couldn't open editor": "无法打开编辑器",
  "Couldn't start disk usage scan": "无法开始磁盘占用扫描",
  "Couldn't update saved password": "无法更新已保存的密码",
  "Couldn't start Agent Bridge": "无法启动智能代理桥接",
  "Couldn't stop Agent Bridge": "无法停止智能代理桥接",
  "Couldn't update Agent Bridge": "无法更新智能代理桥接",
  "Couldn't update agent access": "无法更新代理访问权限",
  "Couldn't update auto-approve policy": "无法更新自动批准策略",
  "Couldn't save command": "无法保存命令",
  "Couldn't delete command": "无法删除命令",
  "CLI check failed": "CLI 检查失败",
  "faro-cli updated": "faro-cli 已更新",
  "faro-cli update failed": "faro-cli 更新失败",
  "Couldn't change setting": "无法更改设置",
  "Couldn't start the diff": "无法开始比较",
  "Couldn't export console": "无法导出控制台",
  "Couldn't read PATH status": "无法读取 PATH 状态",
  "Add to PATH failed": "加入 PATH 失败",
  "Remove from PATH failed": "从 PATH 移除失败",
  "Couldn't start the search": "无法开始搜索",
  "Couldn't save edit": "无法保存编辑",
  "Copy failed": "复制失败",
  "Couldn't save skill": "无法保存技能",
  "Couldn't delete skill": "无法删除技能",
  "Couldn't approve skill": "无法批准技能",
  "Dry-run failed": "试运行失败",
  "Skill run failed": "技能运行失败",
  "Couldn't open file": "无法打开文件",
  "No targets picked": "未选择目标",
  "Key generation failed": "密钥生成失败",
  "Scan failed": "扫描失败",
  "Pairing failed": "配对失败",
  "Remote control unavailable": "远程控制不可用",
  "Remote control": "远程控制",
  "AI agents": "AI 智能代理",
  "Start options": "启动选项",
  "No extra options": "无额外选项",
  "Not installed on this computer.": "此电脑上未安装。",
  "Customize shortcuts": "自定义快捷键",
  "Open Cloudflare settings": "打开 Cloudflare 设置",
  "Open download folder settings": "打开下载文件夹设置",
  "Settings → Remote control": "设置 → 远程控制",
  "Settings › Cloudflare": "设置 › Cloudflare",
  "Pop out failed": "弹出窗口失败",
  "Transfer failed": "传输失败",
  "Copy details": "复制详情",
  Errors: "错误",
  Error: "错误",
  "No errors": "没有错误",
  "Show errors": "显示错误",
  "Unexpected error": "意外错误",
  "Unhandled error in the background": "后台出现未处理的错误",
  "The rest of Faro still works. Try again reloads just this part.": "Faro 的其他部分仍可使用。重试只会重新加载这一部分。",
  "Don't show again for this server": "此服务器不再显示",
  "Couldn't check faro-cli": "无法检查 faro-cli",
  "Couldn't update faro-cli": "无法更新 faro-cli",
  "Update download failed": "更新下载失败",
  "Couldn't restart": "无法重启",
  "Couldn't save snippet": "无法保存代码片段",
  "Couldn't delete snippet": "无法删除代码片段",
  "Couldn't save sync pair": "无法保存同步对",
  "Couldn't remove sync pair": "无法移除同步对",
  "Couldn't update sync pair": "无法更新同步对",
  "Couldn't start sync": "无法开始同步",
  "Authentication failed": "认证失败",
  "Reconnect or re-enter your credentials.": "重新连接或重新输入凭据。",
  "Permission denied": "权限被拒绝",
  "You don't have access to this path.": "你没有访问此路径的权限。",
  "Not found": "未找到",
  "It may have been moved or deleted.": "它可能已被移动或删除。",
  "Connection problem": "连接问题",
  "Check the connection and try again.": "检查连接后重试。",
  "Timed out": "请求超时",
  "The server took too long to respond.": "服务器响应时间过长。",
  "Not supported": "不支持",
  "This backend can't do that.": "此后端不支持该操作。",
  "Already exists": "已存在",
  "Choose a different name.": "请选择其他名称。",
  "Something went wrong": "发生错误",
  "No such file or directory": "文件或目录不存在",
  "Connection refused": "连接被拒绝",
  "Register MCP": "注册 MCP",
  "Weak password": "密码强度不足",
  "Passwords don't match": "两次密码不一致",
  "Create an encrypted backup": "创建加密备份",
  "Backup password": "备份密码",
  "Confirm password": "确认密码",
  "Save Faro backup": "保存 Faro 备份",
  "Choose a Faro backup": "选择 Faro 备份",
  "This backup contains": "此备份包含",
  "Backup created": "备份已创建",
  "Backup restored": "备份已恢复",
  "Backup failed": "备份失败",
  "Restore failed": "恢复失败",
  "Couldn't open backup": "无法打开备份",
  "You're on the latest version.": "当前已是最新版本。",
  "Enable desktop notifications": "启用桌面通知",
  "Only when Faro isn't focused": "仅在 Faro 未获得焦点时通知",
  "More info": "更多信息",
  "Pick a bubble icon": "选择图标",
  "Command palette": "命令面板",
  "Command palette…": "命令面板…",
  "New Connection…": "新建连接…",
  "Import Connections…": "导入连接…",
  "Open Settings": "打开设置",
  "Agent Bridge…": "智能代理桥接…",
  "Fleet Skills…": "批量技能…",
  "Snippets…": "代码片段…",
  "Toggle Agent console (live)": "切换代理控制台（实时）",
  "About Faro": "关于 Faro",
  "Reload Window": "重新加载窗口",
  "Reload window": "重新加载窗口",
  "Preferences…": "偏好设置…",
  Quit: "退出",
  "Toggle terminal": "切换终端",
  "Toggle transfer queue": "切换传输队列",
  "Transfer queue": "传输队列",
  "Switch to dark theme": "切换到深色主题",
  "Switch to light theme": "切换到浅色主题",
  "Keyboard shortcuts": "键盘快捷键",
  "GitHub repository": "GitHub 仓库",
  "Report an issue": "报告问题",
  "Report a bug": "报告错误",
  "Suggest a feature": "建议新功能",
  "Join the Discord": "加入 Discord",
  "Show log file": "显示日志文件",
  Connection: "连接",
  Snippets: "代码片段",
  "Theme: ": "主题：",
  "Connect: ": "连接：",
  "Insert snippet: ": "插入代码片段：",
  "FILE BROWSER": "文件浏览器",
  "Open / enter folder": "打开 / 进入文件夹",
  "Delete selection": "删除所选内容",
  "Up one folder": "上一级文件夹",
  "Select all": "全选",
  "Quick info (properties)": "快速信息（属性）",
  "No shortcuts match.": "没有匹配的快捷键。",
  "Same setting as the Agent Bridge panel — applies to every agent-enabled session and persists across restarts.": "与智能代理桥接面板相同的设置 — 对所有启用代理的会话生效，并在重启后保留。",
  "Type a command or search…": "输入命令或搜索…",
  Commands: "命令",
  "Search shortcuts…": "搜索快捷键…",
  "Enable keyboard shortcuts": "启用键盘快捷键",
  "Off: no shortcut does anything and menus show no keys. Your changes below are kept.":
    "关闭后所有快捷键都不起作用，菜单也不显示按键。下方的修改会保留。",
  "Lists and tabs": "列表和标签页",
  "Rename group": "重命名分组",
  "Collapse Server Rail": "收起服务器栏",
  "Expand Server Rail": "展开服务器栏",
  "Open Terminal in Focused Folder": "在当前文件夹打开终端",
  Unbound: "未绑定",
  "Reset to default": "恢复默认",
  "Reset every shortcut to its default": "将所有快捷键恢复为默认值",
  "Folder already exists": "文件夹已存在",
  "File already exists": "文件已存在",
  Existing: "现有",
  New: "新的",
  "Move up": "上移",
  "Move down": "下移",
  "Open terminal here": "在此处打开终端",
  "Change terminal to this folder": "将当前终端切换到此文件夹",
  "Follow terminal": "跟随终端",
  "Follow terminal paused — show an SSH shell on this server to resume": "跟随终端已暂停，切换到此服务器的 SSH 终端即可恢复",
  "Follow terminal is on — click to browse independently": "跟随终端已开启，点击可独立浏览",
  "Follow terminal — keep this folder and the active SSH shell in sync both ways": "跟随终端，让此文件夹与当前 SSH 终端双向同步目录",
  "Waiting for the shell to report its folder. Faro recognizes OSC 7 and user@host:/path prompts.": "正在等待终端报告当前目录。Faro 支持 OSC 7 和 user@host:/path 格式的提示符。",
  "Couldn't locate the server's home folder.": "无法找到服务器上的主目录。",
  "Couldn't resolve the folder on this server.": "无法解析此服务器上的文件夹路径。",
  "The terminal needs an absolute path without control characters.": "终端需要不含控制字符的绝对路径。",
  "Terminal unchanged. Switch to an empty shell prompt and try again.": "终端目录未更改。请切换到空白的命令提示符后重试。",
  "Couldn't open terminal": "无法打开终端",
  "This folder name can't be sent to the terminal.": "无法将此文件夹名称发送到终端。",
  "No servers": "暂无服务器",
  "One password-protected file with your connection profiles, their saved secrets (SSH passwords, cloud tokens, the AI API key), app settings, and sync pairs. Argon2id + AES-256-GCM — useless without the password, so store it somewhere safe.": "一个受密码保护的文件，包含连接配置、已保存的凭据（SSH 密码、云令牌和 AI API 密钥）、应用设置及同步对。采用 Argon2id + AES-256-GCM 加密，没有密码无法使用，请妥善保管。",
  "Export backup…": "导出备份…",
  "Exporting…": "正在导出…",
  "Restore from a backup": "从备份恢复",
  "Replaces this machine's profiles, settings, and saved secrets with the backup's. Takes effect after you restart Faro.": "使用备份中的配置、设置和已保存凭据替换本机数据。重启 Faro 后生效。",
  "Choose backup file…": "选择备份文件…",
  "Preview contents": "预览内容",
  "connection profile": "个连接配置",
  "saved credential": "个已保存凭据",
  "app settings + state": "应用设置和状态",
  "Restore & overwrite current data": "恢复并覆盖当前数据",
  "Restoring…": "正在恢复…",
  "A modern client for SFTP · FTP · S3 · Azure — plus the Agent Bridge.": "支持 SFTP、FTP、S3、Azure 以及智能代理桥接的现代客户端。",
  Updates: "更新",
  "Faro {version} is available.": "Faro {version} 可用。",
  "Downloading update": "正在下载更新",
  "Update downloaded — restart Faro to finish installing.": "更新已下载 — 重启 Faro 完成安装。",
  "Update check failed.": "检查更新失败。",
  "Download & install": "下载并安装",
  "Restart now": "立即重启",
  "Check for updates": "检查更新",
  "Release notes": "发行说明",
  "Desktop notifications": "桌面通知",
  "OS toasts for transfers finishing, folder-sync errors, and failed edit-in-place saves — so you see them when Faro is in the background.": "传输完成、文件夹同步出错或就地编辑保存失败时显示系统通知，即使 Faro 在后台运行也能看到。",
  "faro-cli on PATH": "PATH 中的 faro-cli",
  "Put the faro-cli command on your PATH so it works in any terminal. Per-user only — no admin required.": "将 faro-cli 命令加入 PATH，使其可在任意终端使用。仅对当前用户生效，无需管理员权限。",
  "faro-cli is on your PATH (managed by Faro).": "faro-cli 已在 PATH 中（由 Faro 管理）。",
  "faro-cli is already on your PATH.": "faro-cli 已在 PATH 中。",
  "faro-cli isn't installed yet.": "faro-cli 尚未安装。",
  "faro-cli isn't on your PATH.": "faro-cli 不在 PATH 中。",
  "Install it from the faro-cli tab first, then add it to your PATH here.": "请先在 faro-cli 标签页安装，然后在此处将其加入 PATH。",
  "Remove from PATH": "从 PATH 移除",
  "Add to PATH": "加入 PATH",
  "Keep folders in sync automatically": "自动保持文件夹同步",
  "Watch a local folder and mirror changes to (or from) a server in the background. Each pair runs on its own while Faro is open.": "在后台监视本地文件夹并将更改同步到服务器（或从服务器同步回来）。Faro 打开时每个同步对都会独立运行。",
  "New sync pair": "新建同步对",
  "No sync pairs yet. Create one to keep a folder mirrored to a server.": "暂无同步对。创建一个即可将文件夹与服务器保持同步。",
  "unknown server": "未知服务器",
  "on-demand": "按需",
  "Hydrates on open": "打开时下载",
  Syncing: "同步中",
  "in flight": "进行中",
  "Never synced": "从未同步",
  Paused: "已暂停",
  "Keyboard Shortcuts": "键盘快捷键",
  General: "常规",
  "Command Palette": "命令面板",
  "Move cursor": "移动光标",
  "Jump to name": "跳转到名称",
  "Clear filter / selection": "清除筛选 / 选择",
  "Toggle Transfer Panel": "切换传输面板",
  "Toggle Terminal": "切换终端",
  "Toggle Light / Dark Theme": "切换浅色 / 深色主题",
  "Zoom In": "放大",
  "Zoom Out": "缩小",
  "Actual Size": "实际大小",
  "Zoom in": "放大",
  "Zoom out": "缩小",
  "Actual size": "实际大小",
  "UI zoom": "界面缩放",
  "100% (Default)": "100%（默认）",
  "Scales the whole interface — text, icons and layout. Also View → Zoom in / Zoom out, or Ctrl/⌘ + = / − / 0.":
    "缩放整个界面——文字、图标和布局。也可使用 视图 → 放大 / 缩小，或 Ctrl/⌘ + = / − / 0。",
  "Terminal: Split right": "终端：向右分割",
  "Terminal: Split down": "终端：向下分割",
  "Terminal: Zoom / unzoom pane": "终端：放大 / 缩小面板",
  "Terminal: Close pane": "终端：关闭面板",
  "Press keys…": "请按下按键…",
  "Click a shortcut, then press the keys.": "点击快捷键后按下按键。",
  "Upload": "上传",
  "Upload files…": "上传文件…",
  "Upload folder…": "上传文件夹…",
  Download: "下载",
  "Upload a folder": "上传文件夹",
  "Upload files": "上传文件",
  "New folder": "新建文件夹",
  "New folder…": "新建文件夹…",
  "New folder...": "新建文件夹…",
  Back: "后退",
  Forward: "前进",
  Up: "上一级",
  "List view": "列表视图",
  "Details view": "详细视图",
  "Grid view": "网格视图",
  "Edit path": "编辑路径",
  "New shell": "新建 Shell",
  "Insert snippet": "插入代码片段",
  "Comfortable rows — click for compact": "舒适行高 — 点击切换为紧凑",
  "Compact rows — click for comfortable": "紧凑行高 — 点击切换为舒适",
  "Image previews off — click to show remote image thumbnails": "图片预览已关闭 — 点击显示远程图片缩略图",
  "Image previews on — click to hide remote image thumbnails": "图片预览已开启 — 点击隐藏远程图片缩略图",
  "Analyze disk usage in this folder": "分析此文件夹的磁盘占用",
  "Search this folder by name or content": "按名称或内容搜索此文件夹",
  "Find duplicate files in this folder": "查找此文件夹中的重复文件",
  "Double-click to open • Right-click or Shift+F10 for more": "双击打开 • 右键或 Shift+F10 查看更多",
  "Double-click to transfer • Right-click or Shift+F10 for more": "双击传输 • 右键或 Shift+F10 查看更多",
  "Remote": "远程",
  "Reset to system Downloads": "恢复为系统下载目录",
  "Use VS Code (the `code` command)": "使用 VS Code（`code` 命令）",
  "Reset to OS default": "恢复为系统默认",
  "Case-sensitive": "区分大小写",
  "Treat the pattern as a regular expression": "将模式作为正则表达式",
  "Stop the search": "停止搜索",
  "Run the search (Enter)": "运行搜索（Enter）",
  "Close (Esc)": "关闭（Esc）",
  "Match file/folder names": "匹配文件/文件夹名称",
  "Grep inside file contents": "搜索文件内容",
  "Allow content search to DOWNLOAD files on backends with no server-side grep (object stores, FTP, WebDAV, cloud)": "允许在不支持服务器端搜索的后端下载文件后搜索内容（对象存储、FTP、WebDAV、云盘）",
  "Collapse all output": "折叠全部输出",
  "Export console to a file (Downloads)": "将控制台导出到文件（下载目录）",
  "Clear console": "清除控制台",
  "Close console": "关闭控制台",
  "Toggle treemap colouring (by file type / by depth)": "切换树状图着色（按文件类型 / 按深度）",
  "Stop the scan": "停止扫描",
  "Re-scan this folder": "重新扫描此文件夹",
  "Confirm same-size files by content hash (sha256). Slower — it reads every same-size file.": "使用内容哈希（sha256）确认大小相同的文件。速度较慢，因为会读取每个大小相同的文件。",
  "Stop the comparison": "停止比较",
  "Run the comparison": "运行比较",
  "Choose a different side B first": "请先选择另一台服务器作为 B 侧",
  "Reveal on side A": "在 A 侧显示",
  "Reveal on side B": "在 B 侧显示",
  "Not now": "暂不",
  "Generate a strong password": "生成强密码",
  "Delete connection": "删除连接",
  "Clear search": "清除搜索",
  "Copy code": "复制代码",
  "Revoke — this machine can no longer connect": "撤销 — 此设备将无法再连接",
  "Free up space — evict downloaded files back to placeholders": "释放空间 — 将已下载文件还原为占位文件",
  "Sync now": "立即同步",
  "Remove this sync pair": "移除此同步对",
  "A matching size doesn't prove the contents match. Checksums do, where the server offers them.": "大小一致并不能证明内容一致。服务器支持时，校验和可以证明。",
  "Active": "进行中",
  "Waiting": "等待中",
  "Finished": "已结束",
  "Auto runs these without asking you.": "“自动”会直接执行这些操作，不会询问你。",
  "Both versions have the same text.": "两个版本的文本相同。",
  "Change in Settings": "在设置中更改",
  "Clear finished. Failures stay until you retry or dismiss them": "清除已完成的传输。失败的传输会保留，直到你重试或忽略",
  "Copy link": "复制链接",
  "Decide later": "稍后决定",
  "Dismiss": "忽略",
  "Faro stops syncing these folders and forgets this pair’s settings.": "Faro 会停止同步这些文件夹，并删除此同步对的设置。",
  "Files here can be downloaded, not changed": "此处的文件可以下载，但不能更改",
  "Find a path in this plan": "在此计划中查找路径",
  "Local folder": "本地文件夹",
  "Folders confirmed:": "已确认的文件夹：",
  "Folders skipped:": "已跳过的文件夹：",
  "Bytes sent:": "已发送字节：",
  "No files transferred": "未传输任何文件",
  "Nothing finished yet": "尚未完成任何传输",
  "Upload results": "上传结果",
  "Upload complete": "上传完成",
  "Upload failed": "上传失败",
  "Upload canceled": "上传已取消",
  "Upload skipped": "已跳过上传",
  "Upload partially complete": "上传部分完成",
  "Upload in progress": "正在上传",
  "Upload finished, some files skipped": "上传结束，已跳过部分文件",
  "Upload finished, some folders skipped": "上传结束，已跳过部分文件夹",
  "Upload finished, existing files kept": "上传结束，已保留现有文件",
  "Retry items that could not start": "重试未能启动的项目",
  "Retry failed files": "重试失败的文件",
  "This sync pair changed. Review its settings before syncing again.": "此同步对已更改。请在再次同步前检查其设置。",
  "This connection is read-only. The original upload cannot be retried.": "此连接为只读，无法重试原来的上传。",
  "Nothing is syncing yet and your entries are still here. Try again when the problem is fixed.": "尚未开始同步，你填写的内容仍然保留。问题解决后请重试。",
  "Re-plan sync": "重新生成同步计划",
  "Remove pair": "移除同步对",
  "Remove this sync pair…": "移除此同步对…",
  "Servers that are skipped": "将跳过的服务器",
  "Servers that change": "将更改的服务器",
  "Show every notification": "显示所有通知",
  "Show them": "显示",
  "Skipped": "已跳过",
  "This computer": "此电脑",
  "To stop for a while and keep everything, pause it.": "如果只是想暂停一段时间并保留所有内容，请选择暂停。",
  "Use local": "使用本地版本",
  "Use remote": "使用远程版本",
  "You can finish these later from the rail.": "你可以稍后在侧栏中完成这些连接。",
  "Split terminal": "分割终端",
  "Close pane": "关闭面板",
  "Insert into terminal": "插入终端",
  "Bandwidth limit (KiB/s, 0 = unlimited)": "带宽限制（KiB/s，0 = 不限速）",
  "Resume all": "全部继续",
  "Pause all": "全部暂停",
  "Resume (restarts from byte 0)": "继续（从第 0 字节重新开始）",
  "Delete the checked duplicates (keeps one file per group)": "删除选中的重复文件（每组保留一个）",
  "Group by content hash (sha256) instead of name+size. Catches duplicates with unrelated names — slower, it reads every same-size file.": "按内容哈希（sha256）而不是名称和大小分组。可发现名称不同的重复文件，但速度较慢，因为会读取每个大小相同的文件。",
  "Context menu": "上下文菜单",
  "Search icons…": "搜索图标…",
  "Click, then press the key combination": "点击后按下快捷键组合",
  "Remove step": "移除步骤",
  "Remove parameter": "移除参数",
  "Approve the proposal first": "请先批准此提案",
  "Delete this sync pair": "删除此同步对",
  "Double-click to rename": "双击重命名",
  "Checking…": "检查中…",
  "Checking...": "检查中…",
  "Install faro-cli": "安装 faro-cli",
  "Check again": "再次检查",
  "When the CLI is out of date": "CLI 版本过旧时",
  "Ask me": "询问我",
  "Prompt when the CLI is out of date.": "CLI 过旧时提示。",
  Automatic: "自动",
  "Update silently on launch.": "启动时静默更新。",
  Off: "关闭",
  "Never check.": "从不检查。",
  "The command-line client ships as a separate download from the app, so it can fall behind after an app update. Keep it in step here.": "命令行客户端需要单独下载，应用更新后可能会落后。在这里保持同步。",
  "The default action — applied for the rest of a batch after you choose “apply to all”, or to every transfer when the prompt below is off. Overwrite replaces the existing file in place.": "默认操作：选择“全部应用”后用于批次剩余文件；关闭下方提示后用于每次传输。覆盖会直接替换现有文件。",
  "The default action — applied for the rest of a batch after you choose “apply to all”, or to every transfer when the prompt below is off.": "默认操作：选择“全部应用”后用于批次剩余文件；关闭下方提示后用于每次传输。",
  "Overwrite replaces the existing file in place.": "覆盖会直接替换现有文件。",
  "Skip leaves the existing file alone and marks the transfer skipped.": "跳过会保留现有文件，并将传输标记为已跳过。",
  "Rename appends _1, _2, … until a free name is found.": "重命名会追加 _1、_2…，直到找到可用名称。",
  "The light or dark base. Pick a named color palette below to override it.": "浅色或深色基础模式。选择下方的命名配色可覆盖此设置。",
  "The highlight color for buttons, links, focus rings, the active rail pill and selection. Layers on top of the mode and palette below.": "按钮、链接、焦点边框、当前侧栏项和选中文本使用的强调色，会叠加在模式和配色方案之上。",
  "Full presets that also re-tint the surfaces, not just the accent.": "完整预设会重新调整界面背景和控件颜色，而不只是改变强调色。",
  "Prompt before a transfer overwrites an existing file (overwrite / keep both / skip). Turn off to apply the default action above silently.": "传输覆盖现有文件前询问（覆盖 / 保留两者 / 跳过）。关闭后将静默使用上面的默认操作。",
  "When a new transfer starts, slide the bottom panel into view.": "开始新传输时自动显示底部传输面板。",
  "How many transfers run at once. Extra transfers wait in a first-in, first-out queue.": "同时运行的传输数量，多出的传输会进入先进先出队列等待。",
  "Global cap shared by all active transfers. 0 = unlimited.": "所有活动传输共享的全局上限。0 表示不限速。",
  "Re-transferring a changed file sends just the differing blocks instead of the whole file. Only for Faro Agent connections, files ≥ 8 MB.": "重新传输已修改的文件时，只发送不同的数据块而不是整个文件。仅适用于 Faro Agent 连接且文件不小于 8 MB。",
  "Where downloads land. Leave blank to use your system Downloads folder.": "下载文件的保存位置。留空则使用系统下载文件夹。",
  "Files and directories whose name starts with a dot.": "名称以点号开头的文件和目录。",
  "Switchable from the toolbar too.": "也可以在工具栏中切换。",
  "Single = one server-focused pane (Upload button). Split = local and remote side by side.": "单栏 = 只显示服务器面板（上传按钮）。分栏 = 并排显示本地和远程面板。",
  "Show thumbnails for images on remote connections (SFTP, S3, FTP, …). Off by default — previews are fetched over the network, but only for the rows you scroll to, capped and cached. Local images always preview. Toggle per connection from the file toolbar.": "显示远程连接中的图片缩略图（SFTP、S3、FTP 等）。默认关闭：预览会通过网络获取，仅加载滚动到的文件并进行缓存。本地图片始终预览。也可在文件工具栏中按连接切换。",
  "Command used to open files for edit-in-place (e.g. code). Blank = your OS default app.": "就地编辑时打开文件所使用的命令（例如 code）。留空则使用系统默认应用。",
  "Copy the selected text to the clipboard the moment you select it in the terminal (PuTTY-style). Paste as usual with Ctrl/⌘+V or a right-click.": "在终端中选中文本后立即复制到剪贴板（PuTTY 风格）。使用 Ctrl/⌘+V 或右键即可粘贴。",
  "As you type a command, show the most recent matching command from this server's history as dim ghost text — press → to accept it. History is kept locally per profile.": "输入命令时，以灰色提示显示该服务器历史中最近的匹配项，按 → 接受。历史记录按连接保存在本地。",
  "Let connected AI agents run every request (commands, reads, transfers) on enabled sessions without asking. Most permissive.": "允许已连接的 AI 代理在启用的会话中执行所有请求（命令、读取、传输），不再询问。权限最宽松。",
  "List directories, read files and search run without asking. Downloads & uploads write to disk, so they still prompt unless Allow all is on.": "列目录、读取文件和搜索无需询问。下载和上传会写入磁盘，除非开启“全部允许”，否则仍会询问。",
  "Read-only commands (ls, cat, df, grep…) run without asking; anything that could change the server still prompts. Best-effort heuristic.": "只读命令（ls、cat、df、grep 等）无需询问；可能修改服务器的操作仍会提示。这是尽力而为的判断。",
  "Applies live to open terminals.": "立即应用到已打开的终端。",
  "Takes effect on the next opened terminal.": "下次打开终端时生效。",
  "Skip toasts while the window is in the foreground (in-app toasts already cover it).": "窗口位于前台时不显示桌面通知（应用内通知已覆盖此场景）。",
  "Allow paired controllers — and any AI agent driving them — to run shell commands on this machine. The headline capability; turn off for a browse/read-only foothold.": "允许已配对的控制端及其驱动的 AI 代理在本机运行 Shell 命令。这是核心权限；如只需浏览和读取，请关闭。",
  Language: "语言",
  "System follows your OS language.": "“系统”将跟随操作系统语言。",
  System: "系统",
  "Put the": "将",
  "command on your PATH so it works in any terminal. Per-user only — no admin required.": "命令加入 PATH，使其可在任意终端使用。仅对当前用户生效，无需管理员权限。",
  "cancels,": "取消，",
  "resets to default. File-browser keys apply while a file pane is focused; they never fire while you're typing.": "恢复默认。文件浏览器快捷键仅在文件面板获得焦点时生效，输入文字时不会触发。",
  "Allow paired controllers to modify this machine's filesystem. Reads and directory listings are always allowed once paired.": "允许已配对的控制端修改本机文件系统。配对后始终允许读取和列出目录。",
  // Import / Export (issue #58)
  Import: "导入",
  Export: "导出",
  "Export…": "导出…",
  "Export as OpenSSH config…": "导出为 OpenSSH 配置…",
  "Export group…": "导出分组…",
  "Export all connections…": "导出所有连接…",
  "Faro file": "Faro 文件",
  "Include secrets": "包含机密信息",
  "Browse…": "浏览…",
  Open: "打开",
  Unlock: "解锁",
  "Import as copy": "作为副本导入",
  Replace: "替换",
  Passphrase: "密码短语",
  "Confirm passphrase": "确认密码短语",
  "This file is encrypted": "此文件已加密",
  "needs a key": "需要密钥",
  "needs a password": "需要密码",
  "needs sign-in": "需要登录",
  "needs token secret": "需要令牌密钥",
  // Plan 32: welcome, release notes, tips
  "Welcome": "欢迎",
  "What's new": "新功能",
  "Get connected": "开始连接",
  "One list for your servers and storage. Bring over the connections you already have, or add one.": "在一个列表中管理服务器和存储。导入已有的连接，或新建一个。",
  "Found on this computer": "在此电脑上找到",
  "Looking in OpenSSH, FileZilla and PuTTY…": "正在查找 OpenSSH、FileZilla 和 PuTTY…",
  "No new connections in OpenSSH, FileZilla or PuTTY on this computer.": "此电脑上的 OpenSSH、FileZilla 或 PuTTY 中没有新的连接。",
  "SFTP / SSH": "SFTP / SSH",
  "Files, terminal, server view": "文件、终端、服务器视图",
  "Shared hosting, legacy servers": "共享主机、旧式服务器",
  "Containers and blobs": "容器和 Blob",
  "Nextcloud, NAS, web servers": "Nextcloud、NAS、Web 服务器",
  "More types": "更多类型",
  "Cloud drives, WordPress, more": "云盘、WordPress 等",
  "opens every command. Help › Welcome brings this back.": "打开所有命令。可在 帮助 › 欢迎 中再次打开此页。",
  "Browse local files": "浏览本地文件",
  "Loading release notes…": "正在加载发行说明…",
  "Full release notes": "完整发行说明",
  "No summary for this release.": "此版本没有摘要。",
  "This release has no summary in Faro. Open the full release notes to see what changed.": "此版本在 Faro 中没有摘要。打开完整发行说明查看变更。",
  "No connections yet": "还没有连接",
  "No connections yet.": "还没有连接。",
  "Add a server or storage account, or bring over the connections you already use.": "添加服务器或存储账户，或导入你已在使用的连接。",
  "Add a server or storage account to browse it here.": "添加服务器或存储账户后即可在此浏览。",
  "Got it": "知道了",
  "Turn off tips": "关闭提示",
  "Reset tips": "重置提示",
  "Show tips": "显示提示",
  "Show welcome": "显示欢迎页",
  // Server rail: duplicate, sort, bulk actions, broken profiles
  Duplicate: "复制",
  "Sort: A–Z": "排序：A–Z",
  "Sort: Z–A": "排序：Z–A",
  "Sort: Custom order": "排序：自定义顺序",
  "Move to group": "移动到分组",
  "New connection…": "新建连接…",
  "Not paired yet": "尚未配对",
  "No key file chosen": "未选择密钥文件",
  "Sign-in failed last time": "上次登录失败",
  "Key file or path not found last time": "上次找不到密钥文件或路径",
  "Sorted by name": "已按名称排序",
  "Switch the sort to Custom order to rearrange servers.": "将排序切换为自定义顺序后即可重新排列服务器。",
  // Command palette: sections, footer keys, empty states
  Recent: "最近使用",
  Servers: "服务器",
  "All commands": "全部命令",
  navigate: "选择",
  jump: "翻页",
  run: "运行",
  search: "搜索",
  clear: "清空",
  back: "返回",
  close: "关闭",
  "Search commands": "搜索命令",
  "No saved servers yet.": "还没有保存的服务器。",
  "opens every command": "打开全部命令",
  "Search snippets": "搜索片段",
  // Resizable panels and collapsed strips
  Preview: "预览",
  "Agent console": "智能代理控制台",
  "Drag to resize; double-click to reset": "拖动调整大小；双击重置",
  "Expand Local": "展开本地",
  "Expand Remote": "展开远程",
  "Expand Preview": "展开预览",
  "Expand Terminal": "展开终端",
  "Expand Agent": "展开智能代理",
  "Expand Agent console": "展开智能代理控制台",
  // Password managers (Plan 33)
  "Password managers": "密码管理器",
  "Not installed": "未安装",
  "Signed out": "已退出登录",
  Locked: "已锁定",
  Ready: "就绪",
  Lock: "锁定",
  "Sign in": "登录",
  "How to connect": "如何连接",
  "Master password": "主密码",
  "Bitwarden master password": "Bitwarden 主密码",
  "Enter your master password.": "请输入主密码。",
  "SSH agent: not running": "SSH 代理：未运行",
  "Saved in Faro": "保存在 Faro 中",
  "Credential source": "凭据来源",
  "Credential reference": "凭据引用",
  Test: "测试",
  "Read OK": "读取成功",
  "SSH agent": "SSH 代理",
  "Custom path…": "自定义路径…",
  "Agent socket or pipe": "代理套接字或管道",
  "Uses keys from the first agent that answers.": "使用第一个响应的代理中的密钥。",
  "Use this field": "使用此字段",
  "Choose an item to see its fields.": "选择一个项目以查看其字段。",
  "This item has no fields Faro can use.": "此项目没有 Faro 可用的字段。",
  "Bitwarden is locked.": "Bitwarden 已锁定。",
  "No items.": "没有项目。",
  "Choose from 1Password": "从 1Password 中选择",
  "Choose from Bitwarden": "从 Bitwarden 中选择",
  "Search 1Password": "搜索 1Password",
  "Search Bitwarden": "搜索 Bitwarden",
  // Compact server list
  "Server list": "服务器列表",
  Classic: "经典",
  "Compact shows one line per server, folders inside folders and a filter on top. Both lists show the same servers, so you can switch back at any time.": "紧凑列表中每台服务器占一行，支持多级文件夹，顶部有筛选框。两种列表显示相同的服务器，可随时切换回来。",
  "All servers": "全部服务器",
  "Filter servers": "筛选服务器",
  "Clear the filter": "清除筛选",
  "No server matches the filter.": "没有匹配的服务器。",
  "New connection or folder": "新建连接或文件夹",
  "New connection here…": "在此新建连接…",
  "New folder inside": "新建子文件夹",
  "Folder name": "文件夹名称",
  "Name of the new folder": "新文件夹的名称",
  "A folder name can't have a slash in it": "文件夹名称不能包含斜杠",
  "Move to": "移动到",
  "Top level": "顶层",
  "Sort A to Z": "按 A–Z 排序",
  "Mark as production": "标记为生产环境",
  "Not production": "取消生产环境标记",
  "Remove folder": "移除文件夹",
  "Undo last change": "撤销上次更改",
  Undo: "撤销",
  Undone: "已撤销",
  Reorder: "重新排列",
  "Drop on a folder": "拖放到文件夹上",
  "Drop on a folder or between rows": "拖放到文件夹上或两行之间",
  "Couldn't save the server list": "无法保存服务器列表",
  "FTP, not encrypted": "FTP，未加密",
  On: "开启",
  Connecting: "正在连接",
  "Agent connected": "智能代理已连接",
  "Show sites": "显示站点",
  "Hide sites": "隐藏站点",
  "Open site": "打开站点",
  "Open site home": "打开站点主目录",
  "Rename site": "重命名站点",
  "Remove shortcut": "移除快捷方式",
  "Opening…": "正在打开…",
  "Hide the server list": "隐藏服务器列表",
  "Show the server list": "显示服务器列表",
  "Hide Server List": "隐藏服务器列表",
  "Show Server List": "显示服务器列表",
  "Connect to a server from the list on the left.": "从左侧列表中连接服务器。",
  "There's a new server list": "全新的服务器列表",
  "Compact fits more servers on the screen: one line each, folders inside folders, and a filter on top.": "紧凑列表可在屏幕上显示更多服务器：每台占一行，支持多级文件夹，顶部有筛选框。",
  "Both lists show the same servers. Switch at any time in Settings › Appearance.": "两种列表显示相同的服务器，可随时在“设置 › 外观”中切换。",
  "Keep Classic": "保留经典列表",
  "Try Compact": "试用紧凑列表",
  "You're using Compact": "正在使用紧凑列表",
  "Double-click a server to connect. Right-click a server or a folder for everything else.": "双击服务器即可连接。右键点击服务器或文件夹可查看其他操作。",
  "Which list do you prefer?": "你更喜欢哪种列表？",
  "Vote on GitHub": "在 GitHub 上投票",
  "Back to Classic": "返回经典列表",
  "Keep Compact": "保留紧凑列表",
};

/** What the compact server list says about a change, a drag or a folder. Only
 *  used inside the list: elsewhere "Added …" could be about anything. */
const COUNTED: Record<string, string> = { server: "台服务器", folder: "个文件夹", item: "项" };
const counted = (s: string) =>
  s.replace(/^(\d+) (server|folder|item)s?$/, (_, n: string, what: string) => `${n} ${COUNTED[what]}`);
const place = (s: string) => (s === "the top level" ? "顶层" : s);
const LIST_TEXT: [RegExp, (...parts: string[]) => string][] = [
  [/^(\d+ servers?)(?:, (\d+) open)?$/, (n, open) => `${counted(n)}${open ? `，${open} 台已打开` : ""}`],
  [/^(\d+ (?:folders?|items?))$/, counted],
  [/^(\d+) selected$/, (n) => `已选择 ${n} 项`],
  [/^(\d+ servers?) in (.+) (?:is|are) now production$/, (n, where) => `${where} 中的 ${counted(n)}现为生产环境`],
  [/^(\d+ servers?) in (.+)$/, (n, where) => `${where}：${counted(n)}`],
  [/^(.+) is now production$/, (x) => `${x} 现为生产环境`],
  [/^(.+) is no longer production$/, (x) => `${x} 不再是生产环境`],
  [/^Moved (.+?) to (.+?)(\. Now production|\. No longer production)?$/, (x, y, p) =>
    `已将 ${counted(x)} 移动到 ${place(y)}${!p ? "" : p.startsWith(". Now") ? "，现为生产环境" : "，不再是生产环境"}`],
  [/^Reordered (.+)$/, (x) => `已重新排列 ${counted(x)}`],
  [/^Renamed (.+) to (.+)$/, (x, y) => `已将 ${x} 重命名为 ${y}`],
  [/^Added (.+)$/, (x) => `已添加 ${x}`],
  [/^Removed (.+?)(\. What was in it moved up)?$/, (x, up) => `已移除 ${x}${up ? "，其中的内容已上移" : ""}`],
  [/^Sorted (.+) A to Z$/, (x) => `已按 A–Z 排序 ${x}`],
  [/^(.+) is already A to Z$/, (x) => `${x} 已经是 A–Z 顺序`],
  [/^There is already a folder named “(.+)” here$/, (x) => `此处已有名为“${x}”的文件夹`],
  [/^Reorder in (.+)$/, (x) => `在 ${x} 中重新排列`],
  [/^to (.+)$/, (x) => `移动到 ${place(x)}`],
];
const inServerList = (el: Element | null) => !!el?.closest("[data-server-list], [data-drag-pill]");

const ATTRIBUTES = ["title", "aria-label", "placeholder", "alt"];

function translate(value: string, listText = false): string {
  const trimmed = value.trim();
  const normalized = trimmed.replace(/\s+/g, " ");
  const exact = ZH[trimmed] ?? ZH[normalized];
  if (exact) return value.replace(trimmed, exact);
  for (const [pattern, say] of listText ? LIST_TEXT : []) {
    const found = normalized.match(pattern);
    if (found) return value.replace(trimmed, () => say(...found.slice(1)));
  }
  const listButton = normalized.match(/^(Hide|Show) the server list, (.+)$/);
  if (listButton) return value.replace(trimmed, () => `${ZH[`${listButton[1]} the server list`]}，${listButton[2]}`);
  const moveTo = normalized.match(/^Move to \"(.+)\"$/);
  if (moveTo) return value.replace(trimmed, `移动到“${moveTo[1]}”`);
  const bulk = normalized.match(/^(Connect all|Disconnect all|Delete) \((\d+)\)(…?)$/);
  if (bulk) {
    const verbs: Record<string, string> = { "Connect all": "全部连接", "Disconnect all": "全部断开", Delete: "删除" };
    const verb = verbs[bulk[1]];
    return value.replace(trimmed, `${verb}（${bulk[2]}）${bulk[3]}`);
  }
  const duplicated = normalized.match(/^Duplicated as “(.+)”$/);
  if (duplicated) return value.replace(trimmed, `已复制为“${duplicated[1]}”`);
  const noMatch = normalized.match(/^No (commands|servers|snippets) match “(.*)”\.$/);
  if (noMatch) {
    const what: Record<string, string> = { commands: "命令", servers: "服务器", snippets: "片段" };
    return value.replace(trimmed, `没有与“${noMatch[2]}”匹配的${what[noMatch[1]]}。`);
  }
  const searchFor = normalized.match(/^Search servers for “(.*)”$/);
  if (searchFor) return value.replace(trimmed, `在服务器中搜索“${searchFor[1]}”`);
  const why = normalized.match(/^matches: (.+)$/);
  if (why) return value.replace(trimmed, `匹配：${why[1]}`);
  const deleteMany = normalized.match(/^Delete (\d+) connections$/);
  if (deleteMany) return value.replace(trimmed, `删除 ${deleteMany[1]} 个连接`);
  if (normalized === "Folder Sync — keep folders mirrored to your servers") {
    return value.replace(trimmed, "文件夹同步 — 保持文件夹与服务器镜像同步");
  }
  const syncStatus = normalized.match(
    /^Folder Sync — (\d+) running(?:, (\d+) syncing)? of (\d+)$/
  );
  if (syncStatus) {
    const [, running, syncing, total] = syncStatus;
    const status = syncing ? `，${syncing} 个同步中` : "";
    return value.replace(
      trimmed,
      `文件夹同步 — ${running} 个运行中${status}，共 ${total} 个`
    );
  }
  const bridgeStatus = normalized.match(
    /^Agent Bridge( \(running\))? — let a local AI agent run commands on your servers$/
  );
  if (bridgeStatus) {
    return value.replace(
      trimmed,
      `智能代理桥接${bridgeStatus[1] ? "（运行中）" : ""} — 让本地 AI 代理在服务器上运行命令`
    );
  }
  if (normalized === "Agent console — live view of what the agent is doing over the bridge") {
    return value.replace(trimmed, "代理控制台 — 实时查看代理通过桥接执行的操作");
  }
  if (normalized === "Split view — show local files next to the server") {
    return value.replace(trimmed, "分栏视图 — 在服务器旁显示本地文件");
  }
  if (normalized === "Terminal is only available for SFTP sessions") {
    return value.replace(trimmed, "终端仅适用于 SFTP 会话");
  }
  const missingProgram = normalized.match(/^couldn't run ([^:]+): program not found$/i);
  if (missingProgram) {
    return value.replace(trimmed, `无法运行 ${missingProgram[1]}：找不到程序`);
  }
  if (/^program not found$/i.test(normalized)) {
    return value.replace(trimmed, "找不到程序");
  }
  const stopped = normalized.match(/^(.+) stopped working$/);
  if (stopped) {
    return value.replace(trimmed, `${stopped[1]} 已停止工作`);
  }
  const failedOn = normalized.match(/^Couldn't (upload|download|delete|save|start transferring) (.+)$/i);
  if (failedOn) {
    const verb = { upload: "上传", download: "下载", delete: "删除", save: "保存", "start transferring": "开始传输" }[failedOn[1].toLowerCase()];
    return value.replace(trimmed, `无法${verb} ${failedOn[2]}`);
  }
  const connectTarget = normalized.match(/^Couldn't connect to (.+)$/i);
  if (connectTarget) {
    return value.replace(trimmed, `无法连接到 ${connectTarget[1]}`);
  }
  const authorization = normalized.match(/^(.+) authorization failed$/i);
  if (authorization) {
    return value.replace(trimmed, `${authorization[1]} 授权失败`);
  }
  const pathStatus = normalized.match(/^Couldn't read PATH status: (.+)$/i);
  if (pathStatus) {
    return value.replace(trimmed, `无法读取 PATH 状态：${pathStatus[1]}`);
  }
  const cliCheck = normalized.match(/^CLI check failed: (.+)$/i);
  if (cliCheck) {
    return value.replace(trimmed, `CLI 检查失败：${cliCheck[1]}`);
  }
  const cliUpdate = normalized.match(/^faro-cli update failed: (.+)$/i);
  if (cliUpdate) {
    return value.replace(trimmed, `faro-cli 更新失败：${cliUpdate[1]}`);
  }
  const pathFailure = normalized.match(/^(Add to PATH|Remove from PATH) failed: (.+)$/i);
  if (pathFailure) {
    const action = pathFailure[1].toLowerCase().startsWith("add")
      ? "加入 PATH"
      : "从 PATH 移除";
    return value.replace(trimmed, `${action}失败：${pathFailure[2]}`);
  }
  return value
    .replace(
      /^Port (\d+) is taken or blocked, so the bridge is listening on (\d+) for now\.$/,
      "端口 $1 被占用或被阻止，桥接暂时监听在 $2。"
    )
    .replace(/^Faro (.+) is available\.$/i, "Faro $1 可用。")
    .replace(/^Downloading update(.*)$/i, "正在下载更新$1")
    .replace(/^(\d+) files?$/i, "$1 个文件")
    .replace(/^(\d+) folders?$/i, "$1 个文件夹")
    .replace(/^(.+) saved$/i, "$1 已保存")
    .replace(/^(.+) ago$/i, "$1 前");
}

// Original English for every node/attribute we rewrote, so switching back to
// English can restore the DOM in place. React re-setting a node's text fires
// the observer, which re-records the fresh original before re-translating.
const originalText = new WeakMap<Node, string>();
const originalAttrs = new WeakMap<Element, Record<string, string>>();
let observer: MutationObserver | null = null;

function visit(root: Node): void {
  if (root.nodeType === Node.TEXT_NODE) {
    const text = root.nodeValue;
    if (text && text.trim() && !root.parentElement?.closest('code, pre, [translate="no"]')) {
      const next = translate(text, inServerList(root.parentElement));
      if (next !== text) {
        originalText.set(root, text);
        root.nodeValue = next;
      }
    }
    return;
  }
  if (root.nodeType !== Node.ELEMENT_NODE) return;
  const element = root as Element;
  if (["SCRIPT", "STYLE", "CODE", "PRE"].includes(element.tagName)) return;
  for (const attr of ATTRIBUTES) {
    const value = element.getAttribute(attr);
    if (!value) continue;
    const next = translate(value, inServerList(element));
    if (next !== value) {
      const saved = originalAttrs.get(element) ?? {};
      saved[attr] = value;
      originalAttrs.set(element, saved);
      element.setAttribute(attr, next);
    }
  }
  for (const child of Array.from(element.childNodes)) visit(child);
}

function restore(root: Node): void {
  const text = originalText.get(root);
  if (text !== undefined) {
    root.nodeValue = text;
    originalText.delete(root);
  }
  if (root.nodeType === Node.ELEMENT_NODE) {
    const element = root as Element;
    const saved = originalAttrs.get(element);
    if (saved) {
      for (const [attr, value] of Object.entries(saved)) {
        element.setAttribute(attr, value);
      }
      originalAttrs.delete(element);
    }
  }
  for (const child of Array.from(root.childNodes)) restore(child);
}

/** Start the Chinese renderer. Idempotent so pop-out windows can call it too. */
export function startChineseTranslation(): void {
  if (observer) return;
  document.documentElement.lang = "zh-CN";
  document.documentElement.dataset.faroLocale = "zh-CN";
  visit(document.body);
  observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "characterData") visit(record.target);
      else for (const node of Array.from(record.addedNodes)) visit(node);
      if (record.type === "attributes") visit(record.target);
    }
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ATTRIBUTES,
  });
}

/** Stop translating and put the English copy back. */
export function stopChineseTranslation(): void {
  if (!observer) return;
  observer.disconnect();
  observer = null;
  document.documentElement.lang = "en";
  delete document.documentElement.dataset.faroLocale;
  restore(document.body);
}

export type UiLanguage = "system" | "en" | "zh-CN";

/** Resolve "system" against the OS/browser locale. */
export function resolveUiLanguage(lang: UiLanguage): "en" | "zh-CN" {
  if (lang !== "system") return lang;
  return navigator.language.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

export function applyUiLanguage(lang: UiLanguage): void {
  if (resolveUiLanguage(lang) === "zh-CN") startChineseTranslation();
  else stopChineseTranslation();
}
