import { Injectable, NotFoundException, BadRequestException, ForbiddenException, Optional } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '@lib/prisma';
import {
  TenantScope, MessageEventsService, docTypeOf, extractFileText, extractUrlText,
  validateFlowDocument, assertOutboundUrl, flowConflicts,
} from '@lib/common';
import { AiService } from '../ai/ai.service';

/** How many passages a document splits into. Retrieval reads the text itself;
 *  the count is what the knowledge card and the FAQ screen report. */
function chunkCountOf(text: string): number {
  const clean = text.trim();
  if (!clean) return 0;
  return Math.ceil(clean.length / 800);
}

const FLOW_TRIGGER_TYPES = [
  'KEYWORD',
  'INBOUND',
  'FIRST_MESSAGE',
  'CONTACT_CREATED',
  'LEAD_CREATED',
  'LEAD_STATUS_CHANGED',
  'LEAD_CLOSED',
  'WEBHOOK',
] as const;

/**
 * Every leaf of a JSON response as a dot path, so each can be offered as a thing to pick.
 *
 * Arrays are indexed rather than skipped — `data.0.id` is a real answer to "which field
 * holds the reference" when an API returns a list of one.
 */
function flattenJson(value: unknown, prefix = '', out: { path: string; value: string }[] = []) {
  if (out.length >= 60) return out;
  if (value === null || typeof value !== 'object') {
    if (prefix) out.push({ path: prefix, value: String(value).slice(0, 120) });
    return out;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    flattenJson(v, prefix ? `${prefix}.${k}` : k, out);
  }
  return out;
}

@Injectable()
export class KnowledgeService {
  constructor(
    private readonly prisma:  PrismaService,
    private readonly ai:      AiService,
    private readonly config:  ConfigService,
    private readonly events:  MessageEventsService,
    @Optional() private readonly queue?: any,
  ) {}

  // ── AI billing helpers ──────────────────────────────────────────────────────

  private async guardAiAccess(scope: TenantScope): Promise<void> {
    const sub = await this.prisma.subscription.findUnique({
      where:   { tenantId: scope.tenantId },
      include: { plan: { select: { aiEnabled: true, aiCredits: true } } },
    });
    const plan = (sub as any)?.plan;
    if (plan && plan.aiEnabled === false) {
      throw new ForbiddenException('AI is not on your plan');
    }
    const aiCredits: number    = plan?.aiCredits    ?? 0;
    const aiCreditsUsed: number = (sub as any)?.aiCreditsUsed  ?? 0;
    const aiCreditsExtra: number = (sub as any)?.aiCreditsExtra ?? 0;
    // Bought credits count too: an account that has paid for more is not out of credits
    // just because the plan's own allowance is gone.
    if (aiCredits > 0 && aiCreditsUsed >= aiCredits && aiCreditsExtra <= 0) {
      throw new ForbiddenException('AI credits are used up for this period. Buy more from Billing, or wait for the plan to renew.');
    }
    if (scope.userId) {
      const user = await this.prisma.user.findUnique({
        where:  { id: scope.userId },
        select: { aiCreditLimit: true, aiCreditsUsed: true },
      });
      const userLimit: number = (user as any)?.aiCreditLimit ?? 0;
      const userUsed: number  = (user as any)?.aiCreditsUsed  ?? 0;
      if (userLimit > 0 && userUsed >= userLimit) {
        throw new ForbiddenException('Your personal AI credit limit has been reached');
      }
    }
  }

  private async chargeAiCredit(scope: TenantScope): Promise<void> {
    // The plan's own allowance first, then anything bought. Bought credits are taken off
    // the balance rather than counted as usage, because a renewal zeroes usage and must
    // not take paid-for credits with it.
    const sub = await this.prisma.subscription.findUnique({
      where:  { tenantId: scope.tenantId },
      select: { aiCreditsUsed: true, aiCreditsExtra: true, plan: { select: { aiCredits: true } } },
    });
    const included  = (sub as any)?.plan?.aiCredits ?? 0;
    const used      = (sub as any)?.aiCreditsUsed ?? 0;
    const fromExtra = included > 0 && used >= included;

    await Promise.all([
      this.prisma.subscription.updateMany({
        where: { tenantId: scope.tenantId },
        data:  (fromExtra
          ? { aiCreditsExtra: { decrement: 1 } }
          : { aiCreditsUsed:  { increment: 1 } }) as any,
      }),
      scope.userId
        ? this.prisma.user.updateMany({
            where: { id: scope.userId, tenantId: scope.tenantId },
            data:  { aiCreditsUsed: { increment: 1 } } as any,
          })
        : Promise.resolve(),
    ]);
  }

  // ── Knowledge docs ──────────────────────────────────────────────────────────

  async listDocs(scope: TenantScope, query: { page?: number; limit?: number; search?: string }) {
    const page  = Math.max(1, query.page ?? 1);
    const limit = Math.min(200, query.limit ?? 20);
    const skip  = (page - 1) * limit;
    const where: any = { tenantId: scope.tenantId, businessId: scope.businessId };
    if (query.search) where.name = { contains: query.search, mode: 'insensitive' };
    const [rows, total] = await Promise.all([
      this.prisma.knowledgeDoc.findMany({ where, skip, take: limit, orderBy: { createdAt: 'desc' } }),
      this.prisma.knowledgeDoc.count({ where }),
    ]);
    // The list shipped every document's full text to the browser and never displayed a
    // character of it — a single long PDF is a couple of hundred kilobytes of payload.
    // How much text there is, is the one thing the list does need to know.
    const docs = rows.map(({ content, ...doc }) => ({
      ...doc,
      textLength: content?.length ?? 0,
      chunkCount: doc.chunkCount || chunkCountOf(content ?? ''),
    }));
    return { docs, total, page, limit };
  }

