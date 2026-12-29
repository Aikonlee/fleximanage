// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com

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

/****************************************************************************
 * This module specifies the server configuration for different environments
 * The server uses the default configuration
 * The default configuration is overridden by running with the environment
 * variable in npm:  npm start <environment>
 ****************************************************************************/
/* eslint-disable max-len */
const os = require('os');
const hostname = os.hostname();
const configEnv = {
  // This is the default configuration, override by the following sections
  default: {
    // URL of the rest server (must match agentBroker format without https:// prefix)
    restServerUrl: (process.env.REST_SERVER_URL || 'manage.miwide.com:443').split(','),
    // Default agent broker the device tries to create connection for
    // The broker is sent to the device when it registers.
    // It's possible to use multiple brokers in case of multiple domains, in that case
    // the system will use the last broker that matches the domain used in the token or the first broker if not found
    agentBroker: (process.env.AGENT_BROKER_URL || 'manage.miwide.com:443').split(','),
    // URL of the UI server
    uiServerUrl: (process.env.UI_SERVER_URL || 'https://manage.miwide.com').split(','),
    // Key used for users tokens, override default with environment variable USER_SECRET_KEY
    userTokenSecretKey: process.env.USER_SECRET_KEY || 'CHANGE_ME_IN_PRODUCTION',
    // Whether to validate open API response. True for testing and dev, False for production,
    // to remove unneeded fields from the response, use validateOpenAPIResponse = { removeAdditional: 'failing' }
    validateOpenAPIResponse: true,
    // Whether to validate open API request, now False for all.
    // Not described in schema fields will be removed if true,
    validateOpenAPIRequest: false,
    // Number of REST requests allowed in 5 min per IP address, more requests will be rate limited
    userIpReqRateLimit: 300,
    // Unread notification email period (in msec), a mail is sent once a period
    unreadNotificationPeriod: 86400000,
    // Max.number of unread notifications included into periodic email
    unreadNotificationsMaxSent: 50,
    // The duration of the user JWT token in seconds
    userTokenExpiration: 300,
    // The duration of the user refresh token in seconds
    userRefreshTokenExpiration: 604800,
    // The time to wait for job response before declaring the job as timeout
    jobTimeout: 180000,
    jobTaskTimeouts: {
      'add-app-install': 600000,
      'remove-app-install': 600000
    },
    // The time to wait for deviceSendMessage response before declaring the req as timeout
    directMessageTimeout: 15000,
    // Period to send get-device-stats message to all connected devices, in msec
    statsPollPeriod: 30000,
    // The time to wait processing of the get-device-stats message until the next will be sent, in msec
    statsTimeout: 120000,
    // The time to retain jobs until deleted from the database, in msec
    jobRetainTimeout: 604800000,
    // Key used for device tokens, override default with environment variable DEVICE_SECRET_KEY
    deviceTokenSecretKey: process.env.DEVICE_SECRET_KEY || 'CHANGE_ME_IN_PRODUCTION',
    // Key used to validate google captcha token, generated at https://www.google.com/u/1/recaptcha/admin/create
    // Default value is not set, which only validate the client side captcha
    captchaKey: '',
    // Disable only explicitly in a controlled development/test environment.
    captchaEnforced: true,
    // Mongo main database
    mongoUrl: process.env.MONGO_URL || `mongodb://${hostname}:27017,${hostname}:27018,${hostname}:27019/flexiwan?replicaSet=rs`,
    // Mongo analytics database
    mongoAnalyticsUrl: process.env.MONGO_ANALYTICS_URL || `mongodb://${hostname}:27017,${hostname}:27018,${hostname}:27019/flexiwanAnalytics?replicaSet=rs`,
    // Mongo Billing database
    mongoBillingUrl: process.env.MONGO_BILLING_URL || `mongodb://${hostname}:27017,${hostname}:27018,${hostname}:27019/flexibilling?replicaSet=rs`,
    // Mongo VPN database
    mongoVpnUrl: process.env.MONGO_VPN_URL || `mongodb://${hostname}:27017,${hostname}:27018,${hostname}:27019/flexivpn?replicaSet=rs`,
    // Billing Redirect OK page url
    billingRedirectOkUrl: process.env.BILLING_REDIRECT_OK_URL || 'https://manage.miwide.com/ok.html',
    // Biling config site - this is used as the billing site name in ChargeBee
    billingConfigSite: 'flexiwan-test',
    // ChargeBee default plan for a new customer
    billingDefaultPlan: 'enterprise-standard',
    // Wheter to enable billing
    useFlexiBilling: false,
    // API key for ChargeBee Billing config site. Not used when useFlexiBilling is false
    billingApiKey: '',
    // Use flexibilling charger scheduler to close invoices automatically
    // when set to "false", invoices should be closed manually
    useBillingCharger: false,
    // Use automatic charges collection
    autoCollectionCharges: 'off', // "on" or "off"
    // Redis host and port, override default with environment variable REDIS_URL
    // If 'requirepass' enabled in redis configuration use 'redis://authpass@host:port'
    redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
    // Redis connectivity options
    redisTotalRetryTime: 1000 * 60 * 60,
    redisTotalAttempts: 10,
    // Kue prefix
    kuePrefix: 'deviceq',
    // devices info channel name, devices will publish statuses to this common channel
    devInfoChannelName: 'fw-dev-info',
    // devices channel prefix, will be used for unique channel name of every device
    deviceChannelPrefix: 'fw-dev',
    // host channel prefix, will be used for unique channel name of every host
    hostChannelPrefix: 'fw-host',
    // unique sequence key with expiration time will be set for every socket message
    // to store the hostId which will proceed the response
    sequencePrefix: 'fw-seq',
    sequenceExpireTime: 300,
    // unique device key, will be set on connect and updated on web-socket pong response
    // the device will be considered as disconnected on expiration of this key
    connectDevicePrefix: 'fw-conn',
    connectExpireTime: 300,
    // HTTP port of the node server. On production we usually forward port 80 to this port using:
    // sudo iptables -t nat -A PREROUTING -i eth0 -p tcp --dport 80 -j REDIRECT --to-port 3000
    httpPort: parseInt(process.env.HTTP_PORT || '3000', 10),
    listenHost: '127.0.0.1',
    // HTTPS port of the node server. On production we usually forward port 443 to this port using:
    // sudo iptables -t nat -A PREROUTING -i eth0 -p tcp --dport 443 -j REDIRECT --to-port 3443
    httpsPort: parseInt(process.env.HTTPS_PORT || '3443', 10),
    // This port is used when redirecting the client
    // In production it can be set
    redirectHttpsPort: parseInt(process.env.REDIRECT_HTTPS_PORT || '3443', 10),
    // Should we redirect to https, should be set to false if running behind a secure proxy such as CloudFlare
    shouldRedirectHttps: true,
    // Certificate key location, under bin directory
    // On production if the key located in the Let's encrypt directory, it's possible to link to it using:
    // sudo ln -s /etc/letsencrypt/live/app.flexiwan.com/privkey.pem ~/FlexiWanSite/bin/cert.app.flexiwan.com/domain.key
    httpsCertKey: process.env.HTTPS_CERT_KEY || '/cert.manage.miwide.com/domain.key',
    // Certificate location, under bin directory
    // On production if the key located in the Let's encrypt directory, it's possible to link to it using:
    // sudo ln -s /etc/letsencrypt/live/app.flexiwan.com/fullchain.pem ~/FlexiWanSite/bin/cert.app.flexiwan.com/certificate.pem
    httpsCert: process.env.HTTPS_CERT || '/cert.manage.miwide.com/certificate.pem',
    // Whitelist of allowed domains for CORS checks
    corsWhiteList: (process.env.CORS_WHITELIST || 'http://manage.miwide.com:3000,https://manage.miwide.com,http://localhost:3000,https://localhost:3443,http://0.0.0.0:3000,https://0.0.0.0:3443').split(',').map(url => url.trim()),
    // Client static root directory
    clientStaticDir: '../frontend/build',
    // Mgmt-Agent protocol version
    agentApiVersion: '6.0.0',
    // Mgmt log files
    logFilePath: process.env.LOG_FILE_PATH || './logs/app.log',
    reqLogFilePath: process.env.REQ_LOG_FILE_PATH || './logs/req.log',
    // Logging default level
    logLevel: process.env.LOG_LEVEL || 'verbose',
    // Mailer provider: 'smtp' (default, direct SMTP via nodemailer) or 'wecom'
    // (WeCom/企业微信 Exmail HTTP API, see https://developer.work.weixin.qq.com/document/path/97445)
    mailerProvider: process.env.MAILER_PROVIDER || 'smtp',
    // Hostname of SMTP server - for sending mails (mailerProvider = 'smtp')
    // Ignored when mailerService is set
    mailerHost: process.env.MAILER_HOST || '127.0.0.1',
    // Port of SMTP server. Ignored when mailerService is set
    mailerPort: parseInt(process.env.MAILER_PORT || '25', 10),
    // Nodemailer well-known service shorthand, e.g. 'gmail' - when set, this replaces
    // mailerHost/mailerPort with nodemailer's built-in host/port/secure settings for
    // that provider (https://nodemailer.com/smtp/well-known/)
    mailerService: process.env.MAILER_SERVICE || '',
    // SMTP auth credentials. Required by providers that don't allow anonymous relay
    // (e.g. Gmail). For Gmail: enable 2-Step Verification on the account, then create
    // an "App Password" at https://myaccount.google.com/apppasswords and use it here -
    // never the account's normal login password.
    mailerUser: process.env.MAILER_USER || '',
    mailerPassword: process.env.MAILER_PASSWORD || '',
    // Bypass mailer certificate validation
    mailerBypassCert: process.env.MAILER_BYPASS_CERT === 'true',
    // From address used when sending emails
    mailerFromAddress: process.env.MAILER_FROM_ADDRESS || 'noreply@miwide.com',
    // Mail envelop from address
    mailerEnvelopeFromAddress: process.env.MAILER_ENVELOPE_FROM_ADDRESS || 'miwide <noreply@miwide.com>',
    // WeCom (企业微信) self-built app credentials, required when mailerProvider = 'wecom'
    // The app's public server IP must be added to the app's trusted IP list in the WeCom admin console
    wecomCorpId: process.env.WECOM_CORPID || '',
    wecomCorpSecret: process.env.WECOM_CORPSECRET || '',
    wecomAgentId: process.env.WECOM_AGENTID || '',
    // Allow users registration, otherwise by invitation only
    allowUsersRegistration: true,
    // Software version query link
    SwRepositoryUrl: 'https://deb.opensource-opennetworking.org/info/flexiwan-router/latest',
    // Software version update email link. ${version} is replaced in run time
    // eslint-disable-next-line no-template-curly-in-string
    SwVersionUpdateUrl: 'https://sandbox.flexiwan.com/Templates/notification_email_${version}.json',
    // Web hooks add user URL, used to send for new uses, '' to bypass hook
    webHookAddUserUrl: process.env.WEB_HOOK_ADD_USER_URL || '',
    // Web hooks add user secret, send in addition to the message for filtering
    webHookAddUserSecret: process.env.WEB_HOOK_ADD_USER_SECRET || '',
    // Web hooks register device URL, used to send for new registered devices, '' to bypass hook
    webHookRegisterDeviceUrl: process.env.WEB_HOOK_REGISTER_DEVICE_URL || '',
    // Web hooks register device secret, send in addition to the message for filtering
    webHookRegisterDeviceSecret: process.env.WEB_HOOK_REGISTER_DEVICE_SECRET || '',
    // Global app identification rules file location
    appRulesUrl: 'https://sandbox.flexiwan.com/Protocols/app-rules.json',
    // Global applications file locations
    applicationsUrl: 'https://sandbox.flexiwan.com/Templates/applications.json',
    // Default port for tunnels
    tunnelPort: '4789',
    // If to allow manager role to delete organizations, devices, tokens, tunnels, appIdentifications,
    //  users, path labels, policies. Default = true
    allowManagerToDel: true,
    // How much time to keep stats in the analytics statistics database. 7200 is two hours, 172800 is two days
    // It requires to re-index the analytics database whenever this is changed
    // Re-index for TTL can be done on the fly. Use the following example:
    // db.devicestats.getIndexes()
    // db.runCommand({collMod:'devicestats', index:{name: "createdAt_1",expireAfterSeconds:7200}})
    analyticsStatsKeepTime: 7200,
    // Time interval to keep data in the analytics statistics database
    // This value is for storing in the database, it's not impacting the interval presented in the UI
    analyticsUpdateTime: 300,
    // Do not allow organization LAN subnet overlaps for running devices flag. Default = true
    forbidLanSubnetOverlaps: true,
    // Expiration period in days for generated IKEv2 keys on the devices. Default = 360 days
    ikev2ExpireDays: 360,
    // Number of days before expiration to renew IKEv2 keys. Default = 30 days
    ikev2RenewBeforeExpireDays: 30,
    // IKEv2 phase 2 lifetime parameter in seconds.
    ikev2Lifetime: 3600,
    // IKEv2 phase 1 lifetime parameter in seconds
    ikev2LifetimePhase1: 28800,
    // IKEv2 PFS enabled or not
    ikev2Pfs: true,
    // Reconfig block time in seconds.
    reconfigErrorBlockTime: 60 * 60, // one hour
    // Public IP/Port block time in seconds.
    publicAddrBlockTime: 60 * 60, // one hour
    // Tunnel MTU in bytes. Now provisioned globally per server. Specify number to set specific MTU.
    // Use 0 to set the MTU based on the WAN interface MTU - tunnel header size
    globalTunnelMtu: 1500,
    // Default tunnel ospf cost, this value will be used if no value specified in the advanced tunnel config
    defaultTunnelOspfCost: 100,
    // TCP clamping header size, this value will be reduced from the MTU when calculating the mss clamping size
    tcpClampingHeaderSize: 40,
    // flexiVpn server portal url
    flexiVpnServer: (process.env.FLEXIVPN_SERVER_URL || 'https://localvpn.miwide.com:4443').split(',').map(url => url.trim()),
    // After successful vpn client authentication, the OpenVPN server will generate tmp token valid for the below number of seconds.
    // On the following renegotiations, the OpenVPN client will pass this token instead of the users password
    vpnTmpTokenTime: 43200,
    // Ticketing system username
    ticketingSystemUsername: process.env.TICKETING_SYSTEM_USERNAME || '',
    // Ticketing system token
    ticketingSystemToken: process.env.TICKETING_SYSTEM_TOKEN || '',
    // Ticketing system url
    ticketingSystemUrl: process.env.TICKETING_SYSTEM_URL || '',
    // Ticketing system account ID to view
    ticketingSystemAccountId: process.env.TICKETING_SYSTEM_ACCOUNT_ID || '',
    // IP mask for tunnel Range
    tunnelRangeMask: '16',
    // Email alerts rate limit in minutes
    emailRateLimitPerDevice: 60,
    // Device disconnection time before triggering an alert in milliseconds (1 minute)
    deviceDisconnectionAlertTimeout: 60000,
    // Notification cool down period (3600000ms = 1 hour).
    // Aggregates similar event counts to minimize repetitive notifications within this time frame.
    notificationCoolDownPeriod: 3600000,
    /****************************************************/
    /*         Client Fields                            */
    /****************************************************/
    // Name of the company, is used in email templates
    companyName: 'flexiWAN',
    // URL that appears in contact us link in the UI,
    contactUsUrl: 'mailto:yourfriends@flexiwan.com',
    // Repository setup URL
    agentRepositoryUrl: 'https://deb.flexiwan.com/setup',
    // Cloudflare Turnstile public site key, configured for this deployment.
    captchaSiteKey: '',
    // HTML content of the UI about page
    aboutContent: '',
    // UI URL for feedback
    feedbackUrl: '',
    // If to show device limit alert banner
    showDeviceLimitAlert: false,
    // Whether to remove branding, e.g. powered by...
    removeBranding: false,
    // URL for account qualification
    qualifiedAccountsURL: 'https://www.flexiwan.com',
    // VPN portal URL
    vpnBaseUrl: ['https://localvpn.flexiwan.com:8000'],
    // Post registration redirect URL
    registerRedirectUrl: '',
    // GTM tag in the format of GTM-XXXXXXX
    gtmTag: '',
    // Config sent to client to save JWT token in SessionStorage (if true) or LocalStorage (if false)
    jwtInSessionStorage: false,
    // Guarded tunnel self-healing controller. Disabled by default.
    tunnelSelfHealing: false,
    tunnelSelfHealingInterval: 60000,
    tunnelSelfHealingFailureThreshold: 3,
    tunnelSelfHealingCooldown: 300000,
    tunnelSelfHealingMaxAttempts: 2,
    tunnelSelfHealingAllowAgentRestart: false,
    tunnelSelfHealingAllowlist: '',
    // Phase 1 broker pre-dispatch fence (Mongo authoritative opId/revision CAS + metadata-only Kue
    // payloads). Strictly OFF by default until subsequent phases complete acceptance gates.
    brokerPreDispatchFenceEnabled: process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED === 'true',
    netflowEnabled: process.env.NETFLOW_ENABLED === 'true',
    netflowReconcilePeriod: parseInt(process.env.NETFLOW_RECONCILE_PERIOD || '60000', 10),
    vrfReconcilePeriod: parseInt(process.env.VRF_RECONCILE_PERIOD || '60000', 10),
    appDiversionReconcilePeriod: parseInt(process.env.APP_DIVERSION_RECONCILE_PERIOD || '60000', 10),
    networkAnalyticsEnabled: process.env.NETWORK_ANALYTICS_ENABLED === 'true',
    linuxAppDiversionEnabled: process.env.LINUX_APP_DIVERSION_ENABLED === 'true',
    vrfEnabled: process.env.VRF_ENABLED === 'true',
    vrfCursorSecret: process.env.VRF_CURSOR_SECRET || process.env.USER_SECRET_KEY || 'CHANGE_ME_IN_PRODUCTION',
    appDiversionCursorSecret: process.env.LINUX_APP_DIVERSION_CURSOR_SECRET ||
      process.env.USER_SECRET_KEY || 'CHANGE_ME_IN_PRODUCTION',
    networkAnalyticsCursorSecret: process.env.NETWORK_ANALYTICS_CURSOR_SECRET || process.env.USER_SECRET_KEY || 'CHANGE_ME_IN_PRODUCTION',
    netflowRetentionDays: Number(process.env.NETFLOW_RETENTION_DAYS ?? 7),
    netflowBindingsFile: process.env.NETFLOW_BINDINGS_FILE || null,
    // Phase 2 durable outbox relay & expired-lease recovery worker. Strictly OFF by default;
    // requires both brokerPreDispatchFenceEnabled and brokerOutboxRelayEnabled to be true.
    brokerOutboxRelayEnabled: process.env.BROKER_OUTBOX_RELAY_ENABLED === 'true',
    brokerOutboxRelayIntervalMs: parseInt(process.env.BROKER_OUTBOX_RELAY_INTERVAL_MS || '5000', 10),
    brokerOutboxRelayLeaseMs: parseInt(process.env.BROKER_OUTBOX_RELAY_LEASE_MS || '30000', 10),
    brokerOutboxRelayBatchSize: parseInt(process.env.BROKER_OUTBOX_RELAY_BATCH_SIZE || '50', 10),
    // Cutover protocol Step 1 durable monotonic barrier guard for scoped tunnel endpoint
    // reprovision. Strictly OFF by default so legacy behavior remains unchanged until staged.
    brokerCutoverGuardEnabled: process.env.BROKER_CUTOVER_GUARD_ENABLED === 'true',
    // Phase 4 DispatchWorkerCapability heartbeat interval & fail-closed liveness timeout.
    // All capability registration, heartbeat, and stopped writes remain strictly gated behind
    // brokerCutoverGuardEnabled (default OFF).
    brokerWorkerHeartbeatIntervalMs: parseInt(process.env.BROKER_WORKER_HEARTBEAT_INTERVAL_MS || '10000', 10),
    brokerWorkerHeartbeatTimeoutMs: parseInt(process.env.BROKER_WORKER_HEARTBEAT_TIMEOUT_MS || '30000', 10),
    // Stage 2 durable MongoDB legacy replay journal for scoped tunnelEndpointReprovision
    // legacy broker jobs. Strictly OFF by default. HARD OPERATIONAL GATE: all old/non-journal
    // workers MUST be quiesced and the unique (deploymentNamespace, kueJobId) index MUST be
    // provisioned & verified (autoIndex is false) before enabling.
    brokerLegacyReplayJournalEnabled:
      process.env.BROKER_LEGACY_REPLAY_JOURNAL_ENABLED === 'true',
    brokerLegacyReplayRecoveryEnabled:
      process.env.BROKER_LEGACY_REPLAY_RECOVERY_ENABLED === 'true',
    // Optional explicit safe deployment namespace override for legacyReplayJournal keys;
    // when blank, derived from "<environment>:<kuePrefix>".
    brokerLegacyReplayJournalNamespace:
      process.env.BROKER_LEGACY_REPLAY_JOURNAL_NAMESPACE || ''
  },
  // Override for development environment, default environment if not specified
  development: {
    clientStaticDir: '../frontend/build',
    mailerBypassCert: true,
    SwRepositoryUrl: 'https://deb.opensource-opennetworking.org/info/flexiwan-router/latest-testing',
    userTokenExpiration: 604800,
    logLevel: 'debug',
    mailerPort: 1025
  },
  testing: {
    // Jest loads this module at import time. These are not production secrets.
    userTokenSecretKey: 'test-only-token-secret-key-32b!!',
    deviceTokenSecretKey: 'test-only-device-secret-key-32b!',
    // Mgmt-Agent protocol version for testing purposes
    agentApiVersion: '6.0.0',
    // Kue prefix
    kuePrefix: 'testq',
    logLevel: 'debug'
  },
  // Override for production environment
  production: {
    restServerUrl: ['https://app.flexiwan.com:443'],
    uiServerUrl: ['https://app.flexiwan.com:443'],
    shouldRedirectHttps: false,
    redirectHttpsPort: 443,
    agentBroker: ['manage.miwide.com:443'],
    validateOpenAPIResponse: false,
    clientStaticDir: '../frontend/build',
    // 'billingConfigSite': 'flexiwan-test',
    // 'billingDefaultPlan': 'enterprise',
    // 'useFlexiBilling': true,
    logFilePath: '/var/log/flexiwan/flexiwan.log',
    reqLogFilePath: '/var/log/flexiwan/flexiwanReq.log',
    billingRedirectOkUrl: 'https://app.flexiwan.com/ok.html',
    logLevel: 'info',
    logUserName: true,
    corsWhiteList: ['https://app.flexiwan.com:443', 'http://app.flexiwan.com:80'],
    vpnBaseUrl: ['https://vpn.flexiwan.com']
  },
  hosted: {
    // modify next params for hosted server
    restServerUrl: ['https://hosted.server.com:443'],
    uiServerUrl: ['https://hosted.server.com:443'],
    agentBroker: ['manage.miwide.com:443'],
    corsWhiteList: 'https://hosted.server.com:443, http://hosted.server.com:80',
    billingRedirectOkUrl: 'https://hosted.server.com/ok.html',
    shouldRedirectHttps: false,
    redirectHttpsPort: 443,
    validateOpenAPIResponse: false,
    clientStaticDir: '../frontend/build',
    billingConfigSite: 'flexiwan',
    billingDefaultPlan: 'enterprise',
    useFlexiBilling: true,
    logFilePath: '/var/log/flexiwan/flexiwan.log',
    reqLogFilePath: '/var/log/flexiwan/flexiwanReq.log',
    SwRepositoryUrl: 'https://deb.opensource-opennetworking.org/info/flexiwan-router/latest',
    logLevel: 'info',
    logUserName: true
  },
  // Override for manage environment for production
  manage: {
    restServerUrl: ['https://manage.flexiwan.com:443'],
    uiServerUrl: ['https://manage.flexiwan.com:443'],
    shouldRedirectHttps: false,
    redirectHttpsPort: 443,
    kuePrefix: 'mngdeviceq',
    agentBroker: ['manage.miwide.com:443'],
    validateOpenAPIResponse: false,
    clientStaticDir: '../frontend/build',
    logFilePath: '/var/log/flexiwan/flexiwan.log',
    reqLogFilePath: '/var/log/flexiwan/flexiwanReq.log',
    billingConfigSite: 'flexiwan',
    billingDefaultPlan: 'enterprise',
    useFlexiBilling: true,
    billingRedirectOkUrl: 'https://manage.flexiwan.com/ok.html',
    SwRepositoryUrl: 'https://deb.opensource-opennetworking.org/info/flexiwan-router/latest',
    logLevel: 'info',
    logUserName: true,
    corsWhiteList: ['https://manage.flexiwan.com:443', 'http://manage.flexiwan.com:80'],
    vpnBaseUrl: ['https://vpn.flexiwan.com']
  },
  // Override for appqa01 environment
  appqa01: {
    restServerUrl: ['https://appqa01.flexiwan.com:443'],
    uiServerUrl: ['https://appqa01.flexiwan.com:443'],
    shouldRedirectHttps: false,
    redirectHttpsPort: 443,
    userTokenExpiration: 300,
    userIpReqRateLimit: 3000,
    unreadNotificationPeriod: 300000,
    userRefreshTokenExpiration: 86400,
    agentBroker: ['manage.miwide.com:443'],
    clientStaticDir: '../frontend/build',
    logFilePath: '/var/log/flexiwan/flexiwan.log',
    reqLogFilePath: '/var/log/flexiwan/flexiwanReq.log',
    billingConfigSite: 'flexiwan-test',
    billingDefaultPlan: 'enterprise',
    useFlexiBilling: true,
    billingRedirectOkUrl: 'https://appqa01.flexiwan.com/ok.html',
    SwRepositoryUrl: 'https://deb.opensource-opennetworking.org/info/flexiwan-router/latest-testing',
    logLevel: 'debug',
    logUserName: true,
    corsWhiteList: ['https://appqa01.flexiwan.com:443', 'http://appqa01.flexiwan.com:80'],
    flexiVpnServer: 'https://vpnqa01.flexiwan.com:443', // can be string or list
    vpnBaseUrl: ['https://vpnqa01.flexiwan.com']
  },
  // Override for appqa02 environment
  appqa02: {
    restServerUrl: ['https://appqa02.flexiwan.com:443'],
    uiServerUrl: ['https://appqa02.flexiwan.com:443'],
    shouldRedirectHttps: false,
    redirectHttpsPort: 443,
    userTokenExpiration: 300,
    userIpReqRateLimit: 3000,
    unreadNotificationPeriod: 300000,
    userRefreshTokenExpiration: 86400,
    agentBroker: ['manage.miwide.com:443'],
    clientStaticDir: '../frontend/build',
    logFilePath: '/var/log/flexiwan/flexiwan.log',
    reqLogFilePath: '/var/log/flexiwan/flexiwanReq.log',
    billingConfigSite: 'flexiwan-test',
    billingDefaultPlan: 'enterprise',
    useFlexiBilling: true,
    billingRedirectOkUrl: 'https://appqa02.flexiwan.com/ok.html',
    SwRepositoryUrl: 'https://deb.opensource-opennetworking.org/info/flexiwan-router/latest-testing',
    logLevel: 'debug',
    logUserName: true,
    corsWhiteList: ['https://appqa02.flexiwan.com:443', 'http://appqa02.flexiwan.com:80'],
    flexiVpnServer: 'https://vpnqa02.flexiwan.com:443', // can be string or list
    vpnBaseUrl: ['https://vpnqa02.flexiwan.com']
  }
};

