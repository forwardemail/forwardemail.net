/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { Buffer } = require('node:buffer');
const crypto = require('node:crypto');

const Boom = require('@hapi/boom');
const xmlbuilder = require('xmlbuilder');
const { parseStringPromise, processors } = require('xml2js');

const assertSafeXml = require('#helpers/assert-safe-xml');

// how many objects deep the XML of a request is read
const MAX_XML_DEPTH = 64;

//
// Properties whose value the server builds as XML (an href, a resource type,
// a privilege set). Any other value is escaped: a stored vCard, an address
// book's name or description (text from the client) that starts with "<"
// and ends with ">" would otherwise be emitted as raw XML into the
// multistatus response.
//
const RAW_XML_PROPS = new Set([
  'cal:calendar-home-set',
  'card:addressbook-home-set',
  'card:supported-address-data',
  'cs:push-transports',
  'd:current-user-principal',
  'd:current-user-privilege-set',
  'd:owner',
  'd:principal-collection-set',
  'd:principal-URL',
  'd:resourcetype',
  'd:supported-report-set'
]);

function isRawXmlValue(prop) {
  return (
    RAW_XML_PROPS.has(prop.name) &&
    typeof prop.value === 'string' &&
    prop.value.startsWith('<') &&
    prop.value.endsWith('>')
  );
}

/**
 * Encode special characters for XML content to prevent parsing errors
 * @param {string} str - String to encode
 * @returns {string} - XML-safe encoded string
 */
function encodeXMLEntities(str) {
  if (typeof str !== 'string') return str;

  return str
    .replace(/&/g, '&amp;') // Must be first to avoid double-encoding
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Parse XML string into a JavaScript object with security protections
 * @param {string} xmlString - XML string to parse
 * @returns {Promise<Object>} - Parsed XML as JavaScript object
 */
async function parseXML(xmlString) {
  // Validate input
  if (typeof xmlString !== 'string')
    throw Boom.badRequest('XML input must be a string');

  // Check XML size limit (1MB)
  if (xmlString.length > 1024 * 1024)
    throw Boom.badRequest('XML input too large');

  // Check for XML bomb / XXE patterns (case-insensitive, shared helper)
  assertSafeXml(xmlString);

  // Parse with security options
  let parsed;
  try {
    parsed = await parseStringPromise(xmlString, {
      explicitArray: false,
      explicitCharkey: false,
      trim: true,
      attrkey: '_attr',
      charkey: '_',
      normalizeTags: true,
      tagNameProcessors: [processors.stripPrefix]
    });
  } catch {
    // (what its parser cannot read, and what it throws over: an element
    // named as its key for text, an attribute named as what every object has)
    throw Boom.badRequest('XML input is not well-formed');
  }

  // (an element is an object, or one of a list of them; a request is a few
  // of them deep, and what logs an error with such a body, 1,600 deep, fails)
  let level = [parsed];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_XML_DEPTH) throw Boom.badRequest('XML input too deep');
    level = level.flatMap((value) =>
      value && typeof value === 'object' ? Object.values(value) : []
    );
  }

  return parsed;
}

/**
 * The XML of a request, if it has any: one without a body, or with a body
 * that is not read as text, has an object for one, which was parsed as the
 * text "[object Object]" and failed (RFC 4918 9.1 reads a PROPFIND without a
 * body as a request for all properties)
 * @param {*} body - What the body parser made of the body
 * @returns {Promise<Object|null>} - Parsed XML object, or null without XML
 */
async function parseBody(body) {
  return typeof body === 'string' && body ? parseXML(body) : null;
}

/**
 * Extract requested properties from PROPFIND XML or CardDAV query XML
 * Enhanced to handle both PROPFIND and CardDAV addressbook-query/multiget
 * @param {Object} xmlBody - Parsed XML body
 * @returns {Array<string>} - Array of requested property names
 */
