/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { BadRequestException, Logger } from '@nestjs/common';
import {
  EXCEPTION_FILTERS_METADATA,
  GUARDS_METADATA,
} from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';

import { MeteringAuthGuard } from './metering-auth.guard';
import { MeteringExceptionFilter } from './metering-exception.filter';
import {
  AuthenticatedMeteringClientFactory,
  SetWindowAnchorRequestFactory,
  WindowAnchorFactory,
} from './metering.factories';
import { WindowAnchorsController } from './window-anchors.controller';
import { WindowAnchorsService } from './window-anchors.service';

const KEY = { clientId: 'rp-1', slug: 'tokens', subject: 'user-1' };

describe('WindowAnchorsController', () => {
  let controller: WindowAnchorsController;
  let service: jest.Mocked<
    Pick<WindowAnchorsService, 'setAnchor' | 'getAnchor' | 'deleteAnchor'>
  >;

  const client = AuthenticatedMeteringClientFactory({ clientId: 'rp-1' });
  const anchor = WindowAnchorFactory({ subject: 'user-1', slug: 'tokens' });

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [WindowAnchorsController],
      providers: [
        {
          provide: WindowAnchorsService,
          useValue: {
            setAnchor: jest.fn().mockResolvedValue(anchor),
            getAnchor: jest.fn().mockResolvedValue(anchor),
            deleteAnchor: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: Logger, useValue: { error: jest.fn() } },
      ],
    })
      .overrideGuard(MeteringAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(WindowAnchorsController);
    service = moduleRef.get(WindowAnchorsService);
  });

  it('registers MeteringAuthGuard', () => {
    const guards =
      Reflect.getMetadata(GUARDS_METADATA, WindowAnchorsController) ?? [];
    expect(guards).toContain(MeteringAuthGuard);
  });

  it('registers MeteringExceptionFilter', () => {
    const filters =
      Reflect.getMetadata(
        EXCEPTION_FILTERS_METADATA,
        WindowAnchorsController
      ) ?? [];
    expect(filters).toContain(MeteringExceptionFilter);
  });

  describe('set', () => {
    it('sets the anchor for the calling client, subject, and meter', async () => {
      await expect(
        controller.set(
          'user-1',
          'tokens',
          SetWindowAnchorRequestFactory({ anchorDate: '2026-02-10' }),
          client
        )
      ).resolves.toBe(anchor);
      expect(service.setAnchor).toHaveBeenCalledWith(KEY, '2026-02-10');
    });

    it.each([
      { name: 'a datetime', anchorDate: '2026-02-10T00:00:00Z' },
      { name: 'a date that does not exist', anchorDate: '2026-02-30' },
      { name: 'a missing date', anchorDate: undefined },
      { name: 'a date before 1900', anchorDate: '0050-06-01' },
      { name: 'a date after 2299', anchorDate: '2300-01-01' },
    ])('rejects $name with BadRequestException', async ({ anchorDate }) => {
      await expect(
        controller.set('user-1', 'tokens', { anchorDate }, client)
      ).rejects.toThrow(BadRequestException);
      expect(service.setAnchor).not.toHaveBeenCalled();
    });

    it.each(['1900-01-01', '2299-12-31'])(
      'accepts %s, at the edge of the dates ClickHouse can store',
      async (anchorDate) => {
        await controller.set('user-1', 'tokens', { anchorDate }, client);

        expect(service.setAnchor).toHaveBeenCalledWith(KEY, anchorDate);
      }
    );

    it('rejects an invalid slug with BadRequestException', async () => {
      await expect(
        controller.set(
          'user-1',
          'Not A Slug',
          SetWindowAnchorRequestFactory(),
          client
        )
      ).rejects.toThrow(BadRequestException);
      expect(service.setAnchor).not.toHaveBeenCalled();
    });
  });

  describe('get', () => {
    it('returns the calling client’s anchor for the subject and meter', async () => {
      await expect(controller.get('user-1', 'tokens', client)).resolves.toBe(
        anchor
      );
      expect(service.getAnchor).toHaveBeenCalledWith(KEY);
    });
  });

  describe('delete', () => {
    it('deletes the calling client’s anchor for the subject and meter', async () => {
      await controller.delete('user-1', 'tokens', client);

      expect(service.deleteAnchor).toHaveBeenCalledWith(KEY);
    });

    it('rejects an empty subject with BadRequestException', async () => {
      await expect(controller.delete('', 'tokens', client)).rejects.toThrow(
        BadRequestException
      );
      expect(service.deleteAnchor).not.toHaveBeenCalled();
    });
  });
});
