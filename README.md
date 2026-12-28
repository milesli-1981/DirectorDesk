# Director Desk V1

基于 `Director_Desk_V1_Architecture_Baseline_2026-09-05.md`，并按 `prototype/preview.html`
（Director Desk V1.20 — Follow Single Source）还原的可运行版本。

核心原则：**Timeline 只是 Director State 的一个视图，Playback 读取同一份状态。**

## 当前实现

### 导演工作台

顶栏「一句话搭景」默认进入 AI 自由搭景。输入地点、物件及空间关系，由模型生成带尺寸、颜色、零件和机位的布局。每件设施会成为可编辑对象。「打开游乐场示例」可直接查看一份完整示例。「街区规则工具」适合离线参数化街道。

本机 Ollama 默认检测 `127.0.0.1:11434` 的已装模型。使用兼容 Chat Completions 的接口时，在项目根目录的 `.env.local` 填入 `DIRECTOR_AI_BASE_URL`（含接口版本路径）、`DIRECTOR_AI_MODEL` 和服务所需的 `DIRECTOR_AI_API_KEY`，重启 dev 或 preview 服务。密钥由服务端读取。自由搭景需要本机 Vite 服务，单独托管 dist 时需另行提供 `/api/layout-ai`。

顶栏的「导演工作台」可以从一段调度脚本创建独立场景页。选「新建场景」后，可从走廊错身、双人对白、产品展示或街口驶过起步，替换演员、布景、时间、机位与画幅。脚本错误会定位到行。未创建的草稿保存在当前浏览器。

在「镜头台」中选择相机片段，可前后移动镜序、填写逐镜生成说明，或定位到原时间轴继续精调。局部修改支持「当前镜头改成 50mm」「改成近景」「阿宁回头晚半秒」。连播和连剪按镜头台顺序播放每个片段的源时间范围，包括相互重叠的备选机位。

「导出连剪视频」生成一条连续参考片。「导出镜头包 ZIP」包含按顺序编号的视频、相应首帧 PNG、逐镜说明、记录源时间和文件名的 shots.json，以及可重新导入的 scene.json。输出按当前场景画幅裁切，像素数取决于预演画布尺寸。

可选的本机模型入口通过浏览器访问本地服务。自由描述使用 Ollama（127.0.0.1:11434），连接后选择已安装模型。模型输出的脚本会先校验，再由「创建为新场景」落入工程。已有场景的局部修改命令可离线使用。

在镜头台展开 ComfyUI（127.0.0.1:8188），载入本机已能运行的图生图或图生视频工作流的 API JSON。指定 LoadImage 节点和正向提示词节点，提交后会把选中镜头的首帧与说明送入工作流。任务号随工程保存，可重新查询。时长、模型、种子和生成分辨率沿用所选工作流。浏览器若报告跨域错误，请在本机模型服务中允许导演台的实际来源，例如 http://localhost:4173。

构建后运行 `node scripts/check-studio.mjs` 可执行工作台浏览器验收。该脚本需要 Playwright Chromium，也可通过 `PREVIS_BROWSER` 指定本机 Chromium 可执行文件。模型接口使用固定测试响应。

- 布局：Scene Tree（左） / Director World（中） / Inspector（右） / Timeline（底部整行）；右侧 Inspector 控件自适应收窄，不出现横向滚动条
- Director State（唯一数据源）
  - `objects`：Actor / Landmark / Prop 的 ORIGIN
  - `segments`：MOVE Segment（When + 速度曲线）
  - `constraints`：FOLLOW / LOOK_AT 持续意图
  - `revision`：每次意图变更自增
