/**
 * What Cupola itself says, in the language the project is set to. Each text stands with its
 * translation, so that whoever changes one sees the other. Any language but Japanese gets English:
 * the AI still writes in the one that is set.
 */
let japanese = false;

export const speak = (language: string): void => {
  japanese = /^ja\b/i.test(language);
};

export const t = (en: string, ja: string): string => (japanese ? ja : en);
