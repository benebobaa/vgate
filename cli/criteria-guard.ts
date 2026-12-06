/**
 * Guard rule `criteria-changed` (docs/criteria.md): checks `<service>/criteria/*.yaml` between base and head so an
 * agent can draft criteria freely, while any change to the accepted set (or an invalid file) needs a human.
 *
 * Pure function over `Map<file, text>` for base and head, matching the other rules in `cli/guard.ts`.
 */
import { parseStory, type Criterion, type Story } from '../framework/criteria.ts';
import { CRITERIA_LIMITS } from '../packages/schema/criteria.ts';
import type { RuleOutcome } from './guard.ts';

const RULE = 'criteria-changed' as const;
const MAX_PREVIEW = 80;

function truncate(text: string, max = MAX_PREVIEW): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function stripFilePrefix(problem: string, file: string): string {
  const prefix = `${file}: `;
  return problem.startsWith(prefix) ? problem.slice(prefix.length) : problem;
}

function byId(story: Story | null): Map<string, Criterion> {
  const out = new Map<string, Criterion>();
  if (!story) return out;
  for (const c of story.criteria) if (!out.has(c.id)) out.set(c.id, c);
  return out;
}

/**
 * Compares `<svc>/criteria/*.yaml` files between base and head (docs/criteria.md, "The guard: criteria-changed").
 *
 * Needs a human:
 * - A criterion becomes `accepted` (new, or a draft/retired criterion accepted)
 * - An accepted criterion's `given`, `when`, `then`, `verifiedBy` or `reason` changes, or it gains a `reason`
 * - An accepted criterion becomes `draft` or `retired`, or is deleted (or its file is deleted)
 * - A retired criterion is deleted (retired criteria stay so ids are never reused)
 * - Any head file fails to parse or validate (including cross-file duplicate ids or service limit)
 *
 * Info:
 * - A new file holding only drafts
 * - A new draft criterion, a draft's text edited, a draft deleted
 * - `story`, `title`, `ticket`, `url` or `priority` changes
 */
