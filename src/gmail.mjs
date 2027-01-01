#!/usr/bin/env node
// Reads job-alert emails (Naukri, Instahyre, LinkedIn, Wellfound) from Nisha's Gmail, read-only,
// and turns each role in them into a Job Radar job. No dependencies: plain Gmail REST + OAuth.
//
//   node gmail.mjs auth    one-time sign-in (opens the browser), saves a token
//   node gmail.mjs test    prints the roles found in the last 7 days of alerts
//
// Outside the project (chmod 600):
//   ~/.config/job-radar/gmail-client.json         the Google app, shared with the original Job Radar (no one's mail access)
//   ~/.config/job-radar-nisha/gmail-address       the only mailbox this copy may read
//   ~/.config/job-radar-nisha/gmail-token.json    her sign-in, written by `auth`
import { readFile, writeFile, mkdir, chmod } from "node:fs/promises";
import { createServer } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

const DIR = join(homedir(), ".config", "job-radar-nisha");
const CLIENT = join(homedir(), ".config", "job-radar", "gmail-client.json");
// On GitHub the same three come from Actions secrets. That repo's run logs are public, so nothing about the mailbox is printed there.
const E = process.env, CLOUD = !!E.GMAIL_TOKEN;
// Google's connection sometimes stalls without closing: give up after 20 seconds and try again, up to three times.
// The whole answer is read here, so a stall halfway through counts too.
async function fetch(url, opts = {}) {
  for (let i = 0; ; i++) {
    try {
      const r = await globalThis.fetch(url, { ...opts, signal: AbortSignal.timeout(20e3) });
      return new Response(await r.arrayBuffer(), { status: r.status, headers: r.headers });
    } catch (e) { if (i === 2) throw e; }
  }
}
const expected = async () => {
  const a = (E.GMAIL_ADDRESS || await readFile(join(DIR, "gmail-address"), "utf8").catch(() => "")).trim().toLowerCase();
  if (!a) throw new Error("No Gmail address set");
  return a;
};
// Google's answer to "whose mailbox does this open?" must be the expected one
async function checkMailbox(token) {
  const r = await fetch(`${API}/profile`, { headers: { authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`Gmail profile failed: HTTP ${r.status}`);
  const got = ((await r.json()).emailAddress ?? "").toLowerCase(), want = await expected();
  if (got.replace(/\./g, "") !== want.replace(/\./g, "")) throw new Error(`Wrong Google account: this sign-in is not ${CLOUD ? "the expected one" : want}. Nothing was read or saved.`);
}
const TOKEN = join(DIR, "gmail-token.json");
const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const API = "https://gmail.googleapis.com/gmail/v1/users/me";

export const SENDERS = {
  naukri: ["naukri.com"],
  instahyre: ["instahyre.com"],
  linkedin: ["jobalerts-noreply@linkedin.com", "jobs-noreply@linkedin.com"],
  wellfound: ["hi.wellfound.com", "wellfound.com"],
};

// ---------- auth ----------
async function client() {
  const raw = JSON.parse(E.GMAIL_CLIENT || await readFile(CLIENT, "utf8").catch(() => {
    throw new Error(`No OAuth client at ${CLIENT}. See "Gmail alerts" in the README.`);
  }));
  const c = raw.installed ?? raw.web ?? raw;
  return { id: c.client_id, secret: c.client_secret };
}

export const hasToken = async () => CLOUD || readFile(TOKEN, "utf8").then(() => true, () => false);

async function auth() {
  const { id, secret } = await client(), want = await expected();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("hex");
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const redirect = `http://127.0.0.1:${server.address().port}`;
  const url = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
    client_id: id, redirect_uri: redirect, response_type: "code", scope: SCOPE,
    access_type: "offline", prompt: "consent", code_challenge: challenge, code_challenge_method: "S256", state, login_hint: want,
  });
  const code = await new Promise((resolve, reject) => {
    server.on("request", (req, res) => {
      const q = new URL(req.url, redirect).searchParams;
      if (!q.get("code") && !q.get("error")) { res.writeHead(404).end(); return; }
      const ok = q.get("state") === state && q.get("code");
      res.writeHead(200, { "content-type": "text/html" })
        .end(ok ? "<h3>Thanks. You can close this tab.</h3>" : "<h3>Sign-in failed. Close this tab and try again.</h3>");
      server.close();
      ok ? resolve(q.get("code")) : reject(new Error(q.get("error") || "state mismatch"));
    });
    console.log(`Opening Google sign-in… if nothing opens, visit:\n${url}\n`);
    if (!process.env.NO_OPEN) import("node:child_process").then(({ execFile }) => execFile("open", [url]));
  });
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: id, client_secret: secret, redirect_uri: redirect, grant_type: "authorization_code", code_verifier: verifier }),
  });
  const t = await r.json();
  if (!t.refresh_token || !t.access_token) throw new Error(`Google did not complete the sign-in (${t.error ?? r.status})`);
  await checkMailbox(t.access_token);
  await mkdir(DIR, { recursive: true });
  await writeFile(TOKEN, JSON.stringify({ refresh_token: t.refresh_token, scope: t.scope }));
  await chmod(TOKEN, 0o600);
  console.log(`Saved ${TOKEN}. Job Radar will read job alerts on every run.`);
}

