import { desc, eq, sql } from 'drizzle-orm';
import { sha256 } from '../lib/crypto.js';
import type { Db, Executor } from './client.js';
import { query } from './query.js';
import { quarantinedPayloads, type QuarantineStage } from './schema.js';

export interface QuarantineInput {
  stage: QuarantineStage;
  reason: string;
  body: unknown;
}

// PostgreSQL text and jsonb both reject U+0000, and a body holding one is exactly what validation turns away.
export function stripNul(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll('\0', '\uFFFD');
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

export function quarantineRow({ stage, reason, body }: QuarantineInput) {
  const storable = stripNul(body ?? null);
  const imei = field(storable, 'DeviceId');
  const epoch = field(storable, 'EntryTimeEpoch');
  return {
    stage,
    reason: (stripNul(reason) as string).slice(0, 2000),
    bodySha256: sha256(JSON.stringify(storable)).toString('hex'),
    deviceImei: typeof imei === 'string' ? imei.slice(0, 255) : null,
    entryTimeEpoch: Number.isSafeInteger(epoch) ? (epoch as number) : null,
    body: storable,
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
  body: quarantinedPayloads.body,
};


export type QuarantineView = Awaited<ReturnType<typeof findQuarantined>>[number];

export function findQuarantined(db: Db, limit: number) {
  return query(() =>
    db
      .select(quarantineFields)
      .from(quarantinedPayloads)
      .orderBy(desc(quarantinedPayloads.lastReceivedAt), desc(quarantinedPayloads.id))
      .limit(limit),
  );
}

export async function findQuarantinedByUuid(db: Db, uuid: string): Promise<QuarantineView | undefined> {
  const [row] = await query(() =>
    db.select(quarantineFields).from(quarantinedPayloads).where(eq(quarantinedPayloads.uuid, uuid)),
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
