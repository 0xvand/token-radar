// Token launch radar v3 — program entrypoint.
//
// Reads the sealed snapshot, builds the ranked board with the model in
// lib/model.ts, writes board.json and the dashboard data file, copies the
// dashboard and screenshots into the output directory, and finishes with the
// dossier the judge reads. The program is deterministic: it reads no clock,
// no randomness and no network, so two runs write the same bytes.

import { cpSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBoard, recordsToken } from './lib/model.ts';
import type { BuiltBoard, Snapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const REPO_ROOT = dirname(fileURLToPath(import.meta.url));
const VALUE_CAP = 100_000_000_000_000;

function fail(message: string): never {
  console.error(`token-radar: ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]): { input: string; output: string } {
  let input = '/input';
  let output = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--input') {
      input = argv[i + 1] ?? fail('--input needs a path');
      i += 1;
    } else if (arg === '--output') {
      output = argv[i + 1] ?? fail('--output needs a path');
      i += 1;
    } else {
      fail(`unknown argument: ${String(arg)}`);
    }
  }
  return { input, output };
}

function loadSnapshot(input: string): Snapshot {
  let path = resolve(input);
  try {
    if (statSync(path).isDirectory()) path = join(path, 'snapshot.json');
  } catch {
    fail(`input not found: ${input}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    fail(`snapshot is not valid JSON: ${path}`);
  }
  const snap = parsed as Snapshot;
  if (typeof snap.as_of !== 'string' || !Array.isArray(snap.protocols) || !Array.isArray(snap.watchlist)) {
    fail('snapshot is missing as_of, protocols or watchlist');
  }
  return snap;
}

/** Refuse to write a board that breaks the competition contract. */
function sanityGate(built: BuiltBoard, snapshot: Snapshot): void {
  const { rows } = built;
  if (rows.length < 100 || rows.length > 4000) fail(`board has ${rows.length} rows, outside 100-4000`);
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const seen = new Set<string>();
  let previous = VALUE_CAP;
  let allSame = true;
  const firstValue = rows[0]?.implied_value_usd ?? 0;
  rows.forEach((row, index) => {
    const protocol = bySlug.get(row.slug);
    if (protocol === undefined) fail(`row slug not in snapshot: ${row.slug}`);
    if (seen.has(row.slug)) fail(`duplicate slug: ${row.slug}`);
    seen.add(row.slug);
    if (recordsToken(protocol)) fail(`row records a token but is ranked: ${row.slug}`);
    if (row.rank !== index + 1) fail(`rank out of sequence at ${row.slug}: ${row.rank}`);
    if (!Number.isInteger(row.implied_value_usd) || row.implied_value_usd < 1 || row.implied_value_usd > VALUE_CAP) {
      fail(`implied value out of range at ${row.slug}: ${row.implied_value_usd}`);
    }
    if (row.implied_value_usd > previous) fail(`implied value rises at rank ${row.rank}`);
    if (row.implied_value_usd !== firstValue) allSame = false;
    previous = row.implied_value_usd;
    if (row.farm_steps.length < 3 || row.farm_steps.length > 12) {
      fail(`farm_steps count out of range at ${row.slug}: ${row.farm_steps.length}`);
    }
    for (const step of row.farm_steps) {
      const trimmed = step.trim();
      if (trimmed.length < 20 || trimmed.length > 600) {
        fail(`farm step length out of range at ${row.slug}: ${trimmed.length}`);
      }
      if (!trimmed.includes('Cost:') || !trimmed.includes('Time:')) {
        fail(`farm step missing Cost:/Time: at ${row.slug}`);
      }
    }
  });
  if (allSame) fail('every implied value is the same; the board ranks nothing');
  for (const slug of snapshot.watchlist) {
    if (!seen.has(slug)) fail(`watchlist slug missing from board: ${slug}`);
  }
}

function main(): void {
  const { input, output } = parseArgs(process.argv.slice(2));
  const snapshot = loadSnapshot(input);
  const built = buildBoard(snapshot);
  sanityGate(built, snapshot);

  const outDir = resolve(output);
  mkdirSync(outDir, { recursive: true });

  writeFileSync(join(outDir, 'board.json'), `${JSON.stringify({ rows: built.rows })}\n`);

  const dataPayload = { meta: built.meta, rows: built.dashboardRows };
  writeFileSync(join(outDir, 'data.js'), `window.RADAR = ${JSON.stringify(dataPayload)};\n`);

  cpSync(join(REPO_ROOT, 'dashboard'), join(outDir, 'dashboard'), { recursive: true });
  cpSync(join(REPO_ROOT, 'screenshots'), join(outDir, 'screenshots'), { recursive: true });

  const dossier = buildDossier(outDir, {
    text_max_bytes: 65536,
    screenshots: { max: 4, max_bytes: 524288 },
    dashboard: { max_files: 400, max_bytes: 4194304 },
  });
  writeFileSync(join(outDir, 'dossier.json'), dossier);
}

main();
