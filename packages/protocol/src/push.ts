/**
 * Phone notifications: what the iOS app and Settings → Notifications share with the server.
 */

/** What a phone can be told about. Each phone turns kinds on and off for itself. */
export type PushKind = "needs" | "alarm" | "done" | "plans" | "copilot" | "live";

export type PushPrefs = Record<PushKind, boolean>;

export const DEFAULT_PUSH_PREFS: PushPrefs = { needs: true, alarm: true, done: true, plans: true, copilot: true, live: true };

export const PUSH_KINDS: readonly { id: PushKind; label: string; note: string }[] = [
  { id: "needs", label: "Needs you", note: "Tool changes, paused plans and Part steps. Gets through a Focus, and reminds you after 10 and 30 minutes." },
  { id: "alarm", label: "Alarms and failures", note: "Alarms, failed jobs and plans, and losing the machine during a job. Gets through a Focus." },
  { id: "done", label: "Finished", note: "Jobs, plans and runs that ended well." },
  { id: "plans", label: "Plans to approve", note: "A plan is waiting for you to read it." },
  { id: "copilot", label: "Copilot answers", note: "The copilot replied while you were away." },
  { id: "live", label: "Job on the Lock Screen", note: "A Live Activity with progress and time left while a job runs." },
];

/** A phone, as Settings shows it (no tokens). */
export interface PushDevicePublic {
  id: string;
  name: string;
  model: string | undefined;
  prefs: PushPrefs;
  /** iOS gave the app a push token (notifications are allowed) */
  hasToken: boolean;
  createdAt: number;
  seenAt: number;
  /** why the last push failed, if it did */
  lastError: string | undefined;
}

/** `GET /api/push` */
export interface PushInfo {
  /** The server has an Apple push key (APNS_KEY_FILE and friends). */
  configured: boolean;
  devices: PushDevicePublic[];
}

/** A notification's button, as the app offers it. The ids are fixed in the app's categories. */
export type PushActionId = "continue" | "cancel" | "discard" | "yes" | "no" | "start" | "mark" | "run" | "pause" | "resume";

/** The app's notification categories: which buttons a notification gets. */
export type PushCategory = "TOOL" | "CONFIRM" | "PLAN" | "YESNO" | "START" | "MARK" | "RUNCODE" | "INFO";
