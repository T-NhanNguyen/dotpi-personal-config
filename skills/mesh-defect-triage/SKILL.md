---
name: mesh-defect-triage
description: Triage geometry defects in image-to-3D meshes by matching the user's marked view, comparing decoded geometry with the export, and locating the first affected stage. Use when debugging a suspected hole, unwanted opening, dent, tunnel, or missing surface in a generated mesh.
---

# Mesh Defect Triage

Start with the user's marked sightline. A **recess** is a dent with mesh behind it. An **opening** is a sightline into or through a region where the user expects a surface. Fixing a nearby recess does not close the opening.

Did shape sampling leave the space empty, or did mesh decoding lose the surface? Check later stages if the raw decode has the expected surface.

Stay within the requested scope. For synthesis only, summarize existing evidence and what remains unverified. Do not start diagnostics, repair, or replay without authorization for that work.

## Triage in order

1. **Reproduce the marked sightline.** Match the exact view using surrounding landmarks if needed. Keep the camera, scale, and existing Quadsphere contrast marker (for example, red and white) fixed across comparisons. Confirm where the marker is visible in the marked view and adjacent views.
2. **Check the saved artifacts.** Verify scale and orientation on the actual meshes before comparing them. Check vertex and face counts. Compare matched, untextured views to distinguish an empty decode from a nonempty decode with poor shape or topology. Do not use a broadly poor decode as the basis for a local repair.
3. **Locate the first affected stage.** Compare the export with the raw, geometry-only decode captured before surface rebuild, decimation, or texturing. If the defect is in the raw decode, it predates those steps. Otherwise, compare intermediates in pipeline order. Attribute a defect to remeshing only if its input is clean at the marked spot and its output is affected. Report the earliest observed affected stage and any missing captures. Stop only the claim or branch that needs missing or incomparable evidence.
4. **Diagnose the geometry.** Use sightlines to distinguish a through-hole from an exposed cavity or recess. Inspect exposed edges, boundary loops, and connectivity to distinguish an open boundary from a continuously lined tunnel or a missing bridge between separate closed parts. Renders alone do not establish topology; watertightness does not rule out a tunnel or missing bridge.

## Keep one-asset fixes separate

A local repair is not evidence that future generations will avoid the defect. Prefer consistent generation across objects and styles over watertightness in one case. If results differ for characters and props, document the limitation and consider settings or workflow notes specific to that asset class.

## Temporary mesh repair checklist

1. **Preserve the baseline.** Keep source files and generation and decimation settings unchanged. Work on a separate geometry-only copy without rerunning generation.
2. **Fit the smallest connecting surface.** Follow the adjacent geometry and restore the expected surface instead of hiding the marker behind another part. Avoid global remeshing, re-decimation, and unrelated edits.
3. **Join the repair to the copy.** Leave the baseline untouched for comparison.
4. **Verify the repair.**
   - Compare before and after with identical views, scale, and marker placement.
   - Cast dense rays in the marked and neighboring views. Confirm they hit the restored surface where expected, with no new gaps or obstructions to adjacent features or intended openings.
   - Check closure where expected, manifoldness, face orientation, and unintended intersections.
   - Count changed triangles and confirm that changes stay local and preserve surrounding detail.
   - If the asset needs a bake, check it on the actual repaired export in the intended workflow. Verify the export's coordinate frame, applied transforms, and face winding.
5. **Refine and repeat if any check fails.** Do not accept partial marker coverage. Keep a passing repair separate and document the defect location, edit, and validation results.

## When replaying a run

1. **Identify the baseline.** Record the code revision, hashes of inputs, checkpoints and artifacts, resolved settings and preprocessing, coordinate frame, cache identity and use, and execution device. Exact replay also needs the captured upstream state at the replay boundary; a matching seed or filename is not enough. Label mismatched or incomplete replays as different or unverified.
2. **Retain the evidence.** Save and verify the upstream state, raw decode, and outputs bracketing the suspected stage outside disposable workspaces before downstream work can fail. Label each capture by run, stage, and status; distinguish raw evidence from transformed, welded, rebuilt, or decimated derivatives. A fallback is not evidence that a failed or bypassed stage passed. Record instrumentation that changes timing, cache state, or device.
3. **Make the baseline repeatable.** Hold inputs and settings fixed on quick runs. Use a faster proxy only if it reproduces the marked hit/miss pattern on the same rays.
4. **Compare a paired replay.** Change only the authorized factor. Hold captured boundary state fixed, including identical initial noise on shared coordinates where applicable.
5. **Verify the result at full fidelity.** Use the raw mesh's detail as the quality target where appropriate. Change defaults only with separate authorization and representative results without regressions. Before automating repair, verify independent defect cases, unchanged clean inputs, and controls that should still fail.
