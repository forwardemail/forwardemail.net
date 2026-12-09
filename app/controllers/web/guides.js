/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const path = require('node:path');

const Meta = require('koa-meta');
const ms = require('ms');
const pug = require('pug');
const { parse } = require('node-html-parser');

const config = require('#config');
const getFaqIndex = require('#helpers/get-faq-index');
const logger = require('#helpers/logger');

const meta = new Meta(config.meta, logger);

const FAQ_INDEX = path.join(config.views.root, 'faq', 'index.pug');

function loadMeta(ctx) {
  let data = {};
  try {
    data = meta.getByPath(ctx.pathWithoutLocale || ctx.path, ctx.request.t);
  } catch (err) {
    logger.error(err);
    data = meta.getByPath('/', ctx.request.t);
  }

  Object.assign(ctx.state.meta, data);
}

// Render faq/index.pug with its `faq` data populated, the same data the /faq
// route provides (helpers/get-faq-index.js). The guides below render this page
// and scrape a specific answer out of it by id (e.g. #smtp-instructions,
// #send-mail-as-content). The redesigned page reads every answer from `faq`,
// so without it the render throws and every scrape comes back empty. Loading
// the index fails soft — a miss renders the empty FAQ rather than throwing.
//
// The answers scraped depend only on the locale, and the markdown changes only
// on deploy (which restarts the process), so they are kept per process and per
// locale: rendering and parsing the whole FAQ page took far too long to do on
// every visit to these guides. A failed index load is not kept.
const MEMO_TTL = ms('1h');
const memo = new Map();

async function getFaqAnswers(ctx, locale) {
  const hit = memo.get(locale);
  if (hit && hit.expires > Date.now()) return hit.answers;

  const faq = await getFaqIndex(ctx.client, config.views.root, locale).catch(
    (err) => {
      ctx.logger.error(err);
      return undefined;
    }
  );
  const root = parse(
    pug.renderFile(FAQ_INDEX, {
      ...ctx.state,
      faq,
      locale,
      // make flash a noop so we don't interfere with messages/session
      flash() {
        return {};
      }
    })
  );
  const answers = {
    smtpInstructions: root.querySelector('#smtp-instructions')?.outerHTML,
    sendMailAsContent: root.querySelector('#send-mail-as-content')?.outerHTML,
    // its content only: the view's own column is #legacy-free-guide (the
    // anchor the pricing pages link to), and the page held that id twice
    legacyFreeGuide: root.querySelector('#legacy-free-guide')?.innerHTML
  };
  if (faq) memo.set(locale, { answers, expires: Date.now() + MEMO_TTL });
  return answers;
}

async function sendEmailWithCustomDomainSMTP(ctx, next) {
  loadMeta(ctx);

  // dynamically load the Send Email with Custom Domain SMTP guide from FAQ
  try {
    let answers = await getFaqAnswers(ctx, ctx.locale);
    //
    // NOTE: if the locale did not have it then use "en"
    //       (this is due to translation bug issues)
    //
    if (!answers.smtpInstructions) answers = await getFaqAnswers(ctx, 'en');
    ctx.state.sendEmailWithCustomDomainSMTP = answers.smtpInstructions;
  } catch (err) {
    ctx.logger.error(err);
  }

  return next();
}

async function sendMailAs(ctx, next) {
  loadMeta(ctx);

  // dynamically load the Send Mail As guide from FAQ
  try {
    let answers = await getFaqAnswers(ctx, ctx.locale);
    //
    // NOTE: if the locale did not have it then use "en"
    //       (this is due to translation bug issues)
    //
    if (!answers.sendMailAsContent || !answers.legacyFreeGuide)
      answers = await getFaqAnswers(ctx, 'en');
    ctx.state.sendMailAsContent = answers.sendMailAsContent;
    ctx.state.legacyFreeGuide = answers.legacyFreeGuide;
  } catch (err) {
    ctx.logger.error(err);
  }

  return next();
}

module.exports = { sendMailAs, sendEmailWithCustomDomainSMTP };
