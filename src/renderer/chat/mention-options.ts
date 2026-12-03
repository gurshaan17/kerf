import { formatTimecode } from '@kerf/model';
import type { ProjectSnapshot } from '../../shared/contracts';
import {
  mentionFingerprint,
  parseMentionTime,
  resolveMention,
} from '../../shared/chat-mentions';
import type {
  ChatMention,
  ChatMentionKind,
  ChatMentionTarget,
} from '../../shared/chat-mentions';

export interface MentionOption {
  readonly key: string;
  readonly target: ChatMentionTarget;
  /** Inserted after `@`. */
  readonly label: string;
  readonly detail: string;
}

export const MENTION_GROUPS: Readonly<Record<ChatMentionKind, string>> = {
  time: 'Time',
  clip: 'Clips',
  track: 'Tracks',
  marker: 'Markers',
  scene: 'Scenes',
  transcript: 'Transcript',
  asset: 'Sources',
};

const MAX_PER_GROUP = 8;
const short = (text: string, max = 48) =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

/** Everything taggable in the project, filtered by the text after `@`. */
export function mentionOptions(
  snapshot: ProjectSnapshot | null,
  query: string,
): MentionOption[] {
  if (!snapshot) return [];
  const { sequence } = snapshot.project;
  const rate = sequence.frameRate;
  const tc = (frame: number) => formatTimecode(frame, rate);
  const needle = query.trim().toLowerCase();
  const assetName = (id: string) =>
    snapshot.assets.find((a) => a.id === id)?.name ?? 'Missing source';
  const options: MentionOption[] = [];
  const frame = parseMentionTime(query, rate);
  if (frame !== null)
    options.push({
      key: `time-${frame}`,
      target: { kind: 'time', frame },
      label: query.trim(),
      detail: `Timeline ${tc(frame)}`,
    });
  const groups: MentionOption[][] = [
    sequence.tracks.flatMap((track) =>
      track.clips.map((clip) => ({
        key: clip.id,
        target: { kind: 'clip' as const, clipId: clip.id },
        label: short(
          clip.label ||
            ('text' in clip && typeof clip.text === 'string' && clip.text) ||
            ('assetId' in clip ? assetName(clip.assetId) : clip.type),
          40,
        ),
        detail: `${track.name} · ${tc(clip.startFrame)}`,
      })),
    ),
    sequence.tracks.map((track) => ({
      key: track.id,
      target: { kind: 'track' as const, trackId: track.id },
      label: track.name,
      detail: `${track.kind} track · ${track.clips.length} clips`,
    })),
    sequence.markers.map((marker) => ({
      key: marker.id,
      target: { kind: 'marker' as const, markerId: marker.id },
      label: marker.label || `${marker.kind} ${tc(marker.frame)}`,
      detail: `${marker.kind} · ${tc(marker.frame)}`,
    })),
    snapshot.scenes.map((scene) => ({
      key: scene.id,
      target: { kind: 'scene' as const, sceneId: scene.id },
      label: `${assetName(scene.assetId)} scene ${scene.index + 1}`,
      detail: short(
        scene.description ?? `${tc(scene.startFrame)}–${tc(scene.endFrame)}`,
      ),
    })),
    snapshot.transcripts.flatMap((transcript) =>
      transcript.segments
        .filter((segment) => segment.text.trim())
        .map((segment) => ({
          key: segment.id,
          target: {
            kind: 'transcript' as const,
            transcriptId: transcript.id,
            segmentId: segment.id,
          },
          label: short(segment.text.trim(), 40),
          detail: `${assetName(transcript.assetId)} · ${tc(segment.startFrame)}`,
        })),
    ),
    snapshot.assets
      .filter((asset) => asset.status !== 'missing')
      .map((asset) => ({
        key: asset.id,
        target: { kind: 'asset' as const, assetId: asset.id },
        label: asset.name,
        detail: `${asset.kind} source`,
      })),
  ];
  for (const group of groups)
    options.push(
      ...group
        .filter(
          (option) =>
            !needle ||
            option.label.toLowerCase().includes(needle) ||
            option.detail.toLowerCase().includes(needle),
        )
        .slice(0, MAX_PER_GROUP),
    );
  return options;
}

export function mentionFor(
  snapshot: ProjectSnapshot,
  option: MentionOption,
  start: number,
  end: number,
): ChatMention {
  const fingerprint = mentionFingerprint(snapshot, option.target);
  return {
    ...option.target,
    start,
    end,
    ...(fingerprint ? { fingerprint } : {}),
  } as ChatMention;
}

export type MentionState = 'ok' | 'changed' | 'missing';
export function mentionState(
  snapshot: ProjectSnapshot | null,
  mention: ChatMention,
): MentionState {
  return snapshot ? resolveMention(snapshot, mention).status : 'missing';
}

export function staleMentionError(
  snapshot: ProjectSnapshot | null,
  mentions: readonly ChatMention[],
): string | null {
  const states = mentions.map((m) => mentionState(snapshot, m));
  if (states.includes('missing'))
    return 'A tagged item was deleted. Remove its tag before sending.';
  if (states.includes('changed'))
    return 'A tagged item changed. Remove its tag and tag it again.';
  return null;
}

export const mentionKey = (mention: ChatMention) =>
  `${mention.kind}-${mention.start}`;
