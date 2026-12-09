/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { Buffer } = require('node:buffer');
const path = require('node:path');
const getStream = require('get-stream');
const Boom = require('@hapi/boom');
const isSANB = require('is-string-and-not-blank');
const paginate = require('koa-ctx-paginate');
const previewEmail = require('preview-email');
const nodemailer = require('nodemailer');
const Axe = require('axe');
const _ = require('#helpers/lodash');

const assertAllowedMongoQuery = require('#helpers/assert-no-blocked-mongo-operators');
const getAllowedSort = require('#helpers/get-allowed-sort');
const { Emails, Inquiries, Users } = require('#models');

const INQUIRY_SORT_FIELDS = new Set([
  'email',
  'plan',
  'reference',
  'created_at',
  'updated_at'
]);
const config = require('#config');
const emailHelper = require('#helpers/email');

const transporter = nodemailer.createTransport({
  streamTransport: true,
  buffer: true,
  logger: new Axe({
    silent: true
  })
});

const USER_SEARCH_PATHS = ['email', 'message'];

async function list(ctx) {
  let query = {};

  if (ctx.query.q) {
    query = { $or: [] };
    // literal substring search; the input is escaped so it can not be used
    // as a (slow or invalid) regular expression
    for (const field of USER_SEARCH_PATHS) {
      query.$or.push({
        [field]: { $regex: _.escapeRegExp(ctx.query.q), $options: 'i' }
      });
    }

    // Filter for non-banned and verified users
    // query[config.userFields.isBanned] = false;
    // query[config.userFields.hasVerifiedEmail] = true;
    query.$or.push({ is_resolved: false });
  }

  const sort = getAllowedSort(
    ctx.query.sort,
    INQUIRY_SORT_FIELDS,
    '-created_at'
  );
  const $sort = {
    [sort.startsWith('-') ? sort.slice(1) : sort]: sort.startsWith('-') ? -1 : 1
  };

  // FWD-01-010: mongodb_query is validated by assertAllowedMongoQuery() below,
  // which whitelists operators and caps size/depth regardless of transport, so
  // it is safe to accept from either the POST body (search form submit) or the
  // GET query string. Query-string support is required for pagination links,
  // sort headers, and cross-links (e.g. /admin/users?mongodb_query=...), which
  // are GET requests; without it those links reload the page but drop the
  // filter. The POST body takes precedence when both are present.
  const mongodbQueryRaw =
    ctx.request.body && isSANB(ctx.request.body.mongodb_query)
      ? ctx.request.body.mongodb_query
      : isSANB(ctx.query.mongodb_query)
      ? ctx.query.mongodb_query
      : null;

  if (mongodbQueryRaw) {
    try {
      query = JSON.parse(mongodbQueryRaw);
      if (
        !query ||
        typeof query !== 'object' ||
        Array.isArray(query) ||
        Object.keys(query).length === 0
      ) {
        throw new Error('Query was not parsed properly');
      }

      assertAllowedMongoQuery(query);
    } catch (err) {
      ctx.logger.warn(err);
      // (the message can repeat the query, and is shown as HTML)
      throw Boom.badRequest(_.escape(err.message));
    }
  }

  const page = [
    {
      $sort
    },
    {
      $skip: ctx.paginate.skip
    },
    {
      $limit: Number.parseInt(ctx.query.limit, 10)
    }
  ];

  //
  // without a search, and sorted by a field of the inquiry itself, the page
  // is taken first, so that only its inquiries (and not every inquiry, with
  // the raw message of each) are looked up and projected
  //
  const isPageFirst =
    _.isEmpty(query) && !['email', 'plan'].includes(Object.keys($sort)[0]);

  const [inquiries, itemCount] = await Promise.all([
    Inquiries.aggregate([
      ...(isPageFirst ? page : []),
      {
        $lookup: {
          from: 'users',
          localField: 'user',
          foreignField: '_id',
          // (not the PDF of an enterprise account, see `enterprise_agreement` in
          // the user model: it is large and never needed here)
          pipeline: [{ $project: { 'enterprise_agreement.data': 0 } }],
          as: 'user'
        }
      },
      {
        $unwind: {
          path: '$user',
          preserveNullAndEmptyArrays: true
        }
      },
      {
        $addFields: {
          firstMessage: {
            $ifNull: [
              {
                $arrayElemAt: [
                  {
                    $sortArray: {
                      input: '$messages',
                      sortBy: { created_at: 1 }
                    }
                  },
                  0
                ]
              },
              {
                content: '$text',
                created_at: '$created_at',
                updated_at: '$updated_at'
              }
            ]
          },
          email: { $ifNull: ['$user.email', '$sender_email'] },
          plan: { $ifNull: ['$user.plan', null] }
          // MostRecentMessage: {
          //   $ifNull: [
          //     { $arrayElemAt: [{ $sortArray: { input: '$messages', sortBy: { created_at: 1 } } }, -1] },
          //     { content: '$message', created_at: '$created_at', updated_at: '$updated_at' }
          //   ]
          // }
        }
      },
      {
        $project: {
          id: 1,
          message: { $ifNull: ['$message', '$firstMessage.text'] },
          created_at: 1,
          updated_at: 1,
          reference: 1,
          email: 1,
          plan: 1,
          is_resolved: 1,
          is_denylist: 1
        }
      },
      ...(isPageFirst ? [] : [{ $match: query }, ...page])
    ]).exec(),
    Inquiries.countDocuments(query)
  ]);

  const pageCount = Math.ceil(itemCount / ctx.query.limit);

  if (ctx.accepts('html')) {
    return ctx.render('admin/inquiries', {
      inquiries,
      pageCount,
      itemCount,
      pages: paginate.getArrayPages(ctx)(6, pageCount, ctx.query.page)
    });
  }

  const table = await ctx.render('admin/inquiries/_table', {
    inquiries,
    pageCount,
    itemCount,
    pages: paginate.getArrayPages(ctx)(6, pageCount, ctx.query.page)
  });

  ctx.body = { table };
}

