/**
 * CardDAV Filter Parser - Focused on Filter Logic Only
 * All XML handling consolidated into xmlHelpers
 * Updated to work with normalized tags (without namespace prefixes)
 *
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const RE2 = require('re2');

const logger = require('#helpers/logger');
const _ = require('#helpers/lodash');

//
// The start of a property in a vCard, up to the parameters it may have, e.g.
// `item1.ADR;TYPE=HOME` (a quoted parameter may hold a ";" or ":")
//
const PARAMS = '(?:;(?:"[^"\\r\\n]*"|[^":;\\r\\n])*)*';
const startOf = (propertyName) =>
  `^(?:[^.:;\\r\\n]+\\.)?${propertyName}${PARAMS}`;

class CardDAVFilterParser {
  constructor() {
    // Compiled patterns of the query (each is tested on every contact)
    this.patterns = new Map();

    // Map vCard properties to database fields
    this.propertyMap = {
      FN: 'fullName',
      EMAIL: 'emails',
      TEL: 'phoneNumbers',
      UID: 'uid'
      // Other properties (ORG, TITLE, NOTE, etc.) will search in 'content' field
    };

    // Properties that are stored as arrays in the database
    this.arrayProperties = {
      EMAIL: true,
      TEL: true
    };

    // Whitelist of allowed property names for security
    this.allowedProperties = new Set([
      'FN',
      'EMAIL',
      'TEL',
      'UID',
      'ORG',
      'TITLE',
      'NOTE',
      'ADR',
      'URL',
      'BDAY',
      'NICKNAME'
    ]);
  }

  /**
   * Parse CardDAV filter into MongoDB query with input validation
   * @param {Object} xmlBody - Parsed XML body
   * @returns {Object} MongoDB query object
   */
  parseFilter(xmlBody) {
    // Validate input
    if (!xmlBody || typeof xmlBody !== 'object') {
      throw new Error('Invalid filter input');
    }

    // Updated to work with normalized tags (without namespace prefixes)
    const addressbookQuery = xmlBody['addressbook-query'];
    if (!addressbookQuery || !addressbookQuery.filter) {
      return {}; // No filter means return all
    }

    const { filter } = addressbookQuery;
    return this.processFilter(filter, 0);
  }

  /**
   * Process a filter element with depth validation
   * @param {Object} filter - The filter element (previously card:filter)
   * @param {number} depth - Current recursion depth
   * @returns {Object} MongoDB query object
   */
  processFilter(filter, depth = 0) {
    // Validate filter depth to prevent stack overflow
    if (depth > 10) {
      throw new Error('Filter nesting too deep');
    }

    // Validate filter structure
    if (!filter || typeof filter !== 'object') {
      throw new Error('Invalid filter structure');
    }

    const testType = filter._attr?.test || 'anyof';
    // Updated to work with normalized tags (without namespace prefixes)
    const propFilters = Array.isArray(filter['prop-filter'])
      ? filter['prop-filter']
      : filter['prop-filter']
      ? [filter['prop-filter']]
      : [];

    if (propFilters.length === 0) {
      return {};
    }

    const queries = propFilters
      .map((propFilter) => this.processPropFilter(propFilter))
      .filter((q) => Object.keys(q).length > 0);

    if (queries.length === 0) {
      return {};
    }

    if (queries.length === 1) {
      return queries[0];
    }

    // Multiple queries - combine with AND or OR
    if (testType === 'allof') {
      return { $and: queries };
    }

    return { $or: queries };
  }

  /**
   * Process a prop-filter element with property validation
   * @param {Object} propFilter - The prop-filter element (previously card:prop-filter)
   * @returns {Object} MongoDB query object
   */
  processPropFilter(propFilter) {
    const propertyName = propFilter._attr?.name?.toUpperCase();
    if (!propertyName) {
      return {};
    }

    // Validate property name against whitelist
    if (!this.allowedProperties.has(propertyName)) {
      logger.warn(
        `Filter parsing security violation: Invalid or disallowed property name: ${propertyName}`
      );
      return {};
    }

    // (a property without a field of its own is searched in the vCard)
    const dbField = this.propertyMap[propertyName] || 'content';

    const queries = [];

    // Handle is-not-defined (an empty element is parsed as an empty string)
    if (Object.hasOwn(propFilter, 'is-not-defined')) {
      queries.push(
        this.processIsNotDefined(
          propertyName,
          dbField,
          propFilter['is-not-defined']
        )
      );
    }

    // Handle text-match elements - Updated to work with normalized tags
    const textMatches = Array.isArray(propFilter['text-match'])
      ? propFilter['text-match']
      : propFilter['text-match']
      ? [propFilter['text-match']]
      : [];

    for (const textMatch of textMatches) {
      queries.push(this.processTextMatch(propertyName, dbField, textMatch));
    }

    // Handle param-filter elements - Updated to work with normalized tags
    const paramFilters = Array.isArray(propFilter['param-filter'])
      ? propFilter['param-filter']
      : propFilter['param-filter']
      ? [propFilter['param-filter']]
      : [];

    for (const paramFilter of paramFilters) {
      queries.push(this.processParamFilter(propertyName, paramFilter));
    }

    // Combine queries for this property
    const validQueries = queries.filter((q) => Object.keys(q).length > 0);
    if (validQueries.length === 0) {
      return {};
    }

    if (validQueries.length === 1) {
      return validQueries[0];
    }

    // (RFC 6352 section 10.5.1: "anyof" is the default)
    return propFilter._attr.test === 'allof'
      ? { $and: validQueries }
      : { $or: validQueries };
  }

  /**
   * Process an is-not-defined element
   * @param {string} propertyName - vCard property name
   * @param {string} dbField - Database field name
   * @param {Object} isNotDefined - The is-not-defined element (previously card:is-not-defined)
   * @returns {Object} MongoDB query object
   */
  processIsNotDefined(propertyName, dbField, isNotDefined) {
    const negateCondition = isNotDefined._attr?.['negate-condition'] === 'yes';

    if (dbField === 'content') {
      const query = {
        content: { $regex: `${startOf(propertyName)}:`, $options: 'im' }
      };
      return negateCondition ? query : { $not: query };
    }

    if (this.arrayProperties[propertyName]) {
      // For array properties
      if (negateCondition) {
        // Property must exist (array not empty)
        return { [dbField]: { $exists: true, $not: { $size: 0 } } };
      }

      // Property must not exist (array empty or missing)
      return {
        $or: [{ [dbField]: { $exists: false } }, { [dbField]: { $size: 0 } }]
      };
    }

    // For simple properties
    if (negateCondition) {
      // Property must exist
      return { [dbField]: { $exists: true, $nin: [null, ''] } };
    }

    // Property must not exist
    return {
      $or: [
        { [dbField]: { $exists: false } },
        { [dbField]: null },
        { [dbField]: '' }
      ]
    };
  }

  /**
   * Process a text-match element
   * @param {string} propertyName - vCard property name
   * @param {string} dbField - Database field name
   * @param {Object} textMatch - The text-match element (previously card:text-match)
   * @returns {Object} MongoDB query object
   */
  processTextMatch(propertyName, dbField, textMatch) {
    const searchValue = textMatch._ || textMatch;
    if (!searchValue || typeof searchValue !== 'string') {
      return {};
    }

    const collation = textMatch._attr?.collation || 'i;unicode-casemap';

    //
    // RFC 6352 §10.4.1: if the client requests a collation the server does
    // not support, the server MUST respond with a 422 Unprocessable Entity
    // status containing the card:supported-collation precondition violation.
    //
    const SUPPORTED_COLLATIONS = new Set([
      'i;ascii-casemap',
      'i;unicode-casemap',
      'i;octet',
      // bare forms used by some clients (RFC 4790 §4 aliases)
      'ascii-casemap',
      'unicode-casemap',
      'octet'
    ]);
    if (!SUPPORTED_COLLATIONS.has(collation)) {
      const err = new Error(
        `Unsupported collation: ${collation}. ` +
          'Supported collations: i;ascii-casemap, i;unicode-casemap, i;octet'
      );
      err.status = 422;
      err.isSupportedCollationError = true;
      throw err;
    }

    const matchType = textMatch._attr?.['match-type'] || 'contains';
    const negateCondition = textMatch._attr?.['negate-condition'] === 'yes';

    let query;

    if (this.arrayProperties[propertyName]) {
      // Handle array properties (emails, phoneNumbers)
      query = this.buildArrayTextQuery(
        dbField,
        searchValue,
        matchType,
        collation
      );
    } else if (dbField === 'content') {
      // Handle content-based properties
      query = this.buildContentTextQuery(
        propertyName,
        searchValue,
        matchType,
        collation
      );
    } else {
      // Handle simple properties
      query = this.buildTextQuery(dbField, searchValue, matchType, collation);
    }

    if (negateCondition && query) {
      query = { $not: query };
    }

    return query || {};
  }

  /**
   * Process a param-filter element (parameters are searched in the vCard, as
   * the fields of a contact do not have those of each email and phone number)
   * @param {string} propertyName - vCard property name
   * @param {Object} paramFilter - The param-filter element (previously card:param-filter)
   * @returns {Object} MongoDB query object
   */
  processParamFilter(propertyName, paramFilter) {
    const paramName = paramFilter._attr?.name;
    if (!paramName) {
      return {};
    }

    // Escape both paramName and searchValue to prevent ReDoS
    const start = `${startOf(propertyName)};${_.escapeRegExp(paramName)}`;

    if (Object.hasOwn(paramFilter, 'is-not-defined')) {
      const negateCondition =
        paramFilter['is-not-defined']._attr?.['negate-condition'] === 'yes';
      const query = { content: { $regex: `${start}[=;:]`, $options: 'im' } };
      return negateCondition ? query : { $not: query };
    }

    const textMatch = paramFilter['text-match'];
    const searchValue = textMatch?._ || textMatch;
    if (!searchValue || typeof searchValue !== 'string') {
      return {};
    }

    const collation = textMatch._attr?.collation || 'i;unicode-casemap';
    const matchType = textMatch._attr?.['match-type'] || 'contains';
    const negateCondition = textMatch._attr?.['negate-condition'] === 'yes';
    const escapedValue = _.escapeRegExp(searchValue);

    // (a parameter may have a list of values, e.g. `TYPE=WORK,VOICE`)
    const first = '=(?:[^:;\\r\\n]*,)?"?';
    const any = '=[^:;\\r\\n]*';
    const last = '"?[,;:]';
    let pattern;

    switch (matchType) {
      case 'equals': {
        pattern = `${start}${first}${escapedValue}${last}`;
        break;
      }

      case 'starts-with': {
        pattern = `${start}${first}${escapedValue}`;
        break;
      }

      case 'ends-with': {
        pattern = `${start}${any}${escapedValue}${last}`;
        break;
      }

      default: {
        pattern = `${start}${any}${escapedValue}`;
      }
    }

    const query = {
      content: {
        $regex: pattern,
        $options: collation.includes('i;') ? 'im' : 'm'
      }
    };

    return negateCondition ? { $not: query } : query;
  }

  /**
   * Build regex pattern based on match type
   * @param {string} value - Search value
   * @param {string} matchType - Type of match
   * @param {string} flags - Regex flags
   * @returns {Object} MongoDB regex object
   */
  buildRegexPattern(value, matchType, flags) {
    const escapedValue = _.escapeRegExp(value); // escapeRegExp(value); // this.escapeRegex(value);

    switch (matchType) {
      case 'equals': {
        return { $regex: `^${escapedValue}$`, $options: flags };
      }

      case 'contains': {
        return { $regex: escapedValue, $options: flags };
      }

      case 'starts-with': {
        return { $regex: `^${escapedValue}`, $options: flags };
      }

      case 'ends-with': {
        return { $regex: `${escapedValue}$`, $options: flags };
      }

      default: {
        return { $regex: escapedValue, $options: flags };
      }
    }
  }

  /**
   * Build text query for simple properties
   * @param {string} field - Database field name
   * @param {string} value - Search value
   * @param {string} matchType - Type of match
   * @param {string} collation - Collation type
   * @returns {Object} MongoDB query object
   */
  buildTextQuery(field, value, matchType, collation) {
    const isCaseInsensitive = collation.includes('i;');
    const flags = isCaseInsensitive ? 'i' : '';
    //
    // RFC 5051 (i;unicode-casemap): comparisons MUST be performed on
    // Unicode NFC-normalized strings so that canonically equivalent
    // sequences compare equal (e.g. é vs e + combining acute).
    //
    const normalizedValue =
      collation === 'i;unicode-casemap' ? value.normalize('NFC') : value;
    return {
      [field]: this.buildRegexPattern(normalizedValue, matchType, flags)
    };
  }

  /**
   * Build text query for array properties
   * @param {string} field - Database field name
   * @param {string} value - Search value
   * @param {string} matchType - Type of match
   * @param {string} collation - Collation type
   * @returns {Object} MongoDB query object
   */
  buildArrayTextQuery(field, value, matchType, collation) {
    const isCaseInsensitive = collation.includes('i;');
    const flags = isCaseInsensitive ? 'i' : '';
    // RFC 5051: NFC-normalize for i;unicode-casemap
    const normalizedValue =
      collation === 'i;unicode-casemap' ? value.normalize('NFC') : value;
    const regex = this.buildRegexPattern(normalizedValue, matchType, flags);

    return {
      [field]: {
        $elemMatch: {
          value: regex
        }
      }
    };
  }

  /**
   * Build text query for content-based properties
   * @param {string} propertyName - vCard property name
   * @param {string} value - Search value
   * @param {string} matchType - Type of match
   * @param {string} collation - Collation type
   * @returns {Object} MongoDB query object
   */
  buildContentTextQuery(propertyName, value, matchType, collation) {
    const isCaseInsensitive = collation.includes('i;');
    const flags = isCaseInsensitive ? 'im' : 'm';
    // RFC 5051: NFC-normalize for i;unicode-casemap
    const normalizedValue =
      collation === 'i;unicode-casemap' ? value.normalize('NFC') : value;
    const escapedValue = _.escapeRegExp(normalizedValue); // this.escapeRegex(value);

    // Build regex to match property value in vCard content
    let pattern;
    switch (matchType) {
      case 'equals': {
        pattern = `${startOf(propertyName)}:${escapedValue}$`;
        break;
      }

      case 'contains': {
        pattern = `${startOf(propertyName)}:[^\\r\\n]*${escapedValue}`;
        break;
      }

      case 'starts-with': {
        pattern = `${startOf(propertyName)}:${escapedValue}`;
        break;
      }

      case 'ends-with': {
        pattern = `${startOf(propertyName)}:[^\\r\\n]*${escapedValue}$`;
        break;
      }

      default: {
        pattern = `${startOf(propertyName)}:[^\\r\\n]*${escapedValue}`;
      }
    }

    return { content: { $regex: pattern, $options: flags } };
  }

  /**
   * Check if a contact matches a query from parseFilter
   * @param {Object} contact - Contact (or an item of one of its arrays)
   * @param {Object} query - MongoDB query object
   * @returns {boolean} True if the contact matches
   */
  matches(contact, query) {
    return Object.entries(query).every(([key, value]) => {
      if (key === '$and') return value.every((q) => this.matches(contact, q));
      if (key === '$or') return value.some((q) => this.matches(contact, q));
      if (key === '$not') return !this.matches(contact, value);
      return this.matchesCondition(contact[key] ?? null, value);
    });
  }

  /**
   * Check if the value of a field matches its condition in a query
   * @param {*} actual - Value of the field
   * @param {*} condition - Value to equal, or object of operators
   * @returns {boolean} True if the value matches
   */
  matchesCondition(actual, condition) {
    if (condition === null || typeof condition !== 'object')
      return actual === condition;

    return Object.entries(condition).every(([operator, expected]) => {
      switch (operator) {
        case '$regex': {
          const key = `${condition.$options}/${expected}`;
          let pattern = this.patterns.get(key);
          if (!pattern) {
            pattern = new RE2(expected, condition.$options);
            this.patterns.set(key, pattern);
          }

          // (a long line of a vCard is folded, so it is unfolded first, and
          //  lines end with "\n" as that is all `^` and `$` of RE2 know)
          return pattern.test(
            (actual ?? '').replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '')
          );
        }

        case '$options': {
          return true;
        }

        case '$exists': {
          return (actual !== null) === expected;
        }

        case '$nin': {
          return !expected.includes(actual);
        }

        case '$size': {
          return actual?.length === expected;
        }

        case '$elemMatch': {
          return Boolean(actual?.some((item) => this.matches(item, expected)));
        }

        case '$not': {
          return !this.matchesCondition(actual, expected);
        }

        default: {
          throw new TypeError(`Unsupported operator: ${operator}`);
        }
      }
    });
  }

  /**
   * Escape special regex characters
   * @param {string} string - String to escape
   * @returns {string} Escaped string
   */
  escapeRegex(string) {
    return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
}

module.exports = CardDAVFilterParser;
