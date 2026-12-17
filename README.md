# xr-debug-console

MIX 的空间会话会启动用户服务 `xr-debug-console.service`。在同一私有 IPv4 网络打开头显地址的 `:8090` 端口，使用会话用户配置目录下 `xr-debug-console/operator.token` 中的令牌登录。首次启动生成 32 字节随机值，文件权限为 0600。实时监控按请求读取 Direct 完成时序；显示与相机预览仅在操作员打开预览时读取。开发者终端默认关闭。


观测和管控共用 `xr-debug-server` 及同一侧栏。HTML、样式与脚本内置于服务。用户服务运行在 `xr-cognitive.slice`。手工启动可指定 `--listen`、`--port` 和 `--token-file`。默认监听回环。操作员在登录表单输入令牌，页面仅在内存中持有凭据。

- **观测**包含 Direct 完成时序、Bento 指标、热控、3D 轨迹、左右手柄与光学手追，以及按需 WebRTC、JPEG 和相机矩阵。

- **系统设置**通过 `xr-settingsd` 的实际 socket 读取和更改天象、伴生体、快照申请权限以及设备公开的无线、蓝牙、音频、背光和电源选项。最多显示 64 条私密快照申请审计结果。
- **空间桌面**通过共享 `xr-component-ipc` 客户端执行启动、聚焦、关闭、布局、文本与会话剪贴板操作。WM 回执决定结果。可选的快照字段按需返回 A2XRUI 部件种类。提交增量来自 WM 的真实 SHM 计数。
- **知微助手**与**系统设置**共用 `POST /api/settings`。通过 `zhiwei` 操作选择供应商、切换模型、验证密钥、获取模型与检查 DSH 更新。通过 `zhiwei_task` 操作提交、查看、取消任务或重开最近的结果。交接前可编辑带来源的文字草稿。使用本机连接或同端口 SSH 转发（如 `ssh -N -L 8090:localhost:8090 USER@HEADSET`）管理 API Key、安装更新及使用独立登录的辅助引擎。局域网明文页面禁用密钥输入。工作台只显示密钥是否已保存。
- **融合与运维**复用 Synapse 的五域握手、状态、冻结及唤醒请求。会话管理器返回可切换的已安装模式。页面按需读取两个切片的内存和累计 CPU 时间以及用户服务状态。独立虚拟回放的显式启动、800 Hz 输入、录制及关停流程见[隔离回放](docs/isolated-replay.md)。
- **媒体与日志**默认提供用户的 Videos 和 XR 日志目录。服务器逐级打开本机目录并校验归属，拒绝符号链接及多硬链文件。上传和下载均流式传输。单次上传最多 512 MiB，完整写入后原子发布，同名文件保留。

**开发者终端**默认关闭。启用时，管理员需将操作员加入 `xr-debug-operator`，为系统侧 PTY worker 和用户侧工作台分别提供同一独立的 `xr-console-terminal` 凭据，并显式启动 `xr-debug-pty.socket`。在工作台用户服务的 override 中追加 `LoadCredential=terminal.token:xr-console-terminal`，保留 ExecStart 的监听和令牌参数，并添加 `--enable-terminal`。页面要求再次输入终端凭据，签发 15 秒有效的一次性 WebSocket 票据。PTY 由单独的无特权 DynamicUser 单元拥有，使用私有网络、IPC、设备与临时目录，隐藏普通会话 HOME、用户总线和原始设备目录。断开即回收 PTY 和 worker 控制组。DSH 的服务沙箱屏蔽 PTY 端点和工作台凭据目录。

使用 `backend/Cargo.toml` 的 release、offline、locked 构建，保留 `xr-protocols` 同级锁定检出。验证入口为 `tests/workbench.py RELEASE_DIR SETTINGS_BROKER`、`tests/terminal.py SERVER` 与 `tools/test-isolated-replay.py SERVER --scratch RUNTIME_DIR`。板端验收另外测量 RSS、CPU 和实际 72/90 Hz 呈现。


