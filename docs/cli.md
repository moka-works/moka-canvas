# `moka` CLI 与 MCP

`moka` 与界面里的助理使用同一套工具目录与 HTTP 路由。它不直接读写项目文件，只与一个正在运行的本地 Moka Canvas 服务器通信。

## 安装与发现

- 桌面安装包：Linux deb/rpm 安装到 `/usr/bin/moka`；Windows NSIS 把安装目录加入用户 PATH（卸载时恢复）；macOS 的合并 PKG 把应用内的 CLI 链接到 `/usr/local/bin/moka`。
- 独立 CLI 包：`moka-cli-<version>-<平台>-<架构>.tar.gz`（Windows 为 `.zip`），内含二进制、`skills/moka-canvas/`、`skills/moka-storyboard/` 与 LICENSE。
- Web 包：`bin/moka`。
- AppImage 不修改宿主 PATH；需要命令行的机器请用独立 CLI 包。

服务器地址按顺序解析：

1. `--server <URL>`
2. `MOKA_SERVER`
3. 元数据目录里的 `runtime.json`（服务器启动时写入 pid/port/mode/url）
4. `http://127.0.0.1:3000`

```sh
moka doctor
```

`doctor` 会打印找到的服务器、版本、当前项目与目录版本/工具数。找不到服务器时退出码为 3。

## 登录（服务器启用鉴权时）

Web 部署在 `config/moka.yaml` 里配置了 `server.auth` 后，未登录的 CLI 调用会收到 `403 AUTH_REQUIRED`。登录一次即可，会话保存在元数据目录的 `cli-sessions.json`（0600），其后的命令自动携带：

```sh
moka login --username moka                  # 密码从终端读取
MOKA_PASSWORD='…' moka login --username moka
moka login --username moka --password '…'   # 会进入 shell 历史，不推荐
moka doctor                                 # access: signed in as moka
moka logout                                 # 结束该服务器上的登录
```

- `MOKA_USERNAME` 可替代 `--username`；密码依次取 `--password`、`MOKA_PASSWORD`、终端输入。
- 登录哪台服务器由 `--server` 或 `MOKA_SERVER` 决定；不同服务器各存一份会话。
- 服务器未配置 `server.auth` 时，`moka login` 会说明无需登录。
- 服务端改密码后旧会话立即失效，再执行一次 `moka login` 即可。

## 选择项目

```sh
moka --project /path/to/project tools call canvas.list
moka --project 01a15f78-... tools call canvas.list
```

`--project` 是目录或 `.moka` 包时，CLI 先调用 `projects/open`；是 id 时直接作为 `x-moka-project` 头发送。省略时使用服务器当前项目。

## 常用命令

