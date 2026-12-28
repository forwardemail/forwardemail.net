/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { Buffer } = require('node:buffer');
const fs = require('node:fs');
const net = require('node:net');
const tls = require('node:tls');
const { setImmediate: nextTurn } = require('node:timers/promises');
const pify = require('pify');
const { Aliases, SieveScripts } = require('#models');
const config = require('#config');
const env = require('#config/env');
const getTLSOptions = require('#helpers/get-tls-options');
const logger = require('#helpers/logger');
const onAuth = require('#helpers/on-auth');
const onClose = require('#helpers/on-close');
const onConnect = require('#helpers/on-connect');
const refineAndLogError = require('#helpers/refine-and-log-error');
// (with the capabilities, as saving the script checks them)
const { validateScript: validateSieve } = require('#helpers/sieve');
const { ADVERTISED_CAPABILITIES } = require('#helpers/sieve/capabilities');
const createTangerine = require('#helpers/create-tangerine');

const onConnectPromise = pify(onConnect);

//
// ManageSieve Server Implementation (RFC 5804)
// Runs on port 4190 alongside IMAP server
//
// Protocol commands:
// - CAPABILITY - List server capabilities
// - AUTHENTICATE - SASL authentication (PLAIN)
// - STARTTLS - Upgrade to TLS
// - LOGOUT - End session
// - LISTSCRIPTS - List user's scripts
// - GETSCRIPT - Download a script
// - PUTSCRIPT - Upload/create a script
// - SETACTIVE - Activate a script
// - DELETESCRIPT - Delete a script
// - RENAMESCRIPT - Rename a script
// - CHECKSCRIPT - Validate script syntax
// - HAVESPACE - Check if space available for script
// - NOOP - Keep connection alive
//

// SASL mechanisms supported
const SASL_MECHANISMS = ['PLAIN'];

// ManageSieve response codes
const RESPONSE = {
  OK: 'OK',
  NO: 'NO',
  BYE: 'BYE'
};

//
// Lines read from a client before it signs in (CAPABILITY, STARTTLS and
// AUTHENTICATE are all it has to send).  Anyone can send as many as a
// script is long, a megabyte of them in one write, which took half a
// minute to read, and went on being read after the client had left.
//
const MAX_UNAUTHENTICATED_LINES = 100;

// commands (or the data one waits for) that are read before the event loop
// gets a turn
const MAX_STEPS_PER_TURN = 100;

class ManageSieveServer {
  constructor(options = {}) {
    this.options = options;
    this.client = options.client; // Redis client
    this.wsp = options.wsp; // WebSocket client for SQLite server
    this.logger = options.logger || logger;

    // DNS resolver for domain verification
    this.resolver = createTangerine(this.client, this.logger);

    // Server configuration
    this.maxScriptSize = config.sieve.maxScriptSize;
    this.maxScriptCount = config.sieve.maxScripts;
    this.maxScriptNameLength = config.sieve.maxScriptNameLength;

    // TLS configuration
    // Note: secure=true means implicit TLS (start encrypted)
    // secure=false means STARTTLS (start plain, upgrade to TLS)
    // Both modes need TLS options for encryption
    this.secure = options.secure !== false;
    this.tlsOptions = null;

    // Load TLS options if certificates are available
    // This is needed for both implicit TLS and STARTTLS modes
    if (env.WEB_SSL_KEY_PATH && env.WEB_SSL_CERT_PATH) {
      this.tlsOptions = {
        //
        // Hardened TLS configuration
        // Enforces cipher suite order, only allows AEAD ciphers with
        // forward secrecy, and excludes weak signature algorithms.
        //
        ...getTLSOptions(),
        key: fs.readFileSync(env.WEB_SSL_KEY_PATH),
        cert: fs.readFileSync(env.WEB_SSL_CERT_PATH),
        ...(env.WEB_SSL_CA_PATH
          ? { ca: fs.readFileSync(env.WEB_SSL_CA_PATH) }
          : {})
      };
    }

    //
    // RFC 5804 Section 2.1: credentials must not be sent in the clear, so
    // on the STARTTLS listener AUTHENTICATE is refused (and no SASL
    // mechanisms are advertised) until STARTTLS has completed.
    //
    // Outside of production, a server without any certificate cannot
    // offer STARTTLS at all, so it allows plaintext authentication for
    // local development and tests (like `SMTP_ALLOW_INSECURE_AUTH`),
    // unless `allowInsecureAuth` is set explicitly.
    //
    this.allowInsecureAuth =
      config.env === 'production'
        ? false
        : typeof options.allowInsecureAuth === 'boolean'
        ? options.allowInsecureAuth
        : !this.tlsOptions;

    // Create server
    if (this.secure && this.tlsOptions) {
      this.server = tls.createServer(this.tlsOptions, (socket) =>
        this.handleConnection(socket)
      );
    } else {
      this.server = net.createServer((socket) => this.handleConnection(socket));
    }

    // Track connections
    this.connections = new Set();

    //
    // Close the sessions of an alias whose password was changed, as the
    // IMAP and POP3 servers do: one left open could go on changing the
    // scripts of the alias (e.g. to redirect its mail)
    //
    this.subscriber = options.subscriber;
    if (this.subscriber) {
      this.subscriber
        .subscribe('sqlite_auth_reset')
        .catch((err) => this.logger.error(err, { component: 'ManageSieve' }));
      this.subscriber.on('message', (channel, aliasId) => {
        if (channel !== 'sqlite_auth_reset') return;
        for (const session of this.connections) {
          if (session.user?.alias_id !== aliasId) continue;
          this.send(session, `${RESPONSE.BYE} "Password was changed"`);
          session.socket.end();
        }
      });
    }

    // Server events
    this.server.on('error', (error) => {
      this.logger.error(error, { component: 'ManageSieve' });
    });

    this.server.on('close', () => {
      this.logger.info('ManageSieve server closed', {
        component: 'ManageSieve'
      });
    });
  }