async function accessToken() {
  const { id, secret } = await client();
  const { refresh_token } = JSON.parse(E.GMAIL_TOKEN || await readFile(TOKEN, "utf8"));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: id, client_secret: secret, refresh_token, grant_type: "refresh_token" }),
  });
  const t = await r.json();
  if (!t.access_token) throw new Error(`Gmail sign-in expired or was revoked (${t.error ?? r.status}). Run: node gmail.mjs auth`);
  return t.access_token;
}

// ---------- reading mail ----------
const b64 = (s) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
function bodies(part, out = { text: "", html: "" }) {
  if (part.mimeType === "text/plain" && part.body?.data && !out.text) out.text = b64(part.body.data);
  if (part.mimeType === "text/html" && part.body?.data && !out.html) out.html = b64(part.body.data);
  for (const p of part.parts ?? []) bodies(p, out);
  return out;
}
const entities = (s) => s.replace(/&nbsp;|&#160;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
  .replace(/&#39;|&#x27;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, "&");
// HTML → lines of text, links kept as [text](href), so one parser handles both kinds of mail.
export function htmlToText(html) {
  return entities(html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => ` [${inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()}](${href.replace(/&amp;/g, "&")}) `)
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr|td|th|li|h\d|table)>/gi, "\n")
    .replace(/<[^>]+>/g, " "))
    .split("\n").map((l) => l.replace(/[ \t\u00a0\u034f\u200b-\u200d]+/g, " ").trim()).filter(Boolean).join("\n");
}

// ---------- parsers: (text, subject) → [{title, company, location, url, text}] ----------
const clean = (s = "") => s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[|]/g, " ").replace(/\s+/g, " ").trim();
const linkFree = (l) => clean(l.replace(/\[[^\]]*\]\([^)]*\)/g, ""));
const title = (s) => s.replace(/(^|[\s-])([a-z])/g, (m) => m.toUpperCase());

// Naukri cuts long city lists short ("Hybrid - Hyderaba…"); the job's own link spells them out.
const CITIES = ["Bengaluru", "Hyderabad", "Pune", "Mumbai", "Gurugram", "Noida", "Delhi", "Chennai", "Kolkata", "Ahmedabad", "Kochi", "Thiruvananthapuram", "Coimbatore", "Jaipur", "Indore", "Chandigarh", "Mohali"];
function naukriPlace(shown, slug) {
  if (!/…$/.test(shown)) return /^remote$/i.test(shown) ? "Remote, India" : shown;
  const named = CITIES.filter((c) => `-${slug}-`.includes(`-${c.toLowerCase()}-`) || shown.includes(c));
  return named.length ? (/^hybrid/i.test(shown) ? "Hybrid - " : "") + named.join(", ") : `${shown} India`;
}

