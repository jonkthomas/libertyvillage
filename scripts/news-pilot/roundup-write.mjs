import fs from 'node:fs';
import path from 'node:path';
import { generateDraftWithModel, parseModelJson, resolveModelProvider } from './draft-model.mjs';
import { evidenceStatesClock, roundupCoverageFromPack } from './roundup-verify.mjs';
import { roundupSlug } from './roundup.mjs';
import { lintPost } from '../blog-lint.mjs';
import { voiceWarningEvent } from '../lib/lv-voice-lint.mjs';
import { assertRoundupModelProvider } from '../content/roundup-mode.mjs';

const unsafeImpact = /\b(?:crowd(?:s|ing)?|congestion|detours?|traffic disruption|parking restrictions?|road closures?)\b/i;
const unsafeCopy = /\b(?:crime|murder|stabbing|robbery|election|candidate|vote for)\b/i;
// Fail-closed copy guard (Fable L1): bidi overrides/isolates, default-ignorable
// invisibles and C0/C1 controls must never reach public Markdown. Supported
// whitespace (space, tab, newline) and ordinary glyphs are untouched; rejection,
// not mutation.
const unsafeControls = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFE00-\uFE0F\uFEFF\uFFF9-\uFFFB\uFFFE\uFFFF\u061C]/;
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max;
// Writer and reviewers see only evidence-bound facts. The reasoner's `what`
// summary and a clock the verifier kept only for eligibility are model or
// record normalizations, not item-bound proof, so neither reaches copy: an
// unsupported clock leaves a date-only event (the pack itself is unchanged).
const copyWhen = (unit) => {
  const when = unit.when;
  if (!when?.startTime && !when?.endTime) return when;
  const startTime = when.startTime && evidenceStatesClock(unit.evidence, when.date, when.startTime, 'start')
    ? when.startTime : null;
  const endTime = startTime && when.endTime &&
    evidenceStatesClock(unit.evidence, when.endDate || when.date, when.endTime, 'end') ? when.endTime : null;
  return { ...when, startTime, endTime };
};
const compact = (unit) => ({ unitId: unit.identityKey, subject: unit.subject,
  verdict: unit.verdict, when: copyWhen(unit), date: unit.date, itemType: unit.itemType,
  evidence: unit.evidence, citations: unit.citations,
  people: unit.people });

export function checkRoundupDraft(draft, units) {
  const errors = [];
  if (!text(draft?.intro, 450) || !Array.isArray(draft?.units) || draft.units.length !== units.length) errors.push('draft-shape');
  if (typeof draft?.intro === 'string' && unsafeControls.test(draft.intro)) errors.push('unsafe-control-chars');
  const ids = new Set();
  for (const entry of draft?.units || []) {
    const unit = units.find((u) => u.identityKey === entry?.unitId);
    if (!unit || ids.has(entry.unitId) || !text(entry.heading, 120) || !text(entry.body, 650)) { errors.push('unit-shape'); continue; }
    ids.add(entry.unitId);
    if (unsafeControls.test(`${entry.heading} ${entry.body}`)) errors.push('unsafe-control-chars');
    if (/https?:\/\/|\]\(/.test(`${entry.heading} ${entry.body}`)) errors.push('writer-link');
    if (unsafeCopy.test(`${entry.heading} ${entry.body}`)) errors.push('risk-wording');
    if (unsafeImpact.test(entry.body) && !unit.verifiedImpact && !['road', 'transit'].includes(unit.itemType) &&
        !units.some((u) => ['road', 'transit'].includes(u.itemType) && u.date === unit.date)) errors.push('unsupported-impact');
    if (unit.verdict === 'adjacent' && /\bin Liberty Village\b/i.test(entry.body)) errors.push('wrong-place');
    if (unit.verdict === 'core' && /\bnear Liberty Village\b/i.test(entry.body)) errors.push('wrong-place');
  }
  return errors;
}

export async function selectRoundupReviewer({ author, env = process.env, callModel = generateDraftWithModel,
  deadline = Date.now() + 600_000, resolve = resolveModelProvider } = {}) {
  const candidates = [...new Set([env.ROUNDUP_REVIEW_PROVIDER, 'openrouter', 'google-gemini', 'deepseek', 'anthropic'].filter(Boolean))];
  for (const id of candidates) {
    if (id === author.provider?.id) continue;
    const selected = await resolve(env, { prefer: id });
    if (!selected.ok || selected.provider.id !== id) continue;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      assertRoundupModelProvider(selected);
      const probe = await callModel({ resolved: selected, system: 'Return only valid JSON with quoted keys: {"ok":true}.',
        userText: '{}', maxTokens: 256, reasoningEffort: 'low', timeoutMs: Math.min(20_000, remaining) });
      if (probe.ok && parseModelJson(probe.text).value?.ok === true) return selected;
    } catch { /* failed probe: try another distinct provider, never reuse it */ }
  }
  throw new Error('roundup_independent_reviewer_unavailable');
}

