import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { encodeQr, errorCorrection, formatBits, qrPath, versionBits } from "../src/client/lib/qr";

const rows = (matrix: boolean[][]) => matrix.map((row) => row.map(Number).join(""));

/**
 * For every version: the shortest text that needs it and a digest of the symbol that an independent
 * encoder (Kazuhiko Arase's QRCode for JavaScript, level M, mask = version mod 8) draws for it.
 */
const REFERENCE: Array<[number, string]> = [[1,"54573e1cefb0"],[15,"34265a6ea9f7"],[27,"c7b6fe4a2137"],[43,"1259d2e82b03"],[63,"67d2af030ac7"],[85,"d658173dbeb5"],[107,"cc9b560021f6"],[123,"74ad60fb4c63"],[153,"24fda9c52877"],[181,"353eab0c5894"],[214,"6296eaf32088"],[252,"bcca8cf56119"],[288,"bdbe2d95c657"],[332,"f9ffdd7d5a5d"],[363,"1c0ecad19bb3"],[413,"0f2326babd68"],[451,"4659638ac448"],[505,"cb9982d40511"],[561,"824cb033f9af"],[625,"99d06c44ac3f"],[667,"25f604fc1f41"],[712,"6c2581f476ca"],[780,"dd8b0432f9f6"],[858,"e15d4f110319"],[912,"9dafb71ff499"],[998,"2f54efee3442"],[1060,"1fec133e43e8"],[1126,"2258ab8e7e80"],[1191,"3e56429e19f6"],[1265,"7032e90be817"],[1371,"b323dbe76e85"],[1453,"5224c3059fe0"],[1539,"a471e2b14a75"],[1629,"30cd183fc53f"],[1723,"976edbb64040"],[1810,"e5b2eb9db4d3"],[1912,"ac7a0ca87271"],[1990,"daf28cdff230"],[2100,"9667c844b65f"],[2214,"e7caf6df7eb6"]];

describe("QR codes", () => {
  it("computes the published error correction, format and version bits", () => {
    // "HELLO WORLD" as version 1-M, the example most descriptions of the standard use.
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    expect(errorCorrection(data, 10)).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
    expect(Array.from({ length: 8 }, (_, mask) => formatBits(mask).toString(2))).toEqual([
      "101010000010010", "101000100100101", "101111001111100", "101101101001011",
      "100010111111001", "100000011001110", "100111110010111", "100101010100000",
    ]);
    expect(versionBits(7).toString(2).padStart(18, "0")).toBe("000111110010010100");
    expect(versionBits(40).toString(2)).toBe("101000110001101001");
  });

  it("draws the same small symbol as an independent encoder", () => {
    expect(rows(encodeQr("Beacon", 3))).toEqual([
      "111111101000001111111", "100000101100101000001", "101110100110001011101", "101110101001001011101",
      "101110100100001011101", "100000100010001000001", "111111101010101111111", "000000001110000000000",
      "101101110110001001011", "111101000100100101101", "010111110010111110011", "100010001010110001011",
      "111110100001010010000", "000000001110010001001", "111111101100011011000", "100000101111111111101",
      "101110100101001111111", "101110101010010000010", "101110101111010001000", "100000100001101110001",
      "111111101001100100100",
    ]);
  });

  it("matches the independent encoder for every version", () => {
    REFERENCE.forEach(([length, digest], index) => {
      const version = index + 1;
      const text = Array.from({ length }, (_, at) => String.fromCharCode(33 + ((at * 7) % 90))).join("");
      const symbol = rows(encodeQr(text, version % 8));
      expect(symbol).toHaveLength(version * 4 + 17);
      expect(createHash("sha256").update(symbol.join("\n")).digest("hex").slice(0, 12), `version ${version}`).toBe(digest);
    });
  });

  it("chooses one of the masks itself, and refuses text that cannot fit", () => {
    const chosen = rows(encodeQr("Beacon")).join();
    expect(Array.from({ length: 8 }, (_, mask) => rows(encodeQr("Beacon", mask)).join())).toContain(chosen);
    expect(encodeQr("a".repeat(2331))).toHaveLength(177);
    expect(() => encodeQr("a".repeat(2332))).toThrow("too long");
  });

  it("turns runs of dark modules into one path", () => {
    expect(qrPath([[true, true, false], [false, false, true]], 4)).toBe("M4 4h2v1h-2zM6 5h1v1h-1z");
  });
});
