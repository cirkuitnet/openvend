import type { ListingField, PostingDetails } from '@openvend/contract';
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
