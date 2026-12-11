"use strict";

import {spawnSync} from "node:child_process";
import path from "node:path";
import {parseJsonLine} from "./lib/fixtures.mjs";

const strict = process.argv.includes("--strict");
const workerPath = path.join(import.meta.dirname, "workers", "verify-worker.mjs");
const manyLimitMb = Number(process.env.MANY_MEMORY_LIMIT_MB || 150);
const bigLimitMb = Number(process.env.BIG_MEMORY_LIMIT_MB || 200);

function runWorker(args, options = {}) {
    const result = spawnSync(process.execPath, args, {
        encoding: "utf8",
        env: {...process.env, ...(options.env || {})},
        timeout: options.timeoutMs || 240_000
    });
    if (result.status !== 0) {
        throw new Error(`worker ${args[args.length - 1]} failed: ${result.stderr || result.stdout}`);
    }
    const value = parseJsonLine(result.stdout);
    if (!value.ok) throw new Error(`worker returned failure: ${value.error}`);
    return value;
}

function gate(name, pass, detail) {
    console.log(`${pass ? "PASS" : "FAIL"}  ${name} -- ${detail}`);
    return {name, pass, detail};
}

async function main() {
    const checks = [];

    const manyPack = runWorker([
        "--expose-gc",
        "--max-old-space-size=64",
        workerPath,
        "many-directory"
    ], {
        env: {MALLOC_ARENA_MAX: "1"},
        timeoutMs: 180_000
    });
    checks.push(gate(
        "20,000 image pack peak RSS <= 150 MiB",
        manyPack.hwmMb <= manyLimitMb,
        `${manyPack.hwmMb} MiB high-water; archive ${manyPack.size} bytes; sha256 ${manyPack.sha256.slice(0, 16)}...`
    ));

    const manyZipPath = manyPack.filePath;
    const manyVerify = runWorker(["--expose-gc", workerPath, "many-verify", manyZipPath], {
        timeoutMs: 180_000
    });
    checks.push(gate(
        "20,000 images round-trip exactly",
        manyVerify.entries === 20000 && manyVerify.checkedBytes === 20000 * 64,
        `${manyVerify.entries} entries, ${manyVerify.checkedBytes} bytes checked; ${manyZipPath}`
    ));

    let bigPack = null;
    let bigVerify = null;
    if (process.env.SKIP_BIG !== "1") {
        bigPack = runWorker(["--expose-gc", workerPath, "big-pack"], {
            env: process.env.BIG_SOURCE ? {BIG_SOURCE: process.env.BIG_SOURCE} : {},
            timeoutMs: 300_000
        });
        checks.push(gate(
            "160 MiB image pack peak RSS <= 200 MiB",
            bigPack.hwmMb <= bigLimitMb,
            `${bigPack.hwmMb} MiB high-water; archive ${bigPack.size} bytes`
        ));

        bigVerify = runWorker(["--expose-gc", workerPath, "big-verify", bigPack.zipPath, bigPack.sourcePath], {
            timeoutMs: 300_000
        });
        checks.push(gate(
            "160 MiB image round-trip SHA-256 matches source",
            bigVerify.ok && bigVerify.bytes === 160 * 1024 * 1024,
            bigVerify.sha256
        ));
    }

    const report = {
        manyPack,
        manyVerify,
        bigPack: bigPack ? {
            hwmMb: bigPack.hwmMb,
            size: bigPack.size,
            sha256: bigPack.sha256,
            zipPath: bigPack.zipPath || bigPack.filePath
        } : null,
        bigVerify,
        checks
    };
    console.log(JSON.stringify(report, null, 2));

    const failed = checks.filter((check) => !check.pass);
    if (failed.length) {
        console.error(`MEMORY/ROUNDTRIP BENCH FAILED: ${failed.map((check) => check.name).join("; ")}`);
        if (strict) process.exitCode = 1;
    } else {
        console.log("ZIP MEMORY/ROUNDTRIP BENCH OK");
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