// Config keys whose value must never be printed in full (secrets, keys, passwords)
const SENSITIVE_CONFIG_KEYS = [
  'vrfCursorSecret', 'appDiversionCursorSecret', 'networkAnalyticsCursorSecret',
  'userTokenSecretKey', 'deviceTokenSecretKey', 'captchaKey', 'billingApiKey',
  'mailerPassword', 'wecomCorpSecret', 'webHookAddUserSecret',
  'webHookRegisterDeviceSecret', 'ticketingSystemToken'
];
// Config keys holding connection URLs that may embed a "user:pass@" credential
const SENSITIVE_URL_CONFIG_KEYS = [
  'mongoUrl', 'mongoAnalyticsUrl', 'mongoBillingUrl', 'mongoVpnUrl', 'redisUrl'
];

// Returns a copy of config with secrets masked, safe to print to logs
function redactConfigForLogging (config) {
  const redacted = { ...config };
  SENSITIVE_CONFIG_KEYS.forEach(key => {
    if (redacted[key]) redacted[key] = '***REDACTED***';
  });
  SENSITIVE_URL_CONFIG_KEYS.forEach(key => {
    if (typeof redacted[key] === 'string') {
      redacted[key] = redacted[key].replace(/\/\/([^/@]+)@/, '//***:***@');
    }
  });
  return redacted;
}