- 3D Director View（Three.js，俯视导演平面）
  - 对象 / 资产拖拽移动 ORIGIN（命中按 `footprint`：高大的建筑也能直接拖动，不只是底部）
  - 点击对象打开径向意图环（MOVE / LOOK AT / FOLLOW / ACTION …）
  - 路径可视化、START / END 端点拖拽
  - 沿路径拖拽生成中间控制点（插入最近局部区间，而非追加到末尾）
  - 控制点 LINE ⇄ ARC 切换；ARC 为控制点，相邻 ARC 会被规范化为 LINE
  - 选中非法 LINE 点时按钮不渲染（而不是 disabled）
  - FOLLOW / LOOK AT 连线
  - 缩放（按钮 / 滚轮），只改变视图不改变世界坐标
  - `category === "human"` 的资产用**人形组合体**（头 + 躯干 + 双臂 + 双腿）渲染，与建筑 / 家具等方盒资产区分
  - 演员头顶名牌渲染进场景（高分辨率贴图 + 各向异性 + 半透明圆角背板），视频导出也能录到、亮 / 杂背景上均清晰可读
  - Camera 视图下**任何机位代理都不入画**（含其它相机），只保留演员 / 环境资产本体与取景叠加
- Inspector
  - 当前意图 / 选中时间轴项 / 路径点数量与形态
  - Speed Curve：cubic-bezier 预设 + 双控制柄拖拽 + 速度条 + 播放头
  - State Revision 与 Director State JSON
- Camera（多机位）
  - 可任意增加机位：`＋ CAMERA`
  - Camera Intent：Target / Framing / View / Side / Lens / 默认 Motion
  - 每台相机拥有自己的 Camera Track：`STATIC / FOLLOW / ORBIT / DOLLY / CRANE / DRONE`（DRONE = 同时绕圈 + 升降 + 推拉的自由空中飞行）
  - 无人机机位：Scene Tree 的 `＋ DRONE` 一键生成航拍机（默认 high 机位 / 24mm / DRONE 运镜）；也可在 Inspector 把任意相机切到 Drone 平台（自带基础飞行高度、不受地面约束），Director View 以四旋翼代理显示
    片段在 Timeline 上拖动改时间、边缘修剪时长、可单独编辑速度曲线
  - 运镜参数：ORBIT 角度、DOLLY 距离系数、CRANE 高度
  - Director View 显示相机代理、视锥与整段运镜轨迹
  - Camera View：通过当前机位取景，带三分法 / 中心 / 安全框与画幅比遮幅
  - 项目级 Master Ratio：16:9 / 2.39:1 / 1.85:1 / 4:3 / 9:16
  - 段级 / 相机级属性：CameraMove 的 `framing / view / side / lens` **留空 = 继承相机级**，填值 = 该段独立生效；段级下拉首项 `(camera default)` 即回退为继承，存在段级覆盖时相机级区域会给出 `⚠` 提示
  - 相机改名：Scene Tree 与 Timeline 的相机标签均可**双击改名**（id 不变，仅改显示名），导出文件名随之变化
- Timeline
  - 顶栏右上角放置 `Scene Duration (s)`（场景最大时长，成片导出与时间轴刻度基准），左侧轨道标签列（对象 id）宽度默认 190px
  - 每个对象一条轨道，Segment / Constraint 自动生成 Clip，轨道末尾「＋」可加腿（append 新 MOVE，默认 2s / 2 单位 stub）
  - 每台相机一条轨道，demo 预置 CAM_A 两条 CameraMove（FOLLOW / ORBIT）+ smooth 交接；轨道末尾「＋」可追加 CameraMove
  - 拖动 Clip 改变时间（不改变空间几何），拖边缘修剪时长
  - Segment Clip 显示缓动缩略图
  - 轨道标签过长时截断为省略号（悬停显示全名）；标签可作把手上下拖动调整行顺序
  - 播放头拖拽定位，Play / Home / Reset
  - 播放到「最后一个有内容的时刻」（segment / constraint / camera move 的最大 `timeEnd`）自动结束，并把播放头重置回第一帧；从末尾按播放会先回到第一帧
