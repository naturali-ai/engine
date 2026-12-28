/**
 * Every function here reads the tables of the schema it was created in, never
 * a temporary one of the same name: `applyRowInvariants` sets that path.
 */
export const END_OF_FUNCTION =
  '$$ LANGUAGE plpgsql SET search_path FROM CURRENT;';
