/*
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * This file incorporates work covered by the following copyright and
 * permission notice:
 *
 *   WildDuck Mail Agent is licensed under the European Union Public License 1.2 or later.
 *   https://github.com/nodemailer/wildduck
 */

const { Buffer } = require('node:buffer');
const { setImmediate } = require('node:timers/promises');

const ms = require('ms');
const tools = require('@zone-eu/wildduck/lib/tools');
const { Builder } = require('#helpers/json-sql');
const _ = require('#helpers/lodash');

const IMAPError = require('#helpers/imap-error');
const Mailboxes = require('#models/mailboxes');
const env = require('#config/env');
const escapeSqliteLike = require('#helpers/escape-sqlite-like');
const getImapFlags = require('#helpers/get-imap-flags');
const logger = require('#helpers/logger');
const i18n = require('#helpers/i18n');
const refineAndLogError = require('#helpers/refine-and-log-error');
const { decodeMetadata } = require('#helpers/msgpack-helpers');
const recursivelyParse = require('#helpers/recursively-parse');

const builder = new Builder({ bufferAsNative: true });

//
// A condition matching the messages with these ids
// (SQLITE_MAX_VARIABLE_NUMBER defaults to 999; chunk to stay safe)
//
function getIdsCondition(ids) {
  // (no message has this id)
  if (ids.length === 0) return { _id: -1 };
  if (ids.length <= 900) return { _id: { $in: ids } };
  const chunks = [];
  for (let i = 0; i < ids.length; i += 900) {
    chunks.push({ _id: { $in: ids.slice(i, i + 900) } });
  }

  return { $or: chunks };
}

//
// Each id is a value bound to the statement.  SQLite takes quadratic time to
// prepare and bind them (seconds for 20,000 ids, with every other mailbox on
// this server waiting) and refuses a statement of more than 32,766 values,
// however they are chunked.  So the ids every result is in are read this
// many to a statement, by the index of the primary key: left to choose,
// SQLite (which has no statistics) took the index of the mailbox or of
// another criterion, and read every message of the mailbox to find a few.
//
const MAX_BOUND_IDS = 900;
const ID_INDEX = 'sqlite_autoindex_Messages_1';

//
// The ids of the messages of a mailbox that match `condition`, which has no
// index (TEXT, BODY and HEADER read every message's text or headers), read
// this many messages at a time.  As one statement such a search of a large
// mailbox ran for 10 to 18 seconds, and every other mailbox on the process
// waited for it.
//
const SCAN_ROWS = 100;

async function scanIds(db, from, condition, values) {
  // (from the mailbox index alone, which holds the rowid)
  const rowids = db
    .prepare(
      'select rowid from Messages where mailbox = $mailbox order by rowid;'
    )
    .pluck()
    .all({ mailbox: values.mailbox });
  const statement = db
    .prepare(
      `select Messages._id from ${from} where Messages.mailbox = $mailbox and Messages.rowid between $first and $last and ${condition};`
    )
    .pluck();
  const ids = [];
  for (let i = 0; i < rowids.length; i += SCAN_ROWS) {
    for (const id of statement.iterate({
      ...values,
      first: rowids[i],
      last: rowids[Math.min(i + SCAN_ROWS, rowids.length) - 1]
    }))
      ids.push(id);
    await setImmediate();
  }

  return ids;
}

// (every message of the mailbox but those given)
function getOtherIds(db, mailbox, ids) {
  const matched = new Set(ids);
  return db
    .prepare('select _id from Messages where mailbox = $mailbox;')
    .pluck()
    .all({ mailbox })
    .filter((id) => !matched.has(id));
}

//
// The command is parsed as 'binary', one character per byte: the text is
// UTF-8, or else ISO-8859-1 (as CHARSET is not read), which it already is
//
function decodeTerm(value) {
  const decoded = Buffer.from(value, 'binary').toString();
  return decoded.includes('\uFFFD') ? value : decoded;
}

