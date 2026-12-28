/**
 * The one way content leaves a row, whoever writes: all of it at once, each
 * column set to null, and nothing else changed. A hold of the project keeps it.
 */
export const erasing = (args: {
  /** What other rows are found by, which becomes a code of this row alone. */
  keys?: string[];
  content?: string[];
  /** What is written beside it, as `OLD` is to have it. */
  marks?: string;
  /** What follows from it, in `NEW`. */
  then?: string;
}): string => {
  const { keys = [], content = [], marks = '', then = '' } = args;
  // Content first: what tells that it is there, and so erased only once.
  const erased = [...content, ...keys];
  const [first] = erased;
  const nulls = erased.map((column) => {
    return `OLD.${column} := NULL;`;
  });
  const codes = keys.map((column) => {
    return `NEW.${column} := 'erased:' || gen_random_uuid();`;
  });
  return `
    IF NEW.${first} IS NULL AND OLD.${first} IS NOT NULL THEN
      IF EXISTS (
        SELECT FROM legal_holds
         WHERE project_id = OLD.project_id AND released_at IS NULL
      ) THEN
        RAISE EXCEPTION 'a legal hold keeps the content of %', TG_TABLE_NAME
          USING ERRCODE = 'restrict_violation';
      END IF;
      ${marks}
      ${nulls.join(' ')}
      IF NEW::text <> OLD::text THEN
        RAISE EXCEPTION 'the content of % is erased whole and by itself',
          TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
      END IF;
      ${codes.join(' ')}
      ${then}
      RETURN NEW;
    END IF;`;
};

/** When it was erased, which it must say, and by whom. */
export const REDACTED = `
      IF NEW.content_redacted_at IS NULL THEN
        RAISE EXCEPTION '% says when its content was erased', TG_TABLE_NAME
          USING ERRCODE = 'restrict_violation';
      END IF;
      OLD.content_redacted_at := NEW.content_redacted_at;
      OLD.content_redacted_by_principal_type
        := NEW.content_redacted_by_principal_type;
      OLD.content_redacted_by_principal_id
        := NEW.content_redacted_by_principal_id;
      OLD.content_redacted_by_acts_for_type
        := NEW.content_redacted_by_acts_for_type;
      OLD.content_redacted_by_acts_for_id
        := NEW.content_redacted_by_acts_for_id;`;
