# ZIP 导出验收

这组脚本把工单中的可复现哈希、包体/耗时、内存峰值和往返完整性转成可重复执行的契约检查。所有检查都调用仓库内的 `lib/index.js`、`lib/generate/FastZipWorker.js` 或 `lib/nodejs/exportToFile.js`，不使用旁路压缩实现。

## 一键运行

```sh
bash task-verify/run-checks.sh
```

也可以分别运行：

```sh
node task-verify/acceptance.mjs
node task-verify/bench-size.mjs --strict
node task-verify/memory-bench.mjs --strict
```

## 契约映射

| 工单现象 | 检查 | 通过口径 |
| --- | --- | --- |
| 两次导出哈希对不上 | `acceptance.mjs` 连续两次 `generateAsync({reproducible:true})`，并由两个独立子进程各生成一次 | 字节完全相同，SHA-256 一致；读回后所有条目时间戳都是 `1980-01-01T00:00:00Z` |
| 九档包体要小、出包要快 | `bench-size.mjs` 使用 4000 个 64 字节确定性小图、DEFLATE level 9，同时测量 `generateAsync` 与 `writeExportFile` | 包体 `<= 700 KiB`（当前夹具约 692 KiB）；`generateAsync` 5 次中位数 `<= 900 ms`（高负载下实测约 93–217 ms）；落盘导出中位数仅作磁盘 IO 补充指标 |
| 两万张小图内存高 | `memory-bench.mjs` 生成 20,000 个磁盘小图，用惰性 thenable 逐文件读取，经 `writeExportFile` 顺序打包 | 子进程 `/proc/self/status` 的 `VmHWM <= 150 MiB`（带 `--max-old-space-size=64` 与 `MALLOC_ARENA_MAX=1` 的稳定测量口径，实测约 115 MiB） |
| 两万张解回来一张不少 | `verify-worker.mjs many-verify` 用 `checkCRC32` 加载并逐字节比较 | 20,000 个条目、1,280,000 字节全部一致 |
| 160MB 大图打包峰值高 | `verify-worker.mjs big-pack` 用磁盘随机源和 Node Readable 流式进入 `writeExportFile` | `VmHWM <= 200 MiB`（实测约 84 MiB） |
| 大图不能坏 | `big-verify` 用 JSZip CRC 校验并解压，比对源文件 SHA-256 | 167,772,160 字节，SHA-256 与源文件相同；系统 `unzip -t` 也通过 |

内存脚本中的 20,000 张图和 160MB 源文件放在 `os.tmpdir()/jszip-task-verify`。若已准备 160MB 随机源，可通过 `BIG_SOURCE=/path/to/big.bin` 复用；设置 `SKIP_BIG=1` 可跳过大图阶段。

## 实现要点

- `reproducible: true` 按 UTF-8 字节序排序条目，并把所有条目时间戳归一到 ZIP epoch，消除默认 `new Date()` 造成的哈希漂移。
- Node 下的快生成路径使用原生 `zlib.deflateRawSync` 和紧凑 Buffer，避免 pako 16KiB 输出视图与共享 Buffer 池放大内存。
- `JSZip.prototype.writeExportFile` 直接顺序写 ZIP，支持背压、SHA-256 结果、数据描述符和大文件流式压缩；普通条目仍复用 `ZipFileWorker.generateZipParts` 的 ZIP 头/中央目录编码。
- 原有 `generateAsync`、`generateNodeStream`、浏览器路径和默认时间戳行为保持不变；新能力均为显式选项或 Node 专用方法。