  async getDoc(scope: TenantScope, id: string) {
    const doc = await this.prisma.knowledgeDoc.findFirst({
      where: { id, tenantId: scope.tenantId, businessId: scope.businessId },
    });
    if (!doc) throw new NotFoundException('Knowledge doc not found');
    return doc;
  }

  /**
   * "Indexed" means the AI can read this document.
   *
   * There is no vector store wired up and no ingest worker — retrieval is a text match
   * over the `content` column — so the flag has only ever had one honest meaning: there
   * is text here. It used to be written `false` on create and then set `true` by nothing
   * at all, which is how four PDFs with no text in them came to be listed as indexed
   * while the auto-reply quietly found nothing to say.
   */
  private async saveDoc(scope: TenantScope, data: {
    name: string; type: string; url?: string | null; content: string;
    problem?: string | null; metadata?: Record<string, unknown>;
  }) {
    return this.prisma.knowledgeDoc.create({
      data: {
        tenantId:   scope.tenantId,
        businessId: scope.businessId,
        name:       data.name,
        type:       data.type,
        url:        data.url ?? null,
        content:    data.content || null,
        isIndexed:  data.content.length > 0,
        chunkCount: chunkCountOf(data.content),
        metadata:   {
          ...(data.metadata ?? {}),
          ...(data.problem ? { problem: data.problem } : {}),
        } as any,
      },
    });
  }

  /** Files from the upload dialog: read each one's text, then store it. */
  async createDocsFromFiles(scope: TenantScope, files: Express.Multer.File[]) {
    const docs = [];
    for (const file of files) {
      const name = file.originalname || 'Document';
      const { text, problem } = await extractFileText(file.buffer, name, file.mimetype);
      docs.push(
        await this.saveDoc(scope, {
          name,
          type:    docTypeOf(name, file.mimetype),
          content: text,
          problem,
          metadata: { size: file.size },
        }),
      );
    }
    const unreadable = docs.filter((d) => !d.isIndexed).length;
    return {
      success: true,
      docs,
      ...(unreadable
        ? { warning: `${unreadable} of ${docs.length} file${docs.length === 1 ? '' : 's'} had no readable text.` }
        : {}),
    };
  }

  async createDoc(scope: TenantScope, data: {
    name: string; type: string; url?: string; content?: string; metadata?: unknown;
  }) {
    if (!data?.name || !data?.type) {
      throw new BadRequestException('A document needs a name and a type.');
    }

    // A URL used to be stored as a bare link with no text behind it, so "indexing" a web
    // page added a row the AI could never read. Fetch it here instead.
    if (data.type === 'URL' && data.url && !data.content) {
      const { text, problem } = await extractUrlText(data.url);
      return this.saveDoc(scope, {
        name: data.name, type: 'URL', url: data.url, content: text, problem,
        metadata: (data.metadata as Record<string, unknown>) ?? undefined,
      });
    }

    return this.saveDoc(scope, {
      name:    data.name,
      type:    data.type,
      url:     data.url,
      content: data.content ?? '',
      metadata: (data.metadata as Record<string, unknown>) ?? undefined,
    });
  }

  async updateDoc(scope: TenantScope, id: string, data: { name?: string }) {
    await this.getDoc(scope, id);
    return this.prisma.knowledgeDoc.update({
      where: { id },
      data:  { name: data.name },
    });
  }

  async deleteDoc(scope: TenantScope, id: string) {
    const doc = await this.getDoc(scope, id);
    await this.prisma.knowledgeDoc.delete({ where: { id } });
    // Fire-and-forget: remove vectors from Qdrant so they don't orphan
    this.deleteDocumentVectors(doc).catch(() => {});
    return { success: true };
  }