async function onSearch(mailboxId, options, session, fn) {
  this.logger.debug('SEARCH', { mailboxId, options, session, fn });

  if (this.wsp) {
    try {
      const start = Date.now();
      const data = await this.wsp.request({
        action: 'search',
        session: {
          id: session.id,
          user: session.user,
          remoteAddress: session.remoteAddress,
          // (only the length of the list is read, and it can hold every
          // uid of a large mailbox)
          selected: session.selected && {
            ...session.selected,
            uidList: { length: session.selected.uidList?.length || 0 }
          }
        },
        mailboxId,
        options
      });

      // useful for admins to debug which queries are taking long
      if (Date.now() - start >= ms('30s')) {
        const err = new TypeError('Search took longer than 30s');
        err.isCodeBug = true;
        err.delta = Date.now() - start;
        err.mailboxId = mailboxId;
        err.options = options;
        logger.fatal(err);
      }

      fn(null, ...data);
    } catch (err) {
      // IMAP handler command supports `results.uidList` arbitrary obj
      if (err.imapResponse) return fn(null, { uidList: err.imapResponse });
      fn(err);
    }

    return;
  }

  try {
    await this.refreshSession(session, 'SEARCH');

    const mailbox = await Mailboxes.findOne(this, session, {
      _id: mailboxId
    });

    if (!mailbox)
      throw new IMAPError(
        i18n.translate('IMAP_MAILBOX_DOES_NOT_EXIST', session.user.locale),
        {
          imapResponse: 'NONEXISTENT'
        }
      );

    // prepare query for search
    const query = {
      mailbox: mailbox._id.toString()
    };

    const uidList = new Set();

    let highestModseq = 0;

    const set = new Set();
    let mustIncludeIds = false;
    // (each message's keywords, decoded once for all keyword terms of the
    //  search, lowercase, by message)
    let keywordsById;

    // (the criteria of the query, AND'd)
    const $and = [];
    // (the ids of each criterion that `addIds` made of ids)
    const idsByCondition = new Map();

    //
    // The messages a criterion matched by their ids (TEXT, BODY, HEADER and
    // keywords).  At the top level of the query, where all criteria are
    // AND'd, they narrow the ids every result is in.  Anywhere else (in an
    // OR) they are a criterion of their own, so that an OR matches what any
    // one of its parts matches.
    //
    // eslint-disable-next-line no-inner-declarations
    function addIds(parent, ids) {
      if (parent !== $and) {
        const condition = getIdsCondition(ids);
        idsByCondition.set(condition, ids);
        parent.push(condition);
        return;
      }

      // RFC 3501: multiple criteria are AND'd; intersect when set already populated
      if (mustIncludeIds) {
        const newIds = new Set(ids);
        for (const id of set) {
          if (!newIds.has(id)) set.delete(id);
        }
      } else {
        for (const id of ids) {
          set.add(id);
        }
      }

      mustIncludeIds = true;
    }

    // eslint-disable-next-line no-inner-declarations
    async function walkQuery(parent, ne, node) {
      for (const term of node) {
        // <https://github.com/nodemailer/wildduck/issues/531#issuecomment-1756877321>
        switch (term.key) {
          case 'all': {
            if (ne) {
              parent.push({
                // should not match anything
                _id: -1
              });
            }

            break;
          }

          case 'not': {
            const group = [term.value || []].flat();
            // NOT (A B) is (NOT A) OR (NOT B)
            if (!ne && group.length > 1)
              await walkQuery(parent, false, [
                {
                  key: 'or',
                  value: group.map((value) => ({ key: 'not', value }))
                }
              ]);
            else await walkQuery(parent, !ne, group);
            break;
          }

          case 'or': {
            // NOT (A OR B) is (NOT A) AND (NOT B)
            if (ne) {
              for (const entry of term.value || []) {
                await walkQuery(parent, false, [{ key: 'not', value: entry }]);
              }

              break;
            }

            //
            // Each part is a group of its own: one search key can be several
            // criteria that all have to match (e.g. NEW is RECENT UNSEEN)
            //
            const $or = [];
            let matchesAll = false;

            for (const entry of term.value || []) {
              const group = [];
              await walkQuery(group, false, [entry || []].flat());
              // (e.g. ALL, so the OR matches every message)
              if (group.length === 0) matchesAll = true;
              else $or.push(group.length === 1 ? group[0] : { $and: group });
            }

            if (!matchesAll && $or.length > 0) {
              //
              // An OR of parts that each matched by ids (a mail client's
              // search of every field, `OR FROM x OR SUBJECT x BODY x`) is
              // one set of ids, of all the parts, and not the ids of every
              // part bound to the statement (see `MAX_BOUND_IDS`)
              //
              if ($or.every((part) => idsByCondition.has(part))) {
                addIds(parent, [
                  ...new Set($or.flatMap((part) => idsByCondition.get(part)))
                ]);
              } else {
                parent.push({
                  $or
                });
              }
            }

            break;
          }

          case 'text': // search over entire email
          case 'body': {
            // (TEXT matches the header or body, RFC 3501 section 6.4.4)
            const isText = term.key === 'text';
            const bodyNe = isText ? false : ne;
            const value = decodeTerm(term.value);

            //
            // use FTS5 for full text search in onSearch function
            // <https://kimsereylam.com/sqlite/2020/03/06/full-text-search-with-sqlite.html>
            //

            //
            // TODO: note this is currently disabled (see notes in sqlite-server.js regarding fts5)
            // WARNING: when enabling FTS5, term.value MUST be sanitized against
            // FTS5 query syntax injection (*, ", OR, AND, NOT, NEAR, column:)
            // to prevent users from crafting malicious MATCH expressions.
            //
            // (without FTS5, and when its table does not exist yet)
            const scanText = () =>
              scanIds(
                session.db,
                'Messages',
                `text ${bodyNe ? 'NOT LIKE' : 'LIKE'} $p1 ESCAPE '\\'`,
                {
                  mailbox: mailbox._id.toString(),
                  p1: `%${escapeSqliteLike(value)}%`
                }
              );

            let sql;
            if (env.SQLITE_FTS5_ENABLED) {
              // Sanitize FTS5 query to prevent injection of operators
              // (*, ", OR, AND, NOT, NEAR, column:).  Wrap the term in
              // double-quotes so FTS5 treats it as a literal phrase.
              const sanitized = value
                .replace(/"/g, '""') // escape embedded double-quotes
                .replace(/\*/g, ''); // strip wildcard operator
              if (bodyNe) {
                // FTS5 does not support NOT MATCH; use a NOT IN subquery
                sql = {
                  query: `select _id from Messages where mailbox = $mailbox and _id NOT IN (SELECT _id FROM Messages_fts WHERE text MATCH $p1);`,
                  values: {
                    mailbox: mailbox._id.toString(),
                    p1: `"${sanitized}"`
                  }
                };
              } else {
                sql = {
                  query: `select _id from Messages_fts where text MATCH $p1 ORDER BY rank;`,
                  values: {
                    p1: `"${sanitized}"`
                  }
                };
              }
            }

            let ids;
            try {
              // (LIKE metacharacters are escaped so they match literally)
              ids = sql
                ? session.db.prepare(sql.query).pluck().all(sql.values)
                : await scanText();
            } catch (err) {
              // Graceful fallback: if Messages_fts table doesn't exist yet
              // (migration pending), retry with LIKE query
              if (
                env.SQLITE_FTS5_ENABLED &&
                err.message &&
                err.message.includes('Messages_fts')
              ) {
                ids = await scanText();
              } else {
                throw err;
              }
            }

            //
            // TEXT also matches the indexed header values (e.g. Subject and
            // From), as a HEADER search does: lowercased, with LIKE
            //
            if (isText) {
              const pattern = `%${escapeSqliteLike(value.toLowerCase())}%`;
              const matched = new Set([
                ...ids,
                ...(await scanIds(
                  session.db,
                  'Messages, json_each(Messages.headers)',
                  `json_extract(value, '$.value') LIKE $p1 ESCAPE '\\'`,
                  { mailbox: mailbox._id.toString(), p1: pattern }
                ))
              ]);

              ids = ne
                ? getOtherIds(session.db, mailbox._id.toString(), matched)
                : [...matched];
            }

            addIds(parent, ids);

            // NOTE: this is the wildduck reference (which does not support NOT matches)
            // search over email body
            // if (term.value && !ne) {
            //   query.searchable = true;
            //   query.$text = {
            //     $search: term.value
            //   };
            // } else {
            //   // can not search by text
            //   parent.push({
            //     // should not match anything
            //     _id: -1
            //   });
            // }

            break;
          }

          case 'modseq': {
            parent.push({
              modseq: {
                [ne ? '$lt' : '$gte']: term.value
              }
            });
            break;
          }

          case 'uid': {
            if (Array.isArray(term.value)) {
              if (term.value.length === 0) {
                // a message that does not exist: nothing matches it, and
                // everything matches NOT
                if (!ne) {
                  parent.push({
                    _id: -1
                  });
                }

                break;
              }

              // <https://github.com/nodemailer/wildduck/pull/570>
              // if (
              //   !_.isEqual(_.sortBy(term.value), _.sortBy(session.selected.uidList))
              // )
              if (
                term.value.length !== session.selected.uidList.length &&
                term.value.length > 0
              ) {
                // not 1:*
                parent.push({
                  uid: tools.checkRangeQuery(term.value, ne, term.isContiguous)
                });
              } else if (ne) {
                parent.push({
                  // should not match anything
                  _id: -1
                });
              }
            } else {
              parent.push({
                uid: {
                  [ne ? '$ne' : '$eq']: term.value
                }
              });
            }

            break;
          }

          case 'flag': {
            switch (term.value) {
              case '\\Seen':
              case '\\Deleted': {
                // message object has "unseen" and "undeleted" properties
                if (term.exists) {
                  parent.push({
                    ['un' + term.value.toLowerCase().slice(1)]: ne
                  });
                } else {
                  parent.push({
                    ['un' + term.value.toLowerCase().slice(1)]: !ne
                  });
                }

                break;
              }

              case '\\Flagged':
              case '\\Draft': {
                if (term.exists) {
                  parent.push({
                    [term.value.toLowerCase().slice(1)]: !ne
                  });
                } else {
                  parent.push({
                    [term.value.toLowerCase().slice(1)]: ne
                  });
                }

                break;
              }

              default: {
                // Custom keywords are stored in the brotli-compressed
                // `flags` blob and cannot be queried via SQL operators.
                // Decode each message's flags and filter in JavaScript,
                // as BODY/TEXT/HEADER searches are (see addIds).
                //
                // A search sees the keywords a FETCH shows: the flags and
                // the labels (set through the API), compared without case,
                // as IMAP compares keywords.
                const wantPresent = term.exists ? !ne : ne;
                const keyword = String(term.value).toLowerCase();
                if (!keywordsById) {
                  keywordsById = new Map();
                  const flagRows = session.db
                    .prepare(
                      'select _id, flags, labels from Messages where mailbox = $mailbox;'
                    )
                    .all({ mailbox: mailbox._id.toString() });
                  // (most messages have one of a few sets of flags, and
                  // each is stored compressed: a set is decoded once, not
                  // once for every message that has it)
                  const decoded = new Map();
                  for (const row of flagRows) {
                    const key = [row.flags, row.labels]
                      .map((value) => value?.toString('base64'))
                      .join('\n');
                    let keywords = decoded.get(key);
                    if (!keywords) {
                      keywords = new Set(
                        getImapFlags({
                          flags: decodeMetadata(row.flags, recursivelyParse),
                          labels: row.labels
                            ? decodeMetadata(row.labels, recursivelyParse)
                            : []
                        }).map((f) => f.toLowerCase())
                      );
                      decoded.set(key, keywords);
                    }

                    keywordsById.set(row._id, keywords);
                  }
                }

                const matchedIds = [];
                for (const [id, keywords] of keywordsById) {
                  const has = keywords.has(keyword);
                  if (wantPresent ? has : !has) {
                    matchedIds.push(id);
                  }
                }

                addIds(parent, matchedIds);
              }
            }

            break;
          }

          case 'header': {
            {
              //
              // The header value is matched as a literal with LIKE.  Indexed
              // header values are stored lowercased (see
              // `generateIndexedHeaders` in the message handler), so the
              // lowercased term matches them case-insensitively, non-ASCII
              // characters included.
              //
              // REGEXP must not be used for user-supplied terms: the
              // sqlite-regex extension is optional, and it fails with
              // "utf8 err" for every row of a mailbox as soon as one header
              // value is not valid UTF-8 (a header that decoded to a lone
              // surrogate is stored as a JSON escape and extracted as
              // invalid UTF-8), which made every HEADER search of such a
              // mailbox fail.
              //
              const pattern = `%${escapeSqliteLike(
                decodeTerm(term.value).toLowerCase()
              )}%`;

              // (the messages that have the header, with the value if one
              //  is given; NOT HEADER is every other message, so also those
              //  without the header)
              const ids = await scanIds(
                session.db,
                'Messages, json_each(Messages.headers)',
                term.value
                  ? `json_extract(value, '$.key') = $p1 and json_extract(value, '$.value') LIKE $p2 ESCAPE '\\'`
                  : `json_extract(value, '$.key') = $p1`,
                {
                  mailbox: mailbox._id.toString(),
                  p1: term.header,
                  ...(term.value ? { p2: pattern } : {})
                }
              );
              addIds(
                parent,
                ne ? getOtherIds(session.db, mailbox._id.toString(), ids) : ids
              );

              // wildduck/mongodb version
              // const entry = term.value
              //   ? {
              //       headers: {
              //         $elemMatch: {
              //           key: term.header,
              //           value: ne
              //             ? {
              //                 // not can not have a regex, so try exact match instead even if it fails
              //                 $not: {
              //                   $eq: Buffer.from(term.value, 'binary')
              //                     .toString()
              //                     .toLowerCase()
              //                     .trim()
              //                 }
              //               }
              //             : {
              //                 $regex: regex,
              //                 $options: 'i'
              //               }
              //         }
              //       }
              //     }
              //   : {
              //       'headers.key': ne
              //         ? {
              //             $ne: term.header
              //           }
              //         : term.header
              //     };
            }

            break;
          }

          case 'date':
          case 'internaldate':
          case 'headerdate': {
            {
              let op = false;
              const dateObj = new Date(term.value + ' GMT');
              // (a date that matches the IMAP date syntax can still be
              // invalid, e.g. "99-Jan-2020"; that is the client's error)
              if (Number.isNaN(dateObj.getTime()))
                throw new IMAPError(
                  i18n.translateError('IMAP_INVALID_SEARCH'),
                  { imapResponse: 'CANNOT' }
                );
              // IMPORTANT: Convert Date to ISO string because SQLite cannot
              // bind Date objects (throws "can only bind numbers, strings,
              // bigints, buffers, and null"). Dates are stored as ISO strings
              // in the database (via the Date setter in mongoose-to-sqlite).
              const value = dateObj.toISOString();
              switch (term.operator) {
                case '<': {
                  op = '$lt';
                  break;
                }

                case '<=': {
                  op = '$lte';
                  break;
                }

                case '>': {
                  op = '$gt';
                  break;
                }

                case '>=': {
                  op = '$gte';
                  break;
                }

                default: {
                  break;
                }
              }

              const endOfDay = new Date(
                dateObj.getTime() + 24 * 3600 * 1000
              ).toISOString();
              const entry = op
                ? {
                    [op]: value
                  }
                : // NOTE: slight difference here with wildduck
                  //       in that we support json-sql by having an object
                  //       instead of an array of objects for the same prop
                  // json-sql version:
                  {
                    $gte: value,
                    $lt: endOfDay
                  };
              // wildduck version:
              // : [
              //     {
              //       $gte: value
              //     },
              //     {
              //       $lt: new Date(value.getTime() + 24 * 3600 * 1000)
              //     }
              //   ];

              // headerdate => hdate
              // internaldate => idate
              // date => $or
              // <https://github.com/nodemailer/wildduck/issues/560>
              // For single-operator searches (BEFORE, SINCE, SENTBEFORE, etc.),
              // `entry` is {$op: value} and $not works correctly.
              // For "ON date" searches (no operator), `entry` is {$gte: X, $lt: Y}.
              // json-sql-enhanced's $not incorrectly negates compound conditions as
              // NOT(A) AND NOT(B) instead of NOT(A AND B) = NOT(A) OR NOT(B).
              // So for negated ON-date, manually construct the correct inversion.
              switch (term.key) {
                case 'headerdate': {
                  if (ne && !op) {
                    parent.push({
                      $or: [
                        { hdate: { $lt: value } },
                        { hdate: { $gte: endOfDay } }
                      ]
                    });
                  } else {
                    parent.push({
                      hdate: ne ? { $not: entry } : entry
                    });
                  }

                  break;
                }

                case 'internaldate': {
                  if (ne && !op) {
                    parent.push({
                      $or: [
                        { idate: { $lt: value } },
                        { idate: { $gte: endOfDay } }
                      ]
                    });
                  } else {
                    parent.push({
                      idate: ne ? { $not: entry } : entry
                    });
                  }

                  break;
                }

                case 'date': {
                  if (ne) {
                    // Negated: NOT(hdate_in_range OR idate_in_range)
                    // De Morgan's: (NOT hdate_in_range) AND (NOT idate_in_range)
                    if (op) {
                      // Single op: $not works correctly
                      parent.push({
                        $and: [
                          { hdate: { $not: { [op]: value } } },
                          { idate: { $not: { [op]: value } } }
                        ]
                      });
                    } else {
                      // ON-date: manually invert each
                      parent.push({
                        $and: [
                          {
                            $or: [
                              { hdate: { $lt: value } },
                              { hdate: { $gte: endOfDay } }
                            ]
                          },
                          {
                            $or: [
                              { idate: { $lt: value } },
                              { idate: { $gte: endOfDay } }
                            ]
                          }
                        ]
                      });
                    }
                  } else {
                    // Positive: match if EITHER hdate OR idate is in range
                    parent.push({
                      $or: [{ hdate: entry }, { idate: entry }]
                    });
                  }

                  break;
                }

                default: {
                  throw new TypeError(`${term.key} unsupported`);
                }
              }
            }

            break;
          }

          case 'size': {
            {
              let op = '$eq';
              const value = Number(term.value) || 0;
              switch (term.operator) {
                case '<': {
                  op = '$lt';
                  break;
                }

                case '<=': {
                  op = '$lte';
                  break;
                }

                case '>': {
                  op = '$gt';
                  break;
                }

                case '>=': {
                  op = '$gte';
                  break;
                }

                default: {
                  this.logger.fatal(new TypeError('Unknown term operator'), {
                    term,
                    node,
                    mailboxId,
                    options,
                    session
                  });
                  break;
                }
              }

              let entry = {
                [op]: value
              };

              entry = {
                size: ne
                  ? {
                      $not: entry
                    }
                  : entry
              };

              if (!_.isEmpty(entry)) parent.push(entry);
            }

            break;
          }

          // NOTE: CHARSET unsupported
          case 'charset': {
            // <https://github.com/nodemailer/wildduck/issues/562>
            break;
          }

          default: {
            this.logger.fatal(new TypeError(`Unknown term key "${term.key}"`), {
              term,
              node,
              mailboxId,
              options,
              session
            });
            break;
          }
        }
      }
    }

    await walkQuery($and, false, options.query);

    //
    // When subqueries (TEXT/BODY/HEADER/keyword) have narrowed results
    // to a known set of _id values, inject them directly into the SQL
    // WHERE clause instead of fetching all rows and filtering in JS.
    // This avoids a full-table iterate + per-row Set.has() check that
    // dominated CPU in profiling (57% of total CPU time).
    //
    // (see `MAX_BOUND_IDS`)
    if (mustIncludeIds && set.size === 0) {
      // Subqueries matched nothing — short-circuit with empty result
      fn(null, { uidList: [], highestModseq: 0 });
      return;
    }

    const ids = [...set];
    const condition = query;

    try {
      for (let i = 0; i === 0 || i < ids.length; i += MAX_BOUND_IDS) {
        const chunk = mustIncludeIds
          ? [{ _id: { $in: ids.slice(i, i + MAX_BOUND_IDS) } }]
          : [];
        if ($and.length + chunk.length > 0) query.$and = [...$and, ...chunk];

        const sql = builder.build({
          type: 'select',
          table: 'Messages',
          condition,
          fields: ['_id', 'uid', 'modseq']
        });

        let statement;
        try {
          // (a mailbox without that index is read as before)
          if (mustIncludeIds)
            statement = session.db.prepare(
              sql.query.replace(
                'from "Messages" where',
                `from "Messages" indexed by "${ID_INDEX}" where`
              )
            );
        } catch {}

        statement ||= session.db.prepare(sql.query);
        for (const message of statement.iterate(sql.values)) {
          if (highestModseq < message.modseq) highestModseq = message.modseq;
          uidList.add(message.uid);
        }

        if (mustIncludeIds) await setImmediate();
      }
    } catch (err) {
      err.isCodeBug = true;
      err.mailboxId = mailboxId;
      err.options = options;
      err.condition = condition;
      this.logger.fatal(err, { session, resolver: this.resolver });
      throw new IMAPError(i18n.translateError('IMAP_INVALID_SEARCH'), {
        imapResponse: 'CANNOT'
      });
    }

    // send response
    fn(null, {
      uidList: [...uidList],
      highestModseq
    });
  } catch (err) {
    fn(refineAndLogError(err, session, true, this));
  }
}

module.exports = onSearch;