  //
  // Start listening on configured port
  //
  listen(port, _host) {
    return new Promise((resolve, reject) => {
      const listenPort = port || env.MANAGESIEVE_PORT || 4190;
      const listenHost = '::'; // host || env.MANAGESIEVE_HOST || '::';

      this.server.listen(listenPort, '::', () => {
        this.logger.info(
          `ManageSieve server listening on ${listenHost}:${listenPort}`,
          { component: 'ManageSieve' }
        );
        resolve(this.server);
      });

      this.server.once('error', reject);
    });
  }

  //
  // Gracefully close server
  //
  close() {
    return new Promise((resolve) => {
      // Close all active connections
      for (const conn of this.connections) {
        try {
          conn.socket.end();
        } catch {
          // Ignore errors during close
        }
      }

      this.server.close(() => {
        resolve();
      });
    });
  }

  //
  // Handle new client connection
  //
  async handleConnection(socket) {
    // Disable Nagle's algorithm to ensure immediate data transmission
    // This is important for protocol servers that need to send greeting immediately
    // See: https://brooker.co.za/blog/2024/05/09/nagle.html
    socket.setNoDelay(true);

    const session = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
      socket,
      authenticated: false,
      user: null,
      alias: null,
      domain: null,
      // (a "secure" server without a certificate is plain TCP)
      tlsStarted: this.secure && Boolean(this.tlsOptions),
      // (octets: a literal's size is in octets, RFC 5804 section 4)
      buffer: Buffer.alloc(0),
      pendingAuthMechanism: null, // Track pending SASL authentication continuation
      // Properties for onConnect/onAuth compatibility
      remoteAddress: socket.remoteAddress,
      localAddress: socket.localAddress,
      localPort: socket.localPort,
      isClosing: false,
      // Gate for onConnect check completion
      // Commands that require authentication (and thus a valid session)
      // should not race with the async onConnect rate-limit / denylist check.
      connectCheckReady: null
    };

    // Create a promise that resolves when onConnect finishes successfully
    // and rejects if the connection should be refused.
    session.connectCheckReady = new Promise((resolve, reject) => {
      session._resolveConnectCheck = resolve;
      session._rejectConnectCheck = reject;
    });
    // (a client refused before it sends anything has nothing awaiting this)
    session.connectCheckReady.catch(() => {});

    this.connections.add(session);

    this.logger.info('ManageSieve connection established', {
      component: 'ManageSieve',
      sessionId: session.id,
      remoteAddress: socket.remoteAddress
    });

    // Check if server is shutting down
    if (this.isClosing) {
      this.send(session, `${RESPONSE.BYE} "Server shutting down"`);
      socket.end();
      return;
    }

    // Send greeting immediately to comply with RFC 5804
    // The server MUST send capabilities upon connection
    this.sendCapabilities(session);

    // Run onConnect checks asynchronously (rate limiting, denylist, etc.)
    // This is done after greeting to prevent DNS/Redis delays from blocking the greeting
    // Similar to how IMAP/POP3 handle onConnect in onAuth instead of blocking connection
    onConnectPromise
      .call(this, session)
      .then(() => {
        this.logger.debug('ManageSieve onConnect completed', {
          component: 'ManageSieve',
          sessionId: session.id
        });
        session._resolveConnectCheck();
      })
      .catch((err) => {
        // Handle connection rejection - close the connection
        const error = refineAndLogError(err, session, false, this);
        this.logger.warn('ManageSieve connection rejected after greeting', {
          component: 'ManageSieve',
          sessionId: session.id,
          remoteAddress: socket.remoteAddress,
          error: error.message
        });
        session._rejectConnectCheck(error);
        this.send(
          session,
          `${RESPONSE.BYE} "${this.escapeString(error.message)}"`
        );
        socket.end();
      });

    // Handle data
    socket.on('data', (data) => {
      this.appendToBuffer(session, data);
    });

    // Handle close - decrement concurrent connection counter
    socket.on('close', () => {
      this.connections.delete(session);
      // Decrement the Redis concurrent connection counter
      // (mirrors what IMAP/POP3 do via helpers/on-close.js)
      onClose
        .call(
          {
            client: this.client,
            constructor: { name: 'ManageSieveServer' }
          },
          session
        )
        .catch((err) => {
          this.logger.error(err, {
            component: 'ManageSieve',
            sessionId: session.id
          });
        });
      this.logger.info('ManageSieve connection closed', {
        component: 'ManageSieve',
        sessionId: session.id
      });
    });

    // Handle errors
    socket.on('error', (error) => {
      this.logger.error(error, {
        component: 'ManageSieve',
        sessionId: session.id
      });
    });

