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
      // A number connected by pasting a system-user token only has the permissions ticked
      // when that token was generated. Embedded Signup asks for catalogue access itself;
      // a hand-entered token does not, even when the catalogues are already assigned to
      // the system user in Business Settings. Code 100 is Meta saying the token's app was
      // not granted this call — regenerating the token with catalog management is the
      // step that actually adds it.
      return 'This token can message on WhatsApp, but it cannot read catalogues. The number was ' +
             'connected by pasting a token, and that token was generated without catalogue access. ' +
             'In Meta Business Settings → Users → System users, open the user this token belongs to, ' +
             'Generate token, and include catalog management. The catalogues are already assigned to ' +
             'that user — paste the new token under manual setup. Customers can already open the ' +
             'catalogue from the icon in the chat.';
    case 190:
      return 'This number needs to be connected to Meta again before its catalogue can be read.';
    default:
      return 'Meta would not open this catalogue. Try again shortly, or tell us if it keeps happening.';
  }
}

/** Meta's review of the item on WhatsApp, in one word the page can filter on. */
function whatsAppReview(p: Record<string, unknown>): Pick<CatalogueProduct, 'review' | 'reviewLabel'> {
  const caps = Array.isArray(p.capability_to_review_status) ? p.capability_to_review_status : [];
  const wa = caps.find((c) => String((c as { key?: string })?.key ?? '').toUpperCase() === 'WHATSAPP') as
    { value?: string } | undefined;
  const raw = String(wa?.value || p.review_status || '').toLowerCase();
  switch (raw) {
    case 'approved': return { review: 'approved', reviewLabel: 'Approved' };
    case 'pending':  return { review: 'pending', reviewLabel: 'Pending' };
    case 'rejected': return { review: 'rejected', reviewLabel: 'Rejected' };
    case 'outdated': return { review: 'outdated', reviewLabel: 'Reviewing again' };
    default:         return { review: 'not_reviewed', reviewLabel: 'Not reviewed' };
  }
}

interface NamedCatalogue {
  id: string;
  name: string | null;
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
  /** WhatsApp's own review of this item. Customers only see `approved`. */
  review: 'approved' | 'pending' | 'rejected' | 'outdated' | 'not_reviewed';
  reviewLabel: string;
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

