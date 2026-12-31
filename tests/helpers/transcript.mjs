// Занятость по строкам транскрипта — тем же чтением файла, что в программе (readTranscript).
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readTranscript } from "../../console-core/transcript-activity.mjs";
import { removeTestDir } from "./cleanup.mjs";

export function activityOfLines(lines) {
  const dir = mkdtempSync(join(tmpdir(), "ac-transcript-"));
  try {
    const file = join(dir, "t.jsonl");
    writeFileSync(file, lines.map((line) => `${line}\n`).join(""));
    return readTranscript(file).activity;
  } finally { removeTestDir(dir); }
}
