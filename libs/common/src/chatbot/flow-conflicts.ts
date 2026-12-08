/**
 * Live flows that get in each other's way.
 *
 * Only one flow ever runs for an inbound message: the pipeline tries keyword matches
 * first, then a first-message flow, then a single catch-all, and stops at the first hit.
 * So two live flows listening for the same word are not two chances to be helpful — one
 * of them silently never fires, and which one depends on the order rows come back in.
 *
 * Worse is two live flows that each open an enquiry. Nothing stops the same customer
 * going through one this week and the other the next, and the business is left wondering
 * why one person has three enquiries. That is the complaint this file exists for.
 *
 * Pure and side-effect free, so the builder, the flow list and a test can all ask the
 * same question of the same data.
 */

export interface FlowForConflicts {
  id: string;
  name: string;
  isActive: boolean;
  trigger: string;
  keywords: string[];
  nodes: unknown;
}

export interface FlowConflict {
  code:
    | 'shared_keyword'
    | 'two_first_message'
    | 'two_catch_all'
    | 'two_lead_makers';
  severity: 'error' | 'warning';
  message: string;
  /** The flows involved, so the list can point at them. */
  flowIds: string[];
}

function filesALead(nodes: unknown): boolean {
  const list = Array.isArray(nodes) ? (nodes as any[]) : [];
  return list.some((n) => n?.type === 'create_lead' || n?.type === 'qualify_lead');
}

function names(flows: FlowForConflicts[], ids: string[]): string {
  return ids
    .map((id) => flows.find((f) => f.id === id)?.name ?? id)
    .map((n) => `"${n}"`)
    .join(' and ');
}

export function flowConflicts(all: FlowForConflicts[]): FlowConflict[] {
  const live = all.filter((f) => f.isActive);
  const out: FlowConflict[] = [];

  // ── the same word, listened for twice ────────────────────────────────────
  const byKeyword = new Map<string, string[]>();
  for (const f of live) {
    if (f.trigger !== 'KEYWORD') continue;
    for (const raw of f.keywords ?? []) {
      const k = raw.trim().toLowerCase();
      if (!k) continue;
      const list = byKeyword.get(k) ?? [];
      if (!list.includes(f.id)) list.push(f.id);
      byKeyword.set(k, list);
    }
  }
  for (const [keyword, ids] of byKeyword) {
    if (ids.length < 2) continue;
    out.push({
      code: 'shared_keyword',
      severity: 'error',
      message: `${names(live, ids)} both start on "${keyword}". Only one of them will ever run for that word.`,
      flowIds: ids,
    });
  }

  // ── two flows claiming the same slot ─────────────────────────────────────
  const firstMessage = live.filter((f) => f.trigger === 'FIRST_MESSAGE').map((f) => f.id);
  if (firstMessage.length > 1) {
    out.push({
      code: 'two_first_message',
      severity: 'error',
      message: `${names(live, firstMessage)} both start on a contact's first message. Only one will run.`,
      flowIds: firstMessage,
    });
  }

  const catchAll = live.filter((f) => f.trigger === 'INBOUND').map((f) => f.id);
  if (catchAll.length > 1) {
    out.push({
      code: 'two_catch_all',
      severity: 'error',
      message: `${names(live, catchAll)} both start on any inbound message. Only one will run.`,
      flowIds: catchAll,
    });
  }

  // ── two flows that each open an enquiry ──────────────────────────────────
  // Not necessarily wrong — a business may well take two different kinds of enquiry —
  // but it is the thing that produces a customer with duplicate enquiries, and it is
  // worth saying out loud rather than discovering from the pipeline.
  const leadMakers = live.filter((f) => filesALead(f.nodes)).map((f) => f.id);
  if (leadMakers.length > 1) {
    out.push({
      code: 'two_lead_makers',
      severity: 'warning',
      message: `${names(live, leadMakers)} each open an enquiry, so one customer can end up with more than one. Tick "Skip customers who already have an open enquiry" on the Start step of whichever should give way.`,
      flowIds: leadMakers,
    });
  }

  return out;
}
