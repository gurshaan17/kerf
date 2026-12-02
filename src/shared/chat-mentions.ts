import { z } from 'zod';
import { formatTimecode, framesToSeconds, idSchema } from '@kerf/model';
import type { ProjectSnapshot } from './contracts';

const span = {
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  /** Signature of the target when it was tagged; a mismatch marks it stale. */
  fingerprint: z.string().max(64).optional(),
};

const targetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('asset'), assetId: idSchema('asset'), ...span }),
  z.object({ kind: z.literal('clip'), clipId: idSchema('clip'), ...span }),
  z.object({ kind: z.literal('track'), trackId: idSchema('track'), ...span }),
  z.object({
    kind: z.literal('marker'),
    markerId: idSchema('marker'),
    ...span,
  }),
  z.object({ kind: z.literal('scene'), sceneId: idSchema('scene'), ...span }),
  z.object({
    kind: z.literal('transcript'),
    transcriptId: idSchema('transcript'),
    segmentId: idSchema('segment'),
    ...span,
  }),
  z.object({
    kind: z.literal('time'),
    frame: z.number().int().nonnegative(),
    ...span,
  }),
]);

/** Older turns stored `{ assetId, start, end }` without a kind. */
export const chatMentionSchema = z.preprocess(
  (value) =>
    value &&
    typeof value === 'object' &&
    !('kind' in value) &&
    'assetId' in value
      ? { ...value, kind: 'asset' }
      : value,
  targetSchema,
);

export type ChatMention = z.infer<typeof targetSchema>;
export type ChatMentionKind = ChatMention['kind'];
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;
export type ChatMentionTarget = DistributiveOmit<
  ChatMention,
  'start' | 'end' | 'fingerprint'
>;