- Assets（资产）
  - 一切被拍对象与环境物统一抽象为资产：human / animal / vehicle（agent，可运动、可作目标）/ building / furniture / nature / prop（set，静态环境）。
  - 每个资产有默认体块（footprint w×d×h）+ 朝向；Scene Tree 的 `ADD ASSET` 面板按类别一键摆放，Inspector 可改 role / rotation / 体块尺寸 / 删除。
  - 静态环境资产参与遮挡（红色 BLOCKED 高亮 + 相机→目标视线，被挡红虚线 / 通畅淡青）与行动路线绕障（橙色虚线导航层 = agent 实际行走路线，已接入运动求解）。
  - 摆放碰撞：set ↔ set 重叠时沿最小穿透轴自动分离到刚好不碰（agent 不参与）。
  - demo 预置 `BLD_A`（楼）、`TBL_01`（桌）演示环境，以及 `BLD_B`（刻意挡在 CAM_A → M17 视线上）演示遮挡。
  - 资产可锁定：Scene Tree 行内或 Inspector 一键 `Lock`，锁定后不可拖拽移动（防误触），仍可点选解锁；Director View 中显示 `LOCKED` 标记。
- 片场 / 场景页（多场景）
  - 顶部 tab 栏管理「场景页」：新建（空白）/ 切换 / 双击重命名 / × 删除（保留至少一个）/ ⧉ 复制 / 拖动排序。
  - 片场名可在 tab 栏左侧编辑（仅作工程统称，不另成层）。
- 场景持久化
  - 每张场景页独立 localStorage key（由片场 manifest 索引），切换不丢页；旧的 v2 单场景存档首次启动自动迁移为「一个场景页的片场」。
  - 顶栏 Export / Import 改为整片场（manifest + 全部场景页 JSON）；旧的单个场景文件仍可导入（当作当前场景页替换）。自动保存由「场景页内容 revision + 片场结构」任一变化触发。
- 视频导出（Previs）
  - 顶栏 `Render Video`：对当前场景逐台相机渲染其 POV（Camera View），确定性离线逐帧渲染，每台相机输出一条视频（`<场景名>_<相机名>.mp4`，对齐 Baseline §1352 多机位批量）。
  - 直出 MP4：使用 WebCodecs（`VideoEncoder` + H.264/avc）逐帧编码 + `mp4-muxer` 封装，画幅精确遮幅、确定可复现；浏览器不支持 WebCodecs 时自动回退 WebM（MediaRecorder），保证总能出片。
  - 导出期间切换为 Camera View 逐帧推进，结束后恢复导演视图与播放头。
  - 也封装为 **Previs MCP Server**（`mcp-server/`）：对外暴露 `render_previs(sceneJson)` 工具，LLM 可在对话里把场景 JSON 直接渲染成预演视频（详见下文「MCP / Previs MCP Server」）。
- 运动求解
  - 位置 = Segment（路径里程 × 速度曲线）
  - 路径被静态环境（set 资产）阻挡时自动绕行：拐角可见图 + Dijkstra；端点落在障碍内会推到外边缘
  - FOLLOW 在约束开始时刻捕获相对偏移，之后保持该偏移
  - 无驱动时保持最近一次驱动结束姿态，不弹回 ORIGIN
  - Body Motion（步态循环）与整体位移（Motion Curve）分离

- Actions（动作片段 / 自定义动作）
  - 演员在时间轴上有一条独立的「动作」行（`DirectorState.actions`），与 segments（位移）、constraints（意图）并列，作为第四层叠加到求解结果上。
  - 内置 `kind`：stand / sit / crouch / wave / point / talk（静态或周期性手势）+ walk / run（步态：只决定「怎么走」，「去哪里」由 MOVE 决定）。
  - **自定义动作是 kind 的一个选项**：Inspector 的 Kind 下拉里选「＋ 自定义…」→ 弹窗中调关节角 → **命名 → 保存**，写入 `DirectorState.customActions`（随场景自动持久化）并自动应用到当前片段。
  - 保存后按名称出现在任意演员的 Kind 下拉里可直接复用；片段只记 `customId`，**改一次库、所有引用它的片段同步生效**。片段已应用自定义动作时，面板给出「编辑」入口回到弹窗继续调整（同 id 覆盖，含改名）。
  - 时间轴 clip 标签显示用户起的名称（而非 `custom`），便于辨认。
