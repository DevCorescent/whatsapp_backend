/**
 * The rules a flow has to pass before it can go live.
 *
 * This used to live only in the browser. The builder called the server endpoint first,
 * calling it "authoritative", but the server checked three things — nodes exist, a start
 * node exists, edges point at real nodes — and nothing about what the steps actually
 * contain. So a flow published with a question that saved its answer nowhere and an API
 * step with no URL: both silently do nothing at runtime, and both were reported fine.
 *
 * The two sides also disagreed about the shape of the answer, which is what the builder
 * crashed on. One rule set in one place fixes both.
 *
 * Mirrors lib/chatbot/validation.ts in the web app — same codes, same wording.
 */

export type FlowValidationSeverity = 'error' | 'warning';

export interface FlowValidationIssue {
  code: string;
  severity: FlowValidationSeverity;
  message: string;
  nodeId?: string;
}

export interface FlowValidationResult {
  valid: boolean;
  issues: FlowValidationIssue[];
  /** Kept so any caller reading a flat list still works. */
  errors: string[];
}

interface FlowNodeLike { id: string; type?: string; data?: Record<string, any> }
interface FlowEdgeLike { id?: string; source?: string; target?: string; sourceHandle?: string | null }

function labelOf(node: FlowNodeLike): string {
  return (node.data?.label as string)?.trim() || node.type || 'step';
}

function isValidUrl(url?: string): boolean {
  if (!url || !url.trim()) return false;
  try {
    const u = new URL(url.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Does this text read like it is asking the customer for something?
 *
 * The trap it exists for: a question typed into a Message step. A Message sends and moves
 * straight on — it never waits for a reply and has nowhere to put one — so "Whats your
 * NEET Score?" was asked of every customer and the answer thrown away every time, while
 * the flow validated, published and ran without a word about it.
 *
 * Deliberately narrow, and only ever a warning: "Thanks — any questions?" belongs in a
 * Message step, so a question mark alone cannot prove anything is wrong.
 *
 * Mirrors looksLikeAQuestion in lib/chatbot/validation.ts — same words, same verdict.
 */
function looksLikeAQuestion(text?: string): boolean {
  const t = (text ?? '').trim();
  if (!t) return false;
  if (/\?\s*$/.test(t)) return true;
  return /^(what|which|who|whose|where|when|why|how|do you|did you|are you|can you|could you|please (?:send|share|tell|give|enter|type)|kya|kaun|kahan|kab|kitna|kitne|kitni|aapka|aapki|apna|apni|batao|bataiye|bhejiye)/i.test(t);
}

const MESSAGE_ASKS_HINT =
  'reads like a question, but a Message step does not wait for a reply or keep one. ' +
  'Use a Question step if you want to save the answer.';

function reachableFrom(edges: FlowEdgeLike[], startId: string): Set<string> {
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    if (!e.source || !e.target) continue;
    const list = adj.get(e.source) ?? [];
    list.push(e.target);
    adj.set(e.source, list);
  }
  const seen = new Set<string>();
  const stack = [startId];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const next of adj.get(id) ?? []) if (!seen.has(next)) stack.push(next);
  }
  return seen;
}

function hasCycle(nodes: FlowNodeLike[], edges: FlowEdgeLike[]): boolean {
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    if (!e.source || !e.target) continue;
    const list = adj.get(e.source) ?? [];
    list.push(e.target);
    adj.set(e.source, list);
  }
  const WHITE = 0, GREY = 1, BLACK = 2;
  const color = new Map<string, number>();
  for (const n of nodes) color.set(n.id, WHITE);

  const visit = (id: string): boolean => {
    color.set(id, GREY);
    for (const next of adj.get(id) ?? []) {
      const c = color.get(next) ?? WHITE;
      if (c === GREY) return true;
      if (c === WHITE && visit(next)) return true;
    }
    color.set(id, BLACK);
    return false;
  };

  for (const n of nodes) {
    if ((color.get(n.id) ?? WHITE) === WHITE && visit(n.id)) return true;
  }
  return false;
}

