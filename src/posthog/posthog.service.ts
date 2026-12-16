import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PostHog } from 'posthog-node';

type Properties = Record<string, unknown>;

/**
 * Server-side product analytics (PostHog).
 *
 * distinctId is always the Woosh User.id — the Next.js app identifies with the
 * same id, so browser and server events land on one person.
 *
 * Disabled (no-op) when POSTHOG_API_KEY is empty, so local dev and tests never
 * send anything. Every method swallows errors: analytics must never break a
 * request.
 */
@Injectable()
export class PosthogService implements OnApplicationShutdown {
  private readonly logger = new Logger(PosthogService.name);
  private readonly client: PostHog | null;

  constructor(config: ConfigService) {
    const apiKey = config.get<string>('POSTHOG_API_KEY')?.trim();
    const host =
      config.get<string>('POSTHOG_HOST')?.trim() || 'https://us.i.posthog.com';
    this.client = apiKey
      ? new PostHog(apiKey, { host, flushAt: 20, flushInterval: 10_000 })
      : null;
  }

  get enabled() {
    return this.client !== null;
  }

  capture(
    distinctId: string | null | undefined,
    event: string,
    properties: Properties = {},
    options: {
      /** Person properties to set (overwrites). */
      set?: Properties;
      /** Person properties to set only if missing (e.g. first seat). */
      setOnce?: Properties;
      /** Group analytics, e.g. { brand: brandId, organisation: orgId }. */
      groups?: Record<string, string>;
      /**
       * No Woosh user behind the event (e.g. a bank transfer webhook). Sends it
       * without creating a PostHog person, so it only counts toward groups.
       */
      personless?: boolean;
    } = {},
  ) {
    if (!this.client || !distinctId) return;
    try {
      this.client.capture({
        distinctId,
        event,
        properties: {
          source: 'backend',
          ...properties,
          ...(options.personless ? { $process_person_profile: false } : {}),
          ...(options.set ? { $set: options.set } : {}),
          ...(options.setOnce ? { $set_once: options.setOnce } : {}),
        },
        groups: options.groups,
      });
    } catch (error) {
      this.logger.warn(`PostHog capture failed for ${event}: ${String(error)}`);
    }
  }

  groupIdentify(groupType: string, groupKey: string, properties: Properties) {
    if (!this.client) return;
    try {
      this.client.groupIdentify({ groupType, groupKey, properties });
    } catch (error) {
      this.logger.warn(`PostHog groupIdentify failed: ${String(error)}`);
    }
  }

  captureException(
    error: unknown,
    distinctId?: string | null,
    properties: Properties = {},
  ) {
    if (!this.client) return;
    try {
      this.client.captureException(error, {
        distinctId: distinctId ?? undefined,
        properties: { source: 'backend', ...properties },
      });
    } catch (captureError) {
      this.logger.warn(
        `PostHog captureException failed: ${String(captureError)}`,
      );
    }
  }

  async onApplicationShutdown() {
    await this.client?.shutdown();
  }
}
