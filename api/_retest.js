// api/_retest.js
// A retake through a personal link (stage 7). The link carries a person_code and
// nothing else. This saves the new check under that code and works out the fair
// comparison with the person's previous check.
//
// FAIR COMPARISON: the previous check is re-marked from its STORED ANSWERS with
// the scoring in force today (remark() from _scoring.js, generated from the quiz
// page). The Knee Age stored at the time (knee_age_at_time) is never read here,
// so nobody is shown a change that comes from the July 2026 scoring change. If
// the previous check cannot be re-marked, no comparison is given at all.
import { remark, scoringVersion } from './_scoring.js';

// The moment the recalibrated scoring reached production (12 July 2026, 20:28:13 UTC).
const RECALIBRATION_LIVE = Date.parse('2026-07-12T20:28:13Z');

const SINCE_LAST = ['strength', 'weight_loss', 'physio', 'injection', 'surgery', 'nothing', 'other'];
const ANSWER_KEYS = ['metabolic', 'nutrition', 'sleep', 'stiffness', 'sitting', 'strength', 'sit_stand',
  'pain', 'injury', 'family', 'hypermobility', 'menopause', 'sport_load', 'teen_hormonal'];

export function validPersonCode(code) {
  return typeof code === 'string' && /^kp-[0-9a-f]{20}$/.test(code);
}

export function cleanSinceLast(raw) {
  if (!Array.isArray(raw)) return '';
  const picked = SINCE_LAST.filter(function (k) { return raw.indexOf(k) >= 0; });
  // "Nothing" cannot sit beside another answer.
  if (picked.indexOf('nothing') >= 0 && picked.length > 1) return picked.filter(function (k) { return k !== 'nothing'; }).join(',');
  return picked.join(',');
}

function cleanAnswers(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const k of ANSWER_KEYS) {
    const v = raw[k];
    if (v === undefined || v === null || v === '') continue;
    if (k === 'pain') { const n = Number(v); if (Number.isInteger(n) && n >= 0 && n <= 10) out.pain = n; continue; }
    if (typeof v === 'string' && /^[a-z_]{1,24}$/.test(v)) out[k] = v;
  }
  return out;
}

function previousFor(row) {
  if (!row || row.age === null || row.age === undefined) return null;
  let r;
  try { r = remark({ age: row.age, sex: row.sex, answers: row.answers, pain_recovered: row.pain_recovered }); } catch (e) { return null; }
  if (!r || !Number.isInteger(r.kneeAge) || r.isTeen || (r.unknown && r.unknown.length)) return null;
  const when = Date.parse(row.completed_at);
  if (!Number.isFinite(when)) return null;
  // areas: the five area scores of the earlier check under today's scoring, so the
  // results page can show last check against this check, area by area.
  return { knee_age: r.kneeAge, date: new Date(when).toISOString().slice(0, 10), before_change: when < RECALIBRATION_LIVE,
    areas: { age: r.age, meno: r.menoAgeMod, domains: r.domains } };
}

// Returns null when the code is not valid or not known (the caller then treats
// the completion as an ordinary one). Otherwise:
//   { person_code, check_number, since_last, is_test, previous }
// previous is { knee_age, date, before_change, areas } or null.
export async function saveRetest(env, resultId, personCode, check, sinceLastRaw) {
  if (!validPersonCode(personCode)) return null;
  const SUPABASE_URL = env.SUPABASE_URL, KEY = env.SUPABASE_SERVICE_KEY;
  if (!SUPABASE_URL || !KEY) return null;
  const base = SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/';
  const headers = { 'Content-Type': 'application/json', 'apikey': KEY, 'Authorization': 'Bearer ' + KEY };

  const found = await fetch(base + 'person_checks?person_code=eq.' + personCode
    + '&select=email_hash,check_number,result_id,completed_at,age,sex,answers,pain_recovered,since_last,is_test&order=check_number.asc', { headers: headers });
  if (!found.ok) return null;
  const rows = await found.json();
  if (!Array.isArray(rows) || !rows.length) return null;

  const sinceLast = cleanSinceLast(sinceLastRaw);

  // The same result sent twice is one check, not two.
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].result_id === resultId) {
      return { person_code: personCode, check_number: rows[i].check_number, since_last: rows[i].since_last || '',
        is_test: !!rows[i].is_test, previous: i > 0 ? previousFor(rows[i - 1]) : null };
    }
  }

  const last = rows[rows.length - 1];
  const c = (check && typeof check === 'object') ? check : {};
  const age = Number.isFinite(Number(c.age)) && c.age !== '' && c.age !== null ? Math.round(Number(c.age)) : null;
  const kneeAge = Number.isFinite(Number(c.kneeAge)) && c.kneeAge !== '' && c.kneeAge !== null ? Math.round(Number(c.kneeAge)) : null;
  const sex = typeof c.sex === 'string' && /^[a-z]{1,12}$/.test(c.sex) ? c.sex : null;
  const previous = previousFor(last);

  const record = {
    person_code: personCode, email_hash: last.email_hash, check_number: last.check_number + 1, result_id: resultId,
    age: age, sex: sex, is_teen: age !== null && age < 18, answers: cleanAnswers(c.answers),
    knee_age_at_time: kneeAge, scoring_version: scoringVersion(),
    prev_knee_age_rescored: previous ? previous.knee_age : null,
    since_last: sinceLast || null, source: 'retest-link', is_test: !!last.is_test,
  };
  let saved = false;
  for (let attempt = 0; attempt < 2 && !saved; attempt++) {
    const ins = await fetch(base + 'person_checks', {
      method: 'POST', headers: Object.assign({ 'Prefer': 'return=minimal' }, headers), body: JSON.stringify(record),
    });
    if (ins.ok) { saved = true; break; }
    if (ins.status !== 409) return null;
    record.check_number += 1;   // two checks landed at once: take the next number, once
  }
  if (!saved) return null;
  return { person_code: personCode, check_number: record.check_number, since_last: sinceLast, is_test: !!last.is_test, previous: previous };
}
