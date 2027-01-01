// Reads job-application mail from Nisha's Gmail (read-only) and keeps her tracker up to date: new applications are added, and
// rejections, interview steps and offers change the status. It never sends, labels, archives or deletes mail.
// Runs on GitHub. The locked tracker-data.js on the site is the only copy of the record, so no two machines can disagree.
// Adapted from ../job-radar/tracker.mjs: a fix to how mail is read belongs in both.
//
//   node tracker.mjs <tracker-data.js> [--days 14] [--dry]
import { readFile, writeFile } from "node:fs/promises";
import { pbkdf2Sync, randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { searchMessages } from "./gmail.mjs";
import { passcode } from "./published.mjs";

const args = process.argv.slice(2), FILE = args[0];
const DRY = args.includes("--dry"), CLOUD = !!process.env.GMAIL_TOKEN;
const DAYS = +(args[args.indexOf("--days") + 1] || 0) || 3;
const day = (iso) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const short = (iso) => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });

// ---------- the record, locked with the site passcode ----------
const code = await passcode(), ITER = 600000;
async function load() {
  const src = await readFile(FILE, "utf8").catch((e) => { if (e.code === "ENOENT") return ""; throw e; });
  const window = {};
  if (src) new Function("window", src)(window);
  const E = window.TRACKER_ENCRYPTED;
  if (!E) return { rows: [], seen: {}, log: [] };
  // can't be opened (the passcode was changed elsewhere): stop, rather than start an empty tracker over it
  const b = Buffer.from(E.data, "base64"), d = createDecipheriv("aes-256-gcm", pbkdf2Sync(code, Buffer.from(E.salt, "base64"), E.iter, 32, "sha256"), Buffer.from(E.iv, "base64"));
  d.setAuthTag(b.subarray(-16));
  return { ...JSON.parse(Buffer.concat([d.update(b.subarray(0, -16)), d.final()])), salt: E.salt };
}
async function save({ salt = randomBytes(16).toString("base64"), ...record }) {
  const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", pbkdf2Sync(code, Buffer.from(salt, "base64"), ITER, 32, "sha256"), iv);
  const data = Buffer.concat([c.update(JSON.stringify(record), "utf8"), c.final(), c.getAuthTag()]).toString("base64");
  await writeFile(FILE, `// Nisha's tracker, encrypted. The site passcode opens it.\nwindow.TRACKER_ENCRYPTED = ${JSON.stringify({ v: 1, salt, iter: ITER, iv: iv.toString("base64"), data })};\n`);
}
const data = await load().catch(() => { console.error("tracker: couldn't open the tracker with this passcode; left as it is"); process.exit(1); });