export const parsers = {
  naukri(text) {
    const out = [], re = /\[([^\]]+)\]\((https?:\/\/www\.naukri\.com\/jd\/([^)?\s]+)[^)\s]*)\)/g;
    const hits = [...text.matchAll(re)];
    hits.forEach((m, i) => {
      const after = text.slice(m.index + m[0].length, hits[i + 1]?.index ?? m.index + 3000);
      const info = after.split("\n").map((l) => clean(l.replace(/\[[^\]]*\]\(https?:\/\/www\.ambitionbox\.com[^)]*\)/g, "")))
        .filter((l) => l && !/^[\d.]+$/.test(l) && !/^(are these jobs relevant|yes$|no$|view all)/i.test(l));
      const yrs = m[3].match(/-(\d+)-to-(\d+)-years?-/);
      out.push({
        title: clean(m[1]), company: (info[0] ?? "").replace(/\.\.\.$/, "…"), location: naukriPlace((info[1] ?? "").replace(/\.\.\.$/, "…"), m[3]),
        url: `https://www.naukri.com/jd/${m[3]}`, text: `${yrs ? `${yrs[1]}-${yrs[2]} years of experience. ` : ""}${info.find((l) => /\d.*(?:lacs?|lakhs?|lpa)\b/i.test(l)) ?? ""}`.trim(),
      });
    });
    return out;
  },
  instahyre(text, subject) {
    // Links go through a click tracker with the real (URL-encoded) job URL inside; drop its auth token.
    const urls = new Map(), about = new Map();
    for (const m of text.matchAll(/\[([^\]]*)\]\(([^)\s]+)\)/g)) {
      let href = m[2];
      try { href = decodeURIComponent(href); } catch {}
      const j = href.match(/www\.instahyre\.com\/job-(\d+)-([a-z0-9-]+?)\/?(?:[?&%]|$)/);
      if (!j) continue;
      urls.set(j[1], j[2]);
      // The card's link wraps the company blurb and the skill tags: keep that text for scoring.
      if (m[1].length > (about.get(j[1])?.length ?? 0)) about.set(j[1], clean(m[1]).replace(/^apply here\s*/i, ""));
    }
    const one = subject?.match(/^Job \| (.+) at (.+?) \((.+)\)\s*$/);
    return [...urls].map(([id, slug]) => {
      const skills = about.get(id) ?? "";
      const [t, rest = ""] = slug.split("-at-");
      const parts = rest.split("-");
      return {
        title: one && urls.size === 1 ? one[1] : title(t.replace(/-/g, " ")),
        company: one && urls.size === 1 ? one[2] : title(parts.slice(0, -1).join(" ") || rest.replace(/-/g, " ")),
        location: one && urls.size === 1 ? one[3] : title(parts.at(-1) ?? ""),
        url: `https://www.instahyre.com/job-${id}-${slug}/`, text: skills,
      };
    });
  },
  linkedin(text) {
    const out = [];
    for (const sec of text.split(/\n-{10,}\n/)) {
      const m = sec.match(/(?:View job:\s*|\()https:\/\/www\.linkedin\.com\/(?:comm\/)?jobs\/view\/(\d+)/);
      if (!m || /your application was sent|your saved job|application (was )?viewed/i.test(sec)) continue;
      const lines = sec.slice(0, m.index).split("\n").map(linkFree)
        .filter((l) => l && !/https?:|www\.|^hi\b|is hiring|based on your alert|connections?$|actively hiring|apply with|alum(?:ni)?\b|^promoted|^easy apply|school|^\d+ (applicants|connection)|^new$|^see all|^view job|manage alerts|expand your search|recommendations based|jobs you may|^\w+ jobs$/i.test(l));
      if (lines.length < 3) continue;
      const [t, company, location] = lines.slice(-3);
      out.push({ title: t, company, location, url: `https://www.linkedin.com/jobs/view/${m[1]}/`, text: "" });
    }
    return out;
  },
  wellfound(text) {
    const out = [];
    const re = /Learn More\s*\n?\s*<?(https:\/\/wellfound\.com\/[^\s>]+)>?/g;
    let start = 0;
    for (const m of text.matchAll(re)) {
      const block = text.slice(start, m.index).split("\n").map((l) => l.trim()).filter(Boolean);
      start = m.index + m[0].length;
      const slug = m[1].match(/job_listing_slug=(\d+-[a-z0-9-]+)/)?.[1];
      if (!slug) continue; // promoted ads only carry an opaque click-tracking link
      const firm = block.findIndex((l) => / \/ [\d,+-]+ Employees/.test(l));
      if (firm < 1) continue;
      const facts = block.slice(firm + 1).join(" ").split("|").map((s) => s.trim());
      const loc = facts.find((f) => /remote|office|onsite|hybrid|,/i.test(f) && !/years? of exp/.test(f)) ?? "";
      const yrs = facts.find((f) => /years? of exp/.test(f)) ?? "";
      out.push({
        title: block[firm - 1], company: block[firm].split(" / ")[0], location: loc.replace(/^(in office|onsite or remote|remote only|hybrid),\s*/i, ""),
        url: `https://wellfound.com/jobs/${slug}`, text: `${yrs.replace(/years? of exp/, "years of experience")}. ${facts.join(" ")}`,
      });
    }
    return out;
  },
};
const VIA = { naukri: "Naukri", instahyre: "Instahyre", linkedin: "LinkedIn", wellfound: "Wellfound" };
const kindOf = (from) => Object.entries(SENDERS).find(([, list]) => list.some((s) => from.toLowerCase().includes(s)))?.[0];