```sh
# 目录
moka tools list                      # 外部可见工具
moka tools list --pack clip
moka tools describe canvas.add_node

# 读
moka --project ./lake tools call canvas.list
moka --project ./lake tools call timeline.get --input '{"timelineId":"tl_1"}'

# 写（command 可撤销）
moka --project ./lake tools call clip.trim \
  --input '{"timelineId":"tl_1","edits":[{"clipId":"cl_1","durationMs":4000}]}'
moka --project ./lake tools call clip.update \
  --input '{"timelineId":"tl_1","clipId":"cl_1","patch":{"transform":{"scale":0.5,"x":0.2,"y":-0.1,"rotation":15}}}'
# 调色：亮度/对比/饱和，以及色温/色调（-1..1，0 为中性）
moka --project ./lake tools call clip.update \
  --input '{"timelineId":"tl_1","clipId":"cl_1","patch":{"adjust":{"brightness":0.1,"contrast":0.2,"saturation":0.15,"temperature":0.3,"tint":-0.1}}}'
# 文字：位置 0..1（覆盖九宫格）、旋转 -180..180、字距与淡入淡出
moka --project ./lake tools call clip.update \
  --input '{"timelineId":"tl_1","clipId":"cl_text","patch":{"text":{"content":"标题","style":{"fontFamily":"Inter","fontSize":48,"color":"#ffffff","bold":true,"italic":false,"align":"center","position":"center","background":null,"strokeWidth":0,"strokeColor":"#000000","x":0.5,"y":0.35,"rotation":-8,"letterSpacing":2,"fadeMs":300,"shadow":{"color":"#000000","offsetX":2,"offsetY":2,"blur":4},"enter":"zoom","enterMs":450}}}}'
moka --project ./lake tools call clip.update \
  --input '{"timelineId":"tl_1","clipId":"cl_1","patch":{"adjust":null}}'
# LUT：先导入 .cube 素材（32³/33³，≤2 MB），再用素材 id 当 look；强度 0..1
moka --project ./lake tools call clip.update \
  --input '{"timelineId":"tl_1","clipId":"cl_1","patch":{"look":"a_lut","lookIntensity":0.6,"gradeEnabled":true}}'
moka --project ./lake tools call clip.reverse --input '{"timelineId":"tl_1","clipIds":["cl_1"]}'
moka --project ./lake tools call clip.freeze --input '{"timelineId":"tl_1","clipId":"cl_1","atMs":12000,"durationMs":2000}'
moka --project ./lake tools call clip.slip --input '{"timelineId":"tl_1","edits":[{"clipId":"cl_1","byMs":500}]}'
# 速度斜坡：把一段换成 6 个常速切片（可视化分段，预览/导出即精确）
# 链接片段：之后移动/波纹操作必须整组，否则命令拒绝
# 静音检测/剪除：先读区间，确认后再剪（波纹全轨）
moka --project ./lake tools call clip.detect_silence \
  --input '{"timelineId":"tl_1","clipIds":["cl_1"]}'
moka --project ./lake --yes tools call clip.remove_silences \
  --input '{"timelineId":"tl_1","clipIds":["cl_1"],"scope":"all","confirm":"remove-silence"}'
# 按台词：先找，再删这句或只保留这句（波纹全轨，一步 undo）
# 节拍：测量 BPM 与拍点，或直接把拍点写成标记
moka --project ./lake tools call clip.detect_beats \
  --input '{"timelineId":"tl_1","clipId":"cl_music"}'
moka --project ./lake tools call clip.add_beats \
  --input '{"timelineId":"tl_1","clipId":"cl_music"}'
# 踩点切：以音乐片段测得的拍点切开所选片段（每 2 拍一刀）
moka --project ./lake --yes tools call clip.cut_to_beats \
  --input '{"timelineId":"tl_1","beatClipId":"cl_music","clipIds":["cl_1"],"everyN":2,"confirm":"cut-to-beats"}'
# 多机位：按切换点把多条同步角度物化成一条机位轨（角度顺序即 clipIds 顺序）
moka --project ./lake --yes tools call clip.multicam \
  --input '{"timelineId":"tl_1","clipIds":["cl_wide","cl_close"],"switches":[{"atMs":0,"angle":0},{"atMs":4000,"angle":1}],"confirm":"multicam"}'
# 扁平化插入另一条时间线：按相对位置复制到 atMs，全轨波纹后移；不含转场
moka --project ./lake --yes tools call clip.insert_timeline \
  --input '{"timelineId":"tl_1","sourceTimelineId":"tl_intro","atMs":0,"confirm":"insert-timeline"}'
moka --project ./lake tools call clip.find_speech \
  --input '{"timelineId":"tl_1","query":"再试一次"}'
moka --project ./lake --yes tools call clip.cut_by_text \
  --input '{"timelineId":"tl_1","query":"再试一次","mode":"remove","confirm":"cut-by-text"}'
# 遮罩：矩形/椭圆，x/y 为中心（0..1），宽高与羽化为比例
moka --project ./lake tools call clip.update \
  --input '{"timelineId":"tl_1","clipId":"cl_1","patch":{"mask":{"shape":"ellipse","x":0.5,"y":0.5,"width":0.6,"height":0.4,"feather":0.1}}}'
moka --project ./lake tools call clip.update \
  --input '{"timelineId":"tl_1","clipId":"cl_1","patch":{"mask":null}}'
# 运动关键帧：缩放/位置按片段内相对时间插值（至少两点）
moka --project ./lake tools call clip.update \
  --input '{"timelineId":"tl_1","clipId":"cl_1","patch":{"keyframes":[{"atMs":0,"scale":1,"x":0},{"atMs":3000,"scale":1.2,"x":0.15}]}}'
moka --project ./lake tools call clip.update \
  --input '{"timelineId":"tl_1","clipId":"cl_1","patch":{"keyframes":null}}'
# 混合模式（仅不透明、无淡化/遮罩的画面）：multiply / screen / overlay
moka --project ./lake tools call clip.update \
  --input '{"timelineId":"tl_1","clipId":"cl_1","patch":{"blend":"screen"}}'


moka --project ./lake tools call clip.link \
  --input '{"timelineId":"tl_1","clipIds":["cl_video","cl_audio"]}'
moka --project ./lake tools call clip.unlink \
  --input '{"timelineId":"tl_1","clipIds":["cl_video","cl_audio"]}'
moka --project ./lake tools call clip.speed_ramp \
  --input '{"timelineId":"tl_1","clipId":"cl_1","fromSpeed":0.5,"toSpeed":2,"segments":6}'
# 轨道排序：index 0 在堆栈底部
moka --project ./lake tools call timeline.move_track \
  --input '{"timelineId":"tl_1","trackId":"tr_v2","index":0}'
# 闪避：音乐轨在对白轨说话时自动压低 12 dB
moka --project ./lake tools call timeline.update_track \
  --input '{"timelineId":"tl_1","trackId":"tr_music","duckUnder":"tr_voice"}'
moka --project ./lake tools call clip.slide --input '{"timelineId":"tl_1","moves":[{"clipId":"cl_2","byMs":200}]}'
moka --project ./lake tools call clip.roll --input '{"timelineId":"tl_1","afterClipId":"cl_1","byMs":200}'
# 在任意位置落片：fit 只接受空位；overwrite 裁/切底下；ripple 整体后移
moka --project ./lake tools call clip.add \
  --input '{"timelineId":"tl_1","kind":"video","assetId":"a_1","startMs":12000,"placement":"ripple","rippleScope":"all"}'
moka --project ./lake --yes tools call clip.ripple_delete \
  --input '{"timelineId":"tl_1","clipIds":["cl_1"],"confirm":"delete-clips","scope":"all"}'
moka --project ./lake tools call clip.close_gaps --input '{"timelineId":"tl_1","trackId":"tr_v1"}'
moka --project ./lake tools call clip.delete_gap \
  --input '{"timelineId":"tl_1","trackId":"tr_v1","atMs":8000,"scope":"track"}'
moka --project ./lake changes list
moka --project ./lake changes undo cs_...

# 先预演，不写文档
moka --project ./lake tools call canvas.add_node --dry-run \
  --input '{"canvasId":"cv_1","kind":"text","title":"Note"}'

# 花钱/删除/导出/整体替换配置需要 --yes（删除类还要求 input.confirm 非空）
moka --project ./lake --yes tools call canvas.run \
  --input '{"canvasId":"cv_1","nodeIds":["n_1"]}'
# 代理：为长片生成 720p 低码率预览副本（导出仍用原片）
moka --project ./lake tools call asset.make_proxy \
  --input '{"assetId":"a_video"}'

moka --project ./lake --yes tools call timeline.export --wait 300 \
  --input '{"timelineId":"tl_1","destination":"/home/me/lake.mp4","quality":"web"}'
# 响度标准化（LUFS）与画质可同时给
moka --project ./lake --yes tools call timeline.export --wait 300 \
  --input '{"timelineId":"tl_1","destination":"/home/me/lake.mp4","loudness":-16}'
# 字幕：burn（默认）/ soft（mov_text 软字幕）/ none
moka --project ./lake --yes tools call timeline.export --wait 300 \
  --input '{"timelineId":"tl_1","destination":"/home/me/lake.mp4","subtitles":"soft"}'
# 覆盖输出画幅与帧率（宽高须为偶数，144–4320；帧率 24/25/30/60）
moka --project ./lake --yes tools call timeline.export --wait 300 \
  --input '{"timelineId":"tl_1","destination":"/home/me/lake-short.mp4","width":1080,"height":1920,"fps":30,"reframeX":0.5,"reframeY":0.35}'
# 时间线设了入/出点时，导出只写这一段（先 timeline.set_range）

# 任务
moka tasks get run <id>
moka tasks cancel run <id>

# 会话
moka --project ./lake sessions list --q crossfade
moka --project ./lake sessions show <id>
moka --project ./lake sessions rename <id> "湖边分镜"
moka --project ./lake sessions delete <id> --yes

# 审计（effect，不可撤销）
moka --project ./lake audit list
```

