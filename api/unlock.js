// api/unlock.js
// Runs when someone gives their email on the result screen.
//
// 1. Works out who this is. The email is turned into a keyed fingerprint
//    (HMAC-SHA256 with PERSON_HASH_SECRET, which lives only in Vercel). The
//    fingerprint, never the email, is looked up in Supabase table person_checks.
//    A known person keeps their person_code and gets the next check_number; a
//    new person gets a fresh random person_code and check 1.
// 2. Saves this check (answers under the person_code) so a later retake can be
//    compared. If there is an earlier check, its answers are re-marked with
//    today's scoring and that figure is stored beside this check. The Knee Age
//    saved at the time is never used for comparison.
// 3. Backfills email, person_code and check_number onto the Quiz Responses row
//    (matched by result_id) with SheetDB's PATCH-by-column endpoint, and the
//    code and number onto the Supabase completions row.
//
// 4. Saves the two optional tick boxes from the email step (book, help) to the
//    sheet row and the Supabase completions row.
//
// Nothing about the person is sent back to the browser. Fails soft: the user
// journey never depends on this endpoint succeeding.
import { remark, scoringVersion } from './_scoring.js';
export const config = { runtime: 'edge' };

const ANSWER_KEYS = ['metabolic', 'nutrition', 'sleep', 'stiffness', 'sitting', 'strength', 'sit_stand',
  'pain', 'injury', 'family', 'hypermobility', 'menopause', 'sport_load', 'teen_hormonal'];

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

async function emailFingerprint(email, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(email.trim().toLowerCase()));
  return Array.from(new Uint8Array(sig)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
}

function newPersonCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return 'kp-' + Array.from(bytes).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
}

// Returns { person_code, check_number } or null if linking could not be done.
async function linkPerson(resultId, email, check) {
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const KEY = process.env.SUPABASE_SERVICE_KEY;
  const SECRET = process.env.PERSON_HASH_SECRET;
  if (!SUPABASE_URL || !KEY || !SECRET) return null;
  const base = SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/';
  const headers = { 'Content-Type': 'application/json', 'apikey': KEY, 'Authorization': 'Bearer ' + KEY };

  const hash = await emailFingerprint(email, SECRET);
  const found = await fetch(base + 'person_checks?email_hash=eq.' + hash
    + '&select=person_code,check_number,result_id,age,sex,answers,pain_recovered&order=check_number.asc', { headers: headers });
  if (!found.ok) return null;
  const earlier = await found.json();

  // The same result unlocked twice (a second click, a refresh) is one check, not two.
  for (const row of earlier) {
    if (row.result_id === resultId) return { person_code: row.person_code, check_number: row.check_number };
  }

  const c = (check && typeof check === 'object') ? check : {};
  const age = Number.isFinite(Number(c.age)) && c.age !== '' && c.age !== null ? Math.round(Number(c.age)) : null;
  const kneeAge = Number.isFinite(Number(c.kneeAge)) && c.kneeAge !== '' && c.kneeAge !== null ? Math.round(Number(c.kneeAge)) : null;
  const sex = typeof c.sex === 'string' && /^[a-z]{1,12}$/.test(c.sex) ? c.sex : null;

  const last = earlier.length ? earlier[earlier.length - 1] : null;
  const personCode = last ? last.person_code : newPersonCode();
  let checkNumber = last ? last.check_number + 1 : 1;
  // Fair comparison: the previous check re-marked with the scoring in force now.
  let prevRescored = null;
  if (last && last.age !== null && last.age !== undefined) {
    try { prevRescored = remark({ age: last.age, sex: last.sex, answers: last.answers, pain_recovered: last.pain_recovered }).kneeAge; } catch (e) { prevRescored = null; }
  }

  const record = {
    person_code: personCode, email_hash: hash, check_number: checkNumber, result_id: resultId,
    age: age, sex: sex, is_teen: age !== null && age < 18, answers: cleanAnswers(c.answers),
    knee_age_at_time: kneeAge, scoring_version: scoringVersion(), prev_knee_age_rescored: prevRescored, source: 'live',
  };
  let saved = false;
  for (let attempt = 0; attempt < 2 && !saved; attempt++) {
    const ins = await fetch(base + 'person_checks', {
      method: 'POST', headers: Object.assign({ 'Prefer': 'return=minimal' }, headers), body: JSON.stringify(record),
    });
    if (ins.ok) { saved = true; break; }
    if (ins.status !== 409) return null;
    // Two checks landed at once for the same person: take the next number and try once more.
    checkNumber += 1; record.check_number = checkNumber;
  }
  if (!saved) return null;

  try {
    await fetch(base + 'completions?result_id=eq.' + encodeURIComponent(resultId), {
      method: 'PATCH', headers: Object.assign({ 'Prefer': 'return=minimal' }, headers),
      body: JSON.stringify({ person_code: personCode, check_number: checkNumber }),
    });
  } catch (e) { console.error('completions link failed:', e.message); }
  return { person_code: personCode, check_number: checkNumber };
}

export default async function handler(req) {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  };
  if (req.method === 'OPTIONS') return new Response(null, { status: 200, headers: corsHeaders });
  const ok = (msg) => new Response(JSON.stringify({ success: true, msg }), { status: 200, headers: corsHeaders });

  try {
    const body = await req.json().catch(() => ({}));
    const resultId = String(body.result_id || '').trim();
    const email = String(body.email || '').trim();
    const SHEETDB_URL = process.env.SHEETDB_URL;

    // Soft-validate: never break the user journey.
    if (!SHEETDB_URL || !resultId || !email || email.indexOf('@') < 0) return ok('skipped');
    // result_id is client-generated; keep the path segment strictly safe.
    if (!/^[A-Za-z0-9-]{8,64}$/.test(resultId)) return ok('skipped');

    let link = null;
    try { link = await linkPerson(resultId, email, body.check); } catch (e) { console.error('Person link error:', e.message); }

    // Two optional tick boxes at the email step. Only a real tick counts as yes.
    const it = (body.interests && typeof body.interests === 'object') ? body.interests : null;
    const book = !!(it && it.book === true), help = !!(it && it.help === true);
    if (it) {
      try {
        const SUPABASE_URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_KEY;
        if (SUPABASE_URL && KEY) {
          await fetch(SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/completions?result_id=eq.' + encodeURIComponent(resultId), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'apikey': KEY, 'Authorization': 'Bearer ' + KEY, 'Prefer': 'return=minimal' },
            body: JSON.stringify({ book_interest: book, help_interest: help }),
          });
        }
      } catch (e) { console.error('Interest save failed:', e.message); }
    }

    const data = { email: email };
    if (link) { data.person_code = link.person_code; data.check_number = String(link.check_number); }
    if (it) { data.book_interest = book ? 'yes' : 'no'; data.help_interest = help ? 'yes' : 'no'; }
    const res = await fetch(
      SHEETDB_URL.replace(/\/$/, '') + '/result_id/' + encodeURIComponent(resultId),
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: data }),
      }
    );
    return ok((res.ok ? 'backfilled' : 'sheetdb ' + res.status) + (link ? ', linked' : ''));
  } catch (e) {
    console.error('Unlock backfill error:', e.message);
    return ok('error');
  }
}
