# Invariants: eye contact

Notation: clamp01(x) = min(1, max(0, x)); S(x) = x^2 (3 - 2x) on clamp01(x) (smoothstep);
fall(x; a, b) = 1 - S((x - a)/(b - a)), so 1 for x <= a and 0 for x >= b.
theta = sqrt(yaw^2 + pitch^2) of the gaze. eta = max(|head yaw|, |head pitch|).

- **EC-1 Range.** For all inputs, NaN and infinities included: strength in [0,1], eye[i] in [0,1], all finite.
  Any non-finite field in an observation makes its target 0, also without a face: this comes before EC-6.
- **EC-2 Target.** target = 0 if face is false, else fall(theta; a_c, b_c) * fall(eta; 15, 30) * S((quality - 0.35)/0.25).
  (a_c, b_c): Asked (18, 25), Speaking (18, 25), Listening (15, 22), Idle (15, 22).
  So target is non-increasing in theta and eta and non-decreasing in quality.
- **EC-3 Identity.** strength = 0 implies the output bytes equal the input bytes.
- **EC-4 Locality.** Every pixel outside the ROI is byte-identical for every strength. Alpha is never changed.
- **EC-5 Rate.** For consecutive steps dt = t2 - t1 ms, before the max-strength cap:
  s2 - s1 <= 0.004 dt and s1 - s2 <= 0.008 dt. dt <= 0 leaves s unchanged. dt is capped at 100 ms.
  "Consecutive" is literal: t1 is the timestamp of the step just before, even when that step went backward or repeated a
  time. So after steps at 2064 and 2062, a step at 2065 has dt = 3. The first step after turning on has no t1 and dt = 0.
  s moves toward the target and never past it.
- **EC-6 Lost tracking.** face = false for age <= 100 ms since the last seen face keeps the last target.
  After that the target is 0, so with steps at most 34 ms apart s = 0 by age 260 ms.
  Every step with face = true is a seen face, whatever its timestamp and even when its other values are non-finite. Its
  time and target replace the previous ones. A non-finite one has target 0 (EC-1), so 0 is what is then held.
  A step without a face at a time before the last seen face holds nothing: its target is 0.
- **EC-7 Displacement.** |limit_flow(v)| <= 0.45 * iris diameter, direction kept, unchanged when already within the limit;
  non-finite input gives (0, 0).
- **EC-8 Frames.** Each output frame comes from exactly one captured frame and keeps its timestamp. Output timestamps
  strictly increase. The mailbox holds at most one item and take() returns the newest put. No frame is repeated or held.
- **EC-9 Context order.** For all observations: target(Asked) = target(Speaking) >= target(Listening) = target(Idle).
  A context older than 10,000 ms reads as Idle. Asked older than 8,000 ms reads as Listening.
- **EC-10 Privacy.** The helper opens no network connection. In live mode it writes no image, landmark or gaze data to
  disk or logs. Only the offline command with an explicit `--output` writes video, and only to that path (a temporary
  file in the same folder, removed on failure, is allowed). Serialising video bytes into memory is not a disk write.
  Only the offline command may start another program, and only `ffmpeg` or `ffprobe`; live mode starts none. Handing pixels
  to the preview window or the virtual camera is not a disk write.
  One further exception: the lock, marker and file list of the compiled model cache (EC-41). They hold no picture data.
- **EC-11 Advice.** A new advice is shown only after 500 ms without interruption; a return to Ok needs 1,000 ms.
  Hence at most one change in any 500 ms window.
- **EC-12 Distance.** distance = 11.7 * focal_px / iris_px for finite positive input, else None. Strictly decreasing in iris_px.
- **EC-13 Blink.** eye[i] = strength * S((openness[i] - 0.25)/0.25); a closed eye (openness <= 0.25) gets exactly 0 at once.
- **EC-14 Off.** With enabled = false the target is 0. Turning on starts from 0. Output strength = min(s, max_strength).
  Turning on after off forgets faces
  seen before that moment, so EC-6 holds nothing across it: with no face since turning on, s = 0. Turning on while already on changes nothing. A NaN max_strength counts as 0.
  The app has only an on/off switch: neither it nor the engine sets max_strength, so max_strength is 1 and the output
  strength is s. A setting saved with the older strength slider reads as on exactly when enabled is true and its strength
  is not a finite number <= 0.
