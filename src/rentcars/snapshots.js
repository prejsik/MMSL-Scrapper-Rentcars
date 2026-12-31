const fs = require("node:fs");
const path = require("node:path");
const { ensureDir } = require("./utils");

// A run only appends immutable scenarios. Keep them first so that all changing
// fields fit in a replaceable footer, even when the counters change width.
function updateProgress(file, previous, { scenarios, ...summary }) {
  const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    const reuse = previous && stat.ino === previous.stat.ino && stat.size === previous.stat.size
      && stat.mtimeMs === previous.stat.mtimeMs && previous.count <= scenarios.length;
    const count = reuse ? previous.count : 0;
    const offset = reuse ? previous.offset : 0;
    const additions = JSON.stringify(scenarios.slice(count)).slice(1, -1);
    const prefix = offset === 0 ? '{"scenarios":[' : count && additions ? "," : "";
    const body = Buffer.from(prefix + additions);
    const footer = Buffer.from(`],${JSON.stringify(summary).slice(1)}\n`);
    const data = Buffer.concat([body, footer]);
    let written = 0;
    while (written < data.length) {
      const bytes = fs.writeSync(fd, data, written, data.length - written, offset + written);
      if (!bytes) throw new Error("Could not write RentCars progress");
      written += bytes;
    }
    fs.ftruncateSync(fd, offset + written);
    return { count: scenarios.length, offset: offset + body.length, stat: fs.fstatSync(fd) };
  } finally {
    fs.closeSync(fd);
  }
}

function createSnapshotWriter({ savePath, jsonOnly }) {
  const target = savePath && path.resolve(savePath);
  let directory;
  let index = 0;
  const states = [];

  function save(payload, final, formatted) {
    if (!target) return;
    if (!directory) {
      ensureDir(path.dirname(target));
      directory = fs.mkdtempSync(path.join(path.dirname(target), ".rentcars-"));
    }
    const next = path.join(directory, "next");
    if (final) {
      fs.writeFileSync(next, formatted ?? `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    } else {
      // Alternate two files. Publish a hard link atomically, then only edit
      // the other file. An interrupted write leaves the last snapshot intact.
      const file = path.join(directory, String(index));
      states[index] = updateProgress(file, states[index], payload);
      try {
        fs.linkSync(file, next);
      } catch (error) {
        if (!["EPERM", "ENOTSUP", "ENOSYS", "EOPNOTSUPP", "EXDEV"].includes(error.code)) throw error;
        // No hard links on this filesystem. Rebuild on the next pass.
        fs.renameSync(file, next);
        states[index] = null;
      }
    }
    fs.renameSync(next, target);
    index = 1 - index;
    if (!jsonOnly) {
      const partialLabel = payload.is_partial ? "partial " : "";
      console.log(`Saved ${partialLabel}JSON to ${target}`);
    }
  }

  return {
    progress: (payload) => save(payload, false),
    final: (payload, formatted) => save(payload, true, formatted),
    close() {
      if (directory) fs.rmSync(directory, { recursive: true, force: true });
    }
  };
}

module.exports = { createSnapshotWriter };