const PLACEHOLDER_TOKEN_SECRET = 'CHANGE_ME_IN_PRODUCTION';
const MIN_TOKEN_SECRET_BYTES = 32;

function tokenSecretIsWeak (value) {
  if (value === null || value === undefined) return true;
  const text = String(value);
  if (!text || text === PLACEHOLDER_TOKEN_SECRET) return true;
  return Buffer.byteLength(text) < MIN_TOKEN_SECRET_BYTES;
}

function assertTokenSecrets (config) {
  const weak = ['userTokenSecretKey', 'deviceTokenSecretKey'].filter((name) => {
    return tokenSecretIsWeak(config[name]);
  });
  if (!weak.length) return;
  throw new Error(
    'Refusing to start: ' + weak.join(' and ') +
    ' must be set to a unique value of at least 32 bytes'
  );
}

class Configs {
  constructor (env) {
    const environment = env || this.getEnv();
    console.log('environment=' + environment);
    const combinedConfig = { ...configEnv.default, ...configEnv[environment], environment: environment };

    // Allow to override any configuration value from environment
    Object.keys(combinedConfig).forEach(k => {
      // get upper case snake case variable
      const uSnakeCase = k.split(/(?=[A-Z])/).join('_').toUpperCase();

      // allow env variable to be empty string and override the combinedConfig
      if (process.env[uSnakeCase] !== undefined && process.env[uSnakeCase] !== null) {
        combinedConfig[k] = process.env[uSnakeCase];
      }
    });

    // Override with predefined special environment variables
    combinedConfig.userTokenSecretKey = process.env.USER_SECRET_KEY || combinedConfig.userTokenSecretKey;
    combinedConfig.deviceTokenSecretKey = process.env.DEVICE_SECRET_KEY || combinedConfig.deviceTokenSecretKey;
    combinedConfig.captchaKey = process.env.CAPTCHA_KEY || combinedConfig.captchaKey;
    combinedConfig.mongoUrl = process.env.MONGO_URL || combinedConfig.mongoUrl;
    combinedConfig.mongoBillingUrl = process.env.MONGO_BILLING_URL || combinedConfig.mongoBillingUrl;
    combinedConfig.mongoAnalyticsUrl = process.env.MONGO_ANALYTICS_URL || combinedConfig.mongoAnalyticsUrl;
    combinedConfig.mongoVpnUrl = process.env.MONGO_VPN_URL || combinedConfig.mongoVpnUrl;
    combinedConfig.billingApiKey = process.env.FLEXIBILLING_API_KEY || combinedConfig.billingApiKey;
    combinedConfig.redisUrl = process.env.REDIS_URL || combinedConfig.redisUrl;
    combinedConfig.webHookAddUserUrl = process.env.WEBHOOK_ADD_USER_URL || combinedConfig.webHookAddUserUrl;
    combinedConfig.webHookAddUserSecret = process.env.WEBHOOK_ADD_USER_KEY || combinedConfig.webHookAddUserSecret;
    combinedConfig.webHookRegisterDeviceUrl = process.env.WEBHOOK_REGISTER_DEVICE_URL ||
      combinedConfig.webHookRegisterDeviceUrl;
    combinedConfig.webHookRegisterDeviceSecret = process.env.WEBHOOK_REGISTER_DEVICE_KEY ||
      combinedConfig.webHookRegisterDeviceSecret;

    if (process.env.TUNNEL_SELF_HEALING !== undefined) {
      combinedConfig.tunnelSelfHealing = process.env.TUNNEL_SELF_HEALING === 'true';
    }
    if (process.env.TUNNEL_SELF_HEALING_ALLOW_AGENT_RESTART !== undefined) {
      combinedConfig.tunnelSelfHealingAllowAgentRestart =
        process.env.TUNNEL_SELF_HEALING_ALLOW_AGENT_RESTART === 'true';
    }
    if (process.env.TUNNEL_SELF_HEALING_ALLOWLIST !== undefined) {
      combinedConfig.tunnelSelfHealingAllowlist = process.env.TUNNEL_SELF_HEALING_ALLOWLIST;
    }

    // Automatic device upgrades fail closed by default. Only an explicit 'true' opts in.
    Object.defineProperty(combinedConfig, 'automaticDeviceUpgradeEnabled', {
      value: process.env.AUTOMATIC_DEVICE_UPGRADE_ENABLED === 'true',
      enumerable: true
    });

    /****************************************************/
    /*           Applications URL workaround            */
    /****************************************************/
    // Currently and temporarily we take the "Template" folder from the "SwVersionUpdateUrl".
    // In the future we will have "APPLICATIONS_URL" ENV for applications url.
    if (process.env.APPLICATIONS_URL) {
      combinedConfig.applicationsUrl = process.env.APPLICATIONS_URL;
    } else {
      const regex = /Templates.*\//g;
      const templateDirName = combinedConfig.SwVersionUpdateUrl.match(regex)[0];
      combinedConfig.applicationsUrl = combinedConfig.applicationsUrl.replace('Templates/', templateDirName);
    }

    this.config_values = combinedConfig;

    this.config_values.nodeVersion = process.version;

    console.log('Configuration used:\n' + JSON.stringify(redactConfigForLogging(this.config_values), null, 2));

    // Automated tests import Configs while argv identifies Jest. Every other
    // startup must present unique token secrets and must not print them.
    if (this.config_values.environment !== 'testing') {
      assertTokenSecrets(this.config_values);
    }
  }

