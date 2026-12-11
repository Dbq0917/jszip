"use strict";

var fs = require("fs");
var path = require("path");
var crypto = require("crypto");
var stream = require("stream");
var zlib = require("zlib");

var utf8 = require("../utf8");
var crc32 = require("../crc32");
var compressions = require("../compressions");
var CompressedObject = require("../compressedObject");
var ZipFileWorker = require("../generate/ZipFileWorker");

var FIXED_EPOCH = Date.UTC(1980, 0, 1, 0, 0, 0);
var STREAM_ENTRY_LIMIT = 4 * 1024 * 1024;

function binaryStringToBuffer(value) {
    var buffer = Buffer.alloc(value.length);
    buffer.write(value, 0, value.length, "binary");
    return buffer;
}

function tightBuffer(value) {
    var output = Buffer.alloc(value.length);
    value.copy(output);
    return output;
}

function compareUtf8(left, right) {
    return Buffer.from(left, "utf8").compare(Buffer.from(right, "utf8"));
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

function resolveDate(options) {
    if (options.reproducibleDate) {
        return new Date(options.reproducibleDate);
    }
    if (options.reproducible && typeof options.reproducible === "object" && options.reproducible.date) {
        return new Date(options.reproducible.date);
    }
    return new Date(FIXED_EPOCH);
}

function compressionFor(file, options) {
    var compressionName = (file.options && file.options.compression) || options.compression || "STORE";
    var compression = compressions[compressionName];
    if (!compression) {
        throw new Error(compressionName + " is not a valid compression method !");
    }
    return compression;
}

function compressionOptionsFor(file, options) {
    return (file.options && file.options.compressionOptions) || options.compressionOptions || {};
}

function deflateRaw(buffer, compressionOptions, compression) {
    if (compression.magic === compressions.STORE.magic) {
        return buffer;
    }
    var level = typeof compressionOptions.level === "number" ? compressionOptions.level : -1;
    return tightBuffer(zlib.deflateRawSync(buffer, {
        level: level === -1 ? zlib.Z_DEFAULT_COMPRESSION : level
    }));
}

function consumeSource(source) {
    if (source && source._stream && typeof source._stream.pipe === "function") {
        return Promise.resolve({worker: source});
    }
    if (source && typeof source.on === "function" && typeof source.pipe === "function" &&
        typeof source._read === "function") {
        return Promise.resolve(source);
    }
    if (source instanceof CompressedObject) {
        return Promise.resolve({compressedObject: source});
    }
    if (source && typeof source.then === "function") {
        return Promise.resolve(source).then(function (data) {
            return {raw: toBuffer(data)};
        });
    }
    return Promise.resolve({raw: toBuffer(source)});
}

function writeExportFile(zip, filePath, options) {
    options = options || {};
    return new Promise(function (resolve, reject) {
        var outputPath = path.resolve(filePath);
        try {
            fs.mkdirSync(path.dirname(outputPath), {recursive: true});
        } catch (error) {
            reject(error);
            return;
        }

        var syncIo = options.sync === true;
        var output = null;
        var fd = null;
        if (syncIo) {
            fd = fs.openSync(outputPath, "w");
        } else {
            output = fs.createWriteStream(outputPath);
        }
        var hash = crypto.createHash("sha256");
        var offset = 0;
        var centralRecords = [];
        var entryCount = 0;
        var canonicalDate = resolveDate(options);
        var platform = options.platform || "DOS";
        var encodeFileName = options.encodeFileName || utf8.utf8encode;
        var deterministic = options.reproducible !== false;

        var entries = [];
        zip.forEach(function (relativePath, file) {
            entries.push({name: relativePath, file: file});
        });
        if (deterministic) {
            entries.sort(function (left, right) {
                return compareUtf8(left.name, right.name);
            });
        }

        function writeBuffer(buffer) {
            hash.update(buffer);
            if (syncIo) {
                fs.writeSync(fd, buffer);
                return Promise.resolve();
            }
            return new Promise(function (writeResolve, writeReject) {
                output.write(buffer, function (error) {
                    if (error) {
                        writeReject(error);
                    } else {
                        writeResolve();
                    }
                });
            });
        }

        if (output) {
            output.on("error", reject);
        }

        function writeStreamChunk(chunk, callback) {
            if (syncIo) {
                try {
                    hash.update(chunk);
                    fs.writeSync(fd, chunk);
                    callback();
                } catch (error) {
                    callback(error);
                }
                return;
            }
            hash.update(chunk);
            output.write(chunk, callback);
        }

        function headerInfo(entry, compression, values) {
            var file = entry.file;
            var metadataFile = Object.assign({}, file, {
                date: deterministic ? canonicalDate : file.date,
                comment: file.comment || ""
            });
            return {
                file: metadataFile,
                compression: compression,
                crc32: values.crc32 || 0,
                compressedSize: values.compressedSize || 0,
                uncompressedSize: values.uncompressedSize || 0
            };
        }

        function buildHeaderBuffer(entry, compression, values, streamed, ended) {
            var info = headerInfo(entry, compression, values);
            var parts = ZipFileWorker.generateZipParts(
                info, streamed, ended, offset, platform, encodeFileName
            );
            return binaryStringToBuffer(parts.fileRecord);
        }

        function writeHeader(entry, compression, values, streamed, ended) {
            var headerBuffer = buildHeaderBuffer(entry, compression, values, streamed, ended);
            return writeBuffer(headerBuffer).then(function () {
                return headerBuffer;
            });
        }

        function addCentralRecord(entry, compression, values, streamed) {
            var info = headerInfo(entry, compression, values);
            var parts = ZipFileWorker.generateZipParts(
                info, streamed, true, offset, platform, encodeFileName
            );
            centralRecords.push(parts.dirRecord);
        }

        function runPipeline(source, crcTransform, compressor, sink) {
            return new Promise(function (pipelineResolve, pipelineReject) {
                stream.pipeline(source, crcTransform, compressor, sink, function (error) {
                    if (error) {
                        pipelineReject(error);
                    } else {
                        pipelineResolve();
                    }
                });
            });
        }

        function writeStreamedEntry(entry, compression, sourceStream, compressionOptions) {
            var rawSize = 0;
            var crcValue = 0;
            var compressedSize = 0;
            var level = typeof compressionOptions.level === "number" ? compressionOptions.level : -1;
            var compressor = compression.magic === compressions.DEFLATE.magic ?
                zlib.createDeflateRaw({level: level === -1 ? zlib.Z_DEFAULT_COMPRESSION : level}) :
                new stream.PassThrough();
            var crcTransform = new stream.Transform({
                transform: function (chunk, encoding, callback) {
                    rawSize += chunk.length;
                    crcValue = crc32(chunk, crcValue);
                    callback(null, chunk);
                }
            });
            var sink = new stream.Writable({
                write: function (chunk, encoding, callback) {
                    compressedSize += chunk.length;
                    writeStreamChunk(chunk, callback);
                }
            });
            var localLength = 0;

            return writeHeader(entry, compression, {}, true, false).then(function (headerBuffer) {
                localLength = headerBuffer.length;
                return runPipeline(sourceStream, crcTransform, compressor, sink);
            }).then(function () {
                var descriptor = ZipFileWorker.generateDataDescriptors({
                    crc32: crcValue >>> 0,
                    compressedSize: compressedSize,
                    uncompressedSize: rawSize
                });
                var descriptorBuffer = binaryStringToBuffer(descriptor);
                addCentralRecord(entry, compression, {
                    crc32: crcValue >>> 0,
                    compressedSize: compressedSize,
                    uncompressedSize: rawSize
                }, true);
                return writeBuffer(descriptorBuffer).then(function () {
                    offset += localLength + compressedSize + descriptorBuffer.length;
                    entryCount += 1;
                });
            });
        }

        function workerToReadable(worker) {
            var readable = new stream.Readable({
                read: function () {
                    if (worker.isPaused) {
                        worker.resume();
                    }
                }
            });
            worker.on("data", function (chunk) {
                if (!readable.push(chunk.data)) {
                    worker.pause();
                }
            });
            worker.on("end", function () {
                readable.push(null);
            });
            worker.on("error", function (error) {
                readable.destroy(error);
            });
            worker.resume();
            return readable;
        }

        function writeBufferedEntry(entry, compression, rawBuffer, compressionOptions) {
            var crcValue = crc32(rawBuffer) >>> 0;
            var compressed = deflateRaw(rawBuffer, compressionOptions, compression);
            var values = {
                crc32: crcValue,
                compressedSize: compressed.length,
                uncompressedSize: rawBuffer.length
            };
            var headerBuffer = buildHeaderBuffer(entry, compression, values, false, true);
            var entryBuffer = Buffer.concat([headerBuffer, compressed]);

            return writeBuffer(entryBuffer).then(function () {
                addCentralRecord(entry, compression, values, false);
                offset += entryBuffer.length;
                entryCount += 1;
            });
        }

        function writeEntry(entry) {
            var file = entry.file;
            var compression = compressionFor(file, options);
            var compressionOptions = compressionOptionsFor(file, options);

            return consumeSource(file._data).then(function (source) {
                if (source.compressedObject) {
                    var compressedObject = source.compressedObject;
                    if (compressedObject.compression &&
                        compressedObject.compression.magic === compression.magic) {
                        var data = tightBuffer(toBuffer(compressedObject.compressedContent));
                        var values = {
                            crc32: compressedObject.crc32,
                            compressedSize: compressedObject.compressedSize,
                            uncompressedSize: compressedObject.uncompressedSize
                        };
                        var headerBuffer = buildHeaderBuffer(entry, compression, values, false, true);
                        var entryBuffer = Buffer.concat([headerBuffer, data]);
                        return writeBuffer(entryBuffer).then(function () {
                            addCentralRecord(entry, compression, values, false);
                            offset += entryBuffer.length;
                            entryCount += 1;
                        });
                    }
                    return entry.file.async("nodebuffer").then(function (raw) {
                        return writeBufferedEntry(
                            entry, compression, toBuffer(raw), compressionOptions
                        );
                    });
                }

                if (source.stream) {
                    return writeStreamedEntry(entry, compression, source.stream, compressionOptions);
                }
                if (source.worker) {
                    return writeStreamedEntry(
                        entry, compression, workerToReadable(source.worker), compressionOptions
                    );
                }

                var rawBuffer = toBuffer(source.raw, file._dataBinary);
                if (compression.magic === compressions.DEFLATE.magic &&
                    rawBuffer.length > STREAM_ENTRY_LIMIT) {
                    return writeStreamedEntry(
                        entry, compression, stream.Readable.from([rawBuffer]), compressionOptions
                    );
                }
                return writeBufferedEntry(entry, compression, rawBuffer, compressionOptions);
            });
        }

        var chain = Promise.resolve();
        entries.forEach(function (entry) {
            chain = chain.then(function () {
                return writeEntry(entry);
            });
        });

        var centralBuffer = Buffer.alloc(0);
        var endBuffer = Buffer.alloc(0);
        chain.then(function () {
            centralBuffer = binaryStringToBuffer(centralRecords.join(""));
            var endRecord = ZipFileWorker.generateCentralDirectoryEnd(
                entryCount,
                centralBuffer.length,
                offset,
                zip.comment || options.comment || "",
                encodeFileName
            );
            endBuffer = binaryStringToBuffer(endRecord);
            return writeBuffer(centralBuffer);
        }).then(function () {
            return writeBuffer(endBuffer);
        }).then(function () {
            var totalSize = offset + centralBuffer.length + endBuffer.length;
            function finish() {
                resolve({
                    filePath: outputPath,
                    size: totalSize,
                    sha256: hash.digest("hex"),
                    entries: entryCount
                });
            }
            if (syncIo) {
                fs.closeSync(fd);
                finish();
            } else {
                output.end(function (error) {
                    if (error) {
                        reject(error);
                    } else {
                        finish();
                    }
                });
            }
        })["catch"](function (error) {
            if (output) {
                output.destroy();
            }
            if (syncIo) {
                try {
                    fs.closeSync(fd);
                } catch (closeError) {
                    // The descriptor may already be closed.
                }
            }
            fs.unlink(outputPath, function () {});
            reject(error);
        });
    });
}

module.exports = {
    writeExportFile: writeExportFile
};
