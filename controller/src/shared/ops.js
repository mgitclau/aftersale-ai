'use strict';
// 運營管理 numbers, computed from local data only (PRD 3.6).

function startOfDay(t) { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
function startOfWeek(t) { // Monday 00:00 local time
  const d = new Date(startOfDay(t));
  const dow = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - dow);
  return d.getTime();
}

// log = { connections: [{rid,start,end}], records: [{id,at,result}] }
function computeOps({ log, now, connected, templates, usage }) {
  const t = now || Date.now();
  const day0 = startOfDay(t);
  const week0 = startOfWeek(t);
  const conns = (log && log.connections) || [];
  const recs = (log && log.records) || [];
  const today = conns.filter(c => c.start >= day0).length;
  const solved = recs.filter(r => r.result === '已解決' && r.at >= week0).length;
  // Average handling time: finished connections of the last 7 days that lasted at least 1 minute.
  const done = conns.filter(c => c.end && c.start >= t - 7 * 86400000 && c.end - c.start >= 60000);
  const avgMin = done.length ? Math.round(done.reduce((s, c) => s + (c.end - c.start), 0) / done.length / 60000) : null;
  const rank = (templates || []).map((x, i) => ({ id: x.id, title: x.title, count: (usage && usage[x.id]) || 0, i }))
    .sort((a, b) => b.count - a.count || a.i - b.i).slice(0, 8).map(({ i, ...r }) => r);
  return { connected: connected || 0, today, solvedWeek: solved, avgMin, avgSamples: done.length, rank };
}

module.exports = { computeOps, startOfDay, startOfWeek };
