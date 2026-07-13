import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { loadDotEnv } from "../src/lib/dotenv.js";
import { getDbPath, getPdfDir } from "../src/erp/db.js";
import { seedFromDir } from "./seed.js";

/**
 * Reset the demo to a clean, deterministic state for a fresh video take:
 *   1. delete the SQLite database (and WAL side files)
 *   2. clear received PDFs
 *   3. re-seed the ERP from the scenarios
 *
 * Run only while the ERP server is stopped.
 */

function parseDirArg(): string {
  const idx = process.argv.indexOf("--dir");
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return "./scenarios";
}

function main(): void {
  loadDotEnv();

  const dbPath = resolve(process.cwd(), getDbPath());
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(dbPath + suffix, { force: true });
  }
  console.log(`Deleted database: ${dbPath}`);

  const pdfDir = resolve(process.cwd(), getPdfDir());
  rmSync(pdfDir, { recursive: true, force: true });
  console.log(`Cleared received PDFs: ${pdfDir}`);

  console.log("Re-seeding ERP…");
  seedFromDir(parseDirArg());

  console.log("");
  console.log("Reset done.");
  console.log(
    "Optional: clear / mark-as-read the shared mailbox inbox for clean takes before running send-scenario.",
  );
}

main();
