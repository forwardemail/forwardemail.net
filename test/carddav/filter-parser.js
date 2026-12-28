/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const test = require('ava');

const CardDAVFilterParser = require('#helpers/carddav-filter-parser');
const xmlHelpers = require('#helpers/carddav-xml');

// Test helper to create parser instance
test.beforeEach((t) => {
  t.context.parser = new CardDAVFilterParser();
});

// A contact as stored from its vCard
function createContact(...lines) {
  const content = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    'UID:contact-123',
    ...lines,
    'END:VCARD'
  ].join('\r\n');
  return {
    uid: 'contact-123',
    content,
    ...xmlHelpers.getContactFields(xmlHelpers.parseVCard(content))
  };
}

// Whether each of the contacts matches the filter
function getMatches(t, xmlBody, contacts) {
  const query = t.context.parser.parseFilter(xmlBody);
  return contacts.map((contact) => t.context.parser.matches(contact, query));
}

// Basic Text Matching Tests
test('should handle FN search using fullName field', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'FN' },
          'text-match': {
            _attr: {
              collation: 'i;ascii-casemap',
              'match-type': 'contains'
            },
            _: 'John'
          }
        }
      }
    }
  };

  const result = t.context.parser.parseFilter(xmlBody);
  t.deepEqual(result, {
    fullName: { $regex: 'John', $options: 'i' }
  });
});

test('should handle EMAIL search using emails array', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'EMAIL' },
          'text-match': {
            _attr: {
              collation: 'i;ascii-casemap',
              'match-type': 'contains'
            },
            _: 'john@example.com'
          }
        }
      }
    }
  };

  const result = t.context.parser.parseFilter(xmlBody);
  t.deepEqual(result, {
    emails: {
      $elemMatch: {
        value: { $regex: 'john@example\\.com', $options: 'i' }
      }
    }
  });
});

test('should handle TEL search using phoneNumbers array', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'TEL' },
          'text-match': {
            _attr: {
              'match-type': 'contains'
            },
            _: '555-1234'
          }
        }
      }
    }
  };

  const result = t.context.parser.parseFilter(xmlBody);
  t.deepEqual(result, {
    phoneNumbers: {
      $elemMatch: {
        value: { $regex: '555-1234', $options: 'i' }
      }
    }
  });
});

test('should handle ORG search in content field', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'ORG' },
          'text-match': {
            _attr: {
              'match-type': 'contains'
            },
            _: 'Acme Corp'
          }
        }
      }
    }
  };

  t.deepEqual(
    getMatches(t, xmlBody, [
      createContact('FN:A', 'ORG:Acme Corp;Sales'),
      createContact('FN:B', 'item1.ORG;CHARSET=UTF-8:The Acme', '  Corp'),
      createContact('FN:Acme Corp')
    ]),
    [true, true, false]
  );
});

test('should handle UID search using uid field', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'UID' },
          'text-match': {
            _attr: {
              'match-type': 'equals'
            },
            _: 'contact-123'
          }
        }
      }
    }
  };

  const result = t.context.parser.parseFilter(xmlBody);
  t.deepEqual(result, {
    uid: { $regex: '^contact-123$', $options: 'i' }
  });
});

// Match Type Tests
test('should handle equals match type', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'FN' },
          'text-match': {
            _attr: { 'match-type': 'equals' },
            _: 'John Doe'
          }
        }
      }
    }
  };

  const result = t.context.parser.parseFilter(xmlBody);
  t.deepEqual(result, {
    fullName: { $regex: '^John Doe$', $options: 'i' }
  });
});

test('should handle starts-with match type', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'FN' },
          'text-match': {
            _attr: { 'match-type': 'starts-with' },
            _: 'John'
          }
        }
      }
    }
  };

  const result = t.context.parser.parseFilter(xmlBody);
  t.deepEqual(result, {
    fullName: { $regex: '^John', $options: 'i' }
  });
});

test('should handle ends-with match type', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'EMAIL' },
          'text-match': {
            _attr: { 'match-type': 'ends-with' },
            _: '@company.com'
          }
        }
      }
    }
  };

  const result = t.context.parser.parseFilter(xmlBody);
  t.deepEqual(result, {
    emails: {
      $elemMatch: {
        value: { $regex: '@company\\.com$', $options: 'i' }
      }
    }
  });
});

