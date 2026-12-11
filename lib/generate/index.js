"use strict";

var compressions = require("../compressions");
var ZipFileWorker = require("./ZipFileWorker");
var FastZipWorker = require("./FastZipWorker");
var GenericWorker = require("../stream/GenericWorker");
var nodejsUtils = require("../nodejsUtils");
var utf8 = require("../utf8");

var ZIP_EPOCH = Date.UTC(1980, 0, 1, 0, 0, 0);

function compareUtf8Names(left, right) {
    var leftBytes = utf8.utf8encode(left);
    var rightBytes = utf8.utf8encode(right);
    var length = Math.min(leftBytes.length, rightBytes.length);
    for (var index = 0; index < length; index += 1) {
        if (leftBytes[index] !== rightBytes[index]) {
            return leftBytes[index] - rightBytes[index];
        }
    }
    return leftBytes.length - rightBytes.length;
}

function getReproducibleDate(options) {
    if (options.reproducibleDate) {
        return new Date(options.reproducibleDate);
    }
    if (options.reproducible && typeof options.reproducible === "object" && options.reproducible.date) {
        return new Date(options.reproducible.date);
    }
    return new Date(ZIP_EPOCH);
}

/**
 * Find the compression to use.
 * @param {String} fileCompression the compression defined at the file level, if any.
 * @param {String} zipCompression the compression defined at the load() level.
 * @return {Object} the compression object to use.
 */
var getCompression = function (fileCompression, zipCompression) {

    var compressionName = fileCompression || zipCompression;
    var compression = compressions[compressionName];
    if (!compression) {
        throw new Error(compressionName + " is not a valid compression method !");
    }
    return compression;
};

/**
 * Create a worker to generate a zip file.
 * @param {JSZip} zip the JSZip instance at the right root level.
 * @param {Object} options to generate the zip file.
 * @param {String} comment the comment to use.
 */
exports.generateWorker = function (zip, options, comment) {

    var entries = [];
    zip.forEach(function (relativePath, file) {
        entries.push({relativePath: relativePath, file: file});
    });
    var reproducible = Boolean(options.reproducible);
    var reproducibleDate = reproducible ? getReproducibleDate(options) : null;
    if (reproducible) {
        entries.sort(function (left, right) {
            return compareUtf8Names(left.relativePath, right.relativePath);
        });
    }

    if (options.reproducible && nodejsUtils.isNode && canUseFastPath(zip)) {
        var fastWorker = new FastZipWorker(zip, options, comment);
        fastWorker.entriesCount = fastWorker.entries.length;
        return fastWorker;
    }

    var zipFileWorker = new ZipFileWorker(options.streamFiles, comment, options.platform, options.encodeFileName);
    var entriesCount = 0;
    try {

        entries.forEach(function (entry) {
            var relativePath = entry.relativePath;
            var file = entry.file;
            entriesCount++;
            var compression = getCompression(file.options.compression, options.compression);
            var compressionOptions = file.options.compressionOptions || options.compressionOptions || {};
            var dir = file.dir;
            var date = reproducible ? reproducibleDate : file.date;

            file._compressWorker(compression, compressionOptions)
                .withStreamInfo("file", {
                    name : relativePath,
                    dir : dir,
                    date : date,
                    comment : file.comment || "",
                    unixPermissions : file.unixPermissions,
                    dosPermissions : file.dosPermissions
                })
                .pipe(zipFileWorker);
        });
        zipFileWorker.entriesCount = entriesCount;
    } catch (e) {
        zipFileWorker.error(e);
    }

    return zipFileWorker;
};

function canUseFastPath(zip) {
    var supported = true;
    zip.forEach(function (relativePath, file) {
        if (!supported) {
            return;
        }
        // Node stream inputs and arbitrary worker chains keep the proven
        // streaming pipeline until the fast path learns their lifecycle.
        if (file._data instanceof GenericWorker) {
            supported = false;
        }
    });
    return supported;
}