async function jsonCall(callModel, resolved, system, user, maxTokens = 7000) {
  const result = await callModel({ resolved, system, userText: JSON.stringify(user), maxTokens, reasoningEffort: 'low', timeoutMs: 90_000 });
  if (!result?.ok) throw new Error(`roundup_model_failed:${result?.error || 'unknown'}`);
  const parsed = parseModelJson(result.text);
  if (!parsed.ok) throw new Error('roundup_model_invalid_json');
  return parsed.value;
}

const findingString = (value) => typeof value === 'string' && Boolean(value.trim());
const findingObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const factProblems = new Set(['unsupported', 'wrong-date', 'wrong-place', 'overclaim', 'missing-attribution']);
const riskProblems = new Set(['wrong-place', 'unsupported-impact', 'wrong-date', 'tone']);
const validFactFinding = (finding, known) => findingObject(finding) && known.has(finding.unitId) &&
  findingString(finding.sentence) && factProblems.has(finding.problem) && findingString(finding.fix);
const validRiskFinding = (finding, known) => findingObject(finding) && known.has(finding.unitId) &&
  (finding.problem === 'private-individual' ? findingString(finding.person) :
    riskProblems.has(finding.problem) && findingString(finding.fix) &&
      (finding.person == null || findingString(finding.person)));

/** Writer budget (§9.2): reviewer probes count inside the six-call writer ceiling. */
export const WRITER_MAX_CALLS = 6;
// Daily news uses this same generateDraftWithModel transport and 12,000-token
// writer ceiling (publish.mjs). Reviews retain jsonCall's existing 7,000 cap.
export const WRITER_MAX_TOKENS = 12_000;

const FACT_REVIEW_SYSTEM = 'Independent fact reviewer. Return ONLY strict RFC 8259 JSON with double-quoted keys and strings: {"findings":[{"unitId":"...","sentence":"...","problem":"unsupported|wrong-date|wrong-place|overclaim|missing-attribution","fix":"..."}]}. An empty array is valid. Compare each statement against its unit.subject, verified unit.when, unit.verdict locality, evidence quotes and typed fields (unitId is an opaque key, not evidence); feed dates and location are verified typed facts even if not literal quote text. Every other detail, for example a time, format, scarcity, programme, league, activity or relationship between a venue and operator, must be stated in the same unit evidence quotes or typed fields: flag it as unsupported even if plausible. If unit.when has no startTime, any stated hour is unsupported; a quoted hours line is not an event start unless the quote says so. No new sources.';
const RISK_REVIEW_SYSTEM = 'Independent locality, private-person, impact and tone reviewer. Assess named people in EACH quoted record and draft; a private individual includes a resident’s home, finances, relationships, health, victimhood or opinions. Return ONLY strict RFC 8259 JSON with double-quoted keys and strings: {"findings":[{"unitId":"...","person":"...","problem":"private-individual|wrong-place|unsupported-impact|wrong-date|tone","fix":"..."}]}. An empty array is valid. Flag crime/election and ungrounded impact too.';

