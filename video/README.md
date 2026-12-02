# MIX H.264 / H.265 WebRTC 头显观看

当前 GPU 入口使用原生 C / GStreamer：KMS DMA-BUF → Vulkan 旋转/按眼采样及 NV12 转换 → 导出 DMA-BUF → Venus `dmabuf-import` → 已压缩 access unit 管道 → Rust HTTP / 信令 / WebRTC。原始 NV12 不经过信令后端，也不以整帧管道传输；仍映射 NV12 做完整内容去重，因此不称为全链路无 CPU 访问。输出 pitch 按 128 字节、luma scanlines 按 32 对齐，通过 GstVideoMeta 传递；GPU fence 完成后提交，四个有独立所有权的输出槽只在下游释放 GstBuffer 后重用，前一内容槽留到比较结束。采集仍是并发扫描读取，`atomic_snapshot=false`。

页面支持自动 / H.264 / H.265，以及双眼 / 左眼 / 右眼。默认选择 H.264 硬件编码；手动选择自动时优先 HEVC；浏览器未宣告 H.265、设备 HEVC 启动失败，或协商/初次解码失败时回退 H.264，并显示原因。原生双眼 3664×1920；原生单眼 1832×1920，只转换和编码选中眼。两种编码保留 1–100 Mbps 目标码率；双眼宽度超过 2560 时仍限制请求 30fps，单眼最高请求 60fps。请求参数不表示性能验收。

原生编码计时在 C 进程采样：编码器 sink pad → 编码解析后的 appsink；编码完成 → Rust 读完码流另列。`capture_complete_to_reader_us` 在原生通路包含编码，不能继续称为原始 NV12 管道耗时。浏览器指标仍独立显示解码、抖动缓冲和 ICE RTT；没有时钟同步的端到端测量。未使用 GPU 入口时，CPU helper 仍保留原始 NV12 管道作为兼容实现。

r1 原生通路实测：3664×1920/30fps/40Mbps 同条件浏览器 H.264 解码从20.22提升到29.50fps，采集完成→编码输出P50从57.57降到13.53ms；编码后码流传输P50 0.95ms。原生左/右眼浏览器32.33/31.96fps，丢帧增量0；本地验证浏览器不宣告HEVC，正常能力回退和测试注入的协商拒绝回退均通过。HEVC双眼与左右单眼分别150帧硬编、150帧软件解码，无解码错误；独立原生编码速率29.63/32.90/33.70fps，不是浏览器HEVC帧率。原始证据见 `reports/device/debug-hevc-mono-r1/`。以上均为短窗口，不是持续60fps验收。

现行入口是调试台的「视觉与相机」。登录后通过 `/video/api/session` 建立屏幕流。屏幕流和相机共用 `xr-debug-media.socket` 按需启动的媒体进程。JPEG 在同一面板内手动切换。

验收应记录同一实际会话的编码设备名/节点、NV12/H.264协商caps和PTS、采集/编码计数及浏览器 `getStats()` 累计值与差值。呈现使用 `requestVideoFrameCallback.presentedFrames` 和真实回调间隔；这是浏览器呈现统计，不是显示器物理扫描测量或头显到浏览器端到端延迟。静态内容、启动时间、断流和浏览器未提供的统计字段都需要单独说明。所有实机功能、帧率及回收结果仍以协调者保存的原始证据为准。

当前阶段计时在 `/video/api/session/<id>/stats` 的 `phase_latency` 中增加采集完成→后端读完整帧、读完→编码器输入、编码器输入→解析后的VCL输出，以及两个包含前述阶段的总时间。采集完成是helper完成GPU/CPU读回后、stdout传输前的真实 `captured_ns`；后续边界均取同设备 `CLOCK_MONOTONIC`。PTS仅用来精确匹配记录，不作为绝对时钟，也不按帧号补时。编码输出在 `h264parse` 的src probe入口计时，之后确认是真VCL AU，因此该阶段包含解析和调度，不是纯硬件编码耗时。

每个阶段只保留最近300次计时、全程计数、P50/P95/最大值。待匹配PTS最多1024条；重复键、未匹配输出、淘汰和时间顺序错误单独计数，不插值。采集→读完包括helper比较/复制、管道等待和后端读帧处理，不称为纯管道耗时。各阶段有包含关系，不能把其分位数相加。

浏览器分别显示本统计间隔的 `ΔjitterBufferDelay / ΔjitterBufferEmittedCount`、`ΔtotalDecodeTime / ΔframesDecoded`，以及实际选中ICE candidate pair的 `currentRoundTripTime`；字段缺失、计数重置或分母为0时显示未知。原始累计值和差值保留在 `mixVideoObservation.browser_latency`，定义遵循 [W3C WebRTC Statistics](https://w3c.github.io/webrtc-stats/)。这些值与设备阶段独立，不提供未经同步测量的单程或端到端延迟。阶段统计已实测：管道扩为 1MiB 后，采集完成→读完整帧的 P50 从 15.964ms 降为 5.025ms；这没有使真实视频达到 60fps。


全分辨率已在真实浏览器解码验证：3664×1920/30fps/40Mbps请求，热态短窗口实际解码21.63fps、浏览器丢帧增量0。2560×1342/60fps/37Mbps请求实测33.02fps，1280×672/60fps/8Mbps请求实测37.65fps。以上是独立短窗口，非持续性能承诺。原生档采集P50约19.27ms，采集完成至读完整帧28.32ms、编码输入至VCL输出17.39ms；分位数不能直接相加。证据 `reports/device/debug-ui-fullres-r1/`。

三相与屏幕流共用 `/run/mix-video-control` 的 1–4 路租约。调试台的「全部关闭」会禁止新建并撤销旧代会话。恢复操作解锁启动权限。使用全进程 Venus FD 扫描验证释放结果，并在关闭浏览器后复核媒体进程退出。
