import config from '../application.json' with {type:'json'}

const settings=config.integration
const valid=(s:unknown)=>typeof s==='string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(s)
if (!valid(settings?.channel) || !valid(settings?.proofIssuer))
  throw Error('请配置目录渠道和可信签发方')
export const {channel,proofIssuer}=settings
export const publishers:Record<string,string>=settings.publishers ?? {}
