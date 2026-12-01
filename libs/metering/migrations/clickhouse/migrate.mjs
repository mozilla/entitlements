/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const url =
  process.env.METERING_CONFIG__CLICKHOUSE__URL ?? 'http://127.0.0.1:8124';
const username =
  process.env.METERING_CONFIG__CLICKHOUSE__USERNAME ?? 'metering_rw';
const password =
  process.env.METERING_CONFIG__CLICKHOUSE__PASSWORD ?? 'local_metering_dev';
const database =
  process.env.METERING_CONFIG__CLICKHOUSE__DATABASE ?? 'metering';

const migrationsDir = path.dirname(fileURLToPath(import.meta.url));

function post(target, headers, body) {
  const transport = target.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(
      target,
      { method: 'POST', headers },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        );
      }
    );
    request.on('error', reject);
    request.end(body);
  });
}

async function run(sql, opts = {}) {
  const target = new URL(url);
  if (opts.database) {
    target.searchParams.set('database', opts.database);
  }
  if (opts.format) {
    target.searchParams.set('default_format', opts.format);
  }
  const headers = { 'X-ClickHouse-User': username };
  if (password) {
    headers['X-ClickHouse-Key'] = password;
  }
  const { status, body } = await post(target, headers, sql);
  if (status < 200 || status >= 300) {
    throw new Error(`ClickHouse responded ${status}: ${body.trim()}`);
  }
  return body;
}

function patchNumber(filename) {
  return Number(filename.split('_')[0]);
}

const { level } = JSON.parse(
  await fs.readFile(path.join(migrationsDir, 'target-patch.json'), 'utf8')
);

const patches = (await fs.readdir(migrationsDir))
  .filter((name) => /^\d{3}_.*\.sql$/.test(name))
  .sort();

await run(`CREATE DATABASE IF NOT EXISTS ${database}`);
await run(
  `CREATE TABLE IF NOT EXISTS schema_migrations
   (
       name       String,
       applied_at DateTime('UTC') DEFAULT now()
   )
   ENGINE = MergeTree
   ORDER BY name`,
  { database }
);

const applied = new Set(
  (await run(`SELECT name FROM schema_migrations`, { database, format: 'TSV' }))
    .split('\n')
    .filter(Boolean)
);

let count = 0;
for (const patch of patches) {
  if (patchNumber(patch) > level) {
    console.log(`Skipping ${patch}: above target level ${level}`);
    continue;
  }
  if (applied.has(patch)) {
    continue;
  }
  const sql = await fs.readFile(path.join(migrationsDir, patch), 'utf8');
  console.log(`Applying ${patch}`);
  await run(sql, { database });
  await run(`INSERT INTO schema_migrations (name) VALUES ('${patch}')`, {
    database,
  });
  count += 1;
}

console.log(
  `Patched ${database} to level ${level}: ${count} applied, ${applied.size} already in place`
);
