// 로그에 개인정보(이메일)를 남기지 않기 위한 마스킹: user@example.com → u***@example.com
export function maskEmail(email?: string): string {
  if (!email || typeof email !== 'string') return '(unknown)';
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  return `${local.slice(0, 1)}***@${domain}`;
}
