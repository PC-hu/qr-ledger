/* Shared by the browser and offline image tests. No network or DOM dependencies. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TicketOCR = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';
  const cropLeft = -0.75;
  const cropTop = 1.02;
  const cropSpanX = 3;
  const cropSpanY = 0.85;
  const fullCropWidth = 1400;
  const fullCropHeight = 400;

  function extractClaimCode(text) {
    const normalized = String(text).normalize('NFKC').replace(/\r\n?/g, '\n');
    if ((normalized.match(/领\s*取\s*码/g) || []).length !== 1) return '';
    const matches = [
      ...normalized.matchAll(/领\s*取\s*码\s*[:：]?\s*([0-9][0-9 \t]*)(?=[ \t]*(?:[（(《〈]|$))/gm)
    ];
    if (matches.length !== 1) return '';
    return matches[0][1].replace(/[ \t]/g, '');
  }

  // Map the QR unit square to its perspective quadrilateral. Coordinates outside
  // the square extend onto the text on the same flat ticket.
  function projectiveMap(points) {
    const [p0, p1, p2, p3] = points;
    const dx1 = p1.x - p2.x,
      dx2 = p3.x - p2.x,
      dy1 = p1.y - p2.y,
      dy2 = p3.y - p2.y;
    const sx = p0.x - p1.x + p2.x - p3.x,
      sy = p0.y - p1.y + p2.y - p3.y;
    const determinant = dx1 * dy2 - dx2 * dy1;
    if (Math.abs(determinant) < 1e-6) throw Error('二维码角点无效');
    const g = (sx * dy2 - dx2 * sy) / determinant,
      h = (dx1 * sy - sx * dy1) / determinant;
    const a = p1.x - p0.x + g * p1.x,
      b = p3.x - p0.x + h * p3.x;
    const d = p1.y - p0.y + g * p1.y,
      e = p3.y - p0.y + h * p3.y;
    return (x, y) => {
      const w = g * x + h * y + 1;
      return { x: (a * x + b * y + p0.x) / w, y: (d * x + e * y + p0.y) / w };
    };
  }

  function fitClaimCrop(map, maxWidth) {
    const maxHeight = Math.round((maxWidth * fullCropHeight) / fullCropWidth);
    const topLeft = map(cropLeft, cropTop);
    const topRight = map(cropLeft + cropSpanX, cropTop);
    const bottomLeft = map(cropLeft, cropTop + cropSpanY);
    const bottomRight = map(cropLeft + cropSpanX, cropTop + cropSpanY);
    const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    // Use the shorter projected edges to avoid enlarging the narrower side of a tilted ticket.
    const width = Math.min(distance(topLeft, topRight), distance(bottomLeft, bottomRight));
    const height = Math.min(distance(topLeft, bottomLeft), distance(topRight, bottomRight));
    if (!Number.isFinite(width) || !Number.isFinite(height)) {
      return { width: maxWidth, height: maxHeight };
    }
    const scale = Math.min(1, maxWidth / width, maxHeight / height);
    return {
      width: Math.max(1, Math.floor(width * scale)),
      height: Math.max(1, Math.floor(height * scale))
    };
  }

  function claimCrop(frame, location, maxWidth) {
    const corners = [
      location.topLeftCorner,
      location.topRightCorner,
      location.bottomRightCorner,
      location.bottomLeftCorner
    ];
    const map = projectiveMap(corners);
    const { width, height } =
      maxWidth === undefined
        ? { width: fullCropWidth, height: fullCropHeight }
        : fitClaimCrop(map, maxWidth);
    const data = new Uint8ClampedArray(width * height * 4);
    data.fill(255);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const p = map(cropLeft + (x / width) * cropSpanX, cropTop + (y / height) * cropSpanY);
        if (
          !Number.isFinite(p.x) ||
          !Number.isFinite(p.y) ||
          p.x < 0 ||
          p.y < 0 ||
          p.x >= frame.width - 1 ||
          p.y >= frame.height - 1
        )
          continue;
        const ix = Math.floor(p.x),
          iy = Math.floor(p.y),
          fx = p.x - ix,
          fy = p.y - iy;
        const start = (iy * frame.width + ix) * 4,
          out = (y * width + x) * 4;
        for (let c = 0; c < 3; c++)
          data[out + c] =
            frame.data[start + c] * (1 - fx) * (1 - fy) +
            frame.data[start + 4 + c] * fx * (1 - fy) +
            frame.data[start + frame.width * 4 + c] * (1 - fx) * fy +
            frame.data[start + (frame.width + 1) * 4 + c] * fx * fy;
      }
    return { data, width, height };
  }

  async function recognizeClaim(frame, location, recognize, isCurrent = () => true) {
    if (!isCurrent()) return '';
    const text = await recognize(claimCrop(frame, location));
    return isCurrent() ? extractClaimCode(text) : '';
  }
  return { extractClaimCode, projectiveMap, claimCrop, recognizeClaim };
});