  // Nested requests inherit the agent entity from their aggregate.
  jobTaskTimeout (task) {
    if (task?.entity !== 'agent') return undefined;
    const overrides = this.get('jobTaskTimeouts');
    const resolve = request => {
      if (request?.entity && request.entity !== 'agent') return 0;
      const timeout = overrides[request?.message];
      let maximum = Number.isFinite(timeout) ? timeout : 0;
      if (request?.message === 'aggregated' && Array.isArray(request.params?.requests)) {
        for (const nested of request.params.requests) {
          maximum = Math.max(maximum, resolve(nested));
        }
      }
      return maximum;
    };
    return resolve(task) || undefined;
  }

  getEnv () {
    if (process.argv[1].indexOf('jest') !== -1) return 'testing';
    return process.argv[2] || 'development';
  }

  // Get the config parameter and convert it from string to the desired type
  // If the value is not string, its value is returned with no conversion
  get (key, type = 'string') {
    if (typeof this.config_values[key] === 'string') {
      try {
        switch (type) {
          case 'string':
            return this.config_values[key];
          case 'number':
            return +this.config_values[key];
          case 'list':
            return this.config_values[key].split(/,\s*/);
          case 'boolean':
            if (this.config_values[key].toLowerCase() === 'true') return true;
            else if (this.config_values[key].toLowerCase() === 'false') return false;
            else throw new Error('Not a boolean value');
        }
      } catch (err) {
        // the configs module is used by logger, so just console error
        console.error('Could not convert config param', {
          params: { key: key, value: this.config_values[key], message: err.message }
        });
      }
    }
    return this.config_values[key];
  }

