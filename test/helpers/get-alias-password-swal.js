/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const QRCode = require('qrcode');
const mongoose = require('mongoose');
const sinon = require('sinon');
const test = require('ava');

const getAliasPasswordSwal = require('#helpers/get-alias-password-swal');

test('the Thunderbird QR code holds the exact password', async (t) => {
  const spy = sinon.spy(QRCode, 'toDataURL');
  t.teardown(() => spy.restore());
  const translate = (phrase) => phrase;

  for (const password of ['correct\\horse\\\\new\\tbattery', 'plain123']) {
    spy.resetHistory();

    await getAliasPasswordSwal(
      { translate, request: { t: translate } },
      {
        aliasId: new mongoose.Types.ObjectId().toString(),
        aliasName: 'test',
        domainName: 'example.com',
        password
      }
    );
    const data = JSON.parse(spy.lastCall.args[0]);
    t.is(data[2].at(-1), password);
    t.is(data[3][0][0].at(-1), password);
  }
});