  private async deleteDocumentVectors(doc: any): Promise<void> {
    const url     = this.config.get<string>('QDRANT_URL', '');
    const apiKey  = this.config.get<string>('QDRANT_API_KEY', '');
    const collection = this.config.get<string>('QDRANT_COLLECTION', 'knowledge');
    if (!url) return;

    const vectorIds: string[] = Array.isArray(doc.vectorIds) ? doc.vectorIds : [];
    if (vectorIds.length === 0) return;

    await fetch(`${url}/collections/${collection}/points/delete`, {
      method:  'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { 'api-key': apiKey } : {}),
      },
      body: JSON.stringify({ points: vectorIds }),
    });
  }

  /**
   * Read the document again.
   *
   * A web page is fetched afresh, which is the only case where re-reading can find
   * anything new. An uploaded file cannot be: the bytes are not kept anywhere, so there
   * is nothing to re-read and the answer is to upload it again.
   *
   * This used to set `isIndexed: false` and push a job onto a queue with no consumer, so
   * pressing Reindex on a working document took it away from the AI permanently.
   */
  async reindexDoc(scope: TenantScope, id: string) {
    const doc = await this.getDoc(scope, id);

    if (doc.type === 'URL' && doc.url) {
      const { text, problem } = await extractUrlText(doc.url);
      if (!text) throw new BadRequestException(problem ?? 'That page had no readable text.');
      return this.prisma.knowledgeDoc.update({
        where: { id },
        data:  { content: text, isIndexed: true, chunkCount: chunkCountOf(text) },
      });
    }

    if (!doc.content) {
      throw new BadRequestException(
        'This document has no text stored, and the original file was not kept. Upload it again.',
      );
    }

    return this.prisma.knowledgeDoc.update({
      where: { id },
      data:  { isIndexed: true, chunkCount: chunkCountOf(doc.content ?? '') },
    });
  }

  // ── FAQ state (stored in doc.metadata) ─────────────────────────────────────

  /**
   * The model this workspace chose, if it chose one.
   *
   * Knowledge-base work always used the deployment default, so picking a better model on
   * the AI settings screen changed the chat replies and left FAQ generation exactly as it
   * was — which is a confusing thing to be sold.
   */
  private async chosenModel(scope: TenantScope): Promise<string | null> {
    const [tenant, business] = await Promise.all([
      this.prisma.tenantSettings.findUnique({
        where: { tenantId: scope.tenantId }, select: { aiModel: true },
      }).catch(() => null),
      this.prisma.business.findUnique({
        where: { id: scope.businessId }, select: { aiModel: true },
      }).catch(() => null),
    ]);
    const chosen = tenant?.aiModel || business?.aiModel || '';
    return chosen.includes('/') ? chosen : null;
  }

  async getFaqState(scope: TenantScope, docId: string) {
    const doc  = await this.getDoc(scope, docId);
    const meta = (doc.metadata ?? {}) as Record<string, any>;
    return {
      faqs:        meta.faqs        ?? [],
      generatedAt: meta.faqUpdatedAt ?? null,
      style:       meta.faqStyle    ?? null,
      truncated:   meta.faqTruncated ?? false,
    };
  }

  /**
   * Generate FAQs for a document.
   *
   * Two modes, because the screen uses two. `mode: 'questions'` proposes questions only
   * and returns them for the editor to answer one at a time — which is what the Generate
   * and "One more" buttons have always asked for, and what this endpoint silently
   * ignored: it read `force` alone, generated a whole list of question-and-answer pairs,
   * and returned a shape with no `questions` in it. The editor read `questions` off that,
   * got nothing, and appeared to do nothing at all.
   */
  async generateDocFaqs(
    scope: TenantScope,
    docId: string,
    body: { force?: boolean; mode?: string; existing?: string[]; count?: number; style?: any } | boolean = {},
  ) {
    const opts = typeof body === 'boolean' ? { force: body } : (body ?? {});
    const force = Boolean(opts.force);
    const doc  = await this.getDoc(scope, docId);
    const meta = (doc.metadata ?? {}) as Record<string, any>;

    if (opts.mode === 'questions') {
      if (!doc.content) {
        throw new BadRequestException('Document has no content to draw questions from.');
      }
      await this.guardAiAccess(scope);
      const questions = await this.ai.proposeQuestions(
        [{ name: doc.name, content: doc.content }],
        { count: opts.count, existing: opts.existing, style: opts.style, model: await this.chosenModel(scope) },
      );
      await this.chargeAiCredit(scope);
      // Not written to the document: these are a proposal, and the editor persists them
      // as each one is answered. Storing them now would make a run the author abandoned
      // look like a list they had kept.
      return { questions, docId };
    }

    if (!force && meta.faqs?.length > 0) {
      return { faqs: meta.faqs, generatedAt: meta.faqUpdatedAt ?? null, truncated: false, cached: true };
    }

    if (!doc.content) {
      throw new BadRequestException('Document has no content to generate FAQs from.');
    }

    await this.guardAiAccess(scope);
    const faqs = await this.ai.generateFaqs(doc.content, doc.name, await this.chosenModel(scope));
    await this.chargeAiCredit(scope);
    const generatedAt = new Date().toISOString();
    // Nothing is cut off any more: the document is read in sections from end to end.
    const truncated = false;
    await this.prisma.knowledgeDoc.update({
      where: { id: docId },
      data:  {
        metadata: {
          ...(meta as any),
          faqs,
          faqGenerated: true,
          faqUpdatedAt: generatedAt,
          faqTruncated: truncated,
        },
      },
    });
    return { faqs, generatedAt, truncated, cached: false };
  }

  /**
   * Save the list, and the style it is to be written in.
   *
   * The style came with every save from the screen and was dropped here, so changing the
   * length or the language appeared to save and was gone on the next load.
   */
  async saveFaqState(scope: TenantScope, docId: string, faqs: any[], style?: any) {
    const doc  = await this.getDoc(scope, docId);
    const meta = (doc.metadata ?? {}) as Record<string, any>;
    const updatedAt = new Date().toISOString();
    await this.prisma.knowledgeDoc.update({
      where: { id: docId },
      data:  {
        metadata: {
          ...(meta as any),
          faqs,
          ...(style ? { faqStyle: style } : {}),
          faqUpdatedAt: updatedAt,
        },
      },
    });
    return {
      faqs,
      generatedAt: updatedAt,
      style: style ?? meta.faqStyle ?? null,
      truncated: meta.faqTruncated ?? false,
    };
  }

  /**
   * Answer one question and keep the list it belongs to.
   *
   * `faqs` is the list as it stands on screen, and taking it is what makes the editor
   * work at all: questions are proposed into the browser and answered one by one, so a
   * freshly proposed row does not exist on the server yet. Answering by index against the
   * stored copy could only ever say "FAQ index out of range" — which is exactly what
   * generating a batch and watching nothing happen looked like.
   */
  async answerDocFaq(
    scope: TenantScope,
    docId: string,
    index: number,
    incoming?: any[],
    style?: any,
  ) {
    const doc  = await this.getDoc(scope, docId);
    const meta = (doc.metadata ?? {}) as Record<string, any>;
    const faqs = Array.isArray(incoming) && incoming.length > 0
      ? incoming.map((f) => ({ ...f }))
      : ((meta.faqs ?? []) as any[]).map((f) => ({ ...f }));

    if (index < 0 || index >= faqs.length) {
      throw new BadRequestException('FAQ index out of range');
    }
    if (!doc.content) throw new BadRequestException('Document has no content');

    await this.guardAiAccess(scope);
    const faq    = faqs[index];
    const answer = await this.ai.answerQuestion(
      faq.question, doc.content, style ?? meta.faqStyle, await this.chosenModel(scope),
    );
    await this.chargeAiCredit(scope);
    faqs[index]  = { ...faq, answer };

    await this.prisma.knowledgeDoc.update({
      where: { id: docId },
      data:  {
        metadata: {
          ...(meta as any),
          faqs,
          ...(style ? { faqStyle: style } : {}),
          faqUpdatedAt: new Date().toISOString(),
        },
      },
    });

    return { index, item: faqs[index], state: { faqs, generated: meta.faqGenerated ?? false } };
  }

  // ── FAQ Sets ────────────────────────────────────────────────────────────────

  async listFaqSets(scope: TenantScope) {
    return this.prisma.knowledgeFaqSet.findMany({
      where:   { tenantId: scope.tenantId, businessId: scope.businessId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getFaqSet(scope: TenantScope, id: string) {
    const set = await this.prisma.knowledgeFaqSet.findFirst({
      where: { id, tenantId: scope.tenantId, businessId: scope.businessId },
    });
    if (!set) throw new NotFoundException('FAQ set not found');
    return set;
  }

  async createFaqSet(scope: TenantScope, data: {
    name: string; docIds?: string[]; faqs?: unknown; style?: unknown;
  }) {
    return this.prisma.knowledgeFaqSet.create({
      data: {
        tenantId:   scope.tenantId,
        businessId: scope.businessId,
        name:       data.name,
        docIds:     data.docIds ?? [],
        faqs:       (data.faqs ?? []) as any,
        style:      data.style as any,
      },
    });
  }

  async updateFaqSet(scope: TenantScope, id: string, data: {
    name?: string; docIds?: string[]; faqs?: unknown; style?: unknown;
    truncated?: boolean; error?: string;
  }) {
    await this.getFaqSet(scope, id);
    return this.prisma.knowledgeFaqSet.update({
      where: { id },
      data:  {
        name:      data.name,
        docIds:    data.docIds,
        faqs:      data.faqs as any,
        style:     data.style as any,
        truncated: data.truncated,
        error:     data.error ?? null,
      },
    });
  }

  async deleteFaqSet(scope: TenantScope, id: string) {
    await this.getFaqSet(scope, id);
    await this.prisma.knowledgeFaqSet.delete({ where: { id } });
    return { success: true };
  }

  async proposeFaqSetQuestions(
    scope: TenantScope,
    setId: string,
    opts: { existing?: string[]; count?: number; style?: any } = {},
  ) {
    const set     = await this.getFaqSet(scope, setId);
    const docIds  = (set.docIds ?? []) as string[];
    const docs    = await Promise.all(
      docIds.map((id) =>
        this.prisma.knowledgeDoc.findFirst({
          where:  { id, tenantId: scope.tenantId },
          select: { name: true, content: true },
        }),
      ),
    );
    const validDocs = docs.filter((d): d is { name: string; content: string } =>
      !!d && !!d.content,
    );
    if (validDocs.length === 0) {
      throw new BadRequestException('No indexed documents with content found in this set');
    }
    await this.guardAiAccess(scope);
    const questions = await this.ai.proposeQuestions(
      validDocs.map((d) => ({ name: d.name, content: d.content })),
      { count: opts.count, existing: opts.existing, style: opts.style ?? (set.style as any) },
    );
    await this.chargeAiCredit(scope);
    await this.prisma.knowledgeFaqSet.update({
      where: { id: setId },
      data:  { style: { ...(set.style as any), proposedQuestions: questions } },
    });
    return { questions, setId };
  }

  /** As with a document: the list on screen is the list, because a proposed row is
   *  nowhere else yet. */
  async answerFaqSetQuestion(
    scope: TenantScope,
    setId: string,
    index: number,
    incoming?: any[],
    style?: any,
  ) {
    const set  = await this.getFaqSet(scope, setId);
    const faqs = Array.isArray(incoming) && incoming.length > 0
      ? incoming.map((f) => ({ ...f }))
      : ((set.faqs ?? []) as any[]).map((f) => ({ ...f }));

    if (index < 0 || index >= faqs.length) {
      throw new BadRequestException('FAQ index out of range');
    }

    const faq    = faqs[index];
    const docIds = (set.docIds ?? []) as string[];

    // Build combined content from all docs in the set
    const docs = await this.prisma.knowledgeDoc.findMany({
      where:  { id: { in: docIds }, tenantId: scope.tenantId },
      select: { content: true },
    });
    const combined = docs
      .map((d) => d.content ?? '')
      .filter(Boolean)
      // Not cut to 6,000 characters any more. answerQuestion picks the passages that
      // actually bear on the question; handing it the opening of the first document
      // and nothing else is how a question got answered from a title page.
      .join('\n\n---\n\n');

    if (!combined) throw new BadRequestException('No content found in set documents');

    await this.guardAiAccess(scope);
    const answer = await this.ai.answerQuestion(
      faq.question, combined, style ?? (set.style as any), await this.chosenModel(scope),
    );
    await this.chargeAiCredit(scope);
    faqs[index]  = { ...faq, answer, source: docIds[0] ?? null };

    await this.prisma.knowledgeFaqSet.update({
      where: { id: setId },
      data:  {
        faqs: faqs as any,
        ...(style ? { style: { ...(set.style as any), ...style } } : {}),
      },
    });

    return { index, item: faqs[index], set: { ...set, faqs } };
  }

  // ── Search ──────────────────────────────────────────────────────────────────

  async searchKnowledge(scope: TenantScope, query: string, opts: { limit?: number; scoreThreshold?: number } = {}) {
    // Simple text search — replace with Qdrant vector search when available
    const limit = Math.min(20, opts.limit ?? 5);
    const docs  = await this.prisma.knowledgeDoc.findMany({
      where: {
        businessId: scope.businessId,
        content:    { contains: query, mode: 'insensitive' },
      },
      take: limit,
    });

    const results = docs.map((d, i) => ({
      docId:      d.id,
      docName:    d.name,
      docType:    d.type,
      chunkIndex: 0,
      score:      1 - i * 0.1,
      text:       (d.content ?? '').slice(0, 500),
    }));

    return { query, limit, scoreThreshold: opts.scoreThreshold ?? 0, results };
  }

  // ── FAQ Interest analytics ──────────────────────────────────────────────────

  async getFaqInterestStats(scope: TenantScope, days: number) {
    const since = new Date(Date.now() - days * 86400000);
    const rows  = await this.prisma.faqInteraction.findMany({
      where:   { tenantId: scope.tenantId, businessId: scope.businessId, createdAt: { gte: since } },
      include: { contact: { select: { id: true } } },
    });

    // Aggregate in memory — shape matches Next.js /api/knowledge/faqs/interest
    const map = new Map<string, { taps: number; contacts: Set<string>; buyingSignal: boolean; lastAsked: Date }>();
    for (const row of rows) {
      const q    = (row as any).question ?? 'Unknown';
      const prev = map.get(q) ?? { taps: 0, contacts: new Set(), buyingSignal: false, lastAsked: row.createdAt };
      prev.taps++;
      if ((row as any).contact?.id) prev.contacts.add((row as any).contact.id);
      if ((row as any).isBuyingSignal) prev.buyingSignal = true;
      if (row.createdAt > prev.lastAsked) prev.lastAsked = row.createdAt;
      map.set(q, prev);
    }

    const questions = Array.from(map.entries())
      .map(([question, v]) => ({
        question,
        intent:    null,
        taps:      v.taps,
        contacts:  v.contacts.size,
        lastAsked: v.lastAsked,
      }))
      .sort((a, b) => b.contacts - a.contacts || b.taps - a.taps)
      .slice(0, 25);

    return {
      days,
      totalTaps:      rows.length,
      uniqueContacts: new Set(rows.map((r) => (r as any).contact?.id).filter(Boolean)).size,
      buyingSignals:  rows.filter((r) => (r as any).isBuyingSignal).length,
      questions,
    };
  }

  async getFaqInterests(scope: TenantScope, query: { page?: number; limit?: number }) {
    const page  = Math.max(1, query.page ?? 1);
    const limit = Math.min(200, query.limit ?? 20);
    const skip  = (page - 1) * limit;
    const where = { tenantId: scope.tenantId, businessId: scope.businessId };
    const [interactions, total] = await Promise.all([
      this.prisma.faqInteraction.findMany({
        where,
        skip,
        take:    limit,
        orderBy: { createdAt: 'desc' },
        include: { contact: { select: { id: true, name: true, phone: true } } },
      }),
      this.prisma.faqInteraction.count({ where }),
    ]);
    return { interactions, total, page, limit };
  }

  // ── Chatbot flows ───────────────────────────────────────────────────────────

  async listFlows(scope: TenantScope, opts: { active?: boolean } = {}) {
    const where: any = { tenantId: scope.tenantId, businessId: scope.businessId };
    if (opts.active !== undefined) where.isActive = opts.active;
    return this.prisma.chatbotFlow.findMany({ where, orderBy: { createdAt: 'desc' } });
  }

  /**
   * Live flows that get in each other's way.
   *
   * Only one flow runs per inbound message, so two listening for the same word means one
   * of them silently never fires — and two that each open an enquiry is how one customer
   * ends up with several. Neither was visible anywhere until it had already happened.
   */
  async flowConflicts(scope: TenantScope) {
    const flows = await this.prisma.chatbotFlow.findMany({
      where:  { tenantId: scope.tenantId, businessId: scope.businessId },
      select: { id: true, name: true, isActive: true, trigger: true, keywords: true, nodes: true },
    });
    return { conflicts: flowConflicts(flows) };
  }

  async getFlow(scope: TenantScope, id: string) {
    const flow = await this.prisma.chatbotFlow.findFirst({
      where: { id, tenantId: scope.tenantId, businessId: scope.businessId },
    });
    if (!flow) throw new NotFoundException('Flow not found');
    return flow;
  }

  async generateFlowWebhookToken(scope: TenantScope, id: string) {
    await this.getFlow(scope, id);

    const token = randomBytes(32).toString('base64url');
    await this.prisma.chatbotFlow.update({
      where: { id },
      data: {
        trigger: 'WEBHOOK',
        keywords: [],
        webhookTokenHash: createHash('sha256').update(token).digest('hex'),
      },
    });

    return { url: `/api/flow-webhook/${token}` };
  }

  async createFlow(scope: TenantScope, data: {
    name: string; description?: string; trigger: string;
    keywords?: string[]; nodes: unknown; edges: unknown;
  }) {
    return this.prisma.chatbotFlow.create({
      data: {
        tenantId:    scope.tenantId,
        businessId:  scope.businessId,
        name:        data.name,
        description: data.description,
        trigger:     data.trigger,
        keywords:    data.keywords ?? [],
        nodes:       data.nodes as any,
        edges:       data.edges as any,
        isActive:    false,
      },
    });
  }

  async updateFlow(scope: TenantScope, id: string, data: {
    name?: string; description?: string; trigger?: string;
    keywords?: string[]; nodes?: unknown; edges?: unknown; isActive?: boolean;
    publishedNodes?: unknown; publishedEdges?: unknown; isDraft?: boolean;
  }) {
    await this.getFlow(scope, id);
    const trigger = data.trigger && FLOW_TRIGGER_TYPES.includes(data.trigger as (typeof FLOW_TRIGGER_TYPES)[number])
      ? data.trigger
      : undefined;
    return this.prisma.chatbotFlow.update({
      where: { id },
      data:  {
        name:           data.name,
        description:    data.description,
        ...(trigger && { trigger }),
        ...(trigger && {
          keywords: trigger === 'KEYWORD'
            ? (data.keywords ?? []).map((keyword) => keyword.trim()).filter(Boolean)
            : [],
        }),
        ...(trigger && trigger !== 'WEBHOOK' && { webhookTokenHash: null }),
        nodes:          data.nodes as any,
        edges:          data.edges as any,
        isActive:       data.isActive,
      },
    });
  }

  async deleteFlow(scope: TenantScope, id: string) {
    await this.getFlow(scope, id);
    await this.prisma.chatbotFlow.delete({ where: { id } });
    return { success: true };
  }

  async duplicateFlow(scope: TenantScope, id: string) {
    const flow = await this.getFlow(scope, id);
    return this.prisma.chatbotFlow.create({
      data: {
        tenantId:    scope.tenantId,
        businessId:  scope.businessId,
        name:        `${flow.name} (Copy)`,
        description: flow.description,
        trigger:     flow.trigger,
        keywords:    flow.keywords,
        nodes:       flow.nodes as any,
        edges:       flow.edges as any,
        isActive:    false,
      },
    });
  }

  /**
   * Put a flow live, but only if it would actually work.
   *
   * This used to flip the flag unconditionally: the only gate was in the browser, and
   * the endpoint it asked first passed anything with a start node. A flow whose question
   * saved its answer nowhere went live and threw every answer away.
   */
  async publishFlow(scope: TenantScope, id: string) {
    const flow = await this.getFlow(scope, id);
    const { valid, errors } = validateFlowDocument(flow.nodes, flow.edges);
    if (!valid) {
      throw new BadRequestException(
        `This flow cannot go live yet: ${errors.join(' ')}`,
      );
    }
    return this.prisma.chatbotFlow.update({
      where: { id },
      data:  { isActive: true },
    });
  }

  async draftFlow(scope: TenantScope, id: string) {
    await this.getFlow(scope, id);
    return this.prisma.chatbotFlow.update({
      where: { id },
      data:  { isActive: false },
    });
  }

  /**
   * Run one API step now and hand back what came out of it.
   *
   * Without this the only way to learn the shape of a response was to publish the flow,
   * message the bot, and read the database — so the field to take out of the answer was
   * typed from memory, and `token` was a guess that happened to be right once.
   *
   * The call is made here rather than in the browser because a customer's API will not
   * have CORS headers for us, and because the same host rules have to apply as when the
   * flow runs for real.
   */
  async testFlowRequest(
    scope: TenantScope,
    flowId: string,
    body: {
      url?: string; method?: string; headers?: { key?: string; value?: string }[];
      body?: string; timeout?: number; variables?: Record<string, string>;
    },
  ) {
    await this.getFlow(scope, flowId);

    const vars = body.variables ?? {};
    const render = (t?: string) =>
      (t ?? '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, k) => vars[k] ?? '');

    const url = render(body.url).trim();
    if (!url) throw new BadRequestException('Put a URL on the step first.');
    assertOutboundUrl(url);

    const method = (body.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    for (const h of body.headers ?? []) {
      const key = h?.key?.trim();
      if (key) headers[key] = render(h.value);
    }
    const payload = render(body.body).trim();
    const sendsBody = method !== 'GET' && method !== 'HEAD' && payload.length > 0;
    if (sendsBody && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }

    const started = Date.now();
    try {
      const res = await fetch(url, {
        method, headers,
        ...(sendsBody ? { body: payload } : {}),
        signal: AbortSignal.timeout(Math.min(30, Math.max(1, body.timeout ?? 15)) * 1000),
      });
      const text = await res.text();
      let json: unknown = null;
      try { json = JSON.parse(text); } catch { json = null; }

      return {
        ok: res.ok,
        status: res.status,
        ms: Date.now() - started,
        body: text.slice(0, 4000),
        // Flattened so the builder can offer each one as something to click, which is the
        // whole point: picking a field beats typing a path into a box.
        fields: json ? flattenJson(json) : [],
        sent: { url, method, headers, body: sendsBody ? payload : null },
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        ms: Date.now() - started,
        error: (err as Error).message,
        body: '',
        fields: [],
        sent: { url, method, headers, body: sendsBody ? payload : null },
      };
    }
  }

  /**
   * The last few times this flow actually ran, and what each one did.
   *
   * The runs have been recorded for a while and nothing could read them back except a CSV
   * export — so "did the customer's answer reach the step that needed it" could only be
   * answered by querying the database. This is the same question the builder is asked
   * every time something does not work, and it should be answerable on the screen the
   * flow was built on.
   */
  async flowRuns(scope: TenantScope, flowId: string, limit = 20) {
    await this.getFlow(scope, flowId);
    const runs = await this.prisma.flowRun.findMany({
      where:   { flowId, tenantId: scope.tenantId, businessId: scope.businessId },
      orderBy: { startedAt: 'desc' },
      take:    Math.min(50, Math.max(1, limit)),
      select: {
        id: true, status: true, path: true, variables: true,
        lastNodeId: true, lastNodeLabel: true, startedAt: true, endedAt: true,
        contact: { select: { name: true, phone: true } },
      },
    });

    return runs.map((r) => ({
      id:        r.id,
      status:    r.status,
      startedAt: r.startedAt,
      endedAt:   r.endedAt,
      contact:   r.contact ? { name: r.contact.name, phone: r.contact.phone } : null,
      lastNodeId:    r.lastNodeId,
      lastNodeLabel: r.lastNodeLabel,
      // The ids the run touched, so the canvas can show the path it took.
      steps:     Array.isArray(r.path) ? (r.path as any[]) : [],
      // Variables minus the engine's own bookkeeping, which is not anybody's data.
      variables: Object.fromEntries(
        Object.entries((r.variables ?? {}) as Record<string, unknown>)
          .filter(([k]) => !k.startsWith('__')),
      ),
    }));
  }

  async previewFlow(
    scope: TenantScope,
    id: string,
    opts: { message?: string; nodes?: unknown[]; edges?: unknown[]; fromNodeId?: string; variables?: Record<string, string> } | string = {},
  ) {
    const flow = await this.getFlow(scope, id);

    // Accept legacy call signature: previewFlow(scope, id, "message string")
    if (typeof opts === 'string') opts = { message: opts };

    const nodes = (opts.nodes && (opts.nodes as any[]).length > 0) ? opts.nodes as any[]
                : Array.isArray(flow.nodes) ? flow.nodes as any[] : [];
    const edges = (opts.edges && (opts.edges as any[]).length > 0) ? opts.edges as any[]
                : Array.isArray(flow.edges) ? flow.edges as any[] : [];
    const vars  = opts.variables ?? {};

    const nodeMap  = new Map(nodes.map((n: any) => [n.id, n]));
    const edgeMap  = new Map<string, any[]>();
    for (const edge of edges) {
      if (!edgeMap.has(edge.source)) edgeMap.set(edge.source, []);
      edgeMap.get(edge.source)!.push(edge);
    }

    // Find the start node (or the fromNodeId override)
    const startNode = opts.fromNodeId
      ? nodeMap.get(opts.fromNodeId)
      : nodes.find((n: any) => n.type === 'start') ?? nodes[0] ?? null;

    const actions: any[] = [];
    let current  = startNode;
    const visited = new Set<string>();
    let status: 'awaiting_input' | 'ended' | 'dead_end' = 'dead_end';

    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      const type = current.type as string;
      const data = current.data ?? {};

      // Render text with simple {{variable}} substitution
      const renderText = (t: string) =>
        t.replace(/\{\{(\w+)\}\}/g, (_: string, k: string) => vars[k] ?? `{{${k}}}`);

      if (type === 'start') {
        // no output — just advance
      } else if (type === 'message' || type === 'template') {
        const text = data.text ?? data.message ?? '';
        if (text) actions.push({ type: 'message', nodeId: current.id, text: renderText(text) });
      } else if (type === 'ai') {
        actions.push({ type: 'ai', nodeId: current.id, text: `[AI reply${data.prompt ? `: ${data.prompt.slice(0, 40)}` : ''}]` });
      } else if (type === 'question') {
        const text = data.question ?? data.text ?? '';
        if (text) actions.push({ type: 'message', nodeId: current.id, text: renderText(text) });
        status = 'awaiting_input';
        break;
      } else if (type === 'menu') {
        actions.push({ type: 'menu', nodeId: current.id, text: data.body ?? data.text ?? '[menu]' });
        status = 'awaiting_input';
        break;
      } else if (type === 'delay') {
        actions.push({ type: 'delay', nodeId: current.id, seconds: data.seconds ?? 1 });
      } else if (type === 'end') {
        status = 'ended';
        break;
      }

      const outEdges = edgeMap.get(current.id) ?? [];
      current = outEdges[0]?.target ? (nodeMap.get(outEdges[0].target) ?? null) : null;
    }

    if (status === 'dead_end' && current === null) status = 'ended';

    return { actions, status, nodeCount: nodes.length, edgeCount: edges.length };
  }

  /**
   * Check a flow, saved or still only on the canvas.
   *
   * The builder reads `issues` off this and renders each one, so the answer has to carry
   * them. It used to return a flat `errors` list of three structural checks instead,
   * which left `issues` undefined — and the builder threw while rendering the result,
   * taking the whole toolbar with it. That is what "Save and Publish do nothing" was.
   */
  async validateFlow(scope: TenantScope, id: string, overrideNodes?: unknown[], overrideEdges?: unknown[]) {
    const flow  = await this.getFlow(scope, id);
    const nodes = (overrideNodes && overrideNodes.length > 0) ? overrideNodes : flow.nodes;
    const edges = (overrideEdges !== undefined) ? overrideEdges : flow.edges;
    return validateFlowDocument(nodes, edges);
  }

  /**
   * Saves the canvas, and with it the trigger the start node carries.
   *
   * A flow is matched against its own `trigger` and `keywords` columns, not against its
   * nodes, so the builder sends both back. Without that the keyword typed into the start
   * node would be stored on the node, look saved, and never fire.
   */
  async autosaveFlow(
    scope: TenantScope,
    id: string,
    body: { nodes: any; edges: any; trigger?: string; keywords?: string[] },
  ) {
    await this.getFlow(scope, id);
    const trigger = FLOW_TRIGGER_TYPES.includes(body.trigger as (typeof FLOW_TRIGGER_TYPES)[number])
      ? body.trigger
      : undefined;

    return this.prisma.chatbotFlow.update({
      where: { id },
      data: {
        nodes: body.nodes as any,
        edges: body.edges as any,
        ...(trigger && { trigger }),
        ...(trigger && trigger !== 'WEBHOOK' && { webhookTokenHash: null }),
        // Only a keyword trigger has keywords; the others are stored empty so a trigger
        // changed away from KEYWORD cannot keep firing on an old word.
        ...(trigger && {
          keywords: trigger === 'KEYWORD'
            ? (body.keywords ?? []).map((k) => k.trim()).filter(Boolean)
            : [],
        }),
      },
    });
  }

  // ── Send FAQ list as WhatsApp interactive message ────────────────────────────

  async sendFaqList(
    scope: TenantScope,
    body: { conversationId: string; kind: 'document' | 'set'; sourceId: string; bodyText?: string },
  ) {
    const { tenantId, businessId, userId } = scope;
    const { conversationId, kind, sourceId, bodyText } = body;

    if (!conversationId || !kind || !sourceId) {
      throw new BadRequestException('conversationId, kind, and sourceId are required');
    }

    const conversation = await this.prisma.conversation.findFirst({
      where:   { id: conversationId, tenantId, businessId },
      include: { contact: { select: { phone: true, optedOut: true } } },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');
    if (conversation.contact.optedOut) {
      throw new BadRequestException('This contact has opted out of messages.');
    }

    let title: string;
    let faqs: Array<{ question: string; answer?: string | null; off?: boolean }> = [];

    if (kind === 'document') {
      const doc = await this.prisma.knowledgeDoc.findFirst({
        where:  { id: sourceId, tenantId, businessId },
        select: { name: true, metadata: true },
      });
      if (!doc) throw new NotFoundException('Document not found');
      title = doc.name;
      const meta = (doc.metadata ?? {}) as any;
      faqs = meta.faqs ?? [];
    } else {
      const set = await this.prisma.knowledgeFaqSet.findFirst({
        where:  { id: sourceId, tenantId, businessId },
        select: { name: true, faqs: true },
      });
      if (!set) throw new NotFoundException('FAQ set not found');
      title = set.name;
      faqs = (set.faqs as any[]) ?? [];
    }

    // Switched off means kept but never sent, so it is left out of the list a customer
    // is shown just as surely as an unanswered one is.
    const answered = faqs.filter((f) => f.answer && !f.off);
    if (answered.length === 0) {
      throw new BadRequestException('This list has no answered questions to send yet.');
    }

    // WhatsApp interactive list: max 10 rows per section, max 3 sections (30 total)
    const MAX_ROWS = 10;
    const sent    = answered.slice(0, MAX_ROWS);
    const dropped = answered.length - sent.length;

    const integration = await this.prisma.whatsAppIntegration.findFirst({
      where:  { businessId, tenantId, isActive: true },
      select: { phoneNumberId: true, accessToken: true },
    });
    if (!integration?.phoneNumberId || !integration.accessToken) {
      throw new BadRequestException('WhatsApp is not connected for this workspace');
    }

    const interactive = {
      type: 'list',
      body: { text: bodyText ?? `${title} — select a question to get an instant answer.` },
      action: {
        button:   'View questions',
        sections: [{
          title: title.slice(0, 24),
          rows:  sent.map((f, i) => ({
            id:    `faq_${kind}_${sourceId}_${i}`,
            title: f.question.slice(0, 24),
          })),
        }],
      },
    };

    const apiVer = process.env.WHATSAPP_API_VERSION ?? 'v20.0';
    const metaRes = await fetch(
      `https://graph.facebook.com/${apiVer}/${integration.phoneNumberId}/messages`,
      {
        method:  'POST',
        headers: {
          Authorization: `Bearer ${integration.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to:                conversation.contact.phone,
          type:              'interactive',
          interactive,
        }),
      },
    );
    if (!metaRes.ok) {
      const err: any = await metaRes.json().catch(() => ({}));
      throw new BadRequestException(err?.error?.message ?? 'Failed to send via WhatsApp');
    }
    const metaData: any = await metaRes.json();

    const message = await this.prisma.message.create({
      data: {
        tenantId,
        businessId,
        conversationId,
        sentById:    userId,
        waMessageId: metaData.messages?.[0]?.id ?? null,
        direction:   'OUTBOUND',
        status:      'SENT',
        type:        'INTERACTIVE' as any,
        content:     `${title} — ${sent.length} question${sent.length === 1 ? '' : 's'}`,
        metadata:    { interactive, faqMenu: { kind, sourceId, questions: sent.map((f) => f.question) } } as any,
      },
    });

    await this.prisma.conversation.update({
      where: { id: conversationId },
      data:  { lastMessageAt: message.createdAt, lastMessagePreview: message.content ?? '' },
    });
    void this.events.messageNew(message.id);

    return { success: true, data: { message, sent: sent.length, dropped, maxRows: MAX_ROWS } };
  }
}