function extractRequestedProps(xmlBody) {
  const props = [];

  // Handle PROPFIND requests (existing functionality)
  if (xmlBody && xmlBody.propfind && xmlBody.propfind.prop) {
    const requestedProps = xmlBody.propfind.prop;
    props.push(...Object.keys(requestedProps));
  }

  // Handle addressbook-query requests (new functionality)
  else if (
    xmlBody &&
    xmlBody['addressbook-query'] &&
    xmlBody['addressbook-query'].prop
  ) {
    const requestedProps = xmlBody['addressbook-query'].prop;
    props.push(...Object.keys(requestedProps));
  }

  // Handle addressbook-multiget requests (new functionality)
  else if (
    xmlBody &&
    xmlBody['addressbook-multiget'] &&
    xmlBody['addressbook-multiget'].prop
  ) {
    const requestedProps = xmlBody['addressbook-multiget'].prop;
    props.push(...Object.keys(requestedProps));
  }

  // Default props if none specified
  if (props.length === 0)
    return ['displayname', 'resourcetype', 'getetag', 'address-data'];

  return props;
}

/**
 * Extract hrefs from multiget request (NEW FUNCTION)
 * @param {Object} xmlBody - Parsed XML body
 * @returns {Array<string>} Array of href values
 */
function extractHrefs(xmlBody) {
  const hrefs = [];

  if (
    xmlBody &&
    xmlBody['addressbook-multiget'] &&
    xmlBody['addressbook-multiget'].href
  ) {
    const hrefData = xmlBody['addressbook-multiget'].href;

    if (Array.isArray(hrefData))
      hrefs.push(...hrefData.map((href) => href._ || href));
    else hrefs.push(hrefData._ || hrefData);
  }

  return hrefs;
}

// A search is run on every contact, so it has a limited number of filters and
// length of text (with a longer text even RE2 can take many seconds, once its
// states no longer fit in its memory)
const MAX_FILTERS = 100;
const MAX_FILTER_TEXT = 250;

function isTooLong(text) {
  return typeof text === 'string' && text.length > MAX_FILTER_TEXT;
}

/**
 * Validate filter structure before processing (NEW FUNCTION)
 * @param {Object} xmlBody - Parsed XML body
 * @returns {Object} Validation result with isValid and error
 */

function validateFilter(xmlBody) {
  try {
    const addressbookQuery = xmlBody && xmlBody['addressbook-query'];
    if (!addressbookQuery) return { isValid: true }; // No query is valid (returns all)

    const { filter } = addressbookQuery;
    if (!filter) return { isValid: true }; // No filter is valid (returns all)

    // Check for prop-filter elements
    const propFilters = Array.isArray(filter['prop-filter'])
      ? filter['prop-filter']
      : filter['prop-filter']
      ? [filter['prop-filter']]
      : [];

    // (every prop-filter, text-match and param-filter counts)
    let count = propFilters.length;

    for (const propFilter of propFilters) {
      // Validate prop-filter has name attribute
      if (!propFilter._attr || !propFilter._attr.name) {
        return {
          isValid: false,
          error: 'prop-filter element must have a name attribute'
        };
      }

      // Validate text-match elements
      const textMatches = Array.isArray(propFilter['text-match'])
        ? propFilter['text-match']
        : propFilter['text-match']
        ? [propFilter['text-match']]
        : [];

      for (const textMatch of textMatches) {
        if (isTooLong(textMatch._ || textMatch)) {
          return {
            isValid: false,
            error: `text-match element must not be longer than ${MAX_FILTER_TEXT} characters`
          };
        }

        if (textMatch._attr) {
          const matchType = textMatch._attr['match-type'];
          if (
            matchType &&
            !['equals', 'contains', 'starts-with', 'ends-with'].includes(
              matchType
            )
          ) {
            return {
              isValid: false,
              error: `Invalid match-type: ${matchType}`
            };
          }

          const { collation } = textMatch._attr;
          if (
            collation &&
            ![
              'i;ascii-casemap',
              'i;unicode-casemap',
              'unicode-casemap'
            ].includes(collation)
          ) {
            return {
              isValid: false,
              error: `Invalid collation: ${collation}`
            };
          }
        }
      }

      // Validate param-filter elements
      const paramFilters = Array.isArray(propFilter['param-filter'])
        ? propFilter['param-filter']
        : propFilter['param-filter']
        ? [propFilter['param-filter']]
        : [];

      for (const paramFilter of paramFilters) {
        if (!paramFilter._attr || !paramFilter._attr.name) {
          return {
            isValid: false,
            error: 'param-filter element must have a name attribute'
          };
        }

        const textMatch = paramFilter['text-match'];
        if (
          isTooLong(paramFilter._attr.name) ||
          isTooLong(textMatch?._ || textMatch)
        ) {
          return {
            isValid: false,
            error: `param-filter element must not have a name or text-match longer than ${MAX_FILTER_TEXT} characters`
          };
        }
      }

      count += textMatches.length + paramFilters.length;
    }

    if (count > MAX_FILTERS) {
      return {
        isValid: false,
        error: `filter element must not have more than ${MAX_FILTERS} conditions`
      };
    }

    return { isValid: true };
  } catch (err) {
    return {
      isValid: false,
      error: `Filter validation error: ${err.message}`
    };
  }
}

