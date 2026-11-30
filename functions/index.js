/**
 * Server-side logic for the SYSS Physics learning platform.
 * Answer keys never reach a student's browser before they are allowed to see them:
 * marking happens here, using the teacher-only `answerKeys` collection.
 */
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const { setGlobalOptions } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const { getStorage } = require("firebase-admin/storage");

initializeApp();
const db = getFirestore();
setGlobalOptions({ region: "asia-east2", maxInstances: 10 });

const SCHOOL_DOMAINS = ["@syss.edu.hk", "@singyin.edu.hk"];   // students, staff
const MAX_PRACTICE = 20;

function requireSchoolUser(request) {
  const t = request.auth && request.auth.token;
  const email = t && t.email ? t.email.toLowerCase() : "";
  if (!t || !t.email_verified || !SCHOOL_DOMAINS.some((d) => email.endsWith(d))) {
    throw new HttpsError("permission-denied", "Please sign in with your school Google account.");
  }
  return { uid: request.auth.uid, email, name: t.name || email };
}

async function isTeacher(email) {
  return (await db.doc(`teachers/${email}`).get()).exists;
}

/** Only teachers and students who are on at least one class list may use the platform. */
async function requireMember(request) {
  const user = requireSchoolUser(request);
  if ((await db.doc(`members/${user.email}`).get()).exists) return user;
  if (await isTeacher(user.email)) { user.isTeacher = true; return user; }
  throw new HttpsError("permission-denied", "This site is for SYSS Physics students. Ask your physics teacher to add you to a class.");
}

// ------------------------------------------------------------------ rate limits
/**
 * Per-student limits for reasonable use (teachers are not limited). Each action has a short window and a daily cap
 * (Hong Kong day). A student working normally never meets them; they stop scripts, stuck reload loops and
 * button-mashing from running up Firestore and Cloud Functions usage. Counts live in `rateLimits/{uid}`.
 */
const RATE_LIMITS = {
  start:       { what: "practice sets started", perWindow: 20, windowMin: 10, perDay: 150 },
  submit:      { what: "sets submitted",        perWindow: 20, windowMin: 10, perDay: 150 },
  review:      { what: "result reviews opened", perWindow: 60, windowMin: 10, perDay: 600 },
  leaderboard: { what: "leaderboard views",     perWindow: 60, windowMin: 10, perDay: 600 },
  explain:     { what: "Explain cards marked",  perWindow: 20, windowMin: 10, perDay: 100 },
  feedback:    { what: "feedback messages",     perWindow: 30, windowMin: 10, perDay: 150 },
  progress:    { what: "progress summaries",    perWindow: 30, windowMin: 10, perDay: 300 },
  like:        { what: "likes",                 perWindow: 60, windowMin: 10, perDay: 400 },
};
async function rateLimit(user, action, now = Date.now()) {
  if (user.isTeacher) return;
  const L = RATE_LIMITS[action];
  const ref = db.doc(`rateLimits/${user.uid}`);
  const day = dayKey(now), winMs = L.windowMin * 60000;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const cur = (snap.exists && snap.get(action)) || {};
    const w = cur.winStart && now - cur.winStart < winMs ? { winStart: cur.winStart, win: cur.win || 0 } : { winStart: now, win: 0 };
    const d = cur.day === day ? cur.dayCount || 0 : 0;
    if (d >= L.perDay) {
      throw new HttpsError("resource-exhausted", `You've reached today's limit (${L.perDay} ${L.what}). It resets at midnight — well done for working so hard!`);
    }
    if (w.win >= L.perWindow) {
      const mins = Math.max(1, Math.ceil((w.winStart + winMs - now) / 60000));
      throw new HttpsError("resource-exhausted", `Slow down a little — that's ${L.perWindow} ${L.what} in ${L.windowMin} minutes. Please try again in ${mins} minute${mins > 1 ? "s" : ""}.`);
    }
    tx.set(ref, { email: user.email, [action]: { winStart: w.winStart, win: w.win + 1, day, dayCount: d + 1 } }, { merge: true });
  });
}

const cleanEmails = (list) => [...new Set((list || []).map((e) => String(e).trim().toLowerCase()).filter(Boolean))];

