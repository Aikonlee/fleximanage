// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2020  flexiWAN Ltd.

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.

// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

const { version } = require('./package.json');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const configs = require('./configs')();
const swaggerUI = require('swagger-ui-express');
const YAML = require('yaml');
const express = require('express');
const cors = require('./routes/cors');
const cookieParser = require('cookie-parser');
const bodyParser = require('body-parser');
const OpenApiValidator = require('express-openapi-validator');
const openapiRouter = require('./utils/openapiRouter');
const { redact, redactLoggedUrl } = require('./utils/redact');
const WebSocket = require('ws');
const connections = require('./websocket/Connections')();
const broker = require('./broker/broker');
const createError = require('http-errors');
// const session = require('express-session');
const passport = require('passport');
const auth = require('./authenticate');
const { connectRouter } = require('./routes/connect');
const { getSwVerUpdaterInstance } = require('./deviceLogic/DevSwVersionUpdateManager');
const morgan = require('morgan');
morgan.token('redacted-url', (req) => redactLoggedUrl(req.originalUrl || req.url));
const logger = require('./logging/logging')({ module: module.filename, type: 'req' });
const { reqLogger, errLogger } = require('./logging/request-logging');
const serialize = require('serialize-javascript');
const helmet = require('helmet');
const mongoSanitize = require('express-mongo-sanitize');

