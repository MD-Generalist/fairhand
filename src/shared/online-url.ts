/** 클립보드 자동 감지용: 구글 설문지 공개 응답 링크(viewform / formResponse / forms.gle 단축 링크)인지 검사 */
export function isGoogleFormPublicUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.hostname === 'forms.gle' && /^\/[a-zA-Z0-9_-]{4,}$/.test(u.pathname)) return true;
  return u.hostname === 'docs.google.com' && /^\/forms\/d\/e\/[a-zA-Z0-9_-]+/.test(u.pathname);
}
