export function safeUrl(raw: string) {
  const url = URL.parse(raw)
  if (url && /^https?:$/.test(url.protocol)) return url.origin + url.pathname
  return raw.startsWith('about:blank') ? 'about:blank' : ''
}

// Preserve record numbers such as "Order #123".
export function safeText(text: string) {
  if (/\b(?:authorization|cookies?|password|passwd|bearer)\s*[:=]|비밀번호\s*[:=]|\/\/[^\s/]*@/i.test(text)) {
    return '[redacted]'
  }
  return text.replace(/\S+/g, word =>
    word.includes('/') ? (word.split(/[?#]/, 1)[0] ?? '') : word.replace(/\?\S+|#(?!\d+\b)\S+/, ''),
  )
}
