import { Global, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { PosthogExceptionFilter } from './posthog-exception.filter';
import { PosthogService } from './posthog.service';

@Global()
@Module({
  providers: [
    PosthogService,
    { provide: APP_FILTER, useClass: PosthogExceptionFilter },
  ],
  exports: [PosthogService],
})
export class PosthogModule {}
