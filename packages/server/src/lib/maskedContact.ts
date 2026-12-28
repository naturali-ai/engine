const SHOWN = 4;

/**
 * The last characters of a provider's name for a contact, such as the end of a
 * phone number, and never more than half of a short one.
 */
export const lastCharacters = (place: string): string => {
  const characters = [...place];
  const shown = Math.min(SHOWN, Math.floor(characters.length / 2));
  return `•••${characters.slice(characters.length - shown).join('')}`;
};
