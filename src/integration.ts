import config from '../application.json' with {type:'json'}

const settings=config.integration
const valid=(s:unknown)=>typeof s==='string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(s)
if (!valid(settings?.channel) || !valid(settings?.proofIssuer))
  throw Error('请配置目录渠道和可信签发方')
export const {channel,proofIssuer}=settings
export const publishers:Record<string,string>=settings.publishers ?? {}

// 名称仅描述已获授权的库版本，不能跨版本沿用，也不改变签名清单或授权。
export function datasetName(id:string,version:string):string|undefined {
  const names:Record<string,Record<string,string>>=settings.datasetNames ?? {}
  const versions=Object.hasOwn(names,id) ? names[id] : undefined
  const value=versions && Object.hasOwn(versions,version) ? versions[version] : undefined
  if(typeof value==='string' && value.isWellFormed() && value.length<=128 &&
    !/[\u0000-\u001f\u007f\u2028-\u202e\u2066-\u2069]/u.test(value)) return value.trim() || undefined
}