- 组 / Group Dynamics（引力场，Baseline §58，最小原型）
  - 组不是文件夹，而是可被导演直接控制的**主体**：组内成员之间存在「引力场」关系——开启 `dynamics` 后，成员被拉向群体质心，并受「领队」（速度最大者）在引力半径内吸引，形成关系驱动、而非同步动画的群体运动。
  - 数据模型：`DirectorState.groups: DirectorGroup[]`（`id / name / color / members / dynamics / cohesion / influenceRadius`）；`CameraObject.groupId` 可直接引用组，相机以 GROUP 取景并实时跟随成员变化。
  - 求解（`solver.ts`）：在 Segment / FOLLOW / Hold 基础运动之上，额外叠加一层引力场偏移；通过 `applyDynamics` 开关避免递归与反馈，FOLLOW 偏移按「作者态」几何捕获、不受扰动。
  - 朝向传播（Emergent Alignment）：组内成员的**面向**按「距离越近权重越高、远处采样时间延迟更久」加权对齐到邻近成员——领队（速度最大者）一旦转向，转向会像波一样沿群体传开（近处立刻跟、远处延迟跟），这是关系驱动、而非同步脚本动画的涌现特征（`groupHeadingInfluence`，波速 `WAVE`、延迟上限 `MAX_DELAY` 可调）。
  - 用法（左侧 GROUPS 面板）：`＋ 新建组` → 在 OBJECTS 选中对象后点 `＋加入选中` 拉进组 → `相机取景` 让当前相机框住整组；`引力场` 开关 + 聚拢 / 半径滑块调节涌现强度；导演视图内用同色连线画出组关系网络（开引力场高亮、否则灰显）。
  - demo 预置 `TEAM_ALPHA`（M17/M18/M19，引力场开），`CAM_DRONE` 已改为 GROUP 取景该组，刷新即可见效果。
  - 涌现演示场景 `群体涌现转向`：4 人小队先并行前进，领队在 t=3s 突然 90° 北转；**无任何 FOLLOW 约束**，组员纯靠引力场（聚拢 + 领队吸引 + 朝向传播）被「卷」着延迟转向，切到 `CAM_SWARM` 俯视即可清晰看到这道转向波。
  - 行进避障（过地形）：编队在行进 / 变阵途中遇到静态障碍时，**只让被挡的队员局部让位**，未挡的完全保持原编队位置；不再把整队塌缩成单列。让位在**队伍局部坐标系**里决策，一律沿「侧向」推开、**前向坐标不变**，因此队员不会被往后推、不丢前进进度（不会"放弃原路线"）。
    - **小障碍 → 分流贴两边过**：障碍窄到编队能「骑」过去（左右两端都伸到障碍轮廓外）时，槽位在障碍中心左侧的队员贴左沿、右侧的贴右沿，像水流绕石，过完自然合拢回编队。
    - **大障碍 / 长墙 → 整队绕同一侧**：无法分流时全队走远离障碍中心的一侧；侧移距离过大（>6m）则回退到世界轴最小穿透推出，保证不穿模。
    - 侧别由**编队槽位的侧向偏移**判定（时间的纯函数），故求解器仍无状态、可确定性复算、不会左右抖动。避让位移直接叠加在最终期望位上、不经惯性低通，避免被甩动抵消而「看着让了却仍穿过去」。
  - 变阵「绝不倒退」：编队切换过渡会整体前移新阵型，使每个队员的目标前向位置都不小于其起始位置——即**绝不为了排队形而向后倒退**，没到位的队员一律向前归位（可越过前方已就位队友）。团队（Group）行也支持锁定：锁后编辑态下拖不动队首（即整队不可被拖拽移动），播放时仍按轨迹行进。