function escapeHtml (value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const CSP_NONCE_PATTERN = /^[A-Za-z0-9+/=]+$/;
const SCRIPT_TAG_PATTERN = /<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi;
const NONCE_ATTR_PATTERN = /\snonce=(?:"[^"]*"|'[^']*'|[^\s>]+)/i;
const PLACEHOLDER_NONCE_PATTERN =
  /\bnonce=(?:"__CSP_NONCE__"|'__CSP_NONCE__'|__CSP_NONCE__(?=\s|$))/i;

// periodic tasks
const deviceStatus = require('./periodic/deviceStatus')();
const deviceQueues = require('./periodic/deviceQueue')();
const deviceSwVersion = require('./periodic/deviceSwVersion')();
const deviceSwUpgrade = require('./periodic/deviceperiodicUpgrade')();
const notifyUsers = require('./periodic/notifyUsers')();
const releasePendingTunnels = require('./periodic/releasePendingTunnels')();
const tunnelSelfHealing = require('./periodic/tunnelSelfHealing');
const appRules = require('./periodic/appRules')();
const applications = require('./periodic/applications')();
const statusesInDb = require('./periodic/statusesInDb')();
const componentReleasePoller = require('./periodic/componentReleasePoller')();

require('./applicationLogic/initializeApps');

// rate limiter
const rateLimit = require('express-rate-limit');
const RateLimitStore = require('./rateLimitStore');
const configureProxyTrust = require('./proxyTrust');

// Internal routers definition
const adminRouter = require('./routes/admin');
const ticketsRouter = require('./routes/tickets')(
  configs.get('ticketingSystemUsername', 'string'),
  configs.get('ticketingSystemToken', 'string'),
  configs.get('ticketingSystemUrl', 'string'),
  configs.get('ticketingSystemAccountId', 'string')
);

// Role selector for authentication
const roleSelector = require('./utils/roleSelector')(configs.get('redisUrl'));

// Process-scoped active OutboxRelayWorker, WorkerCapabilityLifecycle, and broker ownership
// to prevent duplicate workers/timers or cross-instance teardown across restarts.
let activeOutboxRelayEntry = null;
let activeWorkerCapabilityEntry = null;
let activeBrokerOwner = null;

class ExpressServer {
  constructor (port, securePort, openApiYaml) {
    this.port = port;
    this.securePort = securePort;
    this.app = express();
    // Routing and the JWT gate must agree. Express is case-insensitive by
    // default, so /API/public would still hit the pre-guard public mounts.
    this.app.set('case sensitive routing', true);
    this.openApiPath = openApiYaml;
    this.schema = YAML.parse(fs.readFileSync(openApiYaml, 'utf8'));
    const restServerUrl = configs.get('restServerUrl', 'list');
    const servers = this.schema.servers.filter(server => server.url.includes(restServerUrl));
    if (servers.length === 0) {
      this.schema.servers.unshift(...restServerUrl.map((restServer, idx) => {
        return {
          description: `Local Server #${idx + 1}`,
          url: restServer + '/api'
        };
      }));
    };

    this.outboxRelayWorker = null;
    this.outboxRelayStopped = false;
    this.outboxRelayStopPromise = null;
    this.workerCapabilityLifecycle = null;
    this.workerCapabilitySuperseded = false;
    this.workerCapabilityStopPromise = null;
    this.workerCapabilityStopResult = null;
    this.brokerCallbacksRegistered = false;
    this.closed = false;
    this.closePromise = null;

    this.setupMiddleware = this.setupMiddleware.bind(this);
    this.startPeriodicTasks = this.startPeriodicTasks.bind(this);
    this.isWorkerCapabilityLifecycleEnabled = this.isWorkerCapabilityLifecycleEnabled.bind(this);
    this.startWorkerCapabilityLifecycle = this.startWorkerCapabilityLifecycle.bind(this);
    this.stopWorkerCapabilityLifecycle = this.stopWorkerCapabilityLifecycle.bind(this);
    this.isOutboxRelayStartupEnabled = this.isOutboxRelayStartupEnabled.bind(this);
    this.startOutboxRelayWorker = this.startOutboxRelayWorker.bind(this);
    this.stopOutboxRelayWorker = this.stopOutboxRelayWorker.bind(this);
    this.addErrorHandler = this.addErrorHandler.bind(this);
    this.onError = this.onError.bind(this);
    this.onListening = this.onListening.bind(this);
    this.launch = this.launch.bind(this);
    this.close = this.close.bind(this);

    this.startupPromise = this.setupMiddleware();
  }

  async setupMiddleware () {
    // this.setupAllowedMedia();
    // this.app.use((req, res, next) => {
    //   console.log(`${req.method}: ${req.url}`);
    //   return next();
    // });

    // A middleware that adds a unique request ID for each request
    // or uses the existing request ID, if there is one.
    // THIS MIDDLEWARE MUST BE ASSIGNED FIRST.
    // this.app.use((req, res, next) => {
    //   // Add unique ID to each request
    //   req.id = req.get('X-Request-Id') || uuid();
    //   res.set('X-Request-Id', req.id);

    //   // Set the remote address IP on the request
    //   req.ip = req.headers['x-forwarded-for'] || req.connection.remoteAddress;

    //   next();
    // });

    // Collapse accidental repeated slashes (e.g. a client building
    // '<baseUrl-with-trailing-slash>' + '/some/path' -> '/api//some/path').
    // Express's `app.use(mountPath, ...)` only matches an exact path-segment
    // prefix, so a stray double slash silently skips a route's intended mount
    // (e.g. the public, unauthenticated /api/public/* routes) and falls
    // through to later middleware such as the global JWT auth gate.
    this.app.use((req, res, next) => {
      const qIdx = req.url.indexOf('?');
      const pathPart = qIdx === -1 ? req.url : req.url.slice(0, qIdx);
      if (pathPart.includes('//')) {
        const queryPart = qIdx === -1 ? '' : req.url.slice(qIdx);
        req.url = pathPart.replace(/\/{2,}/g, '/') + queryPart;
      }
      next();
    });

    // Request logging middleware - must be defined before routers.
    this.app.use(reqLogger);
    configureProxyTrust(this.app);

    // Security Middleware
    // Generate a cryptographically random per-request nonce before helmet sets CSP.
    this.app.use((req, res, next) => {
      res.locals.cspNonce = crypto.randomBytes(16).toString('base64');
      next();
    });

    // Default helmet CSP blocks external scripts; allow Cloudflare Turnstile so the
    // frontend can dynamically load the captcha widget (https://challenges.cloudflare.com)
    this.app.use(helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: [
            "'self'",
            // Allow only the per-request nonced inline config script in index.html.
            (req, res) => `'nonce-${res.locals.cspNonce}'`,
            'https://challenges.cloudflare.com',
            'https://cdn.jsdelivr.net'
          ],
          styleSrc: [
            "'self'",
            'https:',
            // Inline styles from UI/charting dependencies still require 'unsafe-inline'.
            "'unsafe-inline'",
            'https://cdn.jsdelivr.net',
            'https://cdnjs.cloudflare.com'
          ],
          imgSrc: ["'self'", 'data:', 'https:'],
          connectSrc: [
            "'self'",
            'https://manage.miwide.com:3443',
            'https://localhost:3443',
            'https://challenges.cloudflare.com',
            'https://cdn.jsdelivr.net',
            'https://cdnjs.cloudflare.com'
          ],
          frameSrc: ["'self'", 'https://challenges.cloudflare.com'],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          frameAncestors: ["'self'"],
          fontSrc: [
            "'self'",
            'https:',
            'data:',
            'https://cdn.jsdelivr.net',
            'https://cdnjs.cloudflare.com'
          ],
          mediaSrc: ["'self'"],
          workerSrc: ["'self'", 'blob:']
        }
      }
    }));
    // Use morgan request logger in development mode with query strings stripped.
    if (configs.get('environment') === 'development') {
      this.app.use(morgan(':method :redacted-url :status :response-time ms - :res[content-length]'));
    }

    // Secure traffic only
    this.app.all('*', (req, res, next) => {
      // Allow Let's encrypt certbot to access its certificate dirctory
      if (!configs.get('shouldRedirectHttps', 'boolean') ||
          req.secure || req.url.startsWith('/.well-known/acme-challenge')) {
        return next();
      } else {
        return res.redirect(
          307, 'https://' + req.hostname + ':' + configs.get('redirectHttpsPort') + req.url
        );
      }
    });

    // Global rate limiter to protect against DoS attacks
    // Windows size of 5 minutes
    const inMemoryStore = new RateLimitStore(5 * 60 * 1000);
    const rateLimiter = rateLimit({
      store: inMemoryStore,
      // Rate limit for requests in 5 min per IP address
      max: configs.get('userIpReqRateLimit', 'number'),
      message: { error: 'Request rate limit exceeded' },
      onLimitReached: (req, res, options) => {
        logger.error(
          'Request rate limit exceeded. blocking request', {
            params: { ip: req.ip },
            req: req
          });
      }
    });
    this.app.use(rateLimiter);

    // General settings here
    this.app.use(cors.corsWithOptions);
    this.app.use(bodyParser.json());
    this.app.use(express.json());
    this.app.use(express.urlencoded({ extended: false }));
    this.app.use(cookieParser());
    // Sanitize MongoDB operator keys after body/query parsers run.
    this.app.use(mongoSanitize({
      onSanitize: ({ req, key }) => {
        if (key === 'body' || key === 'query') req.componentCandidateInputSanitized = true;
      }
    }));

    // Retired authentication helpers must not fall through to static files or the SPA.
    this.app.get(['/direct-login.html', '/fix-auth.html'], (req, res) => res.sendStatus(410));

    // Routes allowed without authentication: intercept any request resolving to
    // the built SPA entry file (including encoded/slash/dot-segment variants) so
    // it always receives CSP nonce, server config, and Cache-Control: no-store.
    const staticDir = path.resolve(__dirname, configs.get('clientStaticDir'));
    const indexFilePath = path.join(staticDir, 'index.html');
    const isSpaIndexRequest = (req) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return false;
      let decodedPath;
      try {
        decodedPath = decodeURIComponent(req.path || '/');
      } catch {
        return false;
      }
      const normalized = path.posix.normalize(decodedPath.replace(/\\/g, '/'));
      if (normalized === '/' || normalized === '/.') return true;
      const candidatePath = path.resolve(staticDir, '.' + normalized);
      return candidatePath === indexFilePath ||
        candidatePath.toLowerCase() === indexFilePath.toLowerCase();
    };
    this.app.use((req, res, next) => {
      if (isSpaIndexRequest(req)) {
        return this.sendIndexFile(req, res);
      }
      return next();
    });
    this.app.use(express.static(staticDir, {
      index: false
    }));

    // Secure traffic only
    this.app.all('*', (req, res, next) => {
      // Allow Let's encrypt certbot to access its certificate dirctory
      if (!configs.get('shouldRedirectHttps', 'boolean') ||
          req.secure || req.url.startsWith('/.well-known/acme-challenge')) {
        return next();
      } else {
        return res.redirect(
          307, 'https://' + req.hostname + ':' + configs.get('redirectHttpsPort') + req.url
        );
      }
    });

    // initialize passport and authentication
    this.app.use(passport.initialize());

    // no authentication
    this.app.use('/api/connect', connectRouter);
    this.app.use('/api/users', require('./routes/users'));
    this.app.use('/api/public', require('./routes/public'));

    // add API documentation
    this.app.use('/api-docs', swaggerUI.serve, swaggerUI.setup(this.schema));

    // Database administration is performed through the local authenticated MongoDB CLI.
    this.app.use('/admindb', (req, res) => res.sendStatus(410));

    // Enable routes for non-authorized links
    this.app.use('/ok', express.static(path.join(__dirname, 'public', 'ok.html')));
    this.app.use('/spec', express.static(path.join(__dirname, 'api', 'openapi.yaml')));
    this.app.get('/hello', (req, res) => res.send('Hello World'));

    this.app.get('/api/version', async (req, res) => {
      const payload = { version };
      try {
        const latest = await getSwVerUpdaterInstance().getLatestSwVersions();
        if (latest) {
          payload.device = latest.versions?.device;
          payload.upgradeDeadline = latest.versionDeadline;
        }
      } catch (err) {
        logger.warn('Failed to fetch latest device software version', {
          params: { err: err.message }
        });
      }
      res.json(payload);
    });
    this.app.get('/api/restServers', (req, res) => res.json({ version }));

    this.app.use(auth.verifyUserJWT);
    this.app.use('/api/componentCandidates', require('./routes/componentCandidates')());
    // this.app.use(auth.verifyPermission);

    try {
      // FIXME: temporary map the OLD routes
      this.app.use('/api/devicestats', require('./routes/deviceStats'));
      this.app.use('/api/portals', require('./routes/portals'));
      // Interface routing configuration routes
      this.app.use(require('./routes/interfaces-routing'));
    } catch (error) {
      logger.error('Error: Can\'t connect OLD routes');
    }

    // Intialize routes
    this.app.use('/api/admin', adminRouter);
    this.app.use('/api/tickets', ticketsRouter);

    // reserved for future use
    // this.app.get('/login-redirect', (req, res) => {
    //   res.status(200);
    //   res.json(req.query);
    // });
    // this.app.get('/oauth2-redirect.html', (req, res) => {
    //   res.status(200);
    //   res.json(req.query);
    // });

    this.app.use(
      OpenApiValidator.middleware({
        apiSpec: this.openApiPath,
        validateRequests: configs.get('validateOpenAPIRequest', 'boolean'),
        validateResponses: configs.get('validateOpenAPIResponse', 'boolean')
      })
    );

    this.app.use(openapiRouter(this.schema.components.schemas));

    await this.launch();
  }

  sendIndexFile (req, res) {
    // get client config based on request object
    const clientConfig = configs.getClientConfig(req);
    const cspNonce = res && res.locals ? res.locals.cspNonce : null;
    const hasValidNonce = typeof cspNonce === 'string' && CSP_NONCE_PATTERN.test(cspNonce);

    const transformIndex = (origIndex) => {
      let modifiedIndex = configs.get('removeBranding', 'boolean')
        ? origIndex.replace('<title>flexiWAN Management</title>',
          `<title>${escapeHtml(configs.get('companyName'))} Management</title>`)
        : origIndex;

      modifiedIndex = modifiedIndex.replace(
        SCRIPT_TAG_PATTERN,
        (fullMatch, attrs = '', body = '') => {
          // Try to match the old format first
          let m = body.match(/const __FLEXIWAN_SERVER_CONFIG__=({.*?});?/);

          // If not found, try the new window format
          if (!m || m.length === 0) {
            m = body.match(/window\.__FLEXIWAN_SERVER_CONFIG__\s*=\s*({.*?});?/);
          }

          const hasPlaceholder = PLACEHOLDER_NONCE_PATTERN.test(attrs);
          if ((!m || m.length === 0) && !hasPlaceholder) {
            return fullMatch;
          }

          // Fail closed: never render the inline script un-nonced.
          if (!hasValidNonce) {
            logger.error('Missing CSP nonce when serving index.html; omitting inline script');
            return '';
          }

          let updatedBody = body;
          if (m instanceof Array && m.length > 0) { // successful match
            try {
              const newConfig = JSON.parse(m[1]);
              if (!newConfig || typeof newConfig !== 'object' || Array.isArray(newConfig)) {
                throw new Error('Embedded server config is not a JSON object');
              }
              // Update default config with backend variables
              for (const c in clientConfig) {
                newConfig[c] = clientConfig[c];
              }
              const serialized = serialize(newConfig, { isJSON: true });

              // Replace with new format (window object)
              updatedBody = updatedBody.replace(
                m[0], () => 'window.__FLEXIWAN_SERVER_CONFIG__ = ' + serialized + ';'
              );
            } catch (e) {
              logger.warn('Failed to parse/replace server config:', { error: e.message });
            }
          }

          const updatedAttrs = NONCE_ATTR_PATTERN.test(attrs)
            ? attrs.replace(NONCE_ATTR_PATTERN, ` nonce="${cspNonce}"`)
            : `${attrs} nonce="${cspNonce}"`;
          return `<script${updatedAttrs}>${updatedBody}</script>`;
        }
      );

      return modifiedIndex;
    };

    const indexFile =
        fs.readFileSync(path.join(__dirname, configs.get('clientStaticDir'), 'index.html'));
    const transformedIndex = transformIndex(indexFile.toString());
    res.setHeader('Cache-Control', 'no-store');
    res.send(transformedIndex);
  }

  addErrorHandler () {
    // "catchall" handler, for any request that doesn't match one above, send back index.html file.
    this.app.get('*', (req, res, next) => {
      logger.info('Route not found', { req: req });
      this.sendIndexFile(req, res);
    });

    // catch 404 and forward to error handler
    this.app.use(function (req, res, next) {
      next(createError(404));
    });

    // Request error logger - must be defined after all routers
    // Set log severity on the request to log errors only for 5xx status codes.
    this.app.use((err, req, res, next) => {
      req.logSeverity = err.status || 500;
      next(err);
    });
    // Log client (4xx) errors to a separate file for easier debugging
    this.app.use((err, req, res, next) => {
      try {
        if (err && err.status && err.status >= 400 && err.status < 500) {
          const clientErrLog = {
            timestamp: new Date().toISOString(),
            status: err.status,
            message: err.message || err.error || '',
            method: req.method,
            url: redactLoggedUrl(req.originalUrl || req.url),
            user: req.userId || (req.user && req.user.email) || '',
            query: redact(req.query || {}),
            body: redact(req.body || {})
          };
          const logPath = path.join(path.dirname(configs.get('logFilePath')), 'client-errors.log');
          require('fs').appendFileSync(logPath, JSON.stringify(clientErrLog) + '\n');
        }
      } catch (e) {
        // Swallow logging errors to avoid interfering with response
        console.error('Failed to write client error log', e.message);
      }
      next(err);
    });
    this.app.use(errLogger);

    /**
     * suppressed eslint rule: The next variable is required here, even though it's not used.
     *
     ** */
    // eslint-disable-next-line no-unused-vars
    this.app.use((error, req, res, next) => {
      const errorResponse = error.error || error.message || error.errors || 'Unknown error';
      res.status(error.status || 500);
      res.type('json');
      res.json({
        error: errorResponse,
        ...(error.errorCode ? { code: error.errorCode } : {})
      });
    });
  }

  /**
   * Event listener for HTTP/HTTPS server "error" event.
   */
  onError (port) {
    return (error) => {
      if (this.workerCapabilityLifecycle) {
        this.workerCapabilityLifecycle.beginDraining();
      }
      Promise.resolve(this.stopOutboxRelayWorker()).catch(() => {});
      if (error.syscall !== 'listen') {
        throw error;
      }

      const bind = 'Port ' + port;

      // handle specific listen errors with friendly messages
      /* eslint-disable no-unreachable */
      switch (error.code) {
        case 'EACCES':
          console.error(bind + ' requires elevated privileges');
          process.exit(1);
          break;
        case 'EADDRINUSE':
          console.error(bind + ' is already in use');
          process.exit(1);
          break;
        default:
          throw error;
      }
    };
  }

  /**
  * Event listener for HTTP server "listening" event.
  */
  onListening (server) {
    return function () {
      const addr = server.address();
      const bind = typeof addr === 'string' ? 'pipe ' + addr : 'port ' + addr.port;
      console.debug('Listening on ' + bind);
    };
  }

  startPeriodicTasks () {
    // Start periodic device/system tasks only after startup compatibility succeeds.
    deviceStatus.start();
    deviceQueues.start();
    deviceSwVersion.start();
    deviceSwUpgrade.start();
    notifyUsers.start();
    appRules.start();
    applications.start();
    statusesInDb.start();
    releasePendingTunnels.start();
    tunnelSelfHealing.start();
    componentReleasePoller.start();
  }

  isWorkerCapabilityLifecycleEnabled () {
    return configs.get('brokerCutoverGuardEnabled', 'boolean') === true;
  }

  async startWorkerCapabilityLifecycle () {
    if (!this.isWorkerCapabilityLifecycleEnabled()) {
      return null;
    }

    if (
      this.workerCapabilityLifecycle &&
      !this.workerCapabilityLifecycle.stopping &&
      !this.workerCapabilityLifecycle.stopped
    ) {
      return this.workerCapabilityLifecycle;
    }

    if (activeWorkerCapabilityEntry && activeWorkerCapabilityEntry.owner !== this) {
      const priorOwner = activeWorkerCapabilityEntry.owner;
      const priorLifecycle = activeWorkerCapabilityEntry.lifecycle;
      priorOwner.workerCapabilitySuperseded = true;
      priorLifecycle.beginDraining();
      priorOwner.workerCapabilityLifecycle = null;
      activeWorkerCapabilityEntry = null;
    }

    const { WorkerCapabilityLifecycle } = require('./broker/workerCapabilityLifecycle');
    const lifecycle = new WorkerCapabilityLifecycle({
      configs,
      logger
    });

    const started = await lifecycle.start();
    if (!started) {
      return null;
    }

    this.workerCapabilityLifecycle = lifecycle;
    this.workerCapabilitySuperseded = false;
    this.workerCapabilityStopResult = null;
    activeWorkerCapabilityEntry = { owner: this, lifecycle };
    logger.info(
      'DispatchWorkerCapability registered and heartbeat started after baseline compatibility',
      { params: { workerId: lifecycle.workerId } }
    );
    return lifecycle;
  }

  stopWorkerCapabilityLifecycle ({
    relayDrained = false,
    queuesDrained = false,
    drainTimeoutMs,
    reason = 'graceful_shutdown'
  } = {}) {
    if (this.workerCapabilityStopPromise) {
      return this.workerCapabilityStopPromise;
    }
    if (this.workerCapabilityStopResult) {
      return Promise.resolve(this.workerCapabilityStopResult);
    }
    const lifecycle = this.workerCapabilityLifecycle;
    if (!lifecycle || this.workerCapabilitySuperseded) {
      return Promise.resolve({
        active: false,
        transitionedToStopped: false,
        status: this.workerCapabilitySuperseded ? 'superseded' : 'unregistered',
        requiresOperatorReview: false
      });
    }

    const stopOpts = {
      relayDrained,
      queuesDrained,
      reason
    };
    if (drainTimeoutMs !== undefined) {
      stopOpts.drainTimeoutMs = drainTimeoutMs;
    }

    const stopPromise = Promise.resolve(lifecycle.stop(stopOpts)).then((result) => {
      this.workerCapabilityStopResult = result;
      if (this.workerCapabilityLifecycle === lifecycle) {
        this.workerCapabilityLifecycle = null;
      }
      if (activeWorkerCapabilityEntry && activeWorkerCapabilityEntry.lifecycle === lifecycle) {
        activeWorkerCapabilityEntry = null;
      }
      return result;
    }).finally(() => {
      if (this.workerCapabilityStopPromise === stopPromise) {
        this.workerCapabilityStopPromise = null;
      }
    });

    this.workerCapabilityStopPromise = stopPromise;
    return stopPromise;
  }

  isOutboxRelayStartupEnabled () {
    return (
      configs.get('brokerCutoverGuardEnabled', 'boolean') === true &&
      configs.get('brokerOutboxRelayEnabled', 'boolean') === true &&
      configs.get('brokerPreDispatchFenceEnabled', 'boolean') === true
    );
  }

  startOutboxRelayWorker () {
    if (!this.isOutboxRelayStartupEnabled()) {
      return null;
    }

    const { OutboxRelayWorker, isOutboxRelayEnabled } = require('./broker/outboxRelay');
    if (!isOutboxRelayEnabled(configs)) {
      return null;
    }

    if (this.outboxRelayWorker && !this.outboxRelayStopped) {
      return this.outboxRelayWorker;
    }

    if (activeOutboxRelayEntry && activeOutboxRelayEntry.owner !== this) {
      Promise.resolve(activeOutboxRelayEntry.owner.stopOutboxRelayWorker()).catch(() => {});
    }

    const preDispatchFence = require('./broker/preDispatchFence');
    const outboxStore = preDispatchFence.getOutboxStore();
    const brokerDeviceQueue = require('./utils/deviceQueue')(
      configs.get('kuePrefix'),
      configs.get('redisUrl')
    );

    const intervalMs = configs.get('brokerOutboxRelayIntervalMs', 'number');
    const relayLeaseMs = configs.get('brokerOutboxRelayLeaseMs', 'number');
    const batchSize = configs.get('brokerOutboxRelayBatchSize', 'number');

    const cutoverGuard = require('./broker/cutoverGuard');
    const worker = new OutboxRelayWorker({
      configs,
      store: outboxStore,
      queue: brokerDeviceQueue,
      intervalMs,
      relayLeaseMs,
      batchSize,
      healthGate: ({ operation } = {}) => cutoverGuard.assertWorkerHeartbeatHealthy({
        configs,
        operation: operation || 'outbox relay'
      }),
      logger
    });

    let started = false;
    try {
      started = worker.start();
    } catch (err) {
      if (worker.handle !== null) {
        try {
          Promise.resolve(worker.stop()).catch(() => {});
        } catch (_stopErr) {}
      }
      throw err;
    }

    if (!started) {
      return null;
    }

    this.outboxRelayWorker = worker;
    this.outboxRelayStopped = false;
    activeOutboxRelayEntry = { owner: this, worker };
    logger.info('OutboxRelayWorker started after durable startup compatibility check');
    return worker;
  }

  stopOutboxRelayWorker ({ drainTimeoutMs } = {}) {
    if (this.outboxRelayStopPromise) {
      return this.outboxRelayStopPromise;
    }
    const worker = this.outboxRelayWorker;
    if (!worker || this.outboxRelayStopped) {
      return Promise.resolve({
        stopped: true,
        drained: true,
        timedOut: false,
        hadInFlight: false,
        inFlight: false
      });
    }

    const stopOptions = drainTimeoutMs !== undefined ? { drainTimeoutMs } : undefined;
    const stopPromise = Promise.resolve(worker.stop(stopOptions)).then((rawResult) => {
      const result = rawResult && typeof rawResult === 'object'
        ? rawResult
        : {
            stopped: true,
            drained: true,
            timedOut: false,
            hadInFlight: false,
            inFlight: false
          };

      if (result.stopped) {
        this.outboxRelayStopped = true;
        if (this.outboxRelayWorker === worker) {
          this.outboxRelayWorker = null;
        }
        if (activeOutboxRelayEntry && activeOutboxRelayEntry.worker === worker) {
          activeOutboxRelayEntry = null;
        }
        logger.info('OutboxRelayWorker stopped');
      } else {
        this.outboxRelayStopped = false;
        logger.warn(
          'OutboxRelayWorker drain timed out with cycle still in flight; ' +
          'not marking stopped and preserving leased state for safe recovery',
          { params: { drainTimeoutMs: stopOptions ? stopOptions.drainTimeoutMs : undefined } }
        );
        if (worker.inFlightCycle && typeof worker.inFlightCycle.then === 'function') {
          worker.inFlightCycle.then(() => {
            if (typeof worker.isStopped === 'function' && worker.isStopped()) {
              this.outboxRelayStopped = true;
              if (this.outboxRelayWorker === worker) {
                this.outboxRelayWorker = null;
              }
              if (activeOutboxRelayEntry && activeOutboxRelayEntry.worker === worker) {
                activeOutboxRelayEntry = null;
              }
              logger.info('OutboxRelayWorker late in-flight cycle settled; worker now stopped');
            }
          }).catch(() => {});
        }
      }
      return result;
    }).finally(() => {
      if (this.outboxRelayStopPromise === stopPromise) {
        this.outboxRelayStopPromise = null;
      }
    });

    this.outboxRelayStopPromise = stopPromise;
    return stopPromise;
  }

  async launch () {
    if (this.closed) {
      return;
    }
    this.addErrorHandler();

    // Always load durable cutover state and validate startup compatibility before
    // starting outbox relay, periodic tasks, role selectors, broker callbacks,
    // or network listeners, even when local guard flag is OFF. Fail closed on any
    // compatibility or DB error.
    await broker.validateStartupCompatibility();
    if (this.closed) {
      return;
    }

    let httpCreated = false;
    let httpsCreated = false;
    let wssCreated = false;
    try {
      // Register DispatchWorkerCapability and start monotonic heartbeat strictly AFTER durable
      // baseline compatibility succeeds and strictly BEFORE outbox relay, periodic tasks,
      // broker admission, or network listeners — ONLY when explicit cutover guard is enabled.
      await this.startWorkerCapabilityLifecycle();
      if (this.closed) {
        await this.stopWorkerCapabilityLifecycle({
          relayDrained: true,
          queuesDrained: true,
          reason: 'startup_aborted_closed'
        });
        return;
      }

      // Start Phase 4 OutboxRelayWorker strictly AFTER durable startup compatibility and
      // worker capability registration succeed, and strictly BEFORE broker device queue
      // admission or network listeners, ONLY when explicit cutover guard, pre-dispatch fence,
      // and outbox relay flags are enabled.
      this.startOutboxRelayWorker();

      this.server = http.createServer(this.app);
      httpCreated = true;

      this.options = {
        key: fs.readFileSync(path.join(__dirname, 'bin', configs.get('httpsCertKey'))),
        cert: fs.readFileSync(path.join(__dirname, 'bin', configs.get('httpsCert')))
      };
      this.secureServer = https.createServer(this.options, this.app);
      httpsCreated = true;

      // setup wss here
      this.wss = new WebSocket.Server({
        server: configs.get('shouldRedirectHttps', 'boolean') ? this.secureServer : this.server,
        verifyClient: connections.verifyDevice
      });
      wssCreated = true;

      // Initialize websocket traffic handler role selector and start periodic jobs
      // strictly after unconditional durable cutover compatibility passes.
      roleSelector.initializeSelector('websocketHandler');
      this.startPeriodicTasks();

      if (typeof broker.markAcceptingJobs === 'function') {
        broker.markAcceptingJobs();
      }
      connections.registerConnectCallback('broker', broker.deviceConnectionOpened);
      connections.registerCloseCallback('broker', broker.deviceConnectionClosed);
      this.brokerCallbacksRegistered = true;
      activeBrokerOwner = this;
      connections.registerCloseCallback('deviceStatus', deviceStatus.deviceConnectionClosed);

      this.wss.on('connection', connections.createConnection);
      logger.info('WebSocket server initialized on port ' + this.securePort);

      this.server.listen(this.port, configs.get('listenHost') || undefined, () => {
        console.log('HTTP server listening on port', { params: { port: this.port } });
      });
      this.server.on('error', this.onError(this.port));
      this.server.on('listening', this.onListening(this.server));

      this.secureServer.listen(this.securePort, configs.get('listenHost') || undefined, () => {
        console.log('HTTPS server listening on port', { params: { port: this.securePort } });
      });
      this.secureServer.on('error', this.onError(this.securePort));
      this.secureServer.on('listening', this.onListening(this.secureServer));
    } catch (error) {
      if (this.workerCapabilityLifecycle) {
        this.workerCapabilityLifecycle.beginDraining();
      }
      const relayStopResult = await this.stopOutboxRelayWorker();
      let queueDrainResult = {
        drained: true,
        timedOut: false,
        hadInFlight: false,
        inFlightJobs: 0,
        queueShutdownError: null
      };
      if (
        this.brokerCallbacksRegistered &&
        activeBrokerOwner === this &&
        typeof broker.drainQueues === 'function'
      ) {
        queueDrainResult = await broker.drainQueues({ drainTimeoutMs: 5000 });
        activeBrokerOwner = null;
      }
      await this.stopWorkerCapabilityLifecycle({
        relayDrained: Boolean(
          relayStopResult && relayStopResult.stopped === true && relayStopResult.drained === true
        ),
        queuesDrained: Boolean(
          queueDrainResult &&
          queueDrainResult.drained === true &&
          queueDrainResult.timedOut !== true
        ),
        reason: 'startup_rollback'
      }).catch(() => {});
      if (wssCreated && this.wss && typeof this.wss.close === 'function') {
        try {
          this.wss.close();
        } catch (_closeErr) {}
        this.wss = undefined;
      }
      if (httpCreated && this.server && typeof this.server.close === 'function') {
        try {
          this.server.close();
        } catch (_closeErr) {}
        this.server = undefined;
      }
      if (httpsCreated && this.secureServer && typeof this.secureServer.close === 'function') {
        try {
          this.secureServer.close();
        } catch (_closeErr) {}
        this.secureServer = undefined;
      }
      console.log('Express server lunch error', { params: { message: error.message } });
      throw error;
    }
  }

  async close ({ drainTimeoutMs } = {}) {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closed = true;
    const runClose = async () => {
      const effectiveDrainTimeoutMs = drainTimeoutMs !== undefined ? drainTimeoutMs : 10000;
      const drainDeadline = Date.now() + effectiveDrainTimeoutMs;

      // Stop scheduling new heartbeats and block new broker work immediately,
      // WITHOUT marking capability stopped until relay and queues fully drain.
      if (this.workerCapabilityLifecycle) {
        this.workerCapabilityLifecycle.beginDraining();
      }

      const relayStopResult = await this.stopOutboxRelayWorker(
        drainTimeoutMs !== undefined ? { drainTimeoutMs } : undefined
      );

      let queueDrainResult = {
        drained: true,
        timedOut: false,
        hadInFlight: false,
        inFlightJobs: 0,
        queueShutdownError: null
      };
      if (
        this.brokerCallbacksRegistered &&
        activeBrokerOwner === this &&
        typeof broker.drainQueues === 'function'
      ) {
        const remainingForQueues = Math.max(0, drainDeadline - Date.now());
        queueDrainResult = await broker.drainQueues({ drainTimeoutMs: remainingForQueues });
        activeBrokerOwner = null;
      }

      const wss = this.wss;
      this.wss = undefined;
      if (wss !== undefined && typeof wss.close === 'function') {
        await wss.close();
      }
      const server = this.server;
      this.server = undefined;
      if (server !== undefined) {
        await server.close();
        console.log(`HTTP Server on port ${this.port} shut down`);
      }
      const secureServer = this.secureServer;
      this.secureServer = undefined;
      if (secureServer !== undefined) {
        await secureServer.close();
        console.log(`HTTPS Server on port ${this.securePort} shut down`);
      }

      const relayDrained = Boolean(
        relayStopResult && relayStopResult.stopped === true && relayStopResult.drained === true
      );
      const queuesDrained = Boolean(
        queueDrainResult && queueDrainResult.drained === true && queueDrainResult.timedOut !== true
      );
      const remainingForStop = Math.max(0, drainDeadline - Date.now());
      const capabilityStopResult = await this.stopWorkerCapabilityLifecycle({
        relayDrained,
        queuesDrained,
        drainTimeoutMs: remainingForStop,
        reason: 'graceful_shutdown'
      });

      return {
        closed: true,
        relayStopResult,
        queueDrainResult,
        capabilityStopResult
      };
    };
    this.closePromise = runClose();
    return this.closePromise;
  }
}

module.exports = ExpressServer;
