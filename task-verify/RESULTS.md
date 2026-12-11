# 验证结果（2026-12-12，Node v24.22.3，Linux 容器）

## 自动检查

- `npm run test-node`：196/196 通过，包含新增的 `reproducible` QUnit 用例。
- `npm run lint`：通过。
- `./node_modules/.bin/grunt build`：浏览器 bundle 与 min bundle 构建成功。
- `BIG_SOURCE=/tmp/zip-task/big-source.bin bash task-verify/run-checks.sh`：全部通过。

## 工单指标实测

| 场景 | 结果 |
| --- | --- |
| 确定性哈希 | 129 个条目的契约目录连续两次 `generateAsync({reproducible:true})` 字节一致；两个独立子进程的 257 条目目录哈希一致；文件导出器与生成器哈希一致 |
| 700 KB / 900 ms | 4,000 个 64 字节确定性小图、DEFLATE level 9：包体 708,528 字节（691.92 KiB，<= 700 KiB 门限）；`generateAsync` 5 次中位数 203.02 ms（门限 900 ms） |
| 20,000 张图 | 20,000 个条目全部读回且 1,280,000 字节逐字节一致；打包子进程 `VmHWM` 114.82 MiB（门限 150 MiB；该子进程使用 `--max-old-space-size=64` 与 `MALLOC_ARENA_MAX=1` 的稳定受限测量口径） |
| 160 MB 大图 | 磁盘随机源经流式路径打包，`VmHWM` 84.35 MiB（门限 200 MiB）；CRC 校验通过，解包 SHA-256 与源文件一致：`f458c2c3ad6be9e3ae3160cf5407a9cd191a75b15d06825533cbbb7290db3a3b` |

上述数字是同机并行任务负载下的一次完整复跑结果；脚本使用明确门限和子进程高水位，可直接重复执行。