  private async graph(path: string, token: string): Promise<{ ok: boolean; status: number; json: any }> {
    const res = await fetch(`https://graph.facebook.com/${WA_API_VERSION}/${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const json = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, json };
  }

  private asCatalogues(json: any): NamedCatalogue[] {
    const rows = Array.isArray(json?.data) ? json.data : [];
    return rows
      .filter((c: { id?: string }) => c?.id)
      .map((c: { id: string; name?: string }) => ({
        id:   String(c.id),
        name: c.name ?? null,
      }));
  }

  /**
   * Catalogues this token is actually allowed to see.
   *
   * The WhatsApp account edge (`/{waba}/product_catalogs`) is the right list — it is the
   * catalogue linked to the number — but it demands `catalog_management`. A number
   * connected by pasting a system-user token often does not have that permission ticked,
   * so Meta answers 100/200 and the switch stays off even though Business Settings shows
   * the catalogues assigned to that same system user (the screenshot people send).
   *
   * Those assigned catalogues are a different call, `/{system-user}/assigned_product_catalogs`,
   * and the business that owns the WhatsApp account has `owned_product_catalogs` /
   * `client_product_catalogs`. Either of those is enough to turn the switch on. The WABA
   * edge is still tried first, because a catalogue merely assigned to the user is not
   * always the one customers see.
   */
  private async listCatalogues(wabaId: string, token: string): Promise<{
    catalogues: NamedCatalogue[];
    error: { code?: number; message?: string } | null;
    via: string | null;
  }> {
    const seen = new Map<string, NamedCatalogue>();
    let lastError: { code?: number; message?: string } | null = null;
    let via: string | null = null;

    const take = (label: string, json: any) => {
      const found = this.asCatalogues(json);
      if (found.length === 0) return;
      via ??= label;
      for (const c of found) seen.set(c.id, c);
    };

    const note = (label: string, status: number, json: any) => {
      lastError = json?.error ?? lastError;
      this.logger.warn(
        `Could not list catalogues via ${label}: (#${json?.error?.code ?? '?'}) ${json?.error?.message ?? status}`,
      );
    };

    const waba = await this.graph(`${wabaId}/product_catalogs?fields=id,name`, token);
    if (waba.ok) take('waba', waba.json);
    else note(`WABA ${wabaId}/product_catalogs`, waba.status, waba.json);

    // Hand-entered system-user tokens: the user in the token, then the catalogues
    // Business Settings has assigned to them. This is the path Embedded Signup never
    // needs, because that token is granted catalogue access as part of the login.
    if (seen.size === 0) {
      const me = await this.graph('me?fields=id', token);
      const userId = me.ok ? (me.json?.id as string | undefined) : undefined;
      if (!userId) {
        note('me', me.status, me.json);
      } else {
        const assigned = await this.graph(
          `${userId}/assigned_product_catalogs?fields=id,name`,
          token,
        );
        if (assigned.ok) take('assigned', assigned.json);
        else note(`system user ${userId}/assigned_product_catalogs`, assigned.status, assigned.json);
      }
    }

    if (seen.size === 0) {
      const owner = await this.graph(`${wabaId}?fields=owner_business_info`, token);
      const businessId = owner.ok
        ? (owner.json?.owner_business_info?.id as string | undefined)
        : undefined;
      if (!businessId) {
        if (!owner.ok) note(`WABA ${wabaId} owner`, owner.status, owner.json);
      } else {
        for (const edge of ['owned_product_catalogs', 'client_product_catalogs'] as const) {
          const listed = await this.graph(`${businessId}/${edge}?fields=id,name`, token);
          if (listed.ok) take(edge, listed.json);
          else note(`business ${businessId}/${edge}`, listed.status, listed.json);
          if (seen.size > 0) break;
        }
      }
    }

    return { catalogues: [...seen.values()], error: seen.size > 0 ? null : lastError, via };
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

    const listed = await this.listCatalogues(row.whatsappBusinessId, token);
    const commerce = await this.commerceSettings(row.phoneNumberId, token);

    if (listed.catalogues.length === 0 && listed.error) {
      // Not an error the person reading this can act on by retrying, so it is reported
      // rather than thrown: the screen still needs to render its switch.
      return {
        catalogues: [],
        error: plainCatalogueError(listed.error),
        connected: row.catalogId,
        liveAtMeta: commerce?.catalogVisible ?? null,
        cartEnabled: commerce?.cartEnabled ?? null,
      };
    }

    if (listed.via && listed.via !== 'waba') {
      this.logger.log(
        `Listed ${listed.catalogues.length} catalogue(s) for WABA ${row.whatsappBusinessId} via ${listed.via}`,
      );
    }

    return {
      catalogues: listed.catalogues,
      error: null as string | null,
      connected: row.catalogId,
      liveAtMeta: commerce?.catalogVisible ?? null,
      cartEnabled: commerce?.cartEnabled ?? null,
    };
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
      if (found.catalogues.length > 1) {
        throw new BadRequestException(
          `This account has ${found.catalogues.length} catalogues, so pick one: ` +
          found.catalogues.map((c) => c.name ?? c.id).join(', '),
        );
      }
      if (found.catalogues.length === 1) {
        catalogId = found.catalogues[0].id;
      } else if (found.liveAtMeta || found.error) {
        // The catalogue is already attached in WhatsApp Manager. Listing it needs a
        // permission this token may not have, but showing the icon does not.
        const shown = await this.setCommerceVisible(row.phoneNumberId, token, true);
        if (!shown && !found.liveAtMeta) {
          throw new BadRequestException(found.error ?? 'Meta would not show this catalogue.');
        }
        return { integrationId: row.id, catalogId: row.catalogId, name: null };
      } else {
        throw new BadRequestException(
          'This WhatsApp account has no catalogue yet. Create one in Meta Commerce Manager, ' +
          'then switch this on again.',
        );
      }
    }

