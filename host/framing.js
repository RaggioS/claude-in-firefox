// Wire formats: native messaging (uint32 LE length + JSON) and newline-delimited JSON for the unix socket.

export function encodeNative(obj) {
  const body = Buffer.from(JSON.stringify(obj));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  return Buffer.concat([head, body]);
}

// Returns a push(chunk) function that calls onMessage for every complete native message.
export function nativeDecoder(onMessage) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 4) {
      const n = buf.readUInt32LE(0);
      if (buf.length < 4 + n) break;
      const body = buf.subarray(4, 4 + n);
      buf = buf.subarray(4 + n);
      onMessage(JSON.parse(body));
    }
  };
}

export function encodeLine(obj) {
  return JSON.stringify(obj) + '\n';
}

// maxLine bounds memory against a peer that never sends a newline; onOversize reports the drop.
export function lineDecoder(onMessage, { maxLine = 8 * 1024 * 1024, onOversize = () => {}, onMalformed = () => {} } = {}) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    if (buf.length > maxLine && buf.indexOf('\n') < 0) { buf = ''; onOversize(); return; }
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { onMalformed(); continue; } // keep the stream alive
      onMessage(msg);
    }
  };
}
