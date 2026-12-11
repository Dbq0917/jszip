import fs from "node:fs";
import JSZip from "../../lib/index.js";

export const MB = 1024 * 1024;
export const ZIP_EPOCH_MS = Date.UTC(1980, 0, 1, 0, 0, 0);

export function mulberry32(seed) {
    let state = seed >>> 0;
    return function random() {
        state = (state + 0x6D2B79F5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

export function imageBytes(index, size = 64, kind = "pattern") {
    const buffer = Buffer.alloc(size);
    if (kind === "random") {
        const random = mulberry32(0x9e3779b9 ^ Math.imul(index + 1, 2654435761));
        for (let offset = 0; offset < size; offset += 1) {
            buffer[offset] = Math.floor(random() * 256);
        }
        return buffer;
    }
    if (kind === "photo") {
        const random = mulberry32(0x1234567 ^ Math.imul(index + 1, 97));
        for (let offset = 0; offset < size; offset += 1) {
            const wave = Math.sin((offset + index * 17) / 31) * 28;
            buffer[offset] = (128 + wave + (offset % 64 < 8 ? index : 0) + Math.floor(random() * 18)) & 0xff;
        }
        return buffer;
    }
    for (let offset = 0; offset < size; offset += 1) {
        buffer[offset] = (offset * 13 + index * 31 + Math.floor(offset / 37)) & 0xff;
    }
    return buffer;
}

export function imageName(index, prefix = "images") {
    return `${prefix}/${String(index).padStart(6, "0")}.img`;
}

export function buildImageZip({count = 256, size = 64, kind = "pattern", level = 9} = {}) {
    const zip = new JSZip();
    const expected = new Map();
    for (let index = 1; index <= count; index += 1) {
        const name = imageName(index);
        const data = imageBytes(index, size, kind);
        expected.set(name, data);
        zip.file(name, data, {compression: "DEFLATE"});
    }
    zip.file("中文目录/说明.txt", "同一批货的导出契约：哈希一致、件数齐全、时间戳稳定。\n", {
        compression: "DEFLATE"
    });
    expected.set("中文目录/说明.txt", Buffer.from("同一批货的导出契约：哈希一致、件数齐全、时间戳稳定。\n", "utf8"));
    return {zip, expected};
}

export function hwmMb() {
    const status = fs.readFileSync("/proc/self/status", "utf8");
    const match = status.match(/^VmHWM:\s+(\d+)\s+kB/m);
    return match ? Number(match[1]) / 1024 : null;
}

export function median(values) {
    if (!values.length) return 0;
    const sorted = [...values].sort((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function parseJsonLine(output) {
    const lines = output.trim().split(/\r?\n/).filter(Boolean);
    return JSON.parse(lines[lines.length - 1]);
}