/**
 * Generate error response for invalid filters (NEW FUNCTION)
 * @param {string} errorMessage - Error message
 * @returns {string} XML error response
 */
function getFilterErrorXML(errorMessage) {
  const xml = xmlbuilder.create('d:multistatus', {
    version: '1.0',
    // eslint-disable-next-line unicorn/text-encoding-identifier-case
    encoding: 'UTF-8',
    invalidCharReplacement: ''
  });

  xml.att('xmlns:d', 'DAV:');
  xml.att('xmlns:card', 'urn:ietf:params:xml:ns:carddav');

  const response = xml.ele('d:response');
  response.ele('d:status', {}, 'HTTP/1.1 400 Bad Request');
  response.ele('d:error').ele('card:valid-filter', {}, errorMessage);

  return xml.end({ pretty: true });
}

/**
 * Generate a multistatus XML response (EXISTING FUNCTION - PRESERVED)
 * @param {Array<Object>} responses - Array of response objects
 * @returns {string} - XML string
 */
function getMultistatusXML(responses) {
  // (a character XML 1.0 cannot hold, e.g. a control character in a stored
  //  vCard, is dropped, as otherwise it made every REPORT of the address
  //  book fail)
  const xml = xmlbuilder.create('d:multistatus', {
    version: '1.0',
    // eslint-disable-next-line unicorn/text-encoding-identifier-case
    encoding: 'UTF-8',
    invalidCharReplacement: ''
  });

  xml.att('xmlns:d', 'DAV:');
  xml.att('xmlns:card', 'urn:ietf:params:xml:ns:carddav');
  xml.att('xmlns:cal', 'urn:ietf:params:xml:ns:caldav');
  xml.att('xmlns:cs', 'http://calendarserver.org/ns/');

  for (const response of responses) {
    const responseEl = xml.ele('d:response');
    responseEl.ele('d:href', {}, response.href);

    for (const propstat of response.propstat) {
      const propstatEl = responseEl.ele('d:propstat');
      //
      // IMPORTANT: emit <d:status> BEFORE <d:prop> to match the CalDAV
      // adapter's output order (caldav-adapter/common/x-build.js).  iOS
      // dataaccessd may rely on this ordering when parsing push-transports.
      //
      propstatEl.ele('d:status', {}, `HTTP/1.1 ${propstat.status}`);
      const propEl = propstatEl.ele('d:prop');

      for (const prop of propstat.props) {
        if (isRawXmlValue(prop)) {
          // Handle XML value
          propEl.ele(prop.name).raw(prop.value);
        } else {
          // Handle text value
          propEl.ele(prop.name, {}, prop.value || '');
        }
      }
    }
  }

  return xml.end({ pretty: true });
}

/**
 * Generate XML for PROPFIND response for a contact (EXISTING FUNCTION - PRESERVED)
 * @param {Object} contact - Contact object
 * @param {Array<string>} props - Requested properties
 * @returns {string} - XML string
 */
function getPropfindContactXML(contact, props) {
  const responses = [
    {
      href: contact.href,
      propstat: [
        {
          props: [],
          status: '200 OK'
        }
      ]
    }
  ];

  const propstat = responses[0].propstat[0];

  for (const prop of props) {
    switch (prop) {
      case 'getetag': {
        propstat.props.push({
          name: 'd:getetag',
          value: contact.etag
        });
        break;
      }

      case 'getcontenttype': {
        propstat.props.push({
          name: 'd:getcontenttype',
          value: 'text/vcard; charset=utf-8'
        });
        break;
      }

      case 'resourcetype': {
        propstat.props.push({
          name: 'd:resourcetype',
          value: ''
        });
        break;
      }

      case 'address-data': {
        propstat.props.push({
          name: 'card:address-data',
          value: contact.content
        });
        break;
      }

      default: {
        // Property not supported
        break;
      }
    }
  }

  return getMultistatusXML(responses);
}

