import { Injectable, BadRequestException, NotFoundException, Logger } from '@nestjs/common';
import { PrismaService } from '@lib/prisma';
import { TenantScope, decryptSecret, WA_API_VERSION } from '@lib/common';

/**
 * Meta's refusal, said in words the business owner can act on.
 *
 * (#100) "This application has not been approved to use this api" names a permission
 * missing from *our* Meta app, not anything wrong on the customer's side — they can have
 * the catalogue correctly built and connected in Commerce Manager and still see it. Shown
 * raw it reads as their fault and sends them searching their own settings, so it is
 * translated, and it says what still works meanwhile: the catalogue icon in the chat
 * header and the catalogue card from the inbox both go through Meta's own connection to
 * the number and need none of this.
 */
function plainCatalogueError(err: { code?: number; message?: string } | null | undefined): string {
  switch (err?.code) {
    case 10:
    case 100:
    case 200:
      return 'Waboxa cannot read your product list yet — our WhatsApp app is still waiting on ' +
             'catalogue permission from Meta. Your catalogue itself is fine: customers can already ' +
             'open it from the catalogue icon in the chat, and you can send it from the inbox.';
    case 190:
      return 'This number needs to be connected to Meta again before its catalogue can be read.';
    default:
      return 'Meta would not open this catalogue. Try again shortly, or tell us if it keeps happening.';
  }
}

export interface CatalogueProduct {
  id: string;
  retailerId: string;
  name: string;
  description: string | null;
  price: string | null;
  currency: string | null;
  availability: string | null;
  imageUrl: string | null;
  url: string | null;
}

/**
 * The WhatsApp product catalogue.
 *
 * Products live in Meta's Commerce Manager and are read from there on demand rather than
 * copied here. A copy would give two answers to "what does this cost", and the wrong one
 * would be ours — a customer being shown a stale price is worse than a list that takes a
 * moment to load.
 *
 * What this adds is the part Commerce Manager does not do: connecting a catalogue to a
 * number, listing it where the rest of the work happens, and sending a product into a
 * conversation.
 */
@Injectable()
export class CatalogueService {
  private readonly logger = new Logger(CatalogueService.name);

  constructor(private readonly prisma: PrismaService) {}

  private async integration(scope: TenantScope, integrationId?: string) {
    const row = integrationId
      ? await this.prisma.whatsAppIntegration.findFirst({
          where: { id: integrationId, businessId: scope.businessId, tenantId: scope.tenantId },
        })
      : await this.prisma.whatsAppIntegration.findFirst({
          where: { businessId: scope.businessId, tenantId: scope.tenantId, isActive: true, isDefault: true },
        });
    if (!row) throw new NotFoundException('No WhatsApp number found for this department');

    const token = row.accessToken ? decryptSecret(row.accessToken) : null;
    if (!token) throw new BadRequestException('This WhatsApp number has no usable access token');
    return { row, token };
  }

