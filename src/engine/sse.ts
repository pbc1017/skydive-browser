// Decode before splitting frames: a chunk boundary can split a code point or a CRLF.
export async function* sseFrames(body: NonNullable<Response['body']>, signal: AbortSignal) {
  let buffer = ''
  for await (const chunk of body.pipeThrough(new TextDecoderStream('utf-8', { fatal: true }), { signal })) {
    const frames = (buffer + chunk).split(/\r?\n\r?\n/)
    buffer = frames.pop() ?? ''
    for (const frame of frames) {
      signal.throwIfAborted()
      const data = frame
        .split(/\r?\n/)
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5))
        .join('\n')
        .trim()
      if (data) yield { data, id: /^id: *(.*)$/m.exec(frame)?.[1] }
    }
  }
}
