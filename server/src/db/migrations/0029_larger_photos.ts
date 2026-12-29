import { type Kysely, sql } from 'kysely';

/** Facebook's list shows covers cut to a small square, and says so in their address. */
const THUMBNAIL = String.raw`[?&]stp=c\d`;

/** A photo's file, which stays the same when its size or signature changes. */
const name = (url: string) => sql`substring(${sql.ref(url)} FROM '([^/?]+)(?:[?]|$)')`;

/**
 * Remember how large photos are: marketplaces refuse small ones. And get the full covers of Facebook
 * listings whose page was read while OpenVend still kept the small one from the list.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // The server measures the photos it has when it starts.
  await sql`ALTER TABLE photo ADD COLUMN long_side integer`.execute(db);
  await sql`
    WITH small AS (
      SELECT DISTINCT ON (p.id) p.id, p.item_id, l.id AS listing_id, l.account_id, l.marketplace, larger.url
      FROM photo p
      JOIN listing l ON l.item_id = p.item_id AND l.marketplace = 'facebook' AND l.link_state = 'linked'
        AND l.status = 'active' AND l.details_read_at IS NOT NULL
      LEFT JOIN LATERAL (
        SELECT u.url FROM jsonb_array_elements_text(l.data->'photoUrls') WITH ORDINALITY u(url, n)
        WHERE u.url !~ ${THUMBNAIL}
          AND (
            ${name('u.url')} = ${name('p.source_url')}
            -- The list may have its own copy of the cover, which comes first on the page.
            OR (u.n = 1 AND p.position = 0 AND NOT EXISTS (
              SELECT 1 FROM photo o WHERE o.item_id = p.item_id AND ${name('o.source_url')} = ${name('u.url')}
            ))
          )
        ORDER BY u.n LIMIT 1
      ) larger ON true
      WHERE p.storage_key IS NOT NULL AND p.source_url ~ ${THUMBNAIL}
      ORDER BY p.id, larger.url IS NULL, l.details_read_at DESC
    ), again AS (
      -- An import put the small one back in the listing: its page has to be read once more.
      UPDATE listing SET details_read_at = NULL, details_tries = 0, details_tried_at = NULL
      WHERE id IN (SELECT listing_id FROM small WHERE url IS NULL)
    )
    INSERT INTO job (type, executor, marketplace, account_id, item_id, payload, priority, dedupe_key)
    SELECT 'fetch_photo', 'server', marketplace, account_id, item_id, jsonb_build_object('photoId', id, 'url', url), -5, 'photo:' || id
    FROM small WHERE url IS NOT NULL
    ON CONFLICT DO NOTHING
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE photo DROP COLUMN long_side`.execute(db);
}
