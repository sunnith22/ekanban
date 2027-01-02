import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

export type Inputs = { plant: number; psa: string; scans: string; from?: string };
export const relative = (base: string, file: string) => {
  const p = path.relative(base, file);
  return !p || (p !== ".." && !p.startsWith(".." + path.sep) && !path.isAbsolute(p));
};
const realOrResolved = (p: string) => (fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p));

export function configuration(env: NodeJS.ProcessEnv): Inputs[] {
  const plants: Inputs[] = [];
  for (const [plant, tag] of [
    [1, "GD"],
    [2, "TNGA"],
  ] as const) {
    const psa = env["PSA_" + tag + "_DIR"] || (plant === 1 ? "/mnt/psa_sequence" : "");
    if (!psa) continue;
    const scans =
      env["CSV_WATCH_FOLDER_" + tag] || (plant === 1 ? "/mnt/network_share" : "/mnt/network_share2");
    if (!path.isAbsolute(psa) || !path.isAbsolute(scans))
      throw Error("Use absolute paths for both input directories");
    const from = env["PSA_" + tag + "_FROM"] || undefined;
    plants.push({ plant, psa, scans, from });
  }
  return plants;
}

// All writes, including SQLite and its lock, stay inside the installed local app.
export class Local {
  readonly root: string;
  private readonly device: number;
  private readonly inputs: Inputs[];
  constructor(appDir: string, inputs: Inputs[], outputName: "local" | "demo-output" = "local") {
    const app = fs.realpathSync(appDir);
    this.root = path.join(app, outputName);
    this.device = fs.statSync(app).dev;
    this.inputs = inputs;
    if (process.platform !== "win32" && relative("/mnt", this.root))
      throw Error("Install the service on local disk outside /mnt.");
    this.checkInputs();
    this.mkdir(this.root);
  }
  checkInputs() {
    const psaPaths = new Set<string>();
    const scanPaths = new Set<string>();
    for (const i of this.inputs) {
      const psa = realOrResolved(i.psa);
      const scans = realOrResolved(i.scans);
      for (const p of [psa, scans]) {
        if (relative(p, this.root) || relative(this.root, p))
          throw Error("Local output overlaps an input directory.");
      }
      if (psa === scans) throw Error("Use distinct PSA and production-scan directories.");
      if (psaPaths.has(psa)) throw Error("Use distinct PSA directories for each plant.");
      psaPaths.add(psa);
      scanPaths.add(scans);
    }
    // Sharing one production-scan directory across plants is allowed because
    // parseScans filters rows by plant code (GD / TNGA). A PSA directory must
    // never also be a scan directory.
    for (const p of psaPaths) {
      if (scanPaths.has(p)) throw Error("Use distinct PSA and production-scan directories.");
    }
  }
  private mkdir(dir: string) {
    if (!relative(this.root, dir)) throw Error("Invalid local output path.");
    let p = this.root;
    for (const segment of ["", ...path.relative(this.root, dir).split(path.sep).filter(Boolean)]) {
      p = path.join(p, segment);
      let stat = fs.lstatSync(p, { throwIfNoEntry: false });
      if (!stat) {
        fs.mkdirSync(p, { mode: 0o750 });
        stat = fs.lstatSync(p);
      }
      if (stat.isSymbolicLink() || !stat.isDirectory() || stat.dev !== this.device)
        throw Error("The local output tree must contain local directories only: " + p);
    }
  }
  file(name: string) {
    const file = path.resolve(this.root, name);
    this.mkdir(path.dirname(file));
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.dev !== this.device || stat.nlink > 1))
      throw Error("Refusing a non-regular output file: " + file);
    return file;
  }
  exists(name: string) {
    return fs.existsSync(this.file(name));
  }
  write(name: string, data: Buffer | string) {
    const target = this.file(name);
    const dir = path.dirname(target);
    const tmp = path.join(dir, "." + randomUUID() + ".tmp");
    let fd: number | undefined;
    try {
      fd = fs.openSync(tmp, "wx", 0o640);
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tmp, target);
      if (process.platform !== "win32") {
        const dirFd = fs.openSync(dir, "r");
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      fs.rmSync(tmp, { force: true });
    }
  }
}
