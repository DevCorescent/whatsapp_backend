import {
  Controller, Get, Post, Query, Headers, Req, Res, Body, Param,
  HttpCode, HttpStatus, ForbiddenException, Logger,
} from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';
import { WebhookService } from '../../../../apps/messaging/src/webhook/webhook.service';
import { CallsWebhookService } from '../../../../apps/messaging/src/calls/calls-webhook.service';
import { BillingService } from '../../../../apps/billing/src/billing.service';
import type { WAWebhookPayload } from '../../../../apps/messaging/src/webhook/webhook.types';
import { InboundPipelineService } from '../../../../apps/messaging/src/webhook/inbound-pipeline.service';

@ApiTags('webhook')
@Controller('webhook')
export class GatewayWebhookController {
  private readonly logger = new Logger(GatewayWebhookController.name);

  constructor(
    private readonly webhook: WebhookService,
    private readonly calls:   CallsWebhookService,
    private readonly billing: BillingService,
    private readonly cfg:     ConfigService,
    private readonly pipeline: InboundPipelineService,
  ) {}

  // ── GET: Meta webhook verification challenge ──────────────────────────────
  // Uses @Res() to send the raw challenge string directly — bypassing the
  // global TransformInterceptor which would otherwise wrap it in { success, data }
  // and cause Meta's verification to fail (it expects the bare challenge back).
  @Get('whatsapp')
  @ApiOperation({ summary: 'Meta webhook verification challenge' })
  verifyWhatsApp(
    @Query('hub.mode')         mode:      string,
    @Query('hub.verify_token') token:     string,
    @Query('hub.challenge')    challenge: string,
    @Res() res: Response,
  ): void {
    const expected = this.cfg.get<string>('WHATSAPP_VERIFY_TOKEN', '');
    if (mode === 'subscribe' && token === expected) {
      this.logger.log('Webhook verified');
      res.status(200).send(challenge);
      return;
    }
    throw new ForbiddenException('Webhook verification failed');
  }

  /** How recently each number was warned about its stored app secret. */
  private readonly secretWarnedAt = new Map<string, number>();

  private warnStoredSecretWrong(phoneNumberId: string | null): void {
    const key = phoneNumberId ?? 'unknown';
    const last = this.secretWarnedAt.get(key) ?? 0;
    if (Date.now() - last < 60_000) return;
    this.secretWarnedAt.set(key, Date.now());
    this.logger.warn(
      `The app secret stored against ${key} does not match what Meta signs with — ` +
      `accepted on the platform secret instead. Clear that number's app secret.`,
    );
  }

  // ── POST: Inbound WhatsApp messages & statuses ────────────────────────────
  @Post('whatsapp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Inbound WhatsApp messages and delivery statuses' })
  async handleWhatsApp(
    @Req() req: Request & { rawBody?: Buffer },
    @Headers('x-hub-signature-256') signature: string,
  ) {
    const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body));
    const rawText = rawBody.toString('utf8');

    const phoneNumberId = this.webhook.extractPhoneNumberId(rawText);
    const verdict = await this.webhook.verifyWithAnySecret(rawBody, signature, phoneNumberId);

    if (!verdict.ok) {
      this.logger.warn(`Signature verification failed for phoneNumberId=${phoneNumberId ?? 'null'}`);
      throw new ForbiddenException('Invalid signature');
    }
    if (verdict.usedFallback) {
      // Accepted, but on a secret other than the one stored against this number — so the
      // stored one is wrong and somebody should take it out. Said once a minute at most,
      // because it would otherwise repeat on every single webhook.
      this.warnStoredSecretWrong(phoneNumberId);
    }

    try {
      const payload = JSON.parse(rawText) as WAWebhookPayload;

      if (payload?.object !== 'whatsapp_business_account') {
        return { success: true };
      }

      for (const entry of payload.entry ?? []) {
        for (const change of entry.changes ?? []) {
          if (change.field === 'messages') {
            await this.webhook.processChangeValue(change.value).catch(err =>
              this.logger.error(`Entry ${entry.id} processing error`, err),
            );
          } else if (change.field === 'calls') {
            await this.calls.process(change.value).catch(err =>
              this.logger.error(`Entry ${entry.id} calls processing error`, err),
            );
          } else if (change.field === 'user_preferences') {
            // Someone turned marketing messages on or off. This arrives the moment they
            // do it, rather than when the next campaign tries and is rejected.
            await this.webhook.processUserPreferences(change.value).catch(err =>
              this.logger.error(`Entry ${entry.id} user preference error`, err),
            );
          } else {
            this.logger.debug(`Webhook field ignored: ${change.field}`);
          }
        }
      }
    } catch (err) {
      this.logger.error('Unrecoverable webhook error', err);
    }

    // Always return 200 — Meta will retry on anything else
    return { success: true };
  }

  @Post('flow/:token')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Trigger an AI flow from its secret webhook URL' })
  triggerFlow(
    @Param('token') token: string,
    @Body() body: { contactId?: string; phone?: string; name?: string; variables?: Record<string, unknown> },
  ) {
    return this.pipeline.triggerWebhookFlow(token, body);
  }

  // ── POST: Razorpay payment webhook ────────────────────────────────────────
  @Post('razorpay')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Razorpay payment webhook' })
  async handleRazorpay(
    @Req() req: Request & { rawBody?: Buffer },
    @Headers('x-razorpay-signature') sig: string,
  ) {
    const rawBody = req.rawBody
      ? req.rawBody.toString('utf8')
      : JSON.stringify(req.body);
    return this.billing.handleRazorpayWebhook(rawBody, sig ?? '');
  }

  // ── POST: Stripe payment webhook ──────────────────────────────────────────
  @Post('stripe')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Stripe payment webhook' })
  async handleStripe(
    @Req() req: Request & { rawBody?: Buffer },
    @Headers('stripe-signature') sig: string,
  ) {
    const rawBody = req.rawBody
      ? req.rawBody.toString('utf8')
      : JSON.stringify(req.body);
    return this.billing.handleStripeWebhook(rawBody, sig ?? '');
  }
}