/** Keep `members/{email}` (the access list) in step with every class's student list. */
exports.syncMembers = onDocumentWritten("classes/{classId}", async (event) => {
  const classId = event.params.classId;
  const before = new Set(cleanEmails(event.data && event.data.before && event.data.before.exists ? event.data.before.data().studentEmails : []));
  const after = new Set(cleanEmails(event.data && event.data.after && event.data.after.exists ? event.data.after.data().studentEmails : []));
  for (const email of after) {
    if (!before.has(email)) {
      await db.doc(`members/${email}`).set({ classIds: FieldValue.arrayUnion(classId), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    }
  }
  for (const email of before) {
    if (after.has(email)) continue;
    const ref = db.doc(`members/${email}`);
    const snap = await ref.get();
    const left = (snap.exists ? snap.get("classIds") || [] : []).filter((c) => c !== classId);
    if (left.length) await ref.set({ classIds: left, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    else if (snap.exists) await ref.delete();
  }
});

/** Teachers: rebuild the whole access list from the class lists (e.g. after a big change). */
exports.rebuildMembers = onCall(async (request) => {
  const user = requireSchoolUser(request);
  if (!(await isTeacher(user.email))) throw new HttpsError("permission-denied", "Teachers only.");
  const want = new Map();
  (await db.collection("classes").get()).forEach((c) => cleanEmails(c.get("studentEmails")).forEach((e) => {
    if (!want.has(e)) want.set(e, []);
    want.get(e).push(c.id);
  }));
  const existing = await db.collection("members").get();
  let removed = 0;
  for (const m of existing.docs) if (!want.has(m.id)) { await m.ref.delete(); removed++; }
  for (const [email, classIds] of want) await db.doc(`members/${email}`).set({ classIds, updatedAt: FieldValue.serverTimestamp() });
  return { members: want.size, removed };
});

/** Question ids in assignments that are still open for this student (kept out of practice). */
async function openAssignmentQuestionIds(email) {
  const classes = await db.collection("classes").where("studentEmails", "array-contains", email).get();
  const now = Timestamp.now();
  const ids = new Set();
  for (const c of classes.docs) {
    const open = await c.ref.collection("assignments").where("dueAt", ">", now).get();
    open.forEach((a) => (a.get("questionIds") || []).forEach((q) => ids.add(q)));
  }
  return ids;
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Answer keys and worked solutions (both teacher-only in Firestore). */
async function loadKeys(questionIds) {
  const refs = questionIds.map((id) => db.doc(`answerKeys/${id}`));
  const snaps = refs.length ? await db.getAll(...refs) : [];
  const answers = {}, solutions = {};
  snaps.forEach((s) => {
    if (!s.exists) return;
    answers[s.id] = s.get("answer");
    if (s.get("solution")) solutions[s.id] = s.get("solution");
  });
  return { answers, solutions };
}

/**
 * May students see an assignment's answers and solutions now?
 *   reveal "after_submit" (default) | "after_due" | "manual"; a teacher can also release early (released: true).
 */
function canReveal(a, now = Date.now()) {
  if (a.get("released") === true) return true;
  const mode = a.get("reveal") || "after_submit";
  if (mode === "manual") return false;
  if (mode === "after_due") {
    const due = a.get("dueAt");
    return !due || due.toMillis() <= now;
  }
  return true;
}

function mark(questionIds, responses, answers) {
  const correct = {};
  let score = 0;
  for (const id of questionIds) {
    const ok = !!responses[id] && responses[id] === answers[id];
    correct[id] = ok;
    if (ok) score++;
  }
  return { correct, score, total: questionIds.length };
}

function cleanResponses(questionIds, raw) {
  const out = {};
  const allowed = new Set(questionIds);
  for (const [k, v] of Object.entries(raw || {})) {
    if (allowed.has(k) && typeof v === "string" && /^[A-H]$/.test(v)) out[k] = v;
  }
  return out;
}

// ------------------------------------------------------------------ chapters per form
/**
 * F3 students only learn these chapters in F3 (and not all go on to take Physics), so Practise and Redo my mistakes
 * only use questions tagged with nothing but these chapters. Teachers and other forms are not limited; assignments are
 * not affected. The same list is in js/forms.js (FORM_CHAPTERS) — change both together (a test checks they match).
 */
const FORM_CHAPTERS = { F3: ["1", "2", "17", "18", "19"] };
async function chapterLimit(user) {
  if (user.isTeacher || (await isTeacher(user.email))) return null;
  const info = await studentForm(user.email);
  return info && FORM_CHAPTERS[info.form] ? { form: info.form, chapters: new Set(FORM_CHAPTERS[info.form]) } : null;
}
const withinLimit = (limit, chapters) => !limit || ((chapters || []).length > 0 && chapters.every((c) => limit.chapters.has(String(c))));
const limitMessage = (limit) => `${limit.form} practice covers Ch ${[...limit.chapters].join(", ")} only.`;

/** Like counts per question: meta/likes.data = JSON {qid: n} (one text field, like meta/questionIndex). */
async function likeCounts() {
  const d = await db.doc("meta/likes").get();
  if (!d.exists || typeof d.get("data") !== "string") return {};
  try { return JSON.parse(d.get("data")) || {}; } catch (e) { return {}; }
}

/** Start a practice set: random questions, optionally limited to one textbook chapter / topic / subtopic / skill,
 *  and to questions with at least `minLikes` likes from students. */
exports.startPractice = onCall(async (request) => {
  const user = await requireMember(request);
  await rateLimit(user, "start");
  const { topic, subtopic, chapter, skill } = request.data || {};
  const count = Math.max(1, Math.min(MAX_PRACTICE, parseInt((request.data || {}).count, 10) || 10));
  const minLikes = Math.max(0, Math.min(1000, parseInt((request.data || {}).minLikes, 10) || 0));

  // One read: meta/questionIndex lists every question's book/chapters/subtopics (written by the Admin import).
  // Older data without the index falls back to reading the question documents.
  let entries;
  const idx = await db.doc("meta/questionIndex").get();
  let ix = null;
  if (idx.exists && typeof idx.get("data") === "string") { try { ix = JSON.parse(idx.get("data")); } catch (e) { ix = null; } }
  else if (idx.exists && idx.get("questions")) ix = idx.get("questions");   // older imports
  if (ix) {
    entries = Object.entries(ix).map(([id, v]) => ({ id, topic: v.t, chapters: v.c || [], subtopics: v.s || [], skills: v.k || [] }));
  } else {
    const snap = await db.collection("questions").where("active", "==", true).select("topic", "subtopics", "chapters", "skills").get();
    entries = snap.docs.map((d) => ({ id: d.id, topic: d.get("topic"), chapters: d.get("chapters") || [], subtopics: d.get("subtopics") || [], skills: d.get("skills") || [] }));
  }
  const blocked = await openAssignmentQuestionIds(user.email);
  const limit = await chapterLimit(user);
  if (limit && chapter && !limit.chapters.has(String(chapter))) throw new HttpsError("invalid-argument", limitMessage(limit));
  if (limit) entries = entries.filter((e) => withinLimit(limit, e.chapters));
  let pool = entries
    .filter((e) => !topic || e.topic === String(topic))
    .filter((e) => !subtopic || e.subtopics.includes(subtopic))
    .filter((e) => !chapter || e.chapters.includes(String(chapter)))
    .filter((e) => !skill || e.skills.includes(String(skill)))
    .map((e) => e.id)
    .filter((id) => !blocked.has(id));
  if (minLikes) {
    const likes = await likeCounts();
    pool = pool.filter((id) => (likes[id] || 0) >= minLikes);
    if (!pool.length) throw new HttpsError("not-found", `No questions with ${minLikes}+ like${minLikes > 1 ? "s" : ""} match that choice yet — try "All questions".`);
  }
  if (!pool.length) throw new HttpsError("not-found", "No questions match that choice yet.");
  const questionIds = shuffle(pool).slice(0, count);

  const ref = await db.collection("sessions").add({
    uid: user.uid, email: user.email, mode: "practice",
    topic: topic || null, subtopic: subtopic || null, chapter: chapter ? String(chapter) : null, skill: skill ? String(skill) : null,
    minLikes: minLikes || null, questionIds, submitted: false, createdAt: FieldValue.serverTimestamp(),
  });
  return { sessionId: ref.id, questionIds };
});

/**
 * "Redo my mistakes": a practice set made of questions the student got wrong (or left blank) the last
 * time they answered them. Only attempts whose answers the student may already see count, so an
 * assignment whose answers are still hidden gives nothing away. Questions in open assignments stay out.
 *   { count?, topic?, chapter?, preview? }  preview: just return how many questions are waiting (overall, per book
 *   and per chapter — a question tagged with two chapters counts in both).
 */
exports.startMistakes = onCall(async (request) => {
  const user = await requireMember(request);
  await rateLimit(user, "start");
  const data = request.data || {};
  const count = Math.max(1, Math.min(MAX_PRACTICE, parseInt(data.count, 10) || 10));

  const snap = await db.collection("attempts").where("uid", "==", user.uid).get();
  const atts = snap.docs.map((d) => d.data())
    .sort((a, b) => ((a.submittedAt && a.submittedAt.toMillis ? a.submittedAt.toMillis() : 0) -
                     (b.submittedAt && b.submittedAt.toMillis ? b.submittedAt.toMillis() : 0)));
  const asgCache = new Map();
  const latest = new Map();          // question id -> the student's most recent visible response ("" = blank)
  for (const a of atts) {
    if (a.mode === "assignment") {
      const key = `${a.classId}/${a.assignmentId}`;
      if (!asgCache.has(key)) asgCache.set(key, await db.doc(`classes/${a.classId}/assignments/${a.assignmentId}`).get());
      const asg = asgCache.get(key);
      if (asg.exists && !canReveal(asg)) continue;          // a deleted assignment counts as finished (answers shown)
    }
    for (const q of a.questionIds || []) latest.set(q, (a.responses || {})[q] || "");
  }
  const { answers } = await loadKeys([...latest.keys()]);
  let wrong = [...latest.keys()].filter((q) => answers[q] && latest.get(q) !== answers[q]);

  // only questions still on the platform; book (topic) from the practice index
  const idx = await db.doc("meta/questionIndex").get();
  let ix = null;
  if (idx.exists && typeof idx.get("data") === "string") { try { ix = JSON.parse(idx.get("data")); } catch (e) { ix = null; } }
  else if (idx.exists && idx.get("questions")) ix = idx.get("questions");
  if (!ix && wrong.length) {        // older data without the index: read just these questions
    ix = {};
    (await db.getAll(...wrong.map((q) => db.doc(`questions/${q}`)))).forEach((d) => {
      if (d.exists && d.get("active") !== false) ix[d.id] = { t: d.get("topic"), c: d.get("chapters") || [] };
    });
  }
  if (ix) wrong = wrong.filter((q) => ix[q]);
  const limit = await chapterLimit(user);
  if (limit) wrong = wrong.filter((q) => ix && ix[q] && withinLimit(limit, ix[q].c));
  const blocked = await openAssignmentQuestionIds(user.email);
  wrong = wrong.filter((q) => !blocked.has(q));

  if (data.preview) {
    const byTopic = {};
    const byChapter = {};
    if (ix) wrong.forEach((q) => {
      const t = ix[q].t || "Other"; byTopic[t] = (byTopic[t] || 0) + 1;
      (ix[q].c || []).forEach((c) => { byChapter[c] = (byChapter[c] || 0) + 1; });
    });
    return { available: wrong.length, byTopic, byChapter };
  }
  let pool = data.topic && ix ? wrong.filter((q) => ix[q].t === String(data.topic)) : wrong;
  if (data.chapter && ix) pool = pool.filter((q) => (ix[q].c || []).map(String).includes(String(data.chapter)));
  if (!pool.length) throw new HttpsError("not-found", "No mistakes to redo right now. Well done!");
  const questionIds = shuffle(pool).slice(0, count);
  const ref = await db.collection("sessions").add({
    uid: user.uid, email: user.email, mode: "mistakes", title: "Redo my mistakes",
    topic: data.topic ? String(data.topic) : null, chapter: data.chapter ? String(data.chapter) : null, questionIds, submitted: false, createdAt: FieldValue.serverTimestamp(),
  });
  return { sessionId: ref.id, questionIds, available: wrong.length };
});

/**
 * Submit answers.
 *   practice:   { sessionId, responses }
 *   assignment: { classId, assignmentId, responses }
 * Returns the score, plus answers/correctness/solutions when the student is allowed to see them.
 */
exports.submitAnswers = onCall(async (request) => {
  const user = await requireMember(request);
  await rateLimit(user, "submit");
  const data = request.data || {};
  let questionIds, attemptRef, meta, reveal, revealMode = "after_submit";

  if (data.sessionId) {
    const sRef = db.doc(`sessions/${data.sessionId}`);
    const s = await sRef.get();
    if (!s.exists || s.get("uid") !== user.uid) throw new HttpsError("not-found", "Practice set not found.");
    if (s.get("submitted")) throw new HttpsError("failed-precondition", "This practice set was already submitted.");
    questionIds = s.get("questionIds");
    attemptRef = db.doc(`attempts/practice_${data.sessionId}`);
    meta = { mode: "practice", sessionId: data.sessionId,
             title: s.get("title") ? s.get("title") + (s.get("topic") ? `: ${s.get("topic")}` : "")
               : s.get("topic") ? `Practice: ${s.get("topic")}` : "Practice: mixed topics" };
    if (s.get("mode") === "mistakes") meta.kind = "mistakes";
    reveal = true;
    await sRef.update({ submitted: true });
  } else if (data.classId && data.assignmentId) {
    const cls = await db.doc(`classes/${data.classId}`).get();
    if (!cls.exists || !(cls.get("studentEmails") || []).includes(user.email)) {
      throw new HttpsError("permission-denied", "You are not in this class.");
    }
    const a = await db.doc(`classes/${data.classId}/assignments/${data.assignmentId}`).get();
    if (!a.exists) throw new HttpsError("not-found", "Assignment not found.");
    questionIds = a.get("questionIds");
    attemptRef = db.doc(`attempts/${data.assignmentId}_${user.uid}`);
    if ((await attemptRef.get()).exists) throw new HttpsError("already-exists", "You have already submitted this assignment.");
    const due = a.get("dueAt");
    const late = !!due && due.toMillis() < Date.now();
    meta = { mode: "assignment", classId: data.classId, assignmentId: data.assignmentId,
             title: a.get("title"), dueAt: due || null, late };
    reveal = canReveal(a);
    revealMode = a.get("reveal") || "after_submit";
  } else {
    throw new HttpsError("invalid-argument", "Missing sessionId or classId/assignmentId.");
  }

  const responses = cleanResponses(questionIds, data.responses);
  const { answers, solutions } = await loadKeys(questionIds);
  const result = mark(questionIds, responses, answers);

  await attemptRef.set({
    uid: user.uid, email: user.email, name: user.name, ...meta,
    questionIds, responses, score: result.score, total: result.total,
    submittedAt: FieldValue.serverTimestamp(),
  });

  const out = { attemptId: attemptRef.id, score: result.score, total: result.total, revealed: reveal, reveal: revealMode,
                dueAt: meta.dueAt ? meta.dueAt.toMillis() : null };
  try {                                           // leaderboard points: practice and assignments
    const pts = setPoints(result.score, result.total);
    if (meta.mode === "practice") {
      if (await addPoints(user, pts, Date.now(), { sets: 1, correct: result.score, answered: result.total })) {
        out.points = pts;
        out.checkinBonus = await recordCheckin(user, Date.now(), "practice");
      }
    } else {
      // an assignment counts once; if a teacher resets it and the student redoes it, only the difference is added
      const pref = db.doc(`assignmentPoints/${data.assignmentId}_${user.uid}`);
      const prev = await pref.get();
      const before = prev.exists ? prev.get("pts") || 0 : 0;
      // % correct counts this assignment once too (older records have no correct/total, so nothing to take off)
      const dc = result.score - (prev.exists ? prev.get("correct") || 0 : 0), dt = result.total - (prev.exists ? prev.get("total") || 0 : 0);
      if (await addPoints(user, pts - before, Date.now(), { ...(prev.exists ? {} : { asg: 1 }), correct: dc, answered: dt })) {
        await pref.set({ uid: user.uid, assignmentId: data.assignmentId, pts, correct: result.score, total: result.total, at: FieldValue.serverTimestamp() });
        out.points = pts;
        out.checkinBonus = await recordCheckin(user, Date.now(), "assignment");
      }
    }
  } catch (e) { console.error("leaderboard", e); }
  if (reveal) Object.assign(out, { answers, correct: result.correct, solutions });
  return out;
});

// ------------------------------------------------------------------ leaderboards
/**
 * Points (all in Hong Kong time):
 *  - practice set (incl. Redo my mistakes) or assignment: 100 per correct answer; sets of 5+ questions also get +500
 *    for 90%+ correct or +200 for 75–89%. Each assignment counts once (a redo after a teacher reset replaces it).
 *  - Explain: 300 for marking the card of the day as read, once a day.
 *  - Check-in bonus: +500 once a week (Mon–Sun) on the 3rd day with any practice set, assignment or card of the day.
 */
const PTS = { correct: 100, bonus90: 500, bonus75: 200, explain: 300, checkin: 500, checkinDays: 3 };
function setPoints(score, total) {
  let p = score * PTS.correct;
  if (total >= 5) { const a = score / total; if (a >= 0.9) p += PTS.bonus90; else if (a >= 0.75) p += PTS.bonus75; }
  return p;
}
/** Hong Kong time period keys: ISO week ("2026-W46"), month ("2026-11"), day ("2026-11-10") and "all". */
function periodKeys(ms = Date.now()) {
  const d = new Date(ms + 8 * 3600 * 1000);
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  const t = new Date(Date.UTC(y, m, d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const wy = t.getUTCFullYear();
  const wk = Math.ceil(((t - Date.UTC(wy, 0, 1)) / 86400000 + 1) / 7);
  return { week: `${wy}-W${String(wk).padStart(2, "0")}`, month: `${y}-${String(m + 1).padStart(2, "0")}`, all: "all" };
}
function dayKey(ms = Date.now()) { return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10); }
/** Board id prefix: a form ("F4"), a class ("C_<classId>") or the whole school ("SCHOOL"). */
const lbDocId = (scope, period, key) => period === "all" ? `${scope}_all` : `${scope}_${period}_${key}`;
/** The three boards a student's points go to: their class, their form and the whole school. */
const boardScopes = (info) => [
  { id: info.form, meta: { scope: "form", form: info.form } },
  { id: `C_${info.classId}`, meta: { scope: "class", form: info.form, classId: info.classId, className: info.className } },
  { id: "SCHOOL", meta: { scope: "school" } },
];
/** The student's form (F1–F6) and class, from the first class whose name starts with a form number ("4A", "F.4 Phy"). */
async function studentForm(email) {
  const cls = await db.collection("classes").where("studentEmails", "array-contains", email).get();
  for (const c of cls.docs) {
    const m = /^\s*(?:F\.?\s*)?([1-6])/i.exec(c.get("name") || "");
    if (m) return { form: `F${m[1]}`, classId: c.id, className: (c.get("name") || "").trim() };
  }
  return null;
}
/** "4A Chan Tai Man": class + the name on the class list (or the Google name). */
async function boardLabel(info, email, fallback) {
  const r = await db.doc(`classRosters/${info.classId}`).get();
  const row = (r.exists ? r.get("roster") || [] : []).find((x) => x.email === email);
  const cls = info.className.split(/\s+/)[0];
  return `${cls} ${(row && row.name) || fallback || email.split("@")[0]}`.trim();
}
/** Add points to the student's class, form and whole-school boards (week, month, all time). counts: { sets, cards, bonus }. */
async function addPoints(user, pts, ms, counts = {}) {
  const info = await studentForm(user.email);
  if (!info) return null;
  const label = await boardLabel(info, user.email, user.name);
  const entry = { pts: FieldValue.increment(pts), label, email: user.email };
  for (const k of ["sets", "asg", "cards", "bonus", "correct", "answered"]) if (counts[k]) entry[k] = FieldValue.increment(counts[k]);
  for (const [period, key] of Object.entries(periodKeys(ms))) {
    for (const b of boardScopes(info)) {
      await db.doc(`leaderboards/${lbDocId(b.id, period, key)}`).set({
        ...b.meta, period, key, updatedAt: FieldValue.serverTimestamp(), scores: { [user.uid]: entry },
      }, { merge: true });
    }
  }
  return info.form;
}
/**
 * Record today's activity (activity/{uid}_{day}); on the 3rd active day of the week, award the check-in bonus once.
 * Returns the bonus points awarded now (0 or 500).
 */
async function recordCheckin(user, ms, kind) {
  const day = dayKey(ms), week = periodKeys(ms).week;
  const ref = db.doc(`activity/${user.uid}_${day}`);
  const snap = await ref.get();
  await ref.set({ uid: user.uid, email: user.email, day, week, [kind]: true, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  if (snap.exists) return 0;                                        // not a new day
  const days = await db.collection("activity").where("uid", "==", user.uid).where("week", "==", week).get();
  if (days.size < PTS.checkinDays) return 0;
  const bref = db.doc(`checkinBonus/${user.uid}_${week}`);
  if ((await bref.get()).exists) return 0;
  await bref.set({ uid: user.uid, week, day, at: FieldValue.serverTimestamp() });
  await addPoints(user, PTS.checkin, ms, { bonus: 1 });
  return PTS.checkin;
}

/** Explain: 300 points the first time each day the student marks their card of the day as read. */
exports.explainRead = onCall(async (request) => {
  const user = await requireMember(request);
  await rateLimit(user, "explain");
  const cardId = String((request.data || {}).cardId || "");
  const prog = await db.doc(`explainProgress/${user.uid}`).get();
  const today = prog.exists ? prog.get("today") : null;
  const read = prog.exists ? prog.get("read") || {} : {};
  if (!cardId || !today || today.cardId !== cardId || !read[cardId]) return { points: 0, reason: "not-card-of-the-day" };
  const day = dayKey();
  const act = await db.doc(`activity/${user.uid}_${day}`).get();
  if (act.exists && act.get("explain")) return { points: 0, reason: "already-today" };
  if (!(await addPoints(user, PTS.explain, Date.now(), { cards: 1 }))) return { points: 0, reason: "no-form" };
  await db.doc(`activity/${user.uid}_${day}`).set({ explainCard: cardId }, { merge: true });
  const checkinBonus = await recordCheckin(user, Date.now(), "explain");
  return { points: PTS.explain, checkinBonus };
});
function ranked(scores) {
  const rows = Object.entries(scores || {}).map(([uid, v]) => ({ uid, label: v.label, pts: v.pts || 0, sets: v.sets || 0, asg: v.asg || 0, cards: v.cards || 0, bonus: v.bonus || 0, correct: v.correct || 0, answered: v.answered || 0 }))
    .filter((r) => r.pts > 0).sort((a, b) => b.pts - a.pts || a.label.localeCompare(b.label));
  let last = null, rank = 0;
  rows.forEach((r, i) => { if (r.pts !== last) { rank = i + 1; last = r.pts; } r.rank = rank; });
  return rows;
}

/**
 * Leaderboard for one board and period ("week" | "month" | "all").
 * scope: "class" | "form" (default) | "school". Students: their own class / form, or the whole school — top 10 plus
 * their own rank. Teachers: any class (classId), any form (form) or the whole school — the full list (with email).
 */
exports.getLeaderboard = onCall(async (request) => {
  const user = await requireMember(request);
  await rateLimit(user, "leaderboard");
  const data = request.data || {};
  const period = ["week", "month", "all"].includes(data.period) ? data.period : "week";
  const teacher = await isTeacher(user.email);
  const scope = ["class", "form", "school"].includes(data.scope) ? data.scope : "form";
  let form = null, board = null, title = null, classId = null;
  if (teacher && (data.form || data.classId || scope === "school")) {
    if (scope === "school") { board = "SCHOOL"; title = "Whole school"; }
    else if (scope === "class") {
      classId = /^[\w-]{1,64}$/.test(String(data.classId || "")) ? String(data.classId) : null;
      const c = classId ? await db.doc(`classes/${classId}`).get() : null;
      if (c && c.exists) { board = `C_${classId}`; title = (c.get("name") || "").trim(); const m = /^\s*(?:F\.?\s*)?([1-6])/i.exec(title); form = m ? `F${m[1]}` : null; }
    } else { form = /^F[1-6]$/.test(String(data.form)) ? String(data.form) : null; board = form; title = form; }
    if (!board) return { form: null, scope, period, rows: [], me: null };
  } else {
    const info = await studentForm(user.email);
    if (!info) return { form: null, scope, period, rows: [], me: null };
    form = info.form;
    if (scope === "school") { board = "SCHOOL"; title = "Whole school"; }
    else if (scope === "class") { board = `C_${info.classId}`; classId = info.classId; title = info.className.split(/\s+/)[0]; }
    else { board = form; title = form; }
  }
  const keys = periodKeys();
  const snap = await db.doc(`leaderboards/${lbDocId(board, period, keys[period])}`).get();
  const all = ranked(snap.exists ? snap.get("scores") : {});
  const mine = all.find((r) => r.uid === user.uid) || null;
  const strip = (r) => ({ rank: r.rank, label: r.label, pts: r.pts, me: r.uid === user.uid });
  if (teacher) {
    const sc = snap.exists ? snap.get("scores") : {};
    return { form, scope, title, classId, period, key: keys[period], rows: all.map((r) => ({ ...strip(r), sets: r.sets, asg: r.asg, cards: r.cards, bonus: r.bonus, correct: r.correct, answered: r.answered, email: (sc[r.uid] || {}).email })), me: null, total: all.length };
  }
  return { form, scope, title, classId, period, key: keys[period], rows: all.slice(0, 10).map(strip), me: mine ? { rank: mine.rank, pts: mine.pts } : null, total: all.length };
});

/** Teachers: rebuild the current week's, month's and all-time boards (class, form and whole school) from saved results (practice and assignments) and Explain activity. */
exports.rebuildLeaderboards = onCall(async (request) => {
  const user = requireSchoolUser(request);
  if (!(await isTeacher(user.email))) throw new HttpsError("permission-denied", "Teachers only.");
  const now = periodKeys();
  const forms = new Map(), docs = new Map(), days = new Map();   // days: uid -> week -> Set(day)
  const who = async (uid, email, name) => {
    if (!forms.has(email)) {
      const info = await studentForm(email);
      forms.set(email, info ? { info, label: await boardLabel(info, email, name) } : null);
    }
    return forms.get(email);
  };
  const credit = (f, uid, email, ms, pts, counts) => {
    const keys = periodKeys(ms);
    for (const period of ["week", "month", "all"]) {
      if (period !== "all" && keys[period] !== now[period]) continue;      // only the current week / month
      for (const b of boardScopes(f.info)) {
        const id = lbDocId(b.id, period, keys[period]);
        if (!docs.has(id)) docs.set(id, { ...b.meta, period, key: keys[period], scores: {} });
        const sc = docs.get(id).scores;
        sc[uid] = sc[uid] || { pts: 0, sets: 0, asg: 0, cards: 0, bonus: 0, correct: 0, answered: 0, label: f.label, email };
        sc[uid].pts += pts;
        for (const k of Object.keys(counts)) sc[uid][k] += counts[k];
      }
    }
  };
  const active = (uid, email, ms) => {
    const w = periodKeys(ms).week, d = dayKey(ms);
    if (!days.has(uid)) days.set(uid, { email, weeks: new Map() });
    const weeks = days.get(uid).weeks;
    if (!weeks.has(w)) weeks.set(w, new Map());
    if (!weeks.get(w).has(d)) weeks.get(w).set(d, ms);
  };
  const asgPts = new Map();
  for (const d of (await db.collection("attempts").get()).docs) {
    const a = d.data();
    if (!a.email || !a.uid || (a.mode !== "practice" && a.mode !== "assignment")) continue;
    const f = await who(a.uid, a.email, a.name);
    if (!f) continue;
    const ms = a.submittedAt && a.submittedAt.toMillis ? a.submittedAt.toMillis() : Date.now();
    const pts = setPoints(a.score || 0, a.total || 0);
    credit(f, a.uid, a.email, ms, pts, { ...(a.mode === "practice" ? { sets: 1 } : { asg: 1 }), correct: a.score || 0, answered: a.total || 0 });
    if (a.mode === "assignment") asgPts.set(`${a.assignmentId}_${a.uid}`, { uid: a.uid, assignmentId: a.assignmentId, pts, correct: a.score || 0, total: a.total || 0 });
    active(a.uid, a.email, ms);
  }
  for (const d of (await db.collection("activity").get()).docs) {
    const a = d.data();
    if (!a.explain || !a.email) continue;
    const f = await who(a.uid, a.email, "");
    if (!f) continue;
    const ms = Date.parse(`${a.day}T12:00:00+08:00`);
    credit(f, a.uid, a.email, ms, PTS.explain, { cards: 1 });
    active(a.uid, a.email, ms);
  }
  for (const [uid, { email, weeks }] of days) {
    const f = forms.get(email);
    if (!f) continue;
    for (const [, ds] of weeks) {
      if (ds.size < PTS.checkinDays) continue;
      const third = [...ds.values()].sort((x, y) => x - y)[PTS.checkinDays - 1];
      credit(f, uid, email, third, PTS.checkin, { bonus: 1 });
    }
  }
  const old = await db.collection("leaderboards").get();
  for (const d of old.docs) {
    const v = d.data();
    if (v.period === "all" || v.key === now[v.period]) await d.ref.delete();   // past weeks/months are kept as history
  }
  for (const [id, v] of docs) await db.doc(`leaderboards/${id}`).set({ ...v, updatedAt: FieldValue.serverTimestamp() });
  for (const d of (await db.collection("assignmentPoints").get()).docs) await d.ref.delete();
  for (const [id, v] of asgPts) await db.doc(`assignmentPoints/${id}`).set({ ...v, at: FieldValue.serverTimestamp() });
  return { boards: docs.size, students: [...forms.values()].filter(Boolean).length };
});

/**
 * Teachers: the bytes of some question figures (base64), for building a Word paper in the browser.
 * (Reading Storage files from the browser would need a CORS setup on the bucket; this avoids that.)
 *   { names: ["SYSS-...png", ...] }  (up to 25 per call)
 */
exports.figureData = onCall(async (request) => {
  const user = requireSchoolUser(request);
  if (!(await isTeacher(user.email))) throw new HttpsError("permission-denied", "Teachers only.");
  const names = [...new Set(((request.data || {}).names || []).map(String))]
    .filter((n) => /^[\w.\-]+\.(png|jpe?g|gif)$/i.test(n)).slice(0, 25);
  const bucket = getStorage().bucket();
  const out = {};
  await Promise.all(names.map(async (n) => {
    try { const [buf] = await bucket.file(`figures/${n}`).download(); out[n] = buf.toString("base64"); }
    catch (e) { out[n] = null; }
  }));
  return { figures: out };
});

/** Answers, correctness and solutions for a past attempt, if the student may see them now. */
exports.getReview = onCall(async (request) => {
  const user = requireSchoolUser(request);
  const { attemptId } = request.data || {};
  if (!attemptId) throw new HttpsError("invalid-argument", "Missing attemptId.");
  const at = await db.doc(`attempts/${attemptId}`).get();
  if (!at.exists) throw new HttpsError("not-found", "Attempt not found.");
  const teacher = await isTeacher(user.email);
  if (at.get("uid") !== user.uid && !teacher) throw new HttpsError("permission-denied", "Not your attempt.");
  if (!teacher) await rateLimit(user, "review");

  let reveal = true, revealMode = "after_submit";
  if (at.get("mode") === "assignment" && !teacher) {
    const a = await db.doc(`classes/${at.get("classId")}/assignments/${at.get("assignmentId")}`).get();
    if (a.exists) { reveal = canReveal(a); revealMode = a.get("reveal") || "after_submit"; }
  }
  const questionIds = at.get("questionIds");
  const base = { attemptId, score: at.get("score"), total: at.get("total"), responses: at.get("responses"),
                 questionIds, title: at.get("title"), revealed: reveal, reveal: revealMode,
                 dueAt: at.get("dueAt") ? at.get("dueAt").toMillis() : null };
  if (!reveal) return base;
  const { answers, solutions } = await loadKeys(questionIds);
  return { ...base, answers, solutions, correct: mark(questionIds, at.get("responses") || {}, answers).correct };
});

// ------------------------------------------------------------------ student feedback
/**
 * A student, looking back at a marked set, either reports a problem with a question or asks for it to be explained
 * in the next lesson. One document per student, question and kind (asking again replaces the old one), shown to
 * teachers of the student's class (the assignment's class, or all their classes for practice sets).
 * data: { attemptId, qid, kind: "error"|"explain", type?, note?, remove? }
 */
/**
 * Like / unlike a question (students only), from the review page of one of their own results.
 *   data: { attemptId, qid, like?: true|false }   (like omitted = toggle)   → { liked, count }
 * likes/{uid}_{qid} records who liked what (student reads own, teachers read all); meta/likes.data holds the counts.
 */
exports.toggleLike = onCall(async (request) => {
  const user = await requireMember(request);
  if (user.isTeacher || !/@syss\.edu\.hk$/i.test(user.email)) throw new HttpsError("permission-denied", "Only students can like questions.");
  await rateLimit(user, "like");
  const d = request.data || {};
  const qid = String(d.qid || "");
  if (!d.attemptId || !/^[\w.\-]+$/.test(qid)) throw new HttpsError("invalid-argument", "Missing question.");
  const at = await db.doc(`attempts/${String(d.attemptId)}`).get();
  if (!at.exists || at.get("uid") !== user.uid) throw new HttpsError("not-found", "Result not found.");
  if (!(at.get("questionIds") || []).includes(qid)) throw new HttpsError("invalid-argument", "That question is not in this set.");
  const likeRef = db.doc(`likes/${user.uid}_${qid}`), cRef = db.doc("meta/likes");
  return db.runTransaction(async (tx) => {
    const [l, c] = await Promise.all([tx.get(likeRef), tx.get(cRef)]);
    let counts = {};
    if (c.exists && typeof c.get("data") === "string") { try { counts = JSON.parse(c.get("data")) || {}; } catch (e) { counts = {}; } }
    const want = d.like === undefined ? !l.exists : !!d.like;
    if (want && !l.exists) {
      tx.set(likeRef, { uid: user.uid, email: user.email, qid, at: FieldValue.serverTimestamp() });
      counts[qid] = (counts[qid] || 0) + 1;
    } else if (!want && l.exists) {
      tx.delete(likeRef);
      counts[qid] = Math.max(0, (counts[qid] || 0) - 1);
      if (!counts[qid]) delete counts[qid];
    }
    tx.set(cRef, { data: JSON.stringify(counts), updatedAt: FieldValue.serverTimestamp() });
    return { liked: want, count: counts[qid] || 0 };
  });
});

const FEEDBACK_TYPES = ["key", "wording", "figure", "solution", "other"];
exports.sendFeedback = onCall(async (request) => {
  const user = await requireMember(request);
  await rateLimit(user, "feedback");
  const d = request.data || {};
  const kind = ["error", "explain"].includes(d.kind) ? d.kind : null;
  const qid = String(d.qid || "");
  if (!kind || !d.attemptId || !/^[\w.\-]+$/.test(qid)) throw new HttpsError("invalid-argument", "Missing question or kind.");
  const at = await db.doc(`attempts/${String(d.attemptId)}`).get();
  if (!at.exists || at.get("uid") !== user.uid) throw new HttpsError("not-found", "Result not found.");
  const qids = at.get("questionIds") || [];
  if (!qids.includes(qid)) throw new HttpsError("invalid-argument", "That question is not in this set.");
  const ref = db.doc(`feedback/${kind}_${user.uid}_${qid}`);

  if (d.remove) {                                   // take back a request the teacher has not dealt with yet
    const cur = await ref.get();
    if (cur.exists && cur.get("status") === "open") await ref.delete();
    return { feedback: null };
  }
  let classIds = [];
  if (at.get("mode") === "assignment") {
    classIds = [at.get("classId")];
    const a = await db.doc(`classes/${at.get("classId")}/assignments/${at.get("assignmentId")}`).get();
    if (kind === "explain" && a.exists && !canReveal(a)) {
      throw new HttpsError("failed-precondition", "You can ask for an explanation once the solutions are shown.");
    }
  } else {
    const cls = await db.collection("classes").where("studentEmails", "array-contains", user.email).get();
    classIds = cls.docs.map((c) => c.id);
  }
  const fb = {
    kind, uid: user.uid, email: user.email, name: user.name, qid, qnum: qids.indexOf(qid) + 1,
    attemptId: at.id, mode: at.get("mode") || "practice", assignmentId: at.get("assignmentId") || null,
    title: at.get("title") || "", classIds,
    type: kind === "error" ? (FEEDBACK_TYPES.includes(d.type) ? d.type : "other") : null,
    note: String(d.note || "").trim().slice(0, 500),
    status: "open", createdAt: FieldValue.serverTimestamp(),
  };
  await ref.set(fb);
  return { feedback: { kind, type: fb.type, note: fb.note, status: "open" } };
});

// ------------------------------------------------------------------ my progress (students)
/**
 * The student's own summary for My results: sets done, % correct overall and by book / chapter, and how many questions
 * are waiting in Redo my mistakes. Only results whose answers the student may already see are marked (an assignment
 * with hidden answers counts as a set but its answers are left out), so the summary never gives answers away.
 */
exports.myProgress = onCall(async (request) => {
  const user = await requireMember(request);
  await rateLimit(user, "progress");
  const now = Date.now();
  const tms = (t) => (t && t.toMillis ? t.toMillis() : 0);
  const atts = (await db.collection("attempts").where("uid", "==", user.uid).get()).docs.map((d) => d.data())
    .sort((a, b) => tms(a.submittedAt) - tms(b.submittedAt));
  const out = { sets: atts.length, practice: 0, mistakes: 0, assignments: 0, week: 0, hidden: 0, answered: 0, correct: 0,
                byBook: [], byChapter: [], wrongNow: 0, lastAt: atts.length ? tms(atts[atts.length - 1].submittedAt) : null };
  const asgCache = new Map(), visible = [];
  for (const a of atts) {
    if (a.mode === "assignment") out.assignments++; else if (a.kind === "mistakes") out.mistakes++; else out.practice++;
    if (now - tms(a.submittedAt) < 7 * 86400000) out.week++;
    if (a.mode === "assignment") {
      const key = `${a.classId}/${a.assignmentId}`;
      if (!asgCache.has(key)) asgCache.set(key, await db.doc(`classes/${a.classId}/assignments/${a.assignmentId}`).get());
      const asg = asgCache.get(key);
      if (asg.exists && !canReveal(asg)) { out.hidden++; continue; }
    }
    visible.push(a);
  }
  if (!visible.length) return out;
  const { answers } = await loadKeys([...new Set(visible.flatMap((a) => a.questionIds || []))]);
  const idx = await db.doc("meta/questionIndex").get();
  let ix = {};
  if (idx.exists && typeof idx.get("data") === "string") { try { ix = JSON.parse(idx.get("data")); } catch (e) { ix = {}; } }
  else if (idx.exists && idx.get("questions")) ix = idx.get("questions");
  if (!Object.keys(ix).length) {                       // older data without the index: read the questions themselves
    const ids = Object.keys(answers);
    (ids.length ? await db.getAll(...ids.map((q) => db.doc(`questions/${q}`))) : []).forEach((d) => {
      if (d.exists && d.get("active") !== false) ix[d.id] = { t: d.get("topic"), c: d.get("chapters") || [] };
    });
  }
  const book = new Map(), ch = new Map(), latest = new Map();
  const add = (m, k, ok) => { const r = m.get(k) || [0, 0]; r[0]++; if (ok) r[1]++; m.set(k, r); };
  for (const a of visible) {
    for (const q of a.questionIds || []) {
      const r = (a.responses || {})[q] || "";
      latest.set(q, r);
      if (!answers[q]) continue;
      const ok = r === answers[q];
      out.answered++; if (ok) out.correct++;
      const info = ix[q];
      if (info) { add(book, info.t || "Other", ok); (info.c || []).forEach((c) => add(ch, c, ok)); }
    }
  }
  out.byBook = [...book.entries()].map(([k, [n, ok]]) => [k, n, ok]);
  out.byChapter = [...ch.entries()].map(([k, [n, ok]]) => [k, n, ok]);
  const blocked = await openAssignmentQuestionIds(user.email);
  out.wrongNow = [...latest.entries()].filter(([q, r]) => answers[q] && r !== answers[q] && ix[q] && !blocked.has(q)).length;
  return out;
});