async function retrieve(ctx) {
  const emailTemplatePath = path.join(
    config.views.root,
    'admin/inquiries/custom-email-previews.pug'
  );

  ctx.state.result = await Inquiries.findById(ctx.params.id);

  ctx.state.messages = await Promise.all(
    ctx.state.result.messages.map(async (message) => {
      if (message.raw) {
        message.html = await previewEmail(message.raw, {
          template: emailTemplatePath,
          ...config.previewEmailOptions
        });
      }

      return message;
    })
  );

  if (!ctx.state.messages) {
    throw Boom.notFound(ctx.translateError('INVALID_INQUIRY'));
  }

  return ctx.render('admin/inquiries/retrieve');
}

async function resolve(ctx) {
  const inquiry = await Inquiries.findById(ctx.params.id);
  if (!inquiry) {
    throw Boom.notFound(ctx.translateError('INVALID_INQUIRY'));
  }

  await Inquiries.findByIdAndUpdate(inquiry._id, {
    $set: { is_resolved: true }
  });

  ctx.flash('custom', {
    title: ctx.request.t('Success'),
    text: ctx.translate('REQUEST_OK'),
    type: 'success',
    toast: true,
    showConfirmButton: false,
    timer: 3000,
    position: 'top'
  });

  if (ctx.accepts('html')) {
    ctx.redirect('back');
  } else {
    ctx.body = { reloadPage: true };
  }
}

