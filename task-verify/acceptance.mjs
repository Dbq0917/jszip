"use strict";

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import JSZip from "../lib/index.js";
import {buildImageZip, parseJsonLine, ZIP_EPOCH_MS} from "./lib/fixtures.mjs";

const workerPath = path.join(import.meta.dirname, "workers", "verify-worker.mjs");

function runWorker(args, env = {}) {
    const result = spawnSync(process.execPath, [workerPath, ...args], {
        encoding: "utf8",
        env: {...process.env, ...env},
        timeout: 180_000
    });
    if (result.status !== 0) {
        throw new Error(`worker ${args[0]} failed: ${result.stderr || result.stdout}`);
    }
    const value = parseJsonLine(result.stdout);
    if (!value.ok) throw new Error(`worker ${args[0]} returned failure: ${value.error}`);
    return value;
}

function sha256(buffer) {
    return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function main() {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "jszip-acceptance-"));

    const {zip, expected} = buildImageZip({count: 128, size: 256, kind: "photo"});
    const options = {
        type: "nodebuffer",
        compression: "DEFLATE",
        compressionOptions: {level: 9},
        reproducible: true
    };

    const first = await zip.generateAsync(options);
    const second = await zip.generateAsync(options);
    assert.ok(Buffer.isBuffer(first), "generateAsync returns a Node Buffer");
    assert.equal(first.length, second.length, "repeated archives have the same length");
    assert.ok(first.equals(second), "repeated reproducible archives are byte-identical");
    const archiveHash = sha256(first);

    const processHashA = runWorker(["hash"]);
    const processHashB = runWorker(["hash"]);
    assert.equal(processHashA.sha256, processHashB.sha256, "separate processes produce the same hash");
    assert.match(processHashA.sha256, /^[0-9a-f]{64}$/);

    const reloaded = await JSZip.loadAsync(first, {checkCRC32: true});
    let checkedBytes = 0;
    for (const [name, expectedData] of expected) {
        const entry = reloaded.file(name);
        assert.ok(entry, `entry exists: ${name}`);
        const actual = await entry.async("nodebuffer");
        assert.ok(actual.equals(expectedData), `round-trip content matches: ${name}`);
        assert.equal(entry.date.getTime(), ZIP_EPOCH_MS, `canonical timestamp: ${name}`);
        checkedBytes += actual.length;
    }

    const exportPath = path.join(tempDir, "export-file.zip");
    const exportResult = await zip.writeExportFile(exportPath, {
        reproducible: true,
        compression: "DEFLATE",
        compressionOptions: {level: 9}
    });
    assert.equal(exportResult.sha256, archiveHash, "file exporter matches the streaming generator hash");
    assert.equal(sha256(fs.readFileSync(exportPath)), archiveHash, "written file hash matches result");
    assert.equal(exportResult.size, first.length, "exporter reports the exact archive size");

    const defaultCatalog = buildImageZip({count: 8, size: 32});
    const defaultArchive = await defaultCatalog.zip.generateAsync({
        type: "nodebuffer",
        compression: "DEFLATE"
    });
    assert.ok(defaultArchive.length > 0, "default generation remains available");
    await JSZip.loadAsync(defaultArchive, {checkCRC32: true});

    console.log(JSON.stringify({
        ok: true,
        filesChecked: expected.size,
        bytesChecked: checkedBytes,
        archiveBytes: first.length,
        sha256: archiveHash,
        separateProcessHash: processHashA.sha256,
        exportFile: exportPath
    }, null, 2));
    console.log("ZIP CONTRACT ACCEPTANCE OK");
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