// Parameter Filter Tests
test('should handle EMAIL TYPE parameter filter', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'EMAIL' },
          'param-filter': {
            _attr: { name: 'TYPE' },
            'text-match': {
              _attr: { 'match-type': 'equals' },
              _: 'WORK'
            }
          }
        }
      }
    }
  };

  t.deepEqual(
    getMatches(t, xmlBody, [
      createContact(
        'FN:A',
        'item1.EMAIL;type=INTERNET;type=WORK:a@example.com'
      ),
      createContact('FN:B', 'EMAIL;TYPE=HOME:work@example.com'),
      createContact('FN:C')
    ]),
    [true, false, false]
  );
});

test('should handle TEL TYPE parameter filter', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'TEL' },
          'param-filter': {
            _attr: { name: 'TYPE' },
            'text-match': {
              _attr: { 'match-type': 'contains' },
              _: 'CELL'
            }
          }
        }
      }
    }
  };

  t.deepEqual(
    getMatches(t, xmlBody, [
      createContact('FN:A', 'TEL;TYPE=VOICE,CELL:+1'),
      createContact('FN:B', 'TEL;TYPE=HOME:+1'),
      createContact('FN:C')
    ]),
    [true, false, false]
  );
});

test('should handle content-based parameter filter with different match types', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'ORG' },
          'param-filter': {
            _attr: { name: 'TYPE' },
            'text-match': {
              _attr: { 'match-type': 'equals' },
              _: 'WORK'
            }
          }
        }
      }
    }
  };

  t.deepEqual(
    getMatches(t, xmlBody, [
      createContact('FN:A', 'ORG;TYPE=WORK:Acme'),
      createContact('FN:B', 'ORG;TYPE=WORKSHOP:Acme'),
      createContact('FN:C', 'ORG:TYPE=WORK')
    ]),
    [true, false, false]
  );
});

// Existence Tests
test('should handle EMAIL not defined (array empty)', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'EMAIL' },
          'is-not-defined': {}
        }
      }
    }
  };

  const result = t.context.parser.parseFilter(xmlBody);
  t.deepEqual(result, {
    $or: [{ emails: { $exists: false } }, { emails: { $size: 0 } }]
  });
});

test('should handle fullName must exist', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'FN' },
          'is-not-defined': {
            _attr: { 'negate-condition': 'yes' }
          }
        }
      }
    }
  };

  const result = t.context.parser.parseFilter(xmlBody);
  t.deepEqual(result, {
    fullName: { $exists: true, $nin: [null, ''] }
  });
});

test('should handle ORG not defined in content', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'ORG' },
          'is-not-defined': {}
        }
      }
    }
  };

  t.deepEqual(
    getMatches(t, xmlBody, [
      createContact('FN:A', 'ORG:Acme'),
      createContact('FN:B', 'item1.ORG;TYPE=WORK:Acme'),
      createContact('FN:C', 'NOTE:no ORG: here')
    ]),
    [false, false, true]
  );
});

// Negation Tests
test('should handle negated text match', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'FN' },
          'text-match': {
            _attr: {
              'match-type': 'contains',
              'negate-condition': 'yes'
            },
            _: 'John'
          }
        }
      }
    }
  };

  const result = t.context.parser.parseFilter(xmlBody);
  t.deepEqual(result, {
    $not: { fullName: { $regex: 'John', $options: 'i' } }
  });
});

test('should handle negated parameter filter', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'EMAIL' },
          'param-filter': {
            _attr: { name: 'TYPE' },
            'text-match': {
              _attr: {
                'match-type': 'equals',
                'negate-condition': 'yes'
              },
              _: 'WORK'
            }
          }
        }
      }
    }
  };

  t.deepEqual(
    getMatches(t, xmlBody, [
      createContact(
        'FN:A',
        'item1.EMAIL;type=INTERNET;type=WORK:a@example.com'
      ),
      createContact('FN:B', 'EMAIL;TYPE=HOME:work@example.com'),
      createContact('FN:C')
    ]),
    [false, true, true]
  );
});

