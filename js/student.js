import { db, api, auth } from "./fb.js?v=202701012136";
import { collection, getDocs, query, where, orderBy, limit, doc, getDoc, deleteDoc }
  from "https://www.gstatic.com/firebasejs/13.0.0/firebase-firestore.js";
import { el, mount, loading, toast, errMsg, fmtDate, toDate, rankCell, boardChoice, boardOptions } from "./ui.js?v=202701012136";
import { getQuestions, getBooks, syllabusFilters, skillFilter } from "./questions.js?v=202701012136";
import { runQuiz, showReview } from "./quiz.js?v=202701012136";
import { explainPanel, cardsFor, readStats } from "./explain.js?v=202701012136";
import { setDue, setChip } from "./chrome.js?v=202701012136";
import { myReportsPanel } from "./feedback.js?v=202701012136";
import { chapterLimit, limitBooks, limitText } from "./forms.js?v=202701012136";

async function myClasses(user) {
  const snap = await getDocs(query(collection(db, "classes"), where("studentEmails", "array-contains", user.email)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

async function myAttempts(user, n = 100) {
  const snap = await getDocs(query(collection(db, "attempts"), where("uid", "==", user.uid), orderBy("submittedAt", "desc"), limit(n)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

/** Shared hero shell: eyebrow, display title, lead, compact stat pills and actions. */
function heroShell(eyebrow, title, lead, pills, actions) {
  const ornament = '<svg viewBox="0 0 400 400" fill="none" aria-hidden="true">'
    + '<circle cx="200" cy="200" r="168" stroke="#93C5FD" stroke-width="1.2"/>'
    + '<ellipse cx="200" cy="200" rx="168" ry="66" stroke="#93C5FD" stroke-width="1.4" transform="rotate(32 200 200)"/>'
    + '<ellipse cx="200" cy="200" rx="168" ry="66" stroke="#93C5FD" stroke-width="1.4" transform="rotate(-32 200 200)"/>'
    + '<circle cx="200" cy="200" r="10" fill="#FBBF24"/>'
    + '<circle cx="342" cy="112" r="5" fill="#FFFFFF"/>'
    + '</svg>';
  return el("section", { class: "home-hero", "aria-labelledby": "home-hero-title" }, [
    el("div", { class: "hero-ornament", "aria-hidden": "true", html: ornament }),
    el("div", { class: "hero-content" }, [
      el("p", { class: "hero-eyebrow" }, eyebrow),
      el("h1", { class: "hero-title", id: "home-hero-title" }, title),
      el("p", { class: "hero-lead" }, lead),
      el("div", { class: "hero-pills" }, pills),
      el("div", { class: "hero-actions" }, actions),
    ]),
  ]);
}

const heroPill = (icon, value, label) => el("span", { class: "hero-pill" }, [
  el("i", { class: `ti ti-${icon}`, "aria-hidden": "true" }), value, " ", label,
]);

/** Student entry hero (live counts are filled in when assignments/attempts load). */
export function homeHero(user) {
  const dueVal = el("strong", {}, "0");
  const setsVal = el("strong", {}, "0");
  const node = heroShell(
    "Sing Yin Secondary School · 張仕 Mr. Cheung Shi",
    `Hello, ${user.name.split(" ")[0] || "there"}`,
    "Complete your class assignments, practise HKDSE past-paper multiple-choice questions by topic, and read a daily Explain card to build your points.",
    [
      heroPill("clipboard-list", dueVal, "assignments due"),
      heroPill("pencil", setsVal, "sets completed"),
      heroPill("book", el("strong", {}, "100"), "pts per correct answer"),
    ],
    [
      el("a", { class: "hero-cta", href: "#/practise" }, [el("i", { class: "ti ti-arrow-right", "aria-hidden": "true" }), "Start practising"]),
      el("a", { class: "hero-secondary", href: "#/explain" }, "Explain card of the day"),
    ]
  );
  return { node, dueVal, setsVal };
}

/** Teacher entry hero for the same #/ route. */
export function teacherHero() {
  const classVal = el("strong", {}, "0");
  const asgVal = el("strong", {}, "0");
  const node = heroShell(
    "Sing Yin Secondary School · 張仕 Mr. Cheung Shi",
    "Teacher dashboard",
    "Set assignments, check class results, manage the question bank and respond to student feedback for SYSS Physics.",
    [
      heroPill("school", classVal, "classes"),
      heroPill("clipboard-list", asgVal, "assignments"),
      heroPill("book", el("strong", {}, "Paper 1B"), "Explain cards"),
    ],
    [
      el("a", { class: "hero-cta", href: "#/t/assign" }, [el("i", { class: "ti ti-arrow-right", "aria-hidden": "true" }), "New assignment"]),
      el("a", { class: "hero-secondary", href: "#/t/class/new" }, "New class"),
      el("a", { class: "hero-secondary", href: "#/t/feedback" }, "Student feedback"),
    ]
  );
  return { node, classVal, asgVal };
}

export async function studentHome(user) {
  mount(loading());
  const page = el("section", {});
  const hero = homeHero(user);
  page.append(hero.node);

  // Assignments
  const asg = el("div", { class: "panel" }, [el("h2", {}, "Assignments")]);
  page.append(asg);
  page.append(pointsPanel());
  page.append(await explainPanel(user));
  // History
  const hist = el("div", { class: "panel" }, [el("h2", {}, "Recent results")]);
  page.append(hist);
  mount(page);

  try {
    const [classes, attempts] = await Promise.all([myClasses(user), myAttempts(user)]);
    const done = new Map(attempts.filter((a) => a.mode === "assignment").map((a) => [a.assignmentId, a]));
    const rows = [];
    for (const c of classes) {
      const s = await getDocs(query(collection(db, "classes", c.id, "assignments"), orderBy("dueAt", "desc")));
      s.forEach((d) => rows.push({ cls: c, id: d.id, ...d.data() }));
    }
    const due = rows.filter((a) => !done.has(a.id)).length;
    setDue(due);
    hero.dueVal.textContent = String(due);
    hero.setsVal.textContent = String(attempts.length);
    if (!rows.length) asg.append(el("p", { class: "muted" }, classes.length ? "No assignments yet." : "You are not in any class yet. Your teacher will add you."));
    else {
      const t = el("table", { class: "grid" }, [el("tr", {}, ["Assignment", "Class", "Due", "Status"].map((h) => el("th", {}, h)))]);
      rows.forEach((a) => {
        const at = done.get(a.id);
        const overdue = toDate(a.dueAt) < new Date();
        const status = at ? el("a", { href: `#/review/${at.id}` }, `Done: ${at.score}/${at.total}`)
          : el("a", { class: "btn small primary", href: `#/do/${a.cls.id}/${a.id}` }, overdue ? "Start (late)" : "Start");
        t.append(el("tr", {}, [el("td", {}, a.title), el("td", {}, a.cls.name), el("td", { class: overdue && !at ? "late" : "" }, fmtDate(a.dueAt)), el("td", {}, status)]));
      });
      asg.append(t);
    }
    const practice = attempts.slice(0, 10);
    if (!practice.length) hist.append(el("p", { class: "muted" }, "Nothing yet."));
    else {
      const t = el("table", { class: "grid" }, [el("tr", {}, ["Date", "Set", "Score"].map((h) => el("th", {}, h)))]);
      practice.forEach((a) => t.append(el("tr", {}, [
        el("td", {}, fmtDate(a.submittedAt)), el("td", {}, el("a", { href: `#/review/${a.id}` }, a.title || "Practice")),
        el("td", {}, `${a.score}/${a.total}`)])));
      hist.append(t);
    }
  } catch (e) {
    asg.append(el("p", { class: "error" }, errMsg(e)));
  }
}

async function practicePanel(limit = null) {
  const syl = syllabusFilters(limitBooks(await getBooks(), limit));
  const sk = skillFilter();
  const countSel = el("select", {}, [3, 5, 10, 15, 20].map((n) => el("option", { value: n, selected: n === 3 }, `${n} questions`)));
  const likeSel = el("select", { "aria-label": "Likes", class: "likes-filter" }, [["", "All questions"], ["1", "Liked by students (1+ likes)"], ["3", "Popular (3+ likes)"]]
    .map(([v, l]) => el("option", { value: v }, l)));
  const go = el("button", { class: "btn primary", type: "button" }, "Start practice");
  go.addEventListener("click", async () => {
    go.disabled = true;
    try {
      await startSet("practice", { topic: syl.book || null, chapter: syl.chapter || null, subtopic: syl.subtopic || null, skill: sk.skill || null,
        ...(likeSel.value ? { minLikes: Number(likeSel.value) } : {}), count: Number(countSel.value) });
    } catch (e) { toast(errMsg(e), "error"); go.disabled = false; }
  });
  return el("div", { class: "panel" }, [el("h2", {}, "Random practice set"),
    el("p", { class: "muted" }, "Pick a book, chapter, subtopic or skill (or leave them on \"All\") and get a random set of questions. You'll see the answers when you submit."),
    limit ? el("p", { class: "notice f3-limit" }, `${limit.form} practice covers ${limitText(limit)} — the chapters you learn in ${limit.form}.`) : null,
    el("div", { class: "row" }, [...syl.nodes, sk.node, countSel, likeSel, go])]);
}

/** Start a practice set (kind "practice" or "mistakes") and open it; remembers the choices for "Continue with another set". */
export async function startSet(kind, args) {
  const r = kind === "mistakes" ? await api.startMistakes(args) : await api.startPractice(args);
  sessionStorage.setItem(`session-${r.sessionId}`, JSON.stringify(r.questionIds));
  if (kind === "mistakes") sessionStorage.setItem(`session-title-${r.sessionId}`, "Redo my mistakes");
  sessionStorage.setItem(`session-opts-${r.sessionId}`, JSON.stringify({ kind, args }));
  location.hash = `#/practice/${r.sessionId}`;
  return r;
}

/** Home: how leaderboard points are earned. */
function pointsPanel() {
  const item = (icon, pts, what) => el("div", { class: "pt-item" }, [
    el("i", { class: `ti ti-${icon}`, "aria-hidden": "true" }), el("strong", {}, pts), el("span", {}, what)]);
  return el("div", { class: "panel points-panel" }, [
    el("div", { class: "panelhead" }, [el("h2", {}, "Earn leaderboard points"), el("a", { class: "btn small", href: "#/leaderboard" }, "See leaderboard")]),
    el("div", { class: "pt-grid" }, [
      item("pencil", "100", "for each correct answer in practice (including Redo my mistakes) and assignments"),
      item("target-arrow", "+500 / +200", "accuracy bonus for 90%+ / 75–89% correct in a set of 5 or more questions"),
      item("book", "300", "for reading your Explain card of the day (once a day)"),
      item("calendar-check", "+500", "check-in bonus when you practise, do an assignment or read your card on 3 different days in a week (Mon–Sun)"),
    ]),
    el("p", { class: "muted small" }, "Each assignment counts once. Rankings are by form, for this week, this month and all time."),
  ]);
}

/** Practise page: a random set by book / chapter / subtopic / skill, and "Redo my mistakes". */
export async function practisePage(user) {
  mount(loading());
  const limit = await chapterLimit(user);
  const page = el("section", {}, [el("h1", {}, "Practise"), await practicePanel(limit), mistakesPanel(await getBooks())]);
  mount(page);
}

/** Leaderboard page for the student's form. */
export async function leaderboardPage(user) {
  mount(el("section", {}, [el("h1", {}, "Leaderboard"), leaderboardPanel(user)]));
}

/** Top-bar status for students: assignments waiting, and "4A · 132 pts". */
export async function refreshStudentStatus(user) {
  try {
    const [classes, attempts] = await Promise.all([myClasses(user), myAttempts(user)]);
    const done = new Set(attempts.filter((a) => a.mode === "assignment").map((a) => a.assignmentId));
    let due = 0;
    for (const c of classes) {
      const s = await getDocs(query(collection(db, "classes", c.id, "assignments"), orderBy("dueAt", "desc")));
      s.forEach((d) => { if (!done.has(d.id)) due++; });
    }
    setDue(due);
    const cls = (classes.map((c) => (c.name || "").trim()).find((n) => /^\s*(?:F\.?\s*)?[1-6]/i.test(n)) || (classes[0] && classes[0].name) || "").split(/\s+/)[0];
    const lb = await api.getLeaderboard({ period: "all" }).catch(() => null);
    const pts = lb && lb.me ? lb.me.pts : 0;
    setChip([cls, lb && lb.form ? `${pts} pts` : ""].filter(Boolean).join(" · "));
  } catch (e) { console.warn(e); }
}

const PERIODS = [["week", "This week"], ["month", "This month"], ["all", "All time"]];
export const POINTS_HELP = "How to earn points: 100 per correct answer in practice (including Redo my mistakes) and assignments, plus +500 for 90%+ or +200 for 75–89% in sets of 5 or more questions · 300 for reading your Explain card of the day (once a day) · +500 check-in bonus once a week when you practise, do an assignment or read your card on 3 different days (Monday–Sunday).";

/** "You have 1,200 points, ranking 3 of 45" (or 0 points, not yet ranked). */
function myRankLine(r) {
  const n = (x) => Number(x).toLocaleString("en");
  return r.me
    ? el("p", { class: "my-rank" }, ["You have ", el("strong", {}, n(r.me.pts)), " points, ranking ", el("strong", {}, n(r.me.rank)), " of ", el("strong", {}, n(r.total))])
    : el("p", { class: "my-rank muted" }, ["You have ", el("strong", {}, "0"), " points — not ranked yet in this period."]);
}

const SCOPES = [["class", "My class"], ["form", "My form"], ["school", "Whole school"]];
/** Leaderboard: the student's class, form or the whole school — top 10 and their own rank, for this week / this month / all time. */
function leaderboardPanel(user) {
  const head = el("h2", {}, "Leaderboard");
  const tabs = el("div", { class: "tabs" });
  const scopeTabs = el("div", { class: "tabs scope-tabs" });
  const body = el("div", {}, el("p", { class: "muted" }, "Loading…"));
  // teachers previewing the student view have no class of their own: let them pick a board
  const formSel = user && user.isTeacher ? el("select", { "aria-label": "Board" }) : null;
  if (formSel) {
    const cur = localStorage.getItem("lbForm") || "F4";
    formSel.append(...boardOptions([], cur));
    getDocs(collection(db, "classes")).then((s) => {
      const cls = s.docs.map((d) => ({ id: d.id, name: d.data().name || d.id })).sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
      formSel.replaceChildren(...boardOptions(cls, localStorage.getItem("lbForm") || "F4"));
    }).catch(() => {});
  }
  const panel = el("div", { class: "panel leaderboard" }, [head, el("div", { class: "row" }, formSel ? [tabs, formSel] : [scopeTabs, tabs]), body, el("p", { class: "muted small" }, POINTS_HELP)]);
  let period = "week";
  let scope = (() => { try { return localStorage.getItem("lbScope") || "form"; } catch (e) { return "form"; } })();
  async function show(p) {
    period = p;
    [...tabs.children].forEach((b) => b.classList.toggle("on", b.dataset.p === period));
    [...scopeTabs.children].forEach((b) => b.classList.toggle("on", b.dataset.s === scope));
    body.replaceChildren(el("p", { class: "muted" }, "Loading…"));
    try {
      if (formSel) { try { localStorage.setItem("lbForm", formSel.value); } catch (e) {} }
      const r = await api.getLeaderboard(formSel ? { period, ...boardChoice(formSel.value) } : { period, scope });
      if (!r.form && !(formSel && r.title)) {
        head.textContent = "Leaderboard";
        body.replaceChildren(el("p", { class: "muted" }, formSel ? "No board to show for this choice." : "The leaderboard is worked out from your class name (like 4A) — but none of your classes starts with a form number. Ask your physics teacher to check your class."));
        return;
      }
      const title = r.title || r.form;
      head.textContent = (title === "Whole school" ? "Whole-school leaderboard" : `${title} leaderboard`) + (formSel ? " (teacher preview: what students see)" : "");
      const rows = r.rows.slice(0, 10);
      if (!rows.length) {
        const when = period === "all" ? "yet" : period === "week" ? "this week" : "this month";
        body.replaceChildren(el("p", { class: "muted" }, formSel
          ? `No student on this board has practice points ${when}. Try another board or "All time". If the class and school boards are new, click "Recount from results" on the teacher Leaderboard page.`
          : period === "all" ? "You have 0 points — finish a practice set to get on the board!" : `You have 0 points ${when} — no one has any yet. Be the first!`));
        return;
      }
      const t = el("table", { class: "grid board" }, [el("tr", {}, ["#", "Student", "Points"].map((h) => el("th", {}, h)))]);
      rows.forEach((x) => t.append(el("tr", { class: x.me ? "me" : "" }, [rankCell(x.rank), el("td", {}, x.label), el("td", {}, String(x.pts))])));
      body.replaceChildren(...(formSel ? [] : [myRankLine(r)]), t);
    } catch (e) { body.replaceChildren(el("p", { class: "error" }, errMsg(e))); }
  }
  PERIODS.forEach(([p, label]) => tabs.append(el("button", { class: "tab", type: "button", "data-p": p, onclick: () => show(p) }, label)));
  SCOPES.forEach(([s, label]) => scopeTabs.append(el("button", { class: "tab", type: "button", "data-s": s,
    onclick: () => { scope = s; try { localStorage.setItem("lbScope", s); } catch (e) {} show(period); } }, label)));
  if (formSel) formSel.addEventListener("change", () => show(period));
  show("week");
  return panel;
}

/** "Redo my mistakes": a practice set of questions answered wrongly (or left blank) last time. */
function mistakesPanel(books = []) {
  const info = el("p", { class: "muted" }, "Checking your past answers…");
  const bookSel = el("select", { "aria-label": "Chapter" }, [el("option", { value: "" }, "All chapters")]);
  const countSel = el("select", {}, [3, 5, 10, 15, 20].map((n) => el("option", { value: n, selected: n === 3 }, `${n} questions`)));
  const go = el("button", { class: "btn primary", type: "button", disabled: true }, "Redo my mistakes");
  const row = el("div", { class: "row" }, [bookSel, countSel, go]);
  row.style.display = "none";
  api.startMistakes({ preview: true }).then((r) => {
    if (!r.available) { info.textContent = "No mistakes to redo right now. Questions you get wrong in practice (and in assignments, once their answers are shown) will appear here."; return; }
    info.textContent = `${r.available} question${r.available === 1 ? "" : "s"} you got wrong (or left blank) last time. A question leaves this list once you answer it correctly.`;
    bookSel.firstChild.textContent = `All chapters (${r.available})`;
    // by book, then by chapter (a question tagged with two chapters appears under both)
    const byCh = r.byChapter || {}, byT = { ...(r.byTopic || {}) }, used = new Set();
    for (const b of books) {
      const t = b.en, chs = (b.chapters || []).filter((c) => byCh[c.id]);
      if (!byT[t] && !chs.length) continue;
      const g = el("optgroup", { label: b.book ? `Book ${b.book} ${b.en}` : b.en });
      if (byT[t]) g.append(el("option", { value: `book:${t}` }, `All of ${b.book ? `Book ${b.book}` : t} (${byT[t]})`));
      chs.forEach((c) => { used.add(c.id); g.append(el("option", { value: `ch:${c.id}` }, `${b.book > 5 ? `B${b.book} ` : ""}Ch ${c.no} ${c.en || ""}`.trim() + ` (${byCh[c.id]})`)); });
      bookSel.append(g); delete byT[t];
    }
    Object.entries(byT).sort().forEach(([t, n]) => bookSel.append(el("option", { value: `book:${t}` }, `${t} (${n})`)));
    Object.entries(byCh).filter(([c]) => !used.has(c)).forEach(([c, n]) => bookSel.append(el("option", { value: `ch:${c}` }, `Ch ${c} (${n})`)));
    row.style.display = ""; go.disabled = false;
  }).catch((e) => { info.textContent = errMsg(e); });
  go.addEventListener("click", async () => {
    go.disabled = true;
    try {
      const v = bookSel.value, pick = v.startsWith("ch:") ? { chapter: v.slice(3) } : v.startsWith("book:") ? { topic: v.slice(5) } : {};
      await startSet("mistakes", { ...pick, count: Number(countSel.value) });
    } catch (e) { toast(errMsg(e), "error"); go.disabled = false; }
  });
  return el("div", { class: "panel mistakes" }, [el("h2", {}, "Redo my mistakes"), info, row]);
}

export async function practiceView(user, sessionId) {
  mount(loading());
  let ids = null, opts = null, title = sessionStorage.getItem(`session-title-${sessionId}`) || "Practice";
  try { ids = JSON.parse(sessionStorage.getItem(`session-${sessionId}`)); opts = JSON.parse(sessionStorage.getItem(`session-opts-${sessionId}`)); } catch {}
  if (!ids || !opts) {
    const s = await getDoc(doc(db, "sessions", sessionId));
    if (!s.exists()) return mount(el("p", { class: "error" }, "Practice set not found."));
    const sd = s.data();
    if (sd.submitted) { location.hash = `#/review/practice_${sessionId}`; return; }
    ids = ids || sd.questionIds;
    if (sd.title) title = sd.title;
    const pick = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));
    opts = opts || (sd.mode === "mistakes"
      ? { kind: "mistakes", args: pick({ topic: sd.topic, chapter: sd.chapter, count: ids.length }) }
      : { kind: "practice", args: pick({ topic: sd.topic, subtopic: sd.subtopic, chapter: sd.chapter, skill: sd.skill, minLikes: sd.minLikes, count: ids.length }) });
  }
  // after marking: "Continue with another set" starts a new set with the same choices
  const next = { label: "Continue with another set", run: () => startSet(opts.kind, opts.args) };
  await runQuiz({
    title, questionIds: ids, saveKey: `resp-practice-${sessionId}`, next, canLike: !user.isTeacher,
    submit: async (responses) => { const r = await api.submitAnswers({ sessionId, responses }); if (!user.isTeacher) refreshStudentStatus(user); return r; },
  });
}

export async function doAssignment(user, classId, assignmentId) {
  mount(loading());
  const a = await getDoc(doc(db, "classes", classId, "assignments", assignmentId));
  if (!a.exists()) return mount(el("p", { class: "error" }, "Assignment not found."));
  const data = a.data();
  await runQuiz({
    title: data.title, subtitle: `Due ${fmtDate(data.dueAt)}`, questionIds: data.questionIds,
    showSource: false, saveKey: `resp-asg-${assignmentId}`, canLike: !user.isTeacher,
    submit: async (responses) => { const r = { ...(await api.submitAnswers({ classId, assignmentId, responses })), dueAt: toDate(data.dueAt) }; if (!user.isTeacher) refreshStudentStatus(user); return r; },
  });
}

export async function reviewView(user, attemptId) {
  mount(loading());
  try {
    const r = await api.getReview({ attemptId });
    const questions = await getQuestions(r.questionIds);
    showReview({ title: r.title || "Review", questions, responses: r.responses, result: r, canLike: !user.isTeacher });
  } catch (e) {
    mount(el("p", { class: "error" }, errMsg(e)));
  }
}

export async function historyView(user) {
  mount(loading());
  const attempts = await myAttempts(user, 200);
  const page = el("section", {}, [el("h1", {}, "My results")]);
  if (attempts.length) page.append(await progressPanel(user));
  try { const rp = await myReportsPanel(user, { preview: user.isTeacher }); if (rp) page.append(rp); } catch (e) { console.warn("my reports", e); }
  if (!attempts.length) page.append(el("p", { class: "muted" }, "Nothing yet."));
  else {
    const del = async (ids) => {
      try { for (const id of ids) await deleteDoc(doc(db, "attempts", id)); toast(`Deleted ${ids.length} result(s).`); historyView(user); }
      catch (e) { toast(errMsg(e), "error"); }
    };
    const t = el("table", { class: "grid history" }, [el("tr", {}, ["Date", "Set", "Score", "%", user.isTeacher ? "" : null].filter((h) => h !== null).map((h) => el("th", {}, h)))]);
    attempts.forEach((a) => t.append(el("tr", {}, [el("td", {}, fmtDate(a.submittedAt)),
      el("td", {}, el("a", { href: `#/review/${a.id}` }, a.title || "Practice")),
      el("td", {}, `${a.score}/${a.total}`), el("td", {}, a.total ? `${Math.round((100 * a.score) / a.total)}%` : ""),
      user.isTeacher ? el("td", {}, el("button", { class: "linkbtn", type: "button", onclick: () => confirm("Delete this result?") && del([a.id]) }, "delete")) : null])));
    page.append(t);
    if (user.isTeacher) page.append(el("p", {}, el("button", { class: "btn small danger", type: "button",
      onclick: () => confirm(`Delete all ${attempts.length} of your results? This can't be undone.`) && del(attempts.map((a) => a.id)) }, "Delete all my results")));
  }
  mount(page);
}

// ---------------------------------------------------------------- My progress (top of My results)
async function progressPanel(user) {
  const box = el("div", { class: "panel progress" }, [el("h2", {}, "My progress")]);
  let p, books = [];
  let ex = null;
  try {
    [p, books, ex] = await Promise.all([api.myProgress({}), getBooks().catch(() => []),
      Promise.all([getDoc(doc(db, "explainProgress", auth.currentUser.uid)), cardsFor(user)])
        .then(([d, b]) => readStats(d.exists() ? d.data() : {}, b.cards)).catch(() => null)]);
  }
  catch (e) { box.append(el("p", { class: "muted" }, errMsg(e))); return box; }
  const pc = (ok, n) => (n ? Math.round((100 * ok) / n) : 0);
  const card = (label, value, sub) => el("div", { class: "statcard" }, [el("div", { class: "statval" }, String(value)),
    el("div", { class: "statlabel" }, label), sub ? el("div", { class: "muted small" }, sub) : null]);
  box.append(el("div", { class: "statgrid" }, [
    card("sets done", p.sets, `${p.practice} practice · ${p.mistakes} redo · ${p.assignments} assignment${p.assignments === 1 ? "" : "s"}`),
    card("questions answered", p.answered, p.answered ? `${p.correct} correct` : ""),
    card("correct overall", p.answered ? `${pc(p.correct, p.answered)}%` : "—"),
    card("this week", p.week, "sets in the last 7 days"),
    ex ? card("Explain cards read", ex.total ? `${ex.n}/${ex.total}` : ex.n, `${ex.week} in the last 7 days`) : null,
  ]));
  if (p.hidden) box.append(el("p", { class: "muted small" }, `${p.hidden} assignment${p.hidden > 1 ? "s are" : " is"} not counted yet — the answers haven't been released.`));
  if (p.wrongNow) {
    box.append(el("p", { class: "notice" }, [`${p.wrongNow} question${p.wrongNow > 1 ? "s" : ""} you got wrong last time ${p.wrongNow > 1 ? "are" : "is"} waiting. `,
      el("a", { href: "#/practise" }, "Redo my mistakes")]));
  }
  const limit = await chapterLimit(user);
  const chName = new Map();
  books.forEach((b) => (b.chapters || []).forEach((c) => chName.set(c.id, `${b.book > 5 ? `B${b.book} ` : ""}Ch ${c.no} ${c.en || ""}`.trim())));
  const table = (rows, title, chapterIds) => {
    const t = el("table", { class: "grid areas" }, [el("tr", {}, [el("th", {}, title), el("th", {}, "Answered"), el("th", {}, "Correct"), el("th", {}, ""), chapterIds ? el("th", {}, "") : null])]);
    rows.forEach(([k, n, ok]) => {
      const v = pc(ok, n);
      const prac = chapterIds && (!limit || limit.chapters.has(String(k))) ? el("button", { type: "button", class: "btn small" }, "Practise 5") : null;
      if (prac) prac.addEventListener("click", async () => {
        prac.disabled = true;
        try {
          await startSet("practice", { chapter: k, count: 5 });
        } catch (e) { toast(errMsg(e), "error"); prac.disabled = false; }
      });
      t.append(el("tr", {}, [el("td", {}, chapterIds ? chName.get(k) || `Ch ${k}` : k), el("td", {}, String(n)), el("td", {}, `${v}%`),
        el("td", { class: "barcell" }, el("span", { class: `bar ${v < 50 ? "low" : v < 75 ? "mid" : "high"}`, style: `width:${Math.max(v, 2)}%` })),
        chapterIds ? el("td", {}, prac) : null]));
    });
    return t;
  };
  const order = (a, b) => pc(a[2], a[1]) - pc(b[2], b[1]) || b[1] - a[1];
  const chRows = p.byChapter.filter((r) => r[1] >= 3).sort(order);
  if (p.byBook.length) {
    box.append(el("h3", {}, "Strengths and weak areas"),
      el("p", { class: "muted small" }, "Weakest first. Chapters appear once you have answered at least 3 of their questions."),
      el("div", { class: "areas2" }, [el("div", { class: "scroll" }, table([...p.byBook].sort(order), "Book")),
        chRows.length ? el("div", { class: "scroll" }, table(chRows, "Chapter", true)) : null]));
  }
  return box;
}
