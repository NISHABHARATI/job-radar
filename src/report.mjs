// Tells the page how a refresh asked for with the button is going:  node report.mjs started|done|failed <id>
import { loadPublished } from "./published.mjs";
const [what, id] = process.argv.slice(2);
if (/^[a-z0-9]{6,20}$/.test(id ?? "")) {
  const signal = (await loadPublished(process.env.JOB_RADAR_PUBLISHED))?.signal;
  const r = signal && await fetch(`${process.env.JOB_RADAR_RELAY}/${signal}/status`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: [id], what }), signal: AbortSignal.timeout(15e3) }).catch(() => null);
  console.log(r?.ok ? "reported" : "couldn't report");
}