- 时间层 / 子弹时间（Time Stratum）
  - **两种时间**：`DirectorState.timeScale` 是全局总闸（整部片子放慢，时间轴刻度不变）；
    `DirectorState.strata` 是**世界内部的分层时钟** —— 慢速只作用于挂在该层的对象。
  - **核心语义：段的 `timeStart/timeEnd` 属于「层内时间轴」**。求解时先把导演时间
    `t` 映射为层内时间 `g(t) = ∫₀ᵗ scale(u) du`（`engine/timeMap.ts`，预计算 Simpson 积分表，
    O(1) 可 scrub）再查段。于是 0.05x 层上一段 0.4s 的弹道会在片子里占 ≈4.2 秒。
    **高度解算也走这条映射**（`pathHeightAt` 内部换算）—— 漏掉的话子弹会找不到自己的段、
    一路贴着地皮走（`baseY` 在有段时被忽略，恒定高度要用 `MoveSegment.cruiseY`）。
  - **约束 / 动作 / 相机不分层** —— 摄影机是「现实侧」，子弹时间里照样实时推进（电影如此）。
  - 斜坡（`TimeRamp`）带自己的起点/终点流速 `fromScale`/`toScale`，故
    `1x →缓入→ 0.05x →（子弹飞完）→ 0.05x →缓出→ 1x` 四段都能表达；
    层基准 `scale` 只在无斜坡时生效（= 常态），所以**时间慢下来之后回得去**。
  - 无 `strata` 的旧场景**逐值不变**（`g(t) = t`）；1x 场景不多开 Timeline 轨道、后期参数归零。
  - UI：Inspector 底部「Time — 时间」面板（全局倍率 / 时间层列表 / 斜坡编辑 / B 预设一键装）；
    选中对象时「资产 Asset」组顶部有「时间层 Time」归属下拉；
    Timeline 为每条慢层开一行，画出**流速曲线**（对数纵轴）与可拖的斜坡带 + 播放头处的实时倍率读数。
  - B 方案（`engine/bulletTime.ts`）：5 个命名预设（标准 / 经典 / 深度定格 / 柔和慢动作 / 甩尾回弹），
    一键装好时间层与两条斜坡。`addAsset("projectile")` 会**自动**把新子弹挂进慢层 ——
    放下即处于子弹时间，不必先建层再改归属。
  - 视觉：子弹渲染为**曳光弹体**（`WorldView` 的 `ProjectileRig`），尾迹长度按
    `世界速度 / 层流速` 计算 —— 流速越低尾迹越长越亮，于是「时间被拉丝」成了可见的物理量；
    镜头视角在慢层时自动把 `ChromaticAberration + Bloom + Vignette` 的参数按 `1/rate` 抬起来
    （**恒挂不条件增删**，见 `CameraLook` 的注释），实时场景像素级保持原样。
  - 示例场景：`scene_examples/子弹时间.json`（由 `npm run gen:bullet` 生成 ——
    两条时间轴的换算手写极易抄错，脚本保证与预设永远一致）。
  - 自检：`npm run check:3d` 的 [37][38] 组钉住三条曾真实破过的不变量 ——
    层内时间严格单调（破了会抖）、`g(t) = ∫rate`（曾偏 0.16s）、缓出后回到 1x（曾回不去）。

### 怎么看子弹时间

**必须切到 Camera 视图**——Director 俯视图里子弹只有一个小点，看不出任何效果。

1. 顶部场景页 tab 选「**子弹时间 · 走廊**」（首次打开若 tab 栏没有，点 tab 栏右侧 `↺`
   用磁盘示例覆盖本地存档；`scene_examples/子弹时间.json` 需要先存在，跑 `npm run gen:bullet`）。
2. 视口右下角把 **Director → Camera**（快捷键在视图切换按钮上）。
3. 按 `Play`。**看 0.3s → 4.3s 这一段**：人物在跑，而三道曳光齐胸凝在画面里几乎不动。
4. 时间轴最上面那条「标准子弹时间」轨道会画出流速曲线，播放头处实时读 `1x → 0.050x → 1x`。