async function reply(ctx) {
  const inquiry = await Inquiries.findById(ctx.params.id);
  if (!inquiry) {
    throw Boom.notFound(ctx.translateError('INVALID_INQUIRY'));
  }

  const user = await Users.findById(inquiry.user);
  if (!user) {
    ctx.logger.warn('no user found, trying sender_email');
    if (!inquiry.sender_email) {
      throw Boom.notFound(ctx.translateError('INVALID_USER'));
    }
  }

  // Rely on historical user.email or fall back to newer sender_email
  // for those sending direct emails instead of creating an inquiry
  const address = user?.email ?? inquiry.sender_email;

  const { body, files } = ctx.request;

  const resolvedAttachments = await Promise.all(
    files?.attachments.map(async (attachment) => {
      const content = await getStream.buffer(attachment.stream);
      return {
        filename: attachment.originalName,
        content,
        content_type: attachment.detectedMimeType,
        size: Buffer.byteLength(content)
      };
    })
  );

  const lastMessageIndex = inquiry.messages.length - 1;
  const lastMessage = inquiry.messages[lastMessageIndex];

  // https://github.com/nodemailer/nodemailer/issues/1312#issuecomment-891237590
  const { email, info } = await emailHelper({
    template: 'inquiry-response',
    message: {
      to: address,
      cc: config.email.message.from,
      inReplyTo: lastMessage.reference,
      references: lastMessage.reference,
      subject: inquiry.subject,
      attachments: resolvedAttachments
    },
    locals: {
      user: { email: address },
      inquiry,
      response: { message: body?.message }
    }
  });

  let raw;
  if (email) {
    raw = await Emails.getMessage(email.message);
  } else {
    const object = await transporter.sendMail(info.originalMessage);
    raw = object.message;
  }

  inquiry.messages.push({ raw });

  await inquiry.save();

  ctx.flash('custom', {
    title: ctx.request.t('Success'),
    text: ctx.translate('REQUEST_OK'),
    type: 'success',
    toast: true,
    showConfirmButton: false,
    timer: 3000,
    position: 'top'
  });

  if (ctx.accepts('html')) {
    ctx.redirect('/admin/inquiries');
  } else {
    ctx.body = { redirectTo: '/admin/inquiries' };
  }
}

async function bulkReply(ctx) {
  const { ids, message } = ctx.request.body;

  const repliedTo = new Set();

  try {
    for (const id of ids) {
      const inquiry = await Inquiries.findById(id);
      if (!inquiry) {
        throw Boom.notFound(ctx.translateError('INVALID_INQUIRY'));
      }

      const user = await Users.findById(inquiry.user);
      if (!user) {
        ctx.logger.warn('no user found, trying sender_email');
        if (!inquiry.sender_email) {
          throw Boom.notFound(ctx.translateError('INVALID_USER'));
        }
      }

      // Rely on historical user.email or fall back to newer sender_email
      // for those sending direct emails instead of creating an inquiry
      const address = user?.email ?? inquiry.sender_email;

      // If the user has multiple inquiries and we've just responded
      // in bulk to a previous message then let's skip the email
      if (!repliedTo.has(address)) {
        const { email, info } = await emailHelper({
          template: 'inquiry-response',
          message: {
            to: address,
            cc: config.email.message.from,
            inReplyTo: inquiry?.messages[inquiry.messages.length - 1] || '',
            references: inquiry.references,
            subject: inquiry.subject
          },
          locals: {
            user: { email: address },
            inquiry,
            response: { message }
          }
        });

        let raw;
        if (email) {
          raw = await Emails.getMessage(email.message);
        } else {
          const object = await transporter.sendMail(info.originalMessage);
          raw = object.message;
        }

        inquiry.messages.push({ raw });

        await inquiry.save();

        repliedTo.add(address);
      }
    }
  } catch (err) {
    ctx.logger.error(err);
    throw Boom.badImplementation(
      ctx.translateError('INQUIRY_RESPONSE_BULK_REPLY_ERROR')
    );
  }

  ctx.flash('custom', {
    title: ctx.request.t('Success'),
    text: `Successfully replied to ${repliedTo.size} inquiries!`,
    type: 'success',
    toast: true,
    showConfirmButton: false,
    timer: 3000,
    position: 'top'
  });

  if (ctx.accepts('html')) {
    ctx.redirect('/admin/inquiries');
  } else {
    ctx.body = { redirectTo: '/admin/inquiries' };
  }
}

module.exports = { list, retrieve, resolve, reply, bulkReply };
