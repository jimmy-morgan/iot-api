import { desc, eq, sql } from 'drizzle-orm';
import { sha256 } from '../lib/crypto.js';
import type { Db, Executor } from './client.js';
import { MAX_JSON_DEPTH, tooDeep } from '../validation/storable.js';
import { query } from './query.js';
import { quarantinedPayloads, type QuarantineStage } from './schema.js';

export type BodyAltered = 'sanitized' | 'truncated';

export interface QuarantineInput {
  stage: QuarantineStage;
  reason: string;
  body: unknown;
  /** Set when the body was made storable before it was queued, so the original's fingerprint isn't lost. */
  bodySha256?: string;
  altered?: BodyAltered | null;
}

// PostgreSQL text and jsonb reject U+0000 and unpaired surrogates, and a body holding one is exactly what
// validation turns away, so both become U+FFFD.
export function stripNul(value: unknown): unknown {
  if (typeof value === 'string') return value.toWellFormed().replaceAll('\0', '\uFFFD');
  if (Array.isArray(value)) return value.map(stripNul);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [stripNul(key), stripNul(item)]));
  }
  return value;
}

function field(body: unknown, name: string): unknown {
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)[name]
    : undefined;
}

// A body too deep to walk safely keeps only its top-level scalars, enough to find the device and time.
function shallow(body: unknown): unknown {
  if (!tooDeep(body)) return body;
  const fields = Object.entries(body as Record<string, unknown>).filter(
    ([, value]) => typeof value !== 'object' || value === null,
  );
  return { ...Object.fromEntries(fields), _truncated: `nested deeper than ${MAX_JSON_DEPTH} levels; nested fields dropped` };
}

/** JSON.stringify for parsed JSON, without recursion, for bodies too deep for the built-in one. */
function serializeDeep(root: unknown): string {
  const out: string[] = [];
  const stack: ({ raw: string } | { value: unknown })[] = [{ value: root }];
  while (stack.length > 0) {
    const item = stack.pop()!;
    if ('raw' in item) {
      out.push(item.raw);
      continue;
    }
    const { value } = item;
    if (Array.isArray(value)) {
      stack.push({ raw: ']' });
      for (let i = value.length - 1; i >= 0; i -= 1) {
        stack.push({ value: value[i] });
        if (i > 0) stack.push({ raw: ',' });
      }
      stack.push({ raw: '[' });
    } else if (typeof value === 'object' && value !== null) {
      const entries = Object.entries(value);
      stack.push({ raw: '}' });
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        stack.push({ value: entries[i]![1] }, { raw: `${JSON.stringify(entries[i]![0])}:` });
        if (i > 0) stack.push({ raw: ',' });
      }
      stack.push({ raw: '{' });
    } else {
      out.push(JSON.stringify(value) ?? 'null');
    }
  }
  return out.join('');
}

/**
 * Splits a body into what the quarantine can keep (safe to serialize and to store) and the fingerprint of what was
 * actually received. The fingerprint is taken before NUL, lone surrogates or deep nesting are cleaned up, so two
 * deliveries that differ only in what was cleaned stay two rows, and `altered` says the kept body isn't the original.
 */
export function storableQuarantine(input: QuarantineInput): QuarantineInput & { bodySha256: string } {
  if (input.bodySha256 !== undefined) return { ...input, bodySha256: input.bodySha256 };
  const body = input.body ?? null;
  const truncated = tooDeep(body);
  const original = truncated ? serializeDeep(body) : JSON.stringify(body);
  const storable = stripNul(shallow(body));
  const altered: BodyAltered | null = truncated ? 'truncated' : JSON.stringify(storable) === original ? null : 'sanitized';
  return { ...input, body: storable, bodySha256: sha256(original).toString('hex'), altered };
}

export function quarantineRow(input: QuarantineInput) {
  const { stage, reason, body, bodySha256, altered } = storableQuarantine(input);
  const imei = field(body, 'DeviceId');
  const epoch = field(body, 'EntryTimeEpoch');
  return {
    stage,
    reason: (stripNul(reason) as string).slice(0, 2000),
    bodySha256,
    bodyAltered: altered ?? null,
    deviceImei: typeof imei === 'string' ? imei.slice(0, 255) : null,
    entryTimeEpoch: Number.isSafeInteger(epoch) ? (epoch as number) : null,
    body,
  };
}

/** Stores a rejected body once per stage; a repeat bumps its count and keeps the latest reason. */
export async function recordQuarantine(db: Executor, input: QuarantineInput): Promise<string> {
  const [row] = await db
    .insert(quarantinedPayloads)
    .values(quarantineRow(input))
    .onConflictDoUpdate({
      target: [quarantinedPayloads.stage, quarantinedPayloads.bodySha256],
      set: {
        reason: sql`excluded.reason`,
        receiveCount: sql`${quarantinedPayloads.receiveCount} + 1`,
        lastReceivedAt: sql`now()`,
      },
    })
    .returning({ uuid: quarantinedPayloads.uuid });
  return row!.uuid;
}

const quarantineFields = {
  uuid: quarantinedPayloads.uuid,
  stage: quarantinedPayloads.stage,
  reason: quarantinedPayloads.reason,
  device_imei: quarantinedPayloads.deviceImei,
  entry_time_epoch: quarantinedPayloads.entryTimeEpoch,
  receive_count: quarantinedPayloads.receiveCount,
  first_received_at: quarantinedPayloads.firstReceivedAt,
  last_received_at: quarantinedPayloads.lastReceivedAt,
  replayed_at: quarantinedPayloads.replayedAt,
  replay_job_id: quarantinedPayloads.replayJobId,
  body_altered: quarantinedPayloads.bodyAltered,
  body: quarantinedPayloads.body,
};


function selectQuarantine(db: Db) {
  return db.select(quarantineFields).from(quarantinedPayloads);
}

export type QuarantineView = Awaited<ReturnType<typeof selectQuarantine>>[number];
export type QuarantineSummary = Omit<QuarantineView, 'body'>;

// A stored body can be up to the 1 MB request limit, so the list leaves it out; GET /api/quarantine/:uuid has it.
const { body: _body, ...quarantineSummaryFields } = quarantineFields;

export function findQuarantined(db: Db, limit: number): Promise<QuarantineSummary[]> {
  return query(() =>
    db
      .select(quarantineSummaryFields)
      .from(quarantinedPayloads)
      .orderBy(desc(quarantinedPayloads.lastReceivedAt), desc(quarantinedPayloads.id))
      .limit(limit),
  );
}

export async function findQuarantinedByUuid(db: Db, uuid: string): Promise<QuarantineView | undefined> {
  const [row] = await query(() =>
    selectQuarantine(db).where(eq(quarantinedPayloads.uuid, uuid)),
  );
  return row;
}

export async function markReplayed(db: Db, uuid: string, jobId: string): Promise<void> {
  await query(() =>
    db
      .update(quarantinedPayloads)
      .set({ replayedAt: sql`now()`, replayJobId: jobId })
      .where(eq(quarantinedPayloads.uuid, uuid)),
  );
}

export async function updateQuarantineReason(db: Db, uuid: string, reason: string): Promise<void> {
  await query(() =>
    db
      .update(quarantinedPayloads)
      .set({ reason: (stripNul(reason) as string).slice(0, 2000) })
      .where(eq(quarantinedPayloads.uuid, uuid)),
  );
}
