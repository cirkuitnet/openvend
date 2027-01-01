import type { ListingField, PostingDetails } from '@openvend/contract';
import { type RawBuilder, sql } from 'kysely';
import { type Database, json } from '../db/index.js';

const without = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
const some = (names: string[]) => (names.length ? names : undefined);

/**
 * What a person answered, completed with what the AI did. The one place where the two meet: what goes up,
 * what is asked and what a form shows all come from here. Answers to another category's questions don't count.
 */
export function withAnswers(chosen: PostingDetails | null | undefined, ai: PostingDetails | null | undefined): PostingDetails {
  const mine = chosen ?? {};
  if (!ai || (mine.categoryId && ai.categoryId && mine.categoryId !== ai.categoryId)) return mine;
  const marked = new Set(ai.suggested);
  const aspects = Object.entries(ai.aspects ?? {}).filter(([name]) => marked.has(name) && !(name in (mine.aspects ?? {})));
  const taken = new Set(aspects.map(([name]) => name));
  if (!mine.categoryId && marked.has('category')) taken.add('category');
  if (!mine.weightOz && ai.weightOz) taken.add('weight');
  const marks = (of: string[] = [], own: string[] = []) => some([...new Set([...own, ...of.filter((name) => taken.has(name))])]);
  return without({
    ...mine,
    categoryId: mine.categoryId ?? ai.categoryId,
    categoryName: mine.categoryName ?? (mine.categoryId ? undefined : ai.categoryName),
    weightOz: mine.weightOz ?? ai.weightOz,
    ...(aspects.length || mine.aspects ? { aspects: { ...Object.fromEntries(aspects), ...mine.aspects } } : {}),
    suggested: marks(ai.suggested, mine.suggested),
    check: marks(ai.check, mine.check),
    aiFilled: ai.aiFilled ?? mine.aiFilled,
  });
}

/** The other way around: a form sends everything it shows, and what still has the AI's mark isn't the person's. */
export function apart(details: PostingDetails): { own: PostingDetails; ai: PostingDetails | null } {
  const { suggested = [], check = [], aiFilled, ...all } = details;
  const marked = new Set(suggested);
  const split = (ai: boolean) => Object.fromEntries(Object.entries(all.aspects ?? {}).filter(([name]) => marked.has(name) === ai));
  const own = without({
    ...all,
    ...(marked.has('category') ? { categoryId: undefined, categoryName: undefined } : {}),
    ...(marked.has('weight') ? { weightOz: undefined } : {}),
    ...(all.aspects ? { aspects: split(false) } : {}),
  });
  if (!marked.size && !aiFilled) return { own, ai: null };
  return {
    own,
    ai: without({
      // Which questions these answer, also when a person chose it.
      categoryId: all.categoryId,
      categoryName: all.categoryName,
      weightOz: marked.has('weight') ? all.weightOz : undefined,
      aspects: split(true),
      suggested,
      check: some(check),
      aiFilled: aiFilled || undefined,
    }),
  };
}

/**
 * What a marketplace's questions are about, as a short text that changes with it: of an item `i` with what someone
 * chose for it, `m`. Brand and size aren't part of it, as those are answers themselves.
 */
export const aboutItem = (marketplace: string): RawBuilder<string> => sql`
  md5(jsonb_build_array(COALESCE(m.title, i.title), COALESCE(m.description, i.description), i.category, i.condition, (
    SELECT jsonb_agg(l.data->'extra'->'attributes' ORDER BY l.created_at) FROM listing l
    WHERE l.item_id = i.id AND l.link_state = 'linked' AND l.marketplace <> ${marketplace} AND l.data->'extra' ? 'attributes'
  ))::text)`;

/** For answers that come with the item as it is now. */
export async function aboutNow(db: Database, itemId: string, account: { id: string; marketplace: string }): Promise<string | null> {
  const { rows } = await sql<{ about: string }>`
    SELECT ${aboutItem(account.marketplace)} AS about
    FROM item i LEFT JOIN item_marketplace m ON m.item_id = i.id AND m.account_id = ${account.id} WHERE i.id = ${itemId}
  `.execute(db);
  return rows[0]?.about ?? null;
}

/**
 * The answers in `a`, as they count now. Once the item says something else, what it needed waits for a person,
 * or for the AI to look again.
 */
export const answersNow = (marketplace: string, hasForm: boolean): RawBuilder<PostingDetails | null> => sql`
  CASE WHEN a.item_id IS NULL OR a.asked_about = ${aboutItem(marketplace)} THEN a.details
  ELSE a.details || jsonb_build_object('check', (
    SELECT COALESCE(jsonb_agg(name), '[]') FROM jsonb_array_elements_text(COALESCE(a.details->'suggested', '[]')) name
    WHERE ${hasForm}::boolean OR a.details->'check' ? name OR a.open @> jsonb_build_array(jsonb_build_object('id', name))
  )) END`;

export interface Answered {
  details: PostingDetails;
  open?: ListingField[];
  /** See AnswerService. Left out: as it was. */
  askedAbout?: string | null;
}

export async function saveAnswers(db: Database, itemId: string, marketplace: string, { details, open, askedAbout }: Answered): Promise<void> {
  const row = {
    details: json(details),
    updated_at: new Date(),
    ...(open ? { open: json(open) } : {}),
    ...(askedAbout !== undefined ? { asked_about: askedAbout } : {}),
  };
  await db
    .insertInto('item_answers')
    .values({ item_id: itemId, marketplace, ...row })
    .onConflict((oc) => oc.columns(['item_id', 'marketplace']).doUpdateSet(row))
    .execute();
}

export async function answersFor(db: Database, itemId: string, marketplace: string): Promise<PostingDetails | null> {
  const row = await db.selectFrom('item_answers').select('details').where('item_id', '=', itemId).where('marketplace', '=', marketplace).executeTakeFirst();
  return row?.details ?? null;
}