// Complex Query Tests
test('should handle multiple filters with AND logic', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        _attr: { test: 'allof' },
        'prop-filter': [
          {
            _attr: { name: 'FN' },
            'text-match': {
              _attr: { 'match-type': 'contains' },
              _: 'John'
            }
          },
          {
            _attr: { name: 'EMAIL' },
            'param-filter': {
              _attr: { name: 'TYPE' },
              'text-match': {
                _attr: { 'match-type': 'equals' },
                _: 'WORK'
              }
            }
          }
        ]
      }
    }
  };

  t.deepEqual(
    getMatches(t, xmlBody, [
      createContact('FN:John', 'EMAIL;TYPE=WORK:a@example.com'),
      createContact('FN:John', 'EMAIL;TYPE=HOME:a@example.com'),
      createContact('FN:Ann', 'EMAIL;TYPE=WORK:a@example.com')
    ]),
    [true, false, false]
  );
});

test('should handle multiple filters with OR logic', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        _attr: { test: 'anyof' },
        'prop-filter': [
          {
            _attr: { name: 'FN' },
            'text-match': {
              _attr: { 'match-type': 'contains' },
              _: 'John'
            }
          },
          {
            _attr: { name: 'ORG' },
            'text-match': {
              _attr: { 'match-type': 'contains' },
              _: 'Acme'
            }
          }
        ]
      }
    }
  };

  t.deepEqual(
    getMatches(t, xmlBody, [
      createContact('FN:John'),
      createContact('FN:Ann', 'ORG:Acme'),
      createContact('FN:Ann', 'ORG:Other')
    ]),
    [true, true, false]
  );
});

test('should handle multiple conditions on same property', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'EMAIL', test: 'allof' },
          'text-match': [
            {
              _attr: { 'match-type': 'contains' },
              _: '@example.com'
            },
            {
              _attr: { 'match-type': 'starts-with' },
              _: 'john'
            }
          ]
        }
      }
    }
  };

  t.deepEqual(
    getMatches(t, xmlBody, [
      createContact('FN:A', 'EMAIL:john@example.com'),
      createContact('FN:B', 'EMAIL:ann@example.com'),
      createContact('FN:C', 'EMAIL:ann@example.net')
    ]),
    [true, false, false]
  );
});

// Real-world Integration Tests
test('should handle typical client search for work contacts', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        _attr: { test: 'allof' },
        'prop-filter': [
          {
            _attr: { name: 'EMAIL' },
            'param-filter': {
              _attr: { name: 'TYPE' },
              'text-match': {
                _attr: { 'match-type': 'equals' },
                _: 'WORK'
              }
            }
          },
          {
            _attr: { name: 'EMAIL' },
            'text-match': {
              _attr: { 'match-type': 'ends-with' },
              _: '@company.com'
            }
          }
        ]
      }
    }
  };

  t.deepEqual(
    getMatches(t, xmlBody, [
      createContact('FN:A', 'EMAIL;TYPE=WORK:a@company.com'),
      createContact('FN:B', 'EMAIL;TYPE=HOME:b@company.com'),
      createContact('FN:C', 'EMAIL;TYPE=WORK:c@example.com')
    ]),
    [true, false, false]
  );
});

// Edge Cases
test('should handle empty filter', (t) => {
  const xmlBody = {
    'addressbook-query': {}
  };

  const result = t.context.parser.parseFilter(xmlBody);
  t.deepEqual(result, {});
});

test('should handle unknown property', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'UNKNOWN' },
          'text-match': {
            _attr: { 'match-type': 'contains' },
            _: 'test'
          }
        }
      }
    }
  };

  const result = t.context.parser.parseFilter(xmlBody);
  t.deepEqual(result, {});
});

test('should handle case-sensitive collation', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'FN' },
          'text-match': {
            _attr: {
              collation: 'unicode-casemap',
              'match-type': 'contains'
            },
            _: 'John'
          }
        }
      }
    }
  };

  const result = t.context.parser.parseFilter(xmlBody);
  t.deepEqual(result, {
    fullName: { $regex: 'John', $options: '' }
  });
});