  getAll () {
    return this.config_values;
  }

  // The info returned by this function will be shared with the client
  // Add fields that needs to be known by the client
  // Pay attention not to expose confidential fields
  // When adding a new variable add also in client/public/index.html
  getClientConfig (req) {
    const servers = this.get('restServerUrl', 'list');
    const vpnServers = this.get('vpnBaseUrl', 'list');

    let baseUrl = servers[0];
    let vpnBaseUrl = vpnServers[0];

    if (req.hostname) {
      // If accessing from localhost, use localhost as the base URL
      if (req.hostname.includes('localhost') || req.hostname.includes('127.0.0.1') || req.hostname === 'localhost') {
        baseUrl = `localhost:${req.socket.localPort || 3443}`;
      } else {
        const usedServer = servers.findIndex(s => s.includes(req.hostname));
        if (usedServer > -1) {
          baseUrl = servers[usedServer];
          if (vpnServers[usedServer]) {
            vpnBaseUrl = vpnServers[usedServer];
          }
        }
      }
    }

    // Add protocol prefix based on request protocol
    const protocol = req.secure ? 'https://' : 'http://';
    if (!baseUrl.startsWith('http')) {
      baseUrl = protocol + baseUrl;
    }

    return {
      baseUrl: baseUrl + '/api/',
      companyName: this.get('companyName'),
      allowUsersRegistration: this.get('allowUsersRegistration', 'boolean'),
      contactUsUrl: this.get('contactUsUrl'),
      agentRepositoryUrl: this.get('agentRepositoryUrl'),
      captchaSiteKey: this.get('captchaSiteKey'),
      captchaEnforced: process.env.NODE_ENV === 'production' ||
        this.get('environment') === 'production' || this.get('captchaEnforced', 'boolean'),
      aboutContent: this.get('aboutContent'),
      feedbackUrl: this.get('feedbackUrl'),
      showDeviceLimitAlert: this.get('showDeviceLimitAlert', 'boolean'),
      removeBranding: this.get('removeBranding', 'boolean'),
      qualifiedAccountsURL: this.get('qualifiedAccountsURL'),
      vpnBaseUrl: vpnBaseUrl + '/',
      registerRedirectUrl: this.get('registerRedirectUrl'),
      gtmTag: this.get('gtmTag'),
      jwtInSessionStorage: this.get('jwtInSessionStorage', 'boolean')
    };
  }
}

var configs = null;
module.exports = function (env = null) {
  if (configs) return configs;
  else {
    configs = new Configs(env);
    return configs;
  }
};
