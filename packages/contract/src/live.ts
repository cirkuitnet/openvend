import { z } from 'zod';
import { MarketplaceId } from './listing.js';

/**
 * Live sign-in: a person signs in to a marketplace in the worker's own browser, from inside
 * the web app. The worker holds one outgoing WebSocket to the server (/api/worker/live), the
 * app opens another (/api/accounts/:id/sign-in), and the server passes pictures one way and
 * mouse and keyboard the other. Nobody but that person types: OpenVend never fills in a login
 * form, and nothing typed is stored or logged.
 */

// ---- app -> server (-> worker) --------------------------------------------------------------

const Coordinate = z.number().min(-10_000).max(10_000);
const Modifier = z.enum(['Shift', 'Control', 'Alt', 'Meta']);

/** Keys that aren't text. Everything else arrives as `text`. */
export const LiveKey = z.enum([
  'Enter',
  'Tab',
  'Escape',
  'Backspace',
  'Delete',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  /** With Control: select all. */
  'a',
]);
export type LiveKey = z.infer<typeof LiveKey>;

/** Mouse and keyboard, in the page's CSS pixels. */
export const LiveInput = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('mouse'),
    action: z.enum(['move', 'down', 'up']),
    x: Coordinate,
    y: Coordinate,
    clickCount: z.number().int().min(1).max(3).default(1),
  }),
  z.object({ type: z.literal('wheel'), x: Coordinate, y: Coordinate, dx: Coordinate, dy: Coordinate }),
  z.object({ type: z.literal('text'), text: z.string().min(1).max(1000) }),
  z.object({ type: z.literal('key'), key: LiveKey, modifiers: z.array(Modifier).max(4).default([]) }),
]);
export type LiveInput = z.infer<typeof LiveInput>;

/** The room the app has for the picture, in logical pixels. The worker resizes its window to match. */
export const LiveSize = z.object({
  width: z.number().int().min(1).max(10_000),
  height: z.number().int().min(1).max(10_000),
});
export type LiveSize = z.infer<typeof LiveSize>;

/**
 * What kind of field has the page's cursor, so that a phone can offer the right keyboard or a
 * saved password. Never what is in it.
 */
export const LiveField = z.enum(['username', 'password', 'number', 'text']);
export type LiveField = z.infer<typeof LiveField>;

export const ViewerMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('resize'), ...LiveSize.shape }),
  /** The last picture is on screen; send the next one. Keeps slow connections from queueing up. */
  z.object({ type: z.literal('ack') }),
  z.object({ type: z.literal('input'), input: LiveInput }),
  /** Give up. A dropped connection doesn't end the sign-in; this does. */
  z.object({ type: z.literal('cancel') }),
]);
export type ViewerMessage = z.infer<typeof ViewerMessage>;

// ---- server -> app --------------------------------------------------------------------------

/**
 * Besides these the app gets binary messages, each one picture:
 * page width (uint16 BE), page height (uint16 BE), JPEG.
 */
export type ViewerEvent =
  /** `waiting_for_worker`: none is connected. `starting`: a worker is on it. `live`: pictures follow. */
  | { type: 'status'; status: 'waiting_for_worker' | 'starting' | 'live' }
  /** Something to tell the person while the page stays up. Null clears it. */
  | { type: 'notice'; message: string | null }
  /** `clicked`: the person just clicked, so this is their doing and not the page's. */
  | { type: 'field'; field: LiveField | null; clicked: boolean }
  | { type: 'signed_in' }
  | { type: 'failed'; message: string };

// ---- worker <-> server ----------------------------------------------------------------------

const Session = z.number().int().nonnegative().max(0xffff_ffff);

/**
 * Besides these the worker sends binary messages: session (uint32 BE), then a picture as above.
 */
export const WorkerLiveMessage = z.discriminatedUnion('type', [
  /** First message. `profiles`: accounts this worker keeps a browser profile for. */
  z.object({
    type: z.literal('hello'),
    marketplaces: z.array(MarketplaceId).min(1),
    profiles: z.array(z.uuid()).max(1000).default([]),
  }),
  z.object({ type: z.literal('live'), session: Session }),
  z.object({ type: z.literal('notice'), session: Session, message: z.string().max(1000).nullable() }),
  z.object({ type: z.literal('field'), session: Session, field: LiveField.nullable(), clicked: z.boolean() }),
  /** Signed in, and the browser is closed again. */
  z.object({ type: z.literal('signed_in'), session: Session, externalUserId: z.string().min(1).max(200) }),
  z.object({ type: z.literal('failed'), session: Session, message: z.string().max(1000) }),
]);
export type WorkerLiveMessage = z.infer<typeof WorkerLiveMessage>;

export const ServerLiveMessage = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('open'),
    session: Session,
    accountId: z.uuid(),
    marketplace: MarketplaceId,
    /** The user this account belongs to, once known. Signing in as someone else is refused. */
    externalUserId: z.string().nullable(),
    size: LiveSize,
  }),
  /** The app came back after losing its connection: start over with a fresh picture. */
  z.object({ type: z.literal('refresh'), session: Session }),
  z.object({ type: z.literal('resize'), session: Session, size: LiveSize }),
  z.object({ type: z.literal('ack'), session: Session }),
  z.object({ type: z.literal('input'), session: Session, input: LiveInput }),
  z.object({ type: z.literal('close'), session: Session }),
  /** The account was disconnected: delete its browser profile, and the login in it. */
  z.object({ type: z.literal('forget'), accountId: z.uuid() }),
]);
export type ServerLiveMessage = z.infer<typeof ServerLiveMessage>;
