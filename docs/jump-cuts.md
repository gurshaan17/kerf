# Smooth jump cuts

A jump cut is a cut between two pieces of one continuous take, such as a
talking head with a pause or a stumble removed. The background stays put while
the speaker snaps to a slightly different pose. Choose **Smooth jump cuts** in
the timeline toolbar (the blend icon next to Auto cut) to find these cuts and
hide them. The button is enabled
when the timeline has at least one cut between two pieces of the same source.

## Detect and review

Kerf checks every cut on a visible video track where both sides are
normal-speed pieces of the same ready video, the pieces touch on the timeline,
and the cut skips no more than 30 seconds of source. Plain splits, cuts across a
detected scene change, and retimed clips are skipped. For each cut, Kerf
decodes the last frame before the cut and the first frame after it, and compares
them on the device. No footage leaves the machine.

A cut counts as a jump cut when both frames come from the same shot (they still
match well after alignment), the cut is visible (they differ as cut), and the
subject moved by less than about 14% of the frame. Other same-source cuts are
listed under **other cuts left alone**, labelled _Different shot_,
_Already smooth_ or _Large change in framing_. One run checks up to 120 cuts.

Each detected cut shows its timecode, how far the subject moved, and a looping
preview of the frames on either side with the chosen treatment. **Original**
shows the untreated cut for comparison. Choose a treatment for each cut or
use **Treatment for all**:

- **Zoom** punches in on the incoming clip, centred on the area that changed
  across the cut. Consecutive zooms alternate. When the outgoing clip was just
  punched in, the next cut steps back out to the original framing, so a run of
  cuts never keeps getting tighter. The zoom point stays inside the frame, so a
  clip that filled the frame still fills it. Existing position and scale
  keyframes, such as a reframe crop, are scaled with the zoom.
- **Morph** places a still of the outgoing frame on a **Jump cut blends** track
  directly above the footage. The still fades out over the incoming clip while
  it slides and scales the subject onto its new pose.
- **Crossfade** uses the same still and fade, without the movement.
- **Leave as is** skips the cut.

**Zoom amount** (4–30%, default 12%) and **Blend length** (2–24 frames,
default 6) apply to every chosen cut. Nothing on the timeline changes during
detection or review.

## Apply

**Apply** adds every chosen treatment as one edit, labelled _Smooth jump cuts_.
A single undo removes all of them. Zooms are ordinary clip transforms, and blend
stills are ordinary image clips, so you can refine them in the Inspector or
remove them afterwards. Blend stills are saved as PNG files under the project's
`generated/jump-cuts` folder and added to Footage. Undo removes the clips but
keeps those images in Footage.

The blend track sits right above the source footage. Titles and captions on
higher tracks are not covered. If the timeline or source changes after
detection, Kerf refuses to apply and asks you to detect again. Unlock the source
track, and any existing blend track, before applying.

## Limits

Morph uses one movement for the whole frame, measured around the subject. It
does not interpolate each pixel. Large gestures, turning heads, and moving
cameras can show ghosting, so preview those cuts or use a zoom. Detection
compares one frame on each side of the cut. A brief flash or motion blur right
at the cut can make a jump look like a new shot.

## Verification

`packages/engine/src/jump-cuts.test.ts` measures detection on 84 generated
talking-head pairs. There are 24 jump cuts, where the speaker moves 1.5–7.5
pixels in a 96×54 frame with lighting and noise changes. There are 60
non-jump cuts: identical poses, different rooms, and a second camera angle of
the same room. The current detector scores precision 1.0 and recall 1.0 on
these pairs, and the test fails below 0.9. Mean subject-movement error is
under 1.5 thumbnail pixels. The unit tests also cover alternating zooms, zoom
math with reframe keyframes, blend-track placement, and one-step undo. The
desktop test `test/e2e/jump-cuts.spec.ts` builds a three-piece cut of a
generated take, checks detection and previews, applies a morph and a zoom, and
undoes them in one step.

The generated pairs are cleaner than real footage. Precision and recall on real
talking-head edits, and whether reviewers prefer the treated cut for at least
70% of cuts, still need to be measured with people.