// Property Extraction Tests
test('should extract props from addressbook-query', (t) => {
  const xmlBody = {
    'addressbook-query': {
      prop: {
        getetag: {},
        'address-data': {}
      }
    }
  };

  const result = xmlHelpers.extractRequestedProps(xmlBody);
  t.deepEqual(result, ['getetag', 'address-data']);
});

test('should extract props from addressbook-multiget', (t) => {
  const xmlBody = {
    'addressbook-multiget': {
      prop: {
        getetag: {},
        'address-data': {},
        getcontenttype: {}
      }
    }
  };

  const result = xmlHelpers.extractRequestedProps(xmlBody);
  t.deepEqual(result, ['getetag', 'address-data', 'getcontenttype']);
});

// Href Extraction Tests
test('should extract single href', (t) => {
  const xmlBody = {
    'addressbook-multiget': {
      href: '/dav/user/addressbooks/default/contact1.vcf'
    }
  };

  const result = xmlHelpers.extractHrefs(xmlBody);
  t.deepEqual(result, ['/dav/user/addressbooks/default/contact1.vcf']);
});

test('should extract multiple hrefs', (t) => {
  const xmlBody = {
    'addressbook-multiget': {
      href: [
        '/dav/user/addressbooks/default/contact1.vcf',
        '/dav/user/addressbooks/default/contact2.vcf'
      ]
    }
  };

  const result = xmlHelpers.extractHrefs(xmlBody);
  t.deepEqual(result, [
    '/dav/user/addressbooks/default/contact1.vcf',
    '/dav/user/addressbooks/default/contact2.vcf'
  ]);
});

// Regex Escaping Tests
test('should properly escape regex characters', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'EMAIL' },
          'text-match': {
            _attr: { 'match-type': 'contains' },
            _: 'user+tag@example.com'
          }
        }
      }
    }
  };

  const result = t.context.parser.parseFilter(xmlBody);
  t.deepEqual(result, {
    emails: {
      $elemMatch: {
        value: { $regex: 'user\\+tag@example\\.com', $options: 'i' }
      }
    }
  });
});

// Parameter Not Defined Tests
test('should handle parameter not defined for array properties', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'EMAIL' },
          'param-filter': {
            _attr: { name: 'TYPE' },
            'is-not-defined': {}
          }
        }
      }
    }
  };

  t.deepEqual(
    getMatches(t, xmlBody, [
      createContact('FN:A', 'EMAIL:a@example.com'),
      createContact('FN:B', 'EMAIL;TYPE=HOME:b@example.com')
    ]),
    [true, false]
  );
});

test('should handle parameter must exist for array properties', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'TEL' },
          'param-filter': {
            _attr: { name: 'TYPE' },
            'is-not-defined': {
              _attr: { 'negate-condition': 'yes' }
            }
          }
        }
      }
    }
  };

  t.deepEqual(
    getMatches(t, xmlBody, [
      createContact('FN:A', 'TEL:+1'),
      createContact('FN:B', 'TEL;TYPE=HOME:+1')
    ]),
    [false, true]
  );
});

test('should match any condition on same property by default (RFC 6352 10.5.1)', (t) => {
  const xmlBody = {
    'addressbook-query': {
      filter: {
        'prop-filter': {
          _attr: { name: 'EMAIL' },
          'text-match': ['john', 'example.com']
        }
      }
    }
  };

  t.deepEqual(
    getMatches(t, xmlBody, [
      createContact('FN:A', 'EMAIL:ann@example.com'),
      createContact('FN:B', 'EMAIL:john@example.net'),
      createContact('FN:C', 'EMAIL:ann@example.net')
    ]),
    [true, true, false]
  );
});

