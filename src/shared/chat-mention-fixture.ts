import {
  clipSchema,
  createAsset,
  createMarker,
  createProject,
  createTranscript,
  newId,
  sceneSchema,
} from '@kerf/model';
import type { ProjectSnapshot } from './contracts';

/** A small project with one of every taggable thing, for mention tests. */
export function mentionFixture(): ProjectSnapshot {
  const project = createProject({ name: 'Mentions', now: 1 });
  const asset = createAsset({
    projectId: project.id,
    name: 'Interview.mov',
    sourcePath: '/tmp/interview.mov',
    kind: 'video',
    status: 'ready',
    fileSize: 10,
    mtimeMs: 1,
  });
  const [video, ...rest] = project.sequence.tracks;
  const clip = clipSchema.parse({
    id: newId('clip'),
    trackId: video!.id,
    type: 'video',
    assetId: asset.id,
    startFrame: 24,
    durationFrames: 48,
    label: 'Opening line',
  });
  const transcript = createTranscript({
    assetId: asset.id,
    now: 1,
    segments: [
      {
        id: newId('segment'),
        startFrame: 0,
        endFrame: 30,
        text: 'Welcome back to the workshop',
      },
    ],
  });
  const scene = sceneSchema.parse({
    id: newId('scene'),
    assetId: asset.id,
    index: 0,
    startFrame: 0,
    endFrame: 60,
    description: 'Wide shot of the bench',
  });
  return {
    summary: {
      id: project.id,
      name: project.name,
      folderPath: '/tmp/mentions',
      width: project.sequence.width,
      height: project.sequence.height,
      frameRate: project.sequence.frameRate,
      durationFrames: 72,
      assetCount: 1,
      createdAt: 1,
      updatedAt: 1,
    },
    project: {
      ...project,
      sequence: {
        ...project.sequence,
        durationFrames: 72,
        tracks: [{ ...video!, clips: [clip] }, ...rest],
        markers: [createMarker({ frame: 48, label: 'Chapter two' })],
      },
    },
    assets: [asset],
    transcripts: [transcript],
    scenes: [scene],
    beatMaps: [],
    compositions: [],
    jobs: [],
    history: {
      canUndo: false,
      canRedo: false,
      undoDepth: 0,
      redoDepth: 0,
      undo: null,
      redo: null,
      groupOpen: false,
    },
  };
}
