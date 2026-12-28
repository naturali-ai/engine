import { END_OF_FUNCTION } from './endOfFunction';

/** Longer than any principal, and shorter than what an index entry may be. */
const MAX_NAME = 512;

/**
 * Every name a JSON says: each text and key in it, and `type:id` of each object
 * with both, as an id may be anyone's of another type. An index reads it, so it
 * exists before its table is synced, and is `IMMUTABLE`.
 */
export const NAMES_IN = `
  CREATE OR REPLACE FUNCTION names_in(value json)
  RETURNS text[] IMMUTABLE STRICT AS $$
  BEGIN
    RETURN ARRAY(
      SELECT name FROM (
        SELECT said #>> '{}' AS name FROM jsonb_path_query(value::jsonb,
          'strict $.** ? (@.type() == "string")') AS said
        UNION
        SELECT said->>'key' FROM jsonb_path_query(value::jsonb,
          'strict $.** ? (@.type() == "object").keyvalue()') AS said
        UNION
        SELECT (said->>'type') || ':' || (said->>'id')
          FROM jsonb_path_query(value::jsonb,
            'strict $.** ? (@.type() == "object")') AS said
         WHERE jsonb_typeof(said->'type') = 'string'
           AND jsonb_typeof(said->'id') = 'string'
      ) AS names WHERE length(name) <= ${MAX_NAME}
    );
  END ${END_OF_FUNCTION}`;
