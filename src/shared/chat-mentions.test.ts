import { describe, expect, it } from 'vitest';
import { FRAME_RATES } from '@kerf/model';
import {
  chatMentionSchema,
  mentionFingerprint,
  mentionModelBlock,
  normalizeMentions,
  parseMentionTime,
  resolveMention,
} from './chat-mentions';
import type { ChatMention, ChatMentionTarget } from './chat-mentions';
import { mentionFixture } from './chat-mention-fixture';

function targets(snapshot = mentionFixture()): ChatMentionTarget[] {
  const { sequence } = snapshot.project;
  const track = sequence.tracks[0]!;
  const transcript = snapshot.transcripts[0]!;
  return [
    { kind: 'asset', assetId: snapshot.assets[0]!.id },
    { kind: 'clip', clipId: track.clips[0]!.id },
    { kind: 'track', trackId: track.id },
    { kind: 'marker', markerId: sequence.markers[0]!.id },
    { kind: 'scene', sceneId: snapshot.scenes[0]!.id },
    {
      kind: 'transcript',
      transcriptId: transcript.id,
      segmentId: transcript.segments[0]!.id,
    },
    { kind: 'time', frame: 30 },
  ];
}

describe('chat mentions', () => {
  it('reads legacy asset tags without a kind', () => {
    const assetId = mentionFixture().assets[0]!.id;
    expect(chatMentionSchema.parse({ assetId, start: 0, end: 4 })).toEqual({
      kind: 'asset',
      assetId,
      start: 0,
      end: 4,
    });
    expect(
      normalizeMentions([{ assetId, start: 0, end: 4 }, { bad: true }]),
    ).toHaveLength(1);
  });

  it('rejects ids of the wrong kind', () => {
    const assetId = mentionFixture().assets[0]!.id;
    expect(
      chatMentionSchema.safeParse({
        kind: 'clip',
        clipId: assetId,
        start: 0,
        end: 2,
      }).success,
    ).toBe(false);
  });

  it('resolves every kind to ids', () => {
    const snapshot = mentionFixture();
    for (const target of targets(snapshot)) {
      const resolved = resolveMention(snapshot, target);
      expect(resolved.status).toBe('ok');
      if (resolved.status !== 'missing')
        expect(resolved.reference.kind).toBe(target.kind);
    }
    const clip = resolveMention(snapshot, targets(snapshot)[1]!);
    expect(clip).toMatchObject({
      reference: {
        clipId: snapshot.project.sequence.tracks[0]!.clips[0]!.id,
        trackId: snapshot.project.sequence.tracks[0]!.id,
        assetId: snapshot.assets[0]!.id,
        startFrame: 24,
        endFrame: 72,
      },
    });
  });

  it('flags changed and deleted targets as stale', () => {
    const snapshot = mentionFixture();
    const clipTarget = targets(snapshot)[1]!;
    const fingerprint = mentionFingerprint(snapshot, clipTarget);
    const tagged = { ...clipTarget, fingerprint };
    const [track, ...rest] = snapshot.project.sequence.tracks;
    const moved = {
      ...snapshot,
      project: {
        ...snapshot.project,
        sequence: {
          ...snapshot.project.sequence,
          tracks: [
            {
              ...track!,
              clips: [{ ...track!.clips[0]!, startFrame: 96 }],
            },
            ...rest,
          ],
        },
      },
    };
    expect(resolveMention(snapshot, tagged).status).toBe('ok');
    expect(resolveMention(moved, tagged).status).toBe('changed');
    const removed = {
      ...moved,
      project: {
        ...moved.project,
        sequence: {
          ...moved.project.sequence,
          tracks: [{ ...track!, clips: [] }, ...rest],
          markers: [],
        },
      },
      scenes: [],
    };
    expect(resolveMention(removed, tagged).status).toBe('missing');
    expect(resolveMention(removed, targets(snapshot)[3]!).status).toBe(
      'missing',
    );
    expect(resolveMention(removed, targets(snapshot)[4]!).status).toBe(
      'missing',
    );
  });

  it('parses timestamps', () => {
    const rate = FRAME_RATES.film;
    const fps = rate.numerator / rate.denominator;
    expect(parseMentionTime('01:23', rate)).toBe(Math.round(83 * fps));
    expect(parseMentionTime('1:02:03', rate)).toBe(Math.round(3723 * fps));
    expect(parseMentionTime('12.5', rate)).toBe(Math.round(12.5 * fps));
    expect(parseMentionTime('00:00:01:05', rate)).toBe(Math.round(fps) + 5);
    expect(parseMentionTime('1:75', rate)).toBeNull();
    expect(parseMentionTime('intro', rate)).toBeNull();
    expect(parseMentionTime('12', rate)).toBeNull();
  });

  it('passes ids to the model and withholds stale ones', () => {
    const snapshot = mentionFixture();
    const message = '@Opening line and @01:23';
    const clipTarget = targets(snapshot)[1]!;
    const mentions: ChatMention[] = [
      {
        ...clipTarget,
        start: 0,
        end: 13,
        fingerprint: mentionFingerprint(snapshot, clipTarget),
      } as ChatMention,
      { kind: 'time', frame: 1992, start: 18, end: 24 },
    ];
    const block = mentionModelBlock(message, mentions, snapshot);
    const json = JSON.parse(block.slice(block.indexOf('[')));
    expect(json[0]).toMatchObject({
      mention: '@Opening line',
      kind: 'clip',
      clipId: snapshot.project.sequence.tracks[0]!.clips[0]!.id,
    });
    expect(json[1]).toMatchObject({ kind: 'time', frame: 1992 });
    const gone = mentionModelBlock(message, mentions, {
      ...snapshot,
      project: {
        ...snapshot.project,
        sequence: {
          ...snapshot.project.sequence,
          tracks: snapshot.project.sequence.tracks.map((t) => ({
            ...t,
            clips: [],
          })),
        },
      },
    });
    const stale = JSON.parse(gone.slice(gone.indexOf('[')));
    expect(stale[0]).toEqual({
      mention: '@Opening line',
      kind: 'clip',
      stale: 'deleted',
    });
    expect(stale[0].clipId).toBeUndefined();
    expect(mentionModelBlock(message, [], snapshot)).toBe('');
  });
});