    const res = await fetch(
      `https://graph.facebook.com/${WA_API_VERSION}/${catalogId}?fields=id,name`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    let name: string | null = null;
    if (!res.ok) {
      const body2 = await res.json().catch(() => null);
      const code = body2?.error?.code as number | undefined;
      this.logger.warn(
        `Could not read catalogue ${catalogId}: (#${code ?? '?'}) ${body2?.error?.message ?? res.status}`,
      );
      // A hand-pasted token can list the catalogues assigned to its system user and still
      // be refused the catalogue node itself. The id already came from a list Meta
      // returned, so it is safe to store — product messages use the messaging permission,
      // which this token has. Only a refusal that is not a permission error is fatal,
      // because that id may not exist.
      if (code !== 10 && code !== 100 && code !== 200) {
        throw new BadRequestException(plainCatalogueError(body2?.error));
      }
    } else {
      const meta = (await res.json()) as { id: string; name?: string };
      catalogId = meta.id;
      name = meta.name ?? null;
    }

    await this.prisma.whatsAppIntegration.update({
      where: { id: row.id },
      data:  { catalogId },
    });

    // Showing the catalogue in the chat is a WhatsApp setting, not a catalogue-API call,
    // so a token that cannot list products can still turn the icon and the basket on.
    await this.setCommerceVisible(row.phoneNumberId, token, true);

    return { integrationId: row.id, catalogId, name };
  }

  /**
   * Show or hide the catalogue icon and basket. This is a setting on the phone number,
   * not a catalogue-list call, so a token that cannot read the product list can still
   * change it. The catalogue itself stays in Commerce Manager either way.
   */
  private async setCommerceVisible(phoneNumberId: string, token: string, visible: boolean) {
    try {
      const commerce = await fetch(
        `https://graph.facebook.com/${WA_API_VERSION}/${phoneNumberId}/whatsapp_commerce_settings`,
        {
          method:  'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body:    JSON.stringify({ is_catalog_visible: visible, is_cart_enabled: visible }),
        },
      );
      if (!commerce.ok) {
        const errBody = await commerce.text();
        this.logger.warn(`Could not set commerce settings: ${commerce.status} ${errBody.slice(0, 300)}`);
        return false;
      }
      return true;
    } catch (err) {
      this.logger.warn(`Could not set commerce settings: ${(err as Error).message}`);
      return false;
    }
  }

