/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const fs = require('node:fs');
const path = require('node:path');

const test = require('ava');

const DIR = path.join(__dirname, '../../assets/img');

function getFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? getFiles(file) : [file];
  });
}

test('.webp images are WebP, and those of articles are small enough for a card', (t) => {
  for (const file of getFiles(DIR).filter((f) => f.endsWith('.webp'))) {
    const image = fs.readFileSync(file);
    t.is(
      `${image.toString('latin1', 0, 4)}${image.toString('latin1', 8, 12)}`,
      'RIFFWEBP',
      `${file}`
    );
    if (path.dirname(file) === path.join(DIR, 'articles'))
      t.true(image.length < 400_000, `${file}`);
  }
});