一键出图（无需手动切场景 / 定位时间）：

```bash
npm run dev            # 另开一个终端
npm run shot:bullet    # 打开无头浏览器 → 截图到 .shots/，并打印流速读数与页面报错
```

这个脚本会先点 `↺` 覆盖 localStorage —— **不点的话读到的是旧存档，改了
`scene_examples/` 也看不到变化**（这个坑踩过两次）。它同时是子弹时间的**可视化回归**：
构图不对、相机埋墙、尾迹不发光、`Maximum update depth exceeded` 之类的接线问题，
`check:3d` 一个都测不出来，只有真跑浏览器才看得见。

### 接线压力测试（Canvas 生命周期）

```bash
npm run dev
npm run stress:bullet   # dev 或 preview 都行
```

`shot:bullet` 走的是**顺利路径**，撞不到真正的风险点。这个脚本专门锤状态切换，
并收集**所有** pageerror / console.error。

| 阶段 | 锤什么 | 对应的真实风险 |
|---|---|---|
| 1 | 连续刷新 3 次 | `<canvas>` 反复重建 |
| 2 | Director ↔ Camera 切 12 次 | `EffectComposer` 整棵挂载 / 卸载 |
| 3 | 场景页切 10 次 | `strata` 整层换掉 |
| 4 | 加 / 删时间层 6 轮 | 后期参数要在层被删光后回到 1x |
| 5 | 播放中拖播放头 60 次 | 每帧重算位置 + 后期参数 |

它防的是这一类错误：`Uncaught TypeError: Cannot read properties of null
(reading 'addEventListener')`，抛在 r3f 的 `connect` / `onCreated` 里 —— 那是
**Canvas 生命周期**出问题（`<canvas>` 已经不在了，r3f 还在往上挂事件监听）。
一旦出现，**刷新页面**能好，但只要 HMR 期间再次触发就会复发。

> **HMR 中间态**：开发时改了 `WorldView.tsx` 之类的文件，Vite 会把**当下的代码**热推给
> 所有打开着的页面。如果此刻文件处于「还没改完」的状态（比如引用了已删除的变量），
> 你正在看的页面就会直接抛错。这不是代码 bug，**刷新即可**。要避免就等一轮改完再刷新。

### 示例场景为什么这样构图（都是踩出来的）

- **相机必须 `STATIC`**：原本给了 22° ORBIT，结果镜头跟着人物环绕 + 人物自己在走，
  把子弹在**屏幕**上推了 250px —— 世界坐标里它 1.4s 只挪了 0.25m（慢动作确实生效），
  看起来却像在快速飞过。子弹时间的观感全靠「人快、子弹凝」的对比，镜头一动这个对比就没了。
- **人物必须 `run` 不能 `walk`**：走（0.9 m/s）时屏幕速度差只有 3 倍，像"子弹稍微慢一点"；
  跑（3.2 m/s）差 ~18 倍才对得上电影。
- **机位用 `side` 而不是 `back_3_4`**：3/4 侧会让横向飞行的子弹沿视线退远，纵向透视把慢动作压没了。
- **两台相机都 `STATIC`**：让导演自由切换对照，不会因镜头自动而误判速度。
- **`CameraObject` 没有 `x/y/z` 字段**：机位由 `cameraSolver` 按 `framing`/`view`/`side`/`lensMm`
  解算。写死坐标既不生效，又容易把镜头塞进墙体（Camera 视图全黑只剩名牌）。
  焦距字段是 `lensMm`，不是 `lens`。

### 子弹时间：一句话定义与结构

> **世界的时间被冻住，但相机还在自由移动。**

这句话有**两个可测的量**，两条都要成立：

```text
冻结窗口内   人物世界位移   1.10m / 8s  = 0.14 m/s   （"冻住"）
冻结窗口内   相机路径长度   24.48m                    （"自由"）
                                          比值 ≈ 22 倍
```

