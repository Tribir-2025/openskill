// 对解析后的字符串核验，避免转义空白或 JSON 引号隐藏凭据。
const credential=/(?:\b(?:Bearer|Guest)\s+[a-z0-9._~+/-]{12,}|(?:password|api[_-]?key|(?:access_|refresh_)?token|secret|密码)["']?\s*[:=]|BEGIN [\w ]*PRIVATE KEY|\b(?:gh[pousr]_|github_pat_)[\w-]{24,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b)/iu
export function containsSecret(input:unknown):boolean {
  const todo=[input]
  while(todo.length){
    const value=todo.pop()
    if(typeof value==='string' && credential.test(value.normalize('NFKC')))return true
    if(value && typeof value==='object')for(const item of Object.values(value))todo.push(item)
  }
  return false
}