- `--input` 接受 JSON 字符串、`@file.json` 或 `-`（stdin）。
- `--json` 原样输出服务器 JSON；脚本应始终使用它。
- `--wait <秒>` 是 CLI 侧轮询 `task.get`，不是工具在服务端等待。
- `--dry-run` 只对 command 工具有效；effect 返回 `DRY_RUN_UNSUPPORTED`。

## 画面自动标签（手动）

`asset.auto_tag` 只在显式调用时运行，不会在导入或浏览时自动触发。图片取整图，视频取首尾帧，交给默认文本模型（也可用 `model` 指定）生成标签与一句摘要；帧会离开本机，按模型调用计费。标签以 `auto:` 前缀写入素材，重跑只替换旧的自动标签，保留人工标签。

```sh
moka --project ./lake --yes tools call asset.auto_tag \
  --input '{"assetId":"a_1","language":"zh"}'
```

## 配置备份

设置里的「配置备份」（全部模型配置、各能力默认模型、生成偏好）也可以从命令行搬运：

```sh
# 导出；目的地必须由调用者给出
moka config export --destination ./moka-settings.json

# 连 API 密钥一起导出
moka config export --destination ~/moka-settings.json --keys

# 只预览文件内容，不写入
moka config import --file ./moka-settings.json --preview

# 合并导入；文件带密钥时默认一并导入
moka config import --file ./moka-settings.json

# 整体替换：文件未提到的本地模型及密钥会被删除，必须 --yes
moka config import --file ./moka-settings.json --mode replace --yes

# 只导入配置，跳过文件里的密钥
moka config import --file ./moka-settings.json --skip-keys
```

