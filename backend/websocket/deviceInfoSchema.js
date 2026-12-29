const Joi = require('joi');
const { isSemVer, isVppVersion } = require('../versioning');

const validateDeviceInfoMessage = msg => {
  const devInfoSchema = Joi.object().keys({
    device: Joi
      .string()
      .pattern(/^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/)
      .required(),
    components: Joi.object({
      agent: Joi.object()
        .keys({ version: Joi.string().required() })
        .required(),
      router: Joi.object()
        .keys({ version: Joi.string().required() })
        .required(),
      vpp: Joi.object()
        .keys({ version: Joi.string().required() })
        .required(),
      frr: Joi.object()
        .keys({ version: Joi.string().required() })
        .required(),
      edgeui: Joi.object()
        .keys({ version: Joi.string().required() })
        .optional()
    }),
    stats: Joi.object().optional(),
    network: Joi.object().optional(),
    tunnels: Joi.array().optional(),
    jobs: Joi.array().optional(),
    reconfig: Joi.string().allow('').optional(),
    ikev2: Joi.object({
      certificateExpiration: Joi.string().allow('').optional(),
      error: Joi.string().allow('').optional()
    }).allow({}).optional(),
    cpuInfo: Joi.object().optional(),
    netflow: Joi.object().optional(),
    vrf: Joi.object().optional(),
    appDiversion: Joi.object().optional(),
    distro: Joi.object().optional()
  }).custom((obj, helpers) => {
    for (const [component, info] of Object.entries(
      obj.components
    )) {
      const ver = info.version;
      if (!(isSemVer(ver) || isVppVersion(ver))) {
        return helpers.message(`invalid ${component} version ${ver}`);
      }
    }
    return obj;
  });

  const result = devInfoSchema.validate(msg);
  if (result.error) {
    return { valid: false, err: result.error.details[0].message };
  }

  return { valid: true, err: '' };
};

module.exports = { validateDeviceInfoMessage };
