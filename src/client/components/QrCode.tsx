import { encodeQr, qrPath } from "../lib/qr";

const BORDER = 4;

/** Drawn in the browser: what it contains is never sent anywhere. */
export function QrCode({ text, label }: { text: string; label: string }) {
  const matrix = encodeQr(text);
  const size = matrix.length + BORDER * 2;
  return (
    <svg className="qr-code" role="img" aria-label={label} viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges">
      <path fill="#fff" d={`M0 0h${size}v${size}H0z`} />
      <path fill="#000" d={qrPath(matrix, BORDER)} />
    </svg>
  );
}
