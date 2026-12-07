/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.join(__dirname, '../../migrations/clickhouse');

const sqlFiles = readdirSync(MIGRATIONS_DIR).filter((name) =>
  name.endsWith('.sql')
);
const numbers = sqlFiles.map((name) => Number(name.split('_')[0]));

describe('ClickHouse migrations', () => {
  it('names every file NNN_description.sql in lowercase snake_case', () => {
    const badNames = sqlFiles.filter(
      (name) => !/^\d{3}_[a-z0-9_]+\.sql$/.test(name)
    );

    expect(badNames).toEqual([]);
  });

  it('gives every file its own number', () => {
    const duplicates = sqlFiles.filter(
      (_, index) => numbers.indexOf(numbers[index]) !== index
    );

    expect(duplicates).toEqual([]);
  });

  it('sets target-patch.json to the highest file number', () => {
    const { level } = JSON.parse(
      readFileSync(path.join(MIGRATIONS_DIR, 'target-patch.json'), 'utf8')
    );

    expect(level).toBe(Math.max(...numbers));
  });
});