/**
 * Generate XML for addressbook-query REPORT response (ENHANCED EXISTING FUNCTION)
 * Enhanced to handle both 'vcard' and 'content' properties and more property types
 * @param {Array<Object>} contacts - Array of contact objects
 * @param {Array<string>} props - Requested properties
 * @returns {string} - XML string
 */
function getAddressbookQueryXML(contacts, props) {
  const responses = [];

  for (const contact of contacts) {
    const response = {
      href: contact.href,
      propstat: [
        {
          props: [],
          status: '200 OK'
        }
      ]
    };

    const propstat = response.propstat[0];

    for (const prop of props) {
      switch (prop) {
        case 'getetag': {
          propstat.props.push({
            name: 'd:getetag',
            value: contact.etag
          });
          break;
        }

        case 'address-data': {
          // Handle both 'vcard' and 'content' properties for backward compatibility
          const vcardContent = contact.vcard || contact.content;
          propstat.props.push({
            name: 'card:address-data',
            value: vcardContent
          });
          break;
        }

        case 'getcontenttype': {
          propstat.props.push({
            name: 'd:getcontenttype',
            value: 'text/vcard; charset=utf-8'
          });
          break;
        }

        case 'resourcetype': {
          propstat.props.push({
            name: 'd:resourcetype',
            value: ''
          });
          break;
        }

        case 'getcontentlength': {
          const vcardContent = contact.vcard || contact.content || '';
          propstat.props.push({
            name: 'd:getcontentlength',
            value: Buffer.byteLength(vcardContent, 'utf8').toString()
          });
          break;
        }

        case 'getlastmodified': {
          propstat.props.push({
            name: 'd:getlastmodified',
            value: new Date().toUTCString()
          });
          break;
        }

        default: {
          // Property not supported
          break;
        }
      }
    }

    responses.push(response);
  }

  return getMultistatusXML(responses);
}

/**
 * Generate addressbook collection PROPFIND response (NEW FUNCTION)
 * @param {Object} addressBook - AddressBook object
 * @param {Array<string>} props - Requested properties
 * @param {string} href - AddressBook href
 * @returns {string} XML string
 */
function getAddressbookPropfindXML(addressBook, props, href) {
  const propElements = [];

  for (const prop of props) {
    switch (prop) {
      case 'resourcetype': {
        propElements.push({
          name: 'd:resourcetype',
          value: '<d:collection/><card:addressbook/>'
        });
        break;
      }

      case 'displayname': {
        propElements.push({
          name: 'd:displayname',
          value: addressBook.name
        });
        break;
      }

      case 'addressbook-description': {
        propElements.push({
          name: 'card:addressbook-description',
          value: addressBook.description || ''
        });
        break;
      }

      case 'supported-address-data': {
        propElements.push({
          name: 'card:supported-address-data',
          value:
            '<card:address-data-type content-type="text/vcard" version="3.0"/><card:address-data-type content-type="text/vcard" version="4.0"/>'
        });
        break;
      }

      case 'max-resource-size': {
        propElements.push({
          name: 'card:max-resource-size',
          value: '1048576' // 1MB
        });
        break;
      }

      case 'sync-token': {
        propElements.push({
          name: 'd:sync-token',
          value: addressBook.synctoken
        });
        break;
      }

      case 'getctag': {
        propElements.push({
          name: 'cs:getctag',
          value: addressBook.synctoken
        });
        break;
      }

      default: {
        // Unknown property - return 404
        propElements.push({
          name: prop,
          status: '404 Not Found'
        });
        break;
      }
    }
  }

  const responses = [
    {
      href,
      propstat: [
        {
          props: propElements.filter((p) => !p.status),
          status: '200 OK'
        }
      ]
    }
  ];

  // Add 404 propstat if there are any unknown properties
  const notFoundProps = propElements.filter((p) => p.status);
  if (notFoundProps.length > 0) {
    responses[0].propstat.push({
      props: notFoundProps,
      status: '404 Not Found'
    });
  }

  return getMultistatusXML(responses);
}