export function criteriaRule(base: ReadonlyMap<string, string>, head: ReadonlyMap<string, string>): RuleOutcome {
  const result: RuleOutcome = { findings: [], info: [] };
  const find = (file: string, detail: string) => result.findings.push({ rule: RULE, file, detail });
  const note = (file: string, detail: string) => result.info.push({ rule: RULE, file, detail });

  const files = [...new Set([...base.keys(), ...head.keys()])].sort();
  const parsedHeads = new Map<string, Story>();

  for (const file of files) {
    const baseText = base.get(file);
    const headText = head.get(file);

    if (baseText === undefined && headText !== undefined) {
      const parsedHead = parseStory(headText, file);
      for (const p of parsedHead.problems) find(file, stripFilePrefix(p, file));
      if (parsedHead.story) {
        parsedHeads.set(file, parsedHead.story);
        let acceptedCount = 0;
        let draftCount = 0;
        for (const c of parsedHead.story.criteria) {
          if (c.status === 'accepted') {
            acceptedCount++;
            find(file, `criterion ${c.id} added as accepted`);
          } else if (c.status === 'draft') {
            draftCount++;
          } else {
            note(file, `criterion ${c.id} added as ${c.status}`);
          }
        }
        if (draftCount > 0 && acceptedCount === 0 && parsedHead.problems.length === 0) {
          note(file, `new criteria file with ${draftCount} draft ${draftCount === 1 ? 'criterion' : 'criteria'}`);
        } else if (draftCount > 0) {
          note(file, `${draftCount} draft ${draftCount === 1 ? 'criterion' : 'criteria'} added`);
        }
      }
      continue;
    }

    if (baseText !== undefined && headText === undefined) {
      const parsedBase = parseStory(baseText, file);
      if (!parsedBase.story) {
        find(file, 'criteria file deleted (base file could not be parsed)');
        continue;
      }
      for (const c of parsedBase.story.criteria) {
        if (c.status === 'accepted') {
          find(file, `criterion ${c.id} deleted (file deleted)`);
        } else if (c.status === 'retired') {
          find(file, `retired criterion ${c.id} deleted (file deleted; retired criteria stay so ids are never reused)`);
        } else {
          note(file, `draft criterion ${c.id} deleted (file deleted)`);
        }
      }
      continue;
    }

    if (baseText === undefined || headText === undefined) continue;

    const parsedBase = parseStory(baseText, file);
    const parsedHead = parseStory(headText, file);
    if (parsedHead.story) parsedHeads.set(file, parsedHead.story);

    for (const p of parsedHead.problems) find(file, stripFilePrefix(p, file));

    if (!parsedHead.story) {
      if (parsedBase.story) {
        for (const c of parsedBase.story.criteria) {
          if (c.status === 'accepted') {
            find(file, `criterion ${c.id} cannot be verified (file failed to parse)`);
          }
        }
      }
      continue;
    }

    if (!parsedBase.story) {
      for (const c of parsedHead.story.criteria) {
        if (c.status === 'accepted') find(file, `criterion ${c.id} is accepted (base file could not be parsed)`);
        else note(file, `criterion ${c.id} (${c.status}) present in repaired file`);
      }
      continue;
    }

    // Story-level metadata changes: info (an invalid story id already produced a validation finding above).
    for (const key of ['story', 'title', 'ticket', 'url'] as const) {
      const was = (parsedBase.story[key] ?? '').trim();
      const now = (parsedHead.story[key] ?? '').trim();
      if (was !== now) {
        note(file, `${key} changed: "${truncate(was || '(none)')}" -> "${truncate(now || '(none)')}"`);
      }
    }

    const baseMap = byId(parsedBase.story);
    const headMap = byId(parsedHead.story);

    for (const [id, was] of baseMap) {
      if (!headMap.has(id)) {
        if (was.status === 'accepted') {
          find(file, `criterion ${id} deleted`);
        } else if (was.status === 'retired') {
          find(file, `retired criterion ${id} deleted (retired criteria stay so ids are never reused)`);
        } else {
          note(file, `draft criterion ${id} deleted`);
        }
      }
    }

    for (const [id, now] of headMap) {
      const was = baseMap.get(id);
      if (!was) {
        if (now.status === 'accepted') find(file, `criterion ${id} added as accepted`);
        else note(file, `${now.status} criterion ${id} added`);
        continue;
      }

      if (was.status !== now.status) {
        if (now.status === 'accepted') {
          find(file, `criterion ${id} became accepted (was ${was.status})`);
        } else if (was.status === 'accepted') {
          find(file, `criterion ${id} status changed: accepted -> ${now.status}`);
        } else {
          note(file, `criterion ${id} status changed: ${was.status} -> ${now.status}`);
        }
        continue;
      }

      if (was.status === 'accepted' && now.status === 'accepted') {
        for (const field of ['given', 'when', 'then'] as const) {
          const oldText = was[field].trim();
          const newText = now[field].trim();
          if (oldText !== newText) {
            find(file, `criterion ${id} ${field} changed: "${truncate(oldText)}" -> "${truncate(newText)}"`);
          }
        }
        if (was.verifiedBy !== now.verifiedBy) {
          const extra = !was.reason && now.reason ? ` (reason: "${truncate(now.reason)}")` : '';
          find(file, `criterion ${id} verifiedBy changed: ${was.verifiedBy} -> ${now.verifiedBy}${extra}`);
        } else {
          const oldReason = (was.reason ?? '').trim();
          const newReason = (now.reason ?? '').trim();
          if (oldReason !== newReason) {
            if (oldReason === '' && newReason !== '') {
              find(file, `criterion ${id} gained reason: "${truncate(newReason)}"`);
            } else if (oldReason !== '' && newReason !== '') {
              find(file, `criterion ${id} reason changed: "${truncate(oldReason)}" -> "${truncate(newReason)}"`);
            } else {
              note(file, `criterion ${id} reason removed`);
            }
          }
        }
        if ((was.priority ?? null) !== (now.priority ?? null)) {
          note(file, `criterion ${id} priority changed: ${was.priority ?? 'none'} -> ${now.priority ?? 'none'}`);
        }
      } else {
        // Draft or retired criterion edited in place: info.
        const changed =
          was.given.trim() !== now.given.trim() ||
          was.when.trim() !== now.when.trim() ||
          was.then.trim() !== now.then.trim() ||
          was.verifiedBy !== now.verifiedBy ||
          (was.reason ?? '').trim() !== (now.reason ?? '').trim() ||
          (was.priority ?? null) !== (now.priority ?? null);
        if (changed) note(file, `${now.status} criterion ${id} updated`);
      }
    }
  }

  // Cross-file validation across head files (duplicate stories, duplicate criterion ids, service limit).
  const storyOwner = new Map<string, string>();
  const criterionOwner = new Map<string, string>();
  let total = 0;
  for (const [file, story] of parsedHeads) {
    const otherStory = storyOwner.get(story.story);
    if (otherStory) find(file, `story ${story.story} is also declared in ${otherStory}`);
    else storyOwner.set(story.story, file);
    for (const c of story.criteria) {
      total++;
      const first = criterionOwner.get(c.id);
      if (first && first !== file) find(file, `${c.id} is also declared in ${first}`);
      if (!first) criterionOwner.set(c.id, file);
    }
  }
  if (total > CRITERIA_LIMITS.perService) {
    const firstFile = [...parsedHeads.keys()][0] ?? 'criteria/';
    find(firstFile, `a service holds at most ${CRITERIA_LIMITS.perService} criteria (has ${total})`);
  }

  return result;
}
