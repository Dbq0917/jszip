"use strict";

var GenericWorker = require("../stream/GenericWorker");
var utils = require("../utils");
var utf8 = require("../utf8");
var crc32 = require("../crc32");
var compressions = require("../compressions");
var CompressedObject = require("../compressedObject");
var ZipFileWorker = require("./ZipFileWorker");

var FIXED_EPOCH = Date.UTC(1980, 0, 1, 0, 0, 0);
var OUTPUT_CHUNK_SIZE = 256 * 1024;

var nodeZlib = null;
var nodeZlibChecked = false;

function getNodeZlib() {
    if (nodeZlibChecked) {
        return nodeZlib;
    }
    nodeZlibChecked = true;
    try {
        var dynamicRequire = require;
        if (typeof process !== "undefined" && process.versions && process.versions.node) {
            nodeZlib = dynamicRequire("zlib");
        }
    } catch (e) {
        nodeZlib = false;
    }
    return nodeZlib;
}

function toBuffer(data, binary) {
    if (Buffer.isBuffer(data)) {
        return data;
    }
    if (data instanceof Uint8Array) {
        return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    }
    if (data instanceof ArrayBuffer) {
        return Buffer.from(data);
    }
    if (typeof data === "string") {
        return Buffer.from(data, binary ? "binary" : "utf8");
    }
    if (data === null || typeof data === "undefined") {
        return Buffer.alloc(0);
    }
    return Buffer.from(String(data));
}

function copyTightBuffer(data) {
    var source = toBuffer(data);
    var output = Buffer.alloc(source.length);
    source.copy(output);
    return output;
}

function binaryStringToBuffer(value) {
    var buffer = Buffer.alloc(value.length);
    buffer.write(value, 0, value.length, "binary");
    return buffer;
}

function compareUtf8(left, right) {
    return Buffer.from(left, "utf8").compare(Buffer.from(right, "utf8"));
}

function compressRaw(raw, compression, compressionOptions) {
    var options = compressionOptions || {};
    var level = typeof options.level === "number" ? options.level : -1;
    var zlib = getNodeZlib();
    if (compression.magic === compressions.STORE.magic) {
        return raw;
    }
    if (zlib) {
        return zlib.deflateRawSync(raw, {
            level: level === -1 ? zlib.Z_DEFAULT_COMPRESSION : level
        });
    }
    return require("pako").deflateRaw(raw, {level: level || -1});
}

/**
 * A small, deterministic generator for the common Node Buffer/Uint8Array
 * entry path. It keeps one linear entry loop instead of constructing and
 * scheduling a full worker chain for every file.
 * @constructor
 */
function FastZipWorker(zip, options, comment) {
    GenericWorker.call(this, "FastZipWorker");
    this.zip = zip;
    this.options = options || {};
    this.zipComment = comment || this.options.comment || zip.comment || "";
    this.zipPlatform = this.options.platform || "DOS";
    this.encodeFileName = this.options.encodeFileName || utf8.utf8encode;
    this.canonicalDate = this.options.reproducibleDate ?
        new Date(this.options.reproducibleDate) :
        new Date(FIXED_EPOCH);

    this.entries = [];
    var self = this;
    zip.forEach(function (relativePath, file) {
        self.entries.push({name: relativePath, file: file});
    });
    if (this.options.reproducible) {
        this.entries.sort(function (left, right) {
            return compareUtf8(left.name, right.name);
        });
    }

    this.entriesCount = this.entries.length;
    this.offset = 0;
    this.dirRecords = [];
    this.outputParts = [];
    this.started = false;
    this.running = false;
    this.pauseResolvers = [];
}

utils.inherits(FastZipWorker, GenericWorker);

FastZipWorker.prototype.resume = function () {
    if (!GenericWorker.prototype.resume.call(this)) {
        return false;
    }
    this.resolvePauseWaiters();
    if (!this.started) {
        this.started = true;
        var self = this;
        utils.delay(function () {
            self.run();
        }, [], this);
    }
    return true;
};

FastZipWorker.prototype.resolvePauseWaiters = function () {
    var waiters = this.pauseResolvers;
    this.pauseResolvers = [];
    for (var i = 0; i < waiters.length; i += 1) {
        waiters[i]();
    }
};

FastZipWorker.prototype.waitIfPaused = function () {
    var self = this;
    if (!this.isPaused || this.isFinished) {
        return Promise.resolve();
    }
    return new Promise(function (resolve) {
        self.pauseResolvers.push(resolve);
    });
};

FastZipWorker.prototype.emitChunk = function (data, meta) {
    var buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
    this.push({data: buffer, meta: meta || {}});
    return this.waitIfPaused();
};

FastZipWorker.prototype.emitChunks = function (data, meta, start) {
    var self = this;
    var offset = start || 0;
    if (offset >= data.length) {
        return Promise.resolve();
    }
    var end = Math.min(offset + OUTPUT_CHUNK_SIZE, data.length);
    return this.emitChunk(data.subarray(offset, end), meta).then(function () {
        return self.emitChunks(data, meta, end);
    });
};

FastZipWorker.prototype.compressionFor = function (file) {
    var compressionName = (file.options && file.options.compression) ||
        this.options.compression || "STORE";
    var compression = compressions[compressionName];
    if (!compression) {
        throw new Error(compressionName + " is not a valid compression method !");
    }
    return compression;
};

FastZipWorker.prototype.compressionOptionsFor = function (file) {
    return (file.options && file.options.compressionOptions) ||
        this.options.compressionOptions || {};
};