对应的场景结构只有一条规则：

```text
世界（人物 / 子弹 / 场景）  →  挂在时间层上（0.05x）⇒ 冻住
相机 + 运镜                  →  不挂层，走导演时间（1x）  ⇒ 自由运动
```

**相机不需要特殊处理**：`CameraObject` 根本没有 `stratumId` 字段，所以"相机不会被冻住"
是结构上的保证，而不是靠谁记得别写错。

对应地，`timeScale`（全局总闸）在这个场景里**必须是 1** —— 它一旦不是 1，摄影机也跟着慢，
"相机自由运动"就不成立。「时间处理」（`shotLooks.ts`）那种"整帧压慢"是另一条路，
两条不能混用。

### 示例场景

场景页「**子弹时间 · 世界冻结**」（`scene_examples/子弹时间.json`，`npm run gen:bullet` 生成）。
冻结窗口 **0.15s → 8.15s**（8 秒，占 9 秒镜头的 89%），三台相机：

| 相机 | 运镜 | 用途 |
|---|---|---|
| `CAM_ORBIT` | 环绕 **270°** / 9s ≈ 30°/s | **主镜**。冻结的 8 秒里绕过约 240° |
| `CAM_CRANE` | 升 7.5m + 环绕 55° | 竖直视差 |
| `CAM_LOCK` | 静止 | **对照**。同一冻结世界，相机不动 ⇒ 画面完全凝固、没有任何拖影 |

看主镜与固定镜的对比，这是最直接的验证：**唯一差别是相机有没有动**。

```bash
npm run gen:bullet     # 重新生成场景（含结构自检，不合格不写盘）
npm run shot:bullet    # 拍冻结期内 5 帧 + 三机位对照到 .shots/
npm run check:3d       # [40] 组用 objectPosition / solveCamera 验那两个量
```

`[40]` 组是这套 demo 的**核心命题回归网**，钉住：

- 所有 agent 都挂在慢层（否则是"只有子弹慢"，不是世界冻结）
- `timeScale = 1`
- 冻结窗口内人物位移 < 2.5m
- 同一段行程：挂层耗时 / 不挂层耗时 > 5 倍（实测 10 倍）
- 相机路径长度 > 12m，且与人物位移比值 > 20
- 流速冻结期 0.05x → 解冻后回到 1x

### 三个把 demo 做成"慢镜头"而不是"冻结"的坑

1. **段窗口必须按现实速度填。** 人物段照抄子弹的层内窗口跑 9m，层内速度就成了
   14.5 m/s（正常跑速 3.2 的 4.5 倍），世界里人物以 0.72 m/s 走完全程 —— 那不是冻结。
2. **段窗口必须等于冻结期在层内轴上的**实际**长度。** 用 `冻结秒数 × 流速` 去估会偏
   （缓入斜坡期间流速从 1x 往下掉，层内时间推进飞快，0.15→0.27s 就吃掉 0.197 层内秒）。
   真实值 0.25 层内秒，按 0.4 填的话子弹会在导演 4.3s 就飞完，后面 3.7 秒画面里一颗都没有。
   现在用 `stratumLocalTime` 直接算。
3. **相机不能设成 STATIC。** 为了让"人物动 / 子弹不动"的对比看得见而固定相机，
   等于亲手删掉"相机自由运动"这半边 —— 而那半边才是子弹时间的招牌。

## 启动

```bash
npm install
npm run dev
```

默认地址：

```text
http://localhost:4173
```

## 目录

```text
mcp-server/         # Previs MCP Server：把场景 JSON 渲染成视频，供 LLM 在对话里出片
skills/             # previs skill：简版 brief → compileSpec.mjs → DirectorState JSON
src/
├── app/           # 应用壳：布局、播放循环、快捷键
├── components/    # ObjectList / WorldView / Inspector / EaseEditor / Timeline / RadialRing
├── domain/        # Director Schema
├── engine/        # ease / path / solver / pick / timeline / demoShot
└── state/         # Zustand Store
```