/**
 * Generate XML for sync-collection REPORT response (EXISTING FUNCTION - PRESERVED)
 * @param {Object} addressBook - Address book object
 * @param {Array<Object>} changes - Array of change objects
 * @param {Array<string>} props - Requested properties
 * @returns {string} - XML string
 */
function getSyncCollectionXML(addressBook, changes, props) {
  const responses = [];

  for (const change of changes) {
    if (change.deleted) {
      // Per RFC 6578 Section 3.5.2, deleted resources should have
      // a response with status 404, NOT a propstat element
      responses.push({
        href: change.href,
        deleted: true
      });
    } else {
      const response = {
        href: change.href,
        propstat: [
          {
            props: [],
            status: '200 OK'
          }
        ]
      };

      const propstat = response.propstat[0];

      for (const prop of props) {
        switch (prop) {
          case 'getetag': {
            propstat.props.push({
              name: 'd:getetag',
              value: change.etag
            });
            break;
          }

          case 'address-data': {
            propstat.props.push({
              name: 'card:address-data',
              value: change.vcard
            });
            break;
          }

          default: {
            // Property not supported
            break;
          }
        }
      }

      responses.push(response);
    }
  }

  const xml = xmlbuilder.create('d:multistatus', {
    version: '1.0',
    // eslint-disable-next-line unicorn/text-encoding-identifier-case
    encoding: 'UTF-8',
    invalidCharReplacement: ''
  });

  xml.att('xmlns:d', 'DAV:');
  xml.att('xmlns:card', 'urn:ietf:params:xml:ns:carddav');
  xml.att('xmlns:cal', 'urn:ietf:params:xml:ns:caldav');
  xml.att('xmlns:cs', 'http://calendarserver.org/ns/');

  for (const response of responses) {
    const responseEl = xml.ele('d:response');
    responseEl.ele('d:href', {}, response.href);

    // Per RFC 6578 Section 3.5.2:
    // For removed members, the DAV:response MUST contain one DAV:status
    // with a value set to '404 Not Found' and MUST NOT contain any DAV:propstat element.
    if (response.deleted) {
      responseEl.ele('d:status', {}, 'HTTP/1.1 404 Not Found');
    } else {
      for (const propstat of response.propstat) {
        const propstatEl = responseEl.ele('d:propstat');
        const propEl = propstatEl.ele('d:prop');

        for (const prop of propstat.props) {
          if (isRawXmlValue(prop)) {
            // Handle XML value
            propEl.ele(prop.name).raw(prop.value);
          } else {
            // Handle text value
            propEl.ele(prop.name, {}, prop.value || '');
          }
        }

        propstatEl.ele('d:status', {}, `HTTP/1.1 ${propstat.status}`);
      }
    }
  }

  xml.ele('d:sync-token', {}, addressBook.synctoken);

  return xml.end({ pretty: true });
}

/**
 * Validate vCard content before processing
 * @param {string} vCardString - vCard string to validate
 * @throws {Error} If vCard is invalid
 */
function validateVCard(vCardString) {
  // Validate input type
  if (typeof vCardString !== 'string')
    throw Boom.badRequest('vCard input must be a string');

  // Check size limit (1MB as advertised in max-resource-size)
  if (vCardString.length > 1024 * 1024)
    throw Boom.badRequest('vCard exceeds maximum size of 1MB');

  // Validate basic vCard structure
  if (!vCardString.includes('BEGIN:VCARD'))
    throw Boom.badRequest('vCard must contain BEGIN:VCARD');

  if (!vCardString.includes('END:VCARD'))
    throw Boom.badRequest('vCard must contain END:VCARD');

  // Validate VERSION property exists (required by RFC 6350)
  // Handle grouped properties (e.g. item1.VERSION:3.0) used by some clients
  if (!/^(?:item\d+\.)?VERSION:[34]\.\d/m.test(vCardString))
    throw Boom.badRequest(
      'vCard must contain valid VERSION property (3.0 or 4.0)'
    );

  // Validate FN or N property exists (RFC 6350 requires FN,
  // but many clients export only N; we accept either for compatibility)
  // Handle grouped properties (e.g. item1.FN:John) and parameters (e.g. FN;CHARSET=UTF-8:John)
  if (
    !/^(?:item\d+\.)?FN[;:]/m.test(vCardString) &&
    !/^(?:item\d+\.)?N[;:]/m.test(vCardString)
  )
    throw Boom.badRequest(
      'vCard must contain FN (Formatted Name) or N (Name) property'
    );

  return true;
}

