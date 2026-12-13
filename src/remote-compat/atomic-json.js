const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

function parseJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function readJsonWithBackup(filePath, fallback) {
  try {
    return parseJsonFile(filePath);
  } catch {}
  try {
    return parseJsonFile(`${filePath}.bak`);
  } catch {}
  return typeof fallback === "function" ? fallback() : fallback;
}

function writeJsonAtomic(filePath, value, options = {}) {
  const space = options.space ?? 2;
  const newline = options.newline === false ? "" : "\n";
  writeTextAtomic(filePath, `${JSON.stringify(value, null, space)}${newline}`, options);
}

function writeTextAtomic(filePath, text, options = {}) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });

  const mode = options.mode ?? 0o600;
  const backup = options.backup !== false;
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );

  let fd;
  try {
    fd = fs.openSync(tempPath, "wx", mode);
    fs.writeFileSync(fd, text, "utf8");
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }

  try {
    if (backup && fs.existsSync(filePath)) {
      // All current callers persist JSON. Keep the previous backup if the
      // current primary is already corrupt instead of copying corruption over it.
      try {
        parseJsonFile(filePath);
        fs.copyFileSync(filePath, `${filePath}.bak`);
      } catch {}
    }

    try {
      fs.renameSync(tempPath, filePath);
    } catch (error) {
      // Most filesystems replace atomically on rename. Keep a Windows fallback
      // for antivirus/filesystem combinations that reject rename-over-existing;
      // the validated .bak still gives us crash recovery in that path.
      if (process.platform !== "win32") throw error;
      fs.copyFileSync(tempPath, filePath);
      fs.rmSync(tempPath, { force: true });
    }
  } catch (error) {
    try { fs.rmSync(tempPath, { force: true }); } catch {}
    throw error;
  }
}

module.exports = { readJsonWithBackup, writeJsonAtomic, writeTextAtomic };
