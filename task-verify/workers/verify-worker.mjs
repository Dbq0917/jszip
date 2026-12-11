"use strict";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import JSZip from "../../lib/index.js";
import {imageBytes, hwmMb, MB} from "../lib/fixtures.mjs";

const command = process.argv[2];
const root = path.join(os.tmpdir(), "jszip-task-verify");

function emit(value) {
    process.stdout.write(`${JSON.stringify(value)}\n`);
}

function sha256Buffer(buffer) {
    return crypto.createHash("sha256").update(buffer).digest("hex");
}

function hashFile(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash("sha256");
        const stream = fs.createReadStream(filePath);
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("end", () => resolve(hash.digest("hex")));
        stream.on("error", reject);
    });
}

async function hashCommand() {
    const {zip} = buildHashCatalog();
    const output = await zip.generateAsync({
        type: "nodebuffer",
        compression: "DEFLATE",
        compressionOptions: {level: 9},
        reproducible: true
    });
    emit({ok: true, sha256: sha256Buffer(output), size: output.length, entries: 257});
}

function buildHashCatalog() {
    const zip = new JSZip();
    for (let index = 1; index <= 256; index += 1) {
        zip.file(`batch/images/${String(index).padStart(4, "0")}.img`, imageBytes(index, 128, "pattern"), {
            compression: "DEFLATE"
        });
    }
    zip.file("batch/清单.txt", "同一批货，两次导出必须逐字节一致。\n", {compression: "DEFLATE"});
    return {zip};
}

function lazyFileData(filePath) {
    return {
        then(resolve, reject) {
            try {
                resolve(fs.readFileSync(filePath));
            } catch (error) {
                reject(error);
            }
        }
    };
}

function ensureManyImages(count) {
    const imageDir = path.join(root, "images-20k");
    fs.mkdirSync(imageDir, {recursive: true});
    for (let index = 1; index <= count; index += 1) {
        const filePath = path.join(imageDir, `${String(index).padStart(6, "0")}.img`);
        if (!fs.existsSync(filePath) || fs.statSync(filePath).size !== 64) {
            fs.writeFileSync(filePath, imageBytes(index, 64, "pattern"));
        }
    }
    return imageDir;
}

async function manyDirectoryCommand() {
    const count = Number(process.env.MANY_COUNT || 20000);
    const imageDir = ensureManyImages(count);
    const zipPath = path.join(root, `many-${count}.zip`);
    const paths = [];
    for (let index = 1; index <= count; index += 1) {
        paths.push(path.join(imageDir, `${String(index).padStart(6, "0")}.img`));
    }
    const directoryZip = {
        comment: "",
        forEach(callback) {
            paths.forEach((filePath, index) => {
                const name = `images/${String(index + 1).padStart(6, "0")}.img`;
                callback(name, {
                    name,
                    dir: false,
                    date: new Date(Date.UTC(1980, 0, 1)),
                    comment: "",
                    unixPermissions: null,
                    dosPermissions: null,
                    options: {compression: "DEFLATE", compressionOptions: null},
                    _dataBinary: true,
                    _data: lazyFileData(filePath)
                });
            });
        }
    };
    const result = await JSZip.prototype.writeExportFile.call(directoryZip, zipPath, {
        reproducible: true,
        platform: "DOS",
        compression: "DEFLATE",
        compressionOptions: {level: 9}
    });
    emit({ok: true, ...result, hwmMb: Number(hwmMb().toFixed(2))});
}

async function manyVerifyCommand(zipPath) {
    const count = Number(process.env.MANY_COUNT || 20000);
    const archive = await JSZip.loadAsync(fs.readFileSync(zipPath), {checkCRC32: true});
    let checkedBytes = 0;
    for (let index = 1; index <= count; index += 1) {
        const name = `images/${String(index).padStart(6, "0")}.img`;
        const entry = archive.file(name);
        if (!entry) throw new Error(`missing ${name}`);
        const actual = await entry.async("nodebuffer");
        const expected = imageBytes(index, 64, "pattern");
        if (!actual.equals(expected)) {
            throw new Error(`content mismatch ${name}: ${actual.length} vs ${expected.length}`);
        }
        checkedBytes += actual.length;
    }
    emit({ok: true, entries: count, checkedBytes});
}

function ensureBigSource() {
    const sourcePath = process.env.BIG_SOURCE || path.join(root, "big-image-160m.bin");
    const targetSize = 160 * MB;
    if (fs.existsSync(sourcePath) && fs.statSync(sourcePath).size === targetSize) {
        return sourcePath;
    }
    fs.mkdirSync(path.dirname(sourcePath), {recursive: true});
    const fd = fs.openSync(sourcePath, "w");
    const chunkSize = 4 * MB;
    const chunk = Buffer.allocUnsafe(chunkSize);
    let state = 0x12345678;
    for (let written = 0; written < targetSize; written += chunkSize) {
        for (let offset = 0; offset < chunkSize; offset += 1) {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            chunk[offset] = state >>> 24;
        }
        fs.writeSync(fd, chunk, 0, Math.min(chunkSize, targetSize - written));
    }
    fs.closeSync(fd);
    return sourcePath;
}

async function bigPackCommand() {
    const sourcePath = ensureBigSource();
    const zipPath = path.join(root, "big-image-160m.zip");
    const zip = new JSZip();
    zip.file("big-image.bin", fs.createReadStream(sourcePath), {
        compression: "DEFLATE",
        compressionOptions: {level: 9},
        date: new Date(Date.UTC(1980, 0, 1))
    });
    const result = await zip.writeExportFile(zipPath, {reproducible: true, platform: "DOS"});
    emit({ok: true, sourcePath, zipPath, ...result, hwmMb: Number(hwmMb().toFixed(2))});
}

async function bigVerifyCommand(zipPath, sourcePath) {
    const [sourceHash, archive] = await Promise.all([
        hashFile(sourcePath),
        JSZip.loadAsync(fs.readFileSync(zipPath), {checkCRC32: true})
    ]);
    const entry = archive.file("big-image.bin");
    if (!entry) throw new Error("missing big-image.bin");
    const extracted = await entry.async("nodebuffer");
    const extractedHash = sha256Buffer(extracted);
    if (extracted.length !== 160 * MB) throw new Error(`bad big size ${extracted.length}`);
    if (extractedHash !== sourceHash) throw new Error("big image hash mismatch");
    emit({ok: true, bytes: extracted.length, sha256: extractedHash});
}

main().catch((error) => {
    emit({ok: false, error: error.stack || error.message});
    process.exitCode = 1;
});

async function main() {
    if (command === "hash") await hashCommand();
    else if (command === "many-directory") await manyDirectoryCommand();
    else if (command === "many-verify") await manyVerifyCommand(process.argv[3]);
    else if (command === "big-pack") await bigPackCommand();
    else if (command === "big-verify") await bigVerifyCommand(process.argv[3], process.argv[4]);
    else throw new Error(`unknown worker command: ${command}`);
}