  /**
   * What Meta says this number is showing its customers.
   *
   * This is the one commerce call our token can make: listing the account's catalogues
   * needs a permission the platform app does not hold, but the number's own commerce
   * settings do not. It is worth asking, because without it a number whose catalogue is
   * connected and live at Meta is reported here as having none — which is both wrong and
   * the opposite of reassuring for somebody who has just finished connecting one.
   *
   * Any failure means "we could not ask", never "there is none".
   */
  private async commerceSettings(phoneNumberId: string, token: string) {
    try {
      const res = await fetch(
        `https://graph.facebook.com/${WA_API_VERSION}/${phoneNumberId}/whatsapp_commerce_settings`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      const json = await res.json().catch(() => null);
      if (!res.ok) return null;
      const first = (json?.data ?? [])[0] as Record<string, unknown> | undefined;
      if (!first) return null;
      return {
        catalogVisible: Boolean(first.is_catalog_visible),
        cartEnabled:    Boolean(first.is_cart_enabled),
      };
    } catch {
      return null;
    }
  }

  /** Which catalogue, if any, each of this department's numbers is connected to. */
  async status(scope: TenantScope) {
    const rows = await this.prisma.whatsAppIntegration.findMany({
      where:  { businessId: scope.businessId, tenantId: scope.tenantId, isActive: true },
      select: {
        id: true, displayName: true, phoneNumber: true, catalogId: true, isDefault: true,
        phoneNumberId: true, accessToken: true,
      },
      orderBy: { isDefault: 'desc' },
    });

    // One call per number, all at once — a department has a handful, and a slow or
    // failed one must not hold up or empty the list.
    return Promise.all(rows.map(async ({ accessToken, phoneNumberId, ...r }) => {
      const token = accessToken ? decryptSecret(accessToken) : null;
      const commerce = token ? await this.commerceSettings(phoneNumberId, token) : null;
      return {
        ...r,
        connected: Boolean(r.catalogId),
        /** Meta's own answer: is this number showing a catalogue to its customers? */
        liveAtMeta: commerce?.catalogVisible ?? null,
        cartEnabled: commerce?.cartEnabled ?? null,
      };
    }));
  }

  /**
   * The catalogues this number's WhatsApp account already has.
   *
   * Meta knows this, and asking it is the whole point: the screen used to want a
   * Catalogue ID typed in from Commerce Manager, which is a number an ordinary business
   * owner has no way to produce. The account the number belongs to is linked to its
   * catalogues at Meta's end, so we read them from there and let someone pick by name.
   */
  async available(scope: TenantScope, integrationId?: string) {
    const { row, token } = await this.integration(scope, integrationId);
    if (!row.whatsappBusinessId) {
      return { catalogues: [], error: 'This number has no WhatsApp Business Account on record.' };
    }

    const res = await fetch(
      `https://graph.facebook.com/${WA_API_VERSION}/${row.whatsappBusinessId}` +
      `/product_catalogs?fields=id,name`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      // Not an error the person reading this can act on by retrying, so it is reported
      // rather than thrown: the screen still needs to render its switch.
      // Meta's own wording is kept in the log, where it is useful, and nowhere else.
      this.logger.warn(
        `Could not list catalogues for WABA ${row.whatsappBusinessId}: ` +
        `(#${json?.error?.code ?? '?'}) ${json?.error?.message ?? res.status}`,
      );
      const commerce = await this.commerceSettings(row.phoneNumberId, token);
      return {
        catalogues: [],
        error: plainCatalogueError(json?.error),
        liveAtMeta: commerce?.catalogVisible ?? null,
        cartEnabled: commerce?.cartEnabled ?? null,
      };
    }

    const catalogues = ((json?.data ?? []) as Record<string, unknown>[]).map((c) => ({
      id:   String(c.id),
      name: (c.name as string) ?? null,
    }));
    return { catalogues, error: null as string | null, connected: row.catalogId };
  }

  /**
   * Points a number at a catalogue.
   *
   * With no id, the one on the number's own WhatsApp account is used — which is what
   * almost everyone wants and the only version a non-technical owner can complete. An id
   * may still be given for an account that holds several, and it is checked with Meta
   * either way: a wrong one stored now would surface much later as an empty product list,
   * with nothing to say which of the two was wrong.
   */
  async connect(scope: TenantScope, body: { catalogId?: string; integrationId?: string }) {
    const { row, token } = await this.integration(scope, body.integrationId);
    let catalogId = body.catalogId?.trim();

    if (!catalogId) {
      const found = await this.available(scope, body.integrationId);
      if (found.error) throw new BadRequestException(found.error);
      if (found.catalogues.length === 0) {
        throw new BadRequestException(
          'This WhatsApp account has no catalogue yet. Create one in Meta Commerce Manager, ' +
          'then switch this on again.',
        );
      }
      if (found.catalogues.length > 1) {
        throw new BadRequestException(
          `This account has ${found.catalogues.length} catalogues, so pick one: ` +
          found.catalogues.map((c) => c.name ?? c.id).join(', '),
        );
      }
      catalogId = found.catalogues[0].id;
    }

    const res = await fetch(
      `https://graph.facebook.com/${WA_API_VERSION}/${catalogId}?fields=id,name`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!res.ok) {
      const body2 = await res.json().catch(() => null);
      this.logger.warn(
        `Could not read catalogue ${catalogId}: (#${body2?.error?.code ?? '?'}) ${body2?.error?.message ?? res.status}`,
      );
      throw new BadRequestException(plainCatalogueError(body2?.error));
    }
    const meta = (await res.json()) as { id: string; name?: string };

    await this.prisma.whatsAppIntegration.update({
      where: { id: row.id },
      data:  { catalogId: meta.id },
    });
    return { integrationId: row.id, catalogId: meta.id, name: meta.name ?? null };
  }

  async disconnect(scope: TenantScope, integrationId?: string) {
    const { row } = await this.integration(scope, integrationId);
    await this.prisma.whatsAppIntegration.update({ where: { id: row.id }, data: { catalogId: null } });
    return { integrationId: row.id, connected: false };
  }

  /**
   * The products in the connected catalogue.
   *
   * @param after Meta's cursor. Catalogues run to thousands of items, so they are paged
   *   rather than fetched whole — the screen asks for more when it needs them.
   */
  async products(scope: TenantScope, query: { integrationId?: string; search?: string; after?: string } = {}) {
    const { row, token } = await this.integration(scope, query.integrationId);
    if (!row.catalogId) {
      throw new BadRequestException('No catalogue is connected to this number yet.');
    }

    const params = new URLSearchParams({
      fields: 'id,retailer_id,name,description,price,currency,availability,image_url,url',
      limit:  '50',
    });
    if (query.after) params.set('after', query.after);
    // Meta filters server-side, which keeps a large catalogue off this machine entirely.
    if (query.search?.trim()) {
      params.set('filter', JSON.stringify({ name: { i_contains: query.search.trim() } }));
    }

    const res = await fetch(
      `https://graph.facebook.com/${WA_API_VERSION}/${row.catalogId}/products?${params}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      this.logger.warn(
        `Could not read products of ${row.catalogId}: ` +
        `(#${json?.error?.code ?? '?'}) ${json?.error?.message ?? res.status}`,
      );
      throw new BadRequestException(plainCatalogueError(json?.error));
    }

    const products: CatalogueProduct[] = (json?.data ?? []).map((p: Record<string, unknown>) => ({
      id:           String(p.id),
      retailerId:   String(p.retailer_id ?? ''),
      name:         String(p.name ?? ''),
      description:  (p.description as string) ?? null,
      price:        (p.price as string) ?? null,
      currency:     (p.currency as string) ?? null,
      availability: (p.availability as string) ?? null,
      imageUrl:     (p.image_url as string) ?? null,
      url:          (p.url as string) ?? null,
    }));

    return { products, next: json?.paging?.cursors?.after ?? null, catalogId: row.catalogId };
  }

  /**
   * Sends one product, or a set of them, into a conversation.
   *
   * Items are named by their retailer id — the code the business uses in its own
   * catalogue — because that is what someone reading the list recognises, and what Meta
   * expects in the message.
   */
  async sendProducts(
    scope: TenantScope,
    body: { conversationId: string; retailerIds: string[]; bodyText?: string; footerText?: string },
  ) {
    if (!body.retailerIds?.length) throw new BadRequestException('retailerIds is required.');

    const conversation = await this.prisma.conversation.findFirst({
      where:   { id: body.conversationId, tenantId: scope.tenantId, businessId: scope.businessId },
      include: { contact: { select: { phone: true } } },
    });
    if (!conversation) throw new NotFoundException('That conversation is not in this department');

    const { row, token } = await this.integration(scope, conversation.whatsappIntegrationId ?? undefined);
    if (!row.catalogId) throw new BadRequestException('No catalogue is connected to this number yet.');

    const single = body.retailerIds.length === 1;
    const interactive = single
      ? {
          type: 'product',
          body: body.bodyText ? { text: body.bodyText } : undefined,
          action: { catalog_id: row.catalogId, product_retailer_id: body.retailerIds[0] },
        }
      : {
          type: 'product_list',
          header: { type: 'text', text: body.bodyText?.slice(0, 60) || 'Our products' },
          body:   { text: body.bodyText || 'Here is what we have.' },
          footer: body.footerText ? { text: body.footerText } : undefined,
          action: {
            catalog_id: row.catalogId,
            sections: [{
              title: 'Products',
              product_items: body.retailerIds.map((id) => ({ product_retailer_id: id })),
            }],
          },
        };

    const res = await fetch(
      `https://graph.facebook.com/${WA_API_VERSION}/${row.phoneNumberId}/messages`,
      {
        method:  'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: conversation.contact.phone,
          type: 'interactive',
          interactive,
        }),
      },
    );
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      throw new BadRequestException(json?.error?.message ?? 'WhatsApp refused the product message');
    }

    this.logger.log(`Sent ${body.retailerIds.length} product(s) to conversation ${conversation.id}`);
    return { sent: true, waMessageId: json?.messages?.[0]?.id ?? null };
  }
}
