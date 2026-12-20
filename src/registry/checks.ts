// 取自 Tribir-2025 的 MIT 校验组件 0.1.0，MIT 许可及复核记录见 LICENSE 和 DEPENDENCIES.md。
type PackageSnapshot={digest:string,files:{path:string}[],read(path:string):Uint8Array}

export type CheckStatus = 'pass' | 'warn' | 'block' | 'error';
export interface Finding { readonly rule: string; readonly message: string; readonly file?: string; readonly line?: number }
export interface CheckResult { readonly status: CheckStatus; readonly findings: readonly Finding[] }
export interface Checker {
  readonly id: string;
  readonly version: string;
  run(snapshot: PackageSnapshot, signal: AbortSignal): Promise<CheckResult>;
}
export interface PolicyEntry { readonly checker: Checker; readonly required: boolean; readonly timeoutMs: number }
export interface CheckReport extends CheckResult { readonly checkerId: string; readonly checkerVersion: string; readonly required: boolean }
export interface Inspection {
  readonly digest: string;
  readonly policyVersion: string;
  readonly checkedAt: string;
  readonly decision: 'allow' | 'block' | 'pending';
  readonly reports: readonly CheckReport[];
}

// 仅对受信进程内检查器使用协作取消，原生扫描器单独运行。
export async function inspect(snapshot: PackageSnapshot, policy: readonly PolicyEntry[], policyVersion: string): Promise<Inspection> {
  const ids = new Set<string>();
  for (const entry of policy) {
    if (ids.has(entry.checker.id) || !Number.isSafeInteger(entry.timeoutMs) || entry.timeoutMs <= 0) throw new Error('请检查安全策略。');
    ids.add(entry.checker.id);
  }
  const reports: CheckReport[] = [];
  for (const entry of policy) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let result: CheckResult;
    try {
      result = await Promise.race([
        Promise.resolve().then(() => entry.checker.run(snapshot, controller.signal)),
        new Promise<CheckResult>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve({ status: 'error', findings: [{ rule: 'CHECK_TIMEOUT', message: '检查超时，请稍后重试。' }] });
          }, entry.timeoutMs);
        }),
      ]);
      if (!['pass', 'warn', 'block', 'error'].includes(result.status) || !Array.isArray(result.findings)) throw new Error('请检查扫描结果。');
    } catch {
      // 不返回可能包含原文或凭据的异常。
      result = { status: 'error', findings: [{ rule: 'CHECK_FAILED', message: '检查中断，请稍后重试。' }] };
    } finally { if (timer !== undefined) clearTimeout(timer); }
    reports.push({ ...result, checkerId: entry.checker.id, checkerVersion: entry.checker.version, required: entry.required });
  }
  const decision = reports.some(report => report.status === 'block') ? 'block'
    : reports.some(report => report.required && report.status === 'error') ? 'pending' : 'allow';
  return { digest: snapshot.digest, policyVersion, checkedAt: new Date().toISOString(), decision, reports };
}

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

export const secretPatterns: Checker = {
  id: 'secret-patterns', version: '1',
  async run(snapshot, signal) {
    const findings: Finding[] = [];
    const rules = [
      { id: 'ACCOUNT_CREDENTIAL', pattern: credential },
      { id: 'PRIVATE_KEY', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/u },
      { id: 'GITHUB_TOKEN', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/u },
      { id: 'AWS_ACCESS_KEY', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/u },
    ];
    for (const file of snapshot.files) {
      signal.throwIfAborted();
      const lines = new TextDecoder().decode(snapshot.read(file.path)).split(/\r?\n/u);
      for (let index = 0; index < lines.length; index++) {
        for (const rule of rules) {
          if (rule.pattern.test(lines[index]!)) findings.push({ rule: rule.id, file: file.path, line: index + 1, message: '发现疑似凭据，已隐藏原值，请移除后重试。' });
          if (findings.length >= 100) return { status: 'block', findings };
        }
      }
    }
    return { status: findings.length ? 'block' : 'pass', findings };
  },
};
export const licenseDeclaration: Checker = {
  id: 'license-declaration', version: '1',
  async run(snapshot) {
    // 仅提醒声明许可，不能替代授权核查。
    const markdown = new TextDecoder().decode(snapshot.read('SKILL.md'));
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(markdown)?.[1] ?? '';
    const declared = /^license:\s*\S+/mu.test(frontmatter) || snapshot.files.some(file => /^LICENSE(?:\.[^/]+)?$/u.test(file.path));
    return declared ? { status: 'pass', findings: [] } : { status: 'warn', findings: [{ rule: 'LICENSE_MISSING', message: '公开前请补充许可或传播授权。' }] };
  },
};
export const INITIAL_POLICY: readonly PolicyEntry[] = [
  { checker: secretPatterns, required: true, timeoutMs: 5000 },
  { checker: licenseDeclaration, required: false, timeoutMs: 1000 },
];
