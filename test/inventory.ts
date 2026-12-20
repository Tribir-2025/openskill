import {publishers} from '../src/integration.ts'
import candidates from '../catalog/candidates.json' with {type:'json'}

// 仅在隔离测试进程内绑定合成发布者。
export const inventory=candidates
for (const item of inventory) {
  item.publisher='OpenSkill'
  publishers[item.catalog_id]=item.publisher
}
