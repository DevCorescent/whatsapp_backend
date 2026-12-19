// Per-user notification preferences — mirrored in the frontend at lib/notifications/prefs.ts.

export type NotificationEvent =
  | 'newMessage'
  | 'missedCall'
  | 'campaignCompleted'
  | 'conversationAssigned'
  | 'leadAssigned'
  | 'ticketCreated'
  | 'handoverRequested'
  | 'leadQualified'
  | 'system';

export interface ChannelPrefs {
  /** Bell + toast while the app is open. */
  inApp: boolean;
  /** OS notification via web push when no tab is focused. */
  desktop: boolean;
  /** Short sound with the toast. */
  sound: boolean;
}

export type NotificationPrefs = Record<NotificationEvent, ChannelPrefs>;

/**
 * What reaches somebody who has never opened the settings.
 *
 * The rule these follow: a notification is for something that needs a person to act —
 * a ticket raised, work handed to you, a customer waiting on a human. A customer simply
 * writing in is not that. The inbox already shows unread threads, and notifying every
 * message turned the bell into a feed nobody read, which is how the ones that mattered
 * got missed. So `newMessage` starts off; anyone who wants it can switch it back on.
 *
 * Everything on here goes to the browser and nowhere else — the bell while the app is
 * open, the browser's own notification when it is not. There is no email or SMS channel
 * and nothing is handed to a third party.
 */
export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  newMessage:           { inApp: false, desktop: false, sound: false },
  missedCall:           { inApp: true,  desktop: true,  sound: true  },
  campaignCompleted:    { inApp: true,  desktop: false, sound: false },
  conversationAssigned: { inApp: true,  desktop: true,  sound: true  },
  leadAssigned:         { inApp: true,  desktop: true,  sound: true  },
  ticketCreated:        { inApp: true,  desktop: true,  sound: true  },
  handoverRequested:    { inApp: true,  desktop: true,  sound: true  },
  leadQualified:        { inApp: true,  desktop: true,  sound: false },
  system:               { inApp: true,  desktop: true,  sound: false },
};

/**
 * NotificationType enum value → preference key.
 *
 * Every type must appear here. One that does not is not merely un-notified — it bypasses
 * preferences entirely and can never be switched off, which is how handovers, qualified
 * leads and flow alerts used to reach people who had turned everything else down.
 */
export const EVENT_FOR_TYPE: Record<string, NotificationEvent | undefined> = {
  NEW_MESSAGE:           'newMessage',
  MISSED_CALL:           'missedCall',
  CAMPAIGN_COMPLETED:    'campaignCompleted',
  CONVERSATION_ASSIGNED: 'conversationAssigned',
  LEAD_ASSIGNED:         'leadAssigned',
  TICKET_CREATED:        'ticketCreated',
  HANDOVER_REQUESTED:    'handoverRequested',
  LEAD_QUALIFIED:        'leadQualified',
  SYSTEM:                'system',
};

export function mergePrefs(stored: unknown): NotificationPrefs {
  const out = { ...DEFAULT_NOTIFICATION_PREFS };
  if (!stored || typeof stored !== 'object') return out;
  const s = stored as Partial<Record<NotificationEvent, Partial<ChannelPrefs>>>;
  for (const key of Object.keys(DEFAULT_NOTIFICATION_PREFS) as NotificationEvent[]) {
    const v = s[key];
    if (v && typeof v === 'object') out[key] = { ...DEFAULT_NOTIFICATION_PREFS[key], ...pickBools(v) };
  }
  return out;
}

function pickBools(v: Partial<ChannelPrefs>): Partial<ChannelPrefs> {
  const out: Partial<ChannelPrefs> = {};
  for (const k of ['inApp', 'desktop', 'sound'] as const) {
    if (typeof v[k] === 'boolean') out[k] = v[k];
  }
  return out;
}