- `--destination` 不接受默认位置；相对路径按当前目录解析成绝对路径。导出由服务器写盘，所以路径属于服务器所在的机器；`--server` 指向远端时尤其要注意。导入文件由 CLI 自己读取后上传，与服务器不在同一台机器也可以。
- 只有加 `--keys`（别名 `--include-keys`）才携带密钥；机器上没有已保存的密钥时不会要求口令，文件也不含密钥。口令依次取 `--passphrase`、`MOKA_PASSPHRASE`，都没有且终端可交互时提示输入；非交互环境会直接报错，不会等待。`--passphrase` 会进入 shell 历史，优先用环境变量或终端输入。从终端输入口令时，导出会要求输入两遍，且至少 12 个字符（服务端策略）。口令不保存，丢失后文件里的密钥无法恢复。
- 密钥只以口令加密形式写入文件（PBKDF2-HMAC-SHA256 + AES-256-GCM），文件权限为 0600，任何输出与日志都不含明文密钥。
- 导入总是先向服务器预览，再带着预览得到的文件摘要与配置修订号（revision）应用；预览之后配置发生变化会被拒绝（`REVISION_CONFLICT`），重新执行即可。
- 文件里有加密密钥时默认导入密钥，需要提供口令；`--skip-keys` 只导入配置。若配置已写入但个别密钥未能保存，命令以退出码 1 结束，并在 stderr 给出服务端返回的真实原因。
- `--mode merge`（默认）保留文件未提到的本地模型；`--mode replace` 删除它们及其存储的密钥，缺少 `--yes` 时不写入任何内容，并以退出码 2 拒绝。
- `--json` 下：`--preview` 输出预览 JSON；实际导入只输出应用结果（含 `view` 与 `report`）。

## 退出码

| 码  | 含义                                                           |
| --- | -------------------------------------------------------------- |
| 0   | 成功                                                           |
| 1   | 服务器拒绝（problem code 与消息写在 stderr），或只完成了一部分 |
| 2   | 用法错误、本地输入不合法，或缺少 `--yes`                       |
| 3   | 找不到 / 连不上服务器，或登录信息无法写入本地                  |

## MCP

```sh
moka --project ./lake mcp serve
```

- stdio、一行一条 JSON-RPC；实现 `initialize`、`tools/list`、`tools/call`、`ping`。
- 只暴露 `both + external` 工具；工具名中的 `.` 换成 `_`。
- 默认只读。写操作加 `--allow-write`，付费加 `--allow-spend`，删除/替换加 `--allow-destructive`，导出加 `--allow-export`。
- 服务器启用鉴权时先执行 `moka login`；`mcp serve` 与每次工具调用一样携带保存的会话。
- `tools/call` 的返回是文本化的工具响应；失败时 `isError: true`，正文保留 problem code 与消息。

Claude Code / Cursor 一类客户端的配置示例（按实际路径调整）：

```json
{
  "mcpServers": {
    "moka-canvas": {
      "command": "moka",
      "args": ["--project", "/path/to/project", "mcp", "serve", "--allow-write"]
    }
  }
}
```

## Agent Skill

```sh
moka skills print                                  # moka-canvas
moka skills print --name moka-storyboard           # the chapter autopilot
moka skills install --dir ~/.claude/skills         # installs both
```

两份 `SKILL.md` 都在二进制内嵌，安装后无需源码树。`moka-canvas` 教第三方 Agent 先读后写、用 `--json`、不代替用户确认、目的地必须让用户选择，以及各类工具的基本流程。`moka-storyboard` 是单章批量制作流程：分镜、选角图、帧图、视频、配音与配乐，按批次停下来让用户在 UI 里审查；它依赖 `story.plan_job`、`story.board_report` 与 `story.dubbing_report`，并假定故事室保持打开，由应用把作业答案写回文档。