- **EC-15 Warp content.** Let s = clamp01(strength); a non-finite strength changes nothing. For each ROI pixel (x, y) with
  d = limit_flow(flow(x,y)) and g = gain clamped to [0.5, 1.5] (a non-finite gain is 1), for each colour channel:
  out(x,y) = round(clamp(B(x + s dx, y + s dy) * (1 + (g - 1) s), 0, 255)), within 1 level. B samples the ORIGINAL ROI
  bilinearly, with coordinates clamped to the ROI edges. The offset is a backward one: content moves by -s d.
  A picture, ROI, offset list or gain list whose size does not fit the others gives an error, whichever one is wrong. It
  never stops the program and leaves the picture unchanged.
- **EC-16 Geometric flow.** With c = iris centre, t = iris target, r = iris radius, d = limit_flow(c - t) and t' = c - d:
  flow(p) = d * clamp01(mask(p)) * (1 - S((|p - t'|/r - 1)/2)). So it is full inside the iris at its new place, 0 from
  3r outward, 0 where the mask is 0. A non-finite mask is 0. A wrong mask size or non-finite points give an empty vector.
  Applying it at strength 1 puts a disc drawn at c at t'. All points are in ROI pixels, from the ROI's top left corner.
  An iris diameter that is non-finite or <= 0 gives all zeros at the normal length.
- **EC-17 Any hardware.** For each provider setting (accelerated, CPU only, accelerator missing) the helper finishes a clip
  with zero crashes and the same landmarks within 1 px. On an M4: mean tracking + warp <= 12 ms, p95 <= 20 ms.
- **EC-18 No flick.** Every live frame that was processed without an error goes out with the strength EC-5 and EC-14 gave it,
  however long processing took. Slow processing may lower the frame rate; it never swaps a corrected frame for the original.
- **EC-19 Fair light check.** The too dark and backlit verdicts depend only on how far the light and dark parts of an open
  eye differ in brightness, never on how bright the skin is. Darkening only the skin changes neither verdict into a refusal.
  An eye that is closed is not judged, so a blink never reads as a dark room.
- **EC-20 Lids follow.** Moving the iris up or down by v moves the upper lid by 0.95 v and the lower lid by 0.45 v at the
  middle of the eye, fading to 0 at both corners and within 0.26 eye widths into the skin. The moved picture never folds:
  along any column, higher stays higher. The correction fades out by EC-5 and is never cut while the face is tracked.
- **EC-26 The iris keeps its shape.** Every output point p shows a mix of two layers, the still lid skin and the eyeball
  that turns behind it: colour = (1 - s) skin(p) + s eye(p), with 0 <= s <= 1. Let i be the iris offset, w the eye width,
  [0, k] the backward offset of the skin layer at p and [x, y] that of the eye layer, in the eye's own axes, y down.
  Let q = p + [x, y]. The lids do not move sideways, so U and L are the upper and lower lid line at p.x.
  - s = 0 for q.y <= U and for q.y >= L + 0.03 w. s = 1 for U + 0.03 w <= q.y <= L. Colours are mixed, never offsets.
  - The skin layer never moves sideways. Where s = 0 or s = 1, k = y. In the upper strip p.y + k lies between U and q.y, in
    the lower one between q.y and L + 0.03 w, and it is that lid edge itself once |i.x| >= 0.03 w.
  - For p at least 0.175 w from the corner the iris moves towards and max(0.175 w, 2 |i.x|), but no more than 0.5 w, from
    the corner it leaves: x = i.x. So a visible iris that moves sideways stays the same shape up to the lids.
  - Nothing folds: along any row with i.y = 0 and |i.x| <= 0.25 w, for p between the two corners, p further right means
    q further right, the strips included, so neither corner shows twice.
  - i = [0, 0] moves nothing: x = y = k = 0.
- **EC-21 Steady offset.** `Steady` holds one eye's iris offset o, in eye widths. With raw value r at time t and the last
  step at t', it returns o' + (r - o') s where 0 <= s <= 1, so the result always lies on the segment from o' to r.
  s = 1 - e^(-(t - t') / tau), tau = 150 ms when |r - o'| <= 0.03 and 12 ms when |r - o'| >= 0.07, in between it only falls.
  So small shake is calmed and a real eye movement passes: after a jump of 0.10 at least 90% has passed within 34 ms.
  The first step, a step after `reset`, a step more than 200 ms late and a step back in time all return r. A repeated
  time returns o'. If r has a NaN or an infinity the result is [0, 0] and the next step is a first step.
- **EC-22 Lens setup.** `LensSetup` returns Looking until 3000 ms after its first step. The step at or after 3000 ms ends it.
  Only usable samples count: every number finite, each eye offset at most 0.12 long, gaze at most 15 degrees long. It ends
  Failed with fewer than 24 usable samples, or if for either eye the median distance of the samples from their
  middle is over 0.03. Otherwise it ends Done with the median of each of the six numbers on its own (the upper one of the
  two middle values for an even count). So the result lies within the range of the samples, and fewer than half wrong
  samples cannot push it out of the range of the right ones.
- **EC-23 Setup takes away only what was learned.** With a learned value L the engine uses r - L[eye] as the raw offset and
  gaze - L.gaze as the gaze. Looking exactly as in the setup asks for no change. An unusable L acts as all zeros.
- **EC-24 Head turn.** `trained_head_pose(p)` takes seven picture points: corners a, b of the eye at the left of the picture,
  corners c, d of the other eye, nose tip n, left face edge l, right face edge r. With E = mid(c, d) - mid(a, b), D = |E|,
  u = E / D and v = u turned a quarter so that v points down the face, A = (n - l).u, B = (r - n).u, it returns
  yaw = clamp(38.86 (A - B) / max(A + B, 1e-6), -45, 45) and pitch = clamp(33.20 ((n - mid(l, r)).v / D - 0.4263), -35, 35).
  So moving, scaling or rolling the whole face changes neither, and mirroring the picture (x to -x, with left and right
  points swapped) negates yaw and keeps pitch. If D < 1e-3 or any number is not finite the result is [0, 0].
  The model gets (yaw, pitch) for an eye that is not mirrored and (-yaw, pitch) for one that is.
- **EC-25 One correction for both eyes.** `shared_offset(o, a, open)` takes each eye's offset o[i] in that eye's own axes and
  the angle a[i] of those axes in the picture. With R(t) the turn by t radians and S the eyes that are open and have finite
  numbers, m = mean over S of R(a[i]) o[i], and each eye gets R(-a[i]) m. So in the picture both eyes always move by the same
  amount, equal offsets with equal angles come back unchanged, and an opposite error in the two eyes cancels. A closed eye
  never changes the result. If S is empty each finite o[i] comes back as it is, and a non-finite one as [0, 0]. A non-finite
  angle counts as 0. The engine applies EC-23 first, then EC-25, then EC-21.

## Drawing model (EC-27 to EC-37)

With a drawing model loaded (`models/eye_draw.onnx`, or `eye_draw_light.onnx` as EC-40 says) the engine draws both eyes, in one model call with row i for eye i (N = 2, because
the network mixes the two rows), and does not warp. EC-1 to EC-6, EC-9 to EC-12, EC-14,
EC-18 and EC-19 still hold, with EC-2, EC-6 and EC-14 changed as EC-37 says. EC-15, EC-16, EC-20, EC-21, EC-25, EC-26 and the offset part of EC-23 are about the warp and do
not apply. The per eye fade of EC-13 does not reach a drawn eye: EC-30 decides which eye is closed.
If `eye_warp.onnx` is also there it only supplies the gaze of EC-2 (less the learned gaze of EC-23). It runs beside the
drawing model, so the policy at a processed frame at time t uses its answer for the processed frame before, at t', if that
frame had a face, the answer was good, and 0 < t - t' <= 200. Otherwise the gaze comes from the landmarks, as it always
does without `eye_warp.onnx`. A failure of `eye_warp.onnx` here does not fail the frame.
With no drawing model loaded nothing differs from before.

Notation: a picture is W by H pixels of RGBA bytes, and integer coordinates are pixel centres. A crop is 192 by 96.
Planes are stored as [channel][row][column]. S, clamp01 as above. rhe(x) rounds to the nearest integer, ties to even;
round(x) rounds ties away from zero. Eye 0 is the person's left eye (inner corner 362, outer 263, not mirrored), eye 1 the
right one (inner 133, outer 33, mirrored).

- **EC-27 Crop and mirroring** (`DrawCrop`). For finite corners I (inner), O (outer): d = |O - I|, x = (O - I)/d; if
  d < 1e-3 then d = 1 and x = (1, 0). y = (-x.y, x.x), or (x.y, -x.x) if mirrored; if y.y < 0 then y = -y.
  center c = (I + O)/2 - 0.05 d y, scale s = 2.2 d / 192. to_picture(u, v) = c + s ((u - 96) x + (v - 48) y), and
  to_crop is its inverse: |to_crop(to_picture(q)) - q| is 0 up to rounding. |x| = |y| = 1, x . y = 0.
  A corner that is not finite gives None. Mirroring law: with M(p) = (-p.x, p.y) and d >= 1e-3,
  new(M I, M O, not m).to_crop(M p) = new(I, O, m).to_crop(p).
- **EC-28 What the model sees** (`draw_input`). The value at channel k, row v, column u is
  round(clamp(B_k(to_picture(u, v)), 0, 255)) / 255. If s < 1, B is cubic convolution with a = -0.75 over the 4 by 4
  pixels around the point, pixel indices clamped to the picture. Otherwise B is bilinear with the point clamped to the
  picture. The result has 3 * 96 * 192 values. It is None if W or H is 0 or the buffer is not W * H * 4 bytes.
- **EC-29 Lids, head and strength.** ear(I, O, pairs) = mean_j |a_j - b_j| / (max(|I - O|, 1e-3) (1 + 1e-5 * 2.2/192)),
  or 0 if that or |I - O| is not finite (so a corner that is not finite gives 0); the pairs are (385,380), (386,374), (387,373) for eye 0 and (158,153), (159,145), (160,144)
  for eye 1. The head pose given to eye i is (yaw, pitch), with yaw negated for a mirrored eye. Both eyes are run with the
  same model strength, the policy strength sigma of EC-37. An eye that is edited gets its whole mask (times the gain of
  EC-30): there is no partly blended eye.
- **EC-30 One gate for both eyes** (`closed_limit`, `closed_eyes`, `shared_gate`). Inputs ear_i, mu_i (for eye i; EC-31
  says what is passed) and an optional memory M of the steps before (closed_i, edits_i, pair, level_i, and the fields of EC-36). The
  default M has closed, edits and pair false and level_i = 0.2. Below, j is the other eye.
  Limit: l(v) = clamp(0.35 v, 0.06, 0.13) and l_i = l(level_i), with level_i = 0.2 when there is no M.
  Without M, or if not M.closed_i: c_i = not (ear_i >= l_i). If M.closed_i: c_i = not (ear_i >= l_i + 0.01), except that
  c_i is false if M.closed_for_i >= 30 and over_i >= 14, where over_i counts the frames in a row, this one included, with
  M.closed_i, M.closed_for_i >= 30 and ear_i >= l_i (default 0, back to 0 in any other frame).
  closed_for_i counts the frames in a row eye i has been judged closed (closed_i below), at most 255, default 0.
  closed_i = c_i, except: if exactly one of c_0, c_1 holds and ear_k < 2 l_k (or ear_k is NaN) for both k, both are closed.
  edits_i = mu_i >= 0.03; with M: mu_i >= 0.025 if M.edits_i, else mu_i >= 0.035.
  pair = (mu_0 + mu_1)/2 >= 0.08; with M: >= 0.07 if M.pair, else >= 0.09.
  empty_i = not (mu_i >= 0.005). w = 1 if mu_1 <= mu_0 else 0, t = 1 - w.
  M then takes closed, edits and pair of this step. For each eye with a finite ear_i, level_i += (ear_i - level_i) k_i:
  k_i = 1/60 if the eye is not closed; k_i = 1/10 if it is closed, M.closed_for_i >= 30 (before this step) and
  ear_i >= 0.06; else 0. Then closed_for_i = closed_for_i + 1 if closed_i, else 0. closed_i itself uses the level from
  before this update. The result, first match wins:
  1. some eye closed: closed eyes Keep, the other Edit(1).
  2. edits_0 and edits_1 both false: both Keep if exactly one eye is empty, else both Edit(1).
  3. edits_0 != edits_1 and not pair: both Keep.
  4. mu_w < 0.5 mu_t: both Keep if empty_w, else eye w Edit(min(mu_t / mu_w, 6)) and eye t Edit(1).
  5. both Edit(1).
  Hence a closing eye (ear_i < l_i) is Keep in the same step whatever M says, and l_i always lies in [0.06, 0.13]:
  ear_i < 0.06 is always closed, and ear_i >= 0.14 is closed only together with the other eye (the except clause).
  30 frames is one second at 30 frames a second, over twice a normal blink (0.1 to 0.4 s), so the
  frames of a blink that are judged closed never change a level (half open ones judged open move it as any open frame). Two open eyes that are alike and hold still at an opening in [0.06, 0.13], judged closed, are judged open
  again within 2 seconds at that frame rate, whatever level up to 0.6 was learned before. An eye below 0.06 stays closed for as
  long as it stays there, and its level does not move. An eye held shut that measures 0.06 or more cannot be told from
  a narrow open one: it is judged open the same way. Noise does not flicker: with ear_i = x + e, e independent and uniform
  in [-0.004, 0.004], x = 0.06 or the limit of a settled eye, there are at most 2 switches in 600 frames in at least 95 %
  of runs.
- **EC-31 Putting both together** (`compose_drawn`). Inputs include the strength sigma the model was given. If the buffer
  is not W * H * 4 bytes, an input or a colour plane set is not 3 * 18432 long, a mask is not 18432 long, or any model
  output value is NaN or infinite, the result is an error, the picture is byte-identical and M is unchanged. Otherwise, if
  not (sigma > 0), the result is Ok(false), the picture is byte-identical and M is unchanged. Otherwise masks are clamped
  to [0, 1] and mu_i = `mask_mean`(mask_i) / min(sigma, 1), because the model's mask grows in step with its strength.
  `mask_mean` may differ from the exact mean by at most 2e-4 (single precision sum).
  closed = `closed_eyes`(ear, M) is taken first, then EC-30 gives the gates and updates M, then, if there is an M,
  `look_again`(closed, mu, gates) of EC-36 runs on it. Keep leaves that eye alone. Edit(g) with g != 1 replaces the mask
  by clamp01(g m), and where that is 0 the colour by the input's. Then each edited eye is pasted by EC-32 with share 1,
  eye 0 first. Ok(true) exactly when a byte changed. Only this frame's picture and answers are used: drawn pictures are
  never averaged over time.
- **EC-32 Paste and untouched pixels** (`paste_drawn`). f = min(share, 1), so a share of +infinity counts as 1. Nothing changes if share <= 0 or is NaN, or the
  sizes are wrong, or a value is not finite. For a picture pixel p with q = to_crop(p): m(q) is the bilinear mask with
  every value outside the 192 by 96 grid equal to 0. If m(q) < 1e-3, p is byte-identical. Otherwise w = min(m(q), 1) f,
  L = rhe(clamp(255 rgb, 0, 255)) per crop value, T = round(clamp(C(q), 0, 255)) with C the cubic convolution of L
  (a = -0.75, indices clamped to the crop). q is used as computed: neither here nor in EC-28 is a sample position
  rounded to a grid. The arithmetic is single precision, so where 255 rgb is within one single precision step of a half,
  either neighbouring level is right for L. Then each of R, G, B becomes rhe(w T + (1 - w) old). Alpha never changes.
  So every pixel outside the crop's rectangle grown by one crop pixel, and every pixel of an all-zero mask, is
  byte-identical, and every changed channel lies between old and T.
- **EC-33 Steady inputs.** follow_weight(m) = 1 if not (m < 1), else 0.2 + 0.8 S((m - 0.25)/0.75). With held value h from
  the last step at t', a step at t with raw value r returns r on the first step, after `reset`, if t <= t' or t - t' > 200;
  otherwise h + k (r - h). The result is held.
  `CornerSteady`: r = [inner, outer], d = |r.outer - r.inner|, k = follow_weight(max_c |h_c - r_c| / (0.02 d)). So each
  corner of the result is within 0.02 d of the raw one, and a movement of 0.02 d or more shows exactly in the same frame.
  A corner that is not finite returns r as given and forgets h.
  `PoseSteady`: r = [yaw, pitch], k = follow_weight(max_c |r_c - h_c| / 4). So the result is within 4 degrees of r, and a
  change of 4 degrees or more shows at once. A value that is not finite returns [0, 0] and forgets h.
  The crop, and the paste back, use the same held corners, so holding them never moves picture content.
- **EC-34 Off is off.** If the policy strength is 0, there is no face, or the frame failed, the drawing model is not run,
  the frame is byte-identical and all steadiness and gate memory is forgotten (M returns to its default, so level_i = 0.2,
  no nudge, all counters of EC-36 are 0 and no look is pending). Memory is also forgotten after more than 200 ms or a step back in time. A model error or a non-finite answer leaves the frame byte-identical and counts as a
  failure.
- **EC-35 Head pose for drawing** (`fitted_head_pose`). The 33 points, weights w_i and standard face c_i are the table in
  `face_pose.rs`. With h = 2 tan(31.5 degrees) and a = h W / H: f_i = ((x_i/W - 0.5) a, (0.5 - y_i/H) h, z_i a / W),
  z0 = weighted mean of f_i.z. fit(q) is the weighted least squares similarity (rotation R with det 1, size factor k,
  shift) taking c onto q. k1 = k of fit(f_i with z negated). placed(k): Z = (f.z - z0 + 1)/k, point = (f.x Z, f.y Z, -Z).
  k2 = k of fit(placed(k1)); R = rotation of fit(placed(k1 k2)).
  pitch = atan2(R21, R22), yaw = atan2(-R20, hypot(R00, R10)), in degrees, positive yaw toward picture right and positive
  pitch chin down. W or H 0, a value that is not finite, or k1 <= 1e-9 or k1 k2 <= 1e-9 give [0, 0].
  Adding one constant to every z changes nothing. Mirroring the points (x to W - x, with left and right mesh points
  swapped) negates yaw and keeps pitch.
- **EC-36 A second look** (`CROP_NUDGES`, `DrawCrop::nudged`, `other_nudges`, `faint_eye`, `Look`,
  `DrawGate::crop_nudges`, `DrawGate::look_again`, `draw_eyes`). nudged(b) moves c by b d y and changes nothing else. The
  nudges are b = [0, 0.06, -0.06]. M holds for each eye the index n_i in that list (default 0), counters wait_i, failed_i
  and faint_i (default 0), and at most one pending look (eye k, index m, value v) (default none).
  other_nudges(n) = [(n+1) mod 3, (n+2) mod 3]. crop_nudges() is [n_0, n_1], with m in place of n_k if a look is pending.
  `draw_eyes` crops eye i at nudge b[crop_nudges()[i]] from the held corners (b[0] without M) and runs the model exactly
  once for the frame, so no eye is run twice. Whatever crop was used, its answer is the one EC-31 gates and pastes.
  faint_eye(closed, mu) = w of EC-30 if neither eye is closed, mu_t >= 0.2 and mu_w < 0.5 mu_t, else none.
  look_again(closed, mu, gates), once a frame. The pending look, if any, is taken out of M (call it L).
  1. If some eye is closed: wait and failed become 0 for both eyes. L is dropped without counting, faint is unchanged and
     nothing more happens.
  2. For each eye: wait_i = max(wait_i - 1, 0), and if mu_i >= 0.03 and mu_i >= 0.5 mu_j then failed_i = wait_i = 0.
  3. If L = (k, m, v) exists (this frame was cropped with it): if mu_k > v and mu_k >= 0.03 then n_k = m and failed_k = 0,
     else failed_k += 1 (at most 255) and wait_k = min(2^(failed_k - 1), 15). Nothing more happens: faint is unchanged and
     no look is asked for in this frame.
  4. Otherwise, with w = 1 if mu_1 <= mu_0 else 0 and t the other eye: faint_w += 1 (at most 255) if
     faint_eye(closed, mu) = w, else faint_w = 0; faint_t = 0. untouched means that for both eyes the gate is Keep or
     not (mu_i >= 0.005). If wait_w = 0 and (untouched or faint_w >= 4), the pending look becomes
     (w, other_nudges(n_w)[failed_w mod 2], mu_w).
  So a look is one frame at another crop, taken in the frame after the one that asks. It is asked for only when the frame
  would show nothing anyway, or after one eye has been faint for 4 frames. When the f-th failed look in a row
  is judged in frame F, the next one for that eye is asked for in frame F + min(2^(f-1), 15) at the earliest, unless
  step 1 or 2 starts the count over.
- **EC-37 Off or full** (`Policy::set_two_state`, only with a drawing model). The engine turns two state on exactly when
  the drawing model loaded. Without it EC-2, EC-6 and EC-14 are unchanged. With it the policy holds a switch: a state on
  (default false) and a time since (default none). Let g be the target of EC-2 and EC-6 (0 while not enabled).
  - The switch is put back to off with no since, in the same step, if the policy is not enabled, or if the observation has
    no face and there is no last seen face, or t is before it, or t is more than 100 ms after it. Turning on after off and
    a change of the two state setting also put it back.
  - Otherwise: the step asks for the other state if the switch is off and g >= 0.8, or on and g <= 0.2. If it does not,
    since = none. If it does, since keeps its value if it has one not after t, else becomes t; and if t - since >= 100 the
    switch flips and since = none. So 0.2 < g < 0.8 never changes the state.
  - The policy strength s then moves toward 1 if the switch is on and toward 0 if off, at the rates of EC-5. So s rests
    only at 0 or 1, and there is no jump to or from either.
  - Output strength sigma = s if max_strength > 0, else 0. The engine never sets max_strength (EC-14), so sigma = s.
  Setting the two state value it already has changes nothing.

## Switching off in the app (EC-38)

- **EC-38 Fade, then stop** (`EyeContact.configure`, `switchOff`, `switchBackOn`, `stop`). Let T be the time the person
  switches eye contact off, with an engine running and the phase running or paused, and F = 250 ms.
  - At T the app sends `set` with `enabled: false` and shows the phase off. It sends no `stop` before T + F unless one of
    the events below happens, and sends `stop` at T + F if the switch has stayed off.
  - If the switch goes on at t < T + F with the same camera, the app sends `set` with `enabled: true`, sends no `stop`
    for this T and shows the phase of before T again. The same camera is the one the running engine was asked for
    when it started (empty for the default) or the one it is using: default, then that very camera picked by name, is the
    same. Asked by name, then the default, is another camera, even if the default would use the same one.
  - A quit, a closed or lost window, an engine error or an engine exit at t in [T, T + F) stops the engine at t. No
    restart follows while the switch is off.
  - If it goes on with another camera at t < T + F, the old engine stops at t and one new engine starts when it is gone.
  - `stop` is called by itself only inside the class; the app always goes through `configure`.
  - In every other state, and for every other caller, off stops the engine at once. A stopped engine that does not exit
    is killed 1.5 s after `stop`.

## Move suggestion in the app (EC-39)

- **EC-39 Move suggestion** (`EyeContact.observeGaze`, `dismissSuggestion`, `clearSuggestion`). A status line is an
  "away" line when reading is on, its advice is ok, its gaze is two finite numbers with hypot strictly greater than 12,
  and the conversation state at that moment is asked or speaking. Every other accepted status line (advice ok or a known
  advice) ends the spell. A `starting` line is not an accepted status line: it neither ends nor extends a spell.
  - A spell is a run of away lines in which neighbours are at most 1200 ms apart. A larger gap starts a new spell at the
    later line. A new spell after a gap does not take back a suggestion already shown, and does not undo a dismissal.
  - suggestMove becomes true at the first away line that is at least 1500 ms after the first line of its spell, unless
    dismissed.
  - `dismissSuggestion` sets suggestMove false at once and keeps it false until the spell is ended by a line that is not
    away, or by any clearing event below. After that it may be shown again under the same rule.
  - Clearing events (suggestMove false, spell forgotten, dismissal forgotten): `setReading(false)`, the conversation
    state leaving asked and speaking, the waiting or viewer_unknown status, the virtual camera being unavailable,
    switching off, the engine failing, and `stop`. Waiting and viewer_unknown count only with the virtual camera, as a
    preview has no viewer. When asked or speaking ends by the passing of time, clearing may come up to 200 ms late.
  - While the switch-off fade runs, status lines change nothing.
  - `publish` is called only when some published value really changes. A new camera list counts as a change even if
    its content is equal.

## Which drawing model draws (EC-40)

- **EC-40 Light on the processor** (`DrawModel`). Let R be the provider on which the drawing model really ends up
  running after all fallbacks.
  - If R is the processor and `eye_draw_light.onnx` is present and loads, the session draws with the light model.
    Otherwise it draws with `eye_draw.onnx`.
  - If the light file is missing or broken and `eye_draw.onnx` loads, the session uses `eye_draw.onnx` and says so once
    in the log. It never fails because of the light file.
  - The model is chosen once per session and never changes in the middle of it, unless the graphics provider fails while
    running and the session falls back to the processor there: from that point the light model is used.
  - Every other rule (EC-27 to EC-37) holds for both models alike. `CUE_EYE_PROVIDER=cpu` counts as the processor.
  - In the default mode, a face, mesh, warp or drawing model whose graphics session fails while running moves to the
    processor for that frame and all after it, and the log says so once for each model. The frame is not lost.
  - With `CUE_EYE_PROVIDER=accelerated` nothing moves to the processor, and a start with `eye_draw_light.onnx` but without
    `eye_draw.onnx` is an error.
  - The log and `--bench` name the drawing model's file and provider. Only a model that draws is kept in memory.

## The compiled model cache (EC-41)

- **EC-41 A cache that cannot keep the engine down** (`coreml_cache::Cache`, macOS). Let C be the folder
  `$HOME/Library/Caches/cue-eye/coreml` and S any state of it.
  - For every S, at most one start ends in a crash because of S: the start after it finds the marker.
  - CoreML is given a stored compiled model only when no marker is there and the folders, file names and file bytes
    under `data` equal the list written after the last load that worked. A missing, added, changed, truncated or resized
    entry, or a link, makes them unequal.
  - A cache that does not pass is removed and built again. The marker is put down before CoreML touches `data` and
    removed after the first run that worked.
  - If the cache cannot be locked, cleared or written (no `HOME`, folder not writable, disk full, another engine holding
    it for 3 s) the session compiles without it; if CoreML then fails, it draws on the processor (EC-40).
  - One engine at a time holds C, from the check to the first run. The system releases the hold when a process ends.
  - Nothing outside C is removed, and no link is followed. `cue-eye` or `coreml` being a link means no cache.
  - After a load that worked, the folders of other models in C (16 hex digits) are removed.