## MCP / Previs MCP Server

把「导演场景 JSON → 预演视频」的能力包装成 MCP 工具，供 LLM 在对话里直接出片（`mcp-server/`，细节见其独立 README）。

### 工具 `render_previs`

| 参数 | 类型 | 说明 |
|---|---|---|
| `scene` | string (JSON) | `DirectorState` 单场景，或 `{ manifest, scenes }` 整片场 |
| `camera` | string? | 相机 id；省略则录第一台相机 |
| `fps` | number? | 帧率，默认 24（1–60） |
| `appUrl` | string? | Web App 地址，默认取 `PREVIS_APP_URL` / `http://localhost:5173` |

返回视频文件的本地绝对路径，并附带 `file://` 资源；渲染为**实时 1x**，耗时 ≈ 场景时长。

### 原理（复用现有渲染，零重写）

```text
LLM ──(MCP/stdio)──> render_previs(sceneJson)
                        │
                        ▼
                  MCP server（mcp-server/index.mjs）
                    ├─ 起本地 HTTP 接收器（视频落盘到临时文件）
                    ├─ Playwright 启动无头 Chromium，加载 Web App (?headless=1)
                    ├─ 调 window.previsRender({ scene, camera, fps, receiver })
                    │     App：导入场景 → 录制指定相机 POV（MediaRecorder）→ 上传接收器
                    └─ 返回视频文件绝对路径（file:// 资源）
```

Web App 侧只需 `?headless=1` 时挂上 `window.previsRender`（见 `src/engine/headlessApi.ts`）。

### 运行与接入

1. 跑起 Web App（MCP server 需要能访问它）：仓库根 `npm run dev`，默认 `http://localhost:5173`。
2. 安装 MCP server 依赖：`cd mcp-server && npm install --ignore-scripts && npx playwright install chromium`。
3. 启动：`cd mcp-server && npm start`（stdio 传输）。

客户端（`Claude Desktop` / `CodeBuddy` 等）配置示例：

```json
{
  "mcpServers": {
    "directdesk-previs": {
      "command": "node",
      "args": ["/绝对路径/mcp-server/index.mjs"],
      "env": { "PREVIS_APP_URL": "http://localhost:5173" }
    }
  }
}
```

### 配合 Skill 出片

`skills/previs/` 提供 `SKILL.md`（SOP + 简版场景 spec 速查 + 镜头工艺要点）与 `compileSpec.mjs`（把简版 brief 编译成 `DirectorState` JSON），降低 LLM 手写完整 schema 的负担。

流程：**用户创意 → brief → `compileSpec.mjs` → `DirectorState` JSON → `render_previs` → 视频**。

## 数据关系

```text
OBJECT(ORIGIN)
   ↓
SEGMENT(MOVE) ── points ── ease ── timeStart / timeEnd
   ↓
CONSTRAINT(FOLLOW / LOOK_AT)
   ↓
TIMELINE (view)
   ↓
SOLVER → PREVIEW
```

## 说明

本版聚焦还原原型交互闭环（Director 意图 → 求解 → 实时预览），并已接回部分原被移除的能力：

- 本地持久化：已重新实现为片场/场景页 per-page localStorage（v3），见上文「场景持久化」与 Baseline §73。
- Previs Export：已重新实现为 Previs 视频导出（多机位批量、WebCodecs 直出 MP4 + WebM 兜底），见上文「视频导出」与 Baseline §74。
- MCP 对外能力：场景 JSON → 视频已封装为 `render_previs` MCP 工具（`mcp-server/`），并配 `skills/previs/` 的 brief 编译器，见上文「MCP / Previs MCP Server」。
- 多机位：已在 Camera 章节实现（多相机 + 各自 Camera Track + 交接）。
- 待接回：Camera Solver（独立镜头求解）、Undo-Redo、Camera Interest、AI Direction Package——建议在 Segment / Constraint 模型稳定后继续。
