/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Put,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import {
  ValidateResponse,
  zodToOpenApi,
} from '@entitlements/shared/api-server';

import {
  CurrentMeteringClient,
  MeteringAuthGuard,
  type AuthenticatedMeteringClient,
} from './metering-auth.guard';
import { MeteringExceptionFilter } from './metering-exception.filter';
import {
  setWindowAnchorRequestSchema,
  windowAnchorParamsSchema,
  windowAnchorSchema,
  type WindowAnchor,
} from './window-anchors.schema';
import { WindowAnchorsService } from './window-anchors.service';
import { parseRequest } from './utils/parseRequest';

@ApiTags('Metering')
@ApiBearerAuth()
@Controller('v1/metering/window-anchors')
@UseGuards(MeteringAuthGuard)
@UseFilters(MeteringExceptionFilter)
export class WindowAnchorsController {
  constructor(private readonly windowAnchorsService: WindowAnchorsService) {}

  @Put(':subject/:slug')
  @ApiOperation({
    summary: 'Set a subject’s window anchor for a meter',
    description:
      'Sets the UTC date that an anchored meter rolls over on for a subject. ' +
      'The change applies at once: usage is counted from the window that the new anchor puts now in, and thresholds already notified in the previous window can be notified again. ' +
      'Anchors are scoped to the calling metering client and the meter. Requires a valid metering service credential.',
  })
  @ApiParam({
    name: 'subject',
    description:
      'Subject to anchor: a user id, device id, or any other key the relying party meters by',
  })
  @ApiParam({ name: 'slug', description: 'Slug of the anchored meter' })
  @ApiBody({ schema: zodToOpenApi(setWindowAnchorRequestSchema) })
  @ApiResponse({
    status: 200,
    description: 'The stored window anchor',
    schema: zodToOpenApi(windowAnchorSchema),
  })
  @ApiResponse({
    status: 400,
    description:
      'Invalid parameters or body, or the meter does not use anchored windows',
  })
  @ApiResponse({
    status: 401,
    description: 'Missing, malformed, or unrecognized bearer token',
  })
  @ApiResponse({ status: 404, description: 'The meter slug is not configured' })
  @ApiResponse({ status: 500, description: 'Unexpected error' })
  @ApiResponse({
    status: 503,
    description:
      'Window anchors are temporarily unavailable, retry with backoff',
  })
  @ValidateResponse(windowAnchorSchema)
  async set(
    @Param('subject') subject: string,
    @Param('slug') slug: string,
    @Body() body: unknown,
    @CurrentMeteringClient()
    authenticatedMeteringClient: AuthenticatedMeteringClient
  ): Promise<WindowAnchor> {
    const params = parseRequest(windowAnchorParamsSchema, { subject, slug });
    const request = parseRequest(setWindowAnchorRequestSchema, body);
    return this.windowAnchorsService.setAnchor(
      { clientId: authenticatedMeteringClient.clientId, ...params },
      request.anchorDate
    );
  }

  @Get(':subject/:slug')
  @ApiOperation({
    summary: 'Get a subject’s window anchor for a meter',
    description:
      'Returns the window anchor set for a subject and meter. ' +
      'Requires a valid metering service credential.',
  })
  @ApiParam({ name: 'subject', description: 'Subject to look up' })
  @ApiParam({ name: 'slug', description: 'Slug of the anchored meter' })
  @ApiResponse({
    status: 200,
    description: 'The subject’s window anchor',
    schema: zodToOpenApi(windowAnchorSchema),
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid parameters. The subject or slug failed validation',
  })
  @ApiResponse({
    status: 401,
    description: 'Missing, malformed, or unrecognized bearer token',
  })
  @ApiResponse({
    status: 404,
    description:
      'The meter slug is not configured, or the subject has no stored anchor for the meter',
  })
  @ApiResponse({ status: 500, description: 'Unexpected error' })
  @ApiResponse({
    status: 503,
    description:
      'Window anchors are temporarily unavailable, retry with backoff',
  })
  @ValidateResponse(windowAnchorSchema)
  async get(
    @Param('subject') subject: string,
    @Param('slug') slug: string,
    @CurrentMeteringClient()
    authenticatedMeteringClient: AuthenticatedMeteringClient
  ): Promise<WindowAnchor> {
    const params = parseRequest(windowAnchorParamsSchema, { subject, slug });
    return this.windowAnchorsService.getAnchor({
      clientId: authenticatedMeteringClient.clientId,
      ...params,
    });
  }

  @Delete(':subject/:slug')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Delete a subject’s window anchor for a meter',
    description:
      'Deletes the window anchor for a subject and meter. The subject’s window becomes the calendar month until a new anchor is set. ' +
      'Requires a valid metering service credential.',
  })
  @ApiParam({ name: 'subject', description: 'Subject whose anchor is deleted' })
  @ApiParam({ name: 'slug', description: 'Slug of the anchored meter' })
  @ApiResponse({ status: 204, description: 'The anchor was deleted' })
  @ApiResponse({
    status: 400,
    description: 'Invalid parameters. The subject or slug failed validation',
  })
  @ApiResponse({
    status: 401,
    description: 'Missing, malformed, or unrecognized bearer token',
  })
  @ApiResponse({
    status: 404,
    description:
      'The meter slug is not configured, or the subject has no stored anchor for the meter',
  })
  @ApiResponse({ status: 500, description: 'Unexpected error' })
  @ApiResponse({
    status: 503,
    description:
      'Window anchors are temporarily unavailable, retry with backoff',
  })
  async delete(
    @Param('subject') subject: string,
    @Param('slug') slug: string,
    @CurrentMeteringClient()
    authenticatedMeteringClient: AuthenticatedMeteringClient
  ): Promise<void> {
    const params = parseRequest(windowAnchorParamsSchema, { subject, slug });
    await this.windowAnchorsService.deleteAnchor({
      clientId: authenticatedMeteringClient.clientId,
      ...params,
    });
  }
}