export function validateFlowDocument(rawNodes: unknown, rawEdges: unknown): FlowValidationResult {
  const nodes: FlowNodeLike[] = (Array.isArray(rawNodes) ? rawNodes : []).filter((n: any) => n && n.id);
  const edges: FlowEdgeLike[] = (Array.isArray(rawEdges) ? rawEdges : []).filter((e: any) => e);
  const issues: FlowValidationIssue[] = [];
  const add = (code: string, severity: FlowValidationSeverity, message: string, nodeId?: string) =>
    issues.push({ code, severity, message, ...(nodeId ? { nodeId } : {}) });

  if (nodes.length === 0) {
    const message = 'The flow has no steps yet.';
    return { valid: false, issues: [{ code: 'empty_flow', severity: 'error', message }], errors: [message] };
  }

  const nodeIds = new Set(nodes.map((n) => n.id));
  const outgoing = (id: string) => edges.filter((e) => e.source === id);
  const incoming = (id: string) => edges.filter((e) => e.target === id);

  const starts = nodes.filter((n) => n.type === 'start');
  if (starts.length === 0) {
    add('missing_start', 'error', 'Add a Start Trigger step — the flow has no entry point.');
  }
  for (const s of starts.slice(1)) {
    add('multiple_starts', 'error', 'Only one Start Trigger is allowed.', s.id);
  }

  for (const e of edges) {
    if (e.target && !nodeIds.has(e.target)) add('orphan_node', 'error', 'A connection points at a step that no longer exists.');
    else if (e.source && !nodeIds.has(e.source)) add('orphan_node', 'error', 'A connection starts from a step that no longer exists.');
  }

  const reachable = starts.length === 1 ? reachableFrom(edges, starts[0].id) : new Set<string>();

  for (const node of nodes) {
    const d = node.data ?? {};

    if (node.type !== 'start' && incoming(node.id).length === 0) {
      add('orphan_node', 'error', `"${labelOf(node)}" has no incoming connection.`, node.id);
    }
    if (starts.length === 1 && node.type !== 'start' && !reachable.has(node.id)) {
      add('unreachable_node', 'warning', `"${labelOf(node)}" can't be reached from the Start Trigger.`, node.id);
    }
    if (node.type !== 'end' && node.type !== 'handoff' && outgoing(node.id).length === 0) {
      add('dead_end', 'warning', `"${labelOf(node)}" has no outgoing connection.`, node.id);
    }

    if (node.type === 'message' && !(d.text as string)?.trim() && !(d.mediaUrl as string)?.trim()) {
      add('empty_message', 'error', `Message "${labelOf(node)}" has no text or media.`, node.id);
    }
    if (node.type === 'message' && looksLikeAQuestion(d.text as string)) {
      add('message_asks_a_question', 'warning', `"${labelOf(node)}" ${MESSAGE_ASKS_HINT}`, node.id);
    }
    if (node.type === 'question' && !(d.variable as string)?.trim()) {
      // A warning, not a blocker — see the note in lib/chatbot/validation.ts. Publishing
      // was refused outright for a question whose answer nobody wanted to keep.
      add('question_no_variable', 'warning', `Question "${labelOf(node)}" does not save the answer, so it is used once and then forgotten.`, node.id);
    }
    if (node.type === 'set_variable' && !(d.variable as string)?.trim()) {
      add('set_variable_incomplete', 'error', `Set Variable "${labelOf(node)}" needs a variable name.`, node.id);
    }
    if (node.type === 'api' && !isValidUrl(d.url as string)) {
      add('invalid_api', 'error', `API Call "${labelOf(node)}" needs a valid http(s) URL.`, node.id);
    }
    if (node.type === 'template' && !(d.templateName as string)?.trim()) {
      add('empty_template', 'error', `Send Template "${labelOf(node)}" needs a template name.`, node.id);
    }
    if (node.type === 'tag' && !((d.tags as string[]) ?? []).filter(Boolean).length) {
      add('tag_no_tags', 'error', `"${labelOf(node)}" has no tags, so it would do nothing.`, node.id);
    }
    if (node.type === 'lead_stage' && !(d.stageName as string)?.trim()) {
      add('stage_not_chosen', 'error', `"${labelOf(node)}" has no stage chosen, so the lead would not move.`, node.id);
    }
    if (node.type === 'notify') {
      if (d.target === 'department' && !(d.departmentName as string)?.trim()) {
        add('notify_no_department', 'error', `"${labelOf(node)}" sends to a department but none is named.`, node.id);
      }
      if (!(d.title as string)?.trim()) {
        add('notify_no_title', 'warning', `"${labelOf(node)}" has no title, so the notification falls back to a generic one.`, node.id);
      }
    }
    if (node.type === 'condition' && !((d.routes as unknown[]) ?? []).length) {
      add('condition_no_routes', 'error', `Condition "${labelOf(node)}" has no routes.`, node.id);
    }
    if (node.type === 'start') {
      const triggerType = (d.triggerType as string) ?? 'KEYWORD';
      if (triggerType === 'KEYWORD' && !((d.keywords as string[]) ?? []).filter(Boolean).length) {
        add('start_no_keywords', 'error', 'The trigger is set to keyword match but no keywords are listed, so this flow can never start.', node.id);
      }
    }
    if (node.type === 'menu') {
      const options = ((d.options as { id?: string; label?: string }[]) ?? []).filter((o) => o?.id);
      if (options.length === 0) {
        add('menu_no_options', 'error', `Menu "${labelOf(node)}" has no options.`, node.id);
      }
      if (!(d.saveAs as string)?.trim()) {
        // A warning, not an error: a menu that only branches is a legitimate menu. But
        // the answer is thrown away, and that is worth saying on the card.
        add('menu_no_name', 'warning', `Menu "${labelOf(node)}" does not save what the customer picked, so the answer is used once and thrown away.`, node.id);
      }
      if (!(d.prompt as string)?.trim()) {
        add('menu_no_prompt', 'warning', `Menu "${labelOf(node)}" has no prompt, so customers will not know what they are picking.`, node.id);
      }
      const unlabelled = options.filter((o) => !o.label?.trim());
      if (unlabelled.length > 0) {
        add('menu_option_no_label', 'error', `Menu "${labelOf(node)}" has ${unlabelled.length} option(s) with no label.`, node.id);
      }
      const seen = new Set<string>();
      const duplicate = options.some((o) => {
        const key = (o.label ?? '').trim().toLowerCase();
        if (!key) return false;
        if (seen.has(key)) return true;
        seen.add(key);
        return false;
      });
      if (duplicate) {
        add('menu_duplicate_labels', 'error', `Menu "${labelOf(node)}" has two options with the same label.`, node.id);
      }
      const nav = (d.showBack ? 1 : 0) + (d.showHome ? 1 : 0) + (d.showAgent ? 1 : 0);
      if (options.length + nav > 10) {
        add('menu_too_many_options', 'error', `Menu "${labelOf(node)}" has ${options.length + nav} rows including the ways out. WhatsApp sends at most 10.`, node.id);
      }
      const wired = new Set(outgoing(node.id).map((e) => e.sourceHandle));
      const unwired = options.filter((o) => !wired.has(o.id!));
      if (unwired.length > 0 && wired.size > 0) {
        add('menu_option_unwired', 'warning', `Menu "${labelOf(node)}": ${unwired.map((o) => o.label).join(', ')} lead nowhere.`, node.id);
      }
    }
  }

  // Two steps filing an answer under one name means the second overwrites the first.
  const owners = new Map<string, string>();
  for (const node of nodes) {
    const name = (node.data?.variable as string)?.trim();
    if (!name) continue;
    if (owners.has(name)) {
      add('duplicate_variable', 'error', `Variable "${name}" is used by more than one step.`, node.id);
    } else {
      owners.set(name, node.id);
    }
  }

  if (hasCycle(nodes, edges)) {
    add('cycle', 'error', 'The flow contains a loop — remove the cyclic connection.');
  }

  const errors = issues.filter((i) => i.severity === 'error');
  return { valid: errors.length === 0, issues, errors: errors.map((i) => i.message) };
}