/** Model calls have no tools; only verified items enter the copywriter. Two separate review roles run before assembly. */
export async function writeRoundup(pack, { env = process.env, resolved, reviewer, callModel = generateDraftWithModel,
  deadline = Date.now() + 600_000, businesses, lintPostFn = lintPost } = {}) {
  const units = pack.units || [];
  if (!units.length) throw new Error('roundup_no_units');
  const author = resolved || await resolveModelProvider(env);
  if (!author.ok) throw new Error(`roundup_writer_unavailable:${author.error}`);
  assertRoundupModelProvider(author);
  let modelCalls = 0;
  const countingCall = async (args) => {
    modelCalls += 1;
    if (modelCalls > WRITER_MAX_CALLS) throw new Error('roundup_writer_failed:writer-budget');
    assertRoundupModelProvider(args.resolved);
    return callModel(args);
  };
  const critic = reviewer || await selectRoundupReviewer({ author, env, callModel: countingCall, deadline });
  if (!critic.ok || critic.provider.id === author.provider.id) throw new Error('roundup_independent_reviewer_unavailable');
  assertRoundupModelProvider(critic);
  const material = units.map(compact);
  const known = new Set(units.map((unit) => unit.identityKey));
  const cappedCall = (args) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('roundup_model_wall_clock_exceeded');
    return countingCall({ ...args, timeoutMs: Math.min(args.timeoutMs, remaining) });
  };
  const instructions = fs.readFileSync(new URL('../prompts/lv-voice.md', import.meta.url), 'utf8') + '\n\n' + 'Return JSON {intro:string,units:[{unitId,heading,body}]}. Neutral, useful Liberty Village voice. 1–3 sentences per unit; 1–2 intro sentences. Say in Liberty Village only for core; near Liberty Village for adjacent. State actual dates, not this week for old news. Only facts stated in the same unit subject, unit.when, evidence quotes or typed fields (unitId is an opaque key, not a fact); one short factual sentence is fine, so do not add descriptions, qualifiers or relationships to fill space. State a time only when unit.when has it, in the terms the source uses (never turn opening hours into an event start). No new people, figures, links, claims of congestion, detours or crowding without explicit verified evidence. Do not reproduce Instagram captions; paraphrase.';
  // One shared targeted retry for the inherited lint on the draft (§9.2),
  // inside the six-call ceiling. A second failure — or an exhausted budget
  // with no call left — is a writer-failed HOLD, never a silent pass. Lint
  // diagnostics carry rule + field + count only, never generated claim text.
  // Editorial policy: a source-verified address or price is allowed roundup
  // copy (lint runs with `roundup: true`); the fact reviewer judges it
  // against the cited evidence.
  let lintRetryUsed = false;
  // Draft lint uses T_plan consistently with the final assembly lint
  // (`roundup-v2-run.mjs` lints with `publishedAt` = T_plan date and
  // `now` = T_plan): otherwise a historical replay or Dec 31/Jan 1 straddle
  // flags a correct date with the wall-clock year, spends the single retry
  // "fixing" it, and holds. Without a usable pack clock, keep wall-clock.
  const planNow = Number.isNaN(Date.parse(pack?.now ?? '')) ? new Date() : new Date(pack.now);
  const draftLintCodes = (current) => {
    if (businesses === undefined) return [];
    if (!Array.isArray(businesses)) return ['lint-unavailable'];
    const bodies = (current?.units || []).map((entry) => `${entry?.heading || ''}\n\n${entry?.body || ''}`);
    const shaped = { title: 'Liberty Village + Exhibition Place this week: draft',
      description: current?.intro || '', answerBlock: current?.intro || '',
      content: [current?.intro || '', ...bodies].join('\n\n'),
      publishedAt: planNow.toISOString().slice(0, 10) };
    let lint;
    try { lint = lintPostFn(shaped, { businesses, now: planNow, roundup: true }); }
    catch { return ['lint-unavailable']; }
    if (lint?.warnings?.length) console.warn(JSON.stringify(voiceWarningEvent(lint.warnings)));
    if (lint?.ok) return [];
    const groups = new Map();
    for (const finding of (lint?.findings || []).slice(0, 12)) {
      const field = String(finding.detail || '').split(':')[0].trim() || 'post';
      const key = `lint ${finding.rule} in ${field}`;
      groups.set(key, (groups.get(key) || 0) + 1);
    }
    return [...groups].slice(0, 3).map(([key, count]) => `${key} (${count})`);
  };
  const ensureLintClean = async (current, shapeUnits) => {
    let lintCodes = draftLintCodes(current);
    if (!lintCodes.length) return current;
    if (lintRetryUsed || modelCalls >= WRITER_MAX_CALLS) throw new Error(`roundup_writer_failed:${lintCodes.join(',')}`);
    lintRetryUsed = true;
    // F4 privacy: the retry sees only the surviving units, never refused units.
    const retryUnits = shapeUnits.map(compact);
    const revised = await jsonCall(cappedCall, author,
      `Resolve inherited lint (${lintCodes.join('; ')}): remove or rewrite the flagged business-attributed specifics using only the supplied verified evidence. ${instructions}`,
      { draft: current, units: retryUnits }, WRITER_MAX_TOKENS);
    const shape = checkRoundupDraft(revised, shapeUnits);
    if (shape.length) throw new Error(`roundup_writer_failed:${shape.join(',')}`);
    lintCodes = draftLintCodes(revised);
    if (lintCodes.length) throw new Error(`roundup_writer_failed:${lintCodes.join(',')}`);
    return revised;
  };
  let draft = await jsonCall(cappedCall, author, instructions, { units: material }, WRITER_MAX_TOKENS);
  const findings = [];
  let errors = checkRoundupDraft(draft, units);
  if (errors.length) {
    draft = await jsonCall(cappedCall, author, `Repair only these deterministic errors: ${errors.join(', ')}. ${instructions}`, { draft, units: material }, WRITER_MAX_TOKENS);
    errors = checkRoundupDraft(draft, units);
    if (errors.length) throw new Error(`roundup_writer_failed:${errors.join(',')}`);
  }
  draft = await ensureLintClean(draft, units);
  const fact = await jsonCall(cappedCall, critic.ok ? critic : author,
    FACT_REVIEW_SYSTEM,
    { draft, units: material });
  if (!Array.isArray(fact?.findings) || !fact.findings.every((finding) => validFactFinding(finding, known)))
    throw new Error('roundup_fact_review_invalid');
  findings.push({ round: 1, findings: fact.findings });
  if (fact.findings.length) draft = await jsonCall(cappedCall, author, `Revise only flagged sentences; keep IDs and all other text. ${instructions}`, { draft, findings: fact.findings, units: material }, WRITER_MAX_TOKENS);
  errors = checkRoundupDraft(draft, units);
  if (errors.length) throw new Error(`roundup_writer_failed:${errors.join(',')}`);
  draft = await ensureLintClean(draft, units);
  const risk = await jsonCall(cappedCall, critic.ok ? critic : author,
    RISK_REVIEW_SYSTEM,
    { draft, units: material });
  if (!Array.isArray(risk?.findings)) throw new Error('roundup_risk_review_invalid');
  // Preserve the explicit unknown-private-person refusal; invalid or opaque
  // review entries otherwise HOLD rather than becoming an editorial approval.
  for (const f of risk.findings) {
    if (f?.problem === 'private-individual' && !known.has(f?.unitId))
      throw new Error('roundup_writer_failed:unknown-private-individual-unit');
  }
  if (!risk.findings.every((finding) => validRiskFinding(finding, known)))
    throw new Error('roundup_risk_review_invalid');
  findings.push({ round: 2, findings: risk.findings });
  const refused = new Set(risk.findings.filter((f) => f.problem === 'private-individual').map((f) => f.unitId));
  const safeUnits = units.filter((unit) => !refused.has(unit.identityKey));
  if (refused.size > 0) {
    // B3: a private-person refusal contaminates the whole draft — the intro
    // and surviving entries may carry the refused story, and the old revision
    // prompt would resend the original draft plus the refused person to the
    // author. Discard the contaminated draft entirely and regenerate from the
    // surviving verified safeUnits only: no original draft, no refused units,
    // no person text, no old findings. The regenerated draft is then
    // independently fact-reviewed AND risk-reviewed after all author edits; any
    // finding, any invalid review, or an exhausted six-call budget is a
    // writer-failed HOLD, never a silent pass. The shared single lint retry
    // still bounds lint cleanup (and holds when it would exceed the remaining
    // budget). A one-time risk review never vouches for text authored after it.
    if (!safeUnits.length) throw new Error('roundup_writer_failed:all-units-refused');
    const safeKnown = new Set(safeUnits.map((unit) => unit.identityKey));
    const safeMaterial = () => safeUnits.map(compact);
    draft = await jsonCall(cappedCall, author, instructions, { units: safeMaterial() }, WRITER_MAX_TOKENS);
    errors = checkRoundupDraft(draft, safeUnits);
    if (errors.length) throw new Error(`roundup_writer_failed:${errors.join(',')}`);
    draft = await ensureLintClean(draft, safeUnits);
    const factAgain = await jsonCall(cappedCall, critic.ok ? critic : author,
      FACT_REVIEW_SYSTEM, { draft, units: safeMaterial() });
    if (!Array.isArray(factAgain?.findings) || !factAgain.findings.every((finding) => validFactFinding(finding, safeKnown)))
      throw new Error('roundup_fact_review_invalid');
    findings.push({ round: 3, findings: factAgain.findings });
    if (factAgain.findings.length) throw new Error('roundup_writer_failed:regenerated-fact-findings');
    const riskAgain = await jsonCall(cappedCall, critic.ok ? critic : author,
      RISK_REVIEW_SYSTEM, { draft, units: safeMaterial() });
    if (!Array.isArray(riskAgain?.findings)) throw new Error('roundup_risk_review_invalid');
    for (const f of riskAgain.findings) {
      if (f?.problem === 'private-individual' && !safeKnown.has(f?.unitId))
        throw new Error('roundup_writer_failed:unknown-private-individual-unit');
    }
    if (!riskAgain.findings.every((finding) => validRiskFinding(finding, safeKnown)))
      throw new Error('roundup_risk_review_invalid');
    findings.push({ round: 4, findings: riskAgain.findings });
    if (riskAgain.findings.length) throw new Error('roundup_writer_failed:regenerated-risk-findings');
    return { draft, findings, refused: [...refused], units: safeUnits, modelCalls };
  }
  if (risk.findings.some((f) => f?.problem !== 'private-individual')) {
    draft = await jsonCall(cappedCall, author, `Revise only flagged sentences; preserve surviving IDs. ${instructions}`,
      { draft, findings: risk.findings, units: safeUnits.map(compact) }, WRITER_MAX_TOKENS);
  }
  draft = { ...draft, units: (draft.units || []).filter((entry) => !refused.has(entry.unitId)) };
  errors = checkRoundupDraft(draft, safeUnits);
  if (errors.length) throw new Error(`roundup_writer_failed:${errors.join(',')}`);
  draft = await ensureLintClean(draft, safeUnits);
  return { draft, findings, refused: [...refused], units: safeUnits, modelCalls };
}

