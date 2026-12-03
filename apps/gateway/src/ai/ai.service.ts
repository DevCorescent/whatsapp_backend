import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
import { PrismaService } from '@lib/prisma';
import { TenantScope, LeadQualificationService } from '@lib/common';

/** The answer-style panel on the FAQ screen, as the model is told about it. */
export interface FaqAnswerStyle {
  length?: 'brief' | 'standard' | 'detailed';
  tone?: 'plain' | 'friendly' | 'formal';
  audience?: string;
  language?: string;
}

@Injectable()
export class AiService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly qualification: LeadQualificationService,
  ) {}

  // ── Provider helpers ────────────────────────────────────────────────────────

  private get openRouterKey(): string | undefined {
    return this.config.get<string>('OPENROUTER_API_KEY');
  }

  private get groqKey(): string | undefined {
    return this.config.get<string>('GROQ_API_KEY');
  }

  private get aiModel(): string {
    return (
      this.config.get<string>('OPENROUTER_MODEL') ??
      'meta-llama/llama-3.3-70b-instruct'
    );
  }

  async callAi(
    systemPrompt: string,
    userPrompt: string,
    opts: { temperature?: number; json?: boolean } = {},
  ): Promise<string | null> {
    if (this.openRouterKey) {
      return this.callOpenRouter(systemPrompt, userPrompt, opts);
    }
    if (this.groqKey) {
      return this.callGroq(systemPrompt, userPrompt, opts);
    }
    return null;
  }

  private async callOpenRouter(
    systemPrompt: string,
    userPrompt: string,
    opts: { temperature?: number; json?: boolean } = {},
  ): Promise<string | null> {
    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method:  'POST',
        headers: {
          'Content-Type':  'application/json',
          'Authorization': `Bearer ${this.openRouterKey}`,
          'HTTP-Referer':  'https://waboxa.com',
          'X-Title':       'Waboxa',
        },
        body: JSON.stringify({
          model:       this.aiModel,
          temperature: opts.temperature ?? 0.3,
          ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user',   content: userPrompt },
          ],
        }),
      });
      if (!res.ok) {
        console.error('[AI] OpenRouter error', res.status, await res.text());
        return null;
      }
      const json: any = await res.json();
      return json?.choices?.[0]?.message?.content ?? null;
    } catch (err) {
      console.error('[AI] OpenRouter call failed', err);
      return null;
    }
  }

  private async callGroq(
    systemPrompt: string,
    userPrompt: string,
    opts: { temperature?: number } = {},
  ): Promise<string | null> {
    const model = this.config.get<string>('GROQ_MODEL') ?? 'llama-3.3-70b-versatile';
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method:  'POST',
        headers: {
          'Content-Type':  'application/json',
          'Authorization': `Bearer ${this.groqKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: opts.temperature ?? 0.3,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user',   content: userPrompt },
          ],
        }),
      });
      if (!res.ok) return null;
      const json: any = await res.json();
      return json?.choices?.[0]?.message?.content ?? null;
    } catch {
      return null;
    }
  }

  private safeParseJson(text: string | null, fallback: any) {
    if (!text) return fallback;
    try {
      const match = text.match(/\{[\s\S]*\}/);
      return match ? JSON.parse(match[0]) : fallback;
    } catch {
      return fallback;
    }
  }

  // ── Billing guards ──────────────────────────────────────────────────────────

  async checkAiAccess(scope: TenantScope): Promise<void> {
    const sub = await this.prisma.subscription.findUnique({
      where:   { tenantId: scope.tenantId },
      include: { plan: { select: { aiEnabled: true, aiCredits: true } } },
    });

    const plan = (sub as any)?.plan;

    if (plan && plan.aiEnabled === false) {
      throw new ForbiddenException('AI is not on your plan');
    }

    const aiCredits: number = plan?.aiCredits ?? 0;
    const aiCreditsUsed: number = (sub as any)?.aiCreditsUsed ?? 0;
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

  private async incrementAiUsage(scope: TenantScope): Promise<void> {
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

  // ── Conversation helpers ────────────────────────────────────────────────────

  private async loadMessages(conversationId: string, businessId: string, take: number) {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id: conversationId, businessId },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');
    const messages = await this.prisma.message.findMany({
      where:   { conversationId },
      orderBy: { createdAt: 'desc' },
      take,
    });
    return messages.reverse();
  }

  /**
   * The conversation, as the model reads it.
   *
   * This took `m.body ?? m.text`. Neither is a column on Message — the text lives in
   * `content` — so every message came through empty and the model was handed a list of
   * blank turns. Summarize answered "No conversation to summarize" and Check Sentiment
   * answered "no input provided", on threads with twenty messages in them.
   */
  private buildChatHistory(messages: any[]): { role: string; content: string }[] {
    return messages
      // An internal note is written for colleagues, not to the customer, and reading it
      // back as part of the conversation would have the model answer the note.
      .filter((m) => !m.isNote && m.type !== 'NOTE')
      .map((m) => ({
        role: m.direction === 'INBOUND' ? 'user' : 'assistant',
        // An image or a document is part of the conversation even with no caption, and
        // saying so beats a blank line the model has to guess at.
        content: (m.content ?? '').trim() || `[${String(m.type ?? 'message').toLowerCase()}]`,
      }))
      .filter((m) => m.content);
  }

  // ── Qualify ─────────────────────────────────────────────────────────────────

  /**
   * Score a conversation as a lead.
   *
   * Delegates to the shared qualification service rather than prompting the model itself.
   * It used to have its own prompt that asked the model for a score directly, stored only
   * the score and the rating, threw away the budget and timeline it had just extracted,
   * and wrote to every lead for that contact across the whole tenant regardless of
   * business. All of that is one implementation now, driven by the workspace's own
   * criteria and weights.
   */
  async qualify(scope: TenantScope, input: { conversationId?: string; leadId?: string }) {
    await this.checkAiAccess(scope);

    let conversationId = input.conversationId;

    // A lead resolves to the most recent conversation with that contact.
    if (!conversationId && input.leadId) {
      const lead = await this.prisma.lead.findFirst({
        where:  { id: input.leadId, tenantId: scope.tenantId, businessId: scope.businessId },
        select: { contactId: true },
      });
      if (!lead) throw new NotFoundException('Lead not found');

      const latest = await this.prisma.conversation.findFirst({
        where:   { contactId: lead.contactId, businessId: scope.businessId },
        orderBy: { updatedAt: 'desc' },
        select:  { id: true },
      });
      if (!latest) throw new NotFoundException('There is no conversation with this contact to read');
      conversationId = latest.id;
    }
    // Naming neither a conversation nor a lead is a malformed request, not a missing
    // record — answering 404 tells the caller the endpoint is wrong, which it is not.
    if (!conversationId) throw new BadRequestException('Give either a conversation or a lead');

    const conversation = await this.prisma.conversation.findFirst({
      where:  { id: conversationId, tenantId: scope.tenantId, businessId: scope.businessId },
      select: { id: true },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');

    const result = await this.qualification.qualify(conversationId, { force: true, userId: scope.userId });
    await this.incrementAiUsage(scope);

    if (!result.leadId) {
      throw new BadRequestException(result.reason ?? 'The conversation could not be scored');
    }

    const lead = await this.prisma.lead.findUnique({ where: { id: result.leadId } });
    return {
      status:     result.status,
      leadId:     result.leadId,
      score:      lead?.aiScore ?? lead?.score ?? 0,
      scoreLabel: lead?.scoreLabel ?? 'COLD',
      confidence: lead?.aiConfidence ?? null,
      summary:    lead?.aiSummary ?? null,
      intent:     lead?.aiIntent ?? null,
      nextStep:   lead?.aiNextStep ?? null,
      budget:     lead?.budget ?? null,
      authority:  lead?.authority ?? null,
      need:       lead?.requirement ?? null,
      timeline:   lead?.timeline ?? null,
      breakdown:  lead?.aiBreakdown ?? null,
    };
  }

  // ── Sentiment ───────────────────────────────────────────────────────────────

  async sentiment(scope: TenantScope, conversationId: string) {
    await this.checkAiAccess(scope);
    const messages = await this.loadMessages(conversationId, scope.businessId, 10);
    const history  = this.buildChatHistory(messages);

    const sys = `You are a sentiment analysis model. Return ONLY valid JSON:
{"sentiment":"positive|neutral|negative","confidence":0.5,"summary":"one sentence"}`;

    const raw = await this.callAi(sys, history.map((m) => `${m.role}: ${m.content}`).join('\n'), { json: true });
    const result = this.safeParseJson(raw, { sentiment: 'neutral', confidence: 0.5, summary: 'Unable to determine.' });
    await this.incrementAiUsage(scope);
    return result;
  }

  // ── Summarize ───────────────────────────────────────────────────────────────

  async summarize(scope: TenantScope, conversationId: string) {
    await this.checkAiAccess(scope);
    const messages = await this.loadMessages(conversationId, scope.businessId, 30);
    const history  = this.buildChatHistory(messages);

    const sys = `You are a CRM assistant. Summarize the conversation. Return ONLY valid JSON:
{"summary":"paragraph","keyPoints":["point"],"nextAction":"recommended next step"}`;

    const raw = await this.callAi(sys, history.map((m) => `${m.role}: ${m.content}`).join('\n'), { json: true });
    const result = this.safeParseJson(raw, { summary: 'No summary.', keyPoints: [], nextAction: 'Follow up.' });
    await this.incrementAiUsage(scope);
    return result;
  }

  // ── Streaming reply (SSE) ───────────────────────────────────────────────────

  async replyStream(
    scope: TenantScope,
    conversationId: string,
    userMessage: string | undefined,
    res: Response,
  ): Promise<void> {
    await this.checkAiAccess(scope);

    // Load conversation + messages + TenantSettings (aiModel/aiPersonality/aiEnabled live there)
    const [conversation, tenantSettings] = await Promise.all([
      this.prisma.conversation.findFirst({
        where:   { id: conversationId, businessId: scope.businessId },
        include: { business: { select: { aiSystemPrompt: true, aiResponseTone: true } } },
      }),
      this.prisma.tenantSettings.findUnique({
        where:  { tenantId: scope.tenantId },
        select: { aiEnabled: true, aiModel: true, aiPersonality: true },
      }),
    ]);
    if (!conversation) {
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (tenantSettings?.aiEnabled === false) {
      res.write(`data: ${JSON.stringify({ chunk: 'AI is disabled for this workspace.' })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const messages = await this.prisma.message.findMany({
      where:   { conversationId, isNote: false },
      orderBy: { createdAt: 'desc' },
      take:    30,
    });
    const history = this.buildChatHistory(messages.reverse());

    // RAG: search knowledge base with the last inbound message
    const lastInbound = messages.filter(m => m.direction === 'INBOUND').pop();
    const ragQuery = (lastInbound as any)?.content ?? (lastInbound as any)?.body ?? '';
    let sources: any[] = [];
    let ragContext = '';

    if (ragQuery.trim().length > 3) {
      const docs = await this.prisma.knowledgeDoc.findMany({
        where: {
          businessId: scope.businessId,
          isIndexed:  true,
          content:    { contains: ragQuery.trim().slice(0, 80), mode: 'insensitive' },
        },
        take:   3,
        select: { id: true, name: true, type: true, content: true },
      });

      if (docs.length > 0) {
        sources = docs.map(d => ({
          docId:   d.id,
          docName: d.name,
          docType: d.type,
          text:    (d.content ?? '').slice(0, 300),
        }));
        ragContext = '\n\nRelevant knowledge base:\n' +
          docs.map(d => `[${d.name}]:\n${(d.content ?? '').slice(0, 500)}`).join('\n\n---\n\n');
      }
    }

    // Emit sources frame before the token stream
    if (sources.length > 0) {
      res.write(`data: ${JSON.stringify({ sources })}\n\n`);
    }

    const biz         = (conversation as any).business;
    const personality = tenantSettings?.aiPersonality ?? '';
    const systemParts = [
      biz?.aiSystemPrompt ?? 'You are a helpful WhatsApp CRM assistant.',
      personality ? `Personality: ${personality}` : '',
      biz?.aiResponseTone ? `Tone: ${biz.aiResponseTone}` : '',
      ragContext,
    ].filter(Boolean).join('\n');

    const apiKey = this.openRouterKey ?? this.groqKey;
    if (!apiKey) {
      res.write(`data: ${JSON.stringify({ chunk: 'AI service is not configured.' })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const endpoint = this.openRouterKey
      ? 'https://openrouter.ai/api/v1/chat/completions'
      : 'https://api.groq.com/openai/v1/chat/completions';

    // Prefer TenantSettings.aiModel (user-selected in settings UI) over env default
    const model = this.openRouterKey
      ? (tenantSettings?.aiModel ?? this.aiModel)
      : (this.config.get<string>('GROQ_MODEL') ?? 'llama-3.3-70b-versatile');

    const allMessages = [
      { role: 'system', content: systemParts },
      ...history,
      ...(userMessage ? [{ role: 'user', content: userMessage }] : []),
    ];

    try {
      const upstream = await fetch(endpoint, {
        method:  'POST',
        headers: {
          'Content-Type':  'application/json',
          'Authorization': `Bearer ${apiKey}`,
          ...(this.openRouterKey ? { 'HTTP-Referer': 'https://waboxa.com', 'X-Title': 'Waboxa' } : {}),
        },
        body: JSON.stringify({ model, stream: true, messages: allMessages }),
      });

      if (!upstream.ok || !upstream.body) {
        res.write(`data: ${JSON.stringify({ chunk: 'AI service error.' })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      await this.incrementAiUsage(scope).catch(() => {});

      const reader  = upstream.body.getReader();
      const decoder = new TextDecoder();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const lines = decoder.decode(value, { stream: true }).split('\n');
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const payload = line.slice(6).trim();
          if (payload === '[DONE]') continue;

          try {
            const parsed = JSON.parse(payload);
            const chunk  = parsed?.choices?.[0]?.delta?.content;
            if (chunk) {
              res.write(`data: ${JSON.stringify({ chunk })}\n\n`);
            }
          } catch {
            /* skip malformed chunk */
          }
        }
      }
    } catch (err) {
      console.error('[AI] stream error', err);
    }

    res.write('data: [DONE]\n\n');
    res.end();
  }

  // ── FAQ / Knowledge AI helpers (used by KnowledgeService) ──────────────────

  async generateFaqs(content: string, docName: string): Promise<any[]> {
    const sys = `You are a knowledge base assistant. Given the following document, generate 5-10 frequently asked questions with answers. Return ONLY a JSON array:
[{"question":"...","answer":"...","category":"General"}]`;

    const raw = await this.callAi(sys, `Document: ${docName}\n\n${content.slice(0, 4000)}`, { temperature: 0.5 });
    if (!raw) return [];

    try {
      const match = raw.match(/\[[\s\S]*\]/);
      return match ? JSON.parse(match[0]) : [];
    } catch {
      return [];
    }
  }

  /**
   * How the author asked for answers to be written.
   *
   * The FAQ screen has always had a style panel — length, tone, who the reader is, which
   * language — and the model was never told any of it. Every answer came back as two
   * plain English sentences whatever the panel said.
   */
  private styleInstruction(style?: FaqAnswerStyle): string {
    if (!style) return 'Be concise.';
    const length = style.length === 'brief'
      ? 'Answer in a single short sentence.'
      : style.length === 'detailed'
        ? 'Answer in a short paragraph, including the caveats that matter.'
        : 'Answer in one or two sentences.';
    const tone = style.tone === 'friendly'
      ? 'Write warmly, as a helpful person would in a chat.'
      : style.tone === 'formal'
        ? 'Write formally.'
        : 'Write plainly, with no filler.';
    const audience = style.audience?.trim()
      ? ` The reader is: ${style.audience.trim()}.`
      : '';
    const language = style.language?.trim()
      ? ` Answer in ${style.language.trim()}, whatever language the document is in.`
      : '';
    return `${length} ${tone}${audience}${language}`;
  }

  async answerQuestion(question: string, content: string, style?: FaqAnswerStyle): Promise<string> {
    const sys = `You are a helpful assistant. Answer the question based ONLY on the provided content. `
      + this.styleInstruction(style);
    const prompt = `Content:\n${content.slice(0, 4000)}\n\nQuestion: ${question}`;
    const raw = await this.callAi(sys, prompt, { temperature: 0.2 });
    return raw ?? 'Unable to generate an answer.';
  }

  /**
   * Propose questions the documents can answer.
   *
   * `count` and `existing` are the whole point and were both thrown away: the screen asks
   * for one more question and got five to ten, every one of them likely to repeat what
   * was already on the list. Asking for "one more" and being handed the same five again
   * is why that button looked broken.
   */
  async proposeQuestions(
    docs: { name: string; content: string }[],
    opts: { count?: number; existing?: string[]; style?: FaqAnswerStyle } = {},
  ): Promise<string[]> {
    const count = Math.min(10, Math.max(1, Math.trunc(opts.count ?? 5)));
    const existing = (opts.existing ?? []).map((q) => q.trim()).filter(Boolean);

    const sys = `You are a knowledge base curator. Based on the provided documents, propose exactly ${count} `
      + `question${count === 1 ? '' : 's'} that customers commonly ask. `
      + (existing.length
        ? 'Do NOT repeat, rephrase or overlap with any question in ALREADY ASKED. Propose different ones. '
        : '')
      + (opts.style?.language?.trim() ? `Write the questions in ${opts.style.language.trim()}. ` : '')
      + 'Return ONLY a JSON array of question strings: ["question 1", "question 2"]';

    const context = docs.map((d) => `${d.name}:\n${d.content.slice(0, 1500)}`).join('\n\n---\n\n')
      + (existing.length ? `\n\n---\n\nALREADY ASKED:\n${existing.map((q) => `- ${q}`).join('\n')}` : '');

    const raw = await this.callAi(sys, context, { temperature: 0.6 });
    if (!raw) return [];
    let proposed: unknown;
    try {
      const match = raw.match(/\[[\s\S]*\]/);
      proposed = match ? JSON.parse(match[0]) : [];
    } catch {
      return [];
    }
    if (!Array.isArray(proposed)) return [];

    // Told not to repeat and asked for a number; neither is guaranteed, so both are
    // enforced here rather than hoped for.
    const seen = new Set(existing.map((q) => q.toLowerCase()));
    const out: string[] = [];
    for (const item of proposed) {
      const question = String(item ?? '').trim();
      if (!question) continue;
      const key = question.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(question);
      if (out.length === count) break;
    }
    return out;
  }
}