构建入口和依赖见下方；工程 Wiki/Blog 与跨仓库规划集中在 [openkylin-xr-docs](https://github.com/bitsk/openkylin-xr-docs)。

## 目录与构建

- frontend/: 现有 HTML/CSS/JavaScript。
- backend/: Rust HTTP/WebSocket、遥测、视频控制和 WebRTC；Cargo.lock 固定依赖。
- video/ 与 helpers/: 原生采集/编码、GPU 转换、相机与 OpenVR 观测工具。
- api/: 从现有实现整理的接口索引，生产者 wire 合同由对应仓库维护。

离线验证使用 `xr-debug-server --offline --listen 127.0.0.1 --token-file /private/generated/token`。服务使用回环监听及本地凭据。

MIX 配置同时安装 `xr-debug-video`。系统管理器监听仅供会话用户连接的 Unix socket。请求屏幕流、JPEG 或相机时，`xr-debug-media` 负责读取现有相机生产者 tap 及 KMS 画面，使用同一组编码器租约。该进程在最后一次媒体请求后自动退出。媒体信令、遥测与管控均通过调试台的同一 HTTP 端口。

相机/VR 时序观测 helper 可单独构建：`python3 tools/build_helpers.py --openvr-include /path/to/openvr/headers --output /new/helpers`，消费相邻 device-service 的采集 tap 头文件。`video/` 保留其原生编码/转换源码与历史配方，尚未统一成同一个便携构建入口。

## openKylin 打包

本仓库包含独立的 `debian/` 配方。使用目标发行线的干净构建环境运行 `dpkg-buildpackage -us -uc -b`，预先准备 Build-Depends 和离线构建输入。包构建、目标系统安装和设备验收分别记录。

当前迁移不自动启用竞争采集、切换活动运行时或写设备启动分区；已有验证基线继续保留。

设置专用 CARGO_HOME 后运行 tools/prepare-dependencies.sh 准备依赖。包构建复用同一缓存并使用 offline 模式。

## 光学手追状态

`GET /api/hands`、`/api/state.hand_tracking` 和 `/ws/state` 复用同一只读快照。
后端仅启动已安装组件的 `xr-hand-status --follow`，不复制手追的二进制协议，
不打开相机、不启动或控制手追。缺少可选观察器时返回 observer_unavailable。
状态区分连接、新鲜度及左右手的有效姿态；过期或断连后清空手势和位置，
浏览器再结合传输年龄上界执行本地失效。`detected` 仅表示最后一帧的来源标志，
`valid` 才是当前有效性。软件延迟为曝光到状态发布，不含屏幕扫描或完整有效手检测保证。
发布率按实际收到的去重状态包计数，不能把相机帧序号跳跃当成手追推理帧率。

页面在“空间与输入”显示左右手捏合/抓握状态、位置、软件延迟、年龄、序号，
并在原有三维空间叠加有效的 21 个模型关键点；不会声称这些是从 OpenXR 回读的 26 关节。
`openxr_joint_count=26` 说明已集成的标准接口布局，五掌骨的几何估计来源保持明确。

仅更新服务端和网页时可使用标准构建 profile `pkg.xr-debug.server-only`，
该 profile 用于通用镜像与无媒体的开发验证。MIX 镜像使用完整打包。
`XR_DEBUG_CARGO_TARGET_DIR`、`XR_DEBUG_TARGET_RUSTFLAGS`、`XR_CROSS_LIBDIR` 和
`XR_CROSS_SHLIBS` 可提供交叉编译输入；默认完整构建仍包含原生工具。

## openKylin WebRTC 插件

`xr-debug-gstreamer` 从 `dependencies/gstreamer-webrtc/source.lock.json` 固定的官方 ARM64 包中选择 5 个原样插件：WebRTC、DTLS、SRTP、SCTP 和 H264/H265 parser，保留完整上游版权说明。构建环境通过 `XR_GST_RUNTIME_DEB` 提供校验后的官方包。后端只在本进程注册私有插件目录，不修改全局 GStreamer 搜索路径。原生视频包依赖该组件及发行版的 nice/base/good 插件，不引入公共源依赖不齐的整个 bad 插件集合。

## Frame inspector and system capture

`performance.html` imports Shell timeline/summary JSON, shows per-frame CPU
stages, pose validity and optional GPU durations, and exports a Perfetto-compatible
Chrome JSON trace. System JSONL and sched_switch traces are optional; associate
only recordings with the same boot and monotonic clock.

`xr-perf-capture` collects bounded on-device process/system observations; optional
`--trace` uses an owned tracefs instance and `--perf` records CPU stacks. It never
starts XR or opens cameras. The existing OpenVR observer also accepts `--history`
as its fourth argument for per-frame history instead of the default 500ms snapshot.
See [the profiling guide](https://github.com/bitsk/openkylin-xr-docs/blob/main/wiki/frame-profiling.md).

The history observer records driver display timing declarations and decodes
additional predicted frames and throttled frames from the OpenVR flags. The
async flag only identifies the active mode; it does not establish that a frame
was warped or reveal the final warp pose. Shell timeline schema 3 adds separate
input and render view-location spans and paired runtime clocks; the inspector
shows both remaining prediction windows without treating their difference as
a measured sensor-age or optical-latency improvement.

Shell timeline schema 4 separates queue submission (`render_mono_ns`, nine
boundaries) from post-EndFrame fence waiting and cleanup (`retire_mono_ns`,
three boundaries). The inspector accepts both this layout and the older eleven
render boundaries, keeping CPU fence waits distinct from GPU execution.

调试台和本地视频服务从同一软件包安装 systemd 单元，监听所有 IPv4 接口；
网络地址变化后不需要修改地址配置或重启服务。请求目标必须是本机的私有/
回环地址或本机主机名，同源检查按本次连接的 Host 与实际本地端点计算。
视频代理使用回环连接；WebSocket 和视频请求不保存设备 IP。包安装不会
自动启用或启动服务，设备集成需提供原有令牌并启用所需单元。

### Dynamic head-turn measurement

On a MIX running the isolated replay desktop, map two Pluma windows side by side,
enable Direct frame timing and launch the private 800 Hz replay driver. Run
`tools/measure-dynamic-motion USER RUNTIME_DIR DIRECT_LOG NEW_OUTPUT_DIR` on
the headset for each physical display mode. The capture combines the monotonic
playback origin with the DRM VBlank sequence and DPU flip-completion events.
The four trajectories pivot both eyes about a point 0.10 m behind their centre.
The 18° reading arc moves the eye centre 31.3 mm from neutral. A 180° turn
has a longer chord. The runner rejects a busy replay driver or an existing
motion trace. Keep raw logs private. The acceptance repository's
`reduce-dynamic-motion.py` exports anonymous frame and scan-slot metrics.

For `WearerEntryStress`, start the isolated desktop with three mapped windows,
the Dock, window controls and the companion. Run
`tools/measure-wearer-entry-stress USER RUNTIME_DIR DIRECT_LOG NEW_OUTPUT_DIR`.
It starts CPU raster and GPU work in the application slice and vector searches
in the cognitive slice. The runner checks two consecutive 30-second GPU
temperature windows, records worker CPU accounting and removes its transient
units on exit. Use the same `--thermal-range MIN_C MAX_C` for both arms.
The trajectory has four 150°/s turns and 4 cm of independent translation.

When the rig already supplies these loads, pass `WearerEntryStress` as the
fifth argument to `measure-dynamic-motion`. For the independent native timing
sample, launch the same isolated Direct binary with `--replay-native-scenes`.
The reducer pairs its executable and trace digests with the normal run using
`--native-reference CAPTURE`. Include the installed renderer's normal run with
`--production-reference CAPTURE` to compare identical trajectories and scenes.
`--require-wearer-entry MTF_COMPARISON` requires the native reference and
enforces the frame, draw, retirement and 18-site optical gates.

For a separate diagnostic run, enable the existing `XR_SHELL_GPU_TIMING=1`
on the isolated native renderer. `DIRECT_NATIVE_TIMING` times a sky-only pass
and the complete scene from the same draw plan. Subtracting the former gives
the incremental surface cost, including blending. Both timestamp intervals
enclose entire render passes on tile-based hardware. This extra pass changes
the measured workload, so keep it disabled on both scored arms.

For MSM scheduling measurements, run `measure-wearer-entry-stress gpu-long --count 16`
on the board to calibrate one hardware draw to 15–30 ms. Reuse the
`GPU_LONG_READY` viewport with `--gpu-draw-size N` in both arms. The worker
synchronizes every draw and records its disjoint-checked GLES timer query.
For an externally managed pressure rig, run `gpu-long --size N` in the apps
slice, save stdout, and set `XR_MEASURE_GPU_SUBMITS=1` on the trace collector.
Run `msm_preemption.py CAPTURE WORKER_LOG` on the private capture to obtain
the actual draw-time distribution, submitting rings, scan queue delays, and
preemption triggers and IRQs. The GPU records elapsed time within a submitted
command buffer. The host separately measures its submit-to-fence interval.

The optional fifth argument selects `single-rgb`, `dual-rgb`, `android-nv12`
or `cinema`. For a window run, start the matching number of flat DMA-BUF
clients on the private Wayland display. The runner checks their FourCC, sets
their layout, checks binocular field coverage, replays both hands and the
head trajectory, and undoes the layout. Keep client content and refresh rate
identical across the baseline and candidate. Use the instrumented WM on both.

For cinema, start the isolated Direct owner with `--atw --openxr-clients --debug-replay`
in a dedicated `XDG_RUNTIME_DIR` named `xr-isolated-runtime`. Set
`A081_QVR_TRACKING_SOCKET=$XDG_RUNTIME_DIR/xr-debug-replay/app-head.sock`
before starting Direct and unset `A081_CONTROLLER_POSE_SOCKET`. Create its
private `xr-debug-replay/capture` directory and set `VULTRA_ATW_CAPTURE_DIR`
to that directory. Start the private replay driver and Dock. The runner launches
the flat demo, toggles the system menu twice, selects Exit with the virtual ray
and waits for the Dock. Keep the captured stereo attachments in the private
output directory. The reducer checks one projection draw per eye throughout
the cinema motion segment.
