const original = "---\nname: math\ndescription: 比较两个分数的大小并说明理由。\n---\n\n# 分数练习\n\n## 材料来源\n\n可选上传两道分数题，缺少材料时用自带示例。\n\n## 步骤\n\n1. 先找公分母，再比较通分后的分子。\n\n## 可选数据库\n\n可使用获准的分数练习库。\n\n## 输出\n\n给出通分过程和比较结果。\n\n## 示例\n\n二分之一大于三分之一，通分后比较六分之三和六分之二。\n\n## 失败与恢复\n\n分母为零时请修正输入。\n"
export function sample(name:string,requirement='required') {
  const text=original.replace('name: math','name: '+name)
  return requirement==='optional' ? text : text.replace('可选上传两道分数题，缺少材料时用自带示例。','必须提供两个分数。')
}
