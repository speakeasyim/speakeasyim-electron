import { sql } from 'kysely';
import { isSqlite } from './kyselyDb.js';

function foldedText(expression) {
  return isSqlite() ? sql`unicode_lower(${expression})` : sql`lower(${expression})`;
}

function codePointOrder(expression) {
  return isSqlite() ? sql`${expression} collate binary` : sql`${expression} collate "C"`;
}

export function userSearchLikePattern(term) {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

export function matchesUserSearch(eb, columns, term) {
  const pattern = foldedText(sql.val(userSearchLikePattern(term)));
  return eb.or(columns.map((column) => sql`${foldedText(sql.ref(column))} like ${pattern} escape '\\'`));
}

export function orderByUserSearchLabel(query, { displayName, name, id }) {
  const display = sql.ref(displayName);
  const account = sql.ref(name);
  return query
    .orderBy(sql`case when ${display} is null then 1 else 0 end`)
    .orderBy(codePointOrder(foldedText(display)))
    .orderBy(codePointOrder(display))
    .orderBy(codePointOrder(foldedText(account)))
    .orderBy(codePointOrder(account))
    .orderBy(codePointOrder(sql.ref(id)));
}
