# Media health checks

Some files import cleanly but cause trouble later: a recording that froze, a
microphone that only reached one channel, or a phone clip whose frame rate
wanders and slowly pulls audio out of sync after cuts. Kerf checks each video
and audio file after import and shows what it finds on the asset in the footage
bin.

## What is checked

After the proxy, thumbnail and waveform are ready, Kerf queues a **media.health**
job. It runs one local ffmpeg pass over the source with `blackdetect`,
`freezedetect`, `cropdetect`, `vfrdet` and `astats`, and reads the container
metadata from ffprobe. Nothing leaves the machine.

| Check                 | Flagged when                                                                                                                                   | Severity          | Fix file repairs it                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ------------------------------------------- |
| Black video           | 90% or more of the clip is black (problem), or at least 2 s is (warning)                                                                       | problem / warning | no                                          |
| Frozen video          | the picture never changes for 90% or more of the clip                                                                                          | problem           | no                                          |
| Silent audio          | the peak level is at or below −60 dB                                                                                                           | problem           | no                                          |
| Near-silent audio     | the average level is at or below −45 dB                                                                                                        | warning           | no                                          |
| One-sided stereo      | one channel is 30 dB or more below the other                                                                                                   | warning           | yes: copies the live channel to both sides  |
| Letterbox / pillarbox | bars take at least 5% of the height or width                                                                                                   | warning           | yes, when **Crop black bars** is on         |
| Variable frame rate   | 2% or more of frames change spacing, and the spacing spread is over 10%                                                                        | warning           | yes: constant frame rate                    |
| Unsupported codec     | the video codec is not H.264, HEVC, VP8, VP9 or AV1, an audio file's codec is not AAC, MP3, Opus, Vorbis, FLAC or PCM, or the container is AVI | problem           | yes: H.264/AAC MP4                          |
| Missing index         | the container has no duration, or a Matroska/WebM file has no stream durations (common in browser recordings)                                  | problem           | yes                                         |
| Damaged file          | decoding reports errors                                                                                                                        | problem           | yes, where ffmpeg can still read the frames |

Short static stretches are not flagged, because screen recordings hold still
for long periods. The frame-spacing spread rule stops Matroska's millisecond
timestamps, which alternate between 33 and 34 ms at 30 fps, from counting as
variable frame rate.

When a file has no duration index, its probe length is zero. The health check
uses the decoded length instead, so the clip can still be placed on the
timeline.

Kerf plays and exports from the source file in the renderer, so codecs outside
these lists would fail in source playback and export even though the proxy
plays.

## In the footage bin

An asset with findings shows a badge on its thumbnail with the number of
findings. It is red when any finding is a problem, amber otherwise. Select the
asset to see each finding under **Media health**. Assets imported before this
check existed, and checks that failed, offer **Check media**.

## Fix file

**Fix file** runs a **media.fix** job that writes an editing-friendly copy into
the project's `assets/fixed/` folder:

- video: H.264 (CRF 18) at a constant frame rate, `yuv420p`, optionally cropped
  to the picture inside the bars;
- audio: AAC at 48 kHz, with a one-sided stereo track spread to both channels.

For variable-rate footage, the target rate is the capture rate from
`r_frame_rate` when it is a plausible camera rate, snapped to the nearest
standard rate. Otherwise it is the average rate. The `fps` filter duplicates or
drops frames against their timestamps, and `aresample=async=1` pads or trims
audio to its timestamps. Together they keep the fixed file's duration and
audio sync within a frame of the source. Tests check both.

The fixed copy replaces the asset's source in place. Clips on the timeline keep
working, and the asset is re-ingested and checked again. The original file is
never changed. The asset keeps a link to it, shown as **Fixed copy of …**, and
**Restore original** points the asset back at it. As with **Replace source**,
analysis tied to the old file, such as a transcript, has to be run again.