  async disconnect(scope: TenantScope, integrationId?: string) {
    const { row, token } = await this.integration(scope, integrationId);
    await this.setCommerceVisible(row.phoneNumberId, token, false);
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
      fields: 'id,retailer_id,name,description,price,currency,availability,image_url,url,review_status,capability_to_review_status',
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
      ...whatsAppReview(p),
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

  /**
   * Creates a product in the catalogue this number is pointed at.
   * The product lives in Meta Commerce Manager; this is only the form for it.
   */
  async createProduct(scope: TenantScope, body: ProductWrite, integrationId?: string) {
    const { row, token } = await this.integration(scope, integrationId);
    if (!row.catalogId) {
      throw new BadRequestException('No catalogue is connected to this number yet. Turn it on from WhatsApp numbers.');
    }
    const fields = this.productFields(body, { requireCode: true, fillUrl: true });
    const json = await this.writeProduct(token, `${row.catalogId}/products`, fields);
    return { id: String(json?.id ?? ''), retailerId: fields.retailer_id };
  }

  /** Updates a product that is already in this number's catalogue. The product code stays as it is. */
  async updateProduct(scope: TenantScope, productId: string, body: ProductWrite, integrationId?: string) {
    const id = productId.trim();
    if (!/^\d+$/.test(id)) throw new BadRequestException('That product could not be found in this catalogue.');
    const { row, token } = await this.integration(scope, integrationId);
    if (!row.catalogId) {
      throw new BadRequestException('No catalogue is connected to this number yet. Turn it on from WhatsApp numbers.');
    }
    const fields = this.productFields(body, { requireCode: false, fillUrl: false });
    await this.writeProduct(token, id, fields);
    return { id };
  }

  private productFields(body: ProductWrite, opts: { requireCode: boolean; fillUrl: boolean }): Record<string, string> {
    const name = (body.name ?? '').trim();
    if (!name) throw new BadRequestException('Give the product a name.');
    if (name.length > 200) throw new BadRequestException('The name is too long. Keep it under 200 characters.');

    const amount = Number(String(body.price ?? '').replace(/,/g, '').trim());
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Enter a price greater than zero, such as 499 or 499.50.');
    }
    if (amount > 10_000_000) throw new BadRequestException('That price is too large.');

    const currency = (body.currency ?? 'INR').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw new BadRequestException('Currency should be a 3-letter code, such as INR.');

    const image = (body.imageUrl ?? '').trim();
    if (!image) throw new BadRequestException('Add a product image. Customers see it in the catalogue.');
    if (!/^https:\/\/.+/i.test(image)) {
      throw new BadRequestException('The image has to be a public https link. A file on your computer cannot be opened by WhatsApp.');
    }

    const link = (body.url ?? '').trim();
    if (link && !/^https:\/\/.+/i.test(link)) {
      throw new BadRequestException('The product link has to start with https://.');
    }

    const availability = (body.availability ?? 'in stock').trim().toLowerCase();
    if (!['in stock', 'out of stock'].includes(availability)) {
      throw new BadRequestException('Availability can be in stock or out of stock.');
    }

    const description = (body.description ?? '').trim();
    if (description.length > 5000) throw new BadRequestException('The description is too long. Keep it under 5000 characters.');

    const fields: Record<string, string> = {
      name,
      description: description || name,
      availability,
      condition: 'new',
      // Meta stores the price in the smallest unit: 499.50 INR is 49950.
      price: String(Math.round(amount * 100)),
      currency,
      image_url: image,
    };
    if (link) fields.url = link;
    else if (opts.fillUrl) fields.url = image;

    if (opts.requireCode) {
      const raw = (body.retailerId ?? '').trim();
      if (raw && !/^[A-Za-z0-9_-]{1,100}$/.test(raw)) {
        throw new BadRequestException('The product code can only use letters, numbers, hyphens and underscores.');
      }
      const code = raw || name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 80);
      const unique = code ? `${code}-${Date.now().toString(36)}`.slice(0, 100) : '';
      if (!raw && !unique) throw new BadRequestException('Give the product a code made of letters and numbers.');
      fields.retailer_id = raw || unique;
    }
    return fields;
  }

  private async writeProduct(token: string, path: string, fields: Record<string, string>) {
    const res = await fetch(`https://graph.facebook.com/${WA_API_VERSION}/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(fields),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      this.logger.warn(
        `Could not write product ${path}: (#${json?.error?.code ?? '?'}) ${json?.error?.message ?? res.status}`,
      );
      throw new BadRequestException(productWriteError(json?.error));
    }
    return json;
  }
}

interface ProductWrite {
  name?: string;
  price?: string | number;
  currency?: string;
  imageUrl?: string;
  url?: string;
  description?: string;
  availability?: string;
  retailerId?: string;
}

/** A refusal while saving a product, in words the person filling the form can use. */
function productWriteError(err: { code?: number; message?: string; error_user_msg?: string; error_subcode?: number } | null | undefined): string {
  const detail = (err?.error_user_msg || err?.message || '').trim();
  const permission = err?.code === 10 || err?.code === 200
    || /not been approved|permission|catalog management/i.test(detail);
  if (err?.code === 190) {
    return 'This number needs to be connected to Meta again before products can be added or edited.';
  }
  if (permission) {
    return 'This token can show the catalogue, but it is not allowed to add or edit products. Generate a new token with catalog management ticked, and paste it on the number.';
  }
  if (/does not exist|unsupported post|unknown path/i.test(detail)) {
    return 'That product is no longer in this catalogue. Refresh the page and open it again.';
  }
  if (/duplicate|already exists/i.test(detail)) {
    return 'A product with this code already exists. Change the product code and save again.';
  }
  if (/image|picture|photo/i.test(detail)) {
    return 'WhatsApp could not use that image. Use a public https link to a jpg or png. The link must open without a login.';
  }
  if (!detail) return 'WhatsApp did not save this product. Try again shortly.';
  if (!/invalid parameter/i.test(detail)) return detail;
  return 'WhatsApp refused this product. Check the name and price, and use an image that is a public https link.';
}