/**
 * Parse vCard string into a JavaScript object (EXISTING FUNCTION - PRESERVED)
 * @param {string} vCardString - vCard string to parse
 * @returns {Object} - Parsed vCard as JavaScript object
 */
function parseVCard(vCardString) {
  // Validate before parsing
  validateVCard(vCardString);

  const result = {};
  // Unfold first (a line that starts with a space or tab continues the last)
  const lines = vCardString
    .replace(/(?:\r\n|\r|\n)[ \t]/g, '')
    .split(/\r\n|\r|\n/);

  for (const line of lines) {
    // Skip empty lines and BEGIN/END markers
    if (!line.trim() || line.startsWith('BEGIN:') || line.startsWith('END:')) {
      continue;
    }

    // Parse new property
    const colonIndex = line.indexOf(':');
    if (colonIndex > 0) {
      const keyPart = line.slice(0, Math.max(0, colonIndex));
      const valuePart = line.slice(Math.max(0, colonIndex + 1));

      // Handle parameters
      const semiIndex = keyPart.indexOf(';');
      const propertyKey =
        semiIndex > 0 ? keyPart.slice(0, Math.max(0, semiIndex)) : keyPart;
      // vCard 3.0 group prefixes (for example item1.EMAIL) are labels, not
      // property names. Normalize them so grouped and standard properties
      // populate the same index fields.
      const groupIndex = propertyKey.lastIndexOf('.');
      const currentKey =
        groupIndex > 0 ? propertyKey.slice(groupIndex + 1) : propertyKey;

      // Store in result
      if (result[currentKey]) {
        // If property already exists, convert to array
        if (!Array.isArray(result[currentKey])) {
          result[currentKey] = [result[currentKey]];
        }

        result[currentKey].push(valuePart);
      } else {
        result[currentKey] = valuePart;
      }
    }
  }

  // If FN is missing but N is present, derive FN from N
  // This ensures compatibility with vCards exported by clients
  // that only include the N property (e.g., some Apple exports)
  if (!result.FN && result.N) {
    const nValue = Array.isArray(result.N) ? result.N[0] : result.N;
    const [last, first, additional, prefix, suffix] = nValue.split(';');
    const parts = [prefix, first, additional, last, suffix].filter(Boolean);
    if (parts.length > 0) {
      result.FN = parts.join(' ').replace(/\s+/g, ' ').trim();
    }
  }

  return result;
}

/**
 * Get the contact fields that are indexed from a parsed vCard
 * @param {Object} vCard - vCard parsed with parseVCard
 * @returns {Object} - fullName, emails and phoneNumbers of the contact
 */
function getContactFields(vCard) {
  const toArray = (value, type) =>
    value ? [value].flat().map((value) => ({ value, type })) : [];
  return {
    // (a vCard 4.0 may have more than one FN)
    fullName: [vCard.FN].flat()[0] || '',
    emails: toArray(vCard.EMAIL, 'INTERNET'),
    phoneNumbers: toArray(vCard.TEL, 'CELL')
  };
}

/**
 * Generate ETag for a vCard (EXISTING FUNCTION - PRESERVED)
 * @param {string} vCardContent - vCard content
 * @returns {string} - ETag
 */
function generateETag(vCardContent) {
  return `"${crypto.createHash('md5').update(vCardContent).digest('hex')}"`;
}

module.exports = {
  // Existing functions (preserved)
  parseBody,
  parseXML,
  getMultistatusXML,
  getPropfindContactXML,
  getSyncCollectionXML,
  parseVCard,
  getContactFields,
  generateETag,

  // Enhanced existing functions
  extractRequestedProps,
  getAddressbookQueryXML,

  // New functions for CardDAV filtering
  extractHrefs,
  validateFilter,
  getFilterErrorXML,
  getAddressbookPropfindXML,

  // Entity encoding function
  encodeXMLEntities,

  // vCard validation
  validateVCard
};
