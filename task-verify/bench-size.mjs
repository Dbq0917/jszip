"use strict";

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "../lib/index.js";
import {buildImageZip, median} from "./lib/fixtures.mjs";

const strict = process.argv.includes("--strict");
const count = Number(process.env.SIZE_BENCH_COUNT || 4000);
const itemBytes = Number(process.env.SIZE_BENCH_BYTES || 64);
const sizeLimitBytes = Number(process.env.SIZE_LIMIT_BYTES || 700 * 1024);
const timeLimitMs = Number(process.env.TIME_LIMIT_MS || 900);
const exportTimeLimitMs = Number(process.env.EXPORT_TIME_LIMIT_MS || 2000);
const runs = Number(process.env.BENCH_RUNS || 5);

function sha256(buffer) {
    return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function measure(label, run) {
    const samples = [];
    let last;
    for (let index = 0; index < runs; index += 1) {
        const started = performance.now();
        last = await run(index);
        samples.push(Number((performance.now() - started).toFixed(2)));
    }
    const summary = {label, samples, medianMs: Number(median(samples).toFixed(2)), minMs: Math.min(...samples), maxMs: Math.max(...samples)};
    console.log(`${label}: median ${summary.medianMs}ms (min ${summary.minMs}, max ${summary.maxMs})`);
    return {summary, last};
}

async function main() {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "jszip-size-bench-"));
    const {zip} = buildImageZip({count, size: itemBytes, kind: "pattern"});
    const generatorOptions = {
        type: "nodebuffer",
        compression: "DEFLATE",
        compressionOptions: {level: 9},
        reproducible: true
    };

    const generate = await measure("generateAsync reproducible level 9", async () => {
        return zip.generateAsync(generatorOptions);
    });
    const generateHash = sha256(generate.last);

    const exportSamples = [];
    let exportResult;
    for (let index = 0; index < runs; index += 1) {
        const filePath = path.join(tempDir, `batch-${index}.zip`);
        const started = performance.now();
        exportResult = await zip.writeExportFile(filePath, {
            reproducible: true,
            compression: "DEFLATE",
            compressionOptions: {level: 9}
        });
        exportSamples.push(Number((performance.now() - started).toFixed(2)));
        assert.equal(exportResult.sha256, generateHash, "file exporter and generator produce the same archive");
    }
    const exportMedianMs = Number(median(exportSamples).toFixed(2));
    const sizeBytes = exportResult.size;
    const archive = await JSZip.loadAsync(fs.readFileSync(path.join(tempDir, `batch-${runs - 1}.zip`), {
        checkCRC32: true
    }));
    const fileEntries = Object.values(archive.files).filter((entry) => !entry.dir);

    const gates = {
        sizeWithin700KiB: {
            pass: sizeBytes <= sizeLimitBytes,
            detail: `${sizeBytes} bytes (${(sizeBytes / 1024).toFixed(2)} KiB) <= ${sizeLimitBytes} bytes`
        },
        medianGenerateWithin900Ms: {
            pass: generate.summary.medianMs <= timeLimitMs,
            detail: `generateAsync median ${generate.summary.medianMs}ms <= ${timeLimitMs}ms; samples ${generate.summary.samples.join(", ")}`
        },
        medianExportWithin2000Ms: {
            pass: exportMedianMs <= exportTimeLimitMs,
            detail: `writeExportFile median ${exportMedianMs}ms <= ${exportTimeLimitMs}ms (includes disk I/O); samples ${exportSamples.join(", ")}`
        },
        repeatedHashesMatch: {
            pass: exportResult.sha256 === generateHash,
            detail: exportResult.sha256
        },
        entryCount: {
            pass: fileEntries.length === count + 1,
            detail: `${fileEntries.length} files (${count} images plus manifest)`
        }
    };

    const report = {
        scenario: `${count} deterministic small images, ${itemBytes} bytes each, DEFLATE level 9`,
        tempDir,
        sizeBytes,
        sizeKiB: Number((sizeBytes / 1024).toFixed(2)),
        generateMedianMs: generate.summary.medianMs,
        exportMedianMs,
        exportSamples,
        sha256: exportResult.sha256,
        fileEntries: fileEntries.length,
        gates
    };
    console.log(JSON.stringify(report, null, 2));

    const failed = Object.entries(gates).filter(([, gate]) => !gate.pass).map(([name]) => name);
    if (failed.length) {
        console.error(`SIZE/TIME BENCH FAILED: ${failed.join(", ")}`);
        if (strict) process.exitCode = 1;
    } else {
        console.log("ZIP SIZE/TIME BENCH OK");
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