    // Set timeout (5 minutes idle)
    socket.setTimeout(5 * 60 * 1000);
    socket.on('timeout', () => {
      this.send(session, `${RESPONSE.BYE} "Connection timed out"`);
      socket.end();
    });
  }

  //
  // Append received data to the buffer, within the size limit.
  //
  // FWD-02-001: the limit is enforced here as data arrives, not only in
  // processBuffer, which first waits for the onConnect check (reverse DNS
  // and so on, which can take many seconds); until then data from an
  // unauthenticated client would be buffered without limit.
  //
  appendToBuffer(session, data) {
    if (session.socket.destroyed) return;
    const MAX_BUFFER_SIZE = this.maxScriptSize + 4096;
    const length =
      session.buffer.length + (session.literalLength || 0) + data.length;
    if (length > MAX_BUFFER_SIZE) {
      this.logger.warn('ManageSieve buffer overflow, closing connection', {
        component: 'ManageSieve',
        sessionId: session.id,
        bufferSize: length
      });
      session.buffer = Buffer.alloc(0);
      session.literalChunks = null;
      session.literalLength = 0;
      this.send(session, `${RESPONSE.BYE} "Buffer overflow"`);
      session.socket.destroy();
      return;
    }

    //
    // (a literal is kept in chunks until all of it arrived: joining the
    // buffer with each chunk took quadratic time for a script sent in small
    // chunks)
    //
    if (session.pendingLiteral && length < session.pendingLiteral.size) {
      session.literalChunks ||= [];
      session.literalChunks.push(data);
      session.literalLength = (session.literalLength || 0) + data.length;
      return;
    }

    session.buffer = Buffer.concat([
      session.buffer,
      ...(session.literalChunks || []),
      data
    ]);
    session.literalChunks = null;
    session.literalLength = 0;

    //
    // (one command at a time on a connection: data that arrived while a
    // command was still running, such as a pipelined PUTSCRIPT while the one
    // before checked the script count, used to start on it at once; that
    // let both pass the same check, and read the script that belonged to
    // the first one as a command)
    //
    // (a run that is queued and not started yet reads this data too, so
    // only one is queued however many chunks arrive meanwhile)
    if (session.processQueued) return;
    session.processQueued = true;
    session.processing = (session.processing || Promise.resolve())
      .then(() => {
        session.processQueued = false;
        return this.processBuffer(session);
      })
      .catch((err) => {
        this.logger.error(err, {
          component: 'ManageSieve',
          sessionId: session.id
        });
      });
  }

  //
  // Process incoming data buffer: a step at a time (a command, or the data
  // that one waits for), and the event loop gets a turn every hundred.
  //
  // A client can send as many commands in one write as a script is long.
  // Each was read from inside the one before, in one chain of promises,
  // which gave nothing else a turn until all were read (30,000 of them,
  // 90 KB, held every other connection for three seconds) and kept a call
  // waiting for each of them.
  //
  // (A hundred, and not each: a client that writes its commands and ends
  // its side without waiting for the answers is answered in the turn they
  // arrived in, before the connection is closed.)
  //
  async processBuffer(session) {
    for (let steps = 1; await this.processNext(session); steps++)
      if (steps % MAX_STEPS_PER_TURN === 0) await nextTurn();
  }

  //
  // Process the next command, or the data a command waits for (and say
  // whether there may be more to process)
  //
  async processNext(session) {
    // Wait for onConnect check to complete before processing any commands.
    // CAPABILITY and STARTTLS are safe pre-auth commands, but the buffer
    // processing is simpler if we gate everything here; the greeting was
    // already sent synchronously so the client can read capabilities while
    // we wait.  If onConnect rejects, the socket will be closed by the
    // catch handler in handleConnection, so we just bail out here.
    try {
      await session.connectCheckReady;
    } catch {
      // Connection was rejected by onConnect; socket is being closed.
      return false;
    }

    //
    // FWD-02-001: Enforce maximum buffer size to prevent memory exhaustion.
    // A malicious client could send data without CRLF delimiters, causing
    // unbounded buffer growth.  We allow up to maxScriptSize + 4 KB
    // (to accommodate the largest valid payload — a PUTSCRIPT literal —
    // plus a generous allowance for the command line itself).
    //
    const MAX_BUFFER_SIZE = this.maxScriptSize + 4096;
    if (session.buffer.length > MAX_BUFFER_SIZE) {
      this.logger.warn('ManageSieve buffer overflow, closing connection', {
        component: 'ManageSieve',
        sessionId: session.id,
        bufferSize: session.buffer.length
      });
      this.send(session, `${RESPONSE.BYE} "Buffer overflow"`);
      session.socket.destroy();
      return false;
    }

    // If we're waiting for SASL authentication continuation, handle it first
    if (session.pendingAuthMechanism) {
      const crlfIndex = session.buffer.indexOf('\r\n');
      if (crlfIndex === -1) {
        return false; // Wait for complete line
      }

      const authData = session.buffer.subarray(0, crlfIndex).toString('utf8');
      session.buffer = session.buffer.subarray(crlfIndex + 2);
      await this.handleAuthContinuation(session, authData);
      // (a command sent right after it is in the buffer already)
      return session.buffer.length > 0;
    }

    // If we're waiting for literal data, handle it first
    if (session.pendingLiteral) {
      const { size, callback } = session.pendingLiteral;
      if (session.buffer.length < size) return false;
      const content = session.buffer.subarray(0, size).toString('utf8');
      session.buffer = session.buffer.subarray(size);
      session.pendingLiteral = null;
      await callback(content);
      // Continue processing remaining buffer
      return true;
    }

    // ManageSieve uses CRLF line endings
    const crlfIndex = session.buffer.indexOf('\r\n');
    if (crlfIndex === -1) {
      return false; // Wait for complete line
    }

    const line = session.buffer.subarray(0, crlfIndex).toString('utf8');
    session.buffer = session.buffer.subarray(crlfIndex + 2);

    if (!session.authenticated) {
      session.unauthenticatedLines = (session.unauthenticatedLines || 0) + 1;
      if (session.unauthenticatedLines > MAX_UNAUTHENTICATED_LINES) {
        this.logger.warn('ManageSieve too many commands, closing connection', {
          component: 'ManageSieve',
          sessionId: session.id
        });
        // (nor is the rest of what it sent read, by a run that is queued)
        session.buffer = Buffer.alloc(0);
        this.send(
          session,
          `${RESPONSE.BYE} "Too many commands before authentication"`
        );
        session.socket.destroy();
        return false;
      }
    }

    if (line.length > 0) {
      await this.processCommand(session, line);
    }

    // Continue processing remaining buffer (the data a command waits for
    // may be none: a script of no octets)
    return session.buffer.length > 0 || Boolean(session.pendingLiteral);
  }

  //
  // Process a single command
  //
  async processCommand(session, line) {
    // FWD-02-003: Redact AUTHENTICATE arguments from logs to prevent
    // credential leakage (initial-response may contain base64 password).
    const logLine = /^authenticate\s/i.test(line)
      ? 'AUTHENTICATE [REDACTED]'
      : line;
    this.logger.info(`ManageSieve command: ${logLine}`, {
      component: 'ManageSieve',
      sessionId: session.id
    });

    // Parse command and arguments
    // (a line can hold a bare LF: "." has to match it, or a long run of
    // spaces before one takes quadratic time)
    const match = line.match(/^(\w+)(?:\s+(.*))?$/s);
    if (!match) {
      this.send(session, `${RESPONSE.NO} "Invalid command"`);
      return;
    }

    const command = match[1].toUpperCase();
    const args = match[2] || '';

    try {
      switch (command) {
        case 'CAPABILITY': {
          this.sendCapabilities(session);
          break;
        }

        case 'AUTHENTICATE': {
          await this.handleAuthenticate(session, args);
          break;
        }

        case 'STARTTLS': {
          await this.handleStartTLS(session);
          break;
        }

        case 'LOGOUT': {
          this.handleLogout(session);
          break;
        }

        case 'LISTSCRIPTS': {
          await this.handleListScripts(session);
          break;
        }

        case 'GETSCRIPT': {
          await this.handleGetScript(session, args);
          break;
        }

        case 'PUTSCRIPT': {
          await this.handlePutScript(session, args);
          break;
        }

        case 'SETACTIVE': {
          await this.handleSetActive(session, args);
          break;
        }

        case 'DELETESCRIPT': {
          await this.handleDeleteScript(session, args);
          break;
        }

        case 'RENAMESCRIPT': {
          await this.handleRenameScript(session, args);
          break;
        }

        case 'CHECKSCRIPT': {
          await this.handleCheckScript(session, args);
          break;
        }

        case 'HAVESPACE': {
          await this.handleHaveSpace(session, args);
          break;
        }

        case 'NOOP': {
          // RFC 5804 Section 2.13: If a tag string is provided, include it in TAG response code
          const noopTag = this.parseString(args);
          if (noopTag) {
            // Response format: OK (TAG "tagstring") "message"
            this.send(
              session,
              `${RESPONSE.OK} (TAG "${this.escapeString(
                noopTag
              )}") "NOOP completed"`
            );
          } else {
            this.send(session, `${RESPONSE.OK} "NOOP completed"`);
          }

          break;
        }

        default: {
          this.send(session, `${RESPONSE.NO} "Unknown command: ${command}"`);
        }
      }
    } catch (err) {
      this.logger.error(err, {
        component: 'ManageSieve',
        sessionId: session.id,
        command
      });
      this.send(
        session,
        `${RESPONSE.NO} "${this.getErrorReason(err, 'Internal server error')}"`
      );
    }
  }

  //
  // Send capabilities to client
  //
  sendCapabilities(session) {
    const capabilities = [
      '"IMPLEMENTATION" "Forward Email ManageSieve v1.0.0"',
      // RFC 5804 Section 1.7: the SASL list is empty until STARTTLS
      // has completed when authentication requires TLS
      `"SASL" "${
        this.isAuthAllowed(session) ? SASL_MECHANISMS.join(' ') : ''
      }"`,
      `"SIEVE" "${ADVERTISED_CAPABILITIES.join(' ')}"`,
      `"MAXREDIRECTS" "${config.sieve.maxRedirects}"`,
      '"NOTIFY" "mailto"',
      '"VERSION" "1.0"'
    ];

    // Add STARTTLS if not already secure
    if (!session.tlsStarted && this.tlsOptions) {
      capabilities.push('"STARTTLS"');
    }

    // Add OK response
    capabilities.push(`${RESPONSE.OK} "Capability completed"`);

    // Batch all capabilities into a single write to ensure immediate transmission
    // This prevents TCP buffering from delaying the greeting
    try {
      session.socket.write(capabilities.map((c) => `${c}\r\n`).join(''));
    } catch (err) {
      this.logger.error(err, {
        component: 'ManageSieve',
        sessionId: session.id
      });
    }
  }

  //
  // Whether credentials may be sent on this connection
  // (only over TLS, see `allowInsecureAuth` in the constructor)
  //
  isAuthAllowed(session) {
    return session.tlsStarted === true || this.allowInsecureAuth === true;
  }

  //
  // Handle AUTHENTICATE command
  //
  async handleAuthenticate(session, args) {
    if (session.authenticated) {
      this.send(session, `${RESPONSE.NO} "Already authenticated"`);
      return;
    }

    // RFC 5804 Section 1.3: ENCRYPT-NEEDED tells the client to use STARTTLS
    // (checked before the arguments, which may already carry the password)
    if (!this.isAuthAllowed(session)) {
      const encryptNeeded = () =>
        this.send(
          session,
          `${RESPONSE.NO} (ENCRYPT-NEEDED) "Issue STARTTLS before authenticating"`
        );
      // a literal initial response follows this line: read and discard it
      // so that it is not parsed as a command
      const literalMatch = args.match(/{(\d+)\+?}\s*$/);
      const size = literalMatch ? Number.parseInt(literalMatch[1], 10) : 0;
      if (size > 0 && size <= 8192) {
        session.pendingLiteral = { size, callback: encryptNeeded };
        return;
      }

      encryptNeeded();
      return;
    }

    // Parse mechanism - supports three formats:
    // 1. AUTHENTICATE "PLAIN" - no initial response
    // 2. AUTHENTICATE "PLAIN" "base64data" - quoted initial response
    // 3. AUTHENTICATE "PLAIN" {size+} - literal initial response (followed by data)
    const mechanismMatch = args.match(/^"?([\w-]+)"?/i);
    if (!mechanismMatch) {
      this.send(session, `${RESPONSE.NO} "Invalid AUTHENTICATE syntax"`);
      return;
    }

    const mechanism = mechanismMatch[1].toUpperCase();

    if (!SASL_MECHANISMS.includes(mechanism)) {
      this.send(
        session,
        `${RESPONSE.NO} "Unsupported mechanism: ${mechanism}"`
      );
      return;
    }

    // Check for literal syntax: AUTHENTICATE "PLAIN" {size+}
    const literalMatch = args.match(/{(\d+)\+?}\s*$/);
    if (literalMatch) {
      const size = Number.parseInt(literalMatch[1], 10);
      // FWD-02-002: Limit AUTHENTICATE literal size to prevent memory DoS.
      // PLAIN auth data is base64(authzid\0authcid\0password); 8 KB is
      // more than sufficient for any legitimate credential.
      const MAX_AUTH_LITERAL = 8192;
      if (size > MAX_AUTH_LITERAL) {
        this.send(session, `${RESPONSE.NO} "Authentication data too large"`);
        return;
      }

      // Set up pending literal to read auth data
      session.pendingLiteral = {
        size,
        data: Buffer.alloc(0),
        callback: async (data) => {
          const authData = data.toString('utf8').trim();
          await this.processPlainAuthData(session, authData);
        }
      };
      return;
    }

    // Check for quoted initial response: AUTHENTICATE "PLAIN" "base64data"
    const quotedMatch = args.match(/^"?[\w-]+"?\s+"([^"]*)"\s*$/i);
    const initialResponse = quotedMatch ? quotedMatch[1] : null;

    if (mechanism === 'PLAIN') {
      await this.handlePlainAuth(session, initialResponse);
    }
  }

  //
  // Handle PLAIN authentication
  //
  async handlePlainAuth(session, initialResponse) {
    const authData = initialResponse;

    // If no initial response, request it via SASL continuation
    if (!authData) {
      // Set pending auth state so processBuffer knows to handle the continuation
      session.pendingAuthMechanism = 'PLAIN';
      // Send empty string to request credentials (per RFC 4422 / RFC 5804)
      // ManageSieve uses empty quoted string "" for SASL continuation
      try {
        session.socket.write('""\r\n');
      } catch (err) {
        this.logger.error(err, {
          component: 'ManageSieve',
          sessionId: session.id
        });
      }

      return;
    }

    await this.processPlainAuthData(session, authData);
  }

  //
  // Handle SASL authentication continuation
  //
  async handleAuthContinuation(session, authData) {
    const mechanism = session.pendingAuthMechanism;
    session.pendingAuthMechanism = null;

    if (mechanism === 'PLAIN') {
      await this.processPlainAuthData(session, authData);
    } else {
      this.send(session, `${RESPONSE.NO} "Unknown auth mechanism"`);
    }
  }

  //
  // Process PLAIN authentication data
  //
  async processPlainAuthData(session, authData) {
    // Decode base64 PLAIN auth: \0username\0password
    let decoded;
    try {
      decoded = Buffer.from(authData, 'base64').toString('utf8');
    } catch {
      this.send(session, `${RESPONSE.NO} "Invalid base64 encoding"`);
      return;
    }

    const parts = decoded.split('\0');
    if (parts.length < 3) {
      this.send(session, `${RESPONSE.NO} "Invalid PLAIN auth format"`);
      return;
    }

    // PLAIN format: [authzid]\0authcid\0passwd
    const username = parts[1] || parts[0];
    const password = parts[2];

    if (!username || !password) {
      this.send(session, `${RESPONSE.NO} "Missing credentials"`);
      return;
    }

    // Authenticate using Forward Email's onAuth helper (with proper callback pattern)
    try {
      const authResult = await new Promise((resolve, reject) => {
        onAuth.call(
          {
            wsp: this.wsp,
            client: this.client,
            logger: this.logger,
            resolver: this.resolver,
            server: this.server,
            constructor: { name: 'ManageSieveServer' }
          },
          { username, password },
          session,
          (error, result) => {
            if (error) {
              reject(error);
            } else {
              resolve(result);
            }
          }
        );
      });

      if (!authResult || !authResult.user) {
        this.send(session, `${RESPONSE.NO} "Authentication failed"`);
        return;
      }

      // Get alias and domain info
      const alias = await Aliases.findById(authResult.user.alias_id).populate(
        'domain'
      );
      if (!alias) {
        this.send(session, `${RESPONSE.NO} "Alias not found"`);
        return;
      }

      // Check if IMAP is enabled - Sieve requires IMAP
      if (!alias.has_imap) {
        this.send(
          session,
          `${RESPONSE.NO} "Sieve requires IMAP to be enabled for this alias"`
        );
        return;
      }

      // Check if domain is verified (has_txt_record: true)
      if (!alias.domain.has_txt_record) {
        this.send(
          session,
          `${RESPONSE.NO} "Domain must be verified before using Sieve"`
        );
        return;
      }

      // Check if domain is on a plan that supports Sieve (enhanced_protection or team)
      if (!['enhanced_protection', 'team'].includes(alias.domain.plan)) {
        this.send(
          session,
          `${RESPONSE.NO} "Sieve requires Enhanced Protection or Team plan"`
        );
        return;
      }

      // Check if alias is domain-wide (catch-all) - not allowed for Sieve
      if (alias.name === '*' || alias.name.startsWith('*@')) {
        this.send(
          session,
          `${RESPONSE.NO} "Sieve scripts not allowed for catch-all aliases"`
        );
        return;
      }

      session.authenticated = true;
      session.user = authResult.user;
      session.alias = alias;
      session.domain = alias.domain;

      this.logger.info('ManageSieve authentication successful', {
        component: 'ManageSieve',
        sessionId: session.id,
        alias: alias.name,
        domain: alias.domain.name
      });

      this.send(session, `${RESPONSE.OK} "Authentication successful"`);
    } catch (err) {
      // Handle specific error types
      const error = refineAndLogError(err, session, false, this);
      this.logger.warn('ManageSieve authentication failed', {
        component: 'ManageSieve',
        sessionId: session.id,
        error: error.message
      });
      this.send(
        session,
        `${RESPONSE.NO} "${this.escapeString(error.message)}"`
      );
    }
  }

  //
  // Handle STARTTLS command
  //
  async handleStartTLS(session) {
    if (session.tlsStarted) {
      this.send(session, `${RESPONSE.NO} "TLS already active"`);
      return;
    }

    if (!this.tlsOptions) {
      this.send(session, `${RESPONSE.NO} "TLS not available"`);
      return;
    }

    this.send(session, `${RESPONSE.OK} "Begin TLS negotiation"`);

    // Upgrade connection to TLS
    const tlsSocket = new tls.TLSSocket(session.socket, {
      ...this.tlsOptions,
      isServer: true
    });

    session.socket = tlsSocket;
    session.tlsStarted = true;
    session.buffer = Buffer.alloc(0);

    // Re-attach event handlers
    tlsSocket.on('data', (data) => {
      this.appendToBuffer(session, data);
    });

    // Per RFC 5804 Section 2.2: After the TLS layer is established,
    // the server MUST re-issue the capability results, followed by an OK response.
    // Use 'secure' event to ensure TLS handshake is complete before sending capabilities
    tlsSocket.once('secure', () => {
      this.sendCapabilities(session);
    });

    tlsSocket.on('error', (error) => {
      this.logger.error(error, {
        component: 'ManageSieve',
        sessionId: session.id
      });
    });
  }

  //
  // Handle LOGOUT command
  // RFC 5804 Section 2.3: Server MUST reply with OK response, then close connection
  // Note: BYE is only used for server-initiated disconnection (timeout, shutdown, etc.)
  //
  handleLogout(session) {
    this.send(session, `${RESPONSE.OK} "Logout completed"`);
    session.socket.end();
  }

  //
  // Handle LISTSCRIPTS command
  //
  async handleListScripts(session) {
    if (!session.authenticated) {
      this.send(session, `${RESPONSE.NO} "Not authenticated"`);
      return;
    }

    const scripts = await SieveScripts.find({
      alias: session.alias._id
    }).sort({ name: 1 });

    for (const script of scripts) {
      const activeMarker = script.is_active ? ' ACTIVE' : '';
      this.send(session, `"${this.escapeString(script.name)}"${activeMarker}`);
    }

    this.send(session, `${RESPONSE.OK} "LISTSCRIPTS completed"`);
  }

  //
  // Handle GETSCRIPT command
  //
  async handleGetScript(session, args) {
    if (!session.authenticated) {
      this.send(session, `${RESPONSE.NO} "Not authenticated"`);
      return;
    }

    const scriptName = this.parseString(args);
    if (!scriptName) {
      this.send(session, `${RESPONSE.NO} "Missing script name"`);
      return;
    }

    const script = await SieveScripts.findOne({
      alias: session.alias._id,
      name: scriptName
    });

    if (!script) {
      // RFC 5804 Section 2.9: NONEXISTENT response code for non-existent script
      this.send(session, `${RESPONSE.NO} (NONEXISTENT) "Script not found"`);
      return;
    }

    // Send script content with literal syntax
    const content = script.content || '';
    this.send(session, `{${Buffer.byteLength(content, 'utf8')}}`);
    this.send(session, content);
    this.send(session, `${RESPONSE.OK} "GETSCRIPT completed"`);
  }

  //
  // Handle PUTSCRIPT command
  //
  async handlePutScript(session, args) {
    if (!session.authenticated) {
      this.send(session, `${RESPONSE.NO} "Not authenticated"`);
      return;
    }

    // Parse: "scriptname" {size+}
    const match = args.match(/^"([^"]+)"\s+{(\d+)\+?}$/);
    if (!match) {
      this.send(session, `${RESPONSE.NO} "Invalid PUTSCRIPT syntax"`);
      return;
    }

    const scriptName = match[1];
    const scriptSize = Number.parseInt(match[2], 10);

    //
    // (the client sends the script without waiting, RFC 5804 section 4, so
    // a refused one is still read, or it would be read as commands)
    //
    const refuse = async (response) => {
      session.pendingLiteral = {
        size: scriptSize,
        callback: async () => this.send(session, response)
      };
    };

    // Validate script name
    if (scriptName.length > this.maxScriptNameLength) {
      await refuse(`${RESPONSE.NO} "Script name too long"`);
      return;
    }

    if (!/^[\w.+-]+$/.test(scriptName)) {
      await refuse(`${RESPONSE.NO} "Invalid characters in script name"`);
      return;
    }

    // Check script size
    if (scriptSize > this.maxScriptSize) {
      await refuse(
        `${RESPONSE.NO} (QUOTA/MAXSIZE) "Script too large (max ${this.maxScriptSize} bytes)"`
      );
      return;
    }

    // Check script count
    const scriptCount = await SieveScripts.countDocuments({
      alias: session.alias._id
    });

    const existingScript = await SieveScripts.findOne({
      alias: session.alias._id,
      name: scriptName
    });

    if (!existingScript && scriptCount >= this.maxScriptCount) {
      await refuse(
        `${RESPONSE.NO} (QUOTA) "Maximum script count (${this.maxScriptCount}) reached"`
      );
      return;
    }

    // Set up pending literal to read script content
    session.pendingLiteral = {
      size: scriptSize,
      callback: async (content) => {
        // Validate script syntax
        try {
          const validation = validateSieve(content);
          if (!validation.valid) {
            throw new Error(validation.errors[0]?.message || 'Invalid script');
          }
        } catch (err) {
          this.send(
            session,
            `${RESPONSE.NO} "Syntax error: ${this.escapeString(err.message)}"`
          );
          return;
        }

        // Save script
        try {
          if (existingScript) {
            existingScript.content = content;
            await existingScript.save();
          } else {
            await SieveScripts.create({
              alias: session.alias._id,
              user: session.alias.user,
              domain: session.domain._id,
              name: scriptName,
              content,
              is_active: false
            });
          }

          this.send(session, `${RESPONSE.OK} "PUTSCRIPT completed"`);
        } catch (err) {
          this.logger.error(err, {
            component: 'ManageSieve',
            sessionId: session.id
          });
          this.send(
            session,
            `${RESPONSE.NO} "${this.getErrorReason(
              err,
              'Failed to save script'
            )}"`
          );
        }
      }
    };
  }

  //
  // Handle SETACTIVE command
  //
  async handleSetActive(session, args) {
    if (!session.authenticated) {
      this.send(session, `${RESPONSE.NO} "Not authenticated"`);
      return;
    }

    const scriptName = this.parseString(args);

    // Empty string means deactivate all scripts
    if (scriptName === '') {
      await SieveScripts.updateMany(
        { alias: session.alias._id },
        { is_active: false }
      );
      this.send(session, `${RESPONSE.OK} "All scripts deactivated"`);
      return;
    }

    const script = await SieveScripts.findOne({
      alias: session.alias._id,
      name: scriptName
    });

    if (!script) {
      // RFC 5804 Section 2.8: NONEXISTENT response code for non-existent script
      this.send(session, `${RESPONSE.NO} (NONEXISTENT) "Script not found"`);
      return;
    }

    // Use the atomic activateScript static method (deactivates all, then
    // activates the target in two DB ops without an in-memory round-trip
    // through Mongoose save hooks that could be interrupted).
    await SieveScripts.activateScript(session.alias._id, scriptName);

    this.send(session, `${RESPONSE.OK} "SETACTIVE completed"`);
  }

  //
  // Handle DELETESCRIPT command
  //
  async handleDeleteScript(session, args) {
    if (!session.authenticated) {
      this.send(session, `${RESPONSE.NO} "Not authenticated"`);
      return;
    }

    const scriptName = this.parseString(args);
    if (!scriptName) {
      this.send(session, `${RESPONSE.NO} "Missing script name"`);
      return;
    }

    const script = await SieveScripts.findOne({
      alias: session.alias._id,
      name: scriptName
    });

    if (!script) {
      // RFC 5804 Section 2.10: NONEXISTENT response code for non-existent script
      this.send(session, `${RESPONSE.NO} (NONEXISTENT) "Script not found"`);
      return;
    }

    if (script.is_active) {
      // RFC 5804 Section 2.10: ACTIVE response code when trying to delete active script
      this.send(
        session,
        `${RESPONSE.NO} (ACTIVE) "Cannot delete active script"`
      );
      return;
    }

    await script.deleteOne();
    this.send(session, `${RESPONSE.OK} "DELETESCRIPT completed"`);
  }

  //
  // Handle RENAMESCRIPT command
  //
  async handleRenameScript(session, args) {
    if (!session.authenticated) {
      this.send(session, `${RESPONSE.NO} "Not authenticated"`);
      return;
    }

    // Parse: "oldname" "newname"
    const match = args.match(/^"([^"]+)"\s+"([^"]+)"$/);
    if (!match) {
      this.send(session, `${RESPONSE.NO} "Invalid RENAMESCRIPT syntax"`);
      return;
    }

    const oldName = match[1];
    const newName = match[2];

    // Validate new name
    if (newName.length > this.maxScriptNameLength) {
      this.send(session, `${RESPONSE.NO} "New script name too long"`);
      return;
    }

    if (!/^[\w.+-]+$/.test(newName)) {
      this.send(
        session,
        `${RESPONSE.NO} "Invalid characters in new script name"`
      );
      return;
    }

    const script = await SieveScripts.findOne({
      alias: session.alias._id,
      name: oldName
    });

    if (!script) {
      // RFC 5804 Section 2.11: NONEXISTENT response code for non-existent script
      this.send(session, `${RESPONSE.NO} (NONEXISTENT) "Script not found"`);
      return;
    }

    // Check if new name already exists
    const existing = await SieveScripts.findOne({
      alias: session.alias._id,
      name: newName
    });

    if (existing) {
      // RFC 5804 Section 2.11: ALREADYEXISTS response code when target name already exists
      this.send(
        session,
        `${RESPONSE.NO} (ALREADYEXISTS) "Script with new name already exists"`
      );
      return;
    }

    script.name = newName;
    await script.save();

    this.send(session, `${RESPONSE.OK} "RENAMESCRIPT completed"`);
  }

  //
  // Handle CHECKSCRIPT command
  //
  async handleCheckScript(session, args) {
    if (!session.authenticated) {
      this.send(session, `${RESPONSE.NO} "Not authenticated"`);
      return;
    }

    // Parse literal: {size+}
    const match = args.match(/^{(\d+)\+?}$/);
    if (!match) {
      this.send(session, `${RESPONSE.NO} "Invalid CHECKSCRIPT syntax"`);
      return;
    }

    const scriptSize = Number.parseInt(match[1], 10);

    // (the script is still read, or it would be read as commands, see
    // handlePutScript; one far over the limit closes the connection)
    if (scriptSize > this.maxScriptSize) {
      session.pendingLiteral = {
        size: scriptSize,
        callback: async () =>
          this.send(
            session,
            `${RESPONSE.NO} (QUOTA/MAXSIZE) "Script too large"`
          )
      };
      return;
    }

    // Set up pending literal to read script content
    session.pendingLiteral = {
      size: scriptSize,
      callback: (content) => {
        // Validate script syntax
        try {
          const validation = validateSieve(content);
          if (!validation.valid) {
            throw new Error(validation.errors[0]?.message || 'Invalid script');
          }

          this.send(session, `${RESPONSE.OK} "Script is valid"`);
        } catch (err) {
          this.send(
            session,
            `${RESPONSE.NO} "Syntax error: ${this.escapeString(err.message)}"`
          );
        }
      }
    };
  }

  //
  // Handle HAVESPACE command
  //
  async handleHaveSpace(session, args) {
    if (!session.authenticated) {
      this.send(session, `${RESPONSE.NO} "Not authenticated"`);
      return;
    }

    // Parse: "scriptname" size
    const match = args.match(/^"([^"]+)"\s+(\d+)$/);
    if (!match) {
      this.send(session, `${RESPONSE.NO} "Invalid HAVESPACE syntax"`);
      return;
    }

    const scriptName = match[1];
    const scriptSize = Number.parseInt(match[2], 10);

    // Check size limit
    if (scriptSize > this.maxScriptSize) {
      this.send(
        session,
        `${RESPONSE.NO} (QUOTA/MAXSIZE) "Script too large (max ${this.maxScriptSize} bytes)"`
      );
      return;
    }

    // Check script count (only if this is a new script)
    const existingScript = await SieveScripts.findOne({
      alias: session.alias._id,
      name: scriptName
    });

    if (!existingScript) {
      const scriptCount = await SieveScripts.countDocuments({
        alias: session.alias._id
      });

      if (scriptCount >= this.maxScriptCount) {
        this.send(
          session,
          `${RESPONSE.NO} (QUOTA) "Maximum script count (${this.maxScriptCount}) reached"`
        );
        return;
      }
    }

    this.send(session, `${RESPONSE.OK} "Space available"`);
  }

  //
  // Send data to client
  //
  send(session, data) {
    try {
      session.socket.write(`${data}\r\n`);
    } catch (err) {
      this.logger.error(err, {
        component: 'ManageSieve',
        sessionId: session.id
      });
    }
  }

  //
  // Parse quoted string from arguments
  //
  parseString(args) {
    const match = args.match(/^"([^"]*)"$/);
    return match ? match[1] : null;
  }

  //
  // Why the model refused a script (e.g. its security limits, or a conflict
  // with the vacation responder), or the fallback for any other error
  //
  getErrorReason(err, fallback) {
    return err.isBoom || err.name === 'ValidationError'
      ? this.escapeString(err.message)
      : fallback;
  }

  //
  // Escape string for ManageSieve protocol
  // (a quoted string has no line breaks, RFC 5804 section 4: one in an error
  // message, e.g. from a name in the script, would start a response line)
  //
  escapeString(string_) {
    return string_
      .replaceAll('\\', '\\\\')
      .replaceAll('"', String.raw`\"`)
      .replaceAll(/[\r\n]+/g, ' ');
  }
}

module.exports = ManageSieveServer;
