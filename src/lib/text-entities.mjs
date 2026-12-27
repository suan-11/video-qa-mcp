// Decode a single layer of character references in visible HTML, JSX and subtitle text.
const names = new Map(Object.entries({
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", percnt: '%', times: '×',
  minus: '−', plus: '+', comma: ',', period: '.', thinsp: ' ', ensp: ' ', emsp: ' ',
}));

/** @param {string} text */
export function decodeEntities(text) {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (full, body) => {
    if (body[0] !== '#') return names.get(body.toLowerCase()) ?? full;
    const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : Number(body.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\uFFFD';
  });
}