const escapeMarkdown = (value) => String(value || '').replace(/[\[\]()]/g, '');
const citation = (source) => {
  const url = source.url || source.canonicalUrl;
  if (!/^https:\/\//.test(url || '')) throw new Error('roundup citation requires https URL');
  const label = [source.publisher || source.sourceId || 'Source', source.recordId && (source.feed || source.listing) ? `record ${source.recordId}` : '']
    .filter(Boolean).join(', ');
  return `[${escapeMarkdown(label)}](${url})`;
};

/** URLs, ordering and coverage are assembled by trusted code, not by a model. */
export function assembleRoundupPost({ pack, draft, image = '/images/og/og-home.jpg', root = process.cwd(), imageExists }) {
  const units = pack.units || [];
  if (checkRoundupDraft(draft, units).length) throw new Error('roundup draft invalid');
  if (typeof image !== 'string' || !/^\/images\/[\w/-]+\.[\w]+$/.test(image) ||
      !(imageExists ? imageExists(image) : fs.existsSync(path.join(root, 'public', image.slice(1)))))
    throw new Error('roundup image missing');
  const isoWeek = pack.isoWeek;
  const start = new Date(`${isoWeek.slice(0, 4)}-01-04T12:00:00Z`);
  start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7) + (Number(isoWeek.slice(6)) - 1) * 7);
  const end = new Date(start); end.setUTCDate(end.getUTCDate() + 6);
  const fmt = (date) => date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const title = `Liberty Village + Exhibition Place this week: ${fmt(start)}–${fmt(end)}, ${end.getUTCFullYear()}`;
  const sections = units.map((unit, i) => {
    const entry = draft.units.find((u) => u.unitId === unit.identityKey);
    const sources = unit.citations || unit.evidence || [];
    if (!entry || !sources.length) throw new Error('roundup unit missing copy/citation');
    const dates = unit.members?.length ? unit.members.map((member) => member.date) : [unit.date || unit.when?.date];
    if (dates.some((date) => !/^\d{4}-\d{2}-\d{2}$/.test(date || ''))) throw new Error('roundup unit actual date missing');
    // The verified dates are assembled independently of whatever wording the model chose.
    return `## ${i + 1}. ${entry.heading}\n\nDates: ${[...new Set(dates)].join(', ')}. ${entry.body}\n\nSource: ${sources.map(citation).join('; ')}`;
  });
  if (pack.stillInEffect?.length) sections.push('### Still in effect\n\n' + pack.stillInEffect.map((u) =>
    `- ${escapeMarkdown(u.subject)} (${u.date || u.when?.date}): ${(u.citations || []).map(citation).join('; ')}`).join('\n'));
  const date = new Date(pack.now).toISOString().slice(0, 10);
  const description = `Liberty Village + Exhibition Place this week. ${draft.intro}`;
  // Takeaways reuse the same-unit final draft heading, which passed the draft
  // shape/unsafe-control check above and the final fact/risk review; the raw
  // source subject never reaches visible copy.
  const keyTakeaways = units.map((unit) => draft.units.find((entry) => entry.unitId === unit.identityKey).heading);
  return { slug: roundupSlug(isoWeek), title, description, content: `${draft.intro}\n\n${sections.join('\n\n')}`,
    publishedAt: date, updatedAt: date, category: 'news', tags: ['liberty village', 'exhibition place', 'news'],
    answerBlock: draft.intro, faqs: [], keyTakeaways,
    relatedServices: [], relatedTopics: [], relatedPosts: [], author: 'LibertyVillage.co', image,
    roundupCoverage: roundupCoverageFromPack(pack) };
}