// Every role in alert emails from the last `days` days. Parsed messages are cached by id.
export async function alertJobs({ days = 7, cacheFile } = {}) {
  const token = await accessToken();
  await checkMailbox(token);
  const h = { authorization: `Bearer ${token}` };
  const cache = cacheFile ? JSON.parse(await readFile(cacheFile, "utf8").catch(() => "{}")) : {};
  const q = `from:(${Object.values(SENDERS).flat().join(" OR ")}) newer_than:${days}d`;
  const ids = [];
  for (let page; ids.length < 400;) {
    const r = await fetch(`${API}/messages?${new URLSearchParams({ q, maxResults: "100", ...(page ? { pageToken: page } : {}) })}`, { headers: h });
    if (!r.ok) throw new Error(`Gmail list failed: HTTP ${r.status} ${CLOUD ? "" : (await r.text()).replace(/\s+/g, " ").slice(0, 200)}`);
    const j = await r.json();
    ids.push(...(j.messages ?? []).map((m) => m.id));
    if (!(page = j.nextPageToken)) break;
  }
  const counts = {};
  for (const id of ids) {
    if (!cache[id]) {
      const r = await fetch(`${API}/messages/${id}?format=full`, { headers: h });
      if (!r.ok) continue;
      const m = await r.json();
      const hdr = (n) => m.payload?.headers?.find((x) => x.name.toLowerCase() === n)?.value ?? "";
      const kind = kindOf(hdr("from"));
      const { text, html } = bodies(m.payload ?? {});
      // LinkedIn and Wellfound send a usable text/plain part; Naukri and Instahyre are read from HTML.
      const body = kind === "linkedin" || kind === "wellfound" ? (text || htmlToText(html)) : (html ? htmlToText(html) : text);
      let jobs = [];
      try { jobs = kind ? parsers[kind](body, hdr("subject")) : []; } catch (e) { console.warn(`  ! could not read a ${kind} alert: ${e.message}`); }
      cache[id] = { kind, date: new Date(+m.internalDate).toISOString(), jobs };
    }
    const c = cache[id];
    counts[c.kind] = (counts[c.kind] ?? 0) + c.jobs.length;
  }
  const cutoff = Date.now() - 30 * 864e5;
  for (const [id, c] of Object.entries(cache)) if (new Date(c.date) < cutoff) delete cache[id];
  if (cacheFile) await writeFile(cacheFile, JSON.stringify(cache));
  const jobs = ids.map((id) => cache[id]).filter((c) => c?.kind).flatMap((c) =>
    c.jobs.filter((j) => j.title && j.company && ![j.title, j.company, j.location].some((f) => /https?:|token|www\./i.test(f ?? ""))).map((j) => ({ ...j, via: VIA[c.kind], posted: c.date, remote: /remote/i.test(j.location) })));
  return { jobs, messages: ids.length, counts };
}

// Whole messages matching a search, for the tracker (tracker.mjs).
export async function searchMessages(q, { max = 200 } = {}) {
  const token = await accessToken();
  await checkMailbox(token);
  const auth = { authorization: `Bearer ${token}` };
  // Gmail answers 403/429 when asked too fast: wait and try again, up to 4 times
  const gently = async (url, opts) => { for (let i = 0; ; i++) { const r = await fetch(url, opts); if (![403, 429].includes(r.status) || i === 3) return r; await new Promise((ok) => setTimeout(ok, 4000 * (i + 1))); } };
  const h = auth;
  const ids = [];
  for (let page; ids.length < max;) {
    const r = await gently(`${API}/messages?${new URLSearchParams({ q, maxResults: "100", ...(page ? { pageToken: page } : {}) })}`, { headers: h });
    if (!r.ok) throw new Error(`Gmail list failed: HTTP ${r.status} ${CLOUD ? "" : (await r.text()).replace(/\s+/g, " ").slice(0, 200)}`);
    const j = await r.json();
    ids.push(...(j.messages ?? []).map((m) => m.id));
    if (!(page = j.nextPageToken)) break;
  }
  const out = [], todo = ids.slice(0, max);
  // five at a time: one by one, two months of mail takes minutes
  await Promise.all(Array.from({ length: 5 }, async () => { for (let id; (id = todo.shift());) {
    const r = await gently(`${API}/messages/${id}?format=full`, { headers: h });
    if (!r.ok) continue;
    const m = await r.json();
    const hdr = (n) => m.payload?.headers?.find((x) => x.name.toLowerCase() === n)?.value ?? "";
    const { text, html } = bodies(m.payload ?? {});
    // some mail (LinkedIn's application updates) has a text part with only the footer: read the HTML part then
    const real = text.replace(/https?:\S+/g, "").replace(/\s+/g, " ").length;
    out.push({ id, date: new Date(+m.internalDate).toISOString(), from: hdr("from"), subject: hdr("subject"), body: html && real < 700 ? htmlToText(html) : text || htmlToText(html) });
  } }));
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2];
  if (cmd === "auth") await auth();
  else if (cmd === "test") {
    const { jobs, messages, counts } = await alertJobs({ days: 7 });
    console.log(`${messages} alert emails, ${jobs.length} roles`, counts);
    for (const j of jobs.slice(0, 40)) console.log(`  [${j.via}] ${j.title} — ${j.company} — ${j.location}`);
  } else console.log("usage: node gmail.mjs auth | test");
}