FastZipWorker.prototype.bufferPayload = function (raw, compression, compressionOptions) {
    var data = toBuffer(raw);
    if (compression.magic === compressions.STORE.magic) {
        return Promise.resolve({
            data: data,
            crc32: crc32(data),
            uncompressedSize: data.length,
            compressedSize: data.length
        });
    }
    var compressed = copyTightBuffer(compressRaw(data, compression, compressionOptions));
    return Promise.resolve({
        data: compressed,
        crc32: crc32(data),
        uncompressedSize: data.length,
        compressedSize: compressed.length
    });
};

FastZipWorker.prototype.readPayload = function (entry, compression) {
    var file = entry.file;
    var compressionOptions = this.compressionOptionsFor(file);

    if (file._data instanceof CompressedObject &&
        file._data.compression &&
        file._data.compression.magic === compression.magic) {
        var compressedObject = file._data;
        return Promise.resolve({
            data: toBuffer(compressedObject.compressedContent),
            crc32: compressedObject.crc32,
            uncompressedSize: compressedObject.uncompressedSize,
            compressedSize: compressedObject.compressedSize
        });
    }

    if (file._data && typeof file._data.then === "function") {
        var self = this;
        return Promise.resolve(file._data).then(function (data) {
            return self.bufferPayload(toBuffer(data, file._dataBinary), compression, compressionOptions);
        });
    }

    return this.bufferPayload(toBuffer(file._data, file._dataBinary), compression, compressionOptions);
};

FastZipWorker.prototype.buildEntry = function (entry, index) {
    var self = this;
    var file = entry.file;
    var compression = this.compressionFor(file);
    var percent = this.entriesCount ? Math.round(((index + 1) * 100) / this.entriesCount) : 100;
    var meta = {currentFile: entry.name, percent: percent};

    return this.readPayload(entry, compression).then(function (payload) {
        var metadataFile = Object.assign({}, file, {
            date: self.canonicalDate,
            comment: file.comment || ""
        });
        var streamInfo = {
            file: metadataFile,
            compression: compression,
            crc32: payload.crc32,
            compressedSize: payload.compressedSize,
            uncompressedSize: payload.uncompressedSize
        };
        var parts = ZipFileWorker.generateZipParts(
            streamInfo, false, true, self.offset, self.zipPlatform, self.encodeFileName
        );
        var localHeader = binaryStringToBuffer(parts.fileRecord);
        var directoryRecord = binaryStringToBuffer(parts.dirRecord);
        self.dirRecords.push(directoryRecord);

        self.offset += localHeader.length + payload.data.length;
        return {
            meta: meta,
            localHeader: localHeader,
            directoryRecord: directoryRecord,
            data: payload.data
        };
    });
};

FastZipWorker.prototype.processEntryChunked = function (entry, index) {
    var self = this;
    return this.buildEntry(entry, index).then(function (built) {
        return self.emitChunk(built.localHeader, built.meta).then(function () {
            return self.emitChunks(built.data, built.meta);
        });
    });
};

FastZipWorker.prototype.emitCentralDirectory = function () {
    var self = this;
    var centralStart = this.offset;
    var centralLength = 0;
    var chain = Promise.resolve();

    this.dirRecords.forEach(function (record) {
        centralLength += record.length;
        chain = chain.then(function () {
            return self.emitChunk(record, {currentFile: null, percent: 100});
        });
    });

    return chain.then(function () {
        var endRecord = ZipFileWorker.generateCentralDirectoryEnd(
            self.dirRecords.length,
            centralLength,
            centralStart,
            self.zipComment,
            self.encodeFileName
        );
        return self.emitChunk(binaryStringToBuffer(endRecord), {currentFile: null, percent: 100});
    });
};

FastZipWorker.prototype.run = function () {
    if (this.running || this.isFinished) {
        return;
    }
    this.running = true;
    if (this.options._nodeStream) {
        this.runChunked();
    } else {
        this.runBuffered();
    }
};

FastZipWorker.prototype.runChunked = function () {
    var self = this;
    var chain = Promise.resolve();

    this.entries.forEach(function (entry, index) {
        chain = chain.then(function () {
            return self.processEntryChunked(entry, index);
        });
    });

    chain.then(function () {
        return self.emitCentralDirectory();
    }).then(function () {
        self.end();
    })["catch"](function (error) {
        self.error(error);
    });
};

FastZipWorker.prototype.runBuffered = function () {
    var self = this;
    var chain = Promise.resolve();

    this.entries.forEach(function (entry, index) {
        chain = chain.then(function () {
            return self.buildEntry(entry, index).then(function (built) {
                self.outputParts.push(built.localHeader, built.data);
            });
        });
    });

    chain.then(function () {
        var centralLength = 0;
        self.dirRecords.forEach(function (record) {
            centralLength += record.length;
            self.outputParts.push(record);
        });
        var endRecord = ZipFileWorker.generateCentralDirectoryEnd(
            self.dirRecords.length,
            centralLength,
            self.offset,
            self.zipComment,
            self.encodeFileName
        );
        self.outputParts.push(binaryStringToBuffer(endRecord));
        var archive = Buffer.concat(self.outputParts);
        self.outputParts = [];
        self.dirRecords = [];
        self.push({data: archive, meta: {currentFile: null, percent: 100}});
        self.end();
    })["catch"](function (error) {
        self.error(error);
    });
};

module.exports = FastZipWorker;
