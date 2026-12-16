import {
  ArgumentsHost,
  Catch,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Request } from 'express';
import { PosthogService } from './posthog.service';

/**
 * Reports unexpected server errors (5xx and non-HTTP exceptions) to PostHog
 * Error Tracking, then lets Nest respond exactly as it did before.
 * 4xx errors (validation, auth, not found) are expected and not reported.
 */
@Catch()
export class PosthogExceptionFilter extends BaseExceptionFilter {
  constructor(private readonly posthog: PosthogService) {
    super();
  }

  catch(exception: unknown, host: ArgumentsHost) {
    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    if (status >= 500 && host.getType() === 'http') {
      const req = host.switchToHttp().getRequest<Request>();
      const user: unknown = req.user;
      const userId =
        user &&
        typeof user === 'object' &&
        'id' in user &&
        typeof user.id === 'string'
          ? user.id
          : undefined;
      this.posthog.captureException(exception, userId, {
        method: req.method,
        route: (req.route as { path?: string } | undefined)?.path ?? req.path,
        status,
      });
    }

    if (host.getType() === 'http') {
      super.catch(exception, host);
      return;
    }
    throw exception;
  }
}
