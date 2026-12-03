import { describe, expect, it } from 'vitest';
import { mentionFixture } from '../../shared/chat-mention-fixture';
import {
  mentionFor,
  mentionOptions,
  mentionState,
  staleMentionError,
} from './mention-options';
import { composerScope } from './scope';

describe('mention options', () => {
  it('lists every kind and filters by the query', () => {
    const snapshot = mentionFixture();
    const kinds = new Set(
      mentionOptions(snapshot, '').map((o) => o.target.kind),
    );
    expect([...kinds].sort()).toEqual(
      ['asset', 'clip', 'marker', 'scene', 'track', 'transcript'].sort(),
    );
    expect(mentionOptions(snapshot, 'chapter').map((o) => o.label)).toEqual([
      'Chapter two',
    ]);
    expect(mentionOptions(snapshot, 'workshop')[0]).toMatchObject({
      target: { kind: 'transcript' },
    });
  });

  it('offers a timestamp first', () => {
    const [first] = mentionOptions(mentionFixture(), '00:02');
    expect(first).toMatchObject({
      label: '00:02',
      target: { kind: 'time', frame: 48 },
    });
  });

  it('marks a tag stale after its target changes', () => {
    const snapshot = mentionFixture();
    const option = mentionOptions(snapshot, 'Chapter')[0]!;
    const mention = mentionFor(snapshot, option, 0, 12);
    expect(mentionState(snapshot, mention)).toBe('ok');
    expect(staleMentionError(snapshot, [mention])).toBeNull();
    const renamed = {
      ...snapshot,
      project: {
        ...snapshot.project,
        sequence: {
          ...snapshot.project.sequence,
          markers: snapshot.project.sequence.markers.map((m) => ({
            ...m,
            label: 'Renamed',
          })),
        },
      },
    };
    expect(mentionState(renamed, mention)).toBe('changed');
    expect(staleMentionError(renamed, [mention])).toMatch(/changed/);
  });

  it('adds tagged clips and sources to the edit scope', () => {
    const snapshot = mentionFixture();
    const clip = mentionOptions(snapshot, 'Opening').find(
      (o) => o.target.kind === 'clip',
    )!;
    const mention = mentionFor(snapshot, clip, 0, 8);
    expect(composerScope(snapshot, [], undefined, [mention])).toMatchObject({
      kind: 'targets',
      clipIds: [snapshot.project.sequence.tracks[0]!.clips[0]!.id],
      assetIds: [],
    });
  });
});