export function normalizeMentions(value: unknown): ChatMention[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const parsed = chatMentionSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

type Snapshot = Pick<
  ProjectSnapshot,
  'project' | 'assets' | 'scenes' | 'transcripts'
>;

/** FNV-1a; small, stable and available in both processes. */
function hash(value: unknown): string {
  const text = JSON.stringify(value);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export type MentionResolution =
  | {
      readonly status: 'ok' | 'changed';
      readonly reference: Readonly<Record<string, unknown>>;
      readonly fingerprint: string;
    }
  | { readonly status: 'missing' };

/** Resolve a tagged target to the ids tools need, or report it as stale. */
export function resolveMention(
  snapshot: Snapshot,
  target: ChatMentionTarget & { readonly fingerprint?: string },
): MentionResolution {
  const found = locate(snapshot, target);
  if (!found) return { status: 'missing' };
  const fingerprint = hash(found.signature);
  return {
    status:
      target.fingerprint && target.fingerprint !== fingerprint
        ? 'changed'
        : 'ok',
    reference: found.reference,
    fingerprint,
  };
}

export const mentionFingerprint = (
  snapshot: Snapshot,
  target: ChatMentionTarget,
) => {
  const resolved = resolveMention(snapshot, target);
  return resolved.status === 'missing' ? undefined : resolved.fingerprint;
};

function locate(
  snapshot: Snapshot,
  target: ChatMentionTarget,
): {
  signature: unknown;
  reference: Record<string, unknown>;
} | null {
  const { sequence } = snapshot.project;
  const rate = sequence.frameRate;
  switch (target.kind) {
    case 'asset': {
      const asset = snapshot.assets.find((a) => a.id === target.assetId);
      if (!asset || asset.status === 'missing') return null;
      return {
        signature: [
          asset.sourcePath,
          asset.contentHash,
          asset.fileSize,
          asset.mtimeMs,
        ],
        reference: {
          kind: 'asset',
          assetId: asset.id,
          assetKind: asset.kind,
          name: asset.name,
        },
      };
    }
    case 'clip': {
      for (const track of sequence.tracks) {
        const clip = track.clips.find((c) => c.id === target.clipId);
        if (!clip) continue;
        return {
          signature: [track.id, clip],
          reference: {
            kind: 'clip',
            clipId: clip.id,
            clipType: clip.type,
            trackId: track.id,
            ...('assetId' in clip ? { assetId: clip.assetId } : {}),
            startFrame: clip.startFrame,
            endFrame: clip.startFrame + clip.durationFrames,
          },
        };
      }
      return null;
    }
    case 'track': {
      const track = sequence.tracks.find((t) => t.id === target.trackId);
      if (!track) return null;
      return {
        signature: [track.name, track.kind],
        reference: {
          kind: 'track',
          trackId: track.id,
          trackKind: track.kind,
          name: track.name,
        },
      };
    }
    case 'marker': {
      const marker = sequence.markers.find((m) => m.id === target.markerId);
      if (!marker) return null;
      return {
        signature: [marker.frame, marker.label, marker.kind],
        reference: {
          kind: 'marker',
          markerId: marker.id,
          markerKind: marker.kind,
          frame: marker.frame,
          label: marker.label,
        },
      };
    }
    case 'scene': {
      const scene = snapshot.scenes.find((s) => s.id === target.sceneId);
      if (!scene) return null;
      return {
        signature: [scene.assetId, scene.startFrame, scene.endFrame],
        reference: {
          kind: 'scene',
          sceneId: scene.id,
          assetId: scene.assetId,
          sourceStartFrame: scene.startFrame,
          sourceEndFrame: scene.endFrame,
        },
      };
    }
    case 'transcript': {
      const transcript = snapshot.transcripts.find(
        (t) => t.id === target.transcriptId,
      );
      const segment = transcript?.segments.find(
        (s) => s.id === target.segmentId,
      );
      if (!transcript || !segment) return null;
      return {
        signature: [
          transcript.assetId,
          segment.startFrame,
          segment.endFrame,
          segment.text,
        ],
        reference: {
          kind: 'transcript',
          transcriptId: transcript.id,
          segmentId: segment.id,
          assetId: transcript.assetId,
          sourceStartFrame: segment.startFrame,
          sourceEndFrame: segment.endFrame,
          text: segment.text.slice(0, 200),
        },
      };
    }
    case 'time':
      return {
        signature: [target.frame],
        reference: {
          kind: 'time',
          frame: target.frame,
          seconds: Number(framesToSeconds(target.frame, rate).toFixed(3)),
          timecode: formatTimecode(target.frame, rate),
        },
      };
  }
}

/** `01:23`, `1:02:03`, `12.5` seconds, or `HH:MM:SS:FF`. */
export function parseMentionTime(
  text: string,
  rate: ProjectSnapshot['project']['sequence']['frameRate'],
): number | null {
  const trimmed = text.trim();
  const frames = /^(\d{1,2}):(\d{2}):(\d{2})[:;](\d{2})$/.exec(trimmed);
  const fps = rate.numerator / rate.denominator;
  if (frames) {
    const [h, m, s, f] = frames.slice(1).map(Number) as [
      number,
      number,
      number,
      number,
    ];
    if (m > 59 || s > 59 || f >= Math.ceil(fps)) return null;
    return Math.round((h * 3600 + m * 60 + s) * fps) + f;
  }
  const clock = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2}(?:\.\d+)?)$/.exec(trimmed);
  const plain = /^\d+(?:\.\d+)?$/.exec(trimmed);
  let seconds: number;
  if (clock) {
    const h = Number(clock[1] ?? 0);
    const m = Number(clock[2]);
    const s = Number(clock[3]);
    if ((clock[1] !== undefined && m > 59) || s >= 60) return null;
    seconds = h * 3600 + m * 60 + s;
  } else if (plain && trimmed.includes('.')) {
    seconds = Number(trimmed);
  } else {
    return null;
  }
  return Math.round(seconds * fps);
}

/** The block appended to a user message so tools receive ids, not names. */
export function mentionModelBlock(
  message: string,
  mentions: readonly ChatMention[],
  snapshot: Snapshot | null,
): string {
  if (!mentions.length) return '';
  const references = mentions.map((mention) => {
    const text = message.slice(mention.start, mention.end);
    const resolved = snapshot ? resolveMention(snapshot, mention) : null;
    if (!resolved || resolved.status === 'missing')
      return { mention: text, kind: mention.kind, stale: 'deleted' };
    if (resolved.status === 'changed')
      return { mention: text, kind: mention.kind, stale: 'changed' };
    return { mention: text, ...resolved.reference };
  });
  return `\n\nTagged references (use these exact IDs with tools; each one names the object the user picked, not text to search for. A stale reference no longer matches the project: do not act on it, ask the user to tag it again):\n${JSON.stringify(references)}`;
}
