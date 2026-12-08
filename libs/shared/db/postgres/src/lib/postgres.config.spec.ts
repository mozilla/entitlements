/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'reflect-metadata';

import { plainToClass } from 'class-transformer';
import { validateSync } from 'class-validator';

import { PostgresConfig } from './postgres.config';

function validateConfig(raw: Record<string, unknown>) {
  const config = plainToClass(PostgresConfig, raw, {
    exposeDefaultValues: true,
  });
  return { config, errors: validateSync(config, { whitelist: true }) };
}

const base = {
  host: 'postgres',
  port: '5432',
  database: 'entitlements',
  user: 'entitlements',
  ssl: 'true',
};

describe('PostgresConfig', () => {
  it('validates an env-shaped config with no errors', () => {
    expect(validateConfig(base).errors).toEqual([]);
  });

  it('coerces env strings into numbers and booleans', () => {
    const { config } = validateConfig(base);
    expect({ port: config.port, ssl: config.ssl }).toEqual({
      port: 5432,
      ssl: true,
    });
  });

  it('keeps the SSL hostname check by default', () => {
    expect(validateConfig(base).config.sslSkipHostnameCheck).toBe(false);
  });

  it('skips the SSL hostname check when it is set to "true"', () => {
    const { config } = validateConfig({
      ...base,
      sslSkipHostnameCheck: 'true',
    });
    expect(config.sslSkipHostnameCheck).toBe(true);
  });

  it('treats an empty SSL CA as unset', () => {
    const { config } = validateConfig({ ...base, sslCa: '' });
    expect(config.sslCa).toBeUndefined();
  });

  it('rejects a config without a host', () => {
    const { errors } = validateConfig({ ...base, host: '' });
    expect(errors.map((error) => error.property)).toEqual(['host']);
  });
});