// Filters as they are parsed from the XML of a client
for (const [title, filter, expected] of [
  [
    'property is not defined',
    '<prop-filter name="NOTE"><is-not-defined/></prop-filter>',
    [false, false, true]
  ],
  [
    'email is not defined',
    '<prop-filter name="EMAIL"><is-not-defined/></prop-filter>',
    [false, true, true]
  ],
  [
    'parameter is not defined',
    '<prop-filter name="ADR"><param-filter name="TYPE"><is-not-defined/></param-filter></prop-filter>',
    [false, true, true]
  ],
  [
    'negated text of a note',
    '<prop-filter name="NOTE"><text-match negate-condition="yes">ann</text-match></prop-filter>',
    [false, true, true]
  ],
  [
    'negated text of a name',
    '<prop-filter name="FN"><text-match negate-condition="yes">jane</text-match></prop-filter>',
    [false, true, true]
  ],
  [
    'type of an address',
    '<prop-filter name="ADR"><param-filter name="TYPE"><text-match match-type="equals">home</text-match></param-filter></prop-filter>',
    [true, false, false]
  ],
  [
    'whole text of a note',
    '<prop-filter name="NOTE"><text-match match-type="equals">met ann</text-match></prop-filter>',
    [true, false, false]
  ],
  [
    'end of a note',
    '<prop-filter name="NOTE"><text-match match-type="ends-with">eve</text-match></prop-filter>',
    [false, true, false]
  ],
  [
    'note with an empty search',
    '<prop-filter name="NOTE"><text-match match-type="contains"/></prop-filter>',
    [true, true, true]
  ]
]) {
  test(`should filter contacts by XML: ${title}`, async (t) => {
    const xmlBody = await xmlHelpers.parseXML(
      `<C:addressbook-query xmlns:C="urn:ietf:params:xml:ns:carddav"><C:filter>${filter
        .replace(/<(?=\w)/g, '<C:')
        .replace(/<\//g, '</C:')}</C:filter></C:addressbook-query>`
    );
    t.deepEqual(
      getMatches(t, xmlBody, [
        createContact(
          'FN:Jane',
          'EMAIL:jane@example.com',
          'NOTE;CHARSET=UTF-8:Met Ann',
          'item1.ADR;TYPE=HOME:;;1 Main St;;;;'
        ),
        createContact('FN:Bob', 'NOTE:Met Eve', 'ADR:;;TYPE=home;;;;'),
        createContact('FN:Eve')
      ]),
      expected
    );
  });
}

test('a search of a long note is quick', (t) => {
  const contact = createContact('FN:Jane', `NOTE:${'a'.repeat(900_000)}`);
  const started = Date.now();
  t.deepEqual(
    getMatches(
      t,
      {
        'addressbook-query': {
          filter: {
            'prop-filter': Array.from({ length: 20 }, (_, i) => ({
              _attr: { name: 'NOTE' },
              'text-match': `${'a'.repeat(500 + i)}b${'a'.repeat(499 - i)}`
            }))
          }
        }
      },
      [contact]
    ),
    [false]
  );
  t.true(Date.now() - started < 2500);
});

test('a filter has a limited length of text and number of conditions', (t) => {
  const isValid = (...propFilters) =>
    xmlHelpers.validateFilter({
      'addressbook-query': { filter: { 'prop-filter': propFilters } }
    }).isValid;
  const text = 'a'.repeat(250);
  const _attr = { name: 'NOTE' };
  const param = (name, value) => ({
    _attr,
    'param-filter': { _attr: { name }, 'text-match': value }
  });

  t.true(isValid({ _attr, 'text-match': text }));
  t.false(isValid({ _attr, 'text-match': text + 'a' }));
  t.false(
    isValid({ _attr, 'text-match': { _: text + 'a', _attr: { test: 'x' } } })
  );
  t.true(isValid(param('TYPE', text)));
  t.false(isValid(param('TYPE', text + 'a')));
  t.false(isValid(param(text + 'a', 'a')));

  t.true(isValid(...Array.from({ length: 50 }, () => param('TYPE', 'a'))));
  t.false(isValid(...Array.from({ length: 51 }, () => param('TYPE', 'a'))));
  t.false(
    isValid({ _attr, 'text-match': Array.from({ length: 100 }, () => 'a') })
  );
});

test('parseVCard unfolds lines before it reads the properties', (t) => {
  const vCard = xmlHelpers.parseVCard(
    [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'FN:Dr. Jane Alexandra',
      '  Smith',
      'EMAIL:jane@example.com',
      'EMAIL;TYPE=INTERNET:a.very.long.address',
      ' @example.com',
      'END:VCARD'
    ].join('\r\n')
  );
  t.is(vCard.FN, 'Dr. Jane Alexandra Smith');
  t.deepEqual(vCard.EMAIL, [
    'jane@example.com',
    'a.very.long.address@example.com'
  ]);
});
