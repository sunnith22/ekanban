"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.Local = exports.relative = void 0;
exports.configuration = configuration;
const node_path_1 = __importDefault(require("node:path"));
const node_fs_1 = __importDefault(require("node:fs"));
const node_crypto_1 = require("node:crypto");
const relative = (base, file) => {
    const p = node_path_1.default.relative(base, file);
    return !p || (p !== ".." && !p.startsWith(".." + node_path_1.default.sep) && !node_path_1.default.isAbsolute(p));
};
exports.relative = relative;
const realOrResolved = (p) => (node_fs_1.default.existsSync(p) ? node_fs_1.default.realpathSync(p) : node_path_1.default.resolve(p));
function configuration(env) {
    const plants = [];
    for (const [plant, tag] of [
        [1, "GD"],
        [2, "TNGA"],
    ]) {
        const psa = env["PSA_" + tag + "_DIR"] || (plant === 1 ? "/mnt/psa_sequence" : "");
        if (!psa)
            continue;
        const scans = env["CSV_WATCH_FOLDER_" + tag] || (plant === 1 ? "/mnt/network_share" : "/mnt/network_share2");
        if (!node_path_1.default.isAbsolute(psa) || !node_path_1.default.isAbsolute(scans))
            throw Error("Use absolute paths for both input directories");
        const from = env["PSA_" + tag + "_FROM"] || undefined;
        plants.push({ plant, psa, scans, from });
    }
    return plants;
}
// All writes, including SQLite and its lock, stay inside the installed local app.
class Local {
    root;
    device;
    inputs;
    constructor(appDir, inputs, outputName = "local") {
        const app = node_fs_1.default.realpathSync(appDir);
        this.root = node_path_1.default.join(app, outputName);
        this.device = node_fs_1.default.statSync(app).dev;
        this.inputs = inputs;
        if (process.platform !== "win32" && (0, exports.relative)("/mnt", this.root))
            throw Error("Install the service on local disk outside /mnt.");
        this.checkInputs();
        this.mkdir(this.root);
    }
    checkInputs() {
        const psaPaths = new Set();
        const scanPaths = new Set();
        for (const i of this.inputs) {
            const psa = realOrResolved(i.psa);
            const scans = realOrResolved(i.scans);
            for (const p of [psa, scans]) {
                if ((0, exports.relative)(p, this.root) || (0, exports.relative)(this.root, p))
                    throw Error("Local output overlaps an input directory.");
            }
            if (psa === scans)
                throw Error("Use distinct PSA and production-scan directories.");
            if (psaPaths.has(psa))
                throw Error("Use distinct PSA directories for each plant.");
            psaPaths.add(psa);
            scanPaths.add(scans);
        }
        // Sharing one production-scan directory across plants is allowed because
        // parseScans filters rows by plant code (GD / TNGA). A PSA directory must
        // never also be a scan directory.
        for (const p of psaPaths) {
            if (scanPaths.has(p))
                throw Error("Use distinct PSA and production-scan directories.");
        }
    }
    mkdir(dir) {
        if (!(0, exports.relative)(this.root, dir))
            throw Error("Invalid local output path.");
        let p = this.root;
        for (const segment of ["", ...node_path_1.default.relative(this.root, dir).split(node_path_1.default.sep).filter(Boolean)]) {
            p = node_path_1.default.join(p, segment);
            let stat = node_fs_1.default.lstatSync(p, { throwIfNoEntry: false });
            if (!stat) {
                node_fs_1.default.mkdirSync(p, { mode: 0o750 });
                stat = node_fs_1.default.lstatSync(p);
            }
            if (stat.isSymbolicLink() || !stat.isDirectory() || stat.dev !== this.device)
                throw Error("The local output tree must contain local directories only: " + p);
        }
    }
    file(name) {
        const file = node_path_1.default.resolve(this.root, name);
        this.mkdir(node_path_1.default.dirname(file));
        const stat = node_fs_1.default.lstatSync(file, { throwIfNoEntry: false });
        if (stat && (!stat.isFile() || stat.dev !== this.device || stat.nlink > 1))
            throw Error("Refusing a non-regular output file: " + file);
        return file;
    }
    exists(name) {
        return node_fs_1.default.existsSync(this.file(name));
    }
    write(name, data) {
        const target = this.file(name);
        const dir = node_path_1.default.dirname(target);
        const tmp = node_path_1.default.join(dir, "." + (0, node_crypto_1.randomUUID)() + ".tmp");
        let fd;
        try {
            fd = node_fs_1.default.openSync(tmp, "wx", 0o640);
            node_fs_1.default.writeFileSync(fd, data);
            node_fs_1.default.fsyncSync(fd);
            node_fs_1.default.closeSync(fd);
            fd = undefined;
            node_fs_1.default.renameSync(tmp, target);
            if (process.platform !== "win32") {
                const dirFd = node_fs_1.default.openSync(dir, "r");
                try {
                    node_fs_1.default.fsyncSync(dirFd);
                }
                finally {
                    node_fs_1.default.closeSync(dirFd);
                }
            }
        }
        finally {
            if (fd !== undefined)
                node_fs_1.default.closeSync(fd);
            node_fs_1.default.rmSync(tmp, { force: true });
        }
    }
}
exports.Local = Local;