// ---------- reading one email ----------
const RANK = { Applied: 0, "In process": 1, "Waiting on recruiter": 1, "Awaiting decision": 2, Offer: 3, Rejected: 3 };
const REJECT = /unfortunately|not (?:to )?(?:be )?mov(?:e|ing) forward|(?:decided|chosen|elected) (?:not )?to (?:move forward|proceed|pursue|progress) (?:with )?(?:other|another|candidates)|regret to inform|will not be (?:progressing|proceeding|moving)|no longer (?:under )?consider|not been (?:selected|shortlisted)|other candidates (?:whose|who)|(?:decided|chose) to go (?:ahead )?with (?:another|other)|(?:position|role)\b[^.]{0,90} has (?:now |already )?been filled|(?:have|has) filled th(?:is|e) (?:position|role)|(?:moving|moved) forward with other (?:candidates|applicants)|not (?:a|the right) (?:fit|match) at this time|unable to (?:offer|move)/i;
// said outright, so words like "you may qualify for other roles" later in the sentence don't soften it
const UNMET = /you (?:haven['’]t|have not|did not|didn['’]t|do not|don['’]t) me?et the requirements/i;
const OFFER = /pleased to (?:extend|offer you)|(?:job )?offer letter|extend (?:you )?an offer|congratulations[^.]{0,40}offer/i;
const STEP = /interview|assessment|coding (?:test|challenge|round)|hackerrank|codility|hackerearth|online test|next step|schedul(?:e|ing) (?:a|your)|screening call|technical round|shortlisted/i;
const APPLIED = /thank(?:s| you) for (?:your )?(?:applying|application|interest|online submission|submitting)|(?:received|receipt of) your (?:job )?application|application (?:received|confirmation|submitted)|has your application|application was sent|application is in good hands|we have received your|successfully applied|your application (?:to|for|with)/i;
// Not about one application: codes, surveys, profiles, alerts, newsletters, mail you sent.
const SKIP = /\bOTP\b|application draft|^(?:pending|reminder):|, your .+ application at |you have been referred|verification code|one[- ]time (?:pass|code)|feedback on your|candidate profile|account (?:created|activation)|reset your password|job alert|new jobs posted|jobs you may|recommended jobs|weekly digest|newsletter|talent community|referral request|resume worded/i;

// Applicant-tracking systems send for many companies: their name says nothing about the employer.
const ATS = /myworkday|workday|greenhouse|lever\.co|ashbyhq|oracle\.com|oraclecloud|successfactors|dayforce|kekamail|keka|smartrecruiters|icims|taleo|jobvite|linkedin|naukri|instahyre|wellfound|applytojob|freshteam|zohorecruit|darwinbox|eightfold|phenom|avature|jobs2web|gmail\.com|google\.com$/i;
const GENERIC_NAME = /^(?:workday|linkedin|no-?reply|noreply|notify|notifications?|careers?|recruiting|talent|hr|jobs?|human resources|donotreply|do not reply|hiring team|the hiring team|team)$/i;

const cleanCompany = (s) => s.replace(/["'“”\\]|^\W*@/g, "").replace(/\b(?:careers?|recruiting|recruitment|talent(?: acquisition)?(?: at)?|global talent acquisition|human resources|hr|workday notification|notification|donotreply|do not reply|no-?reply|hiring team|team|jobs|people)\b/gi, " ")
  .replace(/\s+/g, " ").replace(/^[\s,–-]+|[\s,.!–-]+$/g, "").trim()
  .replace(/^(.+?)(?:\s+(?:private|pvt\.?|limited|ltd\.?|inc\.?|llc|& co\.?|co\.|technologies|software|operating|india|solutions|services))+$/i, "$1");
const SPELLED = { bny: "BNY", lowes: "Lowe’s", phonepe: "PhonePe", opentext: "OpenText" };
const titleCase = (s) => SPELLED[s.toLowerCase()] ?? (s === s.toUpperCase() && s.length > 3 ? s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : s);

// Mail whose layout names both the company and the role outright. Tried before the looser patterns below.
const NO_ROLE = "Role not named in the email";
const plain = (s) => s.replace(/[\u200b-\u200d\ufeff]/g, "").replace(/&nbsp;|\u00a0/g, " ").replace(/&amp;/g, "&").replace(/&rsquo;/g, "’");
const subjectOf = (m) => m.subject.replace(/\s+/g, " ").replace(/^(?:re|fwd?):\s*/i, "").trim();
function known(m) {
  const subj = subjectOf(m);
  let x;
  const text = plain(m.body).replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ");
  if ((x = subj.match(/applying to (.+?) - \d{4,} - (.+)$/i))) return { company: x[1], role: x[2] };
  if ((x = text.match(/(?:applying|application) for the (.{3,90}?) (?:position|role) at ([A-Z][\w&.'’ -]{1,40}?)[.!,]/))) return { role: x[1], company: x[2] };
  if ((x = text.match(/interest in joining ([A-Z][\w&.'’ ()-]{1,60}?) and /))) return { company: x[1], role: "" };
  // Workday sends for many companies, and the address says which: target@myworkday.com
  const tenant = m.from.match(/([\w.-]+)@myworkday\.com/i)?.[1];
  if (tenant && !/^(?:workday|no-?reply|donotreply|notification)/i.test(tenant) && !/Thermo Fisher/i.test(subj)) return { company: tenant[0].toUpperCase() + tenant.slice(1), role: text.match(/application for (?:the )?(?:role of |position )?(.{3,90}?)(?: - \d{5,})? ?(?:role|position|\.)/i)?.[1] ?? "" };
  if (/@linkedin\.com/i.test(m.from)) {
    // "Your application was sent to <company>", then the role and the company again, each on its own line
    const lines = plain(m.body).split("\n").map((l) => l.trim()).filter(Boolean);
    const i = lines.findIndex((l) => /^Your application was sent to /.test(l));
    const company = lines[i]?.replace(/^Your application was sent to /, "");
    if (i >= 0 && lines[i + 2] === company) return { company, role: lines[i + 1] };
    if ((x = subj.match(/^Your application to (.+) at (.+)$/))) return { role: x[1], company: x[2] };
  }
  if ((x = subj.match(/^(.{2,50}?): Update on your application [–-] (.+)$/i))) return { company: x[1], role: x[2] };
  if ((x = subj.match(/received your (?:resume|application) for the (.+?) (?:position|role) (?:with|at) (.+?)!?$/i))) return { role: x[1], company: x[2] };
  if ((x = subj.match(/interest in (?:[A-Z]{1,3}-?)?\d{4,}\s*[–-]\s*(.+) at (.+)$/))) return { role: x[1], company: x[2] };
  return null;
}

const companyOf = (m) => rawCompany(m)?.replace(/["“”\\]/g, "").replace(/^Harmonicinc$/, "Harmonic").trim() || null;
function rawCompany(m) {
  const k = known(m);
  if (k) return titleCase(/@linkedin\.com/i.test(m.from) ? k.company : cleanCompany(k.company) || k.company);
  const subj = subjectOf(m);
  const pats = [
    /(?:applying|application|applied|interest|submission) (?:was sent )?(?:to|in|at|with) ([A-Z][\w&.' -]{1,50}?)(?:[,!.]| - |\s*\||$|, Nisha)/,
    /@ ([A-Z][\w&.' -]{1,40})$/,
    /\bat ([A-Z][\w&.' -]{1,50}?)(?:[,!.]|$)/,
    /application with ([A-Z][\w&.' -]{1,40}?)(?:[,!.]|$)/,
    /^([A-Z][\w&.' -]{1,40}?) - Thank you/i,
    /^([A-Z][\w&.' -]{1,40}?) (?:has your application|would like)/,
  ];
  for (const p of pats) { const x = subj.match(p)?.[1]; if (x && !GENERIC_NAME.test(x.trim())) return titleCase(cleanCompany(x)); }
  const name = m.from.replace(/<.*>/, "").replace(/["\\]/g, "").trim();
  const domain = (m.from.match(/@([^>\s]+)/)?.[1] ?? "").toLowerCase();
  const cleaned = cleanCompany(name);
  const fromDomain = () => { if (!domain || ATS.test(domain)) return null; const base = domain.split(".").filter((p) => !/^(?:talent|careers?|mail|email|jobs|recruit\w*|jobalerts?|people|hire|workflow|notifications?|noreply\d*|us|eu|com|in|co|io|net|org|bank)$/.test(p))[0]; return base ? base[0].toUpperCase() + base.slice(1).replace(/inc$/, "") : null; };
  // a recruiter writing from the company's own domain: the domain names the company, not the person
  const dom = fromDomain();
  if (dom && cleaned && !sameCo(dom, cleaned)) return dom;
  if (cleaned && !GENERIC_NAME.test(cleaned) && !/@/.test(cleaned) && !/\b(?:xWF)\b/.test(name)) return titleCase(cleaned);
  if (domain && !ATS.test(domain)) { const base = domain.split(".").filter((p) => !/^(?:talent|careers?|mail|email|jobs|recruit\w*|jobalerts?|people|hire|workflow|notifications?|noreply\d*|us|eu|com|in|co|io|net|org|bank)$/.test(p))[0]; if (base) return base[0].toUpperCase() + base.slice(1); }
  return null;
}

const JOB = /engineer|developer|engr\b|\bsde\b|\bswe\b|programmer|architect|\bmts\b|technical staff|consultant|analyst/i;
const tidyRole = (r) => r.replace(/^(?:the )?(?:following )?position(?: of)?\s*[:–-]?\s*/i, "").replace(/^(?:R-?)?\d{5,} - /i, "").replace(/\s*\(Job number: \d+\)|\s+has been received$| - \d{5,}$/gi, "")
  .replace(/_/g, " ").replace(/\s+(?:opportunity|position|role)$/i, "").replace(/\s+\)/g, ")").trim();
function roleOf(m) { const r = tidyRole(rawRole(m)); return /^(?:the|a|an|a job)$/i.test(r) ? "" : r; }
function rawRole(m) {
  const k = known(m);
  if (k) return k.role.replace(/ \| [A-Z][a-z]+$/, "").trim(); // "… | Bengaluru": the city is not part of the title
  const s = m.subject.replace(/^(?:re|fwd?):\s*/i, "");
  const named = plain(m.body).replace(/\s+/g, " ").match(/(?:the position of|to apply for the) ([A-Z].{2,80}?)(?: \([^)]*\d[^)]*\))? (?:for which|position\b)/)?.[1];
  if (named) return named;
  const pats = [
    /application for (?:the )?(.+?) (?:received|position|role|at\b)/i,
    /application(?: received)?:\s*(.+?) at /i,
    /your (.+?) application with/i,
    /application for (?:job )?(?:\d+ - )?(.+?)(?: - \d+)?$/i,
    /[–-] (.+?) at [A-Z]/,
    /process for (.+?) @/i,
  ];
  for (const p of pats) { const x = s.match(p)?.[1]; if (x && x.length < 90 && !/your|thank/i.test(x)) return x.trim(); }
  // the wordings employers use in the message itself; only kept when it reads like a job title
  const body = plain(m.body).replace(/[ \t]+/g, " ");
  for (const p of [
    /for the following role:\s*(.+?)(?: \d{6,})?\s*\./i,
    /(?:applying|application|interest)[^.!?\n]{0,30}? (?:for|to|in) (?:the )?(?:position of |role of )?([^.!?\n]{3,90}?) (?:position|role|opening)\b/i,
    /joining us as an? ([^.\n]{3,80}?)\s*\./i,
    /application for (?:the )?([^.\n]{3,80}?)(?:,? and (?:are|is|our|we)\b|\s*\n|\.)/i,
  ]) { const x = body.match(p)?.[1]?.trim(); if (x && JOB.test(x)) return x.replace(/ - \d{5,}$/, "").replace(/^(?:our|an?) /i, ""); }
  const b = m.body.match(/(?:for|to) the (?:position of |role of )?["“]?([A-Z][\w ,()/&+.-]{3,80}?)["”]? (?:position|role|opening|job)/);
  return b?.[1]?.trim() ?? "";
}
const jobNumber = (s) => s.match(/\b(\d{5,})\b/)?.[1] ?? null;

// "If you don't hear from us, we're not moving forward" is not a rejection: only count plain statements.
const says = (re, text) => text.split(/(?<=[.!?])\s+|\n+/).some((sentence) => re.test(sentence) && !/\b(?:if|unless|should|in case|may|might|whether)\b/i.test(sentence));
function classify(m) {
  const subj = m.subject, text = `${subj}\n${m.body.slice(0, 6000)}`;
  if (SKIP.test(subj) || /@gmail\.com/i.test(m.from) || /^(?:re|fwd?):/i.test(subj)) return null;
  const rejected = says(REJECT, text) || UNMET.test(text);
  if (says(OFFER, text) && !rejected) return "Offer";
  if (rejected) return "Rejected";
  if (STEP.test(subj) && !APPLIED.test(subj)) return "In process";
  if (APPLIED.test(text)) return "Applied";
  return null;
}

// ---------- matching an email to a row ----------
const ALIAS = { amex: "americanexpress", hpe: "hewlettpackardenterprise", jpmc: "jpmorganchase", jpmorgan: "jpmorganchase", ge: "gehealthcare" };
const normCo = (s) => { const n = normCo0(s); return ALIAS[n] ?? n; };
const normCo0 = (s) => (s ?? "").toLowerCase().replace(/\(.*?\)/g, "").replace(/&|\band\b|\b(?:co|inc|ltd|llc|limited|private|pvt|corp|corporation|india|software|technologies|global|group)\b/g, " ").replace(/[^a-z0-9]/g, "");
const sameCo = (a, b) => { const x = normCo(a), y = normCo(b); return !!x && !!y && (x === y || (Math.min(x.length, y.length) >= 4 && (x.startsWith(y) || y.startsWith(x)))); };
const words = (s) => new Set((s ?? "").toLowerCase().replace(/\b(?:i{1,3}|iv|2|3)\b/g, (w) => ({ i: "1", ii: "2", iii: "3", iv: "4" }[w] ?? w)).split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !/^(?:the|and|for|of|engineer|engineering|software|developer|development|sde|swe)$/.test(w)));
const overlap = (a, b) => { const A = words(a), B = words(b); if (!A.size || !B.size) return 0; let n = 0; for (const w of A) if (B.has(w)) n++; return n / Math.min(A.size, B.size); };

function bestRow(rows, company, role, num) {
  const cands = rows.filter((r) => sameCo(r.company, company));
  if (!cands.length) return null;
  if (num) { const hit = cands.find((r) => r.role.includes(num) || r.jobNumber === num); if (hit) return hit; }
  const scored = cands.map((r) => ({ r, s: role ? overlap(r.role, role) : 0 })).sort((a, b) => b.s - a.s || (b.r.applied ?? "").localeCompare(a.r.applied ?? ""));
  if (role && scored[0].s >= 0.5) return scored[0].r;
  if (cands.length === 1) return cands[0];
  // several roles at one company and no way to tell: the most recent one still open
  return scored.map((x) => x.r).filter((r) => r.status !== "Rejected").sort((a, b) => (b.applied ?? "").localeCompare(a.applied ?? ""))[0] ?? null;
}

export { classify, companyOf, roleOf };
// ---------- run ----------
const q = `newer_than:${DAYS}d -category:promotions -category:social -from:(jobalerts-noreply@linkedin.com OR naukri.com OR instahyre.com OR wellfound.com) (application OR applying OR applied OR interview OR assessment OR candidacy OR "next step" OR offer OR "your interest")`;
let msgs;
try { msgs = await searchMessages(q, { max: 150 }); }
catch (e) { console.error(`tracker: ${e.message}`); process.exit(1); }
msgs.sort((a, b) => a.date.localeCompare(b.date)); // oldest first, so a rejection lands after its confirmation
const changes = [];
for (const m of msgs) {
  if (data.seen[m.id]) continue;
  const status = classify(m);
  const company = status && companyOf(m);
  if (!status || !company) { data.seen[m.id] = day(m.date); continue; }
  const role = roleOf(m), num = jobNumber(m.subject), d = day(m.date), mail = `https://mail.google.com/mail/u/0/#all/${m.id}`;
  const row = bestRow(data.rows, company, role, num);
  // a later email names the role the first one left out
  const unnamed = row?.role === NO_ROLE;
  if (unnamed && role) { row.was ??= { company: row.company, role: row.role }; row.role = role; row.rev = Date.now(); }
  if (status === "Applied") {
    // the same application seen again (a second confirmation, or LinkedIn plus the company)
    if (row && (!role || unnamed || overlap(row.role, role) >= 0.5 || (num && row.role.includes(num)) || (!(words(row.role).size && words(role).size) && Math.abs(new Date(row.applied) - new Date(d)) < 4 * 864e5))) { data.seen[m.id] = d; continue; }
    const r = { id: "g" + m.id, company, role: role || NO_ROLE, applied: d, status: "Applied", updated: d, next: /^complete your application/i.test(m.subject) ? "Finish the application (see the email)" : "Wait", mail, jobNumber: num ?? undefined, rev: Date.now() };
    data.rows.unshift(r);
    changes.push(`New: ${company}${role ? `, ${role}` : ""}`);
  } else if (row) {
    // only move forward, and never let an older email undo something newer in the row
    if (row.status === status || (row.status === "Rejected" && status !== "Offer") || RANK[status] <= RANK[row.status] || (row.updated && d < row.updated)) { data.seen[m.id] = d; continue; }
    const was = row.status;
    Object.assign(row, { status, updated: d, mail, rev: Date.now(),
      next: status === "Rejected" ? `Rejection email ${short(m.date)}` : status === "Offer" ? `Offer email ${short(m.date)}: reply` : `${m.subject.slice(0, 90)} (${short(m.date)})` });
    changes.push(`${company}: ${was} → ${status}`);
  } else {
    const r = { id: "g" + m.id, company, role: role || NO_ROLE, applied: d, status, updated: d, mail, jobNumber: num ?? undefined, rev: Date.now(),
      next: status === "Rejected" ? `Rejection email ${short(m.date)}` : `${m.subject.slice(0, 90)} (${short(m.date)})` };
    data.rows.unshift(r);
    changes.push(`New: ${company} (${status})`);
  }
  data.seen[m.id] = d;
}
// forget message ids older than 60 days: the search never looks that far back
const cutoff = day(Date.now() - 60 * 864e5);
for (const [id, d] of Object.entries(data.seen)) if (d < cutoff) delete data.seen[id];

// the run logs on GitHub are public: no company names, no counts
console.log(CLOUD ? "tracker: read" : `tracker: ${msgs.length} emails checked, ${changes.length} change${changes.length === 1 ? "" : "s"}`);
if (!CLOUD) for (const c of changes) console.log(`  ${c}`);
if (DRY) { console.log(JSON.stringify(data.rows.map((r) => [r.company, r.role, r.applied, r.status, r.next]), null, 0).replace(/\],/g, "],\n")); process.exit(0); }
data.log = [...changes.map((c) => ({ at: new Date().toISOString(), change: c })), ...(data.log ?? [])].slice(0, 200);
data.checkedAt = new Date().toISOString();
await save(data);
